# WSL computer use

## Status

WSL2 support for the native `computer` tool is implemented on the
`wsl-native-computer` branch of the `ThunderRonin/oh-my-pi` fork. It is not in a
released omp version. PR can1357/oh-my-pi#24072 was opened, then closed so the
maintainers could be consulted in Discord first. Reopening requires the project
contributor process in `CONTRIBUTING.md`, including a sentence written by the
human contributor. The branch is rebased onto upstream `main` (`e20ca874`,
version 19.9.0) and re-verified there.

The community Windows-computer plugin reaches the Windows host by launching
PowerShell or `cua-driver.exe` through WSL interop. The native addon alone
selected the Linux/Wayland backend under WSLg and never reached the Windows
desktop. This branch adds a Windows helper while keeping the existing native
session API.

## Architecture

```mermaid
flowchart LR
  omp["omp coding-agent worker"] --> adapter["WSL DesktopSession adapter"]
  adapter -->|newline-delimited JSON over stdin/stdout| helper["omp-desktop-helper.exe"]
  helper --> core["existing Windows desktop session core"]
  core --> capture["DWM capture"]
  core --> input["Win32 input"]
  core --> ax["UI Automation"]
  core --> escape["WH_KEYBOARD_LL Escape monitor"]
  escape -->|notification| adapter
  adapter -->|relayed count| supervisor["ComputerSupervisor"]
```

The helper reuses `pi_natives`' desktop session core rather than duplicating
capture, input, AX, ownership, or Escape logic. The `desktop-helper` Cargo
feature enables `napi/noop`, allowing those types to link into an executable
without a JavaScript runtime. The normal addon build does not enable the
feature.

One helper serves the desktop sessions of one computer worker. Windows input
ownership remains coordinated by the existing Windows named mutex, so ownership
is not emulated in the Linux adapter.

## Protocol

`crates/desktop-helper/PROTOCOL.md` is the normative contract. Messages are
newline-delimited JSON, one object per line, with protocol version `1` and a
64 MiB line limit.

- The helper sends `hello` first; mismatched protocol or helper versions are
  rejected.
- Requests carry `id`, optional `session`, `method`, and positional `payload`.
  Method names match the N-API `DesktopSession` methods.
- Responses carry the same `id`, `ok`, and either `payload` or a structured
  error.
- Control messages (`cancel`, `setDeadline`, `heartbeat`, `escapeForget`, and
  `shutdown`) bypass the per-session request queue.
- Notifications push `capabilities`, `screenState`, `controlState`, and
  `escapeStop` state with monotonic sequence numbers.
- Captures return a Windows `dataPath` instead of embedding PNG bytes in JSON.
  The adapter reads that file through the drvfs mount mapping, deletes it, and
  returns the bytes as `data`.

Extension-only desktop APIs (canvas, feed, gesture, paste, viewer, system audio,
AX delta, and feature enumeration) return `Unsupported`; the helper is not a
second implementation of those features.

## Synchronous state and Escape

`ComputerSupervisor` reads Escape state synchronously on the host thread. The
adapter therefore never performs interop from `capabilities`, `screenState`,
`controlState`, or the Escape counter. It returns the latest state received in
`sessionCreate` or a notification.

The Windows helper runs the existing low-level keyboard hook on its dedicated
Escape thread. A physical Escape notification increments the keyed counter and
is pushed to the adapter. The supervisor combines its native count with the
relayed count and clears both on forget. Sequence and epoch checks ignore stale
notifications. The hook ignores injected keys (`LLKHF_INJECTED`), so a synthetic
`keyChord(["Escape"])` cannot prove the physical-key path.

## Helper lifecycle and interop safety

- WSL discovery reads `/proc`, `/proc/mounts`, and the `WSLInterop` binfmt
  entries locally.
- Only the `LOCALAPPDATA` fallback probe executes a Windows command. It is
  asynchronous, capped at 500 ms, and killed with `SIGKILL`; there is no
  synchronous interop probe on the TUI thread.
- The adapter sends a heartbeat every 5 seconds. The helper also refreshes its
  liveness timestamp on any inbound message and exits after 30 seconds without
  activity or when stdin closes.
- A helper crash rejects pending requests with `HelperGone` rather than silently
  switching an active session to WSLg.
- `OMP_COMPUTER_WSL_TARGET=linux` forces the old WSLg backend. `windows`
  requires the helper. `auto` logs and falls back to WSLg only when helper
  resolution reports `WindowsUnavailable`.

## Helper resolution and staging

Resolution order:

1. `OMP_WSL_DESKTOP_HELPER`, when it names an existing file.
2. `%LOCALAPPDATA%\omp\desktop-helper\<version>\omp-desktop-helper.exe`, using
   `OMP_WSL_LOCALAPPDATA`, the inherited `LOCALAPPDATA`, or the bounded probe.

The expected executable and `SHA256SUMS.txt` come from the omp GitHub release
for the running `VERSION`. Downloads stream to a temporary sibling, are checked
against the checksum line for `omp-desktop-helper-win32-x64.exe`, and are
renamed only after verification. Drive paths are translated using actual drvfs
mounts in `/proc/mounts`; `/mnt/c` is not hardcoded. Subdirectory drvfs mounts
are ignored, and duplicate drive roots choose the shortest mount point.

## Bazel and release packaging

`//:omp-desktop-helper-win32-x64` builds the Windows executable through the
existing release transition. The transition sets the static MSVC runtime and
Windows Rust flags. On a Linux host the Windows `opusic-sys` build also needs
`CMAKE_GENERATOR=Ninja`; otherwise its CMake crate auto-selects an MSVC
generator and panics before compilation.

`rust_shared_library` only produces a cdylib, which a Rust executable cannot
link. `crates/natives:pi_natives_rlib` therefore exposes the same sources and
dependencies as an rlib, without the cdylib version-script and link-argument
flags. The helper binary depends on that target.

The release workflow places the executable beside the other release binaries so
`SHA256SUMS.txt` includes it. It is deliberately not uploaded to the existing
build service, whose asset whitelist does not include a desktop helper.

## Verification performed

Environment: WSL2 with interop enabled, Windows host desktop available, omp
source at upstream `main` `e20ca874` (version 19.9.0), Rust
`nightly-2026-12-14`, `cargo-xwin` 0.25.0, and Bun 1.4.5.

A Linux `cargo check` of the helper needs `cmake` and `ninja` on `PATH`:
`wasmtime-c-api-impl` configures its C API through CMake and otherwise fails
with `failed to spawn cmake`. Under Bazel that build script reads PATH from its
`crate.annotation` in `MODULE.bazel`, which lists
`/usr/local/bin:/usr/bin:/bin`; a host whose cmake lives elsewhere needs the
annotation widened.

- `cargo check -p omp-natives --lib` and `cargo check -p omp-desktop-helper`.
- Windows helper cross-build with `cargo xwin` for
  `x86_64-pc-windows-msvc`.
- `bazel build //:omp-desktop-helper-win32-x64` completes on Linux: 908
  actions, a PE32+ x86-64 executable. The rlib target needed three stale
  references removed after the rebase (a `src/syntaxes` glob, an
  `OMP_SYNTAX_SET` env, and a `//crates/diff` dep). The toolchain links through
  `gcc -fuse-ld=lld`, so `ld.lld` must be on the action PATH.
- 520 native desktop Rust tests.
- Affected Bun suites for computer, act, Escape resume, native desktop,
  desktop adapter, and the new WSL tests: 224 tests across `computer`,
  `computer-call`, `computer-wsl`, `escape-resume`, `computer-turn`, and
  `cli-computer-lazy` pass on the rebased branch.
- Helper staging against a local HTTP fixture: matching checksum stages the
  bytes; mismatched checksum rejects and leaves no destination file.
- A session idled for 32 seconds, beyond the 30-second watchdog, then served
  `listDisplays()` successfully.
- Real Windows read-only checks: `win32` capabilities, display enumeration,
  window listing, a 3440×1440 screenshot, and an AX tree read. Re-verified
  after the rebase with a helper cross-built on Linux and executed through
  interop: 215 ms handshake, a 1920×1200 capture, 11 windows, and a 22-node AX
  tree.
- With explicit user consent that the desktop was free: keyboard input into a
  newly launched Command Prompt, desktop-root pointer movement with cursor
  restoration, a Paint drag whose capture changed, and a physical Escape press
  that incremented the keyed stop from 0 to 1.
- The Escape press is only observable during a takeover operation: the
  low-level hook is installed by `acquire_takeover`, so an idle session has no
  hook at all. A press during `holdKeys` cancelled the hold and reported
  `escapeStop` count 1.

Probe processes and windows were restricted to those launched by the probe and
absent from its pre-launch window set. A pre-existing Notepad window was never
used as a typing or cleanup target.

## Known limits and remaining checks

- No released omp version contains the helper asset, so the staging code has
  not been exercised against an actual published release. The local fixture
  covers the code path, not release publication.
- `bun run check` in `packages/coding-agent` exits 1 because `check:types`
  reports pre-existing `TS7016` generated text-import errors: 10 in 8 files at
  `v19.8.11`, 11 in 9 files after the rebase (upstream added one). None are in
  files changed by this branch. oxlint and oxfmt pass.
- The helper extension APIs listed above return `Unsupported`.
- The PR was closed pending maintainer discussion in Discord; the branch and
  commits remain available.
- No issue matching this work was found in `can1357/oh-my-pi` or the community
  Windows-computer plugin repository.

## Branch and commits

- Fork: `ThunderRonin/oh-my-pi`
- Branch: `wsl-native-computer`, rebased onto upstream `main` `e20ca874`
- `feat(computer): add WSL desktop support through a Windows helper`
- `build(natives): link the desktop helper against an rlib target`
- `fix(computer): use startsWith for the Windows path prefix`
- `docs(computer): record WSL backend design and verification`
