import { randomBytes } from 'node:crypto';
import type { Config } from '../config.js';
import type { DB } from '../db/index.js';
import { allocatePort, getAccount, insertAccount } from '../db/account.js';
import { seedPermission } from '../db/conv.js';
import { accountPaths, ensureAccountDirs, writeAccountMeta } from '../napcat/launch.js';
import type { Principal } from '../auth.js';
import type { SigninManager, SigninStateName } from '../api/types.js';
import { ApiError, log } from '../util.js';
import { cleanupProvisioning, removeAccountDir } from './registry.js';
import type { ProvisionedInstance, Provisioner } from './types.js';

type Phase = 'starting' | SigninStateName;

interface Session {
  id: string;
  keyId: string;
  keyPermission: number;
  driver: string;
  dirKey: string;
  port: number;
  wsToken: string;
  phase: Phase;
  qqNumber?: string;
  qrcode?: string;
  expiresAt: number;
  detail?: string;
  instance?: ProvisionedInstance;
  timer?: NodeJS.Timeout;
  /** 结束后保留多久供 poll 查询 */
  settledAt?: number;
}

export interface ResolvedProvisioner {
  name: string;
  provisioner: Provisioner;
}

export interface SigninHooks {
  /** 该 QQ 号此刻是否已经有一个活着的实例 */
  isLive: (qqNumber: string) => boolean;
  /** 登录成功、账号入库之后挂到连接池 */
  onAccountReady: (qqNumber: string, port: number, wsToken: string, driver?: string) => void;
  /** 多客户端模式：按 client 参数（默认 'auto'）挑选具体驱动的 Provisioner */
  resolveClient?: (client: string) => ResolvedProvisioner;
}

const KEEP_SETTLED_MS = 5 * 60 * 1000;

/**
 * signin 状态机。
 *
 * 二维码和任何账号都无关——谁扫谁就是这个实例的号。
 * 账号是扫码行为的产物，所以目录先建成临时目录，登录拿到 QQ 号之后再落库。
 *
 * 注意：运行中的实例占着它自己目录里的文件，Windows 下那个目录不能改名，
 * 所以目录名用 `acc-<端口>`，QQ 号记在 account.dir_key / account.json 里。
 */
export class SigninManagerImpl implements SigninManager {
  private sessions = new Map<string, Session>();

  constructor(
    private readonly cfg: Config,
    private readonly db: DB,
    private readonly accountsRoot: string,
    private readonly provisioner: Provisioner,
    private readonly hooks: SigninHooks,
  ) {}

  /** 启动时清掉上次没走完的扫码 */
  cleanupStale(): number {
    return cleanupProvisioning(this.accountsRoot);
  }

  private get qrTtl(): number {
    return this.cfg.napcat.qrTimeoutMs ?? 120_000;
  }

  async start(
    key: Principal,
    client = 'auto',
  ): Promise<{ qrcode: string; signin_id: string; client: string }> {
    this.pruneSettled();

    const resolved: ResolvedProvisioner = this.hooks.resolveClient
      ? this.hooks.resolveClient(client)
      : { name: client === 'auto' ? 'napcat' : client, provisioner: this.provisioner };

    const reserved = [...this.sessions.values()].map((s) => s.port);
    const port = allocatePort(this.db, this.cfg.napcat.portBase, reserved);
    const id = randomBytes(6).toString('hex');
    const dirKey = `acc-${port}`;
    const wsToken = randomBytes(8).toString('hex');

    const paths = accountPaths(this.accountsRoot, dirKey);
    if (paths.metaFile) {
      // 同端口残留目录直接清掉，避免复制到一半的脏目录
      removeAccountDir(this.accountsRoot, dirKey);
    }
    ensureAccountDirs(paths);
    writeAccountMeta(paths, {
      qqNumber: '',
      alias: '',
      port,
      wsToken,
      driver: resolved.name,
      state: 'provisioning',
      createdAt: Date.now(),
      defaultPermission: key.permission,
    });

    const session: Session = {
      id,
      keyId: key.id,
      keyPermission: key.permission,
      driver: resolved.name,
      dirKey,
      port,
      wsToken,
      phase: 'starting',
      expiresAt: 0,
    };
    this.sessions.set(id, session);

    let inst: ProvisionedInstance;
    try {
      inst = await resolved.provisioner.launch({
        dirKey,
        port,
        wsToken,
        qrTimeoutMs: this.qrTtl,
        onLog: (line) => log(`[signin:${resolved.name}:${dirKey}] ${line}`),
      });
    } catch (e) {
      session.phase = 'error';
      session.detail = String(e);
      session.settledAt = Date.now();
      removeAccountDir(this.accountsRoot, dirKey);
      throw new ApiError('SIGNIN_LAUNCH_FAILED', `启动实例失败: ${String(e)}`);
    }

    session.instance = inst;
    session.qrcode = inst.qrcode;
    session.phase = 'waiting';
    session.expiresAt = Date.now() + this.qrTtl;
    session.timer = setTimeout(() => {
      if (session.phase === 'waiting') void this.expire(session);
    }, this.qrTtl);

    void this.awaitLogin(session);

    return { qrcode: inst.qrcode, signin_id: id, client: resolved.name };
  }

  private async awaitLogin(session: Session): Promise<void> {
    let qq: string | null = null;
    try {
      qq = (await session.instance?.waitForLogin(this.qrTtl)) ?? null;
    } catch (e) {
      if (session.phase === 'waiting') {
        session.phase = 'error';
        session.detail = String(e);
        session.settledAt = Date.now();
        await this.teardown(session);
      }
      return;
    }

    if (session.phase !== 'waiting') return; // 已被 kill 或 timeout，别覆盖
    if (!qq) {
      await this.expire(session);
      return;
    }
    await this.finishOk(session, qq);
  }

  private async expire(session: Session): Promise<void> {
    if (session.phase !== 'waiting') return;
    session.phase = 'timeout';
    session.settledAt = Date.now();
    await this.teardown(session);
    log(`[signin:${session.dirKey}] 二维码超时`);
  }

  /** 结束一次扫码：停实例、删半成品目录、清计时器 */
  private async teardown(session: Session): Promise<void> {
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = undefined;
    }
    try {
      await session.instance?.kill();
    } catch {
      /* 已经死了就算了 */
    }
    removeAccountDir(this.accountsRoot, session.dirKey);
  }

  private async finishOk(session: Session, qqNumber: string): Promise<void> {
    // duplicate 的分界是「这个号此刻有没有活实例」，不是「目录存不存在」
    if (this.hooks.isLive(qqNumber)) {
      session.phase = 'duplicate';
      session.qqNumber = qqNumber;
      session.settledAt = Date.now();
      await this.teardown(session);
      log(`[signin:${session.dirKey}] ${qqNumber} 已有在线实例，拒绝重复登录`);
      return;
    }

    const previous = getAccount(this.db, qqNumber);
    const paths = accountPaths(this.accountsRoot, session.dirKey);

    writeAccountMeta(paths, {
      qqNumber,
      alias: previous?.alias ?? '',
      port: session.port,
      wsToken: session.wsToken,
      driver: session.driver,
      state: 'ready',
      createdAt: previous?.created_at ?? Date.now(),
      defaultPermission: previous?.default_permission ?? session.keyPermission,
    });

    insertAccount(this.db, {
      number: qqNumber,
      driver: session.driver,
      alias: previous?.alias ?? '',
      state: 'offline',
      default_permission: previous?.default_permission ?? session.keyPermission,
      port: session.port,
      dir_key: session.dirKey,
      created_at: previous?.created_at ?? Date.now(),
    });

    // 只有新账号才播种权限；老账号重登不能把已有权限冲掉
    if (!previous) {
      seedPermission(this.db, qqNumber, session.keyPermission);
      log(`[signin:${session.dirKey}] 新账号 ${qqNumber}，会话权限播种为 ${session.keyPermission}`);
    } else if (previous.dir_key && previous.dir_key !== session.dirKey) {
      // 重登换了新目录，旧目录的实例必然已不在线，可以安全删掉
      removeAccountDir(this.accountsRoot, previous.dir_key);
    }

    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = undefined;
    }

    // NapCat 登录后会自己把 onebot11.json 复制成 onebot11_<qq>.json，不用重启
    session.phase = 'ok';
    session.qqNumber = qqNumber;
    session.settledAt = Date.now();

    this.hooks.onAccountReady(qqNumber, session.port, session.wsToken, session.driver);
    log(`[signin:${session.driver}:${session.dirKey}] 登录成功 ${qqNumber}，端口 ${session.port}`);
  }

  poll(signinId: string): { state: SigninStateName; qq_number?: string; detail?: string; qrcode?: string | null } {
    const s = this.sessions.get(signinId);
    if (!s) throw new ApiError('NO_SUCH_SIGNIN', `signin ${signinId} not found`);
    if (s.phase === 'starting') {
      // 还没拿到二维码，等价于还在等
      return { state: 'waiting' };
    }
    if (s.phase === 'waiting') {
      // 二维码会过期，每次轮询都取磁盘上最新那张
      return { state: 'waiting', qrcode: s.instance ? s.instance.currentQr() : null };
    }
    const out: { state: SigninStateName; qq_number?: string; detail?: string; qrcode?: string | null } = {
      state: s.phase,
    };
    if (s.qqNumber) out.qq_number = s.qqNumber;
    if (s.detail) out.detail = s.detail;
    return out;
  }

  kill(signinId: string): boolean {
    const s = this.sessions.get(signinId);
    if (!s) throw new ApiError('NO_SUCH_SIGNIN', `signin ${signinId} not found`);
    if (s.phase !== 'waiting') return false;

    s.phase = 'killed';
    s.settledAt = Date.now();
    void this.teardown(s);
    log(`[signin:${s.dirKey}] 被终端取消`);
    return true;
  }

  private pruneSettled(): void {
    const now = Date.now();
    for (const [id, s] of this.sessions) {
      if (s.settledAt && now - s.settledAt > KEEP_SETTLED_MS) {
        this.sessions.delete(id);
      }
    }
  }
}
