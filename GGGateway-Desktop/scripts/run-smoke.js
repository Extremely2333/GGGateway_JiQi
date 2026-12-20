'use strict';
// Cross-platform UI smoke test runner: launches Electron with GG_SMOKE_TEST=1 against a fresh
// temporary data directory, prints the SMOKE_RESULT line, and exits with the test status.
// Usage: npm run smoke

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

function findFreePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.on('error', () => resolve(0));
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

let electronPath;
try {
  electronPath = require('electron');
} catch (e) {
  console.error('Electron is not installed. Run "npm install" first.');
  process.exit(2);
}
if (typeof electronPath !== 'string') {
  console.error('Could not resolve the Electron executable path.');
  process.exit(2);
}

const root = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-smoke-'));
const args = [root, '--no-sandbox', '--disable-gpu'];
if (process.platform === 'linux') args.push('--disable-dev-shm-usage');

let child = null;
let out = '';
let err = '';

findFreePort().then((freePort) => {
const env = Object.assign({}, process.env, { GG_SMOKE_TEST: '1', GG_DATA_DIR: dataDir });
if (freePort > 0) env.GG_SMOKE_PORT = String(freePort);
delete env.ELECTRON_RUN_AS_NODE;

child = spawn(electronPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.on('data', (d) => { out += d.toString(); });
child.stderr.on('data', (d) => { err += d.toString(); });

const timer = setTimeout(() => {
  try { child.kill(); } catch { /* ignore */ }
  console.error('Smoke test timed out.');
  cleanup(2);
}, 90000);

let done = false;
function cleanup(code) {
  if (done) return;
  done = true;
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(code);
}

child.on('close', (code) => {
  clearTimeout(timer);
  const line = out.split(/\r?\n/).find((l) => l.startsWith('SMOKE_RESULT '));
  if (!line) {
    console.error('No SMOKE_RESULT produced. Exit code:', code);
    console.error(out.slice(-4000));
    console.error(err.slice(-4000));
    cleanup(1);
    return;
  }
  let result = null;
  try { result = JSON.parse(line.slice('SMOKE_RESULT '.length)); } catch { /* ignore */ }
  if (result) {
    const summary = {
      ok: result.ok,
      apiCheck: result.apiCheck,
      views: (result.rendered || []).map((r) => `${r.view}:${r.htmlLen || 0}`),
      badViews: result.badViews,
      modalCheck: result.modalCheck,
      interaction: result.interaction,
      errors: result.errors,
    };
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(line);
  }
  console.log(result && result.ok ? 'ALL UI SMOKE TESTS PASSED' : 'UI SMOKE TEST FAILED');
  cleanup(result && result.ok ? 0 : 1);
});

child.on('error', (e) => {
  clearTimeout(timer);
  console.error('Failed to launch Electron:', e && e.message ? e.message : e);
  cleanup(1);
});
}).catch((e) => {
  console.error('Failed to prepare smoke test:', e && e.message ? e.message : e);
  process.exit(1);
});
