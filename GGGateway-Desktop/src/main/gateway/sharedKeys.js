'use strict';
// Shared keys (share keys) — port of SharedKeys.swift.

const crypto = require('crypto');
const models = require('./models');
const tiers = require('./tiers');
const { MAX_INPUT_TOKENS } = require('./contextLimit');

const PREFIX = 'JiQi-';
const LEGACY_PREFIX = 'sk-';
const CODE_LENGTH = 32;
const DEFAULT_LABEL = '分享 Key';
const MAX_RPM = 1000000;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function normalizeCode(raw) {
  return String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
}
function validCode(raw) {
  const code = normalizeCode(raw);
  const matched = [PREFIX, LEGACY_PREFIX].find((p) => code.startsWith(p));
  if (!matched) return false;
  if (code.length <= matched.length) return false;
  return /^[\x21-\x7e]+$/.test(code);
}
function generateCode(taken = []) {
  const used = new Set(taken.map(normalizeCode));
  for (let attempt = 0; attempt < 16; attempt++) {
    const bytes = crypto.randomBytes(CODE_LENGTH);
    let chars = '';
    for (let i = 0; i < CODE_LENGTH; i++) chars += ALPHABET[bytes[i] % ALPHABET.length];
    const candidate = PREFIX + chars;
    if (!used.has(candidate)) return candidate;
  }
  return PREFIX + crypto.randomUUID().replace(/-/g, '');
}
function matchCode(keys, candidates) {
  if (!candidates || !candidates.length) return null;
  return keys.find((key) => validCode(key.code) && candidates.some((candidate) => key.code === candidate)) || null;
}
function normalizeLabel(raw) {
  const collapsed = String(raw || '').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  const limited = Array.from(collapsed).slice(0, 80).join('');
  return limited || DEFAULT_LABEL;
}
function normalizeKey(key) {
  const copy = Object.assign({}, key);
  copy.id = copy.id || crypto.randomUUID();
  copy.label = normalizeLabel(copy.label);
  copy.code = normalizeCode(copy.code);
  copy.maxRequests = (copy.maxRequests != null && copy.maxRequests > 0) ? copy.maxRequests : null;
  copy.usedRequests = Math.max(0, copy.usedRequests || 0);
  copy.requestsPerMinute = (copy.requestsPerMinute != null && copy.requestsPerMinute > 0)
    ? Math.min(copy.requestsPerMinute, MAX_RPM) : null;
  const inputLimit = Number(copy.maxInputTokens);
  copy.maxInputTokens = (copy.maxInputTokens != null && Number.isFinite(inputLimit) && inputLimit > 0)
    ? Math.min(Math.trunc(inputLimit), MAX_INPUT_TOKENS) : null;
  copy.enabled = copy.enabled !== false;
  copy.expiresAt = copy.expiresAt != null ? copy.expiresAt : null;
  if (copy.allowedModels != null) {
    const cleaned = Array.from(new Set(copy.allowedModels
      .map((m) => models.canonicalUpstreamModel(m)).filter(Boolean))).sort();
    copy.allowedModels = cleaned;
  } else copy.allowedModels = null;
  if (copy.allowedAccounts != null) copy.allowedAccounts = Array.from(new Set(copy.allowedAccounts)).sort();
  else copy.allowedAccounts = null;
  if (copy.allowedTiers != null) {
    const order = ['free', 'proTrial', 'pro', 'ultraTrial', 'ultra'];
    const valid = new Set();
    for (const raw of copy.allowedTiers) {
      const n = tiers.normalizeTier(raw);
      if (n !== 'unknown') valid.add(n);
    }
    copy.allowedTiers = order.filter((t) => valid.has(t));
  } else copy.allowedTiers = null;
  copy.createdAt = copy.createdAt || Date.now();
  copy.lastUsedAt = copy.lastUsedAt != null ? copy.lastUsedAt : null;
  copy.saveCaptures = copy.saveCaptures !== false;
  return copy;
}

function keyStatus(key, now = Date.now()) {
  if (!key.enabled) return 'disabled';
  if (key.expiresAt != null && now >= key.expiresAt) return 'expired';
  if (key.maxRequests != null && key.usedRequests >= key.maxRequests) return 'exhausted';
  return 'active';
}

function statusLabel(status) {
  return { active: '有效', disabled: '已停用', expired: '已过期', exhausted: '次数用完' }[status] || status;
}

function allowedModelSet(key) {
  if (key.allowedModels == null) return null;
  return new Set(key.allowedModels.map((m) => models.canonicalUpstreamModel(m)).filter(Boolean));
}
function allowsModel(key, model) {
  const allowed = allowedModelSet(key);
  if (!allowed) return true;
  return allowed.has(models.canonicalUpstreamModel(model));
}
function allowsAccount(key, account) {
  if (key.allowedAccounts != null && !key.allowedAccounts.includes(account.id)) return false;
  if (key.allowedTiers != null) {
    const tier = tiers.normalizeTier(account.session ? account.session.accountTier : 'unknown');
    if (tier === 'unknown') return false;
    // Trial accounts match their paid quota bucket (ProTrial → Pro, UltraTrial → Ultra).
    const bucket = tiers.quotaTier(tier);
    const matched = key.allowedTiers.some((raw) => {
      const a = tiers.normalizeTier(raw);
      return a === tier || (a !== 'unknown' && tiers.quotaTier(a) === bucket);
    });
    if (!matched) return false;
  }
  return true;
}

class SharedKeyStore {
  constructor(initialKeys, persist, clock = () => Date.now()) {
    this.keys = (initialKeys || []).map(normalizeKey);
    this.persist = persist || (() => {});
    this.clock = clock;
    this.rateWindows = new Map();
    this.reservedCounts = new Map();
    this.rateWindowSeconds = 60_000;
    this.monotonic = () => Number(process.hrtime.bigint() / 1000n) / 1000;
  }

  list() { return this.keys.map((k) => Object.assign({}, k)); }
  key(id) { return this.keys.find((k) => k.id === id) || null; }
  matchCode(candidates) { return matchCode(this.keys, candidates); }
  hasAnyValidKey() { return this.keys.some((k) => validCode(k.code)); }

  _save() { this.persist(this.keys.map((k) => Object.assign({}, k))); }

  createKey(masterAPIKey, configure) {
    const taken = this.keys.map((k) => k.code).concat([masterAPIKey || '']);
    const code = generateCode(taken);
    let key = normalizeKey(Object.assign({ id: crypto.randomUUID(), code }, configure(code)));
    key.code = code;
    // keep code after normalization
    this.keys.push(key);
    this._save();
    return Object.assign({}, key);
  }

  updateKey(id, change) {
    this.keys = this.keys.map((existing) => {
      if (existing.id !== id) return existing;
      const updated = normalizeKey(Object.assign({}, existing, change(existing)));
      updated.id = existing.id;
      updated.code = existing.code;
      updated.usedRequests = existing.usedRequests;
      updated.createdAt = existing.createdAt;
      updated.lastUsedAt = existing.lastUsedAt;
      return updated;
    });
    this._save();
  }

  deleteKey(id) {
    this.keys = this.keys.filter((k) => k.id !== id);
    this.rateWindows.delete(id);
    this.reservedCounts.delete(id);
    this._save();
  }

  resetUsage(id) {
    this.keys = this.keys.map((k) => (k.id === id ? Object.assign({}, k, { usedRequests: 0 }) : k));
    this._save();
  }

  regenerateCode(id, masterAPIKey) {
    if (!this.keys.some((k) => k.id === id)) return null;
    const taken = this.keys.filter((k) => k.id !== id).map((k) => k.code).concat([masterAPIKey || '']);
    const code = generateCode(taken);
    this.keys = this.keys.map((k) => (k.id === id ? Object.assign({}, k, { code }) : k));
    this._save();
    return code;
  }

  clearAll() {
    this.keys = [];
    this.rateWindows.clear();
    this.reservedCounts.clear();
    this._save();
  }

  _requireUsable(id) {
    const key = this.keys.find((k) => k.id === id);
    if (!key) return { error: { failure: 'notFound', statusCode: 403, message: '分享 Key 不存在或已删除。' } };
    const status = keyStatus(key, this.clock());
    if (status === 'disabled') return { error: { failure: 'disabled', statusCode: 403, message: '分享 Key 已停用。' } };
    if (status === 'expired') return { error: { failure: 'expired', statusCode: 403, message: '分享 Key 已过期。' } };
    if (status === 'exhausted') return { error: { failure: 'exhausted', statusCode: 403, message: '分享 Key 使用次数已用完。' } };
    return { key };
  }

  requireUsable(id) {
    const r = this._requireUsable(id);
    if (r.error) { const e = new Error(r.error.message); Object.assign(e, r.error); throw e; }
    return r.key;
  }

  // Returns null when allowed, or retry-after seconds when rate limited.
  consumeRate(id) {
    const r = this._requireUsable(id);
    if (r.error) { const e = new Error(r.error.message); Object.assign(e, r.error); throw e; }
    const key = r.key;
    const limit = key.requestsPerMinute;
    if (limit == null) return null;
    const now = this.monotonic();
    let window = this.rateWindows.get(id) || [];
    window = window.filter((t) => now - t < this.rateWindowSeconds);
    if (window.length >= limit) {
      this.rateWindows.set(id, window);
      const earliest = window.length ? window[0] : now;
      const waitSeconds = Math.max(1, earliest + this.rateWindowSeconds - now);
      return Math.min(60, Math.max(1, Math.ceil(waitSeconds)));
    }
    window.push(now);
    this.rateWindows.set(id, window);
    return null;
  }

  reserve(id) {
    const r = this._requireUsable(id);
    if (r.error) { const e = new Error(r.error.message); Object.assign(e, r.error); throw e; }
    const key = r.key;
    const active = this.reservedCounts.get(id) || 0;
    if (key.maxRequests != null) {
      if (key.usedRequests >= key.maxRequests || active >= (key.maxRequests - key.usedRequests)) {
        const e = new Error('分享 Key 使用次数已用完。');
        Object.assign(e, { failure: 'exhausted', statusCode: 403 });
        throw e;
      }
    }
    this.reservedCounts.set(id, active + 1);
    return { keyID: id };
  }

  settle(reservation, success) {
    const active = this.reservedCounts.get(reservation.keyID) || 0;
    if (active <= 1) this.reservedCounts.delete(reservation.keyID);
    else this.reservedCounts.set(reservation.keyID, active - 1);
    if (!success) return;
    const now = this.clock();
    this.keys = this.keys.map((k) => {
      if (k.id !== reservation.keyID) return k;
      const copy = Object.assign({}, k);
      copy.usedRequests = k.usedRequests >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : k.usedRequests + 1;
      copy.lastUsedAt = now;
      return copy;
    });
    this._save();
  }
}

module.exports = {
  SharedKeyStore, validCode, normalizeCode, normalizeLabel, normalizeKey, keyStatus, statusLabel,
  allowedModelSet, allowsModel, allowsAccount, generateCode, PREFIX, DEFAULT_LABEL,
};
