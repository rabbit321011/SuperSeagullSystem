import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  ActionCallResult,
  EnabledClientInfo,
  HandleRequestInput,
  HandleRequestResult,
  Sender,
} from '../api/types.js';
import type { ConvType } from '../db/conv.js';
import { getAccount } from '../db/account.js';
import type { DB } from '../db/index.js';
import type { MediaJobMeta } from '../mediaQueue.js';
import type { OutKind, Segment } from '../outbound.js';
import { ApiError, log, logErr } from '../util.js';
import type { CompatClientModule, CompatHost } from '../../QQ_bot/CompatibilityLayer/_types.js';

/**
 * 兼容层加载与路由中心。
 *
 * 1. 启动时扫描 `QQ_bot/CompatibilityLayer/` 下所有 .ts/.js 模块；
 * 2. 检查模块导出的 `getEnable()`，为 true 的依次执行 `init(host)`；
 * 3. 多客户端多账号由内部按 `account.driver` 路由，外部无感。
 */
export class CompatRegistry implements Sender {
  private readonly enabled: CompatClientModule[] = [];
  private readonly byName = new Map<string, CompatClientModule>();

  constructor(private readonly db: DB) {}

  /** 扫描目录，加载所有 getEnable() === true 的兼容层并逐个运行 init */
  async loadAndInit(compatDir: string, host: CompatHost): Promise<void> {
    if (!fs.existsSync(compatDir)) {
      log(`[compat] 目录不存在，跳过加载: ${compatDir}`);
      return;
    }

    const entries = fs
      .readdirSync(compatDir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .filter((n) => /\.(ts|mts|js|mjs)$/.test(n) && !n.startsWith('_') && !n.endsWith('.d.ts'))
      .sort();

    for (const file of entries) {
      const full = path.join(compatDir, file);
      let raw: Record<string, unknown>;
      try {
        raw = (await import(pathToFileURL(full).href)) as Record<string, unknown>;
      } catch (e) {
        logErr(`[compat] 导入 ${file} 失败:`, e);
        continue;
      }

      if (typeof raw.getEnable !== 'function') continue;

      let on = false;
      try {
        on = Boolean((raw.getEnable as () => boolean)());
      } catch (e) {
        logErr(`[compat] ${file} getEnable() 抛错:`, e);
        continue;
      }

      const modName = typeof raw.name === 'string' && raw.name ? raw.name : path.parse(file).name.toLowerCase();
      if (!on) {
        log(`[compat] 跳过未启用客户端: ${modName} (${file})`);
        continue;
      }

      const mod = raw as unknown as CompatClientModule;
      this.register(mod);
    }

    // 逐个运行所有启用客户端的 init 方法
    for (const mod of this.enabled) {
      try {
        log(`[compat] 初始化客户端: ${mod.name} (${mod.label})`);
        await mod.init(host);
      } catch (e) {
        logErr(`[compat] 初始化 ${mod.name} 失败:`, e);
      }
    }
  }

  /** 手动注册（方便单测） */
  register(mod: CompatClientModule): void {
    const key = mod.name.toLowerCase();
    if (this.byName.has(key)) return;
    this.enabled.push(mod);
    this.byName.set(key, mod);
  }

  /** list_enable_client 返回的数据 */
  listEnabled(): EnabledClientInfo[] {
    return this.enabled.map((m) => ({
      name: m.name,
      label: m.label,
      supports_signin: Boolean(m.supportsSignin && typeof m.launchSignin === 'function'),
    }));
  }

  get(name: string): CompatClientModule | undefined {
    return this.byName.get(name.toLowerCase());
  }

  /** 为 signin 挑选客户端：默认 'auto' 选第一个支持扫码的启用客户端 */
  resolveForSignin(client = 'auto'): CompatClientModule {
    const req = (client || 'auto').trim().toLowerCase();
    if (!req || req === 'auto') {
      const hit = this.enabled.find((m) => m.supportsSignin && typeof m.launchSignin === 'function');
      if (!hit) {
        throw new ApiError(
          'NO_ENABLED_CLIENT',
          '没有已启用且支持扫码登录的 QQ 客户端，请检查 QQ_bot/CompatibilityLayer/',
        );
      }
      return hit;
    }

    const mod = this.byName.get(req);
    if (!mod) {
      const names = this.enabled.map((m) => m.name).join(', ') || '(无)';
      throw new ApiError('CLIENT_NOT_ENABLED', `客户端 "${client}" 未启用或不存在（当前已启用: ${names}）`);
    }
    if (!mod.supportsSignin || typeof mod.launchSignin !== 'function') {
      throw new ApiError('SIGNIN_NOT_SUPPORTED', `客户端 "${mod.name}" 不支持扫码登录`);
    }
    return mod;
  }

  /** 按 account.driver 找对应的兼容层 */
  private driverForAccount(account: string): CompatClientModule | undefined {
    const acc = getAccount(this.db, account);
    const driverName = (acc?.driver || 'napcat').toLowerCase();
    return this.byName.get(driverName);
  }

  isLive(account: string): boolean {
    const mod = this.driverForAccount(account);
    if (mod) return mod.isLive(account);
    // 兜底：若该号由其他已启用驱动持有（如刚登录但库里还没刷新）
    return this.enabled.some((m) => m.isLive(account));
  }

  async sendMessage(
    account: string,
    conv: string,
    type: ConvType,
    kind: OutKind,
    content: string,
  ): Promise<'sent' | 'queued' | 'failed'> {
    const mod = this.driverForAccount(account);
    if (!mod) return 'failed';
    return mod.sendMessage(account, conv, type, kind, content);
  }

  async sendSegmentsEx(
    account: string,
    conv: string,
    type: ConvType,
    segments: Segment[],
  ): Promise<{ state: 'sent' | 'queued' | 'failed'; messageId?: string }> {
    const mod = this.driverForAccount(account);
    if (!mod) return { state: 'failed' };
    if (mod.sendSegmentsEx) return mod.sendSegmentsEx(account, conv, type, segments);
    const state = await this.sendSegments(account, conv, type, segments);
    return { state };
  }

  async sendSegments(
    account: string,
    conv: string,
    type: ConvType,
    segments: Segment[],
  ): Promise<'sent' | 'queued' | 'failed'> {
    const mod = this.driverForAccount(account);
    if (!mod) return 'failed';
    if (mod.sendSegments) return mod.sendSegments(account, conv, type, segments);
    // 兜底：不支持多段的老驱动退回到 send_msg 或单段 sendMessage
    if (mod.callAction) {
      const params: Record<string, unknown> = { message: segments };
      if (type === 'group') params.group_id = Number(conv);
      else params.user_id = Number(conv);
      const r = await mod.callAction(account, 'send_msg', params);
      return r.ok ? 'sent' : 'failed';
    }
    const first = segments[0];
    if (first) {
      const kind = (['text', 'image', 'record', 'file', 'video'].includes(first.type)
        ? first.type
        : 'text') as OutKind;
      const content =
        kind === 'text' ? String(first.data?.text ?? '') : String(first.data?.file ?? '');
      return mod.sendMessage(account, conv, type, kind, content);
    }
    return 'failed';
  }

  async setAvatar(account: string, fileRef: string): Promise<boolean> {
    const mod = this.driverForAccount(account);
    if (!mod) return false;
    return mod.setAvatar(account, fileRef);
  }

  async handleRequest(account: string, req: HandleRequestInput): Promise<HandleRequestResult> {
    const mod = this.driverForAccount(account);
    if (!mod) return { ok: false, detail: `no active driver for account ${account}` };
    if (!mod.handleRequest) {
      return { ok: false, detail: `driver ${mod.name} does not support request approval` };
    }
    return mod.handleRequest(account, req);
  }

  async callAction(
    account: string,
    action: string,
    params: Record<string, unknown> = {},
  ): Promise<ActionCallResult> {
    const mod = this.driverForAccount(account);
    if (!mod) {
      return { ok: false, retcode: 1404, data: null, detail: `no active driver for account ${account}` };
    }
    if (!mod.callAction) {
      return {
        ok: false,
        retcode: 1404,
        data: null,
        detail: `driver ${mod.name} does not support action ${action}`,
      };
    }
    return mod.callAction(account, action, params);
  }

  resolveMediaPath(account: string, file: string, meta?: MediaJobMeta): Promise<string | null> {
    const mod = this.driverForAccount(account);
    if (!mod) return Promise.resolve(null);
    return mod.getImage(account, file, meta);
  }

  async stopAccount(account: string): Promise<void> {
    const mod = this.driverForAccount(account);
    if (mod?.stopAccount) {
      await mod.stopAccount(account);
    }
  }

  shutdownAll(): void {
    for (const mod of this.enabled) {
      try {
        mod.shutdown();
      } catch (e) {
        logErr(`[compat] 关闭 ${mod.name} 失败:`, e);
      }
    }
  }
}
