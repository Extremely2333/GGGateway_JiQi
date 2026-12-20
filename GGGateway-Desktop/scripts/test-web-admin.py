import json, sys, urllib.request, http.cookiejar

base = 'http://127.0.0.1:18081'
cfg = json.load(open('/data/home/.config/GGGateway_JiQi/config.json'))
key = cfg['localAPIKey']
jar = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))

def post(path, payload):
    req = urllib.request.Request(base + path, data=json.dumps(payload).encode(), headers={'Content-Type': 'application/json'})
    try:
        with op.open(req, timeout=15) as r:
            return r.status, r.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode('utf-8', 'replace')

print('bad login:', post('/__gg/login', {'key': 'wrong'}))
s, b = post('/__gg/login', {'key': key})
print('login:', s, b)
print('cookies:', [c.name for c in jar])
with op.open(base + '/', timeout=10) as r:
    html = r.read().decode('utf-8', 'replace')
    print('page:', r.status, 'title login-page' if '管理后台登录' in html else 'app', 'bridge-injected' if '__gg/bridge.js' in html else 'NO-BRIDGE', 'connect-src-self' if "connect-src 'self'" in html else 'CSP-OLD')
s, b = post('/__gg/api/bootstrap', {'args': None})
d = json.loads(b)
x = d.get('data') or {}
print('bootstrap:', s, d.get('ok'), 'version', x.get('version'), 'running', (x.get('state') or {}).get('isRunning'), 'accounts', len((x.get('accounts') or {}).get('accounts', [])), 'keys', len(x.get('sharedKeys') or []), 'catalogModels', len((x.get('catalog') or {}).get('models', [])))
# read-only calls used by the UI
for name, args in [('logs', {'level': 'all', 'category': '', 'limit': 50}), ('invocations', {'limit': 8}), ('quota', None), ('storageUsage', None), ('listThemeBackgrounds', None), ('rawTrafficList', None), ('exportLogs', None)]:
    s, b = post('/__gg/api/' + name, {'args': args})
    try:
        j = json.loads(b)
        ok = j.get('ok')
        t = type(j.get('data')).__name__
    except Exception:
        ok, t = 'non-json', len(b)
    print('api', name, s, ok, t)
print('bridge js:', op.open(base + '/__gg/bridge.js', timeout=10).status)
