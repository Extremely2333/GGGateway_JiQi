'use strict';
// Runtime log archive store (RuntimeLogStore.swift equivalent, simplified retention policy).

const util = require('../util');

class RuntimeLogStore {
  constructor({ persist, entries, maxStorageMB = 100, retentionDays = 30, retain = true }) {
    this.persist = persist || (() => {});
    this.entries = Array.isArray(entries) ? entries : [];
    this.maxStorageMB = maxStorageMB;
    this.retentionDays = retentionDays;
    this.retain = retain;
    this.listeners = new Set();
    this.maxEntriesInMemory = 5000;
    this._dirty = false;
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

  log(level, category, message) {
    const entry = { id: util.uuid(), ts: Date.now(), level, category, message: String(message) };
    if (this.retain) {
      this.entries.push(entry);
      if (this.entries.length > this.maxEntriesInMemory) this.entries.splice(0, this.entries.length - this.maxEntriesInMemory);
      this._schedulePersist();
    }
    this.emit();
    return entry;
  }
  info(category, message) { return this.log('info', category, message); }
  warn(category, message) { return this.log('warn', category, message); }
  error(category, message) { return this.log('error', category, message); }
  debug(category, message) { return this.log('debug', category, message); }

  _schedulePersist() {
    if (this._timer) return;
    this._timer = setTimeout(() => { this._timer = null; this.persist(this.entries); }, 800);
    if (this._timer.unref) this._timer.unref();
  }

  flush() { if (this._timer) { clearTimeout(this._timer); this._timer = null; } this.persist(this.entries); }

  prune(now = Date.now()) {
    const cutoff = now - this.retentionDays * 86400000;
    let list = this.entries.filter((e) => e.ts >= cutoff);
    // enforce approx maxStorageMB by dropping oldest
    const budget = this.maxStorageMB * 1024 * 1024;
    let size = list.reduce((acc, e) => acc + JSON.stringify(e).length + 40, 0);
    while (size > budget && list.length > 50) {
      const removed = list.shift();
      size -= JSON.stringify(removed).length + 40;
    }
    if (list.length !== this.entries.length) { this.entries = list; this.persist(this.entries); }
  }

  list({ level, category, limit = 3000 } = {}) {
    let list = this.entries;
    if (level && level !== 'all') list = list.filter((e) => e.level === level);
    if (category) list = list.filter((e) => e.category === category);
    return list.slice(-limit);
  }
  clear() { this.entries = []; this.persist(this.entries); this.emit(); }
  exportText() {
    return this.entries.map((e) => `[${new Date(e.ts).toLocaleString()}] [${e.level.toUpperCase()}] [${e.category}] ${e.message}`).join('\n');
  }
}

module.exports = { RuntimeLogStore };
