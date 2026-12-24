'use strict';
// Electron main process — creates the desktop window, wires IPC to GatewayController and
// manages the app lifecycle. All gateway logic lives in gatewayController.js.

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, shell, Menu, session } = require('electron');
const { GatewayController } = require('./gatewayController');
const { resolveDataDir } = require('./store');
const webAdmin = require('./webAdmin');

app.setName('GGGateway_JiQi');

// When GG_DATA_DIR is set (tests / portable data dir), keep Chromium's own state (cache,
// cookies, single-instance lock, login-window session) inside that directory too. Without
// this, a dev/smoke run would collide with an already-running installed app on the shared
// %APPDATA%\GGGateway_JiQi cache and fail to load the renderer.
if (process.env.GG_DATA_DIR) {
  try {
    const dir = resolveDataDir();
    fs.mkdirSync(dir, { recursive: true });
    app.setPath('userData', dir);
  } catch { /* ignore */ }
}

let controller = null;
let mainWindow = null;
let quitting = false;
const SMOKE = process.env.GG_SMOKE_TEST === '1';

function singleInstance() {
  try {
    return app.requestSingleInstanceLock();
  } catch {
    return true;
  }
}

if (!singleInstance()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      try { if (mainWindow.isMinimized()) mainWindow.restore(); } catch { /* ignore */ }
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send(channel, payload); } catch { /* ignore */ }
  }
  try { webAdmin.notify(channel, payload); } catch { /* ignore */ }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 1040,
    minHeight: 680,
    show: false,
    backgroundColor: '#0f1218',
    title: 'GGGateway_JiQi',
    icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      webSecurity: true,
    },
  });
  try { mainWindow.setMenuBarVisibility(false); } catch { /* ignore */ }

  // Never navigate the app window away from the local renderer; open links externally.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    }
  });

  mainWindow.once('ready-to-show', () => {
    try { mainWindow.show(); } catch { /* ignore */ }
  });
  mainWindow.on('closed', () => { mainWindow = null; });

  const indexHtml = path.join(__dirname, '..', 'renderer', 'index.html');
  mainWindow.loadFile(indexHtml).catch((e) => {
    console.error('Failed to load renderer:', e && e.message ? e.message : e);
  });
  return mainWindow;
}

// ---------------------------------------------------------------------------
// IPC table: channel -> handler(args, event)
// Every handler result is normalized to { ok: true, data } or { ok: false, error }.
// ---------------------------------------------------------------------------

function buildHandlers() {
  const c = controller;
  return {
    // ---- lifecycle / config ----
    'bootstrap': () => c.bootstrap(),
    'startService': async () => c.startService(),
    'stopService': async () => c.stopService(),
    'restartService': async () => c.restartService(),
    'updateConfig': (a) => c.updateConfig(a && typeof a === 'object' ? a : {}),
    'generateLocalKey': () => c.generateLocalKey(),
    'validateTunnelToken': (a) => c.validateTunnelToken(a && a.raw !== undefined ? a.raw : ''),
    'reconnectTunnel': () => c.reconnectTunnel(),
    'openDataDir': async () => {
      const err = await shell.openPath(c.dataDir);
      return { opened: !err, path: c.dataDir, error: err || null };
    },

    // ---- accounts ----
    'addEmptyAccount': (a) => c.addEmptyAccount(a || {}),
    'addAccountWithCookies': (a) => c.addAccountWithCookies(a || {}),
    'importAccountCookies': (a) => c.importAccountCookies(a || {}),
    'updateAccountProfile': (a) => c.updateAccountProfile(a || {}),
    'deleteAccount': (a) => c.deleteAccount(a && a.id),
    'setAccountEnabled': (a) => c.setAccountEnabled(a || {}),
    'moveAccountToTop': (a) => c.moveAccountToTop(a && a.id),
    'moveAccounts': (a) => c.moveAccounts(a || {}),
    'clearAccountCooldowns': (a) => c.clearAccountCooldowns(a && a.id),
    'clearAllCooldowns': () => c.clearAllCooldowns(),
    'clearVerification': (a) => c.clearVerification(a && a.id),
    'checkAccountTier': (a) => c.checkAccountTier(a && a.id),
    'resumeRegionPause': () => c.resumeRegionPause(),
    'openLoginWindow': (a) => c.openLoginWindow(a || {}),
    'listBrowsers': () => c.listBrowsers(),
    'pickBrowserFile': () => c.pickBrowserFile(),
    'openBrowserLogin': (a) => c.openBrowserLogin(a || {}),
    'cancelBrowserLogin': () => c.cancelBrowserLogin(),

    // ---- shared keys ----
    'createSharedKey': (a) => c.createSharedKey(a && a.draft ? a.draft : (a || {})),
    'updateSharedKey': (a) => c.updateSharedKey(a || {}),
    'deleteSharedKey': (a) => c.deleteSharedKey(a && a.id),
    'resetSharedKeyUsage': (a) => c.resetSharedKeyUsage(a && a.id),
    'regenerateSharedKeyCode': (a) => c.regenerateSharedKeyCode(a && a.id),
    'setSharedKeyEnabled': (a) => c.setSharedKeyEnabled(a || {}),

    // ---- model aliases ----
    'setModelAlias': (a) => c.setModelAlias(a || {}),
    'clearModelAlias': (a) => c.clearModelAlias(a && a.canonical),

    // ---- logs / invocations / raw traffic ----
    'logs': (a) => c.logsPayload(a || {}),
    'exportLogs': () => c.exportLogs(),
    'clearLogs': () => c.clearLogs(),
    'invocations': (a) => c.getInvocations(a || {}),
    'clearInvocations': () => c.clearInvocations(),
    'rawTrafficList': () => c.listRawTraffic(),
    'getRawTraffic': (a) => c.getRawTraffic(a && a.id),
    'getRawTrafficByInvocation': (a) => c.getRawTrafficByInvocation(a && a.invocationID),
    'clearRawTraffic': () => c.clearRawTraffic(),
    'armReplay': (a) => c.armReplay(a && a.captureID),
    'cancelReplay': () => c.cancelReplay(),

    // ---- quota ----
    'quota': () => c.quotaPayload(),
    'setQuotaCap': (a) => c.setQuotaCap(a || {}),
    'restoreQuotaDefault': (a) => c.restoreQuotaDefault(a || {}),
    'restoreAllQuotaDefaults': () => c.restoreAllQuotaDefaults(),
    'exportQuota': () => c.exportQuota(),
    'previewQuotaImport': (a) => c.previewQuotaImport(a || {}),
    'applyQuotaImport': () => c.applyQuotaImport(),

    // ---- theme ----
    'importThemeBackground': (a) => c.importThemeBackground(a || {}),
    'getThemeBackground': (a) => c.getThemeBackground(a || {}),
    'listThemeBackgrounds': () => c.listThemeBackgrounds(),
    'deleteThemeBackground': (a) => c.deleteThemeBackground(a || {}),
    'themeCss': () => c.themeCssPayload(),
    'storageUsage': () => c.storageUsagePayload(),
  };
}

function registerIpc() {
  const handlers = buildHandlers();
  for (const [name, fn] of Object.entries(handlers)) {
    ipcMain.handle(`gg:${name}`, async (_event, args) => {
      try {
        const data = await fn(args);
        return { ok: true, data };
      } catch (e) {
        const message = e && e.message ? e.message : String(e);
        try { controller && controller.logger.warn('App', `IPC gg:${name} 失败：${message}`); } catch { /* ignore */ }
        return { ok: false, error: message };
      }
    });
  }
}

async function boot() {
  const dataDir = resolveDataDir();
  controller = new GatewayController({ dataDir, appVersion: app.getVersion() });
  registerIpc();
  createWindow();
  controller._mainWindow = mainWindow;

  if (SMOKE) {
    const smokePort = Number(process.env.GG_SMOKE_PORT || 0);
    if (Number.isFinite(smokePort) && smokePort > 0) {
      try { await controller.updateConfig({ port: smokePort }); } catch { /* ignore */ }
    }
    runSmokeTest().catch((e) => {
      console.log('SMOKE_RESULT ' + JSON.stringify({ ok: false, error: e && e.stack ? e.stack : String(e) }));
      app.exit(1);
    });
    return;
  }

  // Optional browser admin page (set GG_WEB_PORT=0 to disable). Serves the same renderer
  // over HTTP and routes window.gg calls to the same handlers as IPC.
  if (String(process.env.GG_WEB_PORT || '18081') !== '0') {
    try {
      webAdmin.start({ handlers: buildHandlers(), controller });
    } catch (e) {
      console.error('Web admin failed to start:', e && e.message ? e.message : e);
    }
  }

  // Start service (unless autoStart is off) shortly after the UI is up so the renderer
  // receives the running state through its normal polling.
  setTimeout(() => {
    if (!controller || quitting) return;
    controller.maybeAutoStart().then(() => {
      sendToRenderer('gg:service-changed', { reason: 'auto-start' });
    }).catch(() => {});
  }, 400);
}

// Headless-ish UI smoke test (GG_SMOKE_TEST=1): loads the window, clicks every nav item and
// reports rendered view sizes + renderer console errors, then exits.
async function runSmokeTest() {
  const win = mainWindow;
  const errors = [];
  const guard = setTimeout(() => {
    console.log('SMOKE_RESULT ' + JSON.stringify({ ok: false, error: 'smoke test timeout', errors }));
    app.exit(2);
  }, 45000);
  if (guard.unref) guard.unref();
  win.webContents.on('console-message', (event, level, message) => {
    const lv = event && typeof event === 'object' && event.level !== undefined ? event.level : level;
    const msg = event && typeof event === 'object' && event.message !== undefined ? event.message : message;
    const isErr = lv === 3 || lv === 'error' || lv === 'warning';
    if (isErr) errors.push(String(msg));
  });
  win.webContents.on('render-process-gone', (_e, details) => { errors.push('render-process-gone: ' + JSON.stringify(details)); });
  if (win.webContents.isLoading()) {
    await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
  }
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(1200);
  // Start the service so views have data to render.
  try { await controller.startService(); } catch (e) { errors.push('startService: ' + (e && e.message ? e.message : e)); }
  await wait(600);
  // Generate one failed invocation (unknown model) so history views have real records to render.
  try {
    await new Promise((resolve) => {
      const http = require('http');
      const port = controller.server.boundPort;
      const body = JSON.stringify({ model: 'no-such-model', messages: [{ role: 'user', content: 'hi' }] });
      const req = http.request({
        host: '127.0.0.1', port, method: 'POST', path: '/v1/chat/completions',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Authorization: `Bearer ${controller.config.localAPIKey}` },
      }, (res) => { res.resume(); res.on('end', resolve); });
      req.on('error', () => resolve());
      req.end(body);
    });
    await wait(250);
  } catch { /* ignore */ }
  const apiCheck = await win.webContents.executeJavaScript(`(async () => { try { const r = await window.gg.bootstrap(); return { hasBridge: typeof window.gg === 'object', ok: !!(r && r.ok), running: !!(r && r.ok && r.data && r.data.state && r.data.state.isRunning) }; } catch (e) { return { hasBridge: typeof window.gg === 'object', ok: false, error: String(e) }; } })()`);
  const views = ['overview', 'accounts', 'catalog', 'keys', 'invocations', 'raw', 'logs', 'quota', 'theme', 'settings'];
  const rendered = [];
  for (const v of views) {
    try {
      const res = await win.webContents.executeJavaScript(`(async () => {
        const btn = document.querySelector('.nav-item[data-view="${v}"]');
        if (!btn) return { view: '${v}', error: 'nav button missing' };
        btn.click();
        await new Promise((r) => setTimeout(r, 700));
        const el = document.getElementById('view');
        return { view: '${v}', title: document.getElementById('view-title').textContent, htmlLen: el ? el.innerHTML.length : 0, cards: el ? el.querySelectorAll('.card').length : 0 };
      })()`);
      rendered.push(res);
    } catch (e) { rendered.push({ view: v, error: String(e) }); }
  }
  const badViews = rendered.filter((r) => r.error || !r.htmlLen || r.htmlLen < 50);
  // Quick interaction test on the theme and settings views: click the service toggle is avoided; just ensure modal opens for key creation.
  const modalCheck = await win.webContents.executeJavaScript(`(async () => {
    const btn = document.querySelector('.nav-item[data-view="keys"]'); if (btn) btn.click();
    await new Promise((r) => setTimeout(r, 500));
    const add = document.querySelector('[data-action="key-new"]'); if (!add) return { opened: false, reason: 'no new-key button' };
    add.click();
    await new Promise((r) => setTimeout(r, 300));
    const modal = document.querySelector('.modal');
    const opened = !!modal;
    const closeBtn = modal && modal.querySelector('[data-action="modal-close"]');
    if (closeBtn) closeBtn.click();
    return { opened };
  })()`);
  await wait(300);
  // Interaction test: exercises real renderer action handlers end to end (no native confirm dialogs).
  const interactionScript = `(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const out = {};
    const boot = async () => { const r = await window.gg.bootstrap(); return r && r.ok ? r.data : null; };
    const setVal = (sel, v) => { const el = document.querySelector(sel); if (!el) return false; el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; };
    const go = async (v) => { const b = document.querySelector('.nav-item[data-view="' + v + '"]'); if (b) b.click(); await wait(600); };

    // brand icon (blue G with star) in sidebar header
    const brandImg = document.querySelector('.brand-logo img');
    out.brandIcon = !!(brandImg && brandImg.complete && brandImg.naturalWidth > 0);
    const fav = document.querySelector('link[rel="icon"]');
    out.favicon = !!(fav && /brand-icon\.png/.test(fav.getAttribute('href') || ''));

    // invocation history grouping + detail modal
    await go('invocations');
    out.invGroups = document.querySelectorAll('#view details.fold[data-group]').length > 0;
    const firstSummary = document.querySelector('#view details.fold[data-group] summary');
    if (firstSummary) firstSummary.click();
    await wait(350);
    out.invExpanded = !!document.querySelector('#view details.fold[data-group][open]');
    const invRow = document.querySelector('#view tr[data-action="inv-open"]');
    if (invRow) invRow.click();
    await wait(500);
    out.invModal = !!document.querySelector('.modal');
    out.invCopyId = Array.from(document.querySelectorAll('.modal button')).some((b) => (b.textContent || '').includes('复制请求 ID'));
    const invClose = document.querySelector('.modal [data-action="modal-close"]');
    if (invClose) invClose.click();
    await wait(200);

    // key create through modal
    await go('keys');
    const kb = document.querySelector('[data-action="key-new"]'); if (kb) kb.click();
    await wait(250);
    setVal('#m-key-label', 'smoke-key');
    setVal('#m-key-max', '3');
    setVal('#m-key-input-tokens', '4096');
    const ks = document.querySelector('[data-action="modal-key-save"]'); if (ks) ks.click();
    await wait(800);
    let b = await boot();
    out.keyCreate = !!(b && b.sharedKeys.some((k) => k.label === 'smoke-key' && k.maxRequests === 3 && k.maxInputTokens === 4096));
    out.keyModalClosed = !document.querySelector('.modal');

    // settings save
    await go('settings');
    // Unsaved settings (tunnel token) must survive switching to another page and back.
    setVal('#cfg-cloudflareTunnelToken', 'smoke-unsaved-nav');
    await go('overview');
    await go('settings');
    const navTokEl = document.querySelector('#cfg-cloudflareTunnelToken');
    out.tunnelDraftSurvivesNav = !!(navTokEl && navTokEl.value === 'smoke-unsaved-nav');
    // Typing into the tunnel token then clicking "保存并重新连接隧道" must NOT wipe unsaved input,
    // and the current form values must be saved/applied instead of reconnecting with stale config.
    setVal('#cfg-cloudflareTunnelToken', 'smoke-tunnel-token-keep');
    const rc = document.querySelector('[data-action="tunnel-reconnect"]'); if (rc) rc.click();
    await wait(900);
    const tokEl = document.querySelector('#cfg-cloudflareTunnelToken');
    out.tunnelTokenKept = !!(tokEl && tokEl.value === 'smoke-tunnel-token-keep');
    b = await boot();
    out.tunnelReconnectSaves = !!(b && b.config.cloudflareTunnelToken === 'smoke-tunnel-token-keep');
    const rawChk = document.querySelector('#cfg-rawCaptureEnabled'); if (rawChk) rawChk.checked = true;
    const ss = document.querySelector('[data-action="settings-save"]'); if (ss) ss.click();
    await wait(900);
    b = await boot();
    out.settingsSave = !!(b && b.config.rawCaptureEnabled === true);
    const settingsText = (document.getElementById('view') && document.getElementById('view').textContent) || '';
    out.storageUsage = /存储占用总览/.test(settingsText) && Array.from(document.querySelectorAll('#view table th')).some((th) => (th.textContent || '').trim() === '占用');

    // theme save
    await go('theme');
    const en = document.querySelector('#theme-enabled'); if (en) en.checked = true;
    setVal('[data-theme-field="dark.accentHex"]', '#ff8800');
    const ts = document.querySelector('[data-action="theme-save"]'); if (ts) ts.click();
    await wait(900);
    b = await boot();
    out.themeSave = !!(b && b.config.customTheme.enabled === true && (b.config.customTheme.dark.accentHex >>> 0) === 0xff8800);

    // account add with cookies through modal
    await go('accounts');
    const ab = document.querySelector('[data-action="account-add-cookies"]'); if (ab) ab.click();
    await wait(250);
    setVal('#m-acc-label', 'smoke-account');
    setVal('#m-acc-cookies', 'SAPISID=smoke123; HSID=smoke456; SSID=smoke789');
    const as = document.querySelector('[data-action="modal-account-add-cookies"]'); if (as) as.click();
    await wait(900);
    b = await boot();
    const acc = b && b.accounts.accounts.find((a) => a.label === 'smoke-account');
    out.accountAdd = !!(acc && acc.hasLogin);
    out.accountModalClosed = !document.querySelector('.modal');

    // capsule switch on the account card must actually toggle (v0.1.2: input was unclickable)
    out.accountSwitchHit = false;
    out.accountSwitchToggle = false;
    if (acc) {
      const sw = document.querySelector('#view .switch input[data-change="account-enabled"][data-id="' + acc.id + '"]');
      if (sw) {
        const rect = sw.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        out.accountSwitchHit = !!hit && (hit === sw || sw.contains(hit));
        const before = sw.checked;
        (hit || sw).click();
        await wait(1000);
        b = await boot();
        const after = b && b.accounts.accounts.find((a) => a.id === acc.id);
        out.accountSwitchToggle = !!(after && after.isEnabled === !before);
        if (after && after.isEnabled !== before) {
          const sw2 = document.querySelector('#view .switch input[data-change="account-enabled"][data-id="' + acc.id + '"]');
          if (sw2) sw2.click();
          await wait(1000);
          b = await boot();
        }
      }
    }

    // login method modal offers the browsers installed on this machine (v0.1.2)
    out.loginMethodModal = false;
    const loginBtn = document.querySelector('[data-action="account-login-add"]');
    if (loginBtn) {
      loginBtn.click();
      await wait(1500);
      const lm = document.querySelector('.modal');
      if (lm) {
        const items = lm.querySelectorAll('[data-action="login-browser"]');
        const text = lm.textContent || '';
        out.loginMethodModal = !!lm.querySelector('[data-action="login-browser-pick"]')
          && !!lm.querySelector('[data-action="login-inapp"]')
          && (items.length > 0 || /未检测到/.test(text));
        out.loginBrowserCount = items.length;
      }
      const lc = lm && lm.querySelector('[data-action="modal-close"]');
      if (lc) lc.click();
      await wait(300);
    }

    // alias save / clear
    await go('catalog');
    setVal('[data-alias-input="gemini-3.8-flash"]', 'smoke-model');
    const asv = document.querySelector('[data-action="alias-save"][data-model="gemini-3.8-flash"]'); if (asv) asv.click();
    await wait(800);
    b = await boot();
    out.aliasSave = !!(b && b.config.modelAliases['gemini-3.8-flash'] === 'smoke-model');
    const acl = document.querySelector('[data-action="alias-clear"][data-model="gemini-3.8-flash"]');
    if (acl && !acl.disabled) acl.click();
    await wait(800);
    b = await boot();
    out.aliasClear = !(b && b.config.modelAliases['gemini-3.8-flash']);

    // quota view renders details
    await go('quota');
    out.quotaView = document.querySelectorAll('#view details.fold').length > 0;

    // overview + service still running
    await go('overview');
    b = await boot();
    out.running = !!(b && b.state.isRunning);
    const vb = document.getElementById('brand-version');
    out.version = vb ? vb.textContent.trim() : '';
    out.versionOk = !!(b && out.version === 'v' + b.version);
    const tutorialCard = document.querySelector('.tutorial-card');
    if (tutorialCard) tutorialCard.click();
    await wait(450);
    const tutorialModal = document.querySelector('.modal.tutorial');
    out.tutorialModal = !!(tutorialModal
      && document.querySelectorAll('.modal.tutorial details.tutorial-section').length === 10
      && document.querySelectorAll('.modal.tutorial a.tutorial-link').length >= 5
      && Array.from(document.querySelectorAll('.modal.tutorial details.tutorial-section summary')).some((el) => (el.textContent || '').includes('Cloudflare Tunnel')));
    const firstSection = document.querySelector('.modal.tutorial details.tutorial-section summary');
    if (firstSection) firstSection.click();
    await wait(250);
    out.tutorialExpand = !!document.querySelector('.modal.tutorial details.tutorial-section[open]');
    const tutBody = document.querySelector('.modal.tutorial .modal-body');
    out.tutorialScroll = false;
    if (tutBody) {
      document.querySelectorAll('.modal.tutorial details.tutorial-section:not([open]) > summary').forEach((el) => el.click());
      await wait(200);
      const canScroll = tutBody.scrollHeight > tutBody.clientHeight + 4;
      if (canScroll) { tutBody.scrollTop = 0; tutBody.scrollTop = 120; }
      out.tutorialScroll = canScroll && tutBody.scrollTop > 0;
    }
    const tutorialClose = document.querySelector('.modal.tutorial [data-action="modal-close"]');
    if (tutorialClose) tutorialClose.click();
    await wait(200);
    out.errorToasts = Array.from(document.querySelectorAll('.toast.error')).map((e) => e.textContent);

    // cleanup created entities
    if (b) {
      const k = b.sharedKeys.find((x) => x.label === 'smoke-key'); if (k) await window.gg.deleteSharedKey({ id: k.id });
      const a = b.accounts.accounts.find((x) => x.label === 'smoke-account'); if (a) await window.gg.deleteAccount({ id: a.id });
      await window.gg.updateConfig({ customTheme: { enabled: false }, rawCaptureEnabled: false, cloudflareTunnelToken: '' });
    }
    return out;
  })()`;
  let interaction = null;
  try { interaction = await win.webContents.executeJavaScript(interactionScript); } catch (e) { interaction = { error: String(e) }; errors.push('interaction: ' + String(e)); }
  const interFlags = ['brandIcon', 'favicon', 'invGroups', 'invExpanded', 'invModal', 'invCopyId', 'keyCreate', 'keyModalClosed', 'tunnelDraftSurvivesNav', 'tunnelTokenKept', 'tunnelReconnectSaves', 'settingsSave', 'storageUsage', 'themeSave', 'accountAdd', 'accountModalClosed', 'accountSwitchHit', 'accountSwitchToggle', 'loginMethodModal', 'aliasSave', 'aliasClear', 'quotaView', 'running', 'versionOk', 'tutorialModal', 'tutorialExpand', 'tutorialScroll'];
  const interactionOk = !!interaction && interFlags.every((k) => interaction[k] === true) && (!interaction.errorToasts || interaction.errorToasts.length === 0);
  if (process.env.GG_SMOKE_SHOT) {
    try {
      await wait(250);
      const img = await win.webContents.capturePage();
      fs.writeFileSync(process.env.GG_SMOKE_SHOT, img.toPNG());
    } catch { /* ignore */ }
  }
  await wait(300);
  try { await controller.stopService(); } catch { /* ignore */ }
  const ok = apiCheck.hasBridge && apiCheck.ok && apiCheck.running && badViews.length === 0 && modalCheck.opened && errors.length === 0 && interactionOk;
  clearTimeout(guard);
  console.log('SMOKE_RESULT ' + JSON.stringify({ ok, apiCheck, rendered, badViews, modalCheck, interaction, interactionOk, errors }));
  setTimeout(() => app.exit(ok ? 0 : 1), 200);
}

app.whenReady().then(async () => {
  try {
    Menu.setApplicationMenu(null);
  } catch { /* ignore */ }

  // Minimal permission handler: the app's own pages only need clipboard/notifications;
  // hidden signer windows load Google pages that may request storage etc.
  try {
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  } catch { /* ignore */ }

  try {
    await boot();
  } catch (e) {
    console.error('Startup failed:', e && e.stack ? e.stack : e);
    try {
      const { dialog } = require('electron');
      dialog.showErrorBox('GGGateway_JiQi 启动失败', String(e && e.message ? e.message : e));
    } catch { /* ignore */ }
    app.quit();
  }
});

app.on('activate', () => {
  if (!mainWindow) createWindow();
});

app.on('window-all-closed', () => {
  // The gateway lives inside the app process, so closing the window quits the app.
  app.quit();
});

app.on('before-quit', (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  const done = async () => {
    try {
      if (controller) await controller.shutdown();
    } catch (e) {
      console.error('Shutdown error:', e && e.message ? e.message : e);
    }
    try { webAdmin.stop(); } catch { /* ignore */ }
    try { app.exit(0); } catch { /* ignore */ }
  };
  done();
});

process.on('uncaughtException', (err) => {
  try { controller && controller.logger.error('App', `未捕获异常：${err && err.stack ? err.stack : err}`); } catch { /* ignore */ }
  console.error('uncaughtException:', err);
});
process.on('unhandledRejection', (reason) => {
  try { controller && controller.logger.error('App', `未处理的 Promise 拒绝：${reason && reason.stack ? reason.stack : reason}`); } catch { /* ignore */ }
  console.error('unhandledRejection:', reason);
});
