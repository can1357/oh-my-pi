#!/usr/bin/env sh
# Install prebuilt Android Bionic `bun`, `pi_natives.android-arm64.node`, and
# the `oh-my-pi` JS/TS bundle into Termux (~/.local/bin and ~/.omp).
#
# Usage:
#   sh scripts/android-termux/install-termux.sh /path/to/artifacts-dir
set -eu

ARTIFACT_DIR="${1:-}"
if [ -z "$ARTIFACT_DIR" ] || [ ! -d "$ARTIFACT_DIR" ]; then
  echo "Usage: sh scripts/android-termux/install-termux.sh <artifacts-dir>" >&2
  echo "Expected files inside <artifacts-dir>:" >&2
  echo "  - bun-v*-android-arm64.xz (or bun-v*-android-arm64)" >&2
  echo "  - pi_natives.android-arm64.node.xz (or pi_natives.android-arm64.node)" >&2
  echo "  - omp-js-bundle-*.tar.xz" >&2
  exit 2
fi

BIN_DIR="${HOME}/.local/bin"
OMP_DIR="${HOME}/.omp"
APP_DIR="${OMP_DIR}/app"
LAUNCH_DIR="${OMP_DIR}/.dev-cwd"
mkdir -p "$BIN_DIR" "$APP_DIR" "$LAUNCH_DIR"

TMP_BUN=""
TMP_NODE=""
cleanup() {
  if [ -n "$TMP_BUN" ]; then
    rm -f "$TMP_BUN"
  fi
  if [ -n "$TMP_NODE" ]; then
    rm -f "$TMP_NODE"
  fi
}
trap cleanup EXIT HUP INT TERM

BUN_XZ="$(ls "$ARTIFACT_DIR"/bun-v*-android-arm64.xz 2>/dev/null | head -n 1 || true)"
BUN_RAW="$(ls "$ARTIFACT_DIR"/bun-v*-android-arm64 2>/dev/null | head -n 1 || true)"
NODE_XZ="${ARTIFACT_DIR}/pi_natives.android-arm64.node.xz"
NODE_RAW="${ARTIFACT_DIR}/pi_natives.android-arm64.node"
BUNDLE_TAR="$(ls "$ARTIFACT_DIR"/omp-js-bundle-*.tar.xz 2>/dev/null | head -n 1 || true)"

if [ -z "$BUN_XZ" ] && [ -z "$BUN_RAW" ]; then
  echo "ERROR: No bun-v*-android-arm64(.xz) found in $ARTIFACT_DIR" >&2
  exit 1
fi
if [ ! -f "$NODE_XZ" ] && [ ! -f "$NODE_RAW" ]; then
  echo "ERROR: No pi_natives.android-arm64.node(.xz) found in $ARTIFACT_DIR" >&2
  exit 1
fi
if [ -z "$BUNDLE_TAR" ]; then
  echo "ERROR: No omp-js-bundle-*.tar.xz found in $ARTIFACT_DIR" >&2
  exit 1
fi

# Extract version from omp-js-bundle-<version>.tar.xz
OMP_VERSION="$(basename "$BUNDLE_TAR" | sed 's/^omp-js-bundle-//; s/\.tar\.xz$//')"
NATIVES_VERSION_DIR="${OMP_DIR}/natives/${OMP_VERSION}"
mkdir -p "$NATIVES_VERSION_DIR"

if [ -f "${ARTIFACT_DIR}/SHA256SUMS.txt" ]; then
  echo "=== Verifying available files against SHA256SUMS.txt ==="
  (
    cd "$ARTIFACT_DIR"
    grep -v '^#' SHA256SUMS.txt | while read -r hash fname; do
      [ -n "$fname" ] && [ -f "$fname" ] && printf '%s  %s\n' "$hash" "$fname"
    done | sha256sum -c -
  )
fi

echo "=== [1/5] Installing bun -> ${BIN_DIR}/bun ==="
TMP_BUN="${BIN_DIR}/.bun.tmp.$$"
if [ -n "$BUN_XZ" ]; then
  xz -dc "$BUN_XZ" > "$TMP_BUN"
else
  cp "$BUN_RAW" "$TMP_BUN"
fi
chmod 755 "$TMP_BUN"
mv -f "$TMP_BUN" "${BIN_DIR}/bun"
TMP_BUN=""

echo "=== [2/5] Installing pi_natives.android-arm64.node -> ${NATIVES_VERSION_DIR}/ ==="
TMP_NODE="${NATIVES_VERSION_DIR}/.pi_natives.android-arm64.node.tmp.$$"
if [ -f "$NODE_XZ" ]; then
  xz -dc "$NODE_XZ" > "$TMP_NODE"
else
  cp "$NODE_RAW" "$TMP_NODE"
fi
chmod 755 "$TMP_NODE"
mv -f "$TMP_NODE" "${NATIVES_VERSION_DIR}/pi_natives.android-arm64.node"
TMP_NODE=""

echo "=== [3/5] Unpacking $(basename "$BUNDLE_TAR") -> ${APP_DIR}/ ==="
rm -rf "${APP_DIR}/omp_js_bundle"
tar -xf "$BUNDLE_TAR" -C "$APP_DIR"

echo "=== [4/5] Symlinking native addon into bundle nativeDir ==="
BUNDLE_NATIVE_DIR="${APP_DIR}/omp_js_bundle/chunks/packages/coding-agent/native"
mkdir -p "$BUNDLE_NATIVE_DIR"
ln -sfn "${NATIVES_VERSION_DIR}/pi_natives.android-arm64.node" \
  "${BUNDLE_NATIVE_DIR}/pi_natives.android-arm64.node"

echo "=== [5/5] Installing restore-cwd.js and ${BIN_DIR}/omp launcher ==="
cat > "${APP_DIR}/restore-cwd.js" << 'EOF'
if (process.env.OMP_LAUNCH_CWD) {
  try {
    process.chdir(process.env.OMP_LAUNCH_CWD);
  } catch {}
  delete process.env.OMP_LAUNCH_CWD;
}
EOF

ENTRY="${APP_DIR}/omp_js_bundle/packages/coding-agent/src/cli.js"
if [ ! -f "$ENTRY" ]; then
  ENTRY="$(find "${APP_DIR}/omp_js_bundle" -type f -name 'cli.js' | head -n 1)"
fi

cat > "${BIN_DIR}/omp" << EOF
#!/bin/sh
set -e
OMP_LAUNCH_CWD="\$PWD"
export OMP_LAUNCH_CWD
export PI_NATIVES_DIR="\${HOME}/.omp/natives"
LAUNCH_DIR="\${OMP_DEV_LAUNCH_DIR:-\${HOME}/.omp/.dev-cwd}"
[ -d "\$LAUNCH_DIR" ] || mkdir -p "\$LAUNCH_DIR"
cd "\$LAUNCH_DIR"
exec "\${HOME}/.local/bin/bun" --preload "\${HOME}/.omp/app/restore-cwd.js" "${ENTRY}" "\$@"
EOF
chmod 755 "${BIN_DIR}/omp"

echo "=== Running smoke tests ==="
"${BIN_DIR}/bun" --version
"${BIN_DIR}/omp" --version
"${BIN_DIR}/omp" bash -c 'echo "omp-shell OK on $(uname -m)"'
"${BIN_DIR}/bun" -e "const m = require('${NATIVES_VERSION_DIR}/pi_natives.android-arm64.node'); console.log('NAPI_EXPORTS=' + Object.keys(m).length);"

echo ""
echo "Installed bun and omp into ${BIN_DIR}."
echo "Ensure ${BIN_DIR} is on your PATH: export PATH=\"\$HOME/.local/bin:\$PATH\""
