'use strict';
// Optional upstream HTTP(S) proxy for Node-side requests.
//
// config.upstreamProxyHint holds "host:port" or a full URL ("http://user:pass@host:port"). When it is
// empty every request goes out directly (the previous behaviour). When it is set, HTTPS requests are
// tunnelled through the proxy with CONNECT, so no third-party dependency is required.

const http = require('http');
const https = require('https');
const tls = require('tls');

let configProvider = () => ({});

function configureProxy(provider) {
  if (typeof provider === 'function') configProvider = provider;
}

function proxyURL() {
  let cfg = null;
  try { cfg = configProvider(); } catch { cfg = null; }
  const raw = String((cfg && cfg.upstreamProxyHint) || '').trim();
  if (!raw) return null;
  let u = null;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!u.hostname) return null;
  return u;
}

function proxyAuthorization(u) {
  if (!u.username) return null;
  const user = decodeURIComponent(u.username || '');
  const pass = decodeURIComponent(u.password || '');
  return 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
}

class ProxyTunnelAgent extends https.Agent {
  constructor(proxy, options = {}) {
    super(Object.assign({ keepAlive: false }, options));
    this.proxy = proxy;
  }

  createConnection(options, callback) {
    const proxy = this.proxy;
    const targetHost = options.host || options.hostname;
    const targetPort = options.port || 443;
    const headers = { host: `${targetHost}:${targetPort}` };
    const auth = proxyAuthorization(proxy);
    if (auth) headers['proxy-authorization'] = auth;
    const connectReq = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: options.timeout || 30000,
    });
    let settled = false;
    const done = (err, socket) => {
      if (settled) return;
      settled = true;
      if (err) { try { connectReq.destroy(); } catch { /* ignore */ } }
      callback(err, socket);
    };
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        done(new Error(`代理 CONNECT 失败：HTTP ${res.statusCode}`));
        return;
      }
      const secured = tls.connect({
        socket,
        servername: options.servername || targetHost,
        ALPNProtocols: ['http/1.1'],
      });
      secured.once('error', (e) => done(e));
      secured.once('secureConnect', () => done(null, secured));
    });
    connectReq.on('timeout', () => { done(new Error('代理连接超时')); });
    connectReq.on('error', (e) => done(e));
    connectReq.end();
  }
}

// Returns an https.Agent when a proxy is configured, otherwise undefined (default behaviour).
function agentForHTTPS() {
  const p = proxyURL();
  if (!p) return undefined;
  return new ProxyTunnelAgent(p);
}

function headerValue(headers, name) {
  const lower = String(name).toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function makeResponse(status, headers, buffer) {
  const normalized = {};
  for (const [k, v] of Object.entries(headers || {})) normalized[k.toLowerCase()] = v;
  const setCookies = normalized['set-cookie'] == null
    ? []
    : (Array.isArray(normalized['set-cookie']) ? normalized['set-cookie'] : [normalized['set-cookie']]);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => {
        const v = headerValue(normalized, name);
        return v == null ? null : (Array.isArray(v) ? v.join(', ') : String(v));
      },
      getSetCookie: () => setCookies.slice(),
      entries: () => Object.entries(normalized).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v]),
    },
    arrayBuffer: async () => {
      const out = Buffer.from(buffer);
      return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
    },
    text: async () => Buffer.from(buffer).toString('utf8'),
  };
}

function requestOnce(url, method, headers, body, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = https.request({
      host: target.hostname,
      port: target.port ? Number(target.port) : 443,
      path: `${target.pathname}${target.search}`,
      method,
      headers: Object.assign({}, headers),
      agent: agentForHTTPS(),
      signal,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, buffer: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('请求超时')); });
    req.on('error', reject);
    if (body != null && body.length) req.write(body);
    req.end();
  });
}

// fetch() compatible helper: uses the global fetch when no proxy is configured, otherwise tunnels the
// request through the proxy (redirects handled manually, matching fetch's 'manual' / 'follow').
async function proxyFetch(input, init = {}) {
  const p = proxyURL();
  if (!p) return fetch(input, init);
  let url = String(input);
  const method = String(init.method || 'GET').toUpperCase();
  const headers = {};
  for (const [k, v] of Object.entries(init.headers || {})) headers[k] = v;
  let body = init.body == null ? null : Buffer.from(init.body);
  const redirect = init.redirect || 'follow';
  const signal = init.signal || null;
  const timeoutMs = 30000;
  for (let hop = 0; hop < 6; hop++) {
    const res = await requestOnce(url, method, headers, body, signal, timeoutMs);
    if (res.status >= 300 && res.status < 400 && redirect === 'follow') {
      const location = headerValue(res.headers, 'location');
      if (!location) return makeResponse(res.status, res.headers, res.buffer);
      url = new URL(location, url).toString();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        // Match fetch: 301/302/303 turn POST into GET.
        return requestOnce(url, 'GET', headers, null, signal, timeoutMs)
          .then((r) => makeResponse(r.status, r.headers, r.buffer));
      }
      continue;
    }
    return makeResponse(res.status, res.headers, res.buffer);
  }
  throw new Error('重定向次数过多');
}

module.exports = { configureProxy, proxyURL, agentForHTTPS, proxyFetch };
