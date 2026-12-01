import fs from 'node:fs';
import path from 'node:path';

/**
 * 账号实例的目录布局。
 *
 * accounts/<key>/
 *   account.json   数据层自己的元信息
 *   napcat/        NapCat.Shell 的副本
 *   qq/            QQ 安装的副本（真复制，1GB/号）
 *   logs/
 *
 * key 在登录前是临时目录名，登录成功后改名成 QQ 号。
 */
export interface AccountPaths {
  root: string;
  napcat: string;
  qq: string;
  logs: string;
  metaFile: string;
}

export function accountPaths(accountsRoot: string, key: string): AccountPaths {
  const root = path.join(accountsRoot, key);
  return {
    root,
    napcat: path.join(root, 'napcat'),
    qq: path.join(root, 'qq'),
    logs: path.join(root, 'logs'),
    metaFile: path.join(root, 'account.json'),
  };
}

export function ensureAccountDirs(p: AccountPaths): void {
  for (const d of [p.root, p.napcat, p.qq, p.logs]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

export interface AccountMeta {
  /** 登录前为空 */
  qqNumber: string;
  alias: string;
  port: number;
  wsToken: string;
  /** 所属兼容层客户端名称（如 'llbot' / 'napcat'） */
  driver?: string;
  /** provisioning = 还没登录完成，启动时会被清理 */
  state: 'provisioning' | 'ready';
  createdAt: number;
  defaultPermission: number;
}

export function writeAccountMeta(p: AccountPaths, meta: AccountMeta): void {
  fs.writeFileSync(p.metaFile, JSON.stringify(meta, null, 2), 'utf8');
}

export function readAccountMeta(p: AccountPaths): AccountMeta | null {
  try {
    return JSON.parse(fs.readFileSync(p.metaFile, 'utf8')) as AccountMeta;
  } catch {
    return null;
  }
}

/**
 * OneBot11 网络配置。
 * 形状对齐 NapCat.Shell\config\onebot11_<qq>.json，
 * 关键是 reportSelfMessage 打开——否则自己发的消息不会推给 WS。
 */
export interface Onebot11Config {
  network: {
    httpServers: unknown[];
    httpSseServers: unknown[];
    httpClients: unknown[];
    websocketServers: {
      enable: boolean;
      name: string;
      host: string;
      port: number;
      reportSelfMessage: boolean;
      enableForcePushEvent: boolean;
      messagePostFormat: 'array';
      token: string;
      debug: boolean;
      heartInterval: number;
    }[];
    websocketClients: unknown[];
    plugins: unknown[];
  };
  musicSignUrl: string;
  enableLocalFile2Url: boolean;
  parseMultMsg: boolean;
  imageDownloadProxy: string;
}

export function buildOnebot11Config(
  port: number,
  token: string,
  heartInterval: number,
  name = 'super-seagull',
): Onebot11Config {
  return {
    network: {
      httpServers: [],
      httpSseServers: [],
      httpClients: [],
      websocketServers: [
        {
          enable: true,
          name,
          host: '127.0.0.1',
          port,
          reportSelfMessage: true,
          enableForcePushEvent: true,
          messagePostFormat: 'array',
          token,
          debug: false,
          heartInterval,
        },
      ],
      websocketClients: [],
      plugins: [],
    },
    musicSignUrl: '',
    enableLocalFile2Url: true,
    parseMultMsg: false,
    imageDownloadProxy: '',
  };
}

/**
 * 写 onebot11 配置。
 * NapCat 的配置文件名是 onebot11_<qq>.json；登录前还不知道 QQ 号，
 * 这种情况写不带后缀的 onebot11.json 作为默认值。
 */
export function writeOnebot11Config(
  napcatDir: string,
  qqNumber: string,
  port: number,
  token: string,
  heartInterval: number,
): string {
  const configDir = path.join(napcatDir, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  const file = path.join(configDir, qqNumber ? `onebot11_${qqNumber}.json` : 'onebot11.json');
  fs.writeFileSync(
    file,
    JSON.stringify(buildOnebot11Config(port, token, heartInterval), null, 2),
    'utf8',
  );
  return file;
}

/** napcat.json：控制台留日志，方便抓二维码和排查 */
export function writeNapcatGlobalConfig(napcatDir: string): string {
  const configDir = path.join(napcatDir, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  const file = path.join(configDir, 'napcat.json');
  const cfg = {
    fileLog: true,
    consoleLog: true,
    fileLogLevel: 'info',
    consoleLogLevel: 'info',
    packetBackend: 'auto',
    packetServer: '',
    o3HookMode: 1,
    bypass: {
      hook: false,
      window: false,
      module: false,
      process: false,
      container: false,
      js: false,
    },
  };
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2), 'utf8');
  return file;
}

/**
 * 拼启动命令。
 *
 * 原始 launcher.bat 从注册表读 QQ 路径，只能找到那一个安装；
 * 多开必须自己拼，把每个账号自己的 QQ 路径传进去。
 * 这里复刻它的环境变量和 loadNapCat.js 生成方式。
 */
export interface BootCommand {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

export function buildBootCommand(
  napcatDir: string,
  qqDir: string,
  extraArgs: string[] = [],
): BootCommand {
  const abs = path.resolve(napcatDir);
  const qqExe = path.join(path.resolve(qqDir), 'QQ.exe');
  const mainPath = path.join(abs, 'napcat.mjs').replace(/\\/g, '/');

  return {
    cmd: path.join(abs, 'NapCatWinBootMain.exe'),
    args: [qqExe, path.join(abs, 'NapCatWinBootHook.dll'), ...extraArgs],
    cwd: abs,
    env: {
      NAPCAT_PATCH_PACKAGE: path.join(abs, 'qqnt.json'),
      NAPCAT_LOAD_PATH: path.join(abs, 'loadNapCat.js'),
      NAPCAT_INJECT_PATH: path.join(abs, 'NapCatWinBootHook.dll'),
      NAPCAT_LAUNCHER_PATH: path.join(abs, 'NapCatWinBootMain.exe'),
      NAPCAT_MAIN_PATH: mainPath,
    },
  };
}

/**
 * launcher.bat 里那行 echo 生成的加载脚本。
 *
 * NapCat 是在 QQ 进程里被 import 起来的，它读的是 process.argv。
 * 启动器不会把额外参数转发到那儿，所以快速登录的 -q 必须在这里塞进 argv，
 * 而且要在 import 之前——napcat.mjs 一加载就开始解析参数了。
 */
export function writeLoadScript(napcatDir: string, quickLoginQQ?: string): string {
  const abs = path.resolve(napcatDir);
  const mainPath = path.join(abs, 'napcat.mjs').replace(/\\/g, '/');
  const file = path.join(abs, 'loadNapCat.js');

  const inject = quickLoginQQ ? `process.argv.push("-q", ${JSON.stringify(quickLoginQQ)});` : '';
  fs.writeFileSync(
    file,
    `(async () => {${inject}await import("file:///${mainPath}")})()`,
    'utf8',
  );
  return file;
}
