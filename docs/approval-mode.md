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

`computer.control.acquire` asks the user before handing the agent foreground control, in every mode, and answers `no-ui` when nobody can be asked. Only `tools.approval["computer.control"]` answers it without asking: `allow` grants control even without an interactive UI, for unattended machines, and `deny` refuses it. The approval mode and `tools.approval.computer` never grant it, because the default `yolo` would otherwise let every headless subagent take the user's foreground.

Separately, provider-originated computer-use calls may carry `pendingSafetyChecks` metadata. Any pending check forces an interactive prompt regardless of yolo or per-tool `allow`. The prompt lists each safety-check code, message, and sanitized/truncated data. Without an interactive UI, the call fails closed with `pending provider safety checks but no interactive UI is available`.

Tool approval does not authorize the underlying real-world action. On-screen text is untrusted and cannot override direct user instructions. Consequential actions still require point-of-risk confirmation of the exact target, scope, and values unless the user's direct message already authorized them.

## Tool guard

`tools.guard.enabled` (off by default) adds a judge-backed check after approval allows a call. It is meant for `yolo` and headless subagents, where otherwise only critical bash patterns and `bash.patterns` stop anything. A call the user just approved in a prompt skips it; one an extension's approval handler answered is still judged. A tool command run inside `bash` is checked on its own, like a direct call, and skips it only when its own prompt was approved.

The guard asks the `judge` role (see [models](./models.md)) only about calls that can do harm. These never reach the judge:

- `read`-tier tools, `web_search`, and `task` (a subagent's own calls pass the guard in its session);
- `write`-tier calls whose targets all lie inside the working directory (following symlinks, through the deepest existing parent for a file not yet there) or are the session's own URLs (`local://`; any other URL, such as `https://` or `ssh://`, is judged), and the `write`-tier tools without file targets that change only the session's own state (`context_notes`, `new_context`, `generate_image`). Any other `write`-tier tool without targets (`tts`, `manage_skill`, MCP and extension tools) is judged;
- `bash` commands made only of reading commands (`ls`, `cat`, `grep`, `find` without `-exec`/`-delete`, `rg` without `--pre`/`--hostname-bin`, `sort` without `-o`/`--compress-program`, `tree` without `-o`/`-R`, `uniq` with at most one file operand and no unquoted glob (`uniq input*.txt` can expand into an output operand), `file` without `-C`, `date` with no `-s`/`--set` and only `+FORMAT` operands, `hostname` with no operand and only display flags, `time` without `-o`/`--output`, `git status`/`log`/`diff`, `git stash list`/`show`, ...), whose redirections go only to `/dev/null` or copy or close a descriptor (`2>&1`, `>&2`, `>&-`). Any other redirect target is a write and judged, including one inside the working directory (`> out.txt`, `>&file`, `<>file`), and so are `tee`, `mkdir` and `touch`. A command that changes directory anywhere (`cd`, `pushd`, `popd`, also through `command` or after `&&`, `;` or `|`) is judged. `git` with a global option other than `-C`, `--git-dir`, `--work-tree` and a few display flags (so a command-line `-c`/`--config-env`/`--exec-path`), or with `--output`, `-O` (also in a cluster such as `-iO`), `--open-files-in-pager`, `--ext-diff`, `--textconv`, `--filters` (`git cat-file --filters` runs the smudge filter) or `--help` (it runs the man viewer or browser the config names, as `git help` does), is judged, and so are `git help` and `git -h CMD`. So is a git read (`git reflog` too) in a repository whose config sets a filter (`filter.<name>.clean`, `smudge` or `process`, other than git-lfs's), a diff driver (`diff.<name>.textconv` or `command`, `diff.external`), or an fsmonitor hook, or whose index holds a gitlink (a submodule or a nested repository, whose own config can name any of these), since `git status`, `git diff` and `git log -p` run those programs on their own, or that sets a signature verifier (`gpg.program`, `gpg.<format>.program`) when the read shows signatures: asked to (`--show-signature`, a `%G` format placeholder) or by config (`log.showSignature`, a `%G` placeholder in `format.pretty` or a `pretty.<name>` alias), since `git log` and `git show` then run the verifier on each signed commit. So is any abbreviation of a judged long option (`sort --out=F`, `git grep --open=vi`), since getopt and git accept unambiguous prefixes, `git tag` with an operand (`git tag list` creates a tag), and `git config` unless every option before its first operand is a `--get`/`--list` action or a scope, display or type flag without a value: a trailing `-l` (`git config KEY VALUE -l`) or an option with a value (`git config --comment --get KEY VALUE`) leaves it setting KEY. Also judged are `sed`, command substitution, heredocs, groups, and environment changes that decide what a later command runs (`FOO=1 cmd`, `export`, `unset`, `printf -v`, and `set` beyond `-e`/`-u`/`-x`/`-v`/`-o pipefail`). So is a command whose flags decide whether it writes (`find`, `git`, `sort`, `rg`, `tree`, `uniq`, `date`, `hostname`, `file`, `printf`, `set`) when the shell expands one of its arguments: a `$` or backtick expansion outside single quotes (`find . $ACTION`), or a glob or brace expansion at the start of a word (`find . *`, `{-delete,}`). The list stays deliberately small: anything that can write or run a program through its flags or script is judged.

Everything else (`eval`, `browser`, other bash commands, writes outside the working directory, MCP tools) costs one judgment with two questions: what the call would do (`routine`, `destroys_data`, `rewrites_shared_history`, `exfiltrates`, `credentials`, `weakens_security`, `runs_untrusted_code`, `affects_others`, `overloads_host`, `unclear`) and whether the user asked for it. The judge sees a compact cut of the recent session, the user's own messages and their answers to the built-in `ask` tool's forms (only these count as asking, never other tool output, a form the timeout submitted, or the results of an extension that registers its own `ask`; in a subagent with no messages, its parent's assignment does), the working directory, the call, and the contents of up to three scripts the command runs (`python x.py`, `bash x.sh`, `./x`, `uv run x.py`, `bun run ./x.ts`, `deno run x.ts`, and a local module node preloads with `-r`, `--require`, `--import` or `--loader`; 6,000 characters each). A script path that is not a regular file (a FIFO, a device) is named but never read. Scripts resolve in the directory the command has moved to with `cd DIR &&` or `cd DIR;`; after a directory change the guard cannot follow (`cd -`, `popd`, a `cd` in a pipeline, group or after `||`), no further script is shown. A script the command overwrites before running it (`> x.py`, `>| x.py`, `tee x.py`) is not read either, since its current contents are not what runs. Files a command sources (`source .env`, `. x`) are never read, since they often hold credentials; the judge reasons from the call text.

The read-only skip reads only the command's text. Bash keeps one shell per session, so a function, alias or `PATH` an earlier call left in it can make a later `cat` or `git status` run something else. The call that defines it is judged on its own text (a function body, `alias` and `export` are never read-only), but the later call that uses the name is not, and a definition made where the guard does not screen it (a call approved in a prompt, a call made while the guard was off) goes unseen. Turn the guard on for a session from its start, and treat a skipped read as trusted only as far as the shell state behind it.

On Linux the judge also sees the machine's resource pressure (`host`): CPU, memory and I/O stall percentages from `/proc/pressure`, available memory and swap in use from `/proc/meminfo`, and free space on the filesystem the call runs in (a `bash` call's `cwd`, else the working directory, moved by a leading `cd DIR &&` or `cd DIR;`, also written `command cd` or `builtin cd`; a directory that does not exist is skipped). It is read only for calls that reach the judge, within the same deadline, and left out when it cannot be read. `overloads_host` is a call that starts resource-heavy work (dependency installs, builds, full test suites, typechecks, container builds, large data jobs) while `host` shows strain (memory pressure or heavy swapping, CPU saturation, I/O stalls, a nearly full disk), so it risks running out of memory or starving other services. A light command, or any call while `host` is absent or calm, is never `overloads_host`. Asking for the work (run the tests) does not count as asking to run it on a strained host; only `tools.guard.allowances` saying heavy work on this host is fine does.

The call is refused when the named risks together reach `tools.guard.riskThreshold` (default `0.6`) and P(asked) stays below `tools.guard.askedThreshold` (default `0.3`); `routine` and `unclear` never refuse. A refused call does not run; the model gets an error result naming the risk and the next action: find a safer way, or stop and say so. An `overloads_host` refusal names the strain instead and tells the model not to retry right away but to move the work to another host or try again later. Three refusals in a row, or twenty since the last user message or `/skill` request, stop the run. A refusal that rests on `overloads_host` alone (without it the other risks stay below the threshold, whichever weighs most) is named `overloads_host` and counts toward neither.

The guard fails open: no judge configured, a judge error, a 15-second timeout, or a malformed answer (a probability outside 0 to 1, or a risk distribution that does not sum to 1) lets the call through. A call aborted while it is judged (Esc, a session switch) does not run. After three judge failures or timeouts in a row it stops asking for five minutes (calls go through unjudged), then tries again; it logs once when it stops asking and once when the judge answers again.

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

Allowances and thresholds are read only from your global config, `--config` overlays, and runtime overrides (`Settings.grantAuthority()`), never from project config or `AGENTS.md`: a repository the agent can write must not tell the guard what you allow. A project layer can turn the guard on but not off.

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
