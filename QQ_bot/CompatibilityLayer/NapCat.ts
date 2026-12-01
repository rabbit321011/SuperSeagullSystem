/**
 * NapCat.Shell 兼容层（历史遗留，默认关闭；如需使用请将 ENABLED 改为 true）
 */
const ENABLED = false;

export function getEnable(): boolean {
  return ENABLED;
}

export const name = 'napcat';
export const label = 'NapCat.Shell (已停更)';
export const supportsSignin = true;

import type { ConvType } from '../../src/db/conv.js';
import type { ActionCallResult, HandleRequestInput, HandleRequestResult } from '../../src/api/types.js';
import type { MediaJobMeta } from '../../src/mediaQueue.js';
import { listAccounts } from '../../src/db/account.js';
import { InstanceKeeper } from '../../src/napcat/boot.js';
import { NapcatManager } from '../../src/napcat/manager.js';
import { isOk, type FriendInfo, type GroupInfo, type LoginInfo } from '../../src/napcat/types.js';
import type { OutKind, Segment } from '../../src/outbound.js';
import { NapcatProvisioner } from '../../src/signin/provision.js';
import type { LaunchRequest, ProvisionedInstance } from '../../src/signin/types.js';
import type { CompatHost, ContactEntry } from './_types.js';

let manager: NapcatManager | null = null;
let keeper: InstanceKeeper | null = null;
let provisioner: NapcatProvisioner | null = null;

export async function init(host: CompatHost): Promise<void> {
  manager = new NapcatManager(host.db, host.cfg);
  keeper = new InstanceKeeper(host.cfg, host.accountsRoot);
  provisioner = new NapcatProvisioner(host.cfg, host.accountsRoot);

  for (const a of listAccounts(host.db)) {
    if (a.kind !== 'qq' || a.state === 'disabled') continue;
    if ((a.driver || 'napcat') !== name) continue;
    if (a.port <= 0) continue;
    keeper.boot(a);
    manager.attach(a.number, a.port, keeper.token(a));
  }
}

export function shutdown(): void {
  manager?.closeAll();
  keeper?.killAll();
}

export async function stopAccount(account: string): Promise<void> {
  manager?.detach(account);
  keeper?.kill(account);
  await new Promise((r) => setTimeout(r, 600));
}

export function isLive(account: string): boolean {
  const link = manager?.get(account);
  return !!link && link.apiReady;
}

export function onAccountReady(qqNumber: string, port: number, wsToken: string): void {
  manager?.attach(qqNumber, port, wsToken);
}

export async function sendMessage(
  account: string,
  conv: string,
  type: ConvType,
  kind: OutKind,
  content: string,
): Promise<'sent' | 'queued' | 'failed'> {
  if (!manager) return 'failed';
  return manager.sendMessage(account, conv, type, kind, content);
}

export async function sendSegments(
  account: string,
  conv: string,
  type: ConvType,
  segments: Segment[],
): Promise<'sent' | 'queued' | 'failed'> {
  if (!manager) return 'failed';
  return manager.sendSegments(account, conv, type, segments);
}

export async function getContacts(account: string): Promise<ContactEntry[]> {
  const link = manager?.get(account);
  if (!link || !link.apiReady) return [];

  const [friends, groups] = await Promise.all([
    link.call('get_friend_list'),
    link.call('get_group_list'),
  ]);

  const out: ContactEntry[] = [];
  if (isOk(friends) && Array.isArray(friends.data)) {
    for (const f of friends.data as FriendInfo[]) {
      out.push({
        number: String(f.user_id),
        type: 'contact',
        name: f.remark || f.nickname || String(f.user_id),
      });
    }
  }
  if (isOk(groups) && Array.isArray(groups.data)) {
    for (const g of groups.data as GroupInfo[]) {
      out.push({
        number: String(g.group_id),
        type: 'group',
        name: g.group_name || String(g.group_id),
      });
    }
  }
  return out;
}

export async function getLoginInfo(account: string): Promise<LoginInfo | null> {
  const link = manager?.get(account);
  if (!link || !link.apiReady) return null;
  const res = await link.call('get_login_info');
  if (!isOk(res)) return null;
  const data = res.data as LoginInfo | undefined;
  return data?.user_id ? data : null;
}

export function getImage(
  account: string,
  file: string,
  meta?: MediaJobMeta,
): Promise<string | null> {
  if (!manager) return Promise.resolve(null);
  return manager.resolveMediaPath(account, file, meta);
}

export async function setAvatar(account: string, fileRef: string): Promise<boolean> {
  if (!manager) return false;
  return manager.setAvatar(account, fileRef);
}

export async function handleRequest(
  account: string,
  req: HandleRequestInput,
): Promise<HandleRequestResult> {
  if (!manager) return { ok: false, detail: 'NapCat manager not initialized' };
  return manager.handleRequest(account, req);
}

export async function callAction(
  account: string,
  action: string,
  params: Record<string, unknown> = {},
): Promise<ActionCallResult> {
  if (!manager) return { ok: false, retcode: 1404, data: null, detail: 'NapCat manager not initialized' };
  return manager.callAction(account, action, params);
}

export async function launchSignin(req: LaunchRequest): Promise<ProvisionedInstance> {
  if (!provisioner) throw new Error('NapCat 兼容层尚未初始化');
  return provisioner.launch(req);
}
