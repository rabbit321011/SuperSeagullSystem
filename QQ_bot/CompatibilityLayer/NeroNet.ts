/**
 * NeroNet (v2.0+) 多 QQ 兼容层
 *
 * 自动发现本机所有已登录的 QQ 主进程（支持 QQ 官方多开），为每个 QQ 进程分配：
 *   - 独立的 NeroNet 数据目录：accounts/neronet-homes/<slot>/
 *   - 互不冲突的端口：
 *       OneBot WS   = portBase + slotIndex        (如 5322, 5323, ...)
 *       WebUI       = portBase + 1000 + slotIndex (如 6322, 6323, ...)
 *       OneBot HTTP = portBase + 2000 + slotIndex (如 7322, 7323, ...)
 *   - 预先写好 config/runtime.json 与 config/neronet-actions.json
 *   - 通过官方固定目录部署参数 -DeploymentProfile / -HomeDirectory / -BotPid 拉起各自实例
 *
 * 无需手动配置 -BotPid，开几个 QQ 就自动接几个，全部统一汇入超级海鸥连接池。
 */
const ENABLED = true;

export function getEnable(): boolean {
  return ENABLED;
}

export const name = 'neronet';
export const label = 'NeroNet (OneBot 11 · 自动多开)';
export const supportsSignin = false;

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { ConvType } from '../../src/db/conv.js';
import { getAccount, insertAccount } from '../../src/db/account.js';
import type { ActionCallResult, HandleRequestInput, HandleRequestResult } from '../../src/api/types.js';
import type { MediaJobMeta } from '../../src/mediaQueue.js';
import { NapcatManager } from '../../src/napcat/manager.js';
import { isOk, type FriendInfo, type GroupInfo, type LoginInfo } from '../../src/napcat/types.js';
import type { OutKind, Segment } from '../../src/outbound.js';
import { log, logErr } from '../../src/util.js';
import type { CompatHost, ContactEntry } from './_types.js';

const REQUIRED_PROFILES = ['qqbridge', 'requests', 'group-notice', 'qzone'];

/** 仅放符合 NeroNet ACTION_NAME (/^[a-z][a-z0-9_]{1,63}$/) 的普通动作名；下划线开头的群公告走 group-notice profile */
const REQUIRED_ACTIONS = [
  // 基础与消息
  'get_login_info',
  'get_status',
  'get_version_info',
  'get_friend_list',
  'get_group_list',
  'send_msg',
  'send_private_msg',
  'send_group_msg',
  'get_msg',
  'delete_msg',
  'get_forward_msg',
  'get_group_msg_history',
  'get_friend_msg_history',
  'can_send_image',
  'can_send_record',
  // 媒体与文件
  'get_image',
  'get_record',
  'get_group_file_url',
  'get_private_file_url',
  'upload_group_file',
  'upload_private_file',
  'set_qq_avatar',
  // 联系人 / 资料
  'get_stranger_info',
  'get_group_info',
  'get_group_member_list',
  'get_group_member_info',
  // 互动
  'friend_poke',
  'group_poke',
  'send_poke',
  'set_msg_emoji_like',
  // 退群
  'set_group_leave',
  // 加好友 / 加群审批
  'set_friend_add_request',
  'set_group_add_request',
  'get_group_system_msg',
];

const PLAIN_ACTION_RE = /^[a-z][a-z0-9_]{1,63}$/;

let hostRef: CompatHost | null = null;
let manager: NapcatManager | null = null;
let scanTimer: NodeJS.Timeout | null = null;
let waitingForQqLogged = false;
let scanInProgress = false;
let syncInProgress = false;

/** 正在拉起中的 slotKey，防止重复并发启动 */
const launchingSlots = new Set<string>();
/** 由我们启动过的 homeDir，用于 shutdown 时优雅停止 */
const managedHomes = new Set<string>();
/** 已经分配了稳定槽位序号的 slotKey -> index */
const slotIndices = new Map<string, number>();
/** 已分配的 homeDir -> 实际 WS/HTTP/WebUI/Health 端口 */
const homePorts = new Map<string, { wsPort: number; webuiPort: number; httpPort: number; healthPort: number }>();
/** 已挂载的 endpoint 指纹（避免重复重连） */
const attachedSig = new Map<string, string>();
/** 每个 slot 最近一次失败后的退避截止时间 */
const retryAfter = new Map<string, number>();
/** 本进程内已通过 delete_account 删除的账号，防止 8 秒巡检将其原地复活 */
const suppressedAccounts = new Set<string>();

/* ---------------- NeroNet 配置解析与多实例配置生成（导出以便单测） ---------------- */

export interface DiscoveredNeronetEndpoint {
  account: string;
  port: number;
  url: string;
  token: string;
  reportSelfMessage: boolean;
  configFile: string;
}

export interface DetectedQqProcess {
  pid: number;
  exePath: string;
  /** 若命令行带 --from-multiple-login <qq>，则提前知道 QQ 号 */
  qqHint?: string;
}

interface OnebotWsServerEntry {
  name?: string;
  enabled?: boolean;
  host?: string;
  port?: number;
  path?: string;
  role?: string;
  accessToken?: string;
  messageFormat?: string;
  reportSelfMessage?: boolean;
}

function readJsonSafe<T>(file: string): T | null {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function normalizeLoopbackHost(host?: string): string {
  const h = String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === '0.0.0.0' || h === 'localhost') return '127.0.0.1';
  if (h === '::' || h === '::1') return '[::1]';
  return h;
}

/** 写固定目录部署配置 deployment.json（installRoot 与 homeRoot 互不包含） */
export function writeNeronetDeploymentProfile(
  profileFile: string,
  opts: { qqExecutable: string; installRoot: string; homeRoot: string },
): string {
  fs.mkdirSync(path.dirname(profileFile), { recursive: true });
  const doc = {
    schema: 1,
    mode: 'portable',
    allowedComputerName: null,
    qqExecutable: path.resolve(opts.qqExecutable),
    installRoot: path.resolve(opts.installRoot),
    homeRoot: path.resolve(opts.homeRoot),
    managementHosts: ['127.0.0.1', '::1', 'localhost'],
  };
  fs.writeFileSync(profileFile, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  return profileFile;
}

/** 为单个 NeroNet 实例预写独立的 WebUI 端口配置（避免多开抢 5099） */
export function ensureNeronetRuntime(homeDir: string, webuiPort: number): void {
  const cfgDir = path.join(homeDir, 'config');
  fs.mkdirSync(cfgDir, { recursive: true });
  const file = path.join(cfgDir, 'runtime.json');
  const existing = readJsonSafe<Record<string, unknown>>(file) ?? {};
  if (existing.webuiPort === webuiPort && existing.webuiHost === '127.0.0.1') return;
  const next = {
    webuiHost: '127.0.0.1',
    webuiTls: { enabled: false },
    hookAutoLoad: false,
    trustProxy: '',
    logMaxTotalMb: 512,
    logRetainDays: 7,
    logPerUin: false,
    ...existing,
    webuiPort,
  };
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n', 'utf8');
}

/**
 * 确保 NeroNet 数据目录下的 config/neronet-actions.json 开放超级海鸥所需的动作。
 */
export function ensureNeronetActions(homeDir: string): boolean {
  const cfgDir = path.join(homeDir, 'config');
  fs.mkdirSync(cfgDir, { recursive: true });

  const actionsFile = path.join(cfgDir, 'neronet-actions.json');
  const existing = readJsonSafe<{ profiles?: string[]; extraActions?: string[] }>(actionsFile) ?? {};
  const profiles = Array.isArray(existing.profiles) ? [...existing.profiles] : [];
  const rawExtra = Array.isArray(existing.extraActions) ? existing.extraActions : [];
  const extra = rawExtra.filter((a) => typeof a === 'string' && PLAIN_ACTION_RE.test(a));

  let changed = extra.length !== rawExtra.length;
  for (const prof of REQUIRED_PROFILES) {
    if (!profiles.includes(prof)) {
      profiles.push(prof);
      changed = true;
    }
  }
  for (const act of REQUIRED_ACTIONS) {
    if (!extra.includes(act)) {
      extra.push(act);
      changed = true;
    }
  }

  if (changed || !fs.existsSync(actionsFile)) {
    const next = { ...existing, profiles, extraActions: extra };
    fs.writeFileSync(actionsFile, JSON.stringify(next, null, 2) + '\n', 'utf8');
    return true;
  }
  return false;
}

/** 为指定 slot 计算互不冲突的四组端口（WS / WebUI / HTTP / Health） */
export function allocateNeronetPorts(
  portBase: number,
  slotIndex: number,
): { wsPort: number; webuiPort: number; httpPort: number; healthPort: number } {
  const base = portBase > 0 ? portBase : 5322;
  return {
    wsPort: base + slotIndex,
    webuiPort: base + 1000 + slotIndex,
    httpPort: base + 2000 + slotIndex,
    healthPort: base + 3000 + slotIndex,
  };
}

/** 若该目录已生成 onebot_<qq>.json，把端口和 reportSelfMessage 对齐到当前槽位 */
function alignExistingOnebotConfigs(
  homeDir: string,
  ports: { wsPort: number; httpPort: number },
): void {
  const cfgDir = path.join(homeDir, 'config');
  if (!fs.existsSync(cfgDir)) return;
  for (const file of fs.readdirSync(cfgDir).filter((n) => /^onebot_\d{5,}\.json$/.test(n))) {
    const full = path.join(cfgDir, file);
    const doc = readJsonSafe<{
      networks?: {
        wsServers?: OnebotWsServerEntry[];
        httpServers?: OnebotWsServerEntry[];
      };
    }>(full);
    if (!doc?.networks) continue;
    let changed = false;
    const ws = doc.networks.wsServers?.[0];
    if (ws) {
      if (ws.port !== ports.wsPort) {
        ws.port = ports.wsPort;
        changed = true;
      }
      if (ws.reportSelfMessage !== true) {
        ws.reportSelfMessage = true;
        changed = true;
      }
    }
    const http = doc.networks.httpServers?.[0];
    if (http && http.port !== ports.httpPort) {
      http.port = ports.httpPort;
      changed = true;
    }
    if (changed) {
      fs.writeFileSync(full, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    }
  }
}

/**
 * 扫描一个 NeroNet 数据目录，从 config/onebot_<qq>.json 提取可用的正向 WS 服务端点。
 */
export function discoverNeronetEndpoints(homeDir: string): DiscoveredNeronetEndpoint[] {
  const cfgDir = path.join(homeDir, 'config');
  if (!fs.existsSync(cfgDir)) return [];

  let files: string[];
  try {
    files = fs.readdirSync(cfgDir).filter((n) => /^onebot_(\d{5,})\.json$/.test(n));
  } catch {
    return [];
  }

  const out: DiscoveredNeronetEndpoint[] = [];
  for (const file of files) {
    const m = /^onebot_(\d{5,})\.json$/.exec(file);
    if (!m?.[1]) continue;
    const account = m[1];
    const full = path.join(cfgDir, file);
    const doc = readJsonSafe<{ networks?: { wsServers?: OnebotWsServerEntry[] } }>(full);
    const servers = doc?.networks?.wsServers;
    if (!Array.isArray(servers) || servers.length === 0) continue;

    const picked =
      servers.find(
        (s) =>
          s &&
          s.enabled !== false &&
          Number(s.port) > 0 &&
          String(s.role ?? 'Universal').toLowerCase() === 'universal',
      ) ?? servers.find((s) => s && s.enabled !== false && Number(s.port) > 0);

    if (!picked || !picked.port) continue;

    const host = normalizeLoopbackHost(picked.host);
    const rawPath = String(picked.path ?? '/').trim() || '/';
    const normPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    const port = Number(picked.port);
    const url = `ws://${host}:${port}${normPath}`;

    out.push({
      account,
      port,
      url,
      token: String(picked.accessToken ?? ''),
      reportSelfMessage: Boolean(picked.reportSelfMessage),
      configFile: full,
    });
  }

  return out;
}

/* ---------------- 进程检测与多实例拉起 ---------------- */

function isSupervisorAlive(homeDir: string): boolean {
  const active = readJsonSafe<{ pid?: number }>(path.join(homeDir, 'active-supervisor.json'));
  const pid = Number(active?.pid ?? 0);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 枚举本机所有加载了 wrapper.node 的 QQ 主进程（每个登录的 QQ 号一个） */
function detectRunningQqProcesses(): Promise<DetectedQqProcess[]> {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const psScript = [
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$procs = @(Get-Process QQ -ErrorAction SilentlyContinue | Where-Object { try { $_.Modules.ModuleName -contains "wrapper.node" } catch { $false } })',
    'if ($procs.Count -eq 0) { Write-Output "[]"; exit 0 }',
    '$out = @()',
    'foreach ($p in $procs) {',
    '  $out += [pscustomobject]@{ pid = [int]$p.Id; exePath = [string]$p.Path; qqHint = "" }',
    '}',
    'ConvertTo-Json -InputObject $out -Compress',
  ].join('; ');

  return new Promise((resolve) => {
    let settled = false;
    const finish = (list: DetectedQqProcess[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve(list);
    };

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    );
    const killTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 忽略 */
      }
      logErr('[neronet] detectRunningQqProcesses 超时（30s），已终止本次检测');
      finish([]);
    }, 30_000);
    killTimer.unref();

    let out = '';
    child.stdout?.on('data', (b: Buffer) => {
      out += b.toString('utf8');
    });
    child.on('error', () => finish([]));
    child.on('close', () => {
      try {
        const parsed = JSON.parse(out.trim() || '[]') as unknown;
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        const list: DetectedQqProcess[] = [];
        for (const item of arr) {
          const r = item as { pid?: number; exePath?: string; qqHint?: string };
          if (r && Number.isInteger(r.pid) && r.pid! > 0 && r.exePath) {
            list.push({
              pid: r.pid!,
              exePath: r.exePath,
              qqHint: r.qqHint || undefined,
            });
          }
        }
        finish(list);
      } catch {
        finish([]);
      }
    });
  });
}

function slotKeyOf(proc: DetectedQqProcess, unnamedIndex: number): string {
  if (proc.qqHint) return `bot-${proc.qqHint}`;
  return unnamedIndex === 0 ? 'bot-main' : `bot-main-${unnamedIndex}`;
}

function getOrAssignSlotIndex(slotKey: string, homesRoot: string): number {
  const existing = slotIndices.get(slotKey);
  if (existing !== undefined) return existing;

  // 若磁盘上已有该 slot 目录且 runtime.json 已配过 webuiPort，尽量保持稳定
  const used = new Set(slotIndices.values());
  if (fs.existsSync(homesRoot)) {
    const dirs = fs
      .readdirSync(homesRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    for (const d of dirs) {
      if (!slotIndices.has(d)) {
        let idx = 0;
        while (used.has(idx)) idx++;
        slotIndices.set(d, idx);
        used.add(idx);
      }
    }
    const hit = slotIndices.get(slotKey);
    if (hit !== undefined) return hit;
  }

  let idx = 0;
  while (used.has(idx)) idx++;
  slotIndices.set(slotKey, idx);
  return idx;
}

function homesRootOf(host: CompatHost): string {
  return path.join(host.accountsRoot, 'neronet-homes');
}

function isTcpPortOpen(port: number, host = '127.0.0.1', timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    const done = (ok: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/** 为本机所有运行中的 QQ 进程自动拉起各自的 NeroNet 实例 */
async function ensureMultiInstances(host: CompatHost): Promise<void> {
  if (host.cfg.neronet?.autoStart === false) return;
  if (process.platform !== 'win32') return;

  const neronetRoot = path.join(host.clientsRoot, 'NeroNet');
  const startScript = path.join(neronetRoot, 'scripts', 'Start-NeroNet.ps1');
  if (!fs.existsSync(startScript)) return;

  let procs = await detectRunningQqProcesses();
  const adminPid = host.cfg.neronet?.adminPid;
  const botPid = host.cfg.neronet?.botPid;
  if (botPid) procs = procs.filter((p) => p.pid === botPid);
  else if (adminPid) procs = procs.filter((p) => p.pid !== adminPid);

  if (procs.length === 0) {
    if (!waitingForQqLogged) {
      waitingForQqLogged = true;
      log('[neronet] 等待本机桌面 QQ 启动并登录（支持多开，登录后将自动逐个接入）...');
    }
    return;
  }
  waitingForQqLogged = false;

  const homesRoot = homesRootOf(host);
  fs.mkdirSync(homesRoot, { recursive: true });

  // 1) 收集磁盘上所有已绑定过账号的 homeDir（跳过已被 delete_account 抑制的账号）
  const existingBoundSlots: string[] = [];
  for (const d of fs.readdirSync(homesRoot, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const full = path.join(homesRoot, d.name);
    const eps = discoverNeronetEndpoints(full).filter((ep) => !suppressedAccounts.has(ep.account));
    if (eps.length > 0) {
      existingBoundSlots.push(d.name);
    }
  }
  existingBoundSlots.sort();

  // 2) 构造本次要确保运行的 (slotKey, proc) 列表：
  //    - 优先把带精确 qqHint 的 QQ 进程配给对应 bot-<qq> 目录；
  //    - 剩余存活 QQ 依次配给其余已绑定目录；
  //    - 存活 QQ 用完后绝不再把已占用的 PID 复用塞给多余历史目录，防止串号冲突。
  const targets: { slotKey: string; proc: DetectedQqProcess }[] = [];
  const usedSlots = new Set<string>();
  const remainingProcs = [...procs];
  for (let i = 0; i < existingBoundSlots.length; i++) {
    const slotKey = existingBoundSlots[i]!;
    const exactIdx = remainingProcs.findIndex((p) => p.qqHint && `bot-${p.qqHint}` === slotKey);
    if (exactIdx >= 0) {
      const picked = remainingProcs.splice(exactIdx, 1)[0]!;
      usedSlots.add(slotKey);
      targets.push({ slotKey, proc: picked });
    }
  }
  for (let i = 0; i < existingBoundSlots.length; i++) {
    const slotKey = existingBoundSlots[i]!;
    if (usedSlots.has(slotKey)) continue;
    if (remainingProcs.length === 0) break;
    const picked = remainingProcs.shift()!;
    usedSlots.add(slotKey);
    targets.push({ slotKey, proc: picked });
  }
  let unnamedSeq = 0;
  for (const proc of remainingProcs) {
    if (proc.qqHint) {
      const hintSlot = slotKeyOf(proc, 0);
      if (usedSlots.has(hintSlot)) continue;
      usedSlots.add(hintSlot);
      targets.push({ slotKey: hintSlot, proc });
      continue;
    }
    let slotKey = slotKeyOf(proc, unnamedSeq++);
    while (usedSlots.has(slotKey)) {
      slotKey = `bot-main-${++unnamedSeq}`;
    }
    usedSlots.add(slotKey);
    targets.push({ slotKey, proc });
  }

  for (const { slotKey, proc } of targets) {
    const homeDir = path.join(homesRoot, slotKey);
    const profileFile = path.join(homeDir, 'deployment.json');
    const now = Date.now();
    const slotIdx = getOrAssignSlotIndex(slotKey, homesRoot);
    const allocated = allocateNeronetPorts(host.cfg.napcat.portBase, slotIdx);
    const rt = readJsonSafe<{ webuiPort?: number }>(path.join(homeDir, 'config', 'runtime.json'));
    const ports =
      rt && typeof rt.webuiPort === 'number' && rt.webuiPort > 1000
        ? {
            wsPort: rt.webuiPort - 1000,
            webuiPort: rt.webuiPort,
            httpPort: rt.webuiPort + 1000,
            healthPort: rt.webuiPort + 2000,
          }
        : allocated;
    homePorts.set(homeDir, ports);

    if (launchingSlots.has(slotKey)) continue;
    if ((retryAfter.get(slotKey) ?? 0) > now) continue;
    if (isSupervisorAlive(homeDir)) {
      managedHomes.add(homeDir);
      continue;
    }

    try {
      writeNeronetDeploymentProfile(profileFile, {
        qqExecutable: proc.exePath,
        installRoot: host.clientsRoot,
        homeRoot: homesRoot,
      });
      ensureNeronetRuntime(homeDir, ports.webuiPort);
      ensureNeronetActions(homeDir);
      alignExistingOnebotConfigs(homeDir, ports);
    } catch (e) {
      logErr(`[neronet:${slotKey}] 写入配置失败:`, e);
      retryAfter.set(slotKey, now + 30_000);
      continue;
    }

    const esc = (s: string): string => s.replace(/'/g, "''");
    const psCmd =
      `$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ` +
      `& '${esc(startScript)}' ` +
      `-DeploymentProfile '${esc(profileFile)}' ` +
      `-HomeDirectory '${esc(homeDir)}' ` +
      `-BotPid ${proc.pid} -WaitSeconds 20`;

    log(
      `[neronet:${slotKey}] 为 QQ 进程 ${proc.pid} 启动独立 NeroNet（WS:${ports.wsPort} / WebUI:${ports.webuiPort} / Health:${ports.healthPort}）...`,
    );
    launchingSlots.add(slotKey);
    managedHomes.add(homeDir);

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
      {
        cwd: neronetRoot,
        env: {
          ...process.env,
          NERONET_LAUNCHER: '1',
          NERONET_ONEBOT_WS_PORT: String(ports.wsPort),
          NERONET_ONEBOT_HTTP_PORT: String(ports.httpPort),
          NERONET_HEALTH_PORT: String(ports.healthPort),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    const launchTimeout = setTimeout(() => {
      if (!launchingSlots.has(slotKey)) return;
      logErr(`[neronet:${slotKey}] 启动脚本超时（60s），释放槽位并稍后重试`);
      try {
        child.kill('SIGKILL');
      } catch {
        /* 忽略 */
      }
      launchingSlots.delete(slotKey);
      retryAfter.set(slotKey, Date.now() + 20_000);
    }, 60_000);
    launchTimeout.unref();

    const onLine = (isErr: boolean) => (buf: Buffer): void => {
      for (const raw of buf.toString('utf8').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        if (isErr) logErr(`[neronet:${slotKey}] ${line}`);
        else log(`[neronet:${slotKey}] ${line}`);
      }
    };
    child.stdout?.on('data', onLine(false));
    child.stderr?.on('data', onLine(true));
    child.on('exit', (code) => {
      clearTimeout(launchTimeout);
      launchingSlots.delete(slotKey);
      if (code === 0) {
        retryAfter.delete(slotKey);
        if (hostRef) {
          syncFromHomes(hostRef).catch((e) => logErr(`[neronet:${slotKey}] syncFromHomes 失败:`, e));
        }
      } else {
        retryAfter.set(slotKey, Date.now() + 20_000);
        logErr(`[neronet:${slotKey}] 启动退出 code=${code}，20 秒后重试`);
      }
    });
    child.on('error', (e) => {
      clearTimeout(launchTimeout);
      launchingSlots.delete(slotKey);
      retryAfter.set(slotKey, Date.now() + 20_000);
      logErr(`[neronet:${slotKey}] 启动失败: ${e.message}`);
    });
  }
}

function collectHomeDirs(host: CompatHost): string[] {
  const set = new Set<string>();

  // 1) 多实例托管目录 accounts/neronet-homes/*（只扫描 supervisor 活着的目录，避免连到已停旧目录的旧端口）
  const homesRoot = homesRootOf(host);
  if (fs.existsSync(homesRoot)) {
    for (const d of fs.readdirSync(homesRoot, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const full = path.join(homesRoot, d.name);
      if (isSupervisorAlive(full)) set.add(full);
    }
  }

  // 2) 兼容用户手动配置的数据目录
  for (const h of host.cfg.neronet?.homes ?? []) {
    if (h) set.add(path.resolve(h));
  }

  // 3) 兼容单实例默认目录 QQ_bot/Client/NeroNet/data（仅当该目录里有活着的 supervisor）
  const legacyHome = path.join(host.clientsRoot, 'NeroNet', 'data');
  if (fs.existsSync(legacyHome) && isSupervisorAlive(legacyHome)) {
    set.add(legacyHome);
  }

  return [...set];
}

async function syncFromHomes(host: CompatHost): Promise<void> {
  if (!manager || syncInProgress) return;
  syncInProgress = true;
  try {
    await syncFromHomesInner(host);
  } finally {
    syncInProgress = false;
  }
}

async function syncFromHomesInner(host: CompatHost): Promise<void> {
  if (!manager) return;

  for (const home of collectHomeDirs(host)) {
    if (!fs.existsSync(home)) continue;

    for (const ep of discoverNeronetEndpoints(home)) {
      if (suppressedAccounts.has(ep.account)) continue;
      const overridePort = homePorts.get(home)?.wsPort;
      const actualPort = overridePort ?? ep.port;
      const actualUrl = overridePort ? `ws://127.0.0.1:${overridePort}/` : ep.url;
      const sig = `${actualUrl}|${ep.token}`;
      if (attachedSig.get(ep.account) === sig) continue;

      // 等 WS 端口真正就绪后再 attach，避免对未登录的账号狂刷 ECONNREFUSED
      if (!(await isTcpPortOpen(actualPort))) continue;
      attachedSig.set(ep.account, sig);

      const prevAcc = getAccount(host.db, ep.account);
      insertAccount(host.db, {
        number: ep.account,
        kind: 'qq',
        driver: name,
        alias: prevAcc?.alias ?? '',
        state: 'offline',
        default_permission: prevAcc?.default_permission ?? 0,
        port: actualPort,
        dir_key: prevAcc?.dir_key ?? '',
        created_at: prevAcc?.created_at,
      });

      manager.attach(ep.account, actualPort, ep.token, actualUrl);
      log(`[neronet] 已接入账号 ${ep.account} -> ${actualUrl}`);
    }
  }

  for (const ext of host.cfg.neronet?.external ?? []) {
    if (!ext.account || (!ext.port && !ext.url)) continue;
    const port = ext.port || 3001;
    const url = ext.url || `ws://127.0.0.1:${port}/`;
    const token = ext.token ?? '';
    const sig = `${url}|${token}`;
    if (attachedSig.get(ext.account) === sig) continue;
    attachedSig.set(ext.account, sig);

    const prevExt = getAccount(host.db, String(ext.account));
    insertAccount(host.db, {
      number: String(ext.account),
      kind: 'qq',
      driver: name,
      alias: prevExt?.alias ?? '',
      state: 'offline',
      default_permission: prevExt?.default_permission ?? 0,
      port,
      dir_key: prevExt?.dir_key ?? '',
      created_at: prevExt?.created_at,
    });
    manager.attach(String(ext.account), port, token, url);
    log(`[neronet] 已接入外部配置账号 ${ext.account} -> ${url}`);
  }
}

/* ---------------- 兼容层统一导出 ---------------- */

export async function init(host: CompatHost): Promise<void> {
  hostRef = host;
  launchingSlots.clear();
  managedHomes.clear();
  slotIndices.clear();
  homePorts.clear();
  attachedSig.clear();
  retryAfter.clear();
  suppressedAccounts.clear();
  waitingForQqLogged = false;
  scanInProgress = false;
  syncInProgress = false;
  manager = new NapcatManager(host.db, host.cfg);

  await ensureMultiInstances(host);
  await syncFromHomes(host);

  // 每 8 秒巡检：新开的 QQ 自动分配独立 NeroNet 实例，已就绪的自动挂入 WS 连接池（带防重入锁）
  scanTimer = setInterval(() => {
    if (!hostRef || scanInProgress) return;
    scanInProgress = true;
    const h = hostRef;
    ensureMultiInstances(h)
      .then(() => (hostRef ? syncFromHomes(h) : undefined))
      .catch((e) => logErr('[neronet] 定时巡检异常:', e))
      .finally(() => {
        scanInProgress = false;
      });
  }, 8000);
  scanTimer.unref();
}

export function shutdown(): void {
  if (scanTimer) {
    clearInterval(scanTimer);
    scanTimer = null;
  }
  attachedSig.clear();
  manager?.closeAll();
  manager = null;

  if (hostRef && process.platform === 'win32') {
    const neronetRoot = path.join(hostRef.clientsRoot, 'NeroNet');
    const stopScript = path.join(neronetRoot, 'scripts', 'Stop-NeroNet.ps1');
    if (fs.existsSync(stopScript)) {
      for (const homeDir of managedHomes) {
        if (!isSupervisorAlive(homeDir)) continue;
        spawnSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            stopScript,
            '-HomeDirectory',
            homeDir,
          ],
          { cwd: neronetRoot, stdio: 'ignore', windowsHide: true, timeout: 5000 },
        );
      }
    }
  }
  managedHomes.clear();
  launchingSlots.clear();
}

export function stopAccount(account: string): void {
  suppressedAccounts.add(account);
  attachedSig.delete(account);
  manager?.detach(account);

  // 同时停止该账号对应的 NeroNet supervisor，防止 8 秒后巡检复活
  if (hostRef && process.platform === 'win32') {
    const neronetRoot = path.join(hostRef.clientsRoot, 'NeroNet');
    const stopScript = path.join(neronetRoot, 'scripts', 'Stop-NeroNet.ps1');
    if (fs.existsSync(stopScript)) {
      for (const homeDir of collectHomeDirs(hostRef)) {
        const hasAcc = discoverNeronetEndpoints(homeDir).some((ep) => ep.account === account);
        if (!hasAcc || !isSupervisorAlive(homeDir)) continue;
        spawnSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            stopScript,
            '-HomeDirectory',
            homeDir,
          ],
          { cwd: neronetRoot, stdio: 'ignore', windowsHide: true, timeout: 5000 },
        );
        managedHomes.delete(homeDir);
      }
    }
  }
}

export function isLive(account: string): boolean {
  const link = manager?.get(account);
  return !!link && link.apiReady;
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

export async function sendSegmentsEx(
  account: string,
  conv: string,
  type: ConvType,
  segments: Segment[],
): Promise<{ state: 'sent' | 'queued' | 'failed'; messageId?: string }> {
  if (!manager) return { state: 'failed' };
  return manager.sendSegmentsEx(account, conv, type, segments);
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
  if (!manager) return { ok: false, detail: 'NeroNet manager not initialized' };
  return manager.handleRequest(account, req);
}

export async function callAction(
  account: string,
  action: string,
  params: Record<string, unknown> = {},
): Promise<ActionCallResult> {
  if (!manager) return { ok: false, retcode: 1404, data: null, detail: 'NeroNet manager not initialized' };
  return manager.callAction(account, action, params);
}
