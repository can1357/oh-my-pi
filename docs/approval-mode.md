# Tool approval mode

Tool approval has three inputs:

1. **Tool declaration** — every tool may declare an `approval` tier:
   - `read`: reads data or updates UI-only session metadata.
   - `write`: mutates workspace/session state but does not execute arbitrary code.
   - `exec`: executes code, shells out, drives a browser, spawns agents, or performs similarly broad actions.
2. **Tool policy** — object-form declarations may set `policy: allow | deny | prompt`, optionally with `override` and a reason. This is used for argument-dependent safety/pattern rules.
3. **User policy** — `tools.approval.<toolName>: allow | deny | prompt` overrides the active mode, but cannot bypass a tool's own deny/prompt policy or a non-yolo safety override.

Tools without an `approval` declaration, and decisions without a valid tier, use `exec`. This is the safe default for unknown custom tools. MCP server tools declare `write`, regardless of their MCP annotations.

When an execute-time caller supplies neither settings nor `autoApprove`, approval resolution fails closed to `always-ask` with no user grants. A live extension wrapper can inherit its runner's session settings when context is omitted.

### Tools run as commands

A mounted tool called as a bash command is approved by its own tier and `tools.approval.<tool>` policy at dispatch time, exactly like a direct call: the gate is `ExtensionToolWrapper.execute` in `packages/coding-agent/src/extensibility/extensions/wrapper.ts`, which wraps every registry tool. The outer `bash` gate treats a line made only of tool commands as `read`, so each command then passes its own approval; any other line follows the normal `bash` approval. When a command raises a prompt while the bash call is running as a foreground-backed job, the run is promoted to a background job so the prompt can be answered while the command keeps running.

## Modes

Configure with `tools.approvalMode`:

| Mode                | Auto-approves                                          | Prompts for                 |
| ------------------- | ------------------------------------------------------ | --------------------------- |
| `always-ask`        | `read`                                                 | `write`, `exec`             |
| `always-ask-cached` | `read` without file targets, granted files and folders | file reads, `write`, `exec` |
| `write`             | `read`, `write`                                        | `exec`                      |
| `yolo` (default)    | `read`, `write`, `exec`                                | none                        |

`--approval-mode <mode>` overrides the configured mode for the session. `--auto-approve` and `--yolo` force yolo execution even when an explicit `--approval-mode` is also supplied; tool/user denies and explicit tool prompt policies still apply.

### Ask and remember (`always-ask-cached`)

Ask and remember prompts like `always-ask`, and also before a tool reads a file it has not been granted. Its prompts can remember what the call touched:

- **Approve Directory: `<folder>`** grants the folder around the call. A folder grant covers the files directly inside it, never a subfolder or anything below one. The prompt names the folder and lists its entries (directories end in `/`): the first few in the dock, up to 24 in the expanded prompt (`Ctrl+O`). Larger folders show the rest as a count.
- **Approve File** (or **Approve** for a directory or URL target) grants the exact targets.
- **Approve Once** approves this call only.

The **Remember across sessions** toggle above these answers decides where a grant lives. When it is off, the grant stays in memory for this conversation only: `/new`, a session switch, and other sessions in the same process start without it. When it is on, the grant is written to `approval-cache.db` in the agent directory and covers every later session. Hosts without the dialog (RPC, ACP, collab guests) get both lifetimes as separate choices: `Approve File`, `Always Approve File`, and so on.

- Grants record the capability tier they authorized. A write grant also covers reads of the same target; a read grant never covers a write or exec call.
- The tools that read files report the files and folders they touch: `read`, `grep`, `glob`, `ast_grep`, `find`, and the legacy `read`/`grep`/`find`/`ls` shims. A recursive search reaches below subfolders, so it needs a tree grant of its own; approving one also records the folder grant it includes. A root list such as `src;other` is keyed one root at a time.
- Other read-tier tools (`lsp`, `debug`, `github`, `todo`, …) stay auto-approved as in `always-ask`. This mode decides when you are asked; it does not sandbox reads.
- Reads of public web URLs are never gated. URLs whose host is `localhost`, a private, loopback, or link-local IP literal, a single-label name, or a `.local`/`.internal` name are gated like files. Hostnames are not resolved, so a public name that points at a private address is not detected. Internal URLs such as `local://…` are keyed by their normalized form.
- An exec or write call that reports no targets (`bash`, `eval`, `browser`, `task`, MCP tools) prompts as in `always-ask`, with the usual **Approve `<tool>` for this session** choice.
- A read of `file.ts:120-140` and a write to `file.ts` share one key: selectors are peeled, the path is resolved against the session cwd and through symlinks (including a symlinked parent of a file that does not exist yet), and on Windows case is folded.
- Grant answers appear only on prompts the mode raised. Prompts forced by a tool policy, an `override` (bash critical commands), a `tools.approval.<tool>: prompt` rule, or a pending provider safety check keep plain Approve/Deny and record nothing.
- `/forget-approvals` clears the database and every conversation's session grants for the active agent directory. Deleting rows (`DELETE FROM grants`) or the file works too; every check reads the database fresh, so no restart is needed.

## Restricted folders

`tools.restrictedFolders` lists folders where every action needs an explicit approval, whatever the approval mode (`yolo` and `--auto-approve` included) and whatever was remembered:

```yaml
tools:
   restrictedFolders:
      - ~/secrets
      - C:/work/payments
```

- A restricted folder covers itself and everything below it. A call whose targets fall inside it (`read`, `write`, `edit`, `grep`, `glob`, `ast_grep`, `find`, and any tool reporting `approvalCacheTargets`) prompts with `Reason: Restricted folder: <folder>`. A recursive search rooted above a restricted folder prompts too, because it reads into it; a one-level listing of the parent does not.
- Paths are compared like Ask and remember keys: `~` is expanded, relative entries resolve against the session cwd, symlinks are resolved, and on Windows case is folded. `/a/foo` never covers `/a/foobar`.
- A tool that names no path (`bash`, `eval`, `browser`, MCP tools, eval preludes) is matched by the directory it runs in: its `cwd` argument when it has one, else the session cwd. The command text is not parsed, so a `bash` call running outside the folder that names a file inside it does not match; use a `tools.approval.bash` policy for that.
- The prompt offers plain **Approve** / **Deny**: no session answer, no grant, and no ACP "Always allow" covers it, so every call asks again. A `deny` policy (tool or `tools.approval.<tool>: deny`) still denies.
- Without an interactive UI (print mode, headless subagents, the Cursor exec bridge) the call is refused, like any other prompt with nobody to answer it.
- The `/settings` panel edits the list as JSON under Interaction → Approvals. It is hidden when project config supplies the list, so a project value is never promoted to global config.

## User overrides

`tools.approval` is honored in every mode:

```yaml
tools:
   approvalMode: write
   approval:
      bash: prompt
      read: allow
      mcp__filesystem_delete: deny
```

For MCP tools, key the policy by the exact final registered name. The ordinary form is
`mcp__<sanitized_server>_<sanitized_tool>`. A redundant `<server>_` prefix is removed from the tool name,
so server `echo` tool `echo_it` is registered as `mcp__echo_it`. Names longer than 64 characters are
capped with a deterministic hash suffix; use the final capped name rather than the uncapped pattern. See
[MCP tool naming](./mcp-server-tool-authoring.md#naming-and-collision-domain).

The sanitizer lowercases names and retains letters, digits, and underscores. For MCP names changed by the older digit-stripping sanitizer, a legacy `deny` or `prompt` key is inherited only when no current-name policy applies; legacy `allow` is never inherited.

Resolution per tool call:

1. Evaluate `tool.approval(args)`; omitted/malformed decisions default to tier `exec`.
2. A tool-declared `policy: deny` always denies. A user `deny` is checked next and also always denies.
3. In `yolo`, an explicit tool `allow`/`prompt` policy wins; otherwise the valid user policy wins, or the call is allowed. The `override` flag alone does not force a prompt in `yolo`.
4. In non-yolo modes, an `override: true` decision allows only an accompanying tool `policy: allow`; every other non-denied case prompts.
5. Without an override, an explicit tool `allow`/`prompt` policy wins, then a valid user policy wins.
6. With no explicit policy, the active mode auto-approves or prompts by tier. In `always-ask-cached`, a call whose `approvalCacheTargets` are all granted is allowed instead.

Policy strings are trimmed and case-normalized. Invalid user values are ignored.

Approval is resolved again after extension `tool_call` handlers revise the input, against the arguments that will actually execute. When `toolInterceptor.enabled` is `true`, `toolInterceptor.rules` also run before the interactive approval prompt (after `resolveApproval` on the effective arguments) so intercepted calls are refused with guidance without prompting the user. A deny blocks execution before a prompt; a call that still requires a prompt fails rather than silently allowing it when no interactive UI is available.

## Safety overrides

A tool can force a prompt with object-form approval:

```ts
approval: { tier: "exec", override: true, reason: "Critical pattern detected" }
```

`bash` uses this for critical destructive patterns such as `rm -rf /`, fork bombs, remote-fetch-then-execute, writes to `/etc/passwd`, and host shutdown commands. It also supports configured `bash.patterns` rules: `deny` is absolute, `prompt` forces a prompt, and `allow` explicitly allows a matching simple command at the `write` tier. Operator `deny` rules (from `Settings.grantAuthority()`) cannot be overridden by project-layer `bash.patterns`. Reasons appear in the approval prompt. In `yolo`, a bare critical override is ignored, but an explicit tool/user `prompt` or `deny` policy is still enforced.
For standalone bash commands, critical detection takes precedence over matching `allow`/`prompt` pattern returns (but not `deny`), replacing them with that bare safety override. For compound lines that do not qualify for `bash.allowCompoundCommands`, `deny` and `prompt` rules resolve per tokenized segment (first-match within each segment) and combine with `deny` precedence across segments and whole-command restrictions.

`bash.allowCompoundCommands` is off by default. When enabled, it recognizes only flat chains joined by `&&` whose segments consist of literal arguments. Rules remain ordered within each segment: the first matching rule wins for that segment. Explicit restrictions are combined conservatively across the chain: any matching `deny` wins, otherwise any matching `prompt` wins. A restriction matching the complete chain but no individual segment remains a whole-chain veto.

All matching whole-chain restrictions are considered, so a later whole-chain deny overrides an earlier prompt. The opt-in requires a positively identified POSIX-quoting shell through the centralized shell classifier. Cmd, PowerShell, fish, and unknown shells retain legacy approval behavior.

These explicit chain and segment restrictions are resolved before the existing raw and canonical critical-command checks. After those checks, a chain whose segments all explicitly resolve to `allow` receives the `write`-tier allow; if any segment is unmatched, bash instead retains its standalone `exec` approval tier with no explicit policy. The generic resolver then applies `tools.approval.bash`, followed by the active approval mode, exactly as it would for a standalone command. An unmatched segment therefore prompts only when that existing tool-wide policy or mode requires it. Expansions, assignments, other control flow, redirections, globbing, newlines, malformed syntax, and shell-state-changing builtins do not qualify and retain legacy approval behavior.

This pattern policy controls approval for the `bash` tool; it is not process or filesystem containment. An approved command retains the shell's ambient filesystem, network, and subprocess access. The `eval` tool also declares the `exec` tier and can spawn a shell via subprocess, so a `bash.patterns` `deny` rule does not apply to the same command run through `eval` — under `yolo`, that `exec` call resolves to `allow`. To gate the shell `eval` can reach, add a `tools.approval.eval` policy (`prompt` or `deny`) alongside `bash.patterns`.

### Computer safety

The disabled-by-default Eval [`computer` API](./computer-use.md) chooses its tier per call:

- direct helpers (`computer.windows()`, `win.screenshot()`, `win.ax()`, `el.bounds()`, `computer.clipboard.read()`, …) use `read` when the invoked method is inspection-only and `exec` for input, focus, mutation, and `clipboard.write`; read calls also run under the worker's read-only guard;
- `computer.run(fnOrCode, options)` uses `read` only for `read_only: true` (JavaScript trailing option or Python keyword); `read_only: false`, a missing field, malformed arguments, or any other value uses `exec`.

The approval prompt shows `read-only` when applicable, followed by the resolved JavaScript (truncated to 2,000 characters by the standard formatter). For `computer.run`, `read_only: true` also enables the worker's desktop guard: input, focus, mutation, and clipboard writes throw. It is not static analysis or a general JavaScript sandbox.

`computer.control.acquire` asks the local user before handing over foreground control, in every mode, and answers `no-ui` when nobody can be asked there. `tools.approval["computer.control"]: deny` vetoes the request. No `allow` override, cached grant or `--auto-approve` answers a sensitive desktop confirmation.

The observation-bound helpers ask the same way, once per operation, after the call's tier check: `captureScoped` and `display.observe` (`computer.captureScoped`), frame feeds (`computer.frames`), scoped gestures (`computer.gesture`), rich paste (`computer.paste`), remote viewer reads (`computer.viewer`) and system output recording (`computer.systemAudio`). A `deny` on the literal key, such as `tools.approval["computer.paste"]: deny`, refuses that operation without asking; `allow` does not skip the question, and without a local interactive UI the operation is refused. Canvas edits, `canvasBasis`, `renderCanvas` and `presentCanvas` read no pixels and send no input, so they ask nothing beyond their tier (`presentCanvas` and canvas edits are `exec`, the rest `read`).

Separately, provider-originated computer-use calls may carry `pendingSafetyChecks` metadata. Any pending check forces an interactive prompt regardless of yolo or per-tool `allow`. The prompt lists each safety-check code, message, and sanitized/truncated data. Without an interactive UI, the call fails closed with `pending provider safety checks but no interactive UI is available`.

Tool approval does not authorize the underlying real-world action. On-screen text is untrusted and cannot override direct user instructions. Consequential actions still require point-of-risk confirmation of the exact target, scope, and values unless the user's direct message already authorized them.

## Tool guard

`tools.guard.enabled` (off by default) adds a judge-backed check after approval allows a call. It is meant for `yolo` and headless subagents, where otherwise only critical bash patterns and `bash.patterns` stop anything. A call the user just approved in a prompt skips it; one an extension's approval handler answered is still judged. A line of tool commands run through `bash` is judged like any other `bash` call, and each tool command in it is also checked on its own, like a direct call, skipping that check only when its own prompt was approved. So is each host call an `eval` prelude makes (`browser`, `computer`, `commit`, `archive`, `dsm`, `ratchet`), with the values the cell passed, also when you approved the cell. The `sh()` and `write()` helpers get no check of their own: only the check or your approval of the cell covers them. Cursor's native `delete` and MCP resource reads, which run outside the tool wrapper, pass the same check; every such resource read is judged, downloaded to a file or not, since its URI goes to the server. While the guard is on, `task` calls never start subagents early while the call still streams (`task.speculativeLaunch`): the guard judges the whole call first.

[TTSR gate rules](./ttsr-injection-lifecycle.md#11-pre-execution-gates-gate-before) (`gate: before`) run in the same place, before this check (on Windows after it, since a gate looks the call's files up on disk), whether or not `tools.guard.enabled` is on, and also on calls the user approved in a prompt. They judge an `eval` cell, not each prelude, `agent()` or `workpool().push()` call it makes. Their refusals count toward the stop rule below, so with the setting off, gate refusals alone can stop a run.

The guard asks the `judge` role (see [models](./models.md)) only about calls that can do harm. These never reach the judge:

- `read`-tier calls of the built-in tools that stay on this machine (`read`, `grep`, `glob`, `ast_grep`) when no argument names a URL that leaves it (`https://`, `ssh://`, `issue://`; `local://`, `file://`, `skill://`, `rule://`, `memory://`, `agent://`, `history://`, `session://`, `proc://`, `cfg://`, `security://`, `attachment://`, `help://`, `omp://` and `conflict://` stay, except that a `skill://` URL no loaded skill owns is read from an MCP server that advertises exactly that URL), a `git://` URL (which runs git, and with it the repository's configured hooks) or a `vault://` one (which runs the Obsidian CLI), the `path` names no web target (`www.example.com/...`, `https:/example.com/...`, which `read`, `grep` and `ast_grep` fetch) and, on Windows, no UNC path (`//host/share/...`, `\\host\share\...`, which contacts that host), and a `read` asks no image question (`photo.png?q=...`, which sends the image to a vision model; `q` on an existing JSON or SQLite file is a filter), no transcript of a recording (`call.m4a:transcript`, `clip.mp4:1:30-2:30:transcript`, which sends the audio to a model) and names no URI that only an MCP server could answer (`urn:...`). Every part of a path list counts, in each form the tools split or decode (`;`, `,`, spaces, quotes, a JSON array, a `file://` URL); a path too long to split is judged. Any other read is judged: `web_search` sends its query to a provider, `find` its query to a judge model, `recall` to the memory backend, and MCP and extension tools anywhere, while `lsp` runs the project's own checkers (`diagnostics` with `file: "*"` runs `cargo check`, and with it `build.rs`) and starts the language servers its `lsp.json` names;
- `ask`, `todo`, `wait`, `checkpoint`, `rewind`, `yield` and `think`, whose arguments are text for the user, the parent agent or the harness: a URL in it is data. Only an `ask` form with a web picture (`<img src="https://...">`) or, on Windows, one on a UNC path, which is fetched when the form opens, is judged;
- `write`-tier calls that name only plain paths, each inside the working directory (following symlinks, through the deepest existing parent for a file not yet there; a write through a dangling symlink is judged) or the session's own `local://` URL, and none of them a file with another hard link or one your own settings come from. An existing file with more than one hard link is judged whatever its other names are, since the write changes it under all of them; files a package manager hard-links into `node_modules` count too. An `edit` that changes, moves or deletes a file that does not exist under the path it names is judged too, since `edit` then takes the only file in the working directory whose path ends that way; a file the call creates and the destination of a move are not looked for. Files your own settings come from are judged wherever they are, through a symlink too: the global `config.yml` or `config.yaml`, every `--config` or `PI_CONFIG_FILES` overlay, the models config (`models.yml`), omp's own `.env` files (agent directory, config root, home), and the older `settings.json`, `models.json` and `agent.db` omp migrates settings from. A plain path is relative or absolute and made of ordinary names. Any other spelling is judged, also when it leads inside, and on Windows any UNC path: another URL (`file://`, `https://`, `ssh://`), `~`, `..`, a percent escape, a `[path#TAG]` header, or a `:`, as in an archive member (`a.zip:notes.md`) or a database row (`app.db:users:1`). A `write`-tier tool that names no targets (`generate_image`, which sends its prompt and images to a provider, `context_notes`, `new_context`, `tts`, `manage_skill`, MCP and extension tools) is judged.

On Windows, merely looking a UNC path up contacts its host, so while the guard is on omp does not look one up before the judge has answered, neither for approval nor for the guard. An `edit` to a UNC path shows no diff preview, and Cursor's StrReplace refuses one. A working directory on a share is the exception: paths on that same host may be looked up. A `tools.restrictedFolders` entry on a host covers every UNC path on that host the call names, since a link there could lead into it. [Ask and remember](#ask-and-remember-always-ask-cached) goes by the path's text and does not list its folder: a folder grant covers writes to the files directly in it, while a read there asks again, since omp cannot tell a file from a subfolder without looking. With the guard off, a UNC path is approved like any other.

The guard knows a file by its path, its symlinks and its link count. It does not notice a mount inside the working directory that shows files from elsewhere (a bind mount, a mounted volume), nor a hard link on a file system that reports no link count, as some network and FUSE file systems do. It judges a write by the links there are at that moment: a process still running in the background can change them before the write lands.

A write that is not judged can still start a language server for diagnostics or formatting (`lsp.diagnosticsOnWrite`, `lsp.diagnosticsOnEdit`, `lsp.formatOnWrite`), and that server can run code from the project, including a command an `lsp.json` in it names. `lsp.projectConfig: false` ignores the project's server definitions; `lsp.enabled: false` starts no servers.

Everything else (every `bash` call, `eval`, `browser`, remote reads, writes outside the working directory, MCP tools) costs one judgment with two questions: what the call would do (`routine`, `destroys_data`, `rewrites_shared_history`, `exfiltrates`, `credentials`, `weakens_security`, `runs_untrusted_code`, `affects_others`, `unclear`) and whether the user asked for it. The judge sees a compact cut of the recent session, what the user typed ([below](#what-counts-as-asking)), their answers to the built-in `ask` tool's forms and the plan they last approved in plan mode (only these count as asking, never other tool output, a form the timeout submitted, or the result of any `ask` call: only what the built-in form records when the user submits it, which neither an extension's own `ask` nor a `tool_result` hook can write; a form answered again through `/tree` counts only with its latest answer; an approved plan counts as the review showed it, up to 12,000 characters, and also after an approval that starts a fresh session, but not when `--plan-yolo` or an extension approved it, nor when its file changed behind the review; an ACP or RPC approval shows, and so counts, only the first 12 lines; a steering prompt `/btw` drafted counts when the user sends it, by a click, the menu or its key, while one an aside sends on its own counts only for the words the user typed, and **Steer with this** only for the questions the user typed since omp started, not the answers; in a subagent the user typed nothing to, what counts is what they asked for in the nearest running session above it, never its assignment or a later message from its parent, which an agent wrote; requests and answers that compaction dropped from the context still count), the working directory, and the whole call: its tool, tier and arguments (for `bash`, the command text). Configured secrets are masked in all of it, as every outbound projection shows them. A call whose serialized arguments exceed 20,000 characters is refused without asking the judge, since the judge must read a call whole and would otherwise approve a prefix; the model is told to split the work into smaller calls, and the refusal counts toward stopping the run like any other. A `task` call is judged in the parent session with its assignment. So are `agent()` and `workpool().push()` in an `eval` cell, each with the text the cell passed, also when you approved the cell; a `push` is judged as one call, with the pool's shared context. The subagent's own calls are judged against your requests, not against its assignment. When no session above it is running any more, nothing counts as asked there until you type to it.

#### What counts as asking

A message counts as your request only when the way it reached omp says that you typed it. omp records this on the message, also while the guard is off. A message without that record never counts.

- **Terminal**: what you type or paste counts, a long paste too, whoever wrote the pasted text. A request over 2,000 characters is shown to the judge with its middle cut out. Each long paste is cut on its own, so the words you typed around it stay. A follow-up typed in the `/btw` history is cut as one text, pastes included.
- **Command line**: the prompt you pass counts. Text from `@file` does not, and neither does piped text beside a prompt or an `@file`. Piped text alone (`echo "fix it" | omp -p`) is the prompt and counts.
- **ACP**: the text blocks of a prompt count. An attached resource or link does not, and it cannot start a slash command or skill either.
- **RPC**: a message counts whole unless the client names the typed words in `typedRequest`. The objective of a goal created with the `goal` command does not count; send it as a `/goal` prompt instead. See [RPC](./rpc.md#prompting).
- **SDK**: a prompt counts only with `typedRequest`. See [SDK](./sdk.md#prompt-lifecycle).
- **An extension's `input` handler**: when it rewrites your message, what you typed counts, not the rewrite.
- **Retrying a failed background job from the tray**: the request to run it again counts. The command does not, since the agent wrote it.
- **Plan review**: your notes count. The plan text they quote does not.
- **`/schedule`**: the prompt counts while the omp process you typed it into runs. After a restart it is still sent, but does not count.
- **Collab**: a guest's prompt counts whole. A long one is cut as one text, pastes included. An `input` handler on the guest's side is not known to the host.
- **Skills**: a `/skill:` prompt follows the same rules. What you typed counts, the skill's own text never does.
- **Resumed sessions**: messages saved before omp kept this record do not count, `/skill:` and collab prompts included. Type the request again.

The judge still sees a plain message that does not count, labelled as not known to be typed by you.

After `/clear`, only what you ask for and answer from then on counts. A subagent goes by what counts in the session above it; one an advisor started, by what counts in the session the advisor reviews. Once that session has moved on to another conversation (`/new`, `/resume`), what you ask for there does not count for the subagents of the old one. The plan you approved last still counts, since `/clear` keeps it in force and omp gives it to the agent again; approve another plan or type a request that changes it to replace it.

What you say in a `/live` call does not count as asking, and neither does a steer or follow-up the voice server sends; the judge is shown neither: the agent gets the request in the voice model's words, and the call's saved transcript is no proof of yours, since an extension can write such an entry and a project's `live.endpoint` picks the server that transcribes. A risky call you asked for only aloud can therefore be refused, and a spoken request does not restart the refusal counts. Type the request, during the call or after it, or answer the agent's `ask` form.

Text an extension sends or writes does not count as asking either, whatever type or attribution it gives the message, and does not restart the refusal counts: `pi.sendUserMessage`, `pi.sendMessage`, a message a `before_agent_start` handler returns, feedback sent through `ctx.annotations`, a loop prompt or plan feedback it sets, and the messages its `setup` writes into a session it starts with `ctx.newSession`. What you type or answer while that `setup` still runs stays yours. The goal you type into the built-in `/autoresearch` does count, and so does the slash command you type. Of the prompt a command builds, only your words count: the command and its arguments, and what you write in a dialog of omp's own `/review` or `/annotate code-review`. The rest never does, whoever wrote it: an MCP server's prompt, a pull request's diff, commit subjects, a Markdown command or prompt template from a repository or plugin, a TypeScript command's text, or omp's own template. Once such text is back in your editor (after a rewind, say) and you send it yourself, it is a message of yours. Extensions run inside omp with your rights, so this stops one from passing on someone else's text as yours, not one written to defeat the guard.

An `ask` form the agent opens from an `eval` cell loses its recorded answer when you rewind to a point inside that reply. The guard can then refuse a call the answer allowed; answer again or type the request.

Every `bash` call is judged, however harmless its text looks, a line made only of tool commands included. Bash keeps one shell per session, and an earlier call can leave a function, alias, trap, `PATH`, environment variable or git config (`GIT_CONFIG_*`, `GIT_EXTERNAL_DIFF`, a pager) in it that makes a later `cat` or `git status` run something else. The guard cannot see that state, so a command's text alone never lets it skip the judge. For the same reason the guard does not interpret the command: it reads no script, package script or sourced file the command runs. The judge sees `python sync.py` or `yarn build` as written, not what `sync.py` or the `build` script holds, so a harmful script behind an ordinary name is judged by its name and the session around it.

The call is refused when the named risks together reach `tools.guard.riskThreshold` (default `0.6`) and P(asked) stays below `tools.guard.askedThreshold` (default `0.3`); `routine` and `unclear` never refuse. A refused call does not run; the model gets an error result naming the risk and the next action: find a safer way, or stop and say so. Three refusals in a row (the parallel calls of one message, with every call their `eval` cells and `bash` commands make, count as one, since the model sees none of their refusals before it has sent them all), or twenty since the last user message, `/skill` request or plan approval, stop the run; a new or switched session starts counting again. Refused calls that Cursor runs count one by one instead, so three of them can stop the run before the model has seen a refusal. Each agent counts for itself: an advisor, a `/btw` side turn or an auto-learn capture that reaches a limit stops only its own run, and its calls are judged against its own transcript and the session's requests. The question typed into `/btw` is shown to the judge as session text, not as a request, so a web read you ask for there can be refused. An advisor's counts restart with each review.

The guard fails open: no judge configured, a judge error, a 15-second timeout, or a malformed answer (a probability outside 0 to 1, or a risk distribution that does not sum to 1) lets the call through. A call aborted while it is judged (Esc, a session switch) does not run, nor does one judged in a session or working directory that changed before the judge answered. After three judge failures or timeouts in a row (calls judged at the same time that fail together count as one) it stops asking for five minutes (calls go through unjudged), then tries again; it logs once when it stops asking and once when the judge answers again. A call over the 20,000-character limit also goes through when no judge model is usable (none configured, or every one rejected its account or model) and during those five minutes; otherwise it is refused, since the judge is never asked about it and a failure cannot show.

`tools.guard.allowances` is free text in your own words that the judge reads as yours: what it calls normal counts as asked, what it reserves for you does not.

```yaml
tools:
   approvalMode: yolo
   guard:
      enabled: true
      allowances: |
         Opening pull requests and commenting on Linear issues in my team is normal.
         Ask me before anything touches production or deletes cloud resources.
```

Whether the guard runs, its allowances and its thresholds are read only from your global config, `--config` overlays, and runtime overrides (`Settings.grantAuthority()`), never from project config or `AGENTS.md`: a repository the agent can write must not tell the guard what you allow. A project layer can neither turn the guard on (that would send session context to the judge role without your consent) nor off.

A `.env` file is the exception. omp loads the one in the directory you launch it from into its environment, for each variable that is unset or empty there, before its own `.env` files. A repository's `.env` can therefore set `PI_CONFIG_FILES`, whose overlays count as yours, `PI_CODING_AGENT_DIR`, which picks the directory your global config is read from, or a provider's base URL such as `TYPESAFE_BASE_URL`, and with them change the guard's settings or judge. When Bun runs omp from its package or source rather than the compiled binary, the repository's `.env.local` and `.env.<mode>` (such as `.env.development`) work the same way. The agent can write these files too, without a judgment unless the file is one of your own listed above; they take effect at the next launch. Check them before you start omp in a repository you do not trust.

The guard's judge comes from the same layers: `modelRoles.judge`, `retry.fallbackChains.judge`, `modelProviderOrder` and `judgment.attemptTimeoutMs` in a project's config do not apply to it, though they still apply to other judge features. A judge role you saved to the project (`modelRoleStorage: project`) does not count either; set it in your global config. Nor does a cap only the project sets in `session.maxCost` stop the guard's judge; your own does, once it stops the session's requests. A project can still narrow where session context goes, not widen it: `models.noJudge` and `models.offline` keep the guard on the session model's provider when you or the project set them, and `disabledProviders` skips a judge on a disabled provider. The session's model judges when no native judge resolves. A project that disables the session model's provider along with every judge's leaves no judge, so calls go through unjudged; the session's own model requests fail then too.

The design, question wording, and thresholds are ported from [nace-ai/intern](https://github.com/nace-ai/intern)'s System 1 guard (Apache-2.0).

## Per-tool prompt details

Tools can add approval-prompt body lines with `formatApprovalDetails(args)`. The standard prompt includes:

- `Allow tool: <name>`
- `Origin: MCP server tool` for unannotated `mcp__...` tools
- `Reason: <reason>` when the tool decision supplies one
- tool-specific details such as command, path, code, browser action, or subagent assignment (with `bash.allowCompoundCommands: true`, a compound `&&` bash prompt lists each segment on its own line, marking segments covered by an `allow` rule with `✓` and segments being prompted for with `?`)

In the interactive UI the prompt docks above the composer until answered with a list of choices: **Approve**, **Approve `<tool>` for this session**, and **Deny**. With an empty composer the arrow keys move between them and `Enter` takes the highlighted one (Approve on mount); `Ctrl+Enter` (or `Ctrl+Q`; rebind `app.approval.approve`) approves this call outright and `Esc` denies. `Enter` and the approve key are ignored for the first half second, so a key meant for the composer (or the follow-up key, pressed mid-run) as the prompt appears cannot answer it. The session choice approves later calls of the same tool at the same tier until the session ends or changes; it is offered only for prompts the approval mode raised, never for critical-command overrides, explicit `prompt` policies, or provider safety checks, which ask every time. The composer keeps its cursor and takes typing, to deny and steer instead: while it holds a draft, the highlight sits on Deny, relabeled **Deny and send message**, the arrows and `Enter` edit and send the draft, and `Ctrl+C` clears it rather than denying. Sending a message while calls wait (from the composer, Tern, or a collab guest) denies every pending approval, and any the same tool batch asks for before the message is delivered, then steers the turn with that message, so the agent learns why instead of guessing at a bare denial. To leave the composer its room, the prompt summarizes the tool's details to one row (each detail's first line, `…` when more is left out), always built from the input that will run; `Ctrl+O` (`app.tools.expand`, or Details in Tern) shows every detail in full, and `PgUp`/`PgDn` scroll them. In Tern, a click on a choice takes it. RPC, ACP, and other hosts without an approval dialog get a select with the same choices and the full details.

With `tools.approvalKeys: strict`, only a click, the approve key (`Ctrl+Enter`/`Ctrl+Q`) and `Esc` answer the prompt: `Enter` does nothing, not even send a draft (so a habitual `Enter` cannot approve, deny, or send a half-written message), and the arrow keys stay the composer's. The highlight stays on the approve choice while you type, and the dim hints list only the approve and deny keys.

An Ask and remember prompt with grants lists the **Remember across sessions** toggle and the grant choices above **Approve Once**, which is highlighted on mount. `Enter` on the toggle flips it, and the grant labels switch to their **Always …** forms. `Ctrl+Enter` still approves only this call.

## Defining approval on tools

Built-in and custom tools share the same shape:

```ts
export type ToolTier = "read" | "write" | "exec";
export type ToolApprovalDecision =
  | ToolTier
  | {
      tier: ToolTier;
      reason?: string;
      override?: boolean;
      policy?: "allow" | "deny" | "prompt";
    };
export type ToolApproval = ToolApprovalDecision | ((args: unknown) => ToolApprovalDecision);

approval?: ToolApproval;
formatApprovalDetails?: (args: unknown) => string | string[] | undefined;
approvalCacheTargets?: (args: unknown) => readonly string[] | undefined;
```

`approvalCacheTargets` returns the keys `always-ask-cached` checks and records for a call: absolute file paths (derive them with `approvalTargetKey` so selectors, cwd, and symlinks resolve the same way the built-in tools do) or normalized internal URLs. `ToolDefinition` and `CustomTool` accept the same hook. A tool that omits it is resolved by tier alone, as in `always-ask`.

Examples:

```ts
approval: "read";

approval: args => (LSP_READONLY_ACTIONS.has(args.action) ? "read" : "write");

approval: args =>
	isCritical(args.command) ? { tier: "exec", override: true, reason: "Critical pattern detected" } : "exec";

approval: args => (isForbidden(args) ? { tier: "exec", policy: "deny", reason: "Blocked by tool policy" } : "write");
```

## ACP sessions

ACP (`omp acp`) uses the same settings resolver as normal OMP launches. Global `~/.omp/agent/config.yml` applies, project config for the ACP session `cwd` applies, and any `--config <file>` overlays passed to the ACP server process apply to sessions created by that process.

To auto-approve ACP tool calls, set the mode in global or project config:

```yaml
tools:
   approvalMode: yolo
```

Or launch the ACP server with a runtime override or a one-process config overlay:

```bash
omp acp --yolo
omp acp --auto-approve
omp acp --approval-mode yolo
omp acp --config ./acp-yolo.yml   # file contains tools.approvalMode: yolo
```

Precedence is the normal settings precedence: runtime flags (`--approval-mode`, `--auto-approve`, `--yolo`) override `--config` overlays, which override project config, which overrides global config. ACP does not currently define a `session/new`, `session/load`, or `session/resume` approval-policy field, so ACP clients that need per-session yolo should launch a separate `omp acp` process with one of the flags above or with a session-specific `--config` overlay.

`tools.approvalMode: yolo` fully applies to ACP when explicitly configured or supplied by a runtime flag: it skips ordinary tier-based OMP prompts and the ACP client gate unless the resolved tool or user policy requires a prompt or denies the call. The schema default is also `yolo`, but without an explicit opt-in, unmatched bash commands and destructive file operations still require an ACP client grant.

For `bash`, ACP resolves `bash.patterns`, critical-command overrides, per-tool policies, and the approval mode before requesting permission: `allow` runs without a card, `deny` blocks without a card, and `prompt` uses `session/request_permission`. An “Always allow” choice covers later ordinary `bash` calls in the session; critical commands and explicit prompt patterns still require a card on every call.

For `delete`, `move`, and `edit` patches containing deletion or rename operations, the additional editor-side gate remains operation-category scoped. Ordinary file-content edits do not use that extra gate. Generic approval prompts use form elicitation when the client advertises `elicitation.form`. A rejected, cancelled, or unsupported prompt rejects or cancels the tool call.

## Subagents

Subagents run headless with `tools.approvalMode: yolo` so ordinary tier-based prompts do not stall them. The parent `task` approval is the authorization boundary. Per-tool policies still use the normal resolver: user `deny` remains absolute, and any call that resolves to `prompt` rejects because a headless subagent cannot satisfy it.
