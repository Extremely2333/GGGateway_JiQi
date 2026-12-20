'use strict';
// Invocation records store (InvocationStore.swift equivalent).

class InvocationStore {
  constructor({ persist, records, retain = true, maxStorageMB = 100, retentionDays = 30 }) {
    this.persist = persist || (() => {});
    this.records = Array.isArray(records) ? records : [];
    this.retain = retain !== false;
    this.maxStorageMB = maxStorageMB;
    this.retentionDays = retentionDays;
    this.listeners = new Set();
    this._timer = null;
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { for (const fn of this.listeners) { try { fn(); } catch {} } }

  updatePolicy({ retain, maxStorageMB, retentionDays }) {
    if (retain !== undefined) this.retain = !!retain;
    if (maxStorageMB !== undefined) this.maxStorageMB = Math.max(1, maxStorageMB);
    if (retentionDays !== undefined) this.retentionDays = Math.max(1, retentionDays);
    this.prune();
  }

  _schedulePersist() {
    if (this._timer) return;
    this._timer = setTimeout(() => { this._timer = null; this.persist(this.records); }, 600);
    if (this._timer.unref) this._timer.unref();
  }

  add(record) {
    if (!this.retain) return record;
    this.records.push(record);
    this.prune();
    this._schedulePersist();
    this.emit();
    return record;
  }

  update(id, patch) {
    const rec = this.records.find((r) => r.id === id);
    if (!rec) return null;
    Object.assign(rec, patch);
    this._schedulePersist();
    this.emit();
    return rec;
  }

  get(id) { return this.records.find((r) => r.id === id) || null; }

  prune(now = Date.now()) {
    const cutoff = now - this.retentionDays * 86400000;
    let list = this.records.filter((r) => r.startedAt >= cutoff || r.status === 'active');
    const budget = this.maxStorageMB * 1024 * 1024;
    let size = list.reduce((acc, r) => acc + JSON.stringify(r).length + 32, 0);
    while (size > budget && list.length > 20) {
      const idx = list.findIndex((r) => r.status !== 'active');
      if (idx < 0) break;
      const removed = list.splice(idx, 1)[0];
      size -= JSON.stringify(removed).length + 32;
    }
    if (list.length !== this.records.length) this.records = list;
  }

  list({ limit = 500 } = {}) {
    return this.records.slice(-limit).reverse();
  }

  clear() { this.records = []; this._schedulePersist(); this.emit(); }

  flush() { if (this._timer) { clearTimeout(this._timer); this._timer = null; } this.prune(); this.persist(this.records); }
}

module.exports = { InvocationStore };
