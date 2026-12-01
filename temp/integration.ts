/**
 * 集成测试：假 NapCat + 真数据层跑通全链路（不装 QQ）。
 * 运行：pnpm -s integration
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Config } from '../src/config.js';
import { openDb } from '../src/db/index.js';
import { getAccount, insertAccount } from '../src/db/account.js';
import { getConv, listConvs, upsertConvs } from '../src/db/conv.js';
import { queryMsgs } from '../src/db/msg.js';
import { runRpc } from '../src/api/index.js';
import type { Ctx, SigninManager } from '../src/api/types.js';
import { NapcatManager } from '../src/napcat/manager.js';
import { MockNapcat } from './mock-napcat.js';

const SELF = 10001;
const FRIEND = 111;
const GROUP = 222;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sss-it-'));
const db = openDb(path.join(tmp, 'data.sqlite'));

const cfg: Config = {
  port: 0,
  napcat: { shellPath: '', qqPath: '', portBase: 3001, heartInterval: 30000 },
  keys: [{ id: 'dev', secret: 's', permission: 10 }],
  acl: [{ key: 'dev', account: '*', conv: '*', permission: 10 }],
};
const KEY = 'dev:s';

const notReady: SigninManager = {
  async start() {
    throw new Error('unused');
  },
  poll() {
    throw new Error('unused');
  },
  kill() {
    return false;
  },
};

const mock = new MockNapcat({
  port: 0,
  selfId: SELF,
  friends: [{ user_id: FRIEND, nickname: '张三' }],
  groups: [{ group_id: GROUP, group_name: '摸鱼群' }],
});

const manager = new NapcatManager(db, cfg);
const ctx: Ctx = { cfg, db, sender: manager, signin: notReady };

let pass = 0;
let fail = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    pass++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    fail++;
    console.log(`  FAIL ${name}`);
    console.log(`       ${(e as Error).message}`);
  }
}

async function waitFor(label: string, fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timeout waiting for: ${label}`);
}

const msgCount = (): number =>
  (db.prepare('SELECT COUNT(*) AS n FROM msg').get() as unknown as { n: number }).n;

async function main(): Promise<void> {
  await mock.start();
  console.log(`\n[mock napcat] ${mock.url}  (port ${mock.port})`);

  insertAccount(db, {
    number: String(SELF),
    alias: '测试号',
    state: 'offline',
    default_permission: 10,
    port: mock.port,
  });

  manager.attach(String(SELF), mock.port);

  await check('连上后 get_login_info → 账号变 online', async () => {
    await waitFor('account online', () => getAccount(db, String(SELF))?.state === 'online');
  });

  await check('同步好友和群 → 会话表有两条', async () => {
    await waitFor('convs synced', () => listConvs(db, String(SELF)).length === 2);
    const cs = listConvs(db, String(SELF));
    const friend = cs.find((c) => c.number === String(FRIEND));
    const group = cs.find((c) => c.number === String(GROUP));
    assert.equal(friend?.type, 'contact');
    assert.equal(friend?.name, '张三');
    assert.equal(group?.type, 'group');
    assert.equal(group?.name, '摸鱼群');
    assert.equal(friend?.permission, 10, '新会话应继承账号 default_permission');
  });

  await check('收到私聊 → 落库且 last_date 推进', async () => {
    const before = msgCount();
    mock.pushPrivate(FRIEND, '张三', '在吗');
    await waitFor('in msg', () => msgCount() === before + 1);

    const rows = queryMsgs(db, String(SELF), String(FRIEND), null, null);
    const last = rows.at(-1);
    assert.equal(last?.text, '在吗');
    assert.equal(last?.dir, 'in');
    assert.equal(last?.from, String(FRIEND));
    assert.equal(last?.from_name, '张三');

    const conv = getConv(db, String(SELF), String(FRIEND));
    assert.equal(conv?.last_date, last?.date);
  });

  await check('收到自己发的回声（message_sent）→ dir=out', async () => {
    const before = msgCount();
    mock.pushPrivateSent(FRIEND, '在的');
    await waitFor('out msg', () => msgCount() === before + 1);

    const rows = queryMsgs(db, String(SELF), String(FRIEND), null, null);
    const last = rows.at(-1);
    assert.equal(last?.text, '在的');
    assert.equal(last?.dir, 'out');
    assert.equal(last?.from, String(SELF));
  });

  await check('post_type=message 且 user_id=self 被丢弃（防双写）', async () => {
    const before = msgCount();
    mock.pushEvent({
      post_type: 'message',
      message_type: 'private',
      sub_type: 'friend',
      message_id: 9001,
      user_id: SELF,
      target_id: FRIEND,
      message: [{ type: 'text', data: { text: '这条应该被丢掉' } }],
      raw_message: '这条应该被丢掉',
      sender: { user_id: SELF, nickname: '我' },
    });
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(msgCount(), before, '自己发的 message 不该入库');
  });

  await check('群消息落在群会话上', async () => {
    const before = msgCount();
    mock.pushGroup(GROUP, 333, '李四', '开会了');
    await waitFor('group msg', () => msgCount() === before + 1);
    const rows = queryMsgs(db, String(SELF), String(GROUP), null, null);
    assert.equal(rows.at(-1)?.conv, String(GROUP));
    assert.equal(rows.at(-1)?.from, '333');
  });

  await check('非文本消息渲染成占位文本 + kind', async () => {
    const before = msgCount();
    mock.pushEvent({
      post_type: 'message',
      message_type: 'private',
      sub_type: 'friend',
      message_id: 9002,
      user_id: FRIEND,
      message: [{ type: 'image', data: { file: 'a.png', url: 'http://127.0.0.1:1/a.png' } }],
      raw_message: '[CQ:image]',
      sender: { user_id: FRIEND, nickname: '张三' },
    });
    await waitFor('image msg', () => msgCount() === before + 1);
    const rows = queryMsgs(db, String(SELF), String(FRIEND), null, null);
    const last = rows.at(-1);
    assert.equal(last?.kind, 'image');
    assert.equal(last?.text, '[图片]');
  });

  await check('接口 get 能读到这些消息', async () => {
    const r = await runRpc(ctx, {
      key: KEY,
      f: 'get',
      p: { account: String(SELF), conversation_number: String(FRIEND), date: null },
    });
    assert.equal(r.ok, true);
    const data = (r as { ok: true; data: { messages: { text: string }[] } }).data;
    assert.ok(data.messages.length >= 3);
  });

  await check('接口 send → 指令真的发给了 NapCat', async () => {
    const before = mock.calls.filter((c) => c.action === 'send_msg').length;
    const r = await runRpc(ctx, {
      key: KEY,
      f: 'send',
      p: {
        account: String(SELF),
        conversation_number: String(FRIEND),
        current_type: 'text',
        current: '晚上吃饭？',
      },
    });
    assert.equal(r.ok, true);
    assert.equal((r as { ok: true; data: { state: string } }).data.state, 'sent');

    const sends = mock.calls.filter((c) => c.action === 'send_msg');
    assert.equal(sends.length, before + 1);
    const p = sends.at(-1)?.params as { user_id: number; message: unknown[] };
    assert.equal(p.user_id, FRIEND);
    assert.deepEqual(p.message, [{ type: 'text', data: { text: '晚上吃饭？' } }]);
  });

  await check('一次 send = 一条消息，内容里有 @br 也不拆', async () => {
    const before = mock.calls.filter((c) => c.action === 'send_msg').length;
    const r = await runRpc(ctx, {
      key: KEY,
      f: 'send',
      p: {
        account: String(SELF),
        conversation_number: String(FRIEND),
        current_type: 'text',
        current: '第一句@br第二句',
      },
    });
    assert.equal(r.ok, true);
    const sends = mock.calls.filter((c) => c.action === 'send_msg').slice(before);
    assert.equal(sends.length, 1, '不该拆分');
    assert.deepEqual(sends[0]?.params.message, [
      { type: 'text', data: { text: '第一句@br第二句' } },
    ]);
  });

  await check('current_type=image → image segment + file:// 引用', async () => {
    const before = mock.calls.filter((c) => c.action === 'send_msg').length;
    const r = await runRpc(ctx, {
      key: KEY,
      f: 'send',
      p: {
        account: String(SELF),
        conversation_number: String(FRIEND),
        current_type: 'image',
        current: 'C:\\tmp\\a.png',
      },
    });
    assert.equal((r as { ok: true; data: { state: string } }).data.state, 'sent');
    const sends = mock.calls.filter((c) => c.action === 'send_msg').slice(before);
    assert.deepEqual(sends[0]?.params.message, [
      { type: 'image', data: { file: 'file:///C:/tmp/a.png' } },
    ]);
  });

  await check('current_type=image 且给的是 URL → 原样不动', async () => {
    const before = mock.calls.filter((c) => c.action === 'send_msg').length;
    await runRpc(ctx, {
      key: KEY,
      f: 'send',
      p: {
        account: String(SELF),
        conversation_number: String(FRIEND),
        current_type: 'image',
        current: 'https://x/a.png',
      },
    });
    const sends = mock.calls.filter((c) => c.action === 'send_msg').slice(before);
    assert.deepEqual(sends[0]?.params.message, [
      { type: 'image', data: { file: 'https://x/a.png' } },
    ]);
  });

  await check('未知 current_type → BAD_TYPE', async () => {
    const r = await runRpc(ctx, {
      key: KEY,
      f: 'send',
      p: {
        account: String(SELF),
        conversation_number: String(FRIEND),
        current_type: 'hologram',
        current: 'x',
      },
    });
    assert.equal(r.ok, false);
    assert.equal((r as { ok: false; error: { code: string } }).error.code, 'BAD_TYPE');
  });

  await check('群发送走 group_id', async () => {
    const before = mock.calls.filter((c) => c.action === 'send_msg').length;
    await runRpc(ctx, {
      key: KEY,
      f: 'send',
      p: {
        account: String(SELF),
        conversation_number: String(GROUP),
        current_type: 'text',
        current: '群消息',
      },
    });
    const sends = mock.calls.filter((c) => c.action === 'send_msg').slice(before);
    assert.equal(sends.length, 1);
    assert.equal((sends[0]?.params as { group_id: number }).group_id, GROUP);
  });

  await check('心跳 offline → 账号状态转 offline，send 返回 failed', async () => {
    mock.pushHeartbeat(false);
    await waitFor('offline', () => getAccount(db, String(SELF))?.state === 'offline');
  });

  await check('断连后 send 如实返回 failed', async () => {
    manager.detach(String(SELF));
    const r = await runRpc(ctx, {
      key: KEY,
      f: 'send',
      p: {
        account: String(SELF),
        conversation_number: String(FRIEND),
        current_type: 'text',
        current: '发不出去',
      },
    });
    assert.equal(
      (r as { ok: true; data: { state: string } }).data.state,
      'failed',
    );
  });

  console.log(`\n${pass} pass, ${fail} fail`);
  manager.closeAll();
  await mock.stop();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  if (fail > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
