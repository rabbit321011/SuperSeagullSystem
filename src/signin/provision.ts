import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import WebSocket from 'ws';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.js';
import {
  accountPaths,
  buildBootCommand,
  ensureAccountDirs,
  writeLoadScript,
  writeNapcatGlobalConfig,
  writeOnebot11Config,
} from '../napcat/launch.js';
import { log, logErr } from '../util.js';
import { isBlank, parseAnsiQr, renderPng, stripAnsi, toDataUrl } from './qr.js';
import type { LaunchRequest, ProvisionedInstance, Provisioner } from './types.js';

/**
 * 真实现：复制 QQ 与 NapCat 目录、拉起实例、取二维码、等扫码。
 *
 * 里面有三处只能真机确认的地方，都在运行时打日志，第一次跑就能看出走的是哪条路：
 *   1. 二维码从哪来（NapCat WebUI / 控制台 ANSI）
 *   2. 登录成功后 NapCat 会不会自己建 onebot11_<qq>.json
 *   3. 需要管理员权限（launcher.bat 里有 net session 检查）
 */

const RING = 400;

/** 从注册表找已安装的 QQ，和 launcher.bat 的做法一致 */
function qqPathFromRegistry(): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync(
      'reg',
      [
        'query',
        'HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ',
        '/v',
        'UninstallString',
      ],
      { encoding: 'utf8' },
    );
    const m = /REG_SZ\s+(.+)/.exec(out);
    if (!m?.[1]) return null;
    const uninstall = m[1].trim().replace(/^"|"$/g, '');
    const dir = path.dirname(uninstall);
    return fs.existsSync(path.join(dir, 'QQ.exe')) ? dir : null;
  } catch {
    return null;
  }
}

function runRobocopy(src: string, dst: string, label: string, onLog?: (l: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      fs.cpSync(src, dst, { recursive: true });
      resolve();
      return;
    }
    const args = [src, dst, '/E', '/MT:16', '/NFL', '/NDL', '/NJH', '/NJS', '/R:1', '/W:1'];
    onLog?.(`复制 ${label}: ${src} -> ${dst}`);
    const child = spawn('robocopy', args, { windowsHide: true });
    let err = '';
    child.stderr.on('data', (d: Buffer) => {
      err += d.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      // robocopy 用 0-7 表示成功
      if (code !== null && code < 8) resolve();
      else reject(new Error(`robocopy ${label} 失败 code=${code} ${err}`));
    });
  });
}


const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class NapcatProvisioner implements Provisioner {
  constructor(
    private readonly cfg: Config,
    private readonly accountsRoot: string,
  ) {}

  async launch(req: LaunchRequest): Promise<ProvisionedInstance> {
    const paths = accountPaths(this.accountsRoot, req.dirKey);
    ensureAccountDirs(paths);

    const qqSrc = this.cfg.napcat.qqPath || qqPathFromRegistry();
    if (!qqSrc) throw new Error('找不到 QQ 安装目录：config.json 里 napcat.qqPath 没填，注册表里也没查到');
    if (!fs.existsSync(path.join(qqSrc, 'QQ.exe'))) {
      throw new Error(`QQ 目录里没有 QQ.exe: ${qqSrc}`);
    }

    const shellSrc = this.cfg.napcat.shellPath;
    if (!shellSrc || !fs.existsSync(shellSrc)) {
      throw new Error(`config.json 里 napcat.shellPath 无效: ${shellSrc}`);
    }

    // 真复制：每个账号一份自己的 QQ 和数据
    await runRobocopy(qqSrc, paths.qq, 'QQ', req.onLog);
    await runRobocopy(shellSrc, paths.napcat, 'NapCat', req.onLog);

    // 复制来的 NapCat 带着别的账号的历史配置，必须清掉，否则新实例会串号
    const cfgDir = path.join(paths.napcat, 'config');
    if (fs.existsSync(cfgDir)) {
      for (const f of fs.readdirSync(cfgDir)) {
        if (/^(onebot11|napcat)_\d+\.json$/.test(f)) fs.rmSync(path.join(cfgDir, f), { force: true });
      }
    }
    fs.rmSync(path.join(paths.napcat, 'cache'), { recursive: true, force: true });

    writeNapcatGlobalConfig(paths.napcat);
    // 登录前不知道 QQ 号，先写不带后缀的默认配置
    writeOnebot11Config(paths.napcat, '', req.port, req.wsToken, this.cfg.napcat.heartInterval);
    writeLoadScript(paths.napcat);
    req.onLog?.(`配置就绪：端口 ${req.port}`);

    const inst = new NapcatInstance(
      paths.napcat,
      paths.qq,
      paths.logs,
      req,
      this.cfg.napcat.heartInterval,
    );
    await inst.start();
    inst.qrcode = await inst.acquireQr(req.qrTimeoutMs);
    return inst;
  }
}

class NapcatInstance implements ProvisionedInstance {
  qrcode = '';
  private child: ChildProcess | null = null;
  private lines: string[] = [];
  private logStream: fs.WriteStream | null = null;
  private exitCode: number | null = null;
  private killed = false;

  constructor(
    private readonly napcatDir: string,
    private readonly qqDir: string,
    private readonly logsDir: string,
    private readonly req: LaunchRequest,
    private readonly heartInterval: number,
  ) {}

  private log(line: string): void {
    this.req.onLog?.(line);
  }

  async start(): Promise<void> {
    const boot = buildBootCommand(this.napcatDir, this.qqDir);
    writeLoadScript(this.napcatDir);
    fs.mkdirSync(this.logsDir, { recursive: true });
    this.logStream = fs.createWriteStream(path.join(this.logsDir, 'console.log'), { flags: 'a' });

    this.log(`启动 ${boot.cmd}`);
    const child = spawn(boot.cmd, boot.args, {
      cwd: boot.cwd,
      env: { ...process.env, ...boot.env },
      windowsHide: true,
    });
    this.child = child;

    const onData = (buf: Buffer): void => {
      const text = buf.toString();
      this.logStream?.write(text);
      for (const raw of text.split(/\r?\n/)) {
        const line = stripAnsi(raw).trimEnd();
        if (!line) continue;
        this.lines.push(line);
        if (this.lines.length > RING) this.lines.shift();
      }
    };

    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);

    child.on('exit', (code, sig) => {
      this.exitCode = code;
      this.log(`进程退出 code=${code} sig=${sig ?? ''}`);
      if (code !== 0 && !this.killed) {
        logErr(`[signin] NapCat 进程异常退出 code=${code}；这个启动器通常需要管理员权限`);
      }
    });

    child.on('error', (e) => {
      this.exitCode = -1;
      logErr(`[signin] 启动失败: ${e.message}`);
    });

    // 给它一点时间，进程立刻退出的情况早点报出来
    await sleep(1500);
    if (this.exitCode !== null) {
      throw new Error(
        `实例启动后立刻退出（code=${this.exitCode}）。NapCat 启动器需要管理员权限，请用管理员身份运行数据层。`,
      );
    }
  }

  alive(): boolean {
    return !this.killed && this.exitCode === null && this.child !== null;
  }

  /** 当前磁盘上的二维码：NapCat 会周期性刷新这个文件 */
  currentQr(): string | null {
    try {
      var p = path.join(this.napcatDir, 'cache', 'qrcode.png');
      var buf = fs.readFileSync(p);
      if (buf.length > 0) return 'data:image/png;base64,' + buf.toString('base64');
    } catch (e) { /* 还没生成 */ }
    return null;
  }

  /** 取二维码：NapCat 会把它写到 cache/qrcode.png，直接读文件 */
  async acquireQr(timeoutMs: number): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    const qrFile = path.join(this.napcatDir, 'cache', 'qrcode.png');

    while (Date.now() < deadline) {
      if (this.exitCode !== null) throw new Error('实例已退出，拿不到二维码');

      try {
        const st = fs.statSync(qrFile);
        if (st.size > 0) {
          await sleep(200); // 等写盘完成
          const png = fs.readFileSync(qrFile);
          this.log(`二维码来源 cache/qrcode.png (${png.length} 字节)`);
          return `data:image/png;base64,${png.toString('base64')}`;
        }
      } catch {
        /* 还没生成，继续等 */
      }

      // 兜底：控制台点阵
      const matrix = parseAnsiQr(this.lines);
      if (matrix && !isBlank(matrix)) {
        this.log(`二维码来源 控制台点阵 ${matrix.length}x${matrix[0]?.length ?? 0}`);
        return toDataUrl(renderPng(matrix, { scale: 6, quietZone: 4 }));
      }

      await sleep(300);
    }
    throw new Error('等二维码超时');
  }

  /**
   * 直接问这个实例的 OneBot 端口：登录成功后 WS 服务会起来，
   * get_login_info 就能给出 QQ 号。比盯配置文件名可靠得多。
   */
  private probeLogin(): Promise<string | null> {
    return new Promise((resolve) => {
      var done = false;
      var finish = function (v: string | null) {
        if (done) return;
        done = true;
        try { ws.close(); } catch (e) { /* 已经关了 */ }
        resolve(v);
      };
      var ws: WebSocket = new WebSocket('ws://127.0.0.1:' + this.req.port + '/', {
        headers: this.req.wsToken ? { authorization: 'Bearer ' + this.req.wsToken } : {},
      });
      var timer = setTimeout(function () { finish(null); }, 1500);
      ws.on('open', function () {
        try { ws.send(JSON.stringify({ action: 'get_login_info', params: {}, echo: '1' })); } catch (e) { /* 忽略 */ }
      });
      ws.on('message', function (raw: WebSocket.RawData) {
        try {
          var m = JSON.parse(raw.toString());
          if (m && m.status === 'ok' && m.data && m.data.user_id) {
            clearTimeout(timer);
            finish(String(m.data.user_id));
          }
        } catch (e) { /* 忽略非 JSON */ }
      });
      ws.on('error', function () { clearTimeout(timer); finish(null); });
      ws.on('close', function () { clearTimeout(timer); finish(null); });
    });
  }

  async waitForLogin(timeoutMs: number): Promise<string | null> {
    const deadline = Date.now() + timeoutMs;
    const known = new Set(this.snapshotConfigFiles());

    while (Date.now() < deadline) {
      if (this.exitCode !== null) return null;

      // 信号一：NapCat 登录后建出 onebot11_<qq>.json / napcat_<qq>.json
      for (const f of this.snapshotConfigFiles()) {
        if (known.has(f)) continue;
        const m = /(?:onebot11|napcat)_(\d{5,})\.json$/.exec(f);
        if (m?.[1]) {
          this.log(`从配置文件发现 QQ 号: ${m[1]}`);
          return m[1];
        }
      }

      // 信号二：控制台里出现登录成功字样 + QQ 号
      const joined = this.lines.slice(-80).join('\n');
      const m2 = /(?:登录成功|login success|账号\s*)(\d{5,})/i.exec(joined);
      if (m2?.[1]) {
        this.log(`从控制台发现 QQ 号: ${m2[1]}`);
        return m2[1];
      }

      // 最可靠：直接问实例自己的 OneBot 端口
      var probed = await this.probeLogin();
      if (probed) {
        this.log('从 OneBot 端口探测到登录成功: ' + probed);
        return probed;
      }

      await sleep(1000);
    }
    return null;
  }

  private snapshotConfigFiles(): string[] {
    try {
      return fs.readdirSync(path.join(this.napcatDir, 'config'));
    } catch {
      return [];
    }
  }

  async kill(): Promise<void> {
    this.killed = true;
    const child = this.child;
    if (!child || child.pid === undefined) return;
    try {
      if (process.platform === 'win32') {
        // NapCat 会 fork QQ，必须整树杀
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      } else {
        child.kill('SIGKILL');
      }
    } catch {
      /* 已经没了 */
    }
    await sleep(800);
    this.logStream?.end();
    this.logStream = null;
    this.child = null;
  }
}
