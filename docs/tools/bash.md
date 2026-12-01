# bash

> Execute a shell command in the session workspace, with optional PTY, background-job handling, or supervised service mode.

## Source

- Entry: `packages/coding-agent/src/tools/bash.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/bash.md`
- Key collaborators:
  - `packages/coding-agent/src/tools/bash-interactive.ts` — PTY/TUI execution path.
  - `packages/coding-agent/src/tools/bash-interceptor.ts` — blocks tool-better shell patterns.
  - `packages/coding-agent/src/internal-urls/url-filesystem.ts` — router-backed shell filesystem for `scheme://` paths.
  - `packages/coding-agent/src/tools/bash-pty-selection.ts` — `canUseInteractiveBashPty()` decides whether a call may use the local PTY overlay.
  - `packages/coding-agent/src/tools/gh-cache-invalidation.ts` — drops `github-cache` rows for mutating `gh issue`/`gh pr` subcommands.
  - `packages/coding-agent/src/tools/bash-worktree-rewrite.ts` — optional `git worktree add` clone rewrite.
  - `packages/coding-agent/src/launch/services.ts` — named-service validation and launch-broker calls.
  - `packages/coding-agent/src/exec/bash-executor.ts` — non-PTY shell execution.
  - `packages/coding-agent/src/tools/streaming-output.ts` — streaming buffer, truncation, artifact spill.
  - `packages/coding-agent/src/tools/tool-timeouts.ts` — timeout clamp bounds.
  - `packages/coding-agent/src/exec/settings.ts` — default interceptor rules.
  - `docs/bash-tool-runtime.md` — deeper executor/runtime notes; use as the companion doc for shell-session internals.

## Inputs

| Field     | Type                                                               | Required | Description                                                                                                                                                                                                                                                                                                                        |
| --------- | ------------------------------------------------------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command` | `string`                                                           | Yes      | Shell command text to execute. A leading `cd <path> && ...` (or `cd <path>; ...` onto an existing directory) selects the working directory.                                                                                                                                                                                                                   |
| `timeout` | `number`                                                           | No       | Timeout in seconds. Default `300`. `0` disables the deadline unless a positive `tools.maxTimeout` is set, which then becomes the deadline. Nonzero values (including the default) are capped by a positive `tools.maxTimeout`, then clamped to `1..3600`.                                                                                                                                                       |
| `pty`     | `boolean`                                                          | No       | Request PTY mode. Default `false` for finite commands, `true` for named services. Foreground PTY requires a UI and `PI_NO_PTY !== "1"`; named services forward this setting to the broker.                                                                                                                                         |
| `async`   | `boolean`                                                          | No       | Background execution request. Present only when `async.enabled` is true for the session. Returns immediately with a job id instead of waiting; it does not change the effective deadline, including a disabled deadline from `timeout: 0`.                                                                                         |
| `notify`  | `string`                                                           | No       | Rust-syntax regex (as `grep`). Each output line it matches reaches the session as an `async-notify` follow-up while the command runs. Without `name` it starts the command as a background job, as `async: true` does (needs `async.enabled`); with `name` the launch broker matches the service's output. Blank is unset.         |
| `name`    | `string`                                                           | No       | Project-unique supervised service name: 1–48 letters, numbers, dots, underscores, or hyphens, starting with a letter or number. Present only when `launch.enabled` and Bash is active. Blank names select finite-command mode. A live name restarts using the new spec. Incompatible with `async: true` or any supplied `timeout`. |
| `ready`   | `{ log?: string; port?: number; host?: string; timeout?: number }` | No       | Service readiness requires a nonblank log regex and/or integer TCP port `1..65535`; all supplied conditions must pass. Host defaults to `127.0.0.1`, timeout to 30 seconds (clamped to `0.05..3600`). Without `name`, a nonempty spec is ignored with a notice.                                                                    |

There is no `env` input. Every command and named service also gets `PI_SESSION_ID`, `PI_SESSION_FILE` (the transcript's absolute path, empty when the session is not persisted), and `PI_TOOL_CALL_ID` (the id of the running `bash` call), read when the call starts; see [environment variables](../environment-variables.md#set-for-session-commands). Named services otherwise inherit the configured shell environment; put command-specific assignments in `command`.

Without `name`, `pty`, or a client terminal, commands run in the embedded bash engine (bash 5.3 semantics), even when `shellPath` points to PowerShell or another external shell. `shellPath` selects the external shell for named services, supported terminal routes, and interactive `!` commands; a bash path may still supply environment and rc snapshots to the embedded session. To use PowerShell syntax in a plain tool call, invoke `pwsh -Command '...'` explicitly, quoting so the embedded shell preserves PowerShell's `$` variables.

Named service example:

```json
{
  "command": "python3 -m http.server 8765",
  "name": "web",
  "ready": { "port": 8765 }
}
```

## Builtins

The embedded shell resolves a command name in order: the engine's own bash 5.3 builtins, then pi's shell tools, then pi's in-process utilities, then mounted tool commands, then `PATH`. A name containing a slash is never a builtin, and `type`/`command -v` report the in-process utilities as shell builtins.

- Engine builtins are bash 5.3's own: `alias`, `cd`, `command`, `coproc`, `declare`/`typeset`, `echo`, `eval`, `exec`, `export`, `fc`, `getopts`, `history`, `jobs`, `kill`, `let`, `local`, `mapfile`/`readarray`, `printf`, `pwd`, `read`, `readonly`, `set`, `shopt`, `source`, `test`, `times`, `trap`, `type`, `ulimit`, `umask`, `unset`, `wait`, and the rest of the builtin table. `suspend` is withheld (`suspend: not available in this shell`, status `1`); `exec` never replaces pi's process, and its fd-only form (`exec 3>&1`, `exec >log`) changes only the shell's own descriptors. `complete`, `compopt`, and `bind` are accepted no-ops.
- pi's shell tools run their operands in subshells: `time` (with options), `timeout`, `nohup`, `git` (when `PI_SMART_GIT`/`PI_GIT_GUARD` layers are on), and the utilities that run command lines (`direnv exec`, `entr`, `env`, `flock`, `ifne`, `watchexec`, `xargs`, `find -exec`, `fd -x`/`-X`/`-l`).
- pi's in-process utilities replace the matching external binaries: `ast-grep`/`sg`, `awk`, `b2sum`, `base32`, `base64`, `basename`, `cat`, `chmod`, `cksum`, `cmp`, `column`, `combine`, `comm`, `cp`, `cut`, `date`, `dd`, `df`, `diff`, `dirname`, `du`, `errno`, `fd`, `file`, `find`, `fold`, `fswatch`, `grep`, `head`, `hostname`, `id`, `ifne`, `isutf8`, `jq`, `ln`, `ls`, `md5`, `md5sum`, `mkdir`, `mktemp`, `mv`, `nl`, `nproc`, `od`, `open`, `paste`, `printenv`, `readlink`, `realpath`, `rg`, `rm`, `rmdir`, `rsync`, `say`, `sd`, `sed`, `seq`, `sha1sum`, `sha224sum`, `sha256sum`, `sha384sum`, `sha512sum`, `shasum`, `sort`, `sponge`, `stat`, `strings`, `tac`, `tail`, `tar`, `tee`, `touch`, `tr`, `truncate`, `ts`, `uname`, `uniq`, `uptime`, `wc`, `which`, `whoami`, `xargs`, `xdg-open`, `yes`. `chmod`, `errno`, and `id` are Unix-only; `tar` needs a Unix or Windows target; `ast-grep`, `fd`, `find`, `grep`, `rg` are awaited natively so cancellation stops the work.
- pi's process builtins are `ps`, `top`, `sleep`, `pgrep`, `pkill`, `pidwait`, and `lsof` (Linux, macOS, Windows); they buffer output and are never gated off.

When `sleep`, `yes` or `timeout` runs on its own with `&`, it uses the executable of the same name on `PATH` if available, so `$!` works with OS tools such as `ps`. The executable uses its own options and cannot invoke shell-local functions; every other in-process utility stays in-process under `&`. With no executable the job stays in-process and keeps a shell-only PID. `nohup cmd &` keeps pi's `nohup`, which detaches `cmd` from cancellation and session teardown; its `$!` is already `cmd`'s pid when `cmd` is an external program. Foreground resolution and background compound commands are unchanged. On Windows, GNU-style invocations are not redirected to incompatible System32 programs such as `timeout.exe`.

`time` followed by an option other than a lone `-p` (`time -l cmd`, `time -v cmd`, `time -p -l cmd`) is pi's `time` utility rather than bash's keyword, where bash would fail running a command named `-l`; `command time` and `env time` reach it too. It runs `cmd`, then writes the report to its own stderr, so `time -l cmd 2>&1 | grep 'maximum resident'` reads it. `-l` adds macOS `/usr/bin/time -l`'s resource lines (maximum resident set size in bytes, page reclaims and faults, block I/O, context switches; on macOS also instructions retired, cycles and peak memory footprint), `-p` prints the POSIX layout, and `-v` prints GNU time's verbose report (sizes in kbytes). The figures are those of the external programs `cmd` waited for, including the stages of its pipelines and nested shells; in-process builtins and functions count toward the real time only. Options it lacks (`-o`, `-f`) go to `PATH`'s `time`. `time` alone and `time -p` stay bash's keyword, which reports a pipeline's real, user and system time on the shell's stderr.

For a checked literal edit, use `sd -F --expect 3 -U 2 'oldName' 'newName' file.ts`. `--expect` checks the number of matches **per input**, before any `-n` limit; a count mismatch exits nonzero without writing any file. `-U 2` prints the applied unified diff with two lines of context. No change prints nothing; binary changes print a filename notice. `-U` requires file operands and cannot be combined with `--preview`.

Gates are read once, from the environment the session starts with; a set, nonempty value other than `0`/`false` turns one on.

| Variable                        | Effect                                                                     |
| ------------------------------- | -------------------------------------------------------------------------- |
| `PI_DISABLE_UUTILS_BUILTINS`    | No utility is a builtin; every utility name resolves to the `PATH` binary. |
| `PI_DISABLE_UUTILS_DESTRUCTIVE` | `rm`, `mv`, `cp`, `ln`, `dd`, `rsync`, and `tar` resolve to the system's.  |
| `PI_DISABLE_RM_BUILTIN`         | `rm` resolves to the system's.                                             |
| `PI_DISABLE_MV_BUILTIN`         | `mv` resolves to the system's.                                             |

A path (`/usr/bin/jq`) always runs the system program for that one command, even with the utilities enabled. The bundled `jq` behaves like jq 1.8.2; its divergence list is in [bash-tool-runtime.md](../bash-tool-runtime.md).

### Tool commands

A tool mounted as a session command (`isMountableAsToolCommand`) is a command of the embedded shell, resolved after the engine builtins, pi's shell tools, and the in-process utilities, and before `PATH`; a name the shell reserves is never mounted as a command. `exec/tool-command-host.ts` installs the session's command names for a run, and `runToolCli()` in `exec/tool-cli.ts` parses and runs each invocation from the tool's JSON schema:

- required top-level scalar/enum fields are positionals in schema order;
- every field also takes `--flag value` (underscores become dashes; a nested field is `--a.b`);
- a boolean field is `--flag` or `--no-flag`;
- an array field repeats its flag;
- `-j` / `--json <JSON>` merges a raw object;
- `@FILE` and `-` merge a JSON object, or bind their text to the next positional (`-` reads stdin);
- `--help` prints the schema-derived usage.

A usage error exits `2`; the tool's own failure exits `1`. Each invocation is recorded on the result as `details.toolCommands` (partial and final results), in invocation order. A line naming a tool command stays on the embedded engine even when a client terminal is available, and `pty: true` refuses it (`<name> is a session tool command and cannot run in a PTY; run it without \`pty\`.`). A line made only of tool commands — joined by `;`, `&&`, `||`, `|`, `|&`, or newlines, with no redirection, expansion, or substitution — passes the outer bash approval gate; each tool is approved on its own tier and `tools.approval.<tool>` policy when it runs. Image blocks a tool returns reach the shell as kitty graphics on stdout, and the output pipeline decodes terminal graphics from any command into attached images plus `Image saved: <path>` link lines.

## Outputs

The tool returns a `text` content block plus optional `details` and image blocks decoded from terminal graphics.

- Success, foreground:
  - `content[0].text`: command output, or `(no output, exit code 0)` when the command produced nothing (`(no output)` after a non-zero exit).
  - `details.timeoutSeconds`: effective positive timeout after global/per-tool clamping, or `details.timeoutDisabled: true` when `timeout: 0` and no positive `tools.maxTimeout` is set.
  - `details.requestedTimeoutSeconds`: present when the requested/default timeout differs from the effective timeout, including `0` when the deadline is disabled.
  - `details.wallTimeMs`: elapsed wall-clock milliseconds for completed local/client-terminal runs.
  - `details.terminalId`: present in streaming updates when execution is routed through a client terminal bridge; not retained in the completed result.
  - `details.exitCode`: present when the command completed with a non-zero exit code.
  - `details.timedOut: true`: present on local, PTY, and client-terminal timeout results.
  - `details.meta.truncation`: present when output was truncated in memory; includes `artifactId` when full output spilled to an artifact.
  - `details.meta.minimized`: present when the shell minimizer's text replaced the output; `{ filter, inputBytes, outputBytes, artifactId }` names the native filter (`chain` for a minimized `&&`/`;` chain), the raw and minimized byte counts, and the `bash-original` artifact holding the raw capture.
  - non-zero exits and timeouts return a tool result marked `isError`; definite non-zero output ends with `[exit code <n>]`.
- Success, background start (`async: true` or auto-background):
  - `content[0].text`: optional preview tail and notices, followed by `[backgrounded as <id>, killed at <n>s total; …]` — `no deadline` under `timeout: 0`, `(<reason>)` after the id when a steer or approval prompt backgrounded it early — and the no-polling instruction (`formatBackgroundNotice` in `packages/coding-agent/src/tools/details/bash.ts`), so the model sees the job's deadline before it waits on the result. The deadline counts from job start, so an auto-backgrounded command has already spent its foreground wait.
  - `details.async`: `{ state: "running", jobId, type: "bash" }`.
  - `read proc://` lists owned jobs and project services; `read proc://<id>` inspects status/output without consuming result delivery; `write proc://<id>/kill` with empty `content` cancels the job.
- Success, named service (`name`): executes `command` through the user's shell under the launch broker, returning readiness, exit, or readiness timeout with state and log tail. A live name is stopped and restarted with the new spec; exit notifications still auto-deliver. `read proc://<name>` inspects status/logs; `write proc://<name>` sends stdin (appends Enter unless content already ends with newline, including empty content); `write proc://<name>/kill` stops it. `write proc://<name>/mode` accepts `persist`, `session`, or `detached`.
- `o2ctl services` (embedded shell, while services can launch): `add <name> <pid|%job>` adopts a process you intentionally backgrounded. Use `list`, `status <name>`, `logs <name> [--lines N]`, `restart <name>`, `stop <name>`, or `detach <name>` to unregister an adopted process without stopping it. See [bash-tool-runtime](../bash-tool-runtime.md#o2ctl-services).
- `o2ctl mcp` (embedded shell, while the session has MCP): `mount <name> -- <command> [args]` (stdio; `--cwd`, `--env K=V`), `mount <name> --url <url>` (`--transport http|sse`, `--header 'K: V'`, `--token T`), or `mount <name> -` (JSON config on stdin) connects a server for this session without saving it; `mount <name>` alone activates a configured but disabled server. `--replace`, `--timeout <s>`, and `--no-instructions` apply to mounts. `unmount <name>`, `reconnect <name>`, `status <name>`, and `list` manage them. See [bash-tool-runtime](../bash-tool-runtime.md#o2ctl-mcp).
- Background progress / completion:
  - delivered through `onUpdate` / async job manager, not the initial return.
  - running updates contain tail text and `details.async.state: "running"` only after the job is considered backgrounded.
  - completion/failure updates carry final text and `details.async.state: "completed" | "failed"`. A non-zero exit or timeout is recorded as a failed background job.
  - the `async-result` follow-up names the job by its command on one line (line breaks as `\n`, the middle elided past 400 characters): `Background job <id> (<command>) has completed.`, or `── Job <id> (<command>) ──` in a batch.
- Background output notices (`notify`):
  - while a background job or a named service runs, each output line (stdout and stderr, as merged for the model) matching the `notify` regex is delivered as an `async-notify` follow-up; lines that match within 200 ms of the first go out together. The notice names a job by its command and a service by its name, and says whether it is still running.
  - delivery is the result's: a new turn when the session is idle, an aside between requests otherwise, and the end of a blocked `wait` (which returns `Wait interrupted by message.`, the notice following it).
  - a job's matches belong to the transcript the job started in. A service's belong to the session that owns it, like its exit notification: the launch broker matches the output and reports only while that session's omp process is connected, and a resumed session receives them again. Output printed while the owner is away is not reported.
  - when a service exits, its matches not sent yet, an unterminated last line included, go out at once, ahead of its exit notification, which carries no output. A job's are dropped, as its result carries the output; so are those of a stopped service or a cancelled job.
  - the notice message's `details.reports[]`: `{ id, type: "bash" | "service", pattern, lines, omitted, running, stopped }`; batches of one source queued between two injections merge into one entry.
- Failure:
  - cancellation, missing exit status, validation failures, and intercepted commands throw `ToolError` / `ToolAbortError`; timeouts return an error result.

Stdout and stderr are merged before the model sees them. Definite non-zero exit codes are appended to the returned error result text as `[exit code <n>]`.

### Transcript display

The transcript highlights file contents printed by `cat`, `head`, `tail`, print-only `sed`, and whole-line `grep`/`rg`. Adjacent rows (a file, one line range) are highlighted as one block, so a comment or string that spans lines keeps its color. Rows a selection or clip may have cut from their neighbors (plain and inverted `grep`/`rg` matches, `sed -n` with a pattern address or several print commands, `cut -c1-N`) are each colored alone, so a comment whose closing line was dropped or clipped cannot color the rows after it. Numbered searches color the source after each path and line number. Rows whose numbers show they are adjacent lines of one file, such as a match and its `-A`/`-B`/`-C` context, form one block; a clipped row, a lone match, and context no match vouches for stand alone or stay plain. Tokens that depend on an enclosing declaration can therefore look different from the full file. For example, `rg -n -C2 'export' src | grep -v generated | cut -c1-100 | head -20` keeps colors on the visible source.

In a traced batch the transcript uses the expanded arguments of the execution that wrote each row. A multi-file `cat` needs one common language. A row shared by two writers, or stderr a builtin or native reader writes into merged output, does not inherit the command’s format. An external program's stderr shares its stdout pipe, so the trace cannot tell the two apart.

Otherwise unclassified, plain Bash output can supply its own JSON syntax: a complete single-line object or array at the start of a row is highlighted, regardless of the command that printed it. Leading spaces and tabs are allowed; text after the container is left alone. Incomplete records, scalar values, and JSON embedded in prose stay plain.

Path listings, labeled counts and sizes, Git summaries and unified patches use semantic colors instead. Paths in listings, diffstat rows (`--stat`, `--compact-summary`) and short `git status` rows read like the transcript's file rows, the directory dim and the name in the file color; a rename shows both paths, and a `--compact-summary` note such as `(new)` stays plain. Patches draw like the edit tool's diff: changed rows in the diff colors, with the differing words of a one-line replacement marked, and context rows in the grammar of the file the `+++` header names, highlighted together with the added rows around them. Rows a filter keeps from a patch (`git diff | grep '^[-+]'`, `cut -c1-N`) keep their diff colors one by one; there a `---` or `+++` row stays plain, as it may be a file header. A standalone `diff -u` keeps its patch colors on exit 1 (“files differ”) without changing the reported status. `jq` objects and arrays, whatever `jq` read, and JSONL records must parse before they get syntax colors. An `rg` operand may name a directory: rows under its path stay plain, and so does a single-operand `rg -I`, whose rows cannot show which file they came from. `git show REV:PATH` stays plain when Git lists a tree. Output with terminal controls keeps its terminal rendering. A row the column cap cut short (it ends in `…`) stays plain too, and the rows after it are highlighted as if it ended a block, so a delimiter it opened cannot color them; the rest of the output keeps its colors. Styling never changes command output, redirected files, model results, or saved artifacts.

## Command policy and dedicated-tool routing

Three settings can refuse or redirect a Bash call before a subprocess starts. They serve different purposes and run at specific points in the tool-call lifecycle:

| Setting                    | Purpose                                             | Rule syntax                                                                    | Result when matched                                                                   |
| -------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `bashInterceptor.patterns` | Prefer a dedicated tool over Bash (fast regex)      | JavaScript regular expression, optional flags, target `tool`, and `message`    | Denies the call before prompting and tells the model to call `tool` instead.          |
| `bash.patterns`            | Command-specific execution policy                   | Literal text with `*` wildcards and `approval: allow \| prompt \| deny`        | Allows the call (`write` tier), requests human approval, or denies it.                |
| `toolInterceptor.rules`    | Cross-tool regex and/or `judge`-model interception  | `tools` glob, optional `suggestedTool`, regex `pattern`, `question`, `message` | Denies the call before prompting and returns `message` (and optional tool guidance).  |

### `bash.patterns`: permission policy

`bash.patterns` is for commands that must be allowed, confirmed by a person, or refused regardless of whether another tool could perform the work. Rules are ordered; the first matching rule wins. Each rule has a `match` glob and an `approval` value of `allow`, `prompt`, or `deny`. Whitespace runs in both the glob and the command collapse to a single space before matching, so a newline in a glob matches any whitespace (`"*\n*"` behaves like `"* *"`).

```yaml
bash:
  patterns:
    - match: "git *"
      approval: allow
    - match: "curl *"
      approval: prompt
    - match: "rm -rf *"
      approval: deny
```

- `deny` stops the call before `BashTool.execute()` runs, including in `yolo` mode.
- `prompt` displays an approval request. Only an accepted request proceeds to `BashTool.execute()`.
- By default, `allow` can lower the approval tier for a simple command, but cannot approve a compound command. For example, `match: "git *"` does not approve `git status && rm -rf build`.
- With `bash.allowCompoundCommands: true` (default `false`) and a configured POSIX shell, literal `&&` chains are evaluated per command. Every segment needs an `allow` rule to allow the chain; an unmatched segment retains normal exec-tier approval. Segment rules remain first-match-wins, any segment or chain-wide deny wins, and prompts are retained. Expansions, other shell operators, and critical command patterns do not gain an allow bypass.
- `deny` and `prompt` check the complete command and each shell command segment (first matching restriction per segment, with `deny` taking precedence over `prompt` across segments). A rule such as `match: "rm -rf *"` therefore catches `cd /tmp && rm -rf build` and `curl http://example.com; rm -rf build` even when `curl *` matches an earlier `prompt` rule. Operator `deny` rules in `Settings.grantAuthority()` also outrank project-layer rules.
- Both `bash.patterns` and `bashInterceptor.patterns` support [path-scoped entries](../settings.md#path-scoped-arrays) (`{ path, patterns: [...] }`), allowing repository-specific command rules to live directly in `~/.omp/agent/config.yml`.
- Leading `KEY=VALUE` assignments on `allow` rules are stripped only when the variable name exactly matches an entry in `bash.allowedEnvVars` or the rule's optional `env: [...]` list (no wildcards). `deny` and `prompt` rules check segments with and without leading bare `KEY=VALUE` assignments, so `FOO=1 rm -rf build` still hits `match: "rm -rf *"`. Wrapper commands such as `env FOO=1 rm -rf build` are not unwrapped.
- A line made only of [tool commands](#tool-commands) runs no program, so `bash.patterns` (and critical command patterns) are not matched against it: the text after a tool name is that tool's arguments. Gate those tools with `tools.approval.<tool>` instead. A line that mixes tool commands with any other command is checked as usual.
- Project (`.omp/config.yml`) and `--config` overlay `bash.patterns` lists are prepended ahead of the global `config.yml` list, so repository-local rules extend your global policy without replacing it.

Use this setting for safety and user control. It remains useful for commands with no appropriate replacement tool, such as destructive removal, network access, deployment scripts, or project-specific scripts.

### `bashInterceptor.patterns`: dedicated-tool routing

`bashInterceptor` is an opt-in routing layer (`bashInterceptor.enabled` defaults to `false`). It is for commands that are technically valid Bash but are better expressed through an available dedicated tool. Each pattern is a regular expression and includes the name of that replacement tool and the explanation shown to the model.

```yaml
bashInterceptor:
  enabled: true
  patterns:
    - pattern: '^\s*(cat|head|tail)\s+'
      tool: read
      message: "Use the read tool instead; it handles binary files and provides better context."
    - pattern: '^\s*(grep|rg)\s+'
      tool: grep
      message: "Use the grep tool instead; it respects .gitignore and returns structured results."
```

An interceptor rule only applies when its `tool` is available in the current session. If `read` is disabled, a `cat` rule targeting `read` does not block the Bash call. This makes the interceptor a best-effort capability preference rather than an execution-security boundary.

The built-in default rules route common operations such as `cat` to `read`, `rg` to `grep`, in-place `sed` to `edit`, shell redirection to `write`, and unmanaged services/watchers to named `bash` service mode. See `DEFAULT_BASH_INTERCEPTOR_RULES` in `packages/coding-agent/src/exec/settings.ts` for the complete list. Project and `--config` overlay `bashInterceptor.patterns` entries are prepended ahead of the global list (or `DEFAULT_BASH_INTERCEPTOR_RULES` when the global config leaves `bashInterceptor.patterns` unset). A global list of only path-scoped entries keeps the built-in rules after its own, so prepending onto it keeps them too.

The Perl rule looks for `-i` in the interpreter's leading switches, including clusters such as `-lpi`. Perl program text, script arguments, and operands after `--` do not count as switches.

For compatibility with existing custom regexes, the interceptor always checks the complete original command first. It then checks raw, flat command fragments separated by unquoted and unescaped `&&`, `||`, `;`, `|`, `&`, or newlines. It also checks fragments after leading environment assignments are removed:

```bash
git add file && git commit -m "message"
GIT_AUTHOR_NAME=Dev git commit -m "message"
```

An anchored rule such as `^\s*git\s+commit\b` can therefore match the `git commit` command in both examples. A stage that consumes another command's stdout through an unquoted `|` or `|&` (for example `grep x` in `printf 'x\n' | grep x`) is **not** treated as an interception candidate: it reads piped stdin, which the path-based dedicated tools cannot supply, so only a standalone or first-stage command is matched. Blank and comment-only continuation lines after the pipe preserve that context. Quoted, escaped, and commented text is not treated as a command. Heredocs, parameter expansion, command substitution, backticks, grouping, and malformed quoting retain only the complete-command check; the interceptor deliberately does not attempt to become a full shell parser.

### Evaluation order and interaction

For a `bash` tool call, `ExtensionToolWrapper` (`packages/coding-agent/src/extensibility/extensions/wrapper.ts`) and `BashTool.approval` (`packages/coding-agent/src/tools/bash.ts`) evaluate interceptor, deny, and approval rules in this order:

1. **Pre-emit `resolveApproval` (`deny` short-circuit)**:
   1. **`bashInterceptor.patterns`** (when `bashInterceptor.enabled` is `true`): tests both the raw command and the command after a leading `cd <dir> &&` (skipping `tool: "bash"` rules when `name` is set, and skipping rules whose replacement `tool` is not active in the session). A match immediately resolves to `policy: "deny"` (`source: "tool"`).
   2. **`bash.patterns` `deny` rules**: evaluates operator-authority (`Settings.grantAuthority()`) and session `bash.patterns` (whole command and compound segments). Any matching `deny` immediately resolves to `policy: "deny"`.
   3. **User per-tool `deny`**: `tools.approval.bash: deny` resolves to `policy: "deny"` (`source: "user"`).
2. **Extension `tool_call` handlers and preflight rules**: extensions may block execution or rewrite `params` into `effectiveParams`.
3. **Post-emit `resolveApproval` on `effectiveParams`**: re-runs step 1 against `effectiveParams` in case an extension handler modified the command, and checks `tools.restrictedFolders`. Any `deny` throws immediately.
4. **`toolInterceptor.rules` (`pattern` + batched `judge` `question` rules)**: when `toolInterceptor.enabled` is `true`, evaluates rules matching `"bash"` on `effectiveParams` (in ACP sessions, also checked on raw inputs before `requestPermission`). Rules with `whenPolicy: prompt` are skipped if the call is already permitted without a prompt (for example, matched by a `bash.patterns` `allow` rule or an active session grant). Surviving `question` rules use `pattern` (if present) as a `0ms` prefilter, batch their questions into a single `judge` model request, and deny before any user prompt when `P(yes) >= threshold` (default `0.7`).
5. **Policy and tier resolution**: if not denied or intercepted, the non-deny decision from step 3 determines whether to prompt:
   1. **`tools.restrictedFolders`**: touching a restricted folder forces a per-call `prompt` (`source: "restriction"`), overriding modes, policies, and cached grants.
   2. **Explicit tool override (`override: true`)**: a `bash.patterns` `prompt` rule sets `policy: "prompt"` and forces a prompt even in `yolo` mode, whereas a `CRITICAL_BASH_PATTERNS` match sets `override: true` without `policy: "prompt"` and forces `prompt` in all modes except `yolo`.
   3. **Explicit user policy (`tools.approval.bash`)**: `allow` or `prompt` overrides the mode tier comparison.
   4. **Approval mode vs. tier**: a `bash.patterns` `allow` match lowers the call's tier from `exec` to `write` (`policy: "allow"`); unmatched commands stay at tier `exec` and are compared against `tools.approvalMode` (`yolo`, `write`, `always-ask`, `always-ask-cached`).
6. **Interactive user approval prompt**: shown only when step 5 requires a prompt (never for calls refused by `bashInterceptor`, `bash.patterns` `deny`, `tools.approval.bash: deny`, or `toolInterceptor`).
7. **`BashTool.#execute` runtime guards**: re-checks `bashInterceptor` as a defense-in-depth guard for direct callers and enforces `bash.gitGuard` in the shell engine.

Choose the setting by the desired outcome:

- Use `bash.patterns` when the question is **whether the command may execute** (`allow`, `prompt`, `deny`).
- Use `bashInterceptor.patterns` (fast regex) or `toolInterceptor.rules` (regex + `judge` questions across tools) when the question is **which tool or pattern the model should use instead**.

## Flow

1. `BashTool.execute()` in `packages/coding-agent/src/tools/bash.ts` reads `command`. A `name` selects supervised service mode (through the user's shell and launch broker); normal Bash execution defaults `timeout` to `300`.
2. It hoists a leading `cd <path> && ...` into the working directory and strips that prefix from `command`.
3. Without `name`, a nonblank `notify` counts as `async: true`. If either is requested while `async.enabled` is off, it throws `ToolError` before any execution; so does a `notify` regex that does not compile, with or without `name`.
4. If `bashInterceptor.enabled` is on, `checkBashInterception()` runs against both the original command and the `cd`-stripped command. For each form, configured regexes still check the complete input first, then each flat command separated by unquoted/unescaped `&&`, `||`, `;`, `|`, `|&`, `&`, or newlines (excluding stages that consume piped stdin from `|` or `|&`, including across blank/comment continuations), followed by versions of those fragments without leading `NAME=value` assignments. A matching enabled rule throws before execution.
5. When `worktree.clone` is enabled, recognized literal `git worktree add` commands are rewritten to the clone-backed worktree helper. GitHub cache invalidation then runs. A per-run `InternalUrlFilesystem` is injected into the native shell so `scheme://` paths resolve at operation time.
6. A hoisted host directory resolves against `session.cwd` and `fs.stat()` verifies it is a directory; a URL directory is checked through the URL filesystem and handed to the shell as-is (service and PTY modes refuse it).
7. Named services dispatch before finite-command timeout handling, default PTY to `true`, and use `ready.timeout` only for readiness. A `notify` regex travels in the service's launch spec: the broker feeds the service's output to the same `OutputNotifier` a job uses and sends each batch to the owner's connection as a `daemon-notify` event (`packages/coding-agent/src/launch/broker.ts`), which `services.ts` queues on the owning session. For finite commands, `timeout: 0` disables the deadline; otherwise `clampTimeout("bash", requestedTimeoutSec, tools.maxTimeout)` applies a positive global ceiling, then `TOOL_TIMEOUTS.bash` (`min: 1`, `max: 3600`). Clamping adds a notice line.
8. Execution path splits:
   1. `async: true` or `notify` -> `#startManagedBashJob()` registers a session async job and returns immediately. With `notify`, the job feeds its output to an `OutputNotifier` (`packages/coding-agent/src/async/notify.ts`), which sends matching lines through the session's `openAsyncNotify` channel.
   2. Non-PTY with `bash.autoBackground.enabled`, an async job manager below its running-job cap, and no client-terminal bridge available (the bridge wins when both apply) -> starts a managed job, waits up to `min(thresholdMs, max(0, timeoutMs - 1000))` when a deadline exists, and either returns the completed result or converts the run into a background job.
   3. Non-PTY client-terminal bridge, when the session advertises terminal capability and `pty` is false -> creates a remote terminal, streams/polls current output, and releases the terminal after completion.
   4. Otherwise runs foreground execution.
9. Foreground non-PTY without client terminal calls `executeBash()` from `packages/coding-agent/src/exec/bash-executor.ts`; that path performs direnv/devenv preflight itself.
10. Foreground PTY and client-terminal paths run the same direnv preflight in `BashTool` before dispatch. With `bash.direnv: "auto"` (the default), an allowed `.envrc` may merge environment changes into the command; `"off"` disables this. `bash.direnvLoadTimeoutMs` defaults to `30_000`, and a positive command timeout also bounds the preflight.
11. Local non-PTY and PTY paths allocate an output artifact first when `session.allocateOutputArtifact` is available. The artifact path/id are passed into the sink so large output can spill to disk.
12. `executeBash()` loads shell settings, optional shell snapshot, and shell minimizer settings, then runs via a persistent native `Shell` session or one-shot `executeShell()`. `docs/bash-tool-runtime.md` covers that path in detail.
13. `runInteractiveBashPty()` creates a `PtySession`, overlays an xterm-backed console UI, forwards user key input into the PTY, captures output through `OutputSink`, and kills the PTY on dismiss/dispose.
14. Client-terminal bridge mode calls `session.getClientBridge().createTerminal(...)`, emits `terminalId` updates, polls output until exit/timeout/abort, maps a signal exit to `128` plus the signal's number (SIGTERM gives `143`) only when the exit code is absent (a supplied exit code is kept, and a signal name the OS table does not contain gives `128` alone), and releases the handle in `finally`.
15. On completion, `#buildCompletedResult()` formats `(no output, exit code 0)` or `(no output)` when needed, attaches truncation metadata from the output summary, appends wall-time/timeout/exit notices, and re-checks unfinished status before returning.
16. Local, PTY, and client-terminal timeout outcomes become `isError` results with `details.timedOut`. Client-terminal allocation/polling races the deadline; on timeout, late allocations are cleaned up or the live terminal is killed before a bounded final output read. Cancellation and missing exit status still throw.

## Modes / Variants

1. Foreground non-PTY local
   - Default path when no client terminal bridge is available.
   - Uses `executeBash()`.
   - Streams tail-only updates through `streamTailUpdates()` and `TailBuffer(DEFAULT_MAX_BYTES)`.
2. Foreground non-PTY client terminal
   - Used when `session.getClientBridge()?.capabilities.terminal` is true, `createTerminal` exists, and `pty` is false.
   - Streams current terminal output via polling updates with `details.terminalId`.
   - Enforces the same timeout and abort behavior, then releases the terminal handle.
3. Foreground PTY
   - Requires `pty: true`, UI context, and `PI_NO_PTY !== "1"`.
   - Uses `runInteractiveBashPty()` and a `PtySession` overlay.
   - Supports interactive input; `Esc` kills the session from the overlay.
   - While the program waits on keys, the run shows as blocked on the user (title `!`, OSC 7501 `blocked`), and each new wait sends a `Console waiting for input` terminal notification unless `pty.notify` is `off` or keys were sent to the console in the last 10s. `PtySession.awaitsInput()` decides: terminal echo off (password prompts, full-screen programs) on every Unix; on Linux, also a foreground process blocked in `read` on the terminal (`/proc/<pid>/syscall`). Where it cannot tell (macOS and Windows line prompts, an uninspectable setuid process on Linux), 2s of silent output with the cursor after text counts as a prompt.
4. Explicit background job
   - Requires `async: true` or `notify`, and `async.enabled`.
   - Registers a job with `session.asyncJobManager` and returns `{ state: "running", jobId }` immediately. `timeout: 0` leaves the job without a tool-imposed deadline.
5. Auto-backgrounded non-PTY job
   - Requires `bash.autoBackground.enabled`, no PTY/client-terminal bridge, and an async job manager below its running-job cap.
   - Starts like a foreground managed job, then backgrounds it when it outlives the wait window; at capacity, Bash falls back to direct foreground execution.
6. Named supervised service
   - Requires `launch.enabled` and an active Bash tool; `async: true` and any supplied `timeout` are incompatible and ignored with a notice.
   - `notify` reports the service's matching output while it runs, up to 30 notices per start; starting it again re-arms it. A broker left running by an older omp starts the service and ignores the regex; the result then says `Ignored notify: …` instead of confirming it.
   - Runs through the launch broker with project-unique `name`, the configured shell environment plus the session identity, PTY defaulting to `true`, and optional readiness conditions. Reusing a live name restarts it with the new spec.
   - Readiness waits for all supplied log/port conditions, service exit, or timeout. `ready.log` is a Unicode multiline regex over accumulated output: `^` and `$` match line boundaries, including after earlier startup output, and matches may span output chunks. `$` also matches at the end of the output received so far, so an anchored pattern can match a line the service has not finished writing (this lets prompts without a trailing newline match). Inspect with `read proc://<name>`.
7. Intercepted command
   - No subprocess created.
   - Returns a `ToolError` pointing the model at the dedicated tool or named service mode.

## Side Effects

- Filesystem
  - Validates the hoisted working directory with `fs.stat()`.
  - May allocate and write artifact files for full local output (`bash`) and minimizer-preserved raw output (`bash-original`).
  - `scheme://` paths are served per operation by `InternalUrlFilesystem`: file-backed schemes redirect to their backing files (writes only for mutable file-written schemes such as `local://`, within the approved tier); rendered resources are read-only; `realpath`/`readlink` print the physical backing path of file-backed URLs.
  - A redirect to a handler-written URL (`: > proc://<id>/kill`, `echo hi > agent://<id>`, `cfg://`, `ssh://`, …) opens a write-only handle; on close its bytes (UTF-8 only) reach the scheme's handler as one write, as with the `write` tool. The handler's answer (or refusal reason) is appended to the result as a notice; a refusal also fails the close, so the command exits non-zero. Appends (`>>`) are refused except for the `proc://`, `out://`, and `agent://` channels that hold no content, since a handler write replaces its target.
  - A redirect to `out://` (`printf '…' > out://`) opens a write-only handle; on close its text becomes a reply shown to the user as assistant prose after the call. Replies ride every progress frame and the result as `details.replies`, so the transcript draws each once, live and on rebuild. They are accepted only while the call waits on the command (a backgrounded job's writes fail), and a reply past 64 KiB fails with `EFBIG` and is dropped whole.
- Subprocesses / native bindings / client terminal
  - Non-PTY local execution uses native shell execution via `@oh-my-pi/pi-natives` (`Shell.run()` or `executeShell()`).
  - PTY uses native `PtySession.start()`.
  - Client-terminal mode delegates process execution to the connected client terminal capability.
  - Named services run in the project-scoped launch broker and retain logs/status for `proc://`.
- Session state
  - Reads session settings for async, auto-background, interceptor, direnv, global timeout cap, tool availability, and shell configuration.
  - Registers jobs with `session.asyncJobManager` for explicit/auto background runs.
  - Uses `session.getSessionId()` to isolate shell reuse and async session keys.
  - Uses `session.allocateOutputArtifact()` for spill files.
  - Invalidates `github-cache` rows before execution when the command contains a mutating `gh issue`/`gh pr` subcommand, so later `issue://`/`pr://` reads see post-mutation state (`invalidateGithubCacheForBashCommand`).
- User-visible prompts / interactive UI
  - PTY mode opens a TUI overlay titled `Console` and forwards input to the PTY.
  - Background start messages note that the result is delivered automatically; use `wait` only when there is no other work.
- Background work / cancellation
  - Async and auto-background jobs continue after the initial tool return, until completion, cancellation, or their deadline (unless `timeout: 0` disabled it).
  - Cancellation aborts the native run; PTY overlay dismissal also kills the PTY.
  - Every run sets `OMP_BASH_SESSION=<session id>@<omp pid>`. Descendants inherit it even across reparenting and `setsid` unless they clear it; self-managed daemons should clear it when spawning. A different live omp opening the same session leaves the original owner's processes alone. The shells also report held processes whose environment macOS hides. With `bash.reapBackground` on (the interactive default), the main agent sees one reminder per unmatched background process, but the reminder is not authorization to adopt or kill another tool's daemon. At session end, unregistered `&` processes are reaped; `nohup` processes already survive without registration.

## Limits & Caps

- Default timeout: `300s` (`TOOL_TIMEOUTS.bash.default` in `packages/coding-agent/src/tools/tool-timeouts.ts`).
- `timeout: 0` disables the command deadline; a positive `tools.maxTimeout` caps it instead.
- Positive timeout clamp: `tools.maxTimeout` is an optional global ceiling (`0` means no global ceiling), followed by the Bash `1..3600s` range.
- Auto-background default threshold: `60_000ms` (`cfgBashAutoBackgroundThresholdMs`, `bash.autoBackground.thresholdMs`, in `packages/coding-agent/src/exec/settings.ts`), further capped to `max(0, timeoutMs - 1000)` when a deadline exists; a disabled deadline leaves the threshold uncapped.
- Non-PTY tool execution passes its positive timeout to the native run, which owns deadline enforcement. A host-side watchdog waits `max(1_000, timeoutMs) + 5_000ms` for native cancellation/output draining; if it wins, the result warns that output may be incomplete and quarantines the persistent session. `timeout: 0` arms neither deadline nor watchdog (`packages/coding-agent/src/exec/bash-executor.ts`).
- Streaming-update tail cap: `50 * 1024` bytes (`DEFAULT_MAX_BYTES` in `packages/coding-agent/src/tools/streaming-output.ts`). The local executor's result sink defaults to the same byte budget and preserves an initial head window (`tools.artifactHeadBytes`, default 20 KiB) alongside the rolling tail; set that setting to `0` for tail-only retention.
- Result postprocessing uses `tools.artifactSpillThreshold` (default 50 KiB) and head/tail windows (both default 20 KiB). The final Bash boundary also applies the spill threshold plus 2 KiB of notice slack. `tools.outputMaxColumns` defaults to a 768-byte per-line cap for streaming output.
- Streaming callback throttle in `executeBash()`: `50ms` between `onChunk` calls when streaming is enabled.
- `notify` (`packages/coding-agent/src/async/notify.ts`): a 200 ms batching window; `50` lines per notice, each cut to 400 characters, further matches only counted; blank lines never match. A job may send `30` notices in quick succession and regains one every 20 s, as its deadline ends it; a service, which has no deadline, gets `30` per start and regains none. The notice that spends the last one is marked `stopped` and no later match is reported, while the process keeps running. Starting a service again re-arms it.
- TUI collapsed preview: `10` visual lines (`DEFAULT_TERMINAL_PREVIEW_LINES`) when rendered inline in the agent UI; this is a renderer cap, not a tool output cap.

## Errors

- Input validation:
  - async requested while disabled -> `ToolError("Async bash execution is disabled...")`.
  - missing async job manager -> `ToolError("Background job manager unavailable for this session.")`.
  - invalid `notify` regex -> `ToolError("Invalid notify regex: ...")`; a session that cannot take the notices (advisors, SDK tool sessions without `openAsyncNotify` for jobs or `queueServiceNotify` for services) -> `ToolError("notify is unavailable in this session.")`. Neither starts the command.
  - missing/bad hoisted `cd` directory -> `ToolError("Working directory does not exist: ...")` or `ToolError("Working directory is not a directory: ...")`.
- Interceptor:
  - matched command -> `ToolError` with `Blocked: <rule.message>` and the original command.
  - invalid interceptor regexes are silently skipped by `compileRules()`.
- Internal URL filesystem:
  - failures surface inside the command as errno results: missing entries `ENOENT`, writes to immutable schemes, non-write mutations (`rm`, `mkdir`, …) of handler-owned schemes, and `out://` writes when `out.enabled` is off `EROFS`, appends to replace-only handler URLs and non-UTF-8 handler payloads `EINVAL`, oversize `out://` replies `EFBIG`, schemes above the approved tier `EACCES`, cross-scheme renames/links `EXDEV`, containment escapes `EACCES`. External programs started in a URL working directory fail instead of running on the host.
- Execution:
  - non-zero exit -> returned tool result marked `isError`, with `details.exitCode` and text ending in `[exit code <n>]`.
  - missing exit code -> thrown `ToolError` with `[missing exit status]`.
  - timeout -> local, PTY, and client-terminal execution return an `isError` result with `details.timedOut: true` and a timeout notice. Managed background execution records it as a failed job.
  - user abort -> `ToolAbortError` when the caller signal is aborted.
- Artifact allocation/save failures in `saveBashOriginalArtifact()` do not fail the command. Sink artifact failures also permit execution to continue, but return `artifactError` metadata and an incomplete-capture notice instead of advertising an incomplete artifact as full output.

## Notes

- `strict = true` is set on `BashTool`; `concurrency` is resolved per call: `pty: true` is `"exclusive"` (it takes over the terminal UI), everything else is `"shared"`, so multiple non-pty bash calls in one assistant message run in parallel. When parallel calls overlap on the same shell session key, the first owns the persistent `Shell`; the rest run in one-shot forks of it, whose shell state carries back into the persistent `Shell` when they end (see `shellSessionsInUse` and `Shell.adopt()` in `bash-executor.ts`).
- A bare `skill://<name>` is the skill directory for shell operations; its instructions are `skill://<name>/SKILL.md`.
- `checkBashInterception()` blocks only when the matching rule's `tool` name is present in `ctx.toolNames`; missing tools disable their corresponding rule.
- Interceptor configuration syntax is unchanged. It handles common flat command lists, not full shell parsing: heredocs, parameter expansion, command substitution, backticks, grouping, and malformed quoting only receive the existing whole-input check. This is best-effort routing toward dedicated tools, not a security boundary.
- `bash.direnv` defaults to `"auto"` and honors direnv's allow list; an unallowed `.envrc` is not executed. Set it to `"off"` to bypass preflight. `bash.direnvLoadTimeoutMs` controls the cold-load budget.
- Default interceptor rules come from `DEFAULT_BASH_INTERCEPTOR_RULES` in `packages/coding-agent/src/exec/settings.ts`:
  - `cat|head|tail|less|more` -> `read` (not `cat` that sends stdout to a file or reads a heredoc, such as `cat > f` or `cat 2>err > f`)
  - `grep|rg|ripgrep|ag|ack` -> `grep`
  - `find|fd|locate` with name/type/glob flags -> `glob`
  - `sed -i`, `perl -i`, `awk -i inplace` -> `edit`
  - `echo|printf|cat` whose stdout goes to a file (`echo x > f`, `cat > f`, `cat 2>err > f`, `cat <<EOF > f`) -> `write`; redirects of other fds (`2>err.log`), fd duplication, `/dev` sinks and redirects after `;`, `&&`, `|` or a newline do not count
- PTY mode is ignored in non-UI contexts and when `PI_NO_PTY=1` (gated by `canUseInteractiveBashPty()`); the tool falls back to non-PTY execution and appends a `[pty unavailable; ran without]` notice.
- Non-PTY runs layer `NON_INTERACTIVE_ENV` via `buildNonInteractiveEnv()`; PTY runs instead get the shell spawn environment (`getShellConfig().env`) minus `GIT_EDITOR`, `GPG_TTY`, `CI`, and `NO_COLOR`, then `TERM=xterm-256color`, then any direnv-provided values, which win.
- When the shell minimizer rewrites output inside `executeBash()`, the visible output is replaced with minimized text and a `[raw output: local://<id>.log]` footer may be appended if `onMinimizedSave` persisted the original text.
- For executor internals that are not tool-specific — shell session reuse keys, snapshots, prefix handling, and native timeout behavior — see `docs/bash-tool-runtime.md`.
