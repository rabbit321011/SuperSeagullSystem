import zlib from 'node:zlib';

/**
 * 二维码相关的纯工具：从 NapCat 控制台输出里解析点阵，再把点阵渲染成 PNG。
 *
 * NapCat 在终端里用半块字符画二维码，一行文本对应两行点阵：
 *   '█' 上下都黑   '▀' 上黑下白   '▄' 上白下黑   空格 都白
 * 前面可能带 ANSI 颜色转义，要先剥掉。
 */

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI, '');
}

const BLOCK_CHARS = new Set(['█', '▀', '▄', '▁', '▂', '▃', '▅', '▆', '▇', '▉', '▊', '▋', '▌', '▍', '▎', '▏']);

function looksLikeQrLine(line: string): boolean {
  let blocks = 0;
  let spaces = 0;
  for (const ch of line) {
    if (BLOCK_CHARS.has(ch)) blocks++;
    else if (ch === ' ') spaces++;
    else return false;
  }
  return blocks > 0 && blocks + spaces === [...line].length;
}

/**
 * 从控制台若干行里找出二维码，返回点阵。
 * 找不到返回 null。多段符合时取最长的那一段。
 */
export function parseAnsiQr(lines: string[]): boolean[][] | null {
  const clean = lines.map(stripAnsi);

  let best: string[] = [];
  let cur: string[] = [];
  const flush = (): void => {
    // 去掉首尾的全白行，中间的全白行是二维码本身的一部分，要留
    while (cur.length > 0 && cur[0]?.trim() === '') cur.shift();
    while (cur.length > 0 && cur[cur.length - 1]?.trim() === '') cur.pop();
    if (cur.length > best.length) best = [...cur];
    cur = [];
  };

  for (const line of clean) {
    if (line.length > 0 && looksLikeQrLine(line)) {
      cur.push(line);
    } else if (line.trim() === '' && cur.length > 0) {
      cur.push(line);
    } else {
      flush();
    }
  }
  flush();

  if (best.length < 4) return null;

  const width = Math.max(...best.map((l) => [...l].length));
  const matrix: boolean[][] = [];

  for (const line of best) {
    const chars = [...line];
    const top: boolean[] = [];
    const bottom: boolean[] = [];
    for (let x = 0; x < width; x++) {
      const ch = chars[x] ?? ' ';
      switch (ch) {
        case '█':
          top.push(true);
          bottom.push(true);
          break;
        case '▀':
          top.push(true);
          bottom.push(false);
          break;
        case '▄':
          top.push(false);
          bottom.push(true);
          break;
        default:
          top.push(false);
          bottom.push(false);
      }
    }
    matrix.push(top, bottom);
  }

  if (matrix.length === 0 || width === 0) return null;
  return matrix;
}

/** 点阵是不是全空（解析失败时常见），用来判定这次解析不可信 */
export function isBlank(matrix: boolean[][]): boolean {
  return matrix.every((row) => row.every((v) => !v));
}

// ---------------- PNG 编码 ----------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) {
    c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

export interface PngOptions {
  /** 每个模块放大成多少像素 */
  scale?: number;
  /** 四周留白，单位是模块数 */
  quietZone?: number;
}

/** 黑白点阵 → 8 位灰度 PNG */
export function renderPng(matrix: boolean[][], opts: PngOptions = {}): Buffer {
  const scale = opts.scale ?? 8;
  const quiet = opts.quietZone ?? 4;

  const modulesW = Math.max(...matrix.map((r) => r.length));
  const modulesH = matrix.length;
  const width = (modulesW + quiet * 2) * scale;
  const height = (modulesH + quiet * 2) * scale;

  const raw = Buffer.alloc((width + 1) * height);
  let o = 0;
  for (let y = 0; y < height; y++) {
    raw[o++] = 0; // 每行的 filter 字节
    const my = Math.floor(y / scale) - quiet;
    for (let x = 0; x < width; x++) {
      const mx = Math.floor(x / scale) - quiet;
      let dark = false;
      if (my >= 0 && my < modulesH && mx >= 0 && mx < modulesW) {
        dark = matrix[my]?.[mx] ?? false;
      }
      raw[o++] = dark ? 0 : 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // color type: grayscale
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function toDataUrl(png: Buffer): string {
  return `data:image/png;base64,${png.toString('base64')}`;
}
