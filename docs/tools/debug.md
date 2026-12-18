# debug

> Drive one DAP debug session; adjacent debug UI code reuses the same subsystem for logs, raw SSE capture, reports, profiling, and system diagnostics.

## Source

- Entry: `packages/coding-agent/src/tools/debug.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/debug.md`
- Key collaborators:
   - `packages/coding-agent/src/dap/session.ts` — session lifecycle, breakpoint/state cache
   - `packages/coding-agent/src/dap/client.ts` — adapter process/socket transport, DAP message loop
   - `packages/coding-agent/src/dap/config.ts` — adapter resolution and auto-selection
   - `packages/coding-agent/src/dap/defaults.json` — built-in adapter definitions
   - `packages/coding-agent/src/dap/types.ts` — request/response/capability shapes
   - `packages/coding-agent/src/tools/tool-timeouts.ts` — per-tool timeout clamp
   - `packages/coding-agent/src/debug/index.ts` — interactive debug selector menu
   - `packages/coding-agent/src/ui/apps/log-viewer/log-viewer.tsx` — recent-log TUI viewer
   - `packages/coding-agent/src/ui/apps/raw-sse/raw-sse.tsx` — raw SSE TUI viewer
   - `packages/coding-agent/src/debug/raw-sse-buffer.ts` — bounded SSE capture buffer
   - `packages/coding-agent/src/debug/remote-debugger.ts` — one-shot JavaScriptCore remote inspector socket
   - `packages/coding-agent/src/debug/profiler.ts` — CPU/heap profiling helpers
   - `packages/coding-agent/src/debug/report-bundle.ts` — `.tar.gz` report bundling, log source, cache cleanup
   - `packages/coding-agent/src/debug/system-info.ts` — system snapshot collection and env redaction
   - `packages/coding-agent/src/modes/view-model/apps/debug/terminal-info.ts` — terminal state collection/formatting
   - `packages/coding-agent/src/ui/apps/protocol-probe/protocol-probe.tsx` — terminal protocol probe panel and sample image

## Inputs

| Field                   | Type                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Required | Description                                                                                                                                                                                                                            |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action`                | `"launch" \| "attach" \| "set_breakpoint" \| "remove_breakpoint" \| "set_instruction_breakpoint" \| "remove_instruction_breakpoint" \| "data_breakpoint_info" \| "set_data_breakpoint" \| "remove_data_breakpoint" \| "continue" \| "step_over" \| "step_in" \| "step_out" \| "pause" \| "evaluate" \| "stack_trace" \| "threads" \| "scopes" \| "variables" \| "disassemble" \| "read_memory" \| "write_memory" \| "modules" \| "loaded_sources" \| "custom_request" \| "output" \| "terminate" \| "sessions"` | Yes      | Dispatch key for the tool switch in `packages/coding-agent/src/tools/debug.ts`.                                                                                                                                                        |
| `program`               | `string`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Launch target path. Required for `launch`. Resolved relative to `cwd` if provided, otherwise session cwd.                                                                                                                              |
| `args`                  | `string[]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | No       | Program argv for `launch`.                                                                                                                                                                                                             |
| `adapter`               | `string`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Explicit adapter name. Otherwise `selectLaunchAdapter()` / `selectAttachAdapter()` auto-pick from `packages/coding-agent/src/dap/config.ts`.                                                                                           |
| `cwd`                   | `string`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Launch/attach working directory. Defaults to session cwd.                                                                                                                                                                              |
| `file`                  | `string`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Source file path for source breakpoints.                                                                                                                                                                                               |
| `line`                  | `number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Source line for source breakpoints.                                                                                                                                                                                                    |
| `function`              | `string`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Function breakpoint name. When supplied, breakpoint actions take the function path and ignore `file`/`line`; the schema does not reject both forms together.                                                                           |
| `name`                  | `string`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Data breakpoint info target name. Required for `data_breakpoint_info`.                                                                                                                                                                 |
| `condition`             | `string`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Conditional expression for source/function/instruction/data breakpoints.                                                                                                                                                               |
| `hit_condition`         | `string`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Hit-count condition for instruction/data breakpoints.                                                                                                                                                                                  |
| `expression`            | `string`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Expression or raw debugger command. Required for `evaluate`.                                                                                                                                                                           |
| `context`               | `string`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Evaluate context. Defaults to `"repl"`. Passed through as DAP evaluate context.                                                                                                                                                        |
| `frame_id`              | `number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Frame selector for `evaluate`, `scopes`, `data_breakpoint_info`. `scopes` and `evaluate` default to the current stopped frame when omitted.                                                                                            |
| `scope_id`              | `number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Variables reference from a scope. Accepted by `variables`; also used as a fallback variables reference for `data_breakpoint_info`.                                                                                                     |
| `variable_ref`          | `number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Variables reference for `variables`; preferred over `scope_id` when both are present.                                                                                                                                                  |
| `pid`                   | `number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Local process id for `attach`. At least one of `pid` / `port` is required only when no explicit adapter is selected. Sent as both DAP `pid` and `processId`.                                                                           |
| `port`                  | `number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Remote attach port. If no adapter is forced, attach prefers `debugpy` when `port` is present.                                                                                                                                          |
| `host`                  | `string`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Remote attach host for `attach`.                                                                                                                                                                                                       |
| `levels`                | `number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Max stack frames for `stack_trace`.                                                                                                                                                                                                    |
| `memory_reference`      | `string`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Memory reference/address for `disassemble`, `read_memory`, `write_memory`. `disassemble` uses this when provided; otherwise it falls back to the current stopped location's instruction-pointer reference if the adapter supplied one. |
| `instruction_reference` | `string`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Instruction breakpoint reference; required for instruction breakpoint actions. Not used by `disassemble`.                                                                                                                              |
| `instruction_count`     | `number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Required for `disassemble`.                                                                                                                                                                                                            |
| `instruction_offset`    | `number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Instruction offset for `disassemble`.                                                                                                                                                                                                  |
| `count`                 | `number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Byte count for `read_memory`. Required there.                                                                                                                                                                                          |
| `data`                  | `string`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Base64 payload for `write_memory`. Required there.                                                                                                                                                                                     |
| `data_id`               | `string`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Data breakpoint id. Required for `set_data_breakpoint` / `remove_data_breakpoint`.                                                                                                                                                     |
| `access_type`           | `"read" \| "write" \| "readWrite"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | No       | Access filter for `set_data_breakpoint`.                                                                                                                                                                                               |
| `command`               | `string`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Custom DAP request command. Required for `custom_request`.                                                                                                                                                                             |
| `arguments`             | `Record<string, unknown>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | No       | Custom DAP request body for `custom_request`.                                                                                                                                                                                          |
| `offset`                | `number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Offset for instruction breakpoints, disassembly, memory read, memory write.                                                                                                                                                            |
| `resolve_symbols`       | `boolean`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | No       | `disassemble` symbol-resolution flag.                                                                                                                                                                                                  |
| `allow_partial`         | `boolean`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | No       | `write_memory` partial-write allowance.                                                                                                                                                                                                |
| `start_module`          | `number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Modules pagination start index for `modules`.                                                                                                                                                                                          |
| `module_count`          | `number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Modules pagination count for `modules`.                                                                                                                                                                                                |
| `timeout`               | `number`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No       | Per-request seconds, default `30`; `clampTimeout("debug", ...)` applies the positive `tools.maxTimeout` cap first, then the tool's `5..300` range (so the 5-second floor still wins over a lower global cap).                          |

### Action-specific requirements

- `launch`: `program`
- `attach`: `pid` or `port`, unless an explicit adapter supplies its attach arguments
- `set_breakpoint` / `remove_breakpoint`: `function`, or `file` + `line`
- `set_instruction_breakpoint` / `remove_instruction_breakpoint`: `instruction_reference`
- `data_breakpoint_info`: `name`
- `set_data_breakpoint` / `remove_data_breakpoint`: `data_id`
- `evaluate`: `expression`
- `variables`: `variable_ref` or `scope_id`
- `disassemble`: capability `supportsDisassembleRequest`, plus `instruction_count`, and either `memory_reference` or a current stopped location with `instructionPointerReference`
- `read_memory`: capability `supportsReadMemoryRequest`, plus `memory_reference` and `count`
- `write_memory`: capability `supportsWriteMemoryRequest`, plus `memory_reference` and `data`
- `modules`: capability `supportsModulesRequest`
- `loaded_sources`: capability `supportsLoadedSourcesRequest`
- `custom_request`: `command`

### Interactive selector values

`packages/coding-agent/src/debug/index.ts` also exposes a fixed UI-only selector with values `open-artifacts`, `performance`, `work`, `dump`, `memory`, `logs`, `system`, `terminal`, `protocols`, `raw-sse`, `remote-debugger`, `transcript`, `clear-cache`. These are not model-callable through `debugSchema`; they are local TUI menu routes.

## Outputs

The agent tool returns a standard `toolResult()` payload from `packages/coding-agent/src/tools/debug.ts`:

- `content`: one text block. Every action renders human-readable text; there is no structured JSON block in `content`.
- `details.action`: echoed action.
- `details.success`: always initialized `true`; failures surface by throwing before a result is returned.
- `details.snapshot`: present for actions that operate on or create a session, using `DapSessionSummary` from `packages/coding-agent/src/dap/types.ts`.
- Action-specific `details` fields:
   - `launch` / `attach`: `adapter`
   - breakpoint actions: `breakpoints`, `functionBreakpoints`, `instructionBreakpoints`, `dataBreakpoints`
   - `data_breakpoint_info`: `dataBreakpointInfo`
   - `continue` / `step_*`: `state`, `timedOut`
   - `threads`: `threads`
   - `stack_trace`: `stackFrames`
   - `scopes`: `scopes`
   - `variables`: `variables`
   - `evaluate`: `evaluation`
   - `disassemble`: `disassembly`
   - `read_memory`: `memoryAddress`, `memoryData`, `unreadableBytes`
   - `write_memory`: `bytesWritten`
   - `modules`: `modules`
   - `loaded_sources`: `sources`
   - `custom_request`: `customBody`
   - `output`: `output`
   - `sessions`: `sessions`

Streaming/UI behavior:

- The discoverable tool's renderer merges call and result (`mergeCallAndResult: true`), renders inline, and enables animated partial-result presentation while arguments/results are still being assembled.
- `debug.ts` itself does not emit progress updates through `_onUpdate`; execution result delivery is single-shot.
- Approval is action-sensitive: read-only actions (`output`, `threads`, `stack_trace`, `scopes`, `variables`, `disassemble`, `read_memory`, `loaded_sources`, `modules`, `sessions`) request read approval; all other actions request exec approval.
- The interactive selector is UI-driven instead of model-driven. It swaps TUI components, appends status lines to the chat pane, opens files in external viewers, writes archives/temp files, or starts the process-wide JavaScriptCore inspector socket.

Side-channel artifacts outside the model tool result:

- `createReportBundle()` writes `omp-report-<timestamp>.tar.gz` under the reports dir and returns the filesystem path to the UI handler.
- `#handleWorkReport()` writes `/tmp/work-profile-<Date.now()>.svg` before opening it.
- `RawSseViewerComponent` and `DebugLogViewerComponent` can copy captured text to the clipboard.

## Flow

1. Tool registration is conditional: `DebugTool.createIf()` in `packages/coding-agent/src/tools/debug.ts` returns `null` unless `cfgDebugEnabled.get(session.settings)` (`debug.enabled`, defined in `packages/coding-agent/src/tools/settings.ts`) is true (default `true`). `packages/coding-agent/src/tools/index.ts` wires the factory and rechecks the same setting in tool filtering.
2. `DebugTool.execute()` clamps `params.timeout` through `clampTimeout("debug", params.timeout)`, applying the optional positive `tools.maxTimeout` cap before the tool's 5-second floor and 300-second ceiling, and composes the caller `AbortSignal` with `AbortSignal.timeout(...)`.
3. `launch` resolves cwd/program paths, classifies the target as file/directory/missing, rejects directories unless the chosen adapter sets `acceptsDirectoryProgram`, and delegates to `dapSessionManager.launch()`. `attach` resolves cwd and selects an adapter; it requires `pid` or `port` only without an explicit adapter.
4. `DapSessionManager.launch()` / `.attach()` enforce one root session, spawn the adapter through `DapClient.spawn()`, register listeners, send `initialize`, cache capabilities, subscribe for tree-wide stop events, send `launch`/`attach`, then complete the `initialized` → `configurationDone` handshake.
5. `DapClient.spawn()` starts adapters detached with `NON_INTERACTIVE_ENV`. `stdio` uses the adapter pipes; `socket` uses a Unix socket on Linux or an adapter callback to a local TCP listener elsewhere; `tcp` substitutes `${port}` in adapter args, starts its local server, then connects. Child sessions reuse a root `tcp` server through `DapClient.connect()`.
6. `#registerSession()` in `packages/coding-agent/src/dap/session.ts` installs reverse-request handlers:
   - `runInTerminal`: spawns the requested debuggee command detached via `ptree.spawn()`, drains its stdout into the bounded session output cache, and returns `{ processId }`
   - `startDebugging`: connects a child DAP client to the root TCP server, forwards the requested `launch`/`attach` configuration, binds root breakpoints before `configurationDone`, and recursively installs the same handlers
   - events: `output`, `initialized`, `stopped`, `continued`, `exited`, and `terminated` update cached session state; stopped children become the active target
7. Operational actions (`set_breakpoint`, `evaluate`, `threads`, `read_memory`, `custom_request`, and similar) call `dapSessionManager` methods. Most flow through `#sendRequestWithConfig()`, which first sends `configurationDone` when required, then sends the DAP request and refreshes the active session plus its ancestors.
8. Breakpoint actions synchronize desired breakpoint sets across the live root/child tree. New children receive those sets before their `configurationDone` request.
9. `continue` and the three step actions clear cached stop state, subscribe for a stop/termination event anywhere in the session tree before sending the DAP request, then `#awaitStopOutcome()` returns the active child’s stopped location or reports that the target remains running after timeout.
10.   `pause` sends DAP `pause`, waits for a stopped event if needed, and reuses cached stop state if the program was already stopped.
11.   `stack_trace`, `scopes`, `variables`, and `evaluate` default to the current stopped child/thread/frame when the caller omits ids and cached state is available.
12.   `output` reads the in-memory output ring from the active `DapSession`. `terminate` walks from the root through every child, sends best-effort `terminate`/`disconnect`, and disposes the complete tree even when an adapter times out.
13.   `sessions` reads the manager’s current map and formats root and child summaries. Only one root tree can exist; recursive adapter-requested children are tracked with `parentSessionId` / `childSessionIds`.
14.   The interactive selector in `packages/coding-agent/src/debug/index.ts` builds a `SelectList` of fixed values and dispatches each to a handler:

- `performance`: `startCpuProfile()`, wait for Enter/Escape, stop profiling, read a 30-second work profile with `getWorkProfile(30)`, then bundle via `createReportBundle()`
- `work`: read `getWorkProfile(30)`, write a temp SVG, open it externally
- `dump`: create a report bundle immediately
- `request`: every live agent's latest provider request (main, subagents at any depth, advisors) with its phase, timing, retries and response headers, refreshed each second; a worker-homed subagent's request is mirrored to main whether or not it is focused
- `memory`: force GC, collect numeric process and heap statistics with `collectMemoryStats()`, then bundle
- `logs`: build a `DebugLogSource` and mount `DebugLogViewerComponent`
- `raw-sse`: mount `RawSseViewerComponent` on the viewed session's capture (a focused worker-homed subagent's capture is mirrored while the viewer is open)
- `remote-debugger`: reuse or start a loopback JavaScriptCore `RemoteInspectorServer` socket and display its host/port; the Bun API is process-wide and has no stop operation
- `system`: call `collectSystemInfo()` and render `formatSystemInfo()` into the chat pane
- `terminal`: `collectTerminalState()` + `formatTerminalState()` rendered into the chat pane
- `protocols`: fires a test desktop notification (unless suppressed), then mounts `ProtocolProbeComponent` with a sample image
- `open-artifacts`: open the current session artifact directory if it exists
- `transcript`: delegates to `ctx.handleDebugTranscriptCommand()`
- `clear-cache`: The confirmation shows the count and size of the saved tool outputs in the folders of sessions in the sessions folder, and the oldest last use among those sessions. If confirmed, `clearArtifactCache()` removes only saved tool outputs from sessions unused for 30 days and keeps transcripts and other session files. Neither reads `%TEMP%/omp-local`, so on Windows the saved tool outputs that a session with a long path keeps there stay.

## Modes / Variants

- **Availability gate**
   - Tool hidden when `debug.enabled` is false; the setting defaults to `true`. The tool uses discoverable loading and waits for every earlier call of its batch before running.
- **Adapter selection**
   - Built-in adapter ids are `gdb`, `lldb-dap`, `codelldb`, `debugpy`, `dlv`, `js-debug-adapter`, `netcoredbg`, `kotlin-debug-adapter`, `rdbg`, `php-debug-adapter`, `bash-debug-adapter`, `dart-debug-adapter`, `flutter-debug-adapter`, and `elixir-ls-debugger`.
   - `launch`: explicit `adapter` wins. Otherwise extension-matching adapters are tried first; if configured matches exist but none resolve, the tool reports their installation/configuration failure rather than silently choosing an unrelated debugger. Root markers are checked up the target's ancestry. Package directories prefer matching directory-capable adapters; remaining candidates rank by extension match, root match, then native-debugger preference (`gdb`, `lldb-dap`).
   - Delve uses `mode: "debug"` for directories and `.go` sources, and `mode: "exec"` for existing compiled binaries, overriding its static launch default.
   - `attach`: explicit `adapter` wins. A `pid` selects the runtime adapter by the live process's executable image (not its display name). A `port` serving a V8 inspector prefers `js-debug-adapter`; other ports prefer `debugpy`. If none match, native debuggers then the first available adapter are tried.
- **Custom adapter config**
   - Debug adapters can be added or overridden with `dap.json`, `.dap.json`, `dap.yaml`, `.dap.yaml`, `dap.yml`, or `.dap.yml`.
   - Search order: selected cwd, its project config dir (`.omp/`), the user config dir (`~/.omp/agent/`), plugin roots, then home-root fallback. Files are merged from lowest to highest priority.
   - Config shape may be either `{ "adapters": { ... } }` or a top-level adapter map.
   - Adapter fields:
      - `command`: executable name or path. Required.
      - `args`: adapter argv.
      - `languages`: display/filter metadata.
      - `fileTypes`: lowercase file extensions used for launch auto-selection.
      - `rootMarkers`: files/directories used to rank adapters for a project.
      - `launchDefaults`: default DAP launch arguments merged before the selected program/cwd/args.
      - `attachDefaults`: default DAP attach arguments. An explicit adapter may attach without a PID or port; its adapter validates these arguments. `skipAttachRequest: true` performs initialization/configuration without sending DAP `attach`.
      - `connectMode`: `"stdio"` (default), `"socket"` (Delve-style platform-dependent socket/callback), or `"tcp"` (spawn a local DAP server with `${port}` substituted into `args`).
      - `acceptsDirectoryProgram`: set `true` for adapters such as `dlv` that can launch a package/project directory.

Example `.omp/dap.json`:

```json
{
	"adapters": {
		"custom-jvm": {
			"command": "kotlin-debug-adapter",
			"args": ["--stdio"],
			"languages": ["java", "kotlin"],
			"fileTypes": [".java", ".kt", ".kts"],
			"rootMarkers": ["pom.xml", "build.gradle", "build.gradle.kts"],
			"launchDefaults": {
				"request": "launch",
				"projectRoot": "."
			},
			"attachDefaults": {
				"request": "attach",
				"host": "127.0.0.1"
			}
		}
	}
}
```

GDB example for an OpenOCD remote target:

```json
{
	"adapters": {
		"pico-openocd": {
			"command": "gdb",
			"args": ["-q", "-ex", "file zig-out/firmware/gc9a01-test.elf", "-i", "dap"],
			"attachDefaults": {
				"target": ":3334"
			}
		}
	}
}
```

- **Transport**
   - `stdio`: direct adapter `stdin`/`stdout` framing.
   - `socket`: Unix domain socket on Linux; adapter callback to a local TCP listener on macOS/other.
   - `tcp`: reserve a loopback port, substitute it for `${port}` in adapter args, wait for the adapter to listen, then connect. This is used by the resolved JavaScript/TypeScript adapter and is required for recursive `startDebugging` child sessions.
- **DAP agent-tool actions**
   - `launch` — spawn adapter, initialize session, maybe stop on entry; returns formatted session snapshot and `details.adapter`.
   - `attach` — connect to a live process or remote port; same output shape as `launch`.
   - `set_breakpoint` — source or function breakpoint add/update; returns the current breakpoint list for that target.
   - `remove_breakpoint` — source or function breakpoint removal; returns the remaining breakpoint list.
   - `set_instruction_breakpoint` / `remove_instruction_breakpoint` — require `supportsInstructionBreakpoints`; return current instruction breakpoint list.
   - `data_breakpoint_info` — require `supportsDataBreakpoints`; asks the adapter for a `dataId`, access types, and description for `name`.
   - `set_data_breakpoint` / `remove_data_breakpoint` — require `supportsDataBreakpoints`; return the cached data-breakpoint list.
   - `continue` / `step_over` / `step_in` / `step_out` — return text describing whether execution stopped, terminated, or kept running, plus `details.state` and `details.timedOut`.
   - `pause` — interrupts a running target and returns a stopped snapshot.
   - `evaluate` — adapter expression evaluation; defaults context to `repl`.
   - `stack_trace` — fetches frames for the resolved thread.
   - `threads` — fetches current threads.
   - `scopes` — frame scopes for an explicit `frame_id` or the current stopped frame.
   - `variables` — variables for `variable_ref` or `scope_id`.
   - `disassemble` — require `supportsDisassembleRequest`; disassembles around `memory_reference`, or around the current stopped instruction pointer when no memory reference is supplied.
   - `read_memory` — require `supportsReadMemoryRequest`; returns address, base64 data, unreadable-byte count.
   - `write_memory` — require `supportsWriteMemoryRequest`; writes base64 data and reports bytes written.
   - `modules` — require `supportsModulesRequest`; optional pagination via `start_module` / `module_count`.
   - `loaded_sources` — require `supportsLoadedSourcesRequest`; returns loaded source descriptors.
   - `custom_request` — sends any DAP request name with arbitrary arguments.
   - `output` — dumps cached DAP output events plus stdout drained from `runInTerminal` debuggees.
   - `terminate` — disconnects and disposes the active session; returns `No debug session to terminate.` when none exists.
   - `sessions` — lists all cached session summaries.
- **Interactive selector routes (UI-only)**
   - `logs` — loads today’s log tail and optional older daily log files into `DebugLogViewerComponent`; supports copy, range selection, pid filtering, load-older.
   - `raw-sse` — live view over the session’s `RawSseDebugBuffer`; supports tail-follow, scrolling, copy-all.
   - `remote-debugger` — starts or reuses the process-wide JavaScriptCore WebKit inspector on `127.0.0.1` and an automatically reserved port; it is experimental, cannot be stopped/rebound, and requires a compatible Safari/WebKit inspector client.
   - `performance` — CPU profile + 30-second work profile + report bundle.
   - `memory` — numeric memory statistics (`memory.json`) + report bundle.
   - `dump` — report bundle without profiler artifacts.
   - `work` — standalone work-profile flamegraph export/open.
   - `system` — formatted OS/arch/CPU/memory/version/cwd/shell/terminal dump.
   - `terminal` — formatted terminal subprotocol/geometry/scrollback state dump.
   - `protocols` — terminal protocol test: desktop-notification side effect plus a probe panel sampling special protocols.
   - `open-artifacts` / `transcript` / `clear-cache` — artifact directory open, transcript export, removal of saved tool outputs from sessions unused for 30 days.

## Side Effects

- Filesystem
   - Resolves program/file/cwd paths against the session cwd.
   - Report creation writes `.tar.gz` bundles and reads the viewed session's JSONL, its recursive artifact subtree (including nested subagent transcripts/artifacts), and same-day logs. Unrelated sibling sessions are not included; their log records are left out of `session-logs.txt` but still appear in the per-file tails of `logs.txt`.
   - Every bundle (`/debug` reports and `omp debug report`/`memory`) adds `agents.md`, one section per registered agent of the process (status, model, activity, session file, latest provider request), and `raw-sse/<agent>.txt` with each agent's raw SSE capture. Each live transcript is flushed first; a session that does not answer within 5 seconds (a hung worker) is listed as unreadable instead of holding up the report.
   - Memory reports include only numeric process/heap counters, not heap snapshots or runtime-derived type names. Session data, artifacts, logs, settings, raw SSE diagnostics, and environment values may still contain private data; review the archive before sharing. Environment redaction matches variable names, not arbitrary secrets in values.
   - Older memory reports containing `heap.heapsnapshot` must be treated as credential-bearing files. Do not share them; if one was already shared, revoke or rotate exposed provider and MCP credentials, including OAuth refresh tokens, and remove shared copies.
   - Work-profile export writes `/tmp/work-profile-<timestamp>.svg`.
   - Log source reads daily log files from the logs dir.
   - Artifact-cache cleanup removes saved tool outputs (and their staging files and replacement backups) from sessions unused for 30 days. It then removes only the folders it leaves empty. Transcripts and other session files stay.
   - Each session owns its `rawSseDebugBuffer`; main reads a worker-homed session's capture through its mirror.
- Network
   - Socket/TCP-mode adapters bind or connect local sockets; remote attach may connect through the adapter to a remote debug port.
   - The UI-only `remote-debugger` route opens a process-wide JavaScriptCore inspector on a randomly reserved `127.0.0.1` TCP port. It probes the socket for readiness and has no stop operation.
- Subprocesses / native bindings
   - Spawns debugger adapters (`gdb`, `lldb-dap`, `python -m debugpy.adapter`, `dlv`, and others from `defaults.json`) detached.
   - Reverse DAP `runInTerminal` requests spawn the debuggee detached via `ptree.spawn()`; its stdout is consumed in a background drain for its lifetime.
   - `getWorkProfile(30)` comes from `@oh-my-pi/pi-natives`.
   - CPU profiling uses `node:inspector/promises`; memory statistics use `process.memoryUsage()` and numeric counters from `bun:jsc`'s `heapStats()` after GC; raw/log viewers sanitize text via `sanitizeText()` from `@oh-my-pi/pi-utils`.
   - `openPath()` launches the OS default file/browser handler for artifact dirs and SVGs.
   - Log/raw-SSE viewers can call `copyToClipboard()`.
- Session state (transcript, memory, jobs, checkpoints, registries)
   - `DapSessionManager` keeps session summaries, breakpoints, threads, stack frames, stop location, output capture, capabilities, and last-used timestamps in memory.
   - Active-session id is global to the singleton `dapSessionManager`.
   - On an Anthropic refusal, share `refusal-<request id>.txt` in the session's artifacts directory. With Settings → Providers → Privacy → Save Refused Requests enabled before the request, it lists each observed event for that response, including arrival time and gap, block index, delta type and size, tool-use notifications, and provider-reported usage and stop details. The timeline survives eviction from the live SSE viewer and does not include prompts, delta text, signatures or tool arguments. Without a capture it says so; it never substitutes frames from another request.
   - `refusal-<request id>.private.sse.log`, when present, contains only tagged payloads still in `RawSseDebugBuffer` for that response. It can be incomplete or truncated and can contain sensitive content. Review it separately; it is not the support attachment.
   - `remote-debugger.ts` caches the live inspector endpoint and coalesces concurrent starts; the underlying Bun inspector is one-way for the process.
   - Each call waits for every earlier call of its batch, so the debug calls of one message run in order.
- User-visible prompts / interactive UI
   - The debug selector asks for confirmation before removing saved tool outputs from sessions unused for 30 days. Transcripts and other session files stay.
   - Performance profiling temporarily hijacks editor Enter/Escape handlers until profiling stops.
   - Log/raw-SSE viewers replace the editor pane with custom components.
- Background work / cancellation
   - Every DAP request accepts an `AbortSignal`; timeouts and caller cancellation abort the active request, not the whole session lifetime.
   - `DapSessionManager` runs a background cleanup loop every 30 seconds.
   - Raw SSE viewers subscribe to buffer updates until closed.

## Limits & Caps

- Tool timeout clamp: `default=30`, `min=5`, `max=300` in `packages/coding-agent/src/tools/tool-timeouts.ts`.
- Per-request DAP default timeout: `DEFAULT_REQUEST_TIMEOUT_MS = 30_000` in `packages/coding-agent/src/dap/client.ts`.
- Single active session: enforced by `#ensureLaunchSlot()` in `packages/coding-agent/src/dap/session.ts`.
- Idle session cleanup: `IDLE_TIMEOUT_MS = 10 * 60 * 1000`, checked every `CLEANUP_INTERVAL_MS = 30 * 1000`.
- Adapter liveness heartbeat: `HEARTBEAT_INTERVAL_MS = 5 * 1000`.
- Output capture cap: `MAX_OUTPUT_BYTES = 128 * 1024`; whole chunks are dropped from the front (then the front chunk is byte-sliced so exactly the cap remains) and `outputTruncated` is recorded.
- Initial stop capture timeout after launch/attach: `STOP_CAPTURE_TIMEOUT_MS = 5_000`.
- Socket-mode adapter readiness timeout: `10_000` ms in `waitForCondition()` and TCP connect timeout logic in `packages/coding-agent/src/dap/client.ts`.
- Raw SSE buffer caps in `packages/coding-agent/src/debug/raw-sse-buffer.ts`:
   - `MAX_RAW_SSE_EVENTS = 1_000`
   - `MAX_RAW_SSE_CHARS = 512_000`
   - `MAX_RAW_SSE_EVENT_CHARS = 64_000` per event; over-budget events first compact long `tools` schemas/descriptions to 200-character previews (name/type retained), then, if still oversized, use head+tail trimming with `: omp-debug-elided chars=...`. Trimmed events end with `: omp-debug-truncated originalChars=...`.
- Log viewer window in `packages/coding-agent/src/ui/apps/log-viewer/entries.ts`:
   - `LOG_CHUNK = 50` (initial window and each older-chunk load)
- Report/log ingestion caps in `packages/coding-agent/src/debug/report-bundle.ts`:
   - `MAX_LOG_LINES = 5000` for interactive log reading
   - `MAX_LOG_BYTES = 2 * 1024 * 1024` tail-read ceiling
   - report bundles include up to `1000` tail lines from each same-day PID-qualified/rotated log file, ordered by mtime with filename separators
   - `session-logs.txt` holds the last `MAX_LOG_LINES` same-day records whose `sessionId` is the bundled session's or one of its bundled subagent transcripts', read from whole files, not tails
   - artifact inclusion recursively follows only the current session's artifact subtree; there is no separate ten-subagent cap
- Interactive profiling windows in `packages/coding-agent/src/debug/index.ts`: both performance and work reports request `getWorkProfile(30)`.
- Saved tool outputs are eligible for removal after 30 days of session inactivity by default. The confirmation text names the same 30 days, and the clear keeps transcripts and other session files.

## Errors

- Parameter validation in `packages/coding-agent/src/tools/debug.ts` throws `ToolError` with explicit messages such as:
   - `program is required for launch`
   - `attach requires pid or port` when no explicit adapter is selected
   - `set_breakpoint requires file+line or function`
   - `variables requires variable_ref or scope_id`
   - `instruction_count is required for disassemble`
   - `disassemble requires memory_reference unless the current stop location has an instruction pointer reference`
   - `memory_reference is required for read_memory`
   - `count is required for read_memory`
   - `data is required for write_memory`
   - `launch program resolves to a directory: <path>...` when the selected adapter does not set `acceptsDirectoryProgram`
   - `command is required for custom_request`
- Adapter selection failure throws `No debugger adapter available. Installed adapters: ...`.
- Capability-gated actions throw from `requireCapability(...)`, e.g. `Current adapter does not support memory reads`.
- No-session and state errors come from `DapSessionManager`, e.g. `No active debug session. Launch or attach first.`, `No active stack frame. Run stack_trace first or supply frame_id.`, `Debugger reported no threads.`
- Launching a second live session throws `Debug session <id> is still active. Terminate it before launching another.`
- DAP transport/request failures surface as thrown errors from `DapClient`:
   - `DAP request <command> timed out after <ms>ms`
   - `DAP event <event> timed out after <ms>ms`
   - `DAP adapter <name> is not running`
   - `DAP adapter exited (code N): <stderr>` or `DAP adapter exited unexpectedly (code N)`
   - adapter response `message` when a DAP request fails
- `continue` / `step_*` are intentionally non-fatal when the target stays running past the timeout: they return `details.timedOut = true` and `state: "running"` instead of throwing.
- `terminate` suppresses adapter errors while sending `terminate`/`disconnect`; it still disposes the client and returns the last summary when possible.
- Interactive selector handlers report UI errors instead of throwing:
   - profiler start/stop, report bundling, log reading, system-info collection, cache clearing, artifact opening, and remote-inspector startup use `ctx.showError(...)` / `ctx.showWarning(...)`
   - empty logs and empty artifact caches are warnings/status messages, not failures
   - copy failures in log/raw-SSE viewers become status/error text in the UI
- Report-bundle helpers are intentionally best-effort for many file reads: missing session files, missing artifact dirs, unreadable artifact files, missing log dirs, inaccessible cache dirs, and missing subagent files are skipped silently.
- `collectSystemInfo()` is best-effort for CPU probing; failure there falls back to `Unknown CPU`.
- Remote-inspector startup refuses a port already in use and fails if the selected loopback socket does not become reachable within its probe deadline. The UI reports this as `Failed to start remote debugger: ...`.

## Notes

- `packages/coding-agent/src/prompts/tools/debug.md` tells the model only one active root session is supported. Adapter-requested child sessions belong to that root tree.
- The default JavaScript/TypeScript adapter runs vscode-js-debug's `dapDebugServer.js` over TCP. Install it one of these ways; the first and last are auto-discovered by `resolveJsDebugServerPath()` in `packages/coding-agent/src/dap/config.ts`. (Don't try `npm i -g js-debug-adapter` — it 404s; `js-debug-adapter` is the omp adapter id, not an npm package.)
   - Release tarball, extracted so `dapDebugServer.js` lands at `~/.local/opt/js-debug/src/dapDebugServer.js`:
      ```sh
      curl -sL -o js-debug-dap.tar.gz \
        https://github.com/microsoft/vscode-js-debug/releases/download/v1.117.0/js-debug-dap-v1.117.0.tar.gz
      mkdir -p ~/.local/opt && tar -xzf js-debug-dap.tar.gz -C ~/.local/opt
      ```
      Replace `v1.117.0` with the latest tag from the [releases page](https://github.com/microsoft/vscode-js-debug/releases).
   - Any other location via `JS_DEBUG_DAP_SERVER=<path-to-dapDebugServer.js>`.
   - Neovim users with Mason: `:MasonInstall js-debug-adapter` → discovered at `~/.local/share/nvim/mason/packages/js-debug-adapter/js-debug/src/dapDebugServer.js`.
- The adapter runs under `node` if on `PATH`, otherwise under the omp host (Bun); `resolveDefaultJsDebugAdapter()` falls back to `process.execPath`, so a Bun-only setup is supported.
- `configurationDone` is sent automatically during root and child launch/attach handshakes and lazily before later requests if the initial handshake did not complete.
- `startDebugging` reverse requests create recursive child sessions on the same TCP server; a stopped child becomes the target for thread-level actions.
- `output` exposes the active session's merged DAP `output` events and `runInTerminal` stdout. DAP stdout/stderr/console categories are not separated; the terminal-spawn path does not add its separately drained stderr to this cache.
- Session summaries expose `needsConfigurationDone`, `parentSessionId`, and `childSessionIds`.
- Source breakpoint file paths are normalized with `path.resolve()` before caching and synchronizing across the tree.
- `evaluate` defaults to `repl`, so the tool can forward raw debugger commands when the adapter supports them.
- `disassemble` resolves its target from `memory_reference` first, then the current stopped session's `instructionPointerReference`; it throws if neither is present.
- `RawSseDebugBuffer.recordEvent()` increments `totalEvents` before bounded retention. A snapshot can therefore show fewer retained records than total observed events.
- Raw SSE buffer listener failures are swallowed so viewer bugs do not break capture.
- `createDebugLogSource()` starts with the current process's log and orders other PID-qualified/rotated logs by day newest-first; `loadOlderLogs()` reverses each requested slice before concatenation.
- `clearArtifactCache()` removes only saved tool outputs, their staging files, and their replacement backups from sessions unused for 30 days. It checks the session folder, each nested spill root (`<x>/` beside a regular `<x>.jsonl` transcript in a spill root), and each spill root's `local/` child. It compares names exactly. A folder named `local`, in any case, is never a spill root, so a clone or subagent with that name keeps its outputs, and the session's `local://` root loses only its `<N>.log` spills. It keeps all other files, including transcripts, subagent transcripts, drafts, and `/btw` conversations. It removes only folders that the clear leaves empty. Session age uses the newest modification time of the session folder, its transcript, and each regular transcript directly in a spill root of the session (so a resumed subagent or clone keeps the whole session fresh), not the age of individual outputs. A child folder is a nested spill root only beside a transcript that subagent discovery (`listSubSessionFiles()`) reads, so an advisor transcript (`__advisor.jsonl`, `__advisor.<slug>.jsonl`) or a transcript whose name holds `.bak` does not make its sibling folder a spill root. The clear and the stats (`getArtifactCacheStats()`) read only the folders of sessions in the sessions folder, read no transcript header and nothing outside the sessions folder; on Windows, when `<session>/local` reaches 180 characters, `resolveLocalRoot()` puts the `local://` root at `%TEMP%/omp-local/<session id>`, and the saved tool outputs there stay.
- `addDirectoryToArchive()` reads artifact files as text with `Bun.file(...).text()`. Binary artifact contents are not preserved byte-for-byte in the report bundle.
- The tool renderer truncates displayed output for the TUI preview, but the underlying text result still contains the full returned string.
- The UI-only JavaScriptCore remote debugger is idempotent after startup and cannot be stopped because `bun:jsc` returns no handle. It binds only to `127.0.0.1`; a loopback readiness probe determines success because Bun may throw a spurious bind error on macOS even when the socket came up.
