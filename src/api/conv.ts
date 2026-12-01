import { getAccount } from '../db/account.js';
import { getConv, listConvs, setConvMediaLimits } from '../db/conv.js';
import { evictConvMedia, getConvMediaBytes } from '../db/convMedia.js';
import { canAccess } from '../perm.js';
import { convAllowed } from '../routing.js';
import { ApiError } from '../util.js';
import { requireAccount, requireConversation } from './helpers.js';
import type { Handler } from './types.js';

/**
 * list_conversation
 * 只返回 key 有权限的会话；不带最后一条消息内容，只带 last_date。
 */
export const listConversation: Handler = (ctx, principal, params) => {
  const account = requireAccount(params);
  const acc = getAccount(ctx.db, account);
  if (!acc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);

  const out = [];
  for (const c of listConvs(ctx.db, account)) {
    if (!convAllowed(acc, c.number)) continue;
    if (!canAccess(ctx.cfg, principal, account, c.number, c.permission)) continue;
    out.push({
      type: c.type,
      name: c.name,
      number: c.number,
      permission: c.permission,
      last_date: c.last_date,
      max_media_bytes: c.max_media_bytes ?? 0,
      max_single_media_bytes: c.max_single_media_bytes ?? 0,
    });
  }
  return out;
};

/**
 * set_conv_media_limit(account, conversation_number, max_media_bytes?, max_single_media_bytes?)
 *
 * 控制单个会话的：
 *   - max_media_bytes：该会话最大可下载媒体总体积（字节，0 = 不限；超额时按时间从早到晚淘汰）
 *   - max_single_media_bytes：该会话单个最大可下载文件体积（字节，0 = 沿用全局 5GB）
 */
export const setConvMediaLimit: Handler = (ctx, principal, params) => {
  const account = requireAccount(params);
  const conv = requireConversation(params);
  const acc = getAccount(ctx.db, account);
  if (!acc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);

  const c = getConv(ctx.db, account, conv);
  if (!c) throw new ApiError('NO_SUCH_CONV', `conversation ${conv} not found`);
  if (!canAccess(ctx.cfg, principal, account, conv, c.permission)) {
    throw new ApiError('FORBIDDEN', `no permission on conversation ${conv}`);
  }

  let maxTotal: number | undefined;
  let maxSingle: number | undefined;

  if (params.max_media_bytes !== undefined) {
    if (
      typeof params.max_media_bytes !== 'number' ||
      !Number.isFinite(params.max_media_bytes) ||
      params.max_media_bytes < 0
    ) {
      throw new ApiError('BAD_PARAM', 'max_media_bytes must be a non-negative integer');
    }
    maxTotal = Math.trunc(params.max_media_bytes);
  }
  if (params.max_single_media_bytes !== undefined) {
    if (
      typeof params.max_single_media_bytes !== 'number' ||
      !Number.isFinite(params.max_single_media_bytes) ||
      params.max_single_media_bytes < 0
    ) {
      throw new ApiError('BAD_PARAM', 'max_single_media_bytes must be a non-negative integer');
    }
    maxSingle = Math.trunc(params.max_single_media_bytes);
  }
  if (maxTotal === undefined && maxSingle === undefined) {
    throw new ApiError('BAD_PARAM', 'at least one of max_media_bytes or max_single_media_bytes is required');
  }

  setConvMediaLimits(ctx.db, account, conv, {
    max_media_bytes: maxTotal,
    max_single_media_bytes: maxSingle,
  });

  const { evicted, currentBytes } = evictConvMedia(ctx.db, account, conv);
  const updated = getConv(ctx.db, account, conv)!;
  return {
    ok: true,
    account,
    conversation_number: conv,
    max_media_bytes: updated.max_media_bytes,
    max_single_media_bytes: updated.max_single_media_bytes,
    current_bytes: currentBytes ?? getConvMediaBytes(ctx.db, account, conv),
    evicted,
  };
};
