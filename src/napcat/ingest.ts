import type { DB } from '../db/index.js';
import { getConv, upsertConv, type ConvType } from '../db/conv.js';
import { upsertForwardMsg } from '../db/forward.js';
import { bindOptimisticMsg, hasMessageId, insertMsg, markMsgRecalled } from '../db/msg.js';
import { upsertRequest } from '../db/request.js';
import { enqueueMedia, resolveMediaToLocalEx, type MediaResolver } from '../mediaQueue.js';
import { log, logErr } from '../util.js';
import type { MessageEvent, MessageSegment, NoticeEvent, OneBotEvent, RequestEvent } from './types.js';

/** segment 类型 → 展示占位符 */
const PLACEHOLDER: Record<string, string> = {
  face: '[表情]',
  image: '[图片]',
  record: '[语音]',
  video: '[视频]',
  file: '[文件]',
  at: '@',
  reply: '[回复]',
  forward: '[合并转发]',
  poke: '[戳一戳]',
  share: '[链接]',
  music: '[音乐]',
  xml: '[XML]',
  json: '[JSON]',
};

function renderSegments(segments: MessageSegment[]): { text: string; kind: string } {
  if (segments.length === 0) return { text: '', kind: 'text' };

  let text = '';
  const kinds = new Set<string>();

  for (const seg of segments) {
    if (seg.type === 'text') {
      const t = String((seg.data?.text as string | undefined) ?? '');
      text += t;
      continue;
    }
    kinds.add(seg.type);
    if (seg.type === 'at') {
      const qq = String((seg.data?.qq as string | undefined) ?? '');
      text += qq === 'all' ? '@全体成员' : `@${qq} `;
      continue;
    }
    text += PLACEHOLDER[seg.type] ?? `[${seg.type}]`;
  }

  let kind = 'text';
  if (kinds.size === 1) kind = [...kinds][0] as string;
  else if (kinds.size > 1) kind = 'mixed';

  return { text, kind };
}

function toSegments(message: MessageSegment[] | string): MessageSegment[] {
  if (typeof message === 'string') {
    return message ? [{ type: 'text', data: { text: message } }] : [];
  }
  return message;
}

/** 会话没有就建一个，已有就不动它的权限和名字 */
function ensureConv(
  db: DB,
  account: string,
  number: string,
  type: ConvType,
  defaultPermission: number,
): void {
  if (getConv(db, account, number)) return;
  upsertConv(db, { account, number, type, name: '', permission: defaultPermission });
}

export interface IngestOpts {
  account: string;
  selfId: number;
  defaultPermission: number;
  /** 把 segment 里的 file 换成 QQ 缓存里的本地路径 */
  resolveMedia?: MediaResolver;
  /** 把 forward segment 的 id 拉取成子消息列表（用于合并转发落库） */
  resolveForward?: (forwardId: string) => Promise<unknown[] | null>;
  /** 为 true 时按 (account, conv, message_id) 去重，已存在则跳过（历史补拉用） */
  dedupe?: boolean;
}

/**
 * 把一条 OneBot 事件落库。
 *
 * 单写路径：只有 message 和 message_sent 会写库。
 * 另外挡掉 `post_type === 'message' && user_id === self_id`，
 * 这类是自己发的消息，会以 message_sent 再来一次；不挡就会双写。
 */
export function ingestEvent(db: DB, opts: IngestOpts, ev: OneBotEvent): boolean {
  if (ev.post_type === 'request') {
    const req = ev as RequestEvent;
    const reqType = req.request_type === 'group' ? 'group' : req.request_type === 'friend' ? 'friend' : null;
    if (!reqType || !req.flag) return false;
    try {
      upsertRequest(db, {
        account: opts.account,
        request_type: reqType,
        sub_type: req.sub_type ?? '',
        flag: String(req.flag),
        user_id: req.user_id ? String(req.user_id) : '',
        group_id: req.group_id ? String(req.group_id) : '',
        invitor_id: req.invitor_id ? String(req.invitor_id) : '',
        comment: req.comment ?? '',
        platform_ts: req.time ? req.time * 1000 : 0,
      });
      log(
        `[request:${opts.account}] ${reqType}${req.sub_type ? `/${req.sub_type}` : ''} from=${req.user_id ?? ''} group=${req.group_id ?? ''} flag=${req.flag}`,
      );
    } catch (e) {
      logErr(`[request:${opts.account}] insert failed:`, e);
    }
    return false;
  }

  if (ev.post_type === 'notice') {
    const n = ev as NoticeEvent;
    if (
      (n.notice_type === 'group_recall' || n.notice_type === 'friend_recall') &&
      n.message_id !== undefined &&
      n.message_id !== null
    ) {
      markMsgRecalled(db, opts.account, String(n.message_id));
    }
    return false;
  }

  if (ev.post_type !== 'message' && ev.post_type !== 'message_sent') return false;
  const m = ev as MessageEvent;

  if (m.post_type === 'message' && String(m.user_id) === String(opts.selfId)) {
    return false;
  }

  const isGroup = m.message_type === 'group';
  const dir = m.post_type === 'message_sent' ? 'out' : 'in';

  // 私聊：收到的消息对方是 user_id；自己发出的消息对方是 target_id
  const peer = isGroup
    ? String(m.group_id ?? '')
    : dir === 'in'
      ? String(m.user_id)
      : String(m.target_id ?? m.user_id);

  if (!peer) return false;

  const type: ConvType = isGroup ? 'group' : 'contact';
  ensureConv(db, opts.account, peer, type, opts.defaultPermission);

  const segments = toSegments(m.message);
  const { text, kind } = renderSegments(segments);

  const fromId = dir === 'out' ? String(opts.selfId) : String(m.user_id);
  const fromName =
    dir === 'out'
      ? ''
      : (m.sender?.card || m.sender?.nickname || fromId);

  const messageId =
    m.message_id !== undefined && m.message_id !== null ? String(m.message_id) : '';
  const platformTs = m.time ? m.time * 1000 : 0;

  if (messageId && hasMessageId(db, opts.account, peer, messageId)) {
    return false;
  }

  // 自己发的消息（message_sent 或历史补拉中的 out）：优先原地回填乐观写入的假 ID 记录，避免双写
  if (dir === 'out' && messageId) {
    const boundId = bindOptimisticMsg(db, opts.account, peer, text, messageId, platformTs);
    if (boundId !== null) {
      // 若乐观写入时没有落盘本地媒体（例如发了非 base64 URL），用回声里的 segments 补齐并入队下载
      const existing = db.prepare('SELECT segments FROM msg WHERE id = ?').get(boundId) as
        | { segments: string }
        | undefined;
      if (existing && !existing.segments.includes('"local"') && segments.some((s) => s.type !== 'text')) {
        db.prepare('UPDATE msg SET segments = ? WHERE id = ?').run(JSON.stringify(segments), boundId);
        enqueueSegmentsMedia(db, boundId, segments, type, peer, opts);
      }
      return false;
    }
  }

  let inserted: { id: number; date: number; local_id: string };
  try {
    inserted = insertMsg(db, {
      account: opts.account,
      conv: peer,
      dir,
      kind,
      from_id: fromId,
      from_name: fromName,
      text,
      segments,
      message_id: messageId,
      platform_ts: platformTs,
    });
  } catch (e) {
    logErr(`[ingest:${opts.account}] insert failed:`, e);
    return false;
  }

  // 消息已经进库了，媒体和合并转发在后台慢慢拉，失败也不影响这条消息
  enqueueSegmentsMedia(db, inserted.id, segments, type, peer, opts);
  return true;
}

/**
 * 实时事件入库（等媒体落盘 OK 后再落库）：
 *   - 文本/非媒体消息：零延迟直接同步落库；
 *   - 含图片/语音/视频/文件的消息：先下载/拷贝落盘拿到 local id 再 insertMsg，
 *     确保 Agent 第一次 get(date) 就拿到完整本地文件，不会先滑过水位导致漏文件；
 *   - 单条消息总等待上限 30 秒，超时后未落盘的降级后台队列继续补，防止死链丢消息。
 */
export async function ingestEventAsync(
  db: DB,
  opts: IngestOpts,
  ev: OneBotEvent,
  mediaTimeoutMs = 30_000,
): Promise<boolean> {
  if (ev.post_type !== 'message' && ev.post_type !== 'message_sent') {
    return ingestEvent(db, opts, ev);
  }
  const m = ev as MessageEvent;
  if (m.post_type === 'message' && String(m.user_id) === String(opts.selfId)) {
    return false;
  }
  const isGroup = m.message_type === 'group';
  const dir = m.post_type === 'message_sent' ? 'out' : 'in';
  const peer = isGroup
    ? String(m.group_id ?? '')
    : dir === 'in'
      ? String(m.user_id)
      : String(m.target_id ?? m.user_id);
  if (!peer) return false;

  const messageId =
    m.message_id !== undefined && m.message_id !== null ? String(m.message_id) : '';
  if (messageId && hasMessageId(db, opts.account, peer, messageId)) {
    return false;
  }

  const rawSegments = toSegments(m.message);
  const type: ConvType = isGroup ? 'group' : 'contact';

  // 找出所有需要落盘的媒体段
  const mediaTargets: { idx: number; seg: MessageSegment }[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const s = rawSegments[i]!;
    if (s.type === 'text' || s.type === 'at' || s.type === 'reply' || s.type === 'face' || s.type === 'forward') {
      continue;
    }
    if (!s.data || s.data.local) continue;
    const hasRef =
      typeof s.data.url === 'string' ||
      typeof s.data.file === 'string' ||
      typeof s.data.file_id === 'string';
    if (hasRef) mediaTargets.push({ idx: i, seg: s });
  }

  if (mediaTargets.length === 0) {
    return ingestEvent(db, opts, ev);
  }

  // 克隆 segments 并在入库前先把媒体落盘写入 s.data.local（总超时兜底）
  const cloned: MessageSegment[] = rawSegments.map((s) => ({
    type: s.type,
    data: s.data ? { ...s.data } : undefined,
  }));

  const tasks = mediaTargets.map(async ({ idx, seg }) => {
    const url = typeof seg.data?.url === 'string' ? (seg.data.url as string) : null;
    const file = typeof seg.data?.file === 'string' ? (seg.data.file as string) : null;
    const fileId = typeof seg.data?.file_id === 'string' ? (seg.data.file_id as string) : null;
    const fileHash = typeof seg.data?.file_hash === 'string' ? (seg.data.file_hash as string) : null;
    const busid = typeof seg.data?.busid === 'number' ? (seg.data.busid as number) : null;
    const fileName =
      (typeof seg.data?.name === 'string' && (seg.data.name as string)) ||
      (typeof seg.data?.file === 'string' && (seg.data.file as string)) ||
      null;
    const res = await resolveMediaToLocalEx(
      {
        url,
        file: file ?? fileId,
        meta: {
          segType: seg.type,
          account: opts.account,
          file,
          fileId,
          fileHash,
          busid,
          fileName,
          url,
          convType: type,
          conv: peer,
        },
      },
      opts.resolveMedia,
      db,
    );
    if (res.status === 'ok' && cloned[idx]?.data) {
      cloned[idx]!.data!.local = res.id;
    } else if (res.status === 'oversized' && cloned[idx]?.data) {
      cloned[idx]!.data!.skipped = true;
    }
  });

  await Promise.race([
    Promise.allSettled(tasks),
    new Promise<void>((r) => {
      const t = setTimeout(r, mediaTimeoutMs);
      t.unref();
    }),
  ]);

  return ingestEvent(db, opts, { ...m, message: cloned });
}

function enqueueSegmentsMedia(
  db: DB,
  msgRowId: number,
  segments: MessageSegment[],
  type: ConvType,
  peer: string,
  opts: IngestOpts,
): void {
  for (const s of segments) {
    if (s.type === 'text' || s.data?.local || s.data?.evicted || s.data?.skipped) continue;
    if (s.type === 'forward' && opts.resolveForward) {
      const fid = s.data?.id !== undefined && s.data?.id !== null ? String(s.data.id) : '';
      if (fid) {
        opts
          .resolveForward(fid)
          .then((msgs) => {
            if (msgs) upsertForwardMsg(db, opts.account, fid, msgs);
          })
          .catch((e) => logErr(`[forward:${opts.account}] fetch ${fid} failed:`, e));
      }
      continue;
    }
    const url = typeof s.data?.url === 'string' ? (s.data.url as string) : null;
    const file = typeof s.data?.file === 'string' ? (s.data.file as string) : null;
    const fileId = typeof s.data?.file_id === 'string' ? (s.data.file_id as string) : null;
    if (url || file || fileId) {
      const fileHash = typeof s.data?.file_hash === 'string' ? (s.data.file_hash as string) : null;
      const busid = typeof s.data?.busid === 'number' ? (s.data.busid as number) : null;
      const fileName =
        (typeof s.data?.name === 'string' && (s.data.name as string)) ||
        (typeof s.data?.file === 'string' && (s.data.file as string)) ||
        null;
      enqueueMedia(
        db,
        msgRowId,
        {
          url,
          file: file ?? fileId,
          meta: {
            segType: s.type,
            account: opts.account,
            file,
            fileId,
            fileHash,
            busid,
            fileName,
            url,
            convType: type,
            conv: peer,
          },
        },
        opts.resolveMedia,
      );
    }
  }
}
