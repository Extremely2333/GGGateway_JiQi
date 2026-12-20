'use strict';
// Preload — exposes a narrow, typed-ish IPC bridge to the renderer as window.gg.

const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = [
  'bootstrap', 'startService', 'stopService', 'restartService', 'updateConfig',
  'generateLocalKey', 'validateTunnelToken', 'reconnectTunnel', 'openDataDir',
  'addEmptyAccount', 'addAccountWithCookies', 'importAccountCookies', 'updateAccountProfile',
  'deleteAccount', 'setAccountEnabled', 'moveAccountToTop', 'moveAccounts',
  'clearAccountCooldowns', 'clearAllCooldowns', 'clearVerification', 'checkAccountTier',
  'resumeRegionPause', 'openLoginWindow',
  'listBrowsers', 'pickBrowserFile', 'openBrowserLogin', 'cancelBrowserLogin',
  'createSharedKey', 'updateSharedKey', 'deleteSharedKey', 'resetSharedKeyUsage',
  'regenerateSharedKeyCode', 'setSharedKeyEnabled',
  'setModelAlias', 'clearModelAlias',
  'logs', 'exportLogs', 'clearLogs',
  'invocations', 'clearInvocations',
  'rawTrafficList', 'getRawTraffic', 'getRawTrafficByInvocation', 'clearRawTraffic', 'armReplay', 'cancelReplay',
  'quota', 'setQuotaCap', 'restoreQuotaDefault', 'restoreAllQuotaDefaults', 'exportQuota',
  'previewQuotaImport', 'applyQuotaImport',
  'importThemeBackground', 'getThemeBackground', 'listThemeBackgrounds', 'deleteThemeBackground', 'themeCss',
  'storageUsage',
];

const api = {};
for (const name of CHANNELS) {
  api[name] = (args) => ipcRenderer.invoke(`gg:${name}`, args);
}

api.onServiceChanged = (callback) => {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => { try { callback(payload); } catch { /* ignore */ } };
  ipcRenderer.on('gg:service-changed', listener);
  return () => ipcRenderer.removeListener('gg:service-changed', listener);
};
api.platform = process.platform;
api.isWebAdmin = false;
api.versions = { electron: process.versions.electron || '', chrome: process.versions.chrome || '', node: process.versions.node || '' };

contextBridge.exposeInMainWorld('gg', api);
