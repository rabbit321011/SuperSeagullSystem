import type { Config } from '../config.js';
import type { DB } from '../db/index.js';
import { getAccount, setAccountState } from '../db/account.js';
import { listConvs, upsertConvs } from '../db/conv.js';
import { hasMessageId } from '../db/msg.js';
import { backfillMedia, type MediaJobMeta } from '../mediaQueue.js';
import type { OutKind, Segment } from '../outbound.js';
import { buildSegment } from '../outbound.js';
import type { ActionCallResult, HandleRequestInput, HandleRequestResult, Sender } from '../api/types.js';
import { isVirtualGroupId, isVirtualNumber } from '../routing.js';
import { log, logErr } from '../util.js';
import { NapcatLink } from './client.js';
import { ingestEvent, ingestEventAsync } from './ingest.js';
import type { FriendInfo, GroupInfo, LoginInfo, MessageEvent, OneBotEvent } from './types.js';
import { isOk } from './types.js';

/** 多账号连接池。同时是 api 层的 Sender 实现。 */
export class NapcatManager implements Sender {
  private links = new Map<string, NapcatLink>();
  private selfIds = new Map<string, number>();
  private tokens = new Map<string, string>();
  /** 每个账号当前历史补拉任务的取消标记 */
  private backfillCancels = new Map<string, () => void>();
  /** 每个账号最近一次启动历史补拉的时间，防止闪断频繁全量拉取触发风控 */
  private lastBackfillAt = new Map<string, number>();
  /** 本进程内已做过启动媒体补拉的账号（避免断线重连反复重下已过期媒体） */
  private mediaBackfilled = new Set<string>();
  /** closeAll 之后置位，挡住收尾阶段的异步回调再碰数据库 */
  private stopped = false;

  constructor(
    private readonly db: DB,
    private readonly cfg: Config,
  ) {}

  get(account: string): NapcatLink | undefined {
    return this.links.get(account);
  }

  selfId(account: string): number | undefined {
    return this.selfIds.get(account);
  }

  /** 连上某个账号的 OneBot 11 WS 实例；重复调用会先断旧连接 */
  attach(account: string, port: number, token = '', url?: string): NapcatLink {
    this.detach(account);
    this.tokens.set(account, token);

    const link = new NapcatLink({
      account,
      port,
      url,
      token,
      onEvent: (ev) => this.handleEvent(account, ev),
      onState: (s) => this.handleState(account, s),
    });
    this.links.set(account, link);
    link.connect();
    log(`[napcat] attach account=${account} ${url || `port=${port}`}`);
    return link;
  }

  detach(account: string): void {
    const cancel = this.backfillCancels.get(account);
    if (cancel) {
      cancel();
      this.backfillCancels.delete(account);
    }
    const link = this.links.get(account);
    if (!link) return;
    link.close();
    this.links.delete(account);
    this.selfIds.delete(account);
  }

  closeAll(): void {
    this.stopped = true;
    for (const account of [...this.links.keys()]) this.detach(account);
  }

  private handleState(account: string, s: 'online' | 'offline' | 'need_login'): void {
    if (this.stopped) return;
    if (s === 'online') {
      // api 通了才算在线；登录态还要再确认一次
      this.probeLogin(account).catch((e) => logErr(`[napcat:${account}] probeLogin 失败:`, e));
      return;
    }
    this.safeSetState(account, s === 'need_login' ? 'need_login' : 'offline');
  }

  private safeSetState(account: string, state: 'offline' | 'online' | 'need_login'): void {
    if (this.stopped) return;
    try {
      setAccountState(this.db, account, state);
    } catch {
      /* 关库过程中可能已经关闭，忽略 */
    }
  }

  private async probeLogin(account: string): Promise<void> {
    const link = this.links.get(account);
    if (!link) return;
    const res = await link.call('get_login_info');
    if (!isOk(res)) {
      this.safeSetState(account, 'need_login');
      return;
    }
    const info = res.data as LoginInfo;
    if (info?.user_id) {
      this.selfIds.set(account, info.user_id);
      // 昵称写进 alias：终端标题栏和控制台要显示「昵称 + QQ号」
      const acc = getAccount(this.db, account);
      if (acc && !acc.alias && info.nickname) {
        this.db.prepare('UPDATE account SET alias = ? WHERE number = ?').run(info.nickname, account);
      }
      this.safeSetState(account, 'online');
      log(`[napcat] account=${account} logged in as ${info.user_id}`);
      await this.syncContacts(account);
      if (this.stopped || this.links.get(account) !== link) return;
      if (!this.mediaBackfilled.has(account)) {
        this.mediaBackfilled.add(account);
        const pendingMedia = backfillMedia(
          this.db,
          (accId) => (file, meta) => this.resolveMediaPath(accId, file, meta),
          account,
        );
        if (pendingMedia > 0) log(`[napcat:${account}] 上线后补下载 ${pendingMedia} 个历史媒体`);
      }
      this.startHistoryBackfill(account);
    }
  }

  private handleEvent(account: string, ev: OneBotEvent): void {
    if (this.stopped) return;
    if (ev.post_type === 'meta_event') {
      const meta = ev as { meta_event_type?: string; status?: { online?: boolean } };
      if (meta.meta_event_type === 'heartbeat' && meta.status) {
        if (meta.status.online === false) {
          this.safeSetState(account, 'offline');
        } else if (meta.status.online === true) {
          const cur = getAccount(this.db, account);
          if (cur && cur.state === 'offline') {
            this.safeSetState(account, 'online');
          }
        }
      }
      return;
    }

    const acc = getAccount(this.db, account);
    const selfId = this.selfIds.get(account) ?? (ev as { self_id?: number }).self_id;
    if (!acc || !selfId) return;

    ingestEventAsync(this.db, {
      account,
      selfId,
      defaultPermission: acc.default_permission,
      resolveMedia: (file, meta) => this.resolveMediaPath(account, file, meta),
      resolveForward: (fid) => this.resolveForwardMessages(account, fid),
    }, ev).catch((e) => logErr(`[ingest:${account}] async ingest failed:`, e));
  }

  /** 拉取合并转发里的子消息列表 */
  async resolveForwardMessages(account: string, forwardId: string): Promise<unknown[] | null> {
    const link = this.links.get(account);
    if (!link || !link.apiReady) return null;
    try {
      const res = await link.call('get_forward_msg', { id: forwardId, message_id: forwardId });
      if (!isOk(res)) return null;
      const d = res.data as { messages?: unknown[] } | unknown[];
      if (Array.isArray(d)) return d;
      if (d && Array.isArray(d.messages)) return d.messages;
      return null;
    } catch {
      return null;
    }
  }

  /**
   * 账号上线后在后台慢速补拉离线/历史消息：
   *   - 先按最近活跃度扫前 10 个会话，每会话间隔 1 秒；
   *   - 剩余会话全量扫完，每会话间隔 30 秒，避免触发 QQ 频率风控；
   *   - 按 (account, conv, message_id) 严格去重，不重复入库。
   */
  private startHistoryBackfill(account: string): void {
    const now = Date.now();
    const last = this.lastBackfillAt.get(account) ?? 0;
    if (now - last < 10 * 60_000) return;
    this.lastBackfillAt.set(account, now);

    const prevCancel = this.backfillCancels.get(account);
    if (prevCancel) prevCancel();

    let cancelled = false;
    let timer: NodeJS.Timeout | null = null;
    const cancel = () => {
      cancelled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    this.backfillCancels.set(account, cancel);

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        if (cancelled || this.stopped) {
          resolve();
          return;
        }
        timer = setTimeout(() => {
          timer = null;
          resolve();
        }, ms);
        timer.unref();
      });

    void (async () => {
      const convs = listConvs(this.db, account).filter(
        (c) => !isVirtualNumber(c.number) && !isVirtualGroupId(c.number),
      );
      if (convs.length === 0) return;

      let totalInserted = 0;
      for (let i = 0; i < convs.length; i++) {
        if (cancelled || this.stopped) return;
        const link = this.links.get(account);
        if (!link || !link.apiReady) return;

        const c = convs[i]!;
        // 第一个立即拉，前 10 个间隔 1s，之后每会话间隔 30s
        if (i > 0) {
          await sleep(i < 10 ? 1000 : 30_000);
          if (cancelled || this.stopped) return;
        }

        try {
          const added = await this.pullConvHistory(account, c.number, c.type, 20);
          totalInserted += added;
        } catch {
          /* 单会话失败跳过 */
        }
      }
      if (totalInserted > 0) {
        log(`[history:${account}] 离线补拉完成，共补入 ${totalInserted} 条消息`);
      }
    })().catch((e) => logErr(`[history:${account}] 离线补拉异常:`, e));
  }

  /** 拉取单个会话最近 count 条历史消息并去重入库 */
  async pullConvHistory(
    account: string,
    conv: string,
    type: 'contact' | 'group',
    count = 20,
  ): Promise<number> {
    if (isVirtualNumber(conv) || isVirtualGroupId(conv)) return 0;
    const link = this.links.get(account);
    if (!link || !link.apiReady) return 0;
    const acc = getAccount(this.db, account);
    const selfId = this.selfIds.get(account) ?? Number(account);
    if (!acc || !selfId) return 0;

    const action = type === 'group' ? 'get_group_msg_history' : 'get_friend_msg_history';
    const params: Record<string, unknown> =
      type === 'group'
        ? { group_id: Number(conv), count }
        : { user_id: Number(conv), count };

    const res = await link.call(action, params);
    if (!isOk(res)) return 0;

    const raw = res.data as { messages?: unknown[] } | unknown[];
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.messages) ? raw.messages : [];
    if (list.length === 0) return 0;

    let added = 0;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const m = item as Partial<MessageEvent> & { user_id?: number; sender?: { user_id?: number } };
      const mid = m.message_id !== undefined && m.message_id !== null ? String(m.message_id) : '';
      if (!mid || hasMessageId(this.db, account, conv, mid)) continue;

      const senderUid = Number(m.user_id ?? m.sender?.user_id ?? 0);
      const isSelf = senderUid === selfId;
      const ev: MessageEvent = {
        post_type: isSelf ? 'message_sent' : 'message',
        time: Number(m.time ?? 0),
        self_id: selfId,
        message_type: type === 'group' ? 'group' : 'private',
        sub_type: m.sub_type ?? (type === 'group' ? 'normal' : 'friend'),
        message_id: Number(m.message_id ?? 0),
        user_id: isSelf ? selfId : senderUid || Number(conv),
        target_id: type === 'contact' ? Number(conv) : undefined,
        group_id: type === 'group' ? Number(conv) : undefined,
        message: m.message ?? [],
        raw_message: m.raw_message ?? '',
        sender: m.sender,
      };
      const wasInserted = ingestEvent(
        this.db,
        {
          account,
          selfId,
          defaultPermission: acc.default_permission,
          resolveMedia: (file, meta) => this.resolveMediaPath(account, file, meta),
          resolveForward: (fid) => this.resolveForwardMessages(account, fid),
          dedupe: true,
        },
        ev,
      );
      if (wasInserted) added++;
    }
    return added;
  }

  /** 按 segment 类型把媒体解析为本地路径或可下载 URL */
  async resolveMediaPath(
    account: string,
    file: string,
    meta?: MediaJobMeta,
  ): Promise<string | null> {
    const link = this.links.get(account);
    if (!link || !link.apiReady) return null;

    const segType = meta?.segType ?? 'image';
    try {
      if (segType === 'record') {
        let res = await link.call('get_record', { file, out_format: 'mp3' });
        if (!isOk(res)) {
          res = await link.call('get_record', { file });
        }
        if (!isOk(res)) return null;
        const d = res.data as { file?: unknown; url?: unknown };
        if (typeof d?.file === 'string' && d.file) return d.file;
        if (typeof d?.url === 'string' && d.url) return d.url;
        return null;
      }

      if (segType === 'file') {
        const fileId = meta?.fileId || file;
        if (!fileId) return null;
        if (meta?.convType === 'group' && meta.conv) {
          const params: Record<string, unknown> = {
            group_id: Number(meta.conv),
            file_id: fileId,
          };
          if (typeof meta.busid === 'number') params.busid = meta.busid;
          const res = await link.call('get_group_file_url', params);
          if (isOk(res)) {
            const url = (res.data as { url?: unknown })?.url;
            if (typeof url === 'string' && url) return url;
          }
        } else {
          const params: Record<string, unknown> = { file_id: fileId };
          if (meta?.fileHash) params.file_hash = meta.fileHash;
          const res = await link.call('get_private_file_url', params);
          if (isOk(res)) {
            const url = (res.data as { url?: unknown })?.url;
            if (typeof url === 'string' && url) return url;
          }
        }
        return null;
      }

      const res = await link.call('get_image', { file });
      if (!isOk(res)) return null;
      const d = res.data as { file?: unknown; url?: unknown };
      if (typeof d?.file === 'string' && d.file) return d.file;
      if (typeof d?.url === 'string' && d.url) return d.url;
      return null;
    } catch {
      return null;
    }
  }

  /** 通用 OneBot 11 动作调用 */
  async callAction(
    account: string,
    action: string,
    params: Record<string, unknown> = {},
  ): Promise<ActionCallResult> {
    const link = this.links.get(account);
    if (!link || !link.apiReady) {
      return { ok: false, retcode: 1404, data: null, detail: `account ${account} is offline` };
    }
    const res = await link.call(action, params);
    if (!isOk(res)) {
      const detail =
        (res as { wording?: string; msg?: string }).wording ||
        (res as { msg?: string }).msg ||
        `retcode=${(res as { retcode?: number }).retcode ?? 1400}`;
      return {
        ok: false,
        retcode: (res as { retcode?: number }).retcode ?? 1400,
        data: null,
        detail,
      };
    }
    return { ok: true, retcode: res.retcode ?? 0, data: res.data ?? null };
  }

  /** 处理好友申请 / 加群申请与邀请 */
  async handleRequest(
    account: string,
    req: HandleRequestInput,
  ): Promise<HandleRequestResult> {
    const link = this.links.get(account);
    if (!link || !link.apiReady) {
      return { ok: false, detail: `account ${account} is offline` };
    }

    const action = req.request_type === 'group' ? 'set_group_add_request' : 'set_friend_add_request';
    const params: Record<string, unknown> = {
      flag: req.flag,
      approve: req.approve,
    };
    if (req.request_type === 'group') {
      if (req.sub_type) params.sub_type = req.sub_type;
      if (req.reason) params.reason = req.reason;
    } else if (req.remark) {
      params.remark = req.remark;
    }

    const res = await link.call(action, params);
    if (!isOk(res)) {
      const detail =
        (res as { wording?: string; msg?: string }).wording ||
        (res as { msg?: string }).msg ||
        `retcode=${(res as { retcode?: number }).retcode ?? 'unknown'}`;
      logErr(`[napcat:${account}] ${action} failed: ${detail}`);
      return { ok: false, detail };
    }
    return { ok: true };
  }

  /** 拉好友和群，补全会话表的名字 */
  async syncContacts(account: string): Promise<void> {
    const link = this.links.get(account);
    if (!link) return;
    const acc = getAccount(this.db, account);
    if (!acc) return;

    const [friends, groups] = await Promise.all([
      link.call('get_friend_list'),
      link.call('get_group_list'),
    ]);

    const rows: { account: string; number: string; type: 'contact' | 'group'; name: string; permission: number }[] = [];

    if (isOk(friends) && Array.isArray(friends.data)) {
      for (const f of friends.data as FriendInfo[]) {
        rows.push({
          account,
          number: String(f.user_id),
          type: 'contact',
          name: f.remark || f.nickname || String(f.user_id),
          permission: acc.default_permission,
        });
      }
    } else {
      logErr(`[napcat:${account}] get_friend_list failed`);
    }

    if (isOk(groups) && Array.isArray(groups.data)) {
      for (const g of groups.data as GroupInfo[]) {
        rows.push({
          account,
          number: String(g.group_id),
          type: 'group',
          name: g.group_name || String(g.group_id),
          permission: acc.default_permission,
        });
      }
    } else {
      logErr(`[napcat:${account}] get_group_list failed`);
    }

    if (rows.length > 0) {
      upsertConvs(this.db, rows);
      log(`[napcat:${account}] synced ${rows.length} conversation(s)`);
    }
  }

  /** 真改 QQ 头像：把 media 文件路径交给 NapCat 的 set_qq_avatar */
  async setAvatar(account: string, fileRef: string): Promise<boolean> {
    const link = this.links.get(account);
    if (!link || !link.apiReady) return false;
    const res = await link.call('set_qq_avatar', { file: fileRef });
    if (!isOk(res)) {
      logErr(`[napcat:${account}] set_qq_avatar failed: ${(res as { wording?: string }).wording ?? ''}`);
      return false;
    }
    return true;
  }

  async sendMessage(
    account: string,
    conv: string,
    type: 'contact' | 'group',
    kind: OutKind,
    content: string,
  ): Promise<'sent' | 'queued' | 'failed'> {
    return this.sendSegments(account, conv, type, [buildSegment(kind, content)]);
  }

  async sendSegments(
    account: string,
    conv: string,
    type: 'contact' | 'group',
    segments: Segment[],
  ): Promise<'sent' | 'queued' | 'failed'> {
    const r = await this.sendSegmentsEx(account, conv, type, segments);
    return r.state;
  }

  async sendSegmentsEx(
    account: string,
    conv: string,
    type: 'contact' | 'group',
    segments: Segment[],
  ): Promise<{ state: 'sent' | 'queued' | 'failed'; messageId?: string }> {
    const link = this.links.get(account);
    if (!link || !link.apiReady) {
      // 没有活着的实例就如实失败，不假装排队
      return { state: 'failed' };
    }

    const params: Record<string, unknown> = { message: segments };
    if (type === 'group') params.group_id = Number(conv);
    else params.user_id = Number(conv);

    const res = await link.call('send_msg', params);
    if (!isOk(res)) {
      logErr(
        `[napcat:${account}] send_msg failed: retcode=${(res as { retcode?: number }).retcode} ${(res as { wording?: string }).wording ?? ''}`,
      );
      return { state: 'failed' };
    }
    const rawMid = (res.data as { message_id?: number | string } | null)?.message_id;
    const messageId =
      rawMid !== undefined && rawMid !== null && String(rawMid).trim() && String(rawMid).trim() !== '0'
        ? String(rawMid).trim()
        : undefined;
    return { state: 'sent', messageId };
  }
}
