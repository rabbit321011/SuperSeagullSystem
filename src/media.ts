import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 媒体文件落盘。
 *
 * QQ 的图片 URL 带 rkey，过一段时间就失效，所以收到的当下就下载存本地。
 * 文件名用内容 sha1，天然去重；对外只暴露这个 id，不走路径。
 */

const MEDIA_DIR = path.resolve(process.cwd(), 'media');
export const MAX_MEDIA_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB（与 QQ 单文件上限一致）
const MAX_BYTES = MAX_MEDIA_BYTES;
const ID_RE = /^[a-f0-9]{40}\.[a-z0-9]{2,6}$/;

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'audio/amr': '.amr',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/silk': '.silk',
  'video/mp4': '.mp4',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/x-7z-compressed': '.7z',
  'application/x-rar-compressed': '.rar',
  'application/json': '.json',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'text/markdown': '.md',
};

export function mediaDir(): string {
  return MEDIA_DIR;
}

export function isValidMediaId(id: string): boolean {
  return ID_RE.test(id);
}

export function mediaPath(id: string): string {
  if (!isValidMediaId(id)) throw new Error(`bad media id: ${id}`);
  return path.join(MEDIA_DIR, id);
}

/** 存字节，返回媒体 id */
export function saveMedia(buf: Buffer, ext: string): string {
  const h = createHash('sha1').update(buf).digest('hex');
  const norm = ext.toLowerCase();
  const safeExt = /^\.[a-z0-9]{2,6}$/.test(norm) ? norm : '.bin';
  const id = `${h}${safeExt}`;
  const p = path.join(MEDIA_DIR, id);
  if (!fs.existsSync(p)) {
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
    fs.writeFileSync(p, buf);
  }
  return id;
}

export function mimeOf(id: string): string {
  const ext = path.extname(id).toLowerCase();
  for (const [mime, e] of Object.entries(EXT_BY_MIME)) {
    if (e === ext) return mime;
  }
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  return 'application/octet-stream';
}

function extFromUrl(url: string, contentType?: string | null, fallbackExt?: string): string {
  if (fallbackExt && /^\.[a-z0-9]{2,6}$/i.test(fallbackExt)) {
    return fallbackExt.toLowerCase();
  }
  if (contentType) {
    const mime = contentType.split(';')[0]?.trim() ?? '';
    if (EXT_BY_MIME[mime]) return EXT_BY_MIME[mime] as string;
  }
  const m = /\.([a-z0-9]{2,6})(?:\?|$)/i.exec(url);
  if (m?.[1]) return `.${m[1].toLowerCase()}`;
  return '.bin';
}

export interface DownloadResult {
  id: string;
  size: number;
}

function safeNormExt(ext: string): string {
  const norm = ext.toLowerCase();
  return /^\.[a-z0-9]{2,6}$/.test(norm) ? norm : '.bin';
}

/** 流式计算本地文件 sha1 并复制到媒体目录（不把大文件读入内存，支持最高 5GB） */
export async function saveMediaFromFile(
  srcPath: string,
  ext: string,
  maxBytes: number = MAX_BYTES,
): Promise<DownloadResult | null> {
  const limit = maxBytes > 0 ? Math.min(maxBytes, MAX_BYTES) : MAX_BYTES;
  let size = 0;
  try {
    const st = fs.statSync(srcPath);
    size = st.size;
  } catch {
    return null;
  }
  if (size <= 0 || size > limit) return null;

  const hash = createHash('sha1');
  try {
    await new Promise<void>((resolve, reject) => {
      const rs = fs.createReadStream(srcPath);
      rs.on('data', (chunk) => hash.update(chunk));
      rs.on('error', reject);
      rs.on('end', () => resolve());
    });
  } catch {
    return null;
  }

  const id = `${hash.digest('hex')}${safeNormExt(ext)}`;
  const dest = path.join(MEDIA_DIR, id);
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
    fs.copyFileSync(srcPath, dest);
  }
  return { id, size };
}

/** 流式下载一个媒体 URL 并落盘（边写临时文件边算 sha1，支持最高 5GB 且不爆内存）；失败或超限返回 null */
export async function downloadMedia(
  url: string,
  fallbackExt?: string,
  maxBytes: number = MAX_BYTES,
): Promise<DownloadResult | null> {
  const limit = maxBytes > 0 ? Math.min(maxBytes, MAX_BYTES) : MAX_BYTES;
  const ac = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const resetIdle = (ms: number) => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ac.abort(), ms);
  };

  let tmpPath: string | null = null;
  let ws: fs.WriteStream | null = null;
  try {
    resetIdle(30_000);
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok || !res.body) return null;

    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > limit) return null;

    fs.mkdirSync(MEDIA_DIR, { recursive: true });
    tmpPath = path.join(MEDIA_DIR, `.tmp-${Date.now()}-${randomBytes(6).toString('hex')}`);
    ws = fs.createWriteStream(tmpPath);
    const hash = createHash('sha1');
    const reader = res.body.getReader();
    let written = 0;

    while (true) {
      resetIdle(60_000);
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      written += value.byteLength;
      if (written > limit) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        ws.destroy();
        ws = null;
        try {
          fs.rmSync(tmpPath, { force: true });
        } catch {
          /* ignore */
        }
        tmpPath = null;
        return null;
      }
      hash.update(value);
      if (!ws.write(value)) {
        await new Promise<void>((resolve, reject) => {
          ws!.once('drain', resolve);
          ws!.once('error', reject);
        });
      }
    }

    await new Promise<void>((resolve, reject) => {
      ws!.once('error', reject);
      ws!.end(() => resolve());
    });
    ws = null;

    if (written === 0) {
      fs.rmSync(tmpPath, { force: true });
      tmpPath = null;
      return null;
    }

    const ext = extFromUrl(url, res.headers.get('content-type'), fallbackExt);
    const id = `${hash.digest('hex')}${safeNormExt(ext)}`;
    const finalPath = path.join(MEDIA_DIR, id);
    if (fs.existsSync(finalPath)) {
      fs.rmSync(tmpPath, { force: true });
    } else {
      fs.renameSync(tmpPath, finalPath);
    }
    tmpPath = null;
    return { id, size: written };
  } catch {
    return null;
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (ws) {
      try {
        ws.destroy();
      } catch {
        /* ignore */
      }
    }
    if (tmpPath) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
}
