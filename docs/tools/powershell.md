# PowerShell

Windows includes an opt-in native PowerShell tool. It is disabled by default; enable it with `powershell.enabled: true`. When enabled, the PowerShell tool and interactive `!` commands run as native, freshly started PowerShell processes that share session-scoped working-directory and environment state.

```yaml
powershell:
   enabled: true
shell:
   default: auto # auto | powershell | bash | configured
   powerShell:
      edition: auto # auto | 7 | 5.1
      allowedDirectories:
         - C:\Users\operator\approved-worktrees
```

## Shell selection and defaults

`omp shell` has its own backend selection. On Windows, `auto` can select PowerShell even when the model tool and `!` integration are disabled. To choose a backend for one launch, pass `--backend powershell` or `--backend bash`. Use `shell.default` to set the default backend:

- `auto` (the default): an explicit `shellPath` remains authoritative. Otherwise Windows tries native PowerShell before falling back to bash; non-Windows uses bash.
- `powershell`: require native PowerShell on Windows.
- `bash`: use the existing bash backend.
- `configured`: require the explicitly configured `shellPath` without reinterpreting it.

`shell.powerShell.edition` defaults to `auto`, which prefers PowerShell 7 (`pwsh`) and falls back to Windows PowerShell 5.1 (`powershell.exe`). The 5.1 lookup first uses `powershell` on `PATH` and then the canonical `System32\WindowsPowerShell\v1.0\powershell.exe` path. Selecting `7` or `5.1` disables fallback to the other edition.

When omp opens 5.1, the process rebuilds its default module search path if the incoming `PSModulePath` matches the parent's. An explicit child override with a different value is preserved. [Microsoft's PowerShell module path documentation](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_psmodulepath?view=powershell-7.6)

`shell.powerShell.allowedDirectories` defaults to an empty list. It is operator-only and adds roots in which a PowerShell working-directory change may persist; project settings cannot widen that approval.

The model-facing tool takes a required `command` string and an optional `timeout` in seconds. An omitted timeout defaults to 300 seconds. Nonzero values are capped first by a positive `tools.maxTimeout` and then clamped to 1–3600 seconds. `timeout: 0` disables the command deadline unless a positive `tools.maxTimeout` is set. `tools.maxTimeout` defaults to 0 (no global cap).

## Process and session behavior

Each invocation starts a fresh PowerShell process. PowerShell variables, functions, aliases, imported modules, and direct `$env:` assignments do not carry into the next invocation. Calls in one session are serialized so working-directory and environment changes apply in order.

The working directory is tracked across invocations:

- A successful command that ends in an approved filesystem directory persists that canonical directory to the next call.
- A directory change outside the approved roots, or to a non-filesystem location, resets the next call to the project root.
- When an approved directory change is followed by failure, cancellation, or timeout, the next call keeps the previous valid directory.
- If an operator-approved directory is revoked, the session revalidates the current directory and resets it to the project root when necessary.

Set `shell.powerShell.maintainProjectWorkingDirectory: true` to start each foreground call at the project root. `CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR=1` also enables this mode when the OMP setting is absent. An explicit OMP setting takes precedence.

On Windows PowerShell 5.1, `>` and `>>` default to UTF-8. `Out-File -Encoding` can still select another encoding. An isolated, literal search or Git comparison can report exit code `1` as an informative outcome. Other completed foreground scripts report an unhandled final native failure, and an explicit PowerShell `exit` supplies the process status.

Use the explicit commit helpers for session-scoped environment changes:

```powershell
Set-OmpEnvironment -Name EXAMPLE -Value value
Remove-OmpEnvironment -Name EXAMPLE
```

A helper commits its record before returning, so a later failure, nonzero exit, cancellation, or process crash in the same invocation does not roll it back. Plain `$env:EXAMPLE = "value"` still affects only the current fresh process. Environment names are matched case-insensitively as Windows does; a later record wins, and a removal masks an inherited variable.

## `session_start` environment initialization

On Windows, the initial `session_start` event includes `powerShellEnvironmentFile` when native PowerShell execution is enabled. The property is absent when PowerShell is disabled or the session is not on Windows. The file is session-private, temporary, and intended only for trusted extension or hook code. Extensions and hooks run with omp's privileges; this mechanism is not a sandbox and does not make untrusted code safe.

The file is UTF-8 JSONL data, not PowerShell source. Append one complete JSON object per line:

```jsonl
{"v":1,"op":"set","name":"OMP_EXAMPLE","value":"enabled"}
{"v":1,"op":"remove","name":"OMP_LEGACY"}
```

A `set` record has exactly `v`, `op`, `name`, and `value`; a `remove` record has exactly `v`, `op`, and `name`. `v` must be `1`, names and values must be strings, and empty string values are allowed. Values may contain Unicode and newlines but not NUL. Names must be nonempty, must not contain `=` or NUL, and must not use reserved drive bookkeeping names, the environment policy controls `CLAUDE_ENV_FILE`, `BASH_ENV`, `ENV`, or `PSEXECUTIONPOLICYPREFERENCE`, or names beginning with `OMP_POWERSHELL_ENV_` or `PI_POWERSHELL_ENV_`.

Each line is validated independently. Valid records are applied in file order; blank, malformed, version-mismatched, or otherwise invalid lines are skipped without invalidating valid neighbors. omp parses the file as data and never sources, dot-sources, or evaluates it as PowerShell. Hooks must do the same: never execute the file or treat its contents as script.

A trusted hook can append records directly during `session_start`:

```ts
import * as fs from "node:fs/promises";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function powerShellEnvironment(pi: ExtensionAPI): void {
	pi.on("session_start", async event => {
		if (!event.powerShellEnvironmentFile) return;
		const lines = [
			JSON.stringify({ v: 1, op: "set", name: "OMP_EXAMPLE", value: "enabled" }),
			JSON.stringify({ v: 1, op: "remove", name: "OMP_LEGACY" }),
		];
		await fs.appendFile(event.powerShellEnvironmentFile, `${lines.join("\n")}\n`, "utf8");
	});
}
```

Append complete lines rather than truncating or rewriting the file, since more than one trusted startup handler may contribute records. Write all initialization records before the startup handler returns.

While that `session_start` handler is active, child processes started through hook/extension `pi.exec` receive `OMP_ENV_FILE` pointing to the same file. A child can append the same JSONL format there. The parent hook should use `event.powerShellEnvironmentFile` directly; `OMP_ENV_FILE` is injected only into those `pi.exec` child environments. The injection ends when the handler's active scope ends, so `pi.exec` calls from later events or ordinary commands do not receive it.

After startup, omp consumes the JSONL as one-shot initialization data for that session's environment journal and deletes the temporary file. Do not store or reuse its path. The resulting journal belongs to one live PowerShell session: other sessions do not share it, the omp host process environment is not modified, and no user- or machine-scoped Windows environment variable is changed. Each later PowerShell child receives the inherited environment with the session journal applied over it. Disposing the session deletes the journal; if the journal file is deleted, the overlay is revoked for future children.

An absolute `CLAUDE_ENV_FILE` supplied before launch can also initialize an OMP PowerShell session. OMP reads up to 256 KiB of UTF-8 data once per session and accepts literal assignments such as `export EXAMPLE='value with spaces'`; the `export` or `declare -x` prefix is optional. Single-quoted text is literal even when it resembles a substitution, while unquoted or double-quoted shell expansion/control syntax makes the compatibility import invalid. An unreadable or invalid file is ignored as a whole. OMP parses the assignments as data and never sources, dot-sources, or evaluates the file. Valid OMP JSONL startup records take precedence over this compatibility import. [Claude Code environment-file reference](https://code.claude.com/docs/en/hooks#persisted-variables-in-powershell-commands)

## Claude-shaped PowerShell command hooks

On Windows, an explicitly configured extension path ending in `.json` is interpreted as a Claude-shaped PowerShell hook file:

```sh
omp --extension path\to\hooks.json
```

This JSON form is opt-in. OMP does not ambiently discover or adopt `.claude/settings.json` or another JSON hook file merely because it exists; supply the file explicitly as an extension path. Regular JavaScript and TypeScript extension discovery is unchanged.

A hook file can declare `SessionStart`, `PreToolUse`, and `PostToolUse` entries whose hooks use `type: "command"` and `shell: "powershell"`:

```json
{
	"hooks": {
		"SessionStart": [
			{
				"matcher": "startup",
				"hooks": [
					{
						"type": "command",
						"shell": "powershell",
						"command": "$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json"
					}
				]
			}
		],
		"PreToolUse": [
			{
				"matcher": "Bash|PowerShell",
				"hooks": [
					{
						"type": "command",
						"shell": "powershell",
						"command": "$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json; if ($payload.tool_input.command -match 'Remove-Item') { [Console]::Error.Write('deletion denied'); exit 2 }",
						"timeout": 30
					}
				]
			}
		],
		"PostToolUse": [
			{
				"hooks": [
					{
						"type": "command",
						"shell": "powershell",
						"command": "$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json"
					}
				]
			}
		]
	}
}
```

Only those three events are supported. Other events, hooks for another shell, and command entries with an `args` array are ignored. If no supported PowerShell command hook remains, the JSON file fails to load. The settings file is limited to 128 KiB; each event can have at most 64 entries, each entry at most 32 hooks, and each command at most 16,384 characters. A hook timeout defaults to 60 seconds and can be at most 600 seconds.

An omitted, empty, or `*` matcher matches every value. A simple comma- or pipe-separated list such as `Bash|PowerShell` is an exact literal alternative list; other nonempty matcher strings are compiled as JavaScript regular expressions. `PreToolUse` and `PostToolUse` match the canonical tool names `Bash` and `PowerShell`, so `Bash|PowerShell` covers both shell tools. `SessionStart` currently reports only the `startup` source.

Each hook command runs as PowerShell shell code in a real, freshly started `pwsh` or Windows PowerShell process. It is trusted code with OMP's privileges, not sandboxed input. OMP writes one bounded JSON event, at most 1 MiB, to the process's standard input; the event is data for the hook to parse, not code OMP evaluates. The process starts in the project directory and receives `CLAUDE_PROJECT_DIR` with that path.

The common event fields are `hook_event_name`, `session_id`, and `cwd`. `SessionStart` adds `source: "startup"`. `PreToolUse` adds `tool_name`, `tool_input`, and `tool_use_id`; `PostToolUse` adds those fields plus `tool_response`. A minimal hook reader is:

```powershell
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
```

`PreToolUse` can deny a call in two ways:

- Exit with code `2`; trimmed stderr becomes the denial reason.
- Exit with code `0` and make stdout exactly one JSON object containing either `"decision": "block"` with an optional `"reason"`, or `hookSpecificOutput.permissionDecision: "deny"` with an optional `permissionDecisionReason`.

For exits other than `0` or `2`, startup errors, or hook timeouts, OMP logs the failure. Set `onFailure: "block"` on a `PreToolUse` hook to deny the call on those failures. The default is `onFailure: "ignore"`. Exit `0` without a recognized decision leaves the call eligible. `SessionStart` runs once per session, and `PostToolUse` observes completed calls.

For a `SessionStart` hook, OMP removes inherited `OMP_ENV_FILE` and `CLAUDE_ENV_FILE` values and supplies two controlled, distinct paths. `OMP_ENV_FILE` is the session startup JSONL file described above. `CLAUDE_ENV_FILE` is a separate temporary compatibility file that accepts only literal assignments. After the hook exits, OMP parses up to 256 KiB from that compatibility file and appends the resulting `set` records to the session JSONL. Neither file is sourced, dot-sourced, or evaluated as PowerShell. `PreToolUse` and `PostToolUse` hook processes receive neither variable.

## PowerShell skill shell

A skill can opt in to author-owned PowerShell expansions with `shell: powershell` frontmatter. Executable markers are an inline bang-code span or a synthetic fence whose info string is exactly `!`:

````markdown
---
name: system-facts
description: Collect local system facts
shell: powershell
---

The location is !`Get-Location`.

```!
Get-Date
```
````

Expansion happens only while rendering an explicitly user-invoked skill. Before any command runs, OMP scans the raw author-owned `SKILL.md` body, before user arguments or template rendering, and preflights every marker through the normal `powershell` approval policy. Every marker must already resolve to `allow`; if any marker would prompt or deny, the skill invocation fails before any of them produce side effects. Rendering does not open a new interactive approval prompt.

Approved markers execute sequentially through the real registered `powershell` tool, with its normal hooks, operator policy, working directory, environment, and error handling. A marker's stdout replaces that marker in the skill body. The inserted output is data and is never rescanned, so output containing another `!` marker is not recursively executed. A failing command fails the skill invocation.

User arguments are never scanned for PowerShell markers. Markers in ordinary fenced examples, HTML comments, block quotes, indented code, or surrounding inline code are passive. The scanner is bounded to 256 KiB of skill source and 64 markers; combined inserted output is bounded to 32,768 characters.

Skills without `shell: powershell` are unchanged: any such text remains inert Markdown and executes nothing. A PowerShell skill with no executable markers is likewise a no-op. If executable markers exist but the native `powershell` tool is unavailable, the user invocation fails rather than silently executing through another shell.

## Execution policy

By default, omp starts native PowerShell processes with `-ExecutionPolicy Bypass`. This command-line setting is process-scoped: it does not write user or machine policy settings. Noninteractive tool and `!` invocations also use `-NoProfile` and `-NonInteractive`.

On Windows, trusted hooks and extensions that start `pwsh.exe` or `powershell.exe` with `pi.exec` get the same noninteractive defaults. A host `-ExecutionPolicy` argument supplied before `-Command` or `-File` takes precedence over the default.

An interactive `omp shell` PowerShell process uses `-NoLogo` and, by default, the same process-scoped `-ExecutionPolicy Bypass`. It loads PowerShell profiles unless `PI_BASH_NO_LOGIN` or `CLAUDE_BASH_NO_LOGIN` is set to a nonempty value, in which case omp adds `-NoProfile`.

Set `OMP_POWERSHELL_RESPECT_EXECUTION_POLICY=1` to omit omp's `-ExecutionPolicy Bypass` argument. Only the exact value `1` enables this opt-in. omp then does not choose an execution policy for the child; PowerShell resolves the host's effective policy instead.

Microsoft documents execution-policy precedence in this order, highest first:

1. `MachinePolicy` — computer Group Policy
2. `UserPolicy` — user Group Policy
3. `Process` — the current PowerShell process, including a command-line `-ExecutionPolicy` setting
4. `CurrentUser`
5. `LocalMachine`

Consequently, machine or user Group Policy can override omp's default process-scoped `Bypass`, while that process scope otherwise takes precedence over `CurrentUser` and `LocalMachine`. If no Group Policy applies and every scope is `Undefined`, the effective fallback is `Restricted`. Microsoft's out-of-box default is `Restricted` for Windows client systems and `RemoteSigned` for Windows Server systems. Windows PowerShell 5.1 and PowerShell 7 store and manage their execution-policy settings separately. See Microsoft's [about_Execution_Policies](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_execution_policies?view=powershell-7.6) for the authoritative policy semantics; execution policy is a safety feature, not a security boundary.

## RPC

PowerShell execution is exposed through the `powershell` and `abort_powershell` RPC methods. The existing Bash commands remain available.

## Interactive terminals and managed services

The model can request an interactive terminal with `pty: true` on hosts that support it. The PTY starts with the session's working directory and environment. Its directory changes apply only to that terminal.

With `launch.enabled` enabled, the model can supply `name` to run a long-lived PowerShell process as a managed service. `ready.log` waits for a log pattern, and `ready.port` waits for a listening port. `ready.timeout` limits the readiness wait in seconds. Use the returned `proc://<name>` address to inspect or manage the running service.

Managed PowerShell services start with the owning session's environment and can use `Set-OmpEnvironment` and `Remove-OmpEnvironment` while that session is live.

## ACP client terminals

A Windows ACP client can run native PowerShell in its terminal when it shares the agent's filesystem. To opt in, advertise terminal support and set `clientCapabilities._meta["sh.omp/sharedWindowsFilesystem"]` to `true` during `initialize`. The launcher reads the scoped environment from a private local file. The ACP request contains only the launcher arguments and working directory.

Clients without this capability use the agent's native PowerShell execution. An approved working directory can carry forward after a successful foreground ACP command. Interactive terminal requests keep their directory changes local to the terminal.

## Command approvals

The model's `powershell` tool uses the same approval prompts and tool hooks as `bash`. OMP refuses native execution when inherited Bash command restrictions cannot be enforced across the two shell languages. Those restrictions continue to apply to the Bash tool.

### Operator command rules

Set `powershell.patterns` in your operator configuration to control commands:

```yaml
powershell:
   patterns:
      - "Remove-Item *"
      - { match: "Get-Location", action: allow }
      - { match: "git status", action: prompt }
```

String rules and objects with `action: deny` are hard denies. They support `*` and normalize whitespace and command casing. An `allow` or `prompt` object compares the full command source exactly, including case and whitespace. A hard deny takes precedence over both actions. A matching prompt takes precedence over an exact allow, and higher-level tool restrictions and restricted folders continue to apply. Only operator configuration supplies these rules.

Before launch, OMP's native PowerShell analysis checks each hard deny against the full command and statically resolved invocations. With a hard deny configured, it also refuses commands whose analysis is incomplete or dynamic. This includes parse errors, truncation, unresolved literals, assignments, control flow, and invocation operators.

## Verification boundary

The runtime behavior in this document was verified locally on Windows against real `pwsh` and Windows PowerShell 5.1 processes. Non-Windows runs can exercise parser and discovery logic but skip the native integration behavior; they are not evidence of a real PowerShell runtime.

The local verification suite includes `packages/coding-agent/test/claude-powershell-hooks.test.ts`, `packages/coding-agent/test/discovery/claude-command-hooks.test.ts`, and `packages/coding-agent/test/powershell-skill-runtime.test.ts`. The hosted `windows-2025` CI job is configured to run the same native coverage, but that updated hosted workflow had not run when this documentation was written, so no hosted CI result is claimed here.
