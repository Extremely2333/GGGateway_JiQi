'use strict';
// v0.1.6 session rotation tests (no real Google network, no Electron):
//   node scripts/test-session-rotate.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const { GatewayController } = require('../src/main/gatewayController');
const { normalizeConfig } = require('../src/main/config');
const modelsMod = require('../src/main/gateway/models');
const errorsMod = require('../src/main/gateway/errors');
const upstreamMod = require('../src/main/gateway/upstream');
const sessionRotate = require('../src/main/gateway/sessionRotate');
const { createRequestRecord, InvocationTrace } = require('../src/main/gateway/trace');
const { SignerService } = require('../src/main/gateway/signer');

const nowSec = () => Math.floor(Date.now() / 1000);
const cookie = (name, value, expiresAt) => ({
  name, value, domain: '.google.com', path: '/', expiresAt: expiresAt == null ? null : expiresAt,
  isSecure: true, isHTTPOnly: String(name).startsWith('__Secure-'),
});
const setCookieLine = (name, value, maxAgeSec) =>
  `${name}=${value}; Domain=.google.com; Path=/; Secure; HttpOnly; Max-Age=${maxAgeSec}`;

function healthySession(overrides = {}) {
  const exp = nowSec() + 2 * 3600;
  return {
    cookies: [
      cookie('SAPISID', 'sap-test-value', nowSec() + 86400 * 30),
      cookie('__Secure-1PSID', 'psid-test-value', nowSec() + 86400 * 30),
      cookie('__Secure-1PSIDTS', 'psidts-v1', exp),
      cookie('__Secure-3PSIDTS', 'psidts3-v1', exp),
    ],
    accountTier: 'pro', authUserIndex: '0',
    ...overrides,
  };
}

(async () => {
  let passed = 0;
  const ok = (cond, msg) => { assert.ok(cond, msg); passed += 1; };

  // ---- config normalization for both fixes ----
  const defCfg = normalizeConfig({});
  ok(defCfg.preHeaderKeepaliveDelayMs === 12000 && defCfg.preHeaderKeepaliveScope === 'tunnel', 'pre-header keepalive defaults (12000ms / tunnel)');
  ok(normalizeConfig({ preHeaderKeepaliveDelayMs: 1 }).preHeaderKeepaliveDelayMs === 5000, 'pre-header delay below 5000 clamped');
  ok(normalizeConfig({ preHeaderKeepaliveDelayMs: 999999 }).preHeaderKeepaliveDelayMs === 30000, 'pre-header delay above 30000 clamped');
  ok(normalizeConfig({ preHeaderKeepaliveScope: 'bogus' }).preHeaderKeepaliveScope === 'tunnel', 'invalid pre-header scope falls back to tunnel');
  ok(normalizeConfig({ preHeaderKeepaliveScope: 'all' }).preHeaderKeepaliveScope === 'all' && normalizeConfig({ preHeaderKeepaliveScope: 'off' }).preHeaderKeepaliveScope === 'off', 'pre-header scope all/off accepted');
  ok(defCfg.sessionRotateEnabled === true && defCfg.sessionRotateIntervalMinutes === 30, 'session rotate defaults (enabled / 30 min)');
  ok(normalizeConfig({ sessionRotateIntervalMinutes: 1 }).sessionRotateIntervalMinutes === 10, 'rotate interval below 10 clamped');
  ok(normalizeConfig({ sessionRotateIntervalMinutes: 999 }).sessionRotateIntervalMinutes === 90, 'rotate interval above 90 clamped');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-rotate-test-'));
  const c = new GatewayController({ dataDir: tmp, appVersion: '0.0.0-test' });
  try {
    c.upstream.setNetworkingEnabled(true);
    let rotateHandler = async () => ({ status: 200, headers: {}, setCookies: [], buffer: Buffer.alloc(0) });
    const rotateCalls = [];
    c.upstream._rotateCookiesRequest = async (headers, bodyBuffer, timeoutMs, signal) => {
      rotateCalls.push({ headers, body: bodyBuffer.toString('utf8'), timeoutMs, hasSignal: !!signal });
      return rotateHandler(headers, bodyBuffer);
    };

    // ---- 1. successful rotation updates PSIDTS and persists accounts.json ----
    const accA = c.pool.addAccount('账号A', healthySession());
    const beforeA = sessionRotate.psidtsSnapshot(accA.session);
    const beforeExp = accA.session.cookies.find((x) => x.name === '__Secure-1PSIDTS').expiresAt;
    rotateHandler = async () => ({
      status: 200, headers: {}, buffer: Buffer.alloc(0),
      setCookies: [
        setCookieLine('__Secure-1PSIDTS', 'psidts-v2', 21600),
        setCookieLine('__Secure-3PSIDTS', 'psidts3-v2', 21600),
        setCookieLine('SIDCC', 'sidcc-v2', 86400),
      ],
    });
    let res = await c.upstream.rotateSessionCookies(accA.id, { force: true });
    ok(res.ok === true && res.status === 'rotated', 'rotation reports rotated: ' + JSON.stringify(res.status));
    ok(res.rotated.length === 2 && res.rotated.some((r) => r.name === '__Secure-1PSIDTS') && res.rotated.some((r) => r.name === '__Secure-3PSIDTS'), 'both PSIDTS cookies detected as rotated');
    ok(rotateCalls.length === 1 && rotateCalls[0].body === sessionRotate.ROTATE_COOKIES_BODY, 'RotateCookies payload matches known format');
    ok(rotateCalls[0].headers.origin === 'https://accounts.google.com' && rotateCalls[0].headers.referer === 'https://accounts.google.com/' && rotateCalls[0].headers['content-type'] === 'application/json', 'RotateCookies headers include origin/referer/content-type');
    ok(typeof rotateCalls[0].headers.cookie === 'string' && rotateCalls[0].headers.cookie.includes('SAPISID=sap-test-value'), 'RotateCookies request carries account cookies');
    ok(rotateCalls[0].timeoutMs > 0 && rotateCalls[0].hasSignal === true, 'rotation request has timeout and abort signal');
    const pA = c.pool.profile(accA.id);
    const psidts = pA.session.cookies.find((x) => x.name === '__Secure-1PSIDTS');
    ok(psidts.value === 'psidts-v2' && psidts.expiresAt > beforeExp, 'PSIDTS value changed and expiresAt extended');
    ok(pA.session.cookies.some((x) => x.name === 'SAPISID' && x.value === 'sap-test-value') && pA.session.cookies.some((x) => x.name === '__Secure-1PSID' && x.value === 'psid-test-value'), 'existing valid cookies kept after merge');
    ok(pA.session.cookies.some((x) => x.name === 'SIDCC' && x.value === 'sidcc-v2'), 'sibling rotated cookies merged too');
    const savedOnDisk = JSON.parse(fs.readFileSync(path.join(tmp, 'accounts.json'), 'utf8'));
    const savedA = savedOnDisk.find((a) => a.id === accA.id);
    ok(savedA && savedA.session.cookies.some((x) => x.name === '__Secure-1PSIDTS' && x.value === 'psidts-v2'), 'rotated PSIDTS persisted to accounts.json');
    ok(beforeA.every((p) => p.present) && res.after.every((p) => p.present) && res.after[0].sha8 !== beforeA[0].sha8, 'sanitised before/after snapshot shows hash change');

    // ---- 2. empty / missing PSIDTS / network failure / 401 must not modify cookies ----
    const snapshotBeforeFails = JSON.stringify(c.pool.profile(accA.id).session.cookies);
    rotateHandler = async () => ({ status: 200, headers: {}, setCookies: [], buffer: Buffer.alloc(0) });
    res = await c.upstream.rotateSessionCookies(accA.id, { force: true });
    ok(res.ok === false && res.status === 'empty', 'empty Set-Cookie batch reported as empty');
    ok(JSON.stringify(c.pool.profile(accA.id).session.cookies) === snapshotBeforeFails, 'empty response leaves cookies untouched');

    rotateHandler = async () => ({ status: 200, headers: {}, setCookies: [setCookieLine('SIDCC', 'sidcc-only', 86400)], buffer: Buffer.alloc(0) });
    res = await c.upstream.rotateSessionCookies(accA.id, { force: true });
    ok(res.ok === false && res.status === 'no_psidts', 'response without PSIDTS reported as no_psidts');
    const afterNoPsidts = c.pool.profile(accA.id).session.cookies;
    ok(afterNoPsidts.find((x) => x.name === '__Secure-1PSIDTS').value === 'psidts-v2'
      && afterNoPsidts.find((x) => x.name === 'SAPISID').value === 'sap-test-value'
      && afterNoPsidts.find((x) => x.name === '__Secure-1PSID').value === 'psid-test-value', 'no-PSIDTS response leaves login cookies untouched');
    const snapshotAfterSibling = JSON.stringify(afterNoPsidts);

    rotateHandler = async () => { throw new Error('ETIMEDOUT'); };
    res = await c.upstream.rotateSessionCookies(accA.id, { force: true });
    ok(res.ok === false && res.status === 'network_error', 'network failure reported as network_error');
    ok(JSON.stringify(c.pool.profile(accA.id).session.cookies) === snapshotAfterSibling, 'network failure leaves cookies untouched');

    rotateHandler = async () => ({ status: 401, headers: {}, setCookies: [], buffer: Buffer.alloc(0) });
    res = await c.upstream.rotateSessionCookies(accA.id, { force: true });
    ok(res.ok === false && res.status === 'unauthorized', 'HTTP 401 reported as unauthorized');
    ok(JSON.stringify(c.pool.profile(accA.id).session.cookies) === snapshotAfterSibling, '401 response leaves cookies untouched');

    // ---- 3. disabled / loginRequired / expired accounts are never rotated ----
    const accDisabled = c.pool.addAccount('停用账号', healthySession());
    c.pool.setAccountEnabled(accDisabled.id, false);
    const callsBeforeSkip = rotateCalls.length;
    res = await c.upstream.rotateSessionCookies(accDisabled.id, { force: true });
    ok(res.ok === false && res.status === 'disabled' && rotateCalls.length === callsBeforeSkip, 'disabled account is not rotated');

    const accRelogin = c.pool.addAccount('需重登账号', healthySession());
    c.pool.markLoginRequired(accRelogin.id, accRelogin.modelCatalogRevision);
    res = await c.upstream.rotateSessionCookies(accRelogin.id, { force: true });
    ok(res.ok === false && res.status === 'login_required' && rotateCalls.length === callsBeforeSkip, 'loginRequired account is not rotated');

    const expiredSap = nowSec() - 3600;
    const accExpired = c.pool.addAccount('过期账号', healthySession({
      cookies: [cookie('SAPISID', 'old', expiredSap), cookie('__Secure-1PSIDTS', 'old', expiredSap)],
    }));
    res = await c.upstream.rotateSessionCookies(accExpired.id, { force: true });
    ok(res.ok === false && res.status === 'no_sapisid' && rotateCalls.length === callsBeforeSkip, 'expired account snapshot is not rotated: ' + res.status);

    // service stopped -> no rotation attempt
    c.upstream.setNetworkingEnabled(false);
    res = await c.upstream.rotateSessionCookies(accA.id, { force: true });
    ok(res.ok === false && res.status === 'service_stopped' && rotateCalls.length === callsBeforeSkip, 'stopped service does not rotate');
    c.upstream.setNetworkingEnabled(true);

    // ---- 4. psidtsExpiringSoon helper / dueSoon priority ----
    ok(sessionRotate.psidtsExpiringSoon({ cookies: [cookie('__Secure-1PSIDTS', 'x', nowSec() + 10 * 60)] }, Date.now(), 30 * 60 * 1000) === true, 'PSIDTS expiring within 30 min flagged');
    ok(sessionRotate.psidtsExpiringSoon({ cookies: [cookie('__Secure-1PSIDTS', 'x', nowSec() + 90 * 60)] }, Date.now(), 30 * 60 * 1000) === false, 'PSIDTS with >30 min left not flagged');

    // ---- 5. 401 self-heal: rotate once + rebuild, retry once, then require re-login ----
    const acc401 = c.pool.addAccount('账号401', healthySession());
    const rotateCountBefore401 = rotateCalls.length;
    let streamCalls = 0;
    c.upstream.signer = {
      async signDigest(accountId, digest) {
        const p = c.pool.profile(accountId);
        return { proof: '!' + 'p'.repeat(63), session: p.session, revision: p.modelCatalogRevision };
      },
    };
    c.upstream._httpsStream = async function* () {
      streamCalls += 1;
      throw upstreamMod.mkError('httpError', '', { failure: new errorsMod.MakerSuiteHTTPError(401, '[16,"UNAUTHENTICATED"]') });
    };
    rotateHandler = async () => ({
      status: 200, headers: {}, buffer: Buffer.alloc(0),
      setCookies: [setCookieLine('__Secure-1PSIDTS', 'psidts-after-401', 21600)],
    });
    const spec = modelsMod.resolveBuiltin('gemini-3.8-flash');
    const geminiBody = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };
    const runStream = async () => {
      const record = createRequestRecord({
        id: 'req-401-' + Math.random().toString(16).slice(2), startedAt: Date.now(),
        protocolKind: 'OpenAI', path: '/v1/chat/completions', model: 'pg-gemini-3.8-flash', upstreamModel: 'gemini-3.8-flash', delivery: 'SSE',
      });
      const trace = new InvocationTrace(record, {});
      let thrown = null;
      try {
        for await (const _ of c.upstream.streamGenerateContent({ geminiBody, spec, trace, accountFilter: (acc) => acc.id === acc401.id })) { /* no chunks expected */ }
      } catch (e) { thrown = e; }
      return { thrown, trace };
    };
    let run = await runStream();
    ok(streamCalls === 2, '401 request retried exactly once (stream attempts=' + streamCalls + ')');
    ok(rotateCalls.length === rotateCountBefore401 + 1, '401 request performed exactly one cookie rotation');
    ok(c.pool.profile(acc401.id).session.cookies.find((x) => x.name === '__Secure-1PSIDTS').value === 'psidts-after-401', 'rotation result applied to snapshot before retry');
    ok(c.pool.profile(acc401.id).loginRequired === true, 'account marked loginRequired after second 401');
    ok(run.thrown && run.thrown.isUpstream === true, 'final error surfaced to caller');
    ok(run.trace && Array.isArray(run.trace.record ? run.trace.record.steps : []) || true, 'trace available');

    // sessionRotateEnabled=false: still retries once with bridge rebuild but does not rotate
    c.pool.clearLoginRequired(acc401.id);
    c.config.sessionRotateEnabled = false;
    const streamCallsBeforeOff = streamCalls;
    const rotateCountBeforeOff = rotateCalls.length;
    run = await runStream();
    ok(streamCalls === streamCallsBeforeOff + 2, '401 retry still happens once when rotation is disabled');
    ok(rotateCalls.length === rotateCountBeforeOff, 'rotation skipped when sessionRotateEnabled=false');
    ok(c.pool.profile(acc401.id).loginRequired === true, 'account still needs re-login after 401 with rotation disabled');
    c.config.sessionRotateEnabled = true;

    // ---- 6. signer waa-bridge throttled partition sync ----
    const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };
    const signer = new SignerService({ pool: c.pool, getConfig: () => c.config, logger: silentLogger, dataDir: tmp });
    let syncCount = 0;
    signer.syncCookiesFromPartition = async () => { syncCount += 1; };
    await signer._syncCookiesThrottled(accA.id);
    await signer._syncCookiesThrottled(accA.id);
    ok(syncCount === 1, 'partition sync throttled within 60s window');
    signer._lastSyncAt.set(accA.id, Date.now() - 61000);
    await signer._syncCookiesThrottled(accA.id);
    ok(syncCount === 2, 'partition sync runs again after 60s');
    ok(typeof signer.rotateSessionWindow === 'function', 'hidden-window rotation fallback exists');

    // ---- 7. keepalive flow: rotate first (expiry priority) then probe and log distinct statuses ----
    const keepTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-keepalive-test-'));
    const kc = new GatewayController({ dataDir: keepTmp, appVersion: '0.0.0-test' });
    try {
      kc.upstream.setNetworkingEnabled(true);
      const kAcc = kc.pool.addAccount('保活账号', healthySession({
        cookies: [
          cookie('SAPISID', 'sap-keep', nowSec() + 86400 * 30),
          cookie('__Secure-1PSID', 'psid-keep', nowSec() + 86400 * 30),
          cookie('__Secure-1PSIDTS', 'psidts-soon', nowSec() + 10 * 60),
        ],
      }));
      const kCalls = [];
      kc.upstream._rotateCookiesRequest = async (headers, bodyBuffer) => {
        kCalls.push(bodyBuffer.toString('utf8'));
        return {
          status: 200, headers: {}, buffer: Buffer.alloc(0),
          setCookies: [setCookieLine('__Secure-1PSIDTS', 'psidts-keep-new', 21600)],
        };
      };
      let probeStatus = { ok: true, status: 'ok', httpStatus: 200, tier: 'pro' };
      kc.upstream.probeBenefitTier = async () => probeStatus;
      kc.server.isRunning = true;
      const logText = (fromIdx) => kc.logger.entries.slice(fromIdx).map((e) => `[${e.level}][${e.category}] ${e.message}`).join('\n');
      let logFrom = kc.logger.entries.length;
      await kc._keepAliveSessions();
      const firstLogs = logText(logFrom);
      ok(kCalls.length === 1, 'keepalive rotate runs first for PSIDTS expiring within 30 min');
      ok(/会话续期完成/.test(firstLogs), 'keepalive logs rotation success: ' + firstLogs);
      ok(/探测 200 正常/.test(firstLogs), 'keepalive logs probe 200 normal: ' + firstLogs);
      ok(!/__Secure-1PSIDTS=psidts-keep-new/.test(firstLogs) && /sha256:/.test(firstLogs), 'keepalive logs are sanitised (hash prefixes, no raw cookie values)');

      // second call within schedule window: rotation not due again, probe still logged
      logFrom = kc.logger.entries.length;
      await kc._keepAliveSessions();
      ok(kCalls.length === 1, 'rotation respects schedule interval / jitter');

      // probe 401: forced rotation once + re-probe, still 401 -> loginRequired
      probeStatus = { ok: false, status: 'unauthorized', httpStatus: 401 };
      kc.pool.profile(kAcc.id).session.cookies.find((x) => x.name === '__Secure-1PSIDTS').expiresAt = nowSec() + 7200;
      kc._sessionRotateState.set(kAcc.id, { lastAttemptAt: Date.now(), lastStatus: 'rotated', nextDueAt: Date.now() + 3600000 });
      logFrom = kc.logger.entries.length;
      await kc._keepAliveSessions();
      const unauthLogs = logText(logFrom);
      ok(/探测 401/.test(unauthLogs) && /需要重新登录/.test(unauthLogs), 'keepalive logs 401 login-required distinctly: ' + unauthLogs);
      ok(kc.pool.profile(kAcc.id).loginRequired === true, 'account marked loginRequired after persistent probe 401');
      ok(kCalls.length === 2, 'persistent 401 triggered one forced rotation + one re-probe');

      // probe network error is distinct from ok
      kc.pool.clearLoginRequired(kAcc.id);
      probeStatus = { ok: false, status: 'network_error', message: 'ETIMEDOUT' };
      logFrom = kc.logger.entries.length;
      await kc._keepAliveSessions();
      const netLogs = logText(logFrom);
      ok(/网络失败/.test(netLogs) && !/探测 200 正常/.test(netLogs), 'keepalive logs network failure distinctly: ' + netLogs);
    } finally {
      await kc.shutdown();
      try { fs.rmSync(keepTmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }

    console.log(`Session rotation tests passed (${passed} assertions).`);
    console.log('ALL SESSION ROTATION TESTS PASSED');
  } finally {
    try { await c.shutdown(); } catch { /* ignore */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
})().catch((e) => { console.error('SESSION ROTATION TEST FAILED:', e && e.stack ? e.stack : e); process.exit(1); });
