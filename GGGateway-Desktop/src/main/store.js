'use strict';
// Simple JSON-file persistence rooted at the app data directory.
// On Windows: %APPDATA%/GGGateway_JiQi, on Linux: ~/.config/GGGateway_JiQi (Electron userData).

const fs = require('fs');
const path = require('path');
const os = require('os');

function resolveDataDir() {
  if (process.env.GG_DATA_DIR) return process.env.GG_DATA_DIR;
  try {
    const { app } = require('electron');
    if (app && typeof app.getPath === 'function') return app.getPath('userData');
  } catch { /* not in Electron */ }
  const home = os.homedir();
  const base = process.platform === 'win32'
    ? (process.env.APPDATA || path.join(home, 'AppData', 'Roaming'))
    : (process.env.XDG_CONFIG_HOME || path.join(home, '.config'));
  return path.join(base, 'GGGateway_JiQi');
}

class DataStore {
  constructor(baseDir) {
    this.dir = baseDir || resolveDataDir();
    this.ensureDir();
  }
  ensureDir(dir) {
    const target = dir || this.dir;
    if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
  }
  file(name) { return path.join(this.dir, name); }
  exists(name) { return fs.existsSync(this.file(name)); }
  readRaw(name) {
    try { return fs.readFileSync(this.file(name), 'utf8'); } catch { return null; }
  }
  readJSON(name, fallback) {
    const raw = this.readRaw(name);
    if (raw === null || raw === undefined) return fallback;
    try { return JSON.parse(raw); } catch { return fallback; }
  }
  writeJSON(name, value) {
    this.writeRaw(name, JSON.stringify(value));
  }
  writeRaw(name, text) {
    this.ensureDir();
    const target = this.file(name);
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, 'utf8');
    try { fs.renameSync(tmp, target); } catch {
      try { fs.writeFileSync(target, text, 'utf8'); } catch {}
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
  remove(name) { try { fs.unlinkSync(this.file(name)); } catch {} }
  removeDirContents(name) {
    const target = this.file(name);
    if (!fs.existsSync(target)) return;
    for (const entry of fs.readdirSync(target)) fs.rmSync(path.join(target, entry), { recursive: true, force: true });
  }
}

module.exports = { DataStore, resolveDataDir };
