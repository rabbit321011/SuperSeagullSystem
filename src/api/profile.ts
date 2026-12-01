import fs from 'node:fs';
import { getAccount, setAccountAvatar } from '../db/account.js';
import { getConv } from '../db/conv.js';
import { mediaPath, saveMedia } from '../media.js';
import { canAccess } from '../perm.js';
import { isVirtualGroupId, isVirtualNumber } from '../routing.js';
import { ApiError } from '../util.js';
import { assertAccountAccess, requireAccount } from './helpers.js';
import type { Handler } from './types.js';

/**
 * 头像读取。
 *
 * 优先级：本地设置过的头像（账号级） > QQ 公共 CDN。
 *   好友  https://q1.qlogo.cn/g?b=qq&nk=<qq>&s=640
 *   群    https://p.qlogo.cn/gh/<群号>/<群号>/640
 *
 * NapCat 的 get_stranger_info / get_group_info / get_friend_list 都不返回头像字段，
 * 所以好友和群只能走 CDN；账号自己的头像可以由 set_profile_picture 覆盖。
 */

const CACHE_TTL = 60 * 60 * 1000;
const CACHE_MAX = 300;
const cache = new Map<string, { at: number; image: string | null }>();

function avatarUrl(kind: 'contact' | 'group', number: string): string {
  return kind === 'group'
    ? `https://p.qlogo.cn/gh/${number}/${number}/640`
    : `https://q1.qlogo.cn/g?b=qq&nk=${number}&s=640`;
}

/** 本地 media 文件 → data URL */
function localMediaDataUrl(id: string): string | null {
  try {
    const buf = fs.readFileSync(mediaPath(id));
    const ext = id.slice(id.lastIndexOf('.')).toLowerCase();
    const mime = ext === '.png' ? 'image/png'
      : ext === '.gif' ? 'image/gif'
      : ext === '.webp' ? 'image/webp'
      : 'image/jpeg';
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

export const getProfilePicture: Handler = async (ctx, principal, params) => {
  const account = requireAccount(params);
  const acc = getAccount(ctx.db, account);
  if (!acc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
  const target = String(params.friend_qq_number ?? '');
  if (!target) throw new ApiError('NO_TARGET', 'friend_qq_number is required');

  // 已知会话走会话权限门禁；非已知会话且非查自己时走账号级权限门禁
  const conv = getConv(ctx.db, account, target);
  if (conv && !canAccess(ctx.cfg, principal, account, target, conv.permission)) {
    throw new ApiError('FORBIDDEN', `no permission on conversation ${target}`);
  }

  // 账号级本地头像优先（虚拟账号只有这条路）
  const targetAcc = getAccount(ctx.db, target);
  if (targetAcc && targetAcc.avatar) {
    const img = localMediaDataUrl(targetAcc.avatar);
    if (img) return { image: img, source: 'local' };
  }

  if (targetAcc?.kind === 'virtual' || isVirtualNumber(target) || isVirtualGroupId(target)) {
    return { image: null };       // 虚拟账号/虚拟群没设头像就没有，绝不请求腾讯 CDN
  }

  const kind: 'contact' | 'group' = conv?.type === 'group' ? 'group' : 'contact';
  const cacheKey = `${kind}:${target}`;

  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL) {
    return { image: hit.image, source: 'cdn' };
  }

  let image: string | null = null;
  try {
    const res = await fetch(avatarUrl(kind, target), { signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      const mime = (res.headers.get('content-type') || 'image/jpeg').split(';')[0];
      image = `data:${mime?.trim()};base64,${buf.toString('base64')}`;
    }
  } catch {
    // 拿不到就返回 null，终端自己退回占位图
  }

  cache.set(cacheKey, { at: Date.now(), image });
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }

  return { image, source: 'cdn' };
};

/**
 * set_profile_picture(account, image)
 *
 * image 接受 `base64://` 前缀或纯 base64。
 *
 * 一律真改：
 * - 虚拟账号：存进库，这就是它的头像
 * - QQ 账号：写本地（保证终端立刻一致）+ 调 NapCat set_qq_avatar 改真实资料
 *
 * 注意 QQ 头像是账号资料，好友和群里所有人都会看到变化，改得太频繁可能触发风控。
 */
export const setProfilePicture: Handler = async (ctx, principal, params) => {
  const account = requireAccount(params);
  const raw = String(params.current ?? params.image ?? '');
  if (!raw) throw new ApiError('EMPTY', 'image (base64) is required');

  const acc = getAccount(ctx.db, account);
  if (!acc) throw new ApiError('NO_SUCH_ACCOUNT', `account ${account} not found`);
  assertAccountAccess(ctx, principal, acc);

  const b64 = raw
    .replace(/^base64:\/\//i, '')
    .replace(/^data:[^;]+;base64,/i, '')
    .trim();
  const buf = Buffer.from(b64, 'base64');
  if (buf.length === 0) throw new ApiError('EMPTY', 'image is empty');

  const head = buf.subarray(0, 8);
  const ext = head[0] === 0x89 && head[1] === 0x50 ? '.png'
    : head[0] === 0x47 && head[1] === 0x49 ? '.gif'
    : head[0] === 0x52 && head[1] === 0x49 ? '.webp'
    : '.jpg';

  const id = saveMedia(buf, ext);
  setAccountAvatar(ctx.db, account, id);

  // 一律真改
  let applied = false;
  if (acc.kind === 'virtual') {
    applied = true;                         // 虚拟账号没有平台，存本地就是全部
  } else if (typeof ctx.sender.setAvatar === 'function') {
    applied = await ctx.sender.setAvatar(
      account,
      `file:///${mediaPath(id).replace(/\\/g, '/')}`,
    );
  }

  return { account, avatar: id, applied_to_platform: applied };
};
