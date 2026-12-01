import type { Config } from '../../src/config.js';
import type { DB } from '../../src/db/index.js';
import type { ConvType } from '../../src/db/conv.js';
import type {
  ActionCallResult,
  HandleRequestInput,
  HandleRequestResult,
} from '../../src/api/types.js';
import type { MediaJobMeta } from '../../src/mediaQueue.js';
import type { OutKind, Segment } from '../../src/outbound.js';
import type { LoginInfo } from '../../src/napcat/types.js';
import type { LaunchRequest, ProvisionedInstance } from '../../src/signin/types.js';

export interface ContactEntry {
  number: string;
  type: ConvType;
  name: string;
}

/**
 * 超级海鸥传递给每个 CompatibilityLayer 驱动的宿主上下文。
 * 驱动通过 host 访问数据库、配置、账号目录以及共享工具。
 */
export interface CompatHost {
  cfg: Config;
  db: DB;
  accountsRoot: string;
  /** QQ_bot/Client 根目录 */
  clientsRoot: string;
}

/**
 * 每个 CompatibilityLayer/<Client>.ts 必须导出的统一契约。
 *
 * 约定：
 *   - 文件最开头硬编码 `const ENABLED = true/false;` 并导出 `getEnable(): boolean`
 *   - 启动时由宿主逐个扫描并调用所有 `getEnable() === true` 模块的 `init(host)`
 *   - 多客户端多账号由内部按 `account.driver` 路由，外部无感
 */
export interface CompatClientModule {
  /** 文件最开头硬编码返回是否启用 */
  getEnable(): boolean;
  /** 内部唯一标识，如 'llbot' / 'napcat' */
  name: string;
  /** 展示给前端的名称 */
  label: string;
  /** 是否支持通过 signin 接口拉起实例并扫码 */
  supportsSignin: boolean;

  /** 启动初始化：拉起本驱动托管的已有账号、连接外部实例等 */
  init(host: CompatHost): Promise<void> | void;
  /** 进程退出时清理所有连接与子进程 */
  shutdown(): void;

  /** 发一条消息 */
  sendMessage(
    account: string,
    conv: string,
    type: ConvType,
    kind: OutKind,
    content: string,
  ): Promise<'sent' | 'queued' | 'failed'>;

  /** 发多段 segments（reply / at / text / image / video / record / file 等） */
  sendSegments?(
    account: string,
    conv: string,
    type: ConvType,
    segments: Segment[],
  ): Promise<'sent' | 'queued' | 'failed'>;

  /** 发多段 segments 并返回平台 message_id */
  sendSegmentsEx?(
    account: string,
    conv: string,
    type: ConvType,
    segments: Segment[],
  ): Promise<{ state: 'sent' | 'queued' | 'failed'; messageId?: string }>;

  /** 获取好友与群列表 */
  getContacts(account: string): Promise<ContactEntry[]>;

  /** 获取当前登录信息 */
  getLoginInfo(account: string): Promise<LoginInfo | null>;

  /** 把媒体 file 字段解析为本地缓存路径或下载 URL（没有则返回 null） */
  getImage(account: string, file: string, meta?: MediaJobMeta): Promise<string | null>;

  /** 修改 QQ 头像 */
  setAvatar(account: string, fileRef: string): Promise<boolean>;

  /** 处理好友申请或加群申请/邀请 */
  handleRequest?(account: string, req: HandleRequestInput): Promise<HandleRequestResult>;

  /** 调用底层 OneBot 11 动作 */
  callAction?(
    account: string,
    action: string,
    params?: Record<string, unknown>,
  ): Promise<ActionCallResult>;

  /** 该账号此刻是否在线（用于 signin duplicate 判断） */
  isLive(account: string): boolean;

  /** 扫码登录：拉起一个新实例并返回二维码（supportsSignin 为 true 时实现） */
  launchSignin?(req: LaunchRequest): Promise<ProvisionedInstance>;

  /** 扫码登录成功并落库后，把该账号挂到本驱动的连接池 */
  onAccountReady?(qqNumber: string, port: number, wsToken: string): void;

  /** 停止并断开单个账号（用于删除账号前释放进程和文件锁） */
  stopAccount?(account: string): Promise<void> | void;
}
