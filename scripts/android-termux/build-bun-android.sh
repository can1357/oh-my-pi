#!/usr/bin/env bash
# Cross-compile Bionic-native Bun (bun-v1.4.5, --profile=android-release) for Android ARM64.
#
# Upstream bun-v1.4.5 already includes `--profile=android-release` (prebuilt WebKit)
# and `Bun__forwardSIGSYSToJS` (seccomp SIGSYS -> ENOSYS fallback).
#
# Usage:
#   ANDROID_NDK_HOME=/opt/android-ndk/current \
#   BUN_VERSION=1.4.5 \
#   OUT_DIR=/content/omp_transfer \
#     bash scripts/android-termux/build-bun-android.sh [--compress]
set -euo pipefail

COMPRESS=0
for arg in "$@"; do
  case "$arg" in
    --compress) COMPRESS=1 ;;
    -h|--help)
      echo "Usage: bash scripts/android-termux/build-bun-android.sh [--compress]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

REPO_ROOT="$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd -P)"
BUN_VERSION="${BUN_VERSION:-1.4.5}"
BUN_TAG="bun-v${BUN_VERSION}"
BUN_SRC="${BUN_SRC:-/content/bun}"
LLVM_DIR="${LLVM_DIR:-/opt/llvm}"
LLVM_VERSION="${LLVM_VERSION:-23.1.1}"
LLVM_X64_SHA256="${LLVM_X64_SHA256:-832aeb58d105de1cabc7b982dd2c65de0610f7377df48ae8fc2dd8e97420a15c}"
BUN_RUST_TOOLCHAIN="${BUN_RUST_TOOLCHAIN:-nightly-2026-09-15}"
ANDROID_NDK_ROOT="${ANDROID_NDK_ROOT:-${ANDROID_NDK_HOME:-/opt/android-ndk/current}}"
OUT_DIR="${OUT_DIR:-$(pwd -P)/dist/android-termux}"
case "$OUT_DIR" in
  /*) ;;
  *) OUT_DIR="$(pwd -P)/${OUT_DIR}" ;;
esac

SUDO=""
if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
  SUDO="sudo"
fi

if [ ! -d "$ANDROID_NDK_ROOT" ]; then
  echo "ERROR: ANDROID_NDK_ROOT not found: $ANDROID_NDK_ROOT" >&2
  exit 1
fi

export ANDROID_NDK_ROOT
export ANDROID_NDK_HOME="$ANDROID_NDK_ROOT"

echo "=== [1/5] Installing LLVM ${LLVM_VERSION} into ${LLVM_DIR} ==="
if [ ! -x "${LLVM_DIR}/bin/clang" ]; then
  mkdir -p "$LLVM_DIR"
  LLVM_URL="https://github.com/llvm/llvm-project/releases/download/llvmorg-${LLVM_VERSION}/LLVM-${LLVM_VERSION}-Linux-X64.tar.xz"
  LLVM_TAR="/tmp/llvm-${LLVM_VERSION}.tar.xz"
  curl -fsSL "$LLVM_URL" -o "$LLVM_TAR"
  echo "${LLVM_X64_SHA256}  ${LLVM_TAR}" | sha256sum -c -
  tar -xf "$LLVM_TAR" -C "$LLVM_DIR" --strip-components=1
  rm -f "$LLVM_TAR"
fi
"${LLVM_DIR}/bin/clang" --version

echo "=== [2/5] Checking ld.lld shared library dependencies (libicu70 on Ubuntu 24.04) ==="
LDD_OUT="$(ldd "${LLVM_DIR}/bin/ld.lld" 2>&1 || true)"
if grep -Fq 'libicui18n.so.70 => not found' <<< "$LDD_OUT"; then
  echo "libicu70 missing for LLVM ${LLVM_VERSION} ld.lld; installing from Ubuntu jammy main..."
  JAMMY_LIST="/etc/apt/sources.list.d/jammy-icu-temp.list"
  echo "deb https://archive.ubuntu.com/ubuntu jammy main" | $SUDO tee "$JAMMY_LIST" >/dev/null
  trap '$SUDO rm -f "$JAMMY_LIST"' EXIT
  $SUDO apt-get update -qq
  $SUDO apt-get install -y --no-install-recommends libicu70
  $SUDO rm -f "$JAMMY_LIST"
  trap - EXIT
fi
"${LLVM_DIR}/bin/ld.lld" --version

echo "=== [3/5] Linking NDK compiler-rt and libunwind into LLVM resource dir ==="
RES="$("${LLVM_DIR}/bin/clang" -print-resource-dir)"
NDK_CLANG_DIR="$(ls -d "${ANDROID_NDK_ROOT}"/toolchains/llvm/prebuilt/linux-x86_64/lib/clang/*/lib/linux | head -n 1)"
for api in 28 31; do
  mkdir -p "${RES}/lib/aarch64-unknown-linux-android${api}"
  ln -sf "${NDK_CLANG_DIR}/libclang_rt.builtins-aarch64-android.a" \
    "${RES}/lib/aarch64-unknown-linux-android${api}/libclang_rt.builtins.a"
  ln -sf "${NDK_CLANG_DIR}/aarch64/libunwind.a" \
    "${RES}/lib/aarch64-unknown-linux-android${api}/libunwind.a"
done
mkdir -p "${RES}/lib/linux"
ln -sf "${NDK_CLANG_DIR}/libclang_rt.builtins-aarch64-android.a" \
  "${RES}/lib/linux/libclang_rt.builtins-aarch64-android.a"
ln -sf "${NDK_CLANG_DIR}/aarch64/libunwind.a" \
  "${RES}/lib/linux/libunwind.a"

echo "=== [4/5] Installing Rust ${BUN_RUST_TOOLCHAIN} + aarch64-linux-android ==="
rustup toolchain install "$BUN_RUST_TOOLCHAIN" \
  --profile minimal \
  --component rust-src,llvm-tools \
  --target aarch64-linux-android
rustup run "$BUN_RUST_TOOLCHAIN" rustc --version

echo "=== [5/5] Cloning & building oven-sh/bun ${BUN_TAG} (--profile=android-release) ==="
if [ ! -d "${BUN_SRC}/.git" ]; then
  git clone --depth 1 --branch "$BUN_TAG" https://github.com/oven-sh/bun.git "$BUN_SRC"
else
  if ! git -C "$BUN_SRC" rev-parse --verify --quiet "refs/tags/${BUN_TAG}^{commit}" >/dev/null \
    || [ "$(git -C "$BUN_SRC" rev-parse HEAD)" != "$(git -C "$BUN_SRC" rev-parse "refs/tags/${BUN_TAG}^{commit}")" ]; then
    echo "Existing checkout in ${BUN_SRC} does not match ${BUN_TAG}; fetching and checking out ${BUN_TAG}..."
    if [ -n "$(git -C "$BUN_SRC" status --porcelain)" ]; then
      echo "ERROR: ${BUN_SRC} has uncommitted changes and does not match ${BUN_TAG}; clean or remove ${BUN_SRC} before rebuilding." >&2
      exit 1
    fi
    git -C "$BUN_SRC" fetch --depth 1 origin "refs/tags/${BUN_TAG}:refs/tags/${BUN_TAG}"
    git -C "$BUN_SRC" checkout --detach "refs/tags/${BUN_TAG}"
  fi
fi
cd "$BUN_SRC"
EXPECTED_BUN_COMMIT="$(git rev-parse "refs/tags/${BUN_TAG}^{commit}")"
ACTUAL_BUN_COMMIT="$(git rev-parse HEAD)"
if [ "$ACTUAL_BUN_COMMIT" != "$EXPECTED_BUN_COMMIT" ]; then
  echo "ERROR: ${BUN_SRC} HEAD (${ACTUAL_BUN_COMMIT}) does not match ${BUN_TAG} (${EXPECTED_BUN_COMMIT})" >&2
  exit 1
fi
export BUN_TOOLCHAIN_LLVM="$LLVM_DIR"
export PATH="${LLVM_DIR}/bin:$PATH"

date
bun scripts/build.ts --profile=android-release --build-dir=build/android-release

BUN_BIN="${BUN_SRC}/build/android-release/bun"
echo "=== Verifying ${BUN_BIN} ==="
ls -lh "$BUN_BIN"
file "$BUN_BIN"
readelf -h "$BUN_BIN" | grep -E 'Class|Data|OS/ABI|Type|Machine' || true
readelf -d "$BUN_BIN" | grep -E 'NEEDED|SONAME|RUNPATH|RPATH' || true

RAW_SHA="$(sha256sum "$BUN_BIN" | awk '{print $1}')"
echo "RAW_SHA256=${RAW_SHA}"

mkdir -p "$OUT_DIR"
if [ "$COMPRESS" -eq 1 ]; then
  XZ_NAME="bun-v${BUN_VERSION}-android-arm64.xz"
  OUT_ARTIFACT="${OUT_DIR}/${XZ_NAME}"
  echo "=== Compressing to ${OUT_ARTIFACT} ==="
  xz -T0 -6 -f -c "$BUN_BIN" > "$OUT_ARTIFACT"
  xz -t "$OUT_ARTIFACT"
  XZ_SHA="$(sha256sum "$OUT_ARTIFACT" | awk '{print $1}')"
  echo "XZ_SHA256=${XZ_SHA}"
  ls -lh "$OUT_ARTIFACT"
else
  OUT_ARTIFACT="${OUT_DIR}/bun-v${BUN_VERSION}-android-arm64"
  cp "$BUN_BIN" "$OUT_ARTIFACT"
fi

bun "${REPO_ROOT}/scripts/ci-release-checksums.ts" \
  --update \
  --replace-glob 'bun-v*-android-arm64*' \
  "${OUT_DIR}/SHA256SUMS.txt" \
  "$OUT_ARTIFACT"

date
echo "BUN_ANDROID_BUILD_EXIT_OK"
