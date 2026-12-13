Execute a native PowerShell command on Windows.

PowerShell is the preferred shell for Windows-native syntax, cmdlets, operators, quoting, object pipelines, modules, COM/WMI/CIM, .NET APIs, and native Windows commands. Use Bash only when the command is explicitly POSIX/bash-specific. Commands are PowerShell, not bash: write PowerShell directly and do not wrap it in `pwsh` or `powershell` unless a nested isolated host is specifically required.

Host selection defaults to `auto`: prefer PowerShell 7 (`pwsh`) and fall back automatically to Windows PowerShell 5.1 (`powershell.exe`) when 7 is unavailable. An operator-selected edition disables fallback to the other edition.

Process and session behavior:

- Every call starts a fresh PowerShell process; there is no persistent runspace. This is the stable execution contract, not a temporary limitation.
- PowerShell variables, functions, aliases, imported modules, and plain `$env:NAME = ...` assignments are confined to that call.
- Calls in one session are serialized so approved working-directory changes and explicit environment commits apply in order.
- Only ordinary foreground (non-`pty`) calls can persist the working directory: a successful call ending in an approved filesystem directory persists that canonical directory to the next call. Failed, cancelled, timed-out, unapproved, or non-filesystem directory changes are not persisted; the result names the directory the next call will use.
- Use `Set-OmpEnvironment -Name NAME -Value VALUE` to commit an environment variable to later calls, and `Remove-OmpEnvironment -Name NAME` to remove one. The helper commits before returning, even if the rest of the call later fails. Plain `$env:NAME = ...` remains call-local.
- `pty: true` opens an interactive console when the host supports one. Use it only for commands needing a terminal or interactive input. The console starts from a snapshot of the current approved working directory and committed environment, but directory changes inside it do not move the session working directory. If an interactive host is unavailable, the command runs without a PTY and the result says so.
- When service launch is enabled, use `name` for a long-running process. Optionally wait for a log pattern (`ready.log`) or port (`ready.port`) with `ready.timeout` in seconds. The service keeps running independently, and the result includes its `proc://` management address.

Defaults and limits:

- `timeout` is in seconds. Omitting it uses the default deadline; `0` disables the command deadline unless the operator configured a maximum tool timeout.
- An isolated literal search or Git comparison can report exit code 1 without a tool error. Scripts and compound commands retain the process status. Timeouts and cancellations are reported separately.

Prefer dedicated file/search tools when they fit.
