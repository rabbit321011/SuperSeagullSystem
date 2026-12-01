import fs from 'node:fs';
import path from 'node:path';
import { getEffectiveSingleLimit, recordConvMediaAndEvict } from './db/convMedia.js';
import type { DB } from './db/index.js';
import { downloadMedia, MAX_MEDIA_BYTES, mimeOf, saveMedia, saveMediaFromFile } from './media.js';
import { log, logErr } from './util.js';

/**
 * 媒体落盘队列。
 *
 * 优先级：
 *   1. 驱动解析器（按类型走 get_image / get_record / get_group_file_url / get_private_file_url）
 *      - 返回本地路径：直接复制落盘，永不过期
 *      - 返回 http(s) URL：立即下载落盘
 *   2. segment 里的原始 url（rkey 极短命，往往已经过期，只作兜底）
 *
 * 消息先入库保证不丢，下载在后台串行跑；拿到的本地 id 写回该消息的 segments。
 */

export interface MediaJobMeta {
  segType: string;
  account?: string;
  file?: string | null;
  fileId?: string | null;
  fileHash?: string | null;
  busid?: number | null;
  fileName?: string | null;
  url?: string | null;
  convType?: 'contact' | 'group';
  conv?: string;
}

/** 传入 segment 里的 file/file_id 与元信息，返回本地绝对路径或可下载 URL；没有就 null */
export type MediaResolver = (file: string, meta?: MediaJobMeta) => Promise<string | null>;

interface Job {
  msgId: number;
  url: string | null;
  file: string | null;
  marker: string;
  meta?: MediaJobMeta;
  resolve: MediaResolver | null;
  priority: 'high' | 'low';
}

const queue: Job[] = [];
const seen = new Set<string>();
const failedKeys = new Set<string>();
const MAX_FAILED_CACHE = 2000;
let running = false;
let dbRef: DB | null = null;

export function enqueueMedia(
  db: DB,
  msgId: number,
  media: { url?: string | null; file?: string | null; meta?: MediaJobMeta },
  resolve?: MediaResolver,
  priority: 'high' | 'low' = 'high',
): void {
  const url = media.url ?? null;
  const file = media.file ?? media.meta?.fileId ?? null;
  const marker = file ?? url ?? '';
  if (!marker) return;

  const key = `${msgId}|${marker}`;
  if (seen.has(key)) return;
  if (priority === 'low' && failedKeys.has(key)) return;
  seen.add(key);

  const job: Job = { msgId, url, file, marker, meta: media.meta, resolve: resolve ?? null, priority };
  if (priority === 'high') {
    // 实时消息插到低优先级历史补拉之前，防止被陈旧过期媒体阻塞超时
    const lowIdx = queue.findIndex((j) => j.priority === 'low');
    if (lowIdx >= 0) queue.splice(lowIdx, 0, job);
    else queue.push(job);
  } else {
    queue.push(job);
  }
  dbRef = db;
  drain().catch((e) => logErr('[media] 队列异常:', e));
}

async function drain(): Promise<void> {
  if (running || !dbRef) return;
  running = true;
  try {
    while (queue.length) {
      const job = queue.shift() as Job;
      const key = `${job.msgId}|${job.marker}`;
      try {
        const local = await fetchToLocal(job, dbRef);
        if (local) {
          annotate(dbRef, job.msgId, job.marker, local);
        } else {
          logErr(`[media] 取不到，保留原始引用: ${job.marker.slice(0, 60)}`);
          if (failedKeys.size >= MAX_FAILED_CACHE) {
            const first = failedKeys.values().next().value;
            if (first) failedKeys.delete(first);
          }
          failedKeys.add(key);
        }
      } catch (e) {
        logErr('[media] 处理任务异常:', e);
      } finally {
        seen.delete(key);
      }
    }
  } finally {
    running = false;
  }
}

function preferredExtFor(job: Job): string | undefined {
  const name = job.meta?.fileName || job.file || '';
  const ext = path.extname(name).toLowerCase();
  if (/^\.[a-z0-9]{2,6}$/.test(ext)) return ext;
  const t = job.meta?.segType;
  if (t === 'image') return '.png';
  if (t === 'record') return '.silk';
  if (t === 'video') return '.mp4';
  if (t === 'file') return '.bin';
  return undefined;
}

export type MediaResolveStatus =
  | { status: 'ok'; id: string }
  | { status: 'oversized' }
  | { status: 'failed' };

/** 单次同步/入库前直接拉取单个媒体到本地，区分成功 / 单文件超限 / 失败 */
export async function resolveMediaToLocalEx(
  media: { url?: string | null; file?: string | null; meta?: MediaJobMeta },
  resolve?: MediaResolver,
  db?: DB,
): Promise<MediaResolveStatus> {
  const url = media.url ?? null;
  const file = media.file ?? media.meta?.fileId ?? null;
  const marker = file ?? url ?? '';
  if (!marker) return { status: 'failed' };
  return fetchToLocalEx(
    {
      msgId: 0,
      url,
      file,
      marker,
      meta: media.meta,
      resolve: resolve ?? null,
      priority: 'high',
    },
    db ?? null,
  );
}

/** 单次同步/入库前直接拉取单个媒体到本地，返回 media id 或 null */
export async function resolveMediaToLocal(
  media: { url?: string | null; file?: string | null; meta?: MediaJobMeta },
  resolve?: MediaResolver,
  db?: DB,
): Promise<string | null> {
  const r = await resolveMediaToLocalEx(media, resolve, db);
  return r.status === 'ok' ? r.id : null;
}

async function fetchToLocal(job: Job, db: DB | null = null): Promise<string | null> {
  const r = await fetchToLocalEx(job, db);
  return r.status === 'ok' ? r.id : null;
}

async function fetchToLocalEx(job: Job, db: DB | null = null): Promise<MediaResolveStatus> {
  const prefExt = preferredExtFor(job);
  const acc = job.meta?.account;
  const conv = job.meta?.conv;
  const maxBytes = db && acc && conv ? getEffectiveSingleLimit(db, acc, conv) : MAX_MEDIA_BYTES;

  const commitQuota = (id: string, size: number): MediaResolveStatus => {
    if (db && acc && conv) {
      recordConvMediaAndEvict(db, acc, conv, id, size);
    }
    return { status: 'ok', id };
  };

  // 0) 已经是 base64:// 数据（如虚拟账号或乐观写入的本地图片）：直接解码落盘
  if (job.file && job.file.startsWith('base64://')) {
    try {
      const buf = Buffer.from(job.file.slice('base64://'.length), 'base64');
      if (buf.length > maxBytes) {
        log(`[media-quota] ${acc ?? ''}/${conv ?? ''} 单文件超限 (${buf.length} > ${maxBytes})，跳过落盘`);
        return { status: 'oversized' };
      }
      if (buf.length > 0) {
        const id = saveMedia(buf, prefExt || '.png');
        log(`[media] 从 base64 落盘 ${id} (${Math.round(buf.length / 1024)} KB)`);
        return commitQuota(id, buf.length);
      }
    } catch {
      return { status: 'failed' };
    }
  }

  // 1) 驱动解析（本地缓存路径 或 新鲜下载 URL）
  if (job.file && job.resolve) {
    try {
      const p = await job.resolve(job.file, job.meta);
      if (p) {
        if (/^https?:\/\//i.test(p)) {
          const r = await downloadMedia(p, prefExt, maxBytes);
          if (r) {
            log(`[media] 从解析 URL 下载 ${r.id} (${Math.round(r.size / 1024)} KB)`);
            return commitQuota(r.id, r.size);
          }
        } else if (fs.existsSync(p)) {
          const st = fs.statSync(p);
          if (st.size > maxBytes) {
            log(`[media-quota] ${acc ?? ''}/${conv ?? ''} 本地缓存超单文件上限 (${st.size} > ${maxBytes})，跳过落盘`);
            return { status: 'oversized' };
          }
          if (st.size > 0) {
            const ext = path.extname(p).toLowerCase() || prefExt || '.bin';
            const saved = await saveMediaFromFile(p, ext, maxBytes);
            if (saved) {
              log(`[media] 从 QQ 缓存复制 ${saved.id} (${Math.round(saved.size / 1024)} KB)`);
              return commitQuota(saved.id, saved.size);
            }
          }
        }
      }
    } catch (e) {
      logErr('[media] 读缓存/解析媒体失败:', e);
    }
  }
  // 2) 原始 url（大概率已过期，兜底）
  if (job.url) {
    const r = await downloadMedia(job.url, prefExt, maxBytes);
    if (r) {
      log(`[media] 从 url 下载 ${r.id} (${Math.round(r.size / 1024)} KB)`);
      return commitQuota(r.id, r.size);
    }
  }
  return { status: 'failed' };
}

/** 把本地 id 写回该消息里对应的 segment */
function annotate(db: DB, msgId: number, marker: string, localId: string): void {
  try {
    const row = db.prepare('SELECT segments FROM msg WHERE id = ?').get(msgId) as
      | { segments: string }
      | undefined;
    if (!row) return;

    const segs = JSON.parse(row.segments || '[]') as {
      type: string;
      data?: Record<string, unknown>;
    }[];

    for (const s of segs) {
      if (!s.data || s.type === 'text') continue;
      if (s.data.local) continue;
      if (
        s.data.file === marker ||
        s.data.file_id === marker ||
        s.data.url === marker ||
        !marker
      ) {
        s.data.local = localId;
        db.prepare('UPDATE msg SET segments = ? WHERE id = ?').run(JSON.stringify(segs), msgId);
        return;
      }
    }
  } catch (e) {
    logErr('[media] 写回 segments 失败:', e);
  }
}

/**
 * 启动时补历史：还没 local 的消息重新排一遍。
 * resolverFor 按账号给出解析器，因为 get_image/get_record/get_*_file_url 要走该账号的连接。
 */
export function backfillMedia(
  db: DB,
  resolverFor: (account: string) => MediaResolver | null,
  account?: string,
): number {
  const sql = account
    ? `SELECT m.id, m.account, m.conv, m.segments, c.type AS conv_type
       FROM msg m
       LEFT JOIN conv c ON c.account = m.account AND c.number = m.conv
       WHERE m.account = ?
         AND (m.segments LIKE '%"file"%' OR m.segments LIKE '%"url"%' OR m.segments LIKE '%"file_id"%')`
    : `SELECT m.id, m.account, m.conv, m.segments, c.type AS conv_type
       FROM msg m
       LEFT JOIN conv c ON c.account = m.account AND c.number = m.conv
       WHERE m.segments LIKE '%"file"%' OR m.segments LIKE '%"url"%' OR m.segments LIKE '%"file_id"%'`;
  const rows = (account ? db.prepare(sql).all(account) : db.prepare(sql).all()) as {
    id: number;
    account: string;
    conv: string;
    segments: string;
    conv_type: string | null;
  }[];

  let n = 0;
  for (const r of rows) {
    let segs: { type: string; data?: Record<string, unknown> }[];
    try {
      segs = JSON.parse(r.segments) as typeof segs;
    } catch {
      continue;
    }
    for (const s of segs) {
      if (s.type === 'text' || !s.data || s.data.local || s.data.evicted || s.data.skipped) continue;
      const url = typeof s.data.url === 'string' ? s.data.url : null;
      const file = typeof s.data.file === 'string' ? s.data.file : null;
      const fileId = typeof s.data.file_id === 'string' ? s.data.file_id : null;
      if (!url && !file && !fileId) continue;
      const fileHash = typeof s.data.file_hash === 'string' ? s.data.file_hash : null;
      const busid = typeof s.data.busid === 'number' ? s.data.busid : null;
      const fileName =
        (typeof s.data.name === 'string' && s.data.name) ||
        (typeof s.data.file === 'string' && s.data.file) ||
        null;
      enqueueMedia(
        db,
        r.id,
        {
          url,
          file: file ?? fileId,
          meta: {
            segType: s.type,
            account: r.account,
            file,
            fileId,
            fileHash,
            busid,
            fileName,
            url,
            convType: r.conv_type === 'group' ? 'group' : 'contact',
            conv: r.conv,
          },
        },
        resolverFor(r.account) ?? undefined,
        'low',
      );
      n++;
    }
  }
  return n;
}

export { mimeOf };
