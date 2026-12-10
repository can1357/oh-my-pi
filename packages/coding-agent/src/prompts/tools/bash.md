Persistent bash 5.3.
Each call starts in the session cwd with `set -e` off{% if hasPty %}; `pty` = interactive{% endif %}.
Internal URIs work as paths for builtins/coreutils, redirects, globs.
In-process builtins, ahead of PATH: {{ builtins | join(", ") }}.
Run finite commands directly (default deadline {{defaultTimeoutSec}}s). Need the foreground back immediately? Use `cmd &`. Each surviving shell job gets a `proc://` ID; `nohup`/`disown` do not hide it.
{% if strictJobScope %}Unnamed work needs a finite deadline here, including `&`; set `timeout` for long jobs.{% else %}An omitted `timeout` limits the foreground command, not the children it leaves. Supply a positive `timeout` for a finite background job; `0` removes the deadline unless `tools.maxTimeout` caps it.{% endif %}
`notify` reports matching output lines once backgrounded; it does not background a call. Match only lines you'd act on: too many matches switch it off.
Don't trunc output by habit, result will be summarized and saved as an artifact.
{% if approvalPatternsActive %}
`bash.patterns` allow rules auto-approve only one plain, parseable command. These force a prompt: unquoted `|`, `;`, `&`, `<`, `>`, `(`, `)`, `{a,b}`, `#` comments or line breaks; `$` expansions (`$VAR`, `${…}`, `$(…)`, `$((…))`) or backticks outside single quotes; a `!`/`time` prefix; a glob in the command name{% if allowCompoundCommands %}. Exception: a one-line `&&` chain of literal commands that each match an allow rule (no globs, leading `~`, `cd`/`export`/other shell-state builtins, or `sh`/`env`/`sudo`-style wrappers){% endif %}. `$'…'` counts as literal. Prefer separate or parallel calls over pipes, loops and redirects; pass multi-line text single-quoted, not via heredoc or `$(…)`.
{% endif %}
{% if hasLaunch %}
Long-lived services:
- Use `name` for a supervised server, `ready` to await startup. No command `timeout`; pty defaults true.
- Named services run the embedded shell in a separate process: built-in utilities remain available, but session commands such as `o2ctl` and mounted tools do not. To stop a service, use a separate `write` to `proc://<name>/kill`.
- ready needs log regex or port (both if given); host defaults localhost, ready.timeout 30s.
- `notify` (regex) sends each matching output line as a follow-up while the service runs.
{% if canManageServices %}
- Run `o2ctl services` in a separate ordinary embedded bash call, not inside the service command.
- `o2ctl services add <name> <pid|%job>` adopts a job you intentionally backgrounded. NEVER adopt another tool's self-managed daemon.
- `o2ctl services list`, `status <name>`, `logs <name> [--lines N]`, `restart <name>`, `stop <name>`, `detach <name>` (unregisters an adopted service without stopping it).
{% endif %}
{% endif %}
{% if hasMcpMount %}
MCP servers (ephemeral, this session):
- `o2ctl mcp mount <name> -- <cmd> [args]` (stdio; `--cwd`, `--env K=V`) or `--url <url> [--header 'K: V'] [--token T]`; `--replace` swaps a mount. Its tools are announced once mounted. An OAuth server opens its login page for the user; the call waits for the login.
- `o2ctl mcp mount <name>` connects a configured but disabled server; `o2ctl mcp unmount|status|reconnect <name>`, `o2ctl mcp list`.
{% endif %}
{% if timedPromotion %}
Non-`pty` commands still running after {{autoBackgroundSeconds}}s (or 1s before the deadline, if sooner) return a job ID unless the job cap is full.
{% endif %}
Need a job's outcome? Use `wait`, not `sleep; tail` or `while pgrep`. A build lock? Run the build; let it wait on the lock.
