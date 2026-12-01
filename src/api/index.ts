import { authenticate, type Principal } from '../auth.js';
import { ApiError, log, logErr } from '../util.js';
import { deleteAccount, killSignin, listAccount, listEnableClient, signin, signinPoll, status } from './account.js';
import { listConversation, setConvMediaLimit } from './conv.js';
import {
  delGroupNotice,
  deleteMsg,
  deleteQzoneMsg,
  getForwardMessage,
  getGroupInfo,
  getGroupMemberInfo,
  getGroupMemberList,
  getGroupNotice,
  getQzoneMsgDetail,
  getQzoneMsgList,
  getStrangerInfo,
  sendGroupNotice,
  sendPoke,
  sendQzoneMsg,
  setGroupLeave,
  setMsgEmojiLike,
  setPermission,
  setQzoneMsgRight,
  syncHistory,
} from './extended.js';
import { getMessages, sendMessage } from './msg.js';
import { getProfilePicture, setProfilePicture } from './profile.js';
import { handleRequest, listRequest, sendFriendRequest } from './request.js';
import {
  createVirtualGroup,
  inviteVirtualGroup,
  listVirtualGroups,
  sendGroupRequest,
} from './vgroup.js';
import { createVirtualAccount, listVirtualAccounts } from './virtual.js';
import type { Ctx, Handler, Params } from './types.js';

const TABLE: Record<string, Handler> = {
  list_account: listAccount,
  delete_account: deleteAccount,
  list_enable_client: listEnableClient,
  list_conversation: listConversation,
  set_conv_media_limit: setConvMediaLimit,
  get: getMessages,
  get_profile_picture: getProfilePicture,
  set_profile_picture: setProfilePicture,
  create_virtual_account: createVirtualAccount,
  list_virtual_account: listVirtualAccounts,
  create_virtual_group: createVirtualGroup,
  list_virtual_group: listVirtualGroups,
  invite_virtual_group: inviteVirtualGroup,
  send_group_request: sendGroupRequest,
  send: sendMessage,
  delete_msg: deleteMsg,
  get_forward_msg: getForwardMessage,
  sync_history: syncHistory,
  set_permission: setPermission,
  list_request: listRequest,
  handle_request: handleRequest,
  send_friend_request: sendFriendRequest,
  // 联系人 / 资料
  get_stranger_info: getStrangerInfo,
  get_group_info: getGroupInfo,
  get_group_member_list: getGroupMemberList,
  get_group_member_info: getGroupMemberInfo,
  // 互动
  send_poke: sendPoke,
  set_msg_emoji_like: setMsgEmojiLike,
  // 退群与群公告
  set_group_leave: setGroupLeave,
  get_group_notice: getGroupNotice,
  send_group_notice: sendGroupNotice,
  del_group_notice: delGroupNotice,
  // QQ 空间
  send_qzone_msg: sendQzoneMsg,
  delete_qzone_msg: deleteQzoneMsg,
  get_qzone_msg_list: getQzoneMsgList,
  get_qzone_msg_detail: getQzoneMsgDetail,
  set_qzone_msg_right: setQzoneMsgRight,
  status,
  signin,
  signin_poll: signinPoll,
  kill_signin: killSignin,
};

export interface RpcRequest {
  key?: unknown;
  f?: unknown;
  p?: unknown;
}

export type RpcResponse =
  | { ok: true; data: unknown }
  | { ok: false; error: { code: string; message: string } };

export async function runRpc(ctx: Ctx, req: RpcRequest): Promise<RpcResponse> {
  let principal: Principal;
  try {
    principal = authenticate(ctx.cfg, req.key);
  } catch (e) {
    const err = e as ApiError;
    return { ok: false, error: { code: err.code ?? 'AUTH', message: err.message } };
  }

  const name = typeof req.f === 'string' ? req.f : '';
  const handler = TABLE[name];
  if (!handler) {
    return { ok: false, error: { code: 'NO_SUCH_API', message: `unknown api: ${name}` } };
  }

  const params: Params = (req.p && typeof req.p === 'object' ? req.p : {}) as Params;

  try {
    const data = await handler(ctx, principal, params);
    return { ok: true, data };
  } catch (e) {
    if (e instanceof ApiError) {
      return { ok: false, error: { code: e.code, message: e.message } };
    }
    const err = e as Error;
    logErr(`[${principal.id}] ${name} failed:`, err);
    return { ok: false, error: { code: 'INTERNAL', message: err.message } };
  }
}

export function apiNames(): string[] {
  return Object.keys(TABLE);
}

export { log };
