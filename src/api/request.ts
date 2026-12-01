import { randomBytes } from 'node:crypto';
import { getAccount } from '../db/account.js';
import { upsertConv } from '../db/conv.js';
import { addVGroupMember, getVGroup } from '../db/vgroup.js';
import {
  getRequestByFlag,
  getRequestById,
  listRequests,
  markRequestHandled,
  upsertRequest,
  type RequestState,
  type RequestType,
} from '../db/request.js';
import { ApiError } from '../util.js';
import { assertAccountAccess, requireAccount } from './helpers.js';
import { canAccess } from '../perm.js';
import type { Handler } from './types.js';

/**
 * send_friend_request(account, target_account | friend_qq_number | user_id, comment?)
 *
 * 发起本地好友申请（支持：虚拟↔虚拟、虚拟→本机QQ、本机QQ→虚拟、虚拟→自己）。
 * 会在目标账号的 request 表中生成一条 pending 好友申请，待目标方通过 handle_request 审批。
 */
export const sendFriendRequest: Handler = (ctx, principal, params) => {
  const from = requireAccount(params);
  const rawTarget = params.target_account ?? params.friend_qq_number ?? params.user_id;
  const to = rawTarget !== undefined && rawTarget !== null ? String(rawTarget).trim() : '';
  if (!to) throw new ApiError('BAD_PARAM', 'target_account is required');

  const fromAcc = getAccount(ctx.db, from);
  if (!fromAcc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${from} not found`);
  assertAccountAccess(ctx, principal, fromAcc);
  const toAcc = getAccount(ctx.db, to);
  if (!toAcc) throw new ApiError('NO_SUCH_ACCOUNT', `target account ${to} not found`);

  if (fromAcc.kind !== 'virtual' && toAcc.kind !== 'virtual') {
    throw new ApiError(
      'UNSUPPORTED_ACCOUNT',
      'send_friend_request currently applies to local virtual/QQ account pairs (at least one side must be virtual)',
    );
  }

  const comment = typeof params.comment === 'string' ? params.comment.trim() : '';
  const now = Date.now();
  const flag = `local:${from}:${to}:${now}:${randomBytes(4).toString('hex')}`;

  const row = upsertRequest(ctx.db, {
    account: to,
    request_type: 'friend',
    sub_type: '',
    flag,
    user_id: from,
    comment,
    platform_ts: now,
  });

  return {
    ok: true,
    id: row?.id ?? null,
    from,
    to,
    flag,
    state: 'pending',
  };
};

/**
 * list_request(account?, state?, request_type?, limit?)
 *
 * 列出好友申请 / 加群申请与邀请。
 *   - account 可选；传入时只查该账号，省略则查全部账号
 *   - state 可选：'pending' | 'approved' | 'rejected' | 'all'（默认 'pending'）
 *   - request_type 可选：'friend' | 'group'
 *   - limit 可选：默认 100，最大 500
 */
export const listRequest: Handler = (ctx, principal, params) => {
  let account: string | undefined;
  if (typeof params.account === 'string' && params.account.trim()) {
    account = params.account.trim();
    const acc = getAccount(ctx.db, account);
    if (!acc) {
      throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
    }
    assertAccountAccess(ctx, principal, acc);
  }

  let state: RequestState | 'all' = 'pending';
  if (typeof params.state === 'string' && params.state.trim()) {
    const s = params.state.trim().toLowerCase();
    if (s !== 'pending' && s !== 'approved' && s !== 'rejected' && s !== 'all') {
      throw new ApiError('BAD_PARAM', `invalid state: ${params.state}`);
    }
    state = s;
  }

  let reqType: RequestType | undefined;
  if (typeof params.request_type === 'string' && params.request_type.trim()) {
    const t = params.request_type.trim().toLowerCase();
    if (t !== 'friend' && t !== 'group') {
      throw new ApiError('BAD_PARAM', `invalid request_type: ${params.request_type}`);
    }
    reqType = t;
  }

  const limit = typeof params.limit === 'number' && Number.isFinite(params.limit) ? params.limit : 100;

  const rows = listRequests(ctx.db, { account, state, request_type: reqType, limit });
  if (account) return rows;
  return rows.filter((r) => {
    const a = getAccount(ctx.db, r.account);
    return a ? canAccess(ctx.cfg, principal, a.number, '*', a.default_permission) : false;
  });
};

/**
 * handle_request(id? | (account, flag, request_type), approve, reason?, remark?, sub_type?)
 *
 * 审批好友申请或加群申请/邀请：
 *   - 推荐传 list_request 返回的 id + approve (boolean)
 *   - 也可以直接传 account + flag + request_type ('friend'|'group') + approve
 */
export const handleRequest: Handler = async (ctx, principal, params) => {
  if (typeof params.approve !== 'boolean') {
    throw new ApiError('BAD_PARAM', 'approve (boolean) is required');
  }
  const approve = params.approve;
  const reason = typeof params.reason === 'string' ? params.reason : '';
  const remark = typeof params.remark === 'string' ? params.remark : '';

  let account = typeof params.account === 'string' ? params.account.trim() : '';
  let flag = typeof params.flag === 'string' ? params.flag.trim() : '';
  let reqType: RequestType | null = null;
  let subType = typeof params.sub_type === 'string' ? params.sub_type.trim() : '';
  let rowId: number | undefined;

  let fromUserId = '';
  let reqGroupId = '';

  if (typeof params.id === 'number' && Number.isInteger(params.id) && params.id > 0) {
    const row = getRequestById(ctx.db, params.id);
    if (!row) throw new ApiError('NO_SUCH_REQUEST', `request #${params.id} not found`);
    if (account && row.account !== account) {
      throw new ApiError('NO_SUCH_REQUEST', `request #${params.id} does not belong to ${account}`);
    }
    if (row.state !== 'pending') {
      throw new ApiError('ALREADY_HANDLED', `request #${row.id} is already ${row.state}`);
    }
    rowId = row.id;
    account = row.account;
    flag = row.flag;
    reqType = row.request_type;
    fromUserId = row.user_id;
    reqGroupId = row.group_id;
    if (!subType) subType = row.sub_type;
  } else {
    if (!account) throw new ApiError('BAD_PARAM', 'id or account is required');
    if (!flag) throw new ApiError('BAD_PARAM', 'id or flag is required');
    const existing = getRequestByFlag(ctx.db, account, flag);
    if (existing) {
      if (existing.state !== 'pending') {
        throw new ApiError('ALREADY_HANDLED', `request ${flag} is already ${existing.state}`);
      }
      rowId = existing.id;
      reqType = existing.request_type;
      fromUserId = existing.user_id;
      reqGroupId = existing.group_id;
      if (!subType) subType = existing.sub_type;
    } else {
      const rt = typeof params.request_type === 'string' ? params.request_type.trim().toLowerCase() : '';
      if (rt !== 'friend' && rt !== 'group') {
        throw new ApiError('BAD_PARAM', 'request_type ("friend" | "group") is required when request is not in db');
      }
      reqType = rt;
    }
  }

  const acc = getAccount(ctx.db, account);
  if (!acc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
  assertAccountAccess(ctx, principal, acc);

  const isLocalRequest = acc.kind === 'virtual' || flag.startsWith('local:');
  if (!isLocalRequest) {
    if (!ctx.sender.handleRequest) {
      throw new ApiError('NOT_SUPPORTED', 'current sender does not support request approval');
    }

    const res = await ctx.sender.handleRequest(account, {
      request_type: reqType,
      flag,
      approve,
      sub_type: subType || undefined,
      reason: reason || undefined,
      remark: remark || undefined,
    });

    if (!res.ok) {
      throw new ApiError('REQUEST_FAILED', res.detail || 'failed to handle request on platform');
    }
  }

  const nextState: 'approved' | 'rejected' = approve ? 'approved' : 'rejected';
  if (!rowId) {
    const inserted = upsertRequest(ctx.db, {
      account,
      request_type: reqType,
      sub_type: subType,
      flag,
    });
    rowId = inserted?.id;
  }
  markRequestHandled(ctx.db, account, flag, nextState, approve ? remark : reason);

  // 本地虚拟/QQ 好友申请同意后，自动为双方建立好友会话
  if (isLocalRequest && approve && reqType === 'friend' && fromUserId) {
    const fromAcc = getAccount(ctx.db, fromUserId);
    if (fromAcc) {
      upsertConv(ctx.db, {
        account: acc.number,
        number: fromAcc.number,
        type: 'contact',
        name: remark || fromAcc.alias || fromAcc.number,
        permission: acc.default_permission,
      });
      if (fromAcc.number !== acc.number) {
        upsertConv(ctx.db, {
          account: fromAcc.number,
          number: acc.number,
          type: 'contact',
          name: acc.alias || acc.number,
          permission: fromAcc.default_permission,
        });
      }
    }
  }

  // 本地虚拟群加群/邀请审批同意后，自动拉入虚拟群并建群会话
  if (isLocalRequest && approve && reqType === 'group' && reqGroupId) {
    const vg = getVGroup(ctx.db, reqGroupId);
    const joinerId = subType === 'invite' ? acc.number : fromUserId;
    const joinerAcc = joinerId ? getAccount(ctx.db, joinerId) : undefined;
    if (vg && joinerAcc) {
      addVGroupMember(ctx.db, vg.id, joinerAcc.number, 'member');
      upsertConv(ctx.db, {
        account: joinerAcc.number,
        number: vg.id,
        type: 'group',
        name: vg.name,
        permission: joinerAcc.default_permission,
      });
    }
  }

  return {
    ok: true,
    id: rowId ?? null,
    account,
    flag,
    request_type: reqType,
    state: nextState,
  };
};
