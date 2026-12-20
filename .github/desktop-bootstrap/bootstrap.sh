#!/usr/bin/env bash
# 引导脚本：仓库里还没有 GGGateway-Desktop/ 时，从官方 v0.1.4 源码包还原出 v0.1.5 源码树。
# 只用于首次入库；之后的构建直接使用仓库里的 GGGateway-Desktop/。
set -euo pipefail

if [ -f GGGateway-Desktop/package.json ]; then
  echo "bootstrap: GGGateway-Desktop already present in repository, skip"
  exit 0
fi

BASE_URL="https://github.com/Extremely2333/GGGateway_JiQi/releases/download/desktop-v0.1.4/GGGateway-Desktop-linux-src-v0.1.4.tar.gz"
TMP_DIR=".bootstrap-tmp"
rm -rf "${TMP_DIR}" && mkdir -p "${TMP_DIR}"
echo "bootstrap: downloading base source from ${BASE_URL}"
curl -fsSL --retry 3 -o "${TMP_DIR}/base.tar.gz" "${BASE_URL}"
tar -xzf "${TMP_DIR}/base.tar.gz" -C "${TMP_DIR}"
mv "${TMP_DIR}/GGGateway-Desktop" ./GGGateway-Desktop
rm -rf "${TMP_DIR}"

echo "bootstrap: normalizing line endings"
find GGGateway-Desktop -type f \( -name '*.js' -o -name '*.json' -o -name '*.md' -o -name '*.html' -o -name '*.css' -o -name '*.py' -o -name '*.gitignore' \) -print0 | xargs -0 sed -i 's/\r$//'

echo "bootstrap: applying patches/desktop-v0.1.5.patch"
(cd GGGateway-Desktop && git apply --whitespace=nowarn ../patches/desktop-v0.1.5.patch)

echo "bootstrap: overlaying v0.1.5 files"
cp -r .github/desktop-bootstrap/overlay/. GGGateway-Desktop/

echo "bootstrap: applying metadata"
node .github/desktop-bootstrap/apply-meta.js

echo "bootstrap: done"
node -p "'version=' + require('./GGGateway-Desktop/package.json').version"
