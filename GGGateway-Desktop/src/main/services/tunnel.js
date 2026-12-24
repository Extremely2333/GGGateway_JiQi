'use strict';
// Cloudflare Tunnel support for desktop.
// The iOS build ships a custom Cap'n Proto-over-HTTP/2 tunnel client
// (CloudflareTunnelProtocol.swift / CloudflareTunnelClient.swift). On Windows/Linux we keep the
// same token-based workflow but delegate the edge protocol to Cloudflare's official `cloudflared`
// binary, which offers identical behaviour (token auth, remote-managed ingress, auto reconnect).

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const util = require('../util');

const TOKEN_REGEX = /(?:^|[\s="'])(eyJ[A-Za-z0-9+/_-]{16,}={0,2})(?:$|[\s"'])/;

function decodeBase64Flexible(encoded) {
  let cleaned = String(encoded || '').trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  const rem = cleaned.length % 4;
  if (rem === 2) cleaned += '==';
  else if (rem === 3) cleaned += '=';
  else if (rem === 1) return null;
  try { return Buffer.from(cleaned, 'base64'); } catch { return null; }
}

function extractRawToken(input) {
  const trimmed = String(input || '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('eyJ') && !/\s/.test(trimmed)) return trimmed;
  const m = TOKEN_REGEX.exec(trimmed);
  return m ? m[1] : null;
}

function parseToken(input) {
  const raw = extractRawToken(input);
  if (!raw) { const e = new Error('未识别到有效的 Cloudflare Tunnel Token。'); e.code = 'INVALID_TOKEN'; throw e; }
  const bytes = decodeBase64Flexible(raw);
  if (!bytes) { const e = new Error('Cloudflare Tunnel Token 的 Base64 格式无效。'); e.code = 'INVALID_TOKEN'; throw e; }
  let obj;
  try { obj = JSON.parse(bytes.toString('utf8')); } catch { throw Object.assign(new Error('Cloudflare Tunnel Token 内容不是有效的 JSON。'), { code: 'INVALID_TOKEN' }); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw Object.assign(new Error('Cloudflare Tunnel Token 内容不是有效的 JSON。'), { code: 'INVALID_TOKEN' });
  const accountTag = typeof obj.a === 'string' ? obj.a.trim() : '';
  const tunnelID = typeof obj.t === 'string' ? obj.t.trim() : '';
  const secretB64 = typeof obj.s === 'string' ? obj.s.trim() : '';
  const endpoint = typeof obj.e === 'string' ? obj.e.trim() : '';
  if (!accountTag || !tunnelID || !secretB64) throw Object.assign(new Error('Cloudflare Tunnel Token 缺少必要字段（a / t / s）。'), { code: 'INVALID_TOKEN' });
  if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(tunnelID)) {
    throw Object.assign(new Error('Cloudflare Tunnel Token 中的隧道 ID 格式无效。'), { code: 'INVALID_TOKEN' });
  }
  const secret = decodeBase64Flexible(secretB64);
  if (!secret || !secret.length) throw Object.assign(new Error('Cloudflare Tunnel Token 中的密钥无效。'), { code: 'INVALID_TOKEN' });
  return { accountTag, tunnelID, tunnelSecret: secret, endpoint, rawToken: raw };
}

function envBinaryName() { return process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'; }

function isExecutableFile(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

function findInPath(name) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name.endsWith(ext.toLowerCase()) || ext === '' ? name : name + ext);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function bundledBinaryCandidates() {
  const name = envBinaryName();
  const out = [];
  try {
    if (process.resourcesPath) {
      out.push(path.join(process.resourcesPath, 'bin', name));
      out.push(path.join(process.resourcesPath, 'bin', 'cloudflared'));
      out.push(path.join(process.resourcesPath, 'cloudflared', name));
    }
  } catch { /* ignore */ }
  try {
    // Development tree: <project>/assets/bin/cloudflared(.exe)
    const root = path.join(__dirname, '..', '..', '..');
    out.push(path.join(root, 'assets', 'bin', name));
    out.push(path.join(root, 'assets', 'bin', 'cloudflared'));
  } catch { /* ignore */ }
  return out;
}

function commonInstallCandidates() {
  const out = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    const programData = process.env.ProgramData || 'C:\\ProgramData';
    out.push(path.join(pf86, 'cloudflared', 'cloudflared.exe'));
    out.push(path.join(pf, 'cloudflared', 'cloudflared.exe'));
    if (local) {
      out.push(path.join(local, 'cloudflared', 'cloudflared.exe'));
      out.push(path.join(local, 'Programs', 'cloudflared', 'cloudflared.exe'));
      out.push(path.join(local, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'));
      out.push(path.join(local, 'Microsoft', 'WindowsApps', 'cloudflared.exe'));
    }
    out.push(path.join(programData, 'chocolatey', 'bin', 'cloudflared.exe'));
    const profile = process.env.USERPROFILE || '';
    if (profile) out.push(path.join(profile, 'scoop', 'shims', 'cloudflared.exe'));
  } else {
    out.push(
      '/usr/local/bin/cloudflared', '/usr/bin/cloudflared', '/usr/local/sbin/cloudflared', '/usr/sbin/cloudflared',
      '/opt/homebrew/bin/cloudflared', '/snap/bin/cloudflared', '/opt/cloudflared/cloudflared',
    );
    try {
      const home = os.homedir();
      if (home) out.push(path.join(home, '.local', 'bin', 'cloudflared'));
    } catch { /* ignore */ }
  }
  return out;
}

function findCloudflared({ explicitPath = '', dataDir = '' } = {}) {
  const candidates = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.env.GG_CLOUDFLARED_PATH) candidates.push(process.env.GG_CLOUDFLARED_PATH);
  if (dataDir) {
    candidates.push(path.join(dataDir, 'bin', envBinaryName()));
    candidates.push(path.join(dataDir, 'bin', 'cloudflared'));
  }
  candidates.push(...bundledBinaryCandidates());
  candidates.push(...commonInstallCandidates());
  for (const c of candidates) { if (c && isExecutableFile(c)) return c; }
  const fromPath = findInPath(envBinaryName());
  if (fromPath) return fromPath;
  if (process.platform === 'win32') {
    const fromWhere = findInPath('cloudflared');
    if (fromWhere) return fromWhere;
  }
  return null;
}

function cloudflaredDownloadURL() {
  if (process.env.GG_CLOUDFLARED_DOWNLOAD_URL) return process.env.GG_CLOUDFLARED_DOWNLOAD_URL;
  const arch = process.arch === 'arm64' ? 'arm64' : (process.arch === 'ia32' ? '386' : 'amd64');
  let asset;
  if (process.platform === 'win32') asset = `cloudflared-windows-${arch}.exe`;
  else if (process.platform === 'linux') asset = `cloudflared-linux-${arch}`;
  else if (process.platform === 'darwin') asset = `cloudflared-darwin-${arch}.tgz`;
  else return null;
  return `https://github.com/cloudflare/cloudflared/releases/latest/download/${asset}`;
}

function httpsDownload(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) { reject(new Error('重定向次数过多')); return; }
    let mod;
    try { mod = url.startsWith('http://') ? require('http') : require('https'); } catch (e) { reject(e); return; }
    const req = mod.get(url, { timeout: 120000, headers: { 'User-Agent': 'GGGateway-Desktop' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const next = new URL(res.headers.location, url).toString();
        res.resume();
        httpsDownload(next, dest, redirects + 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      const out = fs.createWriteStream(dest);
      res.pipe(out);
      out.on('finish', () => { out.close(() => resolve(dest)); });
      out.on('error', (e) => { try { out.destroy(); } catch { /* ignore */ } reject(e); });
      res.on('error', reject);
    });
    req.on('timeout', () => { try { req.destroy(new Error('下载超时')); } catch { /* ignore */ } });
    req.on('error', reject);
  });
}

// Auto-provision the official cloudflared binary into <dataDir>/bin when neither a bundled copy
// nor a system install can be found.
async function provisionCloudflared({ dataDir, logger = null, onProgress = null } = {}) {
  if (!dataDir) return null;
  const url = cloudflaredDownloadURL();
  if (!url) return null;
  const dir = path.join(dataDir, 'bin');
  const dest = path.join(dir, envBinaryName());
  const tmp = `${dest}.download`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (onProgress) { try { onProgress('正在下载 cloudflared...'); } catch { /* ignore */ } }
    if (logger) logger.info('Tunnel', `未找到 cloudflared，正在自动下载：${url}`);
    await httpsDownload(url, tmp);
    try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ }
    fs.renameSync(tmp, dest);
    if (process.platform !== 'win32') { try { fs.chmodSync(dest, 0o755); } catch { /* ignore */ } }
    if (!isExecutableFile(dest)) throw new Error('下载的文件不可执行');
    if (logger) logger.info('Tunnel', `cloudflared 已下载到 ${dest}`);
    return dest;
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    if (logger) logger.warn('Tunnel', `自动下载 cloudflared 失败：${e && e.message ? e.message : e}`);
    return null;
  }
}

function cloudflaredVersion(bin) {
  try {
    const r = spawnSync(bin, ['--version'], { timeout: 5000, windowsHide: true, encoding: 'utf8' });
    const text = String((r.stdout || '') + (r.stderr || '')).trim();
    const m = /version\s+([0-9][0-9A-Za-z.\-]*)/i.exec(text);
    return m ? m[1] : (text.split(/\r?\n/)[0] || '').slice(0, 80);
  } catch { return ''; }
}

// cloudflared prints the remote-managed config as a JSON string inside a log line, where quotes
// may be escaped (`config="{\"ingress\":[{\"hostname\":\"xxx\"...}]}"`). Accept both forms.
function parseIngressHostnames(text) {
  const src = String(text || '');
  const m = /\\?"ingress\\?":\s*(\[[^\]]*\])/.exec(src);
  if (m) {
    try {
      const raw = m[1].replace(/\\"/g, '"');
      const ingress = JSON.parse(raw);
      const hosts = [];
      for (const item of ingress) {
        if (item && typeof item.hostname === 'string' && item.hostname && item.hostname !== '*' && !hosts.includes(item.hostname)) hosts.push(item.hostname);
      }
      if (hosts.length) return hosts;
    } catch { /* fall through to the loose matcher */ }
  }
  const hosts = [];
  const re = /\\?"hostname\\?":\s*\\?"([^"\\]+)\\?"/g;
  let mm;
  while ((mm = re.exec(src))) {
    const h = mm[1];
    if (h && h !== '*' && !hosts.includes(h)) hosts.push(h);
  }
  return hosts;
}

const PHASE_LABEL = {
  stopped: '未启动', connecting: '正在连接', connected: '已连接', reconnecting: '正在重连', failed: '连接失败',
};

class CloudflareTunnelManager {
  constructor({ getConfig, logger, dataDir = '', onChange = null }) {
    this.getConfig = getConfig || (() => ({}));
    this.logger = logger || { info() {}, warn() {}, error() {}, debug() {} };
    this.dataDir = dataDir;
    this.onChange = onChange || (() => {});
    this.proc = null;
    this.phase = 'stopped';
    this.location = '';
    this.error = null;
    this.connectedSince = null;
    this.activeConnections = 0;
    this.targetConnections = 0;
    this.connections = new Map(); // connIndex -> { location, id, since }
    this.lastMessage = '';
    this.binaryPath = null;
    this.generation = 0;
    this._restartTimer = null;
    this._stopping = false;
    this._hostnames = [];
    this._buffers = { out: '', err: '' };
  }

  getStatus() {
    return {
      phase: this.phase,
      phaseLabel: PHASE_LABEL[this.phase] || this.phase,
      location: this.location,
      hostnames: this._hostnames.slice(),
      error: this.error,
      connectedSince: this.connectedSince,
      activeConnections: this.activeConnections,
      targetConnections: this.targetConnections,
      lastMessage: this.lastMessage,
      binaryPath: this.binaryPath,
      running: !!this.proc,
    };
  }

  getHostnames() {
    return this._hostnames.slice();
  }

  _emit() {
    try { this.onChange(this.getStatus()); } catch { /* ignore */ }
  }

  _setPhase(phase, error = null) {
    if (this.phase === phase && this.error === error) return;
    this.phase = phase;
    this.error = error;
    this._emit();
  }

  async start(rawToken, connectionCount = 1) {
    const gen = ++this.generation;
    this._clearRestart();
    await this._killCurrent();
    if (gen !== this.generation) return;
    let token;
    try { token = parseToken(rawToken); }
    catch (e) {
      this.phase = 'failed'; this.error = e.message; this.activeConnections = 0; this.targetConnections = 0;
      this._emit();
      throw e;
    }
    const cfg = this.getConfig();
    this.targetConnections = Math.max(1, Math.min(4, Math.trunc(Number(connectionCount) || 1)));
    this.activeConnections = 0;
    this.connections.clear();
    this.location = '';
    this.connectedSince = null;
    this.error = null;
    this.lastMessage = '';
    this._hostnames = [];
    let bin = findCloudflared({ explicitPath: String(cfg.cloudflaredPath || '').trim(), dataDir: this.dataDir });
    if (!bin) {
      // Try to fetch the official binary into <dataDir>/bin automatically.
      this.phase = 'connecting';
      this.lastMessage = '未找到 cloudflared，正在自动下载...';
      this._emit();
      bin = await provisionCloudflared({
        dataDir: this.dataDir, logger: this.logger,
        onProgress: (msg) => { this.lastMessage = msg; this._emit(); },
      });
    }
    if (gen !== this.generation) return;
    if (!bin) {
      this.phase = 'failed';
      this.error = '未找到 cloudflared。已尝试自动下载但失败：请检查网络，或手动安装 Cloudflare 官方 cloudflared 并加入 PATH，或将其放入数据目录的 bin 文件夹（也可在设置中指定路径）。';
      this.binaryPath = null;
      this._emit();
      throw Object.assign(new Error(this.error), { code: 'CLOUDFLARED_NOT_FOUND' });
    }
    this.binaryPath = bin;
    this.phase = 'connecting';
    this._emit();
    this._spawn(bin, token.rawToken, gen, false);
  }

  _spawn(bin, rawToken, gen, isRestart) {
    const cfg = this.getConfig();
    // v0.1.4: cloudflared defaults to QUIC (UDP). On networks that throttle or block UDP the tunnel
    // either crawls or never registers a connection. Force HTTP/2 (TCP) by default, and let advanced
    // users override via `cloudflareTunnelProtocol` ("http2" | "quic" | "auto").
    const rawProtocol = String((cfg && cfg.cloudflareTunnelProtocol) || '').trim().toLowerCase();
    const protocol = ['http2', 'quic', 'auto'].includes(rawProtocol) ? rawProtocol : 'http2';
    const args = ['tunnel', '--no-autoupdate', '--loglevel', 'info', '--protocol', protocol];
    if (String(cfg.upstreamProxyHint || '').trim() && process.env.HTTPS_PROXY) {
      // cloudflared reads HTTPS_PROXY from the environment automatically.
    }
    args.push('run', '--token', rawToken);
    let proc;
    try {
      proc = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, { NO_COLOR: '1' }) });
    } catch (e) {
      this.phase = 'failed'; this.error = `无法启动 cloudflared：${e.message}`; this._emit();
      return;
    }
    this.proc = proc;
    this.binaryPath = bin;
    this._buffers = { out: '', err: '' };
    const onLine = (line) => this._handleLine(line, proc);
    proc.stdout.on('data', (buf) => { this._consume('out', buf, onLine); });
    proc.stderr.on('data', (buf) => { this._consume('err', buf, onLine); });
    proc.on('error', (e) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.phase = 'failed';
      this.error = `cloudflared 进程错误：${e.message}`;
      this._emit();
    });
    proc.on('exit', (code, signal) => {
      if (this.proc === proc) this.proc = null;
      if (gen !== this.generation) return;
      this.activeConnections = 0;
      this.connections.clear();
      if (this._stopping) return;
      const message = this.error || (signal ? `cloudflared 被信号 ${signal} 终止` : `cloudflared 已退出（代码 ${code}）`);
      this.error = message;
      this.logger.warn('Tunnel', `cloudflared 已退出：${message}`);
      if (this.phase === 'connected' || this.phase === 'connecting') {
        // Unexpected exit: schedule an automatic reconnect with backoff.
        this.phase = 'reconnecting';
        this._emit();
        this._restartTimer = setTimeout(() => {
          this._restartTimer = null;
          if (gen !== this.generation || this._stopping) return;
          try { this.start(rawToken, this.targetConnections).catch(() => {}); } catch { /* ignore */ }
        }, 5000);
        if (this._restartTimer.unref) this._restartTimer.unref();
      } else {
        this.phase = 'failed';
        this._emit();
      }
    });
  }

  _consume(which, buf, onLine) {
    this._buffers[which] += buf.toString('utf8');
    let idx;
    while ((idx = this._buffers[which].indexOf('\n')) >= 0) {
      const line = this._buffers[which].slice(0, idx).replace(/\r$/, '');
      this._buffers[which] = this._buffers[which].slice(idx + 1);
      if (line.trim()) onLine(line);
    }
    if (this._buffers[which].length > 16 * 1024) this._buffers[which] = this._buffers[which].slice(-8 * 1024);
  }

  _handleLine(line, proc) {
    if (this.proc && proc && this.proc !== proc) return;
    const text = line.replace(/\x1b\[[0-9;]*m/g, '');
    const lower = text.toLowerCase();
    if (lower.includes('registered tunnel connection')) {
      const locMatch = /location=([a-z0-9-]+)/i.exec(text);
      const idxMatch = /connIndex=(\d+)/i.exec(text);
      const idMatch = /connection\s+([0-9a-f-]{8,})/i.exec(text);
      const idx = idxMatch ? idxMatch[1] : String(this.connections.size);
      const location = locMatch ? locMatch[1] : (this.location || '');
      this.connections.set(idx, { location, id: idMatch ? idMatch[1] : '', since: Date.now() });
      if (location) this.location = location;
      this.activeConnections = this.connections.size;
      if (!this.connectedSince) this.connectedSince = Date.now();
      this.error = null;
      this.phase = 'connected';
      this.lastMessage = text.trim().slice(0, 300);
      this.logger.info('Tunnel', `已注册隧道连接 #${idx}${location ? `（${location}）` : ''}`);
      this._emit();
      return;
    }
    if (lower.includes('unregistered tunnel connection') || lower.includes('lost connection to the edge')) {
      const idxMatch = /connIndex=(\d+)/i.exec(text);
      if (idxMatch) this.connections.delete(idxMatch[1]);
      this.activeConnections = this.connections.size;
      if (this.activeConnections === 0 && this.phase === 'connected') this.phase = 'reconnecting';
      this.lastMessage = text.trim().slice(0, 300);
      this._emit();
      return;
    }
    if (lower.includes('updated to new configuration') || lower.includes('config')) {
      const hosts = parseIngressHostnames(text);
      if (hosts.length) {
        const changed = hosts.length !== this._hostnames.length || hosts.some((h, i) => h !== this._hostnames[i]);
        if (changed) { this._hostnames = hosts; this._emit(); }
      }
      return;
    }
    if (/\b(ERR|error)\b/.test(text) && !lower.includes('level=info')) {
      const msgMatch = /(?:ERR|error)\s+(.*)$/i.exec(text);
      const msg = (msgMatch ? msgMatch[1] : text).trim();
      if (msg) {
        const trimmed = msg.slice(0, 300);
        if (this.error !== trimmed) this.logger.warn('Tunnel', `cloudflared 错误：${trimmed}`);
        this.error = trimmed;
        this.lastMessage = text.trim().slice(0, 300);
        if (this.phase === 'connecting' && /invalid token|unauthorized|failed to unmarshal|token/i.test(msg)) this.phase = 'failed';
        this._emit();
      }
    }
  }

  _clearRestart() {
    if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }
  }

  async _killCurrent() {
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    this._stopping = true;
    try {
      if (process.platform === 'win32') {
        try { spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }); } catch { /* ignore */ }
      } else {
        try { proc.kill('SIGTERM'); } catch { /* ignore */ }
        await new Promise((resolve) => {
          const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } resolve(); }, 1500);
          proc.once('exit', () => { clearTimeout(t); resolve(); });
        });
      }
    } catch { /* ignore */ }
    this._stopping = false;
  }

  async stop() {
    this.generation += 1;
    this._clearRestart();
    await this._killCurrent();
    const had = this.phase !== 'stopped';
    this.phase = 'stopped';
    this.location = '';
    this.error = null;
    this.connectedSince = null;
    this.activeConnections = 0;
    this.targetConnections = 0;
    this.connections.clear();
    this.lastMessage = '';
    this._hostnames = [];
    if (had) this.logger.info('Tunnel', 'Cloudflare Tunnel 已停止');
    this._emit();
  }

  async reconnect() {
    const cfg = this.getConfig();
    const token = String(cfg.cloudflareTunnelToken || '').trim();
    if (!token) return;
    try { await this.start(token, cfg.cloudflareTunnelConnections || 1); } catch { /* status carries the error */ }
  }
}

module.exports = { CloudflareTunnelManager, parseToken, extractRawToken, findCloudflared, cloudflaredVersion, decodeBase64Flexible, PHASE_LABEL, parseIngressHostnames, provisionCloudflared, bundledBinaryCandidates, commonInstallCandidates };
