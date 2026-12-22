'use strict';
// LocalHTTPServer.swift port — local HTTP gateway (OpenAI Chat Completions + Gemini native).

const http = require('http');
const crypto = require('crypto');
const os = require('os');
const util = require('../util');
const { sessionHasSAPISID } = require('./accounts');
const localkey = require('./localkey');
const { clientErrorPayload, inferProtocolKind } = require('./errors');
const modelsMod = require('./models');
const { entryFrom, entryAdd, entryRequiredTier } = require('./catalog');
const converters = require('./converters');
const wire = require('./wire');
const { UpstreamCaptureCollector, ResponseCaptureBuffer } = require('./capture');
const { InvocationTrace, createRequestRecord, limitText, sanitizeDetail } = require('./trace');
const { GeminiGroundingMetadata } = require('./grounding');
const { allowsModel, allowsAccount } = require('./sharedKeys');
const { contextLimitRejection } = require('./contextLimit');
const { mkError } = require('./upstream');

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const SSE_KEEPALIVE_INTERVAL_MS = 25000;
const SSE_PRE_HEADER_KEEPALIVE_MS = 12000;
const PRE_HEADER_DELAY_MIN_MS = 5000;
const PRE_HEADER_DELAY_MAX_MS = 30000;
const TUNNEL_ORIGIN_HEADER = 'x-gg-tunnel-origin';

function httpErr(status, message) {
  const e = new Error(message);
  e.httpStatus = status;
  return e;
}

function abortErr() {
  const e = new Error('aborted');
  e.name = 'AbortError';
  e.code = 'ABORT_ERR';
  return e;
}

function isAbortError(e) {
  return !!e && (e.name === 'AbortError' || e.code === 'ABORT_ERR');
}

const STATUS_TEXT = {
  200: 'OK', 204: 'No Content', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found',
  408: 'Request Timeout', 413: 'Content Too Large', 417: 'Expectation Failed', 429: 'Too Many Requests',
  431: 'Request Header Fields Too Large', 500: 'Internal Server Error', 502: 'Bad Gateway',
  503: 'Service Unavailable', 504: 'Gateway Timeout', 529: 'Overloaded',
};
function statusText(code) { return STATUS_TEXT[code] || 'Error'; }

function corsHeaders(origin) {
  if (origin == null) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': '*, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Expose-Headers': 'Retry-After',
    Vary: 'Origin',
  };
}

// ---------------- LocalBrowserAccess ----------------

function isPrivateLANIPv4(host) {
  const parts = String(host).split('.');
  if (parts.length !== 4) return false;
  const octets = [];
  for (const part of parts) {
    if (!part.length || part.length > 3 || !/^[0-9]+$/.test(part)) return false;
    if (part.length > 1 && part[0] === '0') return false;
    const v = parseInt(part, 10);
    if (v < 0 || v > 255) return false;
    octets.push(v);
  }
  const [a, b] = octets;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

function isAllowedHost(host, port, allowLANAccess) {
  const portSuffix = `:${port}`;
  let hostname;
  if (host.endsWith(portSuffix)) hostname = host.slice(0, -portSuffix.length);
  else if (port === 80) hostname = host;
  else return false;
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]') return true;
  return !!allowLANAccess && isPrivateLANIPv4(hostname);
}

function isWebOrigin(origin) {
  const s = String(origin || '');
  if (!s || s.includes(',')) return false;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 33 || c > 126) return false; }
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (!u.hostname || u.username || u.password || u.search || u.hash) return false;
    const afterScheme = s.slice(u.protocol.length + 2);
    return afterScheme === u.host;
  } catch { return false; }
}

function isLoopbackAddress(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

// Host names that may arrive through the Cloudflare tunnel: cloudflared forwards requests from
// loopback with the public hostname in the Host header (unlike the mobile apps' embedded tunnel
// client, which rewrites Host to 127.0.0.1:<port>).
function isTunnelHost(host, tunnelHostnames) {
  const raw = String(host || '').trim().toLowerCase();
  if (!raw) return false;
  const m = /^([a-z0-9]([a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:]+\])(?::(\d{1,5}))?$/.exec(raw);
  if (!m) return false;
  if (m[3] !== undefined) { const p = Number(m[3]); if (!(p >= 1 && p <= 65535)) return false; }
  const name = m[1];
  if (name === 'localhost' || name === '127.0.0.1' || name === '[::1]') return true;
  if (Array.isArray(tunnelHostnames) && tunnelHostnames.length) {
    return tunnelHostnames.some((h) => String(h || '').trim().toLowerCase() === name);
  }
  // Hostnames are not known until cloudflared logs its ingress config; while tunnel mode is on the
  // request still has to pass API-key auth (owner keyless access is disabled with the tunnel on).
  return true;
}

// Returns allowed origin (for CORS) or null. Throws httpErr(status, message).
function browserOrigin(headers, version, port, hasAPIKey, allowLANAccess, opts = {}) {
  const host = headers.host !== undefined ? String(headers.host).toLowerCase() : undefined;
  if (host !== undefined) {
    const tunnelOk = !!opts.tunnelEnabled && isTunnelHost(host, opts.tunnelHostnames);
    if (!isAllowedHost(host, port, allowLANAccess) && !tunnelOk) {
      throw httpErr(403, allowLANAccess ? 'Host is not allowed' : 'Only loopback hosts are allowed');
    }
  } else if (version === '1.1') {
    throw httpErr(400, 'Missing Host header');
  }
  const origin = headers.origin !== undefined ? String(headers.origin) : undefined;
  const site = headers['sec-fetch-site'] !== undefined ? String(headers['sec-fetch-site']).toLowerCase() : undefined;
  let sameOrigin;
  if (origin !== undefined) {
    if (host === undefined) sameOrigin = false;
    else {
      const normalizedHost = (port === 80 && host.endsWith(':80')) ? host.slice(0, -3) : host;
      const lowerOrigin = origin.toLowerCase();
      sameOrigin = lowerOrigin === `http://${normalizedHost}` || lowerOrigin === `https://${normalizedHost}`;
    }
  } else {
    sameOrigin = !(site === 'cross-site' || site === 'same-site');
  }
  if (sameOrigin) return null;
  if (!hasAPIKey || origin === undefined || !(origin === 'null' || isWebOrigin(origin))) {
    throw httpErr(403, 'Cross-origin request denied');
  }
  return origin;
}

function preferredLANIPv4() {
  try {
    const ifaces = os.networkInterfaces();
    const candidates = [];
    for (const [name, addrs] of Object.entries(ifaces || {})) {
      for (const addr of addrs || []) {
        const family = typeof addr.family === 'string' ? addr.family : (addr.family === 4 ? 'IPv4' : '');
        if (family !== 'IPv4' || addr.internal) continue;
        if (!isPrivateLANIPv4(addr.address)) continue;
        let priority = 3;
        if (name === 'en0') priority = 0;
        else if (name.startsWith('en')) priority = 1;
        else if (name.startsWith('bridge')) priority = 2;
        candidates.push({ priority, name, ip: addr.address });
      }
    }
    candidates.sort((a, b) => (a.priority - b.priority) || a.name.localeCompare(b.name) || a.ip.localeCompare(b.ip));
    return candidates.length ? candidates[0].ip : null;
  } catch { return null; }
}

// ---------------- GatewayRoutePath ----------------

function collapseSlashes(path) {
  let out = '';
  let previousSlash = false;
  for (const ch of path) {
    if (ch === '/') { if (!previousSlash) out += '/'; previousSlash = true; }
    else { out += ch; previousSlash = false; }
  }
  if (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

function isGeminiModelListPath(collapsed) {
  const segments = collapsed.split('/').filter((s) => s.length > 0);
  if (segments.length < 2) return false;
  for (let i = segments.length - 2; i >= 0; i--) {
    if (segments[i] === 'v1beta') return true;
    if (segments[i] === 'v1') return false;
  }
  return false;
}

function isValidModelSegment(seg) {
  return seg.length > 0 && !seg.includes('/') && !seg.includes(':');
}

function rewriteGeminiAction(collapsed) {
  let action;
  if (collapsed.endsWith(':streamGenerateContent')) action = 'streamGenerateContent';
  else if (collapsed.endsWith(':generateContent')) action = 'generateContent';
  else return null;
  const lastSlash = collapsed.lastIndexOf('/');
  if (lastSlash < 0) return null;
  const tail = collapsed.slice(lastSlash + 1);
  const model = tail.slice(0, tail.length - (action.length + 1));
  if (!isValidModelSegment(model)) return null;
  const prefix = collapsed.slice(0, lastSlash);
  if (prefix.endsWith('/v1beta/models')) return `/v1beta/models/${model}:${action}`;
  if (prefix.endsWith('/v1/models')) return `/v1/models/${model}:${action}`;
  if (prefix.endsWith('/models')) return `/v1beta/models/${model}:${action}`;
  return null;
}

function canonicalPath(rawPath, compatible) {
  if (!compatible || !String(rawPath).startsWith('/')) return rawPath;
  const collapsed = collapseSlashes(rawPath);
  if (collapsed.endsWith('/models')) return isGeminiModelListPath(collapsed) ? '/v1beta/models' : '/v1/models';
  if (collapsed.endsWith('/chat/completions')) return '/v1/chat/completions';
  const rewritten = rewriteGeminiAction(collapsed);
  if (rewritten) return rewritten;
  return collapsed;
}

function parseGeminiAction(path) {
  const prefixes = ['/v1beta/models/', '/v1/models/'];
  for (const prefix of prefixes) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    for (const [suffix, isStream] of [[':streamGenerateContent', true], [':generateContent', false]]) {
      if (!rest.endsWith(suffix)) continue;
      const model = rest.slice(0, rest.length - suffix.length);
      if (!isValidModelSegment(model)) return null;
      let decoded = model;
      try { decoded = decodeURIComponent(model); } catch { decoded = model; }
      return { model: decoded, isStream };
    }
  }
  return null;
}

function formatSanitizedHeaders(headers) {
  const keys = Object.keys(headers || {}).filter((k) => k.toLowerCase() !== TUNNEL_ORIGIN_HEADER).sort();
  const text = keys.map((k) => `${k}: ${headers[k] == null ? '' : headers[k]}`).join('\n');
  return sanitizeDetail(text);
}

// ---------------- AsyncChannel (single-consumer pull channel with timeout) ----------------

class AsyncChannel {
  constructor(iterator) {
    this.iterator = iterator;
    this.buffer = [];
    this.done = false;
    this.error = null;
    this.waiters = [];
    this.pumping = false;
    this.cancelled = false;
  }

  _pump() {
    if (this.pumping || this.done || this.cancelled) return;
    this.pumping = true;
    let p;
    try { p = this.iterator.next(); } catch (e) { this.pumping = false; this.error = e; this._wake(); return; }
    Promise.resolve(p).then((r) => {
      this.pumping = false;
      if (this.cancelled) return;
      if (r.done) this.done = true;
      else this.buffer.push(r.value);
      this._wake();
    }, (e) => {
      this.pumping = false;
      if (this.cancelled) return;
      this.error = e || new Error('stream error');
      this._wake();
    });
  }

  _wake() {
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) { try { w(); } catch { /* ignore */ } }
  }

  next(timeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const cleanup = () => { if (timer) { clearTimeout(timer); timer = null; } };
      const attempt = () => {
        if (settled) return true;
        if (this.buffer.length) { settled = true; cleanup(); resolve({ kind: 'value', value: this.buffer.shift() }); return true; }
        if (this.error) { const e = this.error; this.error = null; settled = true; cleanup(); reject(e); return true; }
        if (this.done) { settled = true; cleanup(); resolve({ kind: 'done' }); return true; }
        return false;
      };
      if (attempt()) return;
      const waiter = () => { attempt(); };
      this.waiters.push(waiter);
      if (timeoutMs != null) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          this.waiters = this.waiters.filter((w) => w !== waiter);
          resolve({ kind: 'timeout' });
        }, Math.max(0, timeoutMs));
        if (timer.unref) timer.unref();
      }
      this._pump();
    });
  }

  cancel() {
    this.cancelled = true;
    this._wake();
    try { if (this.iterator && typeof this.iterator.return === 'function') this.iterator.return(); } catch { /* ignore */ }
  }
}

// ---------------- LocalHTTPServer ----------------

class LocalHTTPServer {
  constructor({
    getConfig, pool, upstream, signer = null, sharedKeys, invocations, rawTraffic, quota = null,
    replayStore, logger, catalogPersistence = null, getTunnelHostnames = null,
    keepaliveTiming = null,
  }) {
    this.getConfig = getConfig || (() => ({}));
    this.getTunnelHostnames = typeof getTunnelHostnames === 'function' ? getTunnelHostnames : (() => []);
    // Test-only timing override: { preHeaderDelayMs, intervalMs }. Production reads the delay from
    // config (preHeaderKeepaliveDelayMs) and always uses the 25 s idle interval.
    const timing = keepaliveTiming && typeof keepaliveTiming === 'object' ? keepaliveTiming : null;
    this._keepaliveTiming = timing ? {
      preHeaderDelayMs: Number.isFinite(Number(timing.preHeaderDelayMs)) ? Math.max(1, Math.trunc(Number(timing.preHeaderDelayMs))) : null,
      intervalMs: Number.isFinite(Number(timing.intervalMs)) ? Math.max(1, Math.trunc(Number(timing.intervalMs))) : null,
    } : null;
    this.pool = pool;
    this.upstream = upstream;
    this.signer = signer;
    this.sharedKeys = sharedKeys;
    this.invocations = invocations;
    this.rawTraffic = rawTraffic;
    this.quota = quota;
    this.replayStore = replayStore;
    this.logger = logger || { info() {}, warn() {}, error() {}, debug() {} };
    this.catalogPersistence = catalogPersistence;

    this.isRunning = false;
    this.isStarting = false;
    this.boundPort = Number(this.getConfig().port) || 18080;
    this.lanAddress = null;
    this.lastError = null;
    this.startedAt = null;
    this.liveInvocations = [];
    this.invocationTraces = new Map();
    this.tunnelOriginToken = crypto.randomBytes(32).toString('hex');

    this.httpServer = null;
    this.httpServerV6 = null;
    this.listenerId = null;
    this.listenPort = this.boundPort;
    this.networkingEnabled = false;

    this.cachedCatalogs = this._loadCatalogCache();
    this.requestedCatalogs = new Set();
    this.pendingCatalogs = new Set();
    this.catalogTask = null;
    this._startupWaiters = [];
  }

  // ---------------- Catalog cache ----------------

  _loadCatalogCache() {
    try {
      const data = this.catalogPersistence && this.catalogPersistence.load ? this.catalogPersistence.load() : null;
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        const out = {};
        for (const [id, c] of Object.entries(data)) {
          if (c && typeof c === 'object' && Array.isArray(c.models)) {
            out[id] = { revision: c.revision || null, authUserIndex: c.authUserIndex != null ? String(c.authUserIndex) : null, models: c.models };
          }
        }
        return out;
      }
    } catch { /* ignore */ }
    return {};
  }

  _saveCatalogCache() {
    try { if (this.catalogPersistence && this.catalogPersistence.save) this.catalogPersistence.save(this.cachedCatalogs); } catch { /* ignore */ }
  }

  static catalogKey(account) {
    return `${account.id}|${account.modelCatalogRevision || ''}|${(account.session && account.session.authUserIndex) || '0'}`;
  }

  _cacheMatches(cache, account) {
    if (!cache) return false;
    return (cache.revision || null) === (account.modelCatalogRevision || null)
      && (cache.authUserIndex != null ? String(cache.authUserIndex) : '0') === String((account.session && account.session.authUserIndex) || '0');
  }

  _catalogAccounts() {
    return (this.pool.accounts || []).filter((a) => a.isEnabled && sessionHasSAPISID(a.session)
      && !(this.pool.editingCredentials && this.pool.editingCredentials.has(a.id)));
  }

  _discoveredModels() {
    const map = new Map();
    for (const account of this._catalogAccounts()) {
      const cache = this.cachedCatalogs[account.id];
      if (!cache || !this._cacheMatches(cache, account)) continue;
      for (const model of cache.models) {
        if (modelsMod.isExcludedAlias(model.upstreamModel)) continue;
        const key = `pg-${model.upstreamModel}`;
        let entry = map.get(key);
        if (!entry) { entry = entryFrom(model); map.set(key, entry); }
        entryAdd(entry, model, account.id, account.session ? account.session.accountTier : 'unknown');
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      const ka = `pg-${a.model.upstreamModel}`; const kb = `pg-${b.model.upstreamModel}`;
      return ka < kb ? -1 : (ka > kb ? 1 : 0);
    });
  }

  _defaultCatalogEntries(accounts) {
    const out = [];
    for (const name of modelsMod.listDisplayModelsForTier('unknown')) {
      const spec = modelsMod.resolveBuiltin(name);
      if (!spec) continue;
      let modes = [];
      let requiresPaidPlan = false;
      if (accounts.length) {
        if (spec.upstreamModel === 'gemini-4-neon') { modes = [3]; requiresPaidPlan = true; }
        else if (spec.upstreamModel === 'gemini-3.1-pro-preview') { modes = [3]; requiresPaidPlan = false; }
        else if (spec.upstreamModel === 'gemini-4-carbon') { modes = [4]; requiresPaidPlan = true; }
      }
      const model = {
        upstreamModel: spec.upstreamModel,
        displayName: name,
        version: null,
        description: null,
        inputTokenLimit: null,
        outputTokenLimit: spec.defaultOutputTokenLimit,
        continuedOutputTokenLimit: spec.continuedOutputTokenLimit,
        accessModes: modes,
        thinkingLevels: spec.supportedThinkingLevels,
        requiresPaidPlan,
      };
      const entry = entryFrom(model);
      for (const account of accounts) entryAdd(entry, model, account.id, account.session ? account.session.accountTier : 'unknown');
      out.push(entry);
    }
    return out;
  }

  get modelCatalog() {
    if (!this.isRunning) return { entries: [], usesDefaults: false };
    const entries = this._discoveredModels();
    if (entries.length) return { entries, usesDefaults: false };
    return { entries: this._defaultCatalogEntries(this._catalogAccounts()), usesDefaults: true };
  }

  resolveModel(rawName) {
    const entries = this._discoveredModels();
    const list = entries.map((e) => Object.assign({}, e.model, {
      requiredTier: entryRequiredTier(e),
      accountIDs: Array.from(e.accountIDs || []),
      minimumTier: e.minimumTier != null ? e.minimumTier : (e.model ? e.model.minimumTier : null),
      requiresPaidPlan: e.model && e.model.requiresPaidPlan != null ? !!e.model.requiresPaidPlan : undefined,
      accountPolicies: e.accountPolicies && typeof e.accountPolicies === 'object' ? e.accountPolicies : {},
    }));
    return modelsMod.resolveModelSpec(rawName, list, this.getConfig().modelAliases || {});
  }

  // ---------------- Lifecycle ----------------

  _updateLanAddress() {
    const cfg = this.getConfig();
    const hasKey = !!localkey.normalized(cfg.localAPIKey);
    this.lanAddress = (cfg.allowLANAccess && hasKey) ? preferredLANIPv4() : null;
  }

  refreshLanAddress() { this._updateLanAddress(); }

  notifyPoolChanged() {
    if (this.listenerId) this._scheduleCatalogRefresh();
  }

  // Drop one account's cached model catalog and re-fetch it (used after an upstream 403
  // "caller does not have permission" so the real per-account model availability is re-learned).
  refreshCatalogForAccount(accountId) {
    try {
      if (this.cachedCatalogs && this.cachedCatalogs[accountId]) {
        delete this.cachedCatalogs[accountId];
        this._saveCatalogCache();
      }
      if (!this.listenerId || !this.networkingEnabled) return;
      const account = this.pool.profile(accountId);
      if (!account) return;
      this.requestedCatalogs.delete(LocalHTTPServer.catalogKey(account));
      this._enqueueCatalogAccounts();
      this._scheduleCatalogRefresh();
    } catch { /* ignore */ }
  }

  _enqueueCatalogAccounts() {
    const current = new Map();
    if (this.pool.regionPauseMessage == null) {
      for (const a of this._catalogAccounts()) current.set(a.id, a);
    }
    // prune requested/pending keys no longer present
    for (const key of Array.from(this.requestedCatalogs)) {
      const id = key.split('|')[0];
      if (!current.has(id)) this.requestedCatalogs.delete(key);
    }
    for (const key of Array.from(this.pendingCatalogs)) {
      const id = key.split('|')[0];
      if (!current.has(id)) this.pendingCatalogs.delete(key);
    }
    for (const a of current.values()) {
      const key = LocalHTTPServer.catalogKey(a);
      if (!this.requestedCatalogs.has(key)) {
        this.requestedCatalogs.add(key);
        this.pendingCatalogs.add(key);
      }
    }
    // invalidate stale caches
    let changed = false;
    for (const id of Object.keys(this.cachedCatalogs)) {
      const a = this.pool.profile(id);
      if (!a || !this._cacheMatches(this.cachedCatalogs[id], a)) { delete this.cachedCatalogs[id]; changed = true; }
    }
    if (changed) this._saveCatalogCache();
  }

  _scheduleCatalogRefresh() {
    const listenerId = this.listenerId;
    if (!listenerId || !this.networkingEnabled) return;
    this._enqueueCatalogAccounts();
    if (this.catalogTask) return;
    if (!(this.isStarting || this.pendingCatalogs.size > 0)) return;
    const task = this._loadModelCatalogs(listenerId).catch((e) => {
      this.logger.warn('Models', `模型目录加载任务异常：${e && e.message ? e.message : e}`);
    }).finally(() => {
      if (this.catalogTask === task) {
        this.catalogTask = null;
        if (this.listenerId === listenerId && this.isStarting) this._finishStartup();
      }
    });
    this.catalogTask = task;
  }

  async _loadModelCatalogs(listenerId) {
    while (this.listenerId === listenerId) {
      this._enqueueCatalogAccounts();
      const accounts = this._catalogAccounts();
      const batch = accounts.filter((a) => this.pendingCatalogs.has(LocalHTTPServer.catalogKey(a))).slice(0, 2);
      if (!batch.length) break;
      for (const a of batch) this.pendingCatalogs.delete(LocalHTTPServer.catalogKey(a));
      await Promise.all(batch.map((a) => this._loadModelCatalog(a, listenerId)));
    }
  }

  async _loadModelCatalog(account, listenerId) {
    const targetKey = LocalHTTPServer.catalogKey(account);
    const stillCurrent = () => {
      if (this.listenerId !== listenerId) return false;
      const current = this.pool.profile(account.id);
      return !!current && current.isEnabled && sessionHasSAPISID(current.session)
        && !(this.pool.editingCredentials && this.pool.editingCredentials.has(account.id))
        && LocalHTTPServer.catalogKey(current) === targetKey;
    };
    if (!stillCurrent()) return;
    try { await this.upstream.fetchBenefitTier(account.id); } catch { /* ignore */ }
    try {
      const models = await this.upstream.fetchModelCatalog(account, account.modelCatalogRevision);
      const current = this.pool.profile(account.id);
      if (this.listenerId !== listenerId || !stillCurrent() || !current) return;
      if (!models.length) this.logger.warn('Models', `[${account.label}] ListModels 没有可接入的模型`);
      else this.logger.info('Upstream', `[${current.label}] 已载入 ${models.length} 个文本模型`);
      this.cachedCatalogs[account.id] = {
        revision: account.modelCatalogRevision || null,
        authUserIndex: account.session && account.session.authUserIndex != null ? String(account.session.authUserIndex) : '0',
        models,
      };
      this._saveCatalogCache();
    } catch (e) {
      if (isAbortError(e) || (e && e.upstreamKind === 'serviceNotRunning')) return;
      if (this.listenerId !== listenerId || this.pool.regionPauseMessage != null) return;
      this.logger.warn('Models', `[${account.label}] 加载模型失败：${e && e.message ? e.message : e}`);
    }
  }

  _finishStartup() {
    if (!this.isStarting) return;
    const models = this._discoveredModels();
    if (!models.length) this.logger.warn('Models', '没有可用的账号模型目录，使用内置模型列表');
    else {
      const availableCount = models.filter((m) => entryRequiredTier(m) == null).length;
      this.logger.info('Models', `账号模型目录已就绪，共 ${models.length} 个模型，${availableCount} 个满足账号等级要求`);
    }
    this.startedAt = Date.now();
    this.isRunning = true;
    this.isStarting = false;
    this.logger.info('HTTP', `本地服务已启动：http://127.0.0.1:${this.boundPort}`);
    const ws = this._startupWaiters; this._startupWaiters = [];
    for (const w of ws) { try { w(); } catch { /* ignore */ } }
  }

  _resolveStartupWaiters() {
    const ws = this._startupWaiters; this._startupWaiters = [];
    for (const w of ws) { try { w(); } catch { /* ignore */ } }
  }

  async start() {
    await this.stop();
    this.lastError = null;
    const cfg = this.getConfig();
    const port = Number(cfg.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      this.lastError = `无效端口号: ${cfg.port}`;
      return;
    }
    this._updateLanAddress();
    const hasKey = !!localkey.normalized(cfg.localAPIKey);
    const effectiveAllowLAN = !!cfg.allowLANAccess && hasKey;
    const bindLabel = effectiveAllowLAN ? '0.0.0.0' : '127.0.0.1';
    const listenerId = util.uuid();
    this.listenerId = listenerId;
    this.isStarting = true;
    this.boundPort = port;

    const server = http.createServer({ noDelay: true }, (req, res) => {
      this._handleRequest(req, res, listenerId, port).catch((e) => {
        this.logger.error('HTTP', `请求处理异常：${e && e.stack ? e.stack : e}`);
        try { if (!res.headersSent) this._sendJSON(res, 500, null, clientErrorPayload('OpenAI', 500, 'Internal server error'), null); else res.destroy(); } catch { /* ignore */ }
      });
    });
    server.on('checkContinue', (req, res) => {
      try { res.writeContinue(); } catch { /* ignore */ }
      this._handleRequest(req, res, listenerId, port).catch((e) => {
        this.logger.error('HTTP', `请求处理异常：${e && e.stack ? e.stack : e}`);
        try { if (!res.headersSent) this._sendJSON(res, 500, null, clientErrorPayload('OpenAI', 500, 'Internal server error'), null); else res.destroy(); } catch { /* ignore */ }
      });
    });
    server.on('clientError', (err, socket) => {
      try {
        if (socket && socket.writable && !socket.destroyed) {
          if (err && err.code === 'HPE_HEADER_OVERFLOW') {
            socket.end('HTTP/1.1 431 Request Header Fields Too Large\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
          } else {
            socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
          }
        }
      } catch { /* ignore */ }
      try { if (socket) socket.destroy(); } catch { /* ignore */ }
    });
    server.requestTimeout = 0;
    server.timeout = 0;
    server.headersTimeout = 60000;
    server.keepAliveTimeout = 5000;

    try {
      await new Promise((resolve, reject) => {
        const onError = (e) => reject(e);
        server.once('error', onError);
        server.listen({ port, host: effectiveAllowLAN ? '0.0.0.0' : '127.0.0.1', exclusive: false }, () => {
          server.removeListener('error', onError);
          resolve();
        });
      });
    } catch (e) {
      this.isStarting = false;
      if (this.listenerId === listenerId) this.listenerId = null;
      this.lastError = `无法启动 ${bindLabel}:${port}：${e && e.message ? e.message : e}`;
      this.logger.error('HTTP', this.lastError);
      try { server.close(); } catch { /* ignore */ }
      return;
    }
    server.on('error', (e) => this.logger.warn('HTTP', `监听错误：${e && e.message ? e.message : e}`));
    this.httpServer = server;

    if (cfg.bindIPv6Loopback) {
      try {
        const server6 = http.createServer({ noDelay: true }, (req, res) => {
          this._handleRequest(req, res, listenerId, port).catch(() => { try { res.destroy(); } catch { /* ignore */ } });
        });
        server6.on('checkContinue', (req, res) => {
          try { res.writeContinue(); } catch { /* ignore */ }
          this._handleRequest(req, res, listenerId, port).catch(() => { try { res.destroy(); } catch { /* ignore */ } });
        });
        server6.on('clientError', (err, socket) => { try { if (socket && socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { /* ignore */ } try { if (socket) socket.destroy(); } catch { /* ignore */ } });
        server6.requestTimeout = 0;
        server6.timeout = 0;
        server6.on('error', (e) => this.logger.warn('HTTP', `IPv6 [::1]:${port} 伴随监听失败（不影响 127.0.0.1）：${e && e.message ? e.message : e}`));
        await new Promise((resolve) => {
          server6.once('error', () => resolve());
          server6.listen({ port, host: '::1', ipv6Only: true, exclusive: false }, () => resolve());
        });
        if (server6.listening) this.httpServerV6 = server6; else { try { server6.close(); } catch { /* ignore */ } }
      } catch (e) {
        this.logger.warn('HTTP', `IPv6 [::1] 监听未开启：${e && e.message ? e.message : e}`);
      }
    }

    this.networkingEnabled = true;
    try { this.upstream.setNetworkingEnabled(true); } catch { /* ignore */ }
    try { if (this.signer && typeof this.signer.setNetworkingEnabled === 'function') this.signer.setNetworkingEnabled(true); } catch { /* ignore */ }
    if (this.pool.regionPauseMessage == null) this.logger.info('Models', '正在加载账号模型目录');
    else this.logger.warn('Models', '当前处于地区暂停状态，暂不预热账号或加载模型目录');

    await new Promise((resolve) => {
      this._startupWaiters.push(resolve);
      this._enqueueCatalogAccounts();
      if (!this.pendingCatalogs.size) { this._finishStartup(); return; }
      this._scheduleCatalogRefresh();
      if (!this.catalogTask && !this.isRunning) this._finishStartup();
    });
  }

  async stop() {
    const hadListener = !!(this.httpServer || this.httpServerV6 || this.isRunning || this.isStarting);
    this.listenerId = null;
    this.isRunning = false;
    this.isStarting = false;
    this.startedAt = null;
    const s4 = this.httpServer; this.httpServer = null;
    const s6 = this.httpServerV6; this.httpServerV6 = null;
    if (s4) {
      try { s4.close(); } catch { /* ignore */ }
      const t = setTimeout(() => { try { if (s4.closeAllConnections) s4.closeAllConnections(); } catch { /* ignore */ } }, 400);
      if (t.unref) t.unref();
    }
    if (s6) {
      try { s6.close(); } catch { /* ignore */ }
      const t = setTimeout(() => { try { if (s6.closeAllConnections) s6.closeAllConnections(); } catch { /* ignore */ } }, 400);
      if (t.unref) t.unref();
    }
    for (const conn of this._rawSockets || []) { try { conn.destroy(); } catch { /* ignore */ } }
    this.liveInvocations = [];
    this.invocationTraces.clear();
    this.pendingCatalogs.clear();
    this.requestedCatalogs.clear();
    this.networkingEnabled = false;
    try { this.upstream.cancelActiveCallsForServiceStop(); } catch { /* ignore */ }
    try { this.upstream.setNetworkingEnabled(false); } catch { /* ignore */ }
    try { if (this.signer && typeof this.signer.setNetworkingEnabled === 'function') this.signer.setNetworkingEnabled(false); } catch { /* ignore */ }
    this._resolveStartupWaiters();
    const cfg = this.getConfig();
    if (this.boundPort !== Number(cfg.port)) this.boundPort = Number(cfg.port) || this.boundPort;
    if (hadListener) this.logger.info('HTTP', '本地 HTTP 服务已停止');
  }

  _hasStopped(listenerId) {
    return !this.isRunning || listenerId == null || listenerId !== this.listenerId;
  }

  // ---------------- Auth ----------------

  _authenticate(req, query) {
    const cfg = this.getConfig();
    const expected = localkey.normalized(cfg.localAPIKey);
    const masterValid = !!expected && localkey.isValid(expected);
    const configured = masterValid || this.sharedKeys.hasAnyValidKey();
    const candidates = [];
    const add = (raw) => { const n = localkey.normalized(raw); if (n) candidates.push(n); };
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) add(auth.slice(7));
    if (req.headers['x-api-key'] !== undefined) add(req.headers['x-api-key']);
    if (req.headers['x-goog-api-key'] !== undefined) add(req.headers['x-goog-api-key']);
    if (query && query.key !== undefined) add(query.key);
    if (!candidates.length) {
      if (!configured && !cfg.allowLANAccess && !cfg.cloudflareTunnelEnabled) return { kind: 'owner' };
      return null;
    }
    if (masterValid && candidates.some((c) => localkey.matches(expected, c))) return { kind: 'owner' };
    const matched = this.sharedKeys.matchCode(candidates);
    if (matched) return { kind: 'shared', keyID: matched.id };
    return null;
  }

  _validateLocalAuth(req, query) { return this._authenticate(req, query) != null; }

  _isFromLocalTunnel(req) {
    const addr = req.socket && req.socket.remoteAddress ? String(req.socket.remoteAddress) : '';
    if (!isLoopbackAddress(addr)) return false;
    const headers = req.headers || {};
    const token = headers[TUNNEL_ORIGIN_HEADER];
    // The mobile apps' embedded tunnel client sends the internal marker header; if it is present it
    // must match. Official cloudflared never sends it, so fall back to loopback + Cloudflare edge
    // headers / a Host matching a hostname learned from the managed tunnel.
    if (token !== undefined) {
      return typeof token === 'string' && localkey.matches(this.tunnelOriginToken, token);
    }
    if (this._hasCloudflareEdgeHeaders(headers)) return true;
    return this._hasKnownTunnelHostname(headers);
  }

  _hasCloudflareEdgeHeaders(headers) {
    if (!headers) return false;
    for (const name of ['cf-ray', 'cf-connecting-ip']) {
      const v = headers[name];
      if (typeof v === 'string' && v.trim()) return true;
    }
    const cdnLoop = headers['cdn-loop'];
    return typeof cdnLoop === 'string' && cdnLoop.toLowerCase().includes('cloudflare');
  }

  _hasKnownTunnelHostname(headers) {
    const rawHost = headers && typeof headers.host === 'string' ? headers.host.trim().toLowerCase() : '';
    if (!rawHost) return false;
    const m = /^(\[[0-9a-f:]+\]|[^:]+)(?::\d{1,5})?$/.exec(rawHost);
    const hostname = m ? m[1] : rawHost;
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]') return false;
    const known = this.getTunnelHostnames();
    if (!Array.isArray(known) || !known.length) return false;
    return known.some((h) => String(h || '').trim().toLowerCase() === hostname);
  }

  _preHeaderDelayMs(cfg) {
    if (this._keepaliveTiming && this._keepaliveTiming.preHeaderDelayMs != null) return this._keepaliveTiming.preHeaderDelayMs;
    const raw = cfg && cfg.preHeaderKeepaliveDelayMs != null ? Number(cfg.preHeaderKeepaliveDelayMs) : NaN;
    if (!Number.isFinite(raw)) return SSE_PRE_HEADER_KEEPALIVE_MS;
    return Math.min(PRE_HEADER_DELAY_MAX_MS, Math.max(PRE_HEADER_DELAY_MIN_MS, Math.trunc(raw)));
  }

  _keepaliveIntervalMs() {
    if (this._keepaliveTiming && this._keepaliveTiming.intervalMs != null) return this._keepaliveTiming.intervalMs;
    return SSE_KEEPALIVE_INTERVAL_MS;
  }

  // Before an upstream yields its first byte, commit 200 + text/event-stream early and keep writing
  // ": keepalive" so intermediaries (Cloudflare ~100 s idle) do not drop the connection.
  // Scope: 'tunnel' (default, detected tunnel requests only), 'all' (every authenticated stream),
  // 'off'. Only called from handlers that already passed authentication.
  _preHeaderDeadline(cfg, ctx, isSSE) {
    if (!isSSE) return null;
    if (cfg && cfg.tunnelPreHeaderKeepaliveEnabled === false) return null;
    const scope = cfg && cfg.preHeaderKeepaliveScope != null ? String(cfg.preHeaderKeepaliveScope) : 'tunnel';
    const allowed = scope === 'all' || (scope === 'tunnel' && !!ctx.fromTunnel);
    if (!allowed) return null;
    return Date.now() + this._preHeaderDelayMs(cfg);
  }

  // ---------------- Response helpers ----------------

  _sendJSON(res, status, allowedOrigin, payload, retryAfterSeconds) {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    try {
      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      const headers = Object.assign({
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        Connection: 'close',
      }, corsHeaders(allowedOrigin));
      if (retryAfterSeconds != null) headers['Retry-After'] = String(retryAfterSeconds);
      res.writeHead(status, statusText(status), headers);
      res.end(body);
    } catch { try { res.destroy(); } catch { /* ignore */ } }
  }

  _sendRawJSON(res, allowedOrigin, raw) {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    try {
      const body = Buffer.from(String(raw), 'utf8');
      const headers = Object.assign({
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        Connection: 'close',
      }, corsHeaders(allowedOrigin));
      res.writeHead(200, 'OK', headers);
      res.end(body);
    } catch { try { res.destroy(); } catch { /* ignore */ } }
  }

  _sendStreamHeaders(res, allowedOrigin, asSSE = true) {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    const contentType = asSSE ? 'text/event-stream' : 'application/json';
    const headers = Object.assign({
      'Content-Type': `${contentType}; charset=utf-8`,
      'Cache-Control': asSSE ? 'no-cache, no-transform' : 'no-cache',
      'X-Accel-Buffering': 'no',
      Connection: 'close',
    }, corsHeaders(allowedOrigin));
    res.writeHead(200, 'OK', headers);
    try { if (res.flushHeaders) res.flushHeaders(); } catch { /* ignore */ }
  }

  _sendGenerationFrame(res, frame, capture, chunkFn) {
    if (res.destroyed || res.writableEnded) throw abortErr();
    res.write(frame);
    if (capture) capture.appendClientFrame(frame, chunkFn || null);
  }

  _writeReplayResponse(res, delivery, raw, allowedOrigin) {
    if (delivery === 'SSE') {
      this._sendStreamHeaders(res, allowedOrigin, true);
      if (raw) res.write(raw);
      res.end();
    } else {
      this._sendRawJSON(res, allowedOrigin, raw);
    }
  }

  _clientClosed(res) { return !!(res.destroyed && !res.writableFinished); }

  // ---------------- Request entry ----------------

  async _handleRequest(req, res, listenerId, port) {
    const startedAt = Date.now();
    req.bodyText = '';
    req.bodyBuffer = Buffer.alloc(0);
    res.on('error', () => { /* client write errors are handled via destroyed checks */ });
    let bodyRead = false;
    const ctx = {
      listenerId, port, allowedOrigin: null, effectivePath: '/',
      query: {}, fromTunnel: false, startedAt,
    };
    let method = String(req.method || 'GET').toUpperCase();
    req.method = method;
    let pathName;
    try {
      if (req.url === '*') {
        if (method !== 'OPTIONS') throw httpErr(400, 'Malformed HTTP request line');
        pathName = '*';
        ctx.query = {};
      } else {
        const raw = String(req.url || '');
        if (!raw.startsWith('/')) throw httpErr(400, 'Malformed HTTP request line');
        let u;
        try { u = new URL(`http://placeholder${raw}`); } catch { throw httpErr(400, 'Malformed HTTP request line'); }
        if (u.host !== 'placeholder' || u.username || u.password || u.hash) throw httpErr(400, 'Malformed HTTP request line');
        pathName = u.pathname;
        try { pathName = decodeURIComponent(pathName); } catch { /* keep raw */ }
        const query = {};
        for (const [k, v] of u.searchParams.entries()) { if (!(k in query)) query[k] = v; }
        ctx.query = query;
      }
    } catch (e) {
      const status = e.httpStatus || 400;
      this._sendJSON(res, status, null, clientErrorPayload('OpenAI', status, e.message || 'Malformed HTTP request line'), null);
      return;
    }
    req.path = pathName;

    const cfg = this.getConfig();
    const hasAPIKey = !!localkey.normalized(cfg.localAPIKey);
    const effectiveAllowLAN = !!cfg.allowLANAccess && hasAPIKey;
    const fromLoopback = isLoopbackAddress(req.socket && req.socket.remoteAddress);
    let origin;
    try {
      origin = browserOrigin(req.headers, req.httpVersion === '1.0' ? '1.0' : '1.1', port, hasAPIKey, effectiveAllowLAN, {
        tunnelEnabled: !!cfg.cloudflareTunnelEnabled && fromLoopback,
        tunnelHostnames: this.getTunnelHostnames(),
      });
    } catch (e) {
      const status = e.httpStatus || 403;
      this._sendJSON(res, status, null, clientErrorPayload('OpenAI', status, e.message), null);
      return;
    }
    ctx.allowedOrigin = origin;
    const effectivePath = canonicalPath(pathName, cfg.compatibleRoutes !== false);
    ctx.effectivePath = effectivePath;
    ctx.fromTunnel = this._isFromLocalTunnel(req);

    if (method !== 'OPTIONS' && !this._validateLocalAuth(req, ctx.query)) {
      this._sendJSON(res, 401, origin, clientErrorPayload(inferProtocolKind(effectivePath), 401, 'Invalid API key'), null);
      return;
    }
    if (method === 'OPTIONS') {
      const allowPrivate = origin != null && ctx.allowedOrigin != null
        && String(req.headers['access-control-request-private-network'] || '').trim().toLowerCase() === 'true';
      const headers = Object.assign({ 'Content-Type': 'text/plain', Connection: 'close' }, corsHeaders(ctx.allowedOrigin));
      if (allowPrivate) headers['Access-Control-Allow-Private-Network'] = 'true';
      try {
        res.writeHead(204, 'No Content', headers);
        res.end();
      } catch { /* ignore */ }
      return;
    }

    await this._route(req, res, ctx);
  }

  async _readBody(req) {
    if (req._ggBodyPromise) return req._ggBodyPromise;
    req._ggBodyPromise = new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let done = false;
      const fail = (e) => { if (done) return; done = true; reject(e); };
      req.on('data', (c) => {
        if (done) return;
        size += c.length;
        if (size > MAX_BODY_BYTES) { fail(httpErr(413, 'Request body exceeds 32 MiB')); try { req.resume(); } catch { /* ignore */ } return; }
        chunks.push(c);
      });
      req.on('end', () => {
        if (done) return;
        done = true;
        const buf = Buffer.concat(chunks);
        req.bodyBuffer = buf;
        req.bodyText = buf.toString('utf8');
        resolve(buf);
      });
      req.on('error', (e) => fail(e));
      req.on('aborted', () => { const e = new Error('aborted'); e.aborted = true; fail(e); });
      if (req.complete) { done = true; resolve(Buffer.alloc(0)); }
    });
    return req._ggBodyPromise;
  }

  // ---------------- Routing ----------------

  async _route(req, res, ctx) {
    const kind = inferProtocolKind(ctx.effectivePath);
    const identity = this._authenticate(req, ctx.query);
    if (!identity) { this._rejectRequest(req, res, ctx, { kind, status: 401, message: 'Invalid API key' }); return; }
    let sharedKey = null;
    if (identity.kind === 'shared') {
      try { sharedKey = this.sharedKeys.requireUsable(identity.keyID); }
      catch (e) {
        this._rejectRequest(req, res, ctx, {
          kind, status: e.statusCode || 403, message: e.message || '分享 Key 不可用。',
          retryAfterSeconds: e.retryAfterSeconds != null ? e.retryAfterSeconds : null,
        });
        return;
      }
    }
    const p = ctx.effectivePath;
    if (req.method === 'GET' && (p === '/v1/models' || p === '/v1/models/')) {
      await this._handleModelList(req, res, ctx, 'openai', sharedKey);
      return;
    }
    if (req.method === 'GET' && (p === '/v1beta/models' || p === '/v1beta/models/')) {
      await this._handleModelList(req, res, ctx, 'gemini', sharedKey);
      return;
    }
    if (!this.isRunning) {
      this._rejectRequest(req, res, ctx, { kind, status: 503, message: '本地服务正在启动，正在加载模型目录。' });
      return;
    }
    const isOpenAIChat = req.method === 'POST' && p === '/v1/chat/completions';
    const geminiTarget = req.method === 'POST' ? parseGeminiAction(p) : null;
    if (isOpenAIChat || geminiTarget) {
      if (sharedKey) {
        let retryAfter;
        try { retryAfter = this.sharedKeys.consumeRate(sharedKey.id); }
        catch (e) {
          this._rejectRequest(req, res, ctx, {
            kind, status: e.statusCode || 403, message: e.message || '分享 Key 不可用。',
            retryAfterSeconds: e.retryAfterSeconds != null ? e.retryAfterSeconds : null,
          });
          return;
        }
        if (retryAfter != null) {
          this._rejectRequest(req, res, ctx, {
            kind, status: 429, message: `请求过于频繁，请在 ${retryAfter} 秒后重试。`, retryAfterSeconds: retryAfter,
          });
          return;
        }
      }
      if (isOpenAIChat) { await this._handleOpenAIChat(req, res, ctx, sharedKey); return; }
      if (geminiTarget) {
        const sse = String(ctx.query.alt || '').toLowerCase() === 'sse';
        await this._handleGeminiNative(req, res, ctx, geminiTarget.model, geminiTarget.isStream, sse, sharedKey);
        return;
      }
    }
    this._rejectRequest(req, res, ctx, { kind, status: 404, message: `Unsupported route: ${req.method} ${req.path}` });
  }

  async _handleModelList(req, res, ctx, listKind, sharedKey) {
    if (this.isRunning) {
      const entries = this.modelCatalog.entries;
      let allowed = null;
      if (sharedKey) allowed = require('./sharedKeys').allowedModelSet(sharedKey);
      const models = entries.filter((e) => entryRequiredTier(e) == null)
        .map((e) => e.model)
        .filter((m) => allowed == null || allowed.has(m.upstreamModel));
      try {
        const payload = modelsMod.listResponse(models, listKind, ctx.query, this.getConfig().modelAliases || {});
        this._sendJSON(res, 200, ctx.allowedOrigin, payload, null);
      } catch (e) {
        const status = e.status || 400;
        this._sendJSON(res, status, ctx.allowedOrigin, clientErrorPayload(listKind === 'gemini' ? 'Gemini' : 'OpenAI', status, e.message), null);
      }
    } else {
      this._sendJSON(res, 503, ctx.allowedOrigin, clientErrorPayload(listKind === 'gemini' ? 'Gemini' : 'OpenAI', 503, '本地服务正在启动，正在加载模型目录。'), null);
    }
  }

  // ---------------- Reject helpers ----------------

  _rejectRequest(req, res, ctx, { kind, status, message, code = null, retryAfterSeconds = null, invocation = null }) {
    const payload = clientErrorPayload(kind, status, message, code);
    this._sendJSON(res, status, ctx.allowedOrigin, payload, retryAfterSeconds);
    if (kind !== 'Debug') {
      this._saveControlCaptureIfNeeded(req, { kind, status, response: payload, errorMessage: message, invocation });
    }
  }

  async _rejectInvocation(req, res, ctx, { kind, status, message, received, model = '', delivery = 'Sync', code = null, sharedKey = null }) {
    const { trace } = this._recordStart(req, {
      kind, model, delivery, spec: null, sharedKey, startedAt: (received && received.startedAt) || Date.now(),
    });
    this._rejectRequest(req, res, ctx, { kind, status, message, code, invocation: trace });
    this._recordFinish(trace.id, 'error', status, code, message);
  }

  // ---------------- Record helpers ----------------

  _recordStart(req, { kind, model, delivery, spec = null, sharedKey = null, startedAt = Date.now() }) {
    const id = util.uuid().toLowerCase();
    let keyName;
    if (sharedKey) {
      const trimmed = String(sharedKey.label || '').trim();
      keyName = trimmed || '分享 Key';
    } else keyName = '管理员';
    const record = createRequestRecord({
      id, startedAt, protocolKind: kind, path: req.path || '', model: model || '',
      upstreamModel: spec ? spec.upstreamModel : '', thinkingLevel: spec ? spec.thinkingLevel : null,
      disableThinking: false, delivery, clientUserAgent: req.headers['user-agent'] != null ? String(req.headers['user-agent']) : null,
    });
    record.stream = delivery !== 'Sync';
    record.keyID = sharedKey ? sharedKey.id : null;
    record.keyName = keyName;
    const trace = new InvocationTrace(record, {
      started: startedAt,
      onProgress: (tid) => this._refreshActiveInvocation(tid),
    });
    this.invocationTraces.set(id, trace);
    const timer = setTimeout(() => {
      try { this._ensureActiveInvocationVisible(id); } catch { /* ignore */ }
    }, 25);
    if (timer.unref) timer.unref();
    this.logger.info(kind, `收到请求 [${id}] model=${record.model} stream=${record.stream}`);
    const cfg = this.getConfig();
    const ownerSave = cfg.ownerSaveCaptures !== false;
    const keySave = sharedKey ? sharedKey.saveCaptures !== false : ownerSave;
    const captureEnabled = !!cfg.rawCaptureEnabled && keySave;
    return { trace, captureEnabled };
  }

  _ensureActiveInvocationVisible(id) {
    const trace = this.invocationTraces.get(id);
    if (!trace) return;
    if (!this.liveInvocations.some((r) => r.id === id)) this.liveInvocations.unshift(trace.record);
  }

  _refreshActiveInvocation(id) {
    const trace = this.invocationTraces.get(id);
    if (!trace) return;
    const idx = this.liveInvocations.findIndex((r) => r.id === id);
    if (idx >= 0) this.liveInvocations[idx] = trace.record;
    else this.liveInvocations.unshift(trace.record);
    if (this.liveInvocations.length > 200) this.liveInvocations.length = 200;
  }

  _recordFinish(id, status, httpStatus, errorStatus = null, error = null) {
    const trace = this.invocationTraces.get(id);
    if (!trace) return;
    const finished = trace.complete(status, httpStatus, errorStatus, error);
    this.invocationTraces.delete(id);
    const idx = this.liveInvocations.findIndex((r) => r.id === id);
    if (idx >= 0) this.liveInvocations.splice(idx, 1);
    try {
      this.invocations.add(finished);
      if (!this.invocations.retain) { /* not retained */ }
    } catch { /* ignore */ }
    this.logger.info('HTTP', `[${id}] 请求结束 HTTP ${httpStatus}`);
  }

  _captureSavingEnabled(keyID) {
    const cfg = this.getConfig();
    if (!cfg.rawCaptureEnabled) return false;
    if (keyID) {
      const key = this.sharedKeys.key(keyID);
      if (key) return key.saveCaptures !== false;
    }
    return cfg.ownerSaveCaptures !== false;
  }

  _recordQuotaUsage(trace, spec) {
    if (!this.quota || !trace || !trace.record) return;
    const r = trace.record;
    if (!r.accountID) return;
    try {
      this.quota.recordUpstreamCall(r.accountID, r.accountTier, spec.upstreamModel, {
        promptTokenCount: (r.inputTokens || 0) + (r.toolInputTokens || 0),
        candidatesTokenCount: r.outputTokens || 0,
        thoughtsTokenCount: r.thoughtsTokens || 0,
      });
    } catch { /* ignore */ }
  }

  _saveControlCaptureIfNeeded(req, { kind, status, response, errorMessage, invocation = null }) {
    if (!this.rawTraffic) return;
    const record = invocation ? invocation.snapshot : null;
    const keyID = record ? record.keyID : null;
    const keyName = record ? (record.keyName || '管理员') : '管理员';
    if (!this._captureSavingEnabled(keyID)) return;
    try {
      const responseBody = JSON.stringify(response, null, 2);
      const method = req.method;
      const path = req.path || '';
      const model = record && record.model ? record.model : `${method} ${path}`;
      this.rawTraffic.saveCapture({
        invocationID: record ? record.id : null,
        category: record ? 'chat' : 'control',
        method,
        clientPath: path,
        protocolKind: kind,
        model,
        stream: record ? !!record.stream : false,
        httpStatus: status,
        durationMs: invocation ? invocation.elapsedMs : 0,
        clientRequestHeaders: formatSanitizedHeaders(req.headers),
        clientRequestBody: req.bodyText || '',
        clientRawResponse: responseBody,
        clientMergedResponse: responseBody,
        errorMessage,
        keyID,
        keyName,
      });
    } catch { /* ignore */ }
  }

  async _saveChatCaptureIfNeeded({
    invocationID, capture, kind, model, accountLabel, stream, httpStatus, startedAt, method, clientPath,
    reqHeaders, clientReqBody, response, upstreamMerged, clientMerged = null, errorMessage, keyID = null, keyName = '管理员',
  }) {
    if (!this.rawTraffic) return;
    if (!capture || !response) return;
    if (!this._captureSavingEnabled(keyID)) return;
    try {
      const snap = capture.snapshot();
      const clientRaw = response.clientRawResponse;
      const durationMs = Math.max(0, Date.now() - startedAt);
      this.rawTraffic.saveCapture({
        invocationID,
        category: 'chat',
        method,
        clientPath,
        protocolKind: kind,
        model,
        accountLabel: accountLabel || '',
        stream,
        httpStatus,
        durationMs,
        clientRequestHeaders: reqHeaders || '',
        clientRequestBody: clientReqBody || '',
        upstreamWireBody: snap.wireBody || '',
        upstreamRawResponse: snap.upstreamRawResponse || '',
        upstreamRounds: snap.upstreamRounds || null,
        upstreamChunks: response.upstreamChunks,
        upstreamMergedResponse: upstreamMerged || '',
        clientRawResponse: clientRaw,
        clientChunks: response.clientChunks,
        clientMergedResponse: clientMerged != null ? clientMerged : (stream ? '' : clientRaw),
        errorMessage,
        keyID,
        keyName,
      });
    } catch { /* ignore */ }
  }

  // ---------------- Generation failure handling ----------------

  _generationErrorResponse(error, kind) {
    const isUpstream = !!error.isUpstream;
    const invalidRequest = error.code === 'CONVERSION' || error.code === 'ENCODE';
    const status = isUpstream ? (error.status || 502) : (invalidRequest ? 400 : (error.httpStatus || 502));
    let message = error.message || String(error);
    let upstreamStatus = null;
    if (isUpstream && error.upstreamKind === 'httpError' && error.failure) {
      const f = error.failure;
      upstreamStatus = f.kind === 'invalidArgument' ? 'INVALID_ARGUMENT' : f.rpcStatus;
      if ((status === 400 || status === 404) && f.kind !== 'unsupportedRegion') message = f.message;
    }
    const payload = clientErrorPayload(kind, status, message, null, upstreamStatus);
    return {
      status,
      payload,
      message,
      retryAfter: error.retryAfterSeconds != null ? error.retryAfterSeconds : null,
      errorStatus: isUpstream && error.upstreamKind === 'httpError' && error.failure
        ? (error.failure.kind === 'invalidArgument' ? 'INVALID_ARGUMENT' : error.failure.rpcStatus)
        : null,
    };
  }

  _handleGenerationFailure(error, { id, kind, res, capture, streamFrames, listenerId, allowedOrigin }) {
    if (!isAbortError(error)) {
      if (error && error.stack && !error.isUpstream) this.logger.debug(kind, `[${id}] 异常堆栈：${error.stack}`);
      const info = this._generationErrorResponse(error, kind);
      try {
        if (streamFrames && !res.destroyed && !res.writableEnded) {
          const encoded = JSON.stringify(info.payload);
          const frames = streamFrames(encoded);
          frames.forEach((frame, index) => {
            this._sendGenerationFrame(res, frame, capture, index === 0 ? () => encoded : null);
          });
          try { res.end(); } catch { /* ignore */ }
        } else if (!res.headersSent && !res.destroyed && !res.writableEnded) {
          this._sendJSON(res, info.status, allowedOrigin, info.payload, info.retryAfter);
          if (capture) capture.replaceClientResponse(JSON.stringify(info.payload));
        }
        this.logger.error(kind, `[${id}] 请求失败：${info.message}`);
        this._recordFinish(id, 'error', info.status, info.errorStatus, info.message);
        return { status: info.status, message: info.message };
      } catch { /* failed client write; fall through to cancel */ }
    }
    // Cancelled / client disconnected / service stopped
    const stopped = (error && error.upstreamKind === 'serviceNotRunning') || this._hasStopped(listenerId);
    if (stopped) {
      const message = '本地服务已停止';
      try {
        if (!res.headersSent && !res.destroyed && !res.writableEnded) {
          this._sendJSON(res, 503, allowedOrigin, clientErrorPayload(kind, 503, message), null);
        }
      } catch { /* ignore */ }
      try { res.destroy(); } catch { /* ignore */ }
      this._recordFinish(id, 'error', 503, null, message);
      return { status: 503, message };
    }
    const message = 'Client disconnected';
    try { res.destroy(); } catch { /* ignore */ }
    this._recordFinish(id, 'cancelled', 499, null, message);
    return { status: 499, message };
  }

  // ---------------- OpenAI /v1/chat/completions ----------------

  async _handleOpenAIChat(req, res, ctx, sharedKey) {
    const received = { startedAt: Date.now() };
    try { await this._readBody(req); }
    catch (e) {
      const status = e.httpStatus || 400;
      if (status === 413) this._sendJSON(res, 413, ctx.allowedOrigin, clientErrorPayload('OpenAI', 413, 'Request body exceeds 32 MiB'), null);
      return;
    }
    let body;
    try {
      body = JSON.parse(req.bodyText || '');
      if (body === null || typeof body !== 'object') throw new Error('invalid');
    } catch {
      await this._rejectInvocation(req, res, ctx, { kind: 'OpenAI', status: 400, message: 'Invalid JSON body', received, sharedKey });
      return;
    }
    const stream = body.stream === true;
    const delivery = stream ? 'SSE' : 'Sync';
    const requestedModel = typeof body.model === 'string' ? body.model : 'pg-gemini-3.8-flash';
    const spec = this.resolveModel(requestedModel);
    if (!spec) {
      await this._rejectInvocation(req, res, ctx, {
        kind: 'OpenAI', status: 404, message: `Unknown model: ${requestedModel}`, received,
        model: requestedModel, delivery, code: 'model_not_found', sharedKey,
      });
      return;
    }
    if (sharedKey && !allowsModel(sharedKey, spec.upstreamModel)) {
      await this._rejectInvocation(req, res, ctx, {
        kind: 'OpenAI', status: 403, message: `分享 Key 未授权使用模型：${spec.displayModel}`, received,
        model: spec.displayModel, delivery, sharedKey,
      });
      return;
    }
    let geminiBody;
    try {
      geminiBody = converters.openAIToGeminiRequest(body, spec);
    } catch (e) {
      await this._rejectInvocation(req, res, ctx, {
        kind: 'OpenAI', status: 400, message: e.message || 'Invalid request body', received,
        model: spec.displayModel, delivery, sharedKey,
      });
      return;
    }
    if (sharedKey) {
      const limitReject = contextLimitRejection(sharedKey, geminiBody);
      if (limitReject) {
        await this._rejectInvocation(req, res, ctx, {
          kind: 'OpenAI', status: 400, message: limitReject.message, received,
          model: spec.displayModel, delivery, code: 'context_length_exceeded', sharedKey,
        });
        return;
      }
    }
    let reservation = null;
    if (sharedKey) {
      try { reservation = this.sharedKeys.reserve(sharedKey.id); }
      catch (e) {
        await this._rejectInvocation(req, res, ctx, {
          kind: 'OpenAI', status: e.statusCode || 403, message: e.message || '分享 Key 不可用。', received,
          model: spec.displayModel, delivery, sharedKey,
        });
        return;
      }
    }
    try {
      const includeUsage = !(body.stream_options && typeof body.stream_options === 'object' && body.stream_options.include_usage === false);
      const { trace, captureEnabled } = this._recordStart(req, {
        kind: 'OpenAI', model: spec.displayModel, delivery, spec, sharedKey, startedAt: received.startedAt,
      });
      const recID = trace.id;
      const startedAt = received.startedAt;
      const capture = captureEnabled ? new UpstreamCaptureCollector() : null;
      const reqHeadersText = captureEnabled ? formatSanitizedHeaders(req.headers) : '';
      const responseCapture = captureEnabled ? new ResponseCaptureBuffer({ coalesceSignedTail: true }) : null;
      const commonCapture = {
        invocationID: recID, capture, kind: 'OpenAI', model: spec.displayModel, stream,
        startedAt, method: req.method, clientPath: req.path, reqHeaders: reqHeadersText, clientReqBody: req.bodyText,
        keyID: trace.keyID, keyName: trace.keyName,
      };

      const savedResponse = this.replayStore.consume('OpenAI', delivery);
      if (savedResponse != null) {
        trace.markReplay();
        try {
          this._writeReplayResponse(res, delivery, savedResponse, ctx.allowedOrigin);
          if (responseCapture) responseCapture.replaceClientResponse(savedResponse);
          this._recordFinish(recID, 'success', 200, null, null);
          await this._saveChatCaptureIfNeeded(Object.assign({}, commonCapture, {
            accountLabel: trace.accountLabel, httpStatus: 200, response: responseCapture,
            upstreamMerged: '', clientMerged: savedResponse, errorMessage: null,
          }));
        } catch (e) {
          const outcome = this._handleGenerationFailure(e, {
            id: recID, kind: 'OpenAI', res, capture: responseCapture, streamFrames: null, listenerId: ctx.listenerId, allowedOrigin: ctx.allowedOrigin,
          });
          await this._saveChatCaptureIfNeeded(Object.assign({}, commonCapture, {
            accountLabel: trace.accountLabel, httpStatus: outcome.status, response: responseCapture,
            upstreamMerged: '', clientMerged: null, errorMessage: outcome.message,
          }));
        }
        return;
      }

      const accountFilter = sharedKey ? (account) => allowsAccount(sharedKey, account) : null;
      let sseHeadersSent = false;
      const abort = new AbortController();
      const onResClose = () => { if (!res.writableFinished) { try { abort.abort(); } catch { /* ignore */ } } };
      res.on('close', onResClose);
      try {
        if (abort.signal.aborted) throw abortErr();
        const upstreamStream = this.upstream.streamGenerateContent({
          geminiBody, spec, trace, capture, accountFilter, signal: abort.signal,
        });
        if (stream) {
          const hasSearch = Array.isArray(geminiBody.tools) && geminiBody.tools.some((t) => t && typeof t === 'object' && t.googleSearch !== undefined);
          const converter = new converters.OpenAIStreamConverter({
            requestedModel: spec.displayModel, upstreamModel: spec.upstreamModel,
            includeUsage, includeGrounding: hasSearch,
          });
          const cfg = this.getConfig();
          const sseKeepaliveOn = cfg.sseKeepaliveEnabled !== false;
          const preHeaderDeadline = this._preHeaderDeadline(cfg, ctx, true);
          const channel = new AsyncChannel(upstreamStream);
          let committedEarly = false;
          let emittedAny = false;
          try {
            while (true) {
              let timeoutMs = null;
              if (!sseHeadersSent) {
                if (preHeaderDeadline != null) timeoutMs = Math.max(0, preHeaderDeadline - Date.now());
              } else if (sseKeepaliveOn || (committedEarly && !emittedAny)) {
                timeoutMs = this._keepaliveIntervalMs();
              }
              const next = await channel.next(timeoutMs);
              if (next.kind === 'timeout') {
                if (!sseHeadersSent) {
                  committedEarly = true;
                  this._sendStreamHeaders(res, ctx.allowedOrigin, true);
                  sseHeadersSent = true;
                }
                if (res.destroyed || res.writableEnded) throw abortErr();
                res.write(': keepalive\n\n');
                continue;
              }
              if (next.kind === 'done') break;
              const chunk = next.value;
              if (responseCapture) responseCapture.appendUpstreamChunk(chunk, true);
              const out = converter.convert(chunk);
              if (out) {
                if (!sseHeadersSent) {
                  this._sendStreamHeaders(res, ctx.allowedOrigin, true);
                  sseHeadersSent = true;
                }
                this._sendGenerationFrame(res, `data: ${JSON.stringify(out)}\n\n`, responseCapture, () => JSON.stringify(out, null, 2));
                emittedAny = true;
              }
            }
          } finally { channel.cancel(); }
          if (committedEarly && !emittedAny) throw mkError('transportError', '上游响应为空。', { status: 502 });
          let terminalDelivered = false;
          const stop = converter.finish();
          if (stop) {
            if (!sseHeadersSent) {
              this._sendStreamHeaders(res, ctx.allowedOrigin, true);
              sseHeadersSent = true;
            }
            this._sendGenerationFrame(res, `data: ${JSON.stringify(stop)}\n\n`, responseCapture, () => JSON.stringify(stop, null, 2));
            trace.setClientFinishReason(stop.choices && stop.choices[0] ? stop.choices[0].finish_reason : null);
            emittedAny = true;
            terminalDelivered = true;
          }
          if (!sseHeadersSent) {
            this._sendStreamHeaders(res, ctx.allowedOrigin, true);
            sseHeadersSent = true;
          }
          const trailingUsage = converter.trailingUsageChunkIfNeeded();
          if (trailingUsage) {
            this._sendGenerationFrame(res, `data: ${JSON.stringify(trailingUsage)}\n\n`, responseCapture, () => JSON.stringify(trailingUsage, null, 2));
          }
          if (res.destroyed || res.writableEnded) throw abortErr();
          res.end('data: [DONE]\n\n');
          if (responseCapture) responseCapture.appendClientFrame('data: [DONE]\n\n');
          this._recordFinish(recID, 'success', 200, null, null);
          this._recordQuotaUsage(trace, spec);
          const merged = responseCapture ? responseCapture.mergedUpstream() : null;
          const truncated = responseCapture ? responseCapture.mergeWasTruncated : false;
          const clientMerged = (responseCapture && merged)
            ? responseCapture.describe(converters.openAINonStreamResponse(merged, spec.displayModel, spec.upstreamModel), truncated)
            : null;
          await this._saveChatCaptureIfNeeded(Object.assign({}, commonCapture, {
            accountLabel: trace.accountLabel, httpStatus: 200, response: responseCapture,
            upstreamMerged: responseCapture ? responseCapture.describe(merged, truncated) : '',
            clientMerged, errorMessage: null,
          }));
        } else {
          const chunks = [];
          for await (const chunk of upstreamStream) {
            if (abort.signal.aborted) throw abortErr();
            chunks.push(chunk);
            if (responseCapture) responseCapture.appendUpstreamChunk(chunk, false);
          }
          if (abort.signal.aborted) throw abortErr();
          const merged = wire.mergeChunks(chunks, true);
          const openAIResp = converters.openAINonStreamResponse(merged, spec.displayModel, spec.upstreamModel);
          this._sendJSON(res, 200, ctx.allowedOrigin, openAIResp, null);
          trace.setClientFinishReason(openAIResp.choices && openAIResp.choices[0] ? openAIResp.choices[0].finish_reason : null);
          this._recordFinish(recID, 'success', 200, null, null);
          this._recordQuotaUsage(trace, spec);
          let clientMerged = null;
          if (responseCapture) {
            const prettyOpenAI = JSON.stringify(openAIResp, null, 2);
            responseCapture.replaceClientResponse(prettyOpenAI);
            clientMerged = responseCapture.describe(openAIResp, false, prettyOpenAI);
          }
          await this._saveChatCaptureIfNeeded(Object.assign({}, commonCapture, {
            accountLabel: trace.accountLabel, httpStatus: 200, response: responseCapture,
            upstreamMerged: responseCapture ? responseCapture.describe(merged) : '',
            clientMerged, errorMessage: null,
          }));
        }
      } catch (e) {
        const outcome = this._handleGenerationFailure(e, {
          id: recID, kind: 'OpenAI', res, capture: responseCapture,
          streamFrames: sseHeadersSent ? (msg) => [`data: ${msg}\n\n`, 'data: [DONE]\n\n'] : null,
          listenerId: ctx.listenerId, allowedOrigin: ctx.allowedOrigin,
        });
        const upMerged = responseCapture
          ? responseCapture.describe(responseCapture.mergedUpstream(), responseCapture.mergeWasTruncated)
          : '';
        await this._saveChatCaptureIfNeeded(Object.assign({}, commonCapture, {
          accountLabel: trace.accountLabel, httpStatus: outcome.status, response: responseCapture,
          upstreamMerged: upMerged, clientMerged: null, errorMessage: outcome.message,
        }));
      } finally {
        res.removeListener('close', onResClose);
      }
    } finally {
      if (reservation) { try { this.sharedKeys.settle(reservation); } catch { /* ignore */ } }
    }
  }

  // ---------------- Gemini native /v1beta/models/{model}:generateContent ----------------

  async _handleGeminiNative(req, res, ctx, modelName, isStream, sseFormat, sharedKey) {
    const received = { startedAt: Date.now() };
    const delivery = isStream ? (sseFormat ? 'SSE' : 'JSON 流') : 'Sync';
    try { await this._readBody(req); }
    catch (e) {
      const status = e.httpStatus || 400;
      if (status === 413) this._sendJSON(res, 413, ctx.allowedOrigin, clientErrorPayload('Gemini', 413, 'Request body exceeds 32 MiB'), null);
      return;
    }
    let body;
    try {
      body = JSON.parse(req.bodyText || '');
      if (body === null || typeof body !== 'object') throw new Error('invalid');
    } catch {
      await this._rejectInvocation(req, res, ctx, {
        kind: 'Gemini', status: 400, message: 'Invalid JSON body', received, model: modelName, delivery, sharedKey,
      });
      return;
    }
    const spec = this.resolveModel(modelName);
    if (!spec) {
      await this._rejectInvocation(req, res, ctx, {
        kind: 'Gemini', status: 404, message: `Unknown model: ${modelName}`, received, model: modelName, delivery, sharedKey,
      });
      return;
    }
    if (sharedKey && !allowsModel(sharedKey, spec.upstreamModel)) {
      await this._rejectInvocation(req, res, ctx, {
        kind: 'Gemini', status: 403, message: `分享 Key 未授权使用模型：${spec.displayModel}`, received,
        model: spec.displayModel, delivery, sharedKey,
      });
      return;
    }
    let geminiBody;
    try {
      geminiBody = converters.prepareNativeGeminiRequest(body, spec);
    } catch (e) {
      await this._rejectInvocation(req, res, ctx, {
        kind: 'Gemini', status: 400, message: e.message || 'Invalid request body', received,
        model: spec.displayModel, delivery, sharedKey,
      });
      return;
    }
    if (sharedKey) {
      const limitReject = contextLimitRejection(sharedKey, geminiBody);
      if (limitReject) {
        await this._rejectInvocation(req, res, ctx, {
          kind: 'Gemini', status: 400, message: limitReject.message, received,
          model: spec.displayModel, delivery, code: 'context_length_exceeded', sharedKey,
        });
        return;
      }
    }
    let reservation = null;
    if (sharedKey) {
      try { reservation = this.sharedKeys.reserve(sharedKey.id); }
      catch (e) {
        await this._rejectInvocation(req, res, ctx, {
          kind: 'Gemini', status: e.statusCode || 403, message: e.message || '分享 Key 不可用。', received,
          model: spec.displayModel, delivery, sharedKey,
        });
        return;
      }
    }
    try {
      const { trace, captureEnabled } = this._recordStart(req, {
        kind: 'Gemini', model: spec.displayModel, delivery, spec, sharedKey, startedAt: received.startedAt,
      });
      const recID = trace.id;
      const startedAt = received.startedAt;
      const capture = captureEnabled ? new UpstreamCaptureCollector() : null;
      const reqHeadersText = captureEnabled ? formatSanitizedHeaders(req.headers) : '';
      const responseCapture = captureEnabled ? new ResponseCaptureBuffer({ coalesceSignedTail: false }) : null;
      const commonCapture = {
        invocationID: recID, capture, kind: 'Gemini', model: spec.displayModel, stream: isStream,
        startedAt, method: req.method, clientPath: req.path, reqHeaders: reqHeadersText, clientReqBody: req.bodyText,
        keyID: trace.keyID, keyName: trace.keyName,
      };

      const savedResponse = this.replayStore.consume('Gemini', delivery);
      if (savedResponse != null) {
        trace.markReplay();
        try {
          this._writeReplayResponse(res, delivery, savedResponse, ctx.allowedOrigin);
          if (responseCapture) responseCapture.replaceClientResponse(savedResponse);
          this._recordFinish(recID, 'success', 200, null, null);
          await this._saveChatCaptureIfNeeded(Object.assign({}, commonCapture, {
            accountLabel: trace.accountLabel, httpStatus: 200, response: responseCapture,
            upstreamMerged: '', clientMerged: savedResponse, errorMessage: null,
          }));
        } catch (e) {
          const outcome = this._handleGenerationFailure(e, {
            id: recID, kind: 'Gemini', res, capture: responseCapture, streamFrames: null, listenerId: ctx.listenerId, allowedOrigin: ctx.allowedOrigin,
          });
          await this._saveChatCaptureIfNeeded(Object.assign({}, commonCapture, {
            accountLabel: trace.accountLabel, httpStatus: outcome.status, response: responseCapture,
            upstreamMerged: '', clientMerged: null, errorMessage: outcome.message,
          }));
        }
        return;
      }

      const accountFilter = sharedKey ? (account) => allowsAccount(sharedKey, account) : null;
      let streamHeadersSent = false;
      let beganJSONArray = false;
      let sseHeadersSent = false;
      const abort = new AbortController();
      const onResClose = () => { if (!res.writableFinished) { try { abort.abort(); } catch { /* ignore */ } } };
      res.on('close', onResClose);
      try {
        if (abort.signal.aborted) throw abortErr();
        const upstreamStream = this.upstream.streamGenerateContent({
          geminiBody, spec, trace, capture, accountFilter, signal: abort.signal,
        });
        if (isStream) {
          const grounding = new GeminiGroundingMetadata();
          let terminalDelivered = false;
          let clientClosedAfterTerminal = false;
          let committedEarly = false;
          let emittedAny = false;
          const cfg = this.getConfig();
          const sseKeepaliveOn = cfg.sseKeepaliveEnabled !== false;
          const preHeaderDeadline = sseFormat ? this._preHeaderDeadline(cfg, ctx, true) : null;
          const channel = new AsyncChannel(upstreamStream);
          try {
            while (true) {
              let timeoutMs = null;
              if (!sseFormat) timeoutMs = null;
              else if (!streamHeadersSent) {
                if (preHeaderDeadline != null) timeoutMs = Math.max(0, preHeaderDeadline - Date.now());
              } else if (sseKeepaliveOn || (committedEarly && !emittedAny)) {
                timeoutMs = this._keepaliveIntervalMs();
              }
              const next = await channel.next(timeoutMs);
              if (next.kind === 'timeout') {
                if (!streamHeadersSent) {
                  committedEarly = true;
                  this._sendStreamHeaders(res, ctx.allowedOrigin, true);
                  sseHeadersSent = true;
                  streamHeadersSent = true;
                }
                if (res.destroyed || res.writableEnded) throw abortErr();
                res.write(': keepalive\n\n');
                continue;
              }
              if (next.kind === 'done') break;
              const chunk = next.value;
              if (responseCapture) responseCapture.appendUpstreamChunk(chunk, true);
              const groundingDelta = chunk.groundingMetadata ? grounding.streamDelta(chunk.groundingMetadata) : null;
              const item = chunk.toGeminiJSONValue(groundingDelta);
              if (!item || typeof item !== 'object' || Object.keys(item).length === 0) continue;
              if (!streamHeadersSent) {
                this._sendStreamHeaders(res, ctx.allowedOrigin, sseFormat);
                sseHeadersSent = sseFormat;
                streamHeadersSent = true;
              }
              let encoded;
              try { encoded = JSON.stringify(item); } catch { continue; }
              const frame = sseFormat ? `data: ${encoded}\n\n` : (beganJSONArray ? ',' : '[') + encoded;
              const finishReason = item.candidates && item.candidates[0] ? item.candidates[0].finishReason : null;
              const blockReason = item.promptFeedback ? item.promptFeedback.blockReason : null;
              const isTerminalSSE = sseFormat && ((typeof finishReason === 'string' && finishReason.length > 0)
                || (typeof blockReason === 'string' && blockReason.length > 0));
              if (isTerminalSSE) {
                if (res.destroyed || res.writableEnded) throw abortErr();
              }
              this._sendGenerationFrame(res, frame, responseCapture, () => JSON.stringify(item, null, 2));
              emittedAny = true;
              if (!sseFormat) beganJSONArray = true;
              if (isTerminalSSE) terminalDelivered = true;
            }
          } catch (e) {
            if (terminalDelivered && isAbortError(e) && !this._hasStopped(ctx.listenerId)) {
              try { res.destroy(); } catch { /* ignore */ }
              clientClosedAfterTerminal = true;
            } else {
              throw e;
            }
          } finally { channel.cancel(); }
          if (committedEarly && !emittedAny) throw mkError('transportError', '上游响应为空。', { status: 502 });
          if (!clientClosedAfterTerminal) {
            if (!streamHeadersSent) {
              this._sendStreamHeaders(res, ctx.allowedOrigin, sseFormat);
              sseHeadersSent = sseFormat;
              streamHeadersSent = true;
            }
            if (!sseFormat) {
              if (res.destroyed || res.writableEnded) throw abortErr();
              const end = beganJSONArray ? ']' : '[]';
              this._sendGenerationFrame(res, end, responseCapture);
            }
            if (!res.destroyed && !res.writableEnded) {
              try { res.end(); } catch { /* ignore */ }
            }
          }
          this._recordFinish(recID, 'success', 200, null, null);
          this._recordQuotaUsage(trace, spec);
          const merged = responseCapture
            ? responseCapture.describe(responseCapture.mergedUpstream(), responseCapture.mergeWasTruncated)
            : '';
          await this._saveChatCaptureIfNeeded(Object.assign({}, commonCapture, {
            accountLabel: trace.accountLabel, httpStatus: 200, response: responseCapture,
            upstreamMerged: merged || '', clientMerged: merged ? merged : null, errorMessage: null,
          }));
        } else {
          const chunks = [];
          for await (const chunk of upstreamStream) {
            if (abort.signal.aborted) throw abortErr();
            chunks.push(chunk);
            if (responseCapture) responseCapture.appendUpstreamChunk(chunk, false);
          }
          if (abort.signal.aborted) throw abortErr();
          const merged = wire.mergeChunks(chunks);
          this._sendJSON(res, 200, ctx.allowedOrigin, merged, null);
          this._recordFinish(recID, 'success', 200, null, null);
          this._recordQuotaUsage(trace, spec);
          let mergedText = '';
          if (responseCapture) {
            const prettyMerged = JSON.stringify(merged, null, 2);
            responseCapture.replaceClientResponse(prettyMerged);
            mergedText = responseCapture.describe(merged, false, prettyMerged);
          }
          await this._saveChatCaptureIfNeeded(Object.assign({}, commonCapture, {
            accountLabel: trace.accountLabel, httpStatus: 200, response: responseCapture,
            upstreamMerged: mergedText, clientMerged: mergedText ? mergedText : null, errorMessage: null,
          }));
        }
      } catch (e) {
        const outcome = this._handleGenerationFailure(e, {
          id: recID, kind: 'Gemini', res, capture: responseCapture,
          streamFrames: streamHeadersSent ? (msg) => [sseFormat ? `data: ${msg}\n\n` : (beganJSONArray ? ',' : '[') + msg + ']'] : null,
          listenerId: ctx.listenerId, allowedOrigin: ctx.allowedOrigin,
        });
        const upMerged = responseCapture
          ? responseCapture.describe(responseCapture.mergedUpstream(), responseCapture.mergeWasTruncated)
          : '';
        await this._saveChatCaptureIfNeeded(Object.assign({}, commonCapture, {
          accountLabel: trace.accountLabel, httpStatus: outcome.status, response: responseCapture,
          upstreamMerged: upMerged, clientMerged: null, errorMessage: outcome.message,
        }));
      } finally {
        res.removeListener('close', onResClose);
      }
    } finally {
      if (reservation) { try { this.sharedKeys.settle(reservation); } catch { /* ignore */ } }
    }
  }

  // ---------------- State snapshot ----------------

  getState() {
    const cfg = this.getConfig();
    const hasKey = !!localkey.normalized(cfg.localAPIKey);
    const entries = this.modelCatalog.entries;
    return {
      isRunning: this.isRunning,
      isStarting: this.isStarting,
      boundPort: this.boundPort,
      lastError: this.lastError,
      startedAt: this.startedAt,
      lanAddress: cfg.allowLANAccess && hasKey ? this.lanAddress : null,
      activeRequestCount: this.invocationTraces.size,
      liveInvocations: this.liveInvocations.slice(0, 48),
      effectiveAllowLANAccess: !!(cfg.allowLANAccess && hasKey),
      modelCatalogCount: entries.length,
      discoveredModelCount: entries.filter((e) => entryRequiredTier(e) == null).length,
      usesDefaultCatalog: this.isRunning ? this.modelCatalog.usesDefaults : false,
    };
  }
}

module.exports = {
  LocalHTTPServer,
  AsyncChannel,
  canonicalPath, parseGeminiAction, collapseSlashes, rewriteGeminiAction,
  isAllowedHost, isTunnelHost, isLoopbackAddress, isPrivateLANIPv4, isWebOrigin, browserOrigin, preferredLANIPv4,
  formatSanitizedHeaders, corsHeaders, statusText,
};
