#!/usr/bin/env sh
# Install prebuilt Android Bionic `bun`, `pi_natives.android-arm64.node`, and
# the `oh-my-pi` JS/TS bundle into Termux (~/.local/bin and ~/.omp).
#
# Usage:
#   sh scripts/android-termux/install-termux.sh [--skip-verify] /path/to/artifacts-dir
set -eu

SKIP_VERIFY=0
ARTIFACT_DIR=""

usage() {
  echo "Usage: sh scripts/android-termux/install-termux.sh [--skip-verify] <artifacts-dir>" >&2
  echo "Expected files inside <artifacts-dir>:" >&2
  echo "  - SHA256SUMS.txt (required unless --skip-verify is passed)" >&2
  echo "  - bun-v*-android-arm64.xz (or bun-v*-android-arm64)" >&2
  echo "  - pi_natives.android-arm64.node.xz (or pi_natives.android-arm64.node)" >&2
  echo "  - omp-js-bundle-*.tar.xz" >&2
}

for arg in "$@"; do
  case "$arg" in
    --skip-verify)
      SKIP_VERIFY=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "ERROR: Unknown option: $arg" >&2
      usage
      exit 2
      ;;
    *)
      if [ -n "$ARTIFACT_DIR" ]; then
        echo "ERROR: Unexpected extra argument: $arg" >&2
        usage
        exit 2
      fi
      ARTIFACT_DIR="$arg"
      ;;
  esac
done

if [ -z "$ARTIFACT_DIR" ] || [ ! -d "$ARTIFACT_DIR" ]; then
  usage
  exit 2
fi

# Select exactly one manifest entry ("<sha256>  <filename>") matching $2 (a
# shell glob pattern). When $3 is 1, only entries whose file exists in
# $ARTIFACT_DIR are considered. Prints nothing and succeeds if 0 match; exits
# non-zero if >1 match.
manifest_select_one() {
  _manifest="$1"
  _pat="$2"
  _require_present="$3"
  _found=""
  _count=0

  set -f
  while IFS= read -r _line || [ -n "$_line" ]; do
    case "$_line" in
      ""|\#*) continue ;;
    esac
    # shellcheck disable=SC2086
    set -- $_line
    [ "$#" -eq 2 ] || continue
    _hash="$1"
    _fname="${2#\*}"

    [ "${#_hash}" -eq 64 ] || continue
    case "$_hash" in
      *[!0-9a-fA-F]*) continue ;;
    esac
    case "$_fname" in
      ""|-*|*/*|*..*|*[[:space:]]*) continue ;;
    esac

    # Intentional unquoted pattern match in POSIX case.
    # shellcheck disable=SC2254
    case "$_fname" in
      $_pat)
        if [ "$_require_present" -eq 1 ] && [ ! -f "${ARTIFACT_DIR}/${_fname}" ]; then
          continue
        fi
        _found="${_hash}  ${_fname}"
        _count=$((_count + 1))
        ;;
    esac
  done < "$_manifest"
  set +f

  if [ "$_count" -gt 1 ]; then
    echo "ERROR: Ambiguous SHA256SUMS.txt entries matching ${_pat} (${_count} matches)" >&2
    return 2
  fi
  printf '%s' "$_found"
}

glob_select_one() {
  _dir="$1"
  _pat="$2"
  _found=""
  _count=0
  for _p in "$_dir"/$_pat; do
    [ -f "$_p" ] || continue
    _found="$_p"
    _count=$((_count + 1))
  done
  if [ "$_count" -gt 1 ]; then
    echo "ERROR: Multiple files match ${_pat} in ${_dir}; remove stale artifacts or verify with SHA256SUMS.txt" >&2
    return 2
  fi
  printf '%s' "$_found"
}

BUN_IS_XZ=0
NODE_IS_XZ=0
BUN_SRC=""
NODE_SRC=""
BUNDLE_TAR=""

if [ "$SKIP_VERIFY" -eq 0 ]; then
  MANIFEST="${ARTIFACT_DIR}/SHA256SUMS.txt"
  if [ ! -f "$MANIFEST" ]; then
    echo "ERROR: SHA256SUMS.txt not found in ${ARTIFACT_DIR} (pass --skip-verify to bypass checksum verification)" >&2
    exit 1
  fi

  BUNDLE_ENTRY="$(manifest_select_one "$MANIFEST" 'omp-js-bundle-*.tar.xz' 0)"
  if [ -z "$BUNDLE_ENTRY" ]; then
    echo "ERROR: No omp-js-bundle-*.tar.xz entry found in ${MANIFEST}" >&2
    exit 1
  fi
  BUNDLE_NAME="${BUNDLE_ENTRY#*  }"
  BUNDLE_TAR="${ARTIFACT_DIR}/${BUNDLE_NAME}"
  if [ ! -f "$BUNDLE_TAR" ]; then
    echo "ERROR: Manifest bundle ${BUNDLE_NAME} is missing from ${ARTIFACT_DIR}" >&2
    exit 1
  fi

  BUN_ENTRY="$(manifest_select_one "$MANIFEST" 'bun-v*-android-arm64.xz' 1)"
  if [ -n "$BUN_ENTRY" ]; then
    BUN_IS_XZ=1
  else
    BUN_ENTRY="$(manifest_select_one "$MANIFEST" 'bun-v*-android-arm64' 1)"
  fi
  if [ -z "$BUN_ENTRY" ]; then
    echo "ERROR: No verified bun-v*-android-arm64(.xz) artifact matching ${MANIFEST} found in ${ARTIFACT_DIR}" >&2
    exit 1
  fi
  BUN_NAME="${BUN_ENTRY#*  }"
  BUN_SRC="${ARTIFACT_DIR}/${BUN_NAME}"

  NODE_ENTRY="$(manifest_select_one "$MANIFEST" 'pi_natives.android-arm64.node.xz' 1)"
  if [ -n "$NODE_ENTRY" ]; then
    NODE_IS_XZ=1
  else
    NODE_ENTRY="$(manifest_select_one "$MANIFEST" 'pi_natives.android-arm64.node' 1)"
  fi
  if [ -z "$NODE_ENTRY" ]; then
    echo "ERROR: No verified pi_natives.android-arm64.node(.xz) artifact matching ${MANIFEST} found in ${ARTIFACT_DIR}" >&2
    exit 1
  fi
  NODE_NAME="${NODE_ENTRY#*  }"
  NODE_SRC="${ARTIFACT_DIR}/${NODE_NAME}"

  echo "=== Verifying selected artifacts against SHA256SUMS.txt ==="
  (
    cd "$ARTIFACT_DIR"
    printf '%s\n%s\n%s\n' "$BUN_ENTRY" "$NODE_ENTRY" "$BUNDLE_ENTRY" | sha256sum -c -
  )
else
  echo "=== WARNING: Skipping SHA256SUMS.txt verification (--skip-verify) ===" >&2
  BUN_SRC="$(glob_select_one "$ARTIFACT_DIR" 'bun-v*-android-arm64.xz')"
  if [ -n "$BUN_SRC" ]; then
    BUN_IS_XZ=1
  else
    BUN_SRC="$(glob_select_one "$ARTIFACT_DIR" 'bun-v*-android-arm64')"
  fi
  if [ -z "$BUN_SRC" ]; then
    echo "ERROR: No bun-v*-android-arm64(.xz) found in $ARTIFACT_DIR" >&2
    exit 1
  fi

  if [ -f "${ARTIFACT_DIR}/pi_natives.android-arm64.node.xz" ]; then
    NODE_SRC="${ARTIFACT_DIR}/pi_natives.android-arm64.node.xz"
    NODE_IS_XZ=1
  elif [ -f "${ARTIFACT_DIR}/pi_natives.android-arm64.node" ]; then
    NODE_SRC="${ARTIFACT_DIR}/pi_natives.android-arm64.node"
  else
    echo "ERROR: No pi_natives.android-arm64.node(.xz) found in $ARTIFACT_DIR" >&2
    exit 1
  fi

  BUNDLE_TAR="$(glob_select_one "$ARTIFACT_DIR" 'omp-js-bundle-*.tar.xz')"
  if [ -z "$BUNDLE_TAR" ]; then
    echo "ERROR: No omp-js-bundle-*.tar.xz found in $ARTIFACT_DIR" >&2
    exit 1
  fi
fi

# Extract version from omp-js-bundle-<version>.tar.xz
OMP_VERSION="$(basename "$BUNDLE_TAR" | sed 's/^omp-js-bundle-//; s/\.tar\.xz$//')"
case "$OMP_VERSION" in
  ""|*/*|*..*|*[[:space:]]*)
    echo "ERROR: Invalid version extracted from bundle name: ${BUNDLE_TAR}" >&2
    exit 1
    ;;
esac

BIN_DIR="${HOME}/.local/bin"
OMP_DIR="${HOME}/.omp"
APP_DIR="${OMP_DIR}/app"
RELEASES_DIR="${APP_DIR}/releases"
LAUNCH_DIR="${OMP_DIR}/.dev-cwd"
NATIVES_VERSION_DIR="${OMP_DIR}/natives/${OMP_VERSION}"
mkdir -p "$BIN_DIR" "$APP_DIR" "$RELEASES_DIR" "$LAUNCH_DIR" "$NATIVES_VERSION_DIR"

STAGE_BUN=""
STAGE_NODE=""
STAGE_RELEASE_DIR=""
STAGE_RESTORE=""
STAGE_OMP=""
STAGE_CURRENT_LINK=""

cleanup() {
  [ -n "$STAGE_BUN" ] && rm -f "$STAGE_BUN"
  [ -n "$STAGE_NODE" ] && rm -f "$STAGE_NODE"
  [ -n "$STAGE_RESTORE" ] && rm -f "$STAGE_RESTORE"
  [ -n "$STAGE_OMP" ] && rm -f "$STAGE_OMP"
  [ -n "$STAGE_CURRENT_LINK" ] && rm -f "$STAGE_CURRENT_LINK"
  [ -n "$STAGE_RELEASE_DIR" ] && rm -rf "$STAGE_RELEASE_DIR"
}
trap cleanup EXIT HUP INT TERM

echo "=== [1/6] Staging bun ==="
STAGE_BUN="${BIN_DIR}/.bun.tmp.$$"
if [ "$BUN_IS_XZ" -eq 1 ]; then
  xz -dc "$BUN_SRC" > "$STAGE_BUN"
else
  cp "$BUN_SRC" "$STAGE_BUN"
fi
chmod 755 "$STAGE_BUN"

echo "=== [2/6] Staging pi_natives.android-arm64.node (v${OMP_VERSION}) ==="
# Preserve the `.node` suffix so Bun loads the staged file as a native N-API addon during smoke tests.
STAGE_NODE="${NATIVES_VERSION_DIR}/.pi_natives.android-arm64.tmp.$$.node"
if [ "$NODE_IS_XZ" -eq 1 ]; then
  xz -dc "$NODE_SRC" > "$STAGE_NODE"
else
  cp "$NODE_SRC" "$STAGE_NODE"
fi
chmod 755 "$STAGE_NODE"

echo "=== [3/6] Staging $(basename "$BUNDLE_TAR") ==="
STAGE_RELEASE_DIR="${RELEASES_DIR}/${OMP_VERSION}.$$"
mkdir -p "$STAGE_RELEASE_DIR"
tar -xf "$BUNDLE_TAR" -C "$STAGE_RELEASE_DIR"

STAGE_BUNDLE_DIR="${STAGE_RELEASE_DIR}/omp_js_bundle"
if [ ! -d "$STAGE_BUNDLE_DIR" ]; then
  echo "ERROR: Expected omp_js_bundle directory inside $(basename "$BUNDLE_TAR")" >&2
  exit 1
fi

if [ -f "${STAGE_BUNDLE_DIR}/packages/coding-agent/src/cli.js" ]; then
  ENTRY_REL="packages/coding-agent/src/cli.js"
else
  ENTRY_ABS="$(find "$STAGE_BUNDLE_DIR" -type f -name 'cli.js' | head -n 1)"
  if [ -z "$ENTRY_ABS" ]; then
    echo "ERROR: Could not locate cli.js inside unpacked bundle" >&2
    exit 1
  fi
  ENTRY_REL="${ENTRY_ABS#${STAGE_BUNDLE_DIR}/}"
fi

NATIVE_DIR_REL="chunks/packages/coding-agent/native"
if [ -f "${STAGE_BUNDLE_DIR}/.termux-native-dir" ]; then
  DECLARED_NATIVE_DIR="$(tr -d '\r\n' < "${STAGE_BUNDLE_DIR}/.termux-native-dir")"
  case "$DECLARED_NATIVE_DIR" in
    ""|/*|*..*|*[[:space:]]*)
      echo "ERROR: Invalid .termux-native-dir metadata: ${DECLARED_NATIVE_DIR}" >&2
      exit 1
      ;;
    *)
      NATIVE_DIR_REL="$DECLARED_NATIVE_DIR"
      ;;
  esac
fi

BUNDLE_NATIVE_DIR="${STAGE_BUNDLE_DIR}/${NATIVE_DIR_REL}"
mkdir -p "$BUNDLE_NATIVE_DIR"
ln -sfn "$STAGE_NODE" "${BUNDLE_NATIVE_DIR}/pi_natives.android-arm64.node"

echo "=== [4/6] Staging restore-cwd.js and launcher ==="
STAGE_RESTORE="${APP_DIR}/.restore-cwd.js.tmp.$$"
cat > "$STAGE_RESTORE" << 'EOF'
if (process.env.OMP_LAUNCH_CWD) {
  try {
    process.chdir(process.env.OMP_LAUNCH_CWD);
  } catch {}
  delete process.env.OMP_LAUNCH_CWD;
}
EOF

STAGE_OMP="${BIN_DIR}/.omp.tmp.$$"
cat > "$STAGE_OMP" << EOF
#!/bin/sh
set -e
OMP_LAUNCH_CWD="\$PWD"
export OMP_LAUNCH_CWD
export OMP_RESTART_LAUNCHER="\${HOME}/.local/bin/omp"
export PI_NATIVES_DIR="\${HOME}/.omp/natives"
LAUNCH_DIR="\${OMP_DEV_LAUNCH_DIR:-\${HOME}/.omp/.dev-cwd}"
[ -d "\$LAUNCH_DIR" ] || mkdir -p "\$LAUNCH_DIR"
cd "\$LAUNCH_DIR"
exec "\${HOME}/.local/bin/bun" --preload "\${HOME}/.omp/app/restore-cwd.js" "\${HOME}/.omp/app/current/${ENTRY_REL}" "\$@"
EOF
chmod 755 "$STAGE_OMP"

echo "=== [5/6] Running staged smoke tests before activation ==="
(
  OMP_LAUNCH_CWD="$PWD"
  export OMP_LAUNCH_CWD
  export PI_NATIVES_DIR="${STAGE_RELEASE_DIR}/.natives-stage"
  export OMP_STAGE_NODE="$STAGE_NODE"
  cd "$LAUNCH_DIR"
  "$STAGE_BUN" --version
  "$STAGE_BUN" --preload "$STAGE_RESTORE" "${STAGE_BUNDLE_DIR}/${ENTRY_REL}" --version
  "$STAGE_BUN" --preload "$STAGE_RESTORE" "${STAGE_BUNDLE_DIR}/${ENTRY_REL}" bash -c 'echo "omp-shell OK on $(uname -m)"'
  "$STAGE_BUN" -e 'const m = require(process.env.OMP_STAGE_NODE); const n = Object.keys(m).length; if (n <= 0) { console.error("ERROR: staged native addon exported 0 symbols"); process.exit(1); } console.log("NAPI_EXPORTS=" + n);'
)

echo "=== [6/6] Atomically activating staged release v${OMP_VERSION} ==="
ln -sfn "${NATIVES_VERSION_DIR}/pi_natives.android-arm64.node" \
  "${BUNDLE_NATIVE_DIR}/pi_natives.android-arm64.node"

STAGE_CURRENT_LINK="${APP_DIR}/.current.tmp.$$"
ln -s "$STAGE_BUNDLE_DIR" "$STAGE_CURRENT_LINK"

mv -f "$STAGE_NODE" "${NATIVES_VERSION_DIR}/pi_natives.android-arm64.node"
STAGE_NODE=""

mv -f "$STAGE_RESTORE" "${APP_DIR}/restore-cwd.js"
STAGE_RESTORE=""

mv -f "$STAGE_BUN" "${BIN_DIR}/bun"
STAGE_BUN=""

mv -Tf "$STAGE_CURRENT_LINK" "${APP_DIR}/current"
STAGE_CURRENT_LINK=""
STAGE_RELEASE_DIR=""

mv -f "$STAGE_OMP" "${BIN_DIR}/omp"
STAGE_OMP=""

# Keep the active release plus the immediately previous release so running
# sessions do not lose lazy ESM chunks during an upgrade.
ACTIVE_RELEASE="$(dirname "$(readlink -f "${APP_DIR}/current")")"
KEEP_COUNT=0
for rel in $(ls -1dt "${RELEASES_DIR}"/* 2>/dev/null || true); do
  [ -d "$rel" ] || continue
  KEEP_COUNT=$((KEEP_COUNT + 1))
  if [ "$rel" = "$ACTIVE_RELEASE" ]; then
    continue
  fi
  if [ "$KEEP_COUNT" -gt 2 ]; then
    rm -rf "$rel"
  fi
done

trap - EXIT HUP INT TERM

"${BIN_DIR}/omp" --version

echo ""
echo "Installed bun and omp (v${OMP_VERSION}) into ${BIN_DIR}."
echo "Ensure ${BIN_DIR} is on your PATH: export PATH=\"\$HOME/.local/bin:\$PATH\""
