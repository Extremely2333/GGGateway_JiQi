// Headless-browser check of the web admin UI (run on the VPS where chromium exists).
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');

const PORT = 9333;
const BASE = 'http://127.0.0.1:18081';
const KEY = JSON.parse(fs.readFileSync('/data/home/.config/GGGateway_JiQi/config.json', 'utf8')).localAPIKey;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/ggchrome-profile-' + Date.now(),
    '--window-size=1440,1000', 'about:blank',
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

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: BASE + '/' });
  await sleep(1800);
  const loginState = await evalJs(`({ title: document.title, hasKeyInput: !!document.getElementById('key'), body: document.body.innerText.slice(0, 80) })`);
  console.log('LOGIN_PAGE', JSON.stringify(loginState));

  await evalJs(`(function(){ document.getElementById('key').value = ${JSON.stringify(KEY)}; document.getElementById('login-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true })); return true; })()`);
  await sleep(3500);
  const appState = await evalJs(`(async () => {
    const view = document.getElementById('view');
    const out = {
      title: document.title,
      sidebar: !!document.querySelector('.sidebar'),
      navItems: document.querySelectorAll('.nav-item').length,
      ggType: typeof window.gg,
      ggMethods: window.gg ? Object.keys(window.gg).length : 0,
      viewText: view ? view.innerText.slice(0, 160).replace(/\\s+/g, ' ') : '',
      version: document.getElementById('brand-version') ? document.getElementById('brand-version').textContent : '',
    };
    try { const b = await window.gg.bootstrap(); out.bootOk = !!(b && b.ok && b.data && b.data.state && b.data.state.isRunning); out.running = !!(b && b.ok && b.data && b.data.state && b.data.state.isRunning); } catch (e) { out.bootErr = String(e); }
    return out;
  })()`);
  console.log('APP_PAGE', JSON.stringify(appState));

  // switch to accounts view and open the paste-cookie modal to confirm interactivity
  const accState = await evalJs(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const btn = document.querySelector('.nav-item[data-view="accounts"]');
    if (btn) btn.click();
    await wait(700);
    const add = document.querySelector('[data-action="account-add-cookies"]');
    if (add) add.click();
    await wait(500);
    const modal = document.querySelector('.modal');
    const out = { viewTitle: document.getElementById('view-title') ? document.getElementById('view-title').textContent : '', modalOpened: !!modal, modalHasCookiesField: !!(document.getElementById('m-acc-cookies')) };
    return out;
  })()`);
  console.log('ACCOUNTS_VIEW', JSON.stringify(accState));

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('/tmp/ggadmin-accounts.png', Buffer.from(shot.data, 'base64'));
  try { await send('Page.navigate', { url: BASE + '/' }); await sleep(2500); const s2 = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync('/tmp/ggadmin-overview.png', Buffer.from(s2.data, 'base64')); } catch (e) { /* ignore */ }
  console.log('ERRORS', JSON.stringify(errors.slice(0, 8)));
  try { ws.close(); } catch (e) { /* ignore */ }
  chrome.kill('SIGKILL');
  process.exit(0);
})().catch((e) => { console.log('FAIL', e && e.stack ? e.stack : String(e)); try { process.exit(1); } catch (x) {} });
