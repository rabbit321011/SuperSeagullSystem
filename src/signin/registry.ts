import fs from 'node:fs';
import path from 'node:path';
import { getAccount, insertAccount } from '../db/account.js';
import type { DB } from '../db/index.js';
import { accountPaths, readAccountMeta, type AccountMeta } from '../napcat/launch.js';
import { log } from '../util.js';

export interface ScannedAccount {
  dirKey: string;
  paths: ReturnType<typeof accountPaths>;
  meta: AccountMeta | null;
}

/** 扫 accounts/ 下的所有账号目录 */
export function scanAccounts(accountsRoot: string): ScannedAccount[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(accountsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: ScannedAccount[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const paths = accountPaths(accountsRoot, e.name);
    out.push({ dirKey: e.name, paths, meta: readAccountMeta(paths) });
  }
  return out;
}

/**
 * 清掉扫码中途没走完的残留目录。
 * 数据层启动时跑一遍——挡住「signin 进行到一半进程被杀了」这种情况。
 */
export function cleanupProvisioning(accountsRoot: string): number {
  let removed = 0;
  for (const acc of scanAccounts(accountsRoot)) {
    if (acc.meta?.state === 'provisioning') {
      try {
        fs.rmSync(acc.paths.root, { recursive: true, force: true });
        removed++;
        log(`[signin] 清理未完成的账号目录 ${acc.dirKey}`);
      } catch (e) {
        log(`[signin] 清理 ${acc.dirKey} 失败: ${String(e)}`);
      }
    }
  }
  return removed;
}

/** 目录改名；目标已存在就先删掉（重新登录同一账号的场景） */
export function renameAccountDir(accountsRoot: string, from: string, to: string): void {
  if (from === to) return;
  const dst = accountPaths(accountsRoot, to).root;
  if (fs.existsSync(dst)) {
    fs.rmSync(dst, { recursive: true, force: true });
  }
  fs.renameSync(accountPaths(accountsRoot, from).root, dst);
}

export function removeAccountDir(accountsRoot: string, dirKey: string): void {
  fs.rmSync(accountPaths(accountsRoot, dirKey).root, { recursive: true, force: true });
}

/**
 * 启动对账：文件夹是账号的本体，数据库只是它的索引。
 * 谁在 accounts/ 里、account.json 是 ready，就在库里补一行。
 */
export function reconcileAccounts(db: DB, accountsRoot: string): number {
  let added = 0;
  for (const acc of scanAccounts(accountsRoot)) {
    const m = acc.meta;
    if (!m || m.state !== 'ready' || !m.qqNumber) continue;
    if (getAccount(db, m.qqNumber)) continue;
    insertAccount(db, {
      number: m.qqNumber,
      driver: m.driver || 'napcat',
      alias: m.alias,
      state: 'offline',
      default_permission: m.defaultPermission,
      port: m.port,
      dir_key: acc.dirKey,
      created_at: m.createdAt,
    });
    added++;
    log(`[signin] 从目录恢复账号 ${m.qqNumber} (${acc.dirKey})`);
  }
  return added;
}

export { accountPaths };
