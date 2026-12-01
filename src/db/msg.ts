import type { StatementSync } from 'node:sqlite';
import { tx, type DB } from './index.js';
import { touchConv } from './conv.js';

const stmtCache = new WeakMap<DB, Map<string, StatementSync>>();
function prep(db: DB, sql: string): StatementSync {
  let m = stmtCache.get(db);
  if (!m) {
    m = new Map();
    stmtCache.set(db, m);
  }
  let s = m.get(sql);
  if (!s) {
    s = db.prepare(sql);
    m.set(sql, s);
  }
  return s;
}

export type Dir = 'in' | 'out';

export interface MsgRow {
  id: number;
  account: string;
  conv: string;
  dir: Dir;
  kind: string;
  from_id: string;
  from_name: string;
  text: string;
  segments: string;
  local_id: string;
  message_id: string;
  platform_ts: number;
  recv_at: number;
  state: string;
}

export type MsgInput = {
  account: string;
  conv: string;
  dir: Dir;
  kind: string;
  from_id?: string;
  from_name?: string;
  text?: string;
  segments?: unknown;
  local_id?: string;
  message_id?: string;
  platform_ts?: number;
  state?: string;
}

/**
 * 落一条消息。
 *
 * recv_at 是唯一对外的排序和水平键，这里强制**账号内严格递增**：
 * 取 max(当前时间, 本账号上一条 recv_at + 1)。
 * 于是任意两条消息的 recv_at 都不会相等，get 用 `recv_at > date`
 * 既不会漏（同毫秒没有平局），也不会重复返回（水位总能精确推进）。
 */
export interface Inserted {
  /** 内部插入序，不对外 */
  id: number;
  /** 对外的 recv_at，也就是水位 */
  date: number;
  /** 对外统一消息 ID（有真 ID 时与真 ID 一致，乐观写入时为 m:<id>） */
  local_id: string;
}

export function insertMsg(db: DB, m: MsgInput): Inserted {
  return tx(db, () => {
    const prev = db
      .prepare('SELECT MAX(recv_at) AS last FROM msg WHERE account = ?')
      .get(m.account) as unknown as { last: number | null } | undefined;
    const recvAt = Math.max(Date.now(), (prev?.last ?? 0) + 1);
    const realMid = m.message_id ?? '';
    const initialLocalId = m.local_id ?? realMid;

    const info = db
      .prepare(
        `INSERT INTO msg
           (account, conv, dir, kind, from_id, from_name, text, segments, local_id, message_id, platform_ts, recv_at, state)
         VALUES
           (@account, @conv, @dir, @kind, @from_id, @from_name, @text, @segments, @local_id, @message_id, @platform_ts, @recv_at, @state)`,
      )
      .run({
        account: m.account,
        conv: m.conv,
        dir: m.dir,
        kind: m.kind,
        from_id: m.from_id ?? '',
        from_name: m.from_name ?? '',
        text: m.text ?? '',
        segments: JSON.stringify(m.segments ?? []),
        local_id: initialLocalId,
        message_id: realMid,
        platform_ts: m.platform_ts ?? 0,
        recv_at: recvAt,
        state: m.state ?? 'sent',
      });

    const id = Number(info.lastInsertRowid);
    let localId = initialLocalId;
    if (!localId) {
      localId = `m:${id}`;
      db.prepare('UPDATE msg SET local_id = ? WHERE id = ?').run(localId, id);
    }

    touchConv(db, m.account, m.conv, recvAt);
    return { id, date: recvAt, local_id: localId };
  });
}

export function hasMessageId(db: DB, account: string, conv: string, messageId: string): boolean {
  if (!messageId) return false;
  const row = db
    .prepare('SELECT 1 FROM msg WHERE account = ? AND conv = ? AND message_id = ? LIMIT 1')
    .get(account, conv, messageId);
  return !!row;
}

/**
 * 尝试把刚收到的 message_sent / 历史补拉真实 message_id 回填到尚未绑定的乐观发出记录上。
 * 按同账号、同会话、dir='out'、message_id='' 且 2 分钟内 FIFO 匹配，避免双写。
 */
export function bindOptimisticMsg(
  db: DB,
  account: string,
  conv: string,
  text: string,
  realMessageId: string,
  platformTs = 0,
): number | null {
  if (!realMessageId) return null;
  const cutoff = Date.now() - 120_000;
  // 优先按文本精确匹配；若媒体/复杂段文本略有差异，再退回同会话最早一条未绑定的 out 消息
  let row = db
    .prepare(
      `SELECT id FROM msg
       WHERE account = ? AND conv = ? AND dir = 'out' AND message_id = '' AND text = ? AND recv_at >= ?
       ORDER BY id ASC LIMIT 1`,
    )
    .get(account, conv, text, cutoff) as { id: number } | undefined;

  if (!row) {
    row = db
      .prepare(
        `SELECT id FROM msg
         WHERE account = ? AND conv = ? AND dir = 'out' AND message_id = '' AND recv_at >= ?
         ORDER BY id ASC LIMIT 1`,
      )
      .get(account, conv, cutoff) as { id: number } | undefined;
  }

  if (!row) return null;
  db.prepare(
    `UPDATE msg
     SET message_id = ?, platform_ts = CASE WHEN ? > 0 THEN ? ELSE platform_ts END
     WHERE id = ?`,
  ).run(realMessageId, platformTs, platformTs, row.id);
  return row.id;
}

export function findMsgByAnyId(
  db: DB,
  account: string,
  anyId: string,
): MsgRow | undefined {
  if (!anyId) return undefined;
  // 拆成两次单索引精确查找，避免 OR 导致全扫账号 + TEMP B-TREE
  const byLocal = prep(
    db,
    'SELECT * FROM msg WHERE account = ? AND local_id = ? ORDER BY id DESC LIMIT 1',
  ).get(account, anyId) as MsgRow | undefined;
  if (byLocal) return byLocal;
  return prep(
    db,
    'SELECT * FROM msg WHERE account = ? AND message_id = ? ORDER BY id DESC LIMIT 1',
  ).get(account, anyId) as MsgRow | undefined;
}

export function findMsgByMessageId(
  db: DB,
  account: string,
  messageId: string,
): MsgRow | undefined {
  return findMsgByAnyId(db, account, messageId);
}

export function markMsgRecalled(db: DB, account: string, anyId: string): boolean {
  if (!anyId) return false;
  const res = db
    .prepare("UPDATE msg SET state = 'recalled' WHERE account = ? AND (local_id = ? OR message_id = ?)")
    .run(account, anyId, anyId);
  return Number(res.changes ?? 0) > 0;
}

/** 虚拟私聊 / 虚拟群跨端同步撤回：按共享 local_id 标记所有副本为 recalled */
export function markVirtualMsgRecalledAll(db: DB, localId: string, fromId: string): number {
  if (!localId) return 0;
  const res = db
    .prepare("UPDATE msg SET state = 'recalled' WHERE local_id = ? AND from_id = ?")
    .run(localId, fromId);
  return Number(res.changes ?? 0);
}

/** 消息里的媒体引用。id 是数据层已缓存的文件（优先），url 是 QQ 原始链接（会过期） */
export interface MediaRef {
  type: string;
  id: string | null;
  url: string | null;
}

/** 对外形状：不带内部自增 id */
export interface MsgOut {
  date: number;
  platform_ts: number;
  conv: string;
  dir: Dir;
  kind: string;
  from: string;
  from_name: string;
  text: string;
  message_id?: string;
  recalled?: true;
  reply_to?: string;
  mentions?: string[];
  forwards?: string[];
  media?: MediaRef[];
}

function parseExtras(segmentsJson: string): {
  media?: MediaRef[];
  reply_to?: string;
  mentions?: string[];
  forwards?: string[];
} {
  let segs: { type: string; data?: Record<string, unknown> }[];
  try {
    segs = JSON.parse(segmentsJson || '[]');
  } catch {
    return {};
  }
  const media: MediaRef[] = [];
  const mentions: string[] = [];
  const forwards: string[] = [];
  let reply_to: string | undefined;

  for (const s of segs) {
    if (s.type === 'text' || !s.data) continue;
    if (s.type === 'reply') {
      const rid = s.data.id !== undefined && s.data.id !== null ? String(s.data.id) : '';
      if (rid && !reply_to) reply_to = rid;
      continue;
    }
    if (s.type === 'at') {
      const qq = s.data.qq !== undefined && s.data.qq !== null ? String(s.data.qq) : '';
      if (qq) mentions.push(qq);
      continue;
    }
    if (s.type === 'forward') {
      const fid = s.data.id !== undefined && s.data.id !== null ? String(s.data.id) : '';
      if (fid) forwards.push(fid);
      continue;
    }
    const id = typeof s.data.local === 'string' ? (s.data.local as string) : null;
    const url = typeof s.data.url === 'string' ? (s.data.url as string) : null;
    const hasPendingMedia =
      (s.type === 'image' || s.type === 'record' || s.type === 'video' || s.type === 'file') &&
      (typeof s.data.file === 'string' || typeof s.data.file_id === 'string');
    if (id || url || hasPendingMedia) media.push({ type: s.type, id, url });
  }

  return {
    ...(media.length ? { media } : {}),
    ...(reply_to ? { reply_to } : {}),
    ...(mentions.length ? { mentions } : {}),
    ...(forwards.length ? { forwards } : {}),
  };
}

export function rowToMsgOut(r: MsgRow): MsgOut {
  const m: MsgOut = {
    date: r.recv_at,
    platform_ts: r.platform_ts || r.recv_at,
    conv: r.conv,
    dir: r.dir,
    kind: r.kind,
    from: r.from_id,
    from_name: r.from_name,
    text: r.text,
  };
  const externalId = r.local_id || r.message_id;
  if (externalId) m.message_id = externalId;
  if (r.state === 'recalled') m.recalled = true;
  const extras = parseExtras(r.segments);
  if (extras.reply_to) m.reply_to = extras.reply_to;
  if (extras.mentions) m.mentions = extras.mentions;
  if (extras.forwards) m.forwards = extras.forwards;
  if (extras.media) m.media = extras.media;
  return m;
}

/**
 * 取 date 之后的消息。date 为 null 表示全部。
 * conv 为 null 表示不限会话，此时 allowed 用来剔除没权限的会话。
 * 拆成 4 条无 OR 的静态 SQL，确保 SQLite 精确命中 idx_msg_conv / idx_msg_water 索引。
 */
export function queryMsgs(
  db: DB,
  account: string,
  conv: string | null,
  date: number | null,
  allowed: Set<string> | null,
): MsgOut[] {
  let rows: MsgRow[];
  if (conv !== null && date !== null) {
    rows = prep(
      db,
      'SELECT * FROM msg WHERE account = ? AND conv = ? AND recv_at > ? ORDER BY recv_at ASC, id ASC',
    ).all(account, conv, date) as unknown as MsgRow[];
  } else if (conv !== null) {
    rows = prep(
      db,
      'SELECT * FROM msg WHERE account = ? AND conv = ? ORDER BY recv_at ASC, id ASC',
    ).all(account, conv) as unknown as MsgRow[];
  } else if (date !== null) {
    rows = prep(
      db,
      'SELECT * FROM msg WHERE account = ? AND recv_at > ? ORDER BY recv_at ASC, id ASC',
    ).all(account, date) as unknown as MsgRow[];
  } else {
    rows = prep(
      db,
      'SELECT * FROM msg WHERE account = ? ORDER BY recv_at ASC, id ASC',
    ).all(account) as unknown as MsgRow[];
  }

  const out: MsgOut[] = [];
  for (const r of rows) {
    if (allowed && !allowed.has(r.conv)) continue;
    out.push(rowToMsgOut(r));
  }
  return out;
}
