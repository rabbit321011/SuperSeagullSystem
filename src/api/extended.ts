import { getAccount } from '../db/account.js';
import { getConv } from '../db/conv.js';
import { getForwardMsg, upsertForwardMsg } from '../db/forward.js';
import { findMsgByMessageId, hasMessageId, markMsgRecalled, markVirtualMsgRecalledAll } from '../db/msg.js';
import {
  addVGroupNotice,
  deleteVGroupNotice,
  getVGroup,
  getVGroupMember,
  listVGroupMembers,
  listVGroupNotices,
  removeVGroupMember,
} from '../db/vgroup.js';
import { ingestEvent } from '../napcat/ingest.js';
import type { MessageEvent } from '../napcat/types.js';
import { isVirtualGroupId, isVirtualNumber } from '../routing.js';
import { canAccess, hasAclRule } from '../perm.js';
import { ApiError } from '../util.js';
import { assertAccountAccess, requireAccount, requireConversation } from './helpers.js';
import { resolvePlatformMsgId } from './msgId.js';
import type { Ctx, Handler, Params } from './types.js';
import type { Principal } from '../auth.js';

function requireId(val: unknown, field: string): number {
  const n = typeof val === 'number' ? val : Number(String(val ?? '').trim());
  if (!Number.isFinite(n) || n <= 0) {
    throw new ApiError('BAD_PARAM', `${field} must be a positive number`);
  }
  return Math.trunc(n);
}

/** OneBot 11 / NTQQ 的 message_id 是有符号 32 位整数，可能为负数 */
function requireMsgId(val: unknown, field = 'message_id'): number {
  const n = typeof val === 'number' ? val : Number(String(val ?? '').trim());
  if (!Number.isFinite(n) || n === 0) {
    throw new ApiError('BAD_PARAM', `${field} must be a non-zero integer`);
  }
  return Math.trunc(n);
}

function optionalId(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const n = typeof val === 'number' ? val : Number(String(val).trim());
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.trunc(n);
}

function requireStr(val: unknown, field: string): string {
  const s = typeof val === 'string' ? val.trim() : '';
  if (!s) throw new ApiError('BAD_PARAM', `${field} is required`);
  return s;
}

/** 校验 QQ 账号存在、支持 callAction，且若关联会话已存在则检查 ACL 权限 */
function assertQqAccount(ctx: Ctx, params: Params): string {
  const account = requireAccount(params);
  const acc = getAccount(ctx.db, account);
  if (!acc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
  if (acc.kind !== 'qq') {
    throw new ApiError('UNSUPPORTED_ACCOUNT', `account ${account} is not a QQ account`);
  }
  if (!ctx.sender.callAction) {
    throw new ApiError('NOT_SUPPORTED', 'current sender does not support extended actions');
  }
  return account;
}

function checkConvAclIfKnown(ctx: Ctx, principal: Principal, account: string, conv: string): void {
  const c = getConv(ctx.db, account, conv);
  if (c) {
    if (!canAccess(ctx.cfg, principal, account, conv, c.permission)) {
      throw new ApiError('FORBIDDEN', `no permission on conversation ${conv}`);
    }
    return;
  }
  const acc = getAccount(ctx.db, account);
  if (acc) assertAccountAccess(ctx, principal, acc);
}

async function invokeAction(
  ctx: Ctx,
  account: string,
  action: string,
  actionParams: Record<string, unknown>,
): Promise<unknown> {
  const res = await ctx.sender.callAction!(account, action, actionParams);
  if (!res.ok) {
    throw new ApiError('ACTION_FAILED', res.detail || `${action} failed (retcode=${res.retcode})`);
  }
  return res.data;
}

/* ==================== 联系人 / 资料 ==================== */

/** get_stranger_info(account, user_id, no_cache?)：同时支持查虚拟账号或本地账号资料 */
export const getStrangerInfo: Handler = async (ctx, principal, params) => {
  const account = requireAccount(params);
  const acc = getAccount(ctx.db, account);
  if (!acc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
  assertAccountAccess(ctx, principal, acc);

  const rawUid = params.user_id !== undefined && params.user_id !== null ? String(params.user_id).trim() : '';
  if (!rawUid) throw new ApiError('BAD_PARAM', 'user_id is required');

  // 查虚拟账号，或由虚拟账号查询本机账号 → 直接读本地 account 表
  if (isVirtualNumber(rawUid) || acc.kind === 'virtual') {
    const target = getAccount(ctx.db, rawUid);
    if (!target) throw new ApiError('NO_SUCH_ACCOUNT', `local account ${rawUid} not found`);
    return {
      user_id: target.number,
      nickname: target.alias || target.number,
      kind: target.kind,
      state: target.state,
    };
  }

  assertQqAccount(ctx, params);
  const user_id = requireId(params.user_id, 'user_id');
  const p: Record<string, unknown> = { user_id };
  if (typeof params.no_cache === 'boolean') p.no_cache = params.no_cache;
  return invokeAction(ctx, account, 'get_stranger_info', p);
};

/** get_group_info(account, group_id, no_cache?)：支持本地虚拟群 */
export const getGroupInfo: Handler = async (ctx, principal, params) => {
  const rawGid = params.group_id !== undefined && params.group_id !== null ? String(params.group_id).trim() : '';
  if (isVirtualGroupId(rawGid)) {
    const account = requireAccount(params);
    if (!getAccount(ctx.db, account)) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
    checkConvAclIfKnown(ctx, principal, account, rawGid);
    const g = getVGroup(ctx.db, rawGid);
    if (!g) throw new ApiError('NO_SUCH_GROUP', `virtual group ${rawGid} not found`);
    return {
      group_id: g.id,
      group_name: g.name,
      owner: g.owner,
      member_count: listVGroupMembers(ctx.db, g.id).length,
      kind: 'virtual',
    };
  }
  const account = assertQqAccount(ctx, params);
  const group_id = requireId(params.group_id, 'group_id');
  checkConvAclIfKnown(ctx, principal, account, String(group_id));
  const p: Record<string, unknown> = { group_id };
  if (typeof params.no_cache === 'boolean') p.no_cache = params.no_cache;
  return invokeAction(ctx, account, 'get_group_info', p);
};

/** get_group_member_list(account, group_id, no_cache?)：支持本地虚拟群 */
export const getGroupMemberList: Handler = async (ctx, principal, params) => {
  const rawGid = params.group_id !== undefined && params.group_id !== null ? String(params.group_id).trim() : '';
  if (isVirtualGroupId(rawGid)) {
    const account = requireAccount(params);
    if (!getAccount(ctx.db, account)) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
    checkConvAclIfKnown(ctx, principal, account, rawGid);
    if (!getVGroup(ctx.db, rawGid)) throw new ApiError('NO_SUCH_GROUP', `virtual group ${rawGid} not found`);
    return listVGroupMembers(ctx.db, rawGid).map((m) => {
      const a = getAccount(ctx.db, m.account);
      return {
        group_id: m.group_id,
        user_id: m.account,
        nickname: a?.alias || m.account,
        card: m.card,
        role: m.role,
        join_time: Math.floor(m.joined_at / 1000),
      };
    });
  }
  const account = assertQqAccount(ctx, params);
  const group_id = requireId(params.group_id, 'group_id');
  checkConvAclIfKnown(ctx, principal, account, String(group_id));
  const p: Record<string, unknown> = { group_id };
  if (typeof params.no_cache === 'boolean') p.no_cache = params.no_cache;
  return invokeAction(ctx, account, 'get_group_member_list', p);
};

/** get_group_member_info(account, group_id, user_id, no_cache?)：支持本地虚拟群 */
export const getGroupMemberInfo: Handler = async (ctx, principal, params) => {
  const rawGid = params.group_id !== undefined && params.group_id !== null ? String(params.group_id).trim() : '';
  if (isVirtualGroupId(rawGid)) {
    const account = requireAccount(params);
    if (!getAccount(ctx.db, account)) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
    checkConvAclIfKnown(ctx, principal, account, rawGid);
    const uid = params.user_id !== undefined && params.user_id !== null ? String(params.user_id).trim() : '';
    if (!uid) throw new ApiError('BAD_PARAM', 'user_id is required');
    const m = getVGroupMember(ctx.db, rawGid, uid);
    if (!m) throw new ApiError('NO_SUCH_MEMBER', `member ${uid} not in ${rawGid}`);
    const a = getAccount(ctx.db, m.account);
    return {
      group_id: m.group_id,
      user_id: m.account,
      nickname: a?.alias || m.account,
      card: m.card,
      role: m.role,
      join_time: Math.floor(m.joined_at / 1000),
    };
  }
  const account = assertQqAccount(ctx, params);
  const group_id = requireId(params.group_id, 'group_id');
  const user_id = requireId(params.user_id, 'user_id');
  checkConvAclIfKnown(ctx, principal, account, String(group_id));
  const p: Record<string, unknown> = { group_id, user_id };
  if (typeof params.no_cache === 'boolean') p.no_cache = params.no_cache;
  return invokeAction(ctx, account, 'get_group_member_info', p);
};

/* ==================== 互动 ==================== */

/** send_poke(account, user_id, group_id?)：支持虚拟账号及本地虚拟群互戳 */
export const sendPoke: Handler = async (ctx, principal, params) => {
  const account = requireAccount(params);
  const acc = getAccount(ctx.db, account);
  if (!acc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);

  const rawUid = params.user_id !== undefined && params.user_id !== null ? String(params.user_id).trim() : '';
  if (!rawUid) throw new ApiError('BAD_PARAM', 'user_id is required');
  const rawGid = params.group_id !== undefined && params.group_id !== null ? String(params.group_id).trim() : '';

  if (isVirtualGroupId(rawGid)) {
    const g = getVGroup(ctx.db, rawGid);
    if (!g) throw new ApiError('NO_SUCH_GROUP', `virtual group ${rawGid} not found`);
    if (!getVGroupMember(ctx.db, rawGid, account)) {
      throw new ApiError('FORBIDDEN', `account ${account} is not a member of ${rawGid}`);
    }
    if (!getVGroupMember(ctx.db, rawGid, rawUid)) {
      throw new ApiError('NO_SUCH_MEMBER', `member ${rawUid} not in ${rawGid}`);
    }
    checkConvAclIfKnown(ctx, principal, account, rawGid);
    return { ok: true, user_id: rawUid, group_id: rawGid };
  }

  if (acc.kind === 'virtual' || isVirtualNumber(rawUid)) {
    const target = getAccount(ctx.db, rawUid);
    if (!target) throw new ApiError('NO_SUCH_ACCOUNT', `local account ${rawUid} not found`);
    checkConvAclIfKnown(ctx, principal, account, rawUid);
    return { ok: true, user_id: rawUid, group_id: null };
  }

  assertQqAccount(ctx, params);
  const user_id = requireId(params.user_id, 'user_id');
  const group_id = optionalId(params.group_id);
  checkConvAclIfKnown(ctx, principal, account, String(group_id ?? user_id));

  const p: Record<string, unknown> = { user_id };
  if (group_id) p.group_id = group_id;
  await invokeAction(ctx, account, 'send_poke', p);
  return { ok: true, user_id, group_id: group_id ?? null };
};

/** set_msg_emoji_like(account, message_id, emoji_id, set?) */
export const setMsgEmojiLike: Handler = async (ctx, principal, params) => {
  const account = assertQqAccount(ctx, params);
  if (params.message_id === undefined || params.message_id === null || !String(params.message_id).trim()) {
    throw new ApiError('BAD_PARAM', 'message_id is required');
  }
  const row = findMsgByMessageId(ctx.db, account, String(params.message_id).trim());
  if (row) checkConvAclIfKnown(ctx, principal, account, row.conv);
  else assertAccountAccess(ctx, principal, getAccount(ctx.db, account)!);
  const realMidStr = await resolvePlatformMsgId(ctx, account, params.message_id);
  const message_id = requireMsgId(realMidStr, 'message_id');
  const emoji_id = String(params.emoji_id ?? '').trim();
  if (!emoji_id) throw new ApiError('BAD_PARAM', 'emoji_id is required');
  const set = typeof params.set === 'boolean' ? params.set : true;
  await invokeAction(ctx, account, 'set_msg_emoji_like', { message_id, emoji_id, set });
  return { ok: true, message_id: String(params.message_id), platform_message_id: realMidStr, emoji_id, set };
};

/* ==================== 退群 ==================== */

/** set_group_leave(account, group_id)：支持退出本地虚拟群 */
export const setGroupLeave: Handler = async (ctx, principal, params) => {
  const rawGid = params.group_id !== undefined && params.group_id !== null ? String(params.group_id).trim() : '';
  if (isVirtualGroupId(rawGid)) {
    const account = requireAccount(params);
    if (!getAccount(ctx.db, account)) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
    checkConvAclIfKnown(ctx, principal, account, rawGid);
    const g = getVGroup(ctx.db, rawGid);
    if (!g) throw new ApiError('NO_SUCH_GROUP', `virtual group ${rawGid} not found`);
    removeVGroupMember(ctx.db, rawGid, account);
    ctx.db.prepare('DELETE FROM conv WHERE account = ? AND number = ?').run(account, rawGid);
    // 若群主退群，自动转让给最早入群的剩余成员；无剩余成员则清理空群
    if (g.owner === account) {
      const rest = listVGroupMembers(ctx.db, rawGid);
      if (rest.length > 0) {
        const nextOwner = rest[0]!.account;
        ctx.db.prepare('UPDATE vgroup SET owner = ? WHERE id = ?').run(nextOwner, rawGid);
        ctx.db
          .prepare("UPDATE vgroup_member SET role = 'owner' WHERE group_id = ? AND account = ?")
          .run(rawGid, nextOwner);
      } else {
        ctx.db.prepare('DELETE FROM vgroup_notice WHERE group_id = ?').run(rawGid);
        ctx.db.prepare('DELETE FROM vgroup WHERE id = ?').run(rawGid);
      }
    }
    return { ok: true, account, group_id: rawGid };
  }
  const account = assertQqAccount(ctx, params);
  const group_id = requireId(params.group_id, 'group_id');
  checkConvAclIfKnown(ctx, principal, account, String(group_id));
  await invokeAction(ctx, account, 'set_group_leave', { group_id });
  ctx.db.prepare('DELETE FROM conv WHERE account = ? AND number = ?').run(account, String(group_id));
  return { ok: true, account, group_id };
};

/* ==================== 群公告 ==================== */

/** get_group_notice(account, group_id, count?)：支持本地虚拟群 */
export const getGroupNotice: Handler = async (ctx, principal, params) => {
  const rawGid = params.group_id !== undefined && params.group_id !== null ? String(params.group_id).trim() : '';
  if (isVirtualGroupId(rawGid)) {
    const account = requireAccount(params);
    if (!getAccount(ctx.db, account)) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
    checkConvAclIfKnown(ctx, principal, account, rawGid);
    if (!getVGroup(ctx.db, rawGid)) throw new ApiError('NO_SUCH_GROUP', `virtual group ${rawGid} not found`);
    const cnt = typeof params.count === 'number' && Number.isFinite(params.count) ? params.count : 20;
    return listVGroupNotices(ctx.db, rawGid, cnt).map((n) => ({
      notice_id: n.id,
      sender_id: n.sender,
      publish_time: Math.floor(n.created_at / 1000),
      pinned: n.pinned,
      message: { text: n.content },
    }));
  }
  const account = assertQqAccount(ctx, params);
  const group_id = requireId(params.group_id, 'group_id');
  checkConvAclIfKnown(ctx, principal, account, String(group_id));
  const p: Record<string, unknown> = { group_id };
  if (typeof params.count === 'number' && Number.isFinite(params.count)) {
    p.count = Math.max(1, Math.min(50, Math.trunc(params.count)));
  }
  return invokeAction(ctx, account, '_get_group_notice', p);
};

/** send_group_notice(account, group_id, content, pinned?, ...)：支持本地虚拟群 */
export const sendGroupNotice: Handler = async (ctx, principal, params) => {
  const rawGid = params.group_id !== undefined && params.group_id !== null ? String(params.group_id).trim() : '';
  if (isVirtualGroupId(rawGid)) {
    const account = requireAccount(params);
    if (!getAccount(ctx.db, account)) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
    const content = requireStr(params.content, 'content');
    checkConvAclIfKnown(ctx, principal, account, rawGid);
    const m = getVGroupMember(ctx.db, rawGid, account);
    if (!m || (m.role !== 'owner' && m.role !== 'admin')) {
      throw new ApiError('FORBIDDEN', `only owner/admin can publish notice in ${rawGid}`);
    }
    const row = addVGroupNotice(ctx.db, rawGid, account, content, params.pinned ? 1 : 0);
    return { notice_id: row.id };
  }
  const account = assertQqAccount(ctx, params);
  const group_id = requireId(params.group_id, 'group_id');
  const content = requireStr(params.content, 'content');
  checkConvAclIfKnown(ctx, principal, account, String(group_id));
  const p: Record<string, unknown> = { group_id, content };
  if (typeof params.pinned === 'number') p.pinned = params.pinned;
  if (typeof params.send_to_new_members === 'boolean') p.send_to_new_members = params.send_to_new_members;
  if (typeof params.is_show_edit_card === 'number') p.is_show_edit_card = params.is_show_edit_card;
  if (typeof params.tip_window_type === 'number') p.tip_window_type = params.tip_window_type;
  if (typeof params.confirm_required === 'number') p.confirm_required = params.confirm_required;
  return invokeAction(ctx, account, '_send_group_notice', p);
};

/** del_group_notice(account, group_id, notice_id)：支持本地虚拟群 */
export const delGroupNotice: Handler = async (ctx, principal, params) => {
  const rawGid = params.group_id !== undefined && params.group_id !== null ? String(params.group_id).trim() : '';
  if (isVirtualGroupId(rawGid)) {
    const account = requireAccount(params);
    if (!getAccount(ctx.db, account)) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
    const notice_id = requireStr(params.notice_id, 'notice_id');
    checkConvAclIfKnown(ctx, principal, account, rawGid);
    const m = getVGroupMember(ctx.db, rawGid, account);
    if (!m || (m.role !== 'owner' && m.role !== 'admin')) {
      throw new ApiError('FORBIDDEN', `only owner/admin can delete notice in ${rawGid}`);
    }
    deleteVGroupNotice(ctx.db, rawGid, notice_id);
    return { ok: true, group_id: rawGid, notice_id };
  }
  const account = assertQqAccount(ctx, params);
  const group_id = requireId(params.group_id, 'group_id');
  const notice_id = requireStr(params.notice_id, 'notice_id');
  checkConvAclIfKnown(ctx, principal, account, String(group_id));
  await invokeAction(ctx, account, '_del_group_notice', { group_id, notice_id });
  return { ok: true, group_id, notice_id };
};

/* ==================== QQ 空间 ==================== */

/** send_qzone_msg(account, content, images?, ugc_right?, target_uins?) */
export const sendQzoneMsg: Handler = async (ctx, principal, params) => {
  const account = assertQqAccount(ctx, params);
  assertAccountAccess(ctx, principal, getAccount(ctx.db, account)!);
  const content = requireStr(params.content, 'content');
  const p: Record<string, unknown> = { content };
  if (Array.isArray(params.images)) p.images = params.images;
  if (typeof params.ugc_right === 'number') p.ugc_right = params.ugc_right;
  if (Array.isArray(params.target_uins)) p.target_uins = params.target_uins.map((u) => Number(u));
  return invokeAction(ctx, account, 'send_qzone_msg', p);
};

/** delete_qzone_msg(account, tid) */
export const deleteQzoneMsg: Handler = async (ctx, principal, params) => {
  const account = assertQqAccount(ctx, params);
  assertAccountAccess(ctx, principal, getAccount(ctx.db, account)!);
  const tid = requireStr(params.tid, 'tid');
  await invokeAction(ctx, account, 'delete_qzone_msg', { tid });
  return { ok: true, tid };
};

/** get_qzone_msg_list(account, target_uin?, pos?, num?) */
export const getQzoneMsgList: Handler = async (ctx, principal, params) => {
  const account = assertQqAccount(ctx, params);
  assertAccountAccess(ctx, principal, getAccount(ctx.db, account)!);
  const p: Record<string, unknown> = {};
  const targetUin = optionalId(params.target_uin);
  if (targetUin) p.target_uin = targetUin;
  if (typeof params.pos === 'number' && Number.isFinite(params.pos)) p.pos = Math.max(0, Math.trunc(params.pos));
  if (typeof params.num === 'number' && Number.isFinite(params.num)) p.num = Math.max(1, Math.min(40, Math.trunc(params.num)));
  return invokeAction(ctx, account, 'get_qzone_msg_list', p);
};

/** get_qzone_msg_detail(account, tid, target_uin?, pos?, num?) */
export const getQzoneMsgDetail: Handler = async (ctx, principal, params) => {
  const account = assertQqAccount(ctx, params);
  assertAccountAccess(ctx, principal, getAccount(ctx.db, account)!);
  const tid = requireStr(params.tid, 'tid');
  const p: Record<string, unknown> = { tid };
  const targetUin = optionalId(params.target_uin);
  if (targetUin) p.target_uin = targetUin;
  if (typeof params.pos === 'number' && Number.isFinite(params.pos)) p.pos = Math.max(0, Math.trunc(params.pos));
  if (typeof params.num === 'number' && Number.isFinite(params.num)) p.num = Math.max(1, Math.min(40, Math.trunc(params.num)));
  return invokeAction(ctx, account, 'get_qzone_msg_detail', p);
};

/** set_qzone_msg_right(account, tid, ugc_right, target_uins?) */
export const setQzoneMsgRight: Handler = async (ctx, principal, params) => {
  const account = assertQqAccount(ctx, params);
  assertAccountAccess(ctx, principal, getAccount(ctx.db, account)!);
  const tid = requireStr(params.tid, 'tid');
  if (typeof params.ugc_right !== 'number') {
    throw new ApiError('BAD_PARAM', 'ugc_right (1|4|16|64|128) is required');
  }
  const p: Record<string, unknown> = { tid, ugc_right: params.ugc_right };
  if (Array.isArray(params.target_uins)) p.target_uins = params.target_uins.map((u) => Number(u));
  return invokeAction(ctx, account, 'set_qzone_msg_right', p);
};

/* ==================== 撤回消息 / 合并转发 / 历史补拉 / 权限修改 ==================== */

/** delete_msg(account, message_id)：同时支持虚拟账号 / 本地互投消息的本地撤回 */
export const deleteMsg: Handler = async (ctx, principal, params) => {
  const account = requireAccount(params);
  const acc = getAccount(ctx.db, account);
  if (!acc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);

  if (params.message_id === undefined || params.message_id === null || !String(params.message_id).trim()) {
    throw new ApiError('BAD_PARAM', 'message_id is required');
  }
  const inputId = String(params.message_id).trim();
  const row = findMsgByMessageId(ctx.db, account, inputId);
  if (row) {
    checkConvAclIfKnown(ctx, principal, account, row.conv);
  } else {
    assertAccountAccess(ctx, principal, acc);
  }

  // 虚拟账号，或发往虚拟账号 / 虚拟群的本地消息 → 本地直接标 recalled（并同步标记共享 local_id 的所有副本）
  if (acc.kind === 'virtual' || (row && (isVirtualNumber(row.conv) || isVirtualGroupId(row.conv)))) {
    if (!row) throw new ApiError('NO_SUCH_MSG', `message ${inputId} not found`);
    if (isVirtualGroupId(row.conv)) {
      const m = getVGroupMember(ctx.db, row.conv, account);
      const isAdmin = m && (m.role === 'owner' || m.role === 'admin');
      if (row.from_id !== account && !isAdmin) {
        throw new ApiError('FORBIDDEN', 'only sender or group owner/admin can recall this message');
      }
    } else if (row.from_id !== account) {
      throw new ApiError('FORBIDDEN', 'cannot recall message sent by another account');
    }
    markMsgRecalled(ctx.db, account, inputId);
    if (row.local_id) {
      markVirtualMsgRecalledAll(ctx.db, row.local_id, row.from_id);
    }
    return { ok: true, account, message_id: inputId, platform_message_id: null };
  }

  assertQqAccount(ctx, params);
  const realMidStr = await resolvePlatformMsgId(ctx, account, inputId);
  const message_id = requireMsgId(realMidStr, 'message_id');
  await invokeAction(ctx, account, 'delete_msg', { message_id });
  markMsgRecalled(ctx.db, account, inputId);
  markMsgRecalled(ctx.db, account, realMidStr);
  return { ok: true, account, message_id: inputId, platform_message_id: realMidStr };
};

/** get_forward_msg(account, forward_id | id)：优先读本地缓存，没有再现拉并落库 */
export const getForwardMessage: Handler = async (ctx, principal, params) => {
  const account = requireAccount(params);
  const acc = getAccount(ctx.db, account);
  if (!acc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
  assertAccountAccess(ctx, principal, acc);

  const rawId = params.forward_id ?? params.id;
  const forwardId = rawId !== undefined && rawId !== null ? String(rawId).trim() : '';
  if (!forwardId) throw new ApiError('BAD_PARAM', 'forward_id is required');

  const cached = getForwardMsg(ctx.db, account, forwardId);
  if (cached) {
    return { id: forwardId, cached: true, messages: cached.messages };
  }

  if (acc.kind !== 'qq' || !ctx.sender.callAction) {
    throw new ApiError('NO_SUCH_FORWARD', `forward message ${forwardId} not cached`);
  }
  const data = await invokeAction(ctx, account, 'get_forward_msg', {
    id: forwardId,
    message_id: forwardId,
  });
  const list = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { messages?: unknown[] }).messages)
      ? (data as { messages: unknown[] }).messages
      : [];
  upsertForwardMsg(ctx.db, account, forwardId, list);
  return { id: forwardId, cached: false, messages: list };
};

/** sync_history(account, conversation_number, count?)：主动补拉单个会话历史消息并去重落库 */
export const syncHistory: Handler = async (ctx, principal, params) => {
  const account = assertQqAccount(ctx, params);
  const conv = requireConversation(params);
  const acc = getAccount(ctx.db, account)!;
  const c = getConv(ctx.db, account, conv);
  if (!c) throw new ApiError('NO_SUCH_CONV', `conversation ${conv} not found`);
  if (!canAccess(ctx.cfg, principal, account, conv, c.permission)) {
    throw new ApiError('FORBIDDEN', `no permission on conversation ${conv}`);
  }
  if (isVirtualNumber(conv) || isVirtualGroupId(conv)) {
    return { ok: true, account, conversation_number: conv, fetched: 0, inserted: 0 };
  }

  const count =
    typeof params.count === 'number' && Number.isFinite(params.count)
      ? Math.max(1, Math.min(100, Math.trunc(params.count)))
      : 20;

  const action = c.type === 'group' ? 'get_group_msg_history' : 'get_friend_msg_history';
  const actionParams: Record<string, unknown> =
    c.type === 'group' ? { group_id: Number(conv), count } : { user_id: Number(conv), count };

  const data = await invokeAction(ctx, account, action, actionParams);
  const list = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { messages?: unknown[] }).messages)
      ? (data as { messages: unknown[] }).messages
      : [];

  const selfId = Number(account);
  let inserted = 0;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Partial<MessageEvent> & { user_id?: number; sender?: { user_id?: number } };
    const mid = m.message_id !== undefined && m.message_id !== null ? String(m.message_id) : '';
    if (!mid || hasMessageId(ctx.db, account, conv, mid)) continue;

    const senderUid = Number(m.user_id ?? m.sender?.user_id ?? 0);
    const isSelf = senderUid === selfId;
    const ev: MessageEvent = {
      post_type: isSelf ? 'message_sent' : 'message',
      time: Number(m.time ?? 0),
      self_id: selfId,
      message_type: c.type === 'group' ? 'group' : 'private',
      sub_type: m.sub_type ?? (c.type === 'group' ? 'normal' : 'friend'),
      message_id: Number(m.message_id ?? 0),
      user_id: isSelf ? selfId : senderUid || Number(conv),
      target_id: c.type === 'contact' ? Number(conv) : undefined,
      group_id: c.type === 'group' ? Number(conv) : undefined,
      message: m.message ?? [],
      raw_message: m.raw_message ?? '',
      sender: m.sender,
    };
    const wasInserted = ingestEvent(
      ctx.db,
      {
        account,
        selfId,
        defaultPermission: acc.default_permission,
        dedupe: true,
      },
      ev,
    );
    if (wasInserted) inserted++;
  }

  return { ok: true, account, conversation_number: conv, fetched: list.length, inserted };
};

/**
 * set_permission(account, conversation_number?, permission)
 *
 * 权限阶梯规则：
 *   - 调起者有效权限 a 必须严格大于目标当前权限（a > current），否则拒绝；
 *   - 新权限值最高只能设到 a - 1（不允许越级或提成平级）；
 *   - 传 conversation_number 修改该会话的 permission；不传则修改该账号的 default_permission。
 */
export const setPermission: Handler = (ctx, principal, params) => {
  const account = requireAccount(params);
  const acc = getAccount(ctx.db, account);
  if (!acc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);

  if (typeof params.permission !== 'number' || !Number.isInteger(params.permission) || params.permission < 0) {
    throw new ApiError('BAD_PARAM', 'permission (non-negative integer) is required');
  }
  const newPerm = params.permission;

  const conv =
    typeof params.conversation_number === 'string' && params.conversation_number.trim()
      ? params.conversation_number.trim()
      : null;

  if (!hasAclRule(ctx.cfg, principal.id, account, conv ?? '*')) {
    throw new ApiError('FORBIDDEN', `no acl rule for ${principal.id} on ${account}`);
  }
  const callerPerm = principal.permission;

  if (conv) {
    const c = getConv(ctx.db, account, conv);
    if (!c) throw new ApiError('NO_SUCH_CONV', `conversation ${conv} not found`);
    if (!(callerPerm > c.permission)) {
      throw new ApiError(
        'FORBIDDEN',
        `caller permission (${callerPerm}) must be strictly greater than conversation permission (${c.permission})`,
      );
    }
    if (newPerm > callerPerm - 1) {
      throw new ApiError(
        'FORBIDDEN',
        `new permission (${newPerm}) cannot exceed caller permission - 1 (${callerPerm - 1})`,
      );
    }
    ctx.db
      .prepare('UPDATE conv SET permission = ? WHERE account = ? AND number = ?')
      .run(newPerm, account, conv);
    return { ok: true, target: 'conv', account, conversation_number: conv, old_permission: c.permission, permission: newPerm };
  }

  if (!(callerPerm > acc.default_permission)) {
    throw new ApiError(
      'FORBIDDEN',
      `caller permission (${callerPerm}) must be strictly greater than account default_permission (${acc.default_permission})`,
    );
  }
  if (newPerm > callerPerm - 1) {
    throw new ApiError(
      'FORBIDDEN',
      `new permission (${newPerm}) cannot exceed caller permission - 1 (${callerPerm - 1})`,
    );
  }
  ctx.db
    .prepare('UPDATE account SET default_permission = ? WHERE number = ?')
    .run(newPerm, account);
  return {
    ok: true,
    target: 'account',
    account,
    old_permission: acc.default_permission,
    permission: newPerm,
  };
};
