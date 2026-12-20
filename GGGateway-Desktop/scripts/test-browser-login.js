'use strict';
// Tests for the external-browser Google login (detection, DevTools transport, login loop).
// Run: node scripts/test-browser-login.js
//
// The end-to-end part starts a real Chromium browser (Chrome / Edge) against a local page, injects
// a cookie through the DevTools protocol and verifies the login loop captures it and cleans up.
// It is skipped when no Chromium browser is installed.

const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const bl = require('../src/main/services/browserLogin');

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

// Minimal WebSocket server used to exercise MiniWebSocket (handshake, masking, fragmentation).
function startEchoServer() {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    server.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '', '',
      ].join('\r\n'));
      let buffer = Buffer.alloc(0);
      let fragments = [];
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
          if (buffer.length < 2) return;
          const b0 = buffer[0]; const b1 = buffer[1];
          const fin = (b0 & 0x80) !== 0; const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let len = b1 & 0x7f; let offset = 2;
          if (len === 126) { if (buffer.length < 4) return; len = buffer.readUInt16BE(2); offset = 4; }
          else if (len === 127) { if (buffer.length < 10) return; len = buffer.readUInt32BE(6); offset = 10; }
          let mask = null;
          if (masked) { if (buffer.length < offset + 4) return; mask = buffer.slice(offset, offset + 4); offset += 4; }
          if (buffer.length < offset + len) return;
          let payload = buffer.slice(offset, offset + len);
          if (mask) { const out = Buffer.allocUnsafe(len); for (let i = 0; i < len; i += 1) out[i] = payload[i] ^ mask[i & 3]; payload = out; }
          buffer = buffer.slice(offset + len);
          if (opcode === 0x8) { socket.end(); return; }
          if (opcode === 0x9) { sendFrame(socket, 0xA, payload); continue; }
          fragments.push(payload);
          if (!fin) continue;
          const full = Buffer.concat(fragments);
          fragments = [];
          let msg = null;
          try { msg = JSON.parse(full.toString('utf8')); } catch { continue; }
          if (msg && msg.method === 'Test.fragmented') {
            // reply in two fragments to exercise the continuation path
            const text = Buffer.from(JSON.stringify({ id: msg.id, result: { ok: true, echo: msg.params } }), 'utf8');
            const half = Math.floor(text.length / 2);
            sendFrame(socket, 0x1, text.slice(0, half), false);
            sendFrame(socket, 0x0, text.slice(half), true);
            continue;
          }
          sendFrame(socket, 0x1, Buffer.from(JSON.stringify({ id: msg.id, result: { ok: true, echo: msg.params } }), 'utf8'));
        }
      });
      socket.on('error', () => {});
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function sendFrame(socket, opcode, payload, fin = true) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  let header;
  if (body.length < 126) { header = Buffer.alloc(2); header[1] = body.length; }
  else if (body.length < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(body.length, 2); }
  else { header = Buffer.alloc(10); header[1] = 127; header.writeUInt32BE(0, 2); header.writeUInt32BE(body.length, 6); }
  header[0] = (fin ? 0x80 : 0x00) | opcode;
  socket.write(Buffer.concat([header, body]));
}

(async () => {
  let passed = 0;
  const ok = (cond, msg) => { assert.ok(cond, msg); passed += 1; };

  try {
    // ---- pure helpers ----
    const chrome = bl.describeExecutable('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    ok(chrome && chrome.id === 'chrome' && chrome.kind === 'chromium' && chrome.supported, 'chrome.exe described as chromium');
    const firefox = bl.describeExecutable('/usr/bin/firefox');
    ok(firefox && firefox.kind === 'firefox' && firefox.supported === false, 'firefox described as unsupported');
    let missingThrew = false;
    try { bl.resolveBrowser({ browserPath: '/definitely/not/here' }); } catch { missingThrew = true; }
    ok(missingThrew, 'resolveBrowser rejects a missing executable');
    ok(bl.resolveBrowser({ browserId: 'chrome', browsers: [{ id: 'chrome', name: 'Google Chrome', kind: 'chromium', path: 'C:/chrome.exe', supported: true }] }).id === 'chrome', 'resolveBrowser by id');

    ok(bl.isReadyPageURL('https://aistudio.google.com/prompts/new_chat?temporary=true') === true, 'aistudio prompts page is ready');
    ok(bl.isReadyPageURL('https://accounts.google.com/signin/v2/identifier') === false, 'sign-in identifier page is not ready');
    ok(bl.isReadyPageURL('https://myaccount.google.com/') === true, 'myaccount page is ready');
    ok(bl.authUserIndexFromURL('https://aistudio.google.com/u/2/prompts/new_chat') === '2', 'authuser parsed from url');
    ok(bl.authUserIndexFromURL('https://aistudio.google.com/prompts/new_chat') === '0', 'authuser defaults to 0');

    const rows = bl.cookieRows([
      { name: 'SAPISID', value: 'abc', domain: '.google.com', path: '/', expires: 1893456000, secure: true, httpOnly: true },
      { name: 'NID', value: 'x', domain: 'google.com', path: '/', expires: -1, secure: true, httpOnly: false },
      { name: 'other', value: 'y', domain: 'example.com', path: '/', expires: -1, secure: true, httpOnly: false },
    ]);
    ok(rows.length === 2, 'non-google cookies filtered out');
    ok(rows[0].domain === '.google.com' && rows[0].expirationDate === 1893456000, 'cookie fields mapped');
    ok(rows[1].domain === '.google.com' && rows[1].expirationDate === undefined, 'host-only cookie domain normalised, session cookie has no expiry');

    // ---- detection ----
    const browsers = await bl.detectBrowsers();
    ok(Array.isArray(browsers), 'detectBrowsers returns an array');
    for (const b of browsers) {
      ok(typeof b.id === 'string' && typeof b.name === 'string' && typeof b.path === 'string', `browser entry shape (${b.name})`);
      ok(b.supported === (b.kind === 'chromium'), `supported flag matches kind (${b.name})`);
      ok(fs.existsSync(b.path), `browser path exists (${b.path})`);
    }
    const chromiumBrowsers = browsers.filter((b) => b.supported);
    console.log(`detected browsers: ${browsers.map((b) => `${b.name}${b.supported ? '' : '（不支持）'}`).join(', ') || '无'}`);

    // ---- DevTools transport ----
    const echo = await startEchoServer();
    try {
      const ws = new bl.MiniWebSocket(`ws://127.0.0.1:${echo.port}/devtools/browser/test`);
      await ws.connect(5000);
      const res = await ws.request('Test.echo', { hello: 'world' }, 5000);
      ok(res && res.ok === true && res.echo && res.echo.hello === 'world', 'websocket request/response round trip');
      const big = 'x'.repeat(200000);
      const res2 = await ws.request('Test.echo', { big }, 8000);
      ok(res2 && res2.echo && res2.echo.big.length === big.length, 'websocket 16-bit length frame');
      const res3 = await ws.request('Test.fragmented', { a: 1 }, 5000);
      ok(res3 && res3.ok === true && res3.echo.a === 1, 'websocket fragmented (continuation) frame');
      ws.close();
    } finally {
      try { echo.server.close(); } catch { /* ignore */ }
    }

    // ---- end-to-end login loop with a real browser ----
    if (!chromiumBrowsers.length) {
      console.log('SKIP: 未检测到 Chromium 内核浏览器，跳过外部浏览器登录端到端测试');
    } else {
      const pagePort = await freePort();
      const page = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body>login test</body></html>');
      });
      await new Promise((resolve) => page.listen(pagePort, '127.0.0.1', resolve));
      const profileDir = path.join(os.tmpdir(), `gg-browser-login-test-${Date.now()}`);
      const base = `http://127.0.0.1:${pagePort}`;
      const target = chromiumBrowsers[0];
      let result = null;
      try {
        result = await bl.runBrowserLogin({
          browserPath: target.path,
          browserName: target.name,
          kind: target.kind,
          startURL: `${base}/prompts/new_chat`,
          profileDir,
          timeoutMs: 60000,
          pollIntervalMs: 800,
          hooks: {
            readyURL: (url) => typeof url === 'string' && url.startsWith(base),
            cookieDomain: (domain) => String(domain || '').replace(/^\./, '') === '127.0.0.1',
            sapisidNames: new Set(['SAPISID']),
          },
          onDebuggerReady: async (port, version) => {
            const ws = new bl.MiniWebSocket(version.webSocketDebuggerUrl);
            await ws.connect(5000);
            await ws.request('Storage.setCookies', {
              cookies: [{ name: 'SAPISID', value: 'test-sapisid-value', domain: '127.0.0.1', path: '/', secure: false }],
            }, 8000);
            ws.close();
          },
        });
      } finally {
        try { page.close(); } catch { /* ignore */ }
      }
      ok(result && result.cancelled === false, `login loop captured cookies (${result && result.reason ? result.reason : 'ok'})`);
      ok(result && Array.isArray(result.cookies) && result.cookies.some((c) => c.name === 'SAPISID' && c.value === 'test-sapisid-value'), 'captured cookie values');
      ok(!fs.existsSync(profileDir), 'temporary browser profile removed');
      console.log(`end-to-end login loop verified with ${target.name}`);
    }

    console.log(`Browser login tests passed (${passed} assertions).`);
    console.log('ALL BROWSER LOGIN TESTS PASSED');
  } catch (e) {
    console.error('BROWSER LOGIN TEST FAILED:', e && e.stack ? e.stack : e);
    process.exitCode = 1;
  }
})();
