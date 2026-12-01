import type { Config } from './config.js';
import { findKey } from './config.js';
import { ApiError } from './util.js';

/** 通过鉴权后挂在上下文上的身份。permission 只用于和会话权限比大小 */
export interface Principal {
  id: string;
  permission: number;
}

/** 每个请求都必须带 key，没有例外，signin 也一样 */
export function authenticate(cfg: Config, raw: unknown): Principal {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new ApiError('NO_KEY', 'missing key');
  }
  const k = findKey(cfg, raw);
  if (!k) {
    throw new ApiError('BAD_KEY', 'invalid key');
  }
  return { id: k.id, permission: k.permission };
}
