'use strict';
// ProxyConfig defaults & normalization (AppModels.swift ProxyConfig) + custom theme profiles.

const localkey = require('./gateway/localkey');

const THEME_PROFILE_FIELDS = ['accentHex', 'backgroundHex', 'surfaceHex', 'textHex', 'secondaryTextHex'];

function defaultThemeProfile() {
  return {
    accentHex: null, backgroundHex: null, surfaceHex: null, textHex: null, secondaryTextHex: null,
    backgroundImage: '', backgroundImageOpacity: 1.0,
  };
}

function normalizeThemeProfile(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = defaultThemeProfile();
  for (const k of THEME_PROFILE_FIELDS) {
    const v = src[k];
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = (Math.trunc(v) & 0xffffff) >>> 0;
    else if (typeof v === 'string' && /^#?[0-9a-fA-F]{6}$/.test(v.trim())) out[k] = parseInt(v.trim().replace('#', ''), 16) >>> 0;
    else out[k] = null;
  }
  let imageName = String(src.backgroundImage || '').trim();
  const segs = imageName.split(/[\\/]/).filter(Boolean);
  imageName = segs.length ? segs[segs.length - 1] : '';
  imageName = Array.from(imageName).slice(0, 128).join('');
  if (imageName === '.' || imageName === '..') imageName = '';
  out.backgroundImage = imageName;
  const op = Number(src.backgroundImageOpacity);
  out.backgroundImageOpacity = Number.isFinite(op) ? Math.min(1, Math.max(0, op)) : 1.0;
  return out;
}

function normalizeTheme(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: !!src.enabled,
    light: normalizeThemeProfile(src.light),
    dark: normalizeThemeProfile(src.dark),
  };
}

function defaultConfig() {
  return {
    port: 18080,
    bindIPv6Loopback: true,
    allowLANAccess: false,
    compatibleRoutes: true,
    sseKeepaliveEnabled: true,
    tunnelPreHeaderKeepaliveEnabled: true,
    preHeaderKeepaliveDelayMs: 12000,
    preHeaderKeepaliveScope: 'tunnel',
    sessionRotateEnabled: true,
    sessionRotateIntervalMinutes: 30,
    cloudflareTunnelEnabled: false,
    cloudflareTunnelConnections: 1,
    cloudflareTunnelProtocol: 'http2',
    cloudflareTunnelToken: '',
    cloudflaredPath: '',
    autoStart: true,
    localAPIKey: '',
    keepAliveEnabled: true,
    keepAliveMode: 'silentAudio',
    retainInvocationHistory: true,
    invocationMaxStorageMB: 100,
    invocationRetentionDays: 30,
    retainRuntimeLogs: true,
    runtimeLogMaxStorageMB: 100,
    runtimeLogRetentionDays: 30,
    rawCaptureEnabled: false,
    ownerSaveCaptures: true,
    rawCaptureMaxStorageMB: 200,
    rawCaptureRetentionHours: 168,
    routingStrategy: 'fill-first',
    autoRetryEnabled: false,
    autoRetryCount: 1,
    autoRetryIntervalMilliseconds: 5000,
    maxActiveWebViews: 2,
    signerMode: 'waa-bridge',
    appearanceMode: 'system',
    modelAliases: {},
    customTheme: normalizeTheme(null),
    upstreamProxyHint: '',
  };
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function normalizeAliases(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const models = require('./gateway/models');
  for (const [k, v] of Object.entries(raw)) {
    const canonical = models.canonicalUpstreamModel(k);
    const alias = models.normalizeAlias(v);
    if (canonical && alias) out[canonical] = alias;
  }
  return out;
}

function normalizeConfig(raw) {
  const base = defaultConfig();
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = Object.assign({}, base, src);
  out.port = clampInt(out.port, 1, 65535, base.port);
  out.cloudflareTunnelConnections = clampInt(out.cloudflareTunnelConnections, 1, 4, 1);
  // v0.1.4: QUIC (UDP) is throttled/blocked on many networks; default to HTTP/2 (TCP).
  out.cloudflareTunnelProtocol = ['http2', 'quic', 'auto'].includes(String(out.cloudflareTunnelProtocol || '').trim().toLowerCase())
    ? String(out.cloudflareTunnelProtocol).trim().toLowerCase() : 'http2';
  out.autoRetryCount = clampInt(out.autoRetryCount, 1, 5, 1);
  out.autoRetryIntervalMilliseconds = clampInt(out.autoRetryIntervalMilliseconds, 0, 60000, 5000);
  out.maxActiveWebViews = clampInt(out.maxActiveWebViews, 1, 4, 2);
  out.invocationMaxStorageMB = Math.max(1, clampInt(out.invocationMaxStorageMB, 1, 100000, 100));
  out.invocationRetentionDays = Math.max(1, clampInt(out.invocationRetentionDays, 1, 3650, 30));
  out.runtimeLogMaxStorageMB = Math.max(1, clampInt(out.runtimeLogMaxStorageMB, 1, 100000, 100));
  out.runtimeLogRetentionDays = Math.max(1, clampInt(out.runtimeLogRetentionDays, 1, 3650, 30));
  out.rawCaptureMaxStorageMB = Math.max(1, clampInt(out.rawCaptureMaxStorageMB, 1, 100000, 200));
  out.rawCaptureRetentionHours = Math.max(1, clampInt(out.rawCaptureRetentionHours, 1, 24 * 3650, 168));
  out.bindIPv6Loopback = !!out.bindIPv6Loopback;
  out.allowLANAccess = !!out.allowLANAccess;
  out.compatibleRoutes = out.compatibleRoutes !== false;
  out.sseKeepaliveEnabled = out.sseKeepaliveEnabled !== false;
  out.tunnelPreHeaderKeepaliveEnabled = out.tunnelPreHeaderKeepaliveEnabled !== false;
  out.preHeaderKeepaliveDelayMs = clampInt(out.preHeaderKeepaliveDelayMs, 5000, 30000, 12000);
  out.preHeaderKeepaliveScope = ['tunnel', 'all', 'off'].includes(out.preHeaderKeepaliveScope) ? out.preHeaderKeepaliveScope : 'tunnel';
  out.sessionRotateEnabled = out.sessionRotateEnabled !== false;
  out.sessionRotateIntervalMinutes = clampInt(out.sessionRotateIntervalMinutes, 10, 90, 30);
  out.cloudflareTunnelEnabled = !!out.cloudflareTunnelEnabled;
  out.keepAliveEnabled = out.keepAliveEnabled !== false;
  out.retainInvocationHistory = out.retainInvocationHistory !== false;
  out.retainRuntimeLogs = out.retainRuntimeLogs !== false;
  out.rawCaptureEnabled = !!out.rawCaptureEnabled;
  out.ownerSaveCaptures = out.ownerSaveCaptures !== false;
  out.autoRetryEnabled = !!out.autoRetryEnabled;
  out.routingStrategy = out.routingStrategy === 'round-robin' ? 'round-robin' : 'fill-first';
  out.signerMode = out.signerMode === 'full-page' ? 'full-page' : 'waa-bridge';
  out.appearanceMode = ['system', 'light', 'dark'].includes(out.appearanceMode) ? out.appearanceMode : 'system';
  out.keepAliveMode = typeof out.keepAliveMode === 'string' && out.keepAliveMode ? out.keepAliveMode : 'silentAudio';
  out.localAPIKey = localkey.normalized(out.localAPIKey);
  out.cloudflareTunnelToken = String(out.cloudflareTunnelToken || '').trim();
  out.cloudflaredPath = String(out.cloudflaredPath || '').trim();
  out.autoStart = out.autoStart !== false;
  out.modelAliases = normalizeAliases(out.modelAliases);
  out.customTheme = normalizeTheme(out.customTheme);
  out.upstreamProxyHint = String(out.upstreamProxyHint || '');
  return out;
}

function themeProfileCssHex(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return '#' + ((Math.trunc(v) & 0xffffff) >>> 0).toString(16).padStart(6, '0');
}

module.exports = { defaultConfig, normalizeConfig, normalizeTheme, normalizeThemeProfile, defaultThemeProfile, themeProfileCssHex, THEME_PROFILE_FIELDS };
