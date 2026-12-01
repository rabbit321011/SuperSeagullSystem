import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 一个终端 = 一个 key。permission 只用来和会话的 permission 比大小，数值无固定含义 */
export interface KeyConf {
  id: string;
  secret: string;
  permission: number;
}

/** key 的可见范围：能访问哪个账号的哪个会话（权限值统一取 keys[].permission） */
export interface AclConf {
  key: string;
  account: string; // 账号号，'*' 通配
  conv: string; // 会话号，'*' 通配
  /** @deprecated 已取消细粒度 acl.permission，老配置保留该字段会被忽略 */
  permission?: number;
}

export interface NapcatConf {
  /** NapCat.Shell 母本目录，账号实例从它复制 */
  shellPath: string;
  /** QQ 安装母本目录，账号实例从它复制 */
  qqPath: string;
  /** 每个账号实例的 WS 端口从这里往上分配 */
  portBase: number;
  heartInterval: number;
  /** 二维码有效时长，默认 120 秒 */
  qrTimeoutMs?: number;
}

export interface NeronetExternalConf {
  account: string;
  port: number;
  url?: string;
  token?: string;
}

export interface NeronetConf {
  /** 是否在 init 时自动启动 QQ_bot/Client/NeroNet（默认 true） */
  autoStart?: boolean;
  /** 电脑上运行多个 QQ 时，可选指定机器人 QQ 进程号（-BotPid） */
  botPid?: number;
  /** 电脑上运行多个 QQ 时，可选指定绝不接入的个人 QQ 进程号（-AdminPid） */
  adminPid?: number;
  /** 可选：额外的 NeroNet 数据目录列表（默认会自动扫描 QQ_bot/Client/NeroNet/data） */
  homes?: string[];
  /** 可选：手动指定的 NeroNet OneBot 11 WS 端点 */
  external?: NeronetExternalConf[];
}

export interface YogurtExternalConf {
  account: string;
  port: number;
  host?: string;
  prefix?: string;
  token?: string;
}

export interface YogurtConf {
  /** 可选自定义 yogurt.exe 路径，默认 QQ_bot/Client/Yogurt/yogurt.exe */
  exePath?: string;
  /** 签名服务地址，例如 https://sign.lagrangecore.org */
  signApiUrl?: string;
  /** Lagrange V2 Signer Token（UUID 字符串，见 LagrangeDev/SignApiGuide） */
  signToken?: string;
  /** 协议平台：Linux | Windows | MacOS（默认 Linux） */
  os?: string;
  /** 协议版本（默认 fetched） */
  version?: string;
  /** 可选：直接接入外部已运行的 Yogurt/Lagrange.Milky 端点 */
  external?: YogurtExternalConf[];
}

export interface Config {
  port: number;
  napcat: NapcatConf;
  neronet?: NeronetConf;
  yogurt?: YogurtConf;
  keys: KeyConf[];
  acl: AclConf[];
}

export const CONFIG_PATH = path.resolve(process.cwd(), 'config.json');

function resolveOptionalPath(p: string | undefined, baseDir: string): string {
  const s = String(p ?? '').trim();
  if (!s) return '';
  return path.isAbsolute(s) ? s : path.resolve(baseDir, s);
}

export function loadConfig(file: string = CONFIG_PATH): Config {
  if (!fs.existsSync(file)) {
    const example = path.join(path.dirname(file), 'config.example.json');
    if (fs.existsSync(example)) {
      fs.copyFileSync(example, file);
    }
  }
  const baseDir = path.dirname(path.resolve(file));
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Config>;
  const napcatRaw = raw.napcat ?? ({} as Partial<NapcatConf>);
  return {
    port: raw.port ?? 3100,
    napcat: {
      shellPath: resolveOptionalPath(napcatRaw.shellPath, baseDir),
      qqPath: resolveOptionalPath(napcatRaw.qqPath, baseDir),
      portBase: napcatRaw.portBase ?? 3001,
      heartInterval: napcatRaw.heartInterval ?? 30000,
      qrTimeoutMs: napcatRaw.qrTimeoutMs,
    },
    neronet: raw.neronet,
    yogurt: raw.yogurt,
    keys: raw.keys ?? [],
    acl: raw.acl ?? [],
  };
}

/** 请求里的 key 形如 "id:secret"，拆出 id 后常量时间比对 secret */
export function findKey(cfg: Config, raw: string): KeyConf | null {
  const i = raw.indexOf(':');
  if (i <= 0) return null;
  const id = raw.slice(0, i);
  const secret = raw.slice(i + 1);
  const hit = cfg.keys.find((k) => k.id === id);
  if (!hit) return null;
  const a = Buffer.from(hit.secret, 'utf8');
  const b = Buffer.from(secret, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return hit;
}
