'use strict';
// Daily quota tracking & caps (ModelQuotaStore.swift equivalent).
// Tracks calls / tokens per account per model within a Pacific-time day (America/Los_Angeles),
// and supports built-in / imported / overridden caps plus JSON import-export.

const fs = require('fs');
const models = require('../gateway/models');
const tiers = require('../gateway/tiers');

const TIER_ORDER = ['free', 'pro', 'ultra'];

const BUILT_IN_CAPS = {
  'gemini-4-neon': { free: [0, 0], pro: [50, 15000000], ultra: [100, 15000000] },
  'gemini-4-carbon': { free: [0, 0], pro: [0, 0], ultra: [150, 20000000] },
  'gemini-4-hydrogen': { free: [50, 10000000], pro: [100, 25000000], ultra: [150, 35000000] },
  'gemini-helium': { free: [50, 10000000], pro: [100, 25000000], ultra: [150, 35000000] },
  'gemini-3.1-pro-preview': { free: [0, 0], pro: [50, 13000000], ultra: [100, 16000000] },
  'gemini-3.8-flash': { free: [50, 5000000], pro: [100, 25000000], ultra: [150, 30000000] },
  'gemini-3.6-flash': { free: [50, 5000000], pro: [100, 25000000], ultra: [150, 30000000] },
  'gemini-3-flash-preview': { free: [50, 5000000], pro: [100, 11000000], ultra: [150, 15000000] },
  'gemini-3.5-flash-lite': { free: [100, 11000000], pro: [100, 25000000], ultra: [150, 30000000] },
  'gemini-3.1-flash-lite': { free: [100, 5000000], pro: [100, 11000000], ultra: [150, 15000000] },
};

// v0.2.3: ProTrial shares the Pro bucket, UltraTrial shares the Ultra bucket, unknown behaves like Free.
function effectiveTier(tier) { return tiers.quotaTier(tier); }

function builtInCap(model, tier) {
  const m = models.canonicalUpstreamModel(model).toLowerCase();
  const row = BUILT_IN_CAPS[m];
  if (!row) return { maxRequests: -1, maxTokens: -1 };
  const [r, t] = row[effectiveTier(tier)];
  return { maxRequests: r, maxTokens: t };
}

function pacificDayKey(now = Date.now()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(now));
    const get = (t) => parts.find((p) => p.type === t)?.value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    const d = new Date(now - 8 * 3600000);
    return d.toISOString().slice(0, 10);
  }
}

function normalizeCap(cap) {
  if (!cap) return { maxRequests: -1, maxTokens: -1 };
  const r = Number.isFinite(Number(cap.maxRequests)) ? Math.trunc(Number(cap.maxRequests)) : -1;
  const t = Number.isFinite(Number(cap.maxTokens)) ? Math.trunc(Number(cap.maxTokens)) : -1;
  return { maxRequests: r < 0 ? -1 : r, maxTokens: t < 0 ? -1 : t };
}

class ModelQuotaStore {
  constructor({ persist, state }) {
    this.persist = persist || (() => {});
    const s = state && typeof state === 'object' ? state : {};
    this.day = s.day || pacificDayKey();
    this.usage = s.usage && typeof s.usage === 'object' ? s.usage : {};
    this.capsState = {
      importedBaseline: s.capsState?.importedBaseline || {},
      overrides: s.capsState?.overrides || {},
    };
    this.hits = {}; // `${accountID}|${model}` -> { at, metric }
    this.listeners = new Set();
    this._rollDay();
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { for (const fn of this.listeners) { try { fn(); } catch {} } }
  _save() { this.persist(this.snapshot()); }
  snapshot() {
    return { day: this.day, usage: this.usage, capsState: this.capsState };
  }
  _rollDay(now = Date.now()) {
    const key = pacificDayKey(now);
    if (this.day !== key) {
      this.day = key;
      this.usage = {};
      this.hits = {};
      this._save();
    }
  }

  // ---- caps ----
  _override(tier, model) {
    return this.capsState.overrides[effectiveTier(tier)]?.[model] || null;
  }
  _imported(tier, model) {
    return this.capsState.importedBaseline[effectiveTier(tier)]?.[model] || null;
  }
  baselineCap(model, tier) {
    return builtInCap(models.canonicalUpstreamModel(model), effectiveTier(tier));
  }
  cap(model, tier) {
    const canonical = models.canonicalUpstreamModel(model);
    const t = effectiveTier(tier);
    const ov = this._override(t, canonical);
    if (ov) return normalizeCap(ov);
    const imp = this._imported(t, canonical);
    if (imp) return normalizeCap(imp);
    return builtInCap(canonical, t);
  }
  isModified(model, tier) {
    const canonical = models.canonicalUpstreamModel(model);
    const t = effectiveTier(tier);
    const a = this.cap(canonical, t);
    const b = this.baselineCap(canonical, t);
    return a.maxRequests !== b.maxRequests || a.maxTokens !== b.maxTokens;
  }
  setCap(model, tier, newCap) {
    const canonical = models.canonicalUpstreamModel(model);
    const t = effectiveTier(tier);
    const norm = normalizeCap(newCap);
    if (!this.capsState.overrides[t]) this.capsState.overrides[t] = {};
    this.capsState.overrides[t][canonical] = norm;
    this._save();
    this.emit();
  }
  restoreDefault(model, tier) {
    const canonical = models.canonicalUpstreamModel(model);
    const t = effectiveTier(tier);
    if (this.capsState.overrides[t]) delete this.capsState.overrides[t][canonical];
    if (this.capsState.importedBaseline[t]) delete this.capsState.importedBaseline[t][canonical];
    this._save();
    this.emit();
  }
  restoreAllDefaults() {
    this.capsState.overrides = {};
    this.capsState.importedBaseline = {};
    this._save();
    this.emit();
  }
  configuredUpstreamModels() {
    const set = new Set();
    for (const map of Object.values(this.capsState.importedBaseline)) for (const k of Object.keys(map || {})) set.add(k);
    for (const map of Object.values(this.capsState.overrides)) for (const k of Object.keys(map || {})) set.add(k);
    return Array.from(set).sort();
  }

  exportJSON(knownModels) {
    const out = { version: 1, exportedAt: new Date().toISOString(), caps: {} };
    for (const tier of TIER_ORDER) {
      out.caps[tier] = {};
      for (const model of knownModels) {
        const cap = this.cap(model, tier);
        out.caps[tier][models.canonicalUpstreamModel(model)] = { maxRequests: cap.maxRequests, maxTokens: cap.maxTokens };
      }
    }
    return JSON.stringify(out, null, 2);
  }

  previewImport(jsonString, knownModels) {
    let parsed;
    try { parsed = JSON.parse(String(jsonString || '')); } catch { throw new Error('内容不是有效的配额 JSON'); }
    const caps = parsed && parsed.caps;
    if (!caps || typeof caps !== 'object') throw new Error('配额 JSON 缺少 caps 字段');
    const changes = [];
    for (const tier of TIER_ORDER) {
      const tierMap = caps[tier];
      if (!tierMap || typeof tierMap !== 'object') continue;
      for (const [rawModel, rawCap] of Object.entries(tierMap)) {
        const model = models.canonicalUpstreamModel(rawModel);
        if (!model || models.isExcludedAlias(model)) continue;
        if (!knownModels.map((m) => models.canonicalUpstreamModel(m)).includes(model)) continue;
        const next = normalizeCap(rawCap);
        const prev = this.cap(model, tier);
        if (next.maxRequests !== prev.maxRequests) {
          changes.push({ tier, upstreamModel: model, displayModel: models.canonicalDisplayModel(model), metric: '次数', oldValue: prev.maxRequests, newValue: next.maxRequests });
        }
        if (next.maxTokens !== prev.maxTokens) {
          changes.push({ tier, upstreamModel: model, displayModel: models.canonicalDisplayModel(model), metric: 'Token', oldValue: prev.maxTokens, newValue: next.maxTokens });
        }
      }
    }
    return { parsed, changes };
  }

  applyImport(preview) {
    const caps = preview.parsed.caps;
    const baseline = {};
    for (const tier of TIER_ORDER) {
      const tierMap = caps[tier];
      if (!tierMap || typeof tierMap !== 'object') continue;
      baseline[tier] = {};
      for (const [rawModel, rawCap] of Object.entries(tierMap)) {
        const model = models.canonicalUpstreamModel(rawModel);
        if (!model) continue;
        baseline[tier][model] = normalizeCap(rawCap);
      }
    }
    this.capsState.importedBaseline = baseline;
    this.capsState.overrides = {};
    this._save();
    this.emit();
  }

  // ---- usage tracking ----
  recordUpstreamCall(accountID, accountTier, upstreamModel, usage) {
    this._rollDay();
    const model = models.canonicalUpstreamModel(upstreamModel);
    if (!this.usage[model]) this.usage[model] = {};
    const cell = this.usage[model][accountID] || { calls: 0, tokens: 0, promptTokens: 0, inputTokens: 0 };
    cell.calls += 1;
    if (usage) {
      const out = (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0);
      cell.tokens += out;
      cell.promptTokens = (cell.promptTokens || 0) + (usage.promptTokenCount || 0);
    }
    this.usage[model][accountID] = cell;
    this._save();
    this.emit();
  }

  recordQuotaHit(accountID, accountTier, upstreamModel, hitRequestLimit, hitTokenLimit) {
    this._rollDay();
    const model = models.canonicalUpstreamModel(upstreamModel);
    this.hits[`${accountID}|${model}`] = {
      at: Date.now(), requests: !!hitRequestLimit, tokens: !!hitTokenLimit,
    };
    this.emit();
  }

  getUsage(upstreamModel, accountID, now = Date.now()) {
    this._rollDay(now);
    const model = models.canonicalUpstreamModel(upstreamModel);
    const cell = this.usage[model]?.[accountID];
    return cell || { calls: 0, tokens: 0, promptTokens: 0 };
  }

  getResetAt(now = Date.now()) {
    // next Pacific midnight
    let lo = now, hi = now + 26 * 3600000;
    const startKey = pacificDayKey(now);
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (pacificDayKey(mid) === startKey) lo = mid + 1; else hi = mid;
    }
    return Math.floor(lo / 1000) * 1000;
  }

  restrictionFor(account, upstreamModel) {
    const cap = this.cap(upstreamModel, account.session?.accountTier);
    const u = this.getUsage(upstreamModel, account.id);
    const reqHit = cap.maxRequests >= 0 && u.calls >= cap.maxRequests;
    const tokHit = cap.maxTokens >= 0 && u.tokens >= cap.maxTokens;
    return {
      cap, calls: u.calls, tokens: u.tokens,
      restriction: reqHit && tokHit ? 'both' : (reqHit ? 'requests' : (tokHit ? 'tokens' : 'none')),
      remainingRequests: cap.maxRequests >= 0 ? Math.max(0, cap.maxRequests - u.calls) : null,
      remainingTokens: cap.maxTokens >= 0 ? Math.max(0, cap.maxTokens - u.tokens) : null,
    };
  }

  // Build rows for UI: one row per model with pool totals and per-account breakdown.
  buildSummary(accounts, knownModels) {
    this._rollDay();
    const canonicalModels = Array.from(new Set(knownModels.map((m) => models.canonicalUpstreamModel(m)).filter(Boolean)));
    for (const model of Object.keys(this.usage)) if (!canonicalModels.includes(model)) canonicalModels.push(model);
    const loggedIn = accounts.filter((a) => a.session && require('../gateway/accounts').sessionHasSAPISID(a.session));
    const rows = [];
    for (const model of canonicalModels) {
      const perAccount = [];
      let totalCalls = 0, totalTokens = 0, capReq = 0, capTok = 0, anyFiniteReq = false, anyFiniteTok = false;
      let unrestrictedAccounts = 0;
      for (const acc of loggedIn) {
        if (!acc.isEnabled) continue;
        const r = this.restrictionFor(acc, model);
        const u = this.getUsage(model, acc.id);
        totalCalls += u.calls;
        totalTokens += u.tokens;
        if (r.cap.maxRequests >= 0) { capReq += r.cap.maxRequests; anyFiniteReq = true; }
        if (r.cap.maxTokens >= 0) { capTok += r.cap.maxTokens; anyFiniteTok = true; }
        if (r.restriction === 'none') unrestrictedAccounts += 1;
        perAccount.push({
          accountID: acc.id, accountLabel: acc.label, accountTier: acc.session.accountTier,
          calls: u.calls, tokens: u.tokens,
          capRequests: r.cap.maxRequests, capTokens: r.cap.maxTokens,
          remainingRequests: r.remainingRequests, remainingTokens: r.remainingTokens,
          restriction: r.restriction,
          isSchedulable: acc.isEnabled,
        });
      }
      let restriction = 'none';
      if (perAccount.length && unrestrictedAccounts === 0) {
        const reqAll = perAccount.every((p) => p.restriction === 'requests' || p.restriction === 'both');
        const tokAll = perAccount.every((p) => p.restriction === 'tokens' || p.restriction === 'both');
        restriction = reqAll && tokAll ? 'both' : (reqAll ? 'requests' : (tokAll ? 'tokens' : 'none'));
      }
      rows.push({
        upstreamModel: model,
        displayModel: models.canonicalDisplayModel(model),
        isSingleAccount: perAccount.length === 1,
        calls: totalCalls,
        tokens: totalTokens,
        capRequests: anyFiniteReq ? capReq : -1,
        capTokens: anyFiniteTok ? capTok : -1,
        remainingRequests: anyFiniteReq ? Math.max(0, capReq - totalCalls) : null,
        remainingTokens: anyFiniteTok ? Math.max(0, capTok - totalTokens) : null,
        restriction,
        perAccount,
      });
    }
    return { day: this.day, resetAt: this.getResetAt(), rows };
  }
}

module.exports = { ModelQuotaStore, pacificDayKey, builtInCap, BUILT_IN_CAPS, TIER_ORDER };
