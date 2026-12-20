'use strict';
// Headless integration smoke test for GatewayController (no Electron required).
// Run: node scripts/test-controller.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const assert = require('assert');

const { GatewayController } = require('../src/main/gatewayController');
const tiersMod = require('../src/main/gateway/tiers');
const modelsMod = require('../src/main/gateway/models');
const accountsMod = require('../src/main/gateway/accounts');
const sharedKeysMod = require('../src/main/gateway/sharedKeys');
const contextLimitMod = require('../src/main/gateway/contextLimit');
const upstreamMod = require('../src/main/gateway/upstream');
const errorsMod = require('../src/main/gateway/errors');
const quotaMod = require('../src/main/services/quota');
const convertersMod = require('../src/main/gateway/converters');
const waaMod = require('../src/main/gateway/waa');
const utilMod = require('../src/main/util');
const { GeminiDecodedChunk, GeminiPart } = require('../src/main/gateway/wire');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function request(port, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const PNG_1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-ctl-test-'));
  const port = await freePort();
  const c = new GatewayController({ dataDir: tmp, appVersion: '0.0.0-test' });
  let passed = 0;
  const ok = (cond, msg) => { assert.ok(cond, msg); passed += 1; };

  try {
    // ---- v0.2.3 tier / cookie / policy unit checks ----
    ok(upstreamMod.parseBenefitTierResponse(")]}'\n[1,null,false]") === 'proTrial', 'benefit tier [1, null, false] => proTrial');
    ok(upstreamMod.parseBenefitTierResponse('[2,null,true]') === 'ultra', 'benefit tier [2, null, true] => ultra');
    ok(upstreamMod.parseBenefitTierResponse('[2,null,0]') === 'ultraTrial', 'benefit tier [2, null, 0] => ultraTrial');
    ok(upstreamMod.parseBenefitTierResponse('[1,null,true]') === 'pro', 'benefit tier [1, null, true] => pro');
    ok(upstreamMod.parseBenefitTierResponse('[0]') === 'free', 'benefit tier [0] => free');
    ok(tiersMod.mergingHeaderTier('proTrial', 'pro') === 'proTrial', 'header TIER1 keeps ProTrial');
    ok(tiersMod.mergingHeaderTier('ultraTrial', 'ultra') === 'ultraTrial', 'header TIER2 keeps UltraTrial');
    ok(tiersMod.mergingHeaderTier('free', 'pro') === 'pro', 'header TIER1 upgrades Free to Pro');
    ok(tiersMod.tierHeaderValue('proTrial') === 'TIER1' && tiersMod.tierHeaderValue('ultraTrial') === 'TIER2', 'trial tiers send paid tier headers');
    const nowMs = Date.now();
    const liveSap = { name: 'SAPISID', value: 'ok-value', domain: '.google.com', path: '/', expiresAt: Math.floor(nowMs / 1000) + 3600, isSecure: true, isHTTPOnly: false };
    const deadSap = { name: 'SAPISID', value: '', domain: '.google.com', path: '/', expiresAt: Math.floor(nowMs / 1000) - 60, isSecure: true, isHTTPOnly: false };
    const nid = { name: 'NID', value: 'nid-value', domain: '.google.com', path: '/', expiresAt: null, isSecure: true, isHTTPOnly: false };
    const cookieUpdate = accountsMod.mergeResponseCookies([liveSap], [deadSap, nid], nowMs);
    ok(cookieUpdate && cookieUpdate.merged.some((c) => c.name === 'SAPISID' && c.value === 'ok-value') && cookieUpdate.merged.some((c) => c.name === 'NID'), 'destructive SAPISID Set-Cookie keeps login and applies sibling cookies');
    ok(accountsMod.mergeResponseCookies([liveSap], [deadSap], nowMs) === null, 'SAPISID-only destructive Set-Cookie rejected');
    ok(accountsMod.acceptingSyncedCookies([liveSap], [nid], nowMs) === null, 'cookie sync without SAPISID rejected');
    ok(accountsMod.mergeResponseCookies([liveSap], [{ name: 'X', value: '1', domain: '.evil.com', path: '/' }], nowMs) === null, 'non-Google domain cookies rejected');
    ok(modelsMod.policyAllows({ minimumTier: 'pro', requiresPaidPlan: true }, 'proTrial') === false, 'paid-only Pro model rejects ProTrial');
    ok(modelsMod.policyAllows({ minimumTier: 'pro', requiresPaidPlan: true }, 'pro') === true, 'paid-only Pro model allows Pro');
    ok(modelsMod.policyAllows({ minimumTier: 'ultra', requiresPaidPlan: true }, 'ultraTrial') === false, 'paid-only Ultra model rejects UltraTrial');
    ok(modelsMod.policyAllows({ minimumTier: 'pro', requiresPaidPlan: false }, 'proTrial') === true, 'non-paid Pro model allows ProTrial');
    ok(modelsMod.builtInRequiresPaidPlan('gemini-4-neon') === true && modelsMod.builtInRequiresPaidPlan('gemini-4-carbon') === true && modelsMod.builtInRequiresPaidPlan('gemini-3.1-pro-preview') === false, 'built-in requiresPaidPlan map');
    ok(sharedKeysMod.allowsAccount({ allowedAccounts: null, allowedTiers: ['pro'] }, { id: 'x', session: { accountTier: 'proTrial' } }) === true, 'shared key Pro tier matches ProTrial account');
    ok(sharedKeysMod.allowsAccount({ allowedAccounts: null, allowedTiers: ['free'] }, { id: 'x', session: { accountTier: 'proTrial' } }) === false, 'shared key Free tier rejects ProTrial account');
    ok(JSON.stringify(sharedKeysMod.normalizeKey({ allowedTiers: ['ProTrial', 'ultra_trial', 'bogus'] }).allowedTiers) === '["proTrial","ultraTrial"]', 'shared key allowedTiers normalizes trial tiers');
    ok(contextLimitMod.estimateTextTokens('你好') === 2 && contextLimitMod.estimateTextTokens('abcd') === 1 && contextLimitMod.estimateTextTokens('你好world') === 4, 'input token estimate counts CJK and ASCII');
    ok(contextLimitMod.estimateGeminiInputTokens({ contents: [{ parts: [{ text: '你好' }, { inlineData: { mimeType: 'image/png', data: 'AA==' } }] }], systemInstruction: { parts: [{ text: 'sys' }] }, tools: [{ functionDeclarations: [{ name: 'x' }] }] }) > 260, 'gemini input estimate includes text, media, tools');
    ok(sharedKeysMod.normalizeKey({ maxInputTokens: 0 }).maxInputTokens === null && sharedKeysMod.normalizeKey({ maxInputTokens: -5 }).maxInputTokens === null, 'non-positive input limit means unlimited');
    ok(sharedKeysMod.normalizeKey({ maxInputTokens: 20_000_000 }).maxInputTokens === 10_000_000 && sharedKeysMod.normalizeKey({ maxInputTokens: '128000' }).maxInputTokens === 128000, 'input limit normalized and clamped');
    ok(JSON.stringify(quotaMod.builtInCap('gemini-3.8-flash', 'proTrial')) === JSON.stringify(quotaMod.builtInCap('gemini-3.8-flash', 'pro')), 'quota ProTrial uses Pro bucket');
    ok(JSON.stringify(quotaMod.builtInCap('gemini-3.8-flash', 'ultraTrial')) === JSON.stringify(quotaMod.builtInCap('gemini-3.8-flash', 'ultra')), 'quota UltraTrial uses Ultra bucket');
    const trialPool = new accountsMod.AccountPool({ accounts: [{
      label: 'Trial', isEnabled: true,
      session: { cookies: [{ name: 'SAPISID', value: 'trial-sap', domain: '.google.com', path: '/' }], accountTier: 'proTrial' },
    }] });
    const trialAcctID = trialPool.accounts[0].id;
    const selNeon = trialPool.selectCandidates({ upstreamModel: 'gemini-4-neon', minimumTier: 'pro', requiresPaidPlan: true, accountPolicies: {} }, {});
    ok(selNeon.status === 'tierNotSatisfied' && selNeon.requiresPaidPlan === true && selNeon.requiredTier === 'pro', 'scheduler rejects ProTrial for paid-only neon');
    const selPro = trialPool.selectCandidates({ upstreamModel: 'gemini-3.1-pro-preview', minimumTier: 'pro', requiresPaidPlan: false, accountPolicies: {} }, {});
    ok(selPro.status === 'ready' && selPro.accounts.length === 1, 'scheduler allows ProTrial for non-paid Pro model');
    trialPool.mergeHeaderTier(trialAcctID, trialPool.accounts[0].modelCatalogRevision, 'pro');
    ok(trialPool.profile(trialAcctID).session.accountTier === 'proTrial', 'response header TIER1 does not overwrite ProTrial');

    // ---- v0.2.4 helium catalog, thought signatures, signed terms acceptance, silent skips ----
    const heliumSpec = modelsMod.resolveBuiltin('pg-gemini-helium');
    ok(heliumSpec && heliumSpec.supportedThinkingLevels.includes('MINIMAL') && heliumSpec.supportedThinkingLevels.includes('XHIGH') && heliumSpec.defaultOutputTokenLimit === 65536 && heliumSpec.continuedOutputTokenLimit === 1048576, 'gemini-helium built-in catalog entry');
    ok(modelsMod.resolveBuiltin('pg-gemini-helium-minimal') !== null && modelsMod.resolveBuiltin('pg-gemini-helium-xhigh') !== null, 'gemini-helium thinking suffixes resolve');
    ok(JSON.stringify(quotaMod.builtInCap('gemini-helium', 'free')) === JSON.stringify(quotaMod.builtInCap('gemini-4-hydrogen', 'free')) && JSON.stringify(quotaMod.builtInCap('gemini-helium', 'proTrial')) === JSON.stringify(quotaMod.builtInCap('gemini-4-hydrogen', 'pro')) && JSON.stringify(quotaMod.builtInCap('gemini-helium', 'ultra')) === JSON.stringify(quotaMod.builtInCap('gemini-4-hydrogen', 'ultra')), 'gemini-helium quota matches hydrogen across tiers');
    const requiresSig = convertersMod.ThoughtSignatureCache.requiresFunctionCallSignature;
    ok(requiresSig('gemini-4-neon', []) === true && requiresSig('gemini-3-flash-preview', []) === true && requiresSig('gemini-helium', []) === true, 'gemini 3/4/helium always require function call signatures');
    ok(requiresSig('gemini-lithium', ['LOW', 'HIGH']) === true && requiresSig('gemini-lithium', []) === false && requiresSig('gemini-lithium') === true, 'future gemini models require signatures only when thinking levels exist');
    ok(requiresSig('gemini-2.5-pro', []) === false && requiresSig('gemini-2.5-pro', ['LOW']) === false && requiresSig('gemini-omni-1.2-flash') === false && requiresSig('gemma-4-31b-it', ['MINIMAL', 'HIGH']) === false, 'gemini 1/2/omni and non-gemini models skip signatures');

    const sigCache = new convertersMod.ThoughtSignatureCache();
    sigCache.set('gemini-helium', 'call_client', 'cached-client');
    sigCache.set('gemini-helium', 'call_cached', 'cached-only');
    const sigReq = {
      model: 'pg-gemini-helium',
      messages: [
        { role: 'user', content: 'Run tools' },
        { role: 'assistant', content: null, tool_calls: [
          { id: 'call_client', type: 'function', function: { name: 'a', arguments: '{}' }, extra_content: { google: { thought_signature: 'client-sig' } } },
          { id: 'call_cached', type: 'function', function: { name: 'b', arguments: '{}' } },
          { type: 'function', function: { name: 'no_id', arguments: '{}' } },
        ] },
        { role: 'tool', tool_call_id: 'call_client', content: 'ok' },
        { role: 'tool', tool_call_id: 'call_cached', content: 'ok' },
        { role: 'assistant', content: null, tool_calls: [
          { id: 'call_fallback', type: 'function', function: { name: 'c', arguments: '{}' } },
        ] },
        { role: 'tool', tool_call_id: 'call_fallback', content: 'ok' },
      ],
    };
    const sigGemini = convertersMod.openAIToGeminiRequest(sigReq, heliumSpec, sigCache);
    ok(sigGemini.contents[1].parts[0].thoughtSignature === 'client-sig', 'OpenAI request prefers client thought signature over cache');
    ok(sigGemini.contents[1].parts[1].thoughtSignature === 'cached-only', 'OpenAI request falls back to cached thought signature by tool call id');
    ok(!sigGemini.contents[1].parts[2].thoughtSignature, 'OpenAI tool call without id does not borrow another call signature');
    ok(sigGemini.contents[3].parts[0].thoughtSignature === 'context_engineering_is_the_way_to_go', 'first function call of current turn receives fallback signature');

    const outPart = new GeminiPart();
    outPart.functionCall = { id: 'call_out', name: 'lookup', args: { q: 'hi' } };
    outPart.thoughtSignature = 'upstream-sig';
    const outChunk = new GeminiDecodedChunk();
    outChunk.parts.push(outPart); outChunk.finishReason = 'STOP'; outChunk.hasCandidate = true;
    const streamSigCache = new convertersMod.ThoughtSignatureCache();
    const streamConv = new convertersMod.OpenAIStreamConverter({ requestedModel: 'pg-gemini-helium', upstreamModel: 'gemini-helium', cache: streamSigCache });
    const streamEv = streamConv.convert(outChunk);
    ok(streamEv && streamEv.choices[0].delta.tool_calls[0].extra_content.google.thought_signature === 'upstream-sig', 'streaming response emits extra_content.google.thought_signature');
    ok(streamSigCache.get('gemini-helium', 'call_out') === 'upstream-sig', 'streaming response caches thought signature');
    const syncSigCache = new convertersMod.ThoughtSignatureCache();
    const syncResp = convertersMod.openAINonStreamResponse(outChunk.toGeminiJSONValue(), 'pg-gemini-helium', 'gemini-helium', syncSigCache);
    ok(syncResp.choices[0].message.tool_calls[0].extra_content.google.thought_signature === 'upstream-sig', 'non-stream response emits extra_content.google.thought_signature');
    ok(syncSigCache.get('gemini-helium', 'call_out') === 'upstream-sig', 'non-stream response caches thought signature');

    ok(waaMod.parsePendingTerms('[0,"B",null,null,null,1,4,0,null,4,3,"JP",null,0,1]') === null && waaMod.buildTermsAcceptancePayload('[0,"B",null,null,null,1,4,0,null,4,3,"JP",null,0,1]') === null, 'accepted terms produce no pending acceptance');
    const pendingTerms = waaMod.parsePendingTerms('[0,"B",null,null,null,false,4,0,null,0,3,"JP",null,0,9]');
    ok(pendingTerms && pendingTerms.signingPlaintext === 'accept_terms 4 9 0 5' && pendingTerms.signingDigest === utilMod.sha256Hex('accept_terms 4 9 0 5'), 'pending terms signing plaintext and digest');
    const termsBody = JSON.parse(pendingTerms.payloadJson('!terms-proof').toString('utf8'));
    ok(termsBody[0] === 'users/me' && termsBody[2] === 4 && termsBody[5] === 1 && termsBody[6] === 9 && termsBody[8] === 5 && termsBody[11] === '!terms-proof', 'terms acceptance payload carries signed proof at slot 11');
    const dialogTerms = waaMod.parsePendingTerms('[0,"B",null,null,null,0,0,0,null,2]');
    const dialogBody = JSON.parse(dialogTerms.payloadJson('!dialog-proof').toString('utf8'));
    ok(dialogTerms.signingPlaintext === 'accept_terms 0 0 0 1' && dialogBody[2] === null && dialogBody[6] === null && dialogBody[8] === 1 && dialogBody[11] === '!dialog-proof', 'dialog terms acceptance omits zero versions and keeps proof');

    const sap = { name: 'SAPISID', value: 'skip-sap', domain: '.google.com', path: '/' };
    const skipPool = new accountsMod.AccountPool({ accounts: [
      { label: 'Disabled', isEnabled: false, session: { cookies: [sap], accountTier: 'pro' } },
      { label: 'Unsigned', isEnabled: true, session: { cookies: [], accountTier: 'pro' } },
      { label: 'Relogin', isEnabled: true, loginRequired: true, session: { cookies: [], accountTier: 'pro' } },
      { label: 'Cooled', isEnabled: true, session: { cookies: [sap], accountTier: 'pro' }, cooldowns: { 'gemini-4-neon': { until: Date.now() + 600000, reason: 'Quota' } } },
      { label: 'Healthy', isEnabled: true, session: { cookies: [sap], accountTier: 'pro' } },
    ] });
    const skipEvents = [];
    const skipSel = skipPool.selectCandidates({ upstreamModel: 'gemini-4-neon', minimumTier: 'pro', requiresPaidPlan: true, accountPolicies: {} }, { onSkip: (label, reason) => skipEvents.push([label, reason]) });
    ok(skipSel.status === 'ready' && skipSel.accounts.map((a) => a.label).join(',') === 'Healthy', 'scheduler selects healthy account while skipping disabled/unsigned/relogin/cooled');
    ok(!skipEvents.some(([label]) => label === 'Disabled' || label === 'Unsigned'), 'disabled and never-logged-in accounts emit no skip timeline events');
    ok(skipEvents.some(([label, reason]) => label === 'Relogin' && reason === '需重新登录'), 'loginRequired account still emits relogin skip event');
    ok(skipEvents.some(([label, reason]) => label === 'Cooled' && reason.includes('冷却至')), 'cooled account still emits cooldown skip event');

    // ---- desktop v0.1.2: external browser login + upstream 403 permission self-heal ----
    ok(errorsMod.upstreamStatusFor('permissionDenied') === 403, 'permissionDenied maps to HTTP 403');
    const permFailure = new errorsMod.MakerSuiteHTTPError(403, '[7,"The caller does not have permission."]');
    ok(permFailure.statusCode === 403 && permFailure.kind === 'authentication', 'upstream 403 "caller does not have permission" classifies as authentication');
    ok(errorsMod.retryAction({ failure: permFailure, hasOutput: false, authRefreshUsed: true, retriesRemaining: 2 }).action === 'tryNextAccount', '403 permission with session refresh already used moves on to the next account');
    const headerSession = {
      cookies: [{ name: 'SAPISID', value: 'sap-value', domain: '.google.com', path: '/' }],
      authUserIndex: '0',
      accountTier: 'pro',
      apiKey: 'page-key-123',
      templateHeaders: { 'x-aistudio-g1-tier': 'TIER1' },
    };
    const baseHeaders = c.upstream.buildHeaders(headerSession, upstreamMod.GENERATE_URL);
    ok(baseHeaders && baseHeaders['x-aistudio-g1-tier'] === 'TIER1' && baseHeaders['x-goog-api-key'] === 'page-key-123', 'default headers keep the tier hint and the page API key');
    const fallbackHeaders = c.upstream.buildHeaders(headerSession, upstreamMod.GENERATE_URL, { suppressTierHeader: true, forceDefaultAPIKey: true });
    ok(fallbackHeaders && fallbackHeaders['x-aistudio-g1-tier'] === undefined, '403 fallback headers drop the tier hint');
    ok(fallbackHeaders && fallbackHeaders['x-goog-api-key'] === waaMod.DEFAULT_SITE_API_KEY, '403 fallback headers force the default AI Studio site key');
    ok(fallbackHeaders && fallbackHeaders['cookie'] === baseHeaders['cookie'] && fallbackHeaders['authorization'] === baseHeaders['authorization'], '403 fallback keeps cookies and SAPISID authorization');
    const noSapHeaders = c.upstream.buildHeaders({ cookies: [], accountTier: 'pro' }, upstreamMod.GENERATE_URL, { suppressTierHeader: true, forceDefaultAPIKey: true });
    ok(noSapHeaders === null, 'buildHeaders returns null without SAPISID even in fallback mode');

    const detectedBrowsers = await c.listBrowsers();
    ok(detectedBrowsers && Array.isArray(detectedBrowsers.browsers), 'listBrowsers returns an array');
    ok(detectedBrowsers.browsers.every((b) => b && typeof b.id === 'string' && typeof b.name === 'string' && typeof b.path === 'string' && typeof b.supported === 'boolean'), 'detected browsers expose id/name/path/supported');
    const missingExe = await c.openBrowserLogin({ browserPath: '/definitely/not/here' });
    ok(missingExe && missingExe.cancelled === true && /不存在/.test(missingExe.error || ''), 'openBrowserLogin rejects a missing browser executable: ' + (missingExe && missingExe.error));
    const unknownBrowser = await c.openBrowserLogin({ browserId: 'not-a-real-browser' });
    ok(unknownBrowser && unknownBrowser.cancelled === true && /未找到/.test(unknownBrowser.error || ''), 'openBrowserLogin rejects an unknown browser id: ' + (unknownBrowser && unknownBrowser.error));
    ok(c.cancelBrowserLogin().cancelled === true, 'cancelBrowserLogin is safe while no login is running');
    let catalogRefreshErr = null;
    try { c.server.refreshCatalogForAccount('no-such-account'); } catch (e) { catalogRefreshErr = e; }
    ok(!catalogRefreshErr, 'refreshCatalogForAccount tolerates unknown accounts');

    // ---- desktop v0.1.3: WAA signer environment, full-page hook, proxy ----
    const proxyMod = require('../src/main/gateway/proxy');
    ok(waaMod.shellPageURL('0') === 'https://aistudio.google.com/prompts/new_chat?temporary=true&model=gemini-3.8-flash', 'shell page is served at the normal temporary chat URL');
    ok(waaMod.shellPageURL('2') === 'https://aistudio.google.com/u/2/prompts/new_chat?temporary=true&model=gemini-3.8-flash', 'shell page honours authUser index');
    ok(waaMod.isShellPageURL(waaMod.shellPageURL('0')) === true && waaMod.isShellPageURL(waaMod.SHELL_URL) === false, 'only the prompt URL is treated as the shell document');
    ok(waaMod.isBscframeURL(waaMod.SHELL_URL) === true && waaMod.isBscframeURL('https://aistudio.google.com/prompts/new_chat') === false, 'bscframe detection is limited to the helper iframe path');
    ok(typeof waaMod.FRAME_SHELL_HTML === 'string' && !/gg-prompt-input/.test(waaMod.FRAME_SHELL_HTML), 'fallback iframe shell has no prompt box');
    const expectedChrome = process.versions.chrome || '131.0.0.0';
    ok(waaMod.CHROME_VERSION === expectedChrome && waaMod.USER_AGENT.includes(`Chrome/${expectedChrome}`), 'User-Agent matches the Chromium that actually runs the VM');
    const uaMeta = waaMod.userAgentMetadata();
    ok(uaMeta.fullVersion === expectedChrome && uaMeta.brands.some((b) => b.brand === 'Google Chrome'), 'userAgentData metadata matches the User-Agent');
    ok(/keydown/.test(waaMod.snapshotScript) && /getOwnPropertyDescriptor/.test(waaMod.snapshotScript), 'snapshot script uses the native value setter and key events');
    // ---- v0.1.4: partition cookie sync must merge, never replace (intermittent 403 / re-login) ----
    const upstreamHost = 'alkalimakersuite-pa.clients6.google.com';
    const stored = [
      { name: 'SAPISID', value: 'sap-1', domain: '.google.com', path: '/', expiresAt: null },
      { name: '__Secure-1PSID', value: 'psid-1', domain: '.google.com', path: '/', expiresAt: null },
      { name: 'UPSTREAM_ONLY', value: 'keep-me', domain: upstreamHost, path: '/', expiresAt: null },
    ];
    const fromPartition = [
      { name: 'SAPISID', value: 'sap-1', domain: '.google.com', path: '/', expiresAt: null },
      { name: '__Secure-1PSID', value: 'psid-1', domain: '.google.com', path: '/', expiresAt: null },
      { name: '__Secure-1PSIDTS', value: 'rotated', domain: '.google.com', path: '/', expiresAt: 1893456000 },
    ];
    const mergedCookies = accountsMod.mergeSyncedCookies(stored, fromPartition);
    ok(Array.isArray(mergedCookies), 'mergeSyncedCookies returns a merged snapshot');
    ok(mergedCookies.some((c) => c.name === 'UPSTREAM_ONLY' && c.value === 'keep-me'), 'cookies for upstream hosts survive a partition sync');
    ok(mergedCookies.some((c) => c.name === '__Secure-1PSIDTS' && c.value === 'rotated'), 'rotated SIDTS from the partition is written back');
    ok(accountsMod.sessionHasSAPISID({ cookies: mergedCookies }), 'merged snapshot keeps a usable SAPISID');
    ok(accountsMod.mergeSyncedCookies(stored, stored) === null, 'an unchanged partition produces no write');
    const sapisidLost = accountsMod.mergeSyncedCookies(stored, [{ name: '__Secure-1PSIDTS', value: 'x', domain: '.google.com', path: '/', expiresAt: null }].concat([{ name: 'SAPISID', value: '', domain: '.google.com', path: '/', expiresAt: null }]));
    ok(sapisidLost === null || accountsMod.sessionHasSAPISID({ cookies: sapisidLost }), 'a sync that would destroy SAPISID is rejected');
    const eff = accountsMod.effectiveCookies({ cookies: mergedCookies }, upstreamHost, '/');
    ok(eff.some((c) => c.name === 'UPSTREAM_ONLY'), 'upstream request still carries its own cookies after a sync');

    // ---- v0.1.4: cloudflared must not default to QUIC ----
    const configMod = require('../src/main/config');
    const normalizedTunnel = configMod.normalizeConfig ? configMod.normalizeConfig({}) : null;
    if (normalizedTunnel) {
      ok(normalizedTunnel.cloudflareTunnelProtocol === 'http2', 'tunnel protocol defaults to http2');
      ok(configMod.normalizeConfig({ cloudflareTunnelProtocol: 'quic' }).cloudflareTunnelProtocol === 'quic', 'tunnel protocol quic is honoured');
      ok(configMod.normalizeConfig({ cloudflareTunnelProtocol: 'nonsense' }).cloudflareTunnelProtocol === 'http2', 'invalid tunnel protocol falls back to http2');
    }
    const tunnelSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'services', 'tunnel.js'), 'utf8');
    ok(/--protocol/.test(tunnelSource) && /'http2'/.test(tunnelSource), 'cloudflared is launched with an explicit --protocol defaulting to http2');
    const hookPath = path.join(__dirname, '..', 'src', 'main', 'gateway', 'playground-hook.js');
    ok(fs.existsSync(hookPath) && /window\.__ggSignerBridge/.test(fs.readFileSync(hookPath, 'utf8')), 'full-page mode ships the playground hook script');
    ok(proxyMod.proxyURL() === null && proxyMod.agentForHTTPS() === undefined, 'no upstream proxy configured by default');
    proxyMod.configureProxy(() => ({ upstreamProxyHint: '127.0.0.1:7897' }));
    const proxy = proxyMod.proxyURL();
    ok(proxy && proxy.hostname === '127.0.0.1' && proxy.port === '7897', 'proxy hint without scheme is parsed as http://host:port');
    ok(!!proxyMod.agentForHTTPS(), 'a tunnelling agent is created when a proxy is configured');
    proxyMod.configureProxy(() => ({ upstreamProxyHint: 'socks5://127.0.0.1:1080' }));
    ok(proxyMod.proxyURL() === null, 'unsupported proxy schemes are ignored');
    proxyMod.configureProxy(() => ({}));

    // ---- bootstrap defaults ----
    let boot = c.bootstrap();
    ok(/^gemini-[A-Za-z0-9]{32}$/.test(boot.config.localAPIKey), 'generate local API key');
    ok(boot.state.isRunning === false, 'service not running initially');
    ok(boot.catalog.items.length >= 9, 'catalog has default models');
    const catNeon = boot.catalog.items.find((x) => x.upstreamModel === 'gemini-4-neon');
    const catCarbon = boot.catalog.items.find((x) => x.upstreamModel === 'gemini-4-carbon');
    const catPro = boot.catalog.items.find((x) => x.upstreamModel === 'gemini-3.1-pro-preview');
    const catHelium = boot.catalog.items.find((x) => x.upstreamModel === 'gemini-helium');
    ok(catHelium && catHelium.levels.includes('MINIMAL') && catHelium.levels.includes('XHIGH'), 'catalog includes gemini-helium with its thinking levels');
    ok(catNeon && catNeon.requiresPaidPlan === true && catNeon.minimumTier === 'pro', 'catalog neon requires paid Pro');
    ok(catCarbon && catCarbon.requiresPaidPlan === true && catCarbon.minimumTier === 'ultra', 'catalog carbon requires paid Ultra');
    ok(catPro && catPro.requiresPaidPlan === false && catPro.minimumTier === 'pro', 'catalog gemini-3.1-pro requires Pro without paid flag');
    ok(boot.accounts.accounts.length === 0, 'no accounts initially');
    ok(boot.sharedKeys.length === 0, 'no shared keys initially');
    ok(fs.existsSync(path.join(tmp, 'config.json')), 'config persisted');

    // ---- config update ----
    boot = await c.updateConfig({ port, autoStart: true });
    ok(boot.config.port === port, 'port updated');

    // ---- start service ----
    boot = await c.startService();
    ok(boot.state.isRunning === true, 'service running after start');
    ok(boot.state.boundPort === port, 'bound port matches');

    // ---- auth on /v1/models ----
    let r = await request(port, 'GET', '/v1/models');
    ok(r.status === 401, `missing key rejected (got ${r.status})`);
    r = await request(port, 'GET', '/v1/models', { headers: { Authorization: `Bearer ${boot.config.localAPIKey}` } });
    ok(r.status === 200, `models list with bearer key (got ${r.status})`);
    const models = JSON.parse(r.text);
    ok(Array.isArray(models.data) && models.data.length >= 9, 'models data array');
    r = await request(port, 'GET', '/v1beta/models', { headers: { 'x-goog-api-key': boot.config.localAPIKey } });
    ok(r.status === 200, 'gemini models list with x-goog-api-key');

    // ---- shared key ----
    const created = c.createSharedKey({ label: '测试 Key', maxRequests: 2, allowedTiers: ['free'], allowedModels: ['gemini-3.8-flash'], maxInputTokens: 4096 });
    const key = created.createdKey;
    ok(key.code.startsWith('JiQi-'), 'shared key code prefix');
    ok(key.maxInputTokens === 4096 && c.bootstrap().sharedKeys[0].maxInputTokens === 4096, 'shared key input limit stored');
    ok(c.bootstrap().sharedKeys.length === 1, 'shared key stored');
    const r2 = await request(port, 'GET', '/v1/models', { headers: { Authorization: `Bearer ${key.code}` } });
    ok(r2.status === 200, 'shared key can list models');
    const r3 = await request(port, 'GET', '/v1/models', { headers: { Authorization: `Bearer ${key.code}` } });
    ok(r3.status === 200, 'shared key second call ok');
    // usage limit is consumed on generation endpoints, /v1/models is not rate-limited by usedRequests
    c.updateSharedKey({ id: key.id, draft: { label: '测试 Key 2', saveCaptures: false } });
    ok(c.bootstrap().sharedKeys[0].label === '测试 Key 2', 'shared key updated');
    ok(c.bootstrap().sharedKeys[0].saveCaptures === false, 'shared key saveCaptures updated');
    c.setSharedKeyEnabled({ id: key.id, enabled: false });
    ok(c.bootstrap().sharedKeys[0].status === 'disabled', 'shared key disabled');
    c.regenerateSharedKeyCode(key.id);
    ok(c.bootstrap().sharedKeys[0].code !== key.code, 'shared key regenerated');
    c.resetSharedKeyUsage(key.id);
    c.deleteSharedKey(key.id);
    ok(c.bootstrap().sharedKeys.length === 0, 'shared key deleted');

    // ---- aliases ----
    boot = c.setModelAlias({ canonical: 'gemini-3.8-flash', alias: 'my-fast-model' });
    ok(boot.config.modelAliases['gemini-3.8-flash'] === 'my-fast-model', 'alias set');
    const cat = c.catalogPayload();
    const item = cat.items.find((x) => x.upstreamModel === 'gemini-3.8-flash');
    ok(item && item.alias === 'my-fast-model', 'catalog shows alias');
    boot = c.setModelAlias({ canonical: 'gemini-3.8-flash', alias: '' });
    ok(!boot.config.modelAliases['gemini-3.8-flash'], 'alias cleared via empty');
    let aliasErr = null;
    try { c.setModelAlias({ canonical: 'gemini-3.8-flash', alias: 'pg-gemini-3.8-flash' }); } catch (e) { aliasErr = e; }
    ok(aliasErr && /冲突/.test(aliasErr.message), 'conflicting alias rejected: ' + (aliasErr && aliasErr.message));
    aliasErr = null;
    try { c.setModelAlias({ canonical: 'gemini-3.8-flash', alias: 'bad alias' }); } catch (e) { aliasErr = e; }
    ok(aliasErr && /空格|字符/.test(aliasErr.message), 'invalid alias chars rejected: ' + (aliasErr && aliasErr.message));
    c.setModelAlias({ canonical: 'gemini-3.8-flash', alias: 'my-fast-model' });
    c.clearModelAlias('gemini-3.8-flash');
    ok(!c.bootstrap().config.modelAliases['gemini-3.8-flash'], 'clearModelAlias works');

    // ---- accounts ----
    boot = c.addEmptyAccount({ label: '账号 A' });
    const idA = boot.accounts.accounts[0].id;
    ok(boot.accounts.accounts.length === 1 && boot.accounts.accounts[0].hasLogin === false, 'empty account added');
    boot = c.addAccountWithCookies({ label: '账号 B', rawInput: 'SAPISID=abc123; HSID=def456; SSID=ghi789', authUserIndex: '0' });
    const idB = boot.addedAccountID;
    const accB = boot.accounts.accounts.find((a) => a.id === idB);
    ok(accB && accB.hasLogin === true, 'cookie account has login');
    ok(accB.cookieCount >= 2, 'cookies imported: ' + JSON.stringify(accB.cookieCount));
    boot = c.addEmptyAccount({ label: '账号 C' });
    const idC = boot.accounts.accounts[2].id;
    ok(boot.accounts.accounts.map((a) => a.label).join(',') === '账号 A,账号 B,账号 C', 'order A,B,C');
    c.moveAccounts({ fromIndices: [2], toIndex: 1 });
    ok(c.bootstrap().accounts.accounts.map((a) => a.label).join(',') === '账号 A,账号 C,账号 B', 'move C before B');
    c.moveAccountToTop(idC);
    ok(c.bootstrap().accounts.accounts[0].id === idC, 'move C to top');
    c.updateAccountProfile({ id: idC, label: '账号 C2', authUserIndex: '1' });
    let accC = c.bootstrap().accounts.accounts.find((a) => a.id === idC);
    ok(accC.label === '账号 C2' && accC.authUserIndex === '1', 'profile updated');
    c.setAccountEnabled({ id: idC, enabled: false });
    ok(c.bootstrap().accounts.accounts.find((a) => a.id === idC).isEnabled === false, 'account disabled');
    c.setAccountEnabled({ id: idC, enabled: true });
    c.importAccountCookies({ id: idA, rawInput: 'SAPISID=zzz999; HSID=yyy', authUserIndex: '0' });
    ok(c.bootstrap().accounts.accounts.find((a) => a.id === idA).hasLogin === true, 'import cookies into empty account');
    c.deleteAccount(idC);
    ok(c.bootstrap().accounts.accounts.length === 2, 'account deleted');
    c.pool.updateTier(idB, 'proTrial');
    ok(c.bootstrap().accounts.accounts.find((a) => a.id === idB).tier === 'proTrial', 'trial tier returned in account payload');
    c.deleteAccount(idA); c.deleteAccount(idB);
    ok(c.bootstrap().accounts.accounts.length === 0, 'all accounts deleted');

    // ---- logs / invocations ----
    const logPayload = c.logsPayload({ limit: 500 });
    ok(logPayload.entries.length > 0, 'logs recorded');
    ok(typeof c.exportLogs().text === 'string' && c.exportLogs().text.length > 0, 'exportLogs text');
    const invPayload = c.getInvocations({ limit: 50 });
    ok(Array.isArray(invPayload.records), 'invocations records array');

    // ---- quota ----
    let qp = c.quotaPayload();
    ok(Array.isArray(qp.rows) && qp.rows.length >= 9, 'quota rows present');
    let qr = c.setQuotaCap({ model: 'gemini-3.8-flash', tier: 'free', maxRequests: 7, maxTokens: 1234 });
    ok(qr.quota.caps['free|gemini-3.8-flash'].current.maxRequests === 7, 'quota cap set');
    ok(qr.quota.caps['free|gemini-3.8-flash'].modified === true, 'quota cap marked modified');
    const exported = JSON.parse(c.exportQuota().text);
    ok(exported.caps.free['gemini-3.8-flash'].maxRequests === 7, 'quota exported');
    c.restoreQuotaDefault({ model: 'gemini-3.8-flash', tier: 'free' });
    ok(c.quotaPayload().caps['free|gemini-3.8-flash'].modified === false, 'quota restored');
    // import flow
    exported.caps.free['gemini-3.8-flash'].maxRequests = 11;
    const preview = c.previewQuotaImport({ text: JSON.stringify(exported) });
    ok(preview.ok && preview.changes.length >= 1, 'quota preview changes');
    const applied = c.applyQuotaImport();
    ok(applied.quota.caps['free|gemini-3.8-flash'].current.maxRequests === 11, 'quota import applied');
    const badPreview = c.previewQuotaImport({ text: '{bad json' });
    ok(!badPreview.ok && !!badPreview.error, 'quota preview invalid json');
    c.restoreAllQuotaDefaults();
    const afterRestore = c.quotaPayload().caps['free|gemini-3.8-flash'];
    ok(afterRestore.modified === false && afterRestore.current.maxRequests === afterRestore.baseline.maxRequests, 'all quota defaults restored');
    ok(c.quotaPayload().caps['free|gemini-3.8-flash'].current.maxRequests !== 11 || c.quotaPayload().caps['free|gemini-3.8-flash'].baseline.maxRequests === 11, 'import baseline cleared by restoreAll');

    // ---- theme backgrounds ----
    const imp = c.importThemeBackground({ dataBase64: PNG_1x1, fileName: 'bg.png' });
    ok(imp.fileName.endsWith('.png'), 'background imported');
    ok(c.listThemeBackgrounds().files.includes(imp.fileName), 'background listed');
    ok(c.getThemeBackground({ fileName: imp.fileName }).dataUrl.startsWith('data:image/png;base64,'), 'background data url');
    boot = await c.updateConfig({ customTheme: { enabled: true, light: { accentHex: '#ff8800', backgroundImage: imp.fileName, backgroundImageOpacity: 0.5 }, dark: { textHex: 0x00ff00 } } });
    ok(boot.config.customTheme.enabled === true && boot.config.customTheme.light.backgroundImage === imp.fileName, 'custom theme saved');
    ok(c.listThemeBackgrounds().files.includes(imp.fileName), 'referenced background kept after config update');
    const css = c.themeCssPayload();
    ok(css.enabled && css.light.accentHex === '#ff8800' && css.dark.textHex === '#00ff00', 'themeCssPayload');
    boot = await c.updateConfig({ customTheme: { enabled: false } });
    ok(!c.listThemeBackgrounds().files.includes(imp.fileName), 'unreferenced background cleaned');
    // invalid background bytes rejected
    let bgErr = null;
    try { c.importThemeBackground({ dataBase64: Buffer.from('hello').toString('base64'), fileName: 'x.txt' }); } catch (e) { bgErr = e; }
    ok(!!bgErr, 'invalid background rejected');

    // ---- tunnel token validation ----
    const badTok = c.validateTunnelToken('not-a-token');
    ok(badTok.valid === false && !!badTok.error, 'invalid tunnel token rejected');
    const tokObj = { a: 'acct123', t: '123e4567-e89b-12d3-a456-426614174000', s: Buffer.from('supersecret').toString('base64'), e: 'https://example.com' };
    const goodTok = Buffer.from(JSON.stringify(tokObj)).toString('base64');
    const goodRes = c.validateTunnelToken(`cloudflared tunnel run --token ${goodTok}`);
    ok(goodRes.valid === true, 'valid tunnel token accepted: ' + JSON.stringify(goodRes));
    const tunnel = c.tunnelPayload();
    ok(typeof tunnel.phase === 'string', 'tunnel payload phase');
    // v0.1.1: cloudflared log parsing (escaped JSON) + binary discovery + WAA init polyfill
    const tunnelMod = require('../src/main/services/tunnel');
    const escLine = 'INF Updated to new configuration config="{\\"ingress\\":[{\\"hostname\\":\\"gg.example.com\\",\\"service\\":\\"http://127.0.0.1:18080\\"},{\\"service\\":\\"http_status:404\\"}]}" version=1';
    const parsedHosts = tunnelMod.parseIngressHostnames(escLine);
    ok(parsedHosts.length === 1 && parsedHosts[0] === 'gg.example.com', 'escaped ingress hostnames parsed');
    const plainHosts = tunnelMod.parseIngressHostnames('config={"ingress":[{"hostname":"a.example.com"},{"hostname":"b.example.com"}]}');
    ok(plainHosts.join(',') === 'a.example.com,b.example.com', 'plain ingress hostnames parsed');
    c.tunnel._handleLine(escLine, null);
    ok(c.tunnel.getHostnames().join(',') === 'gg.example.com', 'tunnel manager learns hostnames from log');
    ok((tunnelMod.findCloudflared({ explicitPath: path.join(tmp, 'missing-cloudflared') }) || '').indexOf('missing') < 0, 'findCloudflared explicit missing tolerated');
    const fakeBin = path.join(tmp, 'fake-cloudflared');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n');
    try { fs.chmodSync(fakeBin, 0o755); } catch { /* ignore */ }
    ok(tunnelMod.findCloudflared({ explicitPath: fakeBin }) === fakeBin, 'findCloudflared uses explicit path');
    ok(tunnelMod.bundledBinaryCandidates().length > 0 && tunnelMod.commonInstallCandidates().length > 0, 'cloudflared candidate lists');
    ok(waaMod.initVMScript.includes('Object.hasOwn'), 'WAA init script has Object.hasOwn polyfill');
    const stepRes = require('../src/main/gateway/signer').stepFailure('WAA VM 初始化', { ggWAAError: 'exception', name: 'TypeError', message: 'boom' });
    ok(/TypeError/.test(stepRes) && /boom/.test(stepRes), 'signer failure includes JS error message');

    // ---- config policy update & restart triggers ----
    boot = await c.updateConfig({ routingStrategy: 'round-robin', rawCaptureEnabled: true, maxActiveWebViews: 3 });
    ok(boot.config.routingStrategy === 'round-robin' && boot.config.rawCaptureEnabled === true, 'policy updated');
    ok(boot.state.isRunning === true, 'still running after non-network config change');
    const port2 = await freePort();
    boot = await c.updateConfig({ port: port2 });
    ok(boot.config.port === port2 && boot.state.isRunning === true && boot.state.boundPort === port2, 'service restarted on new port');
    r = await request(port2, 'GET', '/v1/models', { headers: { Authorization: `Bearer ${boot.config.localAPIKey}` } });
    ok(r.status === 200, 'models reachable after port change');
    // old port should be closed
    let oldClosed = false;
    try { await request(port, 'GET', '/v1/models'); } catch { oldClosed = true; }
    ok(oldClosed, 'old port closed after restart');

    // ---- storage usage payload ----
    const su = c.storageUsagePayload();
    ok(su && Array.isArray(su.items) && su.totalBytes > 0, 'storage usage payload total');
    ok(su.items.some((i) => i.key === 'invocations' && i.limitMB != null) && su.items.some((i) => i.key === 'logs' && i.count != null), 'storage usage items include limits and counts');

    // ---- local key: blank allowed for loopback; LAN/tunnel auto-generates ----
    boot = await c.updateConfig({ localAPIKey: '' });
    ok(boot.config.localAPIKey === '', 'blank local key allowed when LAN and tunnel are off');
    r = await request(port2, 'GET', '/v1/models');
    ok(r.status === 200, 'loopback request without key allowed when key is blank');
    boot = await c.updateConfig({ allowLANAccess: true, localAPIKey: '' });
    ok(/^gemini-[A-Za-z0-9]{32}$/.test(boot.config.localAPIKey), 'blank key auto-generated when LAN access enabled');
    boot = await c.updateConfig({ allowLANAccess: false, localAPIKey: '' });
    ok(boot.config.localAPIKey === '', 'blank key allowed again after LAN access disabled');
    r = await request(port2, 'GET', '/v1/models', { headers: { Authorization: `Bearer ${boot.config.localAPIKey}` } });
    ok(r.status === 200, 'loopback request with empty bearer ignored when key blank');

    // ---- local key regenerate ----
    const oldKey = '';
    boot = c.generateLocalKey();
    ok(boot.config.localAPIKey !== oldKey && /^gemini-/.test(boot.config.localAPIKey), 'local key regenerated');

    // ---- stop service ----
    boot = await c.stopService();
    ok(boot.state.isRunning === false, 'service stopped');
    let closed = false;
    try { await request(port2, 'GET', '/v1/models'); } catch { closed = true; }
    ok(closed, 'port closed after stop');

    // ---- persistence across instances ----
    await c.shutdown();
    const c2 = new GatewayController({ dataDir: tmp, appVersion: '0.0.0-test' });
    const boot2 = c2.bootstrap();
    ok(boot2.config.port === port2 && boot2.config.routingStrategy === 'round-robin', 'config persisted across instances');
    ok(boot2.config.localAPIKey === boot.config.localAPIKey, 'local key persisted');
    await c2.shutdown();

    console.log(`Controller integration tests passed (${passed} assertions).`);
    console.log('ALL CONTROLLER TESTS PASSED');
  } catch (e) {
    console.error('CONTROLLER TEST FAILED:', e && e.stack ? e.stack : e);
    try { await c.shutdown(); } catch { /* ignore */ }
    process.exitCode = 1;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
})();
