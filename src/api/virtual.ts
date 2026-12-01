import type { DB } from '../db/index.js';
import { getAccount, insertAccount, type AccountRow } from '../db/account.js';
import { hasAnyAccountAcl, hasGlobalWildcardAcl } from '../perm.js';
import { ApiError } from '../util.js';
import { VIRTUAL_PREFIX } from '../routing.js';
import { requireAccount } from './helpers.js';
import type { Handler } from './types.js';

/**
 * 建一个虚拟账号（需全局 *,* ACL）。
 *
 * 虚拟账号不占 NapCat 实例、不需要扫码、不进 InstanceKeeper —— 它只是一份
 * 会话空间，消息由外部通过 send 投递，数据层负责存储和路由。
 */
export const createVirtualAccount: Handler = (ctx, principal, params) => {
  if (!hasGlobalWildcardAcl(ctx.cfg, principal.id)) {
    throw new ApiError('FORBIDDEN', 'create_virtual_account requires global (*, *) ACL');
  }
  const rawName = String(params.name ?? '').trim();
  const alias = String(params.alias ?? '').trim();

  // slug 只留安全字符，避免和 QQ 号 / 路径混淆
  const slug = rawName.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
    || ('a' + Date.now().toString(36));

  let number = VIRTUAL_PREFIX + slug;
  let i = 1;
  while (getAccount(ctx.db, number)) {
    number = VIRTUAL_PREFIX + slug + (++i);
  }

  insertAccount(ctx.db, {
    number,
    kind: 'virtual',
    alias: alias || slug,
    state: 'online',          // 虚拟账号没有上线/下线，恒为 online
    default_permission: 0,
    port: 0,
    dir_key: '',
  });

  const row = getAccount(ctx.db, number) as AccountRow;
  return { number: row.number, alias: row.alias, kind: row.kind, state: row.state };
};

/** 列出当前 key 可见的虚拟账号 */
export const listVirtualAccounts: Handler = (ctx, principal, params) => {
  const account = params.account ? requireAccount(params) : null;
  if (account) {
    if (!getAccount(ctx.db, account)) {
      throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
    }
    if (!hasAnyAccountAcl(ctx.cfg, principal.id, account)) {
      throw new ApiError('FORBIDDEN', `no permission on account ${account}`);
    }
  }
  const rows = ctx.db
    .prepare("SELECT number, alias, state FROM account WHERE kind = 'virtual' ORDER BY created_at")
    .all() as unknown as { number: string; alias: string; state: string }[];
  return rows.filter((r) => hasAnyAccountAcl(ctx.cfg, principal.id, r.number));
};
