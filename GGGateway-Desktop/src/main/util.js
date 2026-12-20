'use strict';
const crypto = require('crypto');

function uuid() { return crypto.randomUUID(); }

function uuidNoDash() { return crypto.randomUUID().replace(/-/g, ''); }

function nowMs() { return Date.now(); }

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

function sha256Hex(text) { return crypto.createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex'); }

function sha1Hex(text) { return crypto.createHash('sha1').update(Buffer.from(String(text), 'utf8')).digest('hex'); }

function sha256Base64URL(data) {
  return crypto.createHash('sha256').update(data).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64DecodeFlexible(encoded) {
  let cleaned = String(encoded).trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  const rem = cleaned.length % 4;
  if (rem === 2) cleaned += '==';
  else if (rem === 3) cleaned += '=';
  else if (rem === 1) return null;
  try { return Buffer.from(cleaned, 'base64'); } catch { return null; }
}

function randomFromAlphabet(len, alphabet) {
  const out = [];
  const bytes = crypto.randomBytes(len * 2);
  for (let i = 0; i < len; i++) out.push(alphabet[bytes[i] % alphabet.length]);
  return out.join('');
}

function sanitizeError(e) {
  if (!e) return '未知错误';
  return e.message || String(e);
}

// Structured logging helper to keep console output tidy.
function log(scope, msg) {
  const t = new Date().toISOString();
  console.log(`[${t}] [${scope}] ${msg}`);
}

module.exports = {
  uuid, uuidNoDash, nowMs, sleep, clone, isObj, sha256Hex, sha1Hex, sha256Base64URL,
  base64DecodeFlexible, randomFromAlphabet, sanitizeError, log,
};
