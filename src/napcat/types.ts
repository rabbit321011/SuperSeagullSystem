/** OneBot v11 里实际用到的事件与响应类型子集 */

export interface MessageSegment {
  type: string;
  data?: Record<string, unknown>;
}

export interface ApiRequest {
  action: string;
  params: Record<string, unknown>;
  echo: string;
}

export interface ApiOk {
  status: 'ok' | 'async';
  retcode: number;
  data: unknown;
  echo?: string;
}

export interface ApiFailed {
  status: 'failed';
  retcode: number;
  msg?: string;
  wording?: string;
  echo?: string;
}

export type ApiResponse = ApiOk | ApiFailed;

export interface Sender {
  user_id: number;
  nickname?: string;
  card?: string;
  remark?: string;
  avatar?: string;
}

/** post_type 为 message 或 message_sent 都长这样，两者同构 */
export interface MessageEvent {
  post_type: 'message' | 'message_sent';
  time: number;
  self_id: number;
  message_type: 'private' | 'group';
  sub_type: string;
  message_id: number;
  message_seq?: number;
  user_id: number;
  /** 私聊里表示收到/送达的对方 */
  target_id?: number;
  group_id?: number;
  message: MessageSegment[] | string;
  raw_message: string;
  sender?: Sender;
}

export interface MetaEvent {
  post_type: 'meta_event';
  time: number;
  self_id: number;
  meta_event_type: 'heartbeat' | 'lifecycle' | string;
  status?: { online: boolean; good: boolean };
  interval?: number;
  sub_type?: string;
}

export interface NoticeEvent {
  post_type: 'notice';
  time: number;
  self_id: number;
  notice_type: string;
  user_id?: number;
  group_id?: number;
  operator_id?: number;
  message_id?: number;
}

export interface RequestEvent {
  post_type: 'request';
  time: number;
  self_id: number;
  request_type: 'friend' | 'group' | string;
  sub_type?: string;
  user_id?: number;
  group_id?: number;
  invitor_id?: number;
  comment?: string;
  flag: string;
}

export type OneBotEvent =
  | MessageEvent
  | MetaEvent
  | NoticeEvent
  | RequestEvent
  | { post_type: string; time: number; self_id: number };

export interface LoginInfo {
  user_id: number;
  nickname: string;
  avatar?: string;
}

export interface FriendInfo {
  user_id: number;
  nickname?: string;
  remark?: string;
  avatar?: string;
}

export interface GroupInfo {
  group_id: number;
  group_name?: string;
  avatar?: string;
}

export function isOk(r: ApiResponse): r is ApiOk {
  return r.status === 'ok' || r.status === 'async';
}
