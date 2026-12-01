/**
 * 二维码工具测试：ANSI 点阵解析 + PNG 渲染。
 * 运行：pnpm -s qr
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isBlank, parseAnsiQr, renderPng, stripAnsi } from '../src/signin/qr.js';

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

/** 造一个带定位图案的假二维码点阵 */
function fakeQr(size: number): boolean[][] {
  const m: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const finder = (ox: number, oy: number): void => {
    for (let y = 0; y < 7; y++) {
      for (let x = 0; x < 7; x++) {
        const edge = x === 0 || y === 0 || x === 6 || y === 6;
        const core = x >= 2 && x <= 4 && y >= 2 && y <= 4;
        if (edge || core) m[oy + y]![ox + x] = true;
      }
    }
  };
  finder(0, 0);
  finder(size - 7, 0);
  finder(0, size - 7);
  // 撒一些数据点
  for (let i = 0; i < size; i++) {
    if (i % 2 === 1) m[size - 9]![i] = true;
    if (i % 3 === 0) m[i]![Math.floor(size / 2)] = true;
  }
  // 终端两行一字符，补成偶数行
  if (m.length % 2 === 1) m.push(Array<boolean>(size).fill(false));
  return m;
}

/** 点阵 → 终端半块字符 */
function toAnsiLines(m: boolean[][]): string[] {
  const lines: string[] = [];
  for (let y = 0; y < m.length; y += 2) {
    let line = '';
    for (let x = 0; x < (m[0]?.length ?? 0); x++) {
      const top = m[y]?.[x] ?? false;
      const bottom = m[y + 1]?.[x] ?? false;
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
    }
    lines.push(line);
  }
  return lines;
}

check('stripAnsi 去掉颜色转义', () => {
  assert.equal(stripAnsi('\x1b[38;5;231m█\x1b[0m'), '█');
});

check('点阵 → 半块字符 → 解析回来完全一致', () => {
  const src = fakeQr(21);
  const lines = toAnsiLines(src);
  const back = parseAnsiQr(lines);
  assert.ok(back, '应该解析成功');
  assert.equal(back.length, src.length);
  for (let y = 0; y < src.length; y++) {
    assert.deepEqual(back[y], src[y], `第 ${y} 行不一致`);
  }
});

check('带 ANSI 转义也能解析', () => {
  const src = fakeQr(21);
  const lines = toAnsiLines(src).map((l) => `\x1b[38;5;231m${l}\x1b[0m`);
  const back = parseAnsiQr(lines);
  assert.ok(back);
  assert.deepEqual(back, src);
});

check('混在普通日志里也能挑出来（取最长那段）', () => {
  const src = fakeQr(21);
  const noisy = [
    'NapCat 启动中...',
    '[info] loading plugin',
    '',
    ...toAnsiLines(src),
    '',
    '登录二维码已生成',
  ];
  const back = parseAnsiQr(noisy);
  assert.ok(back);
  assert.deepEqual(back, src);
});

check('没有二维码时返回 null', () => {
  assert.equal(parseAnsiQr(['普通日志', '没有点阵', '']), null);
  assert.equal(parseAnsiQr([]), null);
});

check('isBlank 能识别全白点阵', () => {
  assert.equal(isBlank(Array.from({ length: 4 }, () => Array<boolean>(4).fill(false))), true);
  assert.equal(isBlank(Array.from({ length: 4 }, () => Array<boolean>(4).fill(true))), false);
});

check('renderPng 产出合法 PNG 头与尺寸', () => {
  const m = fakeQr(21);
  const png = renderPng(m, { scale: 4, quietZone: 2 });
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR');
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  assert.equal(width, (21 + 2 * 2) * 4);
  assert.equal(height, (m.length + 2 * 2) * 4);
  assert.equal(png[24], 8, 'bit depth');
  assert.equal(png[25], 0, 'grayscale');
  assert.ok(png.subarray(-8, -4).toString('ascii') === 'IEND');
  assert.ok(png.length > 100);
});

check('写出来的 PNG 文件能被系统识别（文件头正确）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sss-qr-'));
  const file = path.join(tmp, 'qr.png');
  fs.writeFileSync(file, renderPng(fakeQr(21), { scale: 6 }));
  const buf = fs.readFileSync(file);
  assert.equal(buf.readUInt32BE(0), 0x89504e47);
  assert.ok(buf.length > 200);
  fs.rmSync(tmp, { recursive: true, force: true });
});

console.log(`\n${pass} pass, ${fail} fail`);
if (fail > 0) process.exit(1);
