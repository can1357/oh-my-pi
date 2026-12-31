# Changelog

## [Unreleased]

### Fixed

- Fixed `bun test` runs writing your real `~/.omp/plugins` and `~/.omp/marketplaces.json` (or their profile or `$XDG_DATA_HOME/omp` equivalents). In a process that Bun's test runner runs, the plugin path getters give a directory of that process's own instead, also for a test that timed out and runs on after its spies were restored, for a temp home whose `.omp` or plugins directory links to yours, for a project whose plugins directory or plugin registry links to yours, or whose `.omp` does (a project whose `.omp` links straight to your base config root or plugin data root is not a project anchor at all, so discovery skips it), and for Bun and `node:worker_threads` workers. On Linux every thread of the process shares that directory when `/proc/self/environ` and `/proc/self/stat` are readable; on macOS and Windows, and on Linux without those reads, a worker that loads pi-utils first, or sets its own temp dir, can get one of its own. Your roots come from the environment the process started with (on Linux `/proc/self/environ` when it is readable, else `process.env` when pi-utils loads) and from that environment again with each missing or empty start value of `XDG_DATA_HOME` and `PI_CONFIG_DIR` replaced by the first nonempty value in OMP's `.env` files, in the order env.ts applies them: once for the files env.ts reads (the `.env` of the project current when pi-utils loads and the agent, config-root and home `.env` of the profile it uses), and once for the agent, config-root and home `.env` of the profile it started with; for the start profile's agent `.env` in the default profile, the start environment's `PI_CODING_AGENT_DIR` is followed as given, even where the default-profile resolver would ignore it. The plugin writers skip a stored cache, catalog, registry or lockfile path that leads into your plugin state, and a registry write first attempts to unlink a file or link at its staging path. Outside the test runner no new plugin-state reads happen. Not covered: a link, hard link or stored plugin path that a test itself plants to point at your files, other than those above (such as a hard link at a staging path whose unlink fails, or a hard-linked `package.json`); a root that only the launch project's `.env` names when a test changes its working directory before its first pi-utils import; other changes a test makes to its environment before that import; and a process the test spawns, which the runner does not run and which resolves plugin state by the normal path rules for the `HOME`, `XDG_DATA_HOME` and profile it gets. The other way round, a test that points OMP at a config of its own before its first pi-utils import can have its own plugin state moved to its private directory, where it stays isolated. The user-root check of project discovery deduplicates its user-root candidates before it resolves them ([#23307](https://github.com/can1357/oh-my-pi/pull/23307) by [@sjawhar](https://github.com/sjawhar))

## [19.9.1] - 2026-12-30

### Added

- ACP clients can rename sessions with `ClientSideConnection.setSessionTitle` and its request and response types ([#23021](https://github.com/can1357/oh-my-pi/pull/23021) by [@Phoenix-](https://github.com/Phoenix-)).
- ACP agents can report an unknown session with `RequestError.sessionNotFound`, which carries the `sessionId` the protocol recommends ([#23021](https://github.com/can1357/oh-my-pi/pull/23021) by [@Phoenix-](https://github.com/Phoenix-)).

### Fixed

- Fixed `ssh://` host listings rejecting read selectors such as `ssh://:raw` or `ssh://:1-10` ([#24969](https://github.com/can1357/oh-my-pi/pull/24969) by [@eggpeat](https://github.com/eggpeat)).

## [19.8.16] - 2026-12-29

### Changed

- `isUnexpectedSocketCloseMessage` now recognizes “connection lost after …, no response received” errors as unexpected socket closures ([#19513](https://github.com/can1357/oh-my-pi/pull/19513) by [@will-bogusz](https://github.com/will-bogusz)).

## [19.8.15] - 2026-12-27

### Added

- Added `isProjectTrusted()` to check whether a project is trusted and `distrustProject()` to revoke that trust.
- Added `configBaseDir()` to get the base configuration directory.
- Added `LRUCache.entries()` to iterate over cached key-value pairs ([#24267](https://github.com/can1357/oh-my-pi/pull/24267) by [@Xytronix](https://github.com/Xytronix)).

### Fixed

- Fixed login retries that occurred too early when a provider reported a rate-limit wait time in multiple units, such as minutes and seconds or days and hours ([#24423](https://github.com/can1357/oh-my-pi/pull/24423) by [@will-bogusz](https://github.com/will-bogusz)).

## [19.8.13] - 2026-12-24

### Added

- Exported read-selector and URL-scheme utilities from `@oh-my-pi/pi-utils`: `splitPathAndSel`, `splitInternalUrlSel`, `isAlternateFormReadSelector`, `LINE_RANGE_CHUNK_SOURCE`, `splitUrlScheme`, and the `InternalUrlSelectorSpec` type ([#23843](https://github.com/can1357/oh-my-pi/pull/23843) by [@eggpeat](https://github.com/eggpeat)).

### Fixed

- Fixed an unhandled promise rejection in `withTimeout` when the supplied signal was already aborted and the wrapped promise rejected later ([#23355](https://github.com/can1357/oh-my-pi/pull/23355) by [@brixtonpham](https://github.com/brixtonpham)).

## [19.8.12] - 2026-12-23

### Fixed

- `materializeString` now keeps ASCII and Latin-1 text 8-bit instead of copying it to UTF-16, halving memory for retained truncated tool output and raw SSE debug lines ([#23526](https://github.com/can1357/oh-my-pi/pull/23526) by [@Samyazz](https://github.com/Samyazz)).

## [19.8.7] - 2026-12-21

### Added

- Added `prompt.blocks(source)` to list the names of all `{% block %}` and `{% slot %}` anchors declared in a template.

## [19.8.3] - 2026-12-19

### Added

- The utils package now exports `flattenLine`, previously available from `@oh-my-pi/pi-tui/text/sanitize`. It collapses consecutive whitespace into a single space and trims leading and trailing whitespace ([#23299](https://github.com/can1357/oh-my-pi/pull/23299) by [@pasquale95](https://github.com/pasquale95)).

## [19.8.1] - 2026-12-18

### Fixed

- Fixed `readBoundedBody` hanging on a stalled body when its abort signal was already aborted ([#23297](https://github.com/can1357/oh-my-pi/pull/23297) by [@brixtonpham](https://github.com/brixtonpham))

## [19.8.0] - 2026-12-17

### Changed

- `browsers.install()` now resumes an interrupted browser download instead of starting over.

## [19.7.0] - 2026-12-15

### Fixed

- Fixed `patchInputPaths` to recognize affected files in `apply_patch` input wrapped in an `EOF` heredoc or starting with an indented file header, without mistaking patch context lines for file headers ([#22852](https://github.com/can1357/oh-my-pi/pull/22852) by [@pasquale95](https://github.com/pasquale95)).
- Fixed an issue that prevented esbuild from bundling `@oh-my-pi/pi-utils/dirs` ([#22850](https://github.com/can1357/oh-my-pi/pull/22850) by [@pasquale95](https://github.com/pasquale95)).

## [19.6.0] - 2026-12-12

### Fixed

- Truncated text no longer ends in a broken character (`�`) when the cut falls inside an emoji or other character outside the Basic Multilingual Plane ([#22589](https://github.com/can1357/oh-my-pi/pull/22589) by [@sarankumar1325](https://github.com/sarankumar1325)).
- Compact numbers and byte sizes just under a unit boundary now show the next unit (`1M`, `1.0MB`) instead of `1000K` or `1024.0KB` ([#22587](https://github.com/can1357/oh-my-pi/pull/22587) by [@sarankumar1325](https://github.com/sarankumar1325)).
- `.editorconfig` files that set `indent_style`, `indent_size` or `tab_width` to `unset` now clear the inherited value instead of keeping it ([#22590](https://github.com/can1357/oh-my-pi/pull/22590) by [@sarankumar1325](https://github.com/sarankumar1325)).

## [19.5.1] - 2026-12-11

### Fixed

- First-time installations of optional runtimes now time out after 10 minutes instead of hanging indefinitely ([#12276](https://github.com/can1357/oh-my-pi/issues/12276), [#22428](https://github.com/can1357/oh-my-pi/pull/22428) by [@Yahiro025](https://github.com/Yahiro025)).

## [19.5.0] - 2026-12-11

### Breaking Changes

- Removed `getSessionOwnersDir()`. The daemon now tracks live session ownership, so there is no longer a per-session lock directory to inspect.

### Added

- Added `openSqliteReader` to open an existing SQLite database in query-only mode by default, even when its WAL sidecar files are missing on Apple platforms ([#22434](https://github.com/can1357/oh-my-pi/pull/22434) by [@wolfiesch](https://github.com/wolfiesch)).
- Added `mathCloserEnd` to `math-delimiters` to locate the end of a matching closing delimiter even when the enclosed content is not treated as math.

### Fixed

- Fixed plain prose containing adjacent words and no backslashes between `$` or `$$` delimiters being rendered as a run-together formula.

## [19.4.10] - 2026-12-09

### Breaking Changes

- Removed `@oh-my-pi/pi-utils/xml`. Use `Bun.XML.parse` to parse XML documents.

### Added

- Added an `onComment` option to `readSseEvents`. Observers passed to `readSseJson` and `readSseJsonOrText` now receive SSE keep-alive comments as frames with the `comment` field set.

### Changed

- Markdown emphasis, link, and bracket matching ignores delimiters inside ANSI escape sequences ([#22350](https://github.com/can1357/oh-my-pi/pull/22350) by [@nurseiit](https://github.com/nurseiit))
- Hex colors now follow Bun’s palette mapping in 16- and 256-color terminals. Truecolor output and style resets are unchanged.

## [19.4.9] - 2026-12-08

### Breaking Changes

- `TempDir.create()`/`createSync()` now create relative prefixes under the OS temp dir instead of the current working directory, and the `@` prefix marker is gone; pass an absolute prefix to choose another parent directory.

### Added

- Added an `onRetry` callback to `fetchWithRetry` that reports the attempt number, HTTP status or error reason, and delay before each retry wait.
- Added `getAgentCacheDir()` to locate the cache directory for regenerable per-agent files. It returns `$XDG_CACHE_HOME/omp/cache` when XDG caching is enabled ([#22145](https://github.com/can1357/oh-my-pi/pull/22145) by [@Parsifa1](https://github.com/Parsifa1)).

### Fixed

- `fetchWithRetry` now retries connection resets and related socket errors even when the error message omits the error code ([#21799](https://github.com/can1357/oh-my-pi/pull/21799) by [@asuffield](https://github.com/asuffield)).
- `parseHTML` now preserves the case of SVG element names such as `linearGradient` and `clipPath`, so gradients, clip paths, and filters render correctly after serialization.

## [19.4.8] - 2026-12-07

### Added

- Added `stringifyJsonLine` and `escapeJsonLineBreakers` to `@oh-my-pi/pi-utils/json` to keep each JSON Lines record on a single line, even for readers that recognize extra line separators, such as Python’s `str.splitlines()` ([#22062](https://github.com/can1357/oh-my-pi/pull/22062) by [@abilliontokens](https://github.com/abilliontokens)).

## [19.4.4] - 2026-12-04

### Fixed

- Recognize `EPROTO`, TLS handshake failures, and standard POSIX transport errnos (`ECONNRESET`, `ETIMEDOUT`, etc.) in `isRetryableError` so `fetchWithRetry` retries transient socket and TLS drops ([#21689](https://github.com/can1357/oh-my-pi/pull/21689) by [@adao-max](https://github.com/adao-max)).
- Fixed oversized JSON reads hanging while source cancellation settles ([#21625](https://github.com/can1357/oh-my-pi/pull/21625) by [@dogac-fal](https://github.com/dogac-fal)).
- A SQLite quarantine that cannot move a damaged store aside (Windows refusing the unlink while another process holds it) no longer leaves its full copy of the store behind ([#21611](https://github.com/can1357/oh-my-pi/pull/21611) by [@Xytronix](https://github.com/Xytronix))
- Fixed runtime installs being trusted as complete when only the first dependency exists: a `bun install` that failed partway (e.g. a trusted postinstall erroring) is now detected and retried on the next use (#21731), and concurrent waiters re-probe under the install lock instead of rerunning `bun install` on an already-complete tree ([#21740](https://github.com/can1357/oh-my-pi/pull/21740) by [@koeria](https://github.com/koeria)).

## [19.4.3] - 2026-12-04

### Breaking Changes

- Replaced the stderr guard (`suppressTerminalStderr`, `restoreTerminalStderr`, `setStderrRedirectTarget`, `isTerminalStderrSuppressed`) with the terminal output guard (`guardTerminalOutput`, `releaseTerminalOutput`, `setTerminalOutputRedirectTarget`, `isTerminalOutputGuarded`, `terminalOutputFd`), which can also keep stdout off the terminal

## [19.4.2] - 2026-12-03

### Added

- Added `getForeignConfigReviewedPath()` and `getTaskAgentsCachePath()` to locate the migration review marker and task-agent cache, respectively, in their XDG directories ([#21388](https://github.com/can1357/oh-my-pi/pull/21388) by [@Parsifa1](https://github.com/Parsifa1)).

### Fixed

- A rate limit stated as hours and minutes ("will reset in 9 hours 45 minutes", as Devin words its per-model limits) now blocks the model or login, and sets the retry wait, for the minutes too instead of only the whole hours ([#21471](https://github.com/can1357/oh-my-pi/pull/21471) by [@will-bogusz](https://github.com/will-bogusz))

## [19.4.1] - 2026-12-01

### Fixed

- Fixed HTTP retry hint parsing: `Retry-After` HTTP-date values and delimited numeric values in response bodies are now recognized, and `asctime` headers without a timezone are no longer read as local time ([#21184](https://github.com/can1357/oh-my-pi/pull/21184) by [@b0r1sOm4g0](https://github.com/b0r1sOm4g0)).
- Fixed bash commands on the main session thread picking up dotenv-only values from the launch directory after `omp --cwd`, a resume, or a `/move` before the first command. Launching from the home directory works the same as before ([#21059](https://github.com/can1357/oh-my-pi/pull/21059) by [@Dangerboi](https://github.com/Dangerboi)).
- Fixed `resolveEquivalentPath` so it expands Windows 8.3 short-name aliases. Short and long spellings of the same path are now treated as the same path ([#18305](https://github.com/can1357/oh-my-pi/issues/18305), [#21127](https://github.com/can1357/oh-my-pi/pull/21127) by [@koeria](https://github.com/koeria)).

## [19.4.0] - 2026-11-30

### Breaking Changes

- Replaced the Handlebars-style prompt template engine with a strict Jinja2-subset engine that supports `{% if %}`, `{% for %}` and `{{ value | filter }}`. `prompt.registerHelper`, partials and `{{{ }}}` have been removed. Rendering an `undefined` value now throws unless the render is lenient. Interpolated values are no longer reformatted.

### Added

- Added prompt composition tools: `prompt.fragment`, `prompt.doc`, named `{% block %}` anchors, empty `{% slot name %}` anchors and `prompt.filter` for custom template filters. Templates also support `sep` for separators between loop items and `??` for missing-value fallbacks. The `??` fallback treats `0`, `false` and `""` as real values.
- Added an xterm-style `convertEol` option to the `vterm` terminal. With it on, each `\n` also returns the cursor to column 0. Also added `discardScrollback()` for readers that copy rows out as they scroll off the screen.
- Added `initializeSqliteSchema(db, apply)` for SQLite schema initialization that is safe to run repeatedly. It takes a write lock only when the schema needs to change ([#17968](https://github.com/can1357/oh-my-pi/pull/17968) by [@sjawhar](https://github.com/sjawhar)).

### Fixed

- Fixed recovery from a damaged store so that readable input history, session titles and recaps are kept, including records between two damaged regions ([#16144](https://github.com/can1357/oh-my-pi/pull/16144) by [@jchanghong023](https://github.com/jchanghong023)).

## [19.3.0] - 2026-11-28

### Breaking Changes

- Removed the `getToolsDir()` export. Custom tool discovery is unchanged.
- `@oh-my-pi/pi-utils/chalk` now detects color support on first use rather than at import time. Replace `supportsColor` and `supportsColorStderr` with `detectColorLevel(process.env, Boolean(stream.isTTY))`, using the corresponding output stream.

### Added

- Added `getBunStubDir()` to locate the cache directory for the `bun` executable stub used by compiled applications.

### Fixed

- Startup diagnostics now report elapsed wall time, distinguish overlapping and unfinished phases, and separate optional module read and evaluation times without counting loader gaps. `PI_TIMING=full` includes sub-millisecond phases and reports custom tool preparation, import, and factory times by file.
- HTTP 429 retry guidance now honors the quota reset timestamp in `rests until <ISO-8601>` responses.
- Fixed `parseImageMetadata` not reporting dimensions for lossless WebP images with short VP8L headers.
- `NODE_EXTRA_CA_CERTS` now extends the runtime’s default trust store without dropping system certificates enabled by `NODE_USE_SYSTEM_CA=1`, including for remote MCP requests over HTTP or SSE ([#18556](https://github.com/can1357/oh-my-pi/issues/18556)).

## [19.2.1] - 2026-11-25

### Added

- Added path utilities for checking whether a path exists and whether it is lexically contained within another path without resolving symlinks.
- Added `errorMessage()` to `@oh-my-pi/pi-utils/type-guards` for retrieving message text from thrown values.
- Added `Laps` for timing the phases of a multi-step async path as one log record.

### Fixed

- Fixed path containment checks for files and directories whose names begin with `..`.

## [19.2.0] - 2026-11-25

### Fixed

- Fatal interactive errors now display a concise cause and the path to the full log after terminal cleanup, while piped stderr continues to include the stack trace.
- Fixed HTML parsing so <textarea> and <title> content is treated as text, preserving literal angle-bracket content while still decoding entities.
- Child processes created by ptree without an explicit environment now inherit the current Bun environment, including values loaded from .env files after startup, on all platforms.

### Removed

- Removed the public getProviderInFlightRoot() API; provider in-flight limits no longer rely on a lease directory.

## [19.1.0] - 2026-11-21

### Added

- Added `LinearRegExp` (`@oh-my-pi/pi-utils/regex`), a JavaScript-compatible regular expression engine that avoids catastrophic backtracking, with support for scoped modifiers, Unicode modes and properties, Unicode set operations, large repetitions and literal dictionaries, fixed-width block counts, and additional character classes.
- Added `RegexStream` for detecting regular-expression matches in text received incrementally in chunks.
- Added `getCodexClientVersionPath()` to locate the Codex client version cache record under the initialized `$XDG_CACHE_HOME/omp` directory.

### Changed

- Improved `LinearRegExp` performance for scans and searches involving delimiters, word backreferences, required literals or suffixes, lookbehinds, and large character alphabets.

### Fixed

- Fixed RAR4 extraction stalling for seconds per filter on archives that declare an out-of-range delta filter channel count; such archives are now rejected as corrupt.
- Fixed `formatAge` to display durations of one year or more in years, such as `23y ago`, instead of months.

## [19.0.0] - 2026-11-18

### Added

- Added utilities for formatting and parsing session spill URLs using the `local://N.log` format.
- Added `postmortem.exitCleanlyOnStopSignals()` so long-running services exit successfully after completing cleanup on SIGINT or SIGTERM.

### Fixed

- Fixed Windows shell discovery incorrectly selecting the WSL `bash.exe` launcher, which could cause services to run under WSL.
- Fixed archive opening so the extraction-size limit is enforced when an oversized member is read rather than preventing access to the entire archive.
- Fixed `OMP_LOG_LEVEL` so it also controls console output from services such as `omp auth-broker serve`, not just log-file output.
- Fixed Markdown parsing so emphasis and link labels are not prematurely terminated by marker characters inside code spans, autolinks, inline HTML tags, or link destinations.

## [18.22.2] - 2026-11-18

### Added

- Added `readBoundedBody` and `readBoundedJson` for reading HTTP response bodies with a size limit, with an optional signal so a stalled peer cannot outlive the caller's deadline ([#18955](https://github.com/can1357/oh-my-pi/pull/18955) by [@Xytronix](https://github.com/Xytronix))

## [18.21.0] - 2026-11-16

### Fixed

- Fixed bare URLs swallowing the following word when Korean, Japanese, or Chinese text follows a parenthesized URL without a space.

## [18.20.3] - 2026-11-16

### Fixed

- Fixed HTML-to-Markdown conversion for fetched and pasted HTML to preserve whitespace in inline elements, maintain code indentation in preformatted blocks, and avoid inserting stray blank lines between block elements.

## [18.20.2] - 2026-11-14

### Added

- Added a profile-aware data directory for managed Antigravity CLI installations and isolated account state.

## [18.20.1] - 2026-11-14

### Added

- Added `mixHex` for blending two hexadecimal colors.

### Fixed

- Improved extraction of Cloud Code Assist quota reset information, including compound durations and reset timestamps, to provide more accurate retry guidance.

## [18.19.0] - 2026-11-12

### Added

- Added browser utilities exposing trusted browser archive extraction limits and the installed WebKit host executable path.

## [18.18.9] - 2026-11-11

### Added

- Added `prompt.renderTracked`: renders a template like `prompt.render` and reports where each `{{#each}}` iteration over a tracked item lands in the output ([#17971](https://github.com/can1357/oh-my-pi/pull/17971) by [@c-w-z](https://github.com/c-w-z))
- Added `prompt.closeCodeFence`: closes a code fence a text leaves open, by the same rule `prompt.format` uses ([#17971](https://github.com/can1357/oh-my-pi/pull/17971) by [@c-w-z](https://github.com/c-w-z))

## [18.18.8] - 2026-11-11

### Removed

- Removed `getConfigAgentDirName()`; use `getAgentDir()`, which also honors `PI_CODING_AGENT_DIR` ([#18684](https://github.com/can1357/oh-my-pi/issues/18684))

## [18.18.2] - 2026-11-08

### Added

- Added utilities for reading OpenTelemetry configuration from omp-managed `.env` files, including `$otelEnv` and `withOmpOtelEnv`.
- Added filesystem path utilities for checking paths through symlinked roots, including paths that do not yet exist, and for optionally propagating filesystem errors in directory checks.

### Fixed

- Fixed relaxed JSON parsing so `__proto__` is preserved as a regular own property rather than modifying the parsed object's prototype.
- Fixed SIGHUP handling so stopped terminal sessions display recovery hints, including the `--resume` command.

## [18.18.0] - 2026-11-07

### Fixed

- Fixed abort signals leaving command output reads blocked when a descendant keeps stdout or stderr open after the root process exits. ([#18309](https://github.com/can1357/oh-my-pi/pull/18309) by [@eggpeat](https://github.com/eggpeat))

## [18.17.0] - 2026-11-06

### Added

- Added `getUpdateStateDir()`, returning the auto-update state directory (`~/.omp/update`).
- Added `logger.setLogForwarder()` and `logger.emitForeign()` to forward log records across threads, preserving context and timestamps.
- Added `expandTilde()` to expand a leading `~` to the home directory.

### Fixed

- Fixed `spawn`/`exec` timeouts never firing when the command's root exited before `spawn()` returned, which let a descendant holding stdout or stderr stall output reads until it exited.
- `ptree` commands with `subreaper: true` now reliably terminate all descendants on graceful shutdown.
- `fatal()` in a worker thread now reaches the parent's `error` listeners instead of only exiting with code 1.
- Fixed the terminal stderr guard leaking a copy of the terminal into processes spawned from native code.

## [18.16.0] - 2026-11-02

### Added

- Added `isPidAlive` (signal-0 liveness probe) and `asStrictBytes` (a `Uint8Array` narrowed to its own `ArrayBuffer` for WebCrypto)
- Added `ensureSqliteLockShim()`, which `openSqliteDatabase`/`openSqliteDatabaseSync` call before opening a store, so on Linux the process's SQLite locks are open-file-description locks that other closes of the file cannot release ([#15586](https://github.com/can1357/oh-my-pi/issues/15586))
- Added `assertNotHeldOpen(path)` (`@oh-my-pi/pi-utils/held-file`), which throws `EBUSY` for a SQLite database or `-shm` this process holds open ([#15586](https://github.com/can1357/oh-my-pi/issues/15586))

### Changed

- `acp` runtime validators (`zNewSessionResponse`, `zSessionNotification`, …) now report each failing field's path and reason in `error.issues` instead of a single `Invalid <label>`; `ValidationError` issue paths are typed `PropertyKey[]` ([#17699](https://github.com/can1357/oh-my-pi/pull/17699))

## [18.15.0] - 2026-11-01

### Added

- Added abortable `sleepUntil` for wall-clock deadline waits that include system sleep, with bounded timer slices to recheck deadlines after resume ([#17606](https://github.com/can1357/oh-my-pi/pull/17606) by [@zhiland](https://github.com/zhiland)).

### Fixed

- Importing pi-utils no longer installs process-wide signal and fatal handlers in embedding hosts; exit-time cleanup stays installed ([#17674](https://github.com/can1357/oh-my-pi/issues/17674)).

## [18.14.2] - 2026-10-31

### Added

- Added `oklabDistance`, the perceptual distance between two hex colors ([#17520](https://github.com/can1357/oh-my-pi/pull/17520))

## [18.14.1] - 2026-10-31

### Added

- Added `isFileLockHeld`, which reports whether a file lock is held without acquiring it ([#17428](https://github.com/can1357/oh-my-pi/pull/17428) by [@andrebrait](https://github.com/andrebrait))

## [18.14.0] - 2026-10-29

### Added

- Added `logger.withContext(fields, fn)` to attach contextual fields to all records produced during a function and its asynchronous work, plus `logger.withoutContext(fn)` for work that should not inherit caller context.

### Fixed

- Fixed `untilAborted` so promises passed to an already-aborted signal are still observed, preventing later rejections from being reported as unhandled.

## [18.13.3] - 2026-10-28

### Changed

- Updated Bun engine requirement to ≥1.4.4

## [18.13.2] - 2026-10-27

### Added

- Added `deadlineMs` and `waitMessage` cleanup registration options: shutdown waits longer for that callback, but only while it is still pending, and says so on stderr once nothing else is left to wait for ([#17128](https://github.com/can1357/oh-my-pi/pull/17128) by [@sjawhar](https://github.com/sjawhar))
- A process stopped by SIGTERM now prints its registered recovery commands after the terminal is handed back, so a stopped omp session shows `omp --resume <id>` instead of leaving its last frame above the shell prompt like a crash ([#17119](https://github.com/can1357/oh-my-pi/pull/17119) by [@sjawhar](https://github.com/sjawhar))

### Fixed

- Fixed plain TAR archives requiring a whole-container memory buffer to list entries or read a selected member ([#17175](https://github.com/can1357/oh-my-pi/pull/17175) by [@alphastorm](https://github.com/alphastorm))

## [18.13.1] - 2026-10-27

### Added

- Added an optional `maxFractionDigits` to `formatNumber()` that caps decimals on values below 1,000 ([#16973](https://github.com/can1357/oh-my-pi/pull/16973) by [@DusKing1](https://github.com/DusKing1))

## [18.13.0] - 2026-10-26

### Added

- Added `parseHeifImageMimeType()`, which identifies HEIC, HEIF and AVIF images from a file header ([#16612](https://github.com/can1357/oh-my-pi/pull/16612) by [@will-bogusz](https://github.com/will-bogusz))
- Added `$whichAll()`, which returns every PATH match for a command in PATH order ([#16824](https://github.com/can1357/oh-my-pi/issues/16824))

### Changed

- Faster lenient JSONL session parsing when recovering past malformed lines ([#16995](https://github.com/can1357/oh-my-pi/pull/16995) by [@GTanger](https://github.com/GTanger))

### Fixed

- `setProcessName()` no longer assigns `process.title` on Windows, where it overwrites the shared console title ([#16842](https://github.com/can1357/oh-my-pi/issues/16842))
- `setProcessName()` no longer assigns `process.title` on Windows, where it overwrites the shared console title ([#16842](https://github.com/can1357/oh-my-pi/issues/16842))
- Fixed inline code spans rendering flush against the surrounding text when a backslash preceded the closing backtick ([#16972](https://github.com/can1357/oh-my-pi/pull/16972) by [@akainth015](https://github.com/akainth015))

## [18.12.6] - 2026-10-21

### Added

- Added `RpcConnection.requestCancellable()` and `Client.requestPermission(params, { signal })`; client connections abort a handler and answer `-32800` when the peer sends `$/cancel_request`, while agent connections keep running the request and return its real result ([#15885](https://github.com/can1357/oh-my-pi/pull/15885) by [@marcintustin](https://github.com/marcintustin))

## [18.12.4] - 2026-10-20

### Breaking Changes

- `readTarEntriesFromBuffer()` in `@oh-my-pi/pi-utils/ar/tar` now returns `Promise<ArchiveIndexEntry[]>` instead of `ArchiveIndexEntry[]`; `await` its result ([#16394](https://github.com/can1357/oh-my-pi/pull/16394) by [@will-bogusz](https://github.com/will-bogusz))

### Added

- Added `maxStreamSize` to `ArchiveLimits` (default 4 GB): the most a large `.tar.gz` or `.tar.zst` may decompress in one pass, so a decompression bomb fails instead of running without bound ([#16394](https://github.com/can1357/oh-my-pi/pull/16394) by [@will-bogusz](https://github.com/will-bogusz))

### Fixed

- Fixed `bun test` runs writing their logs into your real `~/.omp/logs`: test processes now log to a per-user `omp-test-logs-<uid>/` under the OS temp dir ([#16386](https://github.com/can1357/oh-my-pi/pull/16386) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed `.tar.gz` and `.tar.zst` archives that decompress past 256 MB failing to list or read with a raw `Cannot create a Buffer larger than …` error; a bare `.gz` or `.zst` that large now names the archive size limit ([#16394](https://github.com/can1357/oh-my-pi/pull/16394) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed frontmatter repair deleting HTML comments from document bodies and plain markdown; it now strips only leading comments ahead of the opening delimiter, so prompt bodies keep their comments ([#16481](https://github.com/can1357/oh-my-pi/pull/16481) by [@adi-IL](https://github.com/adi-IL)).

## [18.12.2] - 2026-10-18

### Added

- Added `readSalvageableRows()` to read the rows of a damaged SQLite table that are still readable, skipping only the damaged pages ([#15751](https://github.com/can1357/oh-my-pi/pull/15751) by [@Shadorain](https://github.com/Shadorain))

## [18.12.0] - 2026-10-17

### Added

- Added `sanitizeTextDeep()`, which applies `sanitizeText()` to every string in a JSON-shaped value without mutating it ([#15963](https://github.com/can1357/oh-my-pi/issues/15963))

### Fixed

- Fixed Windows archive extraction overwriting existing files or following existing symlinks when copying a symlink entry without symlink privileges ([#15931](https://github.com/can1357/oh-my-pi/pull/15931) by [@jchanghong023](https://github.com/jchanghong023)).

## [18.11.3] - 2026-10-16

### Fixed

- Fixed Markdown fence info-string parsing to keep backtick-containing backtick openers as paragraph text while accepting backticks in tilde info strings and Unicode line separators in either fence's info string ([#15928](https://github.com/can1357/oh-my-pi/pull/15928) by [@jchanghong023](https://github.com/jchanghong023)).
- Fixed `parseHTML` treating `<link>` in RSS/Atom documents as an HTML void element, which dropped the URL text of RSS `<link>…</link>` ([#15954](https://github.com/can1357/oh-my-pi/issues/15954))

## [18.11.2] - 2026-10-16

### Added

- Exported `sqliteFileIdentity()`, so a caller holding a long-lived SQLite connection can tell when its path now names a different file (e.g. after a corrupt store was quarantined and replaced) ([#14361](https://github.com/can1357/oh-my-pi/pull/14361) by [@F0Rextasy](https://github.com/F0Rextasy))
- Added `slugify()`, the shared lowercase ASCII kebab-case helper with an optional `maxLength` ([#14283](https://github.com/can1357/oh-my-pi/pull/14283) by [@jaredlyon](https://github.com/jaredlyon))

### Fixed

- Fixed an unhandled rejection when a subprocess is spawned with an already-aborted signal ([#15750](https://github.com/can1357/oh-my-pi/pull/15750) by [@harshaygadekar](https://github.com/harshaygadekar))

## [18.10.0] - 2026-10-12

### Added

- Added `getMnemopiEmbedRuntimeDir()` for the shared mnemopi embedding server endpoints and logs.

### Fixed

- Fixed `ChildProcess.kill()` silently leaving the child running when the native process handle could not be resolved or used; it now signals the child directly and escalates to SIGKILL after the grace period.

## [18.9.2] - 2026-10-11

### Changed

- Improved streaming JSON parsing performance for tool arguments containing many string values.

### Fixed

- Fixed parsing of long strings that contain closing delimiters other than double or single quotes.

## [18.9.0] - 2026-10-11

### Breaking Changes

- Renamed `takeRecentLoopPhase()` to `takeLoopPhaseAttribution()`. The new API returns a `LoopPhaseAttribution` object (`{ label, ms }`) and reports a label only when it accounts for more time than unlabeled work within an armed measurement window.

### Added

- Added `withLoopPhase(label, fn)` for attributing synchronous work to a named loop phase, with automatic cleanup even when the callback throws.

### Changed

- Improved streaming JSON parsing performance for long tool-argument payloads.

### Fixed

- Fixed archive extraction on Windows systems without symlink privileges by allowing symlink entries to be extracted using supported fallbacks, while skipping unresolvable dangling links instead of failing the entire archive.

## [18.8.9] - 2026-10-10

### Added

- Added `hueDistance`, the angular distance between two OKLCH hues

## [18.8.8] - 2026-10-10

### Fixed

- Fixed `formatDuration` printing `60.0s` for durations just under a minute; they now read `1m` ([#15121](https://github.com/can1357/oh-my-pi/pull/15121) by [@H4vC](https://github.com/H4vC))

## [18.8.7] - 2026-10-09

### Added

- Added `getNativeGrammarsDir()`, where the native addon loads downloaded tree-sitter grammars from (`~/.omp/natives/grammars`).

### Fixed

- Fixed the virtual terminal misreading private CSI sequences such as kitty keyboard `CSI < u` and modifyOtherKeys `CSI > 4;1 m` as cursor restores or text styling, which garbled replayed PTY output.

## [18.8.1] - 2026-10-07

### Added

- Added `PI_NATIVES_DIR` support to `getNativesDir()` for configuring the native addon directory.
- Added `ZipPackage` for lazily reading ZIP-based document packages with a total decompressed-size limit, along with `DocxImage.readBytes()` for accessing raw DOCX image data.

## [18.8.0] - 2026-10-07

### Added

- Added `ZipPackage` to `@oh-my-pi/pi-utils/ar` for lazily reading ZIP-based document packages with a configurable total-inflation limit, plus `DocxImage.readBytes()` for accessing raw DOCX image data.

### Changed

- Improved DOCX conversion to inflate only the package contents it needs, reducing unnecessary work and memory use.
- Improved performance across HTML-to-Markdown conversion, Readability extraction, Markdown lexing, terminal emulation, terminal styling, streaming tool-argument parsing, and log writing. Large-page processing and terminal workloads now use substantially less time and memory.

### Fixed

- Fixed memory growth in long-lived child processes, streaming readers, prompt template compilation, and retried HTTP requests by releasing buffers, cache entries, and discarded response bodies promptly.
- Fixed prompt templates rejecting `{{else if …}}` chains as unclosed blocks; a chain now closes with its opening block's single closing tag, as in Handlebars.

## [18.6.3] - 2026-10-06

### Breaking Changes

- Replaced the `cursorPosition` option of `TerminalQueryResponder` with `hostCursorHandshake`, which leaves only the PTY host's own session-start cursor query unanswered instead of every cursor-position query

## [18.5.1] - 2026-10-03

### Added

- Added utilities for detecting and scanning own-line display-math blocks in growing text, including identifying possible openers and closers efficiently.
- Added an option to `TerminalQueryResponder` that lets PTY hosts provide cursor-position reports themselves.
- Added `refreshShellConfigCache()` to rebuild the cached shell spawn environment from the current process environment.

### Fixed

- Fixed the Markdown lexer dropping text preceding U+2028 or U+2029 line-separator characters.

## [18.5.0] - 2026-10-03

### Added

- Added the public `getSessionOwnersDir()` utility, which returns the profile-independent `~/.omp/run/session-owners` directory that names session ownership leases ([#14095](https://github.com/can1357/oh-my-pi/pull/14095) by [@andrebrait](https://github.com/andrebrait))

### Fixed

- Fixed SQLite error messages doubling every backslash in Windows database paths
- Fixed corrupt-database recovery failing with `EBUSY` on Windows when several in-process openers of the same store failed at once

## [18.4.12] - 2026-10-02

### Fixed

- Fixed multi-second temp directory removal stalls on Windows by forcing a major GC before the first deletion retry ([#13044](https://github.com/can1357/oh-my-pi/pull/13044) by [@jchanghong023](https://github.com/jchanghong023)).

## [18.4.11] - 2026-10-02

### Added

- Added XDG-aware utility paths for skill descriptions and prediction state, with automatic adoption of legacy data when XDG locations are first resolved.

### Fixed

- Fixed machine-global daemon runtime paths so brokers such as text prediction use the shared XDG state location across profiles and custom agent directories.

## [18.4.10] - 2026-10-02

### Added

- Added `startFrom(src, from)` to inline Markdown tokenizer extensions: a start hint that returns the first match at or after `from` (or `undefined`), so long paragraphs stay linear ([#13961](https://github.com/can1357/oh-my-pi/pull/13961) by [@sjawhar](https://github.com/sjawhar)).
- Added `this.source` and `this.end` for inline Markdown tokenizer extensions: the whole inline source and where the text being lexed ends in it, with one `this` per source that the link labels and emphasis inside it share, so a tokenizer can remember what it already scanned ([#13961](https://github.com/can1357/oh-my-pi/pull/13961) by [@sjawhar](https://github.com/sjawhar)).
- Added `mathSpanInContext` and `MathSpans` to `math-delimiters`, which find math spans without rescanning a run of unclosed openers ([#13961](https://github.com/can1357/oh-my-pi/pull/13961) by [@sjawhar](https://github.com/sjawhar)).

### Fixed

- Fixed long Markdown paragraphs lexing slowly: a 44 KB paragraph with no blank line now parses in about 3 ms instead of 100 ms ([#13961](https://github.com/can1357/oh-my-pi/pull/13961) by [@sjawhar](https://github.com/sjawhar)).
- Fixed Markdown paragraphs with many unclosed `[`, `*` or `_`, or with a long address-like word and no dotted domain, lexing slowly: a 40 KB paragraph of each now lexes in 4-24 ms instead of 2-12 s ([#13961](https://github.com/can1357/oh-my-pi/pull/13961) by [@sjawhar](https://github.com/sjawhar)).
- Fixed Markdown paragraphs of deeply nested emphasis, links or images lexing slowly: 32 KB now lexes in about 50 ms instead of 7 s, and a long word inside every level no longer costs its length once per level, except in nested image labels that hold a backslash escape ([#13961](https://github.com/can1357/oh-my-pi/pull/13961) by [@sjawhar](https://github.com/sjawhar)).
- Fixed Markdown paragraphs with long or many unclosed runs of backticks, or `<http://` autolinks with no space or `>` after them, lexing slowly: 80 KB of each now lexes in about 50-60 ms instead of seconds (40 KB of one unclosed run took 10 s) ([#13961](https://github.com/can1357/oh-my-pi/pull/13961) by [@sjawhar](https://github.com/sjawhar)).
- Fixed Markdown paragraphs of nested brackets, URLs with long trailing punctuation, or unclosed HTML tags or comments lexing slowly: 80 KB of each now lexes in under 40 ms instead of 4-30 s ([#13961](https://github.com/can1357/oh-my-pi/pull/13961) by [@sjawhar](https://github.com/sjawhar)).
- Fixed deeply nested Markdown links and emphasis overflowing the stack early: in a fresh process links now nest about three times as deep before a stack overflow, and emphasis twice as deep ([#13961](https://github.com/can1357/oh-my-pi/pull/13961) by [@sjawhar](https://github.com/sjawhar)).

## [18.4.9] - 2026-10-01

### Added

- Added `tryAcquireFileLock`, a non-blocking file-lock helper that returns `null` when the lock is already held.
- Added an `unref` option to `AsyncDrain`, allowing applications to use long batch windows without keeping the process alive.

### Changed

- Improved logging efficiency and configurability by batching routine file writes, flushing urgent records promptly, adding on-demand `logger.flush()` support, and allowing file log levels to be limited with `OMP_LOG_LEVEL`. Log files are created only when needed, and obsolete log and audit files are cleaned up automatically.

## [18.4.4] - 2026-09-29

### Added

- Added `normalizePremiumRequests` (also still exported from `@oh-my-pi/pi-tui`).

## [18.4.3] - 2026-09-28

### Added

- Added an optional `onDone` callback to `readSseJsonOrText` that reports the `[DONE]` sentinel without attaching a raw-event observer ([#13650](https://github.com/can1357/oh-my-pi/pull/13650) by [@H4vC](https://github.com/H4vC)).

### Changed

- SSE events read without raw capture now share one frozen empty `raw` array instead of allocating one per event ([#13650](https://github.com/can1357/oh-my-pi/pull/13650) by [@H4vC](https://github.com/H4vC)).

### Fixed

- Fixed the unsettled-command report overriding an explicit non-zero exit code with 1 and printing a spurious "ended before completing" line ([#13623](https://github.com/can1357/oh-my-pi/pull/13623) by [@H4vC](https://github.com/H4vC))

## [18.4.2] - 2026-09-28

### Added

- Added cloneJsonTree to provide a high-performance deep copy utility for JSON-shaped object trees

## [18.4.1] - 2026-09-28

### Fixed

- Fixed SQLite stores opened with `recoverCorruption` crashing on a corrupt file instead of being preserved and recreated when the corruption surfaced as a different initialization error such as `no such table` ([#13530](https://github.com/can1357/oh-my-pi/pull/13530) by [@Hunter-124](https://github.com/Hunter-124))
- Fixed raw stderr output staying on the previous day's log file after the log sink rotates at local midnight ([#13003](https://github.com/can1357/oh-my-pi/issues/13003)).

## [18.3.1] - 2026-09-25

### Fixed

- Fixed log rotation near local-day boundaries so dated log files are consistently assigned to the correct local date.

## [18.2.7] - 2026-09-21

### Changed

- Mermaid diagrams are now rendered with the native renderer, with output remaining unchanged.
- PI_TIMING span lines now include their start offset to make unspanned gaps easier to identify.

### Fixed

- Fixed a startup crash when PI_TIMING profiled modules loaded via require() or TypeScript declaration assets.

## [18.2.5] - 2026-09-17

### Added

- Added utilities for reading dotenv-sourced environment values, customizing filtered child-shell environment values, converting color palettes to RGB, cleaning trailing spaces from YAML block headers, and counting newlines in text.

### Fixed

- Improved rotating file logging performance by reusing an append file descriptor for each active log file.
- Improved JSON serialization performance by avoiding unnecessary bigint handling when serializing values without bigints.
- Fixed `$which` cache collisions for lookups using different PATH or working-directory options.
- SSE token reads now expose raw wire-line data only when explicitly requested; the default token path no longer includes per-line raw slices.

## [18.2.3] - 2026-09-17

### Fixed

- Optimized model configuration command execution by deduplicating requests and adding failure backoff
- Prevented unnecessary credential command execution when runtime API keys are configured
- Retained `readLines()` results no longer change when later chunks reuse the internal buffer.
- Long sleeps honor elapsed time and re-arm after premature timer wakes without overflowing native timer delays.

## [18.2.2] - 2026-09-16

### Added

- Added asynchronous and synchronous SQLite database opening APIs with path-attributed errors, optional corruption recovery that preserves private database and sidecar backups, and automatic retries for transient busy errors during asynchronous opens.

## [18.2.1] - 2026-09-15

### Added

- Added the public `postmortem.exitProcess()` utility for host-owned hard exits that must bypass temporary process-exit guards ([#11789](https://github.com/can1357/oh-my-pi/issues/11789)).
- Added `readSseJsonOrText`: like `readSseJson`, but a `data:` frame that is not valid JSON is yielded as its raw text instead of raising a `SyntaxError`, so a consumer can classify a reverse proxy's plain-text throttle page (`429 Too Many Requests`) that arrives after the stream headers were already sent. `readSseJson` is unchanged and shares the framing with it.

### Fixed

- Reading an EPUB, PPTX or XLSX whose XML has a mismatched or stray end tag no longer hangs the session forever; the parser recovers and the document converts ([#12018](https://github.com/can1357/oh-my-pi/pull/12018) by [@kaluli123123](https://github.com/kaluli123123)).
- Fixed `filterChildShellEnv` forwarding the host process's `GIT_DIR`, `GIT_WORK_TREE`, and related repo-location overrides to child shells, where `git` would ignore the command's `cwd`.
- ACP JSON-RPC now drains accepted inbound requests on clean stdin EOF before resolving `closed`, so in-flight methods such as `session/new` still receive a success or explicit error response instead of being dropped on exit 0 ([#11567](https://github.com/can1357/oh-my-pi/issues/11567)).
- Fixed provider-local usage-limit reset timestamps making `waitForUsageReset` sessions resume up to eight hours late while preserving longest-window semantics for naive UTC timestamps ([#11014](https://github.com/can1357/oh-my-pi/issues/11014)).
- `registerStdioDisconnectHandling()` now drives graceful shutdown from `process.stdout`'s own `error` event, so a closed stdout consumer exits cleanly while an unrelated write EPIPE (subprocess stdin, socket) stays fatal ([#10930](https://github.com/can1357/oh-my-pi/issues/10930)).
- Fixed Linux `ptree` timeout cleanup occasionally leaving session-escaped descendants running during subreaper adoption.

## [18.2.0] - 2026-09-15

### Breaking Changes

- Removed the unused `globPaths`, `loadGitignorePatterns`, and `GlobPathsOptions` exports.
- Browser helpers now manage Chrome only: removed `Browser`, `BrowserTag`, `resolveBuildId()`, `getInstalledBrowsers()`, and `browser` options/metadata; `getDownloadUrl()` now takes `(platform, buildId, baseUrl?)`.

### Added

- Added `relativePathWithinNormalizedRoot()` for reusing canonical paths across containment checks.
- Added `sleepLong()` and `MAX_TIMER_DELAY_MS`: an abortable sleep that chunks delays past the signed 32-bit timer ceiling so day-scale provider waits elapse instead of overflowing the timer.

### Changed

- Log-retention cleanup now runs after logger construction without keeping short-lived commands alive.
- Debugger support now loads only when SIGUSR1 requests it.

### Fixed

- Fixed `extractRetryHint` dropping OpenCode Go's `Resets in …` quota window (`45min`, `2hr 15min`, `3 days`): the `reset in` pattern now accepts `Resets` phrasing, `hr`/`day` units, and compound `2hr 15min` remainders, so exhausted Go credentials block for the server-stated window instead of the 60s heuristic guess. ([#12091](https://github.com/can1357/oh-my-pi/pull/12091) by [@H4vC](https://github.com/H4vC))
- Async file-peek callbacks now receive stable `Uint8Array` windows with copying `slice()` semantics.
- Dotenv loading now handles multiline values and escapes consistently with Bun, preventing project values from leaking into child-shell environments.
- SSE readers now support lone-CR line endings and CRLF split across chunks without merging or delaying events.

## [18.1.22] - 2026-09-14

### Fixed

- Fixed `extractRetryHint` sleeping hours past the provider's stated wait when a timezone-naive `reset at` timestamp overshoots the relative retry hint: the skewed stamp is now ignored instead of winning longest-wins ([#12070](https://github.com/can1357/oh-my-pi/pull/12070) by [@H4vC](https://github.com/H4vC)).

## [18.1.21] - 2026-09-14

### Added

- Added `getBrowserProfilesDir()` (`~/.omp/browser-profiles`; XDG: `$XDG_STATE_HOME/omp/browser-profiles`) for profiles of Chromium browsers spawned by the browser tool.

### Fixed

- Timed out stalled Chrome-for-Testing metadata requests after 30 seconds when looking up download metadata
- Concurrent browser installations share one download without replacing a running browser, and stalled downloads time out with partial files cleaned up for retry.

## [18.1.19] - 2026-09-12

### Added

- Added public `acquireFileLock()` and `FileLockHandle` APIs for holding and explicitly releasing exclusive OS-backed file locks.

### Fixed

- Child-shell environment filtering now tolerates a removed process working directory by retaining the resolved project directory ([#11828](https://github.com/can1357/oh-my-pi/issues/11828)).

## [18.1.16] - 2026-09-09

### Fixed

- Fixed `$which` capturing `Bun.which` at import on Linux and Windows, so `Bun.which` stubs installed later (e.g. per-test spies) are honoured and PATH-only language servers no longer leak into test results.

## [18.1.13] - 2026-09-07

### Fixed

- Fixed `filterChildShellEnv` applying the omp process's own launch-environment provenance (the pre-dotenv `NODE_ENV` and launcher-owned names read from `/proc/self/environ`) to caller-supplied environment objects; launch provenance now only applies when filtering the live `process.env`/`Bun.env`, and an explicit env resolves its dotenv mode from its own `NODE_ENV`.

## [18.1.11] - 2026-09-05

### Fixed

- Fixed `extractRetryHint` dropping the longer timing signal when an error body carries both an account reset and an appended retry hint: competing signals now merge by longest window instead of first match, so retries honor the provider's full backoff.

## [18.1.7] - 2026-09-03

### Added

- Added the public `getTinyWorkerRuntimeDir()` utility, which returns the standard `~/.omp/run/tiny` directory for tiny-worker runtime data.

### Fixed

- Fixed retry classification for Bun's bare `Socket is closed` transport error.

## [18.1.6] - 2026-09-03

### Added

- Added `IncomingDoc` (`@oh-my-pi/pi-utils/incoming-json`) for incrementally reading path-addressed JSON data as text arrives, including string chunks and lines, array elements, and keyed object values, with structured errors for missing, incomplete, aborted, malformed, or mismatched data.
- Added `Serial` for running asynchronous operations sequentially in call order.

### Fixed

- Fixed relaxed JSON parsing for single-quoted strings followed by line or block comments.

## [18.1.5] - 2026-09-03

### Added

- Added `TerminalQueryResponder` to `@oh-my-pi/pi-utils/vterm`, enabling headless PTY consumers to answer common terminal queries for cursor position, device status and attributes, and foreground/background colors without maintaining a screen buffer.

## [18.1.3] - 2026-09-02

### Fixed

- Fixed retry-hint extraction for body-level millisecond hints and absolute quota-reset timestamps ([#10325](https://github.com/can1357/oh-my-pi/pull/10325) by [@usr-bin-roygbiv](https://github.com/usr-bin-roygbiv)).

## [18.1.0] - 2026-09-01

### Added

- Added `postmortem.fatal` for terminal-safe top-level failure reporting.

### Fixed

- Fixed sub-second duration formatting so it no longer exposes floating-point precision noise.
- Managed Chrome-for-Testing downloads now reject unsupported Linux ARM64 hosts instead of installing an incompatible x86_64 browser.
- Fixed Markdown reference-link labels that match built-in `Object.prototype` names, such as `constructor` and `__proto__`, so they are no longer misidentified as definitions or emitted with an undefined URL ([#10283](https://github.com/can1357/oh-my-pi/issues/10283)).

## [18.0.11] - 2026-08-29

### Fixed

- Fixed runtime installation getting stuck for up to 60 seconds after an installer crash or forced termination, allowing subsequent installation attempts to proceed normally.

## [18.0.10] - 2026-08-28

### Added

- Added `postmortem.drainStdout` to flush buffered standard output before process exit or exec-replacement.
- Added an `exitOnly` option to `postmortem.register` for resources that should remain available during keep-alive cleanup and be released only on actual process exit.
- Added `hexToOklch` and `oklchToHex` color conversion utilities with sRGB gamut mapping that reduces chroma when necessary.
- Added `checkpointWal` to checkpoint committed SQLite WAL frames without blocking concurrent readers.

### Fixed

- Fixed repeatable `postmortem` cleanup behavior so persistent resources and callbacks registered during cleanup remain active until the eventual process exit.
- Fixed asynchronous `postmortem` cleanup so callbacks registered during a cleanup pass are awaited before cleanup completes, including during signal-driven exits.

## [18.0.9] - 2026-08-28

### Fixed

- Fixed error handling so unrelated aborted requests and closed-connection failures are no longer silently suppressed.

## [18.0.8] - 2026-08-27

### Added

- Added the Linux `subreaper` spawn option to retain reparented descendants for process-tree cleanup.

### Fixed

- Keep project-directory state unchanged when changing directories fails.
- Fixed `ptree` timeout cleanup and output capture so timed commands retain their deadline through descendant-held pipes and untimed commands read output to EOF.

## [18.0.7] - 2026-08-26

### Added

- Added `math-delimiters`, the LaTeX span/block delimiter grammar (`mathStartIndex`, `mathOpenerAt`, `mathSpanAt`, `mathBlockAt`) shared by every Markdown renderer: pandoc's anti-currency rules for `$…$`, own-line display blocks, and delimiters matched by backslash parity, so an escaped `\$x$` stays literal and a TeX row break cannot end a span early.
- Added `RequestError.sessionBusy(message, data)` to represent ACP session-busy errors (`-32003`) through the shared JSON-RPC transport.
- Exported `getComposerCacheDir` for resolving the per-project Composer cache directory, including support for `XDG_CACHE_HOME`.

### Fixed

- Fixed OMP sessions unexpectedly exiting during socket cleanup or optional-worker communication on Bun.

## [18.0.6] - 2026-08-26

### Added

- Added conventional commit generation with support for dependency, security, configuration, UX, and infrastructure commit types, plus configurable caching and large-diff analysis behavior.

## [18.0.5] - 2026-08-25

### Added

- Added `stableStringifyJson` for deterministic serialization of nested JSON-shaped data.

### Fixed

- Fixed managed Chrome-for-Testing installation failures when extracting the trusted browser download.

## [18.0.4] - 2026-08-24

### Added

- Exported `getAvatarCacheDir` to resolve the avatar cache directory path.

## [18.0.1] - 2026-08-23

### Fixed

- Fixed the Mermaid ASCII renderer throwing on left-to-right diagrams containing a `subgraph`, which made the fenced block fall back to raw source in the terminal. `offsetDrawingForSubgraphs` shifts every drawing coordinate to make room for subgraph borders that extend past the origin, but the canvas had already been sized from the pre-shift grid extents, so edges routed to the outermost column wrote past the allocation and `drawLine` threw on the missing column. The canvas and role canvas now grow by the same shift. ([#9340](https://github.com/can1357/oh-my-pi/issues/9340))
- Fixed child shell environments inheriting Bun-autoloaded `.env.<mode>.local` values from the launch directory. ([#9290](https://github.com/can1357/oh-my-pi/issues/9290))

## [17.4.2] - 2026-08-21

### Fixed

- Made malformed advanced-serialization frames from a worker subprocess non-fatal: Bun surfaces an undecodable IPC frame as a process-level `uncaughtException` in the parent (oven-sh/bun#37287), which the postmortem handler treated as fatal and tore down every active session and subagent. The handler now recognizes the decode failure and, keeping the session alive, faults the active advanced-IPC worker subsystems so their clients reject in-flight requests and recycle the subprocess instead of awaiting forever — mirroring the existing ipc-send EPIPE containment. ([#9158](https://github.com/can1357/oh-my-pi/issues/9158))

## [17.4.1] - 2026-08-21

### Added

- New unified archive API `@oh-my-pi/pi-utils/ar`, providing an `openArchive`/`ArchiveReader` interface across formats (including ZIP/ZIP64, tar with gz/bz2/xz/zst compression, ASAR, RAR 4/5, 7z, ISO 9660, CAB, cpio, RPM, Unix ar, Debian packages, LZH, ARJ, and single-stream compressed files) with lazy ranged reads for local files or HTTP range requests via `httpByteSource`, size limits, symlink-safe extraction, and deterministic archive creation for zip, tar, tar.gz, tar.zst, and asar.

## [17.3.8] - 2026-08-19

### Added

- Exported `BINARY_SNIFF_BYTES`, the header window `isProbablyBinary` sniffs, so a caller holding the whole file in memory can classify the identical prefix through `isProbablyBinaryHeader` instead of reopening the file.

## [17.3.5] - 2026-08-16

### Fixed

- Fixed the Markdown renderer incorrectly breaking into a raw code block when a 4-space-indented line (such as a box-drawing tree child under a └── branch) directly followed paragraph text; it now correctly stays part of the paragraph, matching standard Markdown behavior.

## [17.3.2] - 2026-08-13

### Fixed

- Fixed `fetchWithRetry()` aborts during retry backoff to preserve the documented `"Request was aborted"` error contract ([#8450](https://github.com/can1357/oh-my-pi/issues/8450)).

## [17.3.0] - 2026-08-13

### Fixed

- Optimized performance of partial JSON parsing for long streaming tool-call arguments.
- Fixed Mermaid ASCII multi-word edge labels where routed lines would show through spaces.

## [17.2.15] - 2026-08-12

### Changed

- Extended parsed Server-Sent Events (SSE) to include optional id and retry fields, enabling reconnecting transports to retain stream cursors and respect server-requested retry intervals.

## [17.2.13] - 2026-08-11

### Changed

- Changed stale process-log retention from the newest five files globally to one newest file per completed process and day within the current and previous four local calendar days. This preserves bounded daily diagnostic coverage while continuing to remove one-use audit files.
- Changed outbound User-Agent consumers to share the versioned `USER_AGENT` constant (`omp/<version>`).

### Fixed

- Fixed Mermaid ASCII state pseudostates rendering empty boxes, miscoloring final-state borders, and inverting rounded corners in bottom-to-top diagrams.

## [17.2.11] - 2026-08-07

### Added

- Added `repair` and `rawKeys` options to `parseFrontmatter` to support spec-conformant loading (disabling lenient recovery and preserving keys verbatim), and exported `normalizeFrontmatterKeys` for manual key normalization.

### Fixed

- Fixed the in-house `marked` list tokenizer incorrectly consuming trailing blank lines at the end of input, ensuring correct list tightness and token generation matching standard `marked` behavior.

## [17.2.10] - 2026-08-06

### Added

- Introduced zero-dependency in-house modules replacing external packages, importable via `@oh-my-pi/pi-utils/<module>`: `acp` (Agent Client Protocol), `browsers` (Chrome for Testing discovery/install), `chalk` (ANSI styling), `dates` (date formatting), `dom` (HTML parser, WHATWG DOM subset, and CSS selectors), `docx` (DOCX to HTML), `headers` (browser header generation), `lru` (LRU cache), `marked` (GFM markdown lexer/parser), `readability` (article extraction), `template` (Handlebars-compatible templating), `turndown` (HTML to Markdown), `vterm` (headless terminal emulator), and `xml` (XML parser).
- Added postmortem fatal recovery hint providers to allow applications to print actionable recovery commands before cleanup starts.

### Changed

- Rewrote the logger file backend in-house, maintaining the identical line format, daily rotation, and pruning behavior without external dependencies.

### Fixed

- Fixed PowerShell (`powershell.exe` / `pwsh`) support when used as a custom `shellPath` by correctly passing `-NoLogo -Command` (and `-NoProfile` under `PI_BASH_NO_LOGIN`) instead of POSIX flags.
- Fixed the in-house `marked` list tokenizer consuming the trailing blank line into the list token when the next top-level line was a plain paragraph. The blank now always becomes a separate `space` token (matching real marked), so a list's token shape no longer depends on what follows it — restoring the TUI streaming lexer's freeze invariant — and a list followed by a paragraph is tight, not loose, per CommonMark.
- Added the missing Handlebars built-in `lookup` helper to the in-house `template` engine (`{{lookup obj key}}`, proto-safe property access; a user-registered `lookup` helper still takes precedence).

### Removed

- Removed external dependencies on `handlebars`, `winston`, and `winston-daily-rotate-file`.

## [17.2.9] - 2026-08-05

### Added

- Added a public `compareVersions` utility (`@oh-my-pi/pi-utils`) that compares two version strings with SemVer-2.0 prerelease ordering, build-metadata stripping, and numeric segment comparison without float overflow; never throws.

### Fixed

- Honor the current process `PATH` when caching executable lookups, preventing stale tool paths after environment reloads.
- Parsed account-cap reset windows such as “Your limit will reset in 13 minutes” so credential backoff honors the provider's full reset duration.

## [17.2.6] - 2026-08-03

### Added

- Added a shared `file-lock` utility backed by process-owned native OS locks with automatic crash release and bounded asynchronous retry.

## [17.2.5] - 2026-08-03

### Added

- Added utility functions `parseFlag()`, `getBrowserRelayDir()`, and `getGlobalDaemonRuntimeDir()` to support browser relay mode and global daemon runtime directory resolution.

### Changed

- Updated the lightweight CLI runner to support static command metadata, allowing root help to render without importing full command implementations.

## [17.2.4] - 2026-08-01

### Added

- Added `getSecretPlaceholderKeyPath()`, `getDaemonRuntimeDir()`, `getProviderInFlightRoot()`, and `getMarketplacesRegistryPath()` to resolve secret key, daemon runtime, provider in-flight, and marketplace registry paths under their respective XDG categories (state, data) instead of the config root.
- Existing installs enabling XDG keep their data: a legacy `~/.omp/agent/secret-placeholder.key` or `~/.omp/marketplaces.json` is copied to its XDG location on first resolution, so persisted transcripts still deobfuscate and added marketplaces survive the move.

### Changed

- Headless hosts (print/RPC/ACP/eval/SDK) now use a 1s SQLite `busy_timeout` for the session-critical databases (agent.db, history.db, stats.db) via `getDbBusyTimeoutMs()`, so lock contention no longer freezes the protocol loop for the full interactive 5s timeout; interactive hosts keep the 5s timeout.

### Fixed

- Fixed Bun test-runtime detection treating application-owned `NODE_ENV=test` and `BUN_ENV=test` values as test-runner signals ([#7261](https://github.com/can1357/oh-my-pi/issues/7261)).

## [17.2.1] - 2026-07-30

### Added

- Added a `postmortem.quit` configuration option to safely handle shutdown paths when the terminal output has already disconnected.
- Added project-keyed OMP security-state directory helpers under the user state root.

## [17.1.8] - 2026-07-28

### Added

- Added `setProcessName` utility to set the OS-visible process name on Linux via `bun:ffi`, bypassing Bun's `process.title` limitations.

### Fixed

- Fixed child shell environment filtering to drop launch-directory `.env` values in addition to Bun-autoloaded `.env.local` values.

## [17.1.5] - 2026-07-27

### Fixed

- `getShellConfig` no longer throws `No bash shell found` on Windows hosts without a discoverable bash. `resolveWindowsShell` searches Git for Windows install roots (machine, per-user, `GIT_INSTALL_ROOT`, scoop app dirs — scoop shims `sh.exe`/`git.exe` but never `bash.exe`), then `bash.exe`/`sh.exe` on PATH, and finally falls back to `cmd.exe` from ComSpec with `/c` args, so shell resolution always succeeds.

## [17.1.4] - 2026-07-26

### Fixed

- Fixed postmortem signal and fatal shutdown exits being intercepted by temporary `process.exit` guards during extension startup ([#6488](https://github.com/can1357/oh-my-pi/issues/6488)).
- Corrected Windows shell resolution errors to identify the active global, project, overlay, or runtime source for `shellPath` instead of directing every user to the retired `settings.json` file ([#6579](https://github.com/can1357/oh-my-pi/issues/6579)).
- Contained timed-out child lifecycle rejections so `ptree` callers cannot leak an unhandled `TimeoutError` after settling ([#6635](https://github.com/can1357/oh-my-pi/issues/6635)).
- Fixed an invalid configured `shellPath` being silently masked whenever an earlier caller had already resolved a shell in the same process; the guidance error now surfaces regardless of cache state.

## [17.0.9] - 2026-07-23

### Breaking Changes

- Renamed `getAutoQaDbDir` to `getAutoQaDbPath` for accuracy; update any usage accordingly

## [17.0.5] - 2026-07-18

### Changed

- Updated `installRuntimeModuleResolver` to return an uninstaller function that restores the stock `node:module` resolver once all runtime roots are unregistered.
- Added documentation regarding a known limitation with Bun 1.3.14's `createRequire` behavior when the module resolver patch is active.

## [17.0.2] - 2026-07-17

### Added

- Added a structured log sink API (`registerLogSink`, `LogEvent`, `LogLevel`) to the centralized logger, enabling out-of-band consumers (such as OpenTelemetry) to receive log events without affecting local file or console logging.

### Changed

- Bounded default `ptree.ChildProcess` stderr retention to a 32 KiB tail to prevent memory leaks in long-lived subprocesses. Full stderr capture must now be explicitly requested at spawn time using `{ stderr: "full" }` on `spawn` or `exec`.

### Fixed

- Fixed fatal cleanup failing to reach `process.exit()` when terminal stderr is revoked.
- Isolated rotating log files and audit state per process to prevent concurrent instances from racing during compression and rotation.

## [17.0.1] - 2026-07-16

### Fixed

- Added scoped graceful handling for stdio-write EPIPE rejections so protocol servers can await postmortem cleanup when their peer disconnects ([#4788](https://github.com/can1357/oh-my-pi/issues/4788)).

## [17.0.0] - 2026-07-15

### Fixed

- Improved SSE streaming performance by batching complete lines into a single UTF-8 decode per chunk, reducing decoder overhead.
- Fixed an issue in `parseFrontmatter` where a single malformed YAML line would corrupt sibling values by parsing each line independently.

## [16.5.2] - 2026-07-14

### Fixed

- Improved CLI argument and flag validation error output to display a concise error message and command usage instead of a minified code frame.
- Corrected required variadic positionals to render as `MODELS...` instead of `[MODELS]` in usage help.

## [16.5.1] - 2026-07-14

### Added

- Added terminal stderr guard utilities (suppressTerminalStderr and restoreTerminalStderr) to prevent macOS runtime diagnostics from corrupting TUI viewports while ensuring crash reports remain visible.

### Fixed

- Fixed an issue in Mermaid ASCII routing where unreachable edge attachment points caused unbounded pathfinder searches.

## [16.4.6] - 2026-07-12

### Added

- Added `AsyncDrain`, the deferred write-batching helper previously private to the coding-agent's prompt-history storage; now shared with model-perf recording.

## [16.4.2] - 2026-07-10

### Added

- Added `stringifyJson` utility with support for BigInt serialization.

## [16.3.12] - 2026-07-08

### Added

- Added `postmortem.interceptUnhandledRejections()` to register interceptors consulted before an unhandled rejection tears the process down; a consuming interceptor (e.g. the JS eval runtime claiming rejections floated by user cell code) keeps the process alive and owns reporting.

### Fixed

- Fixed child shell environment filtering to drop launch-directory `.env.local` values that Bun auto-loaded before OMP starts command shells. ([#4723](https://github.com/can1357/oh-my-pi/issues/4723))

## [16.3.10] - 2026-07-06

### Added

- Added `postmortem.markExpectedCleanupError()` / `postmortem.isExpectedCleanupError()` to tag errors thrown by routine resource teardown; the global `uncaughtException`/`unhandledRejection` handlers downgrade marked errors (walking the `cause` chain) to warnings instead of exiting the process.

### Fixed

- Bounded postmortem cleanup with a 10s deadline so a hanging cleanup callback can no longer wedge the process indefinitely after a fatal error or signal; the process now always reaches `process.exit`.

## [16.3.7] - 2026-07-05

### Added

- Added `classifyJsonPrefix`, a strict RFC 8259 streaming-buffer classifier (`"complete" | "prefix" | "invalid"`). Providers use it to disambiguate identifierless streaming tool-call deltas: a `{`-prefixed chunk only advances to a sibling call when the current argument buffer cannot absorb it.

## [16.3.1] - 2026-07-02

### Fixed

- Fixed `parseJsonWithRepair` failing tool calls whose streamed arguments contain an unquoted string value (e.g. `{"paths": packages/foo/*, "i": "…"}`). Final parsing now recovers such barewords in object/array value position as strings, terminating at `,` / `}` / `]` / newline. Recovery deliberately refuses anything that could mask real structure or bad data — truncated values, tokens containing `"` / `{` / `[` or a key-like `:` (URL `://` and Windows `:\` colons stay literal), and non-finite atoms (`NaN`, `Infinity`, `undefined`) — and streaming partial parses still roll back unfinished barewords instead of committing them.

## [16.3.0] - 2026-07-02

### Added

- Added `wrapFetchForExtraCa` and `withExtraCaFetch` utility functions to apply `NODE_EXTRA_CA_CERTS` to Bun's `RequestInit.tls.ca` configuration.

## [16.2.9] - 2026-06-30

### Added

- Improved resilience in `fetchWithRetry()` by adding a response-body retry gate to handle deterministic provider failures that return retryable HTTP statuses.

### Fixed

- Fixed YAML frontmatter parsing for skill descriptions containing unquoted colons (`: `), ensuring typed fields are correctly preserved without triggering unnecessary warnings.

## [16.2.7] - 2026-06-30

### Added

- Added a utility to detect binary files based on content sniffing.

## [16.2.6] - 2026-06-29

### Added

- Added `stripWindowsExtendedLengthPathPrefix()` utility to normalize `\\?\` and native Win32 path prefixes before Bun import or spawn calls.

## [16.2.3] - 2026-06-28

### Added

- Added `escapeXmlAttribute` utility function for safe XML attribute value encoding.

### Fixed

- Fixed a crash in `ptree.ChildProcess.bytes()` and the `ssh://` read path when handling large subprocess outputs (over 128 KB) under Bun by ensuring it consistently returns a `Uint8Array`.

## [16.2.0] - 2026-06-27

### Added

- Added a relaxed JSON parser supporting single-quoted strings, unquoted keys, and comments.
- Added `parseStreamingJson` and `parseStreamingJsonThrottled` for robust, efficient parsing of truncated or incremental streaming JSON.
- Added an XDG-aware document conversion cache directory helper.
- Exported `removeWithRetries()` as a standalone asynchronous function to handle retry-on-EBUSY cleanup logic.

### Changed

- Improved `readSseJson` to gracefully recover truncated or malformed final events using the streaming JSON parser, ending the stream cleanly instead of throwing.
- Increased the retry delay for EBUSY file-lock errors from 25ms to 50ms (extending the total retry window to 2 seconds) to improve reliability on Windows.

## [16.1.8] - 2026-06-20

### Added

- Exported `removeSyncWithRetries()` as a standalone function so tests that manage their own temp dirs can use the same retry-on-EBUSY cleanup logic as `TempDir.removeSync()`.

## [16.1.3] - 2026-06-19

### Changed

- Expanded the `TempDir` Windows retry window from 4×10ms to 40×25ms (1s total) to accommodate SQLite WAL/SHM file handle release delays

### Fixed

- Made EPIPE rejections from IPC `send()` to worker subprocesses (`syscall: "send"`) non-fatal: the global `unhandledRejection` handler now logs and continues instead of terminating the session when an optional subsystem's pipe breaks. A broken optional subsystem (TTS/STT/tiny-title/MCP) can no longer crash the whole agent session mid-task. ([#2997](https://github.com/can1357/oh-my-pi/issues/2997))

## [16.1.2] - 2026-06-19

### Added

- Added `directoryExists(dir)` to `dirs`: resolves whether a path is an existing directory, returning `false` on any stat failure (ENOENT, permission, non-directory). Lets callers check a directory is safe to `chdir` into before `setProjectDir` throws.

### Removed

- Removed the public `createAbortableStream` API from `@oh-my-pi/pi-utils`. Consumers should use the lighter, direct-reader `abortableSource` async generator inside `@oh-my-pi/pi-utils/stream` to avoid the extra ReadableStream wrapper layer and per-chunk enqueue overhead.

## [16.0.11] - 2026-06-19

### Removed

- Removed `getIndentation`, `setDefaultTabWidth`, and `getDefaultTabWidth` helpers

## [16.0.8] - 2026-06-18

### Changed

- Mermaid diagrams are now rendered to ASCII by a first-party renderer (initially derived from the MIT-licensed `beautiful-mermaid`, ASCII pipeline only) with terminal display width measured via `Bun.stringWidth` (grapheme-aware, correct for wide/East-Asian glyphs and emoji). Inline label formatting (HTML formatting tags and markdown emphasis) is now reduced to plain text instead of printed raw.

### Removed

- Removed the external `beautiful-mermaid` dependency (and its transitive `elkjs`, ~3.13MB) in favor of the vendored ASCII renderer.

## [16.0.3] - 2026-06-16

### Added

- Added `escapeXmlText` utility to escape XML-significant characters `&`, `<`, and `>` in element body text
- Added `isTerminalHeadless()` / `setTerminalHeadless()` to centrally suppress real-terminal side effects (stdout escape/frame writes, stdin raw mode, CSI/OSC capability probes, SIGWINCH, window-title changes, emergency restore) under the test runtime. Defaults on when `bun test` sets `NODE_ENV=test`; terminal-contract tests opt out via `setTerminalHeadless(false)`

## [15.13.3] - 2026-06-15

### Added

- Added `installWorkerInbox(port)` / `consumeWorkerInbox()` to `@oh-my-pi/pi-utils/worker-host`. A self-dispatching CLI host that imports a Bun worker module dynamically attaches the worker's real `message` listener after Bun flushes the messages the parent posted before spawn, dropping a synchronously-posted `init`. The host installs this buffering inbox synchronously in the entry's sync prefix so a listener exists at flush time; the worker module consumes it and binds the real handler, replaying anything buffered.

## [15.13.1] - 2026-06-15

### Added

- Added profile-aware directory helpers and isolated profile state roots, while keeping the install ID shared across profiles.
- Added a named-profile API to the `dirs` module — `setProfile()`, `getActiveProfile()`, `getProfileRootDir()`, and `normalizeProfileName()` — plus `resolveProfileEnv()`, which selects the active profile from `OMP_PROFILE` (canonical; takes precedence) then `PI_PROFILE` (legacy fallback, consulted only when `OMP_PROFILE` is unset).
- Added support for a runtime `overrides` map in `RuntimeInstallSpec`, which is now written into generated runtime `package.json` manifests to force dependency pins (including transitive ones) across the runtime tree
- Added a lightweight loop-phase breadcrumb stack (`pushLoopPhase`/`popLoopPhase`/`currentLoopPhase`, plus `takeRecentLoopPhase` which returns the live phase or the most recently popped one and clears it) so the TUI event-loop watchdog can attribute a main-thread block to the phase that caused it — including a synchronous phase already popped before the watchdog's delayed tick runs ([#2485](https://github.com/can1357/oh-my-pi/issues/2485))
- Added `FetchWithRetryOptions.timeout` (forwarded to the underlying `fetch` call). `false` disables Bun's native ~300s pre-response timeout; a positive number overrides the ceiling. Bare browser/Node fetch ignores it ([#2422](https://github.com/can1357/oh-my-pi/issues/2422))
- Added the side-effect-free `@oh-my-pi/pi-utils/worker-host` module (`declareWorkerHostEntry()` / `workerHostEntry()`), extracted from `env` (still re-exported there) so worker spawn sites can resolve the self-dispatching CLI host entry without importing `env`'s side-effecting module graph.

### Fixed

- Fixed profile directory isolation when a profile's agent `.env` customizes directory roots: directory-affecting keys (`XDG_DATA_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME`, and a default-mode `PI_CODING_AGENT_DIR`) are now honored. The `env` loader rebuilds the `dirs` resolver after applying `.env` files (`refreshDirsFromEnv()`), so a profile `.env` that points XDG roots elsewhere no longer leaks state into the home-based config dir.
- Made `TempDir` cleanup retry transient Windows `EBUSY`/`EPERM`/`ENOTEMPTY` removal failures so tests are less likely to fail when deleting just-used temp directories.
- Fixed `installRuntimeModuleResolver()` to keep bare requests from runtime-cache modules inside that registered runtime before falling back to host/workspace packages.

## [15.12.4] - 2026-06-13

### Fixed

- Fixed abortable stream wrappers to cancel the source stream on abort, so timeout watchdogs release upstream HTTP bodies instead of only stopping the local reader.

## [15.12.0] - 2026-06-12

### Added

- Added `runtime-install`: shared on-demand runtime dependency support — `ensureRuntimeInstalled()` (locked, idempotent `bun install` of a pinned dependency set into a cache dir) and a multi-root `installRuntimeModuleResolver()`/`resolveRuntimeModule()` for loading those graphs inside compiled binaries (Bun #1763). Extracted from the coding-agent tiny-model worker; now also backs Mnemopi's on-demand fastembed runtime ([#2389](https://github.com/can1357/oh-my-pi/issues/2389))
- Added `getFastembedRuntimeDir()` (~/.omp/cache/fastembed-runtime) alongside `getFastembedCacheDir()`

## [15.11.4] - 2026-06-12

### Added

- Added `getEditorConfigFormatting(file)`: returns the `.editorconfig`-pinned `tabSize`/`insertSpaces` (both optional, no fallback) so LSP-format callers can layer per-file defaults under it without paving over silence with the renderer's display tab width ([#2329](https://github.com/can1357/oh-my-pi/issues/2329)).

## [15.11.3] - 2026-06-11

### Added

- Added `getEditorConfigFormatting(file)`: returns the `.editorconfig`-pinned `tabSize`/`insertSpaces` (both optional, no fallback) so LSP-format callers can layer per-file defaults under it without paving over silence with the renderer's display tab width ([#2329](https://github.com/can1357/oh-my-pi/issues/2329)).

## [15.11.1] - 2026-06-11

### Fixed

- Fixed cleanup reentry noise during fatal shutdown: recursive cleanup requests now no-op idempotently instead of logging repeated `Cleanup invoked recursively` errors ([#2284](https://github.com/can1357/oh-my-pi/issues/2284)).

## [15.11.0] - 2026-06-10

### Added

- Added the `path-tree` module (`buildPathTree`, `walkPathTree`, `formatGroupedPaths`, `isUrlLikePath`), moved from the coding agent's grouped file output so compaction file lists can share the same prefix-folded directory-tree rendering; `formatGroupedPaths` gains an optional `annotate` callback for per-file suffixes

### Fixed

- Fixed the `{{join}}` prompt helper joining with a literal two-character `\n` when templates pass `"\n"` as the separator — Handlebars string literals carry no escape processing. The separator now unescapes `\n`/`\t`, matching the `{{#list}}` helper's documented convention (visible as literal `\n` between paths in compaction `<read-files>` lists).

## [15.10.11] - 2026-06-10

### Added

- Restored `PI_DEBUG_STARTUP` streaming startup markers: `logger.time` now writes a synchronous `[startup] <op>:start` / `:done` / `:fail` stderr line per phase (independent of `PI_TIMING`), so a startup that hangs hard still names the phase it is stuck in — the `PI_TIMING` tree only prints after startup completes and is structurally unable to diagnose a hang. The CLI runner emits `cli:load:<name>` markers around each lazily-imported command module for the same reason.
- Added `logger.openSpanPath()`: ops of the currently-open timing-span chain (root → deepest), used by the coding agent's startup watchdog to name the in-flight phase of a stalled startup.
- Added `declareWorkerHostEntry()` / `workerHostEntry()` (env): self-dispatching CLI entrypoints declare `Bun.main` as the worker host so worker spawn sites can re-enter the single entry module with `WorkerOptions.argv` selectors across source, npm-bundle, and compiled distributions

### Changed

- Changed `prompt.compile()` to cache compiled templates by the raw template string so repeated calls reuse the same compiled function without re-disambiguating
- `Snowflake.formatParts` packs the id as a single 64-bit BigInt hex format instead of stitching four 16-bit segments (simpler and ~1.7x faster), and `getTimestamp` extracts via exact double arithmetic instead of a BigInt round-trip. Output is bit-identical.
- Logger initialization is lazy: the winston logger, file transport, and log-directory creation now happen on first log emission instead of at module import (the import previously cost ~8ms of fs work on the CLI startup path); the in-memory timing infrastructure never touches winston
- `prompt.format()` post-processing got cheap per-line guards and a single-pass ASCII-symbol replacement (was 7 chained regex passes per line), roughly halving render post-processing cost; output is byte-identical

### Fixed

- Fixed `prompt.format()` so ASCII symbol replacements such as `-->` and `!=` still run on lines containing a closing HTML comment token when not inside a comment
- `isCompiledBinary()` now also honors a define-folded `process.env.PI_COMPILED` (only `Bun.env` was checked), so builds that constant-fold `process.env` keep compiled-binary detection without relying on `import.meta.url` bunfs markers
- `omp <cmd> --help` now loads only the requested command module instead of the entire command table, so an unrelated command whose import graph hangs or crashes can no longer take down every per-command help invocation.

## [15.10.8] - 2026-06-09

### Removed

- Removed the exported `hookFetch` API, which previously intercepted `globalThis.fetch` via middleware handlers
- Removed `hookFetch` from the package entrypoint, so imports from `@.../utils` no longer provide this fetch interception helper

## [15.10.0] - 2026-06-06

### Changed

- `logger.printTimings()` (the `PI_TIMING` startup tree) now surfaces two previously-invisible regions: a `(before instrumentation)` line for runtime init / uncaptured pre-marker work, and an `(unattributed self)` line for the root span's own untimed work so the gap between visible top-level spans and `Total` is no longer swallowed. `Total` is now labelled `(since first marker)` to make the window explicit. The restored `module-timer.ts` preload can feed module spans into the report: each module records `onLoad` → final top-level marker as `total`, a prepended body marker → final marker as `body/TLA`, and resolved static imports as a bounded dependency tree so the report separates graph wait from actual top-level module work.

## [15.9.2] - 2026-06-05

### Added

- Added `getAuthBrokerSnapshotCachePath()` with `OMP_AUTH_BROKER_SNAPSHOT_CACHE` override support for isolating the encrypted broker snapshot cache.

## [15.9.1] - 2026-06-04

### Fixed

- Hardened `getIndentation` against malformed paths: any filesystem error from the `.editorconfig` probe (e.g. `ENAMETOOLONG` on oversized garbage path segments) is now swallowed and cached as a miss instead of escaping and crashing the TUI mid-render ([#1871](https://github.com/can1357/oh-my-pi/issues/1871)).
- Fixed `getIndentation` (and the edit renderer's `replaceTabs` callers) crashing with `ENAMETOOLONG`/`ENOTDIR`/etc. when handed a path with an overlong component or a non-directory in its parent chain. Editorconfig discovery now short-circuits to the default tab width on any path component above `NAME_MAX` (255 bytes) and absorbs any `FsError` while walking the editorconfig chain — best-effort discovery must never escape as an uncaught exception ([#1872](https://github.com/can1357/oh-my-pi/issues/1872)).

## [15.9.0] - 2026-06-04

### Added

- Added color helpers `colorLuma` (perceptual luma), `relativeLuminance` (WCAG, linearized sRGB), and `hslToHex` to the color utilities. The luminance helpers parse `#rgb`/`#rrggbb` hex and 256-color palette indices, returning `undefined` for unparseable values.
- Added `peekFileEnds`, a single-open head-and-tail file peek helper that reuses the head bytes for the tail when the file fits the head window.
- Added `peekFileTail`, the tail mirror of `peekFile`: reads up to the last `maxBytes` of a file ending at EOF, reusing the same pooled-buffer strategy (no per-call allocation for small reads).

## [15.7.3] - 2026-05-31

### Added

- Added `getFastembedCacheDir` to return the FastEmbed model cache directory under ~/.omp/cache/fastembed

### Fixed

- Fixed `$flag` environment parsing to accept lowercase truthy values such as `y`, `true`, `yes`, and `on`

## [15.6.0] - 2026-05-30

### Added

- Added an XDG-aware tiny-title model cache directory helper for coding-agent local title models.
