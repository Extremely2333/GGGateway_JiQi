'use strict';
// LocalAPIKey.swift port — master API key normalization / validation / generation.

const crypto = require('crypto');

function normalized(raw) {
  return String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
}

function isValid(key) {
  const s = String(key == null ? '' : key);
  if (!s.length) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) return false;
  }
  return true;
}

function matches(expected, candidate) {
  const lhs = Buffer.from(normalized(expected), 'utf8');
  if (!lhs.length) return false;
  for (const b of lhs) if (b < 0x21 || b > 0x7e) return false;
  if (candidate == null) return false;
  const rhs = Buffer.from(normalized(candidate), 'utf8');
  if (lhs.length !== rhs.length) return false;
  let diff = 0;
  for (let i = 0; i < lhs.length; i++) diff |= lhs[i] ^ rhs[i];
  return diff === 0;
}

function generate() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (;;) {
    const bytes = crypto.randomBytes(32);
    let suffix = '';
    let hasUpper = false; let hasLower = false; let hasDigit = false;
    for (let i = 0; i < 32; i++) {
      const ch = alphabet[bytes[i] % alphabet.length];
      suffix += ch;
      if (ch >= 'A' && ch <= 'Z') hasUpper = true;
      else if (ch >= 'a' && ch <= 'z') hasLower = true;
      else hasDigit = true;
    }
    if (hasUpper && hasLower && hasDigit) return 'gemini-' + suffix;
  }
}

module.exports = { normalized, isValid, matches, generate };
