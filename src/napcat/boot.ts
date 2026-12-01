import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.js';
import type { AccountRow } from '../db/account.js';
import { log, logErr } from '../util.js';
import { accountPaths, buildBootCommand, readAccountMeta, writeLoadScript } from './launch.js';

/**
 * 已经入库的账号：把各自的 NapCat 实例拉起来。
 *
 * 用 `-q <qq>` 走快速登录，不用再扫码。
 * NapCat 的配置文件名跟 QQ 号绑定，登录后它会自己把 onebot11.json
 * 复制成 onebot11_<qq>.json，所以不需要我们重写配置或重启。
 */
export class InstanceKeeper {
  private children = new Map<string, ChildProcess>();
  private stopping = false;

  constructor(
    private readonly cfg: Config,
    private readonly accountsRoot: string,
  ) {}

  boot(acc: AccountRow): boolean {
    if (this.children.has(acc.number)) return true;

    const dirKey = acc.dir_key || acc.number;
    const paths = accountPaths(this.accountsRoot, dirKey);
    if (!fs.existsSync(path.join(paths.qq, 'QQ.exe'))) {
      logErr(`[boot:${acc.number}] 找不到 ${paths.qq}\\QQ.exe，跳过`);
      return false;
    }

    // 快速登录参数塞进 loadNapCat.js 的 argv 里，启动器不会转发
    writeLoadScript(paths.napcat, acc.number);
    const boot = buildBootCommand(paths.napcat, paths.qq);

    fs.mkdirSync(paths.logs, { recursive: true });
    const stream = fs.createWriteStream(path.join(paths.logs, 'console.log'), { flags: 'a' });

    log(`[boot:${acc.number}] 拉起实例，端口 ${acc.port}`);
    const child = spawn(boot.cmd, boot.args, {
      cwd: boot.cwd,
      env: { ...process.env, ...boot.env },
      windowsHide: true,
    });
    this.children.set(acc.number, child);

    const pipe = (b: Buffer): void => {
      stream.write(b);
    };
    child.stdout?.on('data', pipe);
    child.stderr?.on('data', pipe);

    child.on('exit', (code, sig) => {
      this.children.delete(acc.number);
      stream.end();
      if (!this.stopping) logErr(`[boot:${acc.number}] 实例退出 code=${code} sig=${sig ?? ''}`);
    });
    child.on('error', (e) => {
      this.children.delete(acc.number);
      logErr(`[boot:${acc.number}] 启动失败: ${e.message}`);
    });

    return true;
  }

  /** 账号的 WS token，attach 时要用 */
  token(acc: AccountRow): string {
    return readAccountMeta(accountPaths(this.accountsRoot, acc.dir_key || acc.number))?.wsToken ?? '';
  }

  kill(account: string): void {
    const child = this.children.get(account);
    if (!child?.pid) return;
    this.children.delete(account);
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill('SIGKILL');
    }
  }

  killAll(): void {
    this.stopping = true;
    for (const acc of [...this.children.keys()]) this.kill(acc);
  }
}
