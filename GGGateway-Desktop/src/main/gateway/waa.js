'use strict';
// WAA (Web Anti-Abuse) challenge protocol client + shell scripts.
// Port of WAAProtocol.swift (WAAProtocol / WAAShellBridge / WAANetworkClient / WAAInterpreterCache)
// and PlaygroundHookScript.swift (temporaryChatURL / authUserIndex).

const fs = require('fs');
const path = require('path');
const util = require('../util');
const { effectiveCookies, sapisidValues, computeSAPISIDAuthorization, mergeResponseCookies } = require('./accounts');
const { MakerSuiteHTTPError } = require('./errors');
const { proxyFetch } = require('./proxy');

const DEFAULT_SITE_API_KEY = 'AIzaSyDdP816MREB3SkjZO04QXbjsigfcI0GWOs';
const ORIGIN = 'https://aistudio.google.com';
const BOOTSTRAP_MODEL = 'gemini-3.8-flash';

// The User-Agent must match the Chromium that actually runs the WAA VM: Google cross-checks
// navigator.userAgent against navigator.userAgentData (brand + full version), so a hardcoded
// "Chrome/131" inside an Electron 45 window is a fingerprint mismatch.
function chromeVersion() {
  const raw = (process.versions && process.versions.chrome) || '';
  return /^\d+\.\d+\.\d+\.\d+$/.test(raw) ? raw : '131.0.0.0';
}

function platformToken() {
  if (process.platform === 'win32') return 'Windows NT 10.0; Win64; x64';
  if (process.platform === 'darwin') return 'Macintosh; Intel Mac OS X 10_15_7';
  return 'X11; Linux x86_64';
}

const CHROME_VERSION = chromeVersion();
const USER_AGENT = `Mozilla/5.0 (${platformToken()}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_VERSION} Safari/537.36`;

// Keeps navigator.userAgentData consistent with the User-Agent above (Electron session.setUserAgent).
function userAgentMetadata() {
  const major = CHROME_VERSION.split('.')[0];
  const platform = process.platform === 'win32' ? 'Windows' : (process.platform === 'darwin' ? 'macOS' : 'Linux');
  return {
    brands: [
      { brand: 'Chromium', version: major },
      { brand: 'Google Chrome', version: major },
      { brand: 'Not?A_Brand', version: '24' },
    ],
    fullVersionList: [
      { brand: 'Chromium', version: CHROME_VERSION },
      { brand: 'Google Chrome', version: CHROME_VERSION },
      { brand: 'Not?A_Brand', version: '24.0.0.0' },
    ],
    fullVersion: CHROME_VERSION,
    platform,
    platformVersion: process.platform === 'win32' ? '10.0.0' : (process.platform === 'darwin' ? '13.5.0' : '5.15.0'),
    architecture: process.arch === 'arm64' ? 'arm' : 'x86',
    model: '',
    mobile: false,
    bitness: process.arch === 'arm64' ? '64' : '64',
  };
}


const CREATE_URL = 'https://waa-pa.clients6.google.com/$rpc/google.internal.waa.v1.Waa/Create';
const LOGGING_CONTEXT_URL = 'https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/GetLoggingContext';
const ACCEPT_TERMS_URL = 'https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/AcceptTerms';

const WAA_REQUEST_KEY = 'lmnUSbltwc5ULv48iKLX';
const WAA_API_KEY = 'AIzaSyBGb5fGAyC-pRcRU6MUHb__b_vKha71HRE';
const VM_LIFETIME_MS = 12 * 3600 * 1000;

function waaError(kind, message, extra = {}) {
  const e = new Error(message);
  e.isWAAError = true;
  e.waaKind = kind;
  Object.assign(e, extra);
  return e;
}

function invalidChallenge(detail) { return waaError('invalidChallenge', `WAA Challenge 解析失败：${detail}`); }

function makeVisitToken() {
  const raw = util.uuid().toLowerCase();
  return `v1_${Buffer.from(raw, 'utf8').toString('base64')}`;
}

function stripXSSIPrefix(text) {
  let t = String(text == null ? '' : text).trim();
  if (t.startsWith(")]}'")) t = t.slice(4).trim();
  return t;
}

function decodedChallengeText(raw) {
  const cleaned = stripXSSIPrefix(raw);
  try {
    const outer = JSON.parse(cleaned);
    if (Array.isArray(outer) && outer.length > 1 && typeof outer[1] === 'string' && outer[1]) {
      const decoded = Buffer.from(outer[1], 'base64');
      const shifted = Buffer.from(decoded.map((b) => (b + 97) & 0xff));
      const text = shifted.toString('utf8');
      if (text) return text;
    }
  } catch { /* fall through */ }
  return cleaned;
}

function firstNonEmptyString(v) {
  if (typeof v === 'string' && v.length) return v;
  if (Array.isArray(v)) {
    for (const item of v) if (typeof item === 'string' && item.length) return item;
  }
  return '';
}

function parseChallenge(raw) {
  const cleaned = stripXSSIPrefix(raw);
  let outer;
  try { outer = JSON.parse(cleaned); } catch { throw invalidChallenge('响应不是 JSON 数组'); }
  if (!Array.isArray(outer)) throw invalidChallenge('响应不是 JSON 数组');
  let fields;
  if (outer.length > 1 && typeof outer[1] === 'string' && outer[1]) {
    let decoded;
    try { decoded = Buffer.from(outer[1], 'base64'); } catch { throw invalidChallenge('Challenge Base64 无效'); }
    const shifted = Buffer.from(decoded.map((b) => (b + 97) & 0xff));
    let inner;
    try { inner = JSON.parse(shifted.toString('utf8')); } catch { throw invalidChallenge('解码后的 Challenge 不是 JSON 数组'); }
    if (!Array.isArray(inner)) throw invalidChallenge('解码后的 Challenge 不是 JSON 数组');
    fields = inner;
  } else if (Array.isArray(outer[0]) && outer[0].length) {
    fields = outer[0];
  } else {
    throw invalidChallenge('响应缺少 Challenge 载荷');
  }
  if (fields.length < 6) throw invalidChallenge(`Challenge 字段数量不足（${fields.length}）`);
  const challengeID = typeof fields[0] === 'string' ? fields[0] : '';
  const inlineScript = firstNonEmptyString(fields[1]);
  const rawPath = firstNonEmptyString(fields[2]);
  let scriptURL = null;
  if (rawPath) {
    try { scriptURL = new URL(rawPath.startsWith('https:') ? rawPath : 'https:' + rawPath); } catch { scriptURL = null; }
  }
  const scriptDigest = typeof fields[3] === 'string' ? fields[3] : '';
  const bytecode = typeof fields[4] === 'string' ? fields[4] : '';
  const entryGlobal = typeof fields[5] === 'string' ? fields[5] : '';
  const bootstrapPayload = fields.length > 7 && typeof fields[7] === 'string' ? fields[7] : '';
  if (!scriptDigest || !bytecode || !entryGlobal) throw invalidChallenge('Challenge 缺少解释器摘要、程序或全局入口名');
  return { challengeID, inlineScript, scriptURL, scriptDigest, bytecode, entryGlobal, bootstrapPayload };
}

function decodeBootstrapFlags(rawPayload) {
  const empty = { ids: [], buckets: [], persistedToken: null };
  const trimmed = String(rawPayload || '').trim();
  if (!trimmed) return empty;
  let root;
  try { root = JSON.parse(trimmed); } catch { return empty; }
  if (!Array.isArray(root)) return empty;
  const persistedToken = root.length > 4 && typeof root[4] === 'string' && root[4] ? root[4] : null;
  const rawPairs = root.length > 5 && Array.isArray(root[5]) ? root[5] : [];
  const pairs = [];
  for (const entry of rawPairs) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    if (typeof entry[0] !== 'number' || typeof entry[1] !== 'number') continue;
    pairs.push({ id: entry[0], bucket: entry[1] <= 53 ? 1 : 2 });
  }
  const ordered = pairs.filter((p) => p.bucket === 1).concat(pairs.filter((p) => p.bucket === 2));
  return { ids: ordered.map((p) => p.id), buckets: ordered.map((p) => p.bucket), persistedToken };
}

function writeVarint(value, chunks) {
  let v = BigInt(value);
  while (v >= 0x80n) { chunks.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
  chunks.push(Number(v));
}
function writeVarintField(fieldNumber, value, chunks) {
  writeVarint(BigInt(fieldNumber) << 3n, chunks);
  writeVarint(BigInt(value), chunks);
}
function writeBytesField(fieldNumber, bytes, chunks) {
  writeVarint((BigInt(fieldNumber) << 3n) | 2n, chunks);
  writeVarint(BigInt(bytes.length), chunks);
  for (const b of bytes) chunks.push(b);
}

function serializeLoggingContextExtension(raw) {
  const cleaned = stripXSSIPrefix(raw);
  let parsed;
  try { parsed = JSON.parse(cleaned); } catch { throw invalidChallenge('GetLoggingContext 响应不是 JSON 数组'); }
  if (!Array.isArray(parsed)) throw invalidChallenge('GetLoggingContext 响应不是 JSON 数组');
  const chunks = [];
  parsed.forEach((item, index) => {
    const fieldNumber = BigInt(index + 1);
    if (item === null || item === undefined) return;
    if (typeof item === 'string') { writeBytesField(fieldNumber, Buffer.from(item, 'utf8'), chunks); return; }
    if (typeof item === 'boolean') { writeVarintField(fieldNumber, item ? 1 : 0, chunks); return; }
    if (typeof item === 'number') {
      if (!Number.isInteger(item)) throw invalidChallenge(`GetLoggingContext 包含非整型数值字段（位置 ${fieldNumber}）`);
      writeVarintField(fieldNumber, BigInt(item), chunks);
      return;
    }
    // arrays / objects are skipped
  });
  return Buffer.from(chunks);
}

function toInt64(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return parseInt(v.trim(), 10);
  return null;
}

function parsePendingTerms(raw) {
  let parsed;
  try { parsed = JSON.parse(stripXSSIPrefix(raw)); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length <= 6) return null;
  const f5 = parsed[5]; const f6 = parsed[6];
  if (f5 === null || f5 === undefined || f6 === null || f6 === undefined) return null;
  let accepted;
  if (typeof f5 === 'boolean') accepted = f5;
  else if (toInt64(f5) !== null) accepted = toInt64(f5) !== 0;
  else return null;
  if (accepted) return null;
  const primaryVersion = toInt64(f6);
  if (primaryVersion === null || primaryVersion < 0) return null;
  const secondary = parsed.length > 14 ? toInt64(parsed[14]) : null;
  const secondaryVersion = secondary !== null && secondary > 0 ? secondary : null;
  const onboardingCode = (parsed.length > 9 && parsed[9] !== null && parsed[9] !== undefined) ? toInt64(parsed[9]) : null;
  const surface = (onboardingCode === null || onboardingCode === 0) ? 5 : 1;
  const signingPlaintext = `accept_terms ${primaryVersion} ${secondaryVersion === null ? 0 : secondaryVersion} 0 ${surface}`;
  return {
    primaryVersion,
    secondaryVersion,
    surface,
    signingPlaintext,
    signingDigest: util.sha256Hex(signingPlaintext),
    payloadJson(proof = null) {
      return encodeTermsAcceptancePayload(primaryVersion, secondaryVersion, surface, proof);
    },
  };
}

function encodeTermsAcceptancePayload(primaryVersion, secondaryVersion, surface, proof = null) {
  const trimmedProof = typeof proof === 'string' ? proof.trim() : '';
  const entries = [
    [0, 'users/me'],
    [2, primaryVersion > 0 ? primaryVersion : null],
    [5, 1],
    [6, secondaryVersion !== null && secondaryVersion !== undefined && secondaryVersion > 0 ? secondaryVersion : null],
    [8, surface],
    [11, trimmedProof ? trimmedProof : null],
  ];
  let maxIndex = -1;
  for (const [i, v] of entries) if (v !== null) maxIndex = Math.max(maxIndex, i);
  if (maxIndex < 0) return Buffer.from('[]', 'utf8');
  const slots = new Array(maxIndex + 1).fill(null);
  for (const [i, v] of entries) if (v !== null && i <= maxIndex) slots[i] = v;
  return Buffer.from(JSON.stringify(slots), 'utf8');
}

function buildTermsAcceptancePayload(raw, proof = null) {
  const pending = parsePendingTerms(raw);
  return pending ? pending.payloadJson(proof) : null;
}

function authUserIndexInUrl(urlObj) {
  if (!urlObj || urlObj.hostname !== 'aistudio.google.com') return null;
  const segs = urlObj.pathname.split('/').filter(Boolean);
  if (segs[0] === 'prompts') return '0';
  if (segs.length >= 3 && segs[0] === 'u' && segs[2] === 'prompts') return /^\d+$/.test(segs[1]) ? segs[1] : null;
  return null;
}

function temporaryChatURL(authUserIndex = '0') {
  const raw = String(authUserIndex == null ? '' : authUserIndex).trim();
  const index = /^\d+$/.test(raw) ? parseInt(raw, 10) : 0;
  const p = index === 0 ? '/prompts/new_chat' : `/u/${index}/prompts/new_chat`;
  return `https://aistudio.google.com${p}?temporary=true&model=${BOOTSTRAP_MODEL}`;
}

function extractPageMetadata(html, finalURLString, cookieBatches = []) {
  const text = String(html || '');
  const apiMatch = text.match(/"WIu0Nc":"([^"]{10,256})"/);
  const apiKey = apiMatch ? apiMatch[1] : '';
  const emailMatch = text.match(/"oPEP7c":"([^"@\s]+@[^"\s]+)"/);
  let rawEmail = emailMatch ? emailMatch[1] : '';
  if (rawEmail.length > 160 || rawEmail.endsWith('.gserviceaccount.com')) rawEmail = '';
  let finalURL;
  try { finalURL = new URL(finalURLString); } catch { finalURL = new URL('https://aistudio.google.com/prompts/new_chat'); }
  const urlIndex = authUserIndexInUrl(finalURL);
  const htmlMatch = text.match(/"QrtxK":(?:"(\d+)"|(\d+))/);
  const htmlIndex = htmlMatch ? (htmlMatch[1] || htmlMatch[2]) : null;
  const authUserIndex = htmlIndex || urlIndex || null;
  return { apiKey, email: rawEmail, authUserIndex, finalURL: finalURL.href, cookieBatches };
}

function isGoogleAccountsHost(host) {
  const lower = String(host || '').toLowerCase();
  if (lower === 'accounts.google.com') return true;
  if (!lower.startsWith('accounts.google.')) return false;
  const suffix = lower.slice('accounts.google.'.length);
  const parts = suffix.split('.');
  if (parts.length < 1 || parts.length > 2) return false;
  return parts.every((p) => p.length >= 2 && p.length <= 3 && /^[a-z]+$/.test(p));
}

// ---------------- Cookie header parsing (Set-Cookie) ----------------

function parseSetCookie(header, defaultHost) {
  const parts = String(header || '').split(';');
  if (!parts.length) return null;
  const nv = parts.shift();
  const eq = nv.indexOf('=');
  if (eq <= 0) return null;
  const name = nv.slice(0, eq).trim();
  const value = nv.slice(eq + 1).trim();
  if (!name) return null;
  let domain = defaultHost;
  let cookiePath = '/';
  let expiresAt = null;
  let maxAge = null;
  let isSecure = false; let isHTTPOnly = false;
  for (const attrRaw of parts) {
    const attr = attrRaw.trim();
    const idx = attr.indexOf('=');
    const k = (idx < 0 ? attr : attr.slice(0, idx)).trim().toLowerCase();
    const v = idx < 0 ? '' : attr.slice(idx + 1).trim();
    if (k === 'domain' && v) domain = v;
    else if (k === 'path' && v) cookiePath = v;
    else if (k === 'expires' && v) { const t = Date.parse(v); if (Number.isFinite(t)) expiresAt = Math.floor(t / 1000); }
    else if (k === 'max-age' && v && /^-?\d+$/.test(v)) maxAge = parseInt(v, 10);
    else if (k === 'secure') isSecure = true;
    else if (k === 'httponly') isHTTPOnly = true;
  }
  if (maxAge !== null) expiresAt = Math.floor(Date.now() / 1000) + maxAge;
  return { name, value, domain, path: cookiePath, expiresAt, isSecure, isHTTPOnly };
}

function parseSetCookies(setCookieHeaders, defaultHost) {
  const out = [];
  for (const h of setCookieHeaders || []) {
    const c = parseSetCookie(h, defaultHost);
    if (c) out.push(c);
  }
  return out;
}

function cookieHeaderFor(session, targetURL) {
  const host = new URL(targetURL).hostname;
  const u = new URL(targetURL);
  const cookies = effectiveCookies(session, host, u.pathname + u.search);
  return { cookies, header: cookies.map((c) => `${c.name}=${c.value}`).join('; ') };
}

function buildRPCHeaders(session, targetURL, apiKey, visitID, userAgent, loggingExtensionHeader = null) {
  const { cookies, header } = cookieHeaderFor(session, targetURL);
  const sapisid = sapisidValues(cookies);
  if (!sapisid) return null;
  const headers = {
    'content-type': 'application/json+protobuf',
    'accept': '*/*',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-site',
    'x-user-agent': 'grpc-web-javascript/0.1',
    'x-goog-api-key': apiKey || DEFAULT_SITE_API_KEY,
    'x-goog-authuser': session.authUserIndex || '0',
    'authorization': computeSAPISIDAuthorization(sapisid),
    'cookie': header,
    'origin': ORIGIN,
    'referer': `${ORIGIN}/`,
    'user-agent': userAgent || USER_AGENT,
  };
  if (visitID) headers['x-aistudio-visit-id'] = visitID;
  if (loggingExtensionHeader) headers['x-goog-ext-519733851-bin'] = loggingExtensionHeader;
  return headers;
}

async function postRPC(url, body, headers, timeoutMs) {
  const res = await proxyFetch(url, {
    method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
  });
  const ab = Buffer.from(await res.arrayBuffer());
  return { status: res.status, data: ab, text: ab.toString('utf8'), setCookies: typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [] };
}

function classifyRPCError(endpoint, statusCode, rawText) {
  const failure = new MakerSuiteHTTPError(statusCode, rawText);
  switch (failure.kind) {
    case 'unsupportedRegion': return waaError('unsupportedRegion', failure.message, { detail: failure.message });
    case 'verificationRequired': return waaError('verificationRequired', failure.message);
    case 'authentication': return waaError('authRequired', failure.message);
    default: return waaError('httpFailure', `${endpoint} 返回 HTTP ${statusCode}：${failure.message}`, { endpoint, statusCode, detail: failure.message });
  }
}

// ---------------- WAANetworkClient ----------------

async function fetchPageMetadata(session, userAgent, onResponseCookies) {
  const authIdx = session.authUserIndex || '0';
  let targetURL = temporaryChatURL(authIdx);
  let working = { cookies: Array.isArray(session.cookies) ? session.cookies.slice() : [] };
  const cookieBatches = [];
  for (let i = 0; i < 5; i++) {
    const { header } = cookieHeaderFor(working, targetURL);
    const headers = {
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'User-Agent': userAgent || USER_AGENT,
      'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'none',
    };
    if (header) headers['Cookie'] = header;
    const res = await proxyFetch(targetURL, { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(15000) });
    const data = Buffer.from(await res.arrayBuffer());
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    if (setCookies.length) {
      const batch = { url: targetURL, headers: Object.fromEntries(res.headers.entries()), setCookies };
      cookieBatches.push(batch);
      const u = new URL(targetURL);
      const parsed = parseSetCookies(setCookies, u.hostname);
      const update = mergeResponseCookies(working.cookies, parsed);
      if (update) working.cookies = update.merged;
      if (onResponseCookies) await onResponseCookies(batch);
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (location) {
        let next;
        try { next = new URL(location, targetURL); } catch { next = null; }
        if (next) {
          const host = next.hostname.toLowerCase();
          if (isGoogleAccountsHost(host)) throw waaError('authRequired', '当前账号登录已失效，请重新登录 Google 账号。');
          if (host === 'aistudio.google.com' && next.pathname.includes('/available-regions')) {
            throw waaError('unsupportedRegion', 'Google AI Studio 不支持当前出口 IP 所在地区。上游调用已暂停，请检查出口网络后在「概览」恢复调用。', { detail: '当前出口地区不受支持' });
          }
          if (host !== 'aistudio.google.com') {
            throw waaError('httpFailure', `AI Studio 页面 返回 HTTP ${res.status}：跳转到未支持域名：${host}`, { endpoint: 'AI Studio 页面', statusCode: res.status, detail: `跳转到未支持域名：${host}` });
          }
          targetURL = next.href;
          continue;
        }
      }
    }
    if (res.status !== 200) {
      throw waaError('httpFailure', `AI Studio 页面 返回 HTTP ${res.status}：无法加载页面元数据`, { endpoint: 'AI Studio 页面', statusCode: res.status, detail: '无法加载页面元数据' });
    }
    return extractPageMetadata(data.toString('utf8'), targetURL, cookieBatches);
  }
  throw waaError('httpFailure', 'AI Studio 页面 返回 HTTP 310：重定向次数过多', { endpoint: 'AI Studio 页面', statusCode: 310, detail: '重定向次数过多' });
}

async function fetchLoggingContext(session, apiKey, visitID, userAgent, onResponseCookies) {
  const headers = buildRPCHeaders(session, LOGGING_CONTEXT_URL, apiKey, visitID, userAgent);
  if (!headers) throw waaError('notSignedIn', '该账号尚未登录 Google AI Studio，请先网页登录或导入 Cookie。');
  const r = await postRPC(LOGGING_CONTEXT_URL, Buffer.from('[]', 'utf8'), headers, 12000);
  if (r.setCookies.length) {
    if (onResponseCookies) await onResponseCookies({ url: LOGGING_CONTEXT_URL, headers: { 'set-cookie': r.setCookies.join('\n') }, setCookies: r.setCookies });
  }
  if (r.status !== 200) throw classifyRPCError('GetLoggingContext', r.status, r.text);
  const encoded = serializeLoggingContextExtension(r.text);
  const pendingTerms = parsePendingTerms(r.text);
  return { extensionHeader: encoded.toString('base64'), pendingTerms, setCookies: r.setCookies };
}

async function submitAcceptTerms(session, apiKey, visitID, body, userAgent, onResponseCookies, loggingExtensionHeader = null) {
  const headers = buildRPCHeaders(session, ACCEPT_TERMS_URL, apiKey, visitID, userAgent, loggingExtensionHeader);
  if (!headers) throw waaError('notSignedIn', '该账号尚未登录 Google AI Studio，请先网页登录或导入 Cookie。');
  const r = await postRPC(ACCEPT_TERMS_URL, body, headers, 12000);
  if (r.setCookies.length) {
    if (onResponseCookies) await onResponseCookies({ url: ACCEPT_TERMS_URL, headers: { 'set-cookie': r.setCookies.join('\n') }, setCookies: r.setCookies });
  }
  if (r.status !== 200) throw classifyRPCError('AcceptTerms', r.status, r.text);
  return { setCookies: r.setCookies };
}

async function createChallenge(session, refresh, userAgent, onResponseCookies, onRawExchange) {
  const headers = buildRPCHeaders(session, CREATE_URL, WAA_API_KEY, null, userAgent);
  if (!headers) throw waaError('notSignedIn', '该账号尚未登录 Google AI Studio，请先网页登录或导入 Cookie。');
  const payload = [WAA_REQUEST_KEY];
  if (refresh && refresh.hash && refresh.previousSnapshot) {
    payload.push(refresh.hash);
    payload.push(refresh.previousSnapshot);
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const startedAt = Date.now();
  let r;
  let rawText = ''; let decodedText = '';
  try {
    r = await postRPC(CREATE_URL, body, headers, 15000);
    rawText = r.text;
    decodedText = decodedChallengeText(rawText);
  } catch (e) {
    if (onRawExchange) await onRawExchange({
      statusCode: 0, elapsedMs: Math.max(0, Date.now() - startedAt), requestBody: body.toString('utf8'),
      rawResponseBody: '', decodedResponseBody: '', errorMessage: e.message,
    });
    throw e;
  }
  if (r.setCookies.length) {
    if (onResponseCookies) await onResponseCookies({ url: CREATE_URL, headers: { 'set-cookie': r.setCookies.join('\n') }, setCookies: r.setCookies });
  }
  if (r.status !== 200) {
    const error = classifyRPCError('Waa/Create', r.status, rawText);
    if (onRawExchange) await onRawExchange({
      statusCode: r.status, elapsedMs: Math.max(0, Date.now() - startedAt), requestBody: body.toString('utf8'),
      rawResponseBody: rawText, decodedResponseBody: decodedText, errorMessage: error.message,
    });
    throw error;
  }
  try {
    const challenge = parseChallenge(rawText);
    if (onRawExchange) await onRawExchange({
      statusCode: r.status, elapsedMs: Math.max(0, Date.now() - startedAt), requestBody: body.toString('utf8'),
      rawResponseBody: rawText, decodedResponseBody: decodedText, errorMessage: null,
    });
    return { challenge, setCookies: r.setCookies };
  } catch (error) {
    if (onRawExchange) await onRawExchange({
      statusCode: r.status, elapsedMs: Math.max(0, Date.now() - startedAt), requestBody: body.toString('utf8'),
      rawResponseBody: rawText, decodedResponseBody: decodedText, errorMessage: error.message,
    });
    throw error;
  }
}

class WAAInterpreterCache {
  constructor(cacheDir) {
    this.memory = new Map();
    this.cacheDir = cacheDir || null;
  }
  _file(hash) {
    if (!this.cacheDir) return null;
    const safe = String(hash || '').replace(/[^A-Za-z0-9_-]/g, '');
    if (!safe) return null;
    return path.join(this.cacheDir, `${safe}.js`);
  }
  load(hash) {
    if (this.memory.has(hash)) return this.memory.get(hash);
    const file = this._file(hash);
    if (!file) return null;
    try {
      const data = fs.readFileSync(file);
      if (util.sha256Base64URL(data) !== hash) return null;
      const text = data.toString('utf8');
      this.memory.set(hash, text);
      return text;
    } catch { return null; }
  }
  store(source, hash) {
    const data = Buffer.from(source, 'utf8');
    if (util.sha256Base64URL(data) !== hash) return;
    this.memory.set(hash, source);
    const file = this._file(hash);
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    } catch { /* cache write failures are non-fatal */ }
  }
}

async function loadInterpreter(challenge, session, userAgent, cache) {
  if (challenge.inlineScript) {
    const actual = util.sha256Base64URL(Buffer.from(challenge.inlineScript, 'utf8'));
    if (actual !== challenge.scriptDigest) {
      throw waaError('scriptDigestMismatch', `WAA 解释器摘要校验失败（期望 ${challenge.scriptDigest.slice(0, 12)}，实际 ${actual.slice(0, 12)}）。`, { expected: challenge.scriptDigest, actual });
    }
    cache.store(challenge.inlineScript, challenge.scriptDigest);
    return challenge.inlineScript;
  }
  const cached = cache.load(challenge.scriptDigest);
  if (cached) return cached;
  if (!challenge.scriptURL) throw invalidChallenge('缺少 WAA 解释器下载地址');
  const url = challenge.scriptURL;
  const { header } = cookieHeaderFor(session, url.href);
  const headers = {
    'Accept': '*/*', 'Referer': `${ORIGIN}/`, 'User-Agent': userAgent || USER_AGENT,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Sec-Fetch-Dest': 'script', 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Site': 'same-site',
  };
  if (header) headers['Cookie'] = header;
  const res = await proxyFetch(url.href, { method: 'GET', headers, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  if (res.status !== 200) {
    throw waaError('httpFailure', `WAA 解释器 返回 HTTP ${res.status}：下载失败`, { endpoint: 'WAA 解释器', statusCode: res.status, detail: '下载失败' });
  }
  const data = Buffer.from(await res.arrayBuffer());
  const actual = util.sha256Base64URL(data);
  if (actual !== challenge.scriptDigest) {
    throw waaError('scriptDigestMismatch', `WAA 解释器摘要校验失败（期望 ${challenge.scriptDigest.slice(0, 12)}，实际 ${actual.slice(0, 12)}）。`, { expected: challenge.scriptDigest, actual });
  }
  const source = data.toString('utf8');
  cache.store(source, challenge.scriptDigest);
  return source;
}

// ---------------- WAAShellBridge scripts ----------------

// The WAA interpreter creates a helper iframe with the root-relative path /app/_/bscframe, so the
// shell document must live on the AI Studio origin. Like the mobile WAAShellBridge
// (WKWebView.loadHTMLString(_:baseURL:) / WebView.loadDataWithBaseURL), the shell HTML is served at the
// *normal temporary chat URL* so window.location.href matches what Google expects; only the iframe
// path is bscframe.
const SHELL_URL = 'https://aistudio.google.com/app/_/bscframe';

const SHELL_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Google AI Studio</title></head>
<body><ms-prompt-box><textarea id="gg-prompt-input"></textarea></ms-prompt-box></body>
</html>`;

// Fallback served for the helper iframe when Google's real bscframe cannot be used.
const FRAME_SHELL_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>bscframe</title></head>
<body></body>
</html>`;

function shellPageURL(authUserIndex = '0') {
  return temporaryChatURL(authUserIndex);
}

function isShellPageURL(url) {
  try {
    const u = new URL(String(url));
    if (u.hostname !== 'aistudio.google.com') return false;
    return /^\/(u\/\d+\/)?prompts\/new_chat$/.test(u.pathname);
  } catch { return false; }
}

function isBscframeURL(url) {
  try {
    const u = new URL(String(url));
    return u.hostname === 'aistudio.google.com' && u.pathname.startsWith('/app/_/bscframe');
  } catch { return false; }
}


function reportingFailures(body) {
  return `const localFailure = {};
let failureCode;
const failBridge = code => { failureCode = code; return localFailure; };
try {
${body}
} catch (error) {
    if (error === localFailure) return { ggWAAError: failureCode };
    const info = { ggWAAError: "exception" };
    try {
        const name = error && error.name;
        if (["Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "EvalError",
             "URIError", "SecurityError", "InvalidStateError", "NotSupportedError"].includes(name)) {
            info.name = name;
        }
        for (const key of ["line", "column"]) {
            const value = error && error[key];
            if (Number.isSafeInteger(value) && value > 0) info[key] = value;
        }
        if (error && typeof error.message === "string" && error.message) info.message = error.message.slice(0, 400);
        if (error && typeof error.stack === "string" && error.stack) info.stack = error.stack.slice(0, 1200);
    } catch (_) {}
    return info;
}
`;
}

const INIT_VM_BODY = String.raw`
    if (typeof Object.hasOwn !== "function") {
        Object.defineProperty(Object, "hasOwn", {
            value: function (target, property) {
                if (target === null || target === undefined) {
                    throw new TypeError("Cannot convert undefined or null to object");
                }
                return Object.prototype.hasOwnProperty.call(Object(target), property);
            },
            configurable: true,
            writable: true
        });
    }
    if (window.__waaVM && typeof window.__waaVM.shutdown === "function") {
        try { window.__waaVM.shutdown(); } catch (_) {}
    }
    window.__waaVM = null;

    const digest = String(scriptDigest || "");
    const entry = String(entryGlobal || "");
    if (!entry) throw failBridge("missingEntry");

    if (window.__waaScriptDigest !== digest || !window[entry] || typeof window[entry].a !== "function") {
        const source = String(interpreterSource || "");
        if (!source) throw failBridge("emptySource");
        const script = document.createElement("script");
        script.textContent = source;
        (document.head || document.documentElement).appendChild(script);
        script.remove();
        window.__waaScriptDigest = digest;
    }

    const holder = window[entry];
    if (!holder || typeof holder.a !== "function") {
        throw failBridge("missingInitializer");
    }

    const bootstrapFlags = [
        Array.isArray(flagIDs) ? flagIDs : [],
        Array.isArray(flagBuckets) ? flagBuckets : []
    ];
    const initialState = (typeof persistedToken === "string" && persistedToken.length > 0) ? persistedToken : undefined;
    const noop = function () {};
    const loggers = [noop, noop, noop, noop];

    await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                reject(failBridge("timeout"));
            }
        }, 15000);
        try {
            holder.a(
                String(bytecode || ""),
                function (snapshotFn, shutdownFn) {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    if (typeof snapshotFn !== "function") {
                        reject(failBridge("missingSnapshot"));
                        return;
                    }
                    window.__waaVM = {
                        snapshot: snapshotFn,
                        shutdown: typeof shutdownFn === "function" ? shutdownFn : null
                    };
                    resolve(true);
                },
                true,
                undefined,
                noop,
                bootstrapFlags,
                initialState,
                false,
                loggers
            );
        } catch (err) {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                reject(err);
            }
        }
    });
    return { ok: true };
`;

const SNAPSHOT_BODY = String.raw`
    const vm = window.__waaVM;
    if (!vm || typeof vm.snapshot !== "function") {
        throw failBridge("notReady");
    }
    const field = document.getElementById("gg-prompt-input") || document.querySelector("ms-prompt-box textarea");
    const digestText = (typeof digest === "string" && digest.length > 0) ? digest : "";
    const nextSample = (typeof promptSample === "string") ? promptSample : "";
    if (field && (digestText.length > 0 || nextSample.length > 0)) {
        const sampleText = nextSample.length > 0 ? nextSample : "hi";
        try { field.focus(); } catch (_) {}
        // Use the native value setter so frameworks observing the property see a real edit.
        try {
            const proto = Object.getPrototypeOf(field);
            const desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
            if (desc && typeof desc.set === "function") desc.set.call(field, sampleText);
            else field.value = sampleText;
        } catch (_) {
            field.value = sampleText;
        }
        try {
            field.dispatchEvent(new window.KeyboardEvent("keydown", { bubbles: true, key: "a", code: "KeyA" }));
        } catch (_) {}
        try {
            field.dispatchEvent(new window.InputEvent("input", { bubbles: true, inputType: "insertText", data: sampleText }));
        } catch (_) {
            field.dispatchEvent(new window.Event("input", { bubbles: true }));
        }
        try {
            field.dispatchEvent(new window.KeyboardEvent("keyup", { bubbles: true, key: "a", code: "KeyA" }));
        } catch (_) {}
        field.dispatchEvent(new window.Event("change", { bubbles: true }));
    }
    const binding = digestText ? { content: digestText } : undefined;
    try {
        const proof = await new Promise((resolve, reject) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    reject(failBridge("timeout"));
                }
            }, 15000);
            try {
                vm.snapshot(
                    function (value) {
                        if (settled) return;
                        settled = true;
                        clearTimeout(timer);
                        resolve(String(value || ""));
                    },
                    [binding, undefined, undefined, undefined]
                );
            } catch (err) {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(err);
                }
            }
        });
        return proof;
    } finally {
        if (field && field.value !== "") {
            field.value = "";
        }
    }
`;

const SHUTDOWN_SCRIPT = String.raw`
    if (window.__waaVM && typeof window.__waaVM.shutdown === "function") {
        try { window.__waaVM.shutdown(); } catch (_) {}
    }
    window.__waaVM = null;
    return true;
`;

const initVMScript = reportingFailures(INIT_VM_BODY);
const snapshotScript = reportingFailures(SNAPSHOT_BODY);

module.exports = {
  DEFAULT_SITE_API_KEY, ORIGIN, USER_AGENT, BOOTSTRAP_MODEL, CHROME_VERSION, userAgentMetadata,
  CREATE_URL, LOGGING_CONTEXT_URL, ACCEPT_TERMS_URL, WAA_REQUEST_KEY, WAA_API_KEY, VM_LIFETIME_MS,
  waaError, makeVisitToken, stripXSSIPrefix, decodedChallengeText, parseChallenge, decodeBootstrapFlags,
  serializeLoggingContextExtension, parsePendingTerms, encodeTermsAcceptancePayload, buildTermsAcceptancePayload, extractPageMetadata, isGoogleAccountsHost,
  parseSetCookie, parseSetCookies, cookieHeaderFor, buildRPCHeaders,
  fetchPageMetadata, fetchLoggingContext, submitAcceptTerms, createChallenge,
  WAAInterpreterCache, loadInterpreter, temporaryChatURL, authUserIndexInUrl,
  SHELL_URL, SHELL_HTML, FRAME_SHELL_HTML, shellPageURL, isShellPageURL, isBscframeURL,
  initVMScript, snapshotScript, SHUTDOWN_SCRIPT,
};
