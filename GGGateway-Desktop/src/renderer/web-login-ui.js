'use strict';
/* Web admin only (not used inside Electron): shows the Electron Google login window as a
   live image in the browser and forwards the user's clicks / keystrokes back to it, so
   "网页登录添加" works from a normal browser without seeing the VPS desktop. */
(function () {
  if (window.__ggLoginUiInstalled) return;
  window.__ggLoginUiInstalled = true;
  if (typeof window.gg !== 'object' || !window.gg) return;

  var overlay = null;
  var img = null;
  var sink = null;
  var placeholder = null;
  var statusEl = null;
  var openedAt = 0;
  var pollTimer = null;
  var pollingBusy = false;
  var polling = false;
  var frameSize = { w: 0, h: 0 };
  var queue = [];
  var flushTimer = null;
  var sending = false;
  var saving = false;

  function postJson(url, payload) {
    return fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    }).then(function (r) { return r.json(); });
  }

  function style(node, css) {
    node.setAttribute('style', css);
    return node;
  }

  function buildOverlay() {
    overlay = style(document.createElement('div'), 'position:fixed;inset:0;z-index:2147483000;background:rgba(3,6,12,.78);display:flex;align-items:center;justify-content:center;padding:14px;');
    overlay.id = 'gg-web-login-overlay';
    var card = style(document.createElement('div'), 'width:min(620px,96vw);max-height:97vh;display:flex;flex-direction:column;background:#161b24;border:1px solid #2b3648;border-radius:14px;box-shadow:0 24px 70px rgba(0,0,0,.55);overflow:hidden;color:#e6eaf2;font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;');
    overlay.appendChild(card);

    var head = style(document.createElement('div'), 'display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid #242e3e;');
    var title = style(document.createElement('div'), 'font-size:14px;font-weight:650;white-space:nowrap;');
    title.textContent = 'Google 网页登录';
    statusEl = style(document.createElement('div'), 'flex:1;min-width:0;font-size:12px;color:#93a0b5;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;');
    statusEl.textContent = '正在打开 Google 登录窗口…';
    var closeBtn = style(document.createElement('button'), 'flex:none;border:1px solid #2b3648;background:#0f131a;color:#93a0b5;border-radius:8px;width:28px;height:28px;line-height:1;font-size:14px;cursor:pointer;');
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.title = '完成并保存账号';
    closeBtn.addEventListener('click', onCloseClick);
    head.appendChild(title);
    head.appendChild(statusEl);
    head.appendChild(closeBtn);
    card.appendChild(head);

    var body = style(document.createElement('div'), 'position:relative;flex:1;min-height:320px;display:flex;align-items:center;justify-content:center;background:#0b0e14;overflow:auto;');
    img = document.createElement('img');
    img.id = 'gg-web-login-img';
    img.alt = '';
    img.draggable = false;
    style(img, 'display:none;max-width:100%;max-height:70vh;width:auto;height:auto;user-select:none;-webkit-user-drag:none;cursor:pointer;background:#fff;');
    img.addEventListener('mousedown', onImageMouseDown);
    img.addEventListener('contextmenu', function (ev) { ev.preventDefault(); });
    placeholder = style(document.createElement('div'), 'padding:36px 20px;color:#93a0b5;font-size:13px;text-align:center;');
    placeholder.textContent = '正在打开 Google 登录窗口，请稍候…';
    sink = document.createElement('textarea');
    sink.id = 'gg-web-login-sink';
    sink.setAttribute('autocomplete', 'off');
    sink.setAttribute('autocapitalize', 'off');
    sink.setAttribute('spellcheck', 'false');
    style(sink, 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;border:0;padding:0;resize:none;pointer-events:none;');
    sink.addEventListener('keydown', onSinkKeyDown);
    sink.addEventListener('paste', onSinkPaste);
    body.appendChild(img);
    body.appendChild(placeholder);
    body.appendChild(sink);
    card.appendChild(body);

    var foot = style(document.createElement('div'), 'display:flex;align-items:center;gap:10px;padding:10px 14px;border-top:1px solid #242e3e;background:#141923;');
    var hint = style(document.createElement('div'), 'flex:1;font-size:12px;color:#93a0b5;line-height:1.6;');
    hint.textContent = '在画面中完成 Google 登录后，点「保存账号」或右上角 × 会自动读取该登录会话的 Cookie 并保存账号。';
    var save = style(document.createElement('button'), 'flex:none;border:1px solid #3b6fd8;background:#6ea8fe;color:#0b1220;border-radius:8px;padding:7px 12px;font-size:12.5px;font-weight:650;cursor:pointer;');
    save.type = 'button';
    save.textContent = '保存账号';
    save.addEventListener('click', onSaveClick);
    var cancel = style(document.createElement('button'), 'flex:none;border:1px solid #3a465a;background:#0f131a;color:#d7dfec;border-radius:8px;padding:7px 12px;font-size:12.5px;cursor:pointer;');
    cancel.type = 'button';
    cancel.textContent = '取消登录';
    cancel.addEventListener('click', cancelLogin);
    foot.appendChild(hint);
    foot.appendChild(save);
    foot.appendChild(cancel);
    card.appendChild(foot);

    document.body.appendChild(overlay);
  }

  function openOverlay() {
    if (!overlay) buildOverlay();
    overlay.style.display = 'flex';
    img.style.display = 'none';
    placeholder.style.display = 'block';
    statusEl.textContent = '正在打开 Google 登录窗口…';
    frameSize = { w: 0, h: 0 };
    openedAt = Date.now();
    queue = [];
    startPolling();
    try { sink.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
  }

  function closeOverlay() {
    stopPolling();
    queue = [];
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
    overlay = null;
    img = null;
    sink = null;
    placeholder = null;
    statusEl = null;
  }

  function cancelLogin() {
    postJson('__gg/login-view/close', {}).then(function () {
      // The pending openLoginWindow call resolves right after; gg:login-close closes the overlay.
    }, function () { closeOverlay(); });
  }

  function saveLogin() {
    return postJson('__gg/login-view/save', {}).then(function (d) {
      return d || { ok: false, error: '保存失败' };
    }, function () {
      return { ok: false, error: '网络错误，保存失败' };
    });
  }

  function afterSaved(d) {
    postJson('__gg/login-view/close', {}).then(function () {}, function () {});
    var who = d && d.account && (d.account.email || d.account.label) ? '：' + (d.account.email || d.account.label) : '';
    if (statusEl) statusEl.textContent = '已保存账号' + who + '，正在刷新页面…';
    setTimeout(function () { try { location.reload(); } catch (e) { /* ignore */ } }, 700);
  }

  function onSaveClick() {
    if (saving) return;
    saving = true;
    if (statusEl) statusEl.textContent = '正在读取登录会话 Cookie 并保存账号…';
    saveLogin().then(function (d) {
      saving = false;
      if (d && d.ok) { afterSaved(d); return; }
      if (statusEl) statusEl.textContent = (d && d.error) || '保存失败';
    });
  }

  // Clicking × after a successful login saves the account first; if there is no login
  // session yet it just closes the login window as before.
  function onCloseClick() {
    if (saving) return;
    saving = true;
    saveLogin().then(function (d) {
      saving = false;
      if (d && d.ok) { afterSaved(d); return; }
      cancelLogin();
    });
  }

  function startPolling() {
    stopPolling();
    polling = true;
    pollFrame();
    pollTimer = setInterval(pollFrame, 650);
  }

  function stopPolling() {
    polling = false;
    pollingBusy = false;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  function pollFrame() {
    if (!polling || pollingBusy) return;
    pollingBusy = true;
    fetch('__gg/login-view/frame', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.status === 401 ? null : r.json(); })
      .then(function (d) {
        pollingBusy = false;
        if (!polling || !overlay) return;
        if (d === null) { closeOverlay(); return; }
        if (d && d.active && d.jpeg) {
          frameSize = { w: d.width || 0, h: d.height || 0 };
          if (placeholder) placeholder.style.display = 'none';
          if (img) {
            img.style.display = 'block';
            img.src = 'data:image/jpeg;base64,' + d.jpeg;
          }
          if (statusEl) statusEl.textContent = '在下方画面中完成 Google 登录，成功后会自动保存账号';
        } else if (Date.now() - openedAt > 15000 && statusEl) {
          statusEl.textContent = '登录窗口尚未就绪，请稍候或点击取消重试…';
        }
      }, function () { pollingBusy = false; });
  }

  function enqueue(item) {
    queue.push(item);
    if (!flushTimer) flushTimer = setTimeout(flush, 45);
  }

  function flush() {
    flushTimer = null;
    if (sending || !queue.length || !polling) return;
    sending = true;
    var batch = queue.splice(0, 64);
    postJson('__gg/login-view/input', { events: batch }).then(function () {
      sending = false;
      if (queue.length) flushTimer = setTimeout(flush, 15);
    }, function () {
      sending = false;
      if (queue.length) flushTimer = setTimeout(flush, 150);
    });
  }

  function onImageMouseDown(ev) {
    ev.preventDefault();
    try { if (sink) sink.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    if (!img) return;
    var rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    var nx = img.naturalWidth || frameSize.w || rect.width;
    var ny = img.naturalHeight || frameSize.h || rect.height;
    var x = (ev.clientX - rect.left) * nx / rect.width;
    var y = (ev.clientY - rect.top) * ny / rect.height;
    enqueue({ kind: 'click', x: x, y: y, button: ev.button === 2 ? 'right' : 'left' });
  }

  var SPECIAL = {
    Backspace: 1, Enter: 1, Tab: 1, Escape: 1, Delete: 1,
    ArrowLeft: 1, ArrowRight: 1, ArrowUp: 1, ArrowDown: 1, Home: 1, End: 1,
  };

  function onSinkKeyDown(ev) {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return; // Ctrl+V reaches the paste handler
    var k = ev.key;
    if (SPECIAL[k]) {
      ev.preventDefault();
      enqueue({ kind: 'key', key: k });
      return;
    }
    if (typeof k === 'string' && k.length === 1) {
      ev.preventDefault();
      enqueue({ kind: 'char', ch: k });
    }
  }

  function onSinkPaste(ev) {
    var text = '';
    try { text = (ev.clipboardData || window.clipboardData).getData('text'); } catch (e) { /* ignore */ }
    ev.preventDefault();
    if (text) enqueue({ kind: 'insert', text: String(text) });
  }

  window.addEventListener('gg:login-open', function () { openOverlay(); });
  window.addEventListener('gg:login-close', function () { closeOverlay(); });
})();
