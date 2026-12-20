'use strict';
// InvocationTrace (RequestRecord.swift) — live tracking of one gateway request.

const util = require('../util');
const { pacificDayKey } = require('../services/quota');

const CAPTURE_LIMIT = 768;
const ERROR_LIMIT = 2048;

function sanitizeDetail(text) {
  return String(text == null ? '' : text)
    .replace(/SAPISIDHASH\s+[^\s,;]+/gi, 'SAPISIDHASH [redacted]')
    .replace(/\b((?:__Secure-)?(?:SAPISID|SID|HSID|SSID|APISID))\s*=\s*[^;\s]+/gi, '$1=[redacted]')
    .replace(/\b(SAPISID1PHASH|SAPISID3PHASH)\s+[^\s,;]+/gi, '$1 [redacted]');
}

function limitText(text, limit) {
  const s = String(text == null ? '' : text);
  if (Buffer.byteLength(s, 'utf8') <= limit) return s;
  return Buffer.from(s, 'utf8').subarray(0, Math.max(0, limit)).toString('utf8');
}

function createRequestRecord({ id, startedAt, protocolKind, path, model, upstreamModel, thinkingLevel, disableThinking, delivery, clientUserAgent, trace }) {
  return {
    id: id || util.uuid().toLowerCase(),
    startedAt,
    quotaDay: pacificDayKey(startedAt),
    protocolKind,
    path: limitText(sanitizeDetail(path || ''), 1024),
    model: limitText(sanitizeDetail(model || ''), 512),
    upstreamModel: upstreamModel || '',
    thinkingLevel: thinkingLevel || null,
    disableThinking: !!disableThinking,
    delivery,
    clientUserAgent: clientUserAgent ? limitText(sanitizeDetail(clientUserAgent), 512) : null,
    accountID: null,
    accountLabel: '',
    accountTier: null,
    status: 'active',
    httpStatus: null,
    inputTokens: null,
    toolInputTokens: null,
    outputTokens: null,
    thoughtsTokens: null,
    cachedTokens: null,
    totalTokens: null,
    durationMs: null,
    ttftMs: null,
    signingMs: null,
    generationStartMs: null,
    generationStartTokens: null,
    generationEndMs: null,
    retryCount: 0,
    switchCount: 0,
    continuationRounds: 1,
    finishReason: null,
    clientFinishReason: null,
    errorStatus: null,
    errorMessage: null,
    toolNames: [],
    toolCallCount: null,
    groundingSources: 0,
    hasImageInput: false,
    promptBlocked: false,
    appliedThinkingLevel: null,
    thinkingBudget: null,
    quotaAttempts: null,
    events: [],
    keyID: null,
    keyName: '',
  };
}

class InvocationTrace {
  constructor(record, { started = Date.now(), onProgress = null } = {}) {
    this.record = record;
    this.id = record.id;
    this.startedAt = record.startedAt;
    this.startedMs = started;
    this.onProgress = onProgress;
    this.groundingURLs = new Set();
    this.toolCallIDs = new Set();
    this.lastProgressPublishedMs = Number.MIN_SAFE_INTEGER;
    this.record.events = [{ kind: 'received', offsetMs: 0, detail: `POST ${record.path}` }];
    if (record.upstreamModel) {
      const thought = record.thinkingLevel ? ` · 思考 ${record.thinkingLevel}` : (record.disableThinking ? ' · 关闭思考' : '');
      this._append('resolved', `${record.model} → ${record.upstreamModel}${thought}`);
    }
  }

  get snapshot() { return this.record; }
  get elapsedMs() { return Math.max(0, Date.now() - this.startedMs); }
  get accountLabel() { return this.record.accountLabel; }
  get keyID() { return this.record.keyID; }
  get keyName() { return this.record.keyName; }

  _notify() { if (this.onProgress) { try { this.onProgress(this.id); } catch {} } }

  _append(kind, detail) {
    if (this.record.events.length >= 128) this.record.events.splice(96, 1);
    this.record.events.push({
      kind, offsetMs: this.elapsedMs,
      detail: limitText(sanitizeDetail(detail), CAPTURE_LIMIT),
    });
  }

  enableQuotaTracking() { if (this.record.quotaAttempts === null) this.record.quotaAttempts = []; }

  recordUpstreamCallAccepted(accountID, accountLabel, accountTier, upstreamModel, date = Date.now()) {
    const dayKey = pacificDayKey(date);
    let attempts = this.record.quotaAttempts || [];
    let idx = -1;
    for (let i = attempts.length - 1; i >= 0; i--) {
      const a = attempts[i];
      if (a.accountID === accountID && a.upstreamModel === upstreamModel && a.countedCall) { idx = i; break; }
    }
    if (idx < 0) {
      for (let i = attempts.length - 1; i >= 0; i--) {
        const a = attempts[i];
        if (a.accountID === accountID && (a.upstreamModel === upstreamModel || !a.upstreamModel)
          && !a.countedCall && !a.hitRequestLimit && !a.hitTokenLimit) { idx = i; break; }
      }
    }
    if (idx >= 0) {
      const a = attempts[idx];
      if (!a.quotaDay) a.quotaDay = dayKey;
      if (a.startedAt == null) a.startedAt = date;
      if (!a.accountLabel && (accountLabel || this.record.accountLabel)) a.accountLabel = accountLabel || this.record.accountLabel;
      if (!a.accountTier && (accountTier || this.record.accountTier)) a.accountTier = accountTier || this.record.accountTier;
      if (!a.countedCall) {
        a.upstreamModel = upstreamModel;
        a.startedAt = date;
        a.quotaDay = dayKey;
        a.countedCall = true;
        if (!a.accountLabel && accountLabel) a.accountLabel = accountLabel;
        if ((!a.accountTier || a.accountTier === 'unknown') && accountTier && accountTier !== 'unknown') a.accountTier = accountTier;
      }
    } else {
      attempts.push({
        accountID, accountLabel: accountLabel || (this.record.accountID === accountID ? this.record.accountLabel : null),
        accountTier: accountTier || (this.record.accountID === accountID ? this.record.accountTier : null),
        upstreamModel, startedAt: date, quotaDay: dayKey, countedCall: true,
        tokens: 0, hitRequestLimit: false, hitTokenLimit: false,
      });
    }
    this.record.quotaAttempts = attempts;
  }

  recordDailyQuotaHit(accountID, accountLabel, accountTier, upstreamModel, hitRequestLimit, hitTokenLimit, date = Date.now()) {
    if (!hitRequestLimit && !hitTokenLimit) return;
    const dayKey = pacificDayKey(date);
    let attempts = this.record.quotaAttempts || [];
    let idx = -1;
    for (let i = attempts.length - 1; i >= 0; i--) {
      const a = attempts[i];
      if (a.accountID === accountID && (a.upstreamModel === upstreamModel || !a.upstreamModel) && !a.countedCall) { idx = i; break; }
    }
    if (idx < 0) {
      attempts.push({
        accountID, accountLabel: accountLabel || (this.record.accountID === accountID ? this.record.accountLabel : null),
        accountTier: accountTier || (this.record.accountID === accountID ? this.record.accountTier : null),
        upstreamModel, startedAt: date, quotaDay: dayKey, countedCall: false,
        tokens: 0, hitRequestLimit: !!hitRequestLimit, hitTokenLimit: !!hitTokenLimit,
      });
    } else {
      const a = attempts[idx];
      a.upstreamModel = upstreamModel;
      a.startedAt = date;
      a.quotaDay = dayKey;
      if (hitRequestLimit) a.hitRequestLimit = true;
      if (hitTokenLimit) a.hitTokenLimit = true;
      if (!a.accountLabel && accountLabel) a.accountLabel = accountLabel;
      if ((!a.accountTier || a.accountTier === 'unknown') && accountTier && accountTier !== 'unknown') a.accountTier = accountTier;
    }
    this.record.quotaAttempts = attempts;
  }

  select(account, strategy, date = Date.now()) {
    const r = this.record;
    if (r.status !== 'active') return;
    const dayKey = pacificDayKey(date);
    const switched = r.accountID != null && r.accountID !== account.id;
    if (switched) r.switchCount += 1;
    this._append(switched ? 'switched' : 'selected', `${strategy === 'round-robin' ? '轮询' : '填充优先'} · ${account.label}`);
    r.accountID = account.id;
    r.accountLabel = account.label;
    r.accountTier = account.session ? account.session.accountTier : null;
    if (Array.isArray(r.quotaAttempts)) {
      const modelName = r.upstreamModel || r.model;
      const last = r.quotaAttempts[r.quotaAttempts.length - 1];
      const hasPendingStub = !!last && last.accountID === account.id && !last.countedCall && !last.hitRequestLimit && !last.hitTokenLimit;
      if (!hasPendingStub) {
        r.quotaAttempts.push({
          accountID: account.id, accountLabel: account.label,
          accountTier: account.session ? account.session.accountTier : null,
          upstreamModel: modelName, startedAt: date, quotaDay: dayKey,
          countedCall: false, tokens: 0, hitRequestLimit: false, hitTokenLimit: false,
        });
      }
    }
    this.lastProgressPublishedMs = this.elapsedMs;
    this._notify();
  }

  markReplay() {
    const r = this.record;
    if (r.status !== 'active') return;
    r.accountLabel = '补发缓存';
    this._append('selected', '命中补发缓存');
    this.lastProgressPublishedMs = this.elapsedMs;
    this._notify();
  }

  add(kind, detail) {
    if (this.record.status !== 'active') return;
    this._append(kind, detail);
    this.lastProgressPublishedMs = this.elapsedMs;
    this._notify();
  }

  retry(detail) {
    if (this.record.status !== 'active') return;
    this.record.retryCount += 1;
    this._append('retry', detail);
    this.lastProgressPublishedMs = this.elapsedMs;
    this._notify();
  }

  signed(milliseconds) {
    if (this.record.status !== 'active') return;
    this.record.signingMs = (this.record.signingMs || 0) + milliseconds;
    this._append('signed', milliseconds < 1000 ? `${milliseconds} ms` : `${(milliseconds / 1000).toFixed(2)} s`);
    this.lastProgressPublishedMs = this.elapsedMs;
    this._notify();
  }

  continued(round, limit) {
    if (this.record.status !== 'active' || round <= this.record.continuationRounds) return;
    this.record.continuationRounds = round;
    this._append('continued', `第 ${round} 轮 · 输出上限 ${limit} tokens`);
    this.lastProgressPublishedMs = this.elapsedMs;
    this._notify();
  }

  inspectInput(request, notify = true) {
    let hasImage = false;
    if (request && Array.isArray(request.contents)) {
      for (const content of request.contents) {
        const parts = content && Array.isArray(content.parts) ? content.parts : [];
        for (const part of parts) {
          const mime = (part && part.inlineData && part.inlineData.mimeType) || (part && part.fileData && part.fileData.mimeType);
          if (typeof mime === 'string' && mime.startsWith('image/')) { hasImage = true; break; }
        }
        if (hasImage) break;
      }
    }
    const thinking = request && request.generationConfig ? request.generationConfig.thinkingConfig : null;
    this.record.hasImageInput = hasImage;
    this.record.appliedThinkingLevel = thinking && typeof thinking.thinkingLevel === 'string' ? limitText(thinking.thinkingLevel, 32) : null;
    this.record.thinkingBudget = thinking && Number.isFinite(thinking.thinkingBudget) ? Math.trunc(thinking.thinkingBudget) : null;
    if (notify) {
      this.lastProgressPublishedMs = this.elapsedMs;
      this._notify();
    }
  }

  observe(chunk) {
    const r = this.record;
    if (r.status !== 'active') return;
    const nowMs = this.elapsedMs;
    const parts = chunk.parts || [];
    const isContentPart = (p) => (p.text !== null && p.text !== undefined && p.text !== '')
      || p.inlineData != null || p.fileData != null || p.executableCode != null || p.codeExecutionResult != null
      || (p.functionCall != null && String(p.functionCall.name || '').trim() !== '');
    const first = r.ttftMs == null && (!r.stream || parts.some(isContentPart));
    if (first) this._recordFirstContent(r.stream ? '收到上游首段内容' : '收到上游首段响应');
    let emittedEvent = first;
    const previousGenerated = r.outputTokens != null ? (r.outputTokens + (r.thoughtsTokens || 0)) : 0;
    if (chunk.usageMetadata) {
      const u = chunk.usageMetadata;
      r.inputTokens = Math.max(r.inputTokens || 0, u.promptTokenCount || 0);
      if ((u.toolUsePromptTokenCount || 0) > 0) r.toolInputTokens = Math.max(r.toolInputTokens || 0, u.toolUsePromptTokenCount);
      r.outputTokens = Math.max(r.outputTokens || 0, u.candidatesTokenCount || 0);
      r.thoughtsTokens = Math.max(r.thoughtsTokens || 0, u.thoughtsTokenCount || 0);
      r.cachedTokens = Math.max(r.cachedTokens || 0, u.cachedContentTokenCount || 0);
      r.totalTokens = Math.max(r.totalTokens || 0, u.totalTokenCount || 0);
      if (Array.isArray(r.quotaAttempts)) {
        for (let i = r.quotaAttempts.length - 1; i >= 0; i--) {
          const a = r.quotaAttempts[i];
          if (a.countedCall && a.accountID === r.accountID) { a.tokens = effectiveQuotaTokens(r); break; }
        }
      }
      const currentGenerated = (r.outputTokens || 0) + (r.thoughtsTokens || 0);
      if (currentGenerated > 0) {
        if (r.generationStartMs == null) {
          r.generationStartMs = nowMs;
          r.generationStartTokens = currentGenerated;
          r.generationEndMs = nowMs;
        } else if (currentGenerated > previousGenerated) {
          r.generationEndMs = nowMs;
        }
      }
    }
    if (chunk.finishReason) r.finishReason = chunk.finishReason;
    if (chunk.promptFeedback && chunk.promptFeedback.isBlocked) {
      r.promptBlocked = true;
      r.finishReason = chunk.promptFeedback.blockReason;
    }
    for (const part of parts) {
      const call = part.functionCall;
      if (!call || !String(call.name || '').trim()) continue;
      if (call.id) {
        if (this.toolCallIDs.size >= 256) continue;
        const limited = limitText(call.id, 256);
        if (this.toolCallIDs.has(limited)) continue;
        this.toolCallIDs.add(limited);
      }
      r.toolCallCount = (r.toolCallCount || 0) + 1;
      const name = limitText(call.name, 128);
      if (r.toolNames.length < 32 && !r.toolNames.includes(name)) r.toolNames.push(name);
      this._append('tool', name);
      emittedEvent = true;
    }
    if (chunk.groundingMetadata && this.groundingURLs.size < 256) {
      const previous = this.groundingURLs.size;
      const refs = chunk.groundingMetadata.sourceReferences || [];
      for (const src of refs) {
        const url = src && (typeof src === 'string' ? src : (src.uri || src.url || ''));
        if (!url) continue;
        this.groundingURLs.add(limitText(url, 2048));
        if (this.groundingURLs.size === 256) break;
      }
      if (this.groundingURLs.size !== previous) {
        r.groundingSources = this.groundingURLs.size;
        if (previous === 0) {
          this._append('grounded', '收到搜索来源');
          emittedEvent = true;
        }
      }
    }
    const throttled = this.lastProgressPublishedMs === Number.MIN_SAFE_INTEGER || (nowMs - this.lastProgressPublishedMs) >= 250;
    if (emittedEvent || throttled) {
      this.lastProgressPublishedMs = nowMs;
      this._notify();
    }
  }

  setClientFinishReason(reason) {
    if (reason) this.record.clientFinishReason = reason;
  }

  complete(status, code, errorStatus, error) {
    const r = this.record;
    r.status = status;
    r.httpStatus = code;
    r.durationMs = this.elapsedMs;
    r.errorStatus = errorStatus || null;
    r.errorMessage = error != null ? limitText(sanitizeDetail(error), ERROR_LIMIT) : null;
    const result = r.finishReason || r.clientFinishReason || `HTTP ${code}`;
    const detail = r.clientFinishReason ? (r.clientFinishReason === result ? result : `${result} → ${r.clientFinishReason}`) : result;
    this._append('finished', detail);
    return r;
  }

  _recordFirstContent(detail) {
    if (this.record.ttftMs != null) return;
    this.record.ttftMs = this.elapsedMs;
    this._append('firstContent', detail);
  }
}

function effectiveQuotaTokens(r) {
  const input = (r.inputTokens || 0) + (r.toolInputTokens || 0);
  const generated = (r.outputTokens || 0) + (r.thoughtsTokens || 0);
  return Math.max(input + generated, Math.max(0, r.totalTokens || 0));
}

module.exports = { InvocationTrace, createRequestRecord, effectiveQuotaTokens, limitText, sanitizeDetail };
