'use strict';
// Response / upstream capture buffers.
// Faithful port of ResponseCaptureBuffer.swift, UpstreamCaptureCollector.swift and CaptureText.

const { MakerSuiteChunkMerger } = require('./wire');

const CaptureText = {
  fieldByteLimit: 512 * 1024,
  truncationNotice: '\n\n[内容过长，已截断]',
};

function byteLength(s) { return Buffer.byteLength(String(s), 'utf8'); }

// Decode as many complete UTF-8 characters as possible from a byte prefix.
function decodePrefix(bytes) {
  if (!bytes || bytes.length === 0) return '';
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  let end = buf.length;
  // Walk back over continuation bytes to find the leading byte.
  let start = end - 1;
  while (start > 0 && (buf[start] & 0xc0) === 0x80) start--;
  const lead = buf[start];
  let width = 1;
  if (lead >= 0xc2 && lead <= 0xdf) width = 2;
  else if (lead >= 0xe0 && lead <= 0xef) width = 3;
  else if (lead >= 0xf0 && lead <= 0xf4) width = 4;
  const have = end - start;
  if (have < width) end = start; // incomplete tail
  return buf.subarray(0, end).toString('utf8');
}

function limited(text, limit, truncated = false) {
  const str = String(text == null ? '' : text);
  if (!truncated && byteLength(str) <= limit) return str;
  const notice = limit >= byteLength(CaptureText.truncationNotice) ? CaptureText.truncationNotice : '';
  let original = str;
  if (original.endsWith(CaptureText.truncationNotice)) original = original.slice(0, -CaptureText.truncationNotice.length);
  const bytes = Buffer.from(original, 'utf8');
  const keep = Math.max(0, limit - byteLength(notice));
  return decodePrefix(bytes.subarray(0, keep)) + notice;
}

// ---------------- UpstreamCaptureCollector ----------------

class UpstreamCaptureCollector {
  constructor({ maxRawBytes = CaptureText.fieldByteLimit, maxStoredRounds = 16, maxTotalResponseBytes = 4 * 1024 * 1024 } = {}) {
    const total = Math.max(0, maxTotalResponseBytes);
    const fieldBudget = Math.min(CaptureText.fieldByteLimit, Math.floor(total / 3));
    const noticeBytes = byteLength(CaptureText.truncationNotice);
    this.maxRawBytes = Math.min(Math.max(0, maxRawBytes), fieldBudget);
    this.maxFieldBytes = fieldBudget >= noticeBytes ? Math.min(fieldBudget, this.maxRawBytes + noticeBytes) : this.maxRawBytes;
    this.historyBudget = total - 2 * this.maxFieldBytes;
    this.maxStoredRounds = Math.max(2, maxStoredRounds);
    this.firstRounds = [];
    this.firstRoundsResponseBytes = 0;
    this.firstRoundsRequestBytes = 0;
    this.latestCompletedRound = null;
    this.roundNumber = 1;
    this.wireBody = '';
    this.upstreamData = Buffer.alloc(0);
    this.responseWasTruncated = false;
  }

  setWireBody(text) { this.wireBody = String(text || ''); }
  beginAttempt() { this._resetAttempt(); }

  appendUpstreamData(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const remaining = Math.max(0, this.maxRawBytes - this.upstreamData.length);
    if (buf.length > remaining) this.responseWasTruncated = true;
    if (remaining > 0) this.upstreamData = Buffer.concat([this.upstreamData, buf.subarray(0, remaining)]);
  }

  finishRound() {
    const round = this._currentRound();
    const responseBytes = byteLength(round.rawResponse);
    if (this.latestCompletedRound === null && this.firstRounds.length < this.maxStoredRounds - 1
      && responseBytes <= this.historyBudget - this.firstRoundsResponseBytes) {
      const requestBytes = byteLength(round.wireBody);
      this.firstRoundsResponseBytes += responseBytes;
      if (this.firstRounds.length === 0
        || requestBytes <= this.historyBudget - this.firstRoundsResponseBytes - this.firstRoundsRequestBytes) {
        this.firstRounds.push(round);
        this.firstRoundsRequestBytes += requestBytes;
      } else {
        this.firstRounds.push({ number: round.number, wireBody: '', rawResponse: round.rawResponse });
      }
    } else {
      this.latestCompletedRound = round;
    }
    this.roundNumber += 1;
    this._resetAttempt();
  }

  snapshot() {
    const current = this._currentRound();
    if (this.roundNumber <= 1) return { wireBody: current.wireBody, upstreamRawResponse: current.rawResponse, upstreamRounds: null };
    const hasCurrent = current.wireBody.length > 0 || current.rawResponse.length > 0;
    const rounds = this.firstRounds.slice();
    if (hasCurrent) rounds.push(current);
    else if (this.latestCompletedRound) rounds.push(this.latestCompletedRound);
    const latest = rounds.length ? rounds[rounds.length - 1] : current;
    return { wireBody: latest.wireBody, upstreamRawResponse: latest.rawResponse, upstreamRounds: rounds };
  }

  _currentRound() {
    const text = decodePrefix(this.upstreamData);
    return { number: this.roundNumber, wireBody: this.wireBody, rawResponse: this._renderField(text, this.responseWasTruncated) };
  }
  _renderField(text, truncated = false) {
    if (!truncated && byteLength(text) <= this.maxRawBytes) return text;
    return limited(text, this.maxFieldBytes, true);
  }
  _resetAttempt() {
    this.wireBody = '';
    this.upstreamData = Buffer.alloc(0);
    this.responseWasTruncated = false;
  }
}

// ---------------- ResponseCaptureBuffer ----------------

class ChunkList {
  constructor(remainingBytes, maxChunks) {
    this.remainingBytes = remainingBytes;
    this.wasTruncated = false;
    this.chunks = [];
    this.maxChunks = maxChunks;
  }
  get canAppend() {
    return !this.wasTruncated && this.chunks.length < this.maxChunks - 1
      && this.remainingBytes > byteLength(CaptureText.truncationNotice);
  }
  snapshot() {
    const notice = CaptureText.truncationNotice;
    if (!this.wasTruncated || this.remainingBytes < byteLength(notice)) return this.chunks.slice();
    const last = this.chunks[this.chunks.length - 1];
    if (last !== undefined && last.endsWith(notice)) return this.chunks.slice();
    return this.chunks.concat([notice]);
  }
  append(text) {
    if (!this.canAppend) { this.wasTruncated = true; return; }
    const notice = CaptureText.truncationNotice;
    const space = this.remainingBytes - byteLength(notice);
    const entry = limited(text, Math.min(space, 64 * 1024));
    this.chunks.push(entry);
    this.remainingBytes -= byteLength(entry);
    if (byteLength(text) > space) this.wasTruncated = true;
  }
}

function pretty(v) { return JSON.stringify(v, null, 2); }

class ResponseCaptureBuffer {
  constructor({ maxBytes = 4 * 1024 * 1024, coalesceSignedTail = false } = {}) {
    const fieldLimit = Math.min(Math.floor(Math.max(0, maxBytes) / 4), CaptureText.fieldByteLimit);
    this.fieldLimit = fieldLimit;
    this.maxChunks = 500;
    this.clientData = Buffer.alloc(0);
    this.clientDataTruncated = false;
    this.upstream = new ChunkList(fieldLimit, this.maxChunks);
    this.client = new ChunkList(fieldLimit, this.maxChunks);
    this.merger = new MakerSuiteChunkMerger({ coalesceSignedTail, maxBytes: fieldLimit, maxParts: 4096 });
  }

  get mergeWasTruncated() { return !!this.merger.wasTruncated; }

  get clientRawResponse() {
    return limited(decodePrefix(this.clientData), this.fieldLimit, this.clientDataTruncated);
  }
  get upstreamChunks() { return this.upstream.snapshot(); }
  get clientChunks() { return this.client.snapshot(); }

  appendClientFrame(frame, chunkFn = null) {
    const text = String(frame);
    if (!this.clientDataTruncated) {
      const bytes = Buffer.from(text, 'utf8');
      const room = Math.max(0, this.fieldLimit - this.clientData.length);
      const prefix = bytes.subarray(0, room);
      this.clientData = Buffer.concat([this.clientData, prefix]);
      if (prefix.length < bytes.length) this.clientDataTruncated = true;
    }
    if (chunkFn) {
      this.client.append(byteLength(text) > this.fieldLimit ? CaptureText.truncationNotice : chunkFn());
    }
  }

  replaceClientResponse(text) {
    this.clientData = Buffer.alloc(0);
    this.clientDataTruncated = false;
    this.appendClientFrame(text);
  }

  appendUpstreamChunk(chunk, forMerge) {
    if (forMerge) this.merger.append(chunk);
    if (chunk.wireByteCount > this.fieldLimit) {
      this.upstream.wasTruncated = true;
      return;
    }
    if (!this.upstream.canAppend) {
      this.upstream.wasTruncated = true;
      return;
    }
    this.upstream.append(pretty(chunk.toGeminiJSONValue()));
  }

  mergedUpstream() {
    if (!this.merger.hasAnyChunk) return null;
    return this.merger.buildJSONValue();
  }

  describe(value, truncated = false, preencoded = null) {
    if (value === null || value === undefined) return limited('', this.fieldLimit, truncated);
    const encoded = preencoded != null ? preencoded : pretty(value);
    const notice = this.fieldLimit >= byteLength(CaptureText.truncationNotice) ? CaptureText.truncationNotice : '';
    const targetWithNotice = Math.max(0, this.fieldLimit - byteLength(notice));
    if (!truncated && byteLength(encoded) <= this.fieldLimit) return encoded;
    if (byteLength(encoded) <= targetWithNotice) return encoded + notice;
    const fitted = fitResponseJSON(value, targetWithNotice);
    if (fitted !== null) return fitted + notice;
    return limited(encoded, this.fieldLimit, true);
  }
}

function fitResponseJSON(value, maxBytes) {
  if (!(maxBytes > 0) || !value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.candidates !== undefined) return fitGeminiResponse(value, maxBytes);
  if (value.choices !== undefined) return fitOpenAIResponse(value, maxBytes);
  return null;
}

function cloneJSON(v) { return JSON.parse(JSON.stringify(v)); }

function fitGeminiResponse(root, maxBytes) {
  const candidates = root.candidates;
  if (!Array.isArray(candidates) || !candidates.length || typeof candidates[0] !== 'object' || candidates[0] === null) return null;
  const workingRoot = cloneJSON(root);
  let cand = workingRoot.candidates[0];

  const encode = (currentCand) => {
    const nextRoot = Object.assign({}, workingRoot, { candidates: [currentCand].concat(workingRoot.candidates.slice(1)) });
    return pretty(nextRoot);
  };

  // Try dropping groundingMetadata / promptFeedback progressively.
  for (const key of ['groundingMetadata', 'promptFeedback']) {
    let trial = cloneJSON(cand);
    delete trial[key];
    if (byteLength(encode(trial)) <= maxBytes) return encode(trial);
  }
  // Try shrinking candidate content parts.
  if (cand.content && Array.isArray(cand.content.parts) && cand.content.parts.length) {
    const parts = cand.content.parts;
    const withParts = (subset) => {
      const next = cloneJSON(cand);
      if (!subset.length) delete next.content;
      else next.content.parts = subset;
      return next;
    };
    const shell = encode(withParts([]));
    if (byteLength(shell) > maxBytes) return null;
    let lo = 0; let hi = parts.length; let best = shell;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const trial = encode(withParts(parts.slice(0, mid)));
      if (byteLength(trial) <= maxBytes) { best = trial; lo = mid; } else hi = mid - 1;
    }
    const boundary = parts[lo];
    if (lo < parts.length && boundary && typeof boundary.text === 'string' && boundary.text.length) {
      const prefixParts = parts.slice(0, lo);
      const textBytes = Buffer.from(boundary.text, 'utf8');
      const withPrefix = (len) => {
        const p = Object.assign({}, boundary, { text: decodePrefix(textBytes.subarray(0, len)) });
        return encode(withParts(prefixParts.concat([p])));
      };
      const zero = withPrefix(0);
      if (byteLength(zero) <= maxBytes) {
        let a = 0; let b = textBytes.length; best = zero;
        while (a < b) {
          const mid = Math.ceil((a + b) / 2);
          const trial = withPrefix(mid);
          if (byteLength(trial) <= maxBytes) { best = trial; a = mid; } else b = mid - 1;
        }
      }
    }
    return best;
  }
  return null;
}

function fitOpenAIResponse(root, maxBytes) {
  const choices = root.choices;
  if (!Array.isArray(choices) || !choices.length) return null;
  const choice = choices[0];
  if (!choice || typeof choice.message !== 'object' || choice.message === null) return null;
  const workingRoot = cloneJSON(root);
  let message = workingRoot.choices[0].message;
  const encode = (msg) => {
    const nextMsg = msg;
    const nextChoice = Object.assign({}, workingRoot.choices[0], { message: nextMsg });
    const nextRoot = Object.assign({}, workingRoot, { choices: [nextChoice].concat(workingRoot.choices.slice(1)) });
    return pretty(nextRoot);
  };
  for (const dropKey of ['annotations', 'tool_calls']) {
    if (message[dropKey] !== undefined) {
      const trial = cloneJSON(message);
      delete trial[dropKey];
      const enc = encode(trial);
      if (byteLength(enc) <= maxBytes) return enc;
    }
  }
  for (const key of ['reasoning_content', 'content']) {
    if (typeof message[key] === 'string' && message[key].length) {
      const textBytes = Buffer.from(message[key], 'utf8');
      const withPrefix = (len) => encode(Object.assign({}, message, { [key]: decodePrefix(textBytes.subarray(0, len)) }));
      const zero = withPrefix(0);
      if (byteLength(zero) <= maxBytes) {
        let a = 0; let b = textBytes.length; let best = zero;
        while (a < b) {
          const mid = Math.ceil((a + b) / 2);
          const trial = withPrefix(mid);
          if (byteLength(trial) <= maxBytes) { best = trial; a = mid; } else b = mid - 1;
        }
        return best;
      }
      return null;
    }
  }
  return null;
}

module.exports = { CaptureText, decodePrefix, limited, UpstreamCaptureCollector, ResponseCaptureBuffer };
