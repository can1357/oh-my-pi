#!/usr/bin/env bash
# Cross-compile and stamp pi_natives.android-arm64.node for Android ARM64 (Bionic).
#
# Usage:
#   ANDROID_NDK_HOME=/opt/android-ndk/current \
#   ANDROID_API=31 \
#   OUT_DIR=/content/omp_transfer \
#     bash scripts/android-termux/build-natives.sh [--compress]
set -euo pipefail

COMPRESS=0
for arg in "$@"; do
  case "$arg" in
    --compress) COMPRESS=1 ;;
    -h|--help)
      echo "Usage: bash scripts/android-termux/build-natives.sh [--compress]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

REPO_ROOT="$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd -P)"
ANDROID_NDK_HOME="${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-/opt/android-ndk/current}}"
ANDROID_API="${ANDROID_API:-31}"
CARGO_PROFILE="${CARGO_PROFILE:-ci}"
OUT_DIR="${OUT_DIR:-${REPO_ROOT}/dist/android-termux}"
case "$OUT_DIR" in
  /*) ;;
  *) OUT_DIR="$(pwd -P)/${OUT_DIR}" ;;
esac

if [ ! -d "$ANDROID_NDK_HOME" ]; then
  echo "ERROR: ANDROID_NDK_HOME not found: $ANDROID_NDK_HOME" >&2
  exit 1
fi

TOOLCHAIN="${ANDROID_NDK_HOME}/toolchains/llvm/prebuilt/linux-x86_64"
if [ ! -x "${TOOLCHAIN}/bin/aarch64-linux-android${ANDROID_API}-clang" ]; then
  echo "ERROR: NDK clang not found for API ${ANDROID_API} under ${TOOLCHAIN}/bin" >&2
  exit 1
fi

export ANDROID_NDK_HOME
export ANDROID_NDK_ROOT="$ANDROID_NDK_HOME"
export NDK_HOME="$ANDROID_NDK_HOME"
export PATH="${TOOLCHAIN}/bin:$PATH"

export CC_aarch64_linux_android="${TOOLCHAIN}/bin/aarch64-linux-android${ANDROID_API}-clang"
export CXX_aarch64_linux_android="${TOOLCHAIN}/bin/aarch64-linux-android${ANDROID_API}-clang++"
export AR_aarch64_linux_android="${TOOLCHAIN}/bin/llvm-ar"
export RANLIB_aarch64_linux_android="${TOOLCHAIN}/bin/llvm-ranlib"
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="${TOOLCHAIN}/bin/aarch64-linux-android${ANDROID_API}-clang"
export CARGO_TARGET_AARCH64_LINUX_ANDROID_AR="${TOOLCHAIN}/bin/llvm-ar"

export CMAKE_TOOLCHAIN_FILE_aarch64_linux_android="${ANDROID_NDK_HOME}/build/cmake/android.toolchain.cmake"
export ANDROID_ABI="arm64-v8a"
export ANDROID_PLATFORM="android-${ANDROID_API}"
export CMAKE_GENERATOR="Ninja"
export PCRE2_SYS_STATIC="1"

export BINDGEN_EXTRA_CLANG_ARGS_aarch64_linux_android="--sysroot=${TOOLCHAIN}/sysroot -D__ANDROID_API__=${ANDROID_API}"
export CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS="-C target-cpu=generic -C link-arg=-Wl,--allow-shlib-undefined"

cd "$REPO_ROOT"

echo "=== Ensuring Rust target aarch64-linux-android is installed ==="
rustup target add aarch64-linux-android

echo "=== Building omp-natives (target=aarch64-linux-android, api=${ANDROID_API}, profile=${CARGO_PROFILE}) ==="
date
cargo build \
  --manifest-path crates/natives/Cargo.toml \
  --target aarch64-linux-android \
  --profile "$CARGO_PROFILE"

SO_PATH="target/aarch64-linux-android/${CARGO_PROFILE}/libpi_natives.so"
NODE_PATH="packages/natives/native/pi_natives.android-arm64.node"

cp "$SO_PATH" "$NODE_PATH"
bun scripts/stamp-native-version.ts "$NODE_PATH"

echo "=== Verifying ELF & Bionic ABI ==="
ls -lh "$NODE_PATH"
file "$NODE_PATH"
readelf -h "$NODE_PATH" | grep -E 'Class|Data|OS/ABI|Type|Machine|Flags' || true
readelf -d "$NODE_PATH" | grep -E 'NEEDED|SONAME|RUNPATH|RPATH|FLAGS' || true
readelf -n "$NODE_PATH" || true

GLIBC_HITS="$(nm -D -u "$NODE_PATH" | grep -c 'GLIBC' || true)"
if [ "$GLIBC_HITS" -ne 0 ]; then
  echo "ERROR: Found ${GLIBC_HITS} GLIBC symbol references in ${NODE_PATH}!" >&2
  nm -D -u "$NODE_PATH" | grep 'GLIBC' | head -n 20 >&2 || true
  exit 1
fi
echo "GLIBC_REFS=0 (OK)"

# Capture readelf output before grepping so early grep exit cannot trigger SIGPIPE under pipefail.
DYN_SYMS="$(readelf -Ws --dyn-syms "$NODE_PATH")"
if ! grep -Fq 'napi_register_module_v1' <<< "$DYN_SYMS"; then
  echo "ERROR: napi_register_module_v1 export not found in ${NODE_PATH}!" >&2
  exit 1
fi
echo "NAPI_EXPORT=napi_register_module_v1 (OK)"

RAW_SHA="$(sha256sum "$NODE_PATH" | awk '{print $1}')"
echo "RAW_SHA256=${RAW_SHA}"

mkdir -p "$OUT_DIR"
if [ "$COMPRESS" -eq 1 ]; then
  OUT_ARTIFACT="${OUT_DIR}/pi_natives.android-arm64.node.xz"
  echo "=== Compressing to ${OUT_ARTIFACT} ==="
  xz -T0 -6 -f -c "$NODE_PATH" > "$OUT_ARTIFACT"
  xz -t "$OUT_ARTIFACT"
  XZ_SHA="$(sha256sum "$OUT_ARTIFACT" | awk '{print $1}')"
  echo "XZ_SHA256=${XZ_SHA}"
  ls -lh "$OUT_ARTIFACT"
else
  OUT_ARTIFACT="${OUT_DIR}/pi_natives.android-arm64.node"
  cp "$NODE_PATH" "$OUT_ARTIFACT"
fi

bun "${REPO_ROOT}/scripts/ci-release-checksums.ts" \
  --update \
  --replace-glob 'pi_natives.android-arm64.node*' \
  "${OUT_DIR}/SHA256SUMS.txt" \
  "$OUT_ARTIFACT"

date
echo "ANDROID_NATIVES_BUILD_OK"
