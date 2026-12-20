'use strict';
// Raw request/response capture store (RawTrafficStore.swift equivalent).

class RawTrafficStore {
  constructor({ persist, captures, maxStorageMB = 200, retentionHours = 168 }) {
    this.persist = persist || (() => {});
    this.captures = Array.isArray(captures) ? captures : [];
    this.maxStorageMB = maxStorageMB;
    this.retentionHours = retentionHours;
    this.listeners = new Set();
    this._timer = null;
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { for (const fn of this.listeners) { try { fn(); } catch {} } }

  updatePolicy({ maxStorageMB, retentionHours }) {
    if (maxStorageMB !== undefined) this.maxStorageMB = Math.max(1, maxStorageMB);
    if (retentionHours !== undefined) this.retentionHours = Math.max(1, retentionHours);
    this.prune();
  }

  _schedulePersist() {
    if (this._timer) return;
    this._timer = setTimeout(() => { this._timer = null; this.persist(this.captures); }, 800);
    if (this._timer.unref) this._timer.unref();
  }

  saveCapture(capture) {
    const entry = Object.assign({
      id: require('../util').uuid(),
      startedAt: Date.now(),
      category: 'chat', method: 'POST', clientPath: '', protocolKind: 'OpenAI', model: '',
      accountLabel: '', stream: false, httpStatus: 200, durationMs: 0,
      clientRequestBody: '', upstreamRawResponse: '', clientRawResponse: '', clientMergedResponse: '',
      errorMessage: null, keyID: null, keyName: '管理员', truncated: false, contentHash: '',
    }, capture);
    this.captures.push(entry);
    this.prune();
    this._schedulePersist();
    this.emit();
    return entry;
  }

  prune(now = Date.now()) {
    const cutoff = now - this.retentionHours * 3600000;
    let list = this.captures.filter((c) => c.startedAt >= cutoff);
    const budget = this.maxStorageMB * 1024 * 1024;
    let size = list.reduce((acc, c) => acc + JSON.stringify(c).length + 32, 0);
    while (size > budget && list.length > 5) {
      const removed = list.shift();
      size -= JSON.stringify(removed).length + 32;
    }
    if (list.length !== this.captures.length) this.captures = list;
  }

  meta(c) {
    return {
      id: c.id, startedAt: c.startedAt, category: c.category, method: c.method, clientPath: c.clientPath,
      protocolKind: c.protocolKind, model: c.model, accountLabel: c.accountLabel, stream: c.stream,
      httpStatus: c.httpStatus, durationMs: c.durationMs, errorMessage: c.errorMessage,
      keyID: c.keyID || null, keyName: c.keyName || '管理员', truncated: !!c.truncated,
      sizeBytes: JSON.stringify(c).length,
    };
  }

  list() { return this.captures.slice().reverse().map((c) => this.meta(c)); }
  get(id) { return this.captures.find((c) => c.id === id) || null; }
  clear() { this.captures = []; this._schedulePersist(); this.emit(); }
  flush() { if (this._timer) { clearTimeout(this._timer); this._timer = null; } this.prune(); this.persist(this.captures); }
}

module.exports = { RawTrafficStore };
