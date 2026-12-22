'use strict';
// Tests for shared-key quota semantics + daily scheduled refresh (Android v0.1.10 parity).
// Run: node scripts/test-shared-key-refresh.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const shared = require('../src/main/gateway/sharedKeys');
const { GatewayController } = require('../src/main/gatewayController');

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed += 1; }
function eq(a, b, msg) { assert.strictEqual(a, b, msg); passed += 1; }
function localDate(y, m, d, hh, mm) { return new Date(y, m - 1, d, hh, mm, 0, 0).getTime(); }

(async () => {
  try {
    // ---- normalizeKey defaults & clamps ----
    const base = shared.normalizeKey({ label: 'x', code: 'JiQi-abc' });
    eq(base.dailyRefreshEnabled, false, 'dailyRefreshEnabled defaults false');
    eq(base.dailyRefreshMinuteOfDay, null, 'dailyRefreshMinuteOfDay defaults null');
    eq(base.dailyRefreshRotateKey, false, 'dailyRefreshRotateKey defaults false');
    eq(base.dailyRefreshLastDate, null, 'dailyRefreshLastDate defaults null');
    const k = shared.normalizeKey({ label: 'x', code: 'JiQi-abc', dailyRefreshEnabled: true, dailyRefreshMinuteOfDay: 1439, dailyRefreshRotateKey: true, dailyRefreshLastDate: ' 2026-12-23 ' });
    eq(k.dailyRefreshEnabled, true, 'dailyRefreshEnabled true');
    eq(k.dailyRefreshMinuteOfDay, 1439, 'minute 1439 kept');
    eq(k.dailyRefreshRotateKey, true, 'dailyRefreshRotateKey true');
    eq(k.dailyRefreshLastDate, '2026-12-23', 'lastDate trimmed');
    eq(shared.normalizeKey({ dailyRefreshMinuteOfDay: 1440 }).dailyRefreshMinuteOfDay, null, 'minute 1440 clamped to null');
    eq(shared.normalizeKey({ dailyRefreshMinuteOfDay: -1 }).dailyRefreshMinuteOfDay, null, 'negative minute clamped to null');
    eq(shared.normalizeKey({ dailyRefreshMinuteOfDay: 0 }).dailyRefreshMinuteOfDay, 0, 'minute 0 kept');
    eq(shared.normalizeKey({ dailyRefreshMinuteOfDay: '12:00' }).dailyRefreshMinuteOfDay, null, 'non-numeric minute rejected');
    eq(shared.normalizeKey({ dailyRefreshEnabled: 'yes' }).dailyRefreshEnabled, false, 'truthy non-boolean stays false');
    eq(shared.normalizeKey({ dailyRefreshLastDate: '   ' }).dailyRefreshLastDate, null, 'blank lastDate becomes null');

    // ---- time formatting & due-date math ----
    eq(shared.formatMinuteOfDay(0), '00:00', 'format 00:00');
    eq(shared.formatMinuteOfDay(960), '16:00', 'format 16:00');
    eq(shared.formatMinuteOfDay(1439), '23:59', 'format 23:59');
    eq(shared.formatMinuteOfDay(5000), '23:59', 'format clamps high');
    eq(shared.formatMinuteOfDay(-5), '00:00', 'format clamps low');
    eq(shared.SHARED_KEY_DAILY_REFRESH_DEFAULT_MINUTE, 960, 'default refresh minute is 16:00');
    eq(shared.latestDueDate(960, localDate(2026, 12, 23, 15, 0)), '2026-12-22', 'before scheduled time -> yesterday');
    eq(shared.latestDueDate(960, localDate(2026, 12, 23, 16, 0)), '2026-12-23', 'exactly at scheduled time -> today');
    eq(shared.latestDueDate(960, localDate(2026, 12, 23, 16, 1)), '2026-12-23', 'after scheduled time -> today');
    eq(shared.latestDueDate(0, localDate(2026, 12, 23, 0, 0)), '2026-12-23', 'midnight schedule at midnight -> today');
    eq(shared.latestDueDate(960, localDate(2026, 1, 1, 10, 0)), '2025-12-31', 'year boundary -> previous year');
    eq(shared.latestDueDate(960, localDate(2026, 3, 1, 10, 0)), '2026-02-28', 'month boundary');

    // ---- isDailyRefreshDue ----
    const dueKey = { enabled: true, dailyRefreshEnabled: true, dailyRefreshMinuteOfDay: 960, expiresAt: null, dailyRefreshLastDate: '2026-12-22' };
    eq(shared.isDailyRefreshDue(dueKey, localDate(2026, 12, 23, 15, 0)), false, 'not due before scheduled time');
    eq(shared.isDailyRefreshDue(dueKey, localDate(2026, 12, 23, 16, 0)), true, 'due at scheduled time');
    eq(shared.isDailyRefreshDue(Object.assign({}, dueKey, { dailyRefreshLastDate: '2026-12-23' }), localDate(2026, 12, 23, 16, 0)), false, 'already refreshed today');
    eq(shared.isDailyRefreshDue(Object.assign({}, dueKey, { enabled: false }), localDate(2026, 12, 23, 16, 0)), false, 'disabled key skipped');
    eq(shared.isDailyRefreshDue(Object.assign({}, dueKey, { dailyRefreshEnabled: false }), localDate(2026, 12, 23, 16, 0)), false, 'switch off skipped');
    eq(shared.isDailyRefreshDue(Object.assign({}, dueKey, { dailyRefreshMinuteOfDay: null }), localDate(2026, 12, 23, 16, 0)), false, 'missing time skipped');
    eq(shared.isDailyRefreshDue(Object.assign({}, dueKey, { expiresAt: localDate(2026, 12, 23, 16, 0) }), localDate(2026, 12, 23, 16, 0)), false, 'expired key skipped');
    eq(shared.isDailyRefreshDue(dueKey, localDate(2026, 12, 24, 10, 0)), true, 'missed day stays due for catch-up');

    // ---- settle: every admitted request counts (success, failure, cancel) ----
    let persistCount = 0;
    const store = new shared.SharedKeyStore([], () => { persistCount += 1; }, () => localDate(2026, 12, 23, 12, 0));
    const kFail = store.createKey('JiQi-MasterKey0000000000000000000000', () => ({ label: '失败也计数', maxRequests: 2 }));
    const beforePersist = persistCount;
    const r1 = store.reserve(kFail.id);
    store.settle(r1); // no success flag: counts even when the request failed / was cancelled
    eq(store.key(kFail.id).usedRequests, 1, 'settle counts a failed/cancelled request once');
    eq(store.key(kFail.id).lastUsedAt, localDate(2026, 12, 23, 12, 0), 'lastUsedAt recorded on settle');
    eq(store.reservedCounts.size, 0, 'reservation released after settle');
    eq(persistCount, beforePersist + 1, 'settle persists usage');
    const r2 = store.reserve(kFail.id);
    store.settle(r2);
    eq(store.key(kFail.id).usedRequests, 2, 'second settled request counts');
    let exhausted = null;
    try { store.reserve(kFail.id); } catch (e) { exhausted = e; }
    ok(exhausted && exhausted.statusCode === 403 && exhausted.failure === 'exhausted', 'reservation rejected once quota exhausted');

    // ---- applyDueSharedKeyDailyRefreshes ----
    const now = localDate(2026, 12, 23, 15, 0);
    let s2Persist = 0;
    const s2 = new shared.SharedKeyStore([], () => { s2Persist += 1; }, () => now);
    const keep = s2.createKey('JiQi-MasterKey0000000000000000000000', () => ({ label: '仅清零', maxRequests: 10, dailyRefreshEnabled: true, dailyRefreshMinuteOfDay: 960, dailyRefreshRotateKey: false, dailyRefreshLastDate: '2026-12-22' }));
    const rot = s2.createKey('JiQi-MasterKey0000000000000000000000', () => ({ label: '换新Key', maxRequests: 10, dailyRefreshEnabled: true, dailyRefreshMinuteOfDay: 960, dailyRefreshRotateKey: true, dailyRefreshLastDate: '2026-12-22' }));
    const off = s2.createKey('JiQi-MasterKey0000000000000000000000', () => ({ label: '关闭', maxRequests: 10, dailyRefreshEnabled: false, dailyRefreshMinuteOfDay: 960, dailyRefreshLastDate: '2026-12-22' }));
    const dis = s2.createKey('JiQi-MasterKey0000000000000000000000', () => ({ label: '停用', enabled: false, dailyRefreshEnabled: true, dailyRefreshMinuteOfDay: 960, dailyRefreshLastDate: '2026-12-22' }));
    const exp = s2.createKey('JiQi-MasterKey0000000000000000000000', () => ({ label: '过期', dailyRefreshEnabled: true, dailyRefreshMinuteOfDay: 960, dailyRefreshLastDate: '2026-12-22', expiresAt: localDate(2026, 12, 23, 12, 0) }));
    for (const key of [keep, rot, off]) { const res = s2.reserve(key.id); s2.settle(res); }
    eq(s2.key(keep.id).usedRequests, 1, 'setup keep usage');
    eq(s2.key(rot.id).usedRequests, 1, 'setup rot usage');
    eq(s2.key(off.id).usedRequests, 1, 'setup off usage');

    const persistBeforeDue = s2Persist;
    eq(s2.applyDueSharedKeyDailyRefreshes('JiQi-MasterKey0000000000000000000000', now).length, 0, 'nothing due before scheduled time');
    eq(s2Persist, persistBeforeDue, 'no persist when nothing due');

    const dueNow = localDate(2026, 12, 23, 16, 0);
    const outcomes = s2.applyDueSharedKeyDailyRefreshes('JiQi-MasterKey0000000000000000000000', dueNow);
    eq(outcomes.length, 2, 'two keys refreshed at due time');
    const ob = outcomes.find((o) => o.keyId === keep.id);
    const or = outcomes.find((o) => o.keyId === rot.id);
    ok(ob && ob.rotated === false && ob.label === '仅清零' && ob.refreshedDate === '2026-12-23', 'keep-code outcome');
    ok(or && or.rotated === true && or.label === '换新Key' && or.refreshedDate === '2026-12-23', 'rotate-key outcome');
    eq(s2Persist, persistBeforeDue + 1, 'one persist for the whole batch');

    const keepAfter = s2.key(keep.id);
    eq(keepAfter.code, keep.code, 'keep-code keeps the same key string');
    eq(keepAfter.usedRequests, 0, 'keep-code usage reset');
    eq(keepAfter.dailyRefreshLastDate, '2026-12-23', 'keep-code lastDate updated');

    const rotAfter = s2.key(rot.id);
    ok(rotAfter.code !== rot.code, 'rotate generates a new key string');
    ok(shared.validCode(rotAfter.code), 'rotated code is valid');
    ok(rotAfter.code !== 'JiQi-MasterKey0000000000000000000000', 'rotated code does not collide with master key');
    ok(rotAfter.code !== keepAfter.code, 'rotated code does not collide with sibling key');
    eq(rotAfter.usedRequests, 0, 'rotate usage reset');
    eq(rotAfter.dailyRefreshLastDate, '2026-12-23', 'rotate lastDate updated');
    eq(s2.matchCode([rot.code]), null, 'old key code stops matching immediately');
    ok(s2.matchCode([rotAfter.code]) && s2.matchCode([rotAfter.code]).id === rot.id, 'new key code matches');

    const offAfter = s2.key(off.id);
    eq(offAfter.usedRequests, 1, 'switch-off key untouched');
    eq(offAfter.code, off.code, 'switch-off code untouched');
    eq(offAfter.dailyRefreshLastDate, '2026-12-22', 'switch-off lastDate untouched');
    eq(s2.key(dis.id).code, dis.code, 'disabled key untouched');
    eq(s2.key(dis.id).dailyRefreshLastDate, '2026-12-22', 'disabled key lastDate untouched');
    eq(s2.key(exp.id).code, exp.code, 'expired key untouched');
    eq(s2.key(exp.id).dailyRefreshLastDate, '2026-12-22', 'expired key lastDate untouched');

    const persistAfterDue = s2Persist;
    eq(s2.applyDueSharedKeyDailyRefreshes('JiQi-MasterKey0000000000000000000000', dueNow).length, 0, 'no duplicate refresh on same day');
    eq(s2Persist, persistAfterDue, 'no persist on no-op call');

    const catchUp = s2.applyDueSharedKeyDailyRefreshes('JiQi-MasterKey0000000000000000000000', localDate(2026, 12, 25, 10, 0));
    eq(catchUp.length, 2, 'missed day catches up once when app reopens');
    eq(s2.key(keep.id).dailyRefreshLastDate, '2026-12-24', 'catch-up stamps latest due date (yesterday)');
    eq(s2.key(rot.id).dailyRefreshLastDate, '2026-12-24', 'catch-up creates a new key');

    // two rotating keys due together must get distinct new codes
    const s3 = new shared.SharedKeyStore([], () => {}, () => now);
    const a3 = s3.createKey('JiQi-MasterKey0000000000000000000000', () => ({ label: 'A', dailyRefreshEnabled: true, dailyRefreshMinuteOfDay: 600, dailyRefreshRotateKey: true, dailyRefreshLastDate: '2026-12-22' }));
    const b3 = s3.createKey('JiQi-MasterKey0000000000000000000000', () => ({ label: 'B', dailyRefreshEnabled: true, dailyRefreshMinuteOfDay: 600, dailyRefreshRotateKey: true, dailyRefreshLastDate: '2026-12-22' }));
    const o3 = s3.applyDueSharedKeyDailyRefreshes('JiQi-MasterKey0000000000000000000000', localDate(2026, 12, 23, 10, 0));
    eq(o3.length, 2, 'both rotating keys refreshed');
    ok(s3.key(a3.id).code !== s3.key(b3.id).code, 'rotated codes are distinct within one batch');

    // ---- GatewayController integration ----
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-key-refresh-test-'));
    const c = new GatewayController({ dataDir: tmp, appVersion: '0.0.0-test' });
    try {
      const t0 = Date.now();
      const created = c.createSharedKey({ label: '每日清零', maxRequests: 5, dailyRefreshEnabled: true, dailyRefreshMinuteOfDay: 600, dailyRefreshRotateKey: false });
      const t1 = Date.now();
      const createdAt = created.createdKey;
      eq(createdAt.dailyRefreshEnabled, true, 'controller stores dailyRefreshEnabled');
      eq(createdAt.dailyRefreshMinuteOfDay, 600, 'controller stores dailyRefreshMinuteOfDay');
      eq(createdAt.dailyRefreshRotateKey, false, 'controller stores dailyRefreshRotateKey');
      ok([shared.latestDueDate(600, t0), shared.latestDueDate(600, t1)].includes(createdAt.dailyRefreshLastDate), 'new key stamps lastDate so it does not fire immediately');

      const resv = c.sharedKeys.reserve(createdAt.id);
      c.sharedKeys.settle(resv);
      eq(c.bootstrap().sharedKeys[0].usedRequests, 1, 'usage counted');

      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      tomorrow.setHours(16, 30, 0, 0);
      const outs = c._runSharedKeyDailyRefresh(tomorrow.getTime());
      eq(outs.length, 1, 'controller refreshes due key');
      eq(outs[0].rotated, false, 'keep-code outcome from controller');
      const after = c.bootstrap().sharedKeys[0];
      eq(after.usedRequests, 0, 'controller reset usage');
      eq(after.code, createdAt.code, 'controller kept code');
      eq(after.dailyRefreshLastDate, shared.latestDueDate(600, tomorrow.getTime()), 'controller stamped lastDate');
      ok(c.logger.entries.some((e) => e.category === 'Keys' && e.level === 'info' && e.message === '定时刷新：已清零「每日清零」已使用次数'), 'controller logs clear-only refresh');

      const u0 = Date.now();
      c.updateSharedKey({ id: createdAt.id, draft: { label: '每日换新', dailyRefreshEnabled: true, dailyRefreshMinuteOfDay: 630, dailyRefreshRotateKey: true } });
      const u1 = Date.now();
      let cur = c.bootstrap().sharedKeys[0];
      eq(cur.dailyRefreshEnabled, true, 'update keeps enabled');
      eq(cur.dailyRefreshMinuteOfDay, 630, 'update stores new minute');
      eq(cur.dailyRefreshRotateKey, true, 'update stores rotate flag');
      ok([shared.latestDueDate(630, u0), shared.latestDueDate(630, u1)].includes(cur.dailyRefreshLastDate), 'schedule change restamps lastDate');
      eq(cur.usedRequests, 0, 'update does not change usage');

      const resv2 = c.sharedKeys.reserve(createdAt.id);
      c.sharedKeys.settle(resv2);
      const laterTomorrow = new Date(tomorrow.getTime() + 3600000);
      const outs2 = c._runSharedKeyDailyRefresh(laterTomorrow.getTime());
      eq(outs2.length, 1, 'controller refreshes rotating key');
      eq(outs2[0].rotated, true, 'rotate outcome from controller');
      cur = c.bootstrap().sharedKeys[0];
      ok(cur.code !== createdAt.code && cur.code.startsWith('JiQi-'), 'controller rotated key code');
      eq(cur.usedRequests, 0, 'controller reset usage after rotate');
      ok(c.logger.entries.some((e) => e.category === 'Keys' && e.message === '定时刷新：已为「每日换新」生成全新 Key，旧 Key 已失效，已使用次数清零'), 'controller logs rotate refresh');

      const lastBefore = cur.dailyRefreshLastDate;
      c.updateSharedKey({ id: createdAt.id, draft: { label: '每日换新2', saveCaptures: false } });
      cur = c.bootstrap().sharedKeys[0];
      eq(cur.label, '每日换新2', 'unrelated edit updates label');
      eq(cur.dailyRefreshEnabled, true, 'unrelated edit keeps dailyRefreshEnabled');
      eq(cur.dailyRefreshRotateKey, true, 'unrelated edit keeps dailyRefreshRotateKey');
      eq(cur.dailyRefreshMinuteOfDay, 630, 'unrelated edit keeps dailyRefreshMinuteOfDay');
      eq(cur.dailyRefreshLastDate, lastBefore, 'unrelated edit keeps dailyRefreshLastDate');

      c.updateSharedKey({ id: createdAt.id, draft: { dailyRefreshEnabled: false, dailyRefreshMinuteOfDay: 630, dailyRefreshRotateKey: true } });
      cur = c.bootstrap().sharedKeys[0];
      eq(cur.dailyRefreshEnabled, false, 'disable stored');
      const farFuture = new Date(laterTomorrow.getTime() + 3 * 86400000);
      eq(c._runSharedKeyDailyRefresh(farFuture.getTime()).length, 0, 'disabled key not refreshed later');
    } finally {
      await c.shutdown();
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }

    // ---- catch-up on app launch (key became due while app was closed) ----
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-key-refresh-launch-'));
    const dueCode = 'JiQi-' + 'A'.repeat(32);
    fs.writeFileSync(path.join(tmp2, 'sharedKeys.json'), JSON.stringify([{
      id: 'launch-key', label: '离线补执行', code: dueCode, enabled: true,
      maxRequests: 5, usedRequests: 3, requestsPerMinute: null, maxInputTokens: null,
      dailyRefreshEnabled: true, dailyRefreshMinuteOfDay: 600, dailyRefreshRotateKey: true, dailyRefreshLastDate: '2000-01-01',
      expiresAt: null, allowedModels: null, allowedAccounts: null, allowedTiers: null,
      saveCaptures: true, createdAt: Date.now(), lastUsedAt: null,
    }]));
    const l0 = Date.now();
    const c2 = new GatewayController({ dataDir: tmp2, appVersion: '0.0.0-test' });
    const l1 = Date.now();
    try {
      const k2 = c2.bootstrap().sharedKeys[0];
      ok(k2.code !== dueCode && shared.validCode(k2.code), 'launch catches up overdue key and rotates code');
      eq(k2.usedRequests, 0, 'launch catch-up resets usage');
      ok([shared.latestDueDate(600, l0), shared.latestDueDate(600, l1)].includes(k2.dailyRefreshLastDate), 'launch catch-up stamps due date');
      ok(c2.logger.entries.some((e) => e.category === 'Keys' && e.message.includes('离线补执行') && e.message.includes('生成全新 Key')), 'launch catch-up logs rotate');
      ok(c2._keyRefreshTimer != null, 'daily refresh timer started');
      eq(c2.sharedKeys.applyDueSharedKeyDailyRefreshes(c2.config.localAPIKey).length, 0, 'already caught up at launch');
    } finally {
      await c2.shutdown();
      ok(c2._keyRefreshTimer == null, 'shutdown clears daily refresh timer');
      try { fs.rmSync(tmp2, { recursive: true, force: true }); } catch { /* ignore */ }
    }

    console.log(`Shared key refresh tests passed (${passed} assertions).`);
    console.log('ALL SHARED KEY REFRESH TESTS PASSED');
  } catch (e) {
    console.error('SHARED KEY REFRESH TEST FAILED:', e && e.stack ? e.stack : e);
    process.exitCode = 1;
  }
})();
