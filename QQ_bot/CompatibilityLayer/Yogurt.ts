/**
 * Yogurt (acidify-core · Milky 1.3 协议) 兼容层
 *
 * 原生 Windows 无头纯协议，不依赖桌面 QQ，天然支持单机无限多开：
 *   - 共用一份 QQ_bot/Client/Yogurt/yogurt.exe（25 MB 单文件，无需复制）
 *   - 每个 QQ 号独享 accounts/<dirKey>/yogurt/ 工作目录与独立 Milky HTTP/WS 端口（portBase 起）
 *   - 走标准 Milky 1.3：POST /api/:action 调用指令，WS /event 接收事件流
 *   - 需在 config.json 配置 yogurt.signApiUrl 与 yogurt.signToken（见 LagrangeDev/SignApiGuide）
 */
const ENABLED = false;

export function getEnable(): boolean {
  return ENABLED;
}

export const name = 'yogurt';
export const label = 'Yogurt (Milky 无头多开)';
export const supportsSignin = true;

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import type { DB } from '../../src/db/index.js';
import { getAccount, insertAccount, listAccounts, setAccountState, type AccountRow } from '../../src/db/account.js';
import { getConv, upsertConv, upsertConvs, type ConvType } from '../../src/db/conv.js';
import { insertMsg } from '../../src/db/msg.js';
import { enqueueMedia } from '../../src/mediaQueue.js';
import { accountPaths, readAccountMeta } from '../../src/napcat/launch.js';
import type { LoginInfo, MessageSegment } from '../../src/napcat/types.js';
import type { OutKind } from '../../src/outbound.js';
import { isBlank, parseAnsiQr, renderPng, stripAnsi, toDataUrl } from '../../src/signin/qr.js';
import type { LaunchRequest, ProvisionedInstance } from '../../src/signin/types.js';
import { log, logErr } from '../../src/util.js';
import type { CompatHost, ContactEntry } from './_types.js';

const RING = 400;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/* ---------------- Milky 1.3 协议类型与工具（导出以便单测） ---------------- */

export interface MilkyApiResponse<T = unknown> {
  status: 'ok' | 'failed';
  retcode: number;
  data?: T;
  message?: string;
}

export interface MilkySegment {
  type: string;
  data: Record<string, unknown>;
}

export interface MilkyIncomingMessage {
  message_scene: 'friend' | 'group' | 'temp';
  peer_id: number;
  message_seq: number;
  sender_id: number;
  time: number;
  segments: MilkySegment[];
  friend?: { user_id?: number; nickname?: string; remark?: string };
  group?: { group_id?: number; group_name?: string };
  group_member?: { user_id?: number; nickname?: string; card?: string };
}

export interface MilkyEvent {
  event_type: string;
  time: number;
  self_id: number;
  data: Record<string, unknown>;
}

export interface YogurtConfigV3 {
  configVersion: 3;
  protocol: {
    uin: number;
    password: string;
    os: string;
    version: string;
    signApiUrl: string;
    pcLagrangeSignToken: string;
    androidUseLegacySign: boolean;
    autoRenewSession: boolean;
  };
  milky: {
    http: {
      host: string;
      port: number;
      prefix: string;
      accessToken: string;
      corsOrigins: string[];
    };
    webhook: { endpoints: unknown[] };
    reportSelfMessage: boolean;
    preloadContacts: boolean;
    ffmpegPath: string;
  };
  logging: {
    ansiLevel: string;
    coreLogLevel: string;
  };
  security: {
    skipOnLaunchListenAddressCheck: boolean;
  };
  debug: {
    enableFaceDetailsApi: boolean;
  };
}

export function buildYogurtConfig(opts: {
  port: number;
  accessToken: string;
  signApiUrl: string;
  signToken?: string;
  uin?: number;
  os?: string;
  version?: string;
}): YogurtConfigV3 {
  return {
    configVersion: 3,
    protocol: {
      uin: opts.uin ?? 0,
      password: '',
      os: opts.os || 'Linux',
      version: opts.version || 'fetched',
      signApiUrl: opts.signApiUrl,
      pcLagrangeSignToken: opts.signToken ?? '',
      androidUseLegacySign: false,
      autoRenewSession: true,
    },
    milky: {
      http: {
        host: '127.0.0.1',
        port: opts.port,
        prefix: '',
        accessToken: opts.accessToken,
        corsOrigins: [],
      },
      webhook: { endpoints: [] },
      reportSelfMessage: true,
      preloadContacts: false,
      ffmpegPath: '',
    },
    logging: {
      ansiLevel: 'ANSI256',
      coreLogLevel: 'INFO',
    },
    security: {
      skipOnLaunchListenAddressCheck: true,
    },
    debug: {
      enableFaceDetailsApi: false,
    },
  };
}

export function toMilkyUri(content: string): string {
  if (/^(https?:|base64:|file:)/i.test(content)) return content;
  const normalized = content.replace(/\\/g, '/');
  return normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`;
}

export function buildMilkyOutgoingSegment(kind: OutKind, content: string): MilkySegment {
  if (kind === 'text') return { type: 'text', data: { text: content } };
  if (kind === 'image') return { type: 'image', data: { uri: toMilkyUri(content), sub_type: 'normal' } };
  if (kind === 'record') return { type: 'record', data: { uri: toMilkyUri(content) } };
  return { type: 'text', data: { text: content } };
}

const PLACEHOLDER: Record<string, string> = {
  face: '[表情]',
  market_face: '[表情]',
  image: '[图片]',
  record: '[语音]',
  video: '[视频]',
  file: '[文件]',
  reply: '[回复]',
  forward: '[合并转发]',
  light_app: '[小程序]',
  xml: '[XML]',
  markdown: '[Markdown]',
};

/** 把 Milky IncomingSegment[] 转换为内部统一段与展示纯文本 */
export function convertMilkySegments(segs: MilkySegment[]): {
  segments: MessageSegment[];
  text: string;
  kind: string;
} {
  const out: MessageSegment[] = [];
  let text = '';
  const kinds = new Set<string>();

  for (const s of segs ?? []) {
    const d = s.data ?? {};
    if (s.type === 'text') {
      const t = String(d.text ?? '');
      out.push({ type: 'text', data: { text: t } });
      text += t;
      continue;
    }
    if (s.type === 'mention') {
      const qq = String(d.user_id ?? '');
      out.push({ type: 'at', data: { qq } });
      kinds.add('at');
      text += `@${qq} `;
      continue;
    }
    if (s.type === 'mention_all') {
      out.push({ type: 'at', data: { qq: 'all' } });
      kinds.add('at');
      text += '@全体成员';
      continue;
    }
    if (s.type === 'image' || s.type === 'record' || s.type === 'video') {
      const url = typeof d.temp_url === 'string' ? d.temp_url : undefined;
      const file = typeof d.resource_id === 'string' ? d.resource_id : undefined;
      out.push({ type: s.type, data: { ...d, url, file } });
      kinds.add(s.type);
      text += PLACEHOLDER[s.type] ?? `[${s.type}]`;
      continue;
    }
    out.push({ type: s.type, data: d });
    kinds.add(s.type);
    text += PLACEHOLDER[s.type] ?? `[${s.type}]`;
  }

  let kind = 'text';
  if (kinds.size === 1) kind = [...kinds][0] as string;
  else if (kinds.size > 1) kind = 'mixed';

  return { segments: out, text, kind };
}

/* ---------------- Milky 单账号连接客户端 ---------------- */

export class MilkyLink {
  private ws: WebSocket | null = null;
  private closed = false;
  private retry = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private readonly baseHttp: string;
  private readonly wsUrl: string;

  constructor(
    private readonly opt: {
      account: string;
      host?: string;
      port: number;
      prefix?: string;
      token?: string;
      onEvent: (ev: MilkyEvent) => void;
      onOpen: () => void;
      onClose: () => void;
    },
  ) {
    const h = opt.host || '127.0.0.1';
    const rawPre = (opt.prefix || '').trim().replace(/\/+$/, '');
    const pre = rawPre ? (rawPre.startsWith('/') ? rawPre : `/${rawPre}`) : '';
    this.baseHttp = `http://${h}:${opt.port}${pre}/api`;
    this.wsUrl = `ws://${h}:${opt.port}${pre}/event`;
  }

  get ready(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  connect(): void {
    this.closed = false;
    this.open();
  }

  private open(): void {
    if (this.closed) return;
    const headers = this.opt.token ? { authorization: `Bearer ${this.opt.token}` } : {};
    const ws = new WebSocket(this.wsUrl, { headers });
    this.ws = ws;

    ws.on('open', () => {
      this.retry = 0;
      log(`[yogurt:${this.opt.account}] milky ws open (${this.wsUrl})`);
      this.opt.onOpen();
    });

    ws.on('message', (raw: WebSocket.RawData) => {
      try {
        const ev = JSON.parse(raw.toString()) as MilkyEvent;
        if (ev && typeof ev.event_type === 'string') {
          this.opt.onEvent(ev);
        }
      } catch (e) {
        logErr(`[yogurt:${this.opt.account}] event parse/handle failed:`, e);
      }
    });

    ws.on('error', (e: Error) => {
      logErr(`[yogurt:${this.opt.account}] milky ws error: ${e.message}`);
    });

    ws.on('close', () => {
      this.ws = null;
      this.opt.onClose();
      this.scheduleRetry();
    });
  }

  private scheduleRetry(): void {
    if (this.closed || this.retryTimer) return;
    this.retry = Math.min(this.retry + 1, 8);
    const delay = Math.min(500 * 2 ** (this.retry - 1), 10_000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.closed) this.open();
    }, delay);
  }

  async call<T = unknown>(action: string, params: Record<string, unknown> = {}): Promise<MilkyApiResponse<T>> {
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (this.opt.token) headers.authorization = `Bearer ${this.opt.token}`;
      const res = await fetch(`${this.baseHttp}/${action}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        return { status: 'failed', retcode: -res.status, message: `HTTP ${res.status}` };
      }
      return (await res.json()) as MilkyApiResponse<T>;
    } catch (e) {
      return { status: 'failed', retcode: -1, message: String(e) };
    }
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }
}

/* ---------------- 多账号管理与事件落库 ---------------- */

let hostRef: CompatHost | null = null;
const links = new Map<string, MilkyLink>();
const selfIds = new Map<string, number>();
const children = new Map<string, ChildProcess>();
let stopped = false;

function resolveYogurtExe(host: CompatHost): string {
  const custom = host.cfg.yogurt?.exePath;
  if (custom && fs.existsSync(custom)) return path.resolve(custom);
  return path.join(host.clientsRoot, 'Yogurt', process.platform === 'win32' ? 'yogurt.exe' : 'yogurt');
}

function yogurtWorkDir(accountsRoot: string, dirKey: string): string {
  return path.join(accountPaths(accountsRoot, dirKey).root, 'yogurt');
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    /* ignore */
  }
}

function safeSetState(db: DB, account: string, state: 'online' | 'offline' | 'need_login'): void {
  if (stopped) return;
  try {
    setAccountState(db, account, state);
  } catch {
    /* ignore */
  }
}

function attachAccount(
  db: DB,
  account: string,
  port: number,
  token = '',
  host = '127.0.0.1',
  prefix = '',
): MilkyLink {
  links.get(account)?.close();
  const link = new MilkyLink({
    account,
    host,
    port,
    prefix,
    token,
    onOpen: () => {
      void probeAndSync(db, account);
    },
    onClose: () => {
      safeSetState(db, account, 'offline');
    },
    onEvent: (ev) => {
      handleMilkyEvent(db, account, ev);
    },
  });
  links.set(account, link);
  link.connect();
  log(`[yogurt] attach account=${account} http://${host}:${port}${prefix}`);
  return link;
}

async function probeAndSync(db: DB, account: string): Promise<void> {
  const link = links.get(account);
  if (!link) return;

  const res = await link.call<{ uin?: number; nickname?: string }>('get_login_info', {});
  if (res.status !== 'ok' || !res.data?.uin) {
    safeSetState(db, account, 'need_login');
    return;
  }

  selfIds.set(account, res.data.uin);
  const acc = getAccount(db, account);
  if (acc && !acc.alias && res.data.nickname) {
    db.prepare('UPDATE account SET alias = ? WHERE number = ?').run(res.data.nickname, account);
  }
  safeSetState(db, account, 'online');
  log(`[yogurt] account=${account} logged in as ${res.data.uin}`);

  const contacts = await getContacts(account);
  if (contacts.length > 0 && acc) {
    upsertConvs(
      db,
      contacts.map((c) => ({
        account,
        number: c.number,
        type: c.type,
        name: c.name,
        permission: acc.default_permission,
      })),
    );
    log(`[yogurt:${account}] synced ${contacts.length} conversation(s)`);
  }
}

export function ingestMilkyEvent(db: DB, account: string, ev: MilkyEvent): void {
  if (ev.event_type === 'bot_offline') {
    safeSetState(db, account, 'offline');
    return;
  }
  if (ev.event_type !== 'message_receive') return;

  const acc = getAccount(db, account);
  const selfId = selfIds.get(account) ?? ev.self_id;
  if (!acc || !selfId) return;

  const msg = ev.data as unknown as MilkyIncomingMessage;
  if (!msg || !msg.peer_id) return;

  const isGroup = msg.message_scene === 'group';
  const peer = String(msg.peer_id);
  const dir: 'in' | 'out' = String(msg.sender_id) === String(selfId) ? 'out' : 'in';
  const type: ConvType = isGroup ? 'group' : 'contact';

  if (!getConv(db, account, peer)) {
    const convName = isGroup
      ? (msg.group?.group_name || '')
      : (msg.friend?.remark || msg.friend?.nickname || '');
    upsertConv(db, {
      account,
      number: peer,
      type,
      name: convName,
      permission: acc.default_permission,
    });
  }

  const { segments, text, kind } = convertMilkySegments(msg.segments ?? []);
  const fromId = String(msg.sender_id);
  const fromName =
    dir === 'out'
      ? ''
      : isGroup
        ? (msg.group_member?.card || msg.group_member?.nickname || fromId)
        : (msg.friend?.remark || msg.friend?.nickname || fromId);

  let inserted: { id: number; date: number };
  try {
    inserted = insertMsg(db, {
      account,
      conv: peer,
      dir,
      kind,
      from_id: fromId,
      from_name: fromName,
      text,
      segments,
      platform_ts: msg.time ? msg.time * 1000 : 0,
    });
  } catch (e) {
    logErr(`[yogurt:${account}] insert failed:`, e);
    return;
  }

  for (const s of segments) {
    if (s.type === 'text') continue;
    const url = typeof s.data?.url === 'string' ? (s.data.url as string) : null;
    const file = typeof s.data?.file === 'string' ? (s.data.file as string) : null;
    if (url || file) {
      enqueueMedia(db, inserted.id, { url, file });
    }
  }
}

function handleMilkyEvent(db: DB, account: string, ev: MilkyEvent): void {
  if (stopped) return;
  ingestMilkyEvent(db, account, ev);
}

function bootAccount(host: CompatHost, acc: AccountRow): boolean {
  if (children.has(acc.number)) return true;

  const exe = resolveYogurtExe(host);
  if (!fs.existsSync(exe)) {
    logErr(`[yogurt:${acc.number}] 找不到 yogurt.exe: ${exe}`);
    return false;
  }

  const dirKey = acc.dir_key || acc.number;
  const workDir = yogurtWorkDir(host.accountsRoot, dirKey);
  const paths = accountPaths(host.accountsRoot, dirKey);
  const meta = readAccountMeta(paths);
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(paths.logs, { recursive: true });

  const cfgFile = path.join(workDir, 'config.json');
  const signApiUrl = host.cfg.yogurt?.signApiUrl ?? '';
  if (!fs.existsSync(cfgFile) && signApiUrl) {
    const cfg = buildYogurtConfig({
      port: acc.port,
      accessToken: meta?.wsToken ?? '',
      signApiUrl,
      signToken: host.cfg.yogurt?.signToken,
      uin: Number(acc.number) || 0,
      os: host.cfg.yogurt?.os,
      version: host.cfg.yogurt?.version,
    });
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2), 'utf8');
  }

  const stream = fs.createWriteStream(path.join(paths.logs, 'yogurt.log'), { flags: 'a' });
  log(`[yogurt:${acc.number}] 拉起实例，端口 ${acc.port}`);
  const child = spawn(exe, [], {
    cwd: workDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.set(acc.number, child);

  const pipe = (b: Buffer): void => {
    stream.write(b);
  };
  child.stdout?.on('data', pipe);
  child.stderr?.on('data', pipe);
  child.on('exit', (code, sig) => {
    children.delete(acc.number);
    stream.end();
    if (!stopped) logErr(`[yogurt:${acc.number}] 实例退出 code=${code} sig=${sig ?? ''}`);
  });
  child.on('error', (e) => {
    children.delete(acc.number);
    logErr(`[yogurt:${acc.number}] 启动失败: ${e.message}`);
  });

  return true;
}

/* ---------------- 兼容层统一导出 ---------------- */

export async function init(host: CompatHost): Promise<void> {
  stopped = false;
  hostRef = host;

  // 1) 启动所有归属 yogurt 的已入库账号
  for (const a of listAccounts(host.db)) {
    if (a.kind !== 'qq' || a.state === 'disabled') continue;
    if ((a.driver || 'napcat') !== name) continue;
    if (a.port <= 0) continue;

    const dirKey = a.dir_key || a.number;
    const token = readAccountMeta(accountPaths(host.accountsRoot, dirKey))?.wsToken ?? '';
    bootAccount(host, a);
    attachAccount(host.db, a.number, a.port, token);
  }

  // 2) 接入 config.json 里配置的外部 Milky 端点（Yogurt / Lagrange.Milky 通用）
  for (const ext of host.cfg.yogurt?.external ?? []) {
    if (!ext.account || !ext.port) continue;
    insertAccount(host.db, {
      number: String(ext.account),
      kind: 'qq',
      driver: name,
      state: 'offline',
      port: ext.port,
      dir_key: '',
    });
    attachAccount(host.db, String(ext.account), ext.port, ext.token ?? '', ext.host ?? '127.0.0.1', ext.prefix ?? '');
  }
}

export function shutdown(): void {
  stopped = true;
  for (const [, link] of links) link.close();
  links.clear();
  selfIds.clear();
  for (const [, child] of children) killTree(child);
  children.clear();
}

export async function stopAccount(account: string): Promise<void> {
  links.get(account)?.close();
  links.delete(account);
  selfIds.delete(account);
  const child = children.get(account);
  if (child) {
    children.delete(account);
    killTree(child);
    await sleep(500);
  }
}

export function isLive(account: string): boolean {
  const link = links.get(account);
  return !!link && link.ready;
}

export function onAccountReady(qqNumber: string, port: number, wsToken: string): void {
  if (!hostRef) return;
  attachAccount(hostRef.db, qqNumber, port, wsToken);
}

export async function sendMessage(
  account: string,
  conv: string,
  type: ConvType,
  kind: OutKind,
  content: string,
): Promise<'sent' | 'queued' | 'failed'> {
  const link = links.get(account);
  if (!link || !link.ready) return 'failed';

  const seg = buildMilkyOutgoingSegment(kind, content);
  const action = type === 'group' ? 'send_group_message' : 'send_private_message';
  const params: Record<string, unknown> =
    type === 'group'
      ? { group_id: Number(conv), message: [seg] }
      : { user_id: Number(conv), message: [seg] };

  const res = await link.call(action, params);
  if (res.status !== 'ok') {
    logErr(`[yogurt:${account}] ${action} failed: retcode=${res.retcode} ${res.message ?? ''}`);
    return 'failed';
  }
  return 'sent';
}

export async function getContacts(account: string): Promise<ContactEntry[]> {
  const link = links.get(account);
  if (!link) return [];

  const [friendsRes, groupsRes] = await Promise.all([
    link.call<{ friends?: { user_id: number; nickname?: string; remark?: string }[] }>('get_friend_list', {
      no_cache: false,
    }),
    link.call<{ groups?: { group_id: number; group_name?: string }[] }>('get_group_list', {
      no_cache: false,
    }),
  ]);

  const out: ContactEntry[] = [];
  if (friendsRes.status === 'ok' && Array.isArray(friendsRes.data?.friends)) {
    for (const f of friendsRes.data.friends) {
      out.push({
        number: String(f.user_id),
        type: 'contact',
        name: f.remark || f.nickname || String(f.user_id),
      });
    }
  }
  if (groupsRes.status === 'ok' && Array.isArray(groupsRes.data?.groups)) {
    for (const g of groupsRes.data.groups) {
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
  const link = links.get(account);
  if (!link) return null;
  const res = await link.call<{ uin?: number; nickname?: string }>('get_login_info', {});
  if (res.status !== 'ok' || !res.data?.uin) return null;
  return { user_id: res.data.uin, nickname: res.data.nickname ?? '' };
}

export async function getImage(account: string, file: string): Promise<string | null> {
  const link = links.get(account);
  if (!link || !file) return null;
  const res = await link.call<{ url?: string }>('get_resource_temp_url', { resource_id: file });
  return res.status === 'ok' && typeof res.data?.url === 'string' ? res.data.url : null;
}

export async function setAvatar(account: string, fileRef: string): Promise<boolean> {
  const link = links.get(account);
  if (!link || !link.ready) return false;
  const res = await link.call('set_avatar', { uri: toMilkyUri(fileRef) });
  return res.status === 'ok';
}

/* ---------------- 扫码登录（Provisioner） ---------------- */

export async function launchSignin(req: LaunchRequest): Promise<ProvisionedInstance> {
  if (!hostRef) throw new Error('Yogurt 兼容层尚未初始化');

  const exe = resolveYogurtExe(hostRef);
  if (!fs.existsSync(exe)) {
    throw new Error(`找不到 Yogurt 可执行文件：请放置 yogurt.exe 到 ${exe}`);
  }

  const signApiUrl = (hostRef.cfg.yogurt?.signApiUrl ?? '').trim();
  if (!signApiUrl) {
    throw new Error(
      '尚未配置 Yogurt 签名服务：请在 config.json 中添加 "yogurt": { "signApiUrl": "https://sign.lagrangecore.org", "signToken": "<你的Signer Token>" }（申请教程见 github.com/LagrangeDev/SignApiGuide）',
    );
  }

  const paths = accountPaths(hostRef.accountsRoot, req.dirKey);
  const workDir = yogurtWorkDir(hostRef.accountsRoot, req.dirKey);
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(paths.logs, { recursive: true });

  const cfg = buildYogurtConfig({
    port: req.port,
    accessToken: req.wsToken,
    signApiUrl,
    signToken: hostRef.cfg.yogurt?.signToken,
    os: hostRef.cfg.yogurt?.os,
    version: hostRef.cfg.yogurt?.version,
  });
  fs.writeFileSync(path.join(workDir, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');
  req.onLog?.(`Yogurt 配置就绪：Milky 端口 ${req.port}`);

  const inst = new YogurtSigninInstance(exe, workDir, paths.logs, req);
  await inst.start();
  inst.qrcode = await inst.acquireQr(req.qrTimeoutMs);
  return inst;
}

class YogurtSigninInstance implements ProvisionedInstance {
  qrcode = '';
  private child: ChildProcess | null = null;
  private lines: string[] = [];
  private logStream: fs.WriteStream | null = null;
  private exitCode: number | null = null;
  private fatalMsg: string | null = null;
  private killed = false;

  constructor(
    private readonly exe: string,
    private readonly workDir: string,
    private readonly logsDir: string,
    private readonly req: LaunchRequest,
  ) {}

  private log(line: string): void {
    this.req.onLog?.(line);
  }

  async start(): Promise<void> {
    fs.mkdirSync(this.logsDir, { recursive: true });
    this.logStream = fs.createWriteStream(path.join(this.logsDir, 'yogurt.log'), { flags: 'a' });

    this.log(`启动 ${this.exe}`);
    const child = spawn(this.exe, [], {
      cwd: this.workDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    const onData = (buf: Buffer): void => {
      const text = buf.toString('utf8');
      this.logStream?.write(text);
      for (const raw of text.split(/\r?\n/)) {
        const line = stripAnsi(raw).trimEnd();
        if (!line) continue;
        this.lines.push(line);
        if (this.lines.length > RING) this.lines.shift();
        if (!this.fatalMsg && /FATAL|401|403|SignApi|signApiUrl.*empty/i.test(line)) {
          this.fatalMsg = this.lines.slice(-4).join(' | ');
        }
      }
    };

    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', (code, sig) => {
      this.exitCode = code;
      this.log(`Yogurt 进程退出 code=${code} sig=${sig ?? ''}`);
    });
    child.on('error', (e) => {
      this.exitCode = -1;
      logErr(`[yogurt:signin] 启动失败: ${e.message}`);
    });

    await sleep(1000);
    if (this.fatalMsg) {
      await this.kill();
      throw new Error(this.fatalMsg);
    }
    if (this.exitCode !== null) {
      const tail = this.lines.slice(-5).join(' | ');
      throw new Error(`Yogurt 启动后立刻退出（code=${this.exitCode}）${tail ? ': ' + tail : ''}`);
    }
  }

  alive(): boolean {
    return !this.killed && this.exitCode === null && this.child !== null;
  }

  currentQr(): string | null {
    // 1) 磁盘 qrcode.png
    for (const rel of ['qrcode.png', 'data/qrcode.png']) {
      try {
        const buf = fs.readFileSync(path.join(this.workDir, rel));
        if (buf.length > 0) return `data:image/png;base64,${buf.toString('base64')}`;
      } catch {
        /* ignore */
      }
    }
    // 2) 控制台 ANSI 点阵二维码
    const matrix = parseAnsiQr(this.lines);
    if (matrix && !isBlank(matrix)) {
      return toDataUrl(renderPng(matrix, { scale: 6, quietZone: 4 }));
    }
    return this.qrcode || null;
  }

  async acquireQr(timeoutMs: number): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.fatalMsg) {
        await this.kill();
        throw new Error(this.fatalMsg);
      }
      if (this.exitCode !== null) {
        const tail = this.lines.slice(-5).join(' | ');
        throw new Error(`Yogurt 实例已退出，拿不到二维码${tail ? ': ' + tail : ''}`);
      }
      const qr = this.currentQr();
      if (qr) {
        this.log('已获取 Yogurt 登录二维码');
        return qr;
      }
      await sleep(300);
    }
    throw new Error('等待 Yogurt 二维码超时');
  }

  private async probeLogin(): Promise<string | null> {
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (this.req.wsToken) headers.authorization = `Bearer ${this.req.wsToken}`;
      const res = await fetch(`http://127.0.0.1:${this.req.port}/api/get_login_info`, {
        method: 'POST',
        headers,
        body: '{}',
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as MilkyApiResponse<{ uin?: number }>;
      if (json.status === 'ok' && json.data?.uin) {
        return String(json.data.uin);
      }
    } catch {
      /* 还没起来 */
    }
    return null;
  }

  async waitForLogin(timeoutMs: number): Promise<string | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.exitCode !== null) return null;
      const uin = await this.probeLogin();
      if (uin) {
        this.log(`从 Milky 端口探测到登录成功: ${uin}`);
        // 把 child 交给常驻表接管，防止 signin 结束后丢失进程引用
        if (this.child) {
          children.set(uin, this.child);
          this.child = null;
        }
        return uin;
      }
      await sleep(1000);
    }
    return null;
  }

  async kill(): Promise<void> {
    this.killed = true;
    const child = this.child;
    if (child) killTree(child);
    await sleep(500);
    this.logStream?.end();
    this.logStream = null;
    this.child = null;
  }
}
