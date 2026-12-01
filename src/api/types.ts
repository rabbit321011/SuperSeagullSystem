import type { Config } from '../config.js';
import type { DB } from '../db/index.js';
import type { Principal } from '../auth.js';
import type { ConvType } from '../db/conv.js';
import type { OutKind, Segment } from '../outbound.js';

export interface HandleRequestInput {
  request_type: 'friend' | 'group';
  flag: string;
  approve: boolean;
  sub_type?: string;
  reason?: string;
  remark?: string;
}

export interface HandleRequestResult {
  ok: boolean;
  detail?: string;
}

export interface ActionCallResult {
  ok: boolean;
  retcode: number;
  data: unknown;
  detail?: string;
}

/** 发消息的能力。一次调用 = 一条消息。真实现是 NapCat adapter，测试时换 mock。 */
export interface Sender {
  sendMessage(
    account: string,
    conv: string,
    type: ConvType,
    kind: OutKind,
    content: string,
  ): Promise<'sent' | 'queued' | 'failed'>;

  /** 可选：直接发多段 segments（支持 reply / at / text / image / video / record / file） */
  sendSegments?(
    account: string,
    conv: string,
    type: ConvType,
    segments: Segment[],
  ): Promise<'sent' | 'queued' | 'failed'>;

  /** 可选：发多段 segments 并直接返回平台 message_id（避免假 ID 竞态双写） */
  sendSegmentsEx?(
    account: string,
    conv: string,
    type: ConvType,
    segments: Segment[],
  ): Promise<{ state: 'sent' | 'queued' | 'failed'; messageId?: string }>;

  /** 可选：真的把 QQ 头像改掉（NapCat set_qq_avatar），不支持就返回 false */
  setAvatar?(account: string, fileRef: string): Promise<boolean>;

  /** 可选：处理好友申请或加群申请/邀请 */
  handleRequest?(account: string, req: HandleRequestInput): Promise<HandleRequestResult>;

  /** 可选：调用底层 OneBot 11 动作（供扩展 RPC 与 OneBot 兼容层使用） */
  callAction?(
    account: string,
    action: string,
    params?: Record<string, unknown>,
  ): Promise<ActionCallResult>;
}

/** 尚未接上任何账号实例时的兜底：一律 failed，不假装成功 */
export const offlineSender: Sender = {
  async sendMessage() {
    return 'failed';
  },
};

export type SigninStateName = 'waiting' | 'error' | 'timeout' | 'ok' | 'duplicate' | 'killed';

export interface EnabledClientInfo {
  name: string;
  label: string;
  supports_signin: boolean;
}

export interface ClientDirectory {
  listEnabled(): EnabledClientInfo[];
  stopAccount?(account: string): Promise<void> | void;
}

/** signin 依赖的账号开通能力，实现在 signin/state.ts，测试时换 mock */
export interface SigninManager {
  start(
    key: Principal,
    client?: string,
  ): Promise<{ qrcode: string; signin_id: string; client?: string }>;
  poll(signin_id: string): {
    state: SigninStateName;
    qq_number?: string;
    detail?: string;
    qrcode?: string | null;
  };
  kill(signin_id: string): boolean;
}

export interface Ctx {
  cfg: Config;
  db: DB;
  sender: Sender;
  signin: SigninManager;
  clients?: ClientDirectory;
  accountsRoot?: string;
}

/** 所有接口共用的入参形状 */
export interface Params {
  account?: string;
  conversation_number?: string | null;
  current_type?: string;
  current?: string;
  date?: number | null;
  signin_id?: string;
  client?: string;
  friend_qq_number?: string;
  name?: string;
  alias?: string;
  image?: string;
  id?: number;
  flag?: string;
  request_type?: string;
  sub_type?: string;
  state?: string;
  approve?: boolean;
  reason?: string;
  remark?: string;
  limit?: number;
  user_id?: string | number;
  group_id?: string | number;
  no_cache?: boolean;
  message_id?: string | number;
  emoji_id?: string | number;
  set?: boolean;
  count?: number;
  content?: string;
  pinned?: number;
  send_to_new_members?: boolean;
  is_show_edit_card?: number;
  tip_window_type?: number;
  confirm_required?: number;
  notice_id?: string;
  images?: string[];
  ugc_right?: number;
  target_uins?: Array<string | number>;
  tid?: string;
  target_uin?: string | number;
  pos?: number;
  num?: number;
  segments?: unknown[];
  reply_to?: string | number;
  at?: Array<string | number>;
  forward_id?: string;
  permission?: number;
  target_account?: string;
  comment?: string;
  members?: string[];
  require_approval?: boolean;
  max_media_bytes?: number;
  max_single_media_bytes?: number;
}

export interface Handler {
  (ctx: Ctx, p: Principal, params: Params): unknown | Promise<unknown>;
}
