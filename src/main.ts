import path from 'node:path';
import { loadConfig } from './config.js';
import { ensureColumns, openDb } from './db/index.js';
import type { Ctx } from './api/types.js';
import { CompatRegistry } from './compat/registry.js';
import { reconcileAccounts } from './signin/registry.js';
import { SigninManagerImpl } from './signin/state.js';
import type { Provisioner } from './signin/types.js';
import { listen } from './server.js';
import { log, logErr } from './util.js';

const unusedProvisioner: Provisioner = {
  async launch() {
    throw new Error('请通过已启用的 QQ_bot/CompatibilityLayer 驱动发起扫码登录');
  },
};

async function main(): Promise<void> {
  const cfg = loadConfig();
  const cwd = process.cwd();
  const dbFile = path.resolve(cwd, 'data.sqlite');
  const accountsRoot = path.resolve(cwd, 'accounts');
  const compatDir = path.resolve(cwd, 'QQ_bot', 'CompatibilityLayer');
  const clientsRoot = path.resolve(cwd, 'QQ_bot', 'Client');

  const db = openDb(dbFile);
  ensureColumns(db, 'account', {
    dir_key: "TEXT NOT NULL DEFAULT ''",
    kind: "TEXT NOT NULL DEFAULT 'qq'",
    driver: "TEXT NOT NULL DEFAULT 'napcat'",
    avatar: "TEXT NOT NULL DEFAULT ''",
  });
  ensureColumns(db, 'msg', {
    message_id: "TEXT NOT NULL DEFAULT ''",
  });

  const compat = new CompatRegistry(db);

  const signin = new SigninManagerImpl(
    cfg,
    db,
    accountsRoot,
    unusedProvisioner,
    {
      // duplicate 的分界：这个号此刻有没有活着的实例
      isLive: (qq) => compat.isLive(qq),
      onAccountReady: (qq, port, token, driver) => {
        if (driver) compat.get(driver)?.onAccountReady?.(qq, port, token);
      },
      resolveClient: (client) => {
        const mod = compat.resolveForSignin(client);
        return {
          name: mod.name,
          provisioner: {
            launch: (req) => {
              if (!mod.launchSignin) {
                throw new Error(`客户端 ${mod.name} 未实现扫码登录`);
              }
              return mod.launchSignin(req);
            },
          },
        };
      },
    },
  );

  const ctx: Ctx = { cfg, db, sender: compat, signin, clients: compat, accountsRoot };

  log(`config: ${cfg.keys.length} key(s), ${cfg.acl.length} acl rule(s)`);
  log(`db: ${dbFile}`);
  log(`accounts: ${accountsRoot}`);

  const cleaned = signin.cleanupStale();
  if (cleaned > 0) log(`清掉了 ${cleaned} 个没走完的扫码目录`);

  // 文件夹是账号本体，先把库里缺的补上，再让各兼容层初始化
  reconcileAccounts(db, accountsRoot);

  // 逐个运行 QQ_bot/CompatibilityLayer 下所有启用客户端的 init 方法
  await compat.loadAndInit(compatDir, { cfg, db, accountsRoot, clientsRoot });
  const enabledNames = compat.listEnabled().map((c) => c.name).join(', ') || '(无)';
  log(`enabled clients: ${enabledNames}`);

  const server = listen(ctx);

  let shuttingDown = false;
  const shutdown = (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${sig} received, shutting down`);
    compat.shutdownAll();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => shutdown(sig));
  }
}

process.on('unhandledRejection', (reason) => {
  logErr('[fatal-guard] unhandledRejection:', reason);
});

process.on('uncaughtException', (err) => {
  logErr('[fatal-guard] uncaughtException:', err);
});

main().catch((e) => {
  logErr('fatal startup error:', e);
  process.exit(1);
});
