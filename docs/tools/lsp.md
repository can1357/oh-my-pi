# lsp

> Query language servers for diagnostics, navigation, symbols, renames, code actions, capabilities, and raw requests.

## Source

- Entry: `packages/coding-agent/src/lsp/tool.ts` (`LspTool`); `packages/coding-agent/src/lsp/index.ts` re-exports it.
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/lsp.md`
- Key collaborators:
   - `packages/coding-agent/src/lsp/client.ts` — client process lifecycle and JSON-RPC
   - `packages/coding-agent/src/lsp/config.ts` — config loading, auto-detect, server selection
   - `packages/coding-agent/src/lsp/lspmux.ts` — optional `lspmux` command wrapping
   - `packages/coding-agent/src/daemon/modules/lsp.ts` — daemon `lsp` module that hosts shared language servers; the client side and the private-process fallback are in `lsp/client.ts`
   - `packages/coding-agent/src/lsp/edits.ts` — apply `WorkspaceEdit` and text edits; rollback-safe reference edits plus filesystem rename
   - `packages/coding-agent/src/lsp/servers.ts` — navigation routing, startup discovery/warmup, reload, read-only action set
   - `packages/coding-agent/src/lsp/diagnostics.ts` — push/pull diagnostic freshness, wait budgets, location formatting, reference/symbol limits
   - `packages/coding-agent/src/lsp/workspace-diagnostics.ts` — root-marker detection and bounded-concurrency workspace checkers
   - `packages/coding-agent/src/tools/details/lsp.ts` / `packages/coding-agent/src/ui/tools/lsp.tsx` — result details and TUI rendering
   - `packages/coding-agent/src/lsp/utils.ts` — symbol resolution, formatting, glob expansion
   - `packages/coding-agent/src/lsp/uri.ts` — file URI conversion and URI-keyed maps
   - `packages/coding-agent/src/lsp/types.ts` — tool schema and protocol types
   - `packages/coding-agent/src/lsp/clients/index.ts` — custom linter client cache/factory
   - `packages/coding-agent/src/lsp/clients/lsp-linter-client.ts` — LSP-backed linter adapter
   - `packages/coding-agent/src/lsp/clients/biome-client.ts` — Biome CLI diagnostics/formatting adapter
   - `packages/coding-agent/src/lsp/clients/swiftlint-client.ts` — SwiftLint CLI diagnostics adapter
   - `packages/coding-agent/src/tools/index.ts` — tool registration and `lsp.enabled` gating
   - `packages/coding-agent/src/tools/tool-timeouts.ts` — timeout defaults and clamping
   - `packages/coding-agent/src/lsp/defaults.json` — built-in server definitions for auto-detect

## Inputs

| Field      | Type        | Required | Description                                                                                                                                                                                                                                                                                                                                                                       |
| ---------- | ----------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action`   | string enum | Yes      | One of `diagnostics`, `definition`, `references`, `hover`, `symbols`, `rename`, `rename_file`, `code_actions`, `type_definition`, `implementation`, `status`, `reload`, `capabilities`, `request`.                                                                                                                                                                                |
| `file`     | string      | No       | File path; for `diagnostics` also a glob; for workspace forms use `"*"`; for `rename_file` this is the source path.                                                                                                                                                                                                                                                               |
| `line`     | number      | No       | 1-indexed line number for position-based actions. Defaults to `1` on the single-file action path.                                                                                                                                                                                                                                                                                 |
| `symbol`   | string      | No       | Text used to resolve the column on `line`; bare identifiers require identifier boundaries, while other text is matched as a substring. Exact case is preferred, then case-insensitive matching. Supports `name#N` occurrence selectors; `N` is 1-indexed and defaults to `1`. Required when `line` is given for `definition`/`references`/`rename` against project-aware servers. |
| `query`    | string      | No       | Workspace symbol query, code-action selector/filter, or LSP method name for `action=request`.                                                                                                                                                                                                                                                                                     |
| `new_name` | string      | No       | Required for `rename` and `rename_file`.                                                                                                                                                                                                                                                                                                                                          |
| `apply`    | boolean     | No       | For `rename`/`rename_file`, apply unless explicitly `false`. For `code_actions`, list unless explicitly `true`.                                                                                                                                                                                                                                                                   |
| `timeout`  | number      | No       | Seconds; the schema accepts `5..300`. Sets both the call deadline and the project-aware diagnostics wait, raising or lowering the defaults (call `max(20, lsp.requestTimeout)`, wait `lsp.requestTimeout`). `resolveLspTimeouts()` applies the positive `tools.maxTimeout` cap first, then the tool's `5..300` range (so the 5-second floor still wins over a lower global cap).  |
| `payload`  | string      | No       | JSON string for `action=request`; overrides auto-built params.                                                                                                                                                                                                                                                                                                                    |

## Outputs

- Single-shot `AgentToolResult`; `content` is always one text block: `[{ type: "text", text: string }]`.
- `details` is `LspToolDetails`: `action`, `success`, optional `serverName`, optional original `request`.
- Bare empty navigation/symbol lookups such as `No definition found` are additionally marked `useless: true` so compaction may elide them. A clean diagnostics result or an empty Rust lookup with a note that the file is outside all loaded crates is retained.
- No streaming updates, artifact URIs, or background jobs. The inline TUI renderer merges call and result, adds action-aware formatting, and supports collapsed/expanded views.
- The tool is discoverable rather than eagerly loaded. Read-only actions (`diagnostics`, navigation, hover, symbols, `status`, `capabilities`) request read approval; `rename`, `rename_file`, `code_actions`, `reload`, and `request` request write approval regardless of `apply`.
- Many validation failures are returned as text results with `details.success: false`, marked `isError`; aborts throw `ToolAbortError` instead.

## Flow

1. `packages/coding-agent/src/tools/index.ts` registers `lsp: LspTool.createIf`. The tool is present only when both `session.enableLsp !== false` and `lsp.enabled` (default `true`) allow it. A session with `lspReadOnly` rejects every action outside `LSP_READONLY_ACTIONS`; restricted sessions default both to LSP disabled and read-only if it is explicitly re-enabled.
2. `LspTool.execute()` in `packages/coding-agent/src/lsp/tool.ts` resolves `timeout` and the `lsp.requestTimeout` setting with `resolveLspTimeouts()`, including the optional global `tools.maxTimeout` ceiling, builds an `AbortSignal.timeout(...)` for the call deadline, and combines it with the caller signal.
3. `getConfig()` loads and caches `LspConfig` per cwd and reuses the cached config on later calls. Workspace `reload` is the explicit exception: it clears and rebuilds that cwd's config cache before reloading the newly selected servers.
4. Config loading in `packages/coding-agent/src/lsp/config.ts` merges `defaults.json` with JSON/YAML overrides from project, project config dirs, user config dirs, plugin roots/marketplace metadata, and home. In every case, it filters disabled servers and requires matching root markers plus a resolvable local/PATH executable, then selects one TypeScript server. See [LSP configuration](../lsp-config.md) for filenames, precedence, and server fields.
5. Server routing uses `getServersForFile()` / `getServerForFile()` from `config.ts`: extension or basename match, then sort primary servers before linters. Helpers in `servers.ts` filter custom `createClient` adapters out of navigation/refactor paths with `getLspServersForFile()` / `getLspServerForFile()`.
6. `getOrCreateClient()` caches by resolved spawn command, cwd, arguments, initialization options, settings, and language id. With `lsp.shared` (default `true` in SDK sessions), it first asks the omp daemon's `lsp` module for a shared server; if it gets none, it falls back to a private `ptree.spawn()`. An external `lspmux` wrapper takes precedence over daemon sharing. Toggling `lsp.shared` mid-session applies to servers cold-started afterwards; already-running clients keep their transport. The client starts its message reader, sends `initialize`, stores capabilities, and sends `initialized`.
   If initialization times out, the error names the resolved executable and omp stops the failed launcher and its subprocesses. Only shared servers that finish the handshake stay warm for reuse.
7. The message reader in `client.ts` parses LSP frames, resolves pending requests, caches `publishDiagnostics`, tracks `$/progress` tokens for project-load completion, answers `workspace/configuration`, handles dynamic capability registration, and applies `workspace/applyEdit` through `applyWorkspaceEditWithLsp()`.
8. Semantic single-file actions and concrete-file raw requests call `reconcileFileFromDisk()` before querying: unopened files are opened; externally changed files send `didChange` and discard stale diagnostics. `definition`, `type_definition`, `implementation`, `references`, `hover`, `code_actions` and `rename` also call `reconcileOpenFilesFromDisk()` right before the request, after any project-load wait, so every other open document matches disk too; an open document that can no longer be read fails `rename` and an applied code action, and is closed for the rest. Opening, reconciling and refreshing documents, and resolving symbol columns, refuse non-regular files (FIFOs, devices, sockets) instead of reading them; a non-regular file among returned locations is listed without context lines, like a missing file. An in-flight OMP write is not reconciled back to its older disk contents. Column resolution uses `resolveSymbolColumn()` from `utils.ts` on the target line and honors `#N` occurrence selectors.
   Before a document's first `didOpen`, `ensureWorkspaceFolder()` in `client.ts` finds the file's checkout (after resolving symlinks, the nearest ancestor holding `.git`). When that is not the checkout holding the session cwd (a sibling worktree, a worktree or checkout nested in either) and does not contain the home directory, and the server advertises `workspace.workspaceFolders.changeNotifications`, the checkout is added once with `workspace/didChangeWorkspaceFolders`: the pending project-load wait is extended (or a new one starts) and ends only on progress that begins after the add, `workspace/workspaceFolders` answers list it, and watched-file changes under it reach the server. A client delivers one add at a time, so a failed write undoes only its own project-load wait. Servers that don't advertise it keep the session root only. `diagnostics` adds the checkout before waiting for the project load; `rename_file` adds the checkouts of every source and destination file in one notification before `workspace/willRenameFiles`.

   LSP queries and edit/write writethrough use the resolved document path in another checkout even if the server does not accept folder changes. Files in the session checkout keep their input spelling. A cross-file action warns if the server cannot accept the checkout as a workspace folder, unless a returned location or an available workspace edit targets another file in that checkout.

   An empty `definition`, `type_definition`, `implementation` or `references` lookup warns when rust-analyzer reports that the file belongs to no loaded crate. If the server is still indexing, the lookup reports that instead of checking crate membership.

9. Actions dispatch in `LspTool.execute()` through dedicated branches in `tool.ts`: workspace and multi-server branches (`status`, `diagnostics`, `rename_file`, workspace `symbols`, workspace `reload`, `capabilities`, `request`) run before the single-file switch; other actions share one client lookup.
10.   Requests go through `sendRequest()` in `client.ts`, which allocates an incrementing JSON-RPC id, installs abort and timeout handling, sends `$/cancelRequest` on abort, and rejects on timeout or process exit. When a server cancels a request with ContentModified (`-32801`), it is retried at once, then up to five more times after pauses growing from 50 ms to 800 ms. Every retry waits for any project load and stays within the request's timeout. `workspace/executeCommand` is never retried: the server may already have run it.
11.   Returned edits preview with `formatWorkspaceEdit()` or apply through `applyWorkspaceEditWithLsp()`, which updates affected live LSP documents. `rename_file` uses `applyEditsThenRename()` for reference edits and the filesystem move, then sends `workspace/didRenameFiles`.
12.   Ordinary failures inside the single-file action block become `LSP error: ...`; `ToolError` and aborts are rethrown. Many precondition failures return explicit text without throwing.

## Modes / Variants

### Routing and workspace scope

- `file: "*"` is only special for `diagnostics`, `symbols`, and `reload`.
- `status` ignores `file`.
- `capabilities` with omitted `file` or `"*"` inspects all non-custom LSP servers; with a concrete file it scopes to matching non-custom servers.
- `request` with omitted `file` or `"*"` chooses the first available non-custom LSP server; with a concrete file it chooses that file's primary non-linter server.
- `rename_file` sends `workspace/willRenameFiles` and `workspace/didRenameFiles` to every non-custom LSP server from `getLspServers(config)` whose `fileTypes` match the source, destination, or any enumerated rename pair — not just one file-scoped server.
- Diagnostics are the only tool action that queries both normal LSP servers and custom linter clients (`BiomeClient`, `SwiftLintClient`, or `LspLinterClient`).

### `diagnostics`

**Inputs**

- Required: `file`, unless using workspace mode with `file: "*"`.
- Optional: `timeout`.

**Execution**

- `file: "*"`: `runWorkspaceDiagnostics()` detects every supported root-marker language in Rust → TypeScript → Go → Python order and runs up to two checkers concurrently. It runs `cargo check --message-format=short` for `Cargo.toml`, `npx tsc --noEmit` for `tsconfig.json`, `pyright` for `pyproject.toml` / `pyrightconfig.json`, and `go build` for `go.work` / `go.mod`. `go.work` takes precedence over `go.mod`: it reads `go work edit -json` and builds every `Use[].DiskPath/...` pattern (falling back to `./...`); a single module uses `./...`. Polyglot output contains ordered per-language sections. Unknown projects return a supported-marker message without spawning a checker.
- Concrete file or glob: `resolveDiagnosticTargets()` treats non-globs as one target, otherwise expands a `Bun.Glob` up to `MAX_GLOB_DIAGNOSTIC_TARGETS`.
- Per file, every matching server runs: custom clients call `lint(file)`; real LSP servers optionally wait for project load, capture `diagnosticsVersion`, `refreshFile()`, then `waitForDiagnostics()`. It accepts fresh push diagnostics (exact document versions immediately, otherwise a settled publish) and issues `textDocument/diagnostic` when the server supports pull diagnostics. A failed pull with no usable fresh publish is a server failure, not a clean result.
- Results are deduplicated by range+message and severity-sorted.

**Output text**

- Single target with no issues from at least one successful server: `OK`, with a warning if other servers failed. Total server failure returns `details.success: false` and an explicit failure message.
- Single target with issues: `<summary>:\n<grouped diagnostics>`.
- Batch/glob target: one section per file, plus an initial truncation warning when the glob exceeds the file cap.
- Workspace mode: `Workspace diagnostics (<detected descriptions>):\n<command output>`. An empty successful checker reports `No issues found`; a non-zero empty result reports that the workspace was not verified.

### `definition`

**Inputs**

- Required: `file`.
- Optional: `line`, `symbol`, `timeout`.

**Execution**

- Sends `textDocument/definition` with `{ textDocument, position }`.
- Accepts `Location`, `Location[]`, `LocationLink`, or `LocationLink[]`; `normalizeLocationResult()` converts `LocationLink` to `targetSelectionRange ?? targetRange`.
- Requires `symbol` when `line` is given on project-aware servers (the first-non-whitespace-column fallback is disabled for this action).
- Waits for project load before the request.

**Output text**

- `No definition found` or `Found N definition(s):` followed by `file:line:col` and one context line above/below each location.

### `type_definition`

Uses the same location normalization and output shape as `definition`, but sends `textDocument/typeDefinition` and reports `type definition(s)`. Unlike `definition`, the implementation does not require an explicit `symbol` when `line` is supplied; without one it resolves the first non-whitespace column.

### `implementation`

Uses the same location normalization and output shape as `definition`, but sends `textDocument/implementation` and reports `implementation(s)`. Unlike `definition`, the implementation does not require an explicit `symbol` when `line` is supplied; without one it resolves the first non-whitespace column.

### `references`

**Inputs**

- Required: `file`.
- Optional: `line`, `symbol`, `timeout`.

**Execution**

- Sends `textDocument/references` with `includeDeclaration: true`.
- Requires `symbol` when `line` is given on project-aware servers (the first-non-whitespace-column fallback is disabled for this action).
- For project-aware servers, retries up to `REFERENCES_RETRY_COUNT` times when results are empty or the only hit is the queried declaration; between retries it waits for project load and sleeps `REFERENCES_RETRY_DELAY_MS`.
- First `REFERENCE_CONTEXT_LIMIT` references include surrounding context; the rest are location-only.

**Output text**

- `No references found` or `Found N reference(s):` with contextual entries first, then `... M additional reference(s) shown without context` when truncated.

### `hover`

**Inputs**

- Required: `file`.
- Optional: `line`, `symbol`, `timeout`.

**Execution**

- Sends `textDocument/hover`.
- `extractHoverText()` flattens strings, markup content, marked-string objects, or arrays into plain text.

**Output text**

- `No hover information` or the extracted hover text.

### `symbols`

**Inputs**

- Workspace mode: required `file: "*"`, plus required `query`. Omitting `file` currently returns `Error: file parameter required...` before workspace-symbol dispatch.
- Document mode: required `file`.
- Optional: `timeout`.

**Execution**

- Workspace mode syncs each non-custom LSP server's open documents with disk (`reconcileOpenFilesFromDisk()`, closing any that can no longer be read), sends it `workspace/symbol`, post-filters matches with `filterWorkspaceSymbols()`, deduplicates with `dedupeWorkspaceSymbols()`, then truncates to `WORKSPACE_SYMBOL_LIMIT`.
- Document mode sends `textDocument/documentSymbol` to the primary server. If the first item has `selectionRange`, it formats hierarchical `DocumentSymbol`s; otherwise it formats flat `SymbolInformation`s.

**Output text**

- Workspace mode: `Found N symbol(s) matching "query":` plus formatted `name @ file:line:col`, with an omission line when over the limit.
- Document mode: `Symbols in <file>:` plus hierarchical or flat symbol lines.

### `rename`

**Inputs**

- Required: `file`, `new_name`.
- Optional: `line`, `symbol`, `apply`, `timeout`.

**Execution**

- Requires `symbol` when `line` is given on project-aware servers, then waits for project load, sends `textDocument/rename`, receives a `WorkspaceEdit`.
- `apply !== false` applies edits immediately with `applyWorkspaceEdit()`.
- `apply === false` renders a preview with `formatWorkspaceEdit()`.

**Output text**

- `Rename returned no edits`, `Applied rename:` plus applied change lines, or `Rename preview:` plus summarized edits.

### `rename_file`

**Inputs**

- Required: `file` source path, `new_name` destination path.
- Optional: `apply`, `timeout`.

**Execution**

- Resolves absolute source and destination, rejects identical paths, missing source, existing destination, empty rename set, or directories with more than `MAX_RENAME_PAIRS` files.
- `enumerateRenamePairs()` returns one `{oldUri,newUri}` pair for a file or walks every regular file in a directory tree. The URIs use the resolved spelling for files in another checkout, including when only a destination ancestor exists; the filesystem move uses the supplied paths.
- Sends `workspace/willRenameFiles` with `{ files: pairs }` to every non-custom LSP server whose `fileTypes` match an affected path; collects returned `WorkspaceEdit`s and server notes.
- Preview mode (`apply === false`) only formats those edits.
- Apply mode refuses to mutate if any relevant server's `workspace/willRenameFiles` failed with an error other than method-not-found. Otherwise it coalesces text edits per URI (a project-aware server wins overlaps; discarded edits get a note), validates all edit buckets, then calls `applyEditsThenRename()`. A failed filesystem move rolls reference edits back. After the move, it sends `textDocument/didClose` for renamed open files, removes their `openFiles` entries, then sends `workspace/didRenameFiles`.

**Output text**

- Preview: `Rename preview: <file-count label> → <dest>` plus per-server edit summaries and optional server notes.
- Apply: `Renamed <file-count label> → <dest>` plus applied edit summaries, filesystem rename line, and optional server notes.

### `code_actions`

**Inputs**

- Required: `file`.
- Optional: `line`, `symbol`, `query`, `apply`, `timeout`.

**Execution**

- Uses cached diagnostics for the open URI; when disk reconciliation sent a `didChange` or reopened a document closed for idleness, when cached diagnostics are older than the open document version, or when diagnostics are absent on a pull-diagnostic server or a URI that previously published diagnostics, it first waits for fresh diagnostics at the open document version (falling back to the cache on non-abort failure unless the cached version is older). Sends `textDocument/codeAction` for a zero-width range at the resolved position.
- Every server of the file that advertises code actions is asked at the same time, each with its own diagnostics. Their actions are listed in routing order: language servers first, then linters, each group in configured order. An action is resolved and run by the server that offered it. When there are several servers, all share one limit, a second short of the call's, so one that hangs does not cost the others' actions. Unless an action was applied, the servers that failed to start, failed to answer or ran out of time are listed under `Server failures:`; while one is missing, `apply` takes a title but no index.
- When `apply !== true`, `query` is passed as `context.only: [query]`; this is a server-side kind filter.
- When `apply === true` and `query` is non-empty, it is a client-side selector: either a zero-based numeric index or a case-insensitive substring of the action title.
- When `apply === true` but `query` is omitted, the current implementation falls through to list mode and does not apply an action.
- Applying a `CodeAction` uses `applyCodeAction()`: optionally `codeAction/resolve`, then `applyWorkspaceEdit(edit)`, then optional `workspace/executeCommand`.
- Applying a bare `Command` only runs `workspace/executeCommand`.

**Output text**

- List mode: `N code action(s):` plus `index: [kind] title` lines.
- Apply mode success: `Applied "title":` plus `Workspace edit:` and/or `Executed command(s):` sections.
- Apply mode miss: `No code action matches "query". Available actions:`.
- Apply mode with no edit/command: `Action "title" has no workspace edit or command to apply`.

### `status`

**Inputs**

- None.

**Execution**

- Reads configured servers from cached `LspConfig` and cross-references `getActiveClients()` so each server is labelled `(configured, not started)` or with its live client status.
- Calls `detectLspmux()` and appends status text when `lspmux` is installed.

**Output text**

- `Language servers: <name (configured, not started) | name (<status>)>` plus an explanatory note line, or `No language servers configured for this project`, optionally followed by `lspmux: active (multiplexing enabled)` or `lspmux: installed but server not running`.

### `reload`

**Inputs**

- Workspace mode: `file: "*"` or omitted `file`.
- Single-file mode: required `file`.
- Optional: `timeout`.

**Execution**

- Workspace mode invalidates the per-cwd configuration cache, reloads configuration from disk, stops clients whose initialization identity is absent from the new configuration, then reloads every newly configured non-custom LSP server. A teardown failure is surfaced rather than leaving a duplicate stale client silently running. Checkouts added as workspace folders stay added until the client exits.
- Single-file mode keeps the cached configuration and reloads the primary server for that file.
- Both modes clear matching recent initialization failures before starting a server. For rust-analyzer, when the non-ignored `Cargo.toml` paths below its cwd have changed since the client initialized or were not listed then, `reloadServer()` restarts the server; otherwise it sends `rust-analyzer/reloadWorkspace`: success returns immediately, an error that looks like an unsupported method falls back, and other errors propagate. A client that reuses a running shared server lists those paths when it attaches, so a crate added before that does not cause a restart. Generic reload sends a `workspace/didChangeConfiguration` notification carrying configured settings, then refreshes open files. If delivery fails and the reload was not cancelled, it restarts the server. A restart tears down the client and confirms that its process exited (for a shared server, that its link closed), so the next request starts a new client; if that is not confirmed, the reload fails. For a shared server, that teardown first tries to send `omp/muxRestartServer`, so the daemon stops the server instead of keeping it warm. That notification is best effort, so after a restart the next request can attach to the same shared server.
- When `typescript-language-server` reports that its TypeScript analysis child exited, requests fail instead of returning empty results. Both reload modes restart the wrapper as described above.

**Output text**

- One line per server: `Reloaded <server>`, `Restarted <server>`, or `Failed to reload <server>: ...`; workspace reload may first report stopped servers with superseded configuration.

### `capabilities`

**Inputs**

- Optional: `file`, `timeout`.

**Execution**

- With a concrete `file`, inspects matching non-custom servers for that file.
- With omitted `file` or `"*"`, inspects every non-custom configured server.
- Starts servers as needed and dumps `client.serverCapabilities ?? {}` as pretty JSON.

**Output text**

- Per server: `<server>:` followed by indented `capabilities: { ... }`, or `<server>: failed to start (...)`.

### `request`

**Inputs**

- Required: `query` method name.
- Optional: `file`, `line`, `symbol`, `payload`, `timeout`.

**Execution**

- Chooses one non-custom server: file-scoped primary server, otherwise the first configured non-custom server.
- Param building precedence:
   1. If `payload` is present, parse JSON and use it verbatim.
   2. Else if `file` is concrete and `line` is present, build `{ textDocument: { uri }, position: { line: line - 1, character } }` using `resolveSymbolColumn()`.
   3. Else if `file` is concrete, build `{ textDocument: { uri } }`.
   4. Else use `{}`.
- Reconciles the file with disk before sending the request when `file` is concrete.

**Output text**

- Success: `<server> ← <method>:\n<formatted result>`, where non-string results are `JSON.stringify(..., null, 2)` and nullish values become `null`.
- Failure: `LSP error from <server> on <method>: ...` followed by `  params: <preview>` echoing the request params (truncated to 400 chars).

## Side Effects

- Filesystem
   - Reads config files, target files, and root markers. Non-regular files (FIFOs, devices, sockets) are never read: opening, reconciling, refreshing, symbol-column reads and text-edit application refuse them, and location context skips them.
   - Unless a server is configured with `watchFiles: false`, advertises `workspace/didChangeWatchedFiles` dynamic registration, watches the files the server registers so the server need not run a watcher of its own, and reports their changes, including ones made outside omp, in batched notifications (`lsp/watched-files.ts`). A shared server's watcher lives in the daemon's `lsp` module, once per server; a private server's in its client. Each pattern's base directory is watched recursively only when the glob reaches below its direct children; a base that does not exist yet is waited for with a non-recursive watch on its nearest existing ancestor, and once it appears the files already in it are reported as created. Paths below a base that VS Code's default `files.watcherExclude` skips (everything below a `node_modules`, `.git/objects`, `.git/subtree-cache`, `.hg/store`) are not reported and not walked; a base registered inside one is watched normally. A directory that appears below a watch (created or moved in) has its files reported as created where a registration watches them for creations; a directory renamed within a Windows watch also reports the old path of each file found under its new name as deleted, where a registration watches that old path for deletions. A creation or deletion repeated within 10 s (an event and a rescan seeing the same file) is sent once. Watched directories are re-resolved when a registration or the workspace folders change, when a watch sees a base directory or one of its ancestors created, removed or renamed, and after a watcher reports lost changes or a base's watch fails. Changes omp already reported itself (its own writes) are not echoed again for 10 s while the file's size and modification time, or its absence, stay the same. Directory checks are asynchronous and each path is stat'ed once per pass. On Windows the watch is the native `DirectoryWatcher` (`ReadDirectoryChangesW` on its own thread, one stream for files with a 512 KiB buffer, 64 KiB on network shares, and one for directories, so each change says whether it is a directory; one batch per read; opened off the JS thread; `close()` does not wait for the pending reads to be cancelled); elsewhere it is `fs.watch`. When a watcher reports lost changes, files touched since its last delivered change are re-reported (deletions in that window are not); the window also covers how far the file system's clock was last seen behind omp's, as on network drives. On Linux a recursive watch is one watch per directory, skipping excluded directories. Apart from each tree's base, these watches take at most a quarter of inotify's `max_user_watches` (of 8192 if that cannot be read) per process; when the kernel refuses one (`ENOSPC`), the cap drops to at most half of what they hold and the newest watches below a base are given back. Directories below a base that do not fit stay unwatched, with a warning in the log, while the rest of the tree stays watched. A watch that fails otherwise on an existing directory is logged and stays off while it is wanted rather than being re-armed. A directory that goes away (removed or moved out) is reported deleted itself, standing for the files below it, only when its watch knows it was a directory (a Windows watch always does, a Linux tree for a directory it was watching) and a pattern registered for deletions matches its path, has its base at or below it, or has its base above it and itself needs that base watched recursively. Otherwise (as on macOS) it is reported only where a registration's pattern matches its own path and watches for deletions, and the files of a directory moved out, which raise no events of their own, are not reported deleted.
   - `rename` and `code_actions` may edit/create/delete/rename files via `applyWorkspaceEdit()`.
   - `rename_file` always renames the source path on disk in apply mode.
   - Server-initiated `workspace/applyEdit` requests also mutate files through `applyWorkspaceEdit()`.
- Network / IPC
   - With `lsp.shared=true` (the default), a language-server cold start tries the per-user omp daemon over a local Unix socket or Windows named pipe (TCP when `OMP_DAEMON_TCP=host:port` is set), and starts the daemon when none runs. If the daemon cannot be reached or started, or lacks a compatible `lsp` module, the client silently falls back to a private subprocess.
   - Private and externally multiplexed servers communicate over local stdio JSON-RPC; the tool itself does not make remote network requests.
- Subprocesses / native bindings
   - Private fallback spawns language servers with `ptree.spawn()`; shared mode asks the `lsp` module of the per-user omp daemon for a server, one per LSP client. A released server that finished initializing stays warm for 5 minutes (`SERVER_LINGER_MS` in `daemon/modules/lsp.ts`), and a later client with the same server config can reuse it; it keeps the daemon running that long, even after the last omp session exits. Of omp's environment, only `VIRTUAL_ENV` and `PATH`, and only when omp activates a virtualenv, are part of that config, so a reused server keeps the rest of the environment of the omp that started it. Once the server has stopped, the daemon exits after its idle grace (3 s by default, `OMP_DAEMON_IDLE_GRACE_MS`) if nothing else needs it. When a session detaches from a server that keeps running, the daemon tells the server to close that session's documents and remove the workspace folders it added.
   - Workspace diagnostics spawns `cargo`, `npx`, `go`, or `pyright`.
   - `BiomeClient` and `SwiftLintClient` spawn CLI tools.
   - Optional external `lspmux` detection spawns `lspmux status`; supported servers may be wrapped through `lspmux client`.
- Session state (transcript, memory, jobs, checkpoints, registries)
   - Caches config per cwd in `configCache`; workspace `reload` invalidates the entry.
   - Caches LSP clients by spawn/initialization identity and cwd, with `pendingRequests`, `diagnostics`, `openFiles`, `serverCapabilities`, and project-load state. The transport may be a tunnel to a server in the daemon rather than an owned process.
   - Caches custom linter clients by `serverName:cwd`.
   - Updates client `lastActivity`; idle-timeout cleanup (default 15 min) is driven by workspace `idleTimeoutMs` or `setIdleTimeout()`.
   - Stamps each open document's `lastUsedAt` when an operation opens, syncs, saves, reconciles, or explicitly refreshes it. Before sending a `didOpen`, the client sends `didClose` for documents unused for 5 minutes, so the server can drop their projects; a queued close is written even if the opener is cancelled first, so a later use always reopens with a `didOpen` of the current text, and a close whose write is in flight when the opener is cancelled tears down a server that stopped reading stdin. A reopen resumes past the old version, and within the deferred-diagnostics window diagnostics waits treat an empty publish, or one versioned before the reopen, as provisional, since it may predate the close. Overlays ahead of disk and documents mid-operation stay open, and refreshing every open document after a watched-file change or `reload`, or syncing every open document before a query or diagnostics, does not count as a use.
- Background work / cancellation
   - Every request has an abortable timeout signal.
   - Aborting an in-flight LSP request sends `$/cancelRequest`.
   - Background message readers persist for each live client until process exit/shutdown.

## Limits & Caps

- Tool timeout clamp: default `20` (raised to `lsp.requestTimeout` when that is higher), min `5`, max `300` seconds — `TOOL_TIMEOUTS.lsp` / `resolveLspTimeouts()` in `packages/coding-agent/src/tools/tool-timeouts.ts`.
- `sendRequest()` uses an explicitly supplied request timeout first; otherwise a provided abort signal owns the deadline. Only calls with neither use `30_000ms` (`DEFAULT_REQUEST_TIMEOUT_MS` in `client.ts`), so the tool's `timeout` is not silently shortened to 30 seconds.
- Warmup initialize timeout default: `5_000ms` — `WARMUP_TIMEOUT_MS` in `packages/coding-agent/src/lsp/client.ts`.
- Project-load wait fallback: `15_000ms` — `PROJECT_LOAD_TIMEOUT_MS` in `packages/coding-agent/src/lsp/client.ts`.
- Idle-client sweep interval when enabled: `60_000ms` — `IDLE_CHECK_INTERVAL_MS` in `packages/coding-agent/src/lsp/client.ts`.
- Open-document idle window: `5 * 60 * 1000ms` — `OPEN_FILE_IDLE_MS` in `packages/coding-agent/src/lsp/client.ts`.
- Failed initialization backoff: `3 * 60 * 1000ms` — `INIT_FAILURE_BACKOFF_MS`; a matching single-file or workspace `reload` clears this negative cache so retry is immediate.
- Single-file diagnostics wait: `3_000ms` normally (`SINGLE_DIAGNOSTICS_WAIT_TIMEOUT_MS` in `diagnostics.ts`); for project-aware servers the `lsp.requestTimeout` setting (default `10` seconds) or the call's `timeout`. Both are bounded by the tool timeout.
- Late post-edit diagnostics (edit/write writethrough, delivered after the tool result): per-server wait `max(12_000ms, lsp.requestTimeout)` — `deferredDiagnosticsWaitMs()` in `diagnostics.ts`.
- Batch/glob diagnostics use the same per-file wait as single files; the tool timeout bounds the whole batch.
- Glob diagnostic target cap: first `20` matches — `MAX_GLOB_DIAGNOSTIC_TARGETS`.
- Workspace symbol cap: first `200` entries — `WORKSPACE_SYMBOL_LIMIT`.
- Reference context cap: first `50` references include source context — `REFERENCE_CONTEXT_LIMIT`.
- References retry count: `2` retries, `250ms` backoff — `REFERENCES_RETRY_COUNT`, `REFERENCES_RETRY_DELAY_MS`.
- Directory rename cap: `1_000` file pairs — `MAX_RENAME_PAIRS`.
- `detectLspmux()` state cache TTL: `5 * 60 * 1000ms`; liveness check timeout: `1_000ms` — `STATE_CACHE_TTL_MS`, `LIVENESS_TIMEOUT_MS` in `packages/coding-agent/src/lsp/lspmux.ts`.
- Workspace diagnostics: up to `2` concurrent checkers (`MAX_CONCURRENT_CHECKERS` in `workspace-diagnostics.ts`), first `50` output lines per language.

## Errors

- Every result with `details.success: false` is marked `isError`, so `lsp` run as a shell command exits 1 with the message on stderr.
- `diagnostics` fails when none of its targets has a server or every server it tried failed. Workspace `reload` and `capabilities` fail when no server responds, except a `reload` that only stops servers the config no longer has. `code_actions` with `apply: true` fails when it applies nothing.
- Missing or invalid inputs are usually returned as text with `details.success: false`, not thrown:
   - missing `file`/`query`/`new_name`
   - invalid JSON in `payload`
   - no matching server
   - invalid `rename_file` source/destination conditions
- `resolveSymbolColumn()` throws explicit errors for missing files, missing symbols, and out-of-bounds `#N` selectors; these surface as `LSP error: ...` or request-specific error text.
- `sendRequest()` rejects on timeout with `LSP request <method> timed out after <ms>ms`.
- Client process exit rejects all pending requests with an exit-code/stderr error assembled in `getOrCreateClient()`.
- Ordinary single-file action failures inside the main `try` become `LSP error: <message>`; `ToolError` is rethrown.
- A non-regular target refused while opening, reconciling or refreshing a document, or resolving a symbol column, fails with `Cannot open '<path>': it is a <kind>, not a regular file or directory.` It surfaces like other read errors: single-file actions return `LSP error: Cannot open …` with `details.success: false`; `request` uses its own envelope, or throws when `line` is given (as other `resolveSymbolColumn()` errors do); `reload` reports `Failed to reload <server>: Cannot open …`; diagnostics records the server as failed; background watched-file refreshes log it and continue.
- `request` has its own error envelope: `LSP error from <server> on <method>: <message>`.
- Some server failures are intentionally softened:
   - diagnostics continue when one server fails
   - `rename_file` suppresses `workspace/willRenameFiles` “method not found” errors; other errors are notes in preview mode but abort apply mode before mutation
   - `code_actions` ignores `codeAction/resolve` failures and applies unresolved actions when possible
- Caller aborts are not converted to text. In the main single-file action block, a wall-clock timeout without caller cancellation throws `ToolError`: `LSP <action> timed out after <N>s on <server>. ...`; the separate raw-request branch reports aborts as `ToolAbortError`.

## Notes

- `status` reports configured servers from `LspConfig` and labels each one via `getActiveClients()`: `(configured, not started)` means the binary resolves on PATH but no request has spawned it; a live client reports its status.
- `getLspServerForFile()` excludes `createClient` adapters; navigation/refactor actions never target Biome/SwiftLint custom clients. Ordinary LSP servers marked `isLinter` remain eligible after primary servers.
- `getServersForFile()` matches both file extensions and exact basenames from `fileTypes`; config can target names like `Dockerfile` if present.
- With `line` supplied, `symbol` resolves only on that line. Bare identifiers require identifier boundaries, and matching prefers exact case before falling back to case-insensitive matches. Repeated matches default to the first; use `#N` to select another.
- If the requested line has no match, the error lists up to three matching lines in the same file, nearest first (lower line first on ties). It uses case-insensitive matches only when no exact-case matches exist, and says when the symbol is only part of a longer name or occurs nowhere in the file. These are suggestions only: the tool does not retry on another line.
- For `definition`, `references`, and `rename` against project-aware servers, omitting `symbol` while passing `line` is rejected with a `ToolError` instead of silently falling back to the first non-whitespace column.
- `code_actions` uses `query` in two different ways: server-side `context.only` filter in list mode, client-side title/index selector when both `apply: true` and a non-empty `query` are present. Despite the model prompt requiring a selector, the implementation currently lists actions rather than applying one when `apply: true` omits `query`.
- `rename` and `rename_file` default to apply. Preview requires `apply: false`.
- `request` with `file: "*"` is treated the same as omitted `file`: it does not build workspace-specific params.
- `reload` does not recreate a client immediately after killing it; the next request triggers reinitialization.
- `workspace/applyEdit` can apply edits initiated by the server outside the direct tool action result path.
- `detectLspmux()` can be disabled with `PI_DISABLE_LSPMUX=1`; only `rust-analyzer` is in `DEFAULT_SUPPORTED_SERVERS`.
- Startup LSP discovery (`discoverStartupLspServers` in `sdk.ts`) requires `enableLsp`, `lsp.enabled`, and `options.hasUI`; background warmup additionally requires `!cfgLspLazy.get(settings)`. `lsp.lazy` defaults to `true`, so discovered servers initially have status `"available"` and cold-start through `getOrCreateClient()` on first use. Calls without `hasUI` skip startup discovery/warmup. Turning `lsp.lazy` off mid-session in a UI session runs warmup once. See [SDK startup performance](../sdk.md).
- `configCache` is per-process and is not automatically invalidated. Use workspace `reload` (omitted `file` or `file: "*"`) to re-read config, root markers, and plugin configuration; a concrete-file reload only reloads that server and keeps the cached configuration.
