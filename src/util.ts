/** 通用工具：时间、错误、日志 */

export function now(): number {
  return Date.now();
}

/** 接口层统一抛这个，server 会翻译成 {ok:false, error} */
export class ApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function log(...args: unknown[]): void {
  const d = new Date();
  const t = d.toISOString().replace('T', ' ').slice(0, 23);
  console.log(`[${t}]`, ...args);
}

export function logErr(...args: unknown[]): void {
  const d = new Date();
  const t = d.toISOString().replace('T', ' ').slice(0, 23);
  console.error(`[${t}]`, ...args);
}
