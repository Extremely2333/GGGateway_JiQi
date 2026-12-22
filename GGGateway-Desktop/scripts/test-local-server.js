'use strict';
// Standalone smoke test for LocalHTTPServer (no Electron required):
//   node scripts/test-local-server.js
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
const util = require('../src/main/util');
const { LocalHTTPServer, canonicalPath, parseGeminiAction, isWebOrigin, isAllowedHost, browserOrigin } = require('../src/main/gateway/localServer');
const { AccountPool } = require('../src/main/gateway/accounts');
const { SharedKeyStore } = require('../src/main/gateway/sharedKeys');
const { InvocationStore } = require('../src/main/services/invocations');
const { RawTrafficStore } = require('../src/main/services/rawtraffic');
const { RequestReplayStore } = require('../src/main/gateway/replay');
const { GeminiDecodedChunk, GeminiPart } = require('../src/main/gateway/wire');
const { normalizeConfig } = require('../src/main/config');
const { mkError } = require('../src/main/gateway/upstream');

function makeChunk(text, extra = {}) {
  const c = new GeminiDecodedChunk();
  if (text !== null) { const p = new GeminiPart(); p.text = text; c.parts.push(p); }
  c.hasCandidate = true;
  Object.assign(c, extra);
  return c;
}

const usage = (p, c) => ({ promptTokenCount: p, candidatesTokenCount: c, thoughtsTokenCount: 0, cachedContentTokenCount: 0, totalTokenCount: p + c, toolUsePromptTokenCount: 0 });

let offlineError = null;
let streamDelayMs = 0;
let delayError = null;
const upstream = {
  enabled: false,
  calls: [],
  setNetworkingEnabled(v) { this.enabled = !!v; },
  cancelActiveCallsForServiceStop() {},
  async fetchBenefitTier() { return null; },
  async fetchModelCatalog() { return []; },
  async *streamGenerateContent(params) {
    this.calls.push(params);
    if (!this.enabled) throw mkError('serviceNotRunning');
    if (offlineError) { const e = offlineError; offlineError = null; throw e; }
    const last = params.geminiBody.contents[params.geminiBody.contents.length - 1];
    const text = last && last.parts && last.parts[0] && typeof last.parts[0].text === 'string' ? last.parts[0].text : '';
    if (text.includes('FAIL')) throw mkError('notSignedIn');
    if (streamDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, streamDelayMs));
    if (delayError) { const e = delayError; delayError = null; throw e; }
    if (params.capture) { params.capture.beginAttempt(); params.capture.setWireBody('{"mockWire":true}'); params.capture.appendUpstreamData(Buffer.from(')]}\'\nmock-raw-upstream')); }
    const emit = (c) => { params.trace.observe(c); return c; };
    yield emit(makeChunk('Hello', { usageMetadata: usage(5, 2) }));
    yield emit(makeChunk(' world', { usageMetadata: usage(5, 4) }));
    yield emit(makeChunk(null, { finishReason: 'STOP', usageMetadata: usage(5, 6) }));
  },
};

function req(port, { method = 'GET', path: p = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: Object.assign(body != null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}, headers) }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    if (body != null) r.write(body);
    r.end();
  });
}

async function main() {
  // ---------- pure helpers ----------
  assert.strictEqual(canonicalPath('//v1//chat/completions/', true), '/v1/chat/completions');
  assert.strictEqual(canonicalPath('/v1beta/models/gemini-3.8-flash:streamGenerateContent', true), '/v1beta/models/gemini-3.8-flash:streamGenerateContent');
  assert.strictEqual(canonicalPath('/api/models/gemini-3.8-flash:generateContent', true), '/v1beta/models/gemini-3.8-flash:generateContent');
  assert.strictEqual(canonicalPath('/v1/models', true), '/v1/models');
  assert.strictEqual(canonicalPath('/v1beta/models', true), '/v1beta/models');
  assert.strictEqual(canonicalPath('//v1beta//models/', true), '/v1beta/models');
  assert.strictEqual(canonicalPath('/x/chat/completions', false), '/x/chat/completions');
  assert.deepStrictEqual(parseGeminiAction('/v1beta/models/gemini-3.8-flash:streamGenerateContent'), { model: 'gemini-3.8-flash', isStream: true });
  assert.strictEqual(parseGeminiAction('/v1beta/models/a/b:generateContent'), null);
  assert.strictEqual(isWebOrigin('https://example.com'), true);
  assert.strictEqual(isWebOrigin('https://example.com/path'), false);
  assert.strictEqual(isWebOrigin('null'), false);
  assert.strictEqual(isAllowedHost('127.0.0.1:18080', 18080, false), true);
  assert.strictEqual(isAllowedHost('localhost:18080', 18080, false), true);
  assert.strictEqual(isAllowedHost('192.168.1.5:18080', 18080, false), false);
  assert.strictEqual(isAllowedHost('192.168.1.5:18080', 18080, true), true);
  assert.strictEqual(browserOrigin({ host: '127.0.0.1:18080' }, '1.1', 18080, false, false), null);
  assert.strictEqual(browserOrigin({ host: '127.0.0.1:18080', origin: 'http://127.0.0.1:18080' }, '1.1', 18080, false, false), null);
  assert.throws(() => browserOrigin({ host: '127.0.0.1:18080', origin: 'https://evil.example' }, '1.1', 18080, false, false), /Cross-origin/);
  // Cloudflare tunnel requests arrive from loopback with the public hostname in Host.
  assert.throws(() => browserOrigin({ host: 'gg.example.com' }, '1.1', 18080, true, false), /Only loopback hosts/);
  assert.strictEqual(browserOrigin({ host: 'gg.example.com' }, '1.1', 18080, true, false, { tunnelEnabled: true, tunnelHostnames: ['gg.example.com'] }), null);
  assert.strictEqual(browserOrigin({ host: 'gg.example.com:443' }, '1.1', 18080, true, false, { tunnelEnabled: true, tunnelHostnames: ['gg.example.com'] }), null);
  assert.throws(() => browserOrigin({ host: 'other.example.com' }, '1.1', 18080, true, false, { tunnelEnabled: true, tunnelHostnames: ['gg.example.com'] }), /Only loopback hosts/);
  assert.strictEqual(browserOrigin({ host: 'gg.example.com' }, '1.1', 18080, true, false, { tunnelEnabled: true, tunnelHostnames: [] }), null);
  assert.throws(() => browserOrigin({ host: 'bad host!' }, '1.1', 18080, true, false, { tunnelEnabled: true, tunnelHostnames: [] }), /Only loopback hosts/);
  assert.strictEqual(browserOrigin({ host: 'gg.example.com', origin: 'https://gg.example.com' }, '1.1', 18080, true, false, { tunnelEnabled: true, tunnelHostnames: ['gg.example.com'] }), null);
  console.log('helpers OK');

  // ---------- server ----------
  let config = normalizeConfig({ port: 18981, bindIPv6Loopback: false, rawCaptureEnabled: false });
  const pool = new AccountPool({ accounts: [], persist() {}, onChange() {} });
  const invocations = new InvocationStore({ persist() {}, records: [] });
  const rawTraffic = new RawTrafficStore({ persist() {}, captures: [] });
  const replayStore = new RequestReplayStore();
  const sharedKeys = new SharedKeyStore([], () => {});
  const quota = require('../src/main/services/quota');
  const quotaStore = new quota.ModelQuotaStore({ persist() {}, state: {} });
  const logs = [];
  const logger = { info: (c, m) => logs.push(['info', c, m]), warn: (c, m) => logs.push(['warn', c, m]), error: (c, m) => logs.push(['error', c, m]), debug: (c, m) => { if (String(m).includes('异常堆栈')) console.log(m); } };
  const server = new LocalHTTPServer({
    getConfig: () => config, pool, upstream, sharedKeys, invocations, rawTraffic, quota: quotaStore,
    replayStore, logger, catalogPersistence: null,
  });
  await server.start();
  assert.strictEqual(server.isRunning, true, `server failed to start: ${server.lastError}`);
  const port = config.port;
  const base = `http://127.0.0.1:${port}`;

  // model lists (no auth configured, owner mode)
  let r = await req(port, { path: '/v1/models' });
  assert.strictEqual(r.status, 200, r.text);
  let j = JSON.parse(r.text);
  assert.strictEqual(j.object, 'list');
  assert(j.data.some((m) => m.id === 'pg-gemini-3.8-flash'), 'missing pg-gemini-3.8-flash: ' + r.text.slice(0, 300));
  r = await req(port, { path: '/v1beta/models' });
  assert.strictEqual(r.status, 200, r.text);
  j = JSON.parse(r.text);
  assert(j.models.some((m) => m.name === 'models/pg-gemini-3.8-flash'), 'gemini list missing model');
  r = await req(port, { path: '/v1beta/models?pageSize=abc' });
  assert.strictEqual(r.status, 400, r.text);

  // OpenAI chat non-stream
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', body: JSON.stringify({ model: 'pg-gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }] }) });
  assert.strictEqual(r.status, 200, r.text);
  j = JSON.parse(r.text);
  assert.strictEqual(j.object, 'chat.completion');
  assert.strictEqual(j.choices[0].message.content, 'Hello world');
  assert.strictEqual(j.choices[0].finish_reason, 'stop');
  assert.strictEqual(j.usage.total_tokens, 11);
  assert.strictEqual(j.usage.completion_tokens, 6);
  assert.strictEqual(upstream.calls.length, 1);
  assert(j.choices[0].message.role === 'assistant');

  // OpenAI chat stream
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', body: JSON.stringify({ model: 'pg-gemini-3.8-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
  assert.strictEqual(r.status, 200, r.text);
  assert(r.headers['content-type'].startsWith('text/event-stream'), r.headers['content-type']);
  assert(r.text.endsWith('data: [DONE]\n\n'), r.text);
  const dataLines = r.text.split('\n\n').filter((l) => l.startsWith('data: ') && !l.includes('[DONE]')).map((l) => JSON.parse(l.slice(6)));
  const content = dataLines.map((d) => (d.choices[0] ? (d.choices[0].delta.content || '') : '')).join('');
  assert.strictEqual(content, 'Hello world', JSON.stringify(dataLines));
  assert(dataLines.some((d) => d.choices[0].finish_reason === 'stop'), 'no finish chunk');
  assert(dataLines.some((d) => d.usage && d.usage.total_tokens === 11), 'no trailing usage chunk: ' + JSON.stringify(dataLines));

  // OpenAI chat non-stream with include_usage irrelevant; check trace records
  const recs = invocations.list({ limit: 10 });
  assert(recs.length >= 2, 'invocations not recorded');
  assert.strictEqual(recs[0].status, 'success');
  assert.strictEqual(recs[0].model, 'pg-gemini-3.8-flash');
  assert.strictEqual(recs[0].delivery, 'SSE');

  // Gemini native non-stream
  r = await req(port, { method: 'POST', path: '/v1beta/models/pg-gemini-3.8-flash:generateContent', body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }) });
  assert.strictEqual(r.status, 200, r.text);
  j = JSON.parse(r.text);
  assert.strictEqual(j.candidates[0].content.parts.map((p) => p.text).join(''), 'Hello world');
  assert.strictEqual(j.candidates[0].finishReason, 'STOP');

  // Gemini native stream (JSON array, default)
  r = await req(port, { method: 'POST', path: '/v1beta/models/pg-gemini-3.8-flash:streamGenerateContent', body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }) });
  assert.strictEqual(r.status, 200, r.text);
  assert(r.text.startsWith('[') && r.text.endsWith(']'), r.text);
  j = JSON.parse(r.text);
  assert(Array.isArray(j) && j.length >= 2, r.text);

  // Gemini native stream alt=sse
  r = await req(port, { method: 'POST', path: '/v1beta/models/pg-gemini-3.8-flash:streamGenerateContent?alt=sse', body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }) });
  assert.strictEqual(r.status, 200, r.text);
  assert(r.text.startsWith('data: '), r.text);
  const glines = r.text.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
  assert.strictEqual(glines.map((g) => ((g.candidates[0].content || {}).parts || []).map((p) => p.text || '').join('')).join(''), 'Hello world');

  // compatible routes
  r = await req(port, { method: 'POST', path: '//v1/chat/completions', body: JSON.stringify({ model: 'pg-gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }] }) });
  assert.strictEqual(r.status, 200, r.text);
  r = await req(port, { method: 'POST', path: '/v1beta/models/gemini-3.8-flash:generateContent', body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }) });
  assert.strictEqual(r.status, 200, r.text);
  r = await req(port, { method: 'POST', path: '/v1beta/openai/chat/completions', body: JSON.stringify({ model: 'pg-gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }] }) });
  assert.strictEqual(r.status, 200, r.text);
  r = await req(port, { path: '/v1beta/openai/models' });
  assert.strictEqual(r.status, 200, r.text);
  assert(JSON.parse(r.text).models.length > 0, 'compat gemini model list empty');

  // errors
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', body: '{bad json' });
  assert.strictEqual(r.status, 400, r.text);
  j = JSON.parse(r.text);
  assert.strictEqual(j.error.type, 'invalid_request_error');
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', body: JSON.stringify({ model: 'nope-model', messages: [{ role: 'user', content: 'hi' }] }) });
  assert.strictEqual(r.status, 404, r.text);
  j = JSON.parse(r.text);
  assert.strictEqual(j.error.code, 'model_not_found');
  r = await req(port, { method: 'GET', path: '/v1/nothing' });
  assert.strictEqual(r.status, 404, r.text);
  assert(/Unsupported route: GET \/v1\/nothing/.test(r.text), r.text);
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', body: JSON.stringify({ model: 'pg-gemini-3.8-flash', stream: true, messages: [{ role: 'user', content: 'hi FAIL' }] }) });
  assert.strictEqual(r.status, 503, r.text);
  j = JSON.parse(r.text);
  assert(j.error.message.includes('暂无可用账号'), r.text);

  // OPTIONS + CORS
  r = await req(port, { method: 'OPTIONS', path: '/v1/chat/completions', headers: { origin: 'https://app.example', 'access-control-request-private-network': 'true' } });
  // no API key -> cross-origin denied (mirrors LocalBrowserAccess.origin before OPTIONS handling)
  assert.strictEqual(r.status, 403, r.text);
  assert.strictEqual(r.headers['access-control-allow-origin'], undefined);
  r = await req(port, { method: 'OPTIONS', path: '/v1/chat/completions', headers: { host: `127.0.0.1:${port}` } });
  assert.strictEqual(r.status, 204, r.text);
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { origin: 'https://app.example' }, body: JSON.stringify({ model: 'pg-gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }] }) });
  assert.strictEqual(r.status, 403, r.text);
  r = await req(port, { method: 'GET', path: '/v1/models', headers: { host: 'evil.example:18981' } });
  assert.strictEqual(r.status, 403, r.text);

  // ---- with local API key ----
  config.localAPIKey = require('../src/main/gateway/localkey').generate();
  r = await req(port, { path: '/v1/models' });
  assert.strictEqual(r.status, 401, r.text);
  j = JSON.parse(r.text);
  assert.strictEqual(j.error.message, 'Invalid API key');
  r = await req(port, { path: '/v1/models', headers: { authorization: `Bearer ${config.localAPIKey}` } });
  assert.strictEqual(r.status, 200, r.text);
  r = await req(port, { path: '/v1/models?key=' + config.localAPIKey });
  assert.strictEqual(r.status, 200, r.text);
  r = await req(port, { path: '/v1/models', headers: { 'x-goog-api-key': config.localAPIKey } });
  assert.strictEqual(r.status, 200, r.text);
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { origin: 'https://app.example', authorization: `Bearer ${config.localAPIKey}` }, body: JSON.stringify({ model: 'pg-gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }] }) });
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(r.headers['access-control-allow-origin'], 'https://app.example');
  assert.strictEqual(r.headers.vary, 'Origin');
  r = await req(port, { method: 'OPTIONS', path: '/v1/chat/completions', headers: { origin: 'https://app.example', authorization: `Bearer ${config.localAPIKey}`, 'access-control-request-private-network': 'true' } });
  assert.strictEqual(r.status, 204, r.text);
  assert.strictEqual(r.headers['access-control-allow-origin'], 'https://app.example');
  assert.strictEqual(r.headers['access-control-allow-private-network'], 'true');

  // ---- shared keys ----
  const keyA = sharedKeys.createKey(config.localAPIKey, () => ({ label: '测试 Key', maxRequests: 2, allowedModels: ['gemini-3.8-flash'], allowedTiers: null, allowedAccounts: null, saveCaptures: true }));
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${keyA.code}` }, body: JSON.stringify({ model: 'pg-gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }] }) });
  assert.strictEqual(r.status, 200, r.text);
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${keyA.code}` }, body: JSON.stringify({ model: 'pg-gemini-3.6-flash', messages: [{ role: 'user', content: 'hi' }] }) });
  assert.strictEqual(r.status, 403, r.text);
  assert(/未授权使用模型/.test(r.text), r.text);
  r = await req(port, { path: '/v1/models', headers: { authorization: `Bearer ${keyA.code}` } });
  assert.strictEqual(r.status, 200, r.text);
  j = JSON.parse(r.text);
  assert(j.data.every((m) => m.id === 'pg-gemini-3.8-flash'), 'model list should be filtered: ' + JSON.stringify(j.data));
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${keyA.code}` }, body: JSON.stringify({ model: 'pg-gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }] }) });
  assert.strictEqual(r.status, 200, r.text);
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${keyA.code}` }, body: JSON.stringify({ model: 'pg-gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }] }) });
  assert.strictEqual(r.status, 403, r.text);
  assert(/用完/.test(r.text), r.text);
  // input context limit rejects locally, before upstream, without spending quota
  const keyC = sharedKeys.createKey(config.localAPIKey, () => ({ label: '上下文限制', maxRequests: 5, maxInputTokens: 5 }));
  const callsBeforeLimit = upstream.calls.length;
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${keyC.code}` }, body: JSON.stringify({ model: 'pg-gemini-3.8-flash', messages: [{ role: 'user', content: '你好你好你好' }] }) });
  assert.strictEqual(r.status, 400, r.text);
  assert(/输入上下文过长/.test(r.text), r.text);
  assert(/tokens/.test(r.text), r.text);
  assert.strictEqual(upstream.calls.length, callsBeforeLimit, 'context limit must not call upstream');
  assert.strictEqual(sharedKeys.key(keyC.id).usedRequests, 0, 'context rejection must not consume shared key quota');
  r = await req(port, { method: 'POST', path: '/v1beta/models/pg-gemini-3.8-flash:generateContent', headers: { authorization: `Bearer ${keyC.code}` }, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: '你好你好你好' }] }] }) });
  assert.strictEqual(r.status, 400, r.text);
  assert(/输入上下文过长/.test(r.text), r.text);
  assert.strictEqual(upstream.calls.length, callsBeforeLimit, 'gemini context limit must not call upstream');
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${keyC.code}` }, body: JSON.stringify({ model: 'pg-gemini-3.8-flash', messages: [{ role: 'user', content: '你好' }] }) });
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(sharedKeys.key(keyC.id).usedRequests, 1, 'successful request counts once after context check');
  // v0.1.10 parity: a request admitted (reservation taken) counts even when it fails or is cancelled.
  const keyD = sharedKeys.createKey(config.localAPIKey, () => ({ label: '失败计数', maxRequests: 3 }));
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${keyD.code}` }, body: JSON.stringify({ model: 'pg-gemini-3.8-flash', messages: [{ role: 'user', content: 'FAIL' }] }) });
  assert.notStrictEqual(r.status, 200, 'FAIL request should not succeed: ' + r.status);
  assert.strictEqual(sharedKeys.key(keyD.id).usedRequests, 1, 'failed upstream request consumes shared key quota');
  r = await req(port, { method: 'POST', path: '/v1beta/models/pg-gemini-3.8-flash:streamGenerateContent?alt=sse', headers: { authorization: `Bearer ${keyD.code}` }, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'FAIL' }] }] }) });
  assert.notStrictEqual(r.status, 200, 'FAIL gemini stream should not succeed: ' + r.status);
  assert.strictEqual(sharedKeys.key(keyD.id).usedRequests, 2, 'failed gemini stream consumes shared key quota');
  // Local pre-reservation rejections stay free: unauthorized model / exhausted rejections on keyA
  // (earlier in this flow) did not add to its 2 counted generations.
  assert.strictEqual(sharedKeys.key(keyA.id).usedRequests, 2, 'rejections before reservation are free');
  const keyB = sharedKeys.createKey(config.localAPIKey, () => ({ label: '限速', requestsPerMinute: 1 }));
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${keyB.code}` }, body: JSON.stringify({ model: 'pg-gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }] }) });
  assert.strictEqual(r.status, 200, r.text);
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${keyB.code}` }, body: JSON.stringify({ model: 'pg-gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }] }) });
  assert.strictEqual(r.status, 429, r.text);
  assert(r.headers['retry-after'], 'missing Retry-After');

  // ---- raw capture + replay ----
  config.rawCaptureEnabled = true;
  config.ownerSaveCaptures = true;
  const before = rawTraffic.list().length;
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${config.localAPIKey}` }, body: JSON.stringify({ model: 'pg-gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }] }) });
  assert.strictEqual(r.status, 200, r.text);
  const captures = rawTraffic.list();
  assert(captures.length >= before + 1, 'no raw capture saved');
  const cap = rawTraffic.get(captures[0].id);
  assert.strictEqual(cap.category, 'chat');
  assert(cap.clientRawResponse.startsWith('{'), 'raw response not saved');
  assert(cap.upstreamWireBody.length > 0, 'wire body not saved');
  assert.strictEqual(cap.httpStatus, 200);
  const armErr = replayStore.armEntry(cap);
  assert.strictEqual(armErr, null, `replay arm failed: ${armErr}`);
  const callsBefore = upstream.calls.length;
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${config.localAPIKey}` }, body: JSON.stringify({ model: 'pg-gemini-3.8-flash', messages: [{ role: 'user', content: 'hi again' }] }) });
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(JSON.parse(r.text).choices[0].message.content, 'Hello world');
  assert.strictEqual(upstream.calls.length, callsBefore, 'replay should not call upstream');
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${config.localAPIKey}` }, body: JSON.stringify({ model: 'pg-gemini-3.8-flash', messages: [{ role: 'user', content: 'hi third' }] }) });
  assert.strictEqual(upstream.calls.length, callsBefore + 1, 'replay should be consumed once');

  // control capture (unknown model rejection)
  const before2 = rawTraffic.list().length;
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${config.localAPIKey}` }, body: JSON.stringify({ model: 'bad-model', messages: [] }) });
  assert.strictEqual(r.status, 404, r.text);
  assert(rawTraffic.list().length >= before2 + 1, 'control capture not saved');

  // quota tracking
  const sum = quotaStore.buildSummary([], ['gemini-3.8-flash']);
  assert(sum.rows.length >= 1, 'quota summary empty');
  const recsAll = invocations.list({ limit: 50 });
  const okRec = recsAll.find((x) => x.status === 'success' && x.protocolKind === 'OpenAI' && x.inputTokens === 5);
  assert(okRec, 'trace did not record usage tokens: ' + JSON.stringify(recsAll.find((x) => x.status === 'success')));

  // ---- v0.1.6: tunnel pre-header keepalive (official cloudflared detection + configurable scope) ----
  const fakeTunnelServer = Object.create(LocalHTTPServer.prototype);
  fakeTunnelServer.tunnelOriginToken = crypto.randomBytes(32).toString('hex');
  fakeTunnelServer.getTunnelHostnames = () => ['demo-abc.trycloudflare.com'];
  const loop = { remoteAddress: '127.0.0.1' };
  assert.strictEqual(fakeTunnelServer._isFromLocalTunnel({ socket: loop, headers: { 'cf-ray': '8abc-SJC', 'cf-connecting-ip': '203.0.113.9' } }), true, 'loopback + Cloudflare edge headers without token is tunnel');
  assert.strictEqual(fakeTunnelServer._isFromLocalTunnel({ socket: loop, headers: { 'cdn-loop': 'cloudflare; loops=1' } }), true, 'cdn-loop cloudflare is tunnel');
  assert.strictEqual(fakeTunnelServer._isFromLocalTunnel({ socket: loop, headers: { host: 'demo-abc.trycloudflare.com:443' } }), true, 'known tunnel hostname is tunnel');
  assert.strictEqual(fakeTunnelServer._isFromLocalTunnel({ socket: { remoteAddress: '192.168.1.9' }, headers: { 'cf-ray': '8abc', 'cf-connecting-ip': '203.0.113.9', host: 'demo-abc.trycloudflare.com' } }), false, 'non-loopback is never tunnel');
  assert.strictEqual(fakeTunnelServer._isFromLocalTunnel({ socket: loop, headers: { 'x-gg-tunnel-origin': 'wrong-token', 'cf-ray': '8abc' } }), false, 'wrong tunnel token is rejected');
  assert.strictEqual(fakeTunnelServer._isFromLocalTunnel({ socket: loop, headers: { 'x-gg-tunnel-origin': fakeTunnelServer.tunnelOriginToken } }), true, 'valid tunnel token still accepted');
  assert.strictEqual(fakeTunnelServer._isFromLocalTunnel({ socket: loop, headers: { host: '127.0.0.1:18080' } }), false, 'plain loopback host is not tunnel');
  assert.strictEqual(fakeTunnelServer._isFromLocalTunnel({ socket: loop, headers: { host: 'unknown.example.com' } }), false, 'unknown hostname is not tunnel');

  server._keepaliveTiming = { preHeaderDelayMs: 50, intervalMs: 70 };
  config.sseKeepaliveEnabled = true;
  config.tunnelPreHeaderKeepaliveEnabled = true;
  config.preHeaderKeepaliveDelayMs = 12000;
  const streamBody = JSON.stringify({ model: 'pg-gemini-3.8-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] });
  const geminiBody = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] });

  // scope=tunnel: plain local request gets no early keepalive; SSE headers disable transforms
  config.preHeaderKeepaliveScope = 'tunnel';
  streamDelayMs = 260;
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${config.localAPIKey}` }, body: streamBody });
  assert.strictEqual(r.status, 200, r.text);
  assert(!r.text.includes(': keepalive'), 'scope=tunnel must not pre-keepalive plain local stream: ' + r.text.slice(0, 80));
  assert.strictEqual(r.headers['cache-control'], 'no-cache, no-transform', 'SSE Cache-Control no-cache, no-transform');
  assert.strictEqual(r.headers['x-accel-buffering'], 'no');
  assert.strictEqual(r.headers['content-length'], undefined, 'SSE must not set Content-Length');
  assert(r.text.endsWith('data: [DONE]\n\n') && r.text.includes('Hello'), 'stream content intact after delay');

  // scope=tunnel: cloudflared-style request (cf-ray, no internal token) gets pre-header keepalive then 25s-style repeats (70ms in test)
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${config.localAPIKey}`, 'cf-ray': '8abc-SJC', 'cf-connecting-ip': '203.0.113.9' }, body: streamBody });
  assert.strictEqual(r.status, 200, r.text);
  assert(r.text.startsWith(': keepalive\n\n'), 'cf-header stream should pre-keepalive: ' + r.text.slice(0, 80));
  assert(r.text.split(': keepalive\n\n').length - 1 >= 2, 'expected repeated keepalives before first packet: ' + r.text.slice(0, 120));
  assert(r.text.endsWith('data: [DONE]\n\n') && r.text.includes('Hello'), 'cf-header stream content intact');

  // scope=all: admin key and shared key authenticated streams get keepalive; unauthenticated is rejected before any 200
  config.preHeaderKeepaliveScope = 'all';
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${config.localAPIKey}` }, body: streamBody });
  assert(r.status === 200 && r.text.startsWith(': keepalive\n\n'), 'scope=all admin stream keepalive: ' + r.text.slice(0, 80));
  const keyKeep = sharedKeys.createKey(config.localAPIKey, () => ({ label: '保活测试', maxRequests: 50 }));
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${keyKeep.code}` }, body: streamBody });
  assert(r.status === 200 && r.text.startsWith(': keepalive\n\n'), 'scope=all shared-key stream keepalive: ' + r.text.slice(0, 80));
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', body: streamBody });
  assert.strictEqual(r.status, 401, 'unauthenticated request must be rejected with 401, got: ' + r.status);
  assert(!r.text.includes('keepalive'), 'unauthenticated response must not contain keepalive');
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: 'Bearer gemini-wrongkey' }, body: streamBody });
  assert.strictEqual(r.status, 401, 'wrong key rejected before keepalive');

  // Gemini SSE stream gets keepalive; Gemini non-SSE JSON array stream must never contain keepalive comments
  r = await req(port, { method: 'POST', path: '/v1beta/models/pg-gemini-3.8-flash:streamGenerateContent?alt=sse', headers: { authorization: `Bearer ${config.localAPIKey}` }, body: geminiBody });
  assert.strictEqual(r.status, 200, r.text);
  assert(r.text.startsWith(': keepalive\n\n'), 'Gemini SSE pre-header keepalive: ' + r.text.slice(0, 80));
  assert.strictEqual(r.headers['cache-control'], 'no-cache, no-transform');
  assert(/data: \{/.test(r.text), 'Gemini SSE data frames present');
  r = await req(port, { method: 'POST', path: '/v1beta/models/pg-gemini-3.8-flash:streamGenerateContent', headers: { authorization: `Bearer ${config.localAPIKey}` }, body: geminiBody });
  assert.strictEqual(r.status, 200, r.text);
  assert(r.text.startsWith('[') && r.text.endsWith(']'), 'Gemini non-SSE JSON array stream intact');
  assert(!r.text.includes('keepalive'), 'Gemini non-SSE stream must not emit keepalive comments');

  // early-committed headers then upstream failure: client gets explicit SSE error + [DONE], no hang/leak
  delayError = mkError('transportError', '模拟上游失败', { status: 502 });
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${config.localAPIKey}` }, body: streamBody });
  assert.strictEqual(r.status, 200, 'headers already committed early');
  assert(r.text.startsWith(': keepalive\n\n'), 'early keepalive before failure');
  assert(r.text.includes('"error"') && r.text.endsWith('data: [DONE]\n\n'), 'failure after early commit sends explicit SSE error and terminates: ' + r.text.slice(-160));
  // scope=off disables pre-header keepalive even for tunnel-style requests
  config.preHeaderKeepaliveScope = 'off';
  r = await req(port, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${config.localAPIKey}`, 'cf-ray': '8abc-SJC' }, body: streamBody });
  assert(r.status === 200 && !r.text.includes(': keepalive'), 'scope=off must not pre-keepalive');
  config.preHeaderKeepaliveScope = 'tunnel';
  streamDelayMs = 0;
  server._keepaliveTiming = null;
  console.log('tunnel pre-header keepalive OK');

  // stop while running
  await server.stop();
  assert.strictEqual(server.isRunning, false);
  await assert.rejects(() => req(port, { path: '/v1/models' }));

  console.log('ALL LOCAL SERVER TESTS PASSED');
}

main().then(() => process.exit(0)).catch((e) => { console.error('TEST FAILED:', e && e.stack ? e.stack : e); process.exit(1); });
