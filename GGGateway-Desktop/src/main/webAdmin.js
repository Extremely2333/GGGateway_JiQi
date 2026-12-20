'use strict';
// Web admin bridge — serves the existing renderer (src/renderer) as a web page on a
// second localhost port and maps window.gg calls to the same handlers used by IPC.
// The Electron window stays the primary UI; this only adds a browser-accessible entrance.
//
// Security: every /__gg/api/* call needs a session cookie obtained by logging in with the
// gateway's local API key (or an Authorization: Bearer <localAPIKey> header). Bind address
// defaults to 127.0.0.1; publish it through a reverse proxy / instabox-port when needed.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const localkey = require('./gateway/localkey');
const accountsMod = require('./gateway/accounts');
const { sessionHasSAPISID, parseCookieRows, mergeCookies } = accountsMod;

const RENDERER_DIR = path.join(__dirname, '..', 'renderer');
const SESSION_COOKIE = 'gg_web_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024 * 1024; // theme background uploads are base64 (<= 40 MB)

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

const CHANNELS = [
  'bootstrap', 'startService', 'stopService', 'restartService', 'updateConfig',
  'generateLocalKey', 'validateTunnelToken', 'reconnectTunnel', 'openDataDir',
  'addEmptyAccount', 'addAccountWithCookies', 'importAccountCookies', 'updateAccountProfile',
  'deleteAccount', 'setAccountEnabled', 'moveAccountToTop', 'moveAccounts',
  'clearAccountCooldowns', 'clearAllCooldowns', 'clearVerification', 'checkAccountTier',
  'resumeRegionPause', 'openLoginWindow',
  'listBrowsers', 'pickBrowserFile', 'openBrowserLogin', 'cancelBrowserLogin',
  'createSharedKey', 'updateSharedKey', 'deleteSharedKey', 'resetSharedKeyUsage',
  'regenerateSharedKeyCode', 'setSharedKeyEnabled',
  'setModelAlias', 'clearModelAlias',
  'logs', 'exportLogs', 'clearLogs',
  'invocations', 'clearInvocations',
  'rawTrafficList', 'getRawTraffic', 'getRawTrafficByInvocation', 'clearRawTraffic', 'armReplay', 'cancelReplay',
  'quota', 'setQuotaCap', 'restoreQuotaDefault', 'restoreAllQuotaDefaults', 'exportQuota',
  'previewQuotaImport', 'applyQuotaImport',
  'importThemeBackground', 'getThemeBackground', 'listThemeBackgrounds', 'deleteThemeBackground', 'themeCss',
  'storageUsage',
];

let server = null;
let controllerRef = null;
let lastLoginFrame = { w: 0, h: 0 };
const sessions = new Map(); // token -> expiresAt
const sseClients = new Set();
const loginFailures = new Map(); // ip -> { count, resetAt }
const state = { port: 0, host: '' };

function log(msg) {
  try { console.log(`[web-admin] ${msg}`); } catch { /* ignore */ }
  try { controllerRef && controllerRef.logger && controllerRef.logger.info('Web', String(msg)); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseCookies(header) {
  const out = {};
  const raw = String(header || '');
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function expectedKey() {
  const cfg = controllerRef && controllerRef.config ? controllerRef.config : null;
  const key = cfg ? localkey.normalized(cfg.localAPIKey) : '';
  return key && localkey.isValid(key) ? key : '';
}

function isAuthed(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE];
  if (token) {
    const exp = sessions.get(token);
    if (exp && exp > Date.now()) return true;
    if (exp) sessions.delete(token);
  }
  const expected = expectedKey();
  if (!expected) return false;
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    if (localkey.matches(expected, auth.slice(7))) return true;
  }
  return false;
}

function sendJson(res, status, payload, extraHeaders) {
  if (res.headersSent || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload === undefined ? null : payload), 'utf8');
  const headers = Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  }, extraHeaders || {});
  try { res.writeHead(status, headers); res.end(body); } catch { /* ignore */ }
}

function sendHtml(res, status, html) {
  const body = Buffer.from(html, 'utf8');
  try {
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(body);
  } catch { /* ignore */ }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = (status, message) => {
      if (done) return;
      done = true;
      const err = new Error(message);
      err.httpStatus = status;
      reject(err);
    };
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) { fail(413, '请求体过大'); try { req.resume(); } catch { /* ignore */ } return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', (e) => fail(400, e && e.message ? e.message : '读取请求失败'));
    req.on('aborted', () => fail(400, '请求被中断'));
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { const e = new Error('JSON 格式错误'); e.httpStatus = 400; throw e; }
}

// ---------------------------------------------------------------------------
// Pages / shim
// ---------------------------------------------------------------------------

function buildShim() {
  return `(function () {
  'use strict';
  var CHANNELS = ${JSON.stringify(CHANNELS)};
  var api = {};
  for (var i = 0; i < CHANNELS.length; i++) {
    (function (name) {
      api[name] = function (args) {
        return fetch('__gg/api/' + encodeURIComponent(name), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ args: args === undefined ? null : args })
        }).then(function (r) {
          if (r.status === 401) { location.reload(); return { ok: false, error: '未登录或登录已过期' }; }
          return r.json().catch(function () { return { ok: false, error: 'HTTP ' + r.status }; });
        }, function (e) { return { ok: false, error: String(e && e.message ? e.message : e) }; });
      };
    })(CHANNELS[i]);
  }
  api.onServiceChanged = function (cb) {
    if (typeof cb !== 'function' || typeof EventSource === 'undefined') return function () {};
    var es = new EventSource('__gg/events');
    es.addEventListener('service-changed', function () { try { cb({}); } catch (e) { /* ignore */ } });
    return function () { try { es.close(); } catch (e) { /* ignore */ } };
  };
  // The Google login window is an Electron BrowserWindow; signal the web overlay so it can
  // stream that window and forward the user's clicks / keystrokes while the call is pending.
  var rawOpenLogin = api.openLoginWindow;
  api.openLoginWindow = function (args) {
    try { window.dispatchEvent(new CustomEvent('gg:login-open')); } catch (e) { /* ignore */ }
    return rawOpenLogin(args).then(function (res) {
      try { window.dispatchEvent(new CustomEvent('gg:login-close', { detail: res || {} })); } catch (e) { /* ignore */ }
      return res;
    }, function (err) {
      try { window.dispatchEvent(new CustomEvent('gg:login-close', { detail: { error: String(err) } })); } catch (e) { /* ignore */ }
      throw err;
    });
  };
  api.platform = ${JSON.stringify(process.platform)};
  api.isWebAdmin = true;
  api.versions = ${JSON.stringify({
    electron: process.versions.electron || '',
    chrome: process.versions.chrome || '',
    node: process.versions.node || '',
  })};
  window.gg = api;
})();
`;
}

function renderIndexHtml() {
  let html = fs.readFileSync(path.join(RENDERER_DIR, 'index.html'), 'utf8');
  html = html.replace("connect-src 'none'", "connect-src 'self'");
  html = html.replace(
    '<script src="tutorial-content.js"></script>',
    '<script src="__gg/bridge.js"></script>\n  <script src="web-login-ui.js"></script>\n  <script src="tutorial-content.js"></script>'
  );
  return html;
}

function renderLoginHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>GGGateway_JiQi · 管理后台登录</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: #0f1218; color: #e6eaf2; font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
  .card { width: min(420px, 92vw); background: #161b24; border: 1px solid #262e3c; border-radius: 14px;
    padding: 30px 28px 24px; box-shadow: 0 18px 50px rgba(0,0,0,.45); }
  h1 { margin: 0 0 6px; font-size: 20px; font-weight: 650; letter-spacing: .2px; }
  .sub { margin: 0 0 20px; color: #93a0b5; font-size: 13px; line-height: 1.6; }
  label { display: block; font-size: 12px; color: #93a0b5; margin: 0 0 6px; }
  input { width: 100%; padding: 11px 12px; border-radius: 9px; border: 1px solid #2c3647; background: #0f131a;
    color: #e6eaf2; font-size: 14px; outline: none; }
  input:focus { border-color: #6ea8fe; box-shadow: 0 0 0 3px rgba(110,168,254,.18); }
  button { margin-top: 16px; width: 100%; padding: 11px 12px; border: 0; border-radius: 9px; cursor: pointer;
    background: #6ea8fe; color: #0b1220; font-size: 14px; font-weight: 650; }
  button:disabled { opacity: .6; cursor: default; }
  .err { margin-top: 12px; min-height: 18px; color: #ff8b8b; font-size: 12.5px; }
  .hint { margin-top: 16px; color: #7c8799; font-size: 12px; line-height: 1.7; }
  code { background: #0f131a; border: 1px solid #242c3a; border-radius: 5px; padding: 1px 5px; color: #c7d3e6; }
</style>
</head>
<body>
  <form class="card" id="login-form" autocomplete="off">
    <h1>GGGateway_JiQi 管理后台</h1>
    <p class="sub">请输入访问密钥（本地 API Key）进入管理页面。</p>
    <label for="key">访问密钥</label>
    <input id="key" name="key" type="password" placeholder="gemini-..." autofocus>
    <button id="btn" type="submit">进入管理后台</button>
    <div class="err" id="err"></div>
    <div class="hint">密钥保存在网关数据目录的 <code>config.json</code> 的 <code>localAPIKey</code> 字段（VPS 上为 <code>~/.config/GGGateway_JiQi/config.json</code>）。</div>
  </form>
  <script>
    (function () {
      var form = document.getElementById('login-form');
      var input = document.getElementById('key');
      var btn = document.getElementById('btn');
      var err = document.getElementById('err');
      form.addEventListener('submit', function (ev) {
        ev.preventDefault();
        err.textContent = '';
        var key = input.value.trim();
        if (!key) { err.textContent = '请输入访问密钥'; return; }
        btn.disabled = true;
        fetch('__gg/login', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: key })
        }).then(function (r) { return r.json(); }).then(function (d) {
          if (d && d.ok) { location.reload(); return; }
          btn.disabled = false;
          err.textContent = (d && d.error) || '登录失败';
        }).catch(function (e) {
          btn.disabled = false;
          err.textContent = '网络错误：' + String(e && e.message ? e.message : e);
        });
      });
    })();
  </script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Google login window: live view + input forwarding for browser clients
// ---------------------------------------------------------------------------

function getLoginWindow() {
  const c = controllerRef;
  const win = c && c._loginWindow;
  try { if (win && !win.isDestroyed()) return win; } catch { /* ignore */ }
  return null;
}

async function handleLoginViewFrame(req, res) {
  if (!isAuthed(req)) return sendJson(res, 401, { ok: false, error: '未登录' });
  const win = getLoginWindow();
  if (!win) { lastLoginFrame = { w: 0, h: 0 }; return sendJson(res, 200, { ok: true, active: false }); }
  try {
    const img = await win.webContents.capturePage();
    const size = img.getSize();
    if (!size.width || !size.height) return sendJson(res, 200, { ok: true, active: false });
    lastLoginFrame = { w: size.width, h: size.height };
    const jpeg = img.toJPEG(70);
    let title = '';
    try { title = win.getTitle(); } catch { /* ignore */ }
    return sendJson(res, 200, { ok: true, active: true, width: size.width, height: size.height, title, jpeg: jpeg.toString('base64') });
  } catch (e) {
    return sendJson(res, 200, { ok: true, active: false, error: e && e.message ? e.message : String(e) });
  }
}

async function handleLoginViewInput(req, res) {
  if (!isAuthed(req)) return sendJson(res, 401, { ok: false, error: '未登录' });
  const win = getLoginWindow();
  if (!win) return sendJson(res, 200, { ok: true, active: false });
  const body = await readJson(req);
  const events = Array.isArray(body.events) ? body.events : [];
  const wc = win.webContents;
  let cw = 0;
  let ch = 0;
  try { const sz = win.getContentSize(); cw = sz[0]; ch = sz[1]; } catch { /* ignore */ }
  const fw = lastLoginFrame.w || cw || 1;
  const fh = lastLoginFrame.h || ch || 1;
  const sx = cw ? cw / fw : 1;
  const sy = ch ? ch / fh : 1;
  const SPECIAL_KEYS = {
    Backspace: 'Backspace', Enter: 'Enter', Tab: 'Tab', Escape: 'Escape', Delete: 'Delete',
    ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown',
    Home: 'Home', End: 'End',
  };
  for (const ev of events.slice(0, 64)) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.kind === 'click') {
      const x = Math.round(Number(ev.x) * sx);
      const y = Math.round(Number(ev.y) * sy);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const px = Math.max(0, Math.min(cw || fw, x));
      const py = Math.max(0, Math.min(ch || fh, y));
      const button = ev.button === 'right' ? 'right' : 'left';
      try {
        wc.sendInputEvent({ type: 'mouseMove', x: px, y: py });
        wc.sendInputEvent({ type: 'mouseDown', x: px, y: py, button, clickCount: 1 });
        wc.sendInputEvent({ type: 'mouseUp', x: px, y: py, button, clickCount: 1 });
      } catch { /* ignore */ }
    } else if (ev.kind === 'key') {
      const keyCode = SPECIAL_KEYS[String(ev.key || '')];
      if (!keyCode) continue;
      try {
        wc.sendInputEvent({ type: 'keyDown', keyCode });
        wc.sendInputEvent({ type: 'keyUp', keyCode });
      } catch { /* ignore */ }
    } else if (ev.kind === 'char') {
      const chStr = String(ev.ch || '').slice(0, 4);
      if (!chStr) continue;
      try { wc.sendInputEvent({ type: 'char', keyCode: chStr }); } catch { /* ignore */ }
    } else if (ev.kind === 'insert') {
      const text = String(ev.text || '').slice(0, 4000);
      if (text) { try { wc.insertText(text); } catch { /* ignore */ } }
    }
  }
  return sendJson(res, 200, { ok: true, active: true });
}

function handleLoginViewClose(req, res) {
  if (!isAuthed(req)) return sendJson(res, 401, { ok: false, error: '未登录' });
  const win = getLoginWindow();
  if (win) { try { win.close(); } catch { /* ignore */ } }
  return sendJson(res, 200, { ok: true });
}

// Pull the Google cookies out of the persistent login partition and turn them into an
// account. Works even after the login window has been closed, because the session
// `persist:gg-login` keeps its cookies on disk.
async function saveLoginSessionAccount(opts) {
  const c = controllerRef;
  if (!c || !c.pool) throw new Error('服务尚未就绪');
  const { session } = require('electron');
  const win = getLoginWindow();
  const ses = win ? win.webContents.session : session.fromPartition('persist:gg-login');

  let all = [];
  try { all = await ses.cookies.get({}); } catch { all = []; }
  const isGoogleDomain = (d) => {
    const s = String(d || '').replace(/^\./, '').toLowerCase();
    return s === 'google.com' || s.endsWith('.google.com');
  };
  const filtered = all.filter((ck) => isGoogleDomain(ck.domain));
  const rows = filtered.map((ck) => ({
    name: ck.name,
    value: ck.value,
    domain: ck.domain,
    path: ck.path || '/',
    expirationDate: typeof ck.expirationDate === 'number' ? ck.expirationDate : (ck.session ? null : undefined),
    secure: ck.secure !== false,
    httpOnly: !!ck.httpOnly,
  }));
  const parsed = parseCookieRows(rows);
  const dedup = mergeCookies(parsed, []);
  if (!dedup.length) throw new Error('登录会话里没有找到 Google Cookie，请先点「网页登录添加」完成登录。');
  if (!sessionHasSAPISID({ cookies: dedup })) {
    throw new Error('登录会话里没有有效的 Google 登录 Cookie（缺少 SAPISID），请重新登录并等待跳转到 aistudio 后再保存。');
  }

  let email = '';
  try {
    const acctRes = await ses.fetch('https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard');
    const text = await acctRes.text();
    const m = /"([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})"/.exec(text);
    if (m) email = m[1];
  } catch { /* ignore */ }
  if (!email && win) {
    try {
      const pageEmail = await win.webContents.executeJavaScript(
        "(() => { const el = document.querySelector('[data-email]'); return el ? el.getAttribute('data-email') : ''; })()"
      );
      if (typeof pageEmail === 'string') email = pageEmail.trim();
    } catch { /* ignore */ }
  }
  if (!email && opts && typeof opts.email === 'string') email = opts.email.trim();

  let authUserIndex = '0';
  if (win) {
    try {
      const url = win.webContents.getURL() || '';
      const m = /\/u\/(\d+)(?:\/|$)/.exec(new URL(url).pathname);
      if (m) authUserIndex = m[1];
    } catch { /* ignore */ }
  }

  const wantLabel = opts && typeof opts.label === 'string' ? opts.label.trim() : '';
  const existing = email
    ? c.pool.list().find((a) => a.session && String(a.session.email || '').toLowerCase() === email.toLowerCase())
    : null;
  let acct;
  let added = false;
  if (existing) {
    acct = c.pool.applyLoginCookies(existing.id, dedup, authUserIndex, email || existing.session.email || '');
    log(`已用登录会话刷新账号[${acct.label}]，Cookie ${dedup.length} 条`);
  } else {
    acct = c.pool.addAccount(wantLabel || email || 'Google 账号', { cookies: dedup, authUserIndex, email });
    c.pool.updateSession(acct.id, { cookies: dedup, authUserIndex, email });
    added = true;
    log(`已通过登录会话添加账号[${acct.label}]，Cookie ${dedup.length} 条`);
  }
  try { c.server && c.server.notifyPoolChanged && c.server.notifyPoolChanged(); } catch { /* ignore */ }
  if (!acct) throw new Error('保存账号失败');
  return {
    added,
    updated: !added,
    account: {
      id: acct.id,
      label: acct.label,
      email: (acct.session && acct.session.email) || email,
      cookieCount: dedup.length,
      hasLogin: sessionHasSAPISID(acct.session || {}),
    },
  };
}

async function handleLoginViewSave(req, res) {
  if (!isAuthed(req)) return sendJson(res, 401, { ok: false, error: '未登录' });
  const body = await readJson(req);
  try {
    const result = await saveLoginSessionAccount(body || {});
    return sendJson(res, 200, Object.assign({ ok: true }, result));
  } catch (e) {
    return sendJson(res, 200, { ok: false, error: e && e.message ? e.message : String(e) });
  }
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function handleLogin(req, res) {
  const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
  const now = Date.now();
  const rec = loginFailures.get(ip);
  if (rec && rec.resetAt > now && rec.count >= 12) {
    return sendJson(res, 429, { ok: false, error: '尝试次数过多，请稍后再试' });
  }
  const body = await readJson(req);
  const expected = expectedKey();
  const candidate = body && body.key != null ? String(body.key) : '';
  if (expected && localkey.matches(expected, candidate)) {
    loginFailures.delete(ip);
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, now + SESSION_TTL_MS);
    // prune expired sessions
    for (const [t, exp] of sessions) if (exp <= now) sessions.delete(t);
    const cookie = `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
    log(`管理后台登录成功（${ip}）`);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie });
  }
  const cur = rec && rec.resetAt > now ? rec : { count: 0, resetAt: now + 5 * 60 * 1000 };
  cur.count += 1;
  loginFailures.set(ip, cur);
  await new Promise((r) => setTimeout(r, 400));
  return sendJson(res, 200, { ok: false, error: '访问密钥不正确' });
}

function handleLogout(req, res) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SESSION_COOKIE]) sessions.delete(cookies[SESSION_COOKIE]);
  return sendJson(res, 200, { ok: true }, { 'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` });
}

function handleEvents(req, res) {
  if (!isAuthed(req)) { return sendJson(res, 401, { ok: false, error: '未登录' }); }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  try { res.write(': connected\n\n'); } catch { /* ignore */ }
  sseClients.add(res);
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 25000);
  const cleanup = () => { clearInterval(ping); sseClients.delete(res); };
  req.on('close', cleanup);
  res.on('close', cleanup);
}

async function handleApi(req, res, handlers, name) {
  if (!isAuthed(req)) return sendJson(res, 401, { ok: false, error: '未登录或登录已过期' });
  const fn = Object.prototype.hasOwnProperty.call(handlers, name) ? handlers[name] : null;
  if (typeof fn !== 'function') return sendJson(res, 404, { ok: false, error: `未知操作：${name}` });
  const body = await readJson(req);
  const args = body && body.args !== undefined ? body.args : undefined;
  try {
    const data = await fn(args);
    return sendJson(res, 200, { ok: true, data });
  } catch (e) {
    return sendJson(res, 200, { ok: false, error: e && e.message ? e.message : String(e) });
  }
}

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { rel = pathname; }
  if (rel === '/' || rel === '/index.html') {
    if (!isAuthed(req)) return sendHtml(res, 200, renderLoginHtml());
    try { return sendHtml(res, 200, renderIndexHtml()); } catch (e) { return sendHtml(res, 500, 'renderer missing'); }
  }
  if (rel === '/__gg/bridge.js') {
    const body = Buffer.from(buildShim(), 'utf8');
    try {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
      res.end(body);
    } catch { /* ignore */ }
    return;
  }
  if (rel.startsWith('/__gg/')) return sendJson(res, 404, { ok: false, error: 'not found' });
  const base = path.resolve(RENDERER_DIR);
  const target = path.resolve(base, '.' + (rel.startsWith('/') ? rel : '/' + rel));
  if (target !== base && !target.startsWith(base + path.sep)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
  if (path.basename(target).startsWith('.')) return sendJson(res, 404, { ok: false, error: 'not found' });
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) return sendJson(res, 404, { ok: false, error: 'not found' });
    const ext = path.extname(target).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'no-cache' };
    try { res.writeHead(200, headers); } catch { return; }
    const stream = fs.createReadStream(target);
    stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
    stream.pipe(res);
  });
}

async function handleRequest(req, res, handlers) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return sendJson(res, 400, { ok: false, error: 'bad request' }); }
  const pathname = url.pathname;
  const method = (req.method || 'GET').toUpperCase();

  if (pathname === '/__gg/health') return sendJson(res, 200, { ok: true, service: 'gggateway-web-admin' });
  if (pathname === '/__gg/login' && method === 'POST') return handleLogin(req, res);
  if (pathname === '/__gg/logout' && method === 'POST') return handleLogout(req, res);
  if (pathname === '/__gg/events' && method === 'GET') return handleEvents(req, res);
  if (pathname === '/__gg/login-view/frame' && method === 'GET') return handleLoginViewFrame(req, res);
  if (pathname === '/__gg/login-view/input' && method === 'POST') return handleLoginViewInput(req, res);
  if (pathname === '/__gg/login-view/close' && method === 'POST') return handleLoginViewClose(req, res);
  if (pathname === '/__gg/login-view/save' && method === 'POST') return handleLoginViewSave(req, res);
  if (pathname.startsWith('/__gg/api/') && method === 'POST') {
    let name;
    try { name = decodeURIComponent(pathname.slice('/__gg/api/'.length)); } catch { name = ''; }
    return handleApi(req, res, handlers, name);
  }
  if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
  return serveStatic(req, res, pathname);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function notify(channel, payload) {
  if (channel !== 'gg:service-changed') return;
  let msg;
  try { msg = `event: service-changed\ndata: ${JSON.stringify(payload || {})}\n\n`; } catch { msg = 'event: service-changed\ndata: {}\n\n'; }
  for (const res of sseClients) { try { res.write(msg); } catch { /* ignore */ } }
}

function start(opts) {
  if (server) return state;
  controllerRef = opts.controller || null;
  const handlers = opts.handlers || {};
  const port = Number(process.env.GG_WEB_PORT || (opts && opts.port) || 18081);
  const host = process.env.GG_WEB_BIND || '127.0.0.1';
  const srv = http.createServer((req, res) => {
    handleRequest(req, res, handlers).catch((e) => {
      try { sendJson(res, e && e.httpStatus ? e.httpStatus : 500, { ok: false, error: e && e.message ? e.message : String(e) }); } catch { /* ignore */ }
    });
  });
  // openLoginWindow keeps its HTTP request pending while the user logs in; disable the
  // request-receive timeout so long logins are not cut off.
  srv.requestTimeout = 0;
  srv.headersTimeout = 0;
  srv.on('error', (e) => { log(`启动失败：${e && e.message ? e.message : e}`); });
  srv.listen(port, host, () => {
    state.port = port;
    state.host = host;
    log(`管理后台已启动：http://${host}:${port}`);
  });
  server = srv;
  return state;
}

function stop() {
  for (const res of sseClients) { try { res.end(); } catch { /* ignore */ } }
  sseClients.clear();
  sessions.clear();
  if (server) {
    try { server.close(); } catch { /* ignore */ }
    try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch { /* ignore */ }
    server = null;
  }
}

module.exports = { start, stop, notify, state };
