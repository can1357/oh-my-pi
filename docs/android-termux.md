# Building and Running `oh-my-pi` (`omp`) Natively on Android Termux

This fork builds and runs `oh-my-pi` (`omp`) natively on **ARM64 Android (Bionic / Termux)** with no `proot`, no `chroot`, and no `glibc` compatibility layer.

The native Termux stack consists of three artifacts built on an x86_64 Linux host (tested on Ubuntu 24.04 / Google Colab High-RAM CPU with 50 GiB RAM) and installed into `$HOME/.local/bin` and `$HOME/.omp` on Termux:

1. **`pi_natives.android-arm64.node`** — `omp-natives` Rust N-API cdylib cross-compiled for `aarch64-linux-android` (Android API 31, NDK `r27d`), stripped and version-stamped.
2. **`omp-js-bundle-<version>.tar.xz`** — Split ESM JS/TS runtime bundle emitted by `Bun.build` with `PI_DOCS_EMBED`, relay extension files, and legacy Pi virtual modules.
3. **`bun-v1.4.5-android-arm64`** — Bionic-native `bun` (`oven-sh/bun` `bun-v1.4.5`, `--profile=android-release`), which already includes upstream seccomp `SIGSYS` → `ENOSYS` handling (`Bun__forwardSIGSYSToJS`) so restricted syscalls fall back cleanly on Android kernels.

---

## Tested Environment & Pinned Dependencies

### Build Host (Ubuntu 24.04 x86_64 / Google Colab High-RAM CPU)

| Dependency | Verified Version / Pin | Purpose |
| :--- | :--- | :--- |
| **Android NDK** | `r27d` (`27.3.13750724`), API `31` (Android 12) | `aarch64-linux-android31-clang`, Bionic sysroot, `libclang_rt.builtins-aarch64-android.a`, `libunwind.a` |
| **Host Bun** | `1.4.5` | Stamping `.node`, building the JS/TS bundle, driving `oven-sh/bun` `scripts/build.ts` |
| **Rust (for `oh-my-pi`)** | `nightly-2026-11-08` + target `aarch64-linux-android` | Matches `rust-toolchain.toml` for compiling `crates/natives` |
| **Rust (for `oven-sh/bun`)** | `nightly-2026-09-15` (`rust-src`, `llvm-tools`, target `aarch64-linux-android`) | Matches `bun-v1.4.5`'s `rust-toolchain.toml` |
| **LLVM (for `oven-sh/bun`)** | `23.1.1` (`LLVM-23.1.1-Linux-X64.tar.xz`, SHA-256 `832aeb58d105de1cabc7b982dd2c65de0610f7377df48ae8fc2dd8e97420a15c`) | Pinned host `clang`/`clang++`/`ld.lld` required by `bun-v1.4.5` |
| **`libicu70` (Ubuntu `jammy`)** | `70.1-2` (`libicu70:amd64`) | Required by LLVM `23.1.1`'s `ld.lld` on Ubuntu 24.04 (`noble` ships `libicu74` only) |
| **`oven-sh/bun` source** | Tag `bun-v1.4.5` (`a7733435cf40429e3b35c36072769df2052b80f1`) | Cross-compiling Bionic-native `bun` (`--profile=android-release`, prebuilt WebKit) |
| **Build tools** | `cmake` `3.31.10`, `ninja` `1.11.1`, `curl`, `git`, `xz-utils`, `tar`, `binutils` (`readelf`, `nm`), `file` | Native C/C++/CMake sub-builds, ELF verification, and `.xz` compression |

### Target Device (Android / Termux)

| Dependency | Verified Version / Notes |
| :--- | :--- |
| **Device tested** | ARM64 Android 12 device (API 31) |
| **Termux packages** | `pkg install xz-utils tar` (plus `termux-api` + the Termux:API Android app if using clipboard tools) |
| **Disk footprint** | ~315 MiB unpacked on `/data` (`108 MiB` `bun` + `131 MiB` `.node` + `69 MiB` JS bundle); ~86 MiB compressed `.xz` transfer archives |

---

## Source Changes for Android / Bionic (19 Files)

All 19 source patches are committed directly on `main` of this fork:

| Crate / Package | File | Android / Bionic Issue & Fix |
| :--- | :--- | :--- |
| **`omp-natives`** | `crates/natives/Cargo.toml` | `arboard` pulls X11/Wayland desktop dependencies unavailable on Android; gated behind `[target.'cfg(not(target_os = "android"))'.dependencies]`. |
| **`omp-natives`** | `crates/natives/src/clipboard.rs` | Gated the `arboard` implementation behind `not(target_os = "android")` and added an Android/Termux backend calling `termux-clipboard-set` and `termux-clipboard-get` (image reads return `Ok(None)`). |
| **`omp-natives`** | `crates/natives/build.rs` | Extended `-Wl,-Bsymbolic` linker flag emission from `linux` to `linux \| android`. |
| **`omp-natives`** | `crates/natives/src/pty/unix.rs` | `libc::ioctl` takes `i32` on Bionic (`E0277`/`E0308` when casting `TIOCSCTTY` via `c_ulong::from`); extended `target_os = "linux"` gate to include `android`. |
| **`omp-natives`** | `crates/natives/src/desktop/ax.rs` | `AxHandle` became uninhabited on Android (`E0004` non-exhaustive match); added an `Unsupported` fallback variant for non-desktop targets. |
| **`omp-natives`** | `crates/natives/src/desktop/control.rs` | `EscapeMonitor`, `_escape`, and `ControlLease::escape_monitor` were only defined for macOS/Linux/Windows (`E0425`/`E0560`/`E0599`/`E0609`); added unit-type / `Ok(None)` fallbacks for other targets. |
| **`omp-builtins`** | `crates/builtins/src/lib.rs` | Re-exported `proc_snapshot::sys as proc_sys` on Android alongside Linux/macOS/Windows (`E0432` in `omp-shell`). |
| **`omp-builtins`** | `crates/builtins/src/lsof.rs` | Enabled the Linux `/proc` `lsof` implementation on Android (`E0433` missing `platform` module). |
| **`omp-builtins`** | `crates/builtins/src/proc_snapshot.rs` | Enabled Linux `/proc` process table scanning (`ProcInfo`, `HostProcesses`, `threads_by_pid`) on Android. |
| **`omp-builtins`** | `crates/builtins/src/ps.rs` | Enabled Linux `ps_total_memory_bytes()` on Android (`E0425`). |
| **`omp-builtins`** | `crates/builtins/src/rsync/tree/sys.rs` | Rust's `libc` omits `mkfifoat` on Android (`E0425`); emulated via `libc::mknodat(dirfd, name, libc::S_IFIFO \| mode, 0)`. |
| **`omp-builtins`** | `crates/builtins/src/rsync/transport/tcp/sock_unix.rs` | Bionic `libc::getnameinfo` expects `usize` rather than `socklen_t` (`E0308`); cast host buffer length with `buf.len() as _`. |
| **`omp-shell`** | `crates/shell/src/proctree.rs` | Enabled Linux `/proc` process-tree traversal on Android. |
| **`omp-shell`** | `crates/shell/src/sys/proc.rs` | Enabled Linux `/proc/<pid>/stat` parsing and `pidfd` helpers on Android. |
| **`omp-shell`** | `crates/shell/src/sys/socket.rs` | Cast `host.len() as _` in `libc::getnameinfo` for Bionic `usize` compatibility. |
| **`omp-shell`** | `crates/shell/src/sys/tty.rs` | Extended Linux `termios` flag and control-character gates (`IUCLC`, `OLCUC`, `XCASE`, `IUTF8`, `VSWTC`, `_POSIX_VDISABLE`) to Android. |
| **`omp-vfs`** | `crates/vfs/src/fs.rs` | Rust's `libc` omits `AT_EACCESS` on Android (`E0425`), and older Android kernels lack `faccessat2`; passes `flags = 0` on Android (safe in non-setuid Termux processes). |
| **`omp-xfs`** | `crates/xfs/src/watch/inotify.rs` | Bionic's `libc::inotify_rm_watch` takes a `u32` watch descriptor (`E0308`); casts `wd as u32` on Android. |
| **`@oh-my-pi/pi-natives`** | `packages/natives/native/loader-state.js` | Added `"android-arm64"` to `SUPPORTED_PLATFORMS` and enabled `/proc/*/maps` stale-cache holder probing on Android. |

---

## Step-by-Step Build Instructions (x86_64 Linux Host / Colab)

### 1. Prepare Host Prerequisites

Install Android NDK `r27d`, Bun `1.4.5`, Rust (`rustup`), `cmake`, `ninja`, `xz-utils`, and `binutils`:

```bash
# Example layout used on Google Colab:
#   /opt/android-ndk/current -> android-ndk-r27d
#   /opt/bun/bin/bun         -> Bun 1.4.5
#   /root/.cargo/bin         -> rustup / cargo

# Install the Android ARM64 Rust target for oh-my-pi's toolchain (rust-toolchain.toml)
rustup target add aarch64-linux-android

# Install JS workspace dependencies
bun install
```

### 2. Cross-Compile & Stamp `pi_natives.android-arm64.node`

```bash
ANDROID_NDK_HOME=/opt/android-ndk/current \
ANDROID_API=31 \
OUT_DIR=/content/omp_transfer \
  bash scripts/android-termux/build-natives.sh --compress
```

What this script does:
- Configures NDK `r27d` API 31 clang/ar/ranlib/CMake/Ninja/bindgen environment variables and sets `PCRE2_SYS_STATIC=1` and `CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS="-C target-cpu=generic -C link-arg=-Wl,--allow-shlib-undefined"`.
- Builds `crates/natives/Cargo.toml` with `--target aarch64-linux-android --profile ci`.
- Copies `target/aarch64-linux-android/ci/libpi_natives.so` to `packages/natives/native/pi_natives.android-arm64.node` and stamps it with `bun scripts/stamp-native-version.ts`.
- Verifies ELF headers (`file`, `readelf -h/-d/-n`), asserts **0 `GLIBC` symbol references** via `nm -D -u`, confirms `napi_register_module_v1` and `PI_NATIVES_VERSION_STAMP`, and compresses to `$OUT_DIR/pi_natives.android-arm64.node.xz`.

### 3. Build the JS/TS Runtime Bundle

```bash
OUT_DIR=/content/omp_transfer \
  bun scripts/android-termux/build-js-bundle.ts --compress
```

What this script does:
- Runs `Bun.build` on `packages/coding-agent/src/cli.ts` (`target: "bun"`, `format: "esm"`, `splitting: true`, `minify: { identifiers: false, keepNames: true }`) with `createJsonParsePlugin()`, `createLegacyPiVirtualModulePlugin()`, `PI_DOCS_EMBED`, and `embeddedRelayExtensionFiles()`.
- Archives the output directory into `$OUT_DIR/omp-js-bundle-<version>.tar.xz` and appends its SHA-256 checksum to `$OUT_DIR/SHA256SUMS.txt`.

### 4. Cross-Compile Bionic-Native `bun-v1.4.5`

```bash
ANDROID_NDK_HOME=/opt/android-ndk/current \
BUN_VERSION=1.4.5 \
OUT_DIR=/content/omp_transfer \
  bash scripts/android-termux/build-bun-android.sh --compress
```

What this script does:
- Downloads and SHA-256 verifies **LLVM `23.1.1`** into `/opt/llvm`.
- Checks `ldd /opt/llvm/bin/ld.lld`; if `libicui18n.so.70` is missing (as on Ubuntu 24.04), temporarily adds the Ubuntu `jammy` main repo over HTTPS to install `libicu70` and removes the temporary apt list.
- Symlinks NDK `r27d`'s `libclang_rt.builtins-aarch64-android.a` and `libunwind.a` into LLVM `23.1.1`'s resource directory for API `28` and `31`.
- Installs Rust `nightly-2026-09-15` (`--profile minimal`, `rust-src`, `llvm-tools`, target `aarch64-linux-android`).
- Shallow-clones `oven-sh/bun` at `bun-v1.4.5` and runs `bun scripts/build.ts --profile=android-release --build-dir=build/android-release` with `BUN_TOOLCHAIN_LLVM=/opt/llvm` and `ANDROID_NDK_ROOT=/opt/android-ndk/current`.
- Verifies `build/android-release/bun` (`interpreter /system/bin/linker64`, `NEEDED` only `libc.so`, `libm.so`, `libdl.so`) and compresses it to `$OUT_DIR/bun-v1.4.5-android-arm64.xz`.

---

## Installing on Android Termux

Transfer the contents of `$OUT_DIR` (`bun-v1.4.5-android-arm64.xz`, `pi_natives.android-arm64.node.xz`, `omp-js-bundle-<version>.tar.xz`, and `SHA256SUMS.txt`) to your device—for example, onto your SD card at `/storage/<SD-UUID>/oh-my-pi-android-arm64/` (note: unprivileged Termux writes to `/storage/<SD-UUID>`, not `/mnt/media_rw/<SD-UUID>`).

Then run the installer on Termux:

```sh
pkg install -y xz-utils tar
# Optional: for clipboard integration via termux-clipboard-set / termux-clipboard-get
pkg install -y termux-api

bash scripts/android-termux/install-termux.sh /storage/<SD-UUID>/oh-my-pi-android-arm64
```

What `install-termux.sh` does:
1. Verifies checksums against `SHA256SUMS.txt` (if present).
2. Unpacks `bun-v1.4.5-android-arm64.xz` → `~/.local/bin/bun` (`chmod 755`).
3. Unpacks `pi_natives.android-arm64.node.xz` → `~/.omp/natives/<version>/pi_natives.android-arm64.node`.
4. Unpacks `omp-js-bundle-<version>.tar.xz` → `~/.omp/app/omp_js_bundle/`.
5. **Creates the loader symlink** (zero extra disk usage):
   ```sh
   ~/.omp/app/omp_js_bundle/chunks/packages/coding-agent/native/pi_natives.android-arm64.node
     -> ~/.omp/natives/<version>/pi_natives.android-arm64.node
   ```
   *(Required in non-compiled JS bundle mode because `resolveLoaderCandidates()` searches `nativeDir` and `execDir` rather than `PI_NATIVES_DIR/<version>`.)*
6. Installs `~/.omp/app/restore-cwd.js` and `~/.local/bin/omp`, which launches Bun from the clean `~/.omp/.dev-cwd` directory (preventing unrelated project `bunfig.toml` preloads) and immediately restores the caller's working directory via `--preload ~/.omp/app/restore-cwd.js`.
7. Runs smoke tests (`bun --version`, `omp --version`, `omp bash -c ...`, and a direct `require(...)` export count check).

Make sure `~/.local/bin` is on your `$PATH`:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

---

## Reference Verification Output (`19.5.1` + `bun-v1.4.5`)

From the verified build on Android 12 (Termux):

- **`pi_natives.android-arm64.node`**
  - Raw size: `136,900,480` B (`130.56 MiB`); `.xz` size: `47,887,056` B (`45.67 MiB`, `35.0%`)
  - `file`: `ELF 64-bit LSB shared object, ARM aarch64, version 1 (SYSV), dynamically linked, stripped`
  - `readelf -d`: `NEEDED`: `[libdl.so]`, `[libm.so]`, `[libc.so]`; `FLAGS: SYMBOLIC BIND_NOW`
  - `readelf -n`: `.note.android.ident` API `31` (`0x1f`), NDK `r27d` (`13750724`)
  - `nm -D -u`: `320` undefined symbols (`315` Bionic `LIBC`/`LIBC_N`/`LIBC_O`/`LIBC_P`, `5` weak optional symbols, **`0` `GLIBC` references**)
  - `napi_register_module_v1` exported; `201` N-API exports loaded inside Bun (`copyToClipboard`, `readTextFromClipboard`, `omp-shell`, `omp grep`, `omp config list` all verified)
- **`bun-v1.4.5-android-arm64`**
  - Raw size: `113,159,312` B (`107.92 MiB`); `.xz` size: `33,334,792` B (`31.79 MiB`, `29.5%`)
  - `file`: `ELF 64-bit LSB pie executable, ARM aarch64, version 1 (SYSV), dynamically linked, interpreter /system/bin/linker64`
  - `readelf -d`: `NEEDED`: `[libc.so]`, `[libm.so]`, `[libdl.so]`
- **`omp-js-bundle-19.5.1.tar.xz`**
  - Uncompressed: `69M` (`4,536` chunks); `.tar.xz`: `9,054,328` B (`8.63 MiB`)

---

## Known Limitations

- **`omp stats` web dashboard:** Attempts to run `bun run build.ts` in the stats web client package at runtime, which is not included in the split CLI bundle. Core CLI commands, built-in Rust `omp bash`, `omp grep`, `omp config`, and agent sessions are unaffected.
- **Desktop GUI automation (`crates/natives/src/desktop/`):** Stubbed as unsupported on Android (`AxHandle::Unsupported`, `EscapeMonitor = ()`).
- **Clipboard image reads:** `read_image_from_clipboard` returns `None` on Android; plain-text copy/read requires `pkg install termux-api` and the Termux:API Android app.
