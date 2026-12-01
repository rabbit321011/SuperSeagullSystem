/**
 * 兼容层框架 + LLbot + list_enable_client + signin(client) 测试
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { runRpc } from '../src/api/index.js';
import type { Ctx } from '../src/api/types.js';
import type { Config } from '../src/config.js';
import { CompatRegistry } from '../src/compat/registry.js';
import { openDb } from '../src/db/index.js';
import { getAccount, insertAccount } from '../src/db/account.js';
import { listConvs, upsertConv } from '../src/db/conv.js';
import { queryMsgs } from '../src/db/msg.js';
import { ingestEvent } from '../src/napcat/ingest.js';
import type { MediaJobMeta } from '../src/mediaQueue.js';
import { SigninManagerImpl } from '../src/signin/state.js';
import type { ProvisionedInstance } from '../src/signin/types.js';
import type { CompatClientModule } from '../QQ_bot/CompatibilityLayer/_types.js';
import {
  allocateNeronetPorts,
  discoverNeronetEndpoints,
  ensureNeronetActions,
  ensureNeronetRuntime,
  writeNeronetDeploymentProfile,
} from '../QQ_bot/CompatibilityLayer/NeroNet.js';
import * as YogurtMod from '../QQ_bot/CompatibilityLayer/Yogurt.js';
import {
  buildMilkyOutgoingSegment,
  buildYogurtConfig,
  convertMilkySegments,
} from '../QQ_bot/CompatibilityLayer/Yogurt.js';
import {
  buildDockerRunArgs,
  containerNameOf,
} from '../QQ_bot/CompatibilityLayer/NeroNetDocker.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (e) {
    console.error(`  FAIL  ${name}`);
    console.error(e);
    process.exitCode = 1;
  }
}

const cfg: Config = {
  port: 0,
  napcat: { shellPath: '', qqPath: '', portBase: 4100, heartInterval: 30000, qrTimeoutMs: 5000 },
  neronet: { autoStart: false },
  keys: [{ id: 'dev', secret: 's', permission: 10 }],
  acl: [{ key: 'dev', account: '*', conv: '*', permission: 10 }],
};

async function main(): Promise<void> {
  console.log('=== compat tests ===');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sss-compat-'));
  const db = openDb(':memory:');

  await test('CompatRegistry 扫描 QQ_bot/CompatibilityLayer：跳过 getEnable() === false 的模块', async () => {
    const reg = new CompatRegistry(db);
    await reg.loadAndInit(path.resolve('QQ_bot', 'CompatibilityLayer'), {
      cfg,
      db,
      accountsRoot: path.join(tmp, 'accounts'),
      clientsRoot: path.resolve('QQ_bot', 'Client'),
    });
    const list = reg.listEnabled();
    assert.ok(list.some((c) => c.name === 'neronet'), 'neronet 应当默认启用');
    assert.ok(!list.some((c) => c.name === 'neronet-docker'), 'neronet-docker 应当默认禁用');
    assert.ok(!list.some((c) => c.name === 'yogurt'), 'yogurt 应当默认禁用');
    assert.ok(!list.some((c) => c.name === 'napcat'), 'napcat 应当默认禁用');
    assert.equal(containerNameOf('acc-5322'), 'sss-neronet-acc-5322');
    const dargs = buildDockerRunArgs({ dirKey: 'acc-5322', port: 5322 });
    assert.ok(dargs.includes('127.0.0.1:5322:3001'));
    assert.ok(dargs.includes('127.0.0.1:6322:5099'));
    assert.ok(dargs.includes('127.0.0.1:7322:5900'));
    reg.shutdownAll();
  });

  await test('Yogurt (Milky 1.3) 端到端集成：登录同步 + 接收事件 + 发送私聊/群聊 + 离线事件', async () => {
    const yc = buildYogurtConfig({
      port: 5322,
      accessToken: 'm-tok',
      signApiUrl: 'https://sign.lagrangecore.org',
      signToken: 'uuid-123',
    });
    assert.equal(yc.configVersion, 3);
    assert.equal(yc.milky.http.port, 5322);
    assert.equal(yc.protocol.pcLagrangeSignToken, 'uuid-123');
    assert.deepEqual(buildMilkyOutgoingSegment('text', 'hello'), { type: 'text', data: { text: 'hello' } });
    assert.equal(convertMilkySegments([{ type: 'mention', data: { user_id: 12345 } }]).text, '@12345 ');

    // 起一个真 HTTP + WS Mock Milky 服务器
    const apiCalls: { action: string; body: Record<string, unknown>; auth?: string }[] = [];
    let eventClient: WsSocket | null = null;

    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const action = (req.url ?? '').replace(/^\/api\//, '');
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
        apiCalls.push({ action, body, auth: req.headers.authorization });

        let data: unknown = {};
        if (action === 'get_login_info') data = { uin: 555666, nickname: 'YogurtBot' };
        else if (action === 'get_friend_list') data = { friends: [{ user_id: 1001, nickname: 'Alice', remark: '好友A' }] };
        else if (action === 'get_group_list') data = { groups: [{ group_id: 2002, group_name: '测试群' }] };
        else if (action === 'send_private_message' || action === 'send_group_message') data = { message_seq: 99, time: 1700000000 };

        const out = JSON.stringify({ status: 'ok', retcode: 0, data });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(out);
      });
    });

    const wss = new WebSocketServer({ noServer: true });
    srv.on('upgrade', (req, sock, head) => {
      if ((req.url ?? '').startsWith('/event')) {
        wss.handleUpgrade(req, sock, head, (ws) => {
          eventClient = ws;
        });
      } else {
        sock.destroy();
      }
    });

    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;

    const dbMilky = openDb(':memory:');
    const cfgMilky: Config = {
      ...cfg,
      yogurt: {
        external: [{ account: '555666', port, token: 'milky-secret' }],
      },
    };

    const reg = new CompatRegistry(dbMilky);
    reg.register(YogurtMod as unknown as CompatClientModule);
    await YogurtMod.init({
      cfg: cfgMilky,
      db: dbMilky,
      accountsRoot: path.join(tmp, 'milky-acc'),
      clientsRoot: path.resolve('QQ_bot', 'Client'),
    });

    // 等 WS 连上并完成 get_login_info + 联系人同步
    for (let i = 0; i < 30; i++) {
      if (getAccount(dbMilky, '555666')?.state === 'online' && listConvs(dbMilky, '555666').length === 2) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(getAccount(dbMilky, '555666')?.state, 'online');
    assert.equal(getAccount(dbMilky, '555666')?.alias, 'YogurtBot');
    assert.equal(listConvs(dbMilky, '555666').length, 2);

    // 推送一条 Milky message_receive 事件
    assert.ok(eventClient, 'Milky WS /event 应当已连接');
    (eventClient as WsSocket).send(
      JSON.stringify({
        event_type: 'message_receive',
        time: 1700000001,
        self_id: 555666,
        data: {
          message_scene: 'group',
          peer_id: 2002,
          message_seq: 1,
          sender_id: 1001,
          time: 1700000001,
          segments: [{ type: 'text', data: { text: '你好 Milky' } }],
          group: { group_id: 2002, group_name: '测试群' },
          group_member: { user_id: 1001, card: '群友A' },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 80));
    const msgs = queryMsgs(dbMilky, '555666', '2002', null, null);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]?.text, '你好 Milky');
    assert.equal(msgs[0]?.from_name, '群友A');

    // 通过统一 Sender 发私聊和群聊
    const sPriv = await reg.sendMessage('555666', '1001', 'contact', 'text', '私聊测试');
    const sGrp = await reg.sendMessage('555666', '2002', 'group', 'text', '群聊测试');
    assert.equal(sPriv, 'sent');
    assert.equal(sGrp, 'sent');
    assert.ok(apiCalls.some((c) => c.action === 'send_private_message' && c.auth === 'Bearer milky-secret'));
    assert.ok(apiCalls.some((c) => c.action === 'send_group_message' && c.body.group_id === 2002));

    // 推送 bot_offline
    (eventClient as WsSocket).send(
      JSON.stringify({ event_type: 'bot_offline', time: 1700000002, self_id: 555666, data: { reason: 'kicked' } }),
    );
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(getAccount(dbMilky, '555666')?.state, 'offline');

    reg.shutdownAll();
    wss.close();
    srv.close();
    dbMilky.close();
  });

  await test('NeroNet 自动发现 onebot_<qq>.json 与写入 neronet-actions.json', () => {
    const fakeHome = path.join(tmp, 'neronet-home');
    const cfgDir = path.join(fakeHome, 'config');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, 'onebot_100000001.json'),
      JSON.stringify({
        networks: {
          wsServers: [
            {
              name: 'ws-default',
              host: '127.0.0.1',
              port: 3001,
              path: '/',
              role: 'Universal',
              accessToken: 'nero-tok',
              messageFormat: 'array',
              reportSelfMessage: true,
            },
          ],
        },
      }),
    );

    const changed = ensureNeronetActions(fakeHome);
    assert.equal(changed, true);
    const actions = JSON.parse(fs.readFileSync(path.join(cfgDir, 'neronet-actions.json'), 'utf8')) as {
      profiles: string[];
      extraActions: string[];
    };
    assert.ok(actions.profiles.includes('qqbridge'));
    assert.ok(actions.extraActions.includes('send_msg'));
    assert.ok(actions.extraActions.includes('get_friend_list'));

    const eps = discoverNeronetEndpoints(fakeHome);
    assert.equal(eps.length, 1);
    assert.equal(eps[0]?.account, '100000001');
    assert.equal(eps[0]?.url, 'ws://127.0.0.1:3001/');
    assert.equal(eps[0]?.token, 'nero-tok');
    assert.equal(eps[0]?.reportSelfMessage, true);

    // 多实例端口分配与部署配置
    const p0 = allocateNeronetPorts(5322, 0);
    const p1 = allocateNeronetPorts(5322, 1);
    assert.deepEqual(p0, { wsPort: 5322, webuiPort: 6322, httpPort: 7322, healthPort: 8322 });
    assert.deepEqual(p1, { wsPort: 5323, webuiPort: 6323, httpPort: 7323, healthPort: 8323 });

    ensureNeronetRuntime(fakeHome, 6322);
    const rt = JSON.parse(fs.readFileSync(path.join(cfgDir, 'runtime.json'), 'utf8')) as { webuiPort: number };
    assert.equal(rt.webuiPort, 6322);

    const prof = writeNeronetDeploymentProfile(path.join(tmp, 'dep.json'), {
      qqExecutable: 'D:\\NOTBELIEVE\\QQ\\QQ.exe',
      installRoot: path.join(tmp, 'clients'),
      homeRoot: path.join(tmp, 'homes'),
    });
    const dep = JSON.parse(fs.readFileSync(prof, 'utf8')) as { mode: string; schema: number };
    assert.equal(dep.schema, 1);
    assert.equal(dep.mode, 'portable');
  });

  await test('list_enable_client 与 signin(client=auto/指定/不存在) 接口', async () => {
    const sentTo: string[] = [];
    const readyLog: string[] = [];

    const makeMockDriver = (drvName: string, qqOut: string): CompatClientModule => ({
      getEnable: () => true,
      name: drvName,
      label: `Mock ${drvName}`,
      supportsSignin: true,
      init() {},
      shutdown() {},
      async sendMessage(account) {
        sentTo.push(`${drvName}:${account}`);
        return 'sent';
      },
      async getContacts() {
        return [];
      },
      async getLoginInfo() {
        return null;
      },
      async getImage() {
        return null;
      },
      async setAvatar() {
        return true;
      },
      isLive() {
        return false;
      },
      async launchSignin(): Promise<ProvisionedInstance> {
        return {
          qrcode: `data:image/png;base64,QR_${drvName}`,
          alive: () => true,
          currentQr: () => `data:image/png;base64,QR_${drvName}`,
          async waitForLogin() {
            await new Promise((r) => setTimeout(r, 30));
            return qqOut;
          },
          async kill() {},
        };
      },
      onAccountReady(qq) {
        readyLog.push(`${drvName}:${qq}`);
      },
    });

    const reg = new CompatRegistry(db);
    reg.register(makeMockDriver('alpha', '111111'));
    reg.register(makeMockDriver('beta', '222222'));

    const signin = new SigninManagerImpl(
      cfg,
      db,
      path.join(tmp, 'acc2'),
      {
        async launch() {
          throw new Error('should not use fallback');
        },
      },
      {
        isLive: (q) => reg.isLive(q),
        onAccountReady: (q, p, t, drv) => reg.get(drv ?? '')?.onAccountReady?.(q, p, t),
        resolveClient: (c) => {
          const mod = reg.resolveForSignin(c);
          return { name: mod.name, provisioner: { launch: (req) => mod.launchSignin!(req) } };
        },
      },
    );

    const ctx: Ctx = { cfg, db, sender: reg, signin, clients: reg };

    // 1) list_enable_client
    const rList = await runRpc(ctx, { key: 'dev:s', f: 'list_enable_client', p: {} });
    assert.equal(rList.ok, true);
    assert.deepEqual(
      (rList.data as { name: string }[]).map((x) => x.name),
      ['alpha', 'beta'],
    );

    // 2) signin default auto -> alpha
    const rAuto = await runRpc(ctx, { key: 'dev:s', f: 'signin', p: {} });
    assert.equal(rAuto.ok, true);
    const dAuto = rAuto.data as { QRcode: string; signin_id: string; client: string };
    assert.equal(dAuto.client, 'alpha');
    assert.equal(dAuto.QRcode, 'data:image/png;base64,QR_alpha');

    // 3) signin explicit beta -> beta
    const rBeta = await runRpc(ctx, { key: 'dev:s', f: 'signin', p: { client: 'beta' } });
    assert.equal(rBeta.ok, true);
    const dBeta = rBeta.data as { client: string; signin_id: string };
    assert.equal(dBeta.client, 'beta');

    // 4) signin disabled/unknown -> CLIENT_NOT_ENABLED
    const rBad = await runRpc(ctx, { key: 'dev:s', f: 'signin', p: { client: 'napcat' } });
    assert.equal(rBad.ok, false);
    assert.equal(rBad.error.code, 'CLIENT_NOT_ENABLED');

    // 等待两次登录完成，验证多客户端内部路由
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(getAccount(db, '111111')?.driver, 'alpha');
    assert.equal(getAccount(db, '222222')?.driver, 'beta');
    assert.ok(readyLog.includes('alpha:111111'));
    assert.ok(readyLog.includes('beta:222222'));

    upsertConv(db, { account: '111111', number: '9001', type: 'contact', name: 'A', permission: 0 });
    upsertConv(db, { account: '222222', number: '9002', type: 'contact', name: 'B', permission: 0 });

    const s1 = await runRpc(ctx, {
      key: 'dev:s',
      f: 'send',
      p: { account: '111111', conversation_number: '9001', current_type: 'text', current: 'hi' },
    });
    const s2 = await runRpc(ctx, {
      key: 'dev:s',
      f: 'send',
      p: { account: '222222', conversation_number: '9002', current_type: 'text', current: 'hi' },
    });
    assert.equal(s1.ok, true);
    assert.equal(s2.ok, true);
    assert.deepEqual(sentTo, ['alpha:111111', 'beta:222222']);
  });

  await test('数据库老账号默认归属 napcat，list_account 保持原格式', async () => {
    insertAccount(db, { number: '888888', alias: 'Legacy' });
    assert.equal(getAccount(db, '888888')?.driver, 'napcat');
    const reg = new CompatRegistry(db);
    const ctx: Ctx = {
      cfg,
      db,
      sender: reg,
      signin: {
        async start() {
          return { qrcode: '', signin_id: '' };
        },
        poll() {
          return { state: 'waiting' };
        },
        kill() {
          return false;
        },
      },
      clients: reg,
    };
    const r = await runRpc(ctx, { key: 'dev:s', f: 'list_account', p: {} });
    assert.equal(r.ok, true);
    const hit = (r.data as { number: string; alias: string; state: string; kind: string }[]).find(
      (a) => a.number === '888888',
    );
    assert.deepEqual(hit, { number: '888888', alias: 'Legacy', state: 'offline', kind: 'qq' });
  });

  await test('delete_account 停止实例、清理目录与数据库记录', async () => {
    const stopped: string[] = [];
    const accountsRoot = path.join(tmp, 'del-accounts');
    const accDir = path.join(accountsRoot, 'acc-4199');
    fs.mkdirSync(accDir, { recursive: true });
    fs.writeFileSync(path.join(accDir, 'account.json'), '{}');

    insertAccount(db, {
      number: '777777',
      driver: 'gamma',
      alias: 'ToDelete',
      port: 4199,
      dir_key: 'acc-4199',
    });
    upsertConv(db, { account: '777777', number: '9090', type: 'contact', name: 'Peer', permission: 0 });

    const reg = new CompatRegistry(db);
    reg.register({
      getEnable: () => true,
      name: 'gamma',
      label: 'Gamma',
      supportsSignin: false,
      init() {},
      shutdown() {},
      async stopAccount(a) {
        stopped.push(a);
      },
      async sendMessage() {
        return 'failed';
      },
      async getContacts() {
        return [];
      },
      async getLoginInfo() {
        return null;
      },
      async getImage() {
        return null;
      },
      async setAvatar() {
        return false;
      },
      isLive() {
        return false;
      },
    });

    const ctx: Ctx = {
      cfg,
      db,
      sender: reg,
      signin: {
        async start() {
          return { qrcode: '', signin_id: '' };
        },
        poll() {
          return { state: 'waiting' };
        },
        kill() {
          return false;
        },
      },
      clients: reg,
      accountsRoot,
    };

    const res = await runRpc(ctx, { key: 'dev:s', f: 'delete_account', p: { account: '777777' } });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data, { ok: true, account: '777777', dir_removed: true });
    assert.deepEqual(stopped, ['777777']);
    assert.equal(getAccount(db, '777777'), undefined);
    assert.equal(fs.existsSync(accDir), false);

    // 重复删除报 NO_SUCH_ACCOUNT
    const res2 = await runRpc(ctx, { key: 'dev:s', f: 'delete_account', p: { account: '777777' } });
    assert.equal(res2.ok, false);
    assert.equal(res2.error.code, 'NO_SUCH_ACCOUNT');
  });

  await test('好友/加群审批全流程（事件入库 + list_request + handle_request）', async () => {
    const handledCalls: { account: string; flag: string; type: string; approve: boolean; reason?: string }[] = [];
    insertAccount(db, { number: '666001', driver: 'reqdrv', alias: 'ReqBot', state: 'online' });

    const reg = new CompatRegistry(db);
    reg.register({
      getEnable: () => true,
      name: 'reqdrv',
      label: 'ReqDrv',
      supportsSignin: false,
      init() {},
      shutdown() {},
      async sendMessage() {
        return 'sent';
      },
      async getContacts() {
        return [];
      },
      async getLoginInfo() {
        return null;
      },
      async getImage() {
        return null;
      },
      async setAvatar() {
        return false;
      },
      async handleRequest(account, req) {
        handledCalls.push({
          account,
          flag: req.flag,
          type: req.request_type,
          approve: req.approve,
          reason: req.reason,
        });
        return { ok: true };
      },
      isLive() {
        return true;
      },
    });

    const ctx: Ctx = {
      cfg,
      db,
      sender: reg,
      signin: {
        async start() {
          return { qrcode: '', signin_id: '' };
        },
        poll() {
          return { state: 'waiting' };
        },
        kill() {
          return false;
        },
      },
      clients: reg,
    };

    // 模拟收到好友申请 + 加群申请
    ingestEvent(
      db,
      { account: '666001', selfId: 666001, defaultPermission: 0 },
      {
        post_type: 'request',
        time: 1700000001,
        self_id: 666001,
        request_type: 'friend',
        user_id: 90001,
        comment: '你好，交个朋友',
        flag: 'flag-friend-1',
      },
    );
    ingestEvent(
      db,
      { account: '666001', selfId: 666001, defaultPermission: 0 },
      {
        post_type: 'request',
        time: 1700000002,
        self_id: 666001,
        request_type: 'group',
        sub_type: 'add',
        group_id: 80001,
        user_id: 90002,
        comment: '申请入群',
        flag: 'flag-group-1',
      },
    );

    const listed = await runRpc(ctx, { key: 'dev:s', f: 'list_request', p: { account: '666001' } });
    assert.equal(listed.ok, true);
    const items = listed.data as { id: number; flag: string; request_type: string; state: string }[];
    assert.equal(items.length, 2);

    const friendReq = items.find((i) => i.flag === 'flag-friend-1')!;
    const groupReq = items.find((i) => i.flag === 'flag-group-1')!;

    // 同意好友申请
    const rApprove = await runRpc(ctx, {
      key: 'dev:s',
      f: 'handle_request',
      p: { id: friendReq.id, approve: true },
    });
    assert.equal(rApprove.ok, true);
    assert.equal((rApprove.data as { state: string }).state, 'approved');

    // 拒绝加群申请
    const rReject = await runRpc(ctx, {
      key: 'dev:s',
      f: 'handle_request',
      p: { id: groupReq.id, approve: false, reason: '人数已满' },
    });
    assert.equal(rReject.ok, true);
    assert.equal((rReject.data as { state: string }).state, 'rejected');

    // 重复处理返回 ALREADY_HANDLED
    const rDup = await runRpc(ctx, {
      key: 'dev:s',
      f: 'handle_request',
      p: { id: friendReq.id, approve: true },
    });
    assert.equal(rDup.ok, false);
    assert.equal(rDup.error.code, 'ALREADY_HANDLED');

    assert.deepEqual(handledCalls, [
      { account: '666001', flag: 'flag-friend-1', type: 'friend', approve: true, reason: undefined },
      { account: '666001', flag: 'flag-group-1', type: 'group', approve: false, reason: '人数已满' },
    ]);

    // pending 列表已清空，all 列表仍有 2 条
    const pendingAfter = await runRpc(ctx, { key: 'dev:s', f: 'list_request', p: { account: '666001' } });
    assert.equal(pendingAfter.ok, true);
    assert.equal((pendingAfter.data as unknown[]).length, 0);
    const allAfter = await runRpc(ctx, {
      key: 'dev:s',
      f: 'list_request',
      p: { account: '666001', state: 'all' },
    });
    assert.equal(allAfter.ok, true);
    assert.equal((allAfter.data as unknown[]).length, 2);
  });

  await test('收文件/语音按 segment 类型传参解析并落盘，且 NeroNet 动作包含文件与审批', async () => {
    const actionsHome = path.join(tmp, 'neronet-actions-check');
    ensureNeronetActions(actionsHome);
    const actionsDoc = JSON.parse(
      fs.readFileSync(path.join(actionsHome, 'config', 'neronet-actions.json'), 'utf8'),
    ) as { extraActions: string[] };
    for (const needed of [
      'upload_group_file',
      'upload_private_file',
      'get_record',
      'get_group_file_url',
      'get_private_file_url',
      'set_friend_add_request',
      'set_group_add_request',
    ]) {
      assert.ok(actionsDoc.extraActions.includes(needed), `missing action ${needed}`);
    }

    // 准备一个临时本地文件模拟解析器返回的缓存路径
    const samplePdf = path.join(tmp, 'report.pdf');
    fs.writeFileSync(samplePdf, Buffer.from('%PDF-1.4 test content'));
    const metas: MediaJobMeta[] = [];

    insertAccount(db, { number: '666002', driver: 'neronet', alias: 'FileBot', state: 'online' });
    ingestEvent(
      db,
      {
        account: '666002',
        selfId: 666002,
        defaultPermission: 0,
        resolveMedia: async (_file, meta) => {
          if (meta) metas.push(meta);
          return samplePdf;
        },
      },
      {
        post_type: 'message',
        time: 1700000010,
        self_id: 666002,
        message_type: 'group',
        sub_type: 'normal',
        message_id: 501,
        group_id: 80009,
        user_id: 90009,
        raw_message: '[CQ:file]',
        message: [
          { type: 'file', data: { file_id: 'fid-123', name: 'report.pdf', busid: 102 } },
          { type: 'record', data: { file: 'voice-001.silk' } },
        ],
      },
    );

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(metas.length, 2);
    assert.equal(metas[0]?.segType, 'file');
    assert.equal(metas[0]?.fileId, 'fid-123');
    assert.equal(metas[0]?.convType, 'group');
    assert.equal(metas[0]?.conv, '80009');
    assert.equal(metas[1]?.segType, 'record');

    const msgs = db
      .prepare('SELECT segments FROM msg WHERE account = ? AND conv = ?')
      .all('666002', '80009') as { segments: string }[];
    assert.equal(msgs.length, 1);
    const segs = JSON.parse(msgs[0]!.segments) as { type: string; data: { local?: string } }[];
    assert.ok(segs[0]?.data.local?.endsWith('.pdf'));
    assert.ok(segs[1]?.data.local);
  });

  await test('扩展 RPC：联系人/资料、互动、退群、群公告、QQ空间', async () => {
    const calls: { account: string; action: string; params: Record<string, unknown> }[] = [];
    insertAccount(db, { number: '666003', driver: 'extdrv', alias: 'ExtBot', state: 'online' });
    upsertConv(db, { account: '666003', number: '80088', type: 'group', name: 'TestGroup', permission: 0 });

    const reg = new CompatRegistry(db);
    reg.register({
      getEnable: () => true,
      name: 'extdrv',
      label: 'ExtDrv',
      supportsSignin: false,
      init() {},
      shutdown() {},
      async sendMessage() {
        return 'sent';
      },
      async getContacts() {
        return [];
      },
      async getLoginInfo() {
        return null;
      },
      async getImage() {
        return null;
      },
      async setAvatar() {
        return false;
      },
      async callAction(account, action, params = {}) {
        calls.push({ account, action, params });
        if (action === 'get_stranger_info') return { ok: true, retcode: 0, data: { user_id: params.user_id, nickname: '海鸥测试' } };
        if (action === 'send_qzone_msg') return { ok: true, retcode: 0, data: { tid: 'tid-001', time: 1700000100 } };
        return { ok: true, retcode: 0, data: { ok: true } };
      },
      isLive() {
        return true;
      },
    });

    const ctx: Ctx = {
      cfg,
      db,
      sender: reg,
      signin: {
        async start() { return { qrcode: '', signin_id: '' }; },
        poll() { return { state: 'waiting' }; },
        kill() { return false; },
      },
      clients: reg,
    };

    const rInfo = await runRpc(ctx, { key: 'dev:s', f: 'get_stranger_info', p: { account: '666003', user_id: 12345 } });
    assert.equal(rInfo.ok, true);
    assert.equal((rInfo.data as { nickname: string }).nickname, '海鸥测试');

    const rPoke = await runRpc(ctx, { key: 'dev:s', f: 'send_poke', p: { account: '666003', user_id: 12345, group_id: 80088 } });
    assert.equal(rPoke.ok, true);

    const rNotice = await runRpc(ctx, { key: 'dev:s', f: 'send_group_notice', p: { account: '666003', group_id: 80088, content: '公告' } });
    assert.equal(rNotice.ok, true);

    const rQzone = await runRpc(ctx, { key: 'dev:s', f: 'send_qzone_msg', p: { account: '666003', content: '发条说说', ugc_right: 1 } });
    assert.equal(rQzone.ok, true);
    assert.equal((rQzone.data as { tid: string }).tid, 'tid-001');

    const rLeave = await runRpc(ctx, { key: 'dev:s', f: 'set_group_leave', p: { account: '666003', group_id: 80088 } });
    assert.equal(rLeave.ok, true);
    // 退群后本地 conv 表同步清理
    assert.equal(listConvs(db, '666003').some((c) => c.number === '80088'), false);

    assert.deepEqual(
      calls.map((c) => c.action),
      ['get_stranger_info', 'send_poke', '_send_group_notice', 'send_qzone_msg', 'set_group_leave'],
    );
  });

  await test('message_id / segments(at+reply+video) / delete_msg / forward / sync_history / set_permission', async () => {
    const sentSegs: unknown[][] = [];
    const actions: { action: string; params: Record<string, unknown> }[] = [];
    insertAccount(db, { number: '666004', driver: 'advdrv', alias: 'AdvBot', state: 'online', default_permission: 2 });
    upsertConv(db, { account: '666004', number: '80099', type: 'group', name: 'AdvGroup', permission: 3 });

    const reg = new CompatRegistry(db);
    reg.register({
      getEnable: () => true,
      name: 'advdrv',
      label: 'AdvDrv',
      supportsSignin: false,
      init() {},
      shutdown() {},
      async sendMessage() { return 'sent'; },
      async sendSegments(_a, _c, _t, segs) {
        sentSegs.push(segs);
        return 'sent';
      },
      async getContacts() { return []; },
      async getLoginInfo() { return null; },
      async getImage() { return null; },
      async setAvatar() { return false; },
      async callAction(_a, action, params = {}) {
        actions.push({ action, params });
        if (action === 'get_forward_msg') {
          return { ok: true, retcode: 0, data: { messages: [{ sender: { nickname: 'Alice' }, message: [{ type: 'text', data: { text: '子消息' } }] }] } };
        }
        if (action === 'get_group_msg_history') {
          return {
            ok: true,
            retcode: 0,
            data: {
              messages: [
                {
                  message_id: 9001,
                  time: 1700000200,
                  user_id: 70001,
                  message: [
                    { type: 'reply', data: { id: '8888' } },
                    { type: 'at', data: { qq: '666004' } },
                    { type: 'text', data: { text: ' 历史消息' } },
                    { type: 'forward', data: { id: 'fwd-99' } },
                  ],
                },
              ],
            },
          };
        }
        return { ok: true, retcode: 0, data: { ok: true } };
      },
      isLive() { return true; },
    });

    const ctx: Ctx = {
      cfg,
      db,
      sender: reg,
      signin: {
        async start() { return { qrcode: '', signin_id: '' }; },
        poll() { return { state: 'waiting' }; },
        kill() { return false; },
      },
      clients: reg,
    };

    // 1) segments 发送（含 reply + at + text + video）
    const rSend = await runRpc(ctx, {
      key: 'dev:s',
      f: 'send',
      p: {
        account: '666004',
        conversation_number: '80099',
        segments: [
          { type: 'reply', id: '9001' },
          { type: 'at', qq: '70001' },
          { type: 'text', text: ' 收到' },
          { type: 'video', file: 'E:/demo.mp4' },
        ],
      },
    });
    assert.equal(rSend.ok, true);
    assert.equal(sentSegs.length, 1);
    assert.deepEqual(sentSegs[0], [
      { type: 'reply', data: { id: '9001' } },
      { type: 'at', data: { qq: '70001' } },
      { type: 'text', data: { text: ' 收到' } },
      { type: 'video', data: { file: 'file:///E:/demo.mp4' } },
    ]);

    // 2) sync_history 补拉并按 message_id 去重
    const rHist1 = await runRpc(ctx, {
      key: 'dev:s',
      f: 'sync_history',
      p: { account: '666004', conversation_number: '80099', count: 10 },
    });
    assert.equal(rHist1.ok, true);
    assert.equal((rHist1.data as { inserted: number }).inserted, 1);
    const rHist2 = await runRpc(ctx, {
      key: 'dev:s',
      f: 'sync_history',
      p: { account: '666004', conversation_number: '80099', count: 10 },
    });
    assert.equal(rHist2.ok, true);
    assert.equal((rHist2.data as { inserted: number }).inserted, 0);

    // 3) get() 返回乐观写入的 m:<id> 以及历史补拉的 9001（含 reply_to / mentions / forwards）
    const rGet = await runRpc(ctx, {
      key: 'dev:s',
      f: 'get',
      p: { account: '666004', conversation_number: '80099', date: null },
    });
    assert.equal(rGet.ok, true);
    const msgsList = (rGet.data as { messages: { message_id?: string; reply_to?: string; mentions?: string[]; forwards?: string[] }[] }).messages;
    assert.ok(msgsList[0]?.message_id?.startsWith('m:'));
    const msg9001 = msgsList.find((m) => m.message_id === '9001')!;
    assert.ok(msg9001);
    assert.equal(msg9001.reply_to, '8888');
    assert.deepEqual(msg9001.mentions, ['666004']);
    assert.deepEqual(msg9001.forwards, ['fwd-99']);

    // 4) get_forward_msg 首次现拉并缓存，第二次走本地缓存
    const rFwd1 = await runRpc(ctx, { key: 'dev:s', f: 'get_forward_msg', p: { account: '666004', forward_id: 'fwd-99' } });
    assert.equal(rFwd1.ok, true);
    assert.equal((rFwd1.data as { cached: boolean; messages: unknown[] }).cached, false);
    assert.equal((rFwd1.data as { messages: unknown[] }).messages.length, 1);
    const rFwd2 = await runRpc(ctx, { key: 'dev:s', f: 'get_forward_msg', p: { account: '666004', forward_id: 'fwd-99' } });
    assert.equal(rFwd2.ok, true);
    assert.equal((rFwd2.data as { cached: boolean }).cached, true);

    // 5) delete_msg 撤回并标记本地 recalled
    const rDel = await runRpc(ctx, { key: 'dev:s', f: 'delete_msg', p: { account: '666004', message_id: '9001' } });
    assert.equal(rDel.ok, true);
    const stateRow = db.prepare('SELECT state FROM msg WHERE account = ? AND message_id = ?').get('666004', '9001') as { state: string };
    assert.equal(stateRow.state, 'recalled');

    // 6) set_permission 权限阶梯（dev 权限 10，可改 3 -> 9，不能改到 10）
    const rPermTooHigh = await runRpc(ctx, {
      key: 'dev:s',
      f: 'set_permission',
      p: { account: '666004', conversation_number: '80099', permission: 10 },
    });
    assert.equal(rPermTooHigh.ok, false);
    assert.equal(rPermTooHigh.error.code, 'FORBIDDEN');

    const rPermOk = await runRpc(ctx, {
      key: 'dev:s',
      f: 'set_permission',
      p: { account: '666004', conversation_number: '80099', permission: 9 },
    });
    assert.equal(rPermOk.ok, true);
    assert.equal((rPermOk.data as { permission: number }).permission, 9);

    // 修改账号 default_permission（2 -> 8）
    const rAccPerm = await runRpc(ctx, {
      key: 'dev:s',
      f: 'set_permission',
      p: { account: '666004', permission: 8 },
    });
    assert.equal(rAccPerm.ok, true);
    assert.equal(getAccount(db, '666004')?.default_permission, 8);
  });

  await test('代理假 ID（m:<id>）乐观写入 + 回声原地回填不双写 + 懒解析撤回', async () => {
    const recalledIds: number[] = [];
    let historyReturnRealId = false;
    insertAccount(db, { number: '666005', driver: 'iddrv', alias: 'IdBot', state: 'online' });
    upsertConv(db, { account: '666005', number: '70055', type: 'contact', name: 'Peer', permission: 0 });

    const reg = new CompatRegistry(db);
    reg.register({
      getEnable: () => true,
      name: 'iddrv',
      label: 'IdDrv',
      supportsSignin: false,
      init() {},
      shutdown() {},
      async sendMessage() { return 'sent'; },
      async sendSegments() { return 'sent'; },
      async getContacts() { return []; },
      async getLoginInfo() { return null; },
      async getImage() { return null; },
      async setAvatar() { return false; },
      async callAction(_a, action, params = {}) {
        if (action === 'get_friend_msg_history') {
          if (!historyReturnRealId) return { ok: true, retcode: 0, data: { messages: [] } };
          return {
            ok: true,
            retcode: 0,
            data: {
              messages: [
                {
                  message_id: 555666,
                  time: Math.floor(Date.now() / 1000),
                  user_id: 666005,
                  message: [{ type: 'text', data: { text: '发给B的测试' } }],
                },
              ],
            },
          };
        }
        if (action === 'delete_msg') {
          recalledIds.push(Number(params.message_id));
          return { ok: true, retcode: 0, data: null };
        }
        return { ok: true, retcode: 0, data: null };
      },
      isLive() { return true; },
    });

    const ctx: Ctx = {
      cfg,
      db,
      sender: reg,
      signin: {
        async start() { return { qrcode: '', signin_id: '' }; },
        poll() { return { state: 'waiting' }; },
        kill() { return false; },
      },
      clients: reg,
    };

    // 1) A 发消息 -> 立刻返回假 ID m:<id>，且 B 立刻能在 get() 里看到
    const s = await runRpc(ctx, {
      key: 'dev:s',
      f: 'send',
      p: { account: '666005', conversation_number: '70055', segments: [{ type: 'text', text: '发给B的测试' }] },
    });
    assert.equal(s.ok, true);
    const fakeId = (s.data as { state: string; message_id: string }).message_id;
    assert.ok(fakeId.startsWith('m:'), `expected m:<id>, got ${fakeId}`);

    const g1 = await runRpc(ctx, { key: 'dev:s', f: 'get', p: { account: '666005', conversation_number: '70055', date: null } });
    assert.equal(g1.ok, true);
    assert.equal((g1.data as { messages: { message_id: string }[] }).messages.length, 1);
    assert.equal((g1.data as { messages: { message_id: string }[] }).messages[0]!.message_id, fakeId);

    // 2) 拿着尚无真 ID 的假 ID 调 delete_msg -> 主动拉历史回填真 ID 555666 并成功撤回（且不双写）
    historyReturnRealId = true;
    const rDel = await runRpc(ctx, { key: 'dev:s', f: 'delete_msg', p: { account: '666005', message_id: fakeId } });
    assert.equal(rDel.ok, true);
    assert.deepEqual(recalledIds, [555666]);

    // 再次到达相同 message_sent 回声也不会双写
    ingestEvent(
      db,
      { account: '666005', selfId: 666005, defaultPermission: 0 },
      {
        post_type: 'message_sent',
        time: Math.floor(Date.now() / 1000),
        self_id: 666005,
        message_type: 'private',
        sub_type: 'friend',
        message_id: 555666,
        user_id: 666005,
        target_id: 70055,
        raw_message: '发给B的测试',
        message: [{ type: 'text', data: { text: '发给B的测试' } }],
      },
    );
    const g2 = await runRpc(ctx, { key: 'dev:s', f: 'get', p: { account: '666005', conversation_number: '70055', date: null } });
    assert.equal(g2.ok, true);
    assert.equal((g2.data as { messages: unknown[] }).messages.length, 1);
  });

  await test('虚拟账号与本机 QQ 账号双向本地互通（不走外部 QQ 服务器）', async () => {
    let externalSent = 0;
    insertAccount(db, { number: 'v:helper', kind: 'virtual', driver: '', alias: '本地助手', state: 'online' });
    insertAccount(db, { number: '666006', kind: 'qq', driver: 'v2qdrv', alias: 'HostQQ', state: 'online' });

    const reg = new CompatRegistry(db);
    reg.register({
      getEnable: () => true,
      name: 'v2qdrv',
      label: 'V2Q',
      supportsSignin: false,
      init() {},
      shutdown() {},
      async sendMessage() { externalSent++; return 'sent'; },
      async sendSegments() { externalSent++; return 'sent'; },
      async getContacts() { return []; },
      async getLoginInfo() { return null; },
      async getImage() { return null; },
      async setAvatar() { return false; },
      isLive() { return true; },
    });

    const ctx: Ctx = {
      cfg,
      db,
      sender: reg,
      signin: {
        async start() { return { qrcode: '', signin_id: '' }; },
        poll() { return { state: 'waiting' }; },
        kill() { return false; },
      },
      clients: reg,
    };

    // 1) 虚拟账号 -> 本机 QQ 账号
    const s1 = await runRpc(ctx, {
      key: 'dev:s',
      f: 'send',
      p: { account: 'v:helper', conversation_number: '666006', segments: [{ type: 'text', text: '你好QQ' }] },
    });
    assert.equal(s1.ok, true);
    assert.ok((s1.data as { message_id: string }).message_id.startsWith('m:'));

    // 2) 本机 QQ 账号能从 list_conversation 和 get() 里看到 v:helper 发来的消息
    const convsQ = await runRpc(ctx, { key: 'dev:s', f: 'list_conversation', p: { account: '666006' } });
    assert.equal(convsQ.ok, true);
    assert.ok((convsQ.data as { number: string }[]).some((c) => c.number === 'v:helper'));

    const gQ = await runRpc(ctx, { key: 'dev:s', f: 'get', p: { account: '666006', conversation_number: 'v:helper', date: null } });
    assert.equal(gQ.ok, true);
    assert.equal((gQ.data as { messages: { dir: string; text: string }[] }).messages[0]?.dir, 'in');
    assert.equal((gQ.data as { messages: { dir: string; text: string }[] }).messages[0]?.text, '你好QQ');

    // 3) 本机 QQ 账号回复虚拟账号 -> 仍走本地互投，不触发外部 QQ 发送
    const s2 = await runRpc(ctx, {
      key: 'dev:s',
      f: 'send',
      p: { account: '666006', conversation_number: 'v:helper', current_type: 'text', current: '收到助手' },
    });
    assert.equal(s2.ok, true);
    assert.equal(externalSent, 0);

    const gV = await runRpc(ctx, { key: 'dev:s', f: 'get', p: { account: 'v:helper', conversation_number: '666006', date: null } });
    assert.equal(gV.ok, true);
    assert.equal((gV.data as { messages: unknown[] }).messages.length, 2);

    // 4) 虚拟账号不能给未入库的陌生 QQ 号发消息
    const sBad = await runRpc(ctx, {
      key: 'dev:s',
      f: 'send',
      p: { account: 'v:helper', conversation_number: '999999999', current_type: 'text', current: 'nope' },
    });
    assert.equal(sBad.ok, false);
    assert.equal(sBad.error.code, 'NO_SUCH_ACCOUNT');

    // 5) 虚拟账号与 QQ / 虚拟账号互加好友 + 审批建会话 + 虚拟号自身接口（查资料/戳一戳/自聊/撤回）+ platform_ts
    insertAccount(db, { number: 'v:selfbot', kind: 'virtual', driver: '', alias: '自我机器人', state: 'online' });
    const req1 = await runRpc(ctx, {
      key: 'dev:s',
      f: 'send_friend_request',
      p: { account: '666006', target_account: 'v:selfbot', comment: '加个虚拟好友' },
    });
    assert.equal(req1.ok, true);
    const reqId = (req1.data as { id: number }).id;

    // 虚拟账号审批同意好友申请 -> 双方自动建立好友会话
    const app1 = await runRpc(ctx, {
      key: 'dev:s',
      f: 'handle_request',
      p: { id: reqId, approve: true, remark: '我的QQ主机' },
    });
    assert.equal(app1.ok, true);
    const selfConvs = await runRpc(ctx, { key: 'dev:s', f: 'list_conversation', p: { account: 'v:selfbot' } });
    assert.equal(selfConvs.ok, true);
    assert.ok((selfConvs.data as { number: string; name: string }[]).some((c) => c.number === '666006' && c.name === '我的QQ主机'));

    // 虚拟号查资料、戳一戳、给自己发消息并撤回，且 get() 返回 platform_ts
    const infoV = await runRpc(ctx, { key: 'dev:s', f: 'get_stranger_info', p: { account: 'v:selfbot', user_id: '666006' } });
    assert.equal(infoV.ok, true);
    assert.equal((infoV.data as { nickname: string }).nickname, 'HostQQ');

    const pokeV = await runRpc(ctx, { key: 'dev:s', f: 'send_poke', p: { account: 'v:selfbot', user_id: '666006' } });
    assert.equal(pokeV.ok, true);

    const selfSend = await runRpc(ctx, {
      key: 'dev:s',
      f: 'send',
      p: { account: 'v:selfbot', conversation_number: 'v:selfbot', current_type: 'text', current: '备忘录' },
    });
    assert.equal(selfSend.ok, true);
    const selfMid = (selfSend.data as { message_id: string }).message_id;

    const gSelf = await runRpc(ctx, { key: 'dev:s', f: 'get', p: { account: 'v:selfbot', conversation_number: 'v:selfbot', date: null } });
    assert.equal(gSelf.ok, true);
    const selfMsgs = (gSelf.data as { messages: { date: number; platform_ts: number }[] }).messages;
    assert.equal(selfMsgs.length, 1);
    assert.ok(selfMsgs[0]!.platform_ts > 0);
    assert.ok(selfMsgs[0]!.date > 0);

    const delV = await runRpc(ctx, { key: 'dev:s', f: 'delete_msg', p: { account: 'v:selfbot', message_id: selfMid } });
    assert.equal(delV.ok, true);
  });

  await test('本地虚拟群全流程（建群/拉人/加群审批/群聊广播/群资料/群公告/退群）', async () => {
    insertAccount(db, { number: 'v:g1', kind: 'virtual', driver: '', alias: '群主V', state: 'online' });
    insertAccount(db, { number: 'v:g2', kind: 'virtual', driver: '', alias: '成员V', state: 'online' });
    insertAccount(db, { number: 'v:g3', kind: 'virtual', driver: '', alias: '申请V', state: 'online' });
    insertAccount(db, { number: '666007', kind: 'qq', driver: 'v2qdrv', alias: '本机QQ', state: 'online' });

    const reg = new CompatRegistry(db);
    const ctx: Ctx = {
      cfg,
      db,
      sender: reg,
      signin: {
        async start() { return { qrcode: '', signin_id: '' }; },
        poll() { return { state: 'waiting' }; },
        kill() { return false; },
      },
      clients: reg,
    };

    // 1) 建群（虚拟号 + 本机 QQ 号同群）
    const rCreate = await runRpc(ctx, {
      key: 'dev:s',
      f: 'create_virtual_group',
      p: { account: 'v:g1', name: 'room1', alias: '测试虚拟群', members: ['666007'] },
    });
    assert.equal(rCreate.ok, true);
    assert.equal((rCreate.data as { group_id: string }).group_id, 'vg:room1');

    // 2) 直接拉人 v:g2
    const rInv = await runRpc(ctx, {
      key: 'dev:s',
      f: 'invite_virtual_group',
      p: { account: 'v:g1', group_id: 'vg:room1', members: ['v:g2'] },
    });
    assert.equal(rInv.ok, true);
    assert.equal((rInv.data as { member_count: number }).member_count, 3);

    // 3) v:g3 申请加群 + 群主同意
    const rJoinReq = await runRpc(ctx, {
      key: 'dev:s',
      f: 'send_group_request',
      p: { account: 'v:g3', group_id: 'vg:room1', comment: '求进群' },
    });
    assert.equal(rJoinReq.ok, true);
    const rApprove = await runRpc(ctx, {
      key: 'dev:s',
      f: 'handle_request',
      p: { id: (rJoinReq.data as { id: number }).id, approve: true },
    });
    assert.equal(rApprove.ok, true);

    // 4) 群资料 & 成员列表（完全复用 QQ 群接口）
    const rInfo = await runRpc(ctx, { key: 'dev:s', f: 'get_group_info', p: { account: 'v:g1', group_id: 'vg:room1' } });
    assert.equal(rInfo.ok, true);
    assert.equal((rInfo.data as { member_count: number }).member_count, 4);

    const rMembers = await runRpc(ctx, { key: 'dev:s', f: 'get_group_member_list', p: { account: '666007', group_id: 'vg:room1' } });
    assert.equal(rMembers.ok, true);
    assert.equal((rMembers.data as unknown[]).length, 4);

    // 5) 群聊广播：v:g1 发消息，666007 和 v:g3 都能收到
    const rSend = await runRpc(ctx, {
      key: 'dev:s',
      f: 'send',
      p: { account: 'v:g1', conversation_number: 'vg:room1', segments: [{ type: 'at', qq: '666007' }, { type: 'text', text: ' 开会了' }] },
    });
    assert.equal(rSend.ok, true);

    const gQQ = await runRpc(ctx, { key: 'dev:s', f: 'get', p: { account: '666007', conversation_number: 'vg:room1', date: null } });
    assert.equal(gQQ.ok, true);
    const qqMsg = (gQQ.data as { messages: { dir: string; from: string; mentions?: string[] }[] }).messages[0]!;
    assert.equal(qqMsg.dir, 'in');
    assert.equal(qqMsg.from, 'v:g1');
    assert.deepEqual(qqMsg.mentions, ['666007']);

    // 6) 群公告发布、查看、删除
    const rPub = await runRpc(ctx, { key: 'dev:s', f: 'send_group_notice', p: { account: 'v:g1', group_id: 'vg:room1', content: '群规第一条', pinned: 1 } });
    assert.equal(rPub.ok, true);
    const nid = (rPub.data as { notice_id: string }).notice_id;
    const rNotices = await runRpc(ctx, { key: 'dev:s', f: 'get_group_notice', p: { account: 'v:g2', group_id: 'vg:room1' } });
    assert.equal(rNotices.ok, true);
    assert.equal((rNotices.data as unknown[]).length, 1);
    const rDelN = await runRpc(ctx, { key: 'dev:s', f: 'del_group_notice', p: { account: 'v:g1', group_id: 'vg:room1', notice_id: nid } });
    assert.equal(rDelN.ok, true);

    // 7) 退群
    const rLeave = await runRpc(ctx, { key: 'dev:s', f: 'set_group_leave', p: { account: 'v:g3', group_id: 'vg:room1' } });
    assert.equal(rLeave.ok, true);
    const rInfoAfter = await runRpc(ctx, { key: 'dev:s', f: 'get_group_info', p: { account: 'v:g1', group_id: 'vg:room1' } });
    assert.equal(rInfoAfter.ok, true);
    assert.equal((rInfoAfter.data as { member_count: number }).member_count, 3);
  });

  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed} passed`);
}

main();
