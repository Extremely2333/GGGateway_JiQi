// Headless-browser check of the remote Google login overlay in the web admin.
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');

const PORT = 9334;
const BASE = 'http://127.0.0.1:18081';
const KEY = JSON.parse(fs.readFileSync('/data/home/.config/GGGateway_JiQi/config.json', 'utf8')).localAPIKey;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = process.env.OUT || '/tmp/gglogin';

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

(async () => {
  const chrome = spawn('chromium', [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/ggchrome-profile-login-' + Date.now(),
    '--window-size=1280,1050', 'about:blank',
  ], { stdio: 'ignore' });

  let targets = null;
  for (let i = 0; i < 40; i++) {
    try { targets = await getJson(`http://127.0.0.1:${PORT}/json/list`); if (targets && targets.length) break; } catch (e) { /* retry */ }
    await sleep(500);
  }
  if (!targets || !targets.length) { console.log('NO_TARGET'); chrome.kill('SIGKILL'); process.exit(1); }
  const page = targets.find((t) => t.type === 'page') || targets[0];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  const errors = [];
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id); if (msg.error) reject(new Error(JSON.stringify(msg.error))); else resolve(msg.result); return; }
    if (msg.method === 'Runtime.exceptionThrown') errors.push('EXC ' + (msg.params.exceptionDetails && msg.params.exceptionDetails.exception && msg.params.exceptionDetails.exception.description || msg.params.exceptionDetails.text));
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push('CONSOLE_ERR ' + msg.params.args.map((a) => a.value || a.description || '').join(' ').slice(0, 300));
  });
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) return { __error: r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text };
    return r.result ? r.result.value : undefined;
  };
  const shot = async (name) => {
    const s = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(name, Buffer.from(s.data, 'base64'));
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1050, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: BASE + '/' });
  await sleep(1500);
  await evalJs(`(function(){ document.getElementById('key').value = ${JSON.stringify(KEY)}; document.getElementById('login-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true })); return true; })()`);
  await sleep(3000);
  await evalJs(`(function(){ const b = document.querySelector('.nav-item[data-view="accounts"]'); if (b) b.click(); return !!b; })()`);
  await sleep(900);
  await evalJs(`(function(){ const b = document.querySelector('[data-action="account-login-add"]'); if (b) b.click(); return !!b; })()`);

  let state = null;
  const t0 = Date.now();
  for (let i = 0; i < 30; i++) {
    await sleep(700);
    state = await evalJs(`(function(){
      const ov = document.getElementById('gg-web-login-overlay');
      const img = document.getElementById('gg-web-login-img');
      const st = ov ? ov.querySelector('div > div > div') : null;
      return { overlay: !!ov, imgShown: !!(img && img.style.display !== 'none' && img.naturalWidth > 0), nw: img ? img.naturalWidth : 0, nh: img ? img.naturalHeight : 0, status: ov ? (Array.from(ov.querySelectorAll('div')).map((d) => d.textContent).find((t) => t && t.includes('登录')) || '').slice(0, 80) : '' };
    })()`);
    if (state && state.imgShown) break;
  }
  console.log('OVERLAY_STATE', JSON.stringify(state), 'after_ms', Date.now() - t0);
  const frameInfo = await evalJs(`fetch('__gg/login-view/frame', {credentials:'same-origin'}).then(r => r.json()).then(d => ({ active: d.active, width: d.width, height: d.height, title: d.title, jpegLen: d.jpeg ? d.jpeg.length : 0 }))`);
  console.log('FRAME_INFO', JSON.stringify(frameInfo));
  await shot(OUT + '-overlay.png');

  // Optional: simulate clicking + typing inside the login view (coordinates in screenshot pixels).
  if (process.env.CLICK_XY) {
    const [cx, cy] = process.env.CLICK_XY.split(',').map(Number);
    await evalJs(`(function(){
      const img = document.getElementById('gg-web-login-img');
      const r = img.getBoundingClientRect();
      const ev = new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: r.left + r.width * ${cx}, clientY: r.top + r.height * ${cy}, button: 0 });
      img.dispatchEvent(ev);
      const sink = document.getElementById('gg-web-login-sink');
      sink.focus();
      return true;
    })()`);
    await sleep(900);
    if (process.env.TYPE_TEXT) {
      await evalJs(`(function(){
        const sink = document.getElementById('gg-web-login-sink');
        for (const ch of ${JSON.stringify(process.env.TYPE_TEXT)}) {
          sink.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true, cancelable: true }));
        }
        return true;
      })()`);
      await sleep(1500);
    }
    await shot(OUT + '-typed.png');
    const frameInfo2 = await evalJs(`fetch('__gg/login-view/frame', {credentials:'same-origin'}).then(r => r.json()).then(d => ({ active: d.active, jpegLen: d.jpeg ? d.jpeg.length : 0 }))`);
    console.log('AFTER_INPUT', JSON.stringify(frameInfo2));
  }

  // Cancel through the overlay close button.
  await evalJs(`(function(){ const ov = document.getElementById('gg-web-login-overlay'); if (!ov) return false; const btns = Array.from(ov.querySelectorAll('button')); const c = btns.find((b) => (b.textContent || '').includes('取消')) || btns[0]; if (c) c.click(); return true; })()`);
  await sleep(2500);
  const after = await evalJs(`(function(){ return { overlay: !!document.getElementById('gg-web-login-overlay'), viewTitle: document.getElementById('view-title') ? document.getElementById('view-title').textContent : '', toasts: Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent) }; })()`);
  console.log('AFTER_CANCEL', JSON.stringify(after));
  await shot(OUT + '-after.png');
  console.log('ERRORS', JSON.stringify(errors.slice(0, 8)));
  try { ws.close(); } catch (e) { /* ignore */ }
  chrome.kill('SIGKILL');
  process.exit(0);
})().catch((e) => { console.log('FAIL', e && e.stack ? e.stack : String(e)); try { process.exit(1); } catch (x) {} });
