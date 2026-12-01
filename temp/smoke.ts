/**
 * 数据层冒烟测试：不装 QQ、不接 NapCat，直接打 runRpc。
 * 运行：pnpm -s smoke
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import type { Config } from '../src/config.js';
import { openDb } from '../src/db/index.js';
import { insertAccount, listAccounts } from '../src/db/account.js';
import { upsertConvs } from '../src/db/conv.js';
import { insertMsg } from '../src/db/msg.js';
import { runRpc, type RpcResponse } from '../src/api/index.js';
import { offlineSender, type Ctx, type SigninManager } from '../src/api/types.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sss-smoke-'));
const dbFile = path.join(tmp, 'data.sqlite');

const cfg: Config = {
  port: 0,
  napcat: { shellPath: '', qqPath: '', portBase: 3001, heartInterval: 30000 },
  keys: [
    { id: 'dev', secret: 's', permission: 10 },
    { id: 'low', secret: 's', permission: 5 },
  ],
  acl: [
    { key: 'dev', account: '*', conv: '*', permission: 10 },
    { key: 'low', account: '*', conv: '*', permission: 5 },
  ],
};

const notReady: SigninManager = {
  async start() {
    throw new Error('not used in smoke');
  },
  poll() {
    throw new Error('not used in smoke');
  },
  kill() {
    return false;
  },
};

const db = openDb(dbFile);
const ctx: Ctx = { cfg, db, sender: offlineSender, signin: notReady };

const K_DEV = 'dev:s';
const K_LOW = 'low:s';

let pass = 0;
let fail = 0;

function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  return (async () => {
    try {
      await fn();
      pass++;
      console.log(`  ok   ${name}`);
    } catch (e) {
      fail++;
      console.log(`  FAIL ${name}`);
      console.log(`       ${(e as Error).message}`);
    }
  })();
}

function ok(r: RpcResponse): unknown {
  assert.equal(r.ok, true, `expected ok, got ${JSON.stringify(r)}`);
  return (r as { ok: true; data: unknown }).data;
}

function errCode(r: RpcResponse): string {
  assert.equal(r.ok, false, `expected error, got ${JSON.stringify(r).slice(0, 200)}`);
  return (r as { ok: false; error: { code: string } }).error.code;
}

async function main(): Promise<void> {
  // ---- 造数据 ----
  insertAccount(db, { number: '10001', alias: '主号', state: 'online', default_permission: 10 });
  insertAccount(db, { number: '20002', alias: '小号', state: 'offline', default_permission: 5 });

  upsertConvs(db, [
    { account: '10001', number: '111', type: 'contact', name: '张三', permission: 5 },
    { account: '10001', number: '222', type: 'contact', name: '李四', permission: 10 },
    { account: '10001', number: '333', type: 'group', name: '摸鱼群', permission: 10 },
    { account: '20002', number: '444', type: 'contact', name: '王五', permission: 5 },
  ]);

  const m1 = insertMsg(db, {
    account: '10001',
    conv: '111',
    dir: 'in',
    kind: 'text',
    from_id: '111',
    from_name: '张三',
    text: '在吗',
  }).date;
  const m2 = insertMsg(db, {
    account: '10001',
    conv: '111',
    dir: 'out',
    kind: 'text',
    text: '在',
  }).date;
  const m3 = insertMsg(db, {
    account: '10001',
    conv: '222',
    dir: 'in',
    kind: 'text',
    from_id: '222',
    from_name: '李四',
    text: '晚上开会',
  }).date;
  insertMsg(db, {
    account: '20002',
    conv: '444',
    dir: 'in',
    kind: 'text',
    from_id: '444',
    from_name: '王五',
    text: '另一个号的会话',
  });

  const dateBefore = m1 - 1;
  const dateAfterM2 = m2;
  const dateLast = m3;

  console.log(`\n[db] ${dbFile}`);

  // ---- 鉴权 ----
  await check('无 key 被拒', async () => {
    assert.equal(errCode(await runRpc(ctx, { f: 'list_account' })), 'NO_KEY');
  });
  await check('错 key 被拒', async () => {
    assert.equal(errCode(await runRpc(ctx, { key: 'dev:wrong', f: 'list_account' })), 'BAD_KEY');
  });
  await check('未知接口被拒', async () => {
    assert.equal(errCode(await runRpc(ctx, { key: K_DEV, f: 'nope' })), 'NO_SUCH_API');
  });

  // ---- list_account ----
  await check('list_account 返回两个号', async () => {
    const d = ok(await runRpc(ctx, { key: K_DEV, f: 'list_account' })) as unknown[];
    assert.equal(d.length, 2);
    assert.deepEqual(d[0], { number: '10001', alias: '主号', state: 'online', kind: 'qq' });
  });

  // ---- status ----
  await check('status 返回状态和时间', async () => {
    const d = ok(
      await runRpc(ctx, { key: K_DEV, f: 'status', p: { account: '10001' } }),
    ) as { state: string; since: number };
    assert.equal(d.state, 'online');
    assert.ok(d.since > 0);
  });
  await check('status 账号不存在报错', async () => {
    assert.equal(
      errCode(await runRpc(ctx, { key: K_DEV, f: 'status', p: { account: '99999' } })),
      'NO_SUCH_ACCOUNT',
    );
  });

  // ---- list_conversation 权限过滤 ----
  await check('dev(10) 看到 3 个会话', async () => {
    const d = ok(
      await runRpc(ctx, { key: K_DEV, f: 'list_conversation', p: { account: '10001' } }),
    ) as { number: string; permission: number; last_date: number }[];
    assert.equal(d.length, 3);
    const conv111 = d.find((x) => x.number === '111');
    assert.ok(conv111, '111 应在列表里');
    assert.equal(conv111.permission, 5);
    assert.equal(conv111.last_date, m2, 'last_date 应等于该会话最新一条的 recv_at');
  });
  await check('low(5) 只看到 permission<=5 的会话', async () => {
    const d = ok(
      await runRpc(ctx, { key: K_LOW, f: 'list_conversation', p: { account: '10001' } }),
    ) as { number: string }[];
    assert.deepEqual(
      d.map((x) => x.number),
      ['111'],
    );
  });

  // ---- get 的 date 语义 ----
  await check('get(conv=111, date=null) 返回该会话全部 2 条', async () => {
    const d = ok(
      await runRpc(ctx, {
        key: K_DEV,
        f: 'get',
        p: { account: '10001', conversation_number: '111', date: null },
      }),
    ) as { messages: { text: string; date: number }[] };
    assert.equal(d.messages.length, 2);
    assert.deepEqual(
      d.messages.map((m) => m.text),
      ['在吗', '在'],
    );
  });
  await check('get 用 recv_at > date，恰好排除水位那条', async () => {
    const d = ok(
      await runRpc(ctx, {
        key: K_DEV,
        f: 'get',
        p: { account: '10001', conversation_number: '111', date: dateBefore },
      }),
    ) as { messages: { date: number }[] };
    assert.deepEqual(
      d.messages.map((m) => m.date),
      [m1, m2],
    );
  });
  await check('水位推进到最新后 get 返回空', async () => {
    const d = ok(
      await runRpc(ctx, {
        key: K_DEV,
        f: 'get',
        p: { account: '10001', conversation_number: '111', date: dateAfterM2 },
      }),
    ) as { messages: unknown[] };
    assert.equal(d.messages.length, 0);
  });
  await check('recv_at 账号内严格递增（可作水位）', async () => {
    const dates: number[] = [];
    for (let i = 0; i < 20; i++) {
      const r = insertMsg(db, {
        account: '10001',
        conv: '111',
        dir: 'in',
        kind: 'text',
        text: `burst-${i}`,
      });
      assert.ok(r.id > 0);
    }
    const d = ok(
      await runRpc(ctx, {
        key: K_DEV,
        f: 'get',
        p: { account: '10001', conversation_number: '111', date: dateAfterM2 },
      }),
    ) as { messages: { date: number }[] };
    for (const m of d.messages) dates.push(m.date);
    assert.equal(dates.length, 20);
    assert.equal(new Set(dates).size, 20, 'recv_at 不允许重复');
    for (let i = 1; i < dates.length; i++) {
      assert.ok((dates[i] as number) > (dates[i - 1] as number), '必须严格递增');
    }
  });

  // ---- get(conv=null) 跨会话 + 权限过滤 ----
  await check('get(conv=null) 只返回有权的会话消息', async () => {
    const all = ok(
      await runRpc(ctx, {
        key: K_DEV,
        f: 'get',
        p: { account: '10001', conversation_number: null, date: null },
      }),
    ) as { messages: { conv: string }[] };
    const convs = new Set(all.messages.map((m) => m.conv));
    assert.ok(convs.has('111') && convs.has('222'));

    const low = ok(
      await runRpc(ctx, {
        key: K_LOW,
        f: 'get',
        p: { account: '10001', conversation_number: null, date: null },
      }),
    ) as { messages: { conv: string }[] };
    assert.deepEqual([...new Set(low.messages.map((m) => m.conv))], ['111']);
  });
  await check('账号隔离：10001 的 get 拿不到 20002 的消息', async () => {
    const d = ok(
      await runRpc(ctx, {
        key: K_DEV,
        f: 'get',
        p: { account: '10001', conversation_number: null, date: null },
      }),
    ) as { messages: { conv: string }[] };
    assert.ok(!d.messages.some((m) => m.conv === '444'));
  });

  // ---- 门禁 ----
  await check('low 直接 get 高权限会话被拒', async () => {
    assert.equal(
      errCode(
        await runRpc(ctx, {
          key: K_LOW,
          f: 'get',
          p: { account: '10001', conversation_number: '222', date: null },
        }),
      ),
      'FORBIDDEN',
    );
  });
  await check('low 往高权限会话发消息被拒', async () => {
    assert.equal(
      errCode(
        await runRpc(ctx, {
          key: K_LOW,
          f: 'send',
          p: { account: '10001', conversation_number: '222', current_type: 'text', current: 'hi' },
        }),
      ),
      'FORBIDDEN',
    );
  });
  await check('不存在的会话返回 NO_SUCH_CONV', async () => {
    assert.equal(
      errCode(
        await runRpc(ctx, {
          key: K_DEV,
          f: 'get',
          p: { account: '10001', conversation_number: '777', date: null },
        }),
      ),
      'NO_SUCH_CONV',
    );
  });

  // ---- send ----
  await check('send 有权限时走到 sender（当前未接实例→failed）', async () => {
    const d = ok(
      await runRpc(ctx, {
        key: K_DEV,
        f: 'send',
        p: { account: '10001', conversation_number: '111', current_type: 'text', current: '你好' },
      }),
    ) as { state: string };
    assert.equal(d.state, 'failed', '没有 NapCat 连接时必须如实返回 failed');
  });
  await check('send 空内容被拒', async () => {
    assert.equal(
      errCode(
        await runRpc(ctx, {
          key: K_DEV,
          f: 'send',
          p: { account: '10001', conversation_number: '111', current_type: 'text', current: '' },
        }),
      ),
      'EMPTY',
    );
  });

  // ---- signin 后端未接 ----
  await check('signin 后端未接时报 NOT_READY（且要 key）', async () => {
    assert.equal(errCode(await runRpc(ctx, { f: 'signin' })), 'NO_KEY');
    const r = await runRpc(ctx, { key: K_LOW, f: 'signin' });
    assert.equal(r.ok, false, 'signin 不需要权限，但后端未接时应报错');
  });

  console.log(`\n${pass} pass, ${fail} fail`);
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  if (fail > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
