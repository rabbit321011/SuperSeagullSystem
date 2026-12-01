import type { Principal } from '../auth.js';
import type { AccountRow } from '../db/account.js';
import { canAccess } from '../perm.js';
import { ApiError } from '../util.js';
import type { Ctx, Params } from './types.js';

export function requireAccount(params: Params): string {
  const a = params.account;
  if (typeof a !== 'string' || !a) {
    throw new ApiError('NO_ACCOUNT', 'account is required');
  }
  return a;
}

export function requireConversation(params: Params): string {
  const c = params.conversation_number;
  if (typeof c !== 'string' || !c) {
    throw new ApiError('NO_CONV', 'conversation_number is required');
  }
  return c;
}

/** 账号级 ACL 校验：要求调用方对该账号的通配权限 >= 账号 default_permission */
export function assertAccountAccess(ctx: Ctx, principal: Principal, acc: AccountRow): void {
  if (!canAccess(ctx.cfg, principal, acc.number, '*', acc.default_permission)) {
    throw new ApiError('FORBIDDEN', `no permission on account ${acc.number}`);
  }
}
