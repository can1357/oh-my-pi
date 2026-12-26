# Natives Addon Loader Runtime

This page documents `packages/natives/native/loader-state.js`, the runtime between an ESM entrypoint and a validated `pi_natives.*.node` addon.

## Entrypoints and eager/lazy loading

- `native/index.js` calls `loadNative()` at module evaluation and exposes the generated root API.
- `native/desktop.js`, `native/clipboard.js`, `native/path.js`, and `native/vcs.js` defer native loading. Desktop, path, and VCS wrappers cache their selected class/bindings; clipboard calls `loadNative()` on each invocation. Path helpers return their input unchanged without loading on non-Windows platforms.
- Pure loader helpers are exported for focused tests and do not perform detection or filesystem probing until `loadNative()` or `initLoaderContext()` is called.

A successful call is not memoized by JS. Repeated calls rely on `openNativeAddon`'s cache: it opens each `.node` path once with `process.dlopen` and returns the same exports on every later call, as `require`'s module cache did (a second `dlopen` would run the addon's init again and make new classes). Post-load setup is idempotent or best-effort.

## Loader context

`initLoaderContext()` derives:

- `platformTag`: `${platform}-${process.arch}`;
- package version (the expected addon release, subject to the pre-sentinel compatibility exception below);
- package-local `nativeDir` and the directory of `process.execPath`;
- `nativesDir`: `PI_NATIVES_DIR` first (trimmed, `~`-expanded, and normalized; empty or relative values are ignored), then `$XDG_DATA_HOME/omp/natives` only when `$XDG_DATA_HOME/omp` exists, otherwise `~/.omp/natives`;
- `versionedDir`: `<nativesDir>/<packageVersion>`;
- legacy compiled-binary directory: `%LOCALAPPDATA%/omp` (or `~/AppData/Local/omp`) on Windows, `~/.local/bin` elsewhere;
- workspace/install/compiled mode, optional leaf directory, Windows staging policy, the single `addonFilename` (`pi_natives.<platformTag>.node`), and ordered candidates.

Compiled mode is true when a populated embedded manifest exists, `PI_COMPILED` is set, or `import.meta.url` contains a Bun embedded marker (`$bunfs`, `~BUN`, or `%7EBUN`). A non-compiled load is a workspace load when `nativeDir` is outside a `node_modules` path and the core manifest declares no platform leaf in `optionalDependencies`. A release copied into bun's install cache declares its leaf, so it is an installed package even though its path has no `node_modules` segment. Windows path classification is case-insensitive; other platforms use case-sensitive path matching.

## Platforms and filenames

Supported publish tags are:

- `linux-x64`
- `linux-arm64`
- `darwin-x64`
- `darwin-arm64`
- `win32-x64`
- `win32-arm64`

An unsupported tag is reported only after probing candidates.

x64 addons are built for the x86-64-v2 floor; hot paths pick AVX2 and newer extensions at runtime through CPU-feature detection inside the addon, so the loader does no ISA detection.

Every platform loads one file, `addonFilename = pi_natives.<tag>.node`.

## Candidate ordering

`resolveLoaderCandidates({ addonFilename, ... })` returns one `addonFilename` path per directory, de-duplicated while retaining first occurrence.

### Installed, non-compiled package

1. The leaf package `@oh-my-pi/pi-natives-<tag>`.
2. Package-local `nativeDir`, then the executable directory.

The platform leaf wins over a stale core artifact. Workspace loads deliberately skip leaf resolution. The leaf is found with `require.resolve`; when that misses (a release copied into bun's install cache, where the leaf is a version-pinned sibling `pi-natives-<tag>@<version>@@@N` of the core package), the loader takes the sibling `pi-natives-<tag>` directory in the core package's scope directory that holds `addonFilename`, matching the running version (`pi-natives-<tag>@<version>@@@N`, or the bare `pi-natives-<tag>`).

### Windows `node_modules` staging

When the platform is Windows, the runtime is non-compiled, and `nativeDir` contains a `node_modules` segment:

1. The staged copy in `versionedDir`.
2. The leaf package.
3. Package-local `nativeDir`, then the executable directory.

Before probing, `maybeStageNodeModulesAddon()` copies `addonFilename` from `leafPackageDir ?? nativeDir` to the cache target when it is missing. Existing cache files are retained. This keeps the loaded DLL handle away from the package-manager copy that an update must replace. Directory/copy failures are recorded and normal probing continues.

### Compiled runtime

1. `versionedDir`, then the legacy user-data directory.
2. Package-local `nativeDir`, then the executable directory.

A successfully extracted embedded addon is prepended; when the binary embeds an addon for this platform and version, the unhashed `versionedDir/<addonFilename>` path is dropped, because older builds of the same version may have written it. Windows staging is disabled in compiled mode.

## Embedded manifest and extraction

`embedded-addon.js` is always `embeddedAddon = null` on disk, including the published core. Standalone binary builds replace it in memory with a manifest from `scripts/embed-native.ts` containing:

- `platformTag` and package `version`;
- `file`: basename-only `filename`, decompressed `size`, build-time content `hash`, and `zstdPath`, the embedded `<filename>.zst` zstd frame holding the addon.

Extraction runs only in compiled mode when the manifest's platform and version match. `extractEmbeddedAddon({ file, targetDir })` writes to `<versionedDir>/embedded-<hash>/<filename>`, so two builds of one version never share a path. It rejects a filename that is not a bare basename or a non-hex hash. Extraction hashing verifies new extractions only. A regular file already at that path with the declared size is reused without hashing, so an already-corrupt cached file with the expected size still returns early on that size check and must be removed or moved aside to trigger re-extraction. Otherwise the frame is decompressed, checked against the declared size and xxHash64, written through one writable temporary-file descriptor, fsynced on that same descriptor, read back in bounded chunks and compared byte-for-byte with the verified bytes, then published by rename. If rename fails because another process already published the same path, the existing file is accepted only when its size matches and its bytes match the verified content. Unreadable frames, corrupt frames, size mismatches, hash mismatches, and read-back mismatches are errors. After a successful load, `pruneStaleEmbeddedAddons({ targetDir, keepHash })` best-effort removes other builds' `embedded-<hash>` directories that are past the cleanup grace period and not in use.

Extraction errors are accumulated; the loader continues to ordinary candidates.

## Candidate validation and post-load setup

For each candidate:

1. Emit a startup marker when enabled.
2. Open `candidate` with `openNativeAddon`, which calls `process.dlopen` once per path. Bun's `require` cannot load a module from a path that contains `?`, which a `HOME`, `PI_NATIVES_DIR` or install directory can hold; `dlopen` takes the path as it is. A failed open records `dlopen`'s reason for the candidate, caches nothing, and the next candidate is tried.
3. Unless this is workspace development, require `__piNativesBuildVersion()` to return the package version. The build pipeline writes that version into a fixed 64-byte slot (`PI_NATIVES_VERSION_STAMP:<version>` + NUL padding) after linking (`scripts/stamp-native-version.ts`, called from every `scripts/bazel-natives.ts` install, the local cargo build, and the Nix package build), so a release bump edits no Rust input. Addons published before the stamp expose a per-release `__piNativesV<version_with_underscores>` export instead; those are still read as their release for diagnosis.
4. Call `__ompInstallTokioRuntime()` if the addon provides it.
5. Best-effort remove valid semantic-version cache directories older than the current version.
6. Return the bindings.

The version error distinguishes a previous addon still resident in the current process from a stale file on disk. If the loaded exports report an older release but the candidate bytes contain the current stamp (`PI_NATIVES_VERSION_STAMP:<packageVersion>\0`), the diagnostic says to restart. Otherwise it says to reinstall. The loader does not validate all public exports. As a compatibility exception, an addon with no release identity is accepted if it has `countTokens`, `executeShell`, `visibleWidth`, and a `DesktopSession` with `capture`, `execute`, and `close`, and the candidate bytes do not carry the expected current stamp. An unstamped current addon that exposes the stamp reader is not eligible.

Workspace development skips the version check entirely, so a checkout that pulled a newer release boots before its rebuild. That tolerance is not silent: `native/index.js` uses `missingNativeExport(symbol)` for missing ordinary function exports (release-identity functions remain raw passthroughs), which is `undefined` on a current addon and a throwing stub on a stale one naming the symbol, the addon path, the loaded and expected releases, and `bun run build:native`. `nativeAddonStatus()` reports the same identity (`path`, `version`, `packageVersion`, `stale`) for callers that surface it themselves.

Rust module initialization installs crash diagnostics but does not spawn runtime threads under the dynamic-loader lock. The optional post-load hook installs bounded Windows Tokio and Rayon pools. It is best-effort; older addons or hook failures fall back to napi-rs behavior. Set `PI_DEBUG_STARTUP` to emit synchronous `[startup]` markers to stderr, including hook success/failure.

Cache cleanup ignores read/delete failures and removes only directories named with an older `major.minor.patch` release and an mtime at least ten minutes old that no running process still uses: on Linux, a mapping in a readable `/proc/<pid>/maps`; on macOS, any `lsof` result or failed probe. Other users' processes cannot be inspected on Linux and do not keep a directory. A directory found in use gets its mtime refreshed so later starts skip the scan for the grace period. `prepareNativeVersionDir()` refreshes the directory mtime before extraction or staging to protect concurrent starts. Cleanup preserves current/future versions, prerelease/non-version names, ordinary files, and recently active or in-use directories.

## Failure diagnostics

If no candidate succeeds:

- an unsupported tag throws `Unsupported platform: <tag>`, the supported list, and issue guidance;
- a supported tag throws `Failed to load pi_natives native addon for <platformTag>`, followed by every candidate/preparation error and mode-specific help.

Compiled help lists expected cache paths, suggests deleting the versioned directory, and prints release-download `curl` commands. Installed-package help suggests reinstalling, the local host build (`bun --cwd=packages/natives run build`), and explicit `scripts/bazel-natives.ts <target> --dest packages/natives/native` builds.

## Lifecycle

```text
entrypoint evaluates or lazy wrapper is invoked
  -> initialize loader context
  -> extract matching embedded addons, if any
  -> otherwise stage Windows node_modules addon, if applicable
  -> open candidates in deterministic order (process.dlopen, once per path)
       -> validate release stamp outside workspace development
       -> install optional post-load runtime; record addon identity
       -> best-effort clean older version caches
       -> return bindings
  -> no success: throw unsupported-platform or aggregated load error
```
