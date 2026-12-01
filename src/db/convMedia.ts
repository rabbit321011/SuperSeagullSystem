import fs from 'node:fs';
import { isValidMediaId, MAX_MEDIA_BYTES, mediaPath } from '../media.js';
import { log, logErr } from '../util.js';
import { getConv } from './conv.js';
import type { DB } from './index.js';

/**
 * 计算某个会话当前允许落盘的单个文件最大字节数：
 *   - 默认为全局 MAX_MEDIA_BYTES (5GB)；
 *   - 若设置了 max_single_media_bytes > 0，不超过它；
 *   - 若设置了 max_media_bytes > 0，单文件也不应超过整个会话总配额。
 */
export function getEffectiveSingleLimit(db: DB, account: string, conv: string): number {
  let limit = MAX_MEDIA_BYTES;
  const c = getConv(db, account, conv);
  if (!c) return limit;
  if (c.max_single_media_bytes > 0) {
    limit = Math.min(limit, c.max_single_media_bytes);
  }
  if (c.max_media_bytes > 0) {
    limit = Math.min(limit, c.max_media_bytes);
  }
  return limit;
}

export function getConvMediaBytes(db: DB, account: string, conv: string): number {
  const row = db
    .prepare('SELECT COALESCE(SUM(size), 0) AS total FROM conv_media WHERE account = ? AND conv = ?')
    .get(account, conv) as { total: number } | undefined;
  return Number(row?.total ?? 0);
}

/** 清理某个会话里所有引用该 mediaId 的 msg.segments 中的 data.local 字段 */
function clearLocalRefInConvMsgs(db: DB, account: string, conv: string, mediaId: string): void {
  const rows = db
    .prepare('SELECT id, segments FROM msg WHERE account = ? AND conv = ? AND segments LIKE ?')
    .all(account, conv, `%"${mediaId}"%`) as { id: number; segments: string }[];
  for (const r of rows) {
    let segs: { type: string; data?: Record<string, unknown> }[];
    try {
      segs = JSON.parse(r.segments || '[]') as typeof segs;
    } catch {
      continue;
    }
    let changed = false;
    for (const s of segs) {
      if (s.data && s.data.local === mediaId) {
        delete s.data.local;
        s.data.evicted = true;
        changed = true;
      }
    }
    if (changed) {
      db.prepare('UPDATE msg SET segments = ? WHERE id = ?').run(JSON.stringify(segs), r.id);
    }
  }
}

/** 若该 media_id 不再被任何会话或账号头像引用，则删除磁盘物理文件 */
function unlinkMediaIfUnreferenced(db: DB, mediaId: string): void {
  if (!isValidMediaId(mediaId)) return;
  const refConv = db
    .prepare('SELECT 1 FROM conv_media WHERE media_id = ? LIMIT 1')
    .get(mediaId);
  if (refConv) return;
  const refAvatar = db
    .prepare('SELECT 1 FROM account WHERE avatar = ? LIMIT 1')
    .get(mediaId);
  if (refAvatar) return;

  try {
    const p = mediaPath(mediaId);
    if (fs.existsSync(p)) {
      fs.rmSync(p, { force: true });
    }
  } catch (e) {
    logErr(`[media-quota] 删除过期媒体文件 ${mediaId} 失败:`, e);
  }
}

/**
 * 按该会话的 max_media_bytes 配额从早到晚（FIFO）淘汰超额媒体。
 * 返回淘汰条数与当前剩余总字节数。
 */
export function evictConvMedia(
  db: DB,
  account: string,
  conv: string,
): { evicted: number; currentBytes: number } {
  const c = getConv(db, account, conv);
  const maxTotal = c?.max_media_bytes ?? 0;
  let total = getConvMediaBytes(db, account, conv);
  if (maxTotal <= 0 || total <= maxTotal) {
    return { evicted: 0, currentBytes: total };
  }

  const oldest = db
    .prepare(
      'SELECT id, media_id, size FROM conv_media WHERE account = ? AND conv = ? ORDER BY created_at ASC, id ASC',
    )
    .all(account, conv) as { id: number; media_id: string; size: number }[];

  let evicted = 0;
  for (const row of oldest) {
    if (total <= maxTotal) break;
    db.prepare('DELETE FROM conv_media WHERE id = ?').run(row.id);
    total = Math.max(0, total - Number(row.size || 0));
    evicted++;

    // 若本会话里已无该 media_id 的更新记录，则清掉对应消息里的 local 引用
    const stillInConv = db
      .prepare('SELECT 1 FROM conv_media WHERE account = ? AND conv = ? AND media_id = ? LIMIT 1')
      .get(account, conv, row.media_id);
    if (!stillInConv) {
      clearLocalRefInConvMsgs(db, account, conv, row.media_id);
    }

    // 全库无任何引用时删除物理文件释放空间
    unlinkMediaIfUnreferenced(db, row.media_id);
  }

  if (evicted > 0) {
    log(
      `[media-quota] ${account}/${conv} 超额淘汰 ${evicted} 个旧媒体，当前 ${Math.round(total / 1024)} KB / 配额 ${Math.round(maxTotal / 1024)} KB`,
    );
  }
  return { evicted, currentBytes: total };
}

/** 记录某个会话新落盘的媒体（同会话重复同 sha1 仅刷新时间不重复计费），并立即按配额检查淘汰 */
export function recordConvMediaAndEvict(
  db: DB,
  account: string,
  conv: string,
  mediaId: string,
  size: number,
): { evicted: number; currentBytes: number } {
  const safeSize = Math.max(0, Math.trunc(size));
  const now = Date.now();
  const existing = db
    .prepare('SELECT id FROM conv_media WHERE account = ? AND conv = ? AND media_id = ? LIMIT 1')
    .get(account, conv, mediaId) as { id: number } | undefined;
  if (existing) {
    db.prepare('UPDATE conv_media SET created_at = ?, size = ? WHERE id = ?').run(now, safeSize, existing.id);
  } else {
    db.prepare(
      'INSERT INTO conv_media (account, conv, media_id, size, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(account, conv, mediaId, safeSize, now);
  }
  return evictConvMedia(db, account, conv);
}
