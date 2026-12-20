'use strict';
// Model catalog, thinking levels, aliases and model resolution.
// Faithful port of AppModels.swift (PlaygroundModelCatalog / PlaygroundModelSpec) and
// ModelAliases.swift / PlaygroundCatalogModel.swift.

const tiers = require('./tiers');

const DEFAULT_SITE_API_KEY = 'AIzaSyDdP816MREB3SkjZO04QXbjsigfcI0GWOs';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const BASE_MODELS = [
  { displayModel: 'pg-gemini-3-flash-preview', upstreamModel: 'gemini-3-flash-preview', baseModelID: 3001 },
  { displayModel: 'pg-gemini-3.1-flash-lite', upstreamModel: 'gemini-3.1-flash-lite', baseModelID: 3002 },
  { displayModel: 'pg-gemini-3.1-pro-preview', upstreamModel: 'gemini-3.1-pro-preview', baseModelID: 3003 },
  { displayModel: 'pg-gemini-3.5-flash-lite', upstreamModel: 'gemini-3.5-flash-lite', baseModelID: 3005 },
  { displayModel: 'pg-gemini-3.6-flash', upstreamModel: 'gemini-3.6-flash', baseModelID: 3006 },
  { displayModel: 'pg-gemini-3.8-flash', upstreamModel: 'gemini-3.8-flash', baseModelID: 3008 },
  { displayModel: 'pg-gemini-4-carbon', upstreamModel: 'gemini-4-carbon', baseModelID: 3010 },
  { displayModel: 'pg-gemini-4-hydrogen', upstreamModel: 'gemini-4-hydrogen', baseModelID: 3011 },
  { displayModel: 'pg-gemini-4-neon', upstreamModel: 'gemini-4-neon', baseModelID: 3012 },
  { displayModel: 'pg-gemini-helium', upstreamModel: 'gemini-helium', baseModelID: 3013 },
];

const THINKING_SUFFIXES = [
  { suffix: '-minimal', level: 'MINIMAL' },
  { suffix: '-low', level: 'LOW' },
  { suffix: '-medium', level: 'MEDIUM' },
  { suffix: '-high', level: 'HIGH' },
  { suffix: '-xhigh', level: 'XHIGH' },
];

const CANONICAL_THINKING_LEVELS = ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH'];

function thinkingLevelRank(level) {
  switch (String(level || '').trim().toUpperCase()) {
    case 'MINIMAL': return 0;
    case 'LOW': return 1;
    case 'MEDIUM': return 2;
    case 'HIGH': return 3;
    case 'XHIGH': return 4;
    case 'MAX': return 5;
    default: return null;
  }
}

function fallbackThinkingLevels(upstreamModel) {
  const lower = String(upstreamModel || '').trim().toLowerCase();
  switch (lower) {
    case 'gemini-helium':
      return ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH'];
    case 'gemini-4-hydrogen':
    case 'gemini-4-neon':
      return ['LOW', 'MEDIUM', 'HIGH', 'XHIGH'];
    case 'gemini-3-flash-preview':
    case 'gemini-3.1-flash-lite':
    case 'gemini-3.5-flash-lite':
    case 'gemini-3.6-flash':
      return ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'];
    default:
      if (lower.startsWith('gemini-3') || lower.startsWith('gemini-4')) return ['LOW', 'MEDIUM', 'HIGH'];
      return [];
  }
}

function supportsThinkingVariant(level, upstreamModel) {
  return fallbackThinkingLevels(upstreamModel).includes(String(level || '').trim().toUpperCase());
}

function fallbackContinuationLimits(model) {
  switch (model) {
    case 'gemini-4-carbon': return { defaultLimit: 32768, totalLimit: 1048576 };
    case 'gemini-4-neon':
    case 'gemini-4-hydrogen':
    case 'gemini-helium': return { defaultLimit: 65536, totalLimit: 1048576 };
    default: return null;
  }
}

function isExcludedAlias(upstreamModel) {
  return String(upstreamModel || '').trim().toLowerCase().endsWith('-latest');
}

// ---- tier requirements (Catalog.kt / AppModels.swift v0.2.3) ----

function builtInRequiresPaidPlan(upstreamModel) {
  const up = canonicalUpstreamModel(upstreamModel);
  return up === 'gemini-4-neon' || up === 'gemini-4-carbon';
}

function builtInMinimumTier(upstreamModel) {
  const up = canonicalUpstreamModel(upstreamModel);
  if (up === 'gemini-4-neon' || up === 'gemini-3.1-pro-preview') return 'pro';
  if (up === 'gemini-4-carbon') return 'ultra';
  return null;
}

function builtInTierAllows(upstreamModel, tier) {
  const t = tiers.normalizeTier(tier);
  if (t === 'unknown') return true;
  const up = canonicalUpstreamModel(upstreamModel);
  if (builtInRequiresPaidPlan(up) && tiers.isTrial(t)) return false;
  if (up === 'gemini-4-neon') return t === 'pro' || t === 'ultra';
  if (up === 'gemini-3.1-pro-preview') return t === 'pro' || t === 'proTrial' || t === 'ultra' || t === 'ultraTrial';
  if (up === 'gemini-4-carbon') return t === 'ultra';
  return true;
}

function policyAllows(policy, tier) {
  const t = tiers.normalizeTier(tier);
  if (t === 'unknown') return true;
  const p = policy || {};
  const paid = !!p.requiresPaidPlan;
  if (paid && tiers.isTrial(t)) return false;
  const min = p.minimumTier ? tiers.normalizeTier(p.minimumTier) : null;
  if (!min || min === 'unknown') return true;
  const q = tiers.quotaTier(min);
  if (q === 'ultra') return t === 'ultra' || t === 'ultraTrial';
  if (q === 'pro') return t === 'pro' || t === 'proTrial' || t === 'ultra' || t === 'ultraTrial';
  return true;
}

function policyRequiredLabel(policy) {
  const p = policy || {};
  const min = p.minimumTier ? tiers.normalizeTier(p.minimumTier) : null;
  if (!min || min === 'unknown') return null;
  const label = tiers.tierLabel(min);
  return p.requiresPaidPlan ? `需付费 ${label}` : `需 ${label}`;
}

// Resolve the policy that applies to one account for a model spec.
function policyForSpec(spec, accountID) {
  const s = spec || {};
  const perAccount = s.accountPolicies && accountID != null ? s.accountPolicies[accountID] : null;
  const builtInMin = builtInMinimumTier(s.upstreamModel);
  if (perAccount) {
    return {
      minimumTier: perAccount.minimumTier != null ? perAccount.minimumTier : (s.minimumTier != null ? s.minimumTier : builtInMin),
      requiresPaidPlan: perAccount.requiresPaidPlan != null ? !!perAccount.requiresPaidPlan : (s.requiresPaidPlan != null ? !!s.requiresPaidPlan : builtInRequiresPaidPlan(s.upstreamModel)),
    };
  }
  return {
    minimumTier: s.minimumTier != null ? s.minimumTier : builtInMin,
    requiresPaidPlan: s.requiresPaidPlan != null ? !!s.requiresPaidPlan : builtInRequiresPaidPlan(s.upstreamModel),
  };
}

function specAllowsAccount(spec, accountID, tier) {
  return policyAllows(policyForSpec(spec, accountID), tier);
}

function specAllowsTier(spec, tier) {
  return policyAllows(policyForSpec(spec, null), tier);
}

function parseModelName(rawName) {
  let name = String(rawName || '').trim();
  if (name.startsWith('models/')) name = name.slice('models/'.length);
  if (!name) return null;
  const originalDisplay = name;
  let thinkingLevel = null;
  for (const item of THINKING_SUFFIXES) {
    if (name.endsWith(item.suffix)) {
      thinkingLevel = item.level;
      name = name.slice(0, -item.suffix.length);
      break;
    }
  }
  const upstreamModel = name.startsWith('pg-') ? name.slice(3) : name;
  if (!upstreamModel) return null;
  return { displayModel: originalDisplay, baseName: name, upstreamModel, thinkingLevel };
}

function canonicalUpstreamModel(rawName) {
  const p = parseModelName(rawName);
  return p ? p.upstreamModel : String(rawName || '').trim();
}

function canonicalDisplayModel(rawName) {
  const up = canonicalUpstreamModel(rawName);
  if (!up) return '';
  return up.startsWith('pg-') ? up : `pg-${up}`;
}

function isBuiltInModelName(baseName) {
  return BASE_MODELS.some((m) => m.displayModel === baseName || m.upstreamModel === baseName);
}

function buildSpec(parsed, limits, supportedLevels) {
  return {
    displayModel: parsed.displayModel,
    upstreamModel: parsed.upstreamModel,
    thinkingLevel: parsed.thinkingLevel,
    defaultOutputTokenLimit: limits ? limits.defaultLimit : null,
    continuedOutputTokenLimit: limits ? limits.totalLimit : null,
    supportedThinkingLevels: supportedLevels,
    minimumTier: builtInMinimumTier(parsed.upstreamModel),
    requiresPaidPlan: builtInRequiresPaidPlan(parsed.upstreamModel),
    accountPolicies: {},
  };
}

// Resolve against built-in models only.
function resolveBuiltin(rawName) {
  const parsed = parseModelName(rawName);
  if (!parsed || isExcludedAlias(parsed.upstreamModel)) return null;
  if (!isBuiltInModelName(parsed.baseName)) return null;
  if (parsed.thinkingLevel && !supportsThinkingVariant(parsed.thinkingLevel, parsed.upstreamModel)) return null;
  return buildSpec(parsed, fallbackContinuationLimits(parsed.upstreamModel), fallbackThinkingLevels(parsed.upstreamModel));
}

// ---- aliases (ModelAliases.swift) ----
const FORBIDDEN_ALIAS_CHARS = ['/', '\\', ':', '?', '#', '%'];

function normalizeAlias(raw) {
  return String(raw || '').trim().replace(/[\u0000-\u001f\u007f]/g, '');
}

function validateAliasName(raw) {
  const alias = normalizeAlias(raw);
  if (!alias) return '模型名称不能为空。';
  if ([...alias].length > 80) return '模型名称不能超过 80 个字符。';
  if (/[\s]/.test(alias) || FORBIDDEN_ALIAS_CHARS.some((c) => alias.includes(c))) {
    return '模型名称不能包含空格或 / \\ : ? # % 等字符。';
  }
  return null;
}

function cleanedAliases(raw) {
  const out = {};
  if (!isObj(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    const canonical = canonicalUpstreamModel(key);
    const alias = normalizeAlias(value);
    if (canonical && alias) out[canonical] = alias;
  }
  return out;
}

function reservedIDs(entries, editedAliases) {
  const result = new Set();
  const suffixes = THINKING_SUFFIXES.map((s) => s.suffix);
  const addVariants = (name, publicBase) => {
    for (const base of [publicBase, name]) {
      result.add(base);
      for (const suffix of suffixes) result.add(base + suffix);
    }
  };
  for (const entry of entries || []) {
    const model = entry.model || entry;
    const up = model.upstreamModel;
    const publicBase = editedAliases[up] || `pg-${up}`;
    addVariants(up, publicBase);
    for (const level of effectiveLevelsOf(model)) result.add(publicBase + '-' + level.toLowerCase());
  }
  for (const spec of BASE_MODELS) {
    const name = spec.upstreamModel;
    const publicBase = editedAliases[name] || `pg-${name}`;
    addVariants(name, publicBase);
    for (const level of fallbackThinkingLevels(name)) result.add(publicBase + '-' + level.toLowerCase());
  }
  return result;
}

function validateAlias({ alias: rawAlias, canonical: rawCanonical, entries, existingAliases }) {
  const nameErr = validateAliasName(rawAlias);
  if (nameErr) return nameErr;
  const canonical = canonicalUpstreamModel(rawCanonical);
  if (!canonical) return '模型不存在。';
  const alias = normalizeAlias(rawAlias);
  const edited = Object.assign({}, existingAliases || {});
  delete edited[canonical];
  if (reservedIDs(entries, edited).has(alias)) {
    return '该名称与已有模型或其他别名冲突；恢复原名请使用「恢复默认」。';
  }
  return null;
}

function effectiveLevelsOf(model) {
  const raw = model.thinkingLevels || fallbackThinkingLevels(model.upstreamModel);
  const allowed = new Set(raw.map((s) => String(s).trim().toUpperCase()));
  return CANONICAL_THINKING_LEVELS.filter((l) => allowed.has(l));
}

function clampThinkingLevel(spec, level) {
  const supported = spec.supportedThinkingLevels && spec.supportedThinkingLevels.length
    ? spec.supportedThinkingLevels
    : fallbackThinkingLevels(spec.upstreamModel);
  if (!supported.length) return null;
  const normalized = String(level || '').trim().toUpperCase();
  if (supported.includes(normalized)) return normalized;
  const rank = thinkingLevelRank(normalized);
  if (rank === null) return null;
  const ranked = supported
    .map((c) => ({ level: c, rank: thinkingLevelRank(c) }))
    .filter((x) => x.rank !== null)
    .sort((a, b) => a.rank - b.rank);
  if (!ranked.length) return null;
  if (rank < ranked[0].rank) return ranked[0].level;
  if (rank > ranked[ranked.length - 1].rank) return ranked[ranked.length - 1].level;
  let best = ranked[0];
  for (const item of ranked) {
    if (Math.abs(item.rank - rank) < Math.abs(best.rank - rank)) best = item;
  }
  return best.level;
}

function resolveAlias(requestedRaw, aliases) {
  const cleaned = cleanedAliases(aliases || {});
  let requested = String(requestedRaw || '').trim();
  if (requested.startsWith('models/')) requested = requested.slice('models/'.length);
  if (!requested) return null;
  for (const [canonical, alias] of Object.entries(cleaned)) {
    if (alias === requested) return { canonical, thinkingLevel: null };
  }
  const sorted = Object.entries(cleaned).sort((a, b) => b[1].length - a[1].length);
  for (const [canonical, alias] of sorted) {
    if (requested.startsWith(alias)) {
      const suffix = requested.slice(alias.length);
      const item = THINKING_SUFFIXES.find((s) => s.suffix === suffix);
      if (item) return { canonical, thinkingLevel: item.level };
    }
  }
  return null;
}

function resolveFromCatalog(catalogModels, rawName) {
  const parsed = parseModelName(rawName);
  if (!parsed || isExcludedAlias(parsed.upstreamModel)) return null;
  const model = (catalogModels || []).find((m) => m.upstreamModel === parsed.upstreamModel);
  if (!model) return null;
  const levels = effectiveLevelsOf(model);
  if (parsed.thinkingLevel && !levels.includes(parsed.thinkingLevel)) return null;
  return {
    displayModel: parsed.displayModel,
    upstreamModel: parsed.upstreamModel,
    thinkingLevel: parsed.thinkingLevel,
    catalogAccountIDs: [],
    defaultOutputTokenLimit: model.outputTokenLimit != null ? model.outputTokenLimit : null,
    continuedOutputTokenLimit: model.continuedOutputTokenLimit != null ? model.continuedOutputTokenLimit : null,
    supportedThinkingLevels: levels,
    minimumTier: model.minimumTier != null && model.minimumTier !== 'unknown' ? model.minimumTier : builtInMinimumTier(parsed.upstreamModel),
    requiresPaidPlan: model.requiresPaidPlan != null ? !!model.requiresPaidPlan : builtInRequiresPaidPlan(parsed.upstreamModel),
    accountPolicies: {},
  };
}

// Resolve using discovered extensions (account-tier gated models) then aliases.
// `catalogModels` items may carry `requiredTier` and `accountIDs`.
function resolveModelSpec(rawName, catalogModels, aliases) {
  const parsed = parseModelName(rawName);
  if (parsed && !isExcludedAlias(parsed.upstreamModel)) {
    const entry = (catalogModels || []).find((m) => m.upstreamModel === parsed.upstreamModel);
    if (entry) {
      const levels = effectiveLevelsOf(entry);
      const gated = entry.requiredTier != null && !isBuiltInModelName(parsed.baseName);
      if (!gated && !(parsed.thinkingLevel && !levels.includes(parsed.thinkingLevel))) {
        return {
          displayModel: parsed.displayModel,
          upstreamModel: parsed.upstreamModel,
          thinkingLevel: parsed.thinkingLevel,
          catalogAccountIDs: entry.accountIDs ? new Set(entry.accountIDs) : new Set(),
          defaultOutputTokenLimit: entry.outputTokenLimit != null ? entry.outputTokenLimit : null,
          continuedOutputTokenLimit: entry.continuedOutputTokenLimit != null ? entry.continuedOutputTokenLimit : null,
          supportedThinkingLevels: levels,
          minimumTier: entry.minimumTier != null && entry.minimumTier !== 'unknown'
            ? entry.minimumTier : builtInMinimumTier(parsed.upstreamModel),
          requiresPaidPlan: entry.requiresPaidPlan != null ? !!entry.requiresPaidPlan : builtInRequiresPaidPlan(parsed.upstreamModel),
          accountPolicies: entry.accountPolicies && typeof entry.accountPolicies === 'object' ? entry.accountPolicies : {},
        };
      }
      if (gated) {
        // gated model only reachable through alias mapping below or by direct request once available
      }
    }
  }
  // Direct builtin
  const builtin = resolveBuiltin(rawName);
  if (builtin) return builtin;
  // Alias
  const cleaned = cleanedAliases(aliases || {});
  if (!Object.keys(cleaned).length) return null;
  let requested = String(rawName || '').trim();
  if (requested.startsWith('models/')) requested = requested.slice('models/'.length);
  const resolved = resolveAlias(requested, cleaned);
  if (!resolved) return null;
  const targetName = resolved.thinkingLevel
    ? `pg-${resolved.canonical}-${resolved.thinkingLevel.toLowerCase()}`
    : `pg-${resolved.canonical}`;
  let spec = resolveFromCatalog(catalogModels, targetName);
  if (!spec) spec = resolveBuiltin(targetName);
  if (!spec) return null;
  return Object.assign({}, spec, { displayModel: requested });
}

function listDisplayModelsForTier(tier) {
  const out = [];
  for (const spec of BASE_MODELS) {
    const policy = { minimumTier: builtInMinimumTier(spec.upstreamModel), requiresPaidPlan: builtInRequiresPaidPlan(spec.upstreamModel) };
    if (!policyAllows(policy, tier || 'unknown')) continue;
    out.push(spec.displayModel);
  }
  return out;
}

function publicModelID(model, aliases) {
  const cleaned = cleanedAliases(aliases || {});
  if (cleaned[model.upstreamModel]) return cleaned[model.upstreamModel];
  return `pg-${model.upstreamModel}`;
}

// Build /v1/models and /v1beta/models responses (PlaygroundCatalogModel.listResponse).
function listResponse(models, kind, query, aliases) {
  const cleaned = cleanedAliases(aliases || {});
  const ids = models.map((m) => publicModelID(m, cleaned));
  if (kind === 'gemini') {
    let startIndex = 0;
    if (query && query.pageToken) {
      const index = ids.indexOf(query.pageToken);
      if (index < 0) { const e = new Error('Invalid model list pagination parameters'); e.status = 400; throw e; }
      startIndex = index + 1;
    }
    let pageSize = 50;
    if (query && query.pageSize !== undefined) {
      const n = parseInt(query.pageSize, 10);
      if (!Number.isFinite(n) || n <= 0) { const e = new Error('Invalid model list pagination parameters'); e.status = 400; throw e; }
      pageSize = Math.min(1000, n);
    }
    const remModels = models.slice(startIndex);
    const remIDs = ids.slice(startIndex);
    const pageModels = remModels.slice(0, pageSize);
    const pageIDs = remIDs.slice(0, pageSize);
    const response = {
      models: pageModels.map((model, i) => {
        const fields = {
          name: `models/${pageIDs[i]}`,
          baseModelId: model.upstreamModel,
          displayName: model.displayName || `pg-${model.upstreamModel}`,
          supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
        };
        if (model.version) fields.version = model.version;
        if (model.description) fields.description = model.description;
        if (model.inputTokenLimit != null) fields.inputTokenLimit = model.inputTokenLimit;
        if (model.totalOutputTokenLimit != null) fields.outputTokenLimit = model.totalOutputTokenLimit;
        else if (model.continuedOutputTokenLimit != null) fields.outputTokenLimit = model.continuedOutputTokenLimit;
        else if (model.outputTokenLimit != null) fields.outputTokenLimit = model.outputTokenLimit;
        return fields;
      }),
    };
    if (remModels.length > pageModels.length && pageIDs.length) response.nextPageToken = pageIDs[pageIDs.length - 1];
    return response;
  }
  return {
    object: 'list',
    data: models.map((m, i) => ({
      id: ids[i], object: 'model', created: 1700000000, owned_by: 'google-aistudio-playground',
    })),
  };
}

// Default catalog entries when no account has fetched real ListModels yet.
function defaultCatalogModels() {
  return BASE_MODELS.map((b) => ({
    upstreamModel: b.upstreamModel,
    displayName: b.displayModel,
    version: null,
    description: null,
    inputTokenLimit: null,
    outputTokenLimit: fallbackContinuationLimits(b.upstreamModel)?.defaultLimit ?? null,
    continuedOutputTokenLimit: fallbackContinuationLimits(b.upstreamModel)?.totalLimit ?? null,
    accessModes: [],
    thinkingLevels: fallbackThinkingLevels(b.upstreamModel),
    minimumTier: builtInMinimumTier(b.upstreamModel),
    requiresPaidPlan: builtInRequiresPaidPlan(b.upstreamModel),
  }));
}

module.exports = {
  DEFAULT_SITE_API_KEY,
  BASE_MODELS,
  THINKING_SUFFIXES,
  CANONICAL_THINKING_LEVELS,
  thinkingLevelRank,
  fallbackThinkingLevels,
  supportsThinkingVariant,
  fallbackContinuationLimits,
  isExcludedAlias,
  builtInRequiresPaidPlan,
  builtInMinimumTier,
  builtInTierAllows,
  policyAllows,
  policyRequiredLabel,
  policyForSpec,
  specAllowsAccount,
  specAllowsTier,
  parseModelName,
  canonicalUpstreamModel,
  canonicalDisplayModel,
  isBuiltInModelName,
  resolveBuiltin,
  resolveModelSpec,
  resolveFromCatalog,
  normalizeAlias,
  validateAliasName,
  validateAlias,
  cleanedAliases,
  clampThinkingLevel,
  effectiveLevelsOf,
  listDisplayModelsForTier,
  listResponse,
  publicModelID,
  defaultCatalogModels,
};
