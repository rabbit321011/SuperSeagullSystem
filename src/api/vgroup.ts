import { randomBytes } from 'node:crypto';
import { getAccount } from '../db/account.js';
import { upsertConv } from '../db/conv.js';
import { tx } from '../db/index.js';
import { upsertRequest } from '../db/request.js';
import {
  addVGroupMember,
  createVGroup,
  getVGroup,
  getVGroupMember,
  listVGroupMembers,
  listVGroups,
} from '../db/vgroup.js';
import { hasAnyAccountAcl, hasGlobalWildcardAcl } from '../perm.js';
import { VGROUP_PREFIX } from '../routing.js';
import { ApiError } from '../util.js';
import { assertAccountAccess, requireAccount } from './helpers.js';
import type { Handler } from './types.js';

const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;

/**
 * create_virtual_group(account, name, alias?, members?)
 *
 * 创建一个本地虚拟群（group_id 为 vg:<name>）。
 * 群主与初始成员可以是虚拟账号，也可以是本机已接入的 QQ 账号。
 */
export const createVirtualGroup: Handler = (ctx, principal, params) => {
  const owner = requireAccount(params);
  const ownerAcc = getAccount(ctx.db, owner);
  if (!ownerAcc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${owner} not found`);
  assertAccountAccess(ctx, principal, ownerAcc);

  const slug = typeof params.name === 'string' ? params.name.trim() : '';
  if (!SLUG_RE.test(slug)) {
    throw new ApiError('BAD_NAME', 'group name must be 1-32 letters/digits/_/-');
  }
  const groupId = `${VGROUP_PREFIX}${slug}`;
  if (getVGroup(ctx.db, groupId)) {
    throw new ApiError('DUPLICATE', `virtual group ${groupId} already exists`);
  }

  const displayName =
    typeof params.alias === 'string' && params.alias.trim() ? params.alias.trim() : slug;

  createVGroup(ctx.db, groupId, displayName, owner);
  addVGroupMember(ctx.db, groupId, owner, 'owner');
  upsertConv(ctx.db, {
    account: owner,
    number: groupId,
    type: 'group',
    name: displayName,
    permission: ownerAcc.default_permission,
  });

  const addedMembers: string[] = [owner];
  if (Array.isArray(params.members)) {
    for (const raw of params.members) {
      const m = String(raw ?? '').trim();
      if (!m || m === owner) continue;
      const mAcc = getAccount(ctx.db, m);
      if (!mAcc) continue;
      addVGroupMember(ctx.db, groupId, m, 'member');
      upsertConv(ctx.db, {
        account: m,
        number: groupId,
        type: 'group',
        name: displayName,
        permission: mAcc.default_permission,
      });
      addedMembers.push(m);
    }
  }

  return {
    group_id: groupId,
    name: displayName,
    owner,
    members: addedMembers,
  };
};

/**
 * invite_virtual_group(account, group_id, members, require_approval?)
 *
 * 拉本机账号（虚拟号或本机 QQ 号）进虚拟群。
 * 默认直接拉入并建会话；若 require_approval=true 则发一条 invite 申请给对方审批。
 */
export const inviteVirtualGroup: Handler = (ctx, principal, params) => {
  const invitor = requireAccount(params);
  const invitorAcc = getAccount(ctx.db, invitor);
  if (!invitorAcc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${invitor} not found`);
  assertAccountAccess(ctx, principal, invitorAcc);
  const groupId = params.group_id !== undefined && params.group_id !== null ? String(params.group_id).trim() : '';
  if (!groupId) throw new ApiError('BAD_PARAM', 'group_id is required');

  const g = getVGroup(ctx.db, groupId);
  if (!g) throw new ApiError('NO_SUCH_GROUP', `virtual group ${groupId} not found`);
  if (!getVGroupMember(ctx.db, groupId, invitor)) {
    throw new ApiError('FORBIDDEN', `account ${invitor} is not a member of ${groupId}`);
  }

  const list = Array.isArray(params.members)
    ? params.members.map((x) => String(x ?? '').trim()).filter(Boolean)
    : params.target_account
      ? [String(params.target_account).trim()]
      : [];
  if (list.length === 0) throw new ApiError('BAD_PARAM', 'members (array) is required');

  const needApproval = params.require_approval === true;
  const targets = list.map((m) => {
    const mAcc = getAccount(ctx.db, m);
    if (!mAcc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${m} not found`);
    return { m, mAcc };
  });

  const added: string[] = [];
  const invited: string[] = [];

  tx(ctx.db, () => {
    for (const { m, mAcc } of targets) {
      if (getVGroupMember(ctx.db, groupId, m)) continue;

      if (needApproval) {
        const now = Date.now();
        const flag = `local:group:invite:${groupId}:${m}:${now}:${randomBytes(4).toString('hex')}`;
        upsertRequest(ctx.db, {
          account: m,
          request_type: 'group',
          sub_type: 'invite',
          flag,
          user_id: m,
          group_id: groupId,
          invitor_id: invitor,
          comment: `${invitor} 邀请加入群 ${g.name}`,
          platform_ts: now,
        });
        invited.push(m);
      } else {
        addVGroupMember(ctx.db, groupId, m, 'member');
        upsertConv(ctx.db, {
          account: m,
          number: groupId,
          type: 'group',
          name: g.name,
          permission: mAcc.default_permission,
        });
        added.push(m);
      }
    }
  });

  return {
    ok: true,
    group_id: groupId,
    added,
    invited,
    member_count: listVGroupMembers(ctx.db, groupId).length,
  };
};

/**
 * send_group_request(account, group_id, comment?)
 *
 * 申请加入本地虚拟群，会在群主的 request 表里生成一条 pending 加群申请。
 */
export const sendGroupRequest: Handler = (ctx, principal, params) => {
  const applicant = requireAccount(params);
  const acc = getAccount(ctx.db, applicant);
  if (!acc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${applicant} not found`);
  assertAccountAccess(ctx, principal, acc);

  const groupId = params.group_id !== undefined && params.group_id !== null ? String(params.group_id).trim() : '';
  if (!groupId) throw new ApiError('BAD_PARAM', 'group_id is required');

  const g = getVGroup(ctx.db, groupId);
  if (!g) throw new ApiError('NO_SUCH_GROUP', `virtual group ${groupId} not found`);
  if (getVGroupMember(ctx.db, groupId, applicant)) {
    throw new ApiError('ALREADY_MEMBER', `${applicant} is already in ${groupId}`);
  }

  const comment = typeof params.comment === 'string' ? params.comment.trim() : '';
  const now = Date.now();
  const flag = `local:group:add:${groupId}:${applicant}:${now}:${randomBytes(4).toString('hex')}`;

  const row = upsertRequest(ctx.db, {
    account: g.owner,
    request_type: 'group',
    sub_type: 'add',
    flag,
    user_id: applicant,
    group_id: groupId,
    comment,
    platform_ts: now,
  });

  return {
    ok: true,
    id: row?.id ?? null,
    group_id: groupId,
    owner: g.owner,
    applicant,
    flag,
    state: 'pending',
  };
};

/** list_virtual_group()：列出当前 key 可见的本地虚拟群 */
export const listVirtualGroups: Handler = (ctx, principal) => {
  const isGlobal = hasGlobalWildcardAcl(ctx.cfg, principal.id);
  return listVGroups(ctx.db)
    .filter((g) => {
      if (isGlobal) return true;
      return listVGroupMembers(ctx.db, g.id).some((m) =>
        hasAnyAccountAcl(ctx.cfg, principal.id, m.account),
      );
    })
    .map((g) => ({
      group_id: g.id,
      name: g.name,
      owner: g.owner,
      member_count: g.member_count,
      created_at: g.created_at,
    }));
};
