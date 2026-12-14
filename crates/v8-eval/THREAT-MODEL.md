# Threat model: crates/v8-eval
<!-- threat-model-format: 1 -->

`crates/v8-eval` builds the standalone `omp-v8-eval` Rust binary (`crates/v8-eval/Cargo.toml`, `crates/v8-eval/BUILD.bazel`) embedding a persistent V8 isolate inside an OS-confined subprocess worker. The `omp` host (`packages/coding-agent/src/eval/v8/context-manager.ts`) spawns it with `env: {}`, `cwd: os.tmpdir()`, and `--max-heap-mb`, exchanging newline-delimited JSON frames over stdio. Shipped code is `crates/v8-eval/src/**/*.rs` (excluding `#[cfg(test)]` `crates/v8-eval/src/tests.rs`) plus `crates/v8-eval/src/*.js` (`prelude.js`, `prelude_web.js`, `prelude_streams.js`, `node_builtins.js`, compiled via `include_str!`).

## Principals

- **Host orchestrator (`omp`)**: Spawns `omp-v8-eval`, supplies CLI flags, `Run`/`Cancel`/`Close` frames, extension `preludes`, module bundles, and `ToolReply` payloads, and mediates host capabilities. Trusted to run with the local user's OS privileges and enforce tool/URL/module authorization and cell timeouts (assumed).
- **Guest JavaScript code**: Executes inside the persistent V8 isolate across cells (`RunRequest.code` and imported modules). Treated as untrusted because code may be LLM-generated, prompt-injected, or loaded from untrusted workspace files (assumed).
- **Windows AppContainer broker**: First-stage `omp-v8-eval` process on Windows (`crates/v8-eval/src/sandbox/windows.rs:run_broker`) running under the host user token before launching the confined `--sandboxed-worker` child.
- **Host OS kernel**: Trusted to enforce Seatbelt, Landlock/seccomp-bpf, POSIX rlimits, and Windows AppContainer/JobObject/mitigation policies once installed (assumed).
- **Local single-user environment**: `omp-v8-eval` runs as a local subprocess with no direct network listeners, and external local processes do not write directly to its stdio pipes (assumed).

## Assets

- **Host filesystem, network, processes, and credentials**: Resources accessible to the `omp` user account that the worker must not reach directly outside host-mediated bridge calls.
- **Host process stability and IPC integrity**: Bounded memory, bounded stdio framing, and non-blocking host communication free from framing corruption or parser DoS.
- **Worker memory and execution availability**: Isolate heap, off-heap `ArrayBuffer` backing stores, Rust native allocations, and clean cancellation/retirement on OOM or abort.
- **Bridge and module resolution integrity**: Accurate attribution of `LoadModule` referrers, active-run-scoped bridge dispatch, and isolation from disallowed host primitives (inherited FDs, unbounded committed pages or off-heap backing stores).
- **Windows worker executable DACL**: NTFS ACL inspected/updated by the Windows broker (`crates/v8-eval/src/sandbox/windows/acl.rs`) to grant read/execute to the AppContainer SID.

## Surfaces

### 1. CLI & Stdio IPC Protocol
- `paths`: `crates/v8-eval/src/main.rs`, `crates/v8-eval/src/protocol.rs`
- **Principals**: Host orchestrator (CLI args, stdin frames), guest JS (indirectly shapes outbound frames).
- **Controlled inputs**: `--max-heap-mb`, Windows `--sandboxed-worker`, `V8Inbound` JSON lines (`Run`, `ToolReply`, `Cancel`, `Close`), outbound `V8Outbound` payloads.
- **Controls**: Strict CLI argument allowlist and heap clamping (`main.rs:parse_cli_args`, `runtime.rs:MIN_HEAP_MB..=MAX_HEAP_MB`); 16 MiB inbound line cap (`protocol.rs:read_inbound_frame`, `MAX_INBOUND_LINE_BYTES`); 16 MiB outbound frame cap via `BoundedWriter` with fallback error result (`protocol.rs:write_outbound_frame`, `outbound_frame_within_limit`); bounded channel (`sync_channel(128)`) and async cancel/EOF hook (`main.rs:spawn_stdin_reader`).
- **Sinks**: `serde_json` parsing (`protocol.rs:RawInboundFrame`), V8 execution dispatch, stdout JSONL output, Windows broker launch.

### 2. OS Process Confinement (Sandbox)
- `paths`: `crates/v8-eval/src/sandbox.rs`, `crates/v8-eval/src/sandbox/**/*.rs`
- **Principals**: Guest JS or compromised V8 native code; Windows broker configuring worker confinement.
- **Controlled inputs**: Inherited FDs/handles, OS syscalls, executable path (`env::current_exe()`), `--max-heap-mb` (Windows Job memory cap).
- **Controls**: Fail-closed confinement before emitting `Ready` (`main.rs:main`, `sandbox.rs:close_inherited_fds`, `apply_pre_init_sandbox`, `apply_os_sandbox`); non-stdio FD closing (`sandbox/unix.rs:close_inherited_fds`); POSIX `RLIMIT_CORE=0`, `RLIMIT_FSIZE=0`, `RLIMIT_NOFILE=32` (`sandbox/unix.rs:apply_rlimits`); Linux `PR_SET_NO_NEW_PRIVS` + Landlock ABI v6 pre-init (`sandbox/linux.rs:apply_pre_init_sandbox`) and `TSYNC` seccomp-bpf syscall allowlist with `clone` `CLONE_THREAD`/no-`CLONE_NEW*` rule and `clone3 -> ENOSYS` (`sandbox/linux.rs:apply_linux_seccomp`); macOS deny-default Seatbelt profile (`sandbox/macos.rs:apply_os_sandbox`, `PROFILE`); Windows zero-capability AppContainer + `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` + empty env + `System32` cwd + `JobObject` (`ActiveProcessLimit=1`, `ProcessMemoryLimit`, `KILL_ON_JOB_CLOSE`, UI limits) + worker token/job verification + process mitigations (`sandbox/windows.rs:run_broker`, `create_sandbox_job`, `verify_worker_confinement`, `apply_worker_mitigations`; `sandbox/windows/acl.rs:ensure_exe_readable_by_appcontainer`).
- **Sinks**: OS syscalls, Mach/Win32 kernel APIs, filesystem, network, process creation, executable NTFS DACL.

### 3. V8 Isolate Runtime & Bounded Memory Allocator
- `paths`: `crates/v8-eval/src/runtime.rs`, `crates/v8-eval/src/allocator.rs`, `crates/v8-eval/src/state.rs`
- **Principals**: Guest JS, host orchestrator (`Run`/`Cancel`/`Close`).
- **Controlled inputs**: Cell JS source, `filename`, `preludes`, JS heap, Wasm/page-backed and `ArrayBuffer`/`TypedArray` allocations, concurrent promises, `Cancel`/`Close` signals.
- **Controls**: Clamped V8 heap limits (`runtime.rs:V8SandboxRuntime::new`), near-heap-limit termination and isolate retirement (`runtime.rs:on_near_heap_limit`, `run_cell`, `state.rs:RunControl::record_near_heap_limit`); committed-page gating across V8, Wasm, and resizable buffers via `PageAllocator` hooks (`runtime.rs:SandboxPlatform`, `PageBudgetTracker`, `PAGE_BUDGET`); `allow_atomics_wait(false)` and single-threaded GC/no-concurrent-recompilation flags (`runtime.rs:init_v8_platform`); atomic isolate-wide `ArrayBufferBudget` via `RustAllocatorVtable` (`allocator.rs:ArrayBufferBudget`, `alloc_backing_store`, `bounded_allocator`); lock-synchronized `Cancel` matching only `active_run_id` (`state.rs:RunControl::handle_async_inbound`); max 64 concurrent bridge calls and pre-emit 16 MiB frame check (`state.rs:BridgeState::dispatch_bridge`, `MAX_PENDING_BRIDGE_CALLS`); orphaned resolver rejection (`runtime.rs:finish_active_run`).
- **Sinks**: V8 JIT/GC, `PageAllocator` committed-page tracking, Rust global allocator FFI (`alloc`/`alloc_zeroed`/`dealloc`), isolate termination state.

### 4. JS Prelude, Web/Node Builtins, Native Host Bridge & Conversion Helpers
- `paths`: `crates/v8-eval/src/bridge.rs`, `crates/v8-eval/src/bridge_web.rs`, `crates/v8-eval/src/crypto.rs`, `crates/v8-eval/src/web_api.rs`, `crates/v8-eval/src/virtual_modules.rs`, `crates/v8-eval/src/prelude.js`, `crates/v8-eval/src/prelude_web.js`, `crates/v8-eval/src/prelude_streams.js`, `crates/v8-eval/src/node_builtins.js`, `crates/v8-eval/src/v8_util.rs`
- **Principals**: Guest JS calling globals/callbacks/virtual builtins; host supplying `preludes` JSON and `ToolReply` payloads.
- **Controlled inputs**: Arguments to `tool.*`, `sh()`, `read()`, `write()`, `log()`, `phase()`, `YAML.parse`/`stringify`, Web/Crypto/Streams/Node APIs (`TextEncoder`/`TextDecoder`, `btoa`/`atob`, `URL`, `crypto.subtle`, `ReadableStream`, `node:*` virtual modules), `__omp_*`; host `preludes` source.
- **Controls**: Private bootstrap bridge object not exposed on `globalThis` (`bridge.rs:install_prelude`); non-configurable/non-writable `__omp_prelude__`/`__omp_log__`/`__omp_call_tool__` (`prelude.js:defineInternal`); `sh` template single-quote escaping (`prelude.js:shellQuote`, `templateCommand`); argument and output bounds across `bridge.rs`, `bridge_web.rs`, `crypto.rs`, `web_api.rs`, and `virtual_modules.rs` — including `cb_call_tool` (256 B name, 15 MiB JSON), `cb_url_read` (64 KiB path, safe integer offset/limit), `cb_url_write` (15 MiB combined path+data), `cb_status` (64 B op, 64 KiB text), `cb_utf8_encode` (`ab_remaining()` check), `cb_yaml_parse`/`cb_yaml_stringify` (8 MiB input), and bounded Web/crypto/compression helpers (`v8_util.rs:parse_json_object_arg`, `read_bounded_v8_string`); bounded error formatting (`v8_util.rs:format_js_value_error`).
- **Sinks**: `V8Outbound::BridgeCall`/`Status` frames, `(0, eval)` in `prelude.js:syncPreludes`, `serde_saphyr` YAML parser/serializer, Web/Crypto/compression native helpers, V8 JSON/UTF-8 allocation.

### 5. Host-Mediated ES Module Loader
- `paths`: `crates/v8-eval/src/modules.rs`
- **Principals**: Guest JS (`import()`), host orchestrator (`ModuleBundlePayload`).
- **Controlled inputs**: Dynamic `import()` specifier, V8 `resource_name` (including guest `//# sourceURL=`), host module bundle keys and source.
- **Controls**: 64 KiB specifier/referrer limit (`modules.rs:host_import_module_dynamically`, `MAX_IMPORT_SPECIFIER_BYTES`); trusted-referrer filter forwarding only cached module keys or the active cell's host-supplied `filename` (`modules.rs:host_import_module_dynamically`, `state.rs:BridgeState::is_trusted_referrer`); closed-bundle linking strictly from `module_cache` (`modules.rs:resolve_module_callback`); failure-path cache eviction (`modules.rs:evict_modules`).
- **Sinks**: `BridgeOp::LoadModule`, V8 ESM compilation/instantiation/evaluation, `BridgeState.module_cache`.

### 6. Guest Output & Display Formatting
- `paths`: `crates/v8-eval/src/format.rs`, `crates/v8-eval/src/format/*.rs`
- **Principals**: Guest JS (`console.*`, `print`, trailing expression value).
- **Controlled inputs**: Arbitrary JS object graphs (cycles, DAGs, throwing getters, sparse arrays, large strings, typed arrays, image-like objects).
- **Controls**: Per-call `InspectBudget` (`MAX_INSPECT_NODES=10_000`, `MAX_INSPECT_CHARS=256 KiB`) checking cancellation/OOM (`format.rs:InspectBudget::take_node`); cycle tracking (`seen`) and depth/item limits (`format/inspect.rs:MAX_INSPECT_DEPTH=6`, `MAX_INSPECT_ITEMS=100`); `TryCatch`-wrapped property access (`v8_util.rs:safe_get`, `try_v8`); 1 MiB text chunking (`format.rs:emit_text_chunked`); image caps (`MAX_CONSOLE_IMAGES=8`, `MAX_IMAGE_BYTES=8 MiB`, `MAX_CONSOLE_IMAGE_BYTES=16 MiB` in `format.rs`, `format/display.rs:try_extract_image`); JSON view caps (`MAX_JSON_VIEW_BYTES=256 KiB`, `JSON_TEXT_VIEW_MAX_CHARS=32 KiB`); table bounds (`format/table.rs:MAX_TABLE_ROWS=500`, `MAX_TABLE_COLS=64`, `MAX_TABLE_CELL_CHARS=1024`, `MAX_TABLE_TOTAL_BYTES=512 KiB`).
- **Sinks**: `V8Outbound::Text`, `Image`, `Table`, `JsonView` frames; Rust string/buffer allocations.

## Invariants

1. **Fail-closed OS confinement before guest execution**: `crates/v8-eval/src/main.rs:main` invokes `sandbox::close_inherited_fds`, `sandbox::apply_pre_init_sandbox`, and `sandbox::apply_os_sandbox` and exits with `ExitCode::FAILURE` on error before emitting `V8Outbound::Ready` or running any `V8Inbound::Run` cell; unsupported platforms (`crates/v8-eval/src/sandbox.rs:apply_os_sandbox`) and unsupported Linux architectures (`crates/v8-eval/src/sandbox/linux.rs:apply_linux_seccomp`) return errors.
2. **Windows worker refuses unsandboxed startup**: `crates/v8-eval/src/sandbox/windows.rs:verify_worker_confinement` enforces `TokenIsAppContainer != 0` and `IsProcessInJob != 0` both pre-init and post-init before `Ready` is emitted.
3. **Committed-page and off-heap backing-store gating**: `crates/v8-eval/src/runtime.rs:SandboxPlatform` and `PageBudgetTracker` (`PAGE_BUDGET`) gate committed-page allocations and permission transitions through V8's `PageAllocator` hooks (bounding V8 heap, Wasm memory, and resizable/growable backing stores), while `crates/v8-eval/src/allocator.rs:ArrayBufferBudget` caps off-heap `ArrayBuffer`/`TypedArray` allocations.
4. **Bounded isolate heap and off-heap ArrayBuffer backing stores**: `crates/v8-eval/src/runtime.rs:V8SandboxRuntime::new` clamps `--max-heap-mb` to `16..=2048` MiB and installs `crates/v8-eval/src/allocator.rs:bounded_allocator` enforcing `ArrayBufferBudget`; `on_near_heap_limit` and `run_cell` terminate and retire (`should_close = true`) the isolate when the heap limit trips.
5. **Bounded single-frame stdio protocol and bridge concurrency**: `crates/v8-eval/src/protocol.rs:read_inbound_frame` caps inbound lines at `MAX_INBOUND_LINE_BYTES` (16 MiB), `write_outbound_frame` caps outbound frames at `MAX_OUTBOUND_FRAME_BYTES` (16 MiB), and `crates/v8-eval/src/state.rs:BridgeState::dispatch_bridge` caps concurrent pending bridge calls at `MAX_PENDING_BRIDGE_CALLS` (64) and validates serialized frame size before emitting.
6. **Spoof-resistant module referrer forwarding**: `crates/v8-eval/src/modules.rs:host_import_module_dynamically` clears `referrer` unless `crates/v8-eval/src/state.rs:BridgeState::is_trusted_referrer` confirms it matches a cached module key or the active cell's host-supplied `filename`.
7. **Run-scoped cancellation and orphan cleanup**: `crates/v8-eval/src/state.rs:RunControl::handle_async_inbound` holds the `active_run_id` mutex so `Cancel` only terminates a matching active run, and `crates/v8-eval/src/runtime.rs:finish_active_run` rejects orphaned bridge resolvers before the next cell runs.

## Wanted

- OS sandbox escapes from guest JS or compromised V8 native code (macOS Seatbelt, Linux Landlock/seccomp-bpf, Windows AppContainer/JobObject/ACL bypasses, inherited FD/handle leaks) (assumed).
- Memory safety bugs or UB in Rust `unsafe` FFI code (`allocator.rs`, `runtime.rs`, `modules.rs`, `sandbox/*.rs`) reachable from guest JS or IPC frames (assumed).
- Prelude/bridge boundary bypasses in `prelude*.js`, `node_builtins.js`, `bridge.rs`, `bridge_web.rs`, `crypto.rs`, `web_api.rs`, or `virtual_modules.rs` (prototype tampering affecting `syncPreludes`, `sh()` quoting, or unauthorized bridge invocation) (assumed).
- Resource exhaustion or OOM crashes bypassing `ArrayBufferBudget`, V8 heap ceilings, YAML parsing bounds, or formatting budgets (assumed).
- Module referrer spoofing or cache-poisoning flaws in `modules.rs` (assumed).

## Not wanted

## Validation

- In-process Rust tests: `cargo test -p omp-v8-eval` or Bazel `//crates/v8-eval:omp_v8_eval_test` (`crates/v8-eval/src/tests.rs` tests isolate state persistence, host-global absence, `import()` roundtrip/eviction, heap, `PageAllocator`, and `ArrayBuffer` caps, cancellation, bounded table/DAG inspection, and oversized bridge rejection; does not test OS sandbox enforcement or the Windows AppContainer broker).
- Host end-to-end smoke check: `smokeTestV8EvalProcess()` in `packages/coding-agent/src/eval/v8/context-manager.ts` (exercised by `omp --smoke-test`, verifying worker spawn, `Ready` handshake, and absence of host globals).
