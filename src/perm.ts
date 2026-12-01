import type { Config } from './config.js';
import type { Principal } from './auth.js';

/**
 * 判断 key 是否被 acl 授权访问 (account, conv)。
 * acl 里的 account / conv 可以是字面值也可以是 '*'。
 */
export function hasAclRule(
  cfg: Config,
  keyId: string,
  account: string,
  conv: string,
): boolean {
  const order: Array<[string, string]> = [
    [account, conv],
    [account, '*'],
    ['*', conv],
    ['*', '*'],
  ];
  for (const [a, c] of order) {
    if (cfg.acl.some((r) => r.key === keyId && r.account === a && r.conv === c)) {
      return true;
    }
  }
  return false;
}

/** key 是否在 acl 中对该账号有任意可见规则（含精确会话、账号通配、全局通配） */
export function hasAnyAccountAcl(cfg: Config, keyId: string, account: string): boolean {
  return cfg.acl.some(
    (r) => r.key === keyId && (r.account === '*' || r.account === account),
  );
}

/** key 是否拥有全局通配 (*, *) ACL（用于管理级操作：signin / create_virtual_account 等） */
export function hasGlobalWildcardAcl(cfg: Config, keyId: string): boolean {
  return cfg.acl.some((r) => r.key === keyId && r.account === '*' && r.conv === '*');
}

/**
 * 门禁：
 *   1. key 必须在 acl 中被授权访问该 (account, conv)；
 *   2. key 自身的 permission >= 会话/账号的 permission。
 * key 的权限是 key 的权限，会话的权限是会话的权限，不再区分 acl 细分权限。
 */
export function canAccess(
  cfg: Config,
  p: Principal,
  account: string,
  conv: string,
  convPermission: number,
): boolean {
  if (!hasAclRule(cfg, p.id, account, conv)) return false;
  return p.permission >= convPermission;
}
