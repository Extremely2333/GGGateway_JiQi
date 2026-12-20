'use strict';
// External-browser Google login.
//
// Google refuses to sign in inside embedded Chromium ("此浏览器或应用可能不安全"), so the desktop
// app can hand the login over to a real browser installed on the machine. The chosen browser is
// started with an isolated temporary profile plus a DevTools port; once the user finished signing
// in, the Google cookies are read through the DevTools protocol and saved as an account.
//
// Only Chromium-based browsers (Chrome / Edge / Brave / Vivaldi / Opera / Chromium) expose the
// DevTools protocol; Firefox and Safari are detected but reported as unsupported.

const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_MESSAGE_BYTES = 64 * 1024 * 1024;

const SAPISID_NAMES = new Set(['SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID']);

function isGoogleCookieDomain(domain) {
  const d = String(domain || '').trim().toLowerCase().replace(/^\./, '');
  if (!d) return false;
  return d === 'google.com' || d.endsWith('.google.com')
    || d === 'gstatic.com' || d.endsWith('.gstatic.com')
    || d === 'googleusercontent.com' || d.endsWith('.googleusercontent.com');
}

// ---------------------------------------------------------------------------
// Browser detection
// ---------------------------------------------------------------------------

const DEFINITIONS = [
  {
    id: 'chrome', name: 'Google Chrome', kind: 'chromium', exe: 'chrome.exe',
    win: ['Google\\Chrome\\Application\\chrome.exe'],
    linux: ['google-chrome', 'google-chrome-stable', '/opt/google/chrome/chrome'],
    mac: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
  },
  {
    id: 'edge', name: 'Microsoft Edge', kind: 'chromium', exe: 'msedge.exe',
    win: ['Microsoft\\Edge\\Application\\msedge.exe'],
    linux: ['microsoft-edge', 'microsoft-edge-stable'],
    mac: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
  },
  {
    id: 'brave', name: 'Brave', kind: 'chromium', exe: 'brave.exe',
    win: ['BraveSoftware\\Brave-Browser\\Application\\brave.exe'],
    linux: ['brave-browser', 'brave'],
    mac: ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
  },
  {
    id: 'vivaldi', name: 'Vivaldi', kind: 'chromium', exe: 'vivaldi.exe',
    win: ['Vivaldi\\Application\\vivaldi.exe'],
    linux: ['vivaldi'],
    mac: ['/Applications/Vivaldi.app/Contents/MacOS/Vivaldi'],
  },
  {
    id: 'opera', name: 'Opera', kind: 'chromium', exe: 'opera.exe',
    win: ['Programs\\Opera\\opera.exe', 'Opera\\opera.exe'],
    linux: ['opera'],
    mac: ['/Applications/Opera.app/Contents/MacOS/Opera'],
  },
  {
    id: 'opera-gx', name: 'Opera GX', kind: 'chromium', exe: 'opera.exe',
    win: ['Programs\\Opera GX\\opera.exe', 'Opera GX\\opera.exe'],
    linux: [],
    mac: ['/Applications/Opera GX.app/Contents/MacOS/Opera GX'],
  },
  {
    id: 'chromium', name: 'Chromium', kind: 'chromium', exe: 'chrome.exe',
    win: ['Chromium\\Application\\chrome.exe'],
    linux: ['chromium', 'chromium-browser'],
    mac: ['/Applications/Chromium.app/Contents/MacOS/Chromium'],
  },
  {
    id: 'firefox', name: 'Mozilla Firefox', kind: 'firefox', exe: 'firefox.exe',
    win: ['Mozilla Firefox\\firefox.exe'],
    linux: ['firefox', 'firefox-esr'],
    mac: ['/Applications/Firefox.app/Contents/MacOS/firefox'],
  },
];

function windowsBaseDirs() {
  const names = ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'LOCALAPPDATA'];
  const out = [];
  for (const name of names) {
    const value = process.env[name];
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

function isExecutableFile(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

function pathDirs() {
  const raw = process.env.PATH || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  return raw.split(sep).map((p) => p.trim()).filter(Boolean);
}

function findInPath(name) {
  if (!name) return null;
  if (name.includes('/') || name.includes('\\')) return isExecutableFile(name) ? name : null;
  for (const dir of pathDirs()) {
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
    if (process.platform === 'win32' && !/\.exe$/i.test(name)) {
      const exe = path.join(dir, `${name}.exe`);
      if (isExecutableFile(exe)) return exe;
    }
  }
  return null;
}

function regQuery(args) {
  return new Promise((resolve) => {
    try {
      execFile('reg', args, { windowsHide: true, timeout: 4000, encoding: 'utf8' }, (err, stdout) => {
        if (err || !stdout) { resolve(null); return; }
        const m = /REG_SZ\s+([^\r\n]+)/i.exec(stdout);
        resolve(m ? m[1].trim().replace(/^"(.*)"$/, '$1') : null);
      });
    } catch { resolve(null); }
  });
}

async function windowsRegistryPaths(exes) {
  const out = new Map();
  if (process.platform !== 'win32') return out;
  const roots = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths',
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
  ];
  const unique = Array.from(new Set(exes || []));
  await Promise.all(unique.map(async (exe) => {
    for (const root of roots) {
      const found = await regQuery(['query', `${root}\\${exe}`, '/ve']);
      if (found && isExecutableFile(found)) { out.set(exe, found); return; }
    }
  }));
  return out;
}

async function windowsDefaultBrowser() {
  if (process.platform !== 'win32') return null;
  const progId = await regQuery([
    'query', 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice', '/v', 'ProgId',
  ]);
  if (!progId) return null;
  const lower = progId.toLowerCase();
  if (lower.includes('chrome')) return 'chrome';
  if (lower.includes('msedge') || lower.includes('edge')) return 'edge';
  if (lower.includes('brave')) return 'brave';
  if (lower.includes('vivaldi')) return 'vivaldi';
  if (lower.includes('opera')) return lower.includes('gx') ? 'opera-gx' : 'opera';
  if (lower.includes('chromium')) return 'chromium';
  if (lower.includes('firefox')) return 'firefox';
  return null;
}

function candidatesFor(def, registryPaths) {
  const out = [];
  if (process.platform === 'win32') {
    for (const base of windowsBaseDirs()) {
      for (const rel of def.win || []) out.push(path.join(base, rel));
    }
    const fromRegistry = registryPaths && registryPaths.get(def.exe);
    if (fromRegistry) out.push(fromRegistry);
  } else if (process.platform === 'darwin') {
    for (const p of def.mac || []) out.push(p);
  } else {
    for (const p of def.linux || []) {
      if (p.startsWith('/')) out.push(p);
      else {
        const found = findInPath(p);
        if (found) out.push(found);
      }
    }
    for (const extra of [`${os.homedir()}/.local/bin`, '/usr/local/bin', '/usr/bin', '/snap/bin', '/opt/bin']) {
      for (const p of def.linux || []) {
        if (!p.startsWith('/')) out.push(path.join(extra, p));
      }
    }
  }
  return out;
}

function describeExecutable(filePath) {
  const p = String(filePath || '').trim();
  if (!p) return null;
  const base = path.basename(p).toLowerCase();
  let def = null;
  if (/chrome\.exe$|^chrome$|google chrome/.test(base)) def = DEFINITIONS.find((d) => d.id === 'chrome');
  else if (/msedge\.exe$|^msedge$|microsoft edge/.test(base)) def = DEFINITIONS.find((d) => d.id === 'edge');
  else if (/brave/.test(base)) def = DEFINITIONS.find((d) => d.id === 'brave');
  else if (/vivaldi/.test(base)) def = DEFINITIONS.find((d) => d.id === 'vivaldi');
  else if (/opera/.test(base)) def = DEFINITIONS.find((d) => d.id === (base.includes('gx') ? 'opera-gx' : 'opera'));
  else if (/chromium/.test(base)) def = DEFINITIONS.find((d) => d.id === 'chromium');
  else if (/firefox/.test(base)) def = DEFINITIONS.find((d) => d.id === 'firefox');
  const kind = def ? def.kind : (/firefox|librewolf|waterfox/.test(base) ? 'firefox' : 'chromium');
  return {
    id: def ? def.id : 'custom',
    name: def ? def.name : path.basename(p),
    kind,
    path: p,
    supported: kind === 'chromium',
    isDefault: false,
    source: 'manual',
  };
}

async function detectBrowsers() {
  const found = new Map();
  for (const def of DEFINITIONS) {
    for (const candidate of candidatesFor(def, null)) {
      if (isExecutableFile(candidate)) { found.set(def.id, candidate); break; }
    }
  }
  // Registry fallback only when no Chromium browser was found in the standard locations
  // (custom install paths). Keeps the common case free of extra process spawns.
  const hasChromium = Array.from(found.keys()).some((id) => {
    const def = DEFINITIONS.find((d) => d.id === id);
    return def && def.kind === 'chromium';
  });
  if (!hasChromium) {
    const registryPaths = await windowsRegistryPaths(DEFINITIONS.map((d) => d.exe));
    for (const def of DEFINITIONS) {
      if (found.has(def.id)) continue;
      const p = registryPaths.get(def.exe);
      if (p && isExecutableFile(p)) found.set(def.id, p);
    }
  }
  const defaultId = await windowsDefaultBrowser();
  const seen = new Set();
  const out = [];
  for (const def of DEFINITIONS) {
    const candidate = found.get(def.id);
    if (!candidate) continue;
    let real = candidate;
    try { real = fs.realpathSync(candidate); } catch { /* keep */ }
    const key = real.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: def.id, name: def.name, kind: def.kind, path: candidate,
      supported: def.kind === 'chromium', isDefault: defaultId === def.id, source: 'detected',
    });
  }
  return out;
}

function resolveBrowser({ browserPath = '', browserId = '', browsers = null } = {}) {
  const p = String(browserPath || '').trim();
  if (p) {
    if (!isExecutableFile(p)) throw new Error(`浏览器可执行文件不存在：${p}`);
    return describeExecutable(p);
  }
  const list = Array.isArray(browsers) ? browsers : null;
  const id = String(browserId || '').trim();
  if (id && list) {
    const hit = list.find((b) => b.id === id);
    if (hit) return hit;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Minimal WebSocket client (DevTools protocol transport)
// ---------------------------------------------------------------------------

class MiniWebSocket {
  constructor(url) {
    this.url = String(url);
    this.socket = null;
    this.open = false;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.pending = new Map();
    this.nextId = 0;
    this.onClose = null;
    this.onError = null;
  }

  connect(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let handshakeDone = false;
      let headerBuf = Buffer.alloc(0);
      let u;
      try { u = new URL(this.url); } catch (e) { reject(new Error(`调试端口地址无效：${this.url}`)); return; }
      const port = Number(u.port || 80);
      const key = crypto.randomBytes(16).toString('base64');
      const expected = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
      const socket = net.connect({ host: u.hostname, port });
      this.socket = socket;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { socket.destroy(); } catch { /* ignore */ }
        reject(new Error('连接浏览器调试端口超时'));
      }, timeoutMs);
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket.destroy(); } catch { /* ignore */ }
        reject(err);
      };
      socket.on('connect', () => {
        const req = [
          `GET ${u.pathname}${u.search} HTTP/1.1`,
          `Host: ${u.host}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '', '',
        ].join('\r\n');
        socket.write(req);
      });
      socket.on('data', (chunk) => {
        if (handshakeDone) { this._onData(chunk); return; }
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const idx = headerBuf.indexOf('\r\n\r\n');
        if (idx < 0) {
          if (headerBuf.length > 65536) fail(new Error('调试端口握手响应过大'));
          return;
        }
        const head = headerBuf.slice(0, idx).toString('latin1');
        const rest = headerBuf.slice(idx + 4);
        if (!/^HTTP\/1\.1 101/i.test(head)) { fail(new Error(`调试端口握手失败：${head.split('\r\n')[0]}`)); return; }
        const m = /sec-websocket-accept:\s*(\S+)/i.exec(head);
        if (!m || m[1] !== expected) { fail(new Error('调试端口握手校验失败')); return; }
        handshakeDone = true;
        this.open = true;
        if (!settled) { settled = true; clearTimeout(timer); resolve(this); }
        if (rest.length) this._onData(rest);
      });
      socket.on('error', (e) => {
        if (!settled) { fail(e); return; }
        if (this.onError) { try { this.onError(e); } catch { /* ignore */ } }
      });
      socket.on('close', () => {
        this.open = false;
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error('调试端口连接已关闭'));
        }
        this.pending.clear();
        if (this.onClose) { try { this.onClose(); } catch { /* ignore */ } }
      });
    });
  }

  _onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const hi = this.buffer.readUInt32BE(2);
        const lo = this.buffer.readUInt32BE(6);
        if (hi !== 0) { this.close(); return; }
        len = lo;
        offset = 10;
      }
      let maskKey = null;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        maskKey = this.buffer.slice(offset, offset + 4);
        offset += 4;
      }
      if (this.buffer.length < offset + len) return;
      let payload = this.buffer.slice(offset, offset + len);
      if (maskKey) {
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ maskKey[i & 3];
        payload = unmasked;
      }
      this.buffer = this.buffer.slice(offset + len);
      this._handleFrame(fin, opcode, payload);
      if (!this.open) return;
    }
  }

  _handleFrame(fin, opcode, payload) {
    switch (opcode) {
      case 0x0:
        this.fragments.push(payload);
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > MAX_WS_MESSAGE_BYTES) { this.close(); return; }
        if (fin) {
          const full = Buffer.concat(this.fragments);
          this.fragments = [];
          this.fragmentBytes = 0;
          this._emitMessage(full);
        }
        return;
      case 0x1:
      case 0x2:
        if (fin) { this._emitMessage(payload); return; }
        this.fragments = [payload];
        this.fragmentBytes = payload.length;
        return;
      case 0x8:
        this.close();
        return;
      case 0x9:
        this._sendFrame(0xA, payload);
        return;
      case 0xA:
      default:
    }
  }

  _emitMessage(payload) {
    let msg = null;
    try { msg = JSON.parse(payload.toString('utf8')); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      entry.reject(new Error(`${entry.method} 失败：${msg.error.message || JSON.stringify(msg.error)}`));
      return;
    }
    entry.resolve(msg.result || {});
  }

  _sendFrame(opcode, payload) {
    if (!this.socket || !this.open) return;
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ''), 'utf8');
    const mask = crypto.randomBytes(4);
    let header;
    if (body.length < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | body.length;
    } else if (body.length < 65536) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(body.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeUInt32BE(0, 2);
      header.writeUInt32BE(body.length, 6);
    }
    header[0] = 0x80 | opcode;
    const masked = Buffer.allocUnsafe(body.length);
    for (let i = 0; i < body.length; i += 1) masked[i] = body[i] ^ mask[i & 3];
    try { this.socket.write(Buffer.concat([header, mask, masked])); } catch { /* ignore */ }
  }

  send(text) { this._sendFrame(0x1, Buffer.from(String(text), 'utf8')); }

  request(method, params = {}, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      if (!this.open) { reject(new Error('调试端口连接未建立')); return; }
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    if (!this.socket) return;
    try { this._sendFrame(0x8, Buffer.alloc(0)); } catch { /* ignore */ }
    try { this.socket.destroy(); } catch { /* ignore */ }
    this.open = false;
  }
}

// ---------------------------------------------------------------------------
// DevTools helpers
// ---------------------------------------------------------------------------

function httpGetJson(url, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { if (size < 8 * 1024 * 1024) { chunks.push(c); size += c.length; } });
      res.on('end', () => {
        if (res.statusCode !== 200) { reject(new Error(`HTTP ${res.statusCode}`)); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function readCookies(port, version) {
  const endpoints = [];
  if (version && version.webSocketDebuggerUrl) endpoints.push({ url: version.webSocketDebuggerUrl, method: 'Storage.getCookies' });
  try {
    const list = await httpGetJson(`http://127.0.0.1:${port}/json/list`, 4000);
    for (const target of Array.isArray(list) ? list : []) {
      if (target && target.type === 'page' && target.webSocketDebuggerUrl) {
        endpoints.push({ url: target.webSocketDebuggerUrl, method: 'Network.getAllCookies' });
      }
    }
  } catch { /* ignore */ }
  let lastError = null;
  for (const ep of endpoints) {
    const ws = new MiniWebSocket(ep.url);
    try {
      await ws.connect(5000);
      const result = await ws.request(ep.method, {}, 10000);
      const cookies = result && Array.isArray(result.cookies) ? result.cookies : [];
      if (cookies.length || ep.method === 'Storage.getCookies') return cookies;
    } catch (e) {
      lastError = e;
    } finally {
      try { ws.close(); } catch { /* ignore */ }
    }
  }
  if (lastError) throw lastError;
  return [];
}

function cookieRows(cdpCookies, domainFilter = isGoogleCookieDomain) {
  const rows = [];
  for (const c of cdpCookies || []) {
    if (!c || !c.name || typeof c.value !== 'string') continue;
    if (!domainFilter(c.domain)) continue;
    rows.push({
      name: c.name,
      value: c.value,
      domain: String(c.domain || '').startsWith('.') ? c.domain : `.${c.domain}`,
      path: c.path || '/',
      expirationDate: typeof c.expires === 'number' && c.expires > 0 ? c.expires : undefined,
      secure: c.secure !== false,
      httpOnly: !!c.httpOnly,
    });
  }
  return rows;
}

function authUserIndexFromURL(rawURL) {
  try {
    const u = new URL(rawURL);
    if (u.hostname !== 'aistudio.google.com') return null;
    const m = /^\/u\/(\d+)(?:\/|$)/.exec(u.pathname);
    if (m) return m[1];
    return u.pathname.startsWith('/prompts') ? '0' : null;
  } catch { return null; }
}

function isReadyPageURL(rawURL) {
  try {
    const u = new URL(rawURL);
    const host = u.hostname.toLowerCase();
    if (host === 'aistudio.google.com') return u.pathname.includes('/prompts') || u.pathname === '/';
    if (host === 'myaccount.google.com') return true;
    if (host === 'accounts.google.com') {
      return /\/ListAccounts|\/ManageAccount|\/signin\/v3\/signin\/passive/i.test(rawURL);
    }
    return false;
  } catch { return false; }
}

async function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (process.platform === 'win32' && child.pid) {
    await new Promise((resolve) => {
      try {
        execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 6000 }, () => resolve());
      } catch { resolve(); }
    });
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 1500));
  try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* ignore */ }
}

async function removeDir(dir) {
  if (!dir) return;
  for (let i = 0; i < 6; i += 1) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 400));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Login session
// ---------------------------------------------------------------------------

async function runBrowserLogin({
  browserPath, browserName = '', kind = 'chromium', startURL,
  profileDir, timeoutMs = 15 * 60 * 1000, pollIntervalMs = 1200, onStatus = () => {}, signal = null,
  onDebuggerReady = null,
  // Test hooks (defaults are the production Google rules).
  hooks = null,
}) {
  const readyURL = hooks && typeof hooks.readyURL === 'function' ? hooks.readyURL : isReadyPageURL;
  const cookieDomain = hooks && typeof hooks.cookieDomain === 'function' ? hooks.cookieDomain : isGoogleCookieDomain;
  const sapisidNames = hooks && hooks.sapisidNames instanceof Set ? hooks.sapisidNames : SAPISID_NAMES;
  if (!browserPath) throw new Error('未指定浏览器');
  if (kind !== 'chromium') {
    throw new Error('该浏览器不支持自动读取登录信息，请使用 Chrome / Edge 等 Chromium 内核浏览器，或改用「粘贴 Cookie 添加」。');
  }
  if (!startURL) throw new Error('缺少登录地址');
  fs.mkdirSync(profileDir, { recursive: true });
  const port = await findFreePort();
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-features=Translate,MediaRouter,OptimizationHints',
    '--window-size=540,820',
    '--new-window',
    startURL,
  ];
  let child = null;
  let exited = false;
  let abortHandler = null;
  try {
    child = spawn(browserPath, args, { stdio: 'ignore', windowsHide: false });
    child.on('exit', () => { exited = true; });
    child.on('error', () => { exited = true; });
    if (signal) {
      abortHandler = () => { try { child.kill(); } catch { /* ignore */ } };
      if (signal.aborted) abortHandler();
      else signal.addEventListener('abort', abortHandler, { once: true });
    }

    // Wait for the DevTools endpoint.
    const deadlineStart = Date.now() + 25000;
    let version = null;
    while (Date.now() < deadlineStart) {
      if (signal && signal.aborted) return { cancelled: true, reason: '已取消登录' };
      if (exited) return { cancelled: true, reason: '浏览器已关闭' };
      try { version = await httpGetJson(`http://127.0.0.1:${port}/json/version`, 1500); if (version) break; } catch { /* retry */ }
      await sleep(400);
    }
    if (!version) {
      return { cancelled: true, reason: `浏览器未能启动调试端口（${browserName || browserPath}）。请确认该浏览器为 Chromium 内核，或改用「粘贴 Cookie 添加」。` };
    }
    if (typeof onDebuggerReady === 'function') {
      try { await onDebuggerReady(port, version); } catch { /* ignore */ }
    }

    const deadline = Date.now() + timeoutMs;
    let announcedWaiting = false;
    while (Date.now() < deadline) {
      if (signal && signal.aborted) return { cancelled: true, reason: '已取消登录' };
      if (exited) return { cancelled: true, reason: '浏览器已关闭' };
      let list = [];
      try { list = await httpGetJson(`http://127.0.0.1:${port}/json/list`, 3000); } catch { list = []; }
      const pages = (Array.isArray(list) ? list : []).filter((t) => t && t.type === 'page' && typeof t.url === 'string');
      const readyPage = pages.find((t) => readyURL(t.url));
      let cookies = [];
      try { cookies = await readCookies(port, version); } catch { cookies = []; }
      const hasSapisid = cookies.some((c) => sapisidNames.has(c.name) && cookieDomain(c.domain));
      if (hasSapisid && readyPage) {
        const rows = cookieRows(cookies, cookieDomain);
        if (rows.length) {
          onStatus('登录完成，已读取 Cookie');
          return {
            cancelled: false,
            cookies: rows,
            authUserIndex: authUserIndexFromURL(readyPage.url) || '0',
            browserName: browserName || browserPath,
          };
        }
      }
      if (!announcedWaiting && hasSapisid) {
        announcedWaiting = true;
        onStatus('已检测到登录 Cookie，等待页面跳回 AI Studio…');
      }
      await sleep(pollIntervalMs);
    }
    return { cancelled: true, reason: '等待登录超时（15 分钟），请重试。' };
  } finally {
    if (signal && abortHandler) { try { signal.removeEventListener('abort', abortHandler); } catch { /* ignore */ } }
    try { await killProcessTree(child); } catch { /* ignore */ }
    await sleep(300);
    try { await removeDir(profileDir); } catch { /* ignore */ }
  }
}

module.exports = {
  DEFINITIONS,
  MiniWebSocket,
  detectBrowsers,
  describeExecutable,
  resolveBrowser,
  runBrowserLogin,
  readCookies,
  cookieRows,
  isGoogleCookieDomain,
  authUserIndexFromURL,
  isReadyPageURL,
  findFreePort,
};
