'use strict';
// Account tier helpers — port of AccountTier (GatewayState.kt / AppModels.swift) for v0.2.3:
// UNKNOWN / FREE / PRO_TRIAL(ProTrial) / PRO / ULTRA_TRIAL(UltraTrial) / ULTRA.

const TIERS = ['unknown', 'free', 'proTrial', 'pro', 'ultraTrial', 'ultra'];
const QUOTA_TIERS = ['free', 'pro', 'ultra'];

const LABELS = {
  unknown: '未知',
  free: 'Free',
  proTrial: 'ProTrial',
  pro: 'Pro',
  ultraTrial: 'UltraTrial',
  ultra: 'Ultra',
};

function normalizeTier(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase().replace(/[\s_-]+/g, '');
  switch (s) {
    case 'free':
    case 'plus':
    case 'tier0':
      return 'free';
    case 'protrial':
      return 'proTrial';
    case 'pro':
    case 'tier1':
      return 'pro';
    case 'ultratrial':
      return 'ultraTrial';
    case 'ultra':
    case 'tier2':
      return 'ultra';
    default:
      return 'unknown';
  }
}

function tierLabel(tier) {
  return LABELS[normalizeTier(tier)] || LABELS.unknown;
}

function isTrial(tier) {
  const t = normalizeTier(tier);
  return t === 'proTrial' || t === 'ultraTrial';
}

// Quota / allowance bucket: trials share the paid tier's caps; unknown behaves like free.
function quotaTier(tier) {
  const t = normalizeTier(tier);
  if (t === 'pro' || t === 'proTrial') return 'pro';
  if (t === 'ultra' || t === 'ultraTrial') return 'ultra';
  return 'free';
}

function tierHeaderValue(tier) {
  const t = normalizeTier(tier);
  if (t === 'pro' || t === 'proTrial') return 'TIER1';
  if (t === 'ultra' || t === 'ultraTrial') return 'TIER2';
  return null;
}

function tierFromHeader(value) {
  switch (String(value == null ? '' : value).trim().toUpperCase()) {
    case 'TIER0': return 'free';
    case 'TIER1': return 'pro';
    case 'TIER2': return 'ultra';
    default: return 'unknown';
  }
}

// Keep the trial label when a response header only reports the paid quota bucket.
function mergingHeaderTier(current, headerTier) {
  const cur = normalizeTier(current);
  const hdr = normalizeTier(headerTier);
  if (hdr === 'unknown') return cur;
  if (isTrial(cur) && quotaTier(cur) === quotaTier(hdr)) return cur;
  return hdr;
}

function fromCode(code, isPaid = true) {
  if (code === 0 || code === 3) return 'free';
  if (code === 1) return isPaid ? 'pro' : 'proTrial';
  if (code === 2) return isPaid ? 'ultra' : 'ultraTrial';
  return 'unknown';
}

function parseBenefitTier(raw) {
  let text = String(raw == null ? '' : raw).trim();
  if (text.startsWith(")]}'")) text = text.slice(4).trim();
  let arr;
  try { arr = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(arr)) return null;
  const first = arr[0];
  if (first === null || first === undefined) return 'free';
  if (typeof first !== 'number' || !Number.isFinite(first)) return null;
  const code = Math.trunc(first);
  const paidField = arr[2];
  let isPaid = true;
  if (paidField !== null && paidField !== undefined) {
    if (typeof paidField === 'boolean') isPaid = paidField;
    else if (typeof paidField === 'number' && Number.isFinite(paidField)) isPaid = paidField !== 0;
  }
  return fromCode(code, isPaid);
}

module.exports = {
  TIERS, QUOTA_TIERS, LABELS,
  normalizeTier, tierLabel, isTrial, quotaTier, tierHeaderValue, tierFromHeader,
  mergingHeaderTier, fromCode, parseBenefitTier,
};
