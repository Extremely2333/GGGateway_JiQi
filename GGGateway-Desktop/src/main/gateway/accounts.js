'use strict';
// Account pool, cookie handling and scheduling — port of the model/scheduling parts
// of AppModels.swift (StoredSession, AccountProfile) and WebViewSignerPool.

const crypto = require('crypto');
const util = require('../util');
const tiers = require('./tiers');
const modelsMod = require('./models');

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

// ---------------- Cookie helpers ----------------

function cookieUsable(c, nowMs = Date.now()) {
  if (!c) return false;
  if (!String(c.name || '').trim() || !String(c.value || '').trim()) return false;
  if (c.expiresAt != null && Number.isFinite(c.expiresAt) && c.expiresAt * 1000 <= nowMs) return false;
  return true;
}

function normalizeCookiePath(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '/';
  return trimmed.startsWith('/') ? trimmed : '/' + trimmed;
}

function normalizedCookieDomain(raw) {
  let d = String(raw || '').trim().toLowerCase();
  while (d.startsWith('.')) d = d.slice(1);
  while (d.endsWith('.')) d = d.slice(0, -1);
  return d;
}

function cookieKey(c) {
  return `${normalizedCookieDomain(c.domain)}|${normalizeCookiePath(c.path)}|${c.name}`;
}

function isGoogleCookieDomain(domain) {
  const d = normalizedCookieDomain(domain);
  if (!d) return false;
  return d === 'google.com' || d.endsWith('.google.com')
    || d === 'gstatic.com' || d.endsWith('.gstatic.com')
    || d === 'googleusercontent.com' || d.endsWith('.googleusercontent.com');
}

const SAPISID_COOKIE_NAMES = new Set(['SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID']);

function pathMatches(cookiePath, requestPath) {
  if (cookiePath === requestPath) return true;
  if (cookiePath.endsWith('/')) return requestPath.startsWith(cookiePath);
  return requestPath.startsWith(cookiePath + '/');
}

function effectiveCookies(session, targetHost = 'alkalimakersuite-pa.clients6.google.com', targetPath = '/', nowMs = Date.now()) {
  const host = String(targetHost || '').toLowerCase();
  const requestPath = normalizeCookiePath(targetPath);
  const cookies = (session && Array.isArray(session.cookies)) ? session.cookies : [];
  const matching = cookies.filter((c) => {
    if (!cookieUsable(c, nowMs)) return false;
    const dom = String(c.domain || '').trim().toLowerCase();
    if (!dom) return false;
    const base = dom.startsWith('.') ? dom.slice(1) : dom;
    if (!(host === base || host.endsWith('.' + base))) return false;
    return pathMatches(normalizeCookiePath(c.path), requestPath);
  });
  const sorted = matching.slice().sort((a, b) => {
    const pa = normalizeCookiePath(a.path).length;
    const pb = normalizeCookiePath(b.path).length;
    if (pa !== pb) return pb - pa;
    const da = String(a.domain || '').trim().toLowerCase().replace(/^\./, '');
    const db = String(b.domain || '').trim().toLowerCase().replace(/^\./, '');
    if (da.length !== db.length) return db.length - da.length;
    const ea = (a.expiresAt != null && a.expiresAt > 0) ? a.expiresAt : -Infinity;
    const eb = (b.expiresAt != null && b.expiresAt > 0) ? b.expiresAt : -Infinity;
    return eb - ea;
  });
  const seen = new Set();
  const result = [];
  for (const c of sorted) {
    if (!seen.has(c.name)) { seen.add(c.name); result.push(c); }
  }
  return result;
}

function sapisidValues(cookies) {
  const find = (name) => {
    const c = cookies.find((x) => x.name === name);
    return c ? c.value : undefined;
  };
  const base = find('SAPISID') || find('__Secure-1PAPISID') || find('__Secure-3PAPISID');
  if (!base) return null;
  const firstParty = find('__Secure-1PAPISID');
  const thirdParty = find('__Secure-3PAPISID');
  return { sapisid: base, sapisid1p: firstParty || base, sapisid3p: thirdParty || base };
}

function sessionHasSAPISID(session) {
  const values = sapisidValues(effectiveCookies(session, 'alkalimakersuite-pa.clients6.google.com', '/'));
  return !!values;
}

function computeSAPISIDAuthorization(values) {
  const ts = Math.floor(Date.now() / 1000);
  const hash = (val) => util.sha1Hex(`${ts} ${val} https://aistudio.google.com`);
  return [
    `SAPISIDHASH ${ts}_${hash(values.sapisid)}`,
    `SAPISID1PHASH ${ts}_${hash(values.sapisid1p)}`,
    `SAPISID3PHASH ${ts}_${hash(values.sapisid3p)}`,
  ].join(' ');
}

function emptySession() {
  return {
    cookies: [], apiKey: '', authUserIndex: '0', email: '', templateHeaders: {}, accountTier: 'unknown', updatedAt: null,
  };
}

function normalizeSession(raw) {
  const s = Object.assign(emptySession(), isObj(raw) ? raw : {});
  s.cookies = Array.isArray(s.cookies) ? s.cookies.map((c) => ({
    name: String(c.name || ''), value: String(c.value || ''),
    domain: String(c.domain || '.google.com'), path: String(c.path || '/'),
    expiresAt: (typeof c.expiresAt === 'number' && Number.isFinite(c.expiresAt)) ? c.expiresAt : null,
    isSecure: c.isSecure !== false, isHTTPOnly: c.isHTTPOnly === true,
  })) : [];
  s.apiKey = typeof s.apiKey === 'string' ? s.apiKey : '';
  s.authUserIndex = s.authUserIndex != null ? String(s.authUserIndex) : '0';
  s.email = typeof s.email === 'string' ? s.email : '';
  s.templateHeaders = isObj(s.templateHeaders) ? s.templateHeaders : {};
  s.accountTier = tiers.normalizeTier(s.accountTier);
  s.updatedAt = s.updatedAt != null ? s.updatedAt : null;
  return s;
}

function mergeCookies(incoming, existing, now = Date.now()) {
  const byKey = new Map();
  const order = [];
  const seenInOrder = new Set();
  const expiryOf = (record) => (record && record.expiresAt != null && Number.isFinite(record.expiresAt) ? record.expiresAt : -Infinity);
  // Existing duplicates: prefer a usable record over an unusable one, then the later expiry.
  for (const record of existing || []) {
    if (!record) continue;
    const k = cookieKey(record);
    if (byKey.has(k)) {
      const prev = byKey.get(k);
      const prevUsable = cookieUsable(prev, now);
      const curUsable = cookieUsable(record, now);
      if (curUsable && (!prevUsable || expiryOf(record) >= expiryOf(prev))) byKey.set(k, record);
    } else {
      if (!seenInOrder.has(k)) { seenInOrder.add(k); order.push(k); }
      byKey.set(k, record);
    }
  }
  for (const record of incoming || []) {
    if (!record) continue;
    const k = cookieKey(record);
    if (cookieUsable(record, now)) {
      if (!seenInOrder.has(k)) { seenInOrder.add(k); order.push(k); }
      byKey.set(k, record);
    } else {
      byKey.delete(k);
      if (seenInOrder.delete(k)) {
        const idx = order.indexOf(k);
        if (idx >= 0) order.splice(idx, 1);
      }
    }
  }
  return order.map((k) => byKey.get(k)).filter(Boolean);
}

// Merge a response's Set-Cookie batch into the session without letting a destructive
// SAPISID deletion wipe an otherwise valid login (v0.2.3 fix, AppModels.swift mergingResponseCookies).
function mergeResponseCookies(existing, incoming, now = Date.now()) {
  const google = (incoming || []).filter((c) => c && isGoogleCookieDomain(c.domain));
  if (!google.length) return null;
  const merged = mergeCookies(google, existing, now);
  const hadSapisid = sessionHasSAPISID({ cookies: existing || [] });
  const hasMergedSapisid = sessionHasSAPISID({ cookies: merged });
  if (!hadSapisid || hasMergedSapisid) return { merged, applied: google };
  const nonDestructive = google.filter((c) => !(SAPISID_COOKIE_NAMES.has(c.name) && !cookieUsable(c, now)));
  if (!nonDestructive.length) return null;
  const safeMerged = mergeCookies(nonDestructive, existing, now);
  if (!sessionHasSAPISID({ cookies: safeMerged })) return null;
  return { merged: safeMerged, applied: nonDestructive };
}

// Guard against replacing an authenticated cookie snapshot with a partial/cold one lacking SAPISID.
function acceptingSyncedCookies(existing, records, now = Date.now()) {
  if (!records || !records.length) return null;
  if (sessionHasSAPISID({ cookies: existing || [] }) && !sessionHasSAPISID({ cookies: records })) return null;
  return records;
}

// v0.1.4: merge cookies read back from the signer window's partition into the account snapshot.
// The partition only ever contains the cookies we wrote into it plus whatever Google rotated there,
// so it is a *subset* of the real session: cookies for upstream hosts such as
// alkalimakersuite-pa.clients6.google.com are never present in the window. Replacing the snapshot
// wholesale therefore drops them, which desynchronises the Cookie header from the session the WAA
// proof was minted against (intermittent upstream 403 "caller does not have permission") and
// discards rotated __Secure-1PSIDTS values (frequent re-login). Merge by name+domain+path instead:
// refresh rotated values, never delete anything that is still valid.
function mergeSyncedCookies(existing, records, now = Date.now()) {
  const incoming = (records || []).filter((c) => c && String(c.name || '').trim() && String(c.value || '').trim());
  if (!incoming.length) return null;
  const key = (c) => `${String(c.name).trim()}|${normalizedCookieDomain(c.domain)}|${normalizeCookiePath(c.path)}`;
  const byKey = new Map();
  for (const c of existing || []) {
    if (!c || !String(c.name || '').trim()) continue;
    byKey.set(key(c), c);
  }
  let changed = false;
  for (const c of incoming) {
    const k = key(c);
    const prev = byKey.get(k);
    if (!prev) { byKey.set(k, c); changed = true; continue; }
    if (prev.value !== c.value || (prev.expiresAt || null) !== (c.expiresAt || null)) {
      byKey.set(k, Object.assign({}, prev, {
        value: c.value,
        expiresAt: c.expiresAt != null ? c.expiresAt : prev.expiresAt,
        isSecure: c.isSecure !== false,
        isHTTPOnly: !!c.isHTTPOnly,
      }));
      changed = true;
    }
  }
  if (!changed) return null;
  const merged = Array.from(byKey.values());
  // Never accept a merge that would leave the account without a usable SAPISID.
  if (sessionHasSAPISID({ cookies: existing || [] }) && !sessionHasSAPISID({ cookies: merged })) return null;
  return merged;
}

// ---------------- Cookie import (CookieImport.swift) ----------------

function parseCookieHeader(raw) {
  let text = String(raw || '').trim();
  if (text.toLowerCase().startsWith('cookie:')) text = text.slice('cookie:'.length).trim();
  const out = [];
  for (const segment of text.split(';')) {
    const trimmed = segment.trim();
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!name) continue;
    out.push({ name, value, domain: '.google.com', path: '/', expiresAt: null, isSecure: true, isHTTPOnly: false });
  }
  return out;
}

function parseCookieRows(rows) {
  const out = [];
  for (const item of rows || []) {
    if (!isObj(item)) continue;
    const name = String(item.name || '').trim();
    const rawValue = typeof item.value === 'string' ? item.value : (typeof item.content === 'string' ? item.content : null);
    if (!name || rawValue === null) continue;
    const domain = String(item.domain || '').trim() || '.google.com';
    const path = String(item.path || '').trim() || '/';
    const expiryRaw = item.expirationDate !== undefined ? item.expirationDate
      : (item.expires !== undefined ? item.expires : item.expiresAt);
    let expiresAt = typeof expiryRaw === 'number' && Number.isFinite(expiryRaw) ? expiryRaw : null;
    if (expiresAt === -1) expiresAt = null;
    out.push({
      name, value: rawValue, domain, path, expiresAt,
      isSecure: typeof item.secure === 'boolean' ? item.secure : (typeof item.isSecure === 'boolean' ? item.isSecure : true),
      isHTTPOnly: typeof item.httpOnly === 'boolean' ? item.httpOnly : (typeof item.isHTTPOnly === 'boolean' ? item.isHTTPOnly : false),
    });
  }
  return out;
}

function parseCookieInput(input) {
  const text = String(input || '').trim();
  if (!text) throw new Error('请输入 Cookie 字符串或 JSON。');
  let cookies = null;
  let json = null;
  try { json = JSON.parse(text); } catch { json = undefined; }
  if (json !== undefined) {
    if (Array.isArray(json)) cookies = parseCookieRows(json);
    else if (isObj(json)) {
      if (Array.isArray(json.cookies)) cookies = parseCookieRows(json.cookies);
      else if (typeof json.cookie === 'string' || typeof json.cookies === 'string') cookies = parseCookieHeader(json.cookie || json.cookies);
      else {
        cookies = Object.entries(json).filter(([k, v]) => k.trim() && typeof v === 'string')
          .map(([k, v]) => ({ name: k.trim(), value: v, domain: '.google.com', path: '/', expiresAt: null, isSecure: true, isHTTPOnly: false }));
      }
    } else cookies = [];
  } else {
    cookies = parseCookieHeader(text);
  }
  const now = Date.now();
  const usable = (cookies || []).filter((c) => cookieUsable(c, now));
  if (!usable.length) throw new Error('未能从输入内容中解析出有效的 Cookie。');
  const test = { cookies: usable };
  if (!sessionHasSAPISID(test)) throw new Error('未检测到有效的 Google 登录 Cookie，请重新导出。');
  return usable;
}

function maskEmail(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  return Array.from(trimmed).map((ch) => (ch === '@' || ch === '.' ? ch : '*')).join('');
}

// ---------------- Account pool ----------------

function tierFromHeader(value) { return tiers.tierFromHeader(value); }
function tierHeaderValue(tier) { return tiers.tierHeaderValue(tier); }
function mergingHeaderTier(current, headerTier) { return tiers.mergingHeaderTier(current, headerTier); }

class AccountPool {
  constructor({ accounts, persist, onChange }) {
    this.accounts = (accounts || []).map(normalizeProfile);
    this.persist = persist || (() => {});
    this.onChange = onChange || (() => {});
    this.regionPauseMessage = null;
    this.roundRobinCursor = 0;
    this.editingCredentials = new Set();
    this.onRegionPauseTriggered = null;
  }

  _save() { this.persist(this.accounts.map((a) => ({ ...a }))); this.onChange(); }

  list() { return this.accounts; }
  profile(id) { return this.accounts.find((a) => a.id === id) || null; }
  hasAnyLoggedInAccount() { return this.accounts.some((a) => a.isEnabled && a.session && sessionHasSAPISID(a.session)); }

  addAccount(label, session) {
    const profile = normalizeProfile({
      id: util.uuid(), label: String(label || '').trim() || '账号',
      isEnabled: true, session: normalizeSession(session), modelCatalogRevision: util.uuid(),
      cooldowns: {}, lastUsedAt: null, successCount: 0, failureCount: 0,
    });
    this.accounts.push(profile);
    this._save();
    return profile;
  }

  addAccountWithCookies(label, rawInput, authUserIndex) {
    const cookies = parseCookieInput(rawInput);
    const session = normalizeSession({ cookies });
    if (authUserIndex != null) session.authUserIndex = String(authUserIndex);
    return this.addAccount(label, session);
  }

  deleteAccount(id) {
    this.accounts = this.accounts.filter((a) => a.id !== id);
    this._save();
  }

  renameAccount(id, label) {
    const p = this.profile(id);
    if (!p) return;
    p.label = String(label || '').trim() || p.label;
    this._save();
  }

  setAccountEnabled(id, enabled) {
    const p = this.profile(id);
    if (!p) return;
    p.isEnabled = !!enabled;
    this._save();
  }

  moveAccountToTop(id) {
    const idx = this.accounts.findIndex((a) => a.id === id);
    if (idx <= 0) return;
    const [item] = this.accounts.splice(idx, 1);
    this.accounts.unshift(item);
    this._save();
  }

  moveAccounts(fromIndices, toIndex) {
    const valid = fromIndices.filter((i) => i >= 0 && i < this.accounts.length).sort((a, b) => a - b);
    if (!valid.length || toIndex < 0 || toIndex > this.accounts.length) return false;
    const moved = valid.map((i) => this.accounts[i]);
    const remaining = this.accounts.filter((_, i) => !valid.includes(i));
    const beforeCount = valid.filter((i) => i < toIndex).length;
    const insertAt = Math.max(0, Math.min(remaining.length, toIndex - beforeCount));
    remaining.splice(insertAt, 0, ...moved);
    this.accounts = remaining;
    this._save();
    return true;
  }

  importManualCookies(id, rawInput, authUserIndex) {
    const p = this.profile(id);
    if (!p) throw new Error('账号不存在');
    const cookies = parseCookieInput(rawInput);
    p.session.cookies = mergeCookies(cookies, p.session.cookies);
    if (authUserIndex != null) p.session.authUserIndex = String(authUserIndex);
    p.session.updatedAt = Date.now();
    p.modelCatalogRevision = util.uuid();
    p.loginRequired = null;
    p.verificationRequiredMessage = null;
    p.cooldowns = {};
    this._save();
    return p;
  }

  applyLoginCookies(id, cookies, authUserIndex, email) {
    const p = this.profile(id);
    if (!p) return null;
    const merged = mergeCookies(cookies, p.session.cookies);
    const fresh = normalizeSession({});
    fresh.cookies = merged;
    fresh.authUserIndex = authUserIndex != null ? String(authUserIndex) : p.session.authUserIndex;
    fresh.email = email || p.session.email || '';
    fresh.updatedAt = Date.now();
    p.session = fresh;
    p.modelCatalogRevision = util.uuid();
    p.loginRequired = null;
    p.cooldowns = {};
    this._save();
    return p;
  }

  updateSession(id, patch) {
    const p = this.profile(id);
    if (!p) return;
    const prev = p.session;
    const next = normalizeSession(Object.assign({}, prev, patch));
    next.updatedAt = Date.now();
    p.session = next;
    this._save();
    return p;
  }

  updateTier(id, tier) {
    const p = this.profile(id);
    if (!p) return;
    const next = tiers.normalizeTier(tier);
    if (!next || next === 'unknown') return;
    if (p.session.accountTier === next) return;
    p.session.accountTier = next;
    p.session.updatedAt = Date.now();
    // Tier changes affect model catalog availability
    this._save();
  }

  // Response header x-google-ai-studio-user-tier only distinguishes paid buckets; keep ProTrial / UltraTrial labels.
  mergeHeaderTier(id, revision, headerTier) {
    const p = this.profile(id);
    if (!p || !p.isEnabled || this.editingCredentials.has(id)) return;
    if (revision && p.modelCatalogRevision && p.modelCatalogRevision !== revision) return;
    const next = tiers.mergingHeaderTier(p.session.accountTier || 'unknown', headerTier);
    if (!next || next === 'unknown' || next === p.session.accountTier) return;
    p.session.accountTier = next;
    p.session.updatedAt = Date.now();
    this._save();
  }

  clearSession(id) {
    const p = this.profile(id);
    if (!p) return;
    p.session = normalizeSession({});
    p.modelCatalogRevision = util.uuid();
    p.loginRequired = null;
    p.cooldowns = {};
    this._save();
  }

  clearCooldowns(id) {
    const p = this.profile(id);
    if (!p) return;
    p.cooldowns = {};
    p.cooldownClearedAt = Date.now();
    this._save();
  }

  clearAllCooldowns() {
    for (const p of this.accounts) { p.cooldowns = {}; p.cooldownClearedAt = Date.now(); }
    this._save();
  }

  markLoginRequired(id, revision) {
    const p = this.profile(id);
    if (!p) return;
    if (revision && p.modelCatalogRevision && p.modelCatalogRevision !== revision) return;
    p.loginRequired = true;
    this._save();
  }

  clearLoginRequired(id) {
    const p = this.profile(id);
    if (!p) return;
    p.loginRequired = null;
    this._save();
  }

  markVerificationRequired(id, revision, message) {
    const p = this.profile(id);
    if (!p) return;
    if (revision && p.modelCatalogRevision && p.modelCatalogRevision !== revision) return;
    p.verificationRequiredMessage = message || '账号需要验证后才能继续使用。';
    this._save();
  }

  clearVerificationRequired(id) {
    const p = this.profile(id);
    if (!p) return;
    p.verificationRequiredMessage = null;
    this._save();
  }

  pauseUpstreamForRegion(message) {
    if (this.regionPauseMessage) return;
    this.regionPauseMessage = message || '当前地区不受支持。';
    if (this.onRegionPauseTriggered) this.onRegionPauseTriggered(this.regionPauseMessage);
    this._save();
  }

  resumeUpstreamAfterRegionPause() {
    if (!this.regionPauseMessage) return;
    this.regionPauseMessage = null;
    for (const p of this.accounts) { p.cooldowns = {}; p.cooldownClearedAt = Date.now(); }
    this._save();
  }

  pruneExpiredCooldowns(now = Date.now()) {
    let changed = false;
    for (const p of this.accounts) {
      for (const key of Object.keys(p.cooldowns || {})) {
        const entry = p.cooldowns[key];
        if (!entry || entry.until <= now) { delete p.cooldowns[key]; changed = true; }
      }
    }
    if (changed) this._save();
  }

  markCooldown(id, revision, scopeKey, until, reason) {
    const p = this.profile(id);
    if (!p) return;
    if (revision && p.modelCatalogRevision && p.modelCatalogRevision !== revision) return;
    const existing = p.cooldowns[scopeKey];
    if (existing && existing.until >= until) return;
    p.cooldowns[scopeKey] = { until, reason };
    this._save();
  }

  recordOutcome(id, revision, success) {
    const p = this.profile(id);
    if (!p) return;
    if (revision && p.modelCatalogRevision && p.modelCatalogRevision !== revision) return;
    p.lastUsedAt = Date.now();
    if (success) p.successCount += 1; else p.failureCount += 1;
    this._save();
  }

  primaryActiveTier() {
    const tiersInUse = this.accounts.filter((a) => a.isEnabled && sessionHasSAPISID(a.session)).map((a) => a.session.accountTier);
    if (tiersInUse.includes('ultra')) return 'ultra';
    if (tiersInUse.includes('ultraTrial')) return 'ultraTrial';
    if (tiersInUse.includes('pro')) return 'pro';
    if (tiersInUse.includes('proTrial')) return 'proTrial';
    if (tiersInUse.includes('free')) return 'free';
    return 'unknown';
  }

  enabledHealthyCount(now = Date.now()) {
    return this.accounts.filter((a) => a.isEnabled && sessionHasSAPISID(a.session)
      && !a.verificationRequiredMessage && !activeCooldown(a, '', now)).length;
  }

  // Returns {status:'ready', accounts:[...]} or
  // {status:'noLoggedInAccounts'|'noAuthorizedAccount'|'tierNotSatisfied'|'allRequireVerification'|'allInCooldown', ...}
  // Accepts either a model spec (preferred: carries minimumTier / requiresPaidPlan / accountPolicies)
  // or the legacy (upstreamModel, catalogAccountIDs, accountFilter, routingStrategy, onSkip) arguments.
  selectCandidates(specOrModel, optsOrCatalogIDs = {}, accountFilterLegacy = null, routingLegacy = 'fill-first', onSkipLegacy = null) {
    let spec;
    let catalogAccountIDs;
    let accountFilter;
    let routingStrategy;
    let onSkip;
    if (typeof specOrModel === 'string') {
      spec = { upstreamModel: specOrModel, minimumTier: null, requiresPaidPlan: false, accountPolicies: {} };
      catalogAccountIDs = optsOrCatalogIDs instanceof Set ? optsOrCatalogIDs : null;
      accountFilter = accountFilterLegacy;
      routingStrategy = routingLegacy;
      onSkip = onSkipLegacy;
    } else {
      spec = specOrModel || {};
      const opts = optsOrCatalogIDs && typeof optsOrCatalogIDs === 'object' ? optsOrCatalogIDs : {};
      catalogAccountIDs = opts.catalogAccountIDs != null ? opts.catalogAccountIDs : (spec.catalogAccountIDs || null);
      accountFilter = opts.accountFilter || null;
      routingStrategy = opts.routingStrategy || 'fill-first';
      onSkip = opts.onSkip || null;
    }
    const upstreamModel = spec.upstreamModel;
    const now = Date.now();
    const enabledLoggedIn = [];
    for (const account of this.accounts) {
      // v0.2.4: disabled and never-logged-in accounts are excluded silently (no skip events).
      if (!account.isEnabled) continue;
      if (!sessionHasSAPISID(account.session) && account.loginRequired !== true) continue;
      let reason = '';
      if (accountFilter && !accountFilter(account)) reason = '分享 Key 未授权使用该账号';
      else if (!sessionHasSAPISID(account.session)) reason = '需重新登录';
      else if (this.editingCredentials.has(account.id)) reason = '正在更新登录';
      else { enabledLoggedIn.push(account); continue; }
      if (onSkip) onSkip(account.label, reason);
    }
    if (!enabledLoggedIn.length) {
      if (accountFilter) {
        const anyUnfiltered = this.accounts.some((a) => a.isEnabled && sessionHasSAPISID(a.session)
          && !this.editingCredentials.has(a.id) && !accountFilter(a));
        if (anyUnfiltered) return { status: 'noAuthorizedAccount' };
      }
      return { status: 'noLoggedInAccounts' };
    }
    const tierEligible = enabledLoggedIn.filter((account) => {
      const policy = modelsMod.policyForSpec(spec, account.id);
      if (modelsMod.policyAllows(policy, account.session ? account.session.accountTier : 'unknown')) return true;
      if (onSkip) onSkip(account.label, modelsMod.policyRequiredLabel(policy) || '账号等级不满足要求');
      return false;
    });
    if (!tierEligible.length) {
      const rejectedPolicies = enabledLoggedIn.map((a) => modelsMod.policyForSpec(spec, a.id));
      const requiredTier = spec.minimumTier
        || (rejectedPolicies.map((p) => p.minimumTier).find(Boolean))
        || 'pro';
      const requiresPaidPlan = !!spec.requiresPaidPlan || rejectedPolicies.some((p) => p.requiresPaidPlan);
      return { status: 'tierNotSatisfied', requiredTier, requiresPaidPlan };
    }
    const verified = tierEligible.filter((account) => {
      if (!account.verificationRequiredMessage) return true;
      if (onSkip) onSkip(account.label, '需要验证');
      return false;
    });
    if (!verified.length) {
      return { status: 'allRequireVerification', message: tierEligible[0].verificationRequiredMessage };
    }
    const healthy = verified.filter((account) => {
      const cd = activeCooldown(account, upstreamModel, now);
      if (!cd) return true;
      if (onSkip) onSkip(account.label, `${upstreamModel} 冷却至 ${new Date(cd.until).toLocaleString()}`);
      return false;
    });
    if (!healthy.length) {
      const earliest = Math.min(...verified.map((a) => {
        const cd = activeCooldown(a, upstreamModel, now);
        return cd ? cd.until : now + 30000;
      }), now + 30000);
      return { status: 'allInCooldown', retryAfterSeconds: Math.max(1, Math.ceil((earliest - now) / 1000)) };
    }
    const listed = catalogAccountIDs ? healthy.filter((a) => catalogAccountIDs.has(a.id)) : [];
    const basePool = listed.length ? listed : healthy;
    const listedIDs = new Set(listed.map((a) => a.id));
    const fallback = listed.length && listed.length < healthy.length ? healthy.filter((a) => !listedIDs.has(a.id)) : [];
    if (routingStrategy === 'round-robin' && basePool.length > 1) {
      const start = this.roundRobinCursor % basePool.length;
      this.roundRobinCursor = (start + 1) % basePool.length;
      const rotated = basePool.slice(start).concat(basePool.slice(0, start));
      return { status: 'ready', accounts: rotated.concat(fallback) };
    }
    return { status: 'ready', accounts: basePool.concat(fallback) };
  }
}

function activeCooldown(account, upstreamModel, now = Date.now()) {
  const cooldowns = account.cooldowns || {};
  const global = cooldowns['*'];
  if (global && global.until > now) return global;
  if (upstreamModel && cooldowns[upstreamModel] && cooldowns[upstreamModel].until > now) return cooldowns[upstreamModel];
  return null;
}

function supportsTierPriority(account, upstreamModel) {
  const tier = account.session.accountTier;
  if (tier === 'unknown') return true;
  if (upstreamModel === 'gemini-4-neon' || upstreamModel === 'gemini-3.1-pro-preview') return tier === 'pro' || tier === 'ultra';
  if (upstreamModel === 'gemini-4-carbon') return tier === 'ultra';
  return true;
}

function normalizeProfile(raw, mintId) {
  const p = Object.assign({}, raw);
  p.id = p.id || mintId || util.uuid();
  p.label = String(p.label || '账号').trim() || '账号';
  p.isEnabled = p.isEnabled !== false;
  p.session = normalizeSession(p.session);
  p.modelCatalogRevision = p.modelCatalogRevision || util.uuid();
  p.cooldowns = isObj(p.cooldowns) ? p.cooldowns : {};
  p.cooldownClearedAt = p.cooldownClearedAt != null ? p.cooldownClearedAt : null;
  p.lastUsedAt = p.lastUsedAt != null ? p.lastUsedAt : null;
  p.successCount = p.successCount || 0;
  p.failureCount = p.failureCount || 0;
  p.verificationRequiredMessage = p.verificationRequiredMessage || null;
  p.loginRequired = p.loginRequired != null ? p.loginRequired : null;
  return p;
}

module.exports = {
  AccountPool,
  effectiveCookies, sapisidValues, sessionHasSAPISID, computeSAPISIDAuthorization,
  emptySession, normalizeSession, mergeCookies, mergeResponseCookies, acceptingSyncedCookies, mergeSyncedCookies, cookieUsable,
  cookieKey, normalizedCookieDomain, isGoogleCookieDomain,
  parseCookieInput, parseCookieHeader, parseCookieRows, maskEmail,
  tierFromHeader, tierHeaderValue, mergingHeaderTier, activeCooldown, supportsTierPriority, normalizeProfile,
};
