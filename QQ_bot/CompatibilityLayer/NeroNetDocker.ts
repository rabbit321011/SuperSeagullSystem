/**
 * NeroNet Docker (v2.0.0) 多开兼容层
 *
 * 每个 QQ 号运行在独立的 Docker 容器内（neronet:2.0.0）：
 *   - 容器内自带 Linux QQ + Xvfb + NeroNet，无需任何外部签名服务和 Token
 *   - 每个容器独享网络栈，彻底消除 5100 健康端口冲突，支持单机无限多开
 *   - 宿主机端口映射（仅 127.0.0.1）：
 *       OneBot WS = <port>        (如 5322, 5323, ...) -> 容器 3001
 *       WebUI     = <port + 1000> (如 6322, 6323, ...) -> 容器 5099
 *       VNC       = <port + 2000> (如 7322, 7323, ...) -> 容器 5900
 *   - 扫码登录：直接抓取容器内 Xvfb :99 的 QQ 登录界面截图返回给管理台扫码
 *   - 登录成功后自动把容器内 OneBot WS 监听改成 0.0.0.0 + reportSelfMessage=true，自动接入超级海鸥
 */
const ENABLED = false;

export function getEnable(): boolean {
  return ENABLED;
}

export const name = 'neronet-docker';
export const label = 'NeroNet Docker (无头多开)';
export const supportsSignin = true;

import { execFile, type ExecFileOptionsWithBufferEncoding } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ConvType } from '../../src/db/conv.js';
import { getAccount, listAccounts, type AccountRow } from '../../src/db/account.js';
import { NapcatManager } from '../../src/napcat/manager.js';
import { accountPaths, readAccountMeta, writeAccountMeta } from '../../src/napcat/launch.js';
import { isOk, type FriendInfo, type GroupInfo, type LoginInfo } from '../../src/napcat/types.js';
import type { OutKind } from '../../src/outbound.js';
import type { LaunchRequest, ProvisionedInstance } from '../../src/signin/types.js';
import { log, logErr } from '../../src/util.js';
import type { CompatHost, ContactEntry } from './_types.js';

const DEFAULT_IMAGE = 'neronet:2.0.0';
const REQUIRED_ACTIONS = [
  'get_login_info',
  'get_friend_list',
  'get_group_list',
  'get_image',
  'send_msg',
  'set_qq_avatar',
];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let hostRef: CompatHost | null = null;
let manager: NapcatManager | null = null;
let cachedDockerExe: string | null = null;

/* ---------------- Docker 工具函数（导出以便单测） ---------------- */

export function resolveDockerExecutable(): string {
  if (cachedDockerExe) return cachedDockerExe;
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA ?? '';
    const candidates = [
      path.join(localApp, 'Programs', 'DockerDesktop', 'resources', 'bin', 'docker.exe'),
      path.join(localApp, 'Programs', 'Docker', 'Docker', 'resources', 'bin', 'docker.exe'),
      'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe',
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) {
        cachedDockerExe = c;
        return c;
      }
    }
  }
  return 'docker';
}

export function containerNameOf(dirKey: string): string {
  const safe = dirKey.replace(/[^A-Za-z0-9_.-]/g, '-');
  return `sss-neronet-${safe}`;
}

export function buildDockerRunArgs(opts: {
  dirKey: string;
  port: number;
  image?: string;
}): string[] {
  const cname = containerNameOf(opts.dirKey);
  const webuiPort = opts.port + 1000;
  const vncPort = opts.port + 2000;
  return [
    'run',
    '-d',
    '--name',
    cname,
    '--restart',
    'unless-stopped',
    '--shm-size',
    '1g',
    '-v',
    `${cname}:/data`,
    '-p',
    `127.0.0.1:${opts.port}:3001`,
    '-p',
    `127.0.0.1:${webuiPort}:5099`,
    '-p',
    `127.0.0.1:${vncPort}:5900`,
    '-e',
    'TZ=Asia/Shanghai',
    opts.image || DEFAULT_IMAGE,
  ];
}

function runDocker(args: string[], timeoutMs = 30_000): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  const exe = resolveDockerExecutable();
  const exeDir = path.dirname(exe);
  const env = { ...process.env };
  if (exeDir && exeDir !== '.') {
    const curPath = env.PATH || env.Path || '';
    if (!curPath.toLowerCase().includes(exeDir.toLowerCase())) {
      env.PATH = `${exeDir}${path.delimiter}${curPath}`;
    }
  }
  const opts: ExecFileOptionsWithBufferEncoding = {
    encoding: 'buffer',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    env,
    windowsHide: true,
  };
  return new Promise((resolve) => {
    execFile(exe, args, opts, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0;
      resolve({
        code,
        stdout: stdout ?? Buffer.alloc(0),
        stderr: (stderr ?? Buffer.alloc(0)).toString('utf8').trim(),
      });
    });
  });
}

async function ensureImageExists(image: string): Promise<boolean> {
  const r = await runDocker(['image', 'inspect', image], 10_000);
  return r.code === 0;
}

/** 在容器内预写 neronet-actions.json */
async function writeActionsInContainer(cname: string): Promise<void> {
  const doc = JSON.stringify({ profiles: ['qqbridge'], extraActions: REQUIRED_ACTIONS }, null, 2);
  const script = [
    'mkdir -p /data/bot/config',
    `cat <<'EOF' > /data/bot/config/neronet-actions.json\n${doc}\nEOF`,
  ].join('\n');
  await runDocker(['exec', cname, 'sh', '-c', script], 10_000);
}

/**
 * 读取容器内 /data/bot/config/onebot_<qq>.json，把 ws-default 的 host 改成 0.0.0.0
 * 并开启 reportSelfMessage=true，返回 { token, changed }。
 */
async function patchOnebotInContainer(
  cname: string,
  qq: string,
): Promise<{ token: string; changed: boolean } | null> {
  const js = `
const fs = require('fs');
const file = '/data/bot/config/onebot_${qq}.json';
if (!fs.existsSync(file)) process.exit(2);
const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
const wsList = doc?.networks?.wsServers;
if (!Array.isArray(wsList) || wsList.length === 0) process.exit(3);
const w = wsList.find(s => s && s.enabled !== false) || wsList[0];
let changed = false;
if (w.host !== '0.0.0.0') { w.host = '0.0.0.0'; changed = true; }
if (w.reportSelfMessage !== true) { w.reportSelfMessage = true; changed = true; }
if (changed) fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\\n', 'utf8');
console.log(JSON.stringify({ token: String(w.accessToken || ''), changed }));
`.trim();

  const r = await runDocker(['exec', cname, '/opt/neronet/NeroNet/node', '-e', js], 15_000);
  if (r.code !== 0) return null;
  try {
    return JSON.parse(r.stdout.toString('utf8').trim()) as { token: string; changed: boolean };
  } catch {
    return null;
  }
}

/** 在不退出容器内 QQ 的前提下，仅重启容器内的 NeroNet 让新配置生效 */
async function reloadNeronetInContainer(cname: string): Promise<void> {
  const cmd =
    '/opt/neronet/NeroNet/stop.sh --home /data/bot >/dev/null 2>&1 || true; ' +
    '/opt/neronet/NeroNet/start.sh --profile /data/deployment.json --home /data/bot --wait 15 >/dev/null 2>&1 || true';
  await runDocker(['exec', cname, 'sh', '-c', cmd], 35_000);
}

/** 从容器读取已保存的 OneBot accessToken */
async function readTokenFromContainer(cname: string, qq: string): Promise<string> {
  const patched = await patchOnebotInContainer(cname, qq);
  return patched?.token ?? '';
}

/* ---------------- 兼容层统一导出 ---------------- */

export async function init(host: CompatHost): Promise<void> {
  hostRef = host;
  manager = new NapcatManager(host.db, host.cfg);

  for (const a of listAccounts(host.db)) {
    if (a.kind !== 'qq' || a.state === 'disabled') continue;
    if ((a.driver || 'napcat') !== name) continue;
    if (a.port <= 0) continue;

    void bootExistingAccount(host, a);
  }
}

async function bootExistingAccount(host: CompatHost, acc: AccountRow): Promise<void> {
  if (!manager) return;
  const dirKey = acc.dir_key || `acc-${acc.port}`;
  const cname = containerNameOf(dirKey);

  // 确保容器已启动
  const inspect = await runDocker(['inspect', '-f', '{{.State.Running}}', cname], 10_000);
  if (inspect.code !== 0) {
    logErr(`[neronet-docker:${acc.number}] 找不到容器 ${cname}，请重新扫码登录`);
    return;
  }
  if (inspect.stdout.toString('utf8').trim() !== 'true') {
    log(`[neronet-docker:${acc.number}] 启动容器 ${cname}...`);
    const st = await runDocker(['start', cname], 20_000);
    if (st.code !== 0) {
      logErr(`[neronet-docker:${acc.number}] 启动容器失败: ${st.stderr}`);
      return;
    }
    await sleep(3000);
  }

  let token = readAccountMeta(accountPaths(host.accountsRoot, dirKey))?.wsToken ?? '';
  const patched = await patchOnebotInContainer(cname, acc.number);
  if (patched) {
    if (patched.token) token = patched.token;
    if (patched.changed) {
      await reloadNeronetInContainer(cname);
    }
  }

  manager.attach(acc.number, acc.port, token);
}

export function shutdown(): void {
  manager?.closeAll();
}

export async function stopAccount(account: string): Promise<void> {
  manager?.detach(account);
  if (!hostRef) return;
  const acc = getAccount(hostRef.db, account);
  const dirKey = acc?.dir_key || (acc?.port ? `acc-${acc.port}` : '');
  if (!dirKey) return;
  const cname = containerNameOf(dirKey);
  await runDocker(['rm', '-f', cname], 15_000);
  await runDocker(['volume', 'rm', '-f', cname], 15_000);
}

export function isLive(account: string): boolean {
  const link = manager?.get(account);
  return !!link && link.apiReady;
}

export function onAccountReady(qqNumber: string, port: number, wsToken: string): void {
  if (!hostRef || !manager) return;
  const acc = getAccount(hostRef.db, qqNumber);
  const dirKey = acc?.dir_key || `acc-${port}`;
  const cname = containerNameOf(dirKey);

  // 用容器里真实的 OneBot accessToken 连接（并同步写回 account.json）
  void readTokenFromContainer(cname, qqNumber).then((realToken) => {
    const tok = realToken || wsToken;
    const paths = accountPaths(hostRef!.accountsRoot, dirKey);
    const meta = readAccountMeta(paths);
    if (meta && realToken && meta.wsToken !== realToken) {
      writeAccountMeta(paths, { ...meta, wsToken: realToken });
    }
    manager?.attach(qqNumber, port, tok);
  });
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

export function getImage(account: string, file: string): Promise<string | null> {
  if (!manager) return Promise.resolve(null);
  return manager.resolveMediaPath(account, file);
}

export async function setAvatar(account: string, fileRef: string): Promise<boolean> {
  if (!manager) return false;
  return manager.setAvatar(account, fileRef);
}

/* ---------------- 扫码登录（Docker 容器 + Xvfb 实时截屏） ---------------- */

export async function launchSignin(req: LaunchRequest): Promise<ProvisionedInstance> {
  if (!hostRef) throw new Error('NeroNet Docker 兼容层尚未初始化');

  const ver = await runDocker(['info', '--format', '{{.ServerVersion}}'], 8000);
  if (ver.code !== 0) {
    throw new Error(`Docker 引擎未运行，请先启动 Docker Desktop（${ver.stderr || 'docker info failed'}）`);
  }

  if (!(await ensureImageExists(DEFAULT_IMAGE))) {
    throw new Error(`找不到 Docker 镜像 ${DEFAULT_IMAGE}，请先完成镜像构建`);
  }

  const cname = containerNameOf(req.dirKey);
  // 清理同端口残留容器
  await runDocker(['rm', '-f', cname], 10_000);

  req.onLog?.(`创建容器 ${cname}（WS:${req.port} / WebUI:${req.port + 1000} / VNC:${req.port + 2000}）`);
  const run = await runDocker(buildDockerRunArgs({ dirKey: req.dirKey, port: req.port }), 25_000);
  if (run.code !== 0) {
    throw new Error(`创建容器 ${cname} 失败: ${run.stderr}`);
  }

  const inst = new NeronetDockerInstance(cname, req);
  await writeActionsInContainer(cname);
  inst.qrcode = await inst.acquireQr(req.qrTimeoutMs);
  inst.startQrRefreshLoop();
  return inst;
}

class NeronetDockerInstance implements ProvisionedInstance {
  qrcode = '';
  private killed = false;
  private refreshTimer: NodeJS.Timeout | null = null;
  private refreshing = false;

  constructor(
    private readonly cname: string,
    private readonly req: LaunchRequest,
  ) {}

  alive(): boolean {
    return !this.killed;
  }

  currentQr(): string | null {
    return this.qrcode || null;
  }

  /** 抓取容器内 Xvfb :99 的当前屏幕画面（QQ 登录二维码窗口） */
  private async captureScreenPng(): Promise<string | null> {
    // 裁剪中心区域（QQ 登录窗口通常居中），同时保留完整可读二维码
    const r = await runDocker(
      [
        'exec',
        this.cname,
        'ffmpeg',
        '-loglevel',
        'error',
        '-f',
        'x11grab',
        '-video_size',
        '1280x800',
        '-i',
        ':99',
        '-vframes',
        '1',
        '-f',
        'image2pipe',
        '-vcodec',
        'png',
        '-',
      ],
      10_000,
    );
    if (r.code !== 0 || r.stdout.length < 4000) return null;
    // 纯黑空白屏 PNG 压缩后通常 < 3 KB；QQ 窗口渲染出来后会明显大于 6 KB
    if (r.stdout.length < 6000) return null;
    return `data:image/png;base64,${r.stdout.toString('base64')}`;
  }

  async acquireQr(timeoutMs: number): Promise<string> {
    const deadline = Date.now() + Math.min(timeoutMs, 90_000);
    // 先等 Xvfb 和 QQ 窗口渲染出来
    await sleep(3500);
    while (Date.now() < deadline) {
      if (this.killed) throw new Error('扫码已取消');
      const png = await this.captureScreenPng();
      if (png) {
        this.req.onLog?.(`已截取容器内 QQ 登录画面（${Math.round(png.length / 1024)} KB）`);
        return png;
      }
      await sleep(1000);
    }
    throw new Error('等待容器内 QQ 登录画面超时，请检查容器日志 docker logs ' + this.cname);
  }

  startQrRefreshLoop(): void {
    this.refreshTimer = setInterval(() => {
      if (this.killed || this.refreshing) return;
      this.refreshing = true;
      void this.captureScreenPng()
        .then((png) => {
          if (png && !this.killed) this.qrcode = png;
        })
        .finally(() => {
          this.refreshing = false;
        });
    }, 2500);
    this.refreshTimer.unref();
  }

  private stopRefreshLoop(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private async detectLoggedInQQ(): Promise<string | null> {
    const r = await runDocker(
      ['exec', this.cname, 'sh', '-c', 'ls /data/bot/config/onebot_*.json 2>/dev/null || true'],
      8000,
    );
    if (r.code !== 0) return null;
    const text = r.stdout.toString('utf8');
    const m = /onebot_(\d{5,})\.json/.exec(text);
    return m?.[1] ?? null;
  }

  async waitForLogin(timeoutMs: number): Promise<string | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.killed) return null;

      const qq = await this.detectLoggedInQQ();
      if (qq) {
        this.stopRefreshLoop();
        this.req.onLog?.(`检测到账号 ${qq} 已登录，正在开启容器外部 WS 访问并重载 NeroNet...`);
        await writeActionsInContainer(this.cname);
        const patched = await patchOnebotInContainer(this.cname, qq);
        if (patched?.changed) {
          await reloadNeronetInContainer(this.cname);
        }
        return qq;
      }

      await sleep(1500);
    }
    this.stopRefreshLoop();
    return null;
  }

  async kill(): Promise<void> {
    this.killed = true;
    this.stopRefreshLoop();
    await runDocker(['rm', '-f', this.cname], 15_000);
    await runDocker(['volume', 'rm', '-f', this.cname], 15_000);
  }
}
