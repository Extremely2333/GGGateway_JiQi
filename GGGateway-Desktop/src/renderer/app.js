'use strict';
/* GGGateway_JiQi desktop renderer — vanilla JS single-page UI talking to the main process via window.gg. */

const bridge = window.gg;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const S = {
  boot: null,
  view: 'overview',
  busy: false,
  modal: null,
  recent: null,
  invocations: null,
  invCache: new Map(),
  rawList: null,
  rawDetail: null,
  rawChunkCache: null,
  logs: null,
  logCategories: new Set(),
  quota: null,
  storage: null,
  quotaImportText: '',
  quotaPreview: null,
  bgList: [],
  themeDraft: null,
  settingsDraft: null,
  pendingUploadMode: null,
  filters: { logsLevel: 'all', logsCategory: '', invLimit: 200, catalogQuery: '', invQuery: '' },
  reveal: {},
  openGroups: new Set(),
  dragAccountId: null,
};

const AUTO_VIEWS = new Set(['overview', 'accounts', 'invocations', 'raw', 'logs']);

const VIEW_META = {
  overview: { title: '概览', sub: '服务状态、访问地址、账号池与最近调用' },
  invocations: { title: '调用记录', sub: '每次推理请求的追踪记录（实时活动 + 历史归档）' },
  raw: { title: '原始报文', sub: '请求头 / 请求体 / 上游 wire 数据 / 客户端响应，支持补发响应' },
  logs: { title: '运行日志', sub: '运行期日志归档，可按级别与分类筛选' },
  accounts: { title: '账号', sub: 'Google AI Studio 账号池：登录、Cookie、排序与健康状态' },
  catalog: { title: '模型与别名', sub: '模型目录（按账号等级可见）与自定义模型别名' },
  keys: { title: '分享 Key', sub: '可分发给他人的访问密钥，支持次数 / 速率 / 模型 / 账号 / 等级限制' },
  quota: { title: '额度', sub: '按模型与等级配置每日请求 / Token 上限，并查看账号用量' },
  theme: { title: '外观主题', sub: '浅色 / 深色模式与自定义配色、背景图' },
  settings: { title: '设置', sub: '本地服务、上游签名、数据保留、原始报文与 Cloudflare 隧道' },
};

const THEME_FIELDS = [
  ['accentHex', '强调色'],
  ['backgroundHex', '页面背景'],
  ['surfaceHex', '卡片表面'],
  ['textHex', '主文字'],
  ['secondaryTextHex', '次要文字'],
];

const THEME_DEFAULT_HEX = {
  light: { accentHex: '#2563eb', backgroundHex: '#f3f5f9', surfaceHex: '#ffffff', textHex: '#121826', secondaryTextHex: '#5a6475' },
  dark: { accentHex: '#6ea8fe', backgroundHex: '#0f1218', surfaceHex: '#161b24', textHex: '#e6eaf2', secondaryTextHex: '#93a0b5' },
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function pad2(n) { return n < 10 ? '0' + n : String(n); }

function fmtTime(ts) {
  if (ts == null) return '—';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function fmtClock(ts) {
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '—';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function fmtRel(ts) {
  if (!ts) return '—';
  const diff = Date.now() - Number(ts);
  if (!Number.isFinite(diff)) return '—';
  if (diff < 0) return fmtTime(ts);
  if (diff < 15000) return '刚刚';
  if (diff < 60000) return `${Math.floor(diff / 1000)} 秒前`;
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  if (diff < 86400000 * 7) return `${Math.floor(diff / 86400000)} 天前`;
  return fmtTime(ts);
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(2)} MB`;
}

function fmtDur(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '—';
  const v = Number(ms);
  if (v < 1000) return `${Math.round(v)} ms`;
  if (v < 60000) return `${(v / 1000).toFixed(2)} s`;
  return `${Math.floor(v / 60000)} 分 ${Math.round((v % 60000) / 1000)} 秒`;
}

function fmtNum(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  return Number(n).toLocaleString('zh-CN');
}

function fmtCap(n) {
  if (n == null) return '—';
  return Number(n) < 0 ? '∞' : fmtNum(n);
}

function toHex(n) {
  if (typeof n === 'number' && Number.isFinite(n)) return '#' + ((n >>> 0) & 0xffffff).toString(16).padStart(6, '0');
  if (typeof n === 'string') {
    const s = n.trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{6}$/.test(s)) return '#' + s.toLowerCase();
  }
  return '';
}

function hexToInt(s) {
  const v = toHex(s);
  return v ? parseInt(v.slice(1), 16) >>> 0 : null;
}

function hexToRgb(hex) {
  const v = toHex(hex);
  if (!v) return { r: 128, g: 128, b: 128 };
  return { r: parseInt(v.slice(1, 3), 16), g: parseInt(v.slice(3, 5), 16), b: parseInt(v.slice(5, 7), 16) };
}

function mixHex(a, b, ratio) {
  const x = hexToRgb(a); const y = hexToRgb(b); const t = Math.max(0, Math.min(1, ratio));
  const c = (k) => Math.round(x[k] + (y[k] - x[k]) * t);
  return '#' + [c('r'), c('g'), c('b')].map((n) => n.toString(16).padStart(2, '0')).join('');
}

function rgba(hex, alpha) {
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function luminance(hex) {
  const { r, g, b } = hexToRgb(hex);
  const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function tierText(t) {
  const s = String(t == null ? '' : t).trim().toLowerCase().replace(/[_\-\s]+/g, '');
  if (s === 'free' || s === 'plus' || s === 'tier0') return 'Free';
  if (s === 'protrial') return 'ProTrial';
  if (s === 'pro' || s === 'tier1') return 'Pro';
  if (s === 'ultratrial') return 'UltraTrial';
  if (s === 'ultra' || s === 'tier2') return 'Ultra';
  return '未知等级';
}

function isTrialTier(t) {
  const s = String(t == null ? '' : t).trim().toLowerCase().replace(/[_\-\s]+/g, '');
  return s === 'protrial' || s === 'ultratrial';
}

function tierPill(t) {
  if (!t || t === 'unknown') return '<span class="pill">等级未知</span>';
  const s = String(t).toLowerCase();
  const trial = isTrialTier(t);
  const cls = (s === 'ultra' || s === 'ultratrial') ? 'accent' : (s === 'pro' || s === 'protrial') ? 'ok' : '';
  return `<span class="pill ${cls}"${trial ? ' title="试用订阅：与付费等级共享额度桶，但付费专属模型不可用"' : ''}>${esc(tierText(t))}${trial ? ' · 试用' : ''}</span>`;
}

function pill(text, cls = '') { return `<span class="pill ${cls}">${esc(text)}</span>`; }

function copyBtn(text, label = '复制', cls = 'sm') {
  return `<button class="btn ${cls}" data-action="copy" data-copy="${esc(text)}">${esc(label)}</button>`;
}

function copyText(text) {
  const s = String(text == null ? '' : text);
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(s).then(() => true, () => legacyCopy(s));
    }
  } catch { /* ignore */ }
  return Promise.resolve(legacyCopy(s));
}

function legacyCopy(s) {
  try {
    const ta = document.createElement('textarea');
    ta.value = s; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return !!ok;
  } catch { return false; }
}

function downloadText(filename, text, mime = 'text/plain;charset=utf-8') {
  try {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.style.display = 'none';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
    return true;
  } catch { return false; }
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

// ---------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------

function toast(message, type = 'info', ms = 3000) {
  const root = $('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${type === 'ok' ? 'ok' : type === 'error' ? 'error' : ''}`;
  el.textContent = String(message == null ? '' : message);
  root.appendChild(el);
  const remove = () => { el.classList.add('out'); setTimeout(() => el.remove(), 260); };
  setTimeout(remove, ms);
  el.addEventListener('click', remove);
}

// ---------------------------------------------------------------------------
// IPC wrappers
// ---------------------------------------------------------------------------

async function call(name, args) {
  const fn = bridge && bridge[name];
  if (typeof fn !== 'function') throw new Error(`未知操作：${name}`);
  const res = await fn(args);
  if (!res || !res.ok) throw new Error((res && res.error) || '操作失败');
  return res.data;
}

function isBootPayload(data) {
  return !!(data && typeof data === 'object' && data.config && data.state && data.accounts && data.catalog);
}

async function reloadBoot() {
  const data = await call('bootstrap');
  if (isBootPayload(data)) {
    S.boot = data;
    applyTheme();
  }
  return data;
}

/** Run an IPC call; applies returned bootstrap payload, toasts, re-renders. Returns data or null. */
async function invoke(name, args, opts = {}) {
  try {
    const data = await call(name, args);
    if (isBootPayload(data)) { S.boot = data; applyTheme(); }
    if (opts.ok) toast(typeof opts.ok === 'function' ? opts.ok(data) : opts.ok, 'ok');
    if (opts.after) await opts.after(data);
    if (opts.render !== false) { closeModalIfOpen(); renderAll(); }
    return data;
  } catch (e) {
    toast(e && e.message ? e.message : String(e), 'error', 5000);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Theme application
// ---------------------------------------------------------------------------

const bgCache = new Map();

async function bgDataUrl(fileName) {
  if (!fileName) return null;
  if (bgCache.has(fileName)) return bgCache.get(fileName);
  try {
    const res = await bridge.getThemeBackground({ fileName });
    const url = res && res.ok && res.data ? res.data.dataUrl : null;
    bgCache.set(fileName, url || null);
    return url || null;
  } catch { return null; }
}

function effectiveMode() {
  const m = S.boot && S.boot.config ? S.boot.config.appearanceMode : 'system';
  if (m === 'light' || m === 'dark') return m;
  try {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  } catch { return 'dark'; }
}

const THEME_OVERRIDE_VARS = [
  '--bg', '--surface', '--surface-2', '--surface-3', '--text', '--text-2', '--accent', '--accent-ink',
  '--accent-soft', '--border', '--border-strong', '--ok-soft', '--warn-soft', '--err-soft',
  '--theme-bg-image', '--theme-bg-opacity',
];

let themeApplySeq = 0;

async function applyTheme() {
  const seq = ++themeApplySeq;
  const root = document.documentElement;
  const mode = effectiveMode();
  root.setAttribute('data-theme', mode);
  for (const v of THEME_OVERRIDE_VARS) root.style.removeProperty(v);
  root.classList.remove('has-bg');
  const t = S.boot && S.boot.config ? S.boot.config.customTheme : null;
  if (!t || !t.enabled) return;
  const p = (mode === 'light' ? t.light : t.dark) || {};
  const accent = toHex(p.accentHex);
  const bg = toHex(p.backgroundHex);
  const surface = toHex(p.surfaceHex);
  const text = toHex(p.textHex);
  const text2 = toHex(p.secondaryTextHex);
  const set = (k, v) => { if (v) root.style.setProperty(k, v); };
  if (bg) { set('--bg', bg); if (!surface) set('--surface', mixHex(bg, mode === 'dark' ? '#ffffff' : '#000000', 0.06)); }
  if (surface) {
    set('--surface', surface);
    set('--surface-2', mixHex(surface, text || (mode === 'dark' ? '#ffffff' : '#000000'), 0.07));
    set('--surface-3', mixHex(surface, text || (mode === 'dark' ? '#ffffff' : '#000000'), 0.15));
  }
  if (text) set('--text', text);
  if (text2) set('--text-2', text2);
  const baseText = text || (mode === 'dark' ? '#e6eaf2' : '#121826');
  set('--border', rgba(baseText, 0.11));
  set('--border-strong', rgba(baseText, 0.22));
  if (accent) {
    set('--accent', accent);
    set('--accent-ink', luminance(accent) > 0.55 ? '#08111f' : '#ffffff');
    set('--accent-soft', rgba(accent, 0.16));
  }
  const imgName = p.backgroundImage;
  if (imgName) {
    const url = await bgDataUrl(imgName);
    if (seq !== themeApplySeq) return;
    if (url && /^data:image\/[a-z0-9.+-]+;base64,/i.test(url)) {
      root.style.setProperty('--theme-bg-image', `url("${url}")`);
      root.style.setProperty('--theme-bg-opacity', String(typeof p.backgroundImageOpacity === 'number' ? p.backgroundImageOpacity : 1));
      root.classList.add('has-bg');
    }
  }
}

// ---------------------------------------------------------------------------
// Data loading (extra payloads)
// ---------------------------------------------------------------------------

async function loadRecent() {
  try {
    const data = await call('invocations', { limit: 8 });
    S.recent = data;
    for (const r of mergedInvocationsFrom(data)) S.invCache.set(r.id, r);
  } catch { /* ignore */ }
}

async function loadInvocations() {
  try {
    const data = await call('invocations', { limit: S.filters.invLimit });
    S.invocations = data;
    S.invCache = new Map();
    const all = mergedInvocations();
    for (const r of all) S.invCache.set(r.id, r);
  } catch (e) { toast(e.message || String(e), 'error'); }
}

function mergedInvocations() {
  const data = S.invocations || { records: [], live: [] };
  const out = [];
  const seen = new Set();
  for (const r of (data.live || [])) { if (r && !seen.has(r.id)) { seen.add(r.id); out.push(r); } }
  for (const r of (data.records || [])) { if (r && !seen.has(r.id)) { seen.add(r.id); out.push(r); } }
  return out;
}

async function loadRawList() {
  try {
    const data = await call('rawTrafficList');
    S.rawList = data.captures || [];
  } catch (e) { toast(e.message || String(e), 'error'); }
}

async function loadLogs() {
  try {
    const f = S.filters;
    const data = await call('logs', {
      level: f.logsLevel === 'all' ? undefined : f.logsLevel,
      category: f.logsCategory || undefined,
      limit: 2000,
    });
    S.logs = data.entries || [];
    for (const e of S.logs) if (e.category) S.logCategories.add(e.category);
  } catch (e) { toast(e.message || String(e), 'error'); }
}

async function loadStorage() {
  try {
    S.storage = await call('storageUsage');
  } catch { /* ignore */ }
}

async function loadQuota() {
  try {
    S.quota = await call('quota');
  } catch (e) { toast(e.message || String(e), 'error'); }
}

async function loadBgList() {
  try {
    const data = await call('listThemeBackgrounds');
    S.bgList = data.files || [];
  } catch { S.bgList = []; }
}

function cloneTheme(t) {
  const base = { enabled: false, light: {}, dark: {} };
  const src = t && typeof t === 'object' ? t : {};
  const prof = (p) => ({
    accentHex: p && p.accentHex != null ? p.accentHex : null,
    backgroundHex: p && p.backgroundHex != null ? p.backgroundHex : null,
    surfaceHex: p && p.surfaceHex != null ? p.surfaceHex : null,
    textHex: p && p.textHex != null ? p.textHex : null,
    secondaryTextHex: p && p.secondaryTextHex != null ? p.secondaryTextHex : null,
    backgroundImage: p && p.backgroundImage ? p.backgroundImage : '',
    backgroundImageOpacity: p && typeof p.backgroundImageOpacity === 'number' ? p.backgroundImageOpacity : 1,
  });
  return { enabled: !!src.enabled, light: prof(src.light), dark: prof(src.dark) };
}

// ---------------------------------------------------------------------------
// Rendering — chrome
// ---------------------------------------------------------------------------

function renderChrome() {
  if (!S.boot) return;
  const meta = VIEW_META[S.view] || VIEW_META.overview;
  $('view-title').textContent = meta.title;
  $('view-sub').textContent = meta.sub;
  const brandVersion = $('brand-version');
  if (brandVersion) brandVersion.textContent = 'v' + S.boot.version;
  const plat = $('side-platform');
  if (plat) plat.textContent = `${S.boot.platform === 'win32' ? 'Windows' : S.boot.platform === 'darwin' ? 'macOS' : 'Linux'} · ${S.boot.arch} · 数据存于本机`;
  const dir = $('side-data-dir');
  if (dir) { dir.textContent = S.boot.dataDir; dir.title = S.boot.dataDir; }

  document.querySelectorAll('.nav-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.view === S.view);
  });

  const acc = S.boot.accounts;
  const accBadge = $('nav-accounts-badge');
  if (accBadge) {
    const total = acc.accounts.length;
    accBadge.textContent = total ? String(acc.healthyCount || 0) + '/' + total : '';
    accBadge.classList.toggle('hot', (acc.healthyCount || 0) > 0);
  }
  const liveBadge = $('nav-live-badge');
  if (liveBadge) {
    const n = S.boot.state.activeRequestCount || 0;
    liveBadge.textContent = n > 0 ? String(n) : '';
    liveBadge.classList.toggle('hot', n > 0);
  }

  const st = S.boot.state;
  const statusPill = st.isRunning
    ? `<span class="pill ok"><span class="dot pulse"></span>运行中 · 端口 ${st.boundPort}</span>`
    : st.isStarting
      ? '<span class="pill warn"><span class="dot pulse"></span>正在启动…</span>'
      : '<span class="pill"><span class="dot"></span>已停止</span>';
  let btns = '';
  if (st.isRunning) {
    btns = `<button class="btn" data-action="svc-restart" ${S.busy ? 'disabled' : ''}>重启服务</button>
            <button class="btn danger" data-action="svc-stop" ${S.busy ? 'disabled' : ''}>停止服务</button>`;
  } else {
    btns = `<button class="btn primary" data-action="svc-start" ${S.busy || st.isStarting ? 'disabled' : ''}>启动服务</button>`;
    if (st.isStarting) btns += '<button class="btn" disabled>正在启动…</button>';
  }
  $('topbar-actions').innerHTML = statusPill + btns;
}

function renderAll() {
  if (!S.boot) return;
  renderChrome();
  renderView();
}

let lastScrollTop = 0;

function renderView() {
  const content = $('content');
  lastScrollTop = content ? content.scrollTop : 0;
  const view = $('view');
  if (!view) return;
  const fn = VIEWS[S.view];
  view.innerHTML = fn ? fn() : '';
  if (content) content.scrollTop = lastScrollTop;
  const after = AFTER_RENDER[S.view];
  if (after) { try { after(); } catch { /* ignore */ } }
}

// ---------------------------------------------------------------------------
// Views — overview
// ---------------------------------------------------------------------------

function baseUrls() {
  const st = S.boot.state;
  const port = st.boundPort || S.boot.config.port || 18080;
  const local = `http://127.0.0.1:${port}`;
  const openai = `${local}/v1`;
  const gemini = local;
  return { local, openai, gemini };
}

function tunnelHostnamesHtml(t) {
  if (t && t.hostnames && t.hostnames.length) return t.hostnames.map((h) => `<div class="mono">https://${esc(h)}/v1</div>`).join('');
  if (t && t.phase === 'connected') {
    return '<span class="muted">已连接 Cloudflare，但未获取到公网主机名：请在该隧道的 Public Hostname 中添加指向本机网关的域名/服务</span>';
  }
  return '<span class="muted">等待分配…</span>';
}

function statusBadgeForRecord(r) {
  if (!r) return pill('未知', '');
  if (r.status === 'active') return '<span class="pill accent"><span class="dot pulse"></span>进行中</span>';
  if (r.status === 'success') return pill('成功', 'ok');
  if (r.status === 'cancelled') return pill('已取消', 'warn');
  if (r.status === 'error') return pill(`失败${r.httpStatus ? ' ' + r.httpStatus : ''}`, 'err');
  return pill(String(r.status || '未知'), '');
}

function recordTokens(r) {
  if (!r) return '—';
  const input = (r.inputTokens || 0) + (r.toolInputTokens || 0);
  const out = r.outputTokens || 0;
  const thoughts = r.thoughtsTokens || 0;
  const total = r.totalTokens != null ? r.totalTokens : input + out + thoughts;
  if (!total && !input && !out) return '—';
  return `${fmtNum(total)}<span class="muted small"> (入${fmtNum(input)}/出${fmtNum(out)}${thoughts ? '/思' + fmtNum(thoughts) : ''})</span>`;
}

function renderTutorialEmphasis(segment) {
  return esc(segment).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}

function renderTutorialInline(raw) {
  const text = String(raw == null ? '' : raw);
  const re = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    out += renderTutorialEmphasis(text.slice(last, m.index));
    out += `<a class="tutorial-link" href="${esc(m[2])}" target="_blank" rel="noreferrer">${esc(m[1])}</a>`;
    last = re.lastIndex;
  }
  out += renderTutorialEmphasis(text.slice(last));
  return out;
}

function renderTutorialBlock(block) {
  if (!block || typeof block !== 'object') return '';
  if (block.type === 'p') return `<p class="tutorial-p">${renderTutorialInline(block.text)}</p>`;
  if (block.type === 'note') return `<div class="tutorial-note">${renderTutorialInline(block.text)}</div>`;
  if (block.type === 'code') return `<pre class="tutorial-code">${esc(block.text)}</pre>`;
  if (block.type === 'steps' || block.type === 'list') {
    const tag = block.type === 'steps' ? 'ol' : 'ul';
    const cls = block.type === 'steps' ? 'tutorial-steps' : 'tutorial-list';
    const items = Array.isArray(block.items) ? block.items : [];
    return `<${tag} class="${cls}">${items.map((item) => `<li>${renderTutorialInline(item)}</li>`).join('')}</${tag}>`;
  }
  return '';
}

function openTutorialModal() {
  const doc = window.GG_TUTORIAL || { intro: '', sections: [] };
  const sections = Array.isArray(doc.sections) ? doc.sections : [];
  const body = `<p class="tutorial-intro">${renderTutorialInline(doc.intro)}</p>` + sections.map((sec) => {
    const blocks = Array.isArray(sec.blocks) ? sec.blocks : [];
    return `<details class="fold tutorial-section">
      <summary><span class="tutorial-section-title">${esc(sec.title)}</span><span class="summary-meta">展开 / 收起</span></summary>
      <div class="fold-body tutorial-blocks">${blocks.map(renderTutorialBlock).join('')}</div>
    </details>`;
  }).join('');
  openModal({
    title: '教程',
    tutorial: true,
    body,
    foot: `<button class="btn" data-action="modal-close">关闭</button>`,
  });
}

function viewOverview() {
  const b = S.boot;
  const st = b.state;
  const acc = b.accounts;
  const urls = baseUrls();
  const cfg = b.config;
  const stats = b.stats;
  const localKey = cfg.localAPIKey || '';
  const showKey = !!S.reveal.localKey;
  const tunnel = b.tunnel || {};
  const keyShown = showKey ? localKey : localKey.replace(/./g, '•');
  let html = '';

  if (st.lastError) {
    html += `<div class="banner err"><div class="grow"><strong>本地服务启动失败：</strong>${esc(st.lastError)}</div></div>`;
  }
  if (acc.regionPauseMessage) {
    html += `<div class="banner warn"><div class="grow"><strong>上游调用已暂停：</strong>${esc(acc.regionPauseMessage)}</div>
      <button class="btn sm" data-action="resume-region">恢复调用</button></div>`;
  }

  // Service + key cards
  html += '<div class="grid cols-2">';
  html += `<div class="card">
    <div class="card-head"><h3 class="card-title">本地服务</h3><span class="spacer"></span>${st.isRunning ? pill('运行中', 'ok') : st.isStarting ? pill('启动中', 'warn') : pill('已停止', '')}</div>
    <div class="card-body">
      <dl class="kv">
        <dt>OpenAI Base URL</dt><dd><div class="copy-row"><input class="input mono sm" readonly value="${esc(urls.openai)}"><button class="btn sm" data-action="copy" data-copy="${esc(urls.openai)}">复制</button></div></dd>
        <dt>Gemini Base URL</dt><dd><div class="copy-row"><input class="input mono sm" readonly value="${esc(urls.gemini)}"><button class="btn sm" data-action="copy" data-copy="${esc(urls.gemini)}">复制</button></div></dd>
        <dt>监听地址</dt><dd>${st.isRunning ? (b.state.lanAddress ? `局域网 <span class="mono">${esc(b.state.lanAddress)}:${esc(st.boundPort)}</span>` : '仅本机 <span class="mono">127.0.0.1</span>（含 IPv6 ::1）') : '<span class="muted">未监听</span>'}</dd>
        <dt>兼容路由</dt><dd>${cfg.compatibleRoutes ? pill('已启用', 'ok') + ' <span class="muted small">/v1/responses、/v1beta/openai/chat/completions 等</span>' : pill('已关闭', '')}</dd>
        <dt>启动时间</dt><dd>${st.isRunning && st.startedAt ? esc(fmtTime(st.startedAt)) : '—'}</dd>
        <dt>模型目录</dt><dd>${st.isRunning ? `${st.modelCatalogCount} 个模型${st.usesDefaultCatalog ? '（默认目录，尚无账号可用模型）' : `（已发现 ${st.discoveredModelCount} 个可用）`}` : '—'}</dd>
        <dt>进行中请求</dt><dd>${st.activeRequestCount || 0}</dd>
      </dl>
    </div>
    <div class="card-foot">
      <button class="btn sm" data-action="goto" data-goto="catalog">查看模型目录</button>
      <button class="btn sm" data-action="goto" data-goto="settings">网络与端口设置</button>
    </div>
  </div>`;

  html += `<div class="card">
    <div class="card-head"><h3 class="card-title">访问密钥</h3><span class="spacer"></span>${pill('本地 API Key', 'accent')}</div>
    <div class="card-body" style="display:flex;flex-direction:column;gap:10px">
      <div class="field">
        <label for="local-key-input">本地 API Key（管理员密钥）</label>
        <div class="copy-row">
          <input id="local-key-input" class="input mono" type="${showKey ? 'text' : 'password'}" value="${esc(localKey)}" placeholder="留空 = 仅本机回环免密" autocomplete="off" spellcheck="false">
          <button class="btn" data-action="reveal" data-key="localKey">${showKey ? '隐藏' : '显示'}</button>
          <button class="btn" data-action="copy" data-copy="${esc(localKey)}">复制</button>
        </div>
      </div>
      <div class="btn-group">
        <button class="btn sm primary" data-action="local-key-save">保存密钥</button>
        <button class="btn sm" data-action="local-key-generate">生成新密钥</button>
      </div>
      <p class="hint">客户端通过 <span class="kbd">Authorization: Bearer &lt;密钥&gt;</span>、<span class="kbd">x-goog-api-key</span>、<span class="kbd">x-api-key</span> 或 <span class="kbd">?key=</span> 访问。分享 Key（<span class="mono">JiQi-…</span>）同样可作访问凭据，但只能使用被授权的模型 / 账号 / 等级。</p>
      <p class="hint">未开启局域网访问与 Cloudflare 隧道时可将本密钥留空：仅本机回环地址的请求会被视为管理员请求，无需密钥。开启局域网访问或隧道后密钥不能为空，留空保存会自动生成新密钥。</p>
    </div>
  </div>`;
  html += '</div>';

  // Tutorial entry
  html += `<div class="card tutorial-card" data-action="tutorial-open" role="button" tabindex="0" title="点击打开教程">
    <div class="card-head"><h3 class="card-title">教程</h3><span class="spacer"></span><span class="pill accent">新手必读</span></div>
    <div class="card-body"><p class="hint" style="margin:0">额度消耗规则、哪些报错不耗额度、如何分享子 Key、输入上下文上限、Cloudflare Tunnel 保姆级步骤、客户端接入与常见问题。点击本分区打开完整教程。</p></div>
    <div class="card-foot"><span class="muted small">点击打开完整教程</span><span class="spacer"></span><button class="btn sm primary" data-action="tutorial-open">打开教程</button></div>
  </div>`;

  // Stats
  html += `<div class="grid cols-4">
    <div class="card stat"><div class="stat-label">累计调用</div><div class="stat-value">${fmtNum(stats.totalInvocations)}</div><div class="stat-note">历史归档记录总数</div></div>
    <div class="card stat"><div class="stat-label">今日调用</div><div class="stat-value">${fmtNum(stats.todayInvocations)}</div><div class="stat-note">成功 ${fmtNum(stats.todaySuccess)} · 失败 ${fmtNum(stats.todayErrors)}</div></div>
    <div class="card stat"><div class="stat-label">原始报文</div><div class="stat-value">${fmtNum(stats.rawTrafficCount)}</div><div class="stat-note">${cfg.rawCaptureEnabled ? '已开启捕获' : '未开启捕获（在设置中开启）'}</div></div>
    <div class="card stat"><div class="stat-label">运行日志</div><div class="stat-value">${fmtNum(stats.logCount)}</div><div class="stat-note">条日志记录</div></div>
  </div>`;

  // Accounts + tunnel
  html += '<div class="grid cols-2">';
  const list = acc.accounts || [];
  html += `<div class="card">
    <div class="card-head"><h3 class="card-title">账号池</h3><span class="spacer"></span>
      <span class="pill ${acc.healthyCount > 0 ? 'ok' : ''}">健康 ${acc.healthyCount}/${list.length}</span>
      ${acc.primaryTier ? tierPill(acc.primaryTier) : ''}
    </div>
    <div class="card-body" style="display:flex;flex-direction:column;gap:8px">`;
  if (!list.length) {
    html += `<div class="empty"><strong>还没有账号</strong>添加 Google AI Studio 账号后才能向上游发起推理请求。<div style="margin-top:10px"><button class="btn primary sm" data-action="goto" data-goto="accounts">去添加账号</button></div></div>`;
  } else {
    for (const a of list.slice(0, 6)) {
      const status = !a.isEnabled ? pill('已停用', '') : !a.hasLogin ? pill('未登录', 'err') : a.verificationRequiredMessage ? pill('需要验证', 'warn') : a.cooldowns.length ? pill('冷却中', 'warn') : pill('可用', 'ok');
      html += `<div class="flex wrap" style="gap:8px">
        <span class="switch" title="启用/停用"><input type="checkbox" data-change="account-enabled" data-id="${esc(a.id)}" ${a.isEnabled ? 'checked' : ''}><span class="track"></span></span>
        <div class="grow" style="min-width:120px">
          <div style="font-weight:600">${esc(a.label)} <span class="muted small">${esc(a.email || a.maskedEmail || '')}</span></div>
          <div class="muted small">${esc(a.signerStatus || '')}</div>
        </div>
        ${tierPill(a.tier)} ${status}
      </div>`;
    }
    if (list.length > 6) html += `<div class="muted small">另有 ${list.length - 6} 个账号…</div>`;
  }
  html += `</div><div class="card-foot"><button class="btn sm" data-action="goto" data-goto="accounts">管理账号</button></div></div>`;

  const tRunning = tunnel.phase === 'connected';
  const tCls = tRunning ? 'ok' : (tunnel.phase === 'failed' ? 'err' : tunnel.phase === 'stopped' ? '' : 'warn');
  html += `<div class="card">
    <div class="card-head"><h3 class="card-title">Cloudflare 隧道</h3><span class="spacer"></span>${pill(tunnel.phaseLabel || tunnel.phase || '未启用', tCls)}</div>
    <div class="card-body">`;
  if (!cfg.cloudflareTunnelEnabled) {
    html += '<p class="hint">未启用公网隧道。开启后可通过 Cloudflare 快速隧道把本地网关暴露到公网（需要 cloudflared 与隧道 Token）。</p>';
  } else {
    html += '<dl class="kv">';
    html += `<dt>连接</dt><dd>${tunnel.activeConnections || 0} / ${tunnel.targetConnections || cfg.cloudflareTunnelConnections || 1}${tunnel.location ? ` · ${esc(tunnel.location)}` : ''}</dd>`;
    html += `<dt>公网地址</dt><dd>${tunnelHostnamesHtml(tunnel)}</dd>`;
    if (tunnel.error) html += `<dt>错误</dt><dd class="hint err">${esc(tunnel.error)}</dd>`;
    if (tunnel.lastMessage) html += `<dt>最近消息</dt><dd class="muted small">${esc(tunnel.lastMessage)}</dd>`;
    html += '</dl>';
  }
  html += `</div><div class="card-foot">
      ${cfg.cloudflareTunnelEnabled ? `<button class="btn sm" data-action="tunnel-reconnect" ${S.busy ? 'disabled' : ''}>重新连接</button>` : ''}
      <button class="btn sm" data-action="goto" data-goto="settings">隧道设置</button>
    </div></div>`;
  html += '</div>';

  // Recent invocations
  const recent = S.recent ? mergedInvocationsFrom(S.recent) : [];
  html += `<div class="card">
    <div class="card-head"><h3 class="card-title">最近调用</h3><span class="spacer"></span><button class="btn sm ghost" data-action="goto" data-goto="invocations">查看全部</button></div>`;
  if (!recent.length) {
    html += '<div class="empty">暂无调用记录。启动服务后向 Base URL 发起请求即可在此看到追踪信息。</div>';
  } else {
    html += `<div class="table-wrap"><table class="data compact"><thead><tr><th>时间</th><th>状态</th><th>模型</th><th>账号</th><th>模式</th><th class="num">Tokens</th><th class="num">耗时</th></tr></thead><tbody>`;
    for (const r of recent) {
      html += `<tr class="clickable" data-action="inv-open" data-id="${esc(r.id)}">
        <td class="nowrap">${esc(fmtTime(r.startedAt))}</td>
        <td>${statusBadgeForRecord(r)}</td>
        <td>${esc(r.model || '—')}${r.upstreamModel ? `<div class="muted small mono">${esc(r.upstreamModel)}${r.thinkingLevel ? ' · ' + esc(r.thinkingLevel) : ''}</div>` : ''}</td>
        <td>${esc(r.accountLabel || '—')}</td>
        <td>${esc(r.delivery || '—')}</td>
        <td class="num">${recordTokens(r)}</td>
        <td class="num nowrap">${esc(fmtDur(r.durationMs))}</td>
      </tr>`;
    }
    html += '</tbody></table></div>';
  }
  html += '</div>';

  return html;
}

function mergedInvocationsFrom(data) {
  if (!data) return [];
  const out = []; const seen = new Set();
  for (const r of (data.live || [])) { if (r && !seen.has(r.id)) { seen.add(r.id); out.push(r); } }
  for (const r of (data.records || [])) { if (r && !seen.has(r.id)) { seen.add(r.id); out.push(r); } }
  return out;
}

// ---------------------------------------------------------------------------
// Views — accounts
// ---------------------------------------------------------------------------

function accountStatePill(a) {
  if (!a.isEnabled) return pill('已停用', '');
  if (!a.hasLogin) return pill('需要登录', 'err');
  if (a.verificationRequiredMessage) return pill('需要验证', 'warn');
  if (a.loginRequired) return pill('需要重新登录', 'err');
  if (a.cooldowns.length) return pill('冷却中', 'warn');
  return pill('可用', 'ok');
}

function viewAccounts() {
  const acc = S.boot.accounts;
  const list = acc.accounts || [];
  let html = '';
  if (acc.regionPauseMessage) {
    html += `<div class="banner warn"><div class="grow"><strong>上游调用已暂停：</strong>${esc(acc.regionPauseMessage)}</div>
      <button class="btn sm" data-action="resume-region">恢复调用</button></div>`;
  }
  html += `<div class="card"><div class="card-head">
    <h3 class="card-title">账号池</h3>
    <span class="pill ${acc.healthyCount > 0 ? 'ok' : ''}">健康 ${acc.healthyCount} / ${list.length}</span>
    <span class="spacer"></span>
    <div class="btn-group">
      <button class="btn sm primary" data-action="account-login-add">网页登录添加</button>
      <button class="btn sm" data-action="account-add-cookies">粘贴 Cookie 添加</button>
      <button class="btn sm" data-action="account-add-empty">新建空账号</button>
      <button class="btn sm" data-action="clear-all-cooldowns">全部清除冷却</button>
      <button class="btn sm ghost" data-action="refresh-view">刷新</button>
    </div>
  </div>
  <div class="card-body"><p class="hint" style="margin:0">账号顺序即调度顺序（fill-first 按顺序，round-robin 轮询）。可先新建空账号再导入 Cookie，或通过「网页登录」完成 Google 登录自动抓取 Cookie。Cookie 包含 <span class="kbd">SAPISID</span> 即视为已登录。</p></div></div>`;

  if (!list.length) {
    html += `<div class="card"><div class="empty"><strong>还没有账号</strong>点击「网页登录添加」打开 Google 登录窗口，或「粘贴 Cookie 添加」导入已有的 Cookie。</div></div>`;
    return html;
  }

  html += '<div class="grid cols-2">';
  list.forEach((a, idx) => {
    const cooldowns = a.cooldowns || [];
    const revealKey = !!S.reveal['acct:' + a.id];
    const apiKey = a.apiKey || '';
    const apiKeyShown = apiKey ? (revealKey ? apiKey : apiKey.slice(0, 4) + '…' + apiKey.slice(-4)) : '—';
    html += `<div class="card account-card" data-drag-id="${esc(a.id)}">
      <div class="account-head">
        ${list.length > 1 ? `<span class="drag-handle" draggable="true" title="拖拽调整顺位">⠿</span>` : ''}
        <span class="switch" title="启用 / 停用"><input type="checkbox" data-change="account-enabled" data-id="${esc(a.id)}" ${a.isEnabled ? 'checked' : ''}><span class="track"></span></span>
        <span class="account-name">${esc(a.label)}</span>
        ${tierPill(a.tier)}
        ${accountStatePill(a)}
        ${a.signerReady ? pill('签名就绪', 'accent') : ''}
        <span class="spacer" style="flex:1"></span>
        <span class="muted small">#${idx + 1}</span>
      </div>
      <div class="account-meta">
        <span>邮箱 <b>${esc(a.email || a.maskedEmail || '—')}</b></span>
        <span>authuser <b>${esc(a.authUserIndex)}</b></span>
        <span>Cookies <b>${fmtNum(a.cookieCount)}</b></span>
        <span>API Key <b class="mono">${esc(apiKeyShown)}</b></span>
        <span>更新 <b>${esc(fmtTime(a.updatedAt))}</b></span>
        <span>最近使用 <b>${esc(fmtRel(a.lastUsedAt))}</b></span>
        <span>成功/失败 <b>${fmtNum(a.successCount)} / ${fmtNum(a.failureCount)}</b></span>
      </div>
      <div class="muted small">签名状态：${esc(a.signerStatus || '—')}</div>`;
    if (a.verificationRequiredMessage) {
      html += `<div class="banner warn"><div class="grow">需要验证：${esc(a.verificationRequiredMessage)}</div></div>`;
    }
    if (a.loginRequired) {
      html += '<div class="banner err"><div class="grow">该账号需要重新登录 Google，请点击「重新登录」。</div></div>';
    }
    if (cooldowns.length) {
      html += `<div class="chips">${cooldowns.map((c) => `<span class="chip" title="${esc(c.reason || '')}">冷却 ${esc(c.scope)} · 剩余 ${esc(fmtDur(Math.max(0, c.until - Date.now())))}</span>`).join('')}</div>`;
    }
    html += `<div class="account-actions">
      <button class="btn sm primary" data-action="account-relogin" data-id="${esc(a.id)}">重新登录</button>
      <button class="btn sm" data-action="account-cookies" data-id="${esc(a.id)}">更新 Cookie</button>
      <button class="btn sm" data-action="account-edit" data-id="${esc(a.id)}">编辑</button>
      <button class="btn sm" data-action="account-tier" data-id="${esc(a.id)}">检测等级</button>
      ${apiKey ? `<button class="btn sm" data-action="reveal" data-key="acct:${esc(a.id)}">${revealKey ? '隐藏 Key' : '显示 Key'}</button>` : ''}
      ${cooldowns.length ? `<button class="btn sm" data-action="account-clearcool" data-id="${esc(a.id)}">清除冷却</button>` : ''}
      ${a.verificationRequiredMessage || a.loginRequired ? `<button class="btn sm" data-action="account-clearverify" data-id="${esc(a.id)}">清除验证标记</button>` : ''}
      ${idx > 0 ? `<button class="btn sm" data-action="account-top" data-id="${esc(a.id)}">置顶</button>
      <button class="btn sm" data-action="account-move" data-id="${esc(a.id)}" data-dir="-1">上移</button>` : ''}
      ${idx < list.length - 1 ? `<button class="btn sm" data-action="account-move" data-id="${esc(a.id)}" data-dir="1">下移</button>` : ''}
      <button class="btn sm danger" data-action="account-delete" data-id="${esc(a.id)}">删除</button>
    </div>
  </div>`;
  });
  html += '</div>';
  return html;
}

function openAccountAddModal() {
  openModal({
    title: '新建空账号',
    body: `<div class="form-grid">
      <div class="field span-2"><label for="m-acc-label">账号名称</label><input id="m-acc-label" class="input" placeholder="例如：主账号 / 备用账号" maxlength="80"></div>
    </div><p class="hint">空账号创建后可再通过「更新 Cookie」导入登录凭据。</p>`,
    foot: `<button class="btn" data-action="modal-close">取消</button><button class="btn primary" data-action="modal-account-add-empty">创建</button>`,
  });
}

function openAccountCookiesModal(id) {
  const acc = id ? findAccount(id) : null;
  openModal({
    title: acc ? `更新 Cookie · ${acc.label}` : '粘贴 Cookie 添加账号',
    wide: true,
    body: `<div class="form-grid">
      <div class="field"><label for="m-acc-label">账号名称${acc ? '（不可修改）' : ''}</label><input id="m-acc-label" class="input" value="${esc(acc ? acc.label : '')}" ${acc ? 'disabled' : ''} placeholder="留空则尝试从邮箱自动命名"></div>
      <div class="field"><label for="m-acc-authuser">authuser 索引</label><input id="m-acc-authuser" class="input mono" value="${esc(acc ? acc.authUserIndex : '0')}" placeholder="0"></div>
      <div class="field span-2"><label for="m-acc-cookies">Cookie 内容</label>
        <textarea id="m-acc-cookies" class="input" rows="9" placeholder="支持：&#10;1) JSON 数组 [{\\&quot;name\\&quot;:\\&quot;SAPISID\\&quot;,\\&quot;value\\&quot;:\\&quot;...\\&quot;,\\&quot;domain\\&quot;:\\&quot;.google.com\\&quot;}]&#10;2) Cookie 请求头：SAPISID=...; HSID=...; SSID=...&#10;3) 浏览器的 Cookie JSON 导出（含 email 字段时会自动命名）"></textarea>
      </div>
    </div>
    <p class="hint">至少需要包含 <span class="kbd">SAPISID</span>（或 <span class="kbd">__Secure-1PAPISID</span> / <span class="kbd">__Secure-3PAPISID</span>）才会被视为已登录。导入后请点击「检测等级」或直接发起请求验证。</p>`,
    foot: `<button class="btn" data-action="modal-close">取消</button><button class="btn primary" data-action="${acc ? 'modal-account-import' : 'modal-account-add-cookies'}" data-id="${esc(id || '')}">${acc ? '导入并合并' : '添加账号'}</button>`,
  });
}

function openAccountEditModal(id) {
  const acc = findAccount(id);
  if (!acc) return;
  openModal({
    title: `编辑账号 · ${acc.label}`,
    body: `<div class="form-grid">
      <div class="field span-2"><label for="m-acc-label">账号名称</label><input id="m-acc-label" class="input" value="${esc(acc.label)}" maxlength="80"></div>
      <div class="field"><label for="m-acc-authuser">authuser 索引</label><input id="m-acc-authuser" class="input mono" value="${esc(acc.authUserIndex)}"></div>
      <div class="field"><label>当前等级</label><input class="input" disabled value="${esc(tierText(acc.tier))}"></div>
    </div>
    <p class="hint">authuser 索引对应 Google 多账号登录时的 /u/N 序号，通常为 0。</p>`,
    foot: `<button class="btn" data-action="modal-close">取消</button><button class="btn primary" data-action="modal-account-edit-save" data-id="${esc(id)}">保存</button>`,
  });
}

// ---------------------------------------------------------------------------
// Views — catalog & aliases
// ---------------------------------------------------------------------------

function viewCatalog() {
  const cat = S.boot.catalog || { items: [], usesDefaults: false, running: false };
  const q = (S.filters.catalogQuery || '').trim().toLowerCase();
  const items = (cat.items || []).filter((it) => {
    if (!q) return true;
    return [it.upstreamModel, it.displayModel, it.publicID, it.alias, it.model && it.model.description].filter(Boolean).some((s) => String(s).toLowerCase().includes(q));
  });
  const aliases = S.boot.config.modelAliases || {};
  let html = '';

  html += `<div class="card">
    <div class="card-head">
      <h3 class="card-title">模型目录</h3>
      ${cat.running ? (cat.usesDefaults ? pill('默认目录', 'warn') : pill('已发现可用模型', 'ok')) : pill('服务未运行', '')}
      <span class="spacer"></span>
      <input id="catalog-filter" class="input sm" style="width:220px" placeholder="搜索模型 / 别名 / 描述" value="${esc(S.filters.catalogQuery)}" data-catalog-filter="1">
    </div>
    <div class="table-wrap"><table class="data compact">
      <thead><tr><th>模型</th><th>别名</th><th>等级要求</th><th class="num">可用账号</th><th>思考等级</th><th class="num">输入 / 输出上限</th><th>来源</th><th></th></tr></thead>
      <tbody>`;
  if (!items.length) {
    html += `<tr><td colspan="8"><div class="empty">没有匹配的模型。</div></td></tr>`;
  }
  for (const it of items) {
    const levels = (it.levels || it.model.thinkingLevels || []);
    const reqTier = it.requiredTier;
    const minTier = it.minimumTier;
    const paidOnly = !!(it.requiresPaidPlan || (it.model && it.model.requiresPaidPlan));
    let tierCell = '';
    if (reqTier) {
      const label = paidOnly ? `需付费 ${tierText(reqTier)}` : `需 ${tierText(reqTier)}`;
      tierCell = `<span class="pill warn">${esc(label)} 账号${paidOnly ? '（试用不可用）' : ''}</span>`;
    } else if (minTier) {
      const label = paidOnly ? `需付费 ${tierText(minTier)}` : `最低 ${tierText(minTier)}`;
      tierCell = `<span class="muted small">${esc(label)}（已有可用账号）</span>`;
    } else tierCell = '<span class="pill ok">全部账号可用</span>';
    html += `<tr>
      <td><div style="font-weight:600">${esc(it.displayModel)}</div><div class="muted small mono">${esc(it.publicID)} · ${esc(it.upstreamModel)}</div>${it.model.description ? `<div class="muted small" style="max-width:380px">${esc(String(it.model.description).slice(0, 140))}</div>` : ''}</td>
      <td>${it.alias ? `<span class="tag">${esc(it.alias)}</span>` : '<span class="muted">—</span>'}</td>
      <td>${tierCell}</td>
      <td class="num">${it.accountCount || 0}</td>
      <td>${levels.length ? `<div class="chips">${levels.map((l) => `<span class="chip">${esc(l)}</span>`).join('')}</div>` : '<span class="muted">—</span>'}</td>
      <td class="num nowrap">${it.model.inputTokenLimit ? fmtNum(it.model.inputTokenLimit) : '—'} / ${(it.model.continuedOutputTokenLimit || it.model.outputTokenLimit) ? fmtNum(it.model.continuedOutputTokenLimit || it.model.outputTokenLimit) : '—'}</td>
      <td>${it.discovered ? pill('实时发现', 'ok') : pill('内置默认', '')}</td>
      <td class="nowrap"><button class="btn xs" data-action="copy" data-copy="${esc(it.alias || it.publicID)}" title="复制客户端使用的模型 ID">复制 ID</button></td>
    </tr>`;
  }
  html += `</tbody></table></div>
    <div class="card-foot"><span class="hint">模型目录在服务启动后根据账号等级自动发现；带「需 Pro / 需 Ultra 账号」的模型对应等级或更高可用，带「需付费 Pro / 需付费 Ultra（试用不可用）」的模型仅正式付费订阅账号可用，ProTrial / UltraTrial 试用账号不可用。修改目录需重启服务。</span></div>
  </div>`;

  html += `<div class="card">
    <div class="card-head"><h3 class="card-title">模型别名</h3><span class="spacer"></span><span class="hint">别名可用于请求中的 model 字段（含 OpenAI / Gemini 接口），指向规范模型</span></div>
    <div class="table-wrap"><table class="data compact">
      <thead><tr><th>规范模型</th><th>当前别名</th><th>设置别名</th><th></th></tr></thead>
      <tbody>`;
  const allItems = cat.items || [];
  if (!allItems.length) html += '<tr><td colspan="4"><div class="empty">暂无模型。</div></td></tr>';
  for (const it of allItems) {
    const cur = aliases[it.upstreamModel] || '';
    html += `<tr>
      <td><span style="font-weight:600">${esc(it.displayModel)}</span> <span class="muted small mono">${esc(it.upstreamModel)}</span></td>
      <td>${cur ? `<span class="tag">${esc(cur)}</span>` : '<span class="muted">默认</span>'}</td>
      <td><input class="input sm mono" data-alias-input="${esc(it.upstreamModel)}" value="${esc(cur)}" placeholder="留空 = 使用默认名称" style="min-width:200px"></td>
      <td class="nowrap"><div class="btn-group">
        <button class="btn sm primary" data-action="alias-save" data-model="${esc(it.upstreamModel)}">保存</button>
        <button class="btn sm" data-action="alias-clear" data-model="${esc(it.upstreamModel)}" ${cur ? '' : 'disabled'}>清除</button>
      </div></td>
    </tr>`;
  }
  html += `</tbody></table></div>
    <div class="card-foot"><span class="hint">别名不能与现有模型 ID / 其他别名 / 保留前缀（pg-、gemini- 等内置名）冲突；不合法时保存会提示原因。</span></div>
  </div>`;
  return html;
}

// ---------------------------------------------------------------------------
// Views — shared keys
// ---------------------------------------------------------------------------

function keyStatusPill(k) {
  const map = { active: 'ok', disabled: '', expired: 'warn', exhausted: 'err' };
  return `<span class="pill ${map[k.status] || ''}">${esc(k.statusLabel || k.status)}</span>`;
}

function viewKeys() {
  const keys = S.boot.sharedKeys || [];
  const accounts = S.boot.accounts.accounts || [];
  const accName = (id) => { const a = accounts.find((x) => x.id === id); return a ? a.label : id; };
  let html = `<div class="card"><div class="card-head">
    <h3 class="card-title">分享 Key</h3><span class="pill ${keys.length ? 'accent' : ''}">${keys.length} 个</span>
    <span class="spacer"></span>
    <button class="btn primary sm" data-action="key-new">新建分享 Key</button>
    <button class="btn sm ghost" data-action="refresh-view">刷新</button>
  </div>
  <div class="card-body"><p class="hint" style="margin:0">分享 Key 发给他人后可作为 API Key 调用本地网关。每发起一次调用扣 1 次（成功、失败或取消都计入，本地校验拦下的不扣）。可按次数、每分钟速率、有效期、可用模型、可用账号、账号等级、输入上下文上限进行限制，并可关闭原始报文保存；编辑页还可开启「每天定时自动刷新」——到点清零已使用次数，可选同时换成全新 Key。停用 / 过期 / 用完次数的 Key 会被拒绝。</p></div></div>`;

  if (!keys.length) {
    html += '<div class="card"><div class="empty"><strong>还没有分享 Key</strong>点击「新建分享 Key」生成一个可分发给他人的访问密钥。</div></div>';
    return html;
  }
  html += '<div class="grid cols-2">';
  for (const k of keys) {
    const pct = k.maxRequests ? Math.min(100, Math.round((k.usedRequests || 0) / k.maxRequests * 100)) : null;
    const progCls = pct == null ? '' : pct >= 90 ? 'err' : pct >= 70 ? 'warn' : '';
    html += `<div class="card key-card">
      <div class="account-head">
        <span class="switch" title="启用 / 停用"><input type="checkbox" data-change="key-enabled" data-id="${esc(k.id)}" ${k.enabled ? 'checked' : ''}><span class="track"></span></span>
        <span class="account-name">${esc(k.label)}</span>
        ${keyStatusPill(k)}
        <span class="spacer" style="flex:1"></span>
        <span class="muted small">创建于 ${esc(fmtTime(k.createdAt))}</span>
      </div>
      <div class="key-code">${esc(k.code)}</div>
      <div class="flex wrap" style="gap:6px">
        <button class="btn sm" data-action="copy" data-copy="${esc(k.code)}">复制 Key</button>
        <button class="btn sm" data-action="key-edit" data-id="${esc(k.id)}">编辑</button>
        <button class="btn sm" data-action="key-reset" data-id="${esc(k.id)}">重置次数</button>
        <button class="btn sm" data-action="key-regen" data-id="${esc(k.id)}">重新生成</button>
        <button class="btn sm danger" data-action="key-delete" data-id="${esc(k.id)}">删除</button>
      </div>
      <div class="account-meta">
        <span>已用 <b>${fmtNum(k.usedRequests)}</b> / ${k.maxRequests ? fmtNum(k.maxRequests) : '不限'}</span>
        <span>速率 <b>${k.requestsPerMinute ? fmtNum(k.requestsPerMinute) + ' 次/分钟' : '不限'}</b></span>
        <span>上下文上限 <b>${k.maxInputTokens ? fmtNum(k.maxInputTokens) + ' tokens' : '不限'}</b></span>
        <span>定时刷新 <b>${k.dailyRefreshEnabled ? `每天 ${esc(minuteToTimeValue(k.dailyRefreshMinuteOfDay != null ? k.dailyRefreshMinuteOfDay : 960))}（${k.dailyRefreshRotateKey ? '换成新 Key' : '仅清零'}）` : '关闭'}</b></span>
        <span>有效期 <b>${k.expiresAt ? esc(fmtTime(k.expiresAt)) + (k.expiresAt > Date.now() ? `（剩 ${esc(fmtDur(k.expiresAt - Date.now()))}）` : '（已过期）') : '永不过期'}</b></span>
        <span>保存报文 <b>${k.saveCaptures ? '是' : '否'}</b></span>
        <span>最近使用 <b>${esc(fmtRel(k.lastUsedAt))}</b></span>
      </div>
      ${pct != null ? `<div class="progress ${progCls}"><span style="width:${pct}%"></span></div>` : ''}
      <div class="chips">
        ${k.allowedModels && k.allowedModels.length ? k.allowedModels.map((m) => `<span class="chip solid">模型 ${esc(m)}</span>`).join('') : '<span class="chip">全部模型</span>'}
        ${k.allowedTiers && k.allowedTiers.length ? k.allowedTiers.map((t) => `<span class="chip solid">等级 ${esc(tierText(t))}</span>`).join('') : '<span class="chip">全部等级</span>'}
        ${k.allowedAccounts && k.allowedAccounts.length ? k.allowedAccounts.map((id) => `<span class="chip solid">账号 ${esc(accName(id))}</span>`).join('') : '<span class="chip">全部账号</span>'}
        ${k.maxInputTokens ? `<span class="chip solid">上下文 ≤ ${fmtNum(k.maxInputTokens)} tokens</span>` : ''}
      </div>
    </div>`;
  }
  html += '</div>';
  return html;
}

function toLocalDatetimeValue(ts) {
  if (ts == null) return '';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function minuteToTimeValue(rawMinute) {
  const minute = Math.min(1439, Math.max(0, Math.trunc(Number(rawMinute) || 0)));
  return `${pad2(Math.floor(minute / 60))}:${pad2(minute % 60)}`;
}

function openKeyModal(existing) {
  const k = existing || null;
  const accounts = S.boot.accounts.accounts || [];
  const models = (S.boot.catalog && S.boot.catalog.items) || [];
  const selTiers = new Set(k && k.allowedTiers ? k.allowedTiers : []);
  const selModels = new Set(k && k.allowedModels ? k.allowedModels : []);
  const selAccounts = new Set(k && k.allowedAccounts ? k.allowedAccounts : []);
  const dailyOn = !!(k && k.dailyRefreshEnabled);
  const dailyTime = minuteToTimeValue(k && k.dailyRefreshMinuteOfDay != null ? k.dailyRefreshMinuteOfDay : 960);
  const dailyRotate = !!(k && k.dailyRefreshRotateKey);
  const body = `
    <div class="form-grid">
      <div class="field span-2"><label for="m-key-label">名称</label><input id="m-key-label" class="input" value="${esc(k ? k.label : '')}" placeholder="例如：给朋友的 Key" maxlength="80"></div>
      <div class="field"><label for="m-key-max">次数上限</label><input id="m-key-max" class="input" type="number" min="1" step="1" placeholder="留空 = 不限次数" value="${k && k.maxRequests ? esc(k.maxRequests) : ''}"></div>
      <div class="field"><label for="m-key-rpm">每分钟请求上限</label><input id="m-key-rpm" class="input" type="number" min="1" step="1" placeholder="留空 = 不限速" value="${k && k.requestsPerMinute ? esc(k.requestsPerMinute) : ''}"></div>
      <div class="field"><label for="m-key-input-tokens">输入上下文上限</label><input id="m-key-input-tokens" class="input" type="number" min="1" step="1" placeholder="留空 = 不限" value="${k && k.maxInputTokens ? esc(k.maxInputTokens) : ''}"><span class="hint">按估算 tokens 计（中文约 1 字 = 1 token，英文约 4 字符 = 1 token，图片/文件每份约 258 tokens）。超过时本地直接拒绝，不请求上游、不扣次数。</span></div>
      <div class="field"><label for="m-key-expires">过期时间（本地时间）</label><input id="m-key-expires" class="input" type="datetime-local" value="${esc(toLocalDatetimeValue(k && k.expiresAt))}"></div>
      <div class="field"><label>快捷有效期</label><div class="btn-group">
        <button class="btn sm" type="button" data-action="key-expiry-quick" data-min="60">1 小时</button>
        <button class="btn sm" type="button" data-action="key-expiry-quick" data-min="1440">1 天</button>
        <button class="btn sm" type="button" data-action="key-expiry-quick" data-min="10080">7 天</button>
        <button class="btn sm" type="button" data-action="key-expiry-quick" data-min="43200">30 天</button>
        <button class="btn sm" type="button" data-action="key-expiry-quick" data-min="0">永不过期</button>
      </div></div>
      <div class="field span-2"><label class="check"><input id="m-key-daily-refresh" type="checkbox" data-change="key-daily-toggle" ${dailyOn ? 'checked' : ''}><span class="check-text"><span class="check-title">每天定时自动刷新</span><span class="check-desc">每天到点自动把已使用次数清零；可选是否同时换成全新 Key。已过期或已停用的 Key 不会刷新；到点时若应用未运行，下次打开会补执行一次。</span></span></label></div>
      <div class="field" id="m-key-daily-time-field" style="${dailyOn ? '' : 'display:none'}"><label for="m-key-daily-time">每天刷新时间（本地时间）</label><input id="m-key-daily-time" class="input" type="time" value="${esc(dailyTime)}"></div>
      <div class="field" id="m-key-daily-mode-field" style="${dailyOn ? '' : 'display:none'}"><label for="m-key-daily-mode">到点后</label><select id="m-key-daily-mode" class="input"><option value="keep" ${!dailyRotate ? 'selected' : ''}>继续用当前 Key（仅清零次数）</option><option value="rotate" ${dailyRotate ? 'selected' : ''}>换成全新 Key（旧 Key 立即失效）</option></select><span class="hint">继续用当前 Key：只清零已使用次数，客户端无需改配置；换成全新 Key：清零并生成一条新的 JiQi- Key，旧 Key 立即失效，需回本页复制新 Key 并更新客户端。</span></div>
      <div class="field span-2"><label>允许的账号等级（不选 = 全部等级）</label>
        <div class="chips">${['free', 'proTrial', 'pro', 'ultraTrial', 'ultra'].map((t) => `<label class="check" style="margin-right:12px"><input type="checkbox" data-key-tier="${t}" ${selTiers.has(t) ? 'checked' : ''}><span class="check-title">${esc(tierText(t))}</span></label>`).join('')}</div>
        <span class="hint">按额度桶匹配：勾选 Pro 时 ProTrial 账号也可用，勾选 Ultra 时 UltraTrial 账号也可用。</span>
      </div>
      <div class="field"><label>允许的模型（不选 = 全部模型）</label>
        <div class="input" style="max-height:190px;overflow:auto;display:flex;flex-direction:column;gap:5px">${models.map((it) => `<label class="check"><input type="checkbox" data-key-model="${esc(it.upstreamModel)}" ${selModels.has(it.upstreamModel) ? 'checked' : ''}><span class="check-text"><span class="check-title">${esc(it.displayModel)}</span></span></label>`).join('') || '<span class="muted small">暂无模型</span>'}</div>
      </div>
      <div class="field"><label>允许的账号（不选 = 全部账号）</label>
        <div class="input" style="max-height:190px;overflow:auto;display:flex;flex-direction:column;gap:5px">${accounts.map((a) => `<label class="check"><input type="checkbox" data-key-account="${esc(a.id)}" ${selAccounts.has(a.id) ? 'checked' : ''}><span class="check-text"><span class="check-title">${esc(a.label)}</span><span class="check-desc">${esc(a.email || a.maskedEmail || '')} · ${esc(tierText(a.tier))}</span></span></label>`).join('') || '<span class="muted small">暂无账号</span>'}</div>
      </div>
      <div class="field span-2"><label class="check"><input id="m-key-enabled" type="checkbox" ${!k || k.enabled ? 'checked' : ''}><span class="check-text"><span class="check-title">启用此 Key</span></span></label></div>
      <div class="field span-2"><label class="check"><input id="m-key-savecaptures" type="checkbox" ${!k || k.saveCaptures ? 'checked' : ''}><span class="check-text"><span class="check-title">允许该 Key 保存原始报文</span><span class="check-desc">关闭后使用此 Key 的请求不会写入「原始报文」归档（即使全局已开启原始报文捕获）。</span></span></label></div>
    </div>
    <p class="hint">${k ? '保存后立即生效；若开启「每天定时自动刷新 → 换成全新 Key」，到点刷新时旧 Key 会失效。' : '创建后会自动生成形如 JiQi- 开头的 32 位随机 Key。'}</p>`;
  openModal({
    title: k ? `编辑分享 Key · ${k.label}` : '新建分享 Key',
    wide: true,
    body,
    foot: `<button class="btn" data-action="modal-close">取消</button><button class="btn primary" data-action="modal-key-save" data-id="${esc(k ? k.id : '')}">${k ? '保存' : '创建'}</button>`,
  });
}

function collectKeyDraft() {
  const val = (id) => { const el = $(id); return el ? el.value.trim() : ''; };
  const numOrNull = (s) => { if (s === '') return null; const n = Number(s); return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null; };
  const expRaw = val('m-key-expires');
  let expiresAt = null;
  if (expRaw) {
    const t = new Date(expRaw).getTime();
    if (Number.isFinite(t)) expiresAt = t;
  }
  const checked = (attr) => Array.from(document.querySelectorAll(`[${attr}]`)).filter((el) => el.checked).map((el) => el.getAttribute(attr));
  const dailyTimeRaw = val('m-key-daily-time');
  let dailyMinute = 16 * 60;
  if (/^\d{1,2}:\d{2}$/.test(dailyTimeRaw)) {
    const [hh, mm] = dailyTimeRaw.split(':').map((n) => Number(n));
    if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) dailyMinute = hh * 60 + mm;
  }
  return {
    label: val('m-key-label') || '分享 Key',
    enabled: $('m-key-enabled') ? $('m-key-enabled').checked : true,
    maxRequests: numOrNull(val('m-key-max')),
    requestsPerMinute: numOrNull(val('m-key-rpm')),
    maxInputTokens: numOrNull(val('m-key-input-tokens')),
    expiresAt,
    dailyRefreshEnabled: $('m-key-daily-refresh') ? $('m-key-daily-refresh').checked : false,
    dailyRefreshMinuteOfDay: dailyMinute,
    dailyRefreshRotateKey: val('m-key-daily-mode') === 'rotate',
    allowedTiers: checked('data-key-tier'),
    allowedModels: checked('data-key-model'),
    allowedAccounts: checked('data-key-account'),
    saveCaptures: $('m-key-savecaptures') ? $('m-key-savecaptures').checked : true,
  };
}

// ---------------------------------------------------------------------------
// Views — invocations
// ---------------------------------------------------------------------------

function keyGroupMeta(keyName) {
  const keys = S.boot.sharedKeys || [];
  if (keyName === '管理员') return { key: null, deleted: false, saveCaptures: true };
  const k = keys.find((x) => x.label === keyName);
  if (!k) return { key: null, deleted: true, saveCaptures: false };
  return { key: k, deleted: false, saveCaptures: k.saveCaptures !== false };
}

function groupByCaller(list) {
  const groups = new Map();
  for (const r of list) {
    const name = r.keyName || '管理员';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(r);
  }
  return Array.from(groups.entries());
}

function callerSummaryMeta(keyName, count) {
  const meta = keyGroupMeta(keyName);
  let extra = '';
  if (meta.deleted) extra = ' ' + pill('Key 已删除', 'warn');
  else if (keyName !== '管理员' && !meta.saveCaptures) extra = ' ' + pill('保存报文已关闭', '');
  return `${count} 条${extra}`;
}

function viewInvocations() {
  const f = S.filters;
  const st = S.boot.state;
  const all = mergedInvocations();
  const q = (f.invQuery || '').trim().toLowerCase();
  const list = q
    ? all.filter((r) => [r.id, r.keyName, r.model, r.upstreamModel, r.accountLabel, r.errorMessage, r.errorStatus, r.protocolKind, r.path, r.delivery]
      .filter(Boolean).some((x) => String(x).toLowerCase().includes(q)))
    : all;
  let html = `<div class="card">
    <div class="card-head">
      <h3 class="card-title">调用记录</h3>
      ${st.activeRequestCount ? `<span class="pill accent"><span class="dot pulse"></span>进行中 ${st.activeRequestCount}</span>` : ''}
      <span class="pill">${list.length}${q ? ' / ' + all.length : ''} 条</span>
      <span class="spacer"></span>
      <input id="inv-search" class="input sm" style="width:220px" placeholder="搜索 Key / 模型 / 账号 / 请求 ID / 报错" value="${esc(f.invQuery || '')}">
      <select class="input sm" style="width:120px" data-change="inv-limit">
        ${[100, 200, 500, 1000].map((n) => `<option value="${n}" ${f.invLimit === n ? 'selected' : ''}>最近 ${n} 条</option>`).join('')}
      </select>
      <button class="btn sm" data-action="inv-refresh">刷新</button>
      <button class="btn sm danger" data-action="inv-clear">清空记录</button>
    </div>`;
  if (!list.length) {
    html += `<div class="empty"><strong>${q ? '没有匹配的调用记录' : '暂无调用记录'}</strong>${q ? '试试其他关键词，或清空搜索框。' : '向本地服务的 OpenAI / Gemini 接口发起请求后，记录会实时显示在这里；按调用方（管理员 / 分享 Key）分组展示。'}</div></div>`;
    return html;
  }
  html += '<div class="card-body" style="display:flex;flex-direction:column;gap:10px">';
  for (const [keyName, items] of groupByCaller(list)) {
    const gid = 'inv|' + keyName;
    const open = S.openGroups.has(gid) || !!q;
    html += `<details class="fold" data-group="${esc(gid)}" ${open ? 'open' : ''}>
      <summary>调用方：${esc(keyName)} <span class="summary-meta">${callerSummaryMeta(keyName, items.length)}</span></summary>
      <div class="fold-body">
        <div class="table-wrap"><table class="data compact">
          <thead><tr><th>时间</th><th>状态</th><th>协议</th><th>模型</th><th>模式</th><th>账号</th><th class="num">HTTP</th><th class="num">Tokens</th><th class="num">耗时</th></tr></thead>
          <tbody>
          ${items.map((r) => `<tr class="clickable ${r.status === 'active' ? 'active-row' : ''}" data-action="inv-open" data-id="${esc(r.id)}">
            <td class="nowrap">${esc(fmtTime(r.startedAt))}</td>
            <td>${statusBadgeForRecord(r)}</td>
            <td>${esc(r.protocolKind || '—')}</td>
            <td><div>${esc(r.model || '—')}</div>${r.upstreamModel ? `<div class="muted small mono">${esc(r.upstreamModel)}${r.thinkingLevel ? ' · ' + esc(r.thinkingLevel) : ''}</div>` : ''}</td>
            <td>${esc(r.delivery || '—')}</td>
            <td>${esc(r.accountLabel || '—')}${r.accountTier ? `<div class="muted small">${esc(tierText(r.accountTier))}</div>` : ''}</td>
            <td class="num">${r.httpStatus != null ? esc(r.httpStatus) : '—'}</td>
            <td class="num">${recordTokens(r)}</td>
            <td class="num nowrap">${esc(fmtDur(r.durationMs))}${r.ttftMs != null ? `<div class="muted small">首字 ${esc(fmtDur(r.ttftMs))}</div>` : ''}</td>
          </tr>`).join('')}
          </tbody>
        </table></div>
      </div>
    </details>`;
  }
  html += '</div></div>';
  return html;
}

function kvRow(label, value) {
  return `<dt>${esc(label)}</dt><dd>${value === '' || value == null ? '—' : value}</dd>`;
}

function eventsHtml(events) {
  if (!Array.isArray(events) || !events.length) return '<span class="muted">无事件记录</span>';
  return events.map((e) => `<div class="event-line"><span class="ev-kind">${esc(e.kind || '')}</span><span class="ev-ms">+${esc(e.offsetMs != null ? e.offsetMs : 0)} ms</span><span>${esc(e.detail || '')}</span></div>`).join('');
}

async function openInvocationModal(id) {
  const r = S.invCache.get(id);
  if (!r) { toast('找不到该调用记录', 'error'); return; }
  let rawCapture = null;
  try {
    const data = await call('getRawTrafficByInvocation', { invocationID: id });
    rawCapture = data && data.capture ? data.capture : null;
  } catch { rawCapture = null; }
  const body = `
    <div class="grid cols-2" style="gap:14px">
      <div>
        <div class="section-title">基本信息</div>
        <dl class="kv">
          ${kvRow('记录 ID', `<span class="flex wrap" style="gap:6px;align-items:center"><span class="mono small">${esc(r.id)}</span><button class="btn xs" data-action="copy" data-copy="${esc(r.id)}">复制请求 ID</button></span>`)}
          ${kvRow('开始时间', esc(fmtTime(r.startedAt)))}
          ${kvRow('状态', statusBadgeForRecord(r))}
          ${kvRow('协议 / 路径', `${esc(r.protocolKind || '—')} <span class="mono small muted">${esc(r.path || '')}</span>`)}
          ${kvRow('客户端模型', esc(r.model || '—'))}
          ${kvRow('上游模型', `<span class="mono">${esc(r.upstreamModel || '—')}</span>${r.thinkingLevel ? ` · 思考 ${esc(r.thinkingLevel)}` : ''}${r.disableThinking ? ' · 关闭思考' : ''}`)}
          ${kvRow('应用思考等级', esc(r.appliedThinkingLevel || '—'))}
          ${kvRow('思考预算', r.thinkingBudget != null ? esc(r.thinkingBudget) : '—')}
          ${kvRow('传输模式', esc(r.delivery || '—'))}
          ${kvRow('账号', r.accountLabel ? `${esc(r.accountLabel)}${r.accountTier ? ` · ${esc(tierText(r.accountTier))}` : ''}` : '—')}
          ${kvRow('调用方', esc(r.keyName || '—'))}
          ${kvRow('HTTP 状态', r.httpStatus != null ? esc(r.httpStatus) : '—')}
          ${kvRow('错误状态', esc(r.errorStatus || '—'))}
          ${kvRow('错误信息', r.errorMessage ? `<span class="hint err">${esc(r.errorMessage)}</span>` : '—')}
          ${kvRow('结束原因', `${esc(r.finishReason || '—')}${r.clientFinishReason && r.clientFinishReason !== r.finishReason ? ` / 客户端 ${esc(r.clientFinishReason)}` : ''}`)}
          ${kvRow('客户端 UA', r.clientUserAgent ? `<span class="small muted">${esc(r.clientUserAgent)}</span>` : '—')}
        </dl>
      </div>
      <div>
        <div class="section-title">Token 与耗时</div>
        <dl class="kv">
          ${kvRow('输入 Tokens', r.inputTokens != null ? fmtNum(r.inputTokens) : '—')}
          ${kvRow('工具输入 Tokens', r.toolInputTokens != null ? fmtNum(r.toolInputTokens) : '—')}
          ${kvRow('输出 Tokens', r.outputTokens != null ? fmtNum(r.outputTokens) : '—')}
          ${kvRow('思考 Tokens', r.thoughtsTokens != null ? fmtNum(r.thoughtsTokens) : '—')}
          ${kvRow('缓存 Tokens', r.cachedTokens != null ? fmtNum(r.cachedTokens) : '—')}
          ${kvRow('总 Tokens', r.totalTokens != null ? `<b>${fmtNum(r.totalTokens)}</b>` : '—')}
          ${kvRow('首字延迟 TTFT', esc(fmtDur(r.ttftMs)))}
          ${kvRow('总耗时', esc(fmtDur(r.durationMs)))}
          ${kvRow('签名耗时', esc(fmtDur(r.signingMs)))}
          ${kvRow('重试 / 切换账号', `${r.retryCount || 0} / ${r.switchCount || 0}`)}
          ${kvRow('续写轮数', r.continuationRounds != null ? esc(r.continuationRounds) : '—')}
          ${kvRow('工具调用', `${esc((r.toolNames || []).join(', ') || '—')}${r.toolCallCount != null ? `（共 ${esc(r.toolCallCount)} 次）` : ''}`)}
          ${kvRow('Grounding 来源', r.groundingSources != null ? `${esc(r.groundingSources)} 个` : '—')}
          ${kvRow('提示词被拦截', r.promptBlocked ? '是' : '否')}
          ${kvRow('含图片输入', r.hasImageInput ? '是' : '否')}
        </dl>
        ${Array.isArray(r.quotaAttempts) && r.quotaAttempts.length ? `<div class="section-title" style="margin-top:12px">额度尝试（${r.quotaAttempts.length}）</div><pre class="pre">${esc(JSON.stringify(r.quotaAttempts, null, 2))}</pre>` : ''}
      </div>
    </div>
    <div>
      <div class="section-title">事件时间线（${(r.events || []).length}）</div>
      <div class="card" style="padding:6px 12px;box-shadow:none">${eventsHtml(r.events)}</div>
    </div>`;
  let foot = '';
  if (rawCapture) {
    const canReplay = rawCapture.category === 'chat' && rawCapture.method === 'POST' && rawCapture.httpStatus === 200 && !rawCapture.errorMessage;
    foot += `<button class="btn" data-action="raw-open" data-id="${esc(rawCapture.id)}">查看原始报文</button>`;
    if (canReplay) foot += `<button class="btn primary" data-action="raw-arm" data-id="${esc(rawCapture.id)}">补发此响应</button>`;
  } else if (S.boot.config.rawCaptureEnabled) {
    foot += '<span class="hint" style="margin-right:auto">该请求没有保存原始报文（可能是管理员 / 该 Key 关闭了保存，或报文已过期清理）。</span>';
  }
  foot += '<button class="btn" data-action="modal-close">关闭</button>';
  openModal({
    title: `调用详情 · ${r.model || r.id.slice(0, 8)}`,
    wide: true,
    body,
    foot,
  });
}

// ---------------------------------------------------------------------------
// Views — raw traffic
// ---------------------------------------------------------------------------

function chunkText(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x, null, 2))).join('\n');
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

function viewRaw() {
  const all = S.rawList || [];
  const armed = S.boot.replay;
  let html = '';
  if (armed) {
    html += `<div class="banner info"><div class="grow"><strong>补发已就绪：</strong>下一次匹配的 <span class="mono">${esc(armed.protocolKind)}</span> / <span class="mono">${esc(armed.delivery)}</span> / 模型 <span class="mono">${esc(armed.model || '任意')}</span> 请求将直接返回所选响应，不再调用上游（仅生效一次）。</div>
      <button class="btn sm" data-action="raw-cancel-replay">取消补发</button></div>`;
  }
  html += `<div class="card"><div class="card-head">
    <h3 class="card-title">原始报文</h3><span class="pill">${all.length} 条</span>
    <span class="spacer"></span>
    <button class="btn sm" data-action="raw-refresh">刷新</button>
    <button class="btn sm danger" data-action="raw-clear">清空报文</button>
  </div>`;
  if (!all.length) {
    html += `<div class="empty"><strong>暂无原始报文</strong>${S.boot.config.rawCaptureEnabled ? '已开启捕获，等待请求产生报文。' : '原始报文捕获当前未开启，请在「设置 → 原始报文」中开启后发起请求。'}</div></div>`;
    return html;
  }
  html += '<div class="card-body" style="display:flex;flex-direction:column;gap:10px">';
  for (const [keyName, items] of groupByCaller(all)) {
    const gid = 'raw|' + keyName;
    const open = S.openGroups.has(gid);
    html += `<details class="fold" data-group="${esc(gid)}" ${open ? 'open' : ''}>
      <summary>调用方：${esc(keyName)} <span class="summary-meta">${callerSummaryMeta(keyName, items.length)}</span></summary>
      <div class="fold-body">
        <div class="table-wrap"><table class="data compact">
          <thead><tr><th>时间</th><th>类别</th><th>请求</th><th>模型</th><th>协议</th><th>账号</th><th class="num">HTTP</th><th class="num">耗时</th><th class="num">大小</th><th></th></tr></thead>
          <tbody>
          ${items.map((c) => `<tr class="clickable" data-action="raw-open" data-id="${esc(c.id)}">
            <td class="nowrap">${esc(fmtTime(c.startedAt))}</td>
            <td>${c.category === 'chat' ? pill('对话', 'accent') : pill('控制', '')}</td>
            <td class="nowrap"><span class="mono small">${esc(c.method || '')} ${esc(c.clientPath || '')}</span></td>
            <td>${esc(c.model || '—')}</td>
            <td>${esc(c.protocolKind || '—')}</td>
            <td>${esc(c.accountLabel || '—')}</td>
            <td class="num">${c.httpStatus != null ? esc(c.httpStatus) : '—'}</td>
            <td class="num nowrap">${esc(fmtDur(c.durationMs))}</td>
            <td class="num nowrap">${esc(fmtBytes(c.sizeBytes))}${c.truncated ? ' <span class="pill warn">截断</span>' : ''}</td>
            <td>${c.errorMessage ? '<span class="pill err">错误</span>' : c.stream ? '<span class="pill">流式</span>' : ''}</td>
          </tr>`).join('')}
          </tbody>
        </table></div>
      </div>
    </details>`;
  }
  html += '</div></div>';
  return html;
}

function highlightCode(raw) {
  const text = String(raw == null ? '' : raw);
  const limit = 200000;
  const part = text.length > limit ? text.slice(0, limit) : text;
  const re = /(^[ \t]*(?:data|event|id|retry):)|(^:.*$)|("(?:\\.|[^"\\\n])*")(\s*:)?|\b(true|false|null)\b|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/gm;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(part)) !== null) {
    if (m[0] === '') { re.lastIndex += 1; continue; }
    if (m.index > last) out += esc(part.slice(last, m.index));
    if (m[1] !== undefined) out += `<span class="hl-sse">${esc(m[1])}</span>`;
    else if (m[2] !== undefined) out += `<span class="hl-comment">${esc(m[2])}</span>`;
    else if (m[3] !== undefined) {
      if (m[4] !== undefined) out += `<span class="hl-key">${esc(m[3])}</span>${esc(m[4])}`;
      else out += `<span class="hl-str">${esc(m[3])}</span>`;
    } else if (m[5] !== undefined) out += `<span class="hl-lit">${esc(m[5])}</span>`;
    else if (m[6] !== undefined) out += `<span class="hl-num">${esc(m[6])}</span>`;
    last = re.lastIndex;
  }
  if (last < part.length) out += esc(part.slice(last));
  if (text.length > limit) out += `\n<span class="hl-comment">… 仅显示前 ${limit} 个字符的预览，可将已保存的数据导出为文件。</span>`;
  return out;
}

function rawSection(title, text, id, open) {
  if (text == null || text === '') return '';
  return `<details class="fold" ${open ? 'open' : ''}>
    <summary>${esc(title)} <span class="summary-meta">${esc(fmtBytes(text.length))}</span></summary>
    <div class="fold-body">
      <div class="flex" style="justify-content:flex-end;gap:6px">
        <button class="btn xs" data-action="download-el" data-target="${esc(id)}" data-name="${esc(id)}">存为文件</button>
        <button class="btn xs" data-action="copy-el" data-target="${esc(id)}">复制此段</button>
      </div>
      <pre class="pre code-hl" id="${esc(id)}">${highlightCode(text)}</pre>
    </div>
  </details>`;
}

function roundsSection(c) {
  const rounds = Array.isArray(c.upstreamRounds) ? c.upstreamRounds : [];
  if (!rounds.length) return '';
  const opts = rounds.map((r, i) => `<option value="${i}">第 ${esc(r.number != null ? r.number : i + 1)} 轮 · 响应 ${esc(fmtBytes((r.rawResponse || '').length))} · 请求体 ${esc(fmtBytes((r.wireBody || '').length))}</option>`).join('');
  return `<div class="card" style="padding:10px 12px;box-shadow:none;margin-top:8px">
    <div class="flex wrap" style="gap:8px;align-items:center">
      <span style="font-weight:600">分轮导出</span>
      <select id="raw-round-select" class="input sm" style="width:auto;min-width:260px">${opts}</select>
      <button class="btn sm" data-action="raw-round-export" data-id="${esc(c.id)}" data-part="both">导出本轮（请求 + 响应）</button>
      <button class="btn sm" data-action="raw-round-export" data-id="${esc(c.id)}" data-part="request">仅导出请求体</button>
      <button class="btn sm" data-action="raw-round-export" data-id="${esc(c.id)}" data-part="response">仅导出响应</button>
    </div>
    <p class="hint" style="margin:6px 0 0">大报文在下方仅显示预览或截断内容；导出文件会写出所选轮次已保存的完整数据。</p>
  </div>`;
}

function openRawDetailModal(capture) {
  const c = capture;
  S.rawDetail = c;
  const body = `
    <div class="grid cols-2" style="gap:12px">
      <dl class="kv">
        ${kvRow('报文 ID', `<span class="mono small">${esc(c.id)}</span>`)}
        ${kvRow('时间', esc(fmtTime(c.startedAt)))}
        ${kvRow('类别', c.category === 'chat' ? '对话' : '控制')}
        ${kvRow('请求', `<span class="mono small">${esc(c.method || '')} ${esc(c.clientPath || '')}</span>`)}
        ${kvRow('协议', esc(c.protocolKind || '—'))}
        ${kvRow('模型', esc(c.model || '—'))}
        ${kvRow('账号', esc(c.accountLabel || '—'))}
        ${kvRow('调用方', esc(c.keyName || '—'))}
      </dl>
      <dl class="kv">
        ${kvRow('HTTP 状态', c.httpStatus != null ? esc(c.httpStatus) : '—')}
        ${kvRow('流式', c.stream ? '是' : '否')}
        ${kvRow('耗时', esc(fmtDur(c.durationMs)))}
        ${kvRow('截断', c.truncated ? '是（内容超出保存上限）' : '否')}
        ${kvRow('错误信息', c.errorMessage ? `<span class="hint err">${esc(c.errorMessage)}</span>` : '—')}
      </dl>
    </div>
    ${rawSection('客户端请求头', c.clientRequestHeaders || '', 'raw-client-request-headers', false)}
    ${rawSection('客户端请求体', c.clientRequestBody || '', 'raw-client-request-body', true)}
    ${rawSection('上游 Wire 请求体', c.upstreamWireBody || '', 'raw-upstream-wire', false)}
    ${rawSection('上游原始响应（SSE/JSON）', c.upstreamRawResponse || '', 'raw-upstream-raw', false)}
    ${roundsSection(c)}
    ${rawSection('上游分轮响应（rounds）', chunkText(c.upstreamRounds), 'raw-upstream-rounds', false)}
    ${rawSection('上游合并响应', c.upstreamMergedResponse || '', 'raw-upstream-merged', false)}
    ${rawSection('客户端原始响应', c.clientRawResponse || '', 'raw-client-raw', true)}
    ${rawSection('客户端合并响应', c.clientMergedResponse || '', 'raw-client-merged', false)}
    ${rawSection('上游分片（chunks）', chunkText(c.upstreamChunks), 'raw-upstream-chunks', false)}
    ${rawSection('客户端分片（chunks）', chunkText(c.clientChunks), 'raw-client-chunks', false)}
    ${rawSection('其他字段', JSON.stringify(Object.fromEntries(Object.entries(c).filter(([k]) => !['clientRequestHeaders','clientRequestBody','upstreamWireBody','upstreamRawResponse','upstreamRounds','upstreamMergedResponse','clientRawResponse','clientMergedResponse','upstreamChunks','clientChunks','id','startedAt','category','method','clientPath','protocolKind','model','accountLabel','keyName','httpStatus','stream','durationMs','truncated','errorMessage','sizeBytes'].includes(k))), null, 2), 'raw-other', false)}`;
  const canReplay = c.category === 'chat' && c.method === 'POST' && c.httpStatus === 200 && !c.errorMessage;
  const armed = S.boot.replay;
  const isArmedThis = armed && armed.captureID === c.id;
  openModal({
    title: '报文详情',
    xwide: true,
    body,
    foot: `<button class="btn" data-action="modal-close">关闭</button>
      ${isArmedThis
        ? '<button class="btn danger" data-action="raw-cancel-replay">取消补发</button>'
        : `<button class="btn primary" data-action="raw-arm" data-id="${esc(c.id)}" ${canReplay ? '' : 'disabled'} title="${canReplay ? '下一次匹配的请求直接返回此响应' : '只有成功的对话请求可补发'}">补发此响应</button>`}`,
  });
}

// ---------------------------------------------------------------------------
// Views — quota
// ---------------------------------------------------------------------------

function restrictionPill(r) {
  if (!r || r === 'none') return pill('正常', 'ok');
  if (r === 'requests') return pill('请求数受限', 'warn');
  if (r === 'tokens') return pill('Token 受限', 'warn');
  if (r === 'both') return pill('请求与 Token 均受限', 'err');
  return pill(String(r), '');
}

function viewQuota() {
  const q = S.quota;
  if (!q) return '<div class="card"><div class="empty">正在加载额度数据…</div></div>';
  const caps = q.caps || {};
  const accColors = ['accent', 'ok', 'warn', ''];

  let html = `<div class="card">
    <div class="card-head">
      <h3 class="card-title">今日额度与用量</h3>
      <span class="pill accent">${esc(q.day || '—')}（太平洋时间）</span>
      <span class="pill">重置 ${esc(fmtTime(q.resetAt))}</span>
      <span class="spacer"></span>
      <button class="btn sm" data-action="quota-export">导出 JSON</button>
      <button class="btn sm" data-action="quota-refresh">刷新</button>
      <button class="btn sm danger" data-action="quota-restore-all">全部恢复默认</button>
    </div>
    <div class="card-body" style="display:flex;flex-direction:column;gap:10px">`;

  if (!q.rows || !q.rows.length) {
    html += '<div class="empty">暂无可显示的模型用量。</div>';
  }
  for (const row of (q.rows || [])) {
    const up = row.upstreamModel;
    const tierCaps = (q.tiers || ['free', 'pro', 'ultra']).map((t) => {
      const c = caps[`${t}|${up}`] || { current: { maxRequests: -1, maxTokens: -1 }, baseline: { maxRequests: -1, maxTokens: -1 }, modified: false };
      return `<tr>
        <td>${tierPill(t)}</td>
        <td class="num">${fmtCap(c.current.maxRequests)}</td>
        <td class="num">${fmtCap(c.current.maxTokens)}</td>
        <td class="num muted">${fmtCap(c.baseline.maxRequests)} / ${fmtCap(c.baseline.maxTokens)}</td>
        <td>${c.modified ? pill('已自定义', 'accent') : '<span class="muted">默认</span>'}</td>
        <td class="nowrap"><div class="btn-group">
          <button class="btn xs" data-action="quota-edit" data-model="${esc(up)}" data-tier="${esc(t)}">编辑</button>
          <button class="btn xs" data-action="quota-restore" data-model="${esc(up)}" data-tier="${esc(t)}" ${c.modified ? '' : 'disabled'}>恢复默认</button>
        </div></td>
      </tr>`;
    }).join('');

    const perAccount = (row.perAccount || []).map((p, i) => `<tr>
      <td>${esc(p.accountLabel)} <span class="muted small">${esc(tierText(p.accountTier))}</span></td>
      <td class="num">${fmtNum(p.calls)}</td>
      <td class="num">${fmtNum(p.tokens)}</td>
      <td class="num">${fmtCap(p.capRequests)}${p.remainingRequests != null ? `<span class="muted small"> / 剩 ${fmtNum(p.remainingRequests)}</span>` : ''}</td>
      <td class="num">${fmtCap(p.capTokens)}${p.remainingTokens != null ? `<span class="muted small"> / 剩 ${fmtNum(p.remainingTokens)}</span>` : ''}</td>
      <td>${restrictionPill(p.restriction)}</td>
    </tr>`).join('') || '<tr><td colspan="6"><div class="muted small" style="padding:4px 0">没有已登录且启用的账号。</div></td></tr>';

    html += `<details class="fold" ${row.restriction !== 'none' ? 'open' : ''}>
      <summary><span>${esc(row.displayModel || row.upstreamModel)}</span> <span class="muted small mono">${esc(up)}</span>
        <span class="summary-meta">调用 ${fmtNum(row.calls)} · Tokens ${fmtNum(row.tokens)} · 上限 ${fmtCap(row.capRequests)} 次 / ${fmtCap(row.capTokens)} Token · ${restrictionPill(row.restriction)}</span>
      </summary>
      <div class="fold-body">
        <div class="table-wrap"><table class="data compact">
          <thead><tr><th>账号</th><th class="num">调用</th><th class="num">Tokens</th><th class="num">请求上限 / 剩余</th><th class="num">Token 上限 / 剩余</th><th>状态</th></tr></thead>
          <tbody>${perAccount}</tbody>
        </table></div>
        <div class="section-title">按账号等级的上限</div>
        <div class="table-wrap"><table class="data compact">
          <thead><tr><th>等级</th><th class="num">次数上限</th><th class="num">Token 上限</th><th class="num">基线（默认值）</th><th>状态</th><th></th></tr></thead>
          <tbody>${tierCaps}</tbody>
        </table></div>
      </div>
    </details>`;
  }
  html += `</div>
    <div class="card-foot"><span class="hint">上限按「账号等级」配置：同等级的账号共享同一份上限设定，但用量按账号分别累计并各自受限（-1 / ∞ 表示不限制）。每日用量在太平洋时间零点重置。</span></div>
  </div>`;

  // Import card
  const pv = S.quotaPreview;
  html += `<div class="card">
    <div class="card-head"><h3 class="card-title">导入配额 JSON</h3><span class="spacer"></span>
      <button class="btn sm" data-action="quota-preview">预览变更</button>
      <button class="btn sm primary" data-action="quota-apply" ${pv && pv.ok ? '' : 'disabled'}>应用变更</button>
      <button class="btn sm" data-action="quota-import-clear">清空</button>
    </div>
    <div class="card-body" style="display:flex;flex-direction:column;gap:10px">
      <textarea id="quota-import-text" class="input" rows="7" placeholder='粘贴由「导出 JSON」得到的配额内容，例如 {"version":1,"caps":{"free":{"gemini-3.8-flash":{"maxRequests":100,"maxTokens":-1}}}}'>${esc(S.quotaImportText || '')}</textarea>`;
  if (pv) {
    if (!pv.ok) {
      html += `<div class="banner err"><div class="grow">预览失败：${esc(pv.error || '未知错误')}</div></div>`;
    } else if (!pv.changes || !pv.changes.length) {
      html += '<div class="banner info"><div class="grow">导入内容与当前配额一致，没有需要应用的变更。</div></div>';
    } else {
      html += `<div class="section-title">预览到 ${pv.changes.length} 项变更</div>
        <div class="table-wrap"><table class="data compact"><thead><tr><th>等级</th><th>模型</th><th>指标</th><th class="num">原值</th><th class="num">新值</th></tr></thead><tbody>
        ${pv.changes.map((c) => `<tr><td>${tierPill(c.tier)}</td><td>${esc(c.displayModel || '')} <span class="muted small mono">${esc(c.upstreamModel || '')}</span></td><td>${esc(c.metric || '')}</td><td class="num">${fmtCap(c.oldValue)}</td><td class="num"><b>${fmtCap(c.newValue)}</b></td></tr>`).join('')}
        </tbody></table></div>`;
    }
  }
  html += `<p class="hint">导入会把其中的上限作为新的基线（未被覆盖的等级 / 模型保持原状）。导出文件包含当前全部已知模型 × 三个等级的上限。</p>
    </div></div>`;
  return html;
}

function openQuotaEditModal(model, tier) {
  const q = S.quota || { caps: {} };
  const c = q.caps[`${tier}|${model}`] || { current: { maxRequests: -1, maxTokens: -1 }, baseline: { maxRequests: -1, maxTokens: -1 } };
  const reqVal = c.current.maxRequests < 0 ? '' : String(c.current.maxRequests);
  const tokVal = c.current.maxTokens < 0 ? '' : String(c.current.maxTokens);
  openModal({
    title: `编辑额度上限 · ${tierText(tier)} · ${model}`,
    body: `<div class="form-grid">
      <div class="field"><label for="m-q-req">每日请求次数上限</label><input id="m-q-req" class="input" type="number" min="0" step="1" placeholder="留空 = 不限制" value="${esc(reqVal)}"></div>
      <div class="field"><label for="m-q-tok">每日 Token 上限</label><input id="m-q-tok" class="input" type="number" min="0" step="1" placeholder="留空 = 不限制" value="${esc(tokVal)}"></div>
    </div>
    <p class="hint">留空或 0 表示不限制。上限对该等级下的每个账号分别生效。默认基线：${fmtCap(c.baseline.maxRequests)} 次 / ${fmtCap(c.baseline.maxTokens)} Token。</p>`,
    foot: `<button class="btn" data-action="modal-close">取消</button><button class="btn primary" data-action="modal-quota-save" data-model="${esc(model)}" data-tier="${esc(tier)}">保存</button>`,
  });
}

// ---------------------------------------------------------------------------
// Views — logs
// ---------------------------------------------------------------------------

function viewLogs() {
  const f = S.filters;
  const logs = S.logs || [];
  const cats = Array.from(S.logCategories).sort();
  let html = `<div class="card"><div class="card-head">
    <h3 class="card-title">运行日志</h3><span class="pill">${logs.length} 条</span>
    <span class="spacer"></span>
    <select class="input sm" style="width:110px" data-change="logs-level">
      ${[['all', '全部级别'], ['debug', 'DEBUG'], ['info', 'INFO'], ['warn', 'WARN'], ['error', 'ERROR']].map(([v, l]) => `<option value="${v}" ${f.logsLevel === v ? 'selected' : ''}>${l}</option>`).join('')}
    </select>
    <select class="input sm" style="width:130px" data-change="logs-category">
      <option value="">全部分类</option>
      ${cats.map((c) => `<option value="${esc(c)}" ${f.logsCategory === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
    </select>
    <button class="btn sm" data-action="logs-refresh">刷新</button>
    <button class="btn sm" data-action="logs-export">导出文本</button>
    <button class="btn sm danger" data-action="logs-clear">清空日志</button>
  </div>`;
  if (!logs.length) {
    html += '<div class="empty"><strong>暂无日志</strong>服务运行过程中的事件会记录在这里。</div>';
  } else {
    html += '<div class="log-box">';
    for (const e of logs) {
      html += `<div class="log-line"><span class="lvl ${esc(e.level)}">${esc(e.level)}</span><span class="ts">${esc(fmtClock(e.ts))}</span><span class="cat" title="${esc(e.category || '')}">${esc(e.category || '')}</span><span class="msg">${esc(e.message)}</span></div>`;
    }
    html += '</div>';
  }
  html += '<div class="card-foot"><span class="hint">日志保留策略在「设置 → 数据与存储 / 运行日志」中配置；最新的记录显示在底部。</span></div></div>';
  return html;
}

// ---------------------------------------------------------------------------
// Views — theme
// ---------------------------------------------------------------------------

function ensureThemeDraft(force = false) {
  if (force || !S.themeDraft) S.themeDraft = cloneTheme(S.boot.config.customTheme);
  return S.themeDraft;
}

function themeProfileHtml(mode, title) {
  const d = S.themeDraft[mode];
  const defaults = THEME_DEFAULT_HEX[mode];
  let html = `<div class="card">
    <div class="card-head"><h3 class="card-title">${esc(title)}</h3><span class="pill">${mode === 'light' ? '浅色模式' : '深色模式'}</span></div>
    <div class="card-body" style="display:flex;flex-direction:column;gap:10px">`;
  for (const [field, label] of THEME_FIELDS) {
    const custom = toHex(d[field]);
    const shown = custom || defaults[field];
    html += `<div class="color-row">
      <span class="small">${esc(label)}</span>
      <input type="color" value="${esc(shown)}" data-theme-color="${mode}.${field}">
      <input class="input sm mono" data-theme-field="${mode}.${field}" value="${esc(custom)}" placeholder="默认 ${esc(defaults[field])}" maxlength="7">
      <button class="btn xs" data-action="theme-clear-field" data-mode="${mode}" data-field="${field}" ${custom ? '' : 'disabled'}>默认</button>
    </div>`;
  }
  const bgSel = d.backgroundImage || '';
  const bgOptions = ['<option value="">无背景图</option>'].concat(S.bgList.map((f) => `<option value="${esc(f)}" ${bgSel === f ? 'selected' : ''}>${esc(f)}</option>`));
  if (bgSel && !S.bgList.includes(bgSel)) bgOptions.push(`<option value="${esc(bgSel)}" selected>${esc(bgSel)}（当前）</option>`);
  html += `<div class="divider"></div>
    <div class="field"><label>背景图片</label>
      <div class="flex wrap">
        <select class="input sm" style="flex:1;min-width:160px" data-theme-bg="${mode}">${bgOptions.join('')}</select>
        <button class="btn sm" data-action="theme-upload" data-mode="${mode}">上传图片…</button>
        <button class="btn sm" data-action="theme-clear-bg" data-mode="${mode}" ${bgSel ? '' : 'disabled'}>清除</button>
      </div>
      <div class="hint">支持 PNG / JPEG / WebP / GIF / BMP，单张不超过 30 MB。上传后会立即保存主题配置。</div>
    </div>
    <div class="bg-thumb" data-bg-thumb="${mode}">${bgSel ? '加载预览…' : '未设置背景图'}</div>
    <div class="field"><label>背景图透明度 <span class="mono" id="opacity-label-${mode}">${Number(d.backgroundImageOpacity ?? 1).toFixed(2)}</span></label>
      <input type="range" min="0" max="1" step="0.05" value="${Number(d.backgroundImageOpacity ?? 1)}" data-theme-field="${mode}.backgroundImageOpacity" data-opacity-label="opacity-label-${mode}">
    </div>
  </div></div>`;
  return html;
}

function viewTheme() {
  const d = ensureThemeDraft();
  const cfg = S.boot.config;
  const appearance = cfg.appearanceMode || 'system';
  let html = `<div class="card">
    <div class="card-head"><h3 class="card-title">外观模式</h3><span class="pill">${appearance === 'system' ? '跟随系统' : appearance === 'light' ? '浅色' : '深色'}</span></div>
    <div class="card-body"><div class="chips" style="gap:14px">
      ${[['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']].map(([v, l]) => `<label class="check"><input type="radio" name="appearance-mode" data-change="appearance-mode" value="${v}" ${appearance === v ? 'checked' : ''}><span class="check-title">${l}</span></label>`).join('')}
    </div>
    <p class="hint" style="margin:8px 0 0">外观模式切换立即生效；自定义主题按当前生效的浅色 / 深色方案应用。</p></div>
  </div>`;

  html += `<div class="card">
    <div class="card-head">
      <h3 class="card-title">自定义主题</h3>
      <span class="spacer"></span>
      <label class="check" style="margin-right:8px"><input id="theme-enabled" type="checkbox" ${d.enabled ? 'checked' : ''}><span class="check-title">启用自定义主题</span></label>
      <button class="btn sm" data-action="theme-reload">还原为已保存</button>
      <button class="btn sm" data-action="theme-reset">恢复默认主题</button>
      <button class="btn sm primary" data-action="theme-save">保存主题</button>
    </div>
    <div class="card-body"><p class="hint" style="margin:0">为浅色与深色模式分别设置配色与背景图。未设置的颜色使用内置默认值；启用自定义主题后，当前模式对应的配色会覆盖界面配色变量。</p></div>
  </div>`;

  html += `<div class="theme-grid">${themeProfileHtml('light', '浅色主题')}${themeProfileHtml('dark', '深色主题')}</div>`;

  html += `<div class="card">
    <div class="card-head"><h3 class="card-title">已上传背景图</h3><span class="pill">${S.bgList.length} 张</span></div>
    <div class="card-body">${S.bgList.length ? `<div class="chips">${S.bgList.map((f) => `<span class="chip solid mono">${esc(f)}</span>`).join('')}</div><p class="hint" style="margin:8px 0 0">在某个主题中不再被引用的背景图会在保存 / 应用主题时自动清理；也可在对应主题中选择「无背景图」后保存。</p>` : '<p class="hint" style="margin:0">还没有上传背景图。</p>'}</div>
  </div>`;
  return html;
}

function afterRenderTheme() {
  const d = S.themeDraft || cloneTheme(S.boot.config.customTheme);
  for (const mode of ['light', 'dark']) {
    const thumb = document.querySelector(`[data-bg-thumb="${mode}"]`);
    if (!thumb) continue;
    const name = d[mode].backgroundImage;
    if (!name) { thumb.style.backgroundImage = ''; thumb.textContent = '未设置背景图'; continue; }
    bgDataUrl(name).then((url) => {
      if (!url) { thumb.textContent = '无法加载背景图预览'; return; }
      thumb.textContent = '';
      thumb.style.backgroundImage = `url("${url}")`;
    });
  }
}

function collectThemeForm() {
  const d = S.themeDraft || cloneTheme(S.boot.config.customTheme);
  const en = $('theme-enabled');
  if (en) d.enabled = en.checked;
  else return d; // theme view not on screen
  for (const mode of ['light', 'dark']) {
    for (const [field] of THEME_FIELDS) {
      const el = document.querySelector(`[data-theme-field="${mode}.${field}"]`);
      if (!el) continue;
      const raw = String(el.value || '').trim();
      if (!raw) d[mode][field] = null;
      else {
        const n = hexToInt(raw);
        d[mode][field] = n;
      }
    }
    const sel = document.querySelector(`[data-theme-bg="${mode}"]`);
    if (sel) d[mode].backgroundImage = sel.value || '';
    const op = document.querySelector(`[data-theme-field="${mode}.backgroundImageOpacity"]`);
    if (op) d[mode].backgroundImageOpacity = Math.max(0, Math.min(1, Number(op.value)));
  }
  return d;
}

// ---------------------------------------------------------------------------
// Views — settings
// ---------------------------------------------------------------------------

function checkboxField(id, label, checked, desc) {
  return `<label class="check"><input id="${id}" type="checkbox" ${checked ? 'checked' : ''}><span class="check-text"><span class="check-title">${esc(label)}</span>${desc ? `<span class="check-desc">${esc(desc)}</span>` : ''}</span></label>`;
}

function selectField(id, label, value, options, desc) {
  return `<div class="field"><label for="${id}">${esc(label)}</label><select id="${id}" class="input">${options.map(([v, l]) => `<option value="${esc(v)}" ${String(value) === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>${desc ? `<span class="hint">${esc(desc)}</span>` : ''}</div>`;
}

function numberField(id, label, value, min, max, desc, step = 1) {
  return `<div class="field"><label for="${id}">${esc(label)}</label><input id="${id}" class="input" type="number" min="${min}" max="${max}" step="${step}" value="${esc(value)}">${desc ? `<span class="hint">${esc(desc)}</span>` : ''}</div>`;
}

function viewSettings() {
  const c = Object.assign({}, S.boot.config, S.settingsDraft || {});
  const t = S.boot.tunnel || {};
  const st = S.boot.state;
  let html = '';

  html += `<div class="card">
    <div class="card-head"><h3 class="card-title">本地服务</h3><span class="spacer"></span>${st.isRunning ? pill('运行中', 'ok') : pill('已停止', '')}</div>
    <div class="card-body"><div class="form-grid">
      ${numberField('cfg-port', '监听端口', c.port, 1, 65535, '修改端口或网络相关选项后保存会自动重启本地服务。')}
      ${selectField('cfg-maxActiveWebViews', '签名页并发上限（maxActiveWebViews）', c.maxActiveWebViews, [[1, '1'], [2, '2'], [3, '3'], [4, '4']], '隐藏签名窗口 / 页面的并发数上限。')}
      <div class="field span-2" style="gap:8px">
        ${checkboxField('cfg-autoStart', '应用启动后自动启动本地服务', c.autoStart, '关闭后需每次手动点击「启动服务」。')}
        ${checkboxField('cfg-bindIPv6Loopback', '同时监听 IPv6 回环地址（::1）', c.bindIPv6Loopback, '允许客户端通过 http://[::1]:端口 访问。')}
        ${checkboxField('cfg-allowLANAccess', '允许局域网访问（0.0.0.0）', c.allowLANAccess, '开启后局域网设备可用本机地址访问网关；需要已设置本地 API Key。')}
        ${checkboxField('cfg-compatibleRoutes', '启用兼容路由', c.compatibleRoutes, '支持 /v1/responses、/v1beta/openai/*、/v1beta/models 等兼容端点。')}
        ${checkboxField('cfg-sseKeepaliveEnabled', '流式响应空闲时发送 keep-alive 注释', c.sseKeepaliveEnabled, '长时间无上游数据时每 25 秒写入 ": keepalive"，避免连接被中间设备断开。')}
        ${checkboxField('cfg-tunnelPreHeaderKeepaliveEnabled', '隧道请求在首包前发送 keep-alive', c.tunnelPreHeaderKeepaliveEnabled, '来自 Cloudflare 隧道的流式请求在上游首包到达前也保持连接活跃。')}
      </div>
      ${selectField('cfg-preHeaderKeepaliveScope', '首包前 keep-alive 适用范围', c.preHeaderKeepaliveScope || 'tunnel', [['tunnel', '仅隧道请求'], ['all', '所有已鉴权的流式请求'], ['off', '关闭']], '仅在开启「隧道请求在首包前发送 keep-alive」时生效；未通过鉴权的请求不会收到保活。')}
      ${numberField('cfg-preHeaderKeepaliveDelayMs', '首包前首条 keep-alive 延迟（毫秒）', c.preHeaderKeepaliveDelayMs != null ? c.preHeaderKeepaliveDelayMs : 12000, 5000, 30000, '默认 12000 毫秒（允许 5000–30000），须明显小于 Cloudflare 约 100 秒的空闲超时；之后每 25 秒发送一次。')}
    </div></div>
  </div>`;

  html += `<div class="card">
    <div class="card-head"><h3 class="card-title">上游调用与签名</h3></div>
    <div class="card-body"><div class="form-grid">
      ${selectField('cfg-signerMode', '签名模式（signerMode）', c.signerMode, [['waa-bridge', 'waa-bridge（推荐，隐藏空壳页 + WAA 解释器）'], ['full-page', 'full-page（隐藏 AI Studio 页面 + 注入脚本）']], '修改后下次签名时生效；与账号的登录状态无关。')}
      ${selectField('cfg-routingStrategy', '账号路由策略', c.routingStrategy, [['fill-first', 'fill-first（按账号顺序优先用满）'], ['round-robin', 'round-robin（轮询）']], '')}
      ${numberField('cfg-autoRetryCount', '自动重试次数', c.autoRetryCount, 1, 5, '仅在开启自动重试时生效。')}
      ${numberField('cfg-autoRetryIntervalMilliseconds', '自动重试间隔（毫秒）', c.autoRetryIntervalMilliseconds, 0, 60000, '0 表示立即重试。')}
      <div class="field span-2"><label for="cfg-upstreamProxyHint">上游代理（可选）</label>
        <input id="cfg-upstreamProxyHint" class="input" placeholder="例如 127.0.0.1:7897 或 http://user:pass@host:port" value="${esc(c.upstreamProxyHint || '')}">
        <div class="hint">留空表示直连。填写后上游 RPC 与 WAA 控制请求会通过该 HTTP(S) 代理（CONNECT 隧道）发出；仅在直连无法访问 Google 时需要。</div></div>
      <div class="field span-2">${checkboxField('cfg-autoRetryEnabled', '启用自动重试', c.autoRetryEnabled, '遇到可重试的上游错误时，按间隔自动重试（最多 autoRetryCount 次）。')}</div>
      <div class="field span-2">${checkboxField('cfg-sessionRotateEnabled', '会话自动续期（轮换 __Secure-1PSIDTS）', c.sessionRotateEnabled, '定期请求 Google Cookie 轮换端点并把新的 __Secure-1PSIDTS / __Secure-3PSIDTS 合并回账号快照，避免约 2 小时后掉登录。')}</div>
      ${numberField('cfg-sessionRotateIntervalMinutes', '会话续期间隔（分钟）', c.sessionRotateIntervalMinutes != null ? c.sessionRotateIntervalMinutes : 30, 10, 90, '默认 30 分钟（允许 10–90），多账号自动错峰；临近过期时下一次保活优先轮换。')}
    </div></div>
  </div>`;

  html += `<div class="card">
    <div class="card-head"><h3 class="card-title">数据与存储</h3></div>
    <div class="card-body"><div class="form-grid">
      <div class="field span-2">${checkboxField('cfg-retainInvocationHistory', '保留调用记录', c.retainInvocationHistory, '关闭后不再写入新的调用记录。')}</div>
      ${numberField('cfg-invocationMaxStorageMB', '调用记录存储上限（MB）', c.invocationMaxStorageMB, 1, 100000, '超过后丢弃最旧的记录（保留至少 20 条）。')}
      ${numberField('cfg-invocationRetentionDays', '调用记录保留天数', c.invocationRetentionDays, 1, 3650, '')}
      <div class="field span-2">${checkboxField('cfg-retainRuntimeLogs', '保留运行日志', c.retainRuntimeLogs, '关闭后不再写入新的日志。')}</div>
      ${numberField('cfg-runtimeLogMaxStorageMB', '运行日志存储上限（MB）', c.runtimeLogMaxStorageMB, 1, 100000, '')}
      ${numberField('cfg-runtimeLogRetentionDays', '运行日志保留天数', c.runtimeLogRetentionDays, 1, 3650, '')}
    </div>
    <div class="divider"></div>
    <div class="flex" style="align-items:center;gap:8px;margin:4px 0 6px">
      <span class="section-title" style="margin:0">存储占用总览</span>
      ${S.storage ? `<span class="pill accent">合计 ${esc(fmtBytes(S.storage.totalBytes))}</span>` : ''}
      <span class="spacer" style="flex:1"></span>
      <button class="btn sm" type="button" data-action="storage-refresh">刷新占用</button>
    </div>
    ${S.storage ? `<div class="table-wrap"><table class="data compact">
      <thead><tr><th>数据</th><th>文件 / 目录</th><th class="num">占用</th><th class="num">条数</th><th>上限与保留策略</th></tr></thead>
      <tbody>${(S.storage.items || []).map((it) => `<tr>
        <td>${esc(it.label)}</td>
        <td class="mono small">${esc(it.file || it.dir || '—')}</td>
        <td class="num nowrap">${esc(fmtBytes(it.bytes))}</td>
        <td class="num nowrap">${it.count != null ? esc(fmtNum(it.count)) + (it.unit ? ' ' + esc(it.unit) : '') : '—'}</td>
        <td class="muted small">${[
          it.limitMB != null ? `上限 ${esc(fmtNum(it.limitMB))} MB` : '',
          it.retentionDays != null ? `保留 ${esc(fmtNum(it.retentionDays))} 天` : '',
          it.retentionHours != null ? `保留 ${esc(fmtNum(it.retentionHours))} 小时` : '',
          it.retain === false ? '已关闭写入' : '',
        ].filter(Boolean).join(' · ') || '—'}</td>
      </tr>`).join('')}</tbody>
    </table></div>` : '<p class="hint" style="margin:4px 0 0">正在统计存储占用…</p>'}
    </div>
  </div>`;

  html += `<div class="card">
    <div class="card-head"><h3 class="card-title">原始报文</h3></div>
    <div class="card-body"><div class="form-grid">
      <div class="field span-2" style="gap:8px">
        ${checkboxField('cfg-rawCaptureEnabled', '开启原始报文捕获', c.rawCaptureEnabled, '保存每次请求的请求头、请求体、上游 wire 数据、响应与分片，用于排查问题与「补发响应」。')}
        ${checkboxField('cfg-ownerSaveCaptures', '管理员请求也保存原始报文', c.ownerSaveCaptures, '关闭后仅保存通过分享 Key 发起且该 Key 允许保存报文的请求。')}
      </div>
      ${numberField('cfg-rawCaptureMaxStorageMB', '报文存储上限（MB）', c.rawCaptureMaxStorageMB, 1, 100000, '超过后丢弃最旧的报文（保留至少 5 条）。')}
      ${numberField('cfg-rawCaptureRetentionHours', '报文保留小时数', c.rawCaptureRetentionHours, 1, 24 * 3650, '默认 168 小时（7 天）。')}
    </div></div>
  </div>`;

  html += `<div class="card">
    <div class="card-head"><h3 class="card-title">Cloudflare 隧道</h3><span class="spacer"></span>${pill(t.phaseLabel || t.phase || '未启用', t.phase === 'connected' ? 'ok' : t.phase === 'failed' ? 'err' : t.phase === 'stopped' ? '' : 'warn')}</div>
    <div class="card-body"><div class="form-grid">
      <div class="field span-2">${checkboxField('cfg-cloudflareTunnelEnabled', '启用 Cloudflare 隧道', c.cloudflareTunnelEnabled, '通过本机 cloudflared 进程建立快速隧道，将本地网关暴露到公网 HTTPS 地址。')}</div>
      <div class="field span-2"><label for="cfg-cloudflareTunnelToken">隧道 Token</label>
        <textarea id="cfg-cloudflareTunnelToken" class="input" rows="3" placeholder="粘贴 Cloudflare Zero Trust 控制台生成的隧道 Token（或含 token=... 的完整安装命令）">${esc(c.cloudflareTunnelToken || '')}</textarea>
        <div class="flex wrap" style="margin-top:4px"><button class="btn sm" data-action="tunnel-validate" type="button">验证 Token</button><span id="tunnel-token-result" class="hint"></span></div>
      </div>
      ${selectField('cfg-cloudflareTunnelConnections', '隧道连接数（1–4）', c.cloudflareTunnelConnections, [[1, '1'], [2, '2'], [3, '3'], [4, '4']], '同时维护的 cloudflared 边缘连接数量。')}
      ${selectField('cfg-cloudflareTunnelProtocol', '隧道传输协议', c.cloudflareTunnelProtocol || 'http2', [['http2', 'HTTP/2（TCP，推荐）'], ['quic', 'QUIC（UDP）'], ['auto', '自动']], '默认 QUIC 在部分网络会被限速甚至完全连不上；HTTP/2 走 TCP 更稳定。')}
      <div class="field"><label for="cfg-cloudflaredPath">cloudflared 可执行文件路径（可选）</label><input id="cfg-cloudflaredPath" class="input mono" value="${esc(c.cloudflaredPath || '')}" placeholder="留空 = 自动查找"><span class="hint">自动检测：${t.detectedBinary ? `<span class="mono">${esc(t.detectedBinary)}</span>${t.detectedVersion ? `（v${esc(t.detectedVersion)}）` : ''}` : '未找到 cloudflared，请安装后重试或填写路径'}</span></div>
    </div>`;
  if (c.cloudflareTunnelEnabled || (t.phase && t.phase !== 'stopped')) {
    html += `<div class="divider"></div><dl class="kv">
      ${kvRow('隧道状态', `${esc(t.phaseLabel || t.phase || '—')}${t.running ? ' · 进程运行中' : ''}`)}
      ${kvRow('活动连接', `${t.activeConnections || 0} / ${t.targetConnections || c.cloudflareTunnelConnections || 1}${t.location ? ` · ${esc(t.location)}` : ''}`)}
      ${kvRow('公网地址', tunnelHostnamesHtml(t))}
      ${t.error ? kvRow('错误', `<span class="hint err">${esc(t.error)}</span>`) : ''}
      ${t.lastMessage ? kvRow('最近消息', `<span class="muted small">${esc(t.lastMessage)}</span>`) : ''}
    </dl>`;
  }
  html += `</div>
    <div class="card-foot">
      <button class="btn sm" data-action="tunnel-reconnect" ${S.busy ? 'disabled' : ''}>保存并重新连接隧道</button>
      <span class="hint">点击会先保存当前设置，再按新配置连接 / 重启隧道（需本地服务正在运行）。</span>
    </div>
  </div>`;

  html += `<div class="card">
    <div class="card-head"><h3 class="card-title">数据目录</h3></div>
    <div class="card-body"><div class="copy-row"><input class="input mono sm" readonly value="${esc(S.boot.dataDir)}"><button class="btn sm" data-action="open-data-dir">打开文件夹</button></div>
    <p class="hint" style="margin:8px 0 0">配置、账号、分享 Key、日志、调用记录、原始报文、额度与主题背景图均保存在此目录（config.json / accounts.json / sharedKeys.json / invocations.json / rawTraffic.json / runtimeLogs.json / quota.json / modelCatalogs.json / WAAInterpreters / theme-backgrounds）。</p></div>
  </div>`;

  const vers = (bridge && bridge.versions) || {};
  html += `<div class="card">
    <div class="card-head"><h3 class="card-title">关于</h3><span class="spacer"></span><span class="pill">GNU AGPL-3.0</span></div>
    <div class="card-body"><dl class="kv">
      ${kvRow('应用', `GGGateway_JiQi 桌面版 v${esc(S.boot.version)}`)}
      ${kvRow('运行环境', `Electron ${esc(vers.electron || '—')} · Chromium ${esc(vers.chrome || '—')} · Node ${esc(vers.node || '—')}`)}
      ${kvRow('平台', `${esc(S.boot.platform)} / ${esc(S.boot.arch)}`)}
      ${kvRow('原项目', '<a href="https://github.com/GoldenglowMeow/GGGateway" target="_blank" rel="noreferrer">GoldenglowMeow/GGGateway</a>')}
      ${kvRow('改版仓库', '<a href="https://github.com/Extremely2333/GGGateway_JiQi" target="_blank" rel="noreferrer">Extremely2333/GGGateway_JiQi</a>')}
    </dl>
    <p class="hint" style="margin:8px 0 0">本应用把改版 GGGateway_JiQi 的全部网关能力移植到 Windows / Linux 桌面端（Electron）：双协议、双签名模式、多账号池、模型目录与别名、分享 Key、每日额度、Cloudflare 隧道、原始报文与响应补发、自定义主题等。本项目为独立开源工具，与 Google 无任何关联，仅供个人学习、研究与本地开发测试使用；请遵守 Google AI Studio 相关条款及所在地区法律法规。</p></div>
  </div>`;

  html += `<div class="card"><div class="card-foot">
    <button class="btn primary" data-action="settings-save">保存设置</button>
    <button class="btn" data-action="settings-reload">放弃修改并重新载入</button>
    <span class="hint">端口、IPv6、局域网访问、兼容路由发生变化时，保存后会自动重启本地服务。</span>
  </div></div>`;
  return html;
}

function collectSettings() {
  const val = (id) => { const el = $(id); return el ? el.value : ''; };
  const num = (id) => { const s = String(val(id)).trim(); return s === '' ? undefined : Number(s); };
  const str = (id) => String(val(id)).trim();
  const chk = (id) => { const el = $(id); return el ? el.checked : false; };
  const patch = {
    port: num('cfg-port'),
    bindIPv6Loopback: chk('cfg-bindIPv6Loopback'),
    allowLANAccess: chk('cfg-allowLANAccess'),
    compatibleRoutes: chk('cfg-compatibleRoutes'),
    autoStart: chk('cfg-autoStart'),
    sseKeepaliveEnabled: chk('cfg-sseKeepaliveEnabled'),
    tunnelPreHeaderKeepaliveEnabled: chk('cfg-tunnelPreHeaderKeepaliveEnabled'),
    preHeaderKeepaliveScope: str('cfg-preHeaderKeepaliveScope'),
    preHeaderKeepaliveDelayMs: num('cfg-preHeaderKeepaliveDelayMs'),
    sessionRotateEnabled: chk('cfg-sessionRotateEnabled'),
    sessionRotateIntervalMinutes: num('cfg-sessionRotateIntervalMinutes'),
    signerMode: str('cfg-signerMode'),
    upstreamProxyHint: str('cfg-upstreamProxyHint'),
    routingStrategy: str('cfg-routingStrategy'),
    maxActiveWebViews: num('cfg-maxActiveWebViews'),
    autoRetryEnabled: chk('cfg-autoRetryEnabled'),
    autoRetryCount: num('cfg-autoRetryCount'),
    autoRetryIntervalMilliseconds: num('cfg-autoRetryIntervalMilliseconds'),
    retainInvocationHistory: chk('cfg-retainInvocationHistory'),
    invocationMaxStorageMB: num('cfg-invocationMaxStorageMB'),
    invocationRetentionDays: num('cfg-invocationRetentionDays'),
    retainRuntimeLogs: chk('cfg-retainRuntimeLogs'),
    runtimeLogMaxStorageMB: num('cfg-runtimeLogMaxStorageMB'),
    runtimeLogRetentionDays: num('cfg-runtimeLogRetentionDays'),
    rawCaptureEnabled: chk('cfg-rawCaptureEnabled'),
    ownerSaveCaptures: chk('cfg-ownerSaveCaptures'),
    rawCaptureMaxStorageMB: num('cfg-rawCaptureMaxStorageMB'),
    rawCaptureRetentionHours: num('cfg-rawCaptureRetentionHours'),
    cloudflareTunnelEnabled: chk('cfg-cloudflareTunnelEnabled'),
    cloudflareTunnelToken: str('cfg-cloudflareTunnelToken'),
    cloudflareTunnelConnections: num('cfg-cloudflareTunnelConnections'),
    cloudflareTunnelProtocol: str('cfg-cloudflareTunnelProtocol'),
    cloudflaredPath: str('cfg-cloudflaredPath'),
  };
  for (const k of Object.keys(patch)) if (patch[k] === undefined) delete patch[k];
  return patch;
}

// Preserve unsaved settings-form edits (notably the Cloudflare tunnel token) across in-place
// re-renders and view switches, so typed input is never wiped before saving.
function syncSettingsDraft() {
  if (S.view !== 'settings' || !$('cfg-port')) return;
  try { S.settingsDraft = collectSettings(); } catch { /* ignore */ }
}

async function validateTunnelFieldsIfNeeded(patch) {
  if (!patch || !patch.cloudflareTunnelEnabled) return;
  const raw = String(patch.cloudflareTunnelToken || '').trim();
  if (!raw) throw new Error('已启用 Cloudflare 隧道，请先填写隧道 Token');
  const res = await call('validateTunnelToken', { raw });
  if (!res || !res.valid) throw new Error(`隧道 Token 无效：${(res && res.error) || '格式不正确'}`);
}

// ---------------------------------------------------------------------------
// View registry (must come after view function declarations)
// ---------------------------------------------------------------------------

const VIEWS = {
  overview: viewOverview,
  invocations: viewInvocations,
  raw: viewRaw,
  logs: viewLogs,
  accounts: viewAccounts,
  catalog: viewCatalog,
  keys: viewKeys,
  quota: viewQuota,
  theme: viewTheme,
  settings: viewSettings,
};

const AFTER_RENDER = {
  theme: afterRenderTheme,
};

// ---------------------------------------------------------------------------
// Modal helpers
// ---------------------------------------------------------------------------

function openModal({ title, body, foot, wide = false, xwide = false, tutorial = false }) {
  closeModal();
  const root = $('modal-root');
  const cls = ['modal', tutorial ? 'tutorial' : '', xwide ? 'xwide' : wide ? 'wide' : ''].filter(Boolean).join(' ');
  root.innerHTML = `<div class="modal-overlay"><div class="${cls}" role="dialog" aria-modal="true">
    <div class="modal-head"><h2>${esc(title)}</h2><button class="btn ghost icon" data-action="modal-close" title="关闭">×</button></div>
    <div class="modal-body">${body}</div>
    ${foot ? `<div class="modal-foot">${foot}</div>` : ''}
  </div></div>`;
  S.modal = { title };
  const first = root.querySelector('.modal-body input:not([type=hidden]):not([disabled]):not([readonly]):not([type=checkbox]):not([type=radio]), .modal-body textarea, .modal-body select');
  if (first) setTimeout(() => { try { first.focus(); } catch { /* ignore */ } }, 30);
  else {
    const alt = root.querySelector('.modal-body input:not([type=hidden]):not([disabled]), .modal-foot .btn.primary');
    if (alt) setTimeout(() => { try { alt.focus(); } catch { /* ignore */ } }, 30);
  }
}

function closeModal() {
  const root = $('modal-root');
  if (!root) return;
  const had = !!S.modal;
  S.modal = null;
  root.innerHTML = '';
  if (had) renderChrome();
}

function closeModalIfOpen() { if (S.modal) { S.modal = null; $('modal-root').innerHTML = ''; } }

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

function findAccount(id) { return ((S.boot.accounts && S.boot.accounts.accounts) || []).find((a) => a.id === id) || null; }
function findKey(id) { return (S.boot.sharedKeys || []).find((k) => k.id === id) || null; }

// ---------------------------------------------------------------------------
// Theme actions
// ---------------------------------------------------------------------------

async function saveThemeDraft(d, okMsg) {
  const data = await call('updateConfig', { customTheme: d });
  if (isBootPayload(data)) { S.boot = data; await applyTheme(); }
  S.themeDraft = cloneTheme(S.boot.config.customTheme);
  return data;
}

// ---------------------------------------------------------------------------
// Actions (data-action)
// ---------------------------------------------------------------------------

const ACTIONS = {
  'nav': (el) => switchView(el.dataset.goto),
  'goto': (el) => switchView(el.dataset.goto),
  'refresh-view': () => refreshCurrentView(),
  'modal-close': () => closeModal(),
  'tutorial-open': () => openTutorialModal(),

  'copy': async (el) => {
    const ok = await copyText(el.dataset.copy || '');
    toast(ok ? '已复制到剪贴板' : '复制失败，请手动选择复制', ok ? 'ok' : 'error', 1800);
  },
  'copy-el': async (el) => {
    const target = $(el.dataset.target);
    const ok = await copyText(target ? target.textContent : '');
    toast(ok ? '已复制到剪贴板' : '复制失败', ok ? 'ok' : 'error', 1800);
  },
  // ---- service ----
  'svc-start': () => runService(() => call('startService'), '本地服务已启动'),
  'svc-stop': () => runService(() => call('stopService'), '本地服务已停止'),
  'svc-restart': () => runService(() => call('restartService'), '本地服务已重启'),

  // ---- local key ----
  'local-key-save': async () => {
    const el = $('local-key-input');
    const raw = el ? el.value.trim() : '';
    if (raw && !/^[\x21-\x7e]+$/.test(raw)) { toast('访问密钥只能包含可见 ASCII 字符（不含空格）', 'error'); return; }
    const cfg = S.boot.config || {};
    const remoteEnabled = !!(cfg.allowLANAccess || cfg.cloudflareTunnelEnabled);
    if (!raw) {
      if (remoteEnabled) {
        await invoke('updateConfig', { localAPIKey: '' }, { render: true });
        const newKey = (S.boot && S.boot.config && S.boot.config.localAPIKey) || '';
        S.reveal.localKey = true;
        renderAll();
        if (newKey) toast('已开启局域网访问或隧道，密钥不能为空，已自动生成新密钥', 'ok', 4200);
        else toast('访问密钥不能为空', 'error');
        return;
      }
      await invoke('updateConfig', { localAPIKey: '' }, { ok: '已清空访问密钥：仅本机回环地址可免密访问', render: true });
      return;
    }
    await invoke('updateConfig', { localAPIKey: raw }, { ok: '访问密钥已保存' });
  },
  'storage-refresh': async () => {
    await loadStorage();
    renderView();
    toast('存储占用已刷新', 'ok', 1800);
  },
  'local-key-generate': async () => {
    if (!window.confirm('生成新的访问密钥后，使用旧密钥的客户端需要更新配置。继续吗？')) return;
    S.reveal.localKey = true;
    await invoke('generateLocalKey', undefined, { ok: '已生成新的访问密钥，请复制保存' });
  },

  // ---- accounts ----
  'account-login-add': () => openLoginMethodModal(null),
  'account-relogin': (el) => openLoginMethodModal(el.dataset.id),
  'login-browser': (el) => startBrowserLogin(el.dataset.path || '', el.dataset.id || null),
  'login-inapp': (el) => { closeModal(); return doLogin(el.dataset.id || null); },
  'login-browser-pick': async (el) => {
    const id = el.dataset.id || null;
    try {
      const res = await call('pickBrowserFile');
      if (!res || res.cancelled) {
        if (res && res.error) toast(res.error, 'error', 5000);
        return;
      }
      await startBrowserLogin(res.browser ? res.browser.path : '', id);
    } catch (e) { toast(e && e.message ? e.message : String(e), 'error', 5000); }
  },
  'login-browser-cancel': async () => {
    try { await call('cancelBrowserLogin'); } catch { /* ignore */ }
    closeModal();
    toast('已取消登录', 'info', 2500);
  },
  'account-add-empty': () => openAccountAddModal(),
  'account-add-cookies': () => openAccountCookiesModal(null),
  'account-cookies': (el) => openAccountCookiesModal(el.dataset.id),
  'account-edit': (el) => openAccountEditModal(el.dataset.id),
  'account-tier': async (el) => {
    const id = el.dataset.id;
    el.disabled = true;
    try {
      const data = await call('checkAccountTier', { id });
      if (isBootPayload(data)) { S.boot = data; await applyTheme(); }
      const tier = data && data.detectedTier;
      toast(tier ? `检测结果：${tierText(tier)}` : '未能检测到账号等级（请检查登录状态或稍后重试）', tier ? 'ok' : 'error', 4000);
      renderAll();
    } catch (e) { toast(e.message || String(e), 'error', 4500); el.disabled = false; }
  },
  'account-clearcool': (el) => invoke('clearAccountCooldowns', { id: el.dataset.id }, { ok: '已清除该账号的冷却' }),
  'account-clearverify': (el) => invoke('clearVerification', { id: el.dataset.id }, { ok: '已清除验证 / 登录标记' }),
  'clear-all-cooldowns': () => invoke('clearAllCooldowns', undefined, { ok: '已清除全部冷却' }),
  'resume-region': () => invoke('resumeRegionPause', undefined, { ok: '已恢复上游调用' }),
  'account-top': (el) => invoke('moveAccountToTop', { id: el.dataset.id }, { render: true }),
  'account-move': (el) => {
    const list = (S.boot.accounts && S.boot.accounts.accounts) || [];
    const id = el.dataset.id; const dir = Number(el.dataset.dir) || 0;
    const idx = list.findIndex((a) => a.id === id);
    if (idx < 0) return;
    const to = idx + dir;
    if (to < 0 || to >= list.length) return;
    return invoke('moveAccounts', { fromIndices: [idx], toIndex: to }, { render: true });
  },
  'account-delete': async (el) => {
    const a = findAccount(el.dataset.id);
    if (!a) return;
    if (!window.confirm(`删除账号「${a.label}」？该账号保存的 Cookie 与会话信息将被移除，且无法恢复。`)) return;
    await invoke('deleteAccount', { id: a.id }, { ok: `已删除账号「${a.label}」` });
  },

  // ---- modal: account forms ----
  'modal-account-add-empty': async () => {
    const label = ($('m-acc-label') && $('m-acc-label').value.trim()) || '';
    await invoke('addEmptyAccount', { label }, { ok: '账号已创建', render: false });
    closeModal(); renderAll();
  },
  'modal-account-add-cookies': async () => {
    const label = ($('m-acc-label') && $('m-acc-label').value.trim()) || '';
    const rawInput = $('m-acc-cookies') ? $('m-acc-cookies').value : '';
    const authUserIndex = ($('m-acc-authuser') && $('m-acc-authuser').value.trim()) || '0';
    if (!rawInput.trim()) { toast('请粘贴 Cookie 内容', 'error'); return; }
    const data = await invoke('addAccountWithCookies', { label, rawInput, authUserIndex }, { ok: '账号已添加', render: false });
    if (data) { closeModal(); renderAll(); }
  },
  'modal-account-import': async (el) => {
    const id = el.dataset.id;
    const rawInput = $('m-acc-cookies') ? $('m-acc-cookies').value : '';
    const authUserIndex = ($('m-acc-authuser') && $('m-acc-authuser').value.trim()) || undefined;
    if (!rawInput.trim()) { toast('请粘贴 Cookie 内容', 'error'); return; }
    const data = await invoke('importAccountCookies', { id, rawInput, authUserIndex }, { ok: 'Cookie 已更新', render: false });
    if (data) { closeModal(); renderAll(); }
  },
  'modal-account-edit-save': async (el) => {
    const id = el.dataset.id;
    const label = ($('m-acc-label') && $('m-acc-label').value.trim()) || '';
    const authUserIndex = ($('m-acc-authuser') && $('m-acc-authuser').value.trim()) || '';
    const data = await invoke('updateAccountProfile', { id, label, authUserIndex }, { ok: '账号信息已保存', render: false });
    if (data) { closeModal(); renderAll(); }
  },

  // ---- keys ----
  'key-new': () => openKeyModal(null),
  'key-edit': (el) => { const k = findKey(el.dataset.id); if (k) openKeyModal(k); },
  'key-reset': (el) => invoke('resetSharedKeyUsage', { id: el.dataset.id }, { ok: '已重置已用次数' }),
  'key-regen': async (el) => {
    const k = findKey(el.dataset.id);
    if (!k) return;
    if (!window.confirm(`为「${k.label}」重新生成 Key？旧 Key 将立即失效。`)) return;
    const data = await invoke('regenerateSharedKeyCode', { id: el.dataset.id }, { render: false });
    if (data) { closeModalIfOpen(); renderAll(); toast('已生成新 Key，请重新复制保存', 'ok', 3800); }
  },
  'key-delete': async (el) => {
    const k = findKey(el.dataset.id);
    if (!k) return;
    if (!window.confirm(`删除分享 Key「${k.label}」？使用该 Key 的客户端将立即无法访问。`)) return;
    await invoke('deleteSharedKey', { id: el.dataset.id }, { ok: '分享 Key 已删除' });
  },
  'key-expiry-quick': (el) => {
    const input = $('m-key-expires');
    if (!input) return;
    const min = Number(el.dataset.min) || 0;
    if (!min) { input.value = ''; return; }
    input.value = toLocalDatetimeValue(Date.now() + min * 60000);
  },
  'modal-key-save': async (el) => {
    const id = el.dataset.id;
    const draft = collectKeyDraft();
    let data;
    if (id) data = await invoke('updateSharedKey', { id, draft }, { ok: '分享 Key 已更新', render: false });
    else data = await invoke('createSharedKey', draft, { ok: '分享 Key 已创建', render: false });
    if (data) { closeModal(); renderAll(); if (!id) toast('新 Key 已生成，可在列表中复制', 'ok'); }
  },

  // ---- aliases ----
  'alias-save': async (el) => {
    const model = el.dataset.model;
    const input = document.querySelector(`[data-alias-input="${CSS.escape(model)}"]`);
    const alias = input ? input.value.trim() : '';
    await invoke('setModelAlias', { canonical: model, alias }, { ok: alias ? `别名已保存：${alias}` : '已恢复默认名称' });
  },
  'alias-clear': (el) => invoke('clearModelAlias', { canonical: el.dataset.model }, { ok: '已清除别名' }),

  // ---- invocations ----
  'inv-open': (el) => openInvocationModal(el.dataset.id),
  'inv-refresh': () => refreshCurrentView(),
  'inv-clear': async () => {
    if (!window.confirm('清空全部调用记录？此操作不可撤销。')) return;
    await invoke('clearInvocations', undefined, { ok: '调用记录已清空' });
  },

  // ---- raw ----
  'raw-refresh': () => refreshCurrentView(),
  'raw-clear': async () => {
    if (!window.confirm('清空全部原始报文？同时会取消已准备的补发。此操作不可撤销。')) return;
    S.rawDetail = null;
    await invoke('clearRawTraffic', undefined, { ok: '原始报文已清空' });
  },
  'raw-open': async (el) => {
    try {
      const data = await call('getRawTraffic', { id: el.dataset.id });
      if (!data || !data.capture) { toast('找不到该报文（可能已过期或被清理）', 'error'); await loadRawList(); renderAll(); return; }
      openRawDetailModal(data.capture);
    } catch (e) { toast(e.message || String(e), 'error'); }
  },
  'download-el': (el) => {
    const target = $(el.dataset.target);
    if (!target) { toast('找不到要导出的内容', 'error'); return; }
    const name = el.dataset.name || 'gggateway-export';
    const ok = downloadText(`${name}.txt`, target.textContent || '');
    toast(ok ? '已导出为文件（如弹出保存对话框请选择位置）' : '导出失败', ok ? 'ok' : 'error', 3200);
  },
  'raw-round-export': (el) => {
    const c = S.rawDetail;
    if (!c) { toast('请先打开报文详情', 'error'); return; }
    const rounds = Array.isArray(c.upstreamRounds) ? c.upstreamRounds : [];
    const sel = $('raw-round-select');
    const idx = sel ? Math.max(0, Math.min(rounds.length - 1, Number(sel.value) || 0)) : 0;
    const r = rounds[idx];
    if (!r) { toast('该报文没有分轮数据', 'error'); return; }
    const part = el.dataset.part || 'both';
    const num = r.number != null ? r.number : idx + 1;
    const blocks = [];
    if (part === 'request' || part === 'both') {
      let reqText = String(r.wireBody || '');
      if (reqText) { try { reqText = JSON.stringify(JSON.parse(reqText), null, 2); } catch { /* keep raw */ } }
      blocks.push(`===== 第 ${num} 轮 · 上游 Wire 请求体 =====\n${reqText || '（空）'}`);
    }
    if (part === 'response' || part === 'both') {
      blocks.push(`===== 第 ${num} 轮 · 上游响应（SSE / JSON） =====\n${String(r.rawResponse || '') || '（空）'}`);
    }
    const name = `gggateway-${String(c.id || 'capture').slice(0, 8)}-round${num}-${part}.txt`;
    const ok = downloadText(name, blocks.join('\n\n'));
    toast(ok ? `已导出第 ${num} 轮数据` : '导出失败', ok ? 'ok' : 'error', 3200);
  },
  'raw-arm': async (el) => {
    try {
      const data = await call('armReplay', el.dataset.id);
      if (data && data.error) { toast(data.error, 'error', 4200); return; }
      closeModalIfOpen();
      await reloadBoot();
      renderAll();
      toast('补发已就绪：下一次匹配的请求将直接返回该响应', 'ok', 3800);
    } catch (e) { toast(e.message || String(e), 'error'); }
  },
  'raw-cancel-replay': async () => {
    try {
      await call('cancelReplay');
      closeModalIfOpen();
      await reloadBoot();
      renderAll();
      toast('已取消补发', 'ok');
    } catch (e) { toast(e.message || String(e), 'error'); }
  },

  // ---- logs ----
  'logs-refresh': () => refreshCurrentView(),
  'logs-export': async () => {
    try {
      const data = await call('exportLogs');
      const text = (data && data.text) || '';
      if (!text) { toast('当前没有日志可导出', 'error'); return; }
      const ok = downloadText(`gggateway-logs-${Date.now()}.log`, text);
      toast(ok ? '日志已导出（如弹出保存对话框请选择位置）' : '导出失败', ok ? 'ok' : 'error', 3500);
    } catch (e) { toast(e.message || String(e), 'error'); }
  },
  'logs-clear': async () => {
    if (!window.confirm('清空全部运行日志？此操作不可撤销。')) return;
    S.logs = [];
    await invoke('clearLogs', undefined, { ok: '运行日志已清空' });
  },

  // ---- quota ----
  'quota-refresh': () => refreshCurrentView(),
  'quota-export': async () => {
    try {
      const data = await call('exportQuota');
      const text = (data && data.text) || '';
      S.quotaImportText = text;
      const ok = downloadText(`gggateway-quota-${new Date().toISOString().slice(0, 10)}.json`, text, 'application/json;charset=utf-8');
      toast(ok ? '配额 JSON 已导出（并填入下方导入框，方便复制）' : '导出失败', ok ? 'ok' : 'error', 3600);
      renderAll();
    } catch (e) { toast(e.message || String(e), 'error'); }
  },
  'quota-edit': (el) => openQuotaEditModal(el.dataset.model, el.dataset.tier),
  'modal-quota-save': async (el) => {
    const model = el.dataset.model; const tier = el.dataset.tier;
    const parseNum = (id) => {
      const inp = $(id);
      const raw = inp ? inp.value.trim() : '';
      if (raw === '') return -1;
      const n = Math.trunc(Number(raw));
      return Number.isFinite(n) && n > 0 ? Math.min(1e9, n) : -1;
    };
    const maxRequests = parseNum('m-q-req');
    const maxTokens = parseNum('m-q-tok');
    try {
      const data = await call('setQuotaCap', { model, tier, maxRequests, maxTokens });
      if (data && data.quota) S.quota = data.quota;
      closeModalIfOpen();
      await reloadBoot();
      renderAll();
      toast('额度上限已保存', 'ok');
    } catch (e) { toast(e.message || String(e), 'error'); }
  },
  'quota-restore': async (el) => {
    try {
      const data = await call('restoreQuotaDefault', { model: el.dataset.model, tier: el.dataset.tier });
      if (data && data.quota) S.quota = data.quota;
      renderAll();
      toast('已恢复该等级默认上限', 'ok');
    } catch (e) { toast(e.message || String(e), 'error'); }
  },
  'quota-restore-all': async () => {
    if (!window.confirm('恢复全部模型与等级的默认上限？自定义的额度配置将被清除。')) return;
    try {
      const data = await call('restoreAllQuotaDefaults');
      if (data && data.quota) S.quota = data.quota;
      renderAll();
      toast('已全部恢复默认上限', 'ok');
    } catch (e) { toast(e.message || String(e), 'error'); }
  },
  'quota-preview': async () => {
    const ta = $('quota-import-text');
    const text = ta ? ta.value : '';
    S.quotaImportText = text;
    if (!text.trim()) { toast('请先粘贴配额 JSON', 'error'); return; }
    try {
      const data = await call('previewQuotaImport', { text });
      S.quotaPreview = data;
      renderAll();
      if (!data.ok) toast(data.error || '预览失败', 'error', 4200);
    } catch (e) { toast(e.message || String(e), 'error'); }
  },
  'quota-apply': async () => {
    if (!S.quotaPreview || !S.quotaPreview.ok) return;
    try {
      const data = await call('applyQuotaImport');
      if (data && data.quota) S.quota = data.quota;
      S.quotaPreview = null; S.quotaImportText = '';
      await reloadBoot();
      renderAll();
      toast('配额导入已应用', 'ok');
    } catch (e) { toast(e.message || String(e), 'error'); }
  },
  'quota-import-clear': () => { S.quotaImportText = ''; S.quotaPreview = null; renderAll(); },

  // ---- theme ----
  'theme-reload': () => {
    S.themeDraft = cloneTheme(S.boot.config.customTheme);
    renderAll();
    toast('已还原为已保存的主题配置', 'ok', 2000);
  },
  'theme-save': async () => {
    const d = collectThemeForm();
    // Validate hex fields before saving.
    for (const mode of ['light', 'dark']) {
      for (const [field, label] of THEME_FIELDS) {
        const raw = String(d[mode][field] == null ? '' : toHex(d[mode][field]) || '');
        if (raw && !/^#[0-9a-fA-F]{6}$/.test(raw)) {
          toast(`${mode === 'light' ? '浅色' : '深色'}主题「${label}」不是有效的 6 位十六进制颜色`, 'error'); return;
        }
      }
    }
    try {
      await saveThemeDraft(d);
      renderAll();
      toast('主题已保存并应用', 'ok');
    } catch (e) { toast(e.message || String(e), 'error'); }
  },
  'theme-reset': async () => {
    if (!window.confirm('恢复默认主题？将关闭自定义主题并清除自定义颜色、背景图引用（未引用的背景图文件会被清理）。')) return;
    try {
      await saveThemeDraft(cloneTheme(null));
      renderAll();
      toast('已恢复默认主题', 'ok');
    } catch (e) { toast(e.message || String(e), 'error'); }
  },
  'theme-clear-field': (el) => {
    const mode = el.dataset.mode; const field = el.dataset.field;
    const txt = document.querySelector(`[data-theme-field="${mode}.${field}"]`);
    const col = document.querySelector(`[data-theme-color="${mode}.${field}"]`);
    if (txt) txt.value = '';
    if (col) col.value = THEME_DEFAULT_HEX[mode][field];
  },
  'theme-upload': (el) => {
    collectThemeForm();
    S.pendingUploadMode = el.dataset.mode;
    const input = $('hidden-file');
    input.value = '';
    input.click();
  },
  'theme-clear-bg': (el) => {
    const mode = el.dataset.mode;
    const sel = document.querySelector(`[data-theme-bg="${mode}"]`);
    if (sel) sel.value = '';
  },

  // ---- settings ----
  'settings-save': async () => {
    const patch = collectSettings();
    S.busy = true; renderChrome();
    try {
      await validateTunnelFieldsIfNeeded(patch);
      const data = await call('updateConfig', patch);
      if (isBootPayload(data)) { S.boot = data; await applyTheme(); }
      S.settingsDraft = null;
      S.busy = false;
      renderAll();
      toast('设置已保存', 'ok');
    } catch (e) { S.busy = false; renderChrome(); toast(e.message || String(e), 'error', 4500); }
  },
  'settings-reload': () => { S.settingsDraft = null; renderAll(); toast('已重新载入已保存的设置', 'ok', 1800); },
  'tunnel-validate': async () => {
    const ta = $('cfg-cloudflareTunnelToken');
    const out = $('tunnel-token-result');
    const raw = ta ? ta.value : '';
    try {
      const data = await call('validateTunnelToken', { raw });
      if (out) { out.className = 'hint ' + (data.valid ? '' : 'err'); out.textContent = data.valid ? 'Token 格式有效' : `Token 无效：${data.error || ''}`; }
    } catch (e) { if (out) { out.className = 'hint err'; out.textContent = e.message || String(e); } }
  },
  'tunnel-reconnect': async () => {
    // In settings view, apply the current form first so a freshly pasted token / toggle works
    // instead of silently reconnecting with the old (empty) saved config.
    const inSettings = !!$('cfg-port');
    let patch = null;
    let tunnelDirty = false;
    if (inSettings) {
      patch = collectSettings();
      const cfg = S.boot.config || {};
      const norm = (v) => String(v == null ? '' : v).trim();
      tunnelDirty = (!!patch.cloudflareTunnelEnabled !== !!cfg.cloudflareTunnelEnabled)
        || norm(patch.cloudflareTunnelToken) !== norm(cfg.cloudflareTunnelToken)
        || Number(patch.cloudflareTunnelConnections) !== Number(cfg.cloudflareTunnelConnections || 1)
        || norm(patch.cloudflareTunnelProtocol || 'http2') !== norm(cfg.cloudflareTunnelProtocol || 'http2')
        || norm(patch.cloudflaredPath) !== norm(cfg.cloudflaredPath);
    }
    S.busy = true; renderChrome();
    try {
      let data;
      if (inSettings && tunnelDirty) {
        await validateTunnelFieldsIfNeeded(patch);
        data = await call('updateConfig', patch);
        S.settingsDraft = null;
      } else {
        data = await call('reconnectTunnel');
      }
      if (isBootPayload(data)) { S.boot = data; await applyTheme(); }
      S.busy = false;
      renderAll();
      if (inSettings && tunnelDirty) {
        if (!patch.cloudflareTunnelEnabled) toast('隧道设置已保存（已关闭 Cloudflare 隧道）', 'ok');
        else if (S.boot.state && !S.boot.state.isRunning) toast('隧道设置已保存；请先启动本地服务后再连接隧道', 'info', 4000);
        else toast('隧道设置已保存，正在连接', 'ok');
      } else {
        toast('已请求重新连接隧道', 'ok');
      }
    } catch (e) { S.busy = false; renderChrome(); toast(e.message || String(e), 'error', 4500); }
  },
  'open-data-dir': async () => {
    try {
      const data = await call('openDataDir');
      if (data && data.error) toast(`打开失败：${data.error}`, 'error');
    } catch (e) { toast(e.message || String(e), 'error'); }
  },
};

// Special non-ACTIONS handler for reveal (needs scroll preserved)
ACTIONS.reveal = (el) => {
  const k = el.dataset.key;
  S.reveal[k] = !S.reveal[k];
  const content = $('content'); const top = content ? content.scrollTop : 0;
  renderView();
  if (content) content.scrollTop = top;
};

async function runService(fn, okMsg) {
  if (S.busy) return;
  S.busy = true; renderChrome();
  try {
    const data = await fn();
    if (isBootPayload(data)) { S.boot = data; await applyTheme(); }
    S.busy = false;
    renderAll();
    if (okMsg) toast(okMsg, 'ok');
    if (S.boot.state.lastError) toast(`服务错误：${S.boot.state.lastError}`, 'error', 5000);
  } catch (e) {
    S.busy = false; renderChrome();
    toast(e.message || String(e), 'error', 5000);
  }
}

async function doLogin(id) {
  const a = id ? findAccount(id) : null;
  toast(a ? `请在打开的窗口完成「${a.label}」的 Google 登录…` : '请在打开的窗口完成 Google 登录…', 'info', 4000);
  try {
    const res = await call('openLoginWindow', { id: id || null });
    await reloadBoot();
    if (res && res.account) {
      toast(a ? `账号「${res.account.label}」已重新登录` : `已添加账号「${res.account.label}」`, 'ok', 4000);
    } else if (res && res.cancelled) {
      toast(res.error ? `登录未完成：${res.error}` : '已取消登录', res.error ? 'error' : 'info', 4000);
    }
    await refreshCurrentView();
    renderAll();
  } catch (e) {
    toast(e.message || String(e), 'error', 4500);
  }
}

// Login method picker. Google refuses to sign in inside the embedded window, so the user picks one
// of the browsers installed on this machine; the app then reads the cookies through that browser.
async function openLoginMethodModal(id) {
  const a = id ? findAccount(id) : null;
  if (bridge && bridge.isWebAdmin) { return doLogin(id); }
  let browsers = [];
  let err = '';
  try {
    const data = await call('listBrowsers');
    browsers = (data && data.browsers) || [];
  } catch (e) { err = e && e.message ? e.message : String(e); }
  const supported = browsers.filter((b) => b.supported);
  const unsupported = browsers.filter((b) => !b.supported);
  let body = '<p class="hint" style="margin-top:0">Google 会拒绝在应用内嵌的浏览器里登录（提示「此浏览器或应用可能不安全」）。请选择本机已安装的浏览器完成登录，登录完成后应用会<strong>自动读取 Cookie 并保存账号</strong>。</p>';
  if (err) body += `<div class="banner err"><div class="grow">检测本机浏览器失败：${esc(err)}</div></div>`;
  if (!supported.length) {
    body += '<div class="banner warn"><div class="grow">未检测到 Chrome / Edge 等 Chromium 内核浏览器。可点击「选择其他浏览器…」手动指定，或改用「粘贴 Cookie 添加」。</div></div>';
  }
  if (supported.length) {
    body += '<div class="login-browser-list">';
    for (const b of supported) {
      body += `<button class="btn login-browser-item" data-action="login-browser" data-path="${esc(b.path)}" data-name="${esc(b.name)}" data-id="${esc(id || '')}">
        <span class="grow">${esc(b.name)}${b.isDefault ? ' <span class="pill accent">默认</span>' : ''}</span>
        <span class="muted small mono login-browser-path">${esc(b.path)}</span>
      </button>`;
    }
    body += '</div>';
  }
  if (unsupported.length) {
    body += `<p class="hint">已安装但不支持自动读取登录信息：${unsupported.map((b) => esc(b.name)).join('、')}（Firefox / Safari 没有可用的调试协议，请使用 Chrome / Edge，或用「粘贴 Cookie 添加」）。</p>`;
  }
  body += '<p class="hint">提示：登录窗口使用独立的临时浏览器配置，不会影响你平时使用的浏览器数据；登录结束后会自动关闭并清理。</p>';
  openModal({
    title: a ? `重新登录「${a.label}」` : '添加 Google 账号',
    body,
    foot: `<button class="btn" data-action="login-browser-pick" data-id="${esc(id || '')}">选择其他浏览器…</button>
      <button class="btn" data-action="login-inapp" data-id="${esc(id || '')}">应用内窗口登录</button>
      <button class="btn" data-action="modal-close">取消</button>`,
  });
}

async function startBrowserLogin(browserPath, id) {
  const a = id ? findAccount(id) : null;
  openModal({
    title: a ? `重新登录「${a.label}」` : '添加 Google 账号',
    body: `<p class="hint" style="margin-top:0">已打开浏览器窗口，请在<strong>浏览器</strong>中完成 Google 登录。登录成功并跳回 AI Studio 后，应用会自动读取 Cookie、保存账号并关闭浏览器。</p>
      <p class="hint">如果浏览器停在登录页没有自动跳转，请在地址栏手动打开 <span class="kbd">https://aistudio.google.com/</span>。</p>
      <div id="login-status" class="muted small">正在等待登录完成…</div>`,
    foot: '<button class="btn" data-action="login-browser-cancel">取消登录</button>',
  });
  try {
    const res = await call('openBrowserLogin', { id: id || null, browserPath: browserPath || '' });
    closeModalIfOpen();
    await reloadBoot();
    if (res && res.account) {
      toast(a ? `账号「${res.account.label}」已重新登录` : `已添加账号「${res.account.label}」`, 'ok', 4000);
    } else if (res && res.cancelled) {
      toast(res.error ? `登录未完成：${res.error}` : '已取消登录', res.error ? 'error' : 'info', 5000);
    }
    await refreshCurrentView();
    renderAll();
  } catch (e) {
    closeModalIfOpen();
    toast(e && e.message ? e.message : String(e), 'error', 5000);
  }
}

// ---------------------------------------------------------------------------
// Ad-hoc change handlers (data-change) & input handlers
// ---------------------------------------------------------------------------

const CHANGES = {
  'account-enabled': async (el) => {
    const id = el.dataset.id; const enabled = el.checked;
    await invoke('setAccountEnabled', { id, enabled }, { ok: enabled ? '账号已启用' : '账号已停用' });
  },
  'key-enabled': async (el) => {
    const id = el.dataset.id; const enabled = el.checked;
    await invoke('setSharedKeyEnabled', { id, enabled }, { ok: enabled ? 'Key 已启用' : 'Key 已停用' });
  },
  'key-daily-toggle': (el) => {
    const show = !!el.checked;
    for (const id of ['m-key-daily-time-field', 'm-key-daily-mode-field']) {
      const f = $(id);
      if (f) f.style.display = show ? '' : 'none';
    }
  },
  'inv-limit': async (el) => {
    S.filters.invLimit = Number(el.value) || 200;
    await loadInvocations();
    renderAll();
  },
  'logs-level': async (el) => {
    S.filters.logsLevel = el.value || 'all';
    await loadLogs();
    renderAll();
  },
  'logs-category': async (el) => {
    S.filters.logsCategory = el.value || '';
    await loadLogs();
    renderAll();
  },
  'appearance-mode': async (el) => {
    if (!el.checked) return;
    try {
      const data = await call('updateConfig', { appearanceMode: el.value });
      if (isBootPayload(data)) { S.boot = data; await applyTheme(); }
      renderAll();
      toast('外观模式已切换', 'ok', 1800);
    } catch (e) { toast(e.message || String(e), 'error'); }
  },
};

// ---------------------------------------------------------------------------
// Navigation & refresh
// ---------------------------------------------------------------------------

function switchView(name) {
  if (!VIEWS[name]) name = 'overview';
  S.view = name;
  if (name === 'theme') ensureThemeDraft(true);
  if (name === 'quota') { S.quotaPreview = null; }
  loadViewData(name).finally(() => { renderAll(); });
}

async function loadViewData(name) {
  switch (name) {
    case 'overview': await loadRecent(); break;
    case 'invocations': await loadInvocations(); break;
    case 'raw': await loadRawList(); break;
    case 'logs': await loadLogs(); break;
    case 'quota': await loadQuota(); break;
    case 'theme': await loadBgList(); break;
    case 'settings': await loadStorage(); break;
    default: break;
  }
}

async function refreshCurrentView() {
  const content = $('content'); const top = content ? content.scrollTop : 0;
  await loadViewData(S.view);
  if (S.view === 'accounts' || S.view === 'keys' || S.view === 'catalog') { try { await reloadBoot(); } catch { /* ignore */ } }
  renderAll();
  if (content) content.scrollTop = top;
}

function editableFocusedInView() {
  const ae = document.activeElement;
  if (!ae) return false;
  const tag = ae.tagName;
  if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return false;
  return !!(ae.closest && ae.closest('#view'));
}

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------

let polling = false;

function tunnelFingerprint(t) {
  t = t || {};
  return [
    t.phase, t.phaseLabel, t.location, t.error, t.lastMessage,
    t.activeConnections, t.targetConnections, t.connectedSince, t.running ? 1 : 0,
    t.binaryPath, t.detectedBinary, t.detectedVersion, (t.hostnames || []).join(','),
  ].join('|');
}

async function pollOnce() {
  if (polling || !S.boot) return;
  if (document.hidden) return;
  polling = true;
  try {
    const prevTunnelKey = tunnelFingerprint(S.boot.tunnel);
    const data = await call('bootstrap');
    if (!data || !data.config) return;
    const tunnelChanged = tunnelFingerprint(data.tunnel) !== prevTunnelKey;
    S.boot = data;
    applyTheme();
    // Refresh view-specific payloads silently (skip while a modal is open to avoid surprises).
    if (!S.modal) {
      if (S.view === 'overview') await loadRecent();
      else if (S.view === 'invocations') await loadInvocations();
      else if (S.view === 'raw') await loadRawList();
      else if (S.view === 'logs') await loadLogs();
    }
    // decide whether to re-render
    if (S.modal) { renderChrome(); return; }
    if (S.busy || S.dragAccountId) return;
    // Settings is not auto-refreshed while typing, but tunnel status/hostnames must update live
    // (unsaved inputs stay protected by S.settingsDraft).
    const auto = (AUTO_VIEWS.has(S.view) || (S.view === 'settings' && tunnelChanged)) && !editableFocusedInView();
    if (auto) {
      renderChrome();
      renderView();
    } else {
      renderChrome();
    }
  } catch { /* ignore transient errors */ } finally {
    polling = false;
  }
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

document.addEventListener('click', async (ev) => {
  const navEl = ev.target.closest ? ev.target.closest('.nav-item[data-view]') : null;
  if (navEl) { switchView(navEl.dataset.view); return; }
  const el = ev.target.closest ? ev.target.closest('[data-action]') : null;
  if (!el) return;
  if (el.disabled) return;
  const action = el.dataset.action;
  const fn = ACTIONS[action];
  if (!fn) return;
  ev.preventDefault();
  try {
    await fn(el, ev);
  } catch (e) {
    toast(e && e.message ? e.message : String(e), 'error', 4500);
  }
});

document.addEventListener('change', async (ev) => {
  const el = ev.target;
  if (!el || !el.dataset) return;
  if (el.id && el.id.indexOf('cfg-') === 0) syncSettingsDraft();
  if (el.dataset.change) {
    const fn = CHANGES[el.dataset.change];
    if (fn) { try { await fn(el, ev); } catch (e) { toast(e && e.message ? e.message : String(e), 'error', 4500); } }
  }
});

document.addEventListener('input', (ev) => {
  const el = ev.target;
  if (!el || !el.dataset) return;
  if (el.id && el.id.indexOf('cfg-') === 0) syncSettingsDraft();
  if (el.dataset.themeColor) {
    const name = el.dataset.themeColor;
    const txt = document.querySelector(`[data-theme-field="${name}"]`);
    if (txt) txt.value = String(el.value || '').toUpperCase();
  }
  if (el.dataset.opacityLabel) {
    const lbl = $(el.dataset.opacityLabel);
    if (lbl) lbl.textContent = Number(el.value).toFixed(2);
  }
  if (el.dataset.catalogFilter !== undefined) {
    S.filters.catalogQuery = el.value;
    const pos = el.selectionStart;
    renderView();
    const again = $('catalog-filter');
    if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch { /* ignore */ } }
  }
  if (el.id === 'quota-import-text') S.quotaImportText = el.value;
  if (el.id === 'inv-search') {
    S.filters.invQuery = el.value;
    const pos = el.selectionStart;
    renderView();
    const again = $('inv-search');
    if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch { /* ignore */ } }
  }
});

// Collapsible group state (survives polling re-renders).
const viewRoot = $('view');
if (viewRoot) {
  viewRoot.addEventListener('toggle', (ev) => {
    const d = ev.target;
    if (!d || d.tagName !== 'DETAILS' || !d.dataset || !d.dataset.group) return;
    if (d.open) S.openGroups.add(d.dataset.group); else S.openGroups.delete(d.dataset.group);
  }, true);

  // Account drag & drop sorting (drag the handle in the card header).
  const clearDragClasses = () => {
    viewRoot.querySelectorAll('.account-card.dragging, .account-card.drag-over').forEach((c) => c.classList.remove('dragging', 'drag-over'));
  };
  viewRoot.addEventListener('dragstart', (ev) => {
    const handle = ev.target && ev.target.closest ? ev.target.closest('.drag-handle') : null;
    if (!handle) return;
    const card = handle.closest('.account-card');
    if (!card) return;
    S.dragAccountId = card.dataset.dragId || null;
    card.classList.add('dragging');
    try { ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', S.dragAccountId || ''); } catch { /* ignore */ }
  });
  viewRoot.addEventListener('dragover', (ev) => {
    if (!S.dragAccountId) return;
    const card = ev.target && ev.target.closest ? ev.target.closest('.account-card') : null;
    if (!card) return;
    ev.preventDefault();
    try { ev.dataTransfer.dropEffect = 'move'; } catch { /* ignore */ }
    viewRoot.querySelectorAll('.account-card.drag-over').forEach((c) => { if (c !== card) c.classList.remove('drag-over'); });
    if (card.dataset.dragId !== S.dragAccountId) card.classList.add('drag-over');
  });
  viewRoot.addEventListener('drop', async (ev) => {
    if (!S.dragAccountId) return;
    const card = ev.target && ev.target.closest ? ev.target.closest('.account-card') : null;
    if (!card) return;
    ev.preventDefault();
    const fromId = S.dragAccountId;
    S.dragAccountId = null;
    const list = (S.boot.accounts && S.boot.accounts.accounts) || [];
    const fromIdx = list.findIndex((a) => a.id === fromId);
    const toIdx = list.findIndex((a) => a.id === card.dataset.dragId);
    clearDragClasses();
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
    await invoke('moveAccounts', { fromIndices: [fromIdx], toIndex: toIdx }, { render: true });
  });
  viewRoot.addEventListener('dragend', () => { S.dragAccountId = null; clearDragClasses(); });
}

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && S.modal) { ev.preventDefault(); closeModal(); }
});

const hiddenFile = $('hidden-file');
if (hiddenFile) {
  hiddenFile.addEventListener('change', async () => {
    const file = hiddenFile.files && hiddenFile.files[0];
    const mode = S.pendingUploadMode || 'dark';
    S.pendingUploadMode = null;
    if (!file) return;
    if (file.size > 30 * 1024 * 1024) { toast('背景图片不能超过 30 MB', 'error'); return; }
    try {
      const dataBase64 = await fileToBase64(file);
      const res = await call('importThemeBackground', { dataBase64, fileName: file.name });
      if (!res || !res.fileName) throw new Error('上传失败');
      const d = collectThemeForm();
      d[mode].backgroundImage = res.fileName;
      await saveThemeDraft(d);
      await loadBgList();
      renderAll();
      toast('背景图片已上传并保存', 'ok');
    } catch (e) {
      toast(e && e.message ? e.message : String(e), 'error', 4500);
    }
  });
}

try {
  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
    if (S.boot && S.boot.config.appearanceMode === 'system') applyTheme();
  });
} catch { /* ignore */ }

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function init() {
  try {
    const data = await call('bootstrap');
    S.boot = data;
  } catch (e) {
    const view = $('view');
    if (view) view.innerHTML = `<div class="card"><div class="empty"><strong>无法读取应用状态</strong>${esc(e && e.message ? e.message : String(e))}</div></div>`;
    return;
  }
  await applyTheme();
  S.view = 'overview';
  await loadViewData('overview');
  renderAll();
  setInterval(pollOnce, 2000);
  if (bridge.onServiceChanged) {
    bridge.onServiceChanged(() => { pollOnce(); });
  }
}

init();
