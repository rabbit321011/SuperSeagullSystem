import WebSocket from 'ws';
import { log, logErr } from '../util.js';
import type { ApiResponse, OneBotEvent } from './types.js';

export interface LinkOptions {
  account: string;
  port: number;
  /** 可选自定义 WS 地址；未传时默认 ws://127.0.0.1:<port>/ */
  url?: string;
  token?: string;
  timeoutMs?: number;
  onEvent: (ev: OneBotEvent) => void;
  onState: (state: 'online' | 'offline' | 'need_login') => void;
}

interface Pending {
  resolve: (r: ApiResponse) => void;
  timer: NodeJS.Timeout;
}

/**
 * 一个账号一条 WS，同时收发：
 *   echo 匹配上的当指令响应，带 post_type 的当事件推送。
 * NapCat 的 WS 服务端只认根路径，`/api` `/\event` 那套是客户端模式的分法。
 */
export class NapcatLink {
  private ws: WebSocket | null = null;
  private pending = new Map<string, Pending>();
  private echoSeq = 0;
  private closed = false;
  private retry = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private consecutiveTimeouts = 0;

  constructor(private readonly opt: LinkOptions) {}

  get apiReady(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  connect(): void {
    this.closed = false;
    this.open();
  }

  private open(): void {
    if (this.closed) return;
    const headers = this.opt.token ? { authorization: `Bearer ${this.opt.token}` } : {};
    const targetUrl = this.opt.url || `ws://127.0.0.1:${this.opt.port}/`;
    const ws = new WebSocket(targetUrl, { headers });
    this.ws = ws;

    ws.on('open', () => {
      this.retry = 0;
      this.consecutiveTimeouts = 0;
      log(`[napcat:${this.opt.account}] ws open`);
      this.opt.onState('online');
    });

    ws.on('message', (raw: WebSocket.RawData) => {
      this.consecutiveTimeouts = 0;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }

      const echo = msg.echo;
      if (typeof echo === 'string' && this.pending.has(echo)) {
        const p = this.pending.get(echo) as Pending;
        this.pending.delete(echo);
        clearTimeout(p.timer);
        p.resolve(msg as unknown as ApiResponse);
        return;
      }

      if (typeof msg.post_type === 'string') {
        try {
          this.opt.onEvent(msg as unknown as OneBotEvent);
        } catch (e) {
          logErr(`[napcat:${this.opt.account}] event handler threw:`, e);
        }
      }
    });

    ws.on('error', (e: Error) => logErr(`[napcat:${this.opt.account}] ws error:`, e.message));

    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.closed) return;
      this.opt.onState('offline');
      this.scheduleRetry();
    });
  }

  private scheduleRetry(): void {
    if (this.closed || this.retryTimer) return;
    this.retry = Math.min(this.retry + 1, 8);
    const delay = Math.min(500 * 2 ** (this.retry - 1), 10000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.closed) this.open();
    }, delay);
  }

  call(action: string, params: Record<string, unknown> = {}): Promise<ApiResponse> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve({ status: 'failed', retcode: -1, msg: 'ws not connected' });
    }

    const echo = String(++this.echoSeq);
    const timeoutMs = this.opt.timeoutMs ?? 10000;

    return new Promise<ApiResponse>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo);
        this.consecutiveTimeouts++;
        if (this.consecutiveTimeouts >= 3 && this.ws === ws && !this.closed) {
          logErr(`[napcat:${this.opt.account}] 连续 ${this.consecutiveTimeouts} 次调用超时，主动断开以触发重连`);
          this.consecutiveTimeouts = 0;
          try {
            ws.terminate();
          } catch {
            /* 忽略 */
          }
        }
        resolve({ status: 'failed', retcode: -2, msg: 'timeout' });
      }, timeoutMs);
      this.pending.set(echo, { resolve, timer });
      try {
        ws.send(JSON.stringify({ action, params, echo }));
      } catch (e) {
        this.pending.delete(echo);
        clearTimeout(timer);
        resolve({ status: 'failed', retcode: -3, msg: String(e) });
      }
    });
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ status: 'failed', retcode: -4, msg: 'link closed' });
    }
    this.pending.clear();
    this.ws?.close();
    this.ws = null;
  }
}
