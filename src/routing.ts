import { getAccount, type AccountRow } from './db/account.js';
import type { DB } from './db/index.js';
import { ApiError } from './util.js';

export const VIRTUAL_PREFIX = 'v:';
export const VGROUP_PREFIX = 'vg:';

export function isVirtualNumber(n: string): boolean {
  return String(n).startsWith(VIRTUAL_PREFIX);
}

export function isVirtualGroupId(n: string): boolean {
  return String(n).startsWith(VGROUP_PREFIX);
}

/**
 * 路由校验：
 *   - QQ 账号 → 外部 QQ 好友/群：返回 null（走协议端真实发往 QQ）
 *   - 虚拟账号 ↔ 虚拟账号、虚拟账号 ↔ 本机已接入的 QQ 账号：
 *     返回对端 AccountRow（仅在超级海鸥本地数据库互投，不经过外部 QQ 服务器）
 */
export function assertRouting(db: DB, account: AccountRow, conv: string): AccountRow | null {
  // 本地虚拟群由发送层单独处理成员校验与广播
  if (isVirtualGroupId(conv)) return null;

  const accVirtual = account.kind === 'virtual';
  const convVirtual = isVirtualNumber(conv);

  // QQ 账号给非虚拟号码发消息：走真实 QQ 协议端
  if (!accVirtual && !convVirtual) return null;

  // 其余情况（虚拟→虚拟、虚拟→本机QQ、本机QQ→虚拟）都要求对端在本机 account 表中
  const peer = getAccount(db, conv);
  if (!peer) {
    throw new ApiError(
      'NO_SUCH_ACCOUNT',
      `${convVirtual ? 'virtual' : 'local'} account ${conv} not found`,
    );
  }
  return peer;
}

/** 这个会话号能不能出现在该账号的列表里（已开放虚拟账号与本机 QQ 账号互通） */
export function convAllowed(_account: AccountRow, _convNumber: string): boolean {
  return true;
}
