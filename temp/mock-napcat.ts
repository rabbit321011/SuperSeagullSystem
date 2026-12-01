/**
 * 假 NapCat：一个不装 QQ 也能跑的 OneBot v11 服务端。
 * 只实现数据层用到的几个 action，够验通双 WS、echo 配对、事件落库、发送。
 *
 * 直接运行：pnpm -s exec tsx temp/mock-napcat.ts [port]
 */
import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';

export interface MockFriend {
  user_id: number;
  nickname: string;
  remark?: string;
}

export interface MockGroup {
  group_id: number;
  group_name: string;
}

export interface MockOpts {
  port: number;
  selfId: number;
  /** 未登录时 get_login_info 返回 failed，用来模拟「已经启起来但还没扫码」 */
  loggedIn?: boolean;
  friends?: MockFriend[];
  groups?: MockGroup[];
  token?: string;
}

interface ApiCall {
  action: string;
  params: Record<string, unknown>;
  echo: string;
}

export class MockNapcat {
  private server: http.Server;
  private wss: WebSocketServer;
  private apiClients = new Set<WebSocket>();
  private evClients = new Set<WebSocket>();
  private msgSeq = 1000;

  /** 实际绑定的端口（构造时传 0 就由系统分配） */
  port: number;

  /** 收到的所有指令，测试里直接断言 */
  readonly calls: ApiCall[] = [];

  constructor(private readonly opt: MockOpts) {
    this.port = opt.port;
    this.server = http.createServer();
    this.wss = new WebSocketServer({ noServer: true });
  }

  get url(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  start(): Promise<void> {
    this.server.on('upgrade', (req, socket, head) => {
      const path = (req.url ?? '').split('?')[0] ?? '';
      if (path !== '/' && path !== '/api' && path !== '/event') {
        socket.destroy();
        return;
      }
      if (this.opt.token) {
        const auth = req.headers['authorization'];
        if (auth !== `Bearer ${this.opt.token}`) {
          socket.destroy();
          return;
        }
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        // 单连接模式下同一条 ws 既发指令也收事件
        this.apiClients.add(ws);
        this.evClients.add(ws);
        ws.on('message', (raw) => this.onApi(raw.toString(), ws));
        ws.on('close', () => {
          this.apiClients.delete(ws);
          this.evClients.delete(ws);
        });
      });
    });

    return new Promise((resolve) => {
      this.server.listen(this.opt.port, '127.0.0.1', () => {
        const addr = this.server.address();
        if (addr && typeof addr === 'object') this.port = addr.port;
        resolve();
      });
    });
  }

  stop(): Promise<void> {
    for (const ws of [...this.apiClients, ...this.evClients]) ws.close();
    this.wss.close();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private reply(ws: WebSocket, payload: unknown): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  }

  private onApi(raw: string, ws: WebSocket): void {
    let req: ApiCall;
    try {
      req = JSON.parse(raw) as ApiCall;
    } catch {
      return;
    }
    this.calls.push(req);

    const ok = (data: unknown) =>
      this.reply(ws, { status: 'ok', retcode: 0, data, echo: req.echo });
    const bad = (retcode: number, msg: string) =>
      this.reply(ws, { status: 'failed', retcode, msg, wording: msg, echo: req.echo });

    switch (req.action) {
      case 'get_login_info':
        if (this.opt.loggedIn === false) {
          bad(1403, 'not logged in');
          return;
        }
        ok({ user_id: this.opt.selfId, nickname: `测试${this.opt.selfId}` });
        return;
      case 'get_friend_list':
        ok(this.opt.friends ?? []);
        return;
      case 'get_group_list':
        ok(this.opt.groups ?? []);
        return;
      case 'send_msg':
        ok({ message_id: ++this.msgSeq });
        return;
      default:
        bad(1404, `mock does not implement ${req.action}`);
    }
  }

  /** 推一条事件给所有 /event 连接 */
  pushEvent(ev: Record<string, unknown>): void {
    const payload = JSON.stringify({ time: Math.floor(Date.now() / 1000), self_id: this.opt.selfId, ...ev });
    for (const ws of this.evClients) {
      if (ws.readyState === WebSocket.OPEN) ws.send(payload);
    }
  }

  /** 模拟别人发来一条私聊 */
  pushPrivate(userId: number, nickname: string, text: string): void {
    this.pushEvent({
      post_type: 'message',
      message_type: 'private',
      sub_type: 'friend',
      message_id: ++this.msgSeq,
      user_id: userId,
      target_id: this.opt.selfId,
      message: [{ type: 'text', data: { text } }],
      raw_message: text,
      font: 0,
      sender: { user_id: userId, nickname },
    });
  }

  /** 模拟自己发出一条私聊（reportSelfMessage 打开后的 message_sent） */
  pushPrivateSent(userId: number, text: string): void {
    this.pushEvent({
      post_type: 'message_sent',
      message_type: 'private',
      sub_type: 'friend',
      message_id: ++this.msgSeq,
      user_id: userId,
      target_id: userId,
      message: [{ type: 'text', data: { text } }],
      raw_message: text,
      font: 0,
      sender: { user_id: this.opt.selfId, nickname: '我' },
    });
  }

  /** 模拟群消息 */
  pushGroup(groupId: number, userId: number, name: string, text: string): void {
    this.pushEvent({
      post_type: 'message',
      message_type: 'group',
      sub_type: 'normal',
      message_id: ++this.msgSeq,
      group_id: groupId,
      user_id: userId,
      message: [{ type: 'text', data: { text } }],
      raw_message: text,
      font: 0,
      sender: { user_id: userId, nickname: name, card: name, role: 'member' },
    });
  }

  pushHeartbeat(online: boolean): void {
    this.pushEvent({
      post_type: 'meta_event',
      meta_event_type: 'heartbeat',
      status: { online, good: online },
      interval: 30000,
    });
  }
}

// 直接运行时起一个常驻假服务，方便手动 curl 调试
if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  const port = Number(process.argv[2] ?? 3001);
  const mock = new MockNapcat({
    port,
    selfId: 10001,
    loggedIn: true,
    friends: [{ user_id: 111, nickname: '张三' }],
    groups: [{ group_id: 222, group_name: '摸鱼群' }],
  });
  await mock.start();
  console.log(`mock napcat listening on ${mock.url}  (/api and /event)`);

  // 每 5 秒模拟来一条消息
  let n = 0;
  setInterval(() => {
    mock.pushPrivate(111, '张三', `自动消息 ${++n}`);
  }, 5000);
}
