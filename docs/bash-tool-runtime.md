# Bash tool runtime

This document describes the **`bash` tool** runtime path used by agent tool calls, from command normalization to execution, truncation/artifacts, and rendering.

It also calls out where behavior diverges in interactive TUI, print mode, RPC mode, and user-initiated bang (`!`) shell execution.

## Scope and runtime surfaces

There are two different bash execution surfaces in coding-agent:

1. **Tool-call surface** (`toolName: "bash"`): used when the model calls the bash tool.
   - Entry point: `BashTool.execute()`.
   - Parameters include `command`, optional `timeout`, `pty` and `notify`. With `launch.enabled`, `name` and `ready` select supervised service execution. There is no model-facing `env` parameter.
2. **User bang-command surface** (`!cmd` from interactive input or RPC `bash` command): session-level helper path.
   - Entry point: `AgentSession.executeBash()`.

Both eventually use `executeBash()` in `src/exec/bash-executor.ts` for non-PTY execution, but only the tool-call path runs normalization/interception, optional managed background-job handling, and tool renderer logic.

Set `bash.enabled: false` in settings to remove the model-facing `bash` tool from the active tool registry. This does not disable user-initiated bang commands or RPC `bash` requests.

## End-to-end tool-call pipeline

## 1) Input handling and mode selection

`BashTool.execute()` currently handles input as follows:

- trims service names and normalizes empty readiness fields,
- extracts a leading single-line `cd <path> && ...` into the working directory, unless the path needs shell expansion,
- a nonblank `notify` subscribes to matching lines once backgrounded; it does not change execution mode,
- rejects a `notify` regex that does not compile, or a session that cannot take its notices, before running anything,
- passes `notify` with a service name to the launch broker, which reports the service's matching output,
- defaults finite-command `timeout` to 300 seconds; `0` explicitly disables the command deadline,
- a named service has no command timeout; readiness uses `ready.timeout`,
- ignores `ready` without a nonblank `name`, adding a notice.

There are no structured `head` or `tail` parameters. Command text is never rewritten for internal URLs. The embedded shell and its in-process coreutils resolve `scheme://` paths through an injected async filesystem (`InternalUrlFilesystem`) at the moment of each operation, so URLs built from variables, redirections, globs, and `cd` into a URL all work. File-backed schemes operate on their backing files, and `ln -s` from one to a host path stores the backing file's path; rendered resources are read-only. An external program has no view of that filesystem, so the program path, every argument (`skill://example-skill/tool.py`, `--index=skill://example-skill/data`), and the working directory it is spawned with are translated to the files they alias. Translation covers whole arguments and `--option=URL` values only; a bare scheme root (`local://`), a root followed by words (`skill:// external command`), and URLs embedded in other text stay literal, as do schemes the filesystem does not route (`https://`, `s3://`) and arguments naming a scheme that aliases no file (`omp://`, `history://`). A URL the provider rejects (an unknown skill, a path escaping its root) fails the command with the provider's error. External programs cannot start in a scheme that aliases no file, nor in a read-only one (`skill://`), since the child could write anywhere under its working directory; read-only is otherwise enforced only for builtins, so an external program handed a translated read-only path can still write it. `xargs`, `find -exec`/`-execdir`, and `ifne` run their commands through the shell's own dispatch in a subshell, so `… | xargs cat` reaches the in-process `cat` and its URL arguments. The finite-command routes also load configured direnv/devenv changes. SDK callers of the executor can supply an `env` overlay; the bash tool itself uses shell assignments for per-command variables.

### Approval policy

The bash tool has the `exec` approval tier. `bash.patterns` rules can explicitly `allow`, `deny`, or `prompt`. By default, allow rules must match the entire command and cannot approve shell-control syntax. The opt-in `bash.allowCompoundCommands: true` additionally recognizes only flat chains of two or more literal commands separated by unquoted `&&`. It resolves the ordered rules independently against each original raw segment, with the first matching rule winning for that segment.

For `allow` rules, leading `NAME=value` assignments are stripped only when `NAME` exactly matches an entry in `bash.allowedEnvVars` or the rule's `env` list; `deny` and `prompt` rules check tokenized segments both with and without leading assignments.

Restrictions are combined conservatively across the chain (and across tokenized segments of non-eligible compound commands): any explicit segment or whole-chain `deny` wins, otherwise any explicit `prompt` wins. A `deny` or `prompt` pattern matching the full chain but no individual segment remains a whole-chain restriction, while later broad restrictions do not override an earlier match for a segment. Operator `deny` rules from `Settings.grantAuthority()` also take precedence over project-layer `bash.patterns`. These restrictions resolve before the existing raw and canonical critical-command checks.

Whole-chain restrictions are scanned with deny precedence, even when a matching prompt appears earlier. The centralized positive shell classifier permits compound recognition only for known POSIX-quoting shells (`sh`, `bash`, `dash`, `ash`, `ksh`, and `zsh`, including `.exe` names). Cmd, PowerShell, fish, and unknown shells retain legacy approval behavior; merely accepting `-c` for execution does not establish compatible quoting.

After those checks, the chain receives an explicit `write`-tier allow only when every segment explicitly resolves to `allow`. If any segment is unmatched, bash retains its standalone `exec` tier with no explicit policy, so the generic approval resolver applies `tools.approval.bash` and then the active mode. Unmatched segments therefore inherit existing policy rather than always prompting.

Literal quoted arguments are accepted, but expansions, assignments, other control operators, redirections, globbing, newlines, malformed syntax, and shell-state-changing builtins (`cd`, `source`, `eval`, and similar) do not qualify. These inputs retain legacy approval behavior. Critical destructive and remote-fetch-and-execute checks still inspect the whole raw and canonical input and its segments, so an allowed prefix cannot conceal a critical later segment. Approval does not rewrite execution: the shell receives the original command, preserving native `&&` short-circuiting.

Pattern approval is not containment. Once approved, a process keeps the shell's ambient filesystem, network, and subprocess access. Interception and approval are also separate mechanisms: interception routes misuse toward dedicated tools; approval governs whether execution may proceed.

These rules govern the **`bash` tool only**. They do not constrain shells started through other tools — notably `eval`, which can spawn a shell via subprocess (`subprocess.run(["bash", "-c", ...])`, `Bun.$`, etc.). A `bash.patterns` `deny` rule therefore does nothing when the same command is issued through `eval`. To harden against destructive commands across both surfaces, pair `bash.patterns` with a `tools.approval.eval` policy (`prompt` or `deny`); see [Tool approval mode](./approval-mode.md).

## 2) Optional interception (blocked-command path)

If `bashInterceptor.enabled` is true (default `false`), `BashTool` loads `bashInterceptor.patterns` and runs `checkBashInterception()` against the command — checking both the original and the cwd-normalized form (after a leading `cd … &&` is extracted) when they differ. Rule syntax is unchanged: each rule checks the complete input first, then raw flat command fragments separated by unquoted/unescaped `&&`, `||`, `;`, `|`, `|&`, `&`, or newlines, then those fragments with leading `NAME=value` assignments removed. Fragments that receive piped stdin from `|` or `|&` are excluded from the fragment candidates, including across blank/comment continuation lines, because a stdin-consuming stage cannot be replaced by a path-based dedicated tool.

Interception behavior:

- command is blocked **only** when:
   - regex rule matches, and
   - the suggested tool is present in `ctx.toolNames`.
- invalid regex rules are silently skipped.
- on block, `BashTool` throws `ToolError` with message:
   - `Blocked: ...`
   - original command included.
- heredocs, parameter expansion, command substitutions, backticks, grouping, and malformed quoting do not produce extra fragments; they retain only the complete-input check. Interception is best-effort routing to dedicated tools, not a shell-security policy.

Default rule patterns (defined in code) target common misuses:

- file readers (`cat`, `head`, `tail`, ...)
- search tools (`grep`, `rg`, ...)
- file finders (`find`, `fd`, ...)
- in-place editors (`sed -i`, `perl -i`, `awk -i inplace`)
- shell redirection writes (`echo ... > file`, heredoc redirection)
- common services/watchers/debuggers (suggesting `bash` with `name`; shell background syntax alone is not a reason to redirect)

Named-service calls omit the rules whose suggested tool is `bash`, so service commands do not intercept themselves.

### Caveat

`InterceptionResult` includes `suggestedTool`, but `BashTool` currently surfaces only the message text (no structured suggested-tool field in `details`).

## 3) CWD validation and timeout resolution

A hoisted host `cd` target is resolved relative to session cwd and validated via filesystem `stat`. A recognized internal-URL target is normalized and validated through `InternalUrlFilesystem`; the embedded shell enters it, and a service's or pty command's shell process starts in the session cwd and enters it from there.

- missing path -> `ToolError("Working directory does not exist: ...")`
- non-directory -> `ToolError("Working directory is not a directory: ...")`

The default timeout is 300 seconds. `timeout: 0` disables the deadline unless a positive `tools.maxTimeout` is set, which then becomes the deadline. Other values are clamped to `[1, 3600]` seconds and by a positive `tools.maxTimeout` ceiling; a clamp notice and both requested/resolved values are recorded when a supplied `timeout` differs from the resolved one.

## 4) Artifact allocation

Local finite-command execution allocates an artifact path/id (best-effort) for truncated output storage; managed jobs allocate inside the job. Service logs use the broker.

- artifact allocation failure is non-fatal (execution continues without artifact spill file),
- artifact id/path are passed into execution path for full-output persistence on truncation.

## 5) PTY vs non-PTY execution selection

PTY eligibility is decided by `canUseInteractiveBashPty(pty, ctx)` (`src/tools/bash-pty-selection.ts`); the local PTY overlay runs only when all are true:

- tool input `pty === true`
- `PI_NO_PTY !== "1"`
- tool context has UI (`ctx.hasUI === true` and `ctx.ui` set)

If `pty` is requested but unavailable, the call falls back to non-PTY and appends a `pty requested but unavailable …` notice.

A pty command runs as a shell process (`src/exec/shell-process.ts`): the embedded engine with the tool profile in a process of its own, leading the overlay's pseudo-terminal, so its programs own that terminal (`/dev/tty`, terminal signals, resize). It starts from the session shell's exports, functions and aliases, and its `local://` (spills included), `skill://` and `attachment://` paths resolve to the session's host files; other schemes are missing there.

A non-PTY command always runs on the embedded engine, also under ACP: a client's `terminal` capability is ignored. An ACP client that advertises `_meta.terminal_output` gets each output chunk for a display-only terminal (`src/modes/acp/acp-display-terminals.ts`); others get text. PTYs do not publish shell-child IDs.

Print mode and non-UI RPC/tool contexts cannot use the local interactive overlay. Named services have their own broker-owned PTY and do not require a TUI.

## Managed service execution

A nonblank `name` routes to `startService()` before command timeout, terminal or output-sink selection.

- Names are 1–48 characters: an initial letter or digit, followed by letters, digits, dots, underscores, or hyphens. Names are project-broker scoped; starting an existing live name replaces that process.
- Services run as a shell process too (the embedded engine with the tool profile, started by the broker), with the configured shell prefix, from the session shell's exports, functions and aliases plus `PI_SESSION_ID`/`PI_SESSION_FILE`/`PI_TOOL_CALL_ID`. Their `local://` (spills included), `skill://` and `attachment://` paths resolve to the owning session's host files; other schemes are missing there.
- `pty` defaults to `true`; no command deadline is imposed.
- `ready` must include a log regex or TCP port (1–65535). When both are present, both must pass. TCP host defaults to `127.0.0.1`; readiness timeout defaults to 30 seconds and is clamped to 0.05–3600 seconds.
- Without a readiness condition, startup returns the running service. With one, startup waits for readiness, exit, or the readiness deadline. A readiness timeout is reported without stopping the process. A queued steering message ends the readiness wait early: the call returns `starting` and the service keeps starting.
- New services use session lifetime (persistent when `launch.persist` is on, which print, RPC and ACP modes always set), no automatic restart, and are not detached. Completion notifications are associated with their owning session.
- `read proc://<name>` inspects state and logs; `write proc://<name>` sends input (empty content sends Enter), `write proc://<name>/kill` stops it, and `/mode` accepts `persist`, `session`, or `detached`.

The result carries `details.service` (`name`, `state`, `ready`, `timedOut`, optional `pid`), not finite-command timeout/async metadata.

### The `o2ctl` shell command

The embedded `o2ctl` shell command serves only enabled namespaces: `services` only on an interactive host that can launch services, `mcp` when the session has an MCP manager. An unknown namespace prints usage naming the enabled ones and exits 2. The command exists only in the embedded shell, not in a PTY command or a service’s own shell.

#### `o2ctl services`

The interactive `services` namespace reaches the same project-scoped registry as `name`. When adoption succeeds for a published shell child, `services add` names the transfer and retires the bash ID. The service now owns cancellation; adoption itself is not a successful command exit. If the daemon refuses the adoption, the bash ID and its deadline stay in effect.

- `o2ctl services add <name> <pid|%job>` adopts an intentionally backgrounded process (`cmd &`, `nohup cmd &`) as service `<name>` without restarting it (`adoptService()`; the daemon's `open` with `adopt: <pid>`). A `%job` spec names a job of the calling shell that runs a program (the shell passes the program's pid with the request, as `jobs -x` would substitute it). The service is owned by the session and held like a started one (session lifetime, or persistent under `launch.persist`); it is never restarted. The daemon watches it by pid like a detached service, and when its stdout (else stderr) is a regular file (`nohup.out`, `> log`), that file is linked in as the service's output log, so `read proc://<name>` and the service output view show it. Fails when the name belongs to a live service, the pid is not a live process of the user, or it is already a service's process.
- `o2ctl services list` (or `ls`) lists the project's services; `status <name>` shows one service's current state.
- `o2ctl services logs <name> [--lines N]` writes a text tail to stdout, as the service's terminal shows it: a line the service redrew in place (a progress bar, a spinner) appears once, in its last state, without escape sequences. It defaults to 100 lines, accepts 1–1000, and works in a pipeline. Use `read proc://<name>` for state and logs together.
- `o2ctl services restart <name>` restarts a service from its saved launch command. An adopted service has no saved command and cannot be restarted.
- `o2ctl services stop <name>` stops the service and its process tree. For an adopted service, the daemon signals the tree rather than assuming the process leads a group.
- `o2ctl services detach <name>` removes an adopted service from the registry without signalling its process. It does not change the original shell's lifetime rules and is not the `detached` hold mode.

#### `o2ctl mcp`

The `mcp` namespace (`src/o2ctl/mcp.ts`) mounts MCP servers on the session's shared MCP manager for this process only; nothing is written to any `mcp.json`. See [Mounting servers at runtime](mcp-runtime-lifecycle.md#mounting-servers-at-runtime).

- `o2ctl mcp mount <name> [opts] -- <command> [args...]` mounts a stdio server; `--cwd <dir>` (relative to the shell's working directory, default that directory) and repeatable `--env KEY=VALUE` apply to it.
- `o2ctl mcp mount <name> [opts] --url <url> [--transport http|sse] [--header 'Key: Value']... [--token <t>]` mounts a remote server (HTTP by default; `https://` is prepended when the URL has no scheme). `--token` adds `Authorization: Bearer <t>`; headers stay pinned to the URL's origin.
- `o2ctl mcp mount <name> [opts] -` mounts the JSON server config object on stdin (the `mcpServers` entry shape); a relative `cwd` resolves against the shell's working directory.
- `o2ctl mcp mount <name>` with no transport connects a configured but inactive server (`enabled: false`, `/mcp disable`d, or replaced by a built-in) for this process, without changing config.
- Mount options: `--replace` swaps an existing mount of that name (never a configured server), `--timeout <seconds>` sets the request timeout, `--no-instructions` keeps the server's instructions out of the system prompt.
- The shell already expanded `$VARS`, so env values and headers are taken literally: no `!command` execution or env-name lookup.
- The mount waits for the connect and `tools/list`; a failure, or cancelling the bash call, leaves nothing mounted. Output: `mounted <name> (<transport>, <status>): <N> tools`. A 401/403 failure suggests `--token`/`--header` or `/mcp add`.
- `o2ctl mcp unmount <name>` disconnects and forgets a mounted server; configured servers are refused. `o2ctl mcp reconnect <name>` restarts any server like `/mcp reconnect`.
- `o2ctl mcp list` (or `ls`) prints one row per server: name, origin (`config` or `mounted`), transport, status, tool count, and the last error. `o2ctl mcp status <name>` adds the upstream runtime state, tool names, resource, template, and prompt counts, and whether the server sent instructions.
- Mounted tools need the same approval as any MCP tool. A subagent sees the mounts of its parent's manager and may mount its own into the same set.

## Non-interactive execution engine (`executeBash`)

## Shell session reuse model

`executeBash()` caches native `Shell` instances in a process-global map keyed by:

- shell path,
- configured command prefix,
- snapshot path,
- serialized shell env,
- optional agent session key,
- minimizer configuration.

Session-level bang-command executions pass the session ID captured when execution starts, preserving result ownership across a branch or session transition.

Tool calls use the initiating session’s persistent shell even when a command outlasts its foreground window. Variables, functions and shell options carry across calls. A session key isolates shell state; without one, reuse falls back to shell config/snapshot/env.
Concurrent commands on one session run on separate shells. A busy session gives the next command a fork of its state before the running command. `jobs` in the fork leaves out the session's background jobs until they end, then shows them with their exit status, marked `(from another session)`. Only the session's own shell can `wait` for one still running; in the fork, `wait` says that it runs in another session, and `kill` signals just the program it runs (a pipeline's last one). At completion, changes to variables, functions, aliases, options and traps carry back; if both calls set one name, the last finisher wins. Jobs stay in the shell that created them, so later calls' `wait`, `jobs` and `%N` miss a surviving fork job, and the result that left it running says so. It is still waitable and cancellable through its own `proc://` ID.

`exit`, errexit (`set -e`), and a stray top-level `return`/`break` end the command, not the native session; `exit` and errexit mark the tool result with `[ended by exit/errexit]`, which names how the call ended without claiming what was left, so the model can tell the abort from a plain exit status. A timeout, cancellation, or failed run quarantines the session and the next call starts a fresh one.

A call keeps the session ID it started with, even if the session changes before its shell starts. Leaving a session (new, fork, switch, branch) releases its shells, and a command still running or pending from a left session drops its shell when it settles (`isSessionCurrent`), so returning to a session starts a fresh shell.

A session can own more than one shell cache entry: surfaces that need their own shell state pass a namespaced key, `<label>:<session id>` (a `/loop` condition uses `loop-condition:<id>`), while the bash tool uses the bare session id. Releasing a session drops every one of them, and a shell released while a command is still running retains any live background jobs once that command settles. Only an identifier-shaped label directly followed by the released session id counts as a namespace, so per-job `<session>:async:<jobId>` keys and cwd-scoped keys are unaffected.

## Native shell visualization

`omp-shell` owns Raw/Pseudo generation, static analysis, source mapping, replay reduction and last-setter annotations. It retains the actual parser's `List`, `Command` and `Word` nodes as units compile; arithmetic formatting uses the engine's existing arithmetic parser. There is no second TypeScript AST or shfmt conversion in this path.

- **Incremental:** only engine-announced syntax is presented as Pseudo. Uncompiled source remains literal; creating or presenting a pending `RunTrace` does not parse ahead.
- **Live:** the executor attaches each immutable snapshot to its actual native `RunTrace` before publishing it. `RunTrace.present(options)` borrows native syntax/history; the UI does not serialize and reload an AST on each update.
- **Stored:** `ShellVisualization(snapshotJson)` restores a persisted trace once. Canonical syntax uses a versioned, cached base64 archive of the engine's own AST and parser context. Unsupported archive versions fail explicitly. Legacy traces without an archive restore only their announced units with the native parser.
- **Renderers:** ANSI and Tern consume the same semantic rows. TypeScript owns preferences, input dispatch and playback clocks, not shell interpretation. Tern receives neither the syntax archive nor the execution journal.
- **Identity:** source-token `node` keys and UTF-16 ranges drive selection/source links. `executionNode` identifies the actual command owning a token's outcome and completion, so arguments share one failure mark and 500ms trail. Keys preserve native unit/source/node identities; renderers treat them as opaque.
- **Provenance:** values follow real setters and the replay cursor. Unproven local binding identity stays explicitly unknown; a function-entry event is not proof of a dynamically scoped variable's owner.

In-engine children, including literal `eval`, use actual compiler origins. External OS shells and SSH remain external/untraced: literal bodies may be shown with that label, but never receive invented inner outcomes, variables or output. Visualization does not change executable resolution.

The ordinary Bash card remains a neutral segmented command/output/footer box. Raw/Pseudo and the menu stay on its first code line; replay controls belong to the inspector. `original` rows are produced only for Pseudo split, and normal live output still comes from the existing output sink; an explicit replay cursor uses native captured output.

## Bundled `jq` compatibility

Unless `PI_DISABLE_UUTILS_BUILTINS` is truthy, the non-PTY native shell registers a bundled, in-process `jq` command instead of the system `jq`. It behaves like jq 1.8.2: the same options, grammar, builtins, output bytes, error messages and exit statuses (`jq --version` prints `jq-1.8.2`), and it passes jq 1.8.2's own test suite (`tests/*.test`, also through `--run-tests`). It is built on [jaq](https://github.com/01mf02/jaq)'s crates, vendored and patched for jq's semantics (`crates/vendor/jaq-*`). Setting that flag disables the in-process uutils command set and falls back to system binaries; a path (`/usr/bin/jq`) runs a system `jq` for one command.

Known differences from jq 1.8.2: `--debug-trace` prints no bytecode, unbounded recursion (`def f: 1 + f; f`) fails with `filter recursion too deep` instead of exhausting memory, and math builtins jq takes from the C library (`gamma`, `lgamma`, `j0`, …) may differ from it in the last digit.

## Warm Python interpreters

A `python`, `python3` or `python3.N` command does not wait for Python to start: the shell keeps an interpreter it started ahead of time, with the standard modules short scripts import (`json`, `re`, `subprocess`, `pathlib`, `typing`, …) already loaded, and hands it the command. That interpreter becomes the command's process, so every command still gets a process of its own: imports, patches, threads and memory never carry over to the next command, and the shell starts the next interpreter in the background. Output, exit status, tracebacks, `sys.argv`, `sys.path`, `__main__`, the standard streams, signals, umask and descriptors match a freshly started interpreter, and so do `ps`, `pgrep -f` and `pkill -f`. An interpreter waiting for a command shows as `omp: idle interpreter`.

A waiting interpreter serves a command for the same interpreter binary, options and environment; per-command variables (`PI_*`, `OMP_*`, `PWD`, `OLDPWD`) may differ. These start Python the ordinary way instead:

- the first command for an interpreter and environment, and one that arrives while the next interpreter is still starting;
- CPython before 3.10 and other implementations (PyPy), and a `python` that is a script (pyenv and asdf shims) or a program that starts another interpreter (mise shims);
- interactive sessions (`-i`, `PYTHONINSPECT`, a terminal on stdin with no program), `-v`, `-x`, `-X importtime`, long options;
- a program directory holding a module named like a preloaded one (`json.py`), and an import directory changed since the interpreter started (a `pip install`);
- `ulimit` limits, and Linux while file-change tracking is on;
- `PI_DISABLE_WARM_PYTHON=1` in the command's environment.

At most two interpreters wait at a time; one unused for 10 minutes exits.

## Shell config, direnv, and snapshot behavior

At each call, the executor loads settings shell config (`shell`, `env`, optional `prefix`) and runs `applyDirenvPreflight()`.

Unless `bash.direnv` is `"off"`, preflight attempts to load the cwd's direnv/devenv changes within `bash.direnvLoadTimeoutMs`, additionally bounded by a positive command timeout. Direnv-provided variables are merged below explicit caller `env`; safe variables removed by direnv are prepended as `unset -v ...`. ACP-terminal and PTY routes run the same preflight before their backend; the non-PTY executor runs it internally. Every `BashTool` route passes the session identity (`PI_SESSION_ID`, and `PI_SESSION_FILE` as an absolute path or empty when unpersisted) and the call's `PI_TOOL_CALL_ID` as caller `env`, read with the session ID when the call starts; it is not part of the shell session key, so it never starts a new shell.

Preflight uses the embedded direnv builtin, even when `PI_DISABLE_UUTILS_BUILTINS` disables utilities in the command shell. It reads `.envrc` (or `.env` with `load_dotenv = true` in `direnv.toml`) without looking for `direnv` on `PATH`. The builtin honors direnv's XDG allow and deny files and configured whitelists; an explicit deny wins. As in [upstream direnv](https://github.com/direnv/direnv/blob/master/internal/cmd/rc.go), `whitelist.prefix` matches a string prefix; end it with `/` to trust only a directory's contents. Manage approvals with `direnv allow` and `direnv deny` in the embedded shell or a regular direnv installation.

Evaluation uses the exact root file bytes checked against the allow list. Replacing the file during user direnv startup does not change what runs: the current load uses the approved bytes, with the original `.envrc` source name and working directory, and the next load checks the new bytes. The same rule applies when `.env` is the root file.

The standard library includes `PATH_add`, `dotenv`, `watch_file`, `require_allowed`, `source_env`, and other direnv helpers. As with direnv, an approved `.envrc` can source other scripts and run subprocesses with your ordinary permissions; approval is not a sandbox. `use nix`, `use flake`, and devenv still require their respective tools, and custom helpers may have their own dependencies.

Successful environments are cached per environment file. Process environment changes, changes to direnv configuration, and changes to watched files (including same-second edits and removal or creation of allow/deny files) invalidate the cache. Preflight applies the diff without changing OMP's own process environment.

If the selected shell includes `bash`, it attempts `getOrCreateSnapshot()`:

- snapshot captures aliases/functions/options from user rc,
- snapshot creation is best-effort,
- failure falls back to no snapshot; a failed snapshot is retried after 60 s, or sooner when the rc file's mtime or size or the shell environment changes.

If `prefix` is configured, it wraps the command after any direnv unset prefix.

The per-command child environment is then built by `buildNonInteractiveEnv()` (`src/exec/non-interactive-env.ts`), which layers non-interactive hardening defaults **under** the caller and direnv overrides:

- pagers disabled (`PAGER=cat`, `GIT_PAGER=cat`, … and `LESS=FRX`),
- editor prompts disabled (`GIT_EDITOR=true`, `GIT_SEQUENCE_EDITOR=true`, `EDITOR=true`, `VISUAL=true`),
- terminal/credential prompts reduced (`TERM=dumb`, `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `SSH_ASKPASS` set to the resolved `false` executable or `"false"`, `NO_COLOR=1`, `CI=true` unless `PI_BASH_NO_CI`/`CLAUDE_BASH_NO_CI` is set),
- `PYTHONUNBUFFERED=2`, so Python output reaches the preview as it is written. `2` marks the value as the agent's: the shell passes it only to a Python launcher it starts (`python`, `python3`, `python3.N`, `pypy3`, `py`, `uv`, `uvx`, or a script whose `#!` line runs one), and omp's Python hooks (the file-change hook's `sitecustomize`, a warm interpreter) drop it from that program's environment, so the processes it starts do not inherit it. A value the command sets itself (`PYTHONUNBUFFERED=1 make`) reaches every program; after `unset PYTHONUNBUFFERED`, none does,
- package-manager/tooling automation flags for non-interactive behavior (npm/pnpm/yarn/pip/cargo/terraform/gh, …),
- locale pinned to `LANG=C.UTF-8`/`LC_ALL=C.UTF-8` (byte-order collation, `C` numbers and messages, UTF-8 text) over any inherited locale, unless the caller or direnv env sets `LANG` or an `LC_*` variable; macOS ships no `C.UTF-8`, so there `LANG` and every `LC_*` category are `C` except `LC_CTYPE=en_US.UTF-8`, under an empty `LC_ALL`; user `!` commands keep the inherited locale, with the UTF-8 default applied on Windows only when none is set,
- on Windows, Python UTF-8 stdio defaults (`PYTHONIOENCODING`, `PYTHONUTF8`) are added when neither is inherited or passed.

## Streaming and cancellation

`Shell.run()` streams chunks to `OutputSink` and optional `onChunk` callback.

Cancellation:

- aborted signal triggers `shellSession.abort(...)`,
- timeout from native result is mapped to `cancelled: true` + annotation text,
- explicit cancellation similarly returns `cancelled: true` + annotation.
- on POSIX, cancelling a non-PTY run sends TERM to its owned process groups and descendants, allows up to one second for cleanup, then escalates to KILL; Windows terminates processes without a catchable TERM signal.

No exception is thrown inside executor for timeout/cancel; it returns structured `BashResult` and lets caller map error semantics.

## Interactive PTY path (`runInteractiveBashPty`)

When PTY is enabled, tool runs `runInteractiveBashPty()` which opens an overlay console component and drives a native `PtySession`.

Behavior highlights:

- xterm-headless virtual terminal renders viewport in overlay,
- keyboard input is normalized (including Kitty sequences and application cursor mode handling),
- `esc` while running kills the PTY session,
- terminal resize propagates to PTY (`session.resize(cols, rows)`).

Unlike the non-PTY engine, the interactive PTY path does **not** apply the non-interactive hardening. The Rust side starts from the process's native environment and applies the env it is handed as overrides; Bun's `process.env` writes never reach that base, so the PTY is handed the shell spawn environment (`getShellConfig().env`) minus its non-interactive guards (`GIT_EDITOR`, `GPG_TTY`, `CI`) and `NO_COLOR`, then a real `TERM=xterm-256color` so editors, pagers, and TUIs behave like a normal terminal, then the direnv values, which win over both. A key left out keeps the inherited value.

PTY output is normalized (`CRLF`/`CR` to `LF`, `sanitizeText`) and written into `OutputSink`, including artifact spill support.

On PTY startup/runtime error, sink receives `PTY error: ...` line and command finalizes with undefined exit code.

## Output handling: streaming, truncation, artifact spill

Both PTY and non-PTY paths use `OutputSink`.

## OutputSink semantics

The bash executor builds the sink with its inline windows and `maxColumns` from settings (`resolveOutputSinkWindows` / `resolveOutputMaxColumns`).

- keeps the inline body within `spillThreshold` (`tools.artifactSpillThreshold`, 50 KiB by default), using UTF-8-safe boundaries,
- when `headBytes > 0` (`tools.artifactHeadBytes`, default 20 KiB) it reserves a **head** window within that same budget and uses the remainder for a rolling **tail**; head retention is capped at half the total budget, and `dump()` splices in a middle-elision marker when necessary,
- once output exceeds `spillThreshold`, the inline tail is cut to `tailBytes` (`tools.artifactTailBytes`, default 20 KiB) and each of the head and tail windows to `tailLines` lines (`tools.artifactTailLines`, default 500),
- per-line column cap: when `maxColumns > 0` (`tools.outputMaxColumns`, default 768 bytes) over-wide lines are ellipsis-truncated at write time and the rest of the line is dropped,
- tracks total bytes/lines seen,
- mirrors the sanitized, uncapped text stream to the artifact file when output overflows, a column cap dropped bytes, or the file is already active; the artifact file is capped at `tools.artifactMaxBytes` (default 16 MB: the first 3 MB plus a rolling tail, joined by an `[ARTIFACT TRUNCATED: …]` notice; `0` = unbounded),
- marks `truncated` on tail overflow, middle elision, column-cap drops, or file spill.

`dump()` returns:

- `output` (possibly annotated prefix),
- `truncated`,
- `totalLines/totalBytes`,
- `outputLines/outputBytes`,
- `elidedBytes/elidedLines` when the middle was elided,
- `columnDroppedBytes/columnTruncatedLines` when the per-line cap fired,
- `columnMax` when the per-line cap fired,
- `artifactId` if capture succeeded,
- `artifactError` (`open`, `write`, `flush`, or `end`) when artifact I/O failed; a failed capture withholds its artifact ID.

### Long-output caveat

Runtime truncation is threshold based in `OutputSink`: output up to `tools.artifactSpillThreshold` stays whole; past it, the head and tail windows above (plus marker text) are kept inline.

Kitty direct-image and Sixel frames are extracted before text sanitization/truncation and returned as image content. Their control bytes are not preserved as ordinary artifact text.

### Shell output minimizer

Non-PTY execution also passes shell-minimizer settings into the native `Shell` session. When the minimizer rewrites verbose output, the executor substitutes the minimized text only after the original capture has been saved as a separate spill, referenced by a `[raw output: local://<id>.log]` footer, and returns `{ filter, inputBytes, outputBytes, artifactId }` as `BashResult.minimized`, which the tool result keeps as `details.meta.minimized` and the renderer shows as a `Minimized` footer fact. If saving returns no artifact ID, the lossless sink output is retained instead and no `minimized` is recorded.

## Live tool updates and async jobs

For non-PTY foreground execution, `BashTool` passes an `onPreview` callback to `executeBash()`, which streams the `OutputSink`'s own inline view (`OutputSink.preview()`) as `onUpdate` snapshots while the command is running; there is no separate partial-update buffer.

For PTY execution, live rendering is handled by custom UI overlay, not by `onUpdate` text chunks.

An ordinary command stays inline for up to 60 s (or until 1 s before its deadline). With a free slot, a command that outlasts the window returns a running job ID and later its result. A steer or an approval prompt may background it early. Print/JSON without async wake keeps ordinary commands inline. A foreground PTY stays attached.

In the embedded shell, `a & b & echo started` returns the launcher’s output and status, plus one `proc://` ID per still-live child. Pipelines and compound commands are jobs, not one row per stage. An in-command `wait` that finishes leaves no new job. `disown` and `nohup` do not hide children. `wait` observes the jobs owned by the caller; `write proc://<id>/kill` cancels only that tree. A timer-promoted command publishes its children before its own completion. At the job limit the shell refuses the extra launch instead of losing track of it. Eval `sh()` uses the same child publication while continuing to wait for the root command.

An omitted `timeout` limits the root command to 300 s by default. Surviving children are observed without a run hold, subject only to a positive `tools.maxTimeout`. A positive explicit timeout gives each child the time remaining on the launching command. Strict workers (cannot hand off their jobs) give all survivors the finite command budget and reject explicitly unbounded unnamed work. Other workers can hand their running bash jobs to the parent. Quick, unattended successes need not start a turn; `wait` and `proc://` still expose the outcome.

On an interactive host, unregistered children survive turns but end with the session, `nohup` included. A non-interactive host does not issue leftover notices or kill children at disconnect, and no shell child keeps its final answer open. An external program started with `&` can keep running after omp exits; it does not need `nohup`. Redirect its output to a file if it will keep writing.

Shell loops and bare `sh -c` normally run inside omp’s embedded shell and stop when omp exits. To keep a loop running on POSIX, launch a separate OS shell, for example `/bin/sh -c 'while ./step; do sleep 1; done' >run.log 2>&1 &`. Use `name` for a supervised service in a durable workspace.

### Process watch

With `async.processWatch.enabled` (default `false`), each session watches the background jobs it owns (commands left running with `&`, auto-backgrounded commands, task and eval jobs; `src/async/process-watch.ts`). A `/tan` job and a tangent's later turns are the user's work, so the agent that owns them does not watch them. A job still queued behind `task.maxConcurrency` is left out, and its age counts from when it starts. Each running job is due for a look at the ages in `async.processWatch.schedule` (30 s, 1, 2, 4, 8 and 16 minutes by default), then every `async.processWatch.everySeconds` (30 minutes). When any job is due, one `judge`-role judgment covers every job running: its state is the session's recent conversation plus, per job, the command, its intent, how long it has run, how long since it last wrote or reported something new, and its last three output lines. For a job with output streams (`AsyncJob.outputs`) that time counts from the newest write to any of them, redirected files and pipes included; for any other job, from its last progress (`AsyncJob.lastProgressAt`: changed text, or for task jobs any subagent progress). A job whose streams all hold nothing gets no quiet time, only a note that no output was seen in the streams omp captures: it may write where omp cannot see, such as a `local://` file, `/dev/null` or a file it opens itself. Commands and eval cells have their last lines read from the job's own output, else from the oldest redirected file, never from a pipe between commands; an unfinished last line such as a prompt is included. Other jobs show their progress text, which for a vibe turn is its latest activity, without the argument preview that job views show for a tool call. Restored subagent jobs have neither, so they are judged without output. The session's configured secrets are masked in all of it before any text is cut. A value of 8 characters or more that a secret pattern matches in one of these texts is masked whole in the others too, also where the pattern does not match it or the value contains another configured secret. The session remembers such values only while the watch is on, also across `/tree` and a change of `secrets.enabled` that leaves masking on; a new, resumed or branched session starts without them. Commands, messages, intents, labels, job ids and some progress text (vibe workers, extension jobs) can be stored already masked, and the watch cannot undo that. Where a `replace` secret masked only a part of such a value there, the rest of the value can stay readable, for example when that secret matched because of the text around it or covered some of that text too. Labels, ids, intents and progress text can also be shortened when stored, so a value found only later can stay readable there in part. The output of an auto-backgrounded command or eval cell is stored with LF line ends, so a plain secret that contains CRLF is masked there in its LF form too. A look due within 10% of the gap since the job's previous look counts as come, so jobs that started moments apart share one judgment. A ten-hour job costs about 25 judgments.

On Linux the judgment state also carries `host`, a compact snapshot from `src/async/host-pressure.ts`: pressure stall averages (`/proc/pressure/{cpu,memory,io}`, `some`/`full` over 10 s and 60 s), available memory and swap use from `/proc/meminfo`, and free space on the working directory's filesystem (`statfs`), rounded to one decimal with sizes in GiB. The `stalled` criterion covers a job starved by the host. When a flagged job looks stalled and the snapshot shows memory pressure, heavy swapping, a nearly full disk, CPU saturation or I/O stalls, the notice names it and suggests moving heavy work off the host or freeing resources without killing anything. Other platforms, or any read error, leave `host` out. A read of the host or of a job's streams that takes longer than 5 seconds, such as one on a dead network mount, is left out too, and the judge is asked without it.

The judge picks one of `progressing`, `waiting_as_expected`, `stalled`, `failing`, `ready` (a server or watcher that is up while the agent waits on it as if it would end) and `unclear` per job (`src/prompts/judge/process-watch.json`). Jobs whose P(stalled) + P(failing) + P(ready) reach `async.processWatch.threshold` (0.6) are queued as one `process-watch` notice on the session's yield queue: it reaches the agent at the next turn boundary, ends an interruptible `wait` like a job completion does, but never starts a turn between runs, so a job left running on purpose does not wake an idle agent at every look. The transcript shows one "Looks stalled", "Looks failing" or "Looks up and ready" row per flagged job, with its command and last output lines beneath, and a "Host shows …" row when the notice names host strain. Every completed look replaces the notice not yet delivered, and a look that flags nothing withdraws it, so the agent only hears the latest verdict. The notice names only jobs still running when it is injected. There is no counter: a job that stays stuck is told again at its next look. Every look logs its verdicts (`process-watch: look`).

Only the main agent of an interactive session gets a notice after a turn that would end its run. A subagent, `/tan` or vibe worker, and a run an external host drives (`omp -p`, RPC, ACP), get it only after a tool batch or in a `wait`, so the reply to a notice cannot replace the final text the parent or host reads. A notice still pending then waits for the next tool batch. It is dropped once its jobs have ended or were handed to another agent, the session changed, or the setting was turned off. A look in flight when a new session, a switch, a branch, a fork, `/tree` or a context reset starts ends without a verdict, and no look is made until that has finished; jobs still running then are looked at again.

The watch never stops, moves or signals a job. Each look has its own 30 s deadline, independent of the judge chain's candidate routing: a judge that is unavailable, errors or does not answer in time produces no notice (and leaves any pending one as it was), the look is logged at debug, and the job's next look comes on schedule. In a subagent on a worker thread the job list is read from the main thread: when that does not answer in time, a warning is logged and the watch tries again 5 seconds later. A command still in the foreground is not watched (the agent's turn is blocked in it, so no notice could reach it); once it auto-backgrounds, its ages count from when it started.

### Pipe streams (`proc://<id>/streams`)

`read proc://<id>/streams` lists stdout/stderr (stream 0), captured pipes and redirected files. `read proc://<id>/streams/<n>` reads normalized lines at their absolute offsets. Captured streams retain recent bytes; the source reports lines no longer kept. Redirected streams read the originally opened file. An elapsed `wait` shows the newest complete lines since that reader’s last tail, not a repeatedly sampled log. Neither it nor a job's result shows a captured pipe's content; read the stream to see it. User-shell and PTY runs are not tapped.

### Job widgets

Bash jobs register `widgetInputs` (`src/job-widgets/`): an `out` source fed from the job's output chunks plus one `pipe:<n>` source per pipe stream, and a brief (the command and the call's `i` intent). Once a shown job has run 15 s with output, the `widget` model role (resolves like `smol`; a request that errors moves on to the role's next model with a credential, from `retry.fallbackChains.widget` or else the built-in `smol` defaults, each attempt charged to the cost cap) writes one declarative spec: line rules (linear-time Rust regexes run through the native `LineMatcher`) whose named groups each feed the field of the same name (a number, or text for the rule's `text` group or a capture holding no number; `key` splits a rule's fields into series, `count` counts its matching lines), and up to four blocks (column chart with target lines, per-key bars, meter, stats, status grid, text). The request carries only the job's distinct sample lines (at most three per line shape at the head and the tail of each source) and caches nothing but the shared system prompt and schema. A subagent's job (its `tools` source and its own jobs' sources) is only described once its completion probe names a `watch` hint: a subagent reading and editing code has no output that shows progress. The author may decline with `{"skip": "<why>"}`, which leaves the job without a widget (a task's job is asked again once its `watch` hint changes). The spec is validated and dry-run on the samples before it is installed (a field read as a number must capture one; no rule may read the `» <tool> <intent>` markers of a subagent's tool calls; a constant meter `total` or spark `target` must be a number the command, task or output states); common slips are repaired locally instead of costing a retry (an over-long title or label is cut, a meter with no known total becomes a stat, a `key` or `text` naming a group the pattern lacks is dropped, or captures the whole match when the pattern has no groups), one retry gets the remaining errors back, and drift (200 unmatched lines on the rules' sources with stale data) or a subagent's late `watch` hint re-authors, at most three requests per job. From then on every refresh reads only new bytes, runs one native match per source over the rules reading it (column-wise results: match lines, rules and capture spans), folds matches into bounded per-field series, and recomputes the `JobWidgetView` locally; `snapshotJobs` attaches it to `JobSnapshot.widget`, which the `wait` card, the HUD jobs pill (with its `hovercard`) and the jobs sheet render. `async.widgets` turns the feature off.

## Result shaping, metadata, and error mapping

After execution:

1. A cancellation or missing exit status throws a tool error. The client-bridge
   terminal route also throws `ToolError` for timeout before structured result
   shaping.
2. Local non-PTY and interactive-PTY timeouts return an error result with
   `details.timedOut = true` so the renderer can distinguish them from an
   ordinary failure.
3. Empty output becomes `(no output)`.
4. A final inline byte cap protects routes that bypass `OutputSink`; it reuses the sink artifact when available or saves a `bash-original` artifact.
5. Truncation metadata is attached from the sink summary.
6. A nonzero exit returns an error result with `details.exitCode`; zero returns success.

Result details can also include resolved/requested timeout, `timeoutDisabled`, client `terminalId`, wall time, async job state, and truncation metadata. Truncation includes direction/reason, total and shown line/byte counts, shown range, and `artifactId` when persistence succeeded.

Built-in tool wrapping appends the model-facing recovery notice automatically, for example `Read local://<id>.log for full output`.

## Rendering paths

## Tool-call renderer (`bashToolRenderer`)

`bashToolRenderer` is used for tool-call messages (`toolCall` / `toolResult`):

- collapsed mode shows visual-line-truncated preview,
- expanded mode shows all currently available output text,
- warning line includes truncation reason and `local://<id>.log` when truncated,
- timeout value (from args) is shown in footer metadata line.

### Caveat: full artifact expansion

`BashRenderContext` has `isFullOutput`, but current renderer context builder does not set it for bash tool results. Expanded view still uses the text already in result content (tail/truncated output) unless another caller provides full artifact content.

## User bang-command component (`BashExecutionComponent`)

`BashExecutionComponent` is for user `!` commands in interactive mode (not model tool calls):

- streams chunks live,
- collapsed preview keeps last 20 logical lines,
- line clamp at 4000 visible columns per line,
- shows truncation + artifact warnings when metadata is present,
- marks cancelled/error/exit state separately.

This component is wired by `CommandController.handleBashCommand()` and fed from `AgentSession.executeBash()`.

Interactive `!` calls request configured user-shell execution. zsh/fish commands can run on a headless PTY and replay ANSI output in the component; bash uses the snapshot/embedded-shell path. A simple successful `cd` command runs through the persistent shell and can relocate the OMP session cwd; this relocation is refused while an agent response is streaming. `!!` excludes the execution message from model context.

## Mode-specific behavior differences

This table covers finite-command execution; named-service routing is described separately above.

| Surface                        | Entry path                                            | PTY eligible                                                                 | Live output UX                                                           | Error surfacing                                  |
| ------------------------------ | ----------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------ |
| Interactive tool call          | `BashTool.execute`                                    | Yes, when `pty=true` and UI exists and `PI_NO_PTY!=1`                        | PTY overlay (interactive) or streamed tail updates                       | Tool errors become `toolResult.isError`          |
| Print mode tool call           | `BashTool.execute`                                    | No (no UI context)                                                           | No TUI overlay; output appears in event stream/final assistant text flow | Same tool error mapping                          |
| RPC tool call (agent tooling)  | `BashTool.execute`                                    | Usually no UI -> non-PTY                                                     | Structured tool events/results                                           | Same tool error mapping                          |
| Interactive bang command (`!`) | `AgentSession.executeBash` + `BashExecutionComponent` | Headless PTY for supported zsh/fish user shells; not the interactive overlay | Dedicated bash execution component with PTY replay when used             | Controller catches exceptions and shows UI error |
| RPC `bash` command             | `rpc-mode` -> `session.executeBash`                   | No                                                                           | Returns `BashResult` directly                                            | Consumer handles returned fields                 |

## Operational caveats

- Interceptor only blocks commands when suggested tool is currently available in context.
- If artifact allocation fails, truncation still occurs but no `local://N.log` back-reference is available.
- Ordinary shell session cache entries are process-scoped with no size-based eviction. Cancelled/broken sessions are removed and quarantined; per-job `:async:` entries are removed after completion. Shells with live background children can be retained until those children exit.
- Timeout shaping is backend-specific: local non-PTY and interactive-PTY timeouts return error results with `details.timedOut`; the client-bridge terminal creation/execution timeout paths throw `ToolError`. Non-timeout cancellations throw across these tool-call routes.

## Implementation files

- [`src/tools/bash.ts`](../packages/coding-agent/src/tools/bash.ts) — tool entrypoint, normalization/interception, service/async/PTY selection, result/error mapping.
- [`packages/coding-agent/src/ui/tools/bash.tsx`](../packages/coding-agent/src/ui/tools/bash.tsx) — bash tool renderer (detail types: `packages/coding-agent/src/tools/details/bash.ts`).
- [`src/launch/services.ts`](../packages/coding-agent/src/launch/services.ts) — named-service validation and project-broker supervision.
- [`src/internal-urls/proc-protocol.ts`](../packages/coding-agent/src/internal-urls/proc-protocol.ts) — service/job inspection, input, stop, and lifetime controls.
- [`src/tools/bash-pty-selection.ts`](../packages/coding-agent/src/tools/bash-pty-selection.ts) — `canUseInteractiveBashPty` predicate for choosing the local PTY overlay.
- [`src/tools/bash-interceptor.ts`](../packages/coding-agent/src/tools/bash-interceptor.ts) — interceptor rule matching and blocked-command messages.
- [`src/internal-urls/url-filesystem.ts`](../packages/coding-agent/src/internal-urls/url-filesystem.ts) — router-backed shell filesystem for `scheme://` paths.
- [`src/exec/bash-executor.ts`](../packages/coding-agent/src/exec/bash-executor.ts) — non-PTY executor, shell session reuse, cancellation wiring, output sink integration.
- [`src/exec/non-interactive-env.ts`](../packages/coding-agent/src/exec/non-interactive-env.ts) — non-interactive child-process env defaults (`buildNonInteractiveEnv`) used by the non-PTY executor.
- [`src/exec/direnv.ts`](../packages/coding-agent/src/exec/direnv.ts) — direnv/devenv environment loading used by executor preflight.
- [`src/tools/bash-interactive.ts`](../packages/coding-agent/src/tools/bash-interactive.ts) — PTY runtime, overlay UI, input normalization, and interactive `TERM` setup.
- [`packages/coding-agent/src/tools/streaming-output.ts`](../packages/coding-agent/src/tools/streaming-output.ts) — `OutputSink`, `TailBuffer`, truncation/artifact spill, and summary metadata.
- [`src/tools/output-meta.ts`](../packages/coding-agent/src/tools/output-meta.ts) — settings-to-output-budget helpers.
- [`packages/coding-agent/src/tools/output-meta.ts`](../packages/coding-agent/src/tools/output-meta.ts) — truncation metadata and recovery notices.
- [`src/session/agent-session.ts`](../packages/coding-agent/src/session/agent-session.ts) — session-level `executeBash` surface.
- [`src/session/bash-runner.ts`](../packages/coding-agent/src/session/bash-runner.ts) — bang-command execution, result ownership, message recording, and abort lifecycle.
- [`packages/coding-agent/src/ui/transcript/exec-run.tsx`](../packages/coding-agent/src/ui/transcript/exec-run.tsx) — interactive `!` command execution component.
- [`src/modes/controllers/command-controller.ts`](../packages/coding-agent/src/modes/controllers/command-controller.ts) — wiring for interactive `!` command UI stream/update completion.
- [`src/modes/rpc/rpc-mode.ts`](../packages/coding-agent/src/modes/rpc/rpc-mode.ts) — RPC `bash` and `abort_bash` command surface.
- [`src/internal-urls/local-protocol.ts`](../packages/coding-agent/src/internal-urls/local-protocol.ts) — `local://` resolution, including spills (`local://<id>.log`).
