/**
 * launch.ts 纯函数测试：目录布局、NapCat 配置生成、启动命令拼接。
 * 不复制 1GB、不启动 QQ，只验可以离线确认的部分。
 * 运行：pnpm -s launcher
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  accountPaths,
  buildBootCommand,
  buildOnebot11Config,
  ensureAccountDirs,
  readAccountMeta,
  writeAccountMeta,
  writeLoadScript,
  writeNapcatGlobalConfig,
  writeOnebot11Config,
} from '../src/napcat/launch.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sss-launch-'));
let pass = 0;
let fail = 0;

function check(name: string, fn: () => void): void {
  try {
    fn();
    pass++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    fail++;
    console.log(`  FAIL ${name}`);
    console.log(`       ${(e as Error).message}`);
  }
}

const p = accountPaths(tmp, '10001');

check('目录布局：napcat / qq / logs / account.json', () => {
  assert.equal(p.root, path.join(tmp, '10001'));
  assert.equal(p.napcat, path.join(tmp, '10001', 'napcat'));
  assert.equal(p.qq, path.join(tmp, '10001', 'qq'));
  assert.equal(p.logs, path.join(tmp, '10001', 'logs'));
  assert.equal(p.metaFile, path.join(tmp, '10001', 'account.json'));
});

check('ensureAccountDirs 真的建出四个目录', () => {
  ensureAccountDirs(p);
  for (const d of [p.root, p.napcat, p.qq, p.logs]) {
    assert.ok(fs.statSync(d).isDirectory(), `${d} 应该是目录`);
  }
});

check('account.json 能写能读，provisioning 状态可辨', () => {
  writeAccountMeta(p, {
    qqNumber: '',
    alias: '测试号',
    port: 3001,
    wsToken: 'tok',
    state: 'provisioning',
    createdAt: 123,
    defaultPermission: 10,
  });
  const back = readAccountMeta(p);
  assert.equal(back?.state, 'provisioning');
  assert.equal(back?.port, 3001);
  assert.equal(back?.defaultPermission, 10);
});

check('onebot11 配置：reportSelfMessage 必须为 true', () => {
  const c = buildOnebot11Config(3001, 'tok', 30000);
  const ws = c.network.websocketServers[0];
  assert.ok(ws);
  assert.equal(ws.port, 3001);
  assert.equal(ws.token, 'tok');
  assert.equal(ws.host, '127.0.0.1');
  assert.equal(ws.reportSelfMessage, true, '不开这个就收不到自己发的消息');
  assert.equal(ws.enableForcePushEvent, true);
  assert.equal(ws.messagePostFormat, 'array');
  assert.equal(ws.heartInterval, 30000);
});

check('已知 QQ 号 → onebot11_<qq>.json', () => {
  const file = writeOnebot11Config(p.napcat, '10001', 3001, 'tok', 30000);
  assert.equal(path.basename(file), 'onebot11_10001.json');
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    network: { websocketServers: { port: number }[] };
  };
  assert.equal(onDisk.network.websocketServers[0]?.port, 3001);
});

check('登录前未知 QQ 号 → onebot11.json 兜底', () => {
  const p2 = accountPaths(tmp, 'temp-signin');
  ensureAccountDirs(p2);
  const file = writeOnebot11Config(p2.napcat, '', 3002, 'tok', 30000);
  assert.equal(path.basename(file), 'onebot11.json');
});

check('napcat.json 打开控制台日志（抓二维码要用）', () => {
  const file = writeNapcatGlobalConfig(p.napcat);
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    consoleLog: boolean;
    fileLog: boolean;
  };
  assert.equal(cfg.consoleLog, true);
  assert.equal(cfg.fileLog, true);
});

check('启动命令：指向该账号自己的 QQ 和 hook，不走注册表', () => {
  const cmd = buildBootCommand(p.napcat, p.qq);
  assert.ok(cmd.cmd.endsWith('NapCatWinBootMain.exe'), cmd.cmd);
  assert.equal(cmd.args[0], path.join(path.resolve(p.qq), 'QQ.exe'));
  assert.ok(cmd.args[1]?.endsWith('NapCatWinBootHook.dll'));
  assert.equal(cmd.cwd, path.resolve(p.napcat));

  for (const k of [
    'NAPCAT_PATCH_PACKAGE',
    'NAPCAT_LOAD_PATH',
    'NAPCAT_INJECT_PATH',
    'NAPCAT_LAUNCHER_PATH',
    'NAPCAT_MAIN_PATH',
  ]) {
    assert.ok(cmd.env[k], `缺少环境变量 ${k}`);
  }
  assert.ok(cmd.env.NAPCAT_MAIN_PATH?.endsWith('/napcat.mjs'));
  assert.ok(!cmd.env.NAPCAT_MAIN_PATH?.includes('\\'), '主路径应转成正斜杠');
});

check('两个账号实例的命令互不指向对方', () => {
  const a = accountPaths(tmp, 'AAA');
  const b = accountPaths(tmp, 'BBB');
  ensureAccountDirs(a);
  ensureAccountDirs(b);
  const ca = buildBootCommand(a.napcat, a.qq);
  const cb = buildBootCommand(b.napcat, b.qq);
  assert.notEqual(ca.cmd, cb.cmd);
  assert.notEqual(ca.args[0], cb.args[0]);
  assert.ok(ca.args[0]?.includes('AAA'));
  assert.ok(cb.args[0]?.includes('BBB'));
});

check('loadNapCat.js 内容与 launcher.bat 一致', () => {
  const file = writeLoadScript(p.napcat);
  const content = fs.readFileSync(file, 'utf8');
  assert.ok(content.startsWith('(async () => {await import("file:///'), content);
  assert.ok(content.endsWith('napcat.mjs")})()'), content);
});

console.log(`\n${pass} pass, ${fail} fail`);
fs.rmSync(tmp, { recursive: true, force: true });
if (fail > 0) process.exit(1);
