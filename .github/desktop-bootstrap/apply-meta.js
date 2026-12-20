'use strict';
// Bootstrap helper: turns the official desktop v0.1.4 source tree into the v0.1.5 tree.
// Run from the repository root: node .github/desktop-bootstrap/apply-meta.js
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const DESKTOP = path.join(ROOT, 'GGGateway-Desktop');
const OVERLAY = path.join(ROOT, '.github', 'desktop-bootstrap', 'overlay');
const SNIPPETS = path.join(ROOT, '.github', 'desktop-bootstrap', 'snippets');
const VERSION = '0.1.5';

function read(p) { return fs.readFileSync(p, 'utf8'); }
function write(p, s) { fs.writeFileSync(p, s); }
function mustReplace(text, from, to, label) {
  if (!text.includes(from)) throw new Error(`apply-meta: marker not found for ${label}`);
  return text.replace(from, to);
}

// ---------- 1. overlay files (new scripts / report) ----------
function copyOverlay(rel) {
  const src = path.join(OVERLAY, rel);
  const dst = path.join(DESKTOP, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}
copyOverlay('scripts/test-content-digest.js');
copyOverlay('FIX_REPORT.md');

// ---------- 2. package.json / package-lock.json ----------
const pkgPath = path.join(DESKTOP, 'package.json');
const pkg = JSON.parse(read(pkgPath));
pkg.version = VERSION;
pkg.scripts.test = 'node scripts/test-content-digest.js && node scripts/test-local-server.js && node scripts/test-controller.js && node scripts/test-browser-login.js';
pkg.build.nsis = Object.assign({}, pkg.build.nsis, { artifactName: 'GGGateway_JiQi.Setup.${version}.${ext}' });
pkg.build.portable = { artifactName: 'GGGateway_JiQi.${version}.${ext}' };
pkg.build.linux = Object.assign({}, pkg.build.linux, { artifactName: 'GGGateway_JiQi-${version}-${arch}.${ext}' });
pkg.build.appImage = { artifactName: 'GGGateway_JiQi-${version}-${arch}.${ext}' };
pkg.build.deb = { artifactName: 'gggateway-jiqi_${version}_${arch}.${ext}' };
write(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

const lockPath = path.join(DESKTOP, 'package-lock.json');
const lock = JSON.parse(read(lockPath));
lock.version = VERSION;
if (lock.packages && lock.packages['']) lock.packages[''].version = VERSION;
write(lockPath, JSON.stringify(lock, null, 2) + '\n');

// ---------- 3. desktop README ----------
let readme = read(path.join(DESKTOP, 'README.md'));
readme = mustReplace(readme, '· `桌面版 v0.1.4`', '· `桌面版 v' + VERSION + '`', 'desktop README badge');
const desktopChangelog = read(path.join(SNIPPETS, 'DESKTOP_CHANGELOG.md'));
readme = mustReplace(readme, '### 桌面版 v0.1.4 更新（2026-12-19）', desktopChangelog + '### 桌面版 v0.1.4 更新（2026-12-19）', 'desktop README changelog');
const testBullet = read(path.join(SNIPPETS, 'DESKTOP_TEST_BULLET.md'));
readme = mustReplace(readme, '- `scripts/test-local-server.js`：不依赖 Electron', testBullet + '- `scripts/test-local-server.js`：不依赖 Electron', 'desktop README test bullet');
const verifyBlock = read(path.join(SNIPPETS, 'DESKTOP_VERIFY.md'));
readme = mustReplace(readme, '> 说明：以上安装包未做代码签名', verifyBlock + '> 说明：以上安装包未做代码签名', 'desktop README verify block');
readme = readme.replace('（桌面版 v0.1.4）', '（桌面版 v' + VERSION + '）');
write(path.join(DESKTOP, 'README.md'), readme);

// ---------- 4. repository root README ----------
const rootReadmePath = path.join(ROOT, 'README.md');
if (fs.existsSync(rootReadmePath)) {
  let root = read(rootReadmePath);
  const rootChangelog = read(path.join(SNIPPETS, 'ROOT_CHANGELOG.md'));
  if (!root.includes('桌面版 v' + VERSION + ' 更新')) {
    root = mustReplace(root, '### 14. 桌面版 v0.1.4 更新（Windows / Linux）', rootChangelog + '### 14. 桌面版 v0.1.4 更新（Windows / Linux）', 'root README changelog');
  }
  const lines = root.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('  - **Windows 桌面版**')) {
      lines[i] = '  - **Windows 桌面版**：下载 `GGGateway_JiQi.Setup.0.1.5.exe`（安装版）或 `GGGateway_JiQi.0.1.5.exe`（便携版），支持 Windows 10/11；安装包已内置 `cloudflared.exe`。';
    }
    if (lines[i].startsWith('  - **Linux 桌面版**')) {
      lines[i] = '  - **Linux 桌面版**：下载 `GGGateway_JiQi-0.1.5-x86_64.AppImage`（便携版）或 `gggateway-jiqi_0.1.5_amd64.deb`（Debian / Ubuntu 安装包）；也可下载 `GGGateway-Desktop-linux-src-v0.1.5.tar.gz` 在 Linux 上执行 `npm install && npm run dist:linux` 构建（Linux 端会自动查找系统 cloudflared 或自动下载到数据目录 `bin/`）。';
    }
  }
  write(rootReadmePath, lines.join('\n'));
}

console.log('apply-meta: desktop source is now v' + VERSION);
