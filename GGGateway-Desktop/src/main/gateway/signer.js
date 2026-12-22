'use strict';
// Electron signer service — WAA bridge mode (hidden BrowserWindow running Google's JS VM inside the
// WAA shell page) and full-page mode (hidden AI Studio page with the shared playground hook injected).

const fs = require('fs');
const path = require('path');
const util = require('../util');
const waa = require('./waa');
const { sessionHasSAPISID, mergeResponseCookies, mergeSyncedCookies, isGoogleCookieDomain } = require('./accounts');
const sessionRotate = require('./sessionRotate');
const tiers = require('./tiers');
const parseSetCookies = waa.parseSetCookies;

let BrowserWindow = null; let electronSession = null;
function loadElectron() {
  if (!BrowserWindow) {
    try { ({ BrowserWindow, session: electronSession } = require('electron')); } catch { /* not in Electron */ }
  }
}

function signerError(kind, message) {
  const e = new Error(message || kind);
  e.signerKind = kind;
  e.isSignerError = true;
  return e;
}

function stepFailure(step, raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.ggWAAError !== 'string') return null;
  const reason = raw.ggWAAError;
  const names = ['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'EvalError', 'URIError', 'SecurityError', 'InvalidStateError', 'NotSupportedError'];
  switch (reason) {
    case 'timeout': return `${step}超时（15 秒内未收到脚本回调）`;
    case 'initTimeout':
    case 'signTimeout': return '脚本回调超时（15 秒）';
    case 'missingEntry':
    case 'entry': return '缺少 WAA 全局入口名';
    case 'emptySource':
    case 'source': return 'WAA 解释器源码为空';
    case 'missingInitializer':
    case 'initializer': return 'WAA 解释器未提供初始化函数';
    case 'missingSnapshot':
    case 'snapshot': return 'WAA 解释器未提供签名函数';
    case 'notReady': return 'WAA VM 尚未就绪';
    case 'expired': return '签名函数已失效';
    case 'invalid': return '签名结果格式无效';
    default: {
      let msg = `${step}时发生 JavaScript 异常`;
      if (names.includes(raw.name)) msg += ` ${raw.name}`;
      if (Number.isInteger(raw.line) && raw.line > 0) {
        msg += `，第 ${raw.line} 行`;
        if (Number.isInteger(raw.column) && raw.column > 0) msg += `第 ${raw.column} 列`;
      }
      if (typeof raw.message === 'string' && raw.message.trim()) msg += `：${raw.message.trim().slice(0, 200)}`;
      return msg;
    }
  }
}

const STEP_LABELS = { initialize: 'WAA VM 初始化', renew: 'WAA 续签快照计算', sign: 'WAA 签名计算' };

function withTimeout(promise, ms, onTimeout) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      const e = new Error('页面响应超时。');
      e.isTimeout = true;
      if (onTimeout) onTimeout();
      reject(e);
    }, ms);
    Promise.resolve(promise).then((v) => {
      if (done) return; done = true; clearTimeout(timer); resolve(v);
    }, (e) => {
      if (done) return; done = true; clearTimeout(timer); reject(e);
    });
  });
}

class SignerService {
  constructor({ pool, getConfig, logger, rawTraffic = null, dataDir, getVMMode }) {
    this.pool = pool;
    this.getConfig = getConfig || (() => ({ signerMode: 'waa-bridge' }));
    this.logger = logger || { info() {}, warn() {}, error() {}, debug() {} };
    this.rawTraffic = rawTraffic;
    this.dataDir = dataDir;
    this.getVMMode = getVMMode || (() => 'waa-bridge');
    this.cache = new waa.WAAInterpreterCache(path.join(dataDir, 'WAAInterpreters'));
    this.states = new Map(); // accountID -> state
    this.queues = new Map(); // accountID -> promise chain
    this.networkingEnabled = false;
    this._lastSyncAt = new Map(); // accountID -> last partition sync timestamp (throttle)
    this._rotateWindowBusy = new Set(); // accountID currently rotating via hidden page
  }

  setNetworkingEnabled(enabled) {
    this.networkingEnabled = !!enabled;
    if (!enabled) {
      for (const st of this.states.values()) {
        this._destroyWindow(st);
        st.ready = false;
        st.shellLoaded = false;
      }
    }
  }

  statusFor(accountId) {
    const st = this.states.get(accountId);
    if (st) return st.statusMessage || '';
    const p = this.pool.profile(accountId);
    if (!p) return '未登录';
    return sessionHasSAPISID(p.session) ? '已登录（空闲）' : '未登录';
  }

  isReady(accountId) {
    const st = this.states.get(accountId);
    return !!(st && st.ready);
  }

  disposeAccount(accountId) {
    const st = this.states.get(accountId);
    if (st) this._destroyWindow(st);
    this.states.delete(accountId);
    this.queues.delete(accountId);
    if (electronSession) {
      try {
        const ses = electronSession.fromPartition(`persist:gg-acct-${accountId}`);
        ses.clearStorageData();
      } catch { /* ignore */ }
    }
  }

  _state(accountId) {
    let st = this.states.get(accountId);
    if (!st) {
      st = {
        accountId, win: null, ready: false, shellLoaded: false, scriptDigest: null, expiresAt: 0,
        visitID: waa.makeVisitToken(), statusMessage: '等待初始化', booting: false, revision: null,
        fullPageLoaded: false, debuggerAttached: false, fullPageScriptInjected: false,
        frameFallback: false,
      };
      this.states.set(accountId, st);
    }
    return st;
  }

  _partition(accountId) { return `persist:gg-acct-${accountId}`; }

  _destroyWindow(st) {
    if (!st.win) return;
    try { if (st.debuggerAttached) st.win.webContents.debugger.detach(); } catch { /* ignore */ }
    try { st.win.destroy(); } catch { /* ignore */ }
    st.win = null;
    st.debuggerAttached = false;
    st.fullPageScriptInjected = false;
    st.fullPageLoaded = false;
    st.shellLoaded = false;
    st.ready = false;
  }

  _enqueue(accountId, fn) {
    const prev = this.queues.get(accountId) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.queues.set(accountId, next.catch(() => {}));
    return next;
  }

  _windowUserAgent() { return waa.USER_AGENT; }

  _ensureWindow(st, { fullPage = false } = {}) {
    loadElectron();
    if (!BrowserWindow) throw signerError('bootstrapping', '当前环境不支持签名页面。');
    if (st.win && !st.win.isDestroyed()) {
      if (st.fullPageMode === fullPage) return st.win;
      this._destroyWindow(st);
    }
    st.fullPageMode = fullPage;
    const win = new BrowserWindow({
      show: false, width: 1280, height: 800,
      webPreferences: {
        partition: this._partition(st.accountId),
        contextIsolation: false, nodeIntegration: false, sandbox: false,
        backgroundThrottling: false, webSecurity: true, spellcheck: false,
      },
    });
    const ua = this._windowUserAgent();
    win.webContents.setUserAgent(ua);
    // Keep navigator.userAgentData in sync with navigator.userAgent; a mismatch between the two is a
    // classic anti-abuse signal.
    try {
      const ses = win.webContents.session;
      if (ses && typeof ses.setUserAgent === 'function') ses.setUserAgent(ua, waa.userAgentMetadata());
    } catch { /* older Electron without userAgentMetadata support */ }
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('render-process-gone', () => {
      st.ready = false; st.shellLoaded = false; st.statusMessage = '已登录（空闲）';
    });
    st.win = win;
    return win;
  }

  // ---------------- Cookie sync ----------------

  applyCookiesToPartition(accountId, cookies) {
    loadElectron();
    if (!electronSession) return Promise.resolve();
    const ses = electronSession.fromPartition(this._partition(accountId));
    const jobs = [];
    for (const c of cookies || []) {
      if (!c || !c.name || c.value === undefined) continue;
      const isHostPrefix = String(c.name).startsWith('__Host-');
      const rawDom = String(c.domain || '.google.com').trim();
      const strippedDom = rawDom.replace(/^\./, '') || 'google.com';
      const dom = (isHostPrefix && strippedDom === 'google.com') ? 'accounts.google.com' : strippedDom;
      const scheme = (isHostPrefix || c.isSecure !== false) ? 'https' : 'http';
      const cookiePath = isHostPrefix ? '/' : (c.path && c.path.startsWith('/') ? c.path : '/' + (c.path || ''));
      const url = `${scheme}://${dom}${cookiePath}`;
      const details = {
        url, name: c.name, value: String(c.value),
        path: cookiePath, secure: isHostPrefix ? true : c.isSecure !== false, httpOnly: !!c.isHTTPOnly,
      };
      if (!isHostPrefix && c.domain) details.domain = c.domain;
      if (c.expiresAt != null && Number.isFinite(c.expiresAt)) details.expirationDate = c.expiresAt;
      jobs.push(ses.cookies.set(details).catch(() => {}));
    }
    return Promise.all(jobs);
  }

  // Throttled cookie sync after each WAA signature (mirrors iOS WebViewSignerService.swift:959):
  // at most once per minute per account so the request path is not slowed by reading all cookies.
  async _syncCookiesThrottled(accountId, minIntervalMs = 60000) {
    const now = Date.now();
    const last = this._lastSyncAt.get(accountId) || 0;
    if (now - last < minIntervalMs) return;
    this._lastSyncAt.set(accountId, now);
    try { await this.syncCookiesFromPartition(accountId); } catch { /* ignore */ }
  }

  // Last-resort rotation: open an independent hidden window inside the account's own signer
  // partition (persist:gg-acct-<id>), load a real Google page so the browser itself rotates
  // __Secure-1PSIDTS, then merge the partition cookies back into accounts.json. Never shows a
  // window, never changes signerMode, never touches the WAA signer window, and is bounded by a
  // short timeout so it cannot block the signing queue or normal requests.
  async rotateSessionWindow(accountId, { timeoutMs = 18000 } = {}) {
    if (!this.networkingEnabled) return { ok: false, status: 'service_stopped' };
    const profile = this.pool.profile(accountId);
    if (!profile || !profile.isEnabled) return { ok: false, status: 'skipped' };
    if (!sessionHasSAPISID(profile.session)) return { ok: false, status: 'no_sapisid' };
    loadElectron();
    if (!BrowserWindow) return { ok: false, status: 'electron_unavailable' };
    if (this._rotateWindowBusy.has(accountId)) return { ok: false, status: 'busy' };
    this._rotateWindowBusy.add(accountId);
    const startedAt = Date.now();
    const before = sessionRotate.psidtsSnapshot(profile.session, startedAt);
    let win = null;
    let timer = null;
    try {
      try { await this.applyCookiesToPartition(accountId, profile.session.cookies); } catch { /* ignore */ }
      win = new BrowserWindow({
        show: false, width: 1024, height: 768,
        webPreferences: {
          partition: this._partition(accountId),
          contextIsolation: false, nodeIntegration: false, sandbox: false,
          backgroundThrottling: false, webSecurity: true, spellcheck: false,
        },
      });
      const ua = this._windowUserAgent();
      win.webContents.setUserAgent(ua);
      try {
        const ses = win.webContents.session;
        if (ses && typeof ses.setUserAgent === 'function') ses.setUserAgent(ua, waa.userAgentMetadata());
      } catch { /* older Electron */ }
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      const loadPromise = win.loadURL('https://accounts.google.com/').catch(() => null);
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (done) return; done = true; if (timer) { clearTimeout(timer); timer = null; } resolve(); };
        timer = setTimeout(finish, Math.max(1000, timeoutMs));
        loadPromise.then(() => {
          const remaining = Math.max(0, timeoutMs - (Date.now() - startedAt));
          const settle = setTimeout(finish, Math.min(2000, remaining));
          if (settle.unref) settle.unref();
        }, finish);
      });
      await this.syncCookiesFromPartition(accountId);
      const latest = this.pool.profile(accountId);
      const after = sessionRotate.psidtsSnapshot(latest ? latest.session : profile.session, Date.now());
      const changed = after.some((a, i) => {
        const b = before[i];
        if (!a.present) return false;
        if (!b || !b.present || a.sha8 !== b.sha8) return true;
        return !!(a.expiresAt && (!b.expiresAt || a.expiresAt > b.expiresAt));
      });
      if (changed) this.logger.info('Session', `账号[${profile.label}] 隐藏页面同步到轮换后的 Cookie：${sessionRotate.describePsidts(latest ? latest.session : null, Date.now())}`);
      return { ok: changed, status: changed ? 'rotated' : 'no_change', before, after };
    } catch (e) {
      this.logger.warn('Session', `账号[${profile.label}] 隐藏页面轮换失败：${e && e.message ? e.message : e}`);
      return { ok: false, status: 'error', message: e && e.message ? e.message : String(e) };
    } finally {
      this._rotateWindowBusy.delete(accountId);
      if (timer) clearTimeout(timer);
      if (win) { try { if (!win.isDestroyed()) win.destroy(); } catch { /* ignore */ } }
    }
  }

  async syncCookiesFromPartition(accountId) {
    loadElectron();
    if (!electronSession) return;
    const profile = this.pool.profile(accountId);
    if (!profile) return;
    try {
      const ses = electronSession.fromPartition(this._partition(accountId));
      const all = await ses.cookies.get({});
      const now = Date.now();
      const records = [];
      for (const c of all) {
        if (!isGoogleCookieDomain(c.domain)) continue;
        if (c.expirationDate && c.expirationDate * 1000 <= now) continue;
        records.push({
          name: c.name, value: c.value, domain: String(c.domain || '').startsWith('.') ? c.domain : '.' + c.domain,
          path: c.path || '/', expiresAt: c.expirationDate || null,
          isSecure: c.secure !== false, isHTTPOnly: !!c.httpOnly,
        });
      }
      // v0.1.4: the partition only ever holds the subset of cookies written into it plus whatever
      // Google rotated there. Replacing the account snapshot wholesale silently drops cookies for
      // upstream hosts (e.g. alkalimakersuite-pa.clients6.google.com) that were never present in the
      // window: the Cookie header then no longer matches the session the WAA proof was minted against
      // (intermittent upstream 403 "caller does not have permission"), and rotated __Secure-1PSIDTS
      // values are thrown away (frequent re-login). Merge by name+domain+path instead — refresh
      // rotated values, never delete anything that is still valid.
      const accepted = mergeSyncedCookies(profile.session.cookies, records, now);
      if (!accepted) return;
      profile.session.cookies = accepted;
      profile.session.updatedAt = Date.now();
      this.pool._save();
    } catch { /* ignore */ }
  }

  // ---------------- WAA bridge mode ----------------

  async _loadShell(st) {
    const win = this._ensureWindow(st, { fullPage: false });
    st.shellLoaded = false; st.ready = false; st.statusMessage = '正在初始化 WAA 桥接...';
    const profile = this.pool.profile(st.accountId);
    const authIdx = String((profile && profile.session && profile.session.authUserIndex) || '0');
    // The WAA VM runs inside this partition. Without the account cookies its document.cookie is empty
    // and every sub-request it makes is anonymous, so the proof can never be bound to the outer
    // SAPISIDHASH / Cookie header — which is exactly what upstream answers with 403 PERMISSION_DENIED.
    if (profile) {
      try {
        await this.applyCookiesToPartition(st.accountId, profile.session.cookies);
      } catch (e) {
        this.logger.warn('Session', `[${st.accountId.slice(0, 6)}] 写入签名窗口 Cookie 失败：${e && e.message}`);
      }
    }
    // Mirrors the mobile WAAShellBridge (loadHTMLString(_:baseURL:) / loadDataWithBaseURL): the minimal
    // synthetic shell is served at the normal temporary chat URL so window.location.href is what Google
    // expects. The interpreter's helper iframe (/app/_/bscframe) keeps loading Google's real page; it is
    // only replaced by an empty shell when the VM could not initialise against the real frame.
    const shellURL = waa.shellPageURL(authIdx);
    try {
      if (!this._shellPrepared) this._shellPrepared = new Set();
      const ses = win.webContents.session;
      if (!this._shellPrepared.has(st.accountId)) {
        let intercepted = false;
        try {
          const electron = require('electron');
          const proto = ses.protocol || electron.protocol;
          if (proto && typeof proto.handle === 'function' && electron.net) {
            proto.handle('https', (request) => {
              try {
                // Only the WAA shell document is synthesised; in full-page mode the real page must load.
                if (!st.fullPageMode && waa.isShellPageURL(request.url)) {
                  return new Response(waa.SHELL_HTML, {
                    status: 200,
                    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
                  });
                }
                if (!st.fullPageMode && st.frameFallback && waa.isBscframeURL(request.url)) {
                  return new Response(waa.FRAME_SHELL_HTML, {
                    status: 200,
                    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
                  });
                }
              } catch { /* ignore */ }
              // Must stay inside the account partition, otherwise the VM's sub-requests lose the cookies.
              return electron.net.fetch(request, { session: ses, bypassCustomProtocolHandlers: true });
            });
            intercepted = true;
          }
        } catch (e) {
          this.logger.warn('Session', `注册 WAA 空壳页拦截失败：${e && e.message}`);
        }
        if (!intercepted) {
          ses.webRequest.onHeadersReceived({ urls: ['https://aistudio.google.com/*'] }, (details, callback) => {
            const headers = Object.assign({}, details.responseHeaders);
            for (const k of Object.keys(headers)) {
              if (k.toLowerCase() === 'content-security-policy') delete headers[k];
            }
            callback({ responseHeaders: headers });
          });
        }
        this._shellPrepared.add(st.accountId);
      }
      await win.loadURL(shellURL);
      const finalURL = win.webContents.getURL();
      let origin = '';
      try { origin = new URL(finalURL).origin; } catch { origin = ''; }
      if (origin !== 'https://aistudio.google.com') throw new Error(`WAA 空壳页跳转到非预期地址：${finalURL}`);
      await win.webContents.executeJavaScript(
        `(() => {
          if (!document.getElementById('gg-prompt-input')) {
            const box = document.createElement('ms-prompt-box');
            box.innerHTML = '<textarea id="gg-prompt-input"></textarea>';
            (document.body || document.documentElement).appendChild(box);
          }
          return true;
        })()`, true);
    } catch (e) {
      this.logger.warn('Session', `[${st.accountId.slice(0, 6)}] WAA 空壳页加载失败，回退内置页面：${e && e.message}`);
      const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(waa.SHELL_HTML);
      await win.loadURL(dataUrl);
    }
    st.shellLoaded = true;
  }

  async callPage(st, step, script, args, timeoutMs) {
    if (!st.win || st.win.isDestroyed()) throw signerError('bootstrapping', '页面尚未准备完成');
    const keys = Object.keys(args || {});
    const prelude = keys.length ? `const { ${keys.join(', ')} } = ${JSON.stringify(args)};` : '';
    const wrapped = `(async () => { ${prelude}\n${script}\n})()`;
    const label = STEP_LABELS[step] || step;
    const started = Date.now();
    let raw;
    try {
      raw = await withTimeout(st.win.webContents.executeJavaScript(wrapped, true), timeoutMs, () => {
        this.logger.warn('Session', `[${st.accountId.slice(0, 6)}] ${label}超时，页面已失效`);
      });
    } catch (e) {
      if (e && e.isTimeout) throw signerError('bootstrapping', '页面响应超时。');
      if (e && /render process gone|Render process gone|ERR_/.test(String(e.message))) {
        throw signerError('bootstrapping', `页面加载失败：${e.message}`);
      }
      throw signerError('bootstrapping', `页面签名失败：${e.message || e}`);
    }
    const failure = stepFailure(label, raw);
    if (failure) {
      let detail = '';
      if (raw && typeof raw === 'object' && (raw.message || raw.stack)) {
        detail = ` detail=${JSON.stringify({ name: raw.name, message: raw.message, stack: raw.stack }).slice(0, 700)}`;
      }
      this.logger.warn('Session', `[${st.accountId.slice(0, 6)}] ${failure} elapsedMs=${Date.now() - started}${detail}`);
      throw signerError('bootstrapping', `页面签名失败：${failure}`);
    }
    return raw;
  }

  async _ingestCookieBatch(accountId, revision, batch) {
    if (!batch || !batch.setCookies || !batch.setCookies.length) return;
    const p = this.pool.profile(accountId);
    if (!p) return;
    if (revision && p.modelCatalogRevision !== revision) return;
    let host = 'aistudio.google.com';
    try { host = new URL(batch.url).hostname; } catch { /* ignore */ }
    const parsed = parseSetCookies(batch.setCookies, host);
    if (!parsed.length) return;
    const update = mergeResponseCookies(p.session.cookies, parsed);
    if (!update) return;
    p.session.cookies = update.merged;
    p.session.updatedAt = Date.now();
    this.pool._save();
  }

  async _prepareWAABridge(accountId, { forceReset = false, reloadShell = false, reason = 'warmup' } = {}) {
    if (!this.networkingEnabled) throw signerError('serviceNotRunning', '请在「概览」启动服务后连接账号。');
    const profile = this.pool.profile(accountId);
    if (!profile) throw signerError('notLoggedIn', '该账号尚未登录 Google AI Studio，请先网页登录或导入 Cookie。');
    if (!sessionHasSAPISID(profile.session)) throw signerError('notLoggedIn', '该账号尚未登录 Google AI Studio，请先网页登录或导入 Cookie。');
    const st = this._state(accountId);
    const revision = profile.modelCatalogRevision;
    st.revision = revision;
    st.booting = true;
    try {
      const session = profile.session;
      // Keep the signer partition in sync with the stored cookies even when the shell is reused.
      try { await this.applyCookiesToPartition(accountId, session.cookies); } catch { /* ignore */ }
      // 1. Optional incremental renewal material.
      let refreshMaterial = null;
      if (!forceReset && !reloadShell && st.shellLoaded && st.ready && st.scriptDigest) {
        try {
          const raw = await this.callPage(st, 'renew', waa.snapshotScript, { digest: '', promptSample: '' }, 15000);
          if (typeof raw === 'string' && raw) refreshMaterial = { hash: st.scriptDigest, previousSnapshot: raw };
        } catch { refreshMaterial = null; }
      }
      // 2. Ensure shell page.
      if (reloadShell || !st.shellLoaded || !st.win || st.win.isDestroyed()) {
        await this._loadShell(st);
      }
      // 3. Metadata (page HTML, logging context, terms).
      const tpl = session.templateHeaders || {};
      const needsMetadata = forceReset || reloadShell || !session.apiKey
        || tpl['x-goog-ext-519733851-bin'] === undefined || tpl['x-aistudio-visit-id'] === undefined;
      const onCookies = async (batch) => { await this._ingestCookieBatch(accountId, revision, batch); };
      let pendingTerms = null;
      let pendingTermsAPIKey = session.apiKey || waa.DEFAULT_SITE_API_KEY;
      let pendingLoggingHeaders = null;
      if (needsMetadata) {
        if (forceReset || reloadShell) st.visitID = waa.makeVisitToken();
        try {
          const meta = await waa.fetchPageMetadata(session, waa.USER_AGENT, onCookies);
          const patch = {};
          if (meta.apiKey) patch.apiKey = meta.apiKey;
          if (meta.email) patch.email = meta.email;
          if (meta.authUserIndex) patch.authUserIndex = meta.authUserIndex;
          if (Object.keys(patch).length) this._applyMeta(st, accountId, revision, patch);
        } catch (e) {
          if (e && e.isWAAError) {
            if (e.waaKind === 'unsupportedRegion') { st.statusMessage = e.message; throw signerError('regionUnsupported', e.message); }
            if (e.waaKind === 'verificationRequired') { st.statusMessage = e.message; this._markVerification(accountId, revision, e.message); throw signerError('verificationRequired', e.message); }
            if (e.waaKind === 'authRequired') { st.statusMessage = e.message; throw signerError('authRequired', e.message); }
          }
          this.logger.warn('Session', `[${accountId.slice(0, 6)}] 读取 AI Studio 页面元数据异常：${e.message}`);
        }
        // Re-read profile after metadata updated session.
        const cur = this.pool.profile(accountId);
        if (!cur) throw signerError('notLoggedIn', '该账号尚未登录 Google AI Studio。');
        const effectiveAPIKey = cur.session.apiKey || waa.DEFAULT_SITE_API_KEY;
        pendingTermsAPIKey = effectiveAPIKey;
        const loggingHeaders = { 'x-aistudio-visit-id': st.visitID };
        try {
          const logCtx = await waa.fetchLoggingContext(cur.session, effectiveAPIKey, st.visitID, waa.USER_AGENT, onCookies);
          if (logCtx.extensionHeader) loggingHeaders['x-goog-ext-519733851-bin'] = logCtx.extensionHeader;
          pendingTerms = logCtx.pendingTerms || null;
        } catch (e) {
          if (e && e.isWAAError) {
            if (e.waaKind === 'unsupportedRegion') { st.statusMessage = e.message; throw signerError('regionUnsupported', e.message); }
            if (e.waaKind === 'verificationRequired') { st.statusMessage = e.message; this._markVerification(accountId, revision, e.message); throw signerError('verificationRequired', e.message); }
            if (e.waaKind === 'authRequired') { st.statusMessage = e.message; throw signerError('authRequired', e.message); }
          }
          this.logger.warn('Session', `[${accountId.slice(0, 6)}] GetLoggingContext 失败：${e && e.message}`);
        }
        if (pendingTerms) {
          // v0.2.4: terms acceptance must be signed by the WAA VM, so defer it until after initialize.
          st.ready = false;
          const latest = this.pool.profile(accountId) || cur;
          const th = latest && latest.session ? latest.session.templateHeaders : null;
          if (th && (th['x-aistudio-visit-id'] !== undefined || th['x-goog-ext-519733851-bin'] !== undefined)) {
            delete th['x-aistudio-visit-id'];
            delete th['x-goog-ext-519733851-bin'];
            this.pool._save();
          }
          pendingLoggingHeaders = loggingHeaders;
        } else {
          this._applyMeta(st, accountId, revision, { templateHeaders: loggingHeaders });
        }
      }

      // 4. Challenge + interpreter.
      const fetchChallengeAndInterpreter = async (refresh) => {
        let challengeResult;
        try {
          challengeResult = await waa.createChallenge(
            (this.pool.profile(accountId) || profile).session, refresh, waa.USER_AGENT, onCookieSafe(this, accountId, revision),
            async (exchange) => {
              const cfg = this.getConfig();
              if (!(cfg.rawCaptureEnabled && cfg.ownerSaveCaptures) || !this.rawTraffic) return;
              try {
                const label = (this.pool.profile(accountId) || profile).label;
                this.rawTraffic.saveCapture({
                  category: 'control', method: 'POST', clientPath: '/$rpc/Waa/Create', protocolKind: 'Debug',
                  model: 'Waa/Create', accountLabel: label, stream: false, httpStatus: exchange.statusCode,
                  durationMs: exchange.elapsedMs, clientRequestBody: exchange.requestBody,
                  upstreamRawResponse: exchange.rawResponseBody, clientRawResponse: exchange.decodedResponseBody,
                  clientMergedResponse: exchange.decodedResponseBody, errorMessage: exchange.errorMessage || null,
                });
              } catch { /* ignore */ }
            },
          );
        } catch (e) {
          if (e && e.isWAAError) {
            if (e.waaKind === 'unsupportedRegion') { st.statusMessage = e.message; throw signerError('regionUnsupported', e.message); }
            if (e.waaKind === 'verificationRequired') { st.statusMessage = e.message; this._markVerification(accountId, revision, e.message); throw signerError('verificationRequired', e.message); }
            if (e.waaKind === 'authRequired') { st.statusMessage = e.message; throw signerError('authRequired', e.message); }
            if (e.waaKind === 'notSignedIn') { st.statusMessage = '该账号尚未登录 Google AI Studio，请先网页登录或导入 Cookie。'; throw signerError('notLoggedIn', st.statusMessage); }
          }
          st.statusMessage = `页面签名失败：${e && e.message}`;
          throw signerError('bootstrapping', st.statusMessage);
        }
        const cur = this.pool.profile(accountId) || profile;
        let interpreterSource;
        try {
          interpreterSource = await waa.loadInterpreter(challengeResult.challenge, cur.session, waa.USER_AGENT, this.cache);
        } catch (e) {
          st.statusMessage = `页面签名失败：${e && e.message}`;
          throw signerError('bootstrapping', st.statusMessage);
        }
        return { challenge: challengeResult.challenge, interpreterSource };
      };
      // cookie callback helper (local function defined below must be function declaration-safe)
      const onCookieSafe = (svc, accId, rev) => async (batch) => { await svc._ingestCookieBatch(accId, rev, batch); };

      let challenge; let interpreterSource;
      if (refreshMaterial) {
        try {
          ({ challenge, interpreterSource } = await fetchChallengeAndInterpreter(refreshMaterial));
        } catch (e) {
          if (e && e.isSignerError && ['notLoggedIn', 'authRequired', 'verificationRequired', 'regionUnsupported'].includes(e.signerKind)) throw e;
          st.scriptDigest = null;
          this.logger.warn('Session', `[${accountId.slice(0, 6)}] WAA 增量续签不可用，回退全量拉取 Challenge：${e.message}`);
          ({ challenge, interpreterSource } = await fetchChallengeAndInterpreter(null));
        }
      } else {
        ({ challenge, interpreterSource } = await fetchChallengeAndInterpreter(null));
      }

      // 5. Initialize the VM.
      const flags = waa.decodeBootstrapFlags(challenge.bootstrapPayload);
      const initArgs = {
        scriptDigest: challenge.scriptDigest, interpreterSource, entryGlobal: challenge.entryGlobal,
        bytecode: challenge.bytecode, flagIDs: flags.ids, flagBuckets: flags.buckets, persistedToken: flags.persistedToken || '',
      };
      try {
        await this.callPage(st, 'initialize', waa.initVMScript, initArgs, 20000);
      } catch (e) {
        // Google's real bscframe can break the injected interpreter; retry once with an empty frame.
        if (st.frameFallback || !(e && e.isSignerError && e.signerKind === 'bootstrapping')) throw e;
        st.frameFallback = true;
        this.logger.warn('Session', `[${accountId.slice(0, 6)}] WAA VM 初始化失败，改用空壳 iframe 重试：${e.message}`);
        await this._loadShell(st);
        await this.callPage(st, 'initialize', waa.initVMScript, initArgs, 20000);
      }

      if (pendingTerms) {
        try {
          const termsProof = await this._signWAABridge(st, pendingTerms.signingDigest, '');
          const acceptBody = waa.encodeTermsAcceptancePayload(
            pendingTerms.primaryVersion, pendingTerms.secondaryVersion, pendingTerms.surface, termsProof,
          );
          const cur2 = this.pool.profile(accountId) || profile;
          await waa.submitAcceptTerms(
            cur2.session, pendingTermsAPIKey, st.visitID, acceptBody, waa.USER_AGENT, onCookies,
            pendingLoggingHeaders ? pendingLoggingHeaders['x-goog-ext-519733851-bin'] : null,
          );
          if (pendingLoggingHeaders) this._applyMeta(st, accountId, revision, { templateHeaders: pendingLoggingHeaders });
          this.logger.info('Session', `[${accountId.slice(0, 6)}] 已自动确认 AI Studio 使用条款`);
        } catch (e) {
          if (e && e.isSignerError) {
            if (['serviceNotRunning', 'notLoggedIn', 'authRequired', 'verificationRequired', 'regionUnsupported'].includes(e.signerKind)) throw e;
            const detail = `自动确认 AI Studio 使用条款失败：${e.message}`;
            st.statusMessage = detail;
            this.logger.warn('Session', `[${accountId.slice(0, 6)}] ${detail}`);
            throw signerError('bootstrapping', detail);
          }
          if (e && e.isWAAError) {
            if (e.waaKind === 'unsupportedRegion') { st.statusMessage = e.message; throw signerError('regionUnsupported', e.message); }
            if (e.waaKind === 'verificationRequired') { st.statusMessage = e.message; this._markVerification(accountId, revision, e.message); throw signerError('verificationRequired', e.message); }
            if (e.waaKind === 'authRequired') { st.statusMessage = e.message; throw signerError('authRequired', e.message); }
            if (e.waaKind === 'notSignedIn') { st.statusMessage = '该账号尚未登录 Google AI Studio，请先网页登录或导入 Cookie。'; throw signerError('notLoggedIn', st.statusMessage); }
          }
          const detail = `自动确认 AI Studio 使用条款失败：${e && e.message}`;
          st.statusMessage = detail;
          this.logger.warn('Session', `[${accountId.slice(0, 6)}] ${detail}`);
          throw signerError('bootstrapping', detail);
        }
      }

      st.scriptDigest = challenge.scriptDigest;
      st.expiresAt = Date.now() + waa.VM_LIFETIME_MS;
      st.ready = true;
      st.statusMessage = 'WAA 桥接已就绪';
      this.logger.info('Session', `[${accountId.slice(0, 6)}] WAA 桥接已就绪（解释器 ${challenge.scriptDigest.slice(0, 8)}，progLen=${challenge.bytecode.length}）`);
      // Cookies rotated inside the signer partition (e.g. by the real bscframe) must flow back, otherwise
      // the stored __Secure-1PSIDTS goes stale and the next upstream call fails with 401.
      try { await this.syncCookiesFromPartition(accountId); } catch { /* ignore */ }
      if (forceReset || reloadShell) this.pool._save();
    } finally {
      st.booting = false;
    }
  }

  _markVerification(accountId, revision, message) {
    try { this.pool.markVerificationRequired(accountId, revision, message); } catch { /* ignore */ }
  }

  _applyMeta(st, accountId, revision, dict) {
    const p = this.pool.profile(accountId);
    if (!p) return;
    if (revision && p.modelCatalogRevision !== revision) return;
    let changed = false;
    if (dict.apiKey && p.session.apiKey !== dict.apiKey) { p.session.apiKey = dict.apiKey; changed = true; }
    const nextAuthUser = dict.authuser !== undefined ? dict.authuser : dict.authUserIndex;
    if (nextAuthUser !== undefined && nextAuthUser !== null && String(nextAuthUser).trim() !== ''
      && p.session.authUserIndex !== String(nextAuthUser)) {
      p.session.authUserIndex = String(nextAuthUser);
      changed = true;
    }
    if (dict.email) {
      const trimmed = String(dict.email).trim();
      if (trimmed && p.session.email !== trimmed) { p.session.email = trimmed; changed = true; }
    }
    if (dict.templateHeaders && typeof dict.templateHeaders === 'object') {
      const clean = Object.assign({}, p.session.templateHeaders || {});
      let tplChanged = false;
      for (const [k, v] of Object.entries(dict.templateHeaders)) {
        if (typeof v !== 'string' || !v) continue;
        const lk = k.toLowerCase();
        if (lk === 'x-aistudio-g1-tier') {
          const upper = v.trim().toUpperCase();
          if (upper === 'TIER0') { if (clean[lk] !== undefined) { delete clean[lk]; tplChanged = true; } continue; }
          const hdrTier = tiers.tierFromHeader(upper);
          if (hdrTier !== 'unknown') {
            // v0.2.3: keep ProTrial / UltraTrial labels when the header only reports the paid bucket.
            const next = tiers.mergingHeaderTier(p.session.accountTier || 'unknown', hdrTier);
            if (next !== 'unknown' && next !== p.session.accountTier) { p.session.accountTier = next; changed = true; }
          }
        }
        if (clean[lk] !== v) { clean[lk] = v; tplChanged = true; }
      }
      if (tplChanged) { p.session.templateHeaders = clean; changed = true; }
    }
    if (changed) {
      p.session.updatedAt = Date.now();
      this.pool._save();
    }
  }

  async _signWAABridge(st, digest, promptSample) {
    const raw = await this.callPage(st, 'sign', waa.snapshotScript, { digest, promptSample }, 20000);
    if (typeof raw !== 'string' || !raw.startsWith('!') || raw.length < 32
      || raw.includes('FNL/SecurityError') || raw.includes('FNL/TypeError')
      || raw.includes('FNL/ReferenceError') || raw.includes('FNL~')) {
      throw signerError('bootstrapping', '页面签名失败：WAA 签名结果无效');
    }
    return raw;
  }

  // ---------------- full-page mode ----------------

  async _ensureFullPage(st) {
    if (!this.networkingEnabled) throw signerError('serviceNotRunning', '请在「概览」启动服务后连接账号。');
    const profile = this.pool.profile(st.accountId);
    if (!profile) throw signerError('notLoggedIn', '该账号尚未登录 Google AI Studio，请先网页登录或导入 Cookie。');
    if (!sessionHasSAPISID(profile.session)) throw signerError('notLoggedIn', '该账号尚未登录 Google AI Studio，请先网页登录或导入 Cookie。');
    await this.applyCookiesToPartition(st.accountId, profile.session.cookies);
    const win = this._ensureWindow(st, { fullPage: true });
    if (!st.debuggerAttached) {
      try {
        win.webContents.debugger.attach('1.3');
        st.debuggerAttached = true;
      } catch { /* debugger may already be attached */ }
    }
    if (st.debuggerAttached && !st.fullPageScriptInjected) {
      let source = '';
      try {
        source = fs.readFileSync(path.join(__dirname, 'playground-hook.js'), 'utf8');
      } catch (e) {
        throw signerError('bootstrapping', `full-page 模式缺少注入脚本 playground-hook.js：${e && e.message}`);
      }
      if (!source) throw signerError('bootstrapping', 'full-page 模式注入脚本 playground-hook.js 为空。');
      try {
        await win.webContents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source });
        st.fullPageScriptInjected = true;
      } catch (e) {
        throw signerError('bootstrapping', `full-page 注入脚本失败：${e && e.message}`);
      }
    }
    const authIdx = String(profile.session.authUserIndex || '0');
    const url = waa.temporaryChatURL(authIdx);
    if (!st.fullPageLoaded || st.win.webContents.getURL() !== url) {
      st.statusMessage = '正在加载页面...';
      await withTimeout(win.loadURL(url), 30000, null);
      st.fullPageLoaded = true;
    }
    // Bootstrap the hook (waits for page readiness).
    const status = await this.callPageGeneric(st, `if (!window.__ggSignerBridge) { return { ok: false, error: '页面尚未准备完成' }; } return await window.__ggSignerBridge.bootstrap(false);`, 34000);
    if (status && typeof status === 'object') {
      if (status.apiKey || status.authuser || status.email || status.templateHeaders) this._applyMeta(st, st.accountId, st.revision, status);
      if (status.ok) { st.ready = true; st.statusMessage = '页面会话已就绪'; }
      else if (!st.ready) st.statusMessage = status.error || '页面初始化失败';
    }
    await this.syncCookiesFromPartition(st.accountId);
    if (!st.ready) throw signerError('bootstrapping', st.statusMessage || '页面初始化失败');
  }

  async callPageGeneric(st, script, timeoutMs) {
    const wrapped = `(async () => { ${script} })()`;
    try {
      return await withTimeout(st.win.webContents.executeJavaScript(wrapped, true), timeoutMs, null);
    } catch (e) {
      throw signerError('bootstrapping', `页面加载失败：${e.message || e}`);
    }
  }

  // ---------------- Public API ----------------

  async prepare(accountId) {
    return this._enqueue(accountId, async () => {
      const mode = this.getVMMode();
      const st = this._state(accountId);
      if (mode === 'full-page') { await this._ensureFullPage(st); return; }
      await this._prepareWAABridge(accountId, { forceReset: false, reloadShell: false, reason: 'warmup' });
    });
  }

  async signDigest(accountId, digest, promptSample, { refreshSession = false, previousRevision = null, requestID = '' } = {}) {
    return this._enqueue(accountId, async () => {
      if (!this.networkingEnabled) throw signerError('serviceNotRunning', '请在「概览」启动服务后连接账号。');
      const mode = this.getVMMode();
      const profile = this.pool.profile(accountId);
      if (!profile || !sessionHasSAPISID(profile.session)) {
        throw signerError('notLoggedIn', '该账号尚未登录 Google AI Studio，请先网页登录或导入 Cookie。');
      }
      const st = this._state(accountId);
      st.revision = profile.modelCatalogRevision;
      if (mode === 'full-page') {
        if (refreshSession) {
          this.logger.info('Session', `[${requestID}] 重载账号网页并刷新会话`);
          st.fullPageLoaded = false; st.ready = false;
        }
        await this._ensureFullPage(st);
        try {
          const res = await this.callPageGeneric(st, `if (!window.__ggSignerBridge) { throw new Error('页面脚本未就绪'); } return await window.__ggSignerBridge.signDigest(${JSON.stringify(digest)});`, 15000);
          if (!res || typeof res.proof !== 'string' || !res.proof.startsWith('!')) throw signerError('bootstrapping', '页面签名失败：签名结果无效');
          this._applyMeta(st, accountId, st.revision, res);
          await this.syncCookiesFromPartition(accountId);
          const latest = this.pool.profile(accountId);
          return { proof: res.proof, session: latest ? latest.session : profile.session, revision: st.revision };
        } catch (e) {
          if (e && e.isSignerError && e.signerKind !== 'bootstrapping') throw e;
          st.fullPageLoaded = false; st.ready = false;
          throw e;
        }
      }
      // WAA bridge mode
      if (refreshSession) {
        this.logger.info('Session', `[${requestID}] 重建 WAA 桥接并刷新会话`);
        await this._prepareWAABridge(accountId, { forceReset: true, reloadShell: true, reason: 'refresh' });
      }
      const expired = !!(st.expiresAt && Date.now() >= st.expiresAt);
      let proof;
      try {
        if (!st.ready || expired) {
          await this._prepareWAABridge(accountId, { forceReset: false, reloadShell: false, reason: 'beforeSigning' });
        }
        proof = await this._signWAABridge(st, digest, promptSample);
      } catch (e) {
        if (e && e.isSignerError && ['serviceNotRunning', 'notLoggedIn', 'authRequired', 'verificationRequired', 'regionUnsupported'].includes(e.signerKind)) throw e;
        if (!this.networkingEnabled) throw signerError('serviceNotRunning', '本地服务未运行。');
        this.logger.warn('Session', `[${requestID}] WAA 签名异常，重建空壳后重试：${e.message}`);
        await this._prepareWAABridge(accountId, { forceReset: true, reloadShell: true, reason: 'rebuild' });
        proof = await this._signWAABridge(st, digest, promptSample);
      }
      // Cookies rotated inside the WAA partition (e.g. by the real bscframe) flow back, throttled.
      await this._syncCookiesThrottled(accountId);
      const latest = this.pool.profile(accountId);
      return { proof, session: latest ? latest.session : profile.session, revision: st.revision };
    });
  }
}

module.exports = { SignerService, signerError, stepFailure };
