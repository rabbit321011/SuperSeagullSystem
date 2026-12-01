import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { runRpc, type RpcRequest } from './api/index.js';
import type { Ctx } from './api/types.js';
import { findKey } from './config.js';
import { isValidMediaId, mediaPath, mimeOf } from './media.js';
import { log, logErr } from './util.js';

const MAX_BODY = 8 * 1024 * 1024;
const ADMIN_REQUIRED_PERMISSION = 10;
const ADMIN_COOKIE = 'sss_admin_session';
const ADMIN_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const adminSessions = new Map<string, { rawKey: string; exp: number }>();

const AUTH_RATE_WINDOW_MS = 60 * 1000;
const AUTH_RATE_MAX_FAILS = 8;
const authFailByIp = new Map<string, number[]>();

function getClientIp(req: http.IncomingMessage): string {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0]!.trim();
  }
  const xri = req.headers['x-real-ip'];
  if (typeof xri === 'string' && xri.trim()) {
    return xri.trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function getRateLimitRetrySec(ip: string): number {
  const now = Date.now();
  const list = authFailByIp.get(ip);
  if (!list || list.length === 0) return 0;
  const fresh = list.filter((ts) => now - ts < AUTH_RATE_WINDOW_MS);
  if (fresh.length === 0) {
    authFailByIp.delete(ip);
    return 0;
  }
  if (fresh.length !== list.length) authFailByIp.set(ip, fresh);
  if (fresh.length >= AUTH_RATE_MAX_FAILS) {
    const waitMs = AUTH_RATE_WINDOW_MS - (now - fresh[0]!);
    return Math.max(1, Math.ceil(waitMs / 1000));
  }
  return 0;
}

function recordAuthFailure(ip: string): void {
  const now = Date.now();
  if (authFailByIp.size > 5000 && !authFailByIp.has(ip)) {
    for (const [k, v] of authFailByIp) {
      if (v.every((ts) => now - ts >= AUTH_RATE_WINDOW_MS)) authFailByIp.delete(k);
    }
  }
  const list = (authFailByIp.get(ip) ?? []).filter((ts) => now - ts < AUTH_RATE_WINDOW_MS);
  list.push(now);
  authFailByIp.set(ip, list);
}

function parseCookie(header: string | undefined, name: string): string {
  if (!header) return '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return '';
}

function isLoopbackHost(host: string): boolean {
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host);
}

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function getAuthedAdminKey(ctx: Ctx, req: http.IncomingMessage): string | null {
  const host = String(req.headers.host ?? '').toLowerCase();
  const proxied = Boolean(req.headers['x-forwarded-for'] || req.headers['x-real-ip']);
  if (!proxied && isLoopbackAddress(req.socket.remoteAddress) && host && isLoopbackHost(host)) {
    const adminKey = ctx.cfg.keys.find((k) => k.permission === ADMIN_REQUIRED_PERMISSION);
    if (adminKey) return `${adminKey.id}:${adminKey.secret}`;
  }
  const token = parseCookie(req.headers.cookie, ADMIN_COOKIE);
  if (!token) return null;
  const sess = adminSessions.get(token);
  if (!sess) return null;
  if (Date.now() > sess.exp) {
    adminSessions.delete(token);
    return null;
  }
  const found = findKey(ctx.cfg, sess.rawKey);
  if (!found || found.permission !== ADMIN_REQUIRED_PERMISSION) {
    adminSessions.delete(token);
    return null;
  }
  return sess.rawKey;
}

function renderAdminLoginHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>SuperSeagull 管理台登录</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #0f172a; color: #e2e8f0; font-family: system-ui, -apple-system, sans-serif; padding: 16px; }
  .card { width: 100%; max-width: 380px; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 28px 24px; box-shadow: 0 20px 40px rgba(0,0,0,.35); }
  h1 { margin: 0 0 8px; font-size: 20px; }
  p { margin: 0 0 20px; font-size: 13px; color: #94a3b8; line-height: 1.5; }
  input { width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 14px; outline: none; }
  input:focus { border-color: #38bdf8; }
  button { width: 100%; margin-top: 14px; padding: 10px 14px; border: 0; border-radius: 8px; background: #0284c7; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
  button:hover { background: #0369a1; }
  button:disabled { opacity: .6; cursor: not-allowed; }
  .err { margin-top: 12px; font-size: 13px; color: #f87171; min-height: 18px; }
</style>
</head>
<body>
  <form class="card" id="f">
    <h1>SuperSeagull 管理台</h1>
    <p>仅限权限为 10 的 Key 访问（格式：id:secret）</p>
    <input id="k" type="password" placeholder="请输入管理 Key，例如 dev:..." autocomplete="current-password" required />
    <button id="b" type="submit">验证并进入</button>
    <div class="err" id="e"></div>
  </form>
  <script>
    const form = document.getElementById('f');
    const inp = document.getElementById('k');
    const btn = document.getElementById('b');
    const err = document.getElementById('e');
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      err.textContent = '';
      btn.disabled = true;
      try {
        const res = await fetch('/admin/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: inp.value.trim() }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          err.textContent = (data.error && data.error.message) || '验证失败';
          return;
        }
        location.reload();
      } catch (e) {
        err.textContent = '网络错误，请稍后重试';
      } finally {
        btn.disabled = false;
      }
    });
  </script>
</body>
</html>`;
}

function reply(res: http.ServerResponse, code: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  try {
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      // 终端是从 file:// 打开的，跨源调用要放开；只监听 127.0.0.1，外部够不到
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'POST, OPTIONS',
    });
    res.end(body);
  } catch {
    /* 连接已被对端关闭，忽略 */
  }
}

export function createServer(ctx: Ctx): http.Server {
  return http.createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      reply(res, 204, {});
      return;
    }

    // 管理台登录校验（仅限 permission === 10 的 Key，单 IP 每分钟最多 8 次失败机会）
    if (req.method === 'POST' && req.url === '/admin/login') {
      const ip = getClientIp(req);
      const retrySec = getRateLimitRetrySec(ip);
      if (retrySec > 0) {
        reply(res, 429, {
          ok: false,
          error: { code: 'RATE_LIMITED', message: `尝试次数过多，请 ${retrySec} 秒后再试` },
        });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size <= 4096) chunks.push(chunk);
      });
      req.on('end', () => {
        if (size > 4096) {
          reply(res, 413, { ok: false, error: { code: 'TOO_LARGE', message: 'request too large' } });
          return;
        }
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        } catch {
          reply(res, 400, { ok: false, error: { code: 'BAD_JSON', message: '请求格式错误' } });
          return;
        }
        const rawKey = typeof body.key === 'string' ? body.key.trim() : '';
        const found = findKey(ctx.cfg, rawKey);
        if (!found) {
          recordAuthFailure(ip);
          reply(res, 401, { ok: false, error: { code: 'BAD_KEY', message: 'Key 无效，请检查 id:secret' } });
          return;
        }
        if (found.permission !== ADMIN_REQUIRED_PERMISSION) {
          recordAuthFailure(ip);
          reply(res, 403, {
            ok: false,
            error: { code: 'FORBIDDEN', message: `权限不足（当前 ${found.permission}，管理台仅限权限 = ${ADMIN_REQUIRED_PERMISSION} 的 Key）` },
          });
          return;
        }
        const token = crypto.randomBytes(32).toString('hex');
        adminSessions.set(token, { rawKey, exp: Date.now() + ADMIN_SESSION_TTL_MS });
        const payload = JSON.stringify({ ok: true, id: found.id, permission: found.permission });
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(payload),
          'set-cookie': `${ADMIN_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ADMIN_SESSION_TTL_MS / 1000)}`,
        });
        res.end(payload);
      });
      return;
    }

    if (req.method === 'POST' && req.url === '/admin/logout') {
      const token = parseCookie(req.headers.cookie, ADMIN_COOKIE);
      if (token) adminSessions.delete(token);
      const payload = JSON.stringify({ ok: true });
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(payload),
        'set-cookie': `${ADMIN_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
      });
      res.end(payload);
      return;
    }

    // 账号管理页面（本机 loopback 自动注入权限=10的 key；外部访问需先通过 /admin/login 验证权限=10）
    if (req.method === 'GET' && (req.url === '/' || req.url === '/admin' || req.url === '/admin.html')) {
      const authedKey = getAuthedAdminKey(ctx, req);
      if (!authedKey) {
        const loginBuf = Buffer.from(renderAdminLoginHtml(), 'utf8');
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': loginBuf.length,
          'cache-control': 'no-store',
        });
        res.end(loginBuf);
        return;
      }
      const htmlPath = path.resolve(process.cwd(), 'admin.html');
      fs.readFile(htmlPath, 'utf8', (err, html) => {
        if (res.writableEnded || res.destroyed) return;
        if (err) {
          reply(res, 404, { ok: false, error: { code: 'NO_ADMIN', message: 'admin.html not found' } });
          return;
        }
        const out = html.replace('__AUTO_RPC_KEY__', () => authedKey);
        const buf = Buffer.from(out, 'utf8');
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': buf.length,
          'cache-control': 'no-store',
        });
        res.end(buf);
      });
      return;
    }

    // 媒体文件：终端直接 <img src="http://127.0.0.1:3100/media/<id>">
    const m = /^\/media\/([^/?#]+)$/.exec(req.url ?? '');
    if (m && req.method === 'GET') {
      let id = '';
      try {
        id = decodeURIComponent(m[1] ?? '');
      } catch {
        reply(res, 400, { ok: false, error: { code: 'BAD_ID', message: 'bad media id' } });
        return;
      }
      if (!isValidMediaId(id)) {
        reply(res, 400, { ok: false, error: { code: 'BAD_ID', message: 'bad media id' } });
        return;
      }
      const file = mediaPath(id);
      fs.stat(file, (err, st) => {
        if (res.writableEnded || res.destroyed) return;
        if (err || !st.isFile()) {
          reply(res, 404, { ok: false, error: { code: 'NO_MEDIA', message: 'media not found' } });
          return;
        }
        res.writeHead(200, {
          'content-type': mimeOf(id),
          'content-length': st.size,
          'access-control-allow-origin': '*',
          'x-content-type-options': 'nosniff',
          'cache-control': 'public, max-age=86400',
        });
        const stream = fs.createReadStream(file);
        stream.on('error', () => {
          if (!res.destroyed) res.destroy();
        });
        req.on('close', () => {
          if (!stream.destroyed) stream.destroy();
        });
        stream.pipe(res);
      });
      return;
    }

    var isDs = (req.url === '/ds');
    if (req.method !== 'POST' || (!isDs && req.url !== '/rpc')) {
      reply(res, 404, {
        ok: false,
        error: { code: 'NOT_FOUND', message: 'POST /rpc only' },
      });
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;

    req.on('error', () => {
      tooLarge = true;
    });

    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        tooLarge = true;
        reply(res, 413, {
          ok: false,
          error: { code: 'TOO_LARGE', message: 'request body too large' },
        });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (tooLarge) return;
      let body: RpcRequest;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RpcRequest;
      } catch {
        reply(res, 400, {
          ok: false,
          error: { code: 'BAD_JSON', message: 'body is not valid JSON' },
        });
        return;
      }

      // DeepSeek 转发：浏览器里直连会被 CORS 挡，这里代发一次
      if (isDs) {
        const key = String((body as Record<string, unknown>).key ?? '');
        const payload = (body as Record<string, unknown>).payload;
        if (!key || !payload) {
          reply(res, 400, { ok: false, error: { code: 'DS_BAD', message: 'need key + payload' } });
          return;
        }
        fetch('https://api.deepseek.com/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(120000),
        })
          .then(async (r) => {
            const text = await r.text();
            log('[ds] ' + r.status + ' ' + text.slice(0, 200));
            if (res.writableEnded || res.destroyed) return;
            res.writeHead(r.status, {
              'content-type': 'application/json; charset=utf-8',
              'access-control-allow-origin': '*',
            });
            res.end(text);
          })
          .catch((e) => {
            logErr('[ds] 转发失败', e);
            reply(res, 502, { ok: false, error: { code: 'DS_UPSTREAM', message: String(e) } });
          });
        return;
      }

      const ip = getClientIp(req);
      const retrySec = getRateLimitRetrySec(ip);
      if (retrySec > 0) {
        reply(res, 429, {
          ok: false,
          error: { code: 'RATE_LIMITED', message: `鉴权失败次数过多，请 ${retrySec} 秒后再试` },
        });
        return;
      }

      runRpc(ctx, body)
        .then((out) => {
          if (!out.ok && (out.error.code === 'NO_KEY' || out.error.code === 'BAD_KEY')) {
            recordAuthFailure(ip);
          }
          reply(res, 200, out);
        })
        .catch((e: unknown) => {
          logErr('rpc crashed:', e);
          reply(res, 500, {
            ok: false,
            error: { code: 'INTERNAL', message: String(e) },
          });
        });
    });
  });
}

export function listen(ctx: Ctx): http.Server {
  const server = createServer(ctx);
  server.on('error', (e) => {
    logErr('[server] http error:', e);
  });
  server.listen(ctx.cfg.port, '0.0.0.0', () => {
    log(`data layer listening on http://0.0.0.0:${ctx.cfg.port}/rpc (local: http://127.0.0.1:${ctx.cfg.port}/)`);
  });
  return server;
}
