'use strict';
// PlaygroundCatalogModel.swift port: ListModels parsing + catalog entry aggregation.

const models = require('./models');
const tiers = require('./tiers');

const THINKING_LEVEL_CODES = { 1: 'LOW', 2: 'MEDIUM', 3: 'HIGH', 4: 'MINIMAL', 5: 'XHIGH' };

function intOf(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return parseInt(v.trim(), 10);
  return null;
}
function arrOf(v) { return Array.isArray(v) ? v : null; }
function strOf(v) { return typeof v === 'string' ? v : null; }

function parseThinkingLevels(value) {
  const codes = arrOf(value) ? value.map(intOf).filter((x) => x !== null) : [];
  if (!codes.length) return [];
  const mapped = new Set(codes.map((c) => THINKING_LEVEL_CODES[c]).filter(Boolean));
  return models.CANONICAL_THINKING_LEVELS.filter((l) => mapped.has(l));
}

function parseListModels(data) {
  let text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data || '');
  text = text.trim();
  if (text.startsWith(")]}'")) text = text.slice(4).trim();
  let root;
  try { root = JSON.parse(text); } catch { throw new Error('ListModels 返回了无法识别的模型目录'); }
  const rows = Array.isArray(root) && Array.isArray(root[0]) ? root[0] : null;
  if (!rows) throw new Error('ListModels 返回了无法识别的模型目录');
  if (rows.length && !rows.some((row) => Array.isArray(row) && typeof row[0] === 'string' && row[0].startsWith('models/') && Array.isArray(row[7]))) {
    throw new Error('ListModels 返回了无法识别的模型目录');
  }
  const NON_CHAT = new Set([19, 20, 21, 22, 26, 37, 53]);
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const name = strOf(row[0]);
    if (!name || !name.startsWith('models/')) continue;
    const methods = arrOf(row[7]);
    if (!methods || !methods.includes('generateContent')) continue;
    const capabilities = arrOf(row[64]) ? row[64].map(intOf).filter((x) => x !== null) : null;
    if (!capabilities || !capabilities.includes(1)) continue;
    if (!capabilities.every((c) => !NON_CHAT.has(c))) continue;
    const isInteractionsOnly = Array.isArray(row[78]) && intOf(row[78][3]) === 1;
    const hasNonChatPayload = (Array.isArray(row[66]) && row[66].length > 0)
      || (Array.isArray(row[68]) && row[68].length > 0)
      || (Array.isArray(row[70]) && row[70].length > 0)
      || (Array.isArray(row[75]) && row[75].length > 0)
      || (Array.isArray(row[76]) && row[76].length > 0)
      || isInteractionsOnly
      || (Array.isArray(row[89]) && row[89].length > 0);
    if (hasNonChatPayload) continue;
    const id = name.slice('models/'.length);
    if (!id || models.isExcludedAlias(id)) continue;
    if (!/^[a-z0-9._-]+$/.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);

    let parsedThinking;
    if (capabilities.includes(52)) {
      const decoded = Array.isArray(row[71]) ? parseThinkingLevels(row[71][6]) : [];
      if (decoded.length) parsedThinking = decoded;
      else {
        const fallback = models.fallbackThinkingLevels(id);
        parsedThinking = fallback.length ? fallback : ['LOW', 'MEDIUM', 'HIGH'];
      }
    } else parsedThinking = [];

    const outputLimit = intOf(row[6]);
    const contCandidates = [intOf(row[85]), outputLimit].filter((x) => x !== null && x > 0);
    const continued = contCandidates.length ? contCandidates[0] : null;
    const accessModes = Array.from(new Set((arrOf(row[82]) || []).map(intOf).filter((x) => x === 3 || x === 4)));
    const minimumTier = accessModes.includes(3) ? 'pro' : (accessModes.includes(4) ? 'ultra' : null);
    const requiresPaidPlan = row[95] === true || intOf(row[95]) === 1;
    out.push({
      upstreamModel: id,
      displayName: strOf(row[3]) || id,
      version: strOf(row[2]),
      description: strOf(row[4]),
      inputTokenLimit: intOf(row[5]),
      outputTokenLimit: outputLimit,
      continuedOutputTokenLimit: capabilities.includes(91) && continued !== null ? continued : null,
      accessModes,
      minimumTier,
      requiresPaidPlan,
      thinkingLevels: parsedThinking,
    });
  }
  return out;
}

function effectiveRequiresPaidPlan(model) {
  if (!model) return false;
  if (model.requiresPaidPlan != null) return !!model.requiresPaidPlan;
  return models.builtInRequiresPaidPlan(model.upstreamModel);
}

function modelMinimumTier(model) {
  if (!model) return null;
  if (model.minimumTier != null) return model.minimumTier === 'unknown' ? 'unknown' : model.minimumTier;
  const modes = model.accessModes || [];
  if (modes.includes(3)) return 'pro';
  if (modes.includes(4)) return 'ultra';
  return null;
}

// CatalogModel.availableTo(tier) — v0.2.3: paid-only models exclude trial tiers.
function isAvailableToTier(model, tier) {
  const t = tiers.normalizeTier(tier);
  const min = modelMinimumTier(model);
  if (min === 'unknown') return false;
  if (t === 'unknown') return true;
  if (effectiveRequiresPaidPlan(model) && tiers.isTrial(t)) return false;
  if (!min) return true;
  const required = tiers.quotaTier(min);
  if (required === 'ultra') return t === 'ultra' || t === 'ultraTrial';
  if (required === 'pro') return t === 'pro' || t === 'proTrial' || t === 'ultra' || t === 'ultraTrial';
  return true;
}

function entryFrom(model) {
  return {
    model: Object.assign({}, model, { requiresPaidPlan: effectiveRequiresPaidPlan(model) }),
    accountIDs: new Set(),
    minimumTier: modelMinimumTier(model),
    accountPolicies: {},
  };
}

function entryRequiredTier(entry) {
  if (entry.accountIDs.size) return null;
  return entry.minimumTier;
}

function entryAdd(entry, candidate, accountID, tier) {
  const candidateMin = modelMinimumTier(candidate);
  const effectivePaid = effectiveRequiresPaidPlan(candidate);
  entry.accountPolicies = entry.accountPolicies || {};
  entry.accountPolicies[accountID] = { minimumTier: candidateMin, requiresPaidPlan: effectivePaid };
  const eligible = isAvailableToTier(candidate, tier);
  const ids = entry.accountIDs;
  if (ids.size === 0 && candidateMin === 'pro') {
    entry.minimumTier = 'pro';
    entry.model.requiresPaidPlan = effectivePaid;
  }
  if (eligible) {
    if (ids.size === 0) entry.model = Object.assign({}, candidate, { requiresPaidPlan: effectivePaid });
    else if (entry.model.thinkingLevels == null && candidate.thinkingLevels != null) entry.model.thinkingLevels = candidate.thinkingLevels;
    ids.add(accountID);
  } else if (ids.size === 0 && entry.model.thinkingLevels == null && candidate.thinkingLevels != null) {
    entry.model.thinkingLevels = candidate.thinkingLevels;
  }
}

function modelID(model) { return `pg-${model.upstreamModel}`; }

module.exports = {
  parseListModels, modelMinimumTier, isAvailableToTier, effectiveRequiresPaidPlan,
  entryFrom, entryRequiredTier, entryAdd, modelID,
};
