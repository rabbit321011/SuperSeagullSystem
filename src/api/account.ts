import fs from 'node:fs';
import path from 'node:path';
import { deleteAccount as deleteAccountRow, getAccount, listAccounts } from '../db/account.js';
import { hasAnyAccountAcl, hasGlobalWildcardAcl } from '../perm.js';
import { ApiError, logErr } from '../util.js';
import { assertAccountAccess, requireAccount } from './helpers.js';
import type { Handler } from './types.js';

/** list_account：只返回当前 key 在 ACL 范围内可见的账号 */
export const listAccount: Handler = (ctx, principal) => {
  return listAccounts(ctx.db)
    .filter((a) => hasAnyAccountAcl(ctx.cfg, principal.id, a.number))
    .map((a) => ({
      number: a.number,
      alias: a.alias,
      state: a.state,
      kind: a.kind,
    }));
};

/** list_enable_client：列出当前所有已启用的 QQ 兼容层客户端 */
export const listEnableClient: Handler = (ctx) => {
  return ctx.clients ? ctx.clients.listEnabled() : [];
};

/** status(account)：当前状态 + 进入该状态的时间（需对该账号有 ACL 权限） */
export const status: Handler = (ctx, principal, params) => {
  const account = requireAccount(params);
  const a = getAccount(ctx.db, account);
  if (!a) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
  if (!hasAnyAccountAcl(ctx.cfg, principal.id, account)) {
    throw new ApiError('FORBIDDEN', `no permission on account ${account}`);
  }
  return { state: a.state, since: a.state_since };
};

/**
 * signin(client?)：二维码和任何账号都无关，谁扫谁就成了这个实例的号。
 * client 可选指定已启用的客户端名（默认 'auto' 自动选择）。
 */
export const signin: Handler = async (ctx, principal, params) => {
  if (!hasGlobalWildcardAcl(ctx.cfg, principal.id)) {
    throw new ApiError('FORBIDDEN', 'signin requires global (*, *) ACL');
  }
  const client = typeof params.client === 'string' && params.client.trim()
    ? params.client.trim()
    : 'auto';
  const { qrcode, signin_id, client: resolvedClient } = await ctx.signin.start(principal, client);
  return resolvedClient ? { QRcode: qrcode, signin_id, client: resolvedClient } : { QRcode: qrcode, signin_id };
};

/** signin_poll(signin_id)：waiting | error | timeout | ok{qq_number} | duplicate */
export const signinPoll: Handler = (ctx, principal, params) => {
  if (!hasGlobalWildcardAcl(ctx.cfg, principal.id)) {
    throw new ApiError('FORBIDDEN', 'signin_poll requires global (*, *) ACL');
  }
  const id = params.signin_id;
  if (typeof id !== 'string' || !id) {
    throw new ApiError('NO_SIGNIN_ID', 'signin_id is required');
  }
  return ctx.signin.poll(id);
};

/** kill_signin(signin_id)：仅 waiting 状态可杀 */
export const killSignin: Handler = (ctx, principal, params) => {
  if (!hasGlobalWildcardAcl(ctx.cfg, principal.id)) {
    throw new ApiError('FORBIDDEN', 'kill_signin requires global (*, *) ACL');
  }
  const id = params.signin_id;
  if (typeof id !== 'string' || !id) {
    throw new ApiError('NO_SIGNIN_ID', 'signin_id is required');
  }
  return { ok: ctx.signin.kill(id) };
};

/**
 * delete_account(account)：删除一个账号（支持 QQ 账号和虚拟账号）。
 *   1. 先停掉该账号运行中的协议端实例、断开 WS 连接；
 *   2. 清理数据库里的 msg / conv / account 记录；
 *   3. 删除 accounts/<dir_key>/ 目录（如果有）。
 */
export const deleteAccount: Handler = async (ctx, principal, params) => {
  const account = requireAccount(params);
  const acc = getAccount(ctx.db, account);
  if (!acc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
  assertAccountAccess(ctx, principal, acc);

  if (acc.kind === 'qq' && ctx.clients?.stopAccount) {
    try {
      await ctx.clients.stopAccount(account);
    } catch (e) {
      logErr(`[delete_account:${account}] 停止实例失败:`, e);
    }
  }

  deleteAccountRow(ctx.db, account);

  let dirRemoved = false;
  const dirKey = acc.dir_key;
  if (dirKey && ctx.accountsRoot && !dirKey.includes('/') && !dirKey.includes('\\') && dirKey !== '..') {
    const target = path.join(ctx.accountsRoot, dirKey);
    if (fs.existsSync(target)) {
      try {
        fs.rmSync(target, { recursive: true, force: true });
        dirRemoved = true;
      } catch (e) {
        logErr(`[delete_account:${account}] 删除目录 ${target} 失败:`, e);
      }
    }
  }

  return { ok: true, account, dir_removed: dirRemoved };
};
