'use strict';
// GatewayController — wires config, account pool, shared keys, services (logs / invocations /
// raw traffic / quota), signer, upstream client, local HTTP server and Cloudflare tunnel.
// Everything the renderer can do goes through the methods on this class (see main.js IPC table).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const util = require('./util');
const { DataStore } = require('./store');
const { defaultConfig, normalizeConfig, defaultThemeProfile, themeProfileCssHex } = require('./config');
const localkey = require('./gateway/localkey');
const modelsMod = require('./gateway/models');
const tiersMod = require('./gateway/tiers');
const accountsMod = require('./gateway/accounts');
const { sessionHasSAPISID, parseCookieRows, mergeCookies } = accountsMod;
const { AccountPool } = accountsMod;
const {
  SharedKeyStore, keyStatus, statusLabel, allowsModel, allowsAccount,
  SHARED_KEY_DAILY_REFRESH_DEFAULT_MINUTE, latestDueDate, isDailyRefreshDue, normalizeMinuteOfDay,
} = require('./gateway/sharedKeys');
const { SignerService } = require('./gateway/signer');
const { MakerSuiteClient } = require('./gateway/upstream');
const sessionRotate = require('./gateway/sessionRotate');
const { LocalHTTPServer } = require('./gateway/localServer');
const waa = require('./gateway/waa');
const { RequestReplayStore } = require('./gateway/replay');
const { RuntimeLogStore } = require('./services/logs');
const { InvocationStore } = require('./services/invocations');
const { RawTrafficStore } = require('./services/rawtraffic');
const { ModelQuotaStore } = require('./services/quota');
const { CloudflareTunnelManager, findCloudflared, cloudflaredVersion, parseToken } = require('./services/tunnel');
const browserLogin = require('./services/browserLogin');
const { configureProxy } = require('./gateway/proxy');

function loginBrowserUserAgent() {
  const chrome = String(process.versions.chrome || '142.0.0.0');
  let platform;
  if (process.platform === 'win32') platform = 'Windows NT 10.0; Win64; x64';
  else if (process.platform === 'darwin') platform = 'Macintosh; Intel Mac OS X 10_15_7';
  else platform = 'X11; Linux x86_64';
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Safari/537.36`;
}

const MAX_THEME_BACKGROUND_BYTES = 30 * 1024 * 1024;
const BACKGROUND_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.bmp': 'image/bmp', '.avif': 'image/avif',
};

class GatewayController {
  constructor({ dataDir, appVersion = '0.0.0' }) {
    this.dataDir = dataDir;
    this.appVersion = appVersion;
    this.store = new DataStore(dataDir);
    fs.mkdirSync(path.join(dataDir, 'theme-backgrounds'), { recursive: true });

    // ---- config ----
    const rawCfg = this.store.readJSON('config.json', null);
    this.config = normalizeConfig(rawCfg || {});
    let cfgChanged = !rawCfg;
    if (!this.config.localAPIKey || !localkey.isValid(this.config.localAPIKey)) {
      this.config.localAPIKey = localkey.generate();
      cfgChanged = true;
    }
    if (cfgChanged) this._persistConfig();

    // ---- log store (used as the logger everywhere) ----
    this.logger = new RuntimeLogStore({
      persist: (entries) => this.store.writeJSON('runtimeLogs.json', entries),
      entries: this.store.readJSON('runtimeLogs.json', []),
      retain: this.config.retainRuntimeLogs,
      maxStorageMB: this.config.runtimeLogMaxStorageMB,
      retentionDays: this.config.runtimeLogRetentionDays,
    });
    this.logger.prune();

    this.invocations = new InvocationStore({
      persist: (records) => this.store.writeJSON('invocations.json', records),
      records: this.store.readJSON('invocations.json', []),
      retain: this.config.retainInvocationHistory,
      maxStorageMB: this.config.invocationMaxStorageMB,
      retentionDays: this.config.invocationRetentionDays,
    });
    this._recoverStaleInvocations();

    this.rawTraffic = new RawTrafficStore({
      persist: (captures) => this.store.writeJSON('rawTraffic.json', captures),
      captures: this.store.readJSON('rawTraffic.json', []),
      maxStorageMB: this.config.rawCaptureMaxStorageMB,
      retentionHours: this.config.rawCaptureRetentionHours,
    });
    this.rawTraffic.prune();

    this.quota = new ModelQuotaStore({
      persist: (state) => this.store.writeJSON('quota.json', state),
      state: this.store.readJSON('quota.json', {}),
    });

    // ---- pool / keys / replay ----
    this.pool = new AccountPool({
      accounts: this.store.readJSON('accounts.json', []),
      persist: (list) => this.store.writeJSON('accounts.json', list),
      onChange: () => this._onPoolChanged(),
    });
    this.sharedKeys = new SharedKeyStore(this.store.readJSON('sharedKeys.json', []), (keys) => this.store.writeJSON('sharedKeys.json', keys));
    this.replayStore = new RequestReplayStore({ onChange: () => { /* polled by renderer */ } });

    // ---- signer / upstream / server / tunnel ----
    this.signer = new SignerService({
      pool: this.pool, getConfig: () => this.config, logger: this.logger, rawTraffic: this.rawTraffic,
      dataDir, getVMMode: () => (this.config.signerMode === 'full-page' ? 'full-page' : 'waa-bridge'),
    });
    this.upstream = new MakerSuiteClient({
      pool: this.pool, getConfig: () => this.config, logger: this.logger, signer: this.signer, rawTraffic: this.rawTraffic,
    });
    this.server = new LocalHTTPServer({
      getConfig: () => this.config, pool: this.pool, upstream: this.upstream, signer: this.signer,
      sharedKeys: this.sharedKeys, invocations: this.invocations, rawTraffic: this.rawTraffic, quota: this.quota,
      replayStore: this.replayStore, logger: this.logger,
      getTunnelHostnames: () => this.tunnel.getHostnames(),
      catalogPersistence: {
        load: () => this.store.readJSON('modelCatalogs.json', {}),
        save: (obj) => this.store.writeJSON('modelCatalogs.json', obj),
      },
    });
    this.tunnel = new CloudflareTunnelManager({
      getConfig: () => this.config, logger: this.logger, dataDir,
      onChange: () => { /* polled by renderer */ },
    });
    // An upstream 403 "caller does not have permission" means the account's real model
    // availability may have changed: re-learn that account's catalog.
    this.upstream.onPermissionDenied = (accountId) => {
      try { this.server.refreshCatalogForAccount(accountId); } catch { /* ignore */ }
    };
    // Optional upstream proxy for every Node-side request (upstream RPCs + WAA control calls).
    configureProxy(() => this.config);
    this._keepAliveTimer = null;
    this._sessionRotateState = new Map(); // accountID -> { lastAttemptAt, lastStatus, nextDueAt }
    this._lastWindowRotateAt = new Map(); // accountID -> last hidden-page rotation attempt

    this._quotaPreview = null;
    this._loginWindow = null;
    this._loginResolve = null;
    this._browserLoginPromise = null;
    this._browserLoginAbort = null;
    this._serviceWanted = false;
    this._shuttingDown = false;
    this._keyRefreshTimer = null;
    // Shared-key daily refresh belongs to the app lifetime (not the local service): catch up on
    // launch if the scheduled time passed while the app was closed, then check every 15 seconds.
    this._startSharedKeyDailyRefresh();
  }

  _startSharedKeyDailyRefresh() {
    if (this._keyRefreshTimer) return;
    try { this._runSharedKeyDailyRefresh(); } catch { /* ignore */ }
    this._keyRefreshTimer = setInterval(() => { try { this._runSharedKeyDailyRefresh(); } catch { /* ignore */ } }, 15 * 1000);
    if (typeof this._keyRefreshTimer.unref === 'function') this._keyRefreshTimer.unref();
  }

  _stopSharedKeyDailyRefresh() {
    if (this._keyRefreshTimer) { clearInterval(this._keyRefreshTimer); this._keyRefreshTimer = null; }
  }

  _runSharedKeyDailyRefresh(now = Date.now()) {
    let outcomes = [];
    try {
      outcomes = this.sharedKeys.applyDueSharedKeyDailyRefreshes(this.config.localAPIKey, now);
    } catch (e) {
      this.logger.warn('Keys', `定时刷新检查失败：${e && e.message ? e.message : e}`);
      return [];
    }
    for (const o of outcomes) {
      if (o.rotated) {
        this.logger.info('Keys', `定时刷新：已为「${o.label}」生成全新 Key，旧 Key 已失效，已使用次数清零`);
      } else {
        this.logger.info('Keys', `定时刷新：已清零「${o.label}」已使用次数`);
      }
    }
    return outcomes;
  }

  _persistConfig() { this.store.writeJSON('config.json', this.config); }

  _recoverStaleInvocations() {
    let changed = false;
    for (const r of this.invocations.records) {
      if (r && r.status === 'active') {
        r.status = 'error';
        r.httpStatus = r.httpStatus || 503;
        r.errorMessage = '应用已退出，请求未完成';
        changed = true;
      }
    }
    if (changed) { try { this.invocations.flush(); } catch { /* ignore */ } }
  }

  _applyPolicies() {
    this.logger.updatePolicy({
      retain: this.config.retainRuntimeLogs,
      maxStorageMB: this.config.runtimeLogMaxStorageMB,
      retentionDays: this.config.runtimeLogRetentionDays,
    });
    this.invocations.updatePolicy({
      retain: this.config.retainInvocationHistory,
      maxStorageMB: this.config.invocationMaxStorageMB,
      retentionDays: this.config.invocationRetentionDays,
    });
    this.rawTraffic.updatePolicy({
      maxStorageMB: this.config.rawCaptureMaxStorageMB,
      retentionHours: this.config.rawCaptureRetentionHours,
    });
  }

  _onPoolChanged() {
    try { this.server.notifyPoolChanged(); } catch { /* ignore */ }
  }

  // =====================================================================
  // State payloads
  // =====================================================================

  accountPayload(p) {
    const s = p.session || {};
    const hasLogin = sessionHasSAPISID(s);
    const cooldowns = Object.entries(p.cooldowns || {}).map(([scope, v]) => ({
      scope, until: v.until, reason: v.reason || '', active: v.until > Date.now(),
    })).filter((c) => c.active);
    return {
      id: p.id, label: p.label, isEnabled: !!p.isEnabled,
      email: s.email || '', maskedEmail: accountsMod.maskEmail(s.email || ''),
      authUserIndex: s.authUserIndex || '0', tier: s.accountTier || 'unknown',
      hasLogin, cookieCount: Array.isArray(s.cookies) ? s.cookies.length : 0,
      apiKey: s.apiKey || '', updatedAt: s.updatedAt || null,
      cooldowns, loginRequired: p.loginRequired === true,
      verificationRequiredMessage: p.verificationRequiredMessage || null,
      lastUsedAt: p.lastUsedAt || null, successCount: p.successCount || 0, failureCount: p.failureCount || 0,
      signerStatus: this.signer.statusFor(p.id), signerReady: this.signer.isReady(p.id),
      usable: !!(p.isEnabled && hasLogin && !p.verificationRequiredMessage),
    };
  }

  accountsPayload() {
    return {
      accounts: this.pool.list().map((p) => this.accountPayload(p)),
      regionPauseMessage: this.pool.regionPauseMessage || null,
      primaryTier: this.pool.primaryActiveTier(),
      healthyCount: this.pool.regionPauseMessage == null ? this.pool.enabledHealthyCount() : 0,
    };
  }

  sharedKeyPayload(k, now = Date.now()) {
    const status = keyStatus(k, now);
    return {
      id: k.id, label: k.label, code: k.code, enabled: !!k.enabled,
      maxRequests: k.maxRequests, usedRequests: k.usedRequests, requestsPerMinute: k.requestsPerMinute,
      maxInputTokens: k.maxInputTokens,
      dailyRefreshEnabled: k.dailyRefreshEnabled === true,
      dailyRefreshMinuteOfDay: k.dailyRefreshMinuteOfDay != null ? k.dailyRefreshMinuteOfDay : null,
      dailyRefreshRotateKey: k.dailyRefreshRotateKey === true,
      dailyRefreshLastDate: k.dailyRefreshLastDate || null,
      expiresAt: k.expiresAt, allowedModels: k.allowedModels, allowedAccounts: k.allowedAccounts,
      allowedTiers: k.allowedTiers, saveCaptures: k.saveCaptures !== false,
      createdAt: k.createdAt, lastUsedAt: k.lastUsedAt,
      status, statusLabel: statusLabel(status),
    };
  }

  sharedKeysPayload() {
    const now = Date.now();
    return this.sharedKeys.list().map((k) => this.sharedKeyPayload(k, now));
  }

  knownModels() {
    const set = new Set();
    for (const b of modelsMod.BASE_MODELS) set.add(b.upstreamModel);
    try {
      for (const e of this.server.modelCatalog.entries) set.add(e.model.upstreamModel);
    } catch { /* ignore */ }
    for (const m of this.quota.configuredUpstreamModels()) set.add(m);
    return Array.from(set).sort();
  }

  catalogPayload() {
    const known = this.knownModels();
    const entries = this.server.isRunning ? this.server.modelCatalog.entries : [];
    const byUpstream = new Map(entries.map((e) => [e.model.upstreamModel, e]));
    const aliases = modelsMod.cleanedAliases(this.config.modelAliases || {});
    const items = known.map((up) => {
      const entry = byUpstream.get(up);
      const base = entry ? entry.model : null;
      const fallbackSpec = !base ? modelsMod.resolveBuiltin(`pg-${up}`) : null;
      const model = base || {
        upstreamModel: up, displayName: modelsMod.canonicalDisplayModel(up),
        thinkingLevels: fallbackSpec ? fallbackSpec.supportedThinkingLevels : modelsMod.fallbackThinkingLevels(up),
        outputTokenLimit: fallbackSpec ? fallbackSpec.defaultOutputTokenLimit : null,
        continuedOutputTokenLimit: fallbackSpec ? fallbackSpec.continuedOutputTokenLimit : null,
        accessModes: [], inputTokenLimit: null, description: null, version: null,
        minimumTier: modelsMod.builtInMinimumTier(up), requiresPaidPlan: modelsMod.builtInRequiresPaidPlan(up),
      };
      const levels = modelsMod.effectiveLevelsOf(model);
      return {
        upstreamModel: up,
        displayModel: model.displayName || `pg-${up}`,
        publicID: `pg-${up}`,
        alias: aliases[up] || null,
        model: Object.assign({}, model, { thinkingLevels: levels }),
        levels,
        minimumTier: entry ? entry.minimumTier : modelsMod.builtInMinimumTier(up),
        requiresPaidPlan: entry ? !!(entry.model && entry.model.requiresPaidPlan) : modelsMod.builtInRequiresPaidPlan(up),
        requiredTier: entry ? require('./gateway/catalog').entryRequiredTier(entry) : null,
        accountCount: entry ? entry.accountIDs.size : 0,
        accountIDs: entry ? Array.from(entry.accountIDs) : [],
        discovered: !!entry,
      };
    });
    return {
      items,
      usesDefaults: this.server.isRunning ? this.server.modelCatalog.usesDefaults : true,
      running: this.server.isRunning,
    };
  }

  quotaPayload() {
    const known = this.knownModels();
    const summary = this.quota.buildSummary(this.pool.accounts, known);
    const tiers = ['free', 'pro', 'ultra'];
    const caps = {};
    for (const tier of tiers) {
      for (const up of known) {
        caps[`${tier}|${up}`] = {
          current: this.quota.cap(up, tier),
          baseline: this.quota.baselineCap(up, tier),
          modified: this.quota.isModified(up, tier),
        };
      }
    }
    return {
      day: summary.day, resetAt: summary.resetAt, rows: summary.rows,
      accountModels: Object.fromEntries(Array.from(this.pool.accounts).map((a) => [a.id, a.label])),
      knownModels: known, caps, tiers,
    };
  }

  statsPayload() {
    const records = this.invocations.records || [];
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
    const today = records.filter((r) => r.startedAt >= todayStart.getTime());
    return {
      totalInvocations: records.length,
      todayInvocations: today.length,
      todaySuccess: today.filter((r) => r.status === 'success').length,
      todayErrors: today.filter((r) => r.status === 'error').length,
      rawTrafficCount: this.rawTraffic.captures.length,
      logCount: this.logger.entries.length,
    };
  }

  storageUsagePayload() {
    const fileInfo = (rel) => {
      try {
        const st = fs.statSync(path.join(this.dataDir, rel));
        return { bytes: st.size, exists: true };
      } catch { return { bytes: 0, exists: false }; }
    };
    const dirInfo = (rel) => {
      let bytes = 0; let files = 0;
      const walk = (p) => {
        let entries = [];
        try { entries = fs.readdirSync(p, { withFileTypes: true }); } catch { return; }
        for (const ent of entries) {
          const full = path.join(p, ent.name);
          if (ent.isDirectory()) walk(full);
          else { files += 1; try { bytes += fs.statSync(full).size; } catch { /* ignore */ } }
        }
      };
      walk(path.join(this.dataDir, rel));
      return { bytes, files, exists: files > 0 };
    };
    const cfg = this.config;
    const inv = fileInfo('invocations.json');
    const logs = fileInfo('runtimeLogs.json');
    const raw = fileInfo('rawTraffic.json');
    const quota = fileInfo('quota.json');
    const accounts = fileInfo('accounts.json');
    const shared = fileInfo('sharedKeys.json');
    const config = fileInfo('config.json');
    const catalogs = fileInfo('modelCatalogs.json');
    const backgrounds = dirInfo('theme-backgrounds');
    const items = [
      {
        key: 'invocations', label: '调用记录', file: 'invocations.json', bytes: inv.bytes,
        count: (this.invocations.records || []).length, unit: '条',
        limitMB: cfg.invocationMaxStorageMB, retentionDays: cfg.invocationRetentionDays,
        retain: cfg.retainInvocationHistory !== false,
      },
      {
        key: 'logs', label: '运行日志', file: 'runtimeLogs.json', bytes: logs.bytes,
        count: (this.logger.entries || []).length, unit: '条',
        limitMB: cfg.runtimeLogMaxStorageMB, retentionDays: cfg.runtimeLogRetentionDays,
        retain: cfg.retainRuntimeLogs !== false,
      },
      {
        key: 'rawTraffic', label: '原始报文', file: 'rawTraffic.json', bytes: raw.bytes,
        count: (this.rawTraffic.captures || []).length, unit: '条',
        limitMB: cfg.rawCaptureMaxStorageMB, retentionHours: cfg.rawCaptureRetentionHours,
      },
      {
        key: 'quota', label: '额度统计', file: 'quota.json', bytes: quota.bytes, count: null, unit: '',
      },
      {
        key: 'accounts', label: '账号数据', file: 'accounts.json', bytes: accounts.bytes,
        count: (this.pool.accounts || []).length, unit: '个账号',
      },
      {
        key: 'sharedKeys', label: '分享 Key', file: 'sharedKeys.json', bytes: shared.bytes,
        count: (this.sharedKeys.keys || []).length, unit: '个 Key',
      },
      { key: 'catalogs', label: '模型目录缓存', file: 'modelCatalogs.json', bytes: catalogs.bytes, count: null, unit: '' },
      { key: 'backgrounds', label: '主题背景', dir: 'theme-backgrounds', bytes: backgrounds.bytes, count: backgrounds.files, unit: '个文件' },
      { key: 'config', label: '配置文件', file: 'config.json', bytes: config.bytes, count: null, unit: '' },
    ];
    const totalBytes = items.reduce((sum, it) => sum + (it.bytes || 0), 0);
    return { dataDir: this.dataDir, totalBytes, items, generatedAt: Date.now() };
  }

  tunnelPayload() {
    const st = this.tunnel.getStatus();
    const bin = st.binaryPath || findCloudflared({ explicitPath: String(this.config.cloudflaredPath || '').trim(), dataDir: this.dataDir });
    return Object.assign({}, st, {
      detectedBinary: bin || null, detectedVersion: bin ? cloudflaredVersion(bin) : '',
    });
  }

  logsPayload({ level, category, limit } = {}) {
    return { entries: this.logger.list({ level: level || undefined, category: category || undefined, limit: limit || 2000 }) };
  }

  bootstrap() {
    return {
      platform: process.platform, arch: process.arch, version: this.appVersion, dataDir: this.dataDir,
      config: this.config,
      state: this.server.getState(),
      accounts: this.accountsPayload(),
      sharedKeys: this.sharedKeysPayload(),
      tunnel: this.tunnelPayload(),
      replay: this.replayStore.armed,
      stats: this.statsPayload(),
      catalog: this.catalogPayload(),
    };
  }

  // =====================================================================
  // Service lifecycle
  // =====================================================================

  async startService() {
    this._serviceWanted = true;
    await this.server.start();
    if (this.server.lastError) {
      this.logger.error('HTTP', this.server.lastError);
    }
    await this._syncTunnel();
    this._startSessionKeepAlive();
    this._persistConfig();
    return this.bootstrap();
  }

  async stopService() {
    this._serviceWanted = false;
    this._stopSessionKeepAlive();
    try { await this.tunnel.stop(); } catch { /* ignore */ }
    await this.server.stop();
    return this.bootstrap();
  }

  // Google rotates __Secure-1PSIDTS / __Secure-3PSIDTS on web responses; MakerSuite RPC probes only
  // refresh SIDCC-style cookies, so periodically call accounts.google.com/RotateCookies to actually
  // renew the short-lived PSIDTS cookies, then probe the tier with GetAiStudioBenefitTier.
  _startSessionKeepAlive() {
    if (this._keepAliveTimer) return;
    this._keepAliveTimer = setInterval(() => { this._keepAliveSessions().catch(() => {}); }, 10 * 60 * 1000);
    if (typeof this._keepAliveTimer.unref === 'function') this._keepAliveTimer.unref();
  }

  _stopSessionKeepAlive() {
    if (this._keepAliveTimer) { clearInterval(this._keepAliveTimer); this._keepAliveTimer = null; }
  }

  _rotationIntervalMs() {
    const raw = Number(this.config && this.config.sessionRotateIntervalMinutes);
    const minutes = Number.isFinite(raw) ? Math.min(90, Math.max(10, Math.trunc(raw))) : 30;
    return minutes * 60 * 1000;
  }

  _rotationJitterMs(accountId) {
    // Stable per-account stagger (0-3 minutes) so multiple accounts do not rotate simultaneously.
    let h = 0;
    const s = String(accountId || '');
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return h % 180000;
  }

  _isRotationDue(accountId, now = Date.now()) {
    const st = this._sessionRotateState.get(accountId);
    if (!st) return true;
    return now >= st.nextDueAt;
  }

  async _rotateAccountSession(account, { dueSoon = false, reason = '' } = {}) {
    const id = account.id;
    const startedAt = Date.now();
    const label = account.label || id;
    let result;
    try {
      result = await this.upstream.rotateSessionCookies(id, { force: false });
    } catch (e) {
      result = { ok: false, status: 'error', message: e && e.message ? e.message : String(e) };
    }
    if (!result || !result.ok) {
      const skipFallback = ['disabled', 'login_required', 'no_sapisid', 'editing', 'service_stopped', 'region_paused', 'no_account', 'cancelled', 'unauthorized'];
      const canFallback = result && !skipFallback.includes(result.status);
      const lastWindow = this._lastWindowRotateAt.get(id) || 0;
      if (canFallback && this.signer && typeof this.signer.rotateSessionWindow === 'function' && startedAt - lastWindow >= 15 * 60 * 1000) {
        this._lastWindowRotateAt.set(id, Date.now());
        this.logger.info('Session', `账号[${label}] 轻量轮换未得到新 PSIDTS（${result.status}），尝试隐藏页面轮换`);
        try {
          const win = await this.signer.rotateSessionWindow(id, { timeoutMs: 18000 });
          if (win && win.ok) result = Object.assign({}, result, { ok: true, status: 'rotated_window', fallback: 'window' });
          else if (win) result = Object.assign({}, result, { windowStatus: win.status });
        } catch { result = Object.assign({}, result, { windowStatus: 'error' }); }
      }
    }
    const nextInterval = this._rotationIntervalMs() + this._rotationJitterMs(id);
    this._sessionRotateState.set(id, {
      lastAttemptAt: startedAt,
      lastStatus: result && result.status ? result.status : 'error',
      nextDueAt: Date.now() + nextInterval,
    });
    if (result && result.ok) {
      this.logger.info('Session', `账号[${label}] 会话续期完成（${reason || (dueSoon ? 'PSIDTS 临近过期' : '周期轮换')}），下次约 ${Math.max(1, Math.round(nextInterval / 60000))} 分钟后`);
    } else if (result && result.status && !['disabled', 'login_required', 'no_sapisid', 'editing', 'service_stopped', 'region_paused'].includes(result.status)) {
      this.logger.warn('Session', `账号[${label}] 会话续期未成功：${result.status}${result.httpStatus ? `（HTTP ${result.httpStatus}）` : ''}`);
    }
    return result || { ok: false, status: 'error' };
  }

  async _keepAliveSessions() {
    if (!this.server || !this.server.isRunning) return;
    const list = (this.pool.accounts || []).filter((a) => a && a.isEnabled);
    const rotateOn = this.config.sessionRotateEnabled !== false;
    for (const account of list) {
      const profile = this.pool.profile(account.id);
      if (!profile || !profile.isEnabled) continue;
      const now = Date.now();
      let rotation = null;
      const dueSoon = sessionRotate.psidtsExpiringSoon(profile.session, now, 30 * 60 * 1000);
      if (rotateOn && (dueSoon || this._isRotationDue(account.id, now))) {
        rotation = await this._rotateAccountSession(profile, {
          dueSoon, reason: dueSoon ? 'PSIDTS 临近过期，优先轮换' : '周期轮换',
        });
      }
      let probe;
      try {
        probe = await this.upstream.probeBenefitTier(account.id, { allowWhenStopped: false });
      } catch (e) {
        probe = { ok: false, status: 'network_error', message: e && e.message ? e.message : String(e) };
      }
      // Still 401 after rotation: try one forced rotation + one re-probe, then require re-login.
      if (probe && probe.status === 'unauthorized') {
        if (rotateOn && (!rotation || !rotation.ok)) {
          this.logger.warn('Session', `账号[${profile.label}] 保活探测返回 401，尝试强制轮换后复测`);
          rotation = await this._rotateAccountSession(profile, { dueSoon: false, reason: '探测 401 自愈' });
        }
        try { probe = await this.upstream.probeBenefitTier(account.id, { allowWhenStopped: false }); }
        catch (e) { probe = { ok: false, status: 'network_error', message: e && e.message ? e.message : String(e) }; }
        if (probe && probe.status === 'unauthorized') {
          try { this.pool.markLoginRequired(account.id, profile.modelCatalogRevision); } catch { /* ignore */ }
          this.logger.error('Session', `账号[${profile.label}] 保活探测 401：需要重新登录（Cookie 轮换后仍无效）`);
          continue;
        }
      }
      const latest = this.pool.profile(account.id) || profile;
      if (probe && probe.status === 'ok') {
        this.logger.info('Session', `保活：账号[${latest.label}] 探测 200 正常（等级 ${probe.tier}），${sessionRotate.describePsidts(latest.session, Date.now())}`);
      } else if (probe && probe.status === 'unauthorized') {
        try { this.pool.markLoginRequired(account.id, profile.modelCatalogRevision); } catch { /* ignore */ }
        this.logger.error('Session', `保活：账号[${latest.label}] 探测 401，需要重新登录`);
      } else if (probe && probe.status === 'network_error') {
        this.logger.warn('Session', `保活失败：账号[${latest.label}] 网络失败（${probe.message || '请求未完成'}）`);
      } else if (probe && probe.status === 'http_error') {
        this.logger.warn('Session', `保活：账号[${latest.label}] 探测异常（HTTP ${probe.httpStatus}）`);
      } else if (probe && probe.status === 'region_unsupported') {
        this.logger.warn('Session', `保活：账号[${latest.label}] 当前出口地区不受支持`);
      } else {
        this.logger.debug('Session', `保活跳过：账号[${latest.label}] ${probe ? probe.status + (probe.reason ? `（${probe.reason}）` : '') : '未知状态'}`);
      }
    }
  }

  async restartService() {
    await this.server.stop();
    this._serviceWanted = true;
    await this.server.start();
    await this._syncTunnel();
    return this.bootstrap();
  }

  async _syncTunnel() {
    const cfg = this.config;
    const shouldRun = !!(cfg.cloudflareTunnelEnabled && cfg.cloudflareTunnelToken && this.server.isRunning);
    if (!shouldRun) {
      if (this.tunnel.getStatus().phase !== 'stopped') { try { await this.tunnel.stop(); } catch { /* ignore */ } }
      return;
    }
    const st = this.tunnel.getStatus();
    if (st.running && (st.phase === 'connected' || st.phase === 'connecting' || st.phase === 'reconnecting')) {
      // Already running; if token / connection count changed, restart.
      if (this._tunnelSignature === `${cfg.cloudflareTunnelToken}|${cfg.cloudflareTunnelConnections}|${cfg.cloudflareTunnelProtocol || 'http2'}`) return;
    }
    this._tunnelSignature = `${cfg.cloudflareTunnelToken}|${cfg.cloudflareTunnelConnections}|${cfg.cloudflareTunnelProtocol || 'http2'}`;
    try {
      await this.tunnel.start(cfg.cloudflareTunnelToken, cfg.cloudflareTunnelConnections || 1);
    } catch (e) {
      this.logger.error('Tunnel', e && e.message ? e.message : String(e));
    }
  }

  async reconnectTunnel() {
    this._tunnelSignature = null;
    await this._syncTunnel();
    return this.bootstrap();
  }

  async shutdown() {
    this._shuttingDown = true;
    this._stopSessionKeepAlive();
    this._stopSharedKeyDailyRefresh();
    try { await this.tunnel.stop(); } catch { /* ignore */ }
    try { await this.server.stop(); } catch { /* ignore */ }
    try { this.signer.setNetworkingEnabled(false); } catch { /* ignore */ }
    try { this.logger.flush(); } catch { /* ignore */ }
    try { this.invocations.flush(); } catch { /* ignore */ }
    try { this.rawTraffic.flush(); } catch { /* ignore */ }
    if (this._loginWindow) { try { this._loginWindow.destroy(); } catch { /* ignore */ } }
  }

  async maybeAutoStart() {
    if (this.config.autoStart === false) return;
    try { await this.startService(); } catch (e) { this.logger.error('HTTP', `自动启动失败：${e && e.message ? e.message : e}`); }
  }

  // =====================================================================
  // Config
  // =====================================================================

  async updateConfig(patch) {
    const prev = this.config;
    const src = Object.assign({}, prev, patch || {});
    const merged = normalizeConfig(src);
    // v0.2.3: leaving the API key blank is allowed only for loopback-only usage.
    // With LAN access or a Cloudflare tunnel enabled the key is mandatory and auto-generated when blank.
    {
      const validPrev = prev.localAPIKey && localkey.isValid(prev.localAPIKey) ? prev.localAPIKey : '';
      const wantsRemote = !!merged.allowLANAccess || !!merged.cloudflareTunnelEnabled;
      const rawKey = localkey.normalized(merged.localAPIKey || '');
      if (!rawKey) {
        merged.localAPIKey = wantsRemote ? (validPrev || localkey.generate()) : '';
      } else if (!localkey.isValid(rawKey)) {
        merged.localAPIKey = validPrev || (wantsRemote ? localkey.generate() : '');
      } else {
        merged.localAPIKey = rawKey;
      }
    }
    // Keep unknown/passthrough keys from patch (normalizeConfig preserves extras already).
    const effLAN = (c) => !!(c.allowLANAccess && localkey.normalized(c.localAPIKey));
    const restartNeeded = merged.port !== prev.port || merged.bindIPv6Loopback !== prev.bindIPv6Loopback || effLAN(merged) !== effLAN(prev)
      || merged.compatibleRoutes !== prev.compatibleRoutes;
    const tunnelSigChanged = merged.cloudflareTunnelEnabled !== prev.cloudflareTunnelEnabled
      || merged.cloudflareTunnelToken !== prev.cloudflareTunnelToken
      || merged.cloudflareTunnelConnections !== prev.cloudflareTunnelConnections
      || (merged.cloudflareTunnelProtocol || 'http2') !== (prev.cloudflareTunnelProtocol || 'http2');
    this.config = merged;
    this._persistConfig();
    this._applyPolicies();
    if (tunnelSigChanged) this._tunnelSignature = null;
    this._cleanupThemeBackgrounds();
    const wasActive = this.server.isRunning || this.server.isStarting || this._serviceWanted;
    if (wasActive && restartNeeded) {
      if (this.server.isRunning || this.server.isStarting) await this.restartService();
    } else if (tunnelSigChanged) {
      await this._syncTunnel();
    } else if (merged.cloudflareTunnelEnabled && this.server.isRunning) {
      await this._syncTunnel();
    }
    return this.bootstrap();
  }

  generateLocalKey() {
    this.config.localAPIKey = localkey.generate();
    this._persistConfig();
    return this.bootstrap();
  }

  validateTunnelToken(raw) {
    try { parseToken(raw); return { valid: true, error: null }; }
    catch (e) { return { valid: false, error: e.message }; }
  }

  // =====================================================================
  // Accounts
  // =====================================================================

  _requireAccount(id) {
    const p = this.pool.profile(id);
    if (!p) throw new Error('账号不存在');
    return p;
  }

  addEmptyAccount({ label } = {}) {
    const p = this.pool.addAccount(String(label || '').trim() || 'Google 账号', {});
    this.logger.info('Pool', `已添加账号[${p.label}]`);
    return this.bootstrap();
  }

  addAccountWithCookies({ label, rawInput, authUserIndex } = {}) {
    let usedLabel = String(label || '').trim();
    if (!usedLabel) {
      // Derive label from cookie JSON email when available.
      try {
        const parsed = JSON.parse(String(rawInput || ''));
        if (parsed && typeof parsed === 'object' && typeof parsed.email === 'string' && parsed.email.trim()) usedLabel = parsed.email.trim();
      } catch { /* ignore */ }
      if (!usedLabel) usedLabel = 'Google 账号';
    }
    const p = this.pool.addAccountWithCookies(usedLabel, rawInput, authUserIndex);
    this.logger.info('Pool', `已导入账号[${p.label}]，Cookie ${p.session.cookies.length} 条`);
    this.server.notifyPoolChanged();
    return Object.assign(this.bootstrap(), { addedAccountID: p.id });
  }

  importAccountCookies({ id, rawInput, authUserIndex } = {}) {
    const p = this._requireAccount(id);
    this.pool.importManualCookies(id, rawInput, authUserIndex);
    this.logger.info('Pool', `账号[${p.label}]已更新 Cookie`);
    this.server.notifyPoolChanged();
    return this.bootstrap();
  }

  updateAccountProfile({ id, label, authUserIndex } = {}) {
    const p = this._requireAccount(id);
    if (label !== undefined) this.pool.renameAccount(id, label);
    if (authUserIndex !== undefined && authUserIndex !== null && String(authUserIndex).trim() !== '') {
      this.pool.updateSession(id, { authUserIndex: String(authUserIndex).trim() });
    }
    this.server.notifyPoolChanged();
    return this.bootstrap();
  }

  deleteAccount(id) {
    const p = this.pool.profile(id);
    this.pool.deleteAccount(id);
    try { this.signer.disposeAccount(id); } catch { /* ignore */ }
    if (p) this.logger.info('Pool', `已删除账号[${p.label}]`);
    return this.bootstrap();
  }

  setAccountEnabled({ id, enabled } = {}) {
    const p = this._requireAccount(id);
    this.pool.setAccountEnabled(id, enabled);
    if (!enabled) { try { this.signer.disposeAccount(id); } catch { /* ignore */ } }
    return this.bootstrap();
  }

  moveAccountToTop(id) { this.pool.moveAccountToTop(id); this.server.notifyPoolChanged(); return this.bootstrap(); }

  moveAccounts({ fromIndices, toIndex } = {}) {
    this.pool.moveAccounts(Array.isArray(fromIndices) ? fromIndices : [], Number(toIndex));
    this.server.notifyPoolChanged();
    return this.bootstrap();
  }

  clearAccountCooldowns(id) { this.pool.clearCooldowns(id); return this.bootstrap(); }
  clearAllCooldowns() { this.pool.clearAllCooldowns(); return this.bootstrap(); }

  clearVerification(id) { this.pool.clearVerificationRequired(id); return this.bootstrap(); }

  async checkAccountTier(id) {
    this._requireAccount(id);
    let tier = null;
    try { tier = await this.upstream.fetchBenefitTier(id, { confirmingLogin: true }); }
    catch (e) { this.logger.warn('Upstream', `检测账号等级失败：${e && e.message ? e.message : e}`); }
    if (tier) this.logger.info('Upstream', `账号等级检测结果：${tier}`);
    const out = this.bootstrap();
    return Object.assign(out, { detectedTier: tier });
  }

  async resumeRegionPause() {
    this.pool.resumeUpstreamAfterRegionPause();
    this.logger.info('Pool', '已恢复上游调用');
    this.server.notifyPoolChanged();
    if (this.server.isRunning) await this.server._scheduleCatalogRefresh();
    return this.bootstrap();
  }

  // ---------------- Google login window (Electron) ----------------

  openLoginWindow({ id = null } = {}) {
    const { BrowserWindow, session } = require('electron');
    if (this._loginWindow && !this._loginWindow.isDestroyed()) {
      try { this._loginWindow.focus(); } catch { /* ignore */ }
      return this._loginPromise || Promise.resolve({ cancelled: true });
    }
    const partner = this._mainWindow && !this._mainWindow.isDestroyed() ? this._mainWindow : null;
    const win = new BrowserWindow({
      width: 520, height: 760, parent: partner || undefined, modal: false, show: true,
      title: id ? '重新登录 Google 账号' : '添加 Google 账号',
      autoHideMenuBar: true,
      webPreferences: { partition: 'persist:gg-login', nodeIntegration: false, contextIsolation: true, sandbox: true },
    });
    this._loginWindow = win;
    const ses = win.webContents.session;
    // Use a plain Chrome UA (no Electron/app tokens) so Google's sign-in flow does not reject the
    // embedded browser.
    try {
      const loginUA = loginBrowserUserAgent();
      win.webContents.setUserAgent(loginUA);
      if (typeof ses.setUserAgent === 'function') ses.setUserAgent(loginUA);
    } catch { /* ignore */ }
    win.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const u = new URL(url);
        if (/(^|\.)(google\.com|googleusercontent\.com|gstatic\.com)$/i.test(u.hostname)) {
          win.loadURL(url).catch(() => {});
        }
      } catch { /* ignore */ }
      return { action: 'deny' };
    });
    try { ses.clearStorageData(); } catch { /* ignore */ }
    let finished = false;
    let saving = false;
    const poll = setInterval(async () => {
      if (finished || saving || win.isDestroyed()) return;
      try {
        const cookies = await ses.cookies.get({ domain: 'google.com' });
        const hasSapisid = cookies.some((c) => c.name === 'SAPISID' || c.name === '__Secure-1PAPISID' || c.name === '__Secure-3PAPISID');
        if (!hasSapisid) return;
        const url = win.webContents.getURL() || '';
        let host = '';
        try { host = new URL(url).hostname.toLowerCase(); } catch { /* ignore */ }
        const ready = host === 'aistudio.google.com' || host === 'myaccount.google.com' || host === 'accounts.google.com' && /\/ListAccounts|\/ManageAccount|\/signin\/v3\/signin\/passive/i.test(url);
        if (!ready) return;
        saving = true;
        clearInterval(poll);
        const result = await this._completeLogin(ses, win, id, cookies);
        finished = true;
        try { win.destroy(); } catch { /* ignore */ }
        if (this._loginResolve) { this._loginResolve(result); this._loginResolve = null; }
      } catch { saving = false; }
    }, 1500);
    if (poll.unref) poll.unref();

    this._loginPromise = new Promise((resolve) => { this._loginResolve = resolve; });
    const finishCancel = () => {
      if (finished) return;
      finished = true;
      clearInterval(poll);
      if (this._loginWindow === win) this._loginWindow = null;
      if (this._loginResolve) { this._loginResolve({ cancelled: true }); this._loginResolve = null; }
    };
    win.on('closed', finishCancel);
    win.webContents.on('did-fail-load', (event, code, desc, url, isMainFrame) => {
      if (isMainFrame) this.logger.warn('Login', `登录页加载失败（${code} ${desc}）：${url}`);
    });
    // Load AI Studio directly (same as the iOS/Android login sheet) and let Google redirect to the
    // proper sign-in endpoint. Requesting accounts.google.com/ServiceLogin with a hand-built
    // `continue` URL is answered with HTTP 400 "malformed request".
    let loginURL = 'https://aistudio.google.com/';
    try {
      let authIdx = '0';
      if (id) {
        const p = this.pool.profile(id);
        if (p && p.session && p.session.authUserIndex) authIdx = String(p.session.authUserIndex);
      }
      loginURL = waa.temporaryChatURL(authIdx);
    } catch { /* fall back to origin */ }
    win.loadURL(loginURL).catch(() => {});
    return this._loginPromise;
  }

  async _completeLogin(ses, win, targetId, electronCookies) {
    // Capture every Google cookie currently in the login session.
    const all = await ses.cookies.get({ domain: 'google.com' });
    const filtered = all.filter((c) => /google\.com$/i.test(c.domain || '') || /\.google\.com$/i.test(c.domain || ''));
    const rows = filtered.map((c) => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path || '/',
      expirationDate: typeof c.expirationDate === 'number' ? c.expirationDate : (c.session ? null : undefined),
      secure: c.secure !== false, httpOnly: !!c.httpOnly,
    }));
    const parsed = parseCookieRows(rows);
    if (!parsed.length) return { cancelled: true, error: '未读取到 Google Cookie。' };
    // Remove duplicate cookie records keeping the latest values.
    const dedup = mergeCookies(parsed, []);
    let email = '';
    try {
      const res = await ses.fetch('https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard');
      const text = await res.text();
      const m = /"([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})"/.exec(text);
      if (m) email = m[1];
    } catch { /* ignore */ }
    if (!email) {
      try {
        email = await win.webContents.executeJavaScript(`(() => { const el = document.querySelector('[data-email]'); return el ? el.getAttribute('data-email') : ''; })()`);
      } catch { /* ignore */ }
    }
    let authUserIndex = '0';
    try {
      const url = win.webContents.getURL() || '';
      const m = /\/u\/(\d+)(?:\/|$)/.exec(new URL(url).pathname);
      if (m) authUserIndex = m[1];
    } catch { /* ignore */ }
    return this._finishLogin({
      targetId, cookies: dedup, email, authUserIndex, source: '应用内窗口',
    });
  }

  // Persist a completed Google login (shared by the in-app window and the external browser flow).
  _finishLogin({ targetId = null, cookies, email = '', authUserIndex = '0', apiKey = '', source = '网页登录' }) {
    try {
      const dedup = Array.isArray(cookies) ? cookies : [];
      if (!dedup.length) return { cancelled: true, error: '未读取到 Google Cookie。' };
      if (targetId) {
        const p = this.pool.profile(targetId);
        if (!p) throw new Error('账号不存在');
        this.pool.applyLoginCookies(targetId, dedup, authUserIndex, email || p.session.email || '');
        if (apiKey) this.pool.updateSession(targetId, { apiKey });
        this.logger.info('Pool', `账号[${p.label}]已重新登录（${source}），Cookie ${dedup.length} 条`);
        this.server.notifyPoolChanged();
        return { cancelled: false, account: this.accountPayload(this.pool.profile(targetId)) };
      }
      const newAccount = this.pool.addAccount(email || 'Google 账号', { cookies: dedup, authUserIndex, email });
      this.pool.updateSession(newAccount.id, { cookies: dedup, authUserIndex, email });
      if (apiKey) this.pool.updateSession(newAccount.id, { apiKey });
      this.logger.info('Pool', `已通过 Google 登录添加账号[${newAccount.label}]（${source}），Cookie ${dedup.length} 条`);
      this.server.notifyPoolChanged();
      return { cancelled: false, account: this.accountPayload(newAccount) };
    } catch (e) {
      return { cancelled: true, error: e && e.message ? e.message : String(e) };
    }
  }

  // ---------------- Google login (external browser) ----------------
  //
  // Google rejects sign-in inside the embedded Chromium window ("此浏览器或应用可能不安全"), so the
  // user picks a browser installed on this machine. It runs with an isolated temporary profile and
  // a DevTools port; the Google cookies are read once the sign-in finished and saved as an account.

  async listBrowsers() {
    try {
      return { browsers: await browserLogin.detectBrowsers() };
    } catch (e) {
      this.logger.warn('Login', `检测本机浏览器失败：${e && e.message ? e.message : e}`);
      return { browsers: [] };
    }
  }

  async pickBrowserFile() {
    const { dialog } = require('electron');
    const parent = this._mainWindow && !this._mainWindow.isDestroyed() ? this._mainWindow : undefined;
    const filters = process.platform === 'win32'
      ? [{ name: '浏览器', extensions: ['exe'] }, { name: '所有文件', extensions: ['*'] }]
      : [{ name: '所有文件', extensions: ['*'] }];
    const res = await dialog.showOpenDialog(parent, {
      title: '选择浏览器可执行文件（Chrome / Edge 等 Chromium 内核浏览器）',
      properties: ['openFile'],
      filters,
    });
    if (!res || res.canceled || !res.filePaths || !res.filePaths.length) return { cancelled: true };
    const browser = browserLogin.describeExecutable(res.filePaths[0]);
    if (!browser || !browser.supported) {
      return { cancelled: true, error: '所选程序不是 Chromium 内核浏览器（Chrome / Edge / Brave / Vivaldi / Opera / Chromium），无法自动读取登录信息。' };
    }
    return { cancelled: false, browser };
  }

  cancelBrowserLogin() {
    if (this._browserLoginAbort) { try { this._browserLoginAbort.abort(); } catch { /* ignore */ } }
    return { cancelled: true };
  }

  openBrowserLogin({ id = null, browserPath = '', browserId = '' } = {}) {
    if (this._browserLoginPromise) return this._browserLoginPromise;
    const run = async () => {
      let browser = null;
      try {
        const detected = (await this.listBrowsers()).browsers;
        browser = browserLogin.resolveBrowser({ browserPath, browserId, browsers: detected });
      } catch (e) {
        return { cancelled: true, error: e && e.message ? e.message : String(e) };
      }
      if (!browser) {
        return { cancelled: true, error: '未找到可用的浏览器，请点击「选择其他浏览器…」手动指定 Chrome / Edge 等 Chromium 内核浏览器。' };
      }
      if (!browser.supported) {
        return { cancelled: true, error: `「${browser.name}」不是 Chromium 内核浏览器，无法自动读取登录信息。请改用 Chrome / Edge，或使用「粘贴 Cookie 添加」。` };
      }
      let authIdx = '0';
      if (id) {
        const p = this.pool.profile(id);
        if (p && p.session && p.session.authUserIndex) authIdx = String(p.session.authUserIndex);
      }
      let startURL = 'https://aistudio.google.com/';
      try { startURL = waa.temporaryChatURL(authIdx); } catch { /* fall back to origin */ }
      const profileDir = path.join(this.dataDir, 'browser-login', crypto.randomUUID ? crypto.randomUUID() : util.uuid());
      const abort = new AbortController();
      this._browserLoginAbort = abort;
      this.logger.info('Login', `使用外部浏览器登录：${browser.name}（${browser.path}）`);
      let result = null;
      try {
        result = await browserLogin.runBrowserLogin({
          browserPath: browser.path,
          browserName: browser.name,
          kind: browser.kind,
          startURL,
          profileDir,
          signal: abort.signal,
          onStatus: (msg) => this.logger.debug('Login', msg),
        });
      } catch (e) {
        return { cancelled: true, error: e && e.message ? e.message : String(e) };
      } finally {
        this._browserLoginAbort = null;
      }
      if (!result || result.cancelled) {
        return { cancelled: true, error: result && result.reason ? result.reason : null };
      }
      const rows = parseCookieRows(result.cookies || []);
      if (!rows.length) return { cancelled: true, error: '未读取到 Google Cookie。' };
      const dedup = mergeCookies(rows, []);
      const authUserIndex = result.authUserIndex || authIdx;
      // Best effort: read the AI Studio page metadata (email / API key / authuser) with the new cookies.
      let email = '';
      let metaAuthUser = null;
      let apiKey = '';
      try {
        const meta = await waa.fetchPageMetadata({ cookies: dedup, authUserIndex }, waa.USER_AGENT, null);
        if (meta) {
          email = meta.email || '';
          metaAuthUser = meta.authUserIndex || null;
          apiKey = meta.apiKey || '';
        }
      } catch (e) {
        this.logger.warn('Login', `读取 AI Studio 页面元数据失败：${e && e.message ? e.message : e}`);
      }
      return this._finishLogin({
        targetId: id,
        cookies: dedup,
        email,
        authUserIndex: metaAuthUser || authUserIndex,
        apiKey,
        source: `外部浏览器 ${browser.name}`,
      });
    };
    this._browserLoginPromise = run().finally(() => { this._browserLoginPromise = null; });
    return this._browserLoginPromise;
  }

  // =====================================================================
  // Shared keys
  // =====================================================================

  _keyDraftToPatch(draft) {
    const d = draft || {};
    const out = {};
    if (d.label !== undefined) out.label = d.label;
    if (d.enabled !== undefined) out.enabled = !!d.enabled;
    if (d.maxRequests !== undefined) out.maxRequests = (d.maxRequests === null || d.maxRequests === '' || d.maxRequests === 0) ? null : Math.max(1, Math.trunc(Number(d.maxRequests) || 0)) || null;
    if (d.requestsPerMinute !== undefined) out.requestsPerMinute = (d.requestsPerMinute === null || d.requestsPerMinute === '' || d.requestsPerMinute === 0) ? null : Math.max(1, Math.trunc(Number(d.requestsPerMinute) || 0)) || null;
    if (d.maxInputTokens !== undefined) out.maxInputTokens = (d.maxInputTokens === null || d.maxInputTokens === '' || d.maxInputTokens === 0) ? null : Math.min(10_000_000, Math.max(1, Math.trunc(Number(d.maxInputTokens) || 0))) || null;
    if (d.expiresAt !== undefined) out.expiresAt = d.expiresAt == null ? null : Number(d.expiresAt);
    if (d.allowedModels !== undefined) out.allowedModels = Array.isArray(d.allowedModels) && d.allowedModels.length ? d.allowedModels : null;
    if (d.allowedAccounts !== undefined) out.allowedAccounts = Array.isArray(d.allowedAccounts) && d.allowedAccounts.length ? d.allowedAccounts : null;
    if (d.allowedTiers !== undefined) out.allowedTiers = Array.isArray(d.allowedTiers) && d.allowedTiers.length ? d.allowedTiers : null;
    if (d.saveCaptures !== undefined) out.saveCaptures = !!d.saveCaptures;
    if (d.dailyRefreshEnabled !== undefined) out.dailyRefreshEnabled = d.dailyRefreshEnabled === true;
    if (d.dailyRefreshMinuteOfDay !== undefined) out.dailyRefreshMinuteOfDay = normalizeMinuteOfDay(d.dailyRefreshMinuteOfDay);
    if (d.dailyRefreshRotateKey !== undefined) out.dailyRefreshRotateKey = d.dailyRefreshRotateKey === true;
    if (d.dailyRefreshLastDate !== undefined) out.dailyRefreshLastDate = (typeof d.dailyRefreshLastDate === 'string' && d.dailyRefreshLastDate.trim()) ? d.dailyRefreshLastDate.trim() : null;
    return out;
  }

  // Mirrors the Android v0.1.10 edit-screen rule: enabling or changing the scheduled time stamps
  // dailyRefreshLastDate with the latest already-due date so the change fires at the next matching
  // time (and does not immediately refresh), while unrelated edits keep the existing stamp.
  _withDailyRefreshSchedule(patch, existing, now = Date.now()) {
    const hasDaily = patch.dailyRefreshEnabled !== undefined || patch.dailyRefreshMinuteOfDay !== undefined || patch.dailyRefreshRotateKey !== undefined;
    if (!hasDaily) return patch;
    const base = existing || { dailyRefreshEnabled: false, dailyRefreshMinuteOfDay: null, dailyRefreshRotateKey: false, dailyRefreshLastDate: null };
    const baseEnabled = base.dailyRefreshEnabled === true;
    const baseMinute = base.dailyRefreshMinuteOfDay != null ? base.dailyRefreshMinuteOfDay : null;
    const enabled = patch.dailyRefreshEnabled !== undefined ? patch.dailyRefreshEnabled === true : baseEnabled;
    let minute = patch.dailyRefreshMinuteOfDay !== undefined ? patch.dailyRefreshMinuteOfDay : baseMinute;
    if (enabled && minute == null) minute = SHARED_KEY_DAILY_REFRESH_DEFAULT_MINUTE;
    const rotate = patch.dailyRefreshRotateKey !== undefined ? patch.dailyRefreshRotateKey === true : base.dailyRefreshRotateKey === true;
    const scheduleChanged = enabled !== baseEnabled || (enabled && minute !== baseMinute);
    const baseLast = base.dailyRefreshLastDate || null;
    patch.dailyRefreshEnabled = enabled;
    patch.dailyRefreshMinuteOfDay = minute;
    patch.dailyRefreshRotateKey = rotate;
    patch.dailyRefreshLastDate = !enabled
      ? baseLast
      : ((scheduleChanged || baseLast == null) ? latestDueDate(minute, now) : baseLast);
    return patch;
  }

  createSharedKey(draft) {
    const patch = this._withDailyRefreshSchedule(this._keyDraftToPatch(draft), null);
    const key = this.sharedKeys.createKey(this.config.localAPIKey, () => Object.assign({ label: '分享 Key', enabled: true }, patch));
    this.logger.info('Keys', `创建分享 Key[${key.label}]`);
    return Object.assign(this.bootstrap(), { createdKey: this.sharedKeyPayload(key) });
  }

  updateSharedKey({ id, draft, patch } = {}) {
    const src = draft !== undefined ? draft : patch;
    if (!this.sharedKeys.key(id)) throw new Error('分享 Key 不存在');
    this.sharedKeys.updateKey(id, (existing) => Object.assign({}, existing, this._withDailyRefreshSchedule(this._keyDraftToPatch(src), existing)));
    return this.bootstrap();
  }

  deleteSharedKey(id) {
    this.sharedKeys.deleteKey(id);
    this.replayStore.cancelCapture(id);
    return this.bootstrap();
  }

  resetSharedKeyUsage(id) { this.sharedKeys.resetUsage(id); return this.bootstrap(); }

  regenerateSharedKeyCode(id) {
    const code = this.sharedKeys.regenerateCode(id, this.config.localAPIKey);
    if (!code) throw new Error('分享 Key 不存在');
    return Object.assign(this.bootstrap(), { newCode: code });
  }

  setSharedKeyEnabled({ id, enabled } = {}) {
    if (!this.sharedKeys.key(id)) throw new Error('分享 Key 不存在');
    this.sharedKeys.updateKey(id, (existing) => Object.assign({}, existing, { enabled: !!enabled }));
    return this.bootstrap();
  }

  // =====================================================================
  // Model aliases
  // =====================================================================

  setModelAlias({ canonical, alias } = {}) {
    const entries = this.server.isRunning ? this.server.modelCatalog.entries : [];
    const existing = modelsMod.cleanedAliases(this.config.modelAliases || {});
    const canon = modelsMod.canonicalUpstreamModel(canonical);
    if (!canon) throw new Error('模型不存在。');
    const raw = String(alias == null ? '' : alias).trim();
    if (!raw) {
      // Empty alias -> restore default.
      delete existing[canon];
      return this._saveAliases(existing);
    }
    const err = modelsMod.validateAlias({ alias: raw, canonical: canon, entries, existingAliases: existing });
    if (err) throw new Error(err);
    existing[canon] = modelsMod.normalizeAlias(raw);
    return this._saveAliases(existing);
  }

  clearModelAlias(canonical) {
    const existing = modelsMod.cleanedAliases(this.config.modelAliases || {});
    const canon = modelsMod.canonicalUpstreamModel(canonical);
    delete existing[canon];
    return this._saveAliases(existing);
  }

  _saveAliases(aliases) {
    this.config.modelAliases = normalizeConfig(Object.assign({}, this.config, { modelAliases: aliases })).modelAliases;
    this._persistConfig();
    return this.bootstrap();
  }

  // =====================================================================
  // Logs / invocations / raw traffic / replay
  // =====================================================================

  exportLogs() { return { text: this.logger.exportText() }; }
  clearLogs() { this.logger.clear(); return this.bootstrap(); }

  getInvocations({ limit } = {}) {
    return { records: this.invocations.list({ limit: Math.max(1, Math.min(2000, Number(limit) || 500)) }), live: this.server.getState().liveInvocations };
  }
  clearInvocations() { this.invocations.clear(); return this.bootstrap(); }

  listRawTraffic() { return { captures: this.rawTraffic.list() }; }
  getRawTraffic(id) { return { capture: this.rawTraffic.get(id) }; }
  getRawTrafficByInvocation(invocationID) {
    const id = String(invocationID || '');
    if (!id) return { capture: null };
    const captures = this.rawTraffic.captures || [];
    for (let i = captures.length - 1; i >= 0; i--) {
      if (captures[i] && captures[i].invocationID === id) return { capture: captures[i] };
    }
    return { capture: null };
  }
  clearRawTraffic() { this.replayStore.cancel(); this.rawTraffic.clear(); return this.bootstrap(); }

  armReplay(captureID) {
    const err = this.replayStore.armEntry(this.rawTraffic.get(captureID));
    return { armed: this.replayStore.armed, error: err };
  }
  cancelReplay() { this.replayStore.cancel(); return { armed: null, error: null }; }

  // =====================================================================
  // Quota
  // =====================================================================

  setQuotaCap({ model, tier, maxRequests, maxTokens } = {}) {
    this.quota.setCap(model, tier, { maxRequests, maxTokens });
    return { quota: this.quotaPayload() };
  }
  restoreQuotaDefault({ model, tier } = {}) {
    this.quota.restoreDefault(model, tier);
    return { quota: this.quotaPayload() };
  }
  restoreAllQuotaDefaults() {
    this.quota.restoreAllDefaults();
    return { quota: this.quotaPayload() };
  }
  exportQuota() { return { text: this.quota.exportJSON(this.knownModels()) }; }
  previewQuotaImport({ text } = {}) {
    try {
      const preview = this.quota.previewImport(text, this.knownModels());
      this._quotaPreview = preview;
      return { ok: true, changes: preview.changes, error: null };
    } catch (e) {
      this._quotaPreview = null;
      return { ok: false, changes: [], error: e && e.message ? e.message : String(e) };
    }
  }
  applyQuotaImport() {
    if (!this._quotaPreview) throw new Error('请先粘贴配额 JSON 并预览变更。');
    this.quota.applyImport(this._quotaPreview);
    this._quotaPreview = null;
    return { quota: this.quotaPayload() };
  }

  // =====================================================================
  // Custom theme backgrounds
  // =====================================================================

  _backgroundsDir() { return path.join(this.dataDir, 'theme-backgrounds'); }

  importThemeBackground({ dataBase64, fileName } = {}) {
    const raw = String(dataBase64 || '').replace(/^data:[^,]*,/, '');
    const buf = Buffer.from(raw, 'base64');
    if (!buf.length) throw new Error('图片内容为空。');
    if (buf.length > MAX_THEME_BACKGROUND_BYTES) throw new Error('背景图片不能超过 30 MB。');
    let ext = path.extname(String(fileName || '')).toLowerCase();
    if (!BACKGROUND_MIME[ext]) {
      // sniff magic bytes
      if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ext = '.png';
      else if (buf[0] === 0xff && buf[1] === 0xd8) ext = '.jpg';
      else if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') ext = '.webp';
      else if (buf.slice(0, 4).toString('ascii') === 'GIF8') ext = '.gif';
      else if (buf.slice(0, 2).toString('ascii') === 'BM') ext = '.bmp';
      else throw new Error('仅支持 PNG / JPEG / WebP / GIF / BMP 图片。');
    }
    fs.mkdirSync(this._backgroundsDir(), { recursive: true });
    const name = `${crypto.randomUUID()}${ext}`;
    fs.writeFileSync(path.join(this._backgroundsDir(), name), buf);
    return { fileName: name };
  }

  getThemeBackground({ fileName } = {}) {
    const base = path.basename(String(fileName || ''));
    if (!base || base === '.' || base === '..') return { dataUrl: null };
    const ext = path.extname(base).toLowerCase();
    if (!BACKGROUND_MIME[ext]) return { dataUrl: null };
    try {
      const buf = fs.readFileSync(path.join(this._backgroundsDir(), base));
      return { dataUrl: `data:${BACKGROUND_MIME[ext]};base64,${buf.toString('base64')}` };
    } catch { return { dataUrl: null }; }
  }

  listThemeBackgrounds() {
    try {
      return { files: fs.readdirSync(this._backgroundsDir()).filter((f) => BACKGROUND_MIME[path.extname(f).toLowerCase()]) };
    } catch { return { files: [] }; }
  }

  _cleanupThemeBackgrounds() {
    try {
      const dir = this._backgroundsDir();
      if (!fs.existsSync(dir)) return;
      const referenced = new Set();
      const t = this.config.customTheme || {};
      for (const mode of ['light', 'dark']) {
        const name = t[mode] && t[mode].backgroundImage;
        if (name) referenced.add(name);
      }
      for (const f of fs.readdirSync(dir)) {
        if (!referenced.has(f)) { try { fs.unlinkSync(path.join(dir, f)); } catch { /* ignore */ } }
      }
    } catch { /* ignore */ }
  }

  deleteThemeBackground({ fileName } = {}) {
    const base = path.basename(String(fileName || ''));
    if (!base || base === '.' || base === '..') return { ok: false };
    try { fs.unlinkSync(path.join(this._backgroundsDir(), base)); return { ok: true }; } catch { return { ok: false }; }
  }

  themeCssPayload() {
    const t = this.config.customTheme || { enabled: false, light: defaultThemeProfile(), dark: defaultThemeProfile() };
    const conv = (p) => ({
      accentHex: themeProfileCssHex(p.accentHex), backgroundHex: themeProfileCssHex(p.backgroundHex),
      surfaceHex: themeProfileCssHex(p.surfaceHex), textHex: themeProfileCssHex(p.textHex),
      secondaryTextHex: themeProfileCssHex(p.secondaryTextHex),
      backgroundImage: p.backgroundImage || '', backgroundImageOpacity: p.backgroundImageOpacity,
    });
    return { enabled: !!t.enabled, light: conv(t.light || {}), dark: conv(t.dark || {}) };
  }
}

module.exports = { GatewayController, MAX_THEME_BACKGROUND_BYTES };
