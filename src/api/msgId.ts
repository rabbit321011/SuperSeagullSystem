import { getAccount } from '../db/account.js';
import { getConv } from '../db/conv.js';
import { findMsgByAnyId, hasMessageId } from '../db/msg.js';
import { ingestEvent } from '../napcat/ingest.js';
import type { MessageEvent } from '../napcat/types.js';
import { isVirtualGroupId, isVirtualNumber } from '../routing.js';
import { ApiError, logErr } from '../util.js';
import type { Ctx } from './types.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 主动拉取某个会话最近 count 条消息并触发乐观记录回填 */
async function pullHistoryForResolve(
  ctx: Ctx,
  account: string,
  conv: string,
  count = 10,
): Promise<void> {
  if (!ctx.sender.callAction) return;
  if (isVirtualNumber(conv) || isVirtualGroupId(conv)) return;
  const acc = getAccount(ctx.db, account);
  const c = getConv(ctx.db, account, conv);
  if (!acc || !c) return;

  const action = c.type === 'group' ? 'get_group_msg_history' : 'get_friend_msg_history';
  const params: Record<string, unknown> =
    c.type === 'group' ? { group_id: Number(conv), count } : { user_id: Number(conv), count };

  const res = await ctx.sender.callAction(account, action, params);
  if (!res.ok) return;

  const data = res.data;
  const list = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { messages?: unknown[] }).messages)
      ? (data as { messages: unknown[] }).messages
      : [];

  const selfId = Number(account);
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Partial<MessageEvent> & { user_id?: number; sender?: { user_id?: number } };
    const mid = m.message_id !== undefined && m.message_id !== null ? String(m.message_id) : '';
    if (!mid || hasMessageId(ctx.db, account, conv, mid)) continue;

    const senderUid = Number(m.user_id ?? m.sender?.user_id ?? 0);
    const isSelf = senderUid === selfId;
    const ev: MessageEvent = {
      post_type: isSelf ? 'message_sent' : 'message',
      time: Number(m.time ?? 0),
      self_id: selfId,
      message_type: c.type === 'group' ? 'group' : 'private',
      sub_type: m.sub_type ?? (c.type === 'group' ? 'normal' : 'friend'),
      message_id: Number(m.message_id ?? 0),
      user_id: isSelf ? selfId : senderUid || Number(conv),
      target_id: c.type === 'contact' ? Number(conv) : undefined,
      group_id: c.type === 'group' ? Number(conv) : undefined,
      message: m.message ?? [],
      raw_message: m.raw_message ?? '',
      sender: m.sender,
    };
    ingestEvent(
      ctx.db,
      {
        account,
        selfId,
        defaultPermission: acc.default_permission,
        dedupe: true,
      },
      ev,
    );
  }
}

/**
 * 代理 ID → 真实平台 message_id 懒解析器：
 *   1. 库里已有真 ID：立刻返回；
 *   2. 传入的就是纯数字真 ID 且库里无对应假 ID：原样返回（兼容老 ID）；
 *   3. 对应记录存在但真 ID 尚未回填：
 *      - 立即主动拉取该会话最近历史尝试回填；
 *      - 仍未命中则等待 3 秒（retryDelayMs）后再拉一次；
 *      - 依然失败则写错误日志并抛 PLATFORM_MSG_ID_UNRESOLVED，便于追踪局限性。
 */
export async function resolvePlatformMsgId(
  ctx: Ctx,
  account: string,
  rawId: string | number,
  opts: { retryDelayMs?: number } = {},
): Promise<string> {
  const input = String(rawId ?? '').trim();
  if (!input) throw new ApiError('BAD_PARAM', 'message_id is required');

  const row = findMsgByAnyId(ctx.db, account, input);
  if (row && row.message_id) {
    return row.message_id;
  }

  // 库里没这条记录：若是整数（含 NTQQ 有符号负数 message_id）则按已有真实 message_id 放行，兼容老调用
  if (!row) {
    if (/^-?\d+$/.test(input) && input !== '0') return input;
    throw new ApiError('NO_SUCH_MSG', `message ${input} not found for account ${account}`);
  }

  // 库里有假 ID 记录但尚未回填真 ID → 主动拉一次，不行等 3s 再试一次
  const started = Date.now();
  const delayMs = opts.retryDelayMs ?? 3000;

  await pullHistoryForResolve(ctx, account, row.conv, 10);
  const afterFirst = findMsgByAnyId(ctx.db, account, input);
  if (afterFirst?.message_id) {
    return afterFirst.message_id;
  }

  await sleep(delayMs);

  await pullHistoryForResolve(ctx, account, row.conv, 10);
  const afterSecond = findMsgByAnyId(ctx.db, account, input);
  if (afterSecond?.message_id) {
    return afterSecond.message_id;
  }

  const elapsed = Date.now() - started;
  logErr(
    `[id-resolve-fail] 假 ID 无法解析出真实 message_id: account=${account} conv=${row.conv} local_id=${row.local_id} elapsed=${elapsed}ms`,
  );
  throw new ApiError(
    'PLATFORM_MSG_ID_UNRESOLVED',
    `message ${input} has not received a real platform message_id after retry (${elapsed}ms)`,
  );
}
