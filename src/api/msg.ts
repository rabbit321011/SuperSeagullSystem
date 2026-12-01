import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAccount, type AccountRow } from '../db/account.js';
import { getConv, listConvs, upsertConv } from '../db/conv.js';
import { getEffectiveSingleLimit, recordConvMediaAndEvict } from '../db/convMedia.js';
import { findMsgByAnyId, insertMsg, queryMsgs } from '../db/msg.js';
import { getVGroup, getVGroupMember, listVGroupMembers } from '../db/vgroup.js';
import { saveMedia } from '../media.js';
import {
  buildSegment,
  normalizeOutboundSegments,
  normalizeOutKind,
  type OutKind,
  type Segment,
} from '../outbound.js';
import { canAccess } from '../perm.js';
import { assertRouting, convAllowed, isVirtualGroupId } from '../routing.js';
import { ApiError } from '../util.js';
import { requireAccount, requireConversation } from './helpers.js';
import { resolvePlatformMsgId } from './msgId.js';
import type { DB } from '../db/index.js';
import type { Ctx, Handler } from './types.js';

/**
 * get(account, conversation_number 可空, date 可空)
 *   - date 为 null：返回全部
 *   - conversation_number 为 null：返回该账号所有会话中 key 有权限的那些
 * 用 recv_at > date，因为 recv_at 在库里是账号内严格递增的，不会漏也不会重复。
 */
export const getMessages: Handler = (ctx, principal, params) => {
  const account = requireAccount(params);
  const acc = getAccount(ctx.db, account);
  if (!acc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);

  const conv = params.conversation_number ?? null;
  let date: number | null = null;
  if (params.date !== undefined && params.date !== null) {
    if (typeof params.date !== 'number' || !Number.isFinite(params.date)) {
      throw new ApiError('BAD_PARAM', 'date must be a finite number or null');
    }
    date = params.date;
  }

  if (conv !== null) {
    const c = getConv(ctx.db, account, conv);
    if (!c) throw new ApiError('NO_SUCH_CONV', `conversation ${conv} not found`);
    if (!canAccess(ctx.cfg, principal, account, conv, c.permission)) {
      throw new ApiError('FORBIDDEN', `no permission on conversation ${conv}`);
    }
    return { messages: queryMsgs(ctx.db, account, conv, date, null) };
  }

  const allowed = new Set(
    listConvs(ctx.db, account)
      .filter((c) => convAllowed(acc, c.number))
      .filter((c) => canAccess(ctx.cfg, principal, account, c.number, c.permission))
      .map((c) => c.number),
  );
  return { messages: queryMsgs(ctx.db, account, null, date, allowed) };
};

/* ---------------- 虚拟账号之间的投递 ---------------- */

function guessExt(b64: string): string {
  const head = Buffer.from(b64.slice(0, 24), 'base64');
  if (head[0] === 0xff && head[1] === 0xd8) return '.jpg';
  if (head[0] === 0x89 && head[1] === 0x50) return '.png';
  if (head[0] === 0x47 && head[1] === 0x49) return '.gif';
  if (head[0] === 0x52 && head[1] === 0x49) return '.webp';
  return '.bin';
}

/** 把出站媒体段尽量落盘为本地 local id（遵守该会话单文件上限并记账淘汰），或补齐 url */
function persistOutboundMediaSegment(
  db: DB,
  account: string,
  conv: string,
  s: Segment,
): { seg: Segment; media?: { id: string; size: number } } {
  if (s.type === 'text' || s.type === 'at' || s.type === 'reply' || s.type === 'face' || s.type === 'forward') {
    return { seg: s };
  }
  const file = typeof s.data?.file === 'string' ? (s.data.file as string) : '';
  if (!file) return { seg: s };

  const limit = getEffectiveSingleLimit(db, account, conv);

  if (file.startsWith('base64://')) {
    const b64 = file.slice('base64://'.length);
    const buf = Buffer.from(b64, 'base64');
    if (buf.length > 0 && buf.length <= limit) {
      const id = saveMedia(buf, guessExt(b64));
      recordConvMediaAndEvict(db, account, conv, id, buf.length);
      return { seg: { type: s.type, data: { local: id } }, media: { id, size: buf.length } };
    }
    return { seg: s };
  }
  if (/^https?:\/\//i.test(file)) {
    return { seg: { type: s.type, data: { ...s.data, file, url: file } } };
  }
  try {
    const localPath = file.startsWith('file://') ? fileURLToPath(file) : file;
    if (localPath && fs.existsSync(localPath) && fs.statSync(localPath).isFile()) {
      const st = fs.statSync(localPath);
      if (st.size > 0 && st.size <= limit) {
        const buf = fs.readFileSync(localPath);
        const ext = path.extname(localPath).toLowerCase() || '.bin';
        const id = saveMedia(buf, ext);
        recordConvMediaAndEvict(db, account, conv, id, buf.length);
        return { seg: { type: s.type, data: { local: id } }, media: { id, size: buf.length } };
      }
    }
  } catch {
    /* 本地路径无效或不可读，保留原始引用 */
  }
  return { seg: s };
}

/**
 * 虚拟 → 虚拟：数据层只做存储和路由，不经过 NapCat。
 * 一条消息写两行（发送方 out、接收方 in），两边各自按自己的视角读，
 * 所以 get / list_conversation / 未读水位全都不用改。
 */
function deliverVirtual(
  db: DB,
  from: AccountRow,
  to: AccountRow,
  kind: OutKind,
  content: string,
): { state: 'sent'; message_id: string } {
  if (!getConv(db, from.number, to.number)) {
    upsertConv(db, {
      account: from.number, number: to.number, type: 'contact',
      name: to.alias || to.number, permission: from.default_permission,
    });
  }
  if (!getConv(db, to.number, from.number)) {
    upsertConv(db, {
      account: to.number, number: from.number, type: 'contact',
      name: from.alias || from.number, permission: to.default_permission,
    });
  }

  let text = content;
  let segments: { type: string; data: Record<string, unknown> }[];
  const savedMedia: { id: string; size: number }[] = [];

  if (kind === 'text') {
    segments = [{ type: 'text', data: { text: content } }];
  } else {
    const r = persistOutboundMediaSegment(db, from.number, to.number, buildSegment(kind, content));
    segments = [r.seg];
    if (r.media) savedMedia.push(r.media);
    text = kind === 'image' ? '[图片]' : kind === 'record' ? '[语音]' : kind === 'video' ? '[视频]' : '[文件]';
  }

  const fromName = from.alias || from.number;

  const now = Date.now();
  const outInserted = insertMsg(db, {
    account: from.number, conv: to.number, dir: 'out', kind,
    from_id: from.number, from_name: fromName, text, segments, platform_ts: now, state: 'sent',
  });
  if (from.number !== to.number) {
    for (const m of savedMedia) {
      recordConvMediaAndEvict(db, to.number, from.number, m.id, m.size);
    }
    insertMsg(db, {
      account: to.number, conv: from.number, dir: 'in', kind,
      from_id: from.number, from_name: fromName, text, segments,
      local_id: outInserted.local_id, platform_ts: now, state: 'sent',
    });
  }

  return { state: 'sent' as const, message_id: outInserted.local_id };
}

function deliverVirtualSegments(
  db: DB,
  from: AccountRow,
  to: AccountRow,
  segments: Segment[],
): { state: 'sent'; message_id: string } {
  if (!getConv(db, from.number, to.number)) {
    upsertConv(db, {
      account: from.number, number: to.number, type: 'contact',
      name: to.alias || to.number, permission: from.default_permission,
    });
  }
  if (!getConv(db, to.number, from.number)) {
    upsertConv(db, {
      account: to.number, number: from.number, type: 'contact',
      name: from.alias || from.number, permission: to.default_permission,
    });
  }

  const saved: Segment[] = [];
  const savedMedia: { id: string; size: number }[] = [];
  let text = '';
  const kinds = new Set<string>();
  for (const s of segments) {
    if (s.type === 'text') {
      const t = String(s.data.text ?? '');
      text += t;
      saved.push(s);
    } else if (s.type === 'at') {
      const qq = String(s.data.qq ?? '');
      text += qq === 'all' ? '@全体成员' : `@${qq} `;
      kinds.add('at');
      saved.push(s);
    } else if (s.type === 'reply') {
      text += '[回复]';
      kinds.add('reply');
      saved.push(s);
    } else {
      kinds.add(s.type);
      const r = persistOutboundMediaSegment(db, from.number, to.number, s);
      saved.push(r.seg);
      if (r.media) savedMedia.push(r.media);
      text += s.type === 'image' ? '[图片]' : s.type === 'record' ? '[语音]' : s.type === 'video' ? '[视频]' : '[文件]';
    }
  }
  const kind = kinds.size === 0 ? 'text' : kinds.size === 1 ? [...kinds][0]! : 'mixed';
  const fromName = from.alias || from.number;

  const now = Date.now();
  const outInserted = insertMsg(db, {
    account: from.number, conv: to.number, dir: 'out', kind,
    from_id: from.number, from_name: fromName, text, segments: saved, platform_ts: now, state: 'sent',
  });
  if (from.number !== to.number) {
    for (const m of savedMedia) {
      recordConvMediaAndEvict(db, to.number, from.number, m.id, m.size);
    }
    insertMsg(db, {
      account: to.number, conv: from.number, dir: 'in', kind,
      from_id: from.number, from_name: fromName, text, segments: saved,
      local_id: outInserted.local_id, platform_ts: now, state: 'sent',
    });
  }
  return { state: 'sent', message_id: outInserted.local_id };
}

/** 渲染即将发出的 segments，供乐观落库写入 text / kind（与 ingest.ts 保持一致便于回填匹配） */
function renderOutboundSegments(segments: Segment[]): { text: string; kind: string } {
  const placeholder: Record<string, string> = {
    face: '[表情]',
    image: '[图片]',
    record: '[语音]',
    video: '[视频]',
    file: '[文件]',
    reply: '[回复]',
    forward: '[合并转发]',
  };
  let text = '';
  const kinds = new Set<string>();
  for (const s of segments) {
    if (s.type === 'text') {
      text += String(s.data.text ?? '');
      continue;
    }
    kinds.add(s.type);
    if (s.type === 'at') {
      const qq = String(s.data.qq ?? '');
      text += qq === 'all' ? '@全体成员' : `@${qq} `;
      continue;
    }
    text += placeholder[s.type] ?? `[${s.type}]`;
  }
  const kind = kinds.size === 0 ? 'text' : kinds.size === 1 ? [...kinds][0]! : 'mixed';
  return { text, kind };
}

/** 把 segments 里的 reply 代理 ID 解析成真实平台 message_id */
async function resolveReplySegments(
  ctx: Ctx,
  account: string,
  segments: Segment[],
): Promise<Segment[]> {
  const out: Segment[] = [];
  for (const s of segments) {
    if (s.type === 'reply' && s.data.id !== undefined && s.data.id !== null) {
      const realId = await resolvePlatformMsgId(ctx, account, String(s.data.id));
      out.push({ type: 'reply', data: { ...s.data, id: realId } });
    } else {
      out.push(s);
    }
  }
  return out;
}

/**
 * 乐观/即时写入：
 *   - 若协议端已直接返回真实 messageId：先查是否已被 WS message_sent 回声抢跑落库，
 *     已存在则直接复用返回（彻底防双写）；不存在则直接以真 message_id 落库（后续回声幂等跳过）。
 *   - 若未返回真 messageId（老驱动/mock）：落库并分配假 ID（m:<id>），待回声或补拉回填。
 */
function recordOptimisticOut(
  db: DB,
  account: string,
  conv: string,
  segments: Segment[],
  realMessageId?: string,
): string {
  if (realMessageId) {
    const existing = findMsgByAnyId(db, account, realMessageId);
    if (existing) {
      return existing.local_id || existing.message_id || realMessageId;
    }
  }
  const saved: Segment[] = segments.map((s) => persistOutboundMediaSegment(db, account, conv, s).seg);
  const { text, kind } = renderOutboundSegments(saved);
  const inserted = insertMsg(db, {
    account,
    conv,
    dir: 'out',
    kind,
    from_id: account,
    from_name: '',
    text,
    segments: saved,
    message_id: realMessageId ?? '',
    platform_ts: Date.now(),
    state: 'sent',
  });
  return inserted.local_id;
}

/** 虚拟群广播：群内每个成员各自落一条 msg（发送者 dir=out，其余成员 dir=in） */
function deliverVirtualGroupSegments(
  db: DB,
  from: AccountRow,
  groupId: string,
  segments: Segment[],
): { state: 'sent'; message_id: string } {
  const g = getVGroup(db, groupId);
  if (!g) throw new ApiError('NO_SUCH_GROUP', `virtual group ${groupId} not found`);
  const selfMember = getVGroupMember(db, groupId, from.number);
  if (!selfMember) {
    throw new ApiError('FORBIDDEN', `account ${from.number} is not a member of ${groupId}`);
  }

  const persisted = segments.map((s) => persistOutboundMediaSegment(db, from.number, groupId, s));
  const saved: Segment[] = persisted.map((p) => p.seg);
  const savedMedia = persisted.flatMap((p) => (p.media ? [p.media] : []));

  const { text, kind } = renderOutboundSegments(saved);
  const fromName = selfMember.card || from.alias || from.number;
  const now = Date.now();
  const members = listVGroupMembers(db, groupId);

  // 先落发送方，拿到共享 local_id，再广播给其余成员，确保 reply_to 与 delete_msg 跨端一致
  upsertConv(db, {
    account: from.number,
    number: groupId,
    type: 'group',
    name: g.name,
    permission: from.default_permission,
  });
  const outInserted = insertMsg(db, {
    account: from.number,
    conv: groupId,
    dir: 'out',
    kind,
    from_id: from.number,
    from_name: fromName,
    text,
    segments: saved,
    platform_ts: now,
    state: 'sent',
  });

  for (const m of members) {
    if (m.account === from.number) continue;
    const mAcc = getAccount(db, m.account);
    if (!mAcc) continue;
    upsertConv(db, {
      account: m.account,
      number: groupId,
      type: 'group',
      name: g.name,
      permission: mAcc.default_permission,
    });
    for (const med of savedMedia) {
      recordConvMediaAndEvict(db, m.account, groupId, med.id, med.size);
    }
    insertMsg(db, {
      account: m.account,
      conv: groupId,
      dir: 'in',
      kind,
      from_id: from.number,
      from_name: fromName,
      text,
      segments: saved,
      local_id: outInserted.local_id,
      platform_ts: now,
      state: 'sent',
    });
  }

  return { state: 'sent', message_id: outInserted.local_id };
}

/**
 * send(account, conversation_number, segments | (current_type, current, reply_to?, at?))
 *
 * 支持两种传参方式：
 *   1. segments 数组：[{ type: "reply", id: "..." }, { type: "at", qq: "..." }, { type: "text", text: "..." }, ...]
 *   2. 单段简写：current_type (text/image/record/file/video) + current，可选附带 reply_to / at
 * 发出成功后立即乐观落库并返回假 ID（message_id: "m:<id>"），真 ID 由回声/补拉延迟回填。
 */
export const sendMessage: Handler = async (ctx, principal, params) => {
  const account = requireAccount(params);
  const conv = requireConversation(params);

  const acc = getAccount(ctx.db, account);
  if (!acc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);

  // 路由校验：虚拟只能发虚拟，QQ 只能发 QQ
  const peer = assertRouting(ctx.db, acc, conv);

  // 虚拟账号/虚拟群的会话可能是第一次出现，先补一行再判权限
  let c = getConv(ctx.db, account, conv);
  if (!c && peer) {
    upsertConv(ctx.db, {
      account, number: conv, type: 'contact',
      name: peer.alias || peer.number, permission: acc.default_permission,
    });
    c = getConv(ctx.db, account, conv);
  } else if (!c && isVirtualGroupId(conv) && getVGroupMember(ctx.db, conv, account)) {
    const vg = getVGroup(ctx.db, conv);
    if (vg) {
      upsertConv(ctx.db, {
        account, number: conv, type: 'group',
        name: vg.name, permission: acc.default_permission,
      });
      c = getConv(ctx.db, account, conv);
    }
  }
  if (!c) throw new ApiError('NO_SUCH_CONV', `conversation ${conv} not found`);
  if (!canAccess(ctx.cfg, principal, account, conv, c.permission)) {
    throw new ApiError('FORBIDDEN', `no permission on conversation ${conv}`);
  }

  // 方式 1：直接传 segments 数组
  if (Array.isArray(params.segments)) {
    const segs = normalizeOutboundSegments(params.segments);
    if (segs.length === 0) throw new ApiError('EMPTY', 'segments is empty');
    if (isVirtualGroupId(conv)) {
      return deliverVirtualGroupSegments(ctx.db, acc, conv, segs);
    }
    if (peer) {
      return deliverVirtualSegments(ctx.db, acc, peer, segs);
    }
    const resolvedSegs = await resolveReplySegments(ctx, account, segs);
    let state: 'sent' | 'queued' | 'failed';
    let realMid: string | undefined;
    if (ctx.sender.sendSegmentsEx) {
      const r = await ctx.sender.sendSegmentsEx(account, conv, c.type, resolvedSegs);
      state = r.state;
      realMid = r.messageId;
    } else if (ctx.sender.sendSegments) {
      state = await ctx.sender.sendSegments(account, conv, c.type, resolvedSegs);
    } else {
      const first = resolvedSegs[0]!;
      const kind = normalizeOutKind(first.type) ?? 'text';
      const content = kind === 'text' ? String(first.data.text ?? '') : String(first.data.file ?? '');
      state = await ctx.sender.sendMessage(account, conv, c.type, kind, content);
    }
    if (state === 'sent') {
      const message_id = recordOptimisticOut(ctx.db, account, conv, resolvedSegs, realMid);
      return { state, message_id };
    }
    return { state };
  }

  // 方式 2：current_type + current（可选附带 reply_to / at）
  const currentType = params.current_type ?? 'text';
  const content = params.current ?? '';
  const kind = normalizeOutKind(currentType);
  if (!kind) throw new ApiError('BAD_TYPE', `unknown current_type: ${currentType}`);
  if (!content) throw new ApiError('EMPTY', 'current is empty');

  const prefix: Segment[] = [];
  if (params.reply_to !== undefined && params.reply_to !== null && String(params.reply_to).trim()) {
    prefix.push({ type: 'reply', data: { id: String(params.reply_to).trim() } });
  }
  if (Array.isArray(params.at)) {
    for (const u of params.at) {
      const qq = String(u ?? '').trim();
      if (qq) prefix.push({ type: 'at', data: { qq } });
    }
  }

  const fullSegs = [...prefix, buildSegment(kind, content)];
  if (isVirtualGroupId(conv)) {
    return deliverVirtualGroupSegments(ctx.db, acc, conv, fullSegs);
  }
  if (peer) {
    return prefix.length > 0
      ? deliverVirtualSegments(ctx.db, acc, peer, fullSegs)
      : deliverVirtual(ctx.db, acc, peer, kind, content);
  }

  let state: 'sent' | 'queued' | 'failed';
  let realMid: string | undefined;
  let storedSegs = fullSegs;
  if (ctx.sender.sendSegmentsEx) {
    storedSegs = prefix.length > 0 ? await resolveReplySegments(ctx, account, fullSegs) : fullSegs;
    const r = await ctx.sender.sendSegmentsEx(account, conv, c.type, storedSegs);
    state = r.state;
    realMid = r.messageId;
  } else if (prefix.length > 0 && ctx.sender.sendSegments) {
    storedSegs = await resolveReplySegments(ctx, account, fullSegs);
    state = await ctx.sender.sendSegments(account, conv, c.type, storedSegs);
  } else {
    state = await ctx.sender.sendMessage(account, conv, c.type, kind, content);
  }

  if (state === 'sent') {
    const message_id = recordOptimisticOut(ctx.db, account, conv, storedSegs, realMid);
    return { state, message_id };
  }
  return { state };
};
