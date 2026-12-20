'use strict';
// Upstream error classification (MakerSuiteHTTPError.swift), retry policy
// (MakerSuiteRetryAction) and client-facing error envelopes (ClientAPIError.swift).

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function toInt(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return parseInt(v.trim(), 10);
  return null;
}
function toStr(v) { return typeof v === 'string' ? v : null; }

function parseBody(rawBody) {
  let text = String(rawBody || '').trim();
  if (text.startsWith(")]}'")) text = text.slice(4).trim();
  if (text.startsWith('[,')) text = '[null,' + text.slice(2);
  try { return JSON.parse(text); } catch { return null; }
}

function rpcStatusName(code) {
  const map = {
    1: 'CANCELLED', 2: 'UNKNOWN', 3: 'INVALID_ARGUMENT', 4: 'DEADLINE_EXCEEDED', 5: 'NOT_FOUND',
    6: 'ALREADY_EXISTS', 7: 'PERMISSION_DENIED', 8: 'RESOURCE_EXHAUSTED', 9: 'FAILED_PRECONDITION',
    10: 'ABORTED', 11: 'OUT_OF_RANGE', 12: 'UNIMPLEMENTED', 13: 'INTERNAL', 14: 'UNAVAILABLE',
    15: 'DATA_LOSS', 16: 'UNAUTHENTICATED',
  };
  return map[code] || null;
}

function httpStatusForRPCCode(code) {
  const map = {
    1: 503, 2: 500, 3: 400, 4: 504, 5: 404, 6: 409, 7: 403, 8: 429, 9: 400, 10: 409, 11: 400,
    12: 501, 13: 500, 14: 503, 15: 500, 16: 401,
  };
  return map[code] || 502;
}

function isPerMinuteViolation(v) {
  const quotaID = Array.isArray(v) && typeof v[4] === 'string' ? v[4].toLowerCase() : '';
  if (quotaID.includes('perminute')) return true;
  const desc = Array.isArray(v) && typeof v[1] === 'string' ? v[1].toLowerCase() : '';
  return desc.includes('per minute');
}

function hasRateLimitReason(details) {
  const errorInfoType = 'type.googleapis.com/google.rpc.ErrorInfo';
  const geminiDetailType = 'type.googleapis.com/google.internal.alkali.applications.makersuite.v1.GeminiApiErrorDetails';
  for (const detail of details || []) {
    if (!Array.isArray(detail) && !isObj(detail)) continue;
    if ((detail[0] === errorInfoType && detail[1] && detail[1][0] === 'RATE_LIMIT_EXCEEDED')
      || (detail['@type'] === errorInfoType && detail.reason === 'RATE_LIMIT_EXCEEDED')) return true;
    if (detail[0] === geminiDetailType && Array.isArray(detail[1])) {
      const slots = detail[1];
      for (const idx of [28, 29]) {
        if (idx >= 0 && idx < slots.length && slots[idx] && Array.isArray(slots[idx][0])) {
          if (slots[idx][0].some(isPerMinuteViolation)) return true;
        }
      }
    }
  }
  return false;
}

function parseMetric(violation) {
  if (!Array.isArray(violation)) return null;
  const rawQuotaID = typeof violation[4] === 'string' ? violation[4].trim() : '';
  if (rawQuotaID) {
    if (rawQuotaID === 'GenerateRequestsPerProjectPerUserPerModelPerDay') return 'requests';
    if (rawQuotaID === 'GenerateContentTokensPerProjectPerUserPerModelPerDay') return 'tokens';
    const lower = rawQuotaID.toLowerCase();
    if (!lower.includes('perday')) return null;
    if (lower.includes('token')) return 'tokens';
    if (lower.includes('request')) return 'requests';
    return null;
  }
  const desc = (typeof violation[1] === 'string' ? violation[1] : '').toLowerCase();
  if (!desc.includes('per day') || desc.includes('per minute')) return null;
  const quotaMetric = typeof violation[3] === 'string' ? violation[3].toLowerCase() : '';
  if (quotaMetric.includes('generate_content_tokens_per_model_per_user')) return 'tokens';
  if (quotaMetric.includes('generate_requests_per_model_per_user')) return 'requests';
  return null;
}

function integer(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return parseInt(v.trim(), 10);
  return null;
}

function parseDailyQuotas(details) {
  const type = 'type.googleapis.com/google.internal.alkali.applications.makersuite.v1.GeminiApiErrorDetails';
  const found = (details || []).find((d) => Array.isArray(d) && d[0] === type);
  if (!found || !Array.isArray(found[1])) return [];
  const slots = found[1];
  const candidate = [28, 29];
  for (let i = 0; i < slots.length; i++) if (i !== 28 && i !== 29) candidate.push(i);
  let violationSlot = -1;
  let violations = null;
  for (const idx of candidate) {
    if (idx < 0 || idx >= slots.length) continue;
    const cell = slots[idx];
    if (cell && Array.isArray(cell[0]) && cell[0].some((v) => parseMetric(v) !== null)) {
      violationSlot = idx;
      violations = cell[0];
      break;
    }
  }
  if (violationSlot < 0 || !Array.isArray(violations)) return [];
  let resetsAt = null;
  const resetSlot = violationSlot + 4;
  if (resetSlot < slots.length && slots[resetSlot]) {
    const ts = integer(slots[resetSlot][0]);
    if (ts !== null) resetsAt = ts * 1000;
  }
  if (resetsAt === null) {
    for (let idx = violationSlot + 1; idx < slots.length; idx++) {
      const ts = slots[idx] ? integer(slots[idx][0]) : null;
      if (ts !== null && ts > 1700000000) { resetsAt = ts * 1000; break; }
    }
  }
  const out = [];
  for (const violation of violations) {
    const metric = parseMetric(violation);
    if (!metric) continue;
    let model = null;
    if (Array.isArray(violation[5])) {
      const m = violation[5].find((entry) => Array.isArray(entry) && entry[0] === 'model');
      if (m && typeof m[1] === 'string') model = m[1];
    }
    out.push({ metric, model, limit: integer(violation[6]), resetsAt });
  }
  return out;
}

function isInvalidArgument(status, normalized, details) {
  if (status === 'INVALID_ARGUMENT' || status === 'OUT_OF_RANGE') return true;
  const type = 'type.googleapis.com/google.rpc.BadRequest';
  if ((details || []).some((d) => Array.isArray(d) && d[0] === type)) return true;
  if ((details || []).some((d) => isObj(d) && d['@type'] === type)) return true;
  if (status != null) return false;
  return normalized.startsWith('invalid json payload')
    || normalized.startsWith('request contains an invalid argument')
    || normalized === 'invalid argument' || normalized === 'invalid argument.';
}

class MakerSuiteHTTPError extends Error {
  constructor(statusCode, rawBody) {
    super(`Upstream HTTP ${statusCode}`);
    this.statusCode = statusCode;
    this.rawBody = String(rawBody || '');
    const value = parseBody(this.rawBody);
    let status = null;
    if (Array.isArray(value) && integer(value[0]) !== null && typeof value[1] === 'string') status = value;
    else if (Array.isArray(value)) {
      status = value.find((x) => Array.isArray(x) && integer(x[0]) !== null && typeof x[1] === 'string') || null;
    }
    const error = isObj(value) ? value.error : undefined;
    this.rpcStatus = (isObj(error) && typeof error.status === 'string' ? error.status : null)
      || rpcStatusName(status ? integer(status[0]) : null);
    const details = (status && Array.isArray(status[2]) ? status[2] : null)
      || (isObj(error) && Array.isArray(error.details) ? error.details : []);
    let message = (isObj(error) && typeof error.message === 'string' ? error.message : null)
      || (status && typeof status[1] === 'string' ? status[1] : null);
    const rawMessage = this.rawBody.trim();
    this.message = (message && message.length ? message : null) || (rawMessage || `Upstream HTTP ${statusCode}`);
    const normalized = this.message.split(/\s+/).filter(Boolean).join(' ').toLowerCase();
    const sentence = normalized.replace(/^\.+|\.+$/g, '');
    this.dailyQuotas = statusCode === 429 ? parseDailyQuotas(details) : [];
    if ((statusCode === 400 || statusCode === 403)
      && (sentence === 'region not supported' || sentence === 'user location is not supported for the api use')) {
      this.kind = 'unsupportedRegion';
    } else if (statusCode === 403 && normalized.startsWith('your account must be verified before it can continue using the gemini api')) {
      this.kind = 'verificationRequired';
    } else if (statusCode === 401 && normalized.includes('unauthorized_client')) {
      this.kind = 'invalidArgument';
    } else if (statusCode === 401 || (statusCode === 403 && sentence === 'the caller does not have permission')) {
      this.kind = 'authentication';
    } else if ((statusCode === 503 && normalized.startsWith('this model is currently experiencing high demand'))
      || (statusCode === 404 && normalized.startsWith('ambiguous request for service'))) {
      this.kind = 'highDemand';
    } else if (this.dailyQuotas.length) {
      this.kind = 'dailyQuota';
    } else if (statusCode === 429 && (normalized.includes('per minute')
      || normalized.includes('reached your usage limit for this model')
      || normalized.includes('resets in ')
      || hasRateLimitReason(details))) {
      this.kind = 'temporaryRateLimit';
    } else if (statusCode === 400 && isInvalidArgument(this.rpcStatus, normalized, details)) {
      this.kind = 'invalidArgument';
    } else {
      this.kind = 'other';
    }
  }

  matchingDailyQuotas(model) {
    const canonical = canonicalUpstreamModelLite(model);
    return this.dailyQuotas.filter((q) => q.model && canonicalUpstreamModelLite(q.model) === canonical);
  }

  modelCooldown(model, now = Date.now()) {
    const quotaReason = (q) => q.metric === 'requests'
      ? (q.limit != null ? `日请求额度已用尽（${q.limit} 次）` : '日请求额度已用尽')
      : (q.limit != null ? `日 token 额度已用尽（${q.limit} token）` : '日 token 额度已用尽');
    if (this.statusCode === 429 && this.kind !== 'temporaryRateLimit') {
      const matching = this.matchingDailyQuotas(model);
      if (matching.length) {
        const reasons = [];
        for (const q of matching) {
          const r = quotaReason(q);
          if (!reasons.includes(r)) reasons.push(r);
        }
        const combined = `${model} ${reasons.join(' · ')}`;
        const valid = matching.map((q) => q.resetsAt).filter((t) => t != null && t > now && t - now <= 48 * 3600 * 1000);
        if (valid.length) {
          const until = Math.max(...valid);
          return { until, reason: combined };
        }
        return { until: now + 60000, reason: combined };
      }
      return { until: now + 60000, reason: '配额或速率受限 (HTTP 429)' };
    }
    if (this.statusCode >= 500 && this.statusCode <= 599 && this.kind !== 'highDemand') {
      return { until: now + 15000, reason: `上游服务异常 (HTTP ${this.statusCode})` };
    }
    return null;
  }
}

function canonicalUpstreamModelLite(raw) {
  // local copy to avoid circular dependency with models.js
  let name = String(raw || '').trim();
  if (name.startsWith('models/')) name = name.slice(7);
  for (const suffix of ['-minimal', '-low', '-medium', '-high', '-xhigh']) {
    if (name.endsWith(suffix)) { name = name.slice(0, -suffix.length); break; }
  }
  return name.startsWith('pg-') ? name.slice(3) : name;
}

function fromRPCStatus(code, rawBody) {
  return new MakerSuiteHTTPError(httpStatusForRPCCode(code), rawBody);
}

// MakerSuiteRetryAction.swift
function retryAction({ failure, hasOutput, authRefreshUsed, retriesRemaining }) {
  if (failure && failure.kind === 'unsupportedRegion') return { action: 'pauseRegion', message: failure.message };
  if (hasOutput) return { action: 'stopAfterOutput' };
  if ((failure && failure.statusCode === 400) || (failure && failure.kind === 'invalidArgument')
    || (failure && failure.statusCode === 404 && failure.kind !== 'highDemand')) return { action: 'rejectRequest' };
  if (failure && failure.kind === 'authentication' && !authRefreshUsed) return { action: 'refreshSession' };
  if (failure && failure.statusCode === 401 && failure.kind === 'authentication') return { action: 'requireLogin' };
  if (retriesRemaining > 0 && failure && (failure.kind === 'highDemand' || failure.kind === 'temporaryRateLimit')) {
    return { action: 'retrySameAccount' };
  }
  return { action: 'tryNextAccount' };
}

// UpstreamError represented as plain Error with .upstreamKind / .status.
const REGION_PAUSE_NOTICE = 'Google AI Studio 不支持当前出口 IP 所在地区。上游调用已暂停，请检查出口网络后在「概览」恢复调用。';

function cooldownDuration(seconds) {
  const s = Math.max(1, seconds);
  if (s < 60) return `${s} 秒`;
  if (s < 3600) {
    const rest = s % 60;
    return `${Math.floor(s / 60)} 分钟${rest === 0 ? '' : ` ${rest} 秒`}`;
  }
  const minutes = Math.floor(s / 60) + (s % 60 === 0 ? 0 : 1);
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} 小时${rest === 0 ? '' : ` ${rest} 分钟`}`;
}

function makeUpstreamError(kind, message, extra = {}) {
  const err = new Error(message);
  err.isUpstream = true;
  err.upstreamKind = kind;
  Object.assign(err, extra);
  return err;
}

function describeUpstreamError(upstreamKind, message, extra = {}) {
  switch (upstreamKind) {
    case 'serviceNotRunning': return '本地服务未运行，请在「概览」启动服务。';
    case 'notSignedIn': return '此模型暂无可用账号，请检查账号登录状态。';
    case 'noAuthorizedAccount': return '当前分享 Key 没有可用的授权账号，请检查 Key 的账号权限或账号状态。';
    case 'regionPaused': return `${REGION_PAUSE_NOTICE}\n${message}`;
    case 'allCooldown': return `所有可用账号都在冷却中，请在 ${cooldownDuration(extra.retryAfterSeconds || 1)}后重试，或在「账号」页清除冷却。`;
    case 'invalidArgument': return message;
    case 'verificationRequired': return message;
    case 'tierNotSatisfied': return message;
    case 'unsupportedRegion': return `${REGION_PAUSE_NOTICE}\n${message}`;
    case 'httpError': {
      const f = extra.failure;
      if (f.kind === 'verificationRequired') return f.message;
      if (f.kind === 'unsupportedRegion') return `${REGION_PAUSE_NOTICE}\n${f.message}`;
      return `上游 HTTP ${f.statusCode}: ${f.message}`;
    }
    default: return message;
  }
}

function upstreamStatusFor(upstreamKind, extra = {}) {
  switch (upstreamKind) {
    case 'serviceNotRunning':
    case 'notSignedIn':
    case 'noAuthorizedAccount': return 503;
    case 'accountsRequireVerification':
    case 'tierNotSatisfied':
    case 'permissionDenied':
    case 'regionPaused': return 403;
    case 'allCooldown': return 429;
    case 'httpError': {
      const f = extra.failure;
      return f && f.kind === 'invalidArgument' ? 400 : (f ? f.statusCode : 502);
    }
    case 'invalidWireStream': return 502;
    case 'transportError': return extra.status || 502;
    default: return 500;
  }
}

function clientErrorPayload(kind, status, message, code, upstreamStatus) {
  let type;
  if (status === 400) type = 'invalid_request_error';
  else if (status === 401 || status === 403) type = 'authentication_error';
  else if (status === 404) type = kind === 'Debug' ? 'not_found' : 'invalid_request_error';
  else if (status === 429) type = 'rate_limit_error';
  else type = 'api_error';
  if (kind === 'Gemini') {
    let geminiStatus = 'UNKNOWN';
    switch (status) {
      case 400: geminiStatus = 'INVALID_ARGUMENT'; break;
      case 401: geminiStatus = 'UNAUTHENTICATED'; break;
      case 403: geminiStatus = 'PERMISSION_DENIED'; break;
      case 404: geminiStatus = 'NOT_FOUND'; break;
      case 429: geminiStatus = 'RESOURCE_EXHAUSTED'; break;
      case 500: geminiStatus = 'INTERNAL'; break;
      case 502: case 503: geminiStatus = 'UNAVAILABLE'; break;
      case 504: geminiStatus = 'DEADLINE_EXCEEDED'; break;
      default: geminiStatus = 'UNKNOWN';
    }
    return { error: { code: status, message, status: upstreamStatus || geminiStatus } };
  }
  return { error: { message, type, param: null, code: code || null } };
}

function inferProtocolKind(path) {
  if (path.startsWith('/v1beta/') || (path.startsWith('/v1/models/') && path.includes(':'))) return 'Gemini';
  return 'OpenAI';
}

module.exports = {
  MakerSuiteHTTPError,
  fromRPCStatus,
  retryAction,
  retryActionName: retryAction,
  makeUpstreamError,
  describeUpstreamError,
  upstreamStatusFor,
  clientErrorPayload,
  inferProtocolKind,
  REGION_PAUSE_NOTICE,
  cooldownDuration,
  parseBody,
};
