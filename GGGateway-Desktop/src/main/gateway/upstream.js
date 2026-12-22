'use strict';
// MakerSuiteClient.swift port — upstream GenerateContent client with multi-account failover,
// automatic continuation rounds, retries, cooldowns and WAA request signing.

const https = require('https');
const { agentForHTTPS } = require('./proxy');
const util = require('../util');
const {
  BASE_MODELS, resolveModelSpec, resolveBuiltin, canonicalUpstreamModel,
} = require('./models');
const {
  MakerSuiteHTTPError, retryAction, makeUpstreamError, describeUpstreamError, upstreamStatusFor, REGION_PAUSE_NOTICE, cooldownDuration,
} = require('./errors');
const {
  encodeRequest, contentDigest, RequestSlot, WireStreamDecoder, GeminiDecodedChunk, Round, MakerSuiteOutputContinuation,
} = require('./wire');
const {
  effectiveCookies, sapisidValues, sessionHasSAPISID, computeSAPISIDAuthorization, mergeResponseCookies, activeCooldown,
} = require('./accounts');
const tiers = require('./tiers');
const waa = require('./waa');
const sessionRotate = require('./sessionRotate');
const { parseListModels } = require('./catalog');
const { parseSetCookies } = require('./waa');

const GENERATE_URL = 'https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/GenerateContent';
const BENEFIT_TIER_URL = 'https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/GetAiStudioBenefitTier';
const LIST_MODELS_URL = 'https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/ListModels';
const ORIGIN = 'https://aistudio.google.com';
const ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9,en;q=0.8';

function mkError(kind, message = '', extra = {}) {
  const fullMessage = describeUpstreamError(kind, message, extra);
  const status = upstreamStatusFor(kind, extra);
  return makeUpstreamError(kind, fullMessage, Object.assign({}, extra, { status }));
}

function candidateUnavailable(reason, sessionChanged = false) {
  return { __candidateUnavailable: true, reason, sessionChanged, message: reason.message, isCandidateUnavailable: true };
}

function abortError() {
  const e = new Error('aborted');
  e.name = 'AbortError';
  e.code = 'ABORT_ERR';
  return e;
}

function isAbort(e) { return !!e && (e.name === 'AbortError' || e.code === 'ABORT_ERR' || e.code === 'ERR_ABORTED'); }

function headersToMap(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined || v === null) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

function classifyTransportError(error, hadOutput = false) {
  if (!error) return null;
  if (error.isUpstream || error.isWAAError || isAbort(error)) return null;
  const code = String(error.code || '');
  const detail = String(error.message || '').trim();
  if (code === 'ETIMEDOUT' || /timeout|timed out/i.test(detail)) {
    return mkError('transportError', `上游连接或等待响应超时（${detail}）`, { status: 504 });
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return mkError('transportError', `无法解析上游域名，请检查网络连接或代理配置（${detail}）`, { status: 502 });
  }
  if (code === 'ECONNREFUSED') {
    return mkError('transportError', `无法连接到上游服务器，请检查代理节点是否可用（${detail}）`, { status: 502 });
  }
  if (code === 'ECONNRESET' || code === 'EPIPE') {
    return mkError('transportError', hadOutput ? `上游或代理在生成中途意外断开连接（${detail}）` : `上游或代理连接意外中断（${detail}）`, { status: 502 });
  }
  if (code === 'ECONNABORTED' || code === 'ENETUNREACH' || code === 'EHOSTUNREACH') {
    return mkError('transportError', `本机网络中断，常见于切后台、切网或代理重启（${detail}）`, { status: 502 });
  }
  if (code.startsWith('ERR_TLS') || code.startsWith('ERR_SSL') || /certificate|self signed|TLS|SSL/i.test(detail)) {
    return mkError('transportError', `上游 TLS 安全连接失败，请检查代理节点或系统时间（${detail}）`, { status: 502 });
  }
  if (code === 'ERR_HTTP2_STREAM_ERROR' || code === 'ERR_HTTP2_SESSION_ERROR') {
    return mkError('transportError', hadOutput ? `上游或代理在生成中途断开连接（${detail}）` : `上游或代理连接中断（${detail}）`, { status: 502 });
  }
  return null;
}

function extractPromptSample(geminiBody) {
  if (!geminiBody || !Array.isArray(geminiBody.contents)) return '';
  for (let i = geminiBody.contents.length - 1; i >= 0; i--) {
    const turn = geminiBody.contents[i];
    if (!turn || typeof turn !== 'object') continue;
    const role = String(turn.role || 'user').toLowerCase();
    if (role !== 'user' || !Array.isArray(turn.parts)) continue;
    for (let j = turn.parts.length - 1; j >= 0; j--) {
      const part = turn.parts[j];
      if (part && typeof part.text === 'string' && part.text.trim()) return part.text.trim().slice(0, 256);
    }
  }
  return '';
}

function parseBenefitTierResponse(raw) {
  // v0.2.3: arr[0] is the benefit code, arr[2] tells whether the subscription is a paid plan.
  return tiers.parseBenefitTier(raw);
}

// ---------------- Network diagnostics (UpstreamDiagnostics.kt) ----------------
// Measures DNS / TCP / TLS / send / wait-for-headers / receive durations for each upstream call
// and logs the phase where a transport failure happened. Only fixed codes, never raw messages.

function createUpstreamTimings(endpoint) {
  const started = Date.now();
  const marks = { socket: null, lookupEnd: null, connect: null, secure: null, sent: null, headers: null, end: null, reused: null };
  const att = (req) => {
    req.on('socket', (socket) => {
      if (marks.socket != null) return;
      marks.socket = Date.now();
      marks.reused = socket.connecting === false;
      socket.once('lookup', () => { if (marks.lookupEnd == null) marks.lookupEnd = Date.now(); });
      socket.once('connect', () => { if (marks.connect == null) marks.connect = Date.now(); });
      socket.once('secureConnect', () => { if (marks.secure == null) marks.secure = Date.now(); });
    });
    req.on('finish', () => { if (marks.sent == null) marks.sent = Date.now(); });
    req.on('response', (res) => {
      if (marks.headers == null) marks.headers = Date.now();
      res.once('end', () => { if (marks.end == null) marks.end = Date.now(); });
    });
  };
  const phaseLabel = () => {
    if (marks.end != null) return '完成';
    if (marks.headers != null) return '接收上游响应';
    if (marks.sent != null) return '等待上游响应头';
    if (marks.secure != null || marks.connect != null) return '发送请求';
    if (marks.socket != null) return '等待连接';
    return '准备请求';
  };
  const duration = (from, to) => (from != null && to != null ? Math.max(0, to - from) : null);
  const summary = (extraError) => {
    const base = marks.socket != null ? marks.socket : started;
    const nowMs = Date.now();
    const parts = [`endpoint=${endpoint}`, `phase=${phaseLabel()}`, `taskMs=${Math.max(0, nowMs - started)}`];
    parts.push('proto=https');
    parts.push(`reused=${marks.reused == null ? 'unknown' : marks.reused}`);
    const dns = duration(base, marks.lookupEnd);
    const tcp = duration(marks.lookupEnd != null ? marks.lookupEnd : base, marks.connect);
    const tls = duration(marks.connect != null ? marks.connect : base, marks.secure);
    const send = duration(marks.secure != null ? marks.secure : (marks.connect != null ? marks.connect : base), marks.sent);
    const wait = duration(marks.sent != null ? marks.sent : base, marks.headers);
    const receive = duration(marks.headers, marks.end);
    if (dns != null) parts.push(`dnsMs=${dns}`);
    if (tcp != null) parts.push(`tcpMs=${tcp}`);
    if (tls != null) parts.push(`tlsMs=${tls}`);
    if (send != null) parts.push(`sendMs=${send}`);
    if (wait != null) parts.push(`waitMs=${wait}`);
    if (receive != null) parts.push(`receiveMs=${receive}`);
    if (extraError) parts.push(`error=${extraError}`);
    return parts.join(' ');
  };
  const failureReason = (error) => {
    const code = String((error && error.code) || '');
    if (code === 'ETIMEDOUT' || /timeout|timed out/i.test(String((error && error.message) || ''))) return '超时';
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '失败（DNS 解析）';
    if (code.startsWith('ERR_TLS') || code.startsWith('ERR_SSL') || /certificate|self signed/i.test(String((error && error.message) || ''))) return '失败（TLS）';
    return '中断';
  };
  const errorCode = (error) => String((error && (error.code || error.name)) || 'Error').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40) || 'Error';
  return { attach: att, summary, failureReason, errorCode };
}

function logUpstreamFailure(logger, prefix, timings, error) {
  if (!timings || !logger) return;
  const reason = timings.failureReason(error);
  try {
    logger.warn('UpstreamNet', `${prefix} 上游传输${reason} ${timings.summary(timings.errorCode(error))}`);
  } catch { /* ignore */ }
}

function formatTime(ms) {
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); } catch { return new Date(ms).toISOString(); }
}

class MakerSuiteClient {
  constructor({ pool, getConfig, logger, signer, rawTraffic = null }) {
    this.pool = pool;
    this.getConfig = getConfig || (() => ({}));
    this.logger = logger || { info() {}, warn() {}, error() {}, debug() {} };
    this.signer = signer;
    this.rawTraffic = rawTraffic;
    this.networkingEnabled = false;
    this.activeCalls = new Map(); // callID -> ctx
    this._pausingCtx = null;
    // AccountPool notifies region pauses through this callback.
    this.pool.onRegionPauseTriggered = (message) => {
      const err = mkError('regionPaused', message);
      this._cancelAll(err, this._pausingCtx);
    };
  }

  updateConfig() { /* config is read via getConfig() on each call */ }

  setNetworkingEnabled(enabled) {
    const next = !!enabled;
    if (this.networkingEnabled === next) return;
    this.networkingEnabled = next;
    if (!next) this.cancelActiveCallsForServiceStop();
  }

  _cancelAll(error, exceptCtx = null) {
    for (const ctx of Array.from(this.activeCalls.values())) {
      if (exceptCtx && ctx === exceptCtx) continue;
      if (!ctx.cancelError) ctx.cancelError = error;
      try { ctx.controller.abort(); } catch { /* ignore */ }
    }
  }

  cancelActiveCallsForServiceStop() {
    this._cancelAll(mkError('serviceNotRunning'));
  }

  pauseForRegion(message, currentCtx) {
    if (this.pool.regionPauseMessage) return;
    this._pausingCtx = currentCtx || null;
    try {
      this.pool.pauseUpstreamForRegion(message);
    } finally {
      this._pausingCtx = null;
    }
  }

  checkAccountAvailability(accountId, revision, model) {
    if (!this.networkingEnabled) throw mkError('serviceNotRunning');
    if (this.pool.regionPauseMessage) throw mkError('regionPaused', this.pool.regionPauseMessage);
    const profile = this.pool.profile(accountId);
    if (!profile || (revision && profile.modelCatalogRevision !== revision)) {
      throw candidateUnavailable(mkError('notSignedIn'), true);
    }
    if (!profile.isEnabled || !sessionHasSAPISID(profile.session)) {
      throw candidateUnavailable(mkError('notSignedIn'));
    }
    if (profile.verificationRequiredMessage) {
      throw candidateUnavailable(mkError('accountsRequireVerification', profile.verificationRequiredMessage));
    }
    const cd = activeCooldown(profile, model);
    if (cd) {
      const seconds = Math.max(1, Math.ceil((cd.until - Date.now()) / 1000));
      throw candidateUnavailable(mkError('allCooldown', '', { retryAfterSeconds: seconds }));
    }
    return profile;
  }

  ingestSetCookies(setCookies, url, accountId, revision, authUserIndex) {
    if (!setCookies || !setCookies.length) return;
    if (this.pool.editingCredentials && this.pool.editingCredentials.has(accountId)) return;
    const p = this.pool.profile(accountId);
    if (!p) return;
    if (revision && p.modelCatalogRevision !== revision) return;
    if (authUserIndex && p.session.authUserIndex !== authUserIndex) return;
    let host = 'alkalimakersuite-pa.clients6.google.com';
    try { host = new URL(url).hostname; } catch { /* ignore */ }
    const parsed = parseSetCookies(setCookies, host);
    if (!parsed.length) return;
    // v0.2.3: a Set-Cookie batch must not wipe a valid login by deleting SAPISID.
    const merged = mergeResponseCookies(p.session.cookies, parsed);
    if (!merged) return;
    p.session.cookies = merged.merged;
    p.session.updatedAt = Date.now();
    try { this.pool._save(); } catch { /* ignore */ }
  }

  buildHeaders(session, forURL = GENERATE_URL, options = {}) {
    let host = 'alkalimakersuite-pa.clients6.google.com';
    let pathPart = '/';
    try { const u = new URL(forURL); host = u.hostname; pathPart = u.pathname; } catch { /* ignore */ }
    const cookies = effectiveCookies(session, host, pathPart);
    const sapisid = sapisidValues(cookies);
    if (!sapisid) return null;
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const headers = {};
    for (const [k, v] of Object.entries(session.templateHeaders || {})) {
      const lk = k.toLowerCase();
      if (lk === 'host' || lk === 'content-length' || lk === 'authorization' || lk === 'cookie') continue;
      headers[lk] = v;
    }
    headers['content-type'] = 'application/json+protobuf';
    headers['accept'] = headers['accept'] || '*/*';
    headers['accept-language'] = headers['accept-language'] || ACCEPT_LANGUAGE;
    headers['sec-fetch-dest'] = headers['sec-fetch-dest'] || 'empty';
    headers['sec-fetch-mode'] = headers['sec-fetch-mode'] || 'cors';
    headers['sec-fetch-site'] = headers['sec-fetch-site'] || 'same-site';
    headers['x-user-agent'] = headers['x-user-agent'] || 'grpc-web-javascript/0.1';
    // Fallback mode used after an upstream 403 "caller does not have permission": drop the tier
    // hint and use the default AI Studio site key in case the stored tier / page key is stale.
    const forceDefaultAPIKey = !!(options && options.forceDefaultAPIKey);
    const suppressTierHeader = !!(options && options.suppressTierHeader);
    headers['x-goog-api-key'] = forceDefaultAPIKey
      ? waa.DEFAULT_SITE_API_KEY
      : (session.apiKey || headers['x-goog-api-key'] || waa.DEFAULT_SITE_API_KEY);
    headers['x-goog-authuser'] = session.authUserIndex || headers['x-goog-authuser'] || '0';
    if (String(headers['x-aistudio-g1-tier'] || '').toUpperCase() === 'TIER0') delete headers['x-aistudio-g1-tier'];
    if (suppressTierHeader) {
      delete headers['x-aistudio-g1-tier'];
    } else {
      const tierHeader = tiers.tierHeaderValue(session.accountTier);
      if (tierHeader && headers['x-aistudio-g1-tier'] === undefined) headers['x-aistudio-g1-tier'] = tierHeader;
    }
    headers['authorization'] = computeSAPISIDAuthorization(sapisid);
    headers['cookie'] = cookieHeader;
    headers['origin'] = ORIGIN;
    headers['referer'] = `${ORIGIN}/`;
    headers['user-agent'] = waa.USER_AGENT;
    return headers;
  }

  // ---------------- Simple POST (ListModels / BenefitTier) ----------------

  _postOnce(url, bodyBuffer, headers, timeoutMs, signal, diag = {}) {
    let endpoint = '/$rpc';
    try { endpoint = new URL(url).pathname.split('/').pop() || endpoint; } catch { /* ignore */ }
    const timings = createUpstreamTimings(endpoint);
    const prefix = diag.prefix || '[control]';
    return new Promise((resolve, reject) => {
      const fail = (e) => {
        if (!(e && (e.name === 'AbortError' || e.code === 'ABORT_ERR' || e.code === 'ERR_ABORTED'))) {
          logUpstreamFailure(this.logger, prefix, timings, e);
        }
        reject(e);
      };
      const req = https.request(url, {
        method: 'POST',
        headers: Object.assign({}, headers, { 'content-length': Buffer.byteLength(bodyBuffer) }),
        timeout: timeoutMs,
        signal,
        agent: agentForHTTPS(),
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => { if (size < 4 * 1024 * 1024) { chunks.push(c); size += c.length; } });
        res.on('end', () => resolve({
          status: res.statusCode || 0,
          headers: headersToMap(res.headers),
          setCookies: typeof res.headers['set-cookie'] === 'object' && Array.isArray(res.headers['set-cookie'])
            ? res.headers['set-cookie'] : (res.headers['set-cookie'] ? [res.headers['set-cookie']] : []),
          buffer: Buffer.concat(chunks),
        }));
        res.on('error', fail);
      });
      timings.attach(req);
      req.on('timeout', () => { const e = new Error('连接上游超时'); e.code = 'ETIMEDOUT'; req.destroy(e); });
      req.on('error', fail);
      if (bodyBuffer.length) req.write(bodyBuffer);
      req.end();
    });
  }

  async fetchModelCatalog(account, revision) {
    if (!this.networkingEnabled) throw mkError('serviceNotRunning');
    if (this.pool.regionPauseMessage) throw mkError('regionPaused', this.pool.regionPauseMessage);
    const current = this.pool.profile(account.id);
    if (!current || !current.isEnabled || !sessionHasSAPISID(current.session)) throw abortError();
    if (current.modelCatalogRevision !== (revision || account.modelCatalogRevision)) throw abortError();
    const headers = this.buildHeaders(current.session, LIST_MODELS_URL);
    if (!headers) throw mkError('notSignedIn');
    const ctx = { controller: new AbortController(), cancelError: null };
    const callID = util.uuid();
    this.activeCalls.set(callID, ctx);
    let r;
    try {
      r = await this._postOnce(LIST_MODELS_URL, Buffer.from('[]'), headers, 10000, ctx.controller.signal, { prefix: `[${account.id.slice(0, 6)}]` });
    } catch (e) {
      if (ctx.cancelError) throw ctx.cancelError;
      throw classifyTransportError(e) || e;
    } finally {
      this.activeCalls.delete(callID);
    }
    if (ctx.cancelError) throw ctx.cancelError;
    const rawText = r.buffer.toString('utf8');
    const failure = r.status === 200 ? null : new MakerSuiteHTTPError(r.status, rawText);
    if (failure && failure.kind === 'unsupportedRegion') {
      this.pauseForRegion(failure.message, ctx);
      throw mkError('httpError', '', { failure });
    }
    const latest = this.pool.profile(account.id);
    if (!latest || latest.modelCatalogRevision !== (revision || account.modelCatalogRevision)
      || latest.session.authUserIndex !== current.session.authUserIndex) throw abortError();
    if (failure) {
      if (failure.kind === 'verificationRequired') this.pool.markVerificationRequired(account.id, latest.modelCatalogRevision, failure.message);
      throw mkError('httpError', '', { failure });
    }
    const models = parseListModels(r.buffer);
    this.ingestSetCookies(r.setCookies, LIST_MODELS_URL, account.id, latest.modelCatalogRevision, current.session.authUserIndex);
    return models;
  }

  async probeBenefitTier(accountId, { confirmingLogin = false, allowWhenStopped = false } = {}) {
    if (!(allowWhenStopped || this.networkingEnabled)) return { ok: false, status: 'skipped', reason: 'service_stopped' };
    if (this.pool.regionPauseMessage) return { ok: false, status: 'skipped', reason: 'region_paused' };
    const profile = this.pool.profile(accountId);
    if (!profile || (!confirmingLogin && !sessionHasSAPISID(profile.session))) return { ok: false, status: 'skipped', reason: 'no_session' };
    if (this.pool.editingCredentials && this.pool.editingCredentials.has(accountId)) return { ok: false, status: 'skipped', reason: 'editing' };
    const headers = this.buildHeaders(profile.session, BENEFIT_TIER_URL);
    if (!headers) return { ok: false, status: 'skipped', reason: 'no_headers' };
    const startedAt = Date.now();
    const ctx = { controller: new AbortController(), cancelError: null };
    const callID = util.uuid();
    this.activeCalls.set(callID, ctx);
    let r;
    try {
      r = await this._postOnce(BENEFIT_TIER_URL, Buffer.from('[]'), headers, 10000, ctx.controller.signal, { prefix: `[${accountId.slice(0, 6)}]` });
    } catch (e) {
      this.activeCalls.delete(callID);
      if (ctx.cancelError) return { ok: false, status: 'cancelled' };
      return { ok: false, status: 'network_error', message: e && e.message ? e.message : String(e) };
    }
    this.activeCalls.delete(callID);
    if (ctx.cancelError) return { ok: false, status: 'cancelled' };
    const durationMs = Math.max(0, Date.now() - startedAt);
    const rawText = r.buffer.toString('utf8');
    const failure = r.status === 200 ? null : new MakerSuiteHTTPError(r.status, rawText);
    const cleaned = rawText.trim().replace(/^\)\]\}'\s*/, '');
    const cfg = this.getConfig();
    if (cfg.rawCaptureEnabled && cfg.ownerSaveCaptures && this.rawTraffic) {
      try {
        this.rawTraffic.saveCapture({
          category: 'control', method: 'POST', clientPath: '/$rpc/MakerSuiteService/GetAiStudioBenefitTier',
          protocolKind: 'Debug', model: 'GetAiStudioBenefitTier', accountLabel: profile.label, stream: false,
          httpStatus: r.status, durationMs, clientRequestBody: '[]', upstreamRawResponse: rawText,
          clientRawResponse: cleaned, clientMergedResponse: cleaned, errorMessage: failure ? failure.message : null,
        });
      } catch { /* ignore */ }
    }
    if (failure && failure.kind === 'unsupportedRegion') {
      this.pauseForRegion(failure.message, ctx);
      return { ok: false, status: 'region_unsupported', httpStatus: r.status, message: failure.message };
    }
    const latest = this.pool.profile(accountId);
    if (!latest || latest.modelCatalogRevision !== profile.modelCatalogRevision
      || latest.session.authUserIndex !== profile.session.authUserIndex) return { ok: false, status: 'session_changed', httpStatus: r.status };
    if (failure && failure.kind === 'verificationRequired') this.pool.markVerificationRequired(accountId, profile.modelCatalogRevision, failure.message);
    this.ingestSetCookies(r.setCookies, BENEFIT_TIER_URL, accountId, profile.modelCatalogRevision, profile.session.authUserIndex);
    if (r.status === 401) return { ok: false, status: 'unauthorized', httpStatus: 401, failureKind: failure ? failure.kind : null, message: failure ? failure.message : '' };
    if (r.status !== 200) return { ok: false, status: 'http_error', httpStatus: r.status, failureKind: failure ? failure.kind : null, message: failure ? failure.message : '' };
    const tier = parseBenefitTierResponse(cleaned);
    if (!tier) return { ok: false, status: 'unparseable', httpStatus: r.status };
    if (confirmingLogin) this.pool.clearLoginRequired(accountId);
    this.pool.updateTier(accountId, tier);
    this.logger.info('Upstream', `账号[${profile.label}] 检测到等级：${tier}`);
    return { ok: true, status: 'ok', httpStatus: r.status, tier };
  }

  async fetchBenefitTier(accountId, options = {}) {
    try {
      const res = await this.probeBenefitTier(accountId, options);
      return res && res.status === 'ok' ? res.tier : null;
    } catch { return null; }
  }

  // ---------------- Web-session cookie rotation ----------------

  _rotateCookiesRequest(headers, bodyBuffer, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      const req = https.request(sessionRotate.ROTATE_COOKIES_URL, {
        method: 'POST',
        headers: Object.assign({}, headers, { 'content-length': Buffer.byteLength(bodyBuffer) }),
        timeout: timeoutMs,
        signal,
        agent: agentForHTTPS(),
      }, (res) => {
        const chunks = []; let size = 0;
        res.on('data', (c) => { if (size < 64 * 1024) { chunks.push(c); size += c.length; } });
        res.on('end', () => resolve({
          status: res.statusCode || 0,
          headers: headersToMap(res.headers),
          setCookies: Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'] : (res.headers['set-cookie'] ? [res.headers['set-cookie']] : []),
          buffer: Buffer.concat(chunks),
        }));
        res.on('error', reject);
      });
      req.on('timeout', () => { const e = new Error('Cookie 轮换请求超时'); e.code = 'ETIMEDOUT'; req.destroy(e); });
      req.on('error', reject);
      if (bodyBuffer.length) req.write(bodyBuffer);
      req.end();
    });
  }

  _rotationLogText(snapshot) {
    return (snapshot || []).filter((p) => p.present).map((p) => `${p.name} sha256:${p.sha8} expiresAt=${p.expiresAtIso || 'session'}`).join('；') || '无 __Secure-1PSIDTS / __Secure-3PSIDTS';
  }

  async rotateSessionCookies(accountId, { force = false } = {}) {
    if (!this._rotationInFlight) this._rotationInFlight = new Map();
    const key = String(accountId);
    if (this._rotationInFlight.has(key)) return this._rotationInFlight.get(key);
    const task = this._rotateSessionCookiesOnce(accountId, { force });
    this._rotationInFlight.set(key, task);
    try { return await task; } finally { this._rotationInFlight.delete(key); }
  }

  async _rotateSessionCookiesOnce(accountId, { force = false } = {}) {
    if (!this.networkingEnabled) return { ok: false, status: 'service_stopped', rotated: [] };
    if (this.pool.regionPauseMessage) return { ok: false, status: 'region_paused', rotated: [] };
    const profile = this.pool.profile(accountId);
    if (!profile) return { ok: false, status: 'no_account', rotated: [] };
    if (!profile.isEnabled) return { ok: false, status: 'disabled', rotated: [] };
    if (profile.loginRequired === true) return { ok: false, status: 'login_required', rotated: [] };
    if (this.pool.editingCredentials && this.pool.editingCredentials.has(accountId)) return { ok: false, status: 'editing', rotated: [] };
    if (!sessionHasSAPISID(profile.session)) return { ok: false, status: 'no_sapisid', rotated: [] };
    const headers = sessionRotate.buildRotateHeaders(profile.session);
    if (!headers) return { ok: false, status: 'no_sapisid', rotated: [] };
    const before = sessionRotate.psidtsSnapshot(profile.session);
    const ctx = { controller: new AbortController(), cancelError: null };
    const callID = util.uuid();
    this.activeCalls.set(callID, ctx);
    let r;
    try {
      r = await this._rotateCookiesRequest(headers, Buffer.from(sessionRotate.ROTATE_COOKIES_BODY, 'utf8'), 10000, ctx.controller.signal);
    } catch (e) {
      this.activeCalls.delete(callID);
      if (ctx.cancelError) return { ok: false, status: 'cancelled', rotated: [] };
      const message = e && e.message ? e.message : String(e);
      this.logger.warn('Session', `账号[${profile.label}] Cookie 轮换请求失败：${message}`);
      return { ok: false, status: 'network_error', rotated: [], message };
    }
    this.activeCalls.delete(callID);
    if (ctx.cancelError) return { ok: false, status: 'cancelled', rotated: [] };
    if (r.status === 401 || r.status === 403) {
      this.logger.warn('Session', `账号[${profile.label}] Cookie 轮换端点返回 HTTP ${r.status}（登录态可能已失效）`);
      return { ok: false, status: 'unauthorized', httpStatus: r.status, rotated: [] };
    }
    if (r.status !== 200) {
      this.logger.warn('Session', `账号[${profile.label}] Cookie 轮换端点返回 HTTP ${r.status}`);
      return { ok: false, status: 'http_error', httpStatus: r.status, rotated: [] };
    }
    const latest = this.pool.profile(accountId);
    if (!latest || latest.modelCatalogRevision !== profile.modelCatalogRevision
      || latest.session.authUserIndex !== profile.session.authUserIndex) return { ok: false, status: 'session_changed', rotated: [] };
    const applied = sessionRotate.applyRotateResponse(latest.session, r.setCookies, Date.now());
    if (applied.merged) {
      latest.session.cookies = applied.merged;
      latest.session.updatedAt = Date.now();
      try { this.pool._save(); } catch { /* ignore */ }
    }
    const responseCookieNames = applied.parsedNames || [];
    if (applied.rotated.length) {
      const after = sessionRotate.psidtsSnapshot(latest.session);
      this.logger.info('Session', `账号[${profile.label}] Cookie 轮换成功：${this._rotationLogText(after)}`);
      return {
        ok: true, status: 'rotated', httpStatus: r.status, rotated: applied.rotated,
        appliedNames: applied.applied, responseCookieNames, before, after,
      };
    }
    this.logger.warn('Session', `账号[${profile.label}] Cookie 轮换响应未包含新的 __Secure-1PSIDTS（响应 Cookie：${responseCookieNames.join(', ') || '无'}；当前 ${this._rotationLogText(before)}）`);
    return { ok: false, status: applied.reason || 'no_psidts', httpStatus: r.status, rotated: [], appliedNames: applied.applied, responseCookieNames, before };
  }

  async signRequest(ctx, accountId, accountRevision, model, digest, promptSample, requestID, refreshSession, previousRevision) {
    this.checkAccountAvailability(accountId, accountRevision, model);
    try {
      const signed = await this.signer.signDigest(accountId, digest, promptSample, { refreshSession, previousRevision, requestID });
      return signed;
    } catch (e) {
      const kind = e && e.signerKind;
      if (kind === 'serviceNotRunning') {
        this.checkAccountAvailability(accountId, accountRevision, model);
        throw mkError('serviceNotRunning');
      }
      if (kind === 'notLoggedIn') {
        this.checkAccountAvailability(accountId, accountRevision, model);
        throw candidateUnavailable(mkError('notSignedIn'));
      }
      if (kind === 'authRequired') {
        this.checkAccountAvailability(accountId, accountRevision, model);
        throw mkError('httpError', '', { failure: new MakerSuiteHTTPError(401, e.message || '认证失败') });
      }
      if (kind === 'verificationRequired') {
        this.pool.markVerificationRequired(accountId, accountRevision, e.message || '账号需要验证');
        throw candidateUnavailable(mkError('accountsRequireVerification', e.message || '账号需要验证'));
      }
      if (kind === 'regionUnsupported') {
        this.pauseForRegion(e.message || '当前出口地区不受支持', ctx);
        throw mkError('regionPaused', e.message || '当前出口地区不受支持');
      }
      if (isAbort(e) || (e && e.name === 'AbortError')) {
        if (ctx && ctx.cancelError) throw ctx.cancelError;
        throw e;
      }
      // bootstrapping / page errors
      this.checkAccountAvailability(accountId, accountRevision, model);
      throw mkError('transportError', e && e.message ? e.message : '页面签名失败', { status: 502 });
    }
  }

  // ---------------- Streaming GenerateContent ----------------

  async *streamGenerateContent({ geminiBody, spec, trace, capture = null, accountFilter = null, signal = null }) {
    const callID = util.uuid();
    const ctx = { id: callID, controller: new AbortController(), cancelError: null };
    this.activeCalls.set(callID, ctx);
    if (signal) {
      if (signal.aborted) { ctx.controller.abort(); }
      else {
        const onAbort = () => { try { ctx.controller.abort(); } catch { /* ignore */ } };
        signal.addEventListener('abort', onAbort, { once: true });
        ctx._removeSignalListener = () => signal.removeEventListener('abort', onAbort);
      }
    }
    try {
      yield* this._performStreamingWithMultiAccount({ ctx, geminiBody, spec, trace, capture, accountFilter });
    } finally {
      if (ctx._removeSignalListener) ctx._removeSignalListener();
      this.activeCalls.delete(callID);
      try { ctx.controller.abort(); } catch { /* ignore */ }
    }
  }

  async *_performStreamingWithMultiAccount({ ctx, geminiBody, spec, trace, capture, accountFilter }) {
    const requestID = trace.id;
    trace.inspectInput(geminiBody, false);
    trace.enableQuotaTracking();
    const wire = encodeRequest(geminiBody, spec.upstreamModel);
    const digest = contentDigest(wire);
    const promptSample = extractPromptSample(geminiBody);
    let outputContinuation = new MakerSuiteOutputContinuation({
      totalLimit: spec.continuedOutputTokenLimit, defaultLimit: spec.defaultOutputTokenLimit, wire,
    });
    if (!outputContinuation.valid) outputContinuation = null;
    let responseID = null;

    if (!this.networkingEnabled) throw mkError('serviceNotRunning');
    if (this.pool.regionPauseMessage) throw mkError('regionPaused', this.pool.regionPauseMessage);

    const settings = this.getConfig();
    const routingStrategy = settings.routingStrategy || 'fill-first';
    const selection = this.pool.selectCandidates(spec, {
      catalogAccountIDs: spec.catalogAccountIDs || null,
      accountFilter,
      routingStrategy,
      onSkip: (account, reason) => trace.add('skipped', `${account} · ${reason}`),
    });
    let candidates;
    switch (selection.status) {
      case 'noLoggedInAccounts': throw mkError('notSignedIn');
      case 'noAuthorizedAccount': throw mkError('noAuthorizedAccount');
      case 'tierNotSatisfied': {
        const label = tiers.tierLabel(selection.requiredTier);
        const msg = selection.requiresPaidPlan
          ? `此模型需要付费 ${label} 账号（试用订阅不可用）。`
          : `此模型需要 ${label} 账号。`;
        throw mkError('tierNotSatisfied', msg);
      }
      case 'allRequireVerification': {
        const msg = selection.message || '账号需要验证后才能继续使用。';
        throw makeUpstreamError('accountsRequireVerification', msg, { status: 403 });
      }
      case 'allInCooldown': throw mkError('allCooldown', '', { retryAfterSeconds: selection.retryAfterSeconds });
      case 'ready': candidates = selection.accounts; break;
      default: throw mkError('notSignedIn');
    }

    let retriesRemaining = settings.autoRetryEnabled ? Math.max(0, Math.trunc(settings.autoRetryCount || 0)) : 0;
    const retryIntervalMs = Math.max(0, Math.min(60000, settings.autoRetryIntervalMilliseconds == null ? 5000 : settings.autoRetryIntervalMilliseconds));
    let lastError = null;
    let lastUnavailable = mkError('notSignedIn');
    let attempt = 0;

    for (let index = 0; index < candidates.length; index++) {
      const account = candidates[index];
      let didSelectAccount = false;
      let authRefreshUsed = false;
      let forceRebootstrap = false;
      let hasYieldedAnyChunk = false;
      let permissionFallbackUsed = false;
      let headerOptions = null;
      const signState = { revision: null, proof: null };

      while (true) {
        const rebootstrapThisAttempt = forceRebootstrap;
        forceRebootstrap = false;
        let capturedUpstreamBytes = false;
        try {
          if (ctx.cancelError) throw ctx.cancelError;
          if (ctx.controller.signal.aborted) throw ctx.cancelError || abortError();
          const profile = this.checkAccountAvailability(account.id, account.modelCatalogRevision, spec.upstreamModel);
          if (!didSelectAccount) {
            didSelectAccount = true;
            trace.select(profile, routingStrategy);
            this.logger.info('Pool', `[${requestID}] 选中账号[${profile.label}]，候选 ${index + 1}/${candidates.length}`);
          }
          attempt += 1;
          const round = yield* this._executeAttempt({
            ctx, account: profile, requestID, attempt, model: spec.upstreamModel,
            originalWire: wire, digest, promptSample, forceRebootstrap: rebootstrapThisAttempt,
            signState, outputContinuation, responseID, capture, trace, headerOptions,
            onCapturedUpstream: () => { capturedUpstreamBytes = true; },
            onYielded: () => { hasYieldedAnyChunk = true; },
          });
          const token = round.nextToken();
          if (token) {
            if (outputContinuation) {
              try { outputContinuation.advance(token, round.usage); } catch (e) {
                throw mkError('invalidWireStream', e.message);
              }
            }
            if (capture) capture.finishRound();
            responseID = round.clientResponseID;
            hasYieldedAnyChunk = false;
            authRefreshUsed = false;
            if (outputContinuation) {
              this.logger.info('Upstream', `[${requestID}] 开始第 ${outputContinuation.roundNumber} 轮续写，累计输出上限 ${outputContinuation.roundLimit} tokens`);
            }
            continue;
          }
          this.pool.recordOutcome(account.id, account.modelCatalogRevision, true);
          return;
        } catch (rawError) {
          let error = rawError;
          if (error && error.__candidateUnavailable) {
            const continuingOutput = !!(outputContinuation && outputContinuation.token != null);
            let reason = error.reason;
            if (error.sessionChanged && continuingOutput) reason = mkError('invalidWireStream', '账号会话已更换，无法接续此前的生成。');
            else if (error.sessionChanged) reason = mkError('notSignedIn');
            trace.add('skipped', `${account.label} · ${reason.message}`);
            if (continuingOutput) throw reason;
            lastUnavailable = reason;
            break;
          }
          if (isAbort(error)) {
            if (ctx.cancelError) throw ctx.cancelError;
            throw abortError();
          }
          const reportedError = classifyTransportError(error, hasYieldedAnyChunk) || error;
          if (reportedError && reportedError.isUpstream
            && (reportedError.upstreamKind === 'regionPaused' || reportedError.upstreamKind === 'serviceNotRunning')) {
            throw reportedError;
          }
          lastError = reportedError;
          trace.add('failed', `${account.label} · ${reportedError.message}`);
          let failure = null;
          if (reportedError && reportedError.isUpstream && reportedError.upstreamKind === 'httpError') {
            failure = reportedError.failure;
            this.logger.warn('Upstream', `[${requestID}] 第 ${attempt} 次尝试收到 HTTP ${failure.statusCode}，账号[${account.label}]，原因 ${failure.kind}`);
            if (!capturedUpstreamBytes && capture) capture.appendUpstreamData(Buffer.from(failure.rawBody || '', 'utf8'));
            if (failure.kind === 'dailyQuota') {
              const relevant = failure.matchingDailyQuotas(spec.upstreamModel);
              trace.recordDailyQuotaHit(
                account.id, account.label, account.session.accountTier, spec.upstreamModel,
                relevant.some((q) => q.metric === 'requests'), relevant.some((q) => q.metric === 'tokens'),
              );
            }
            if (failure.kind === 'verificationRequired') {
              this.pool.markVerificationRequired(account.id, account.modelCatalogRevision, failure.message);
            }
          } else {
            this.logger.warn('Upstream', `[${requestID}] 第 ${attempt} 次尝试失败，账号[${account.label}]：${reportedError.message}`);
          }

          // Upstream 403 "The caller does not have permission" on an account that is labelled Pro:
          // the stored tier hint / page API key may be stale. Re-probe the tier and retry once with
          // sanitised headers; if it still fails, cool this account down for this model only.
          if (failure && failure.statusCode === 403 && failure.kind === 'authentication' && !hasYieldedAnyChunk) {
            if (!permissionFallbackUsed) {
              permissionFallbackUsed = true;
              forceRebootstrap = true;
              let detected = null;
              try { detected = await this.fetchBenefitTier(account.id, { allowWhenStopped: true }); } catch { /* ignore */ }
              const effectiveTier = (detected && detected !== 'unknown')
                ? detected
                : (account.session && account.session.accountTier ? account.session.accountTier : 'unknown');
              headerOptions = {
                suppressTierHeader: !tiers.tierHeaderValue(effectiveTier),
                forceDefaultAPIKey: true,
              };
              const tierNote = detected ? `（重新检测等级：${tiers.tierLabel(detected)}）` : '';
              trace.retry(`${account.label} · 上游 403 无权限${tierNote}，重建签名桥并重试`);
              this.logger.warn('Upstream', `[${requestID}] 账号[${account.label}] 调用 ${spec.upstreamModel} 返回 403 无权限${tierNote}，重建签名桥并重试`);
              continue;
            }
            authRefreshUsed = true; // no further session refresh on this account for this request
            this._markModelPermissionDenied(account, spec.upstreamModel, failure, requestID, trace);
          }

          const action = retryAction({ failure, hasOutput: hasYieldedAnyChunk, authRefreshUsed, retriesRemaining });
          if (action.action === 'pauseRegion') {
            this.pauseForRegion(action.message || (failure && failure.message) || '当前出口地区不受支持', ctx);
            throw reportedError;
          }
          if (action.action === 'rejectRequest') throw reportedError;
          if (action.action === 'stopAfterOutput') {
            this.pool.recordOutcome(account.id, account.modelCatalogRevision, false);
            throw reportedError;
          }
          if (action.action === 'refreshSession') {
            authRefreshUsed = true;
            forceRebootstrap = true;
            // 401 self-heal: try one real web-cookie rotation (RotateCookies) before rebuilding the
            // signer bridge, so the retry uses a fresh __Secure-1PSIDTS. At most once per request
            // (authRefreshUsed gates the retry; a second 401 falls through to requireLogin).
            let rotated = null;
            const rotateOn = this.getConfig().sessionRotateEnabled !== false;
            if (rotateOn) {
              try { rotated = await this.rotateSessionCookies(account.id, { force: true }); } catch { rotated = null; }
            }
            const rotatedNote = !rotateOn ? '未开启会话自动续期，' : (rotated && rotated.ok ? '已轮换 Cookie 并' : 'Cookie 轮换未产生新值，');
            trace.retry(`${account.label} · ${rotatedNote}刷新登录后重试`);
            this.logger.warn('Upstream', `[${requestID}] 账号[${account.label}] 返回 401/认证失败，${rotatedNote}重建签名桥并重试`);
            continue;
          }
          if (action.action === 'requireLogin') {
            this.pool.markLoginRequired(account.id, account.modelCatalogRevision);
            // fall through to cooldown / next account
          } else if (action.action === 'retrySameAccount') {
            retriesRemaining -= 1;
            this.logger.info('Upstream', `[${requestID}] 账号[${account.label}] 将在 ${retryIntervalMs} 毫秒后重试`);
            trace.retry(`${account.label} · 等待 ${retryIntervalMs} ms 后重试`);
            await this._sleep(retryIntervalMs, ctx);
            continue;
          }
          // tryNextAccount path
          if (failure) {
            const cooldown = failure.modelCooldown(spec.upstreamModel);
            if (cooldown) {
              this.logger.info('Pool', `[${requestID}] 账号[${account.label}] 冷却范围 ${spec.upstreamModel}，恢复 ${formatTime(cooldown.until)}`);
              this.pool.markCooldown(account.id, account.modelCatalogRevision, spec.upstreamModel, cooldown.until, cooldown.reason);
              trace.add('cooledDown', `${account.label} · ${spec.upstreamModel} · ${formatTime(cooldown.until)} 恢复`);
            }
          }
          this.pool.recordOutcome(account.id, account.modelCatalogRevision, false);
          if (outputContinuation && outputContinuation.token != null) throw reportedError;
          if (index + 1 < candidates.length) {
            this.logger.warn('Pool', `[${requestID}] 账号[${account.label}] 请求失败，正在切换下一个账号`);
          }
          break;
        }
      }
    }
    const finalError = lastError || lastUnavailable;
    if (finalError && finalError.isUpstream && finalError.upstreamKind === 'httpError'
      && finalError.failure && finalError.failure.statusCode === 403 && finalError.failure.kind === 'authentication') {
      throw mkError('permissionDenied', `账号无权调用模型 ${spec.upstreamModel}（上游 403 PERMISSION_DENIED：${finalError.failure.message}）。已自动重新检测账号等级并改用默认请求头重试；请确认该账号在 AI Studio 网页中能正常使用此模型，或在「账号」页点击「检测等级」后重试。`, { status: 403, failure: finalError.failure });
    }
    throw finalError;
  }

  // The account keeps failing with 403 "caller does not have permission" for one model: stop using
  // this account for that model for a while and let the catalog refresh re-learn its availability.
  _markModelPermissionDenied(account, model, failure, requestID, trace) {
    const until = Date.now() + 30 * 60 * 1000;
    const reason = `上游 403 无权限（${model}）`;
    try { this.pool.markCooldown(account.id, account.modelCatalogRevision, model, until, reason); } catch { /* ignore */ }
    try { trace.add('cooledDown', `${account.label} · ${model} · 上游 403 无权限，暂停该账号此模型`); } catch { /* ignore */ }
    this.logger.warn('Pool', `[${requestID}] 账号[${account.label}] 无权使用 ${model}（上游 403），已暂停该账号此模型 30 分钟并刷新模型目录`);
    if (typeof this.onPermissionDenied === 'function') {
      try { this.onPermissionDenied(account.id, model); } catch { /* ignore */ }
    }
  }

  _sleep(ms, ctx) {
    return new Promise((resolve, reject) => {
      if (ctx.cancelError) { reject(ctx.cancelError); return; }
      if (ctx.controller.signal.aborted) { reject(abortError()); return; }
      const timer = setTimeout(() => {
        if (ctx._removeSignalListener) ctx._removeSignalListener();
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(ctx.cancelError || abortError());
      };
      ctx.controller.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // Open the raw streaming POST and yield raw response body bytes.
  async *_httpsStream({ body, headers, ctx, onResponseHeaders, diag = {} }) {
    const signal = ctx.controller.signal;
    const timings = createUpstreamTimings(diag.endpoint || 'GenerateContent');
    const prefix = diag.prefix || '[?]';
    const req = https.request(GENERATE_URL, {
      method: 'POST',
      headers: Object.assign({}, headers, { 'content-length': body.length }),
      signal,
      agent: agentForHTTPS(),
    });
    timings.attach(req);
    const fd = new Promise((resolve, reject) => {
      const onError = (e) => {
        if (ctx.cancelError) { reject(ctx.cancelError); return; }
        if (signal.aborted) { reject(abortError()); return; }
        logUpstreamFailure(this.logger, prefix, timings, e);
        reject(e);
      };
      req.on('error', onError);
      req.on('timeout', () => { const e = new Error('上游等待响应超时'); e.code = 'ETIMEDOUT'; req.destroy(e); });
      req.setTimeout(1800 * 1000);
      req.end(body);
      req.on('response', (res) => resolve(res));
    });
    let res;
    try {
      res = await fd;
    } catch (e) {
      if (ctx.cancelError) throw ctx.cancelError;
      if (signal.aborted) throw abortError();
      throw e;
    }
    const status = res.statusCode || 0;
    const headerMap = headersToMap(res.headers);
    const setCookies = Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'] : (res.headers['set-cookie'] ? [res.headers['set-cookie']] : []);
    if (onResponseHeaders) onResponseHeaders(status, headerMap, setCookies);
    if (status >= 200 && status < 300) {
      try {
        for await (const chunk of res) {
          if (ctx.cancelError) throw ctx.cancelError;
          if (signal.aborted) throw abortError();
          yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        }
      } catch (e) {
        if (ctx.cancelError) throw ctx.cancelError;
        if (signal.aborted || isAbort(e)) throw abortError();
        throw e;
      }
      return;
    }
    // Non-2xx: buffer up to 256 KB, then throw HTTP error after response ends.
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of res) {
        if (size < 256 * 1024) { const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); chunks.push(b); size += b.length; }
      }
    } catch (e) {
      if (ctx.cancelError) throw ctx.cancelError;
      if (signal.aborted || isAbort(e)) throw abortError();
      throw e;
    }
    const rawText = Buffer.concat(chunks).toString('utf8');
    throw mkError('httpError', '', { failure: new MakerSuiteHTTPError(status, rawText) });
  }

  async *_executeAttempt(params) {
    const {
      ctx, account, requestID, attempt, model, originalWire, digest, promptSample, forceRebootstrap,
      signState, outputContinuation, responseID, capture, trace, onCapturedUpstream, onYielded,
      headerOptions = null,
    } = params;
    const accountID = account.id;
    const accountLabel = account.label;
    const isContinuationRound = !!(outputContinuation && outputContinuation.token != null);
    let proof;
    let sessionSnapshot;
    if (signState.proof && isContinuationRound && !forceRebootstrap) {
      sessionSnapshot = this.checkAccountAvailability(accountID, account.modelCatalogRevision, model).session;
      proof = signState.proof;
    } else {
      this.logger.debug('Session', `[${requestID}] 为第 ${attempt} 次尝试签名，账号[${accountLabel}]`);
      const signingStarted = Date.now();
      const signed = await this.signRequest(
        ctx, accountID, account.modelCatalogRevision, model, digest, promptSample, requestID,
        forceRebootstrap, signState.revision,
      );
      trace.signed(Math.max(0, Date.now() - signingStarted));
      proof = signed.proof;
      sessionSnapshot = signed.session;
      signState.revision = signed.revision || null;
      signState.proof = proof;
    }
    // New accounts may not have been tier-probed yet; resolve before building headers.
    if (sessionSnapshot && (!sessionSnapshot.accountTier || sessionSnapshot.accountTier === 'unknown')) {
      try {
        if (this.networkingEnabled && !this.pool.regionPauseMessage) {
          const detected = await this.fetchBenefitTier(accountID, { allowWhenStopped: true });
          if (detected) {
            const latest = this.pool.profile(accountID);
            if (latest) sessionSnapshot = latest.session;
          }
        }
      } catch { /* ignore */ }
    }
    const wire = originalWire.slice();
    wire[RequestSlot.proof] = proof;
    const headers = this.buildHeaders(sessionSnapshot, GENERATE_URL, headerOptions || {});
    if (!headers) throw candidateUnavailable(mkError('notSignedIn'));
    const encodedBody = Buffer.from(JSON.stringify(wire), 'utf8');
    let thinkingWireSummary = 'nil';
    if (wire.length > RequestSlot.config && Array.isArray(wire[RequestSlot.config])) {
      const genArr = wire[RequestSlot.config];
      if (genArr.length > 3) {
        try { thinkingWireSummary = JSON.stringify(genArr[3]); } catch { thinkingWireSummary = 'nil'; }
      }
    }
    this.logger.debug('Upstream', `[${requestID}] 发起第 ${attempt} 次上游请求 account=[${accountLabel}] model=${wire[RequestSlot.model]} thinkingWire=${thinkingWireSummary} proofLen=${proof.length} sampleLen=${promptSample.length}`);
    const decoder = new WireStreamDecoder();
    const round = new Round(outputContinuation, responseID);
    if (outputContinuation && isContinuationRound) trace.continued(outputContinuation.roundNumber, outputContinuation.roundLimit);
    if (capture) {
      capture.beginAttempt();
      const redactedWire = wire.slice();
      redactedWire[RequestSlot.proof] = `<waa_proof len=${proof.length}>`;
      if (redactedWire.length > RequestSlot.checkpoint) redactedWire[RequestSlot.checkpoint] = '<continuation_token>';
      capture.setWireBody(JSON.stringify(redactedWire));
    }
    const accountTier = account.session ? account.session.accountTier : null;
    let emittedChunks = 0; let thoughtParts = 0; let textParts = 0;
    let lastUsage = null;
    const stream = this._httpsStream({
      body: encodedBody, headers, ctx,
      diag: { endpoint: 'GenerateContent', prefix: `[${String(accountID).slice(0, 6)}] [${requestID}]` },
      onResponseHeaders: (statusCode, headerFields, setCookies) => {
        if (headerFields) {
          const hdrTier = tiers.tierFromHeader(headerFields['x-google-ai-studio-user-tier']);
          if (hdrTier !== 'unknown') {
            try { this.pool.mergeHeaderTier(accountID, account && account.modelCatalogRevision, hdrTier); } catch { /* ignore */ }
          }
        }
        if (statusCode >= 200 && statusCode < 300 && !isContinuationRound) {
          trace.recordUpstreamCallAccepted(accountID, accountLabel, accountTier, model);
        }
        if (setCookies && setCookies.length) {
          this.ingestSetCookies(setCookies, GENERATE_URL, accountID, account.modelCatalogRevision, account.session ? account.session.authUserIndex : undefined);
        }
      },
    });

    for await (const dataChunk of stream) {
      if (ctx.cancelError) throw ctx.cancelError;
      if (ctx.controller.signal.aborted) throw abortError();
      onCapturedUpstream();
      if (capture) capture.appendUpstreamData(dataChunk);
      let decodedChunks;
      try {
        decodedChunks = decoder.feed(dataChunk);
      } catch (e) {
        if (e && e.code === 'UPSTREAM_STATUS' && e.failure) throw mkError('httpError', '', { failure: e.failure });
        if (e && e.code === 'DECODE') throw mkError('invalidWireStream', e.message);
        throw e;
      }
      for (const decoded of decodedChunks) {
        let chunk;
        try { chunk = round.process(decoded); } catch (e) { throw mkError('invalidWireStream', e.message); }
        if (!chunk) continue;
        trace.observe(chunk);
        if (emittedChunks === 0) this.logger.debug('Upstream', `[${requestID}] 收到首个上游响应块，账号[${accountLabel}]`);
        emittedChunks += 1;
        onYielded();
        for (const part of chunk.parts || []) {
          if (part.thought) thoughtParts += 1;
          else if (part.text != null) textParts += 1;
        }
        if (chunk.usageMetadata) {
          const u = chunk.usageMetadata;
          const merged = lastUsage || { promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0, cachedContentTokenCount: 0, totalTokenCount: 0, toolUsePromptTokenCount: 0 };
          merged.promptTokenCount = Math.max(merged.promptTokenCount, u.promptTokenCount || 0);
          merged.candidatesTokenCount = Math.max(merged.candidatesTokenCount, u.candidatesTokenCount || 0);
          merged.thoughtsTokenCount = Math.max(merged.thoughtsTokenCount, u.thoughtsTokenCount || 0);
          merged.cachedContentTokenCount = Math.max(merged.cachedContentTokenCount, u.cachedContentTokenCount || 0);
          merged.totalTokenCount = Math.max(merged.totalTokenCount, u.totalTokenCount || 0);
          merged.toolUsePromptTokenCount = Math.max(merged.toolUsePromptTokenCount, u.toolUsePromptTokenCount || 0);
          lastUsage = merged;
        }
        yield chunk;
      }
      const trailing = decoder.takePendingUpstreamStatus();
      if (trailing) throw mkError('httpError', '', { failure: trailing });
    }
    try {
      decoder.finish();
    } catch (e) {
      if (e && e.code === 'UPSTREAM_STATUS' && e.failure) throw mkError('httpError', '', { failure: e.failure });
      if (e && e.code === 'DECODE') throw mkError('invalidWireStream', e.message);
      throw e;
    }
    const finish = round.finalChunk();
    if (finish) {
      trace.observe(finish);
      onYielded();
      yield finish;
    }
    const usageLog = lastUsage
      ? `in=${lastUsage.promptTokenCount} out=${lastUsage.candidatesTokenCount} thoughts=${lastUsage.thoughtsTokenCount} total=${lastUsage.totalTokenCount}`
      : 'none';
    this.logger.debug('Upstream', `[${requestID}] 流式结束 account=[${accountLabel}] chunks=${emittedChunks} thoughtParts=${thoughtParts} textParts=${textParts} usage=[${usageLog}]`);
    return round;
  }
}

module.exports = {
  MakerSuiteClient, GENERATE_URL, BENEFIT_TIER_URL, LIST_MODELS_URL, ORIGIN,
  mkError, classifyTransportError, extractPromptSample, parseBenefitTierResponse, abortError, isAbort,
  createUpstreamTimings,
};
