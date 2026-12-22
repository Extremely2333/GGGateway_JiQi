'use strict';
// Helpers for rotating Google web-session cookies (__Secure-1PSIDTS / __Secure-3PSIDTS) via
// accounts.google.com/RotateCookies. Sanitised by design: logs only report cookie names, short
// SHA-256 prefixes and expiry timestamps — never raw cookie values.

const crypto = require('crypto');
const { effectiveCookies, sapisidValues, mergeResponseCookies } = require('./accounts');
const waa = require('./waa');
const { parseSetCookies } = waa;

const ROTATE_COOKIES_URL = 'https://accounts.google.com/RotateCookies';
const ROTATE_COOKIES_BODY = '[000,"-0000000000000000000"]';
const PSIDTS_NAMES = ['__Secure-1PSIDTS', '__Secure-3PSIDTS'];

function isPsidtsName(name) { return PSIDTS_NAMES.includes(String(name || '')); }

function shortHash(value) {
  return crypto.createHash('sha256').update(String(value == null ? '' : value)).digest('hex').slice(0, 8);
}

function isoFromSeconds(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return null;
  try { return new Date(Number(sec) * 1000).toISOString(); } catch { return null; }
}

// Snapshot of the short-lived PSIDTS cookies for logs/reports (no raw values).
function psidtsSnapshot(session, nowMs = Date.now()) {
  const cookies = session && Array.isArray(session.cookies) ? session.cookies : [];
  const out = [];
  for (const name of PSIDTS_NAMES) {
    const c = cookies.find((x) => x && x.name === name && String(x.value || '').trim());
    if (!c) { out.push({ name, present: false, sha8: null, expiresAt: null, expiresAtIso: null, remainingMs: null, expired: true }); continue; }
    const expiresAt = c.expiresAt != null && Number.isFinite(c.expiresAt) ? c.expiresAt : null;
    const remainingMs = expiresAt != null ? Math.round(expiresAt * 1000 - nowMs) : null;
    out.push({
      name, present: true, sha8: shortHash(c.value), expiresAt, expiresAtIso: isoFromSeconds(expiresAt),
      remainingMs, expired: remainingMs != null && remainingMs <= 0,
    });
  }
  return out;
}

function psidtsExpiringSoon(session, nowMs = Date.now(), withinMs = 30 * 60 * 1000) {
  return psidtsSnapshot(session, nowMs).some((p) => p.present && p.expiresAt != null && !p.expired && p.remainingMs <= withinMs);
}

function buildRotateHeaders(session) {
  if (!session) return null;
  const cookies = effectiveCookies(session, 'accounts.google.com', '/RotateCookies');
  if (!cookies.length || !sapisidValues(cookies)) return null;
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const headers = {};
  for (const [k, v] of Object.entries(session.templateHeaders || {})) {
    const lk = k.toLowerCase();
    if (lk === 'host' || lk === 'content-length' || lk === 'cookie' || lk === 'origin' || lk === 'referer') continue;
    if (lk === 'authorization' || lk === 'x-goog-api-key' || lk === 'x-goog-authuser' || lk === 'x-user-agent') continue;
    headers[lk] = v;
  }
  headers['content-type'] = 'application/json';
  headers['accept'] = '*/*';
  headers['accept-language'] = headers['accept-language'] || 'zh-CN,zh;q=0.9,en;q=0.8';
  headers['origin'] = 'https://accounts.google.com';
  headers['referer'] = 'https://accounts.google.com/';
  headers['user-agent'] = headers['user-agent'] || waa.USER_AGENT;
  headers['sec-fetch-dest'] = 'empty';
  headers['sec-fetch-mode'] = 'cors';
  headers['sec-fetch-site'] = 'same-origin';
  headers['cookie'] = cookieHeader;
  return headers;
}

// Merge the RotateCookies response Set-Cookie batch into the stored cookie snapshot.
// Returns { merged, applied, rotated, parsedNames, reason } or null-safe object.
function applyRotateResponse(session, setCookies, nowMs = Date.now()) {
  const existing = session && Array.isArray(session.cookies) ? session.cookies : [];
  const parsed = parseSetCookies(setCookies || [], 'accounts.google.com');
  if (!parsed.length) return { merged: null, applied: [], rotated: [], parsedNames: [], reason: 'empty' };
  const result = mergeResponseCookies(existing, parsed, nowMs);
  const parsedNames = parsed.map((c) => c.name);
  if (!result) return { merged: null, applied: [], rotated: [], parsedNames, reason: 'rejected' };
  const before = new Map(existing.filter((c) => c && isPsidtsName(c.name)).map((c) => [c.name, c]));
  const rotated = [];
  for (const name of PSIDTS_NAMES) {
    const b = before.get(name);
    const a = result.merged.find((c) => c && c.name === name);
    if (!a || !String(a.value || '').trim()) continue;
    const valueChanged = !b || b.value !== a.value;
    const expiryExtended = a.expiresAt != null && (!b || b.expiresAt == null || a.expiresAt > b.expiresAt);
    if (!valueChanged && !expiryExtended) continue;
    rotated.push({
      name,
      beforeSha8: b ? shortHash(b.value) : null,
      afterSha8: shortHash(a.value),
      beforeExpiresAt: b && b.expiresAt != null ? b.expiresAt : null,
      afterExpiresAt: a.expiresAt != null ? a.expiresAt : null,
    });
  }
  return {
    merged: result.merged,
    applied: result.applied.map((c) => c.name),
    rotated,
    parsedNames,
    reason: rotated.length ? 'rotated' : 'no_psidts',
  };
}

function describePsidts(session, nowMs = Date.now()) {
  return psidtsSnapshot(session, nowMs)
    .map((p) => (p.present
      ? `${p.name}=sha256:${p.sha8} expiresAt=${p.expiresAtIso || 'session'}`
      : `${p.name}=missing`))
    .join(' ');
}

module.exports = {
  ROTATE_COOKIES_URL, ROTATE_COOKIES_BODY, PSIDTS_NAMES,
  isPsidtsName, shortHash, psidtsSnapshot, psidtsExpiringSoon,
  buildRotateHeaders, applyRotateResponse, describePsidts,
};
