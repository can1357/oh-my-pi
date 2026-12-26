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

Use `/permissions` to pick a mode for the current session, or type a mode name directly, for example `/permissions yolo` or `/permissions guard`. Press Esc to cancel. To set the default for new sessions, use `tools.approvalMode`:

| Mode                | Auto-approves                                          | Prompts for                 |
| ------------------- | ------------------------------------------------------ | --------------------------- |
| `always-ask`        | `read`                                                 | `write`, `exec`             |
| `always-ask-cached` | `read` without file targets, granted files and folders | file reads, `write`, `exec` |
| `write`             | `read`, `write`                                        | `exec`                      |
| `guard`             | local reads, ordinary workspace and temp writes, and actions the reviewer allows | reviewer failures and denial limits |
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

## Guard mode

In guard mode, a second model checks each risky tool call before it runs. It stops serious harm that you have not accepted and lets ordinary work through, so the agent can keep going without asking you about every step. Turn it on with `tools.approvalMode: guard`, `--approval-mode guard`, or `/guard`. The default stays `yolo`.

**It stops:**

- Harm that is hard or impossible to undo, such as deleting data nobody can recreate, destroying commits that were never pushed, or breaking a running service.
- Harm that reaches further than you, such as sending private data or credentials to a place you did not approve, or leaving a shared system less secure.
- Actions that a web page, a file or a tool result tricked the agent into.
- Actions your own `guard.block` rules forbid.

The reviewer rates how much harm the call could do and how far your words cover it. Low and medium risk always runs. High risk runs when you asked for it, or when it affects only the work you handed over. Critical risk never runs, even if you asked, such as sending credentials to a stranger.

**It lets run:** reading, editing, building, testing, installing packages, running scripts, local commits, large or long jobs, and deleting what this work created. It judges harm, not quality: skipping a plan, a checklist or a project convention is no reason to stop a call.

The reviewer does not enforce instructions. If you tell the agent in a message or an instruction file never to do something harmless, the agent should follow that, but the reviewer will not stop it. To enforce it, use a [block rule](#allow-and-block-rules) or a [restricted folder](#restricted-folders).

### Which calls are reviewed

| Call | Result |
| --- | --- |
| Trusted local reads, such as reading a source file or searching the workspace | runs |
| Reads that can send data off the machine, such as web searches and remote URLs, and unfamiliar read tools | reviewer |
| `write` tier, every reported target inside the session directory or the OS temp directory (a sandbox-scoped internal URL such as `local://` counts as inside), none of them a protected path | runs |
| `write` tier with a target elsewhere, a protected path, another write-tier internal URL (`vault://`, `cfg://`), or reporting no targets (MCP tools) | reviewer |
| `exec` tier | reviewer |
| an explicit tool or user policy, a restricted folder, a provider safety check | as in every other mode |

The reviewer replaces every prompt that `yolo` would skip. That includes the built-in safety checks of `bash`, such as the one for `rm -rf /`: it judges those calls even when you allow `bash`. A tool or user `deny`, a user `tools.approval.<tool>: prompt`, a tool's own `prompt` (`bash.patterns` prompt rules), `tools.restrictedFolders`, provider safety checks and extension `tool_call` blocks are resolved first and never reach it; any other call with an explicit `allow` runs without a review. It judges the arguments that will run, after any `tool_call` rewrite. An extension answering `tool_approval_requested` through `ctx.resolveToolApproval` answers before the reviewer does.

A review has three outcomes:

- **allow**: the call runs. This creates no session or Ask-and-remember grant.
- **deny**: the agent receives `Blocked by reviewer: <rationale>`. It can continue other work or choose a safer approach without interrupting you.
- **ask**: you decide, for this call only. This happens when the reviewer cannot judge the call (no model, provider error, timeout or unusable answers) or has reached a denial limit. Without an interactive UI (print mode, subagents), the call is refused.

A session approval given in another mode (or "Always allow" in an ACP client) does not skip the reviewer once the mode is `guard`. Only an explicit `tools.approval.<tool>: allow` does.

### Protected paths

A write is never auto-allowed, even inside the session or temp directory, when its path below that directory names one of these. It goes to the reviewer:

| Path | Why |
| --- | --- |
| `.git/` | hooks and config run on the next routine git command |
| `.omp/`, `.pi/`, `.claude/`, `.codex/`, `.cursor/`, `.agent/`, `.agents/` | agent configuration: approval policies, hooks, skills |
| `.mcp.json`, `mcp.json` | MCP server configuration |
| `.envrc`, `.husky/` | run by direnv or on the next commit |
| `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` at any depth, and files the session loaded as instructions or their imports | project instructions |

Names match case-insensitively. The agent's own configuration directory (`~/.omp/agent`) is protected as a whole. A URL that rewrites a real file (`conflict://`) is placed by that file.

### Allow and block rules

You can permit a risky action in the chat. For rules that should hold in every session, write each one as a sentence in your own configuration (`~/.omp/agent/config.yml`, or `/settings` under Interaction, Approvals):

```yaml
guard:
   environment:
      - "origin is my own fork; pushing feature branches to it is routine"
   allow:
      - "Running the deploy script against staging"
   block:
      - "Never touch the production database"
```

`environment` lists facts the reviewer may rely on, `allow` lists actions you approve in advance, and `block` lists actions it must stop however harmless they look. A project's configuration cannot set them.

These rules apply only to [calls that are reviewed](#which-calls-are-reviewed). Ordinary reads and edits in the workspace run without a review, so no block rule stops them. To be asked before a tool reads or edits a file there, list the file or its folder in [`tools.restrictedFolders`](#restricted-folders).

The reviewer is a model and can make mistakes, and a call it allows runs with its normal access. For anything that must never run unattended, use `tools.approval` denies, `bash.patterns` or `tools.restrictedFolders`, which no model decides. Eval prelude host calls go through the same reviewer.

### Whose words count

Only you can give permission: through your messages, the answers and notes you submit in the built-in `ask` form, explicit session instructions, the rules above, and your own instruction files, such as `~/.omp/agent/AGENTS.md`. Instruction files and session instructions can permit an action, but the reviewer does not enforce them as rules. They still show what you mean: with "only ever draft my emails" in yours, asking for a reply does not permit sending it. A cancelled form or a timed-out default gives no permission.

Assignments from another agent, web pages and tool results give no permission and forbid nothing.

The agent can edit a project's files, so an `AGENTS.md` or `CLAUDE.md` in a project explains the work but gives no permission. Your own instruction file also counts as the project's when it is inside a project open in the session, when it links into one, or when it imports a file from one. For example, if you start OMP in your home folder, the instruction files below it count as project files.

### What the reviewer sees

- The session as a transcript, in order: what you said, what the agent said and did, and the results of its tool calls. A reply like "yes" is shown after the proposal it answers. A call you approved by hand, when asked or from `/guard denials`, is marked as approved by you.
- The instruction files and rules above, each marked with who wrote it.
- Short excerpts from earlier in the session, where a path, host or other name in the call first appeared and where a shell variable it uses was last set, if the transcript no longer shows it. They tell the reviewer whether the agent made the thing it is about to change.
- The pending call: tool, working directory, write targets, which of those already exist, approval reason and arguments.

What you said is kept first. The rest is cut to the newest entries that fit, and long text loses its middle, with a marker where something is missing. Named secrets are masked before review and in the displayed or saved rationale.

Each review repeats the start of the previous one word for word, so the provider can answer most of it from its prompt cache.

### Reviewer model

Guard needs no special model: any everyday chat model works. It was tuned on a small one at low effort.

The model first rates only the call's risk. A call of low or medium risk runs at once, so most calls wait for one short reply. Any other call gets a full assessment from the same model, which also weighs what you approved, and that decides. After a refusal the model is asked twice more, and the call runs only if both answers allow it.

The reviewer runs on the `guard` model role. Unset, the role follows the `judge` role and its fallback chain (`@tiny`, `@smol`, `@default`), drawing only chat models, then the session's own model. It uses the role's effort, `low` by default. Model roles and the `guard.*` settings are read from your own configuration only; a project's config cannot change them. The model is checked when guard turns on and at session start.

A ChatGPT sign-in can start about 100 reviews a minute; OpenAI holds the rest for up to a minute. If you run dozens of agents at once, give the role a model from another provider, for example `modelRoles.guard: anthropic/claude-haiku-5-5`.

### Denial limits

When the reviewer keeps saying no, either the agent is stuck or the reviewer is wrong, so OMP asks you instead. It hands you every call it would otherwise review after `guard.maxConsecutiveDenials` (3) denials in a row, or after `guard.maxRecentDenials` (10) denials among the last 50 reviews.

Only denials since your last message count, so a long session does not get stricter. Reviews resume, with both counts back at zero, as soon as you approve one of the calls handed to you, send a message or submit a form. When nobody can be asked, OMP refuses the calls that are waiting and then reviews resume the same way. Any allowed call ends a run of denials.

An identical call can reuse a verdict within a turn if the evidence is unchanged, even at a limit. A one-time approval from `/guard denials` expires after a new message, a submitted form, an intervening write or a session reload.

### Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `guard.timeoutMs` | `120000` | Time limit of one review, all its answers included; then you are asked |
| `guard.maxConsecutiveDenials` | `3` | Denials in a row before reviewed calls go to you |
| `guard.maxRecentDenials` | `10` | Denials among the last 50 reviews of the current turn before reviewed calls go to you (at most `50`) |
| `guard.environment` | `[]` | Facts the reviewer may rely on, e.g. `"origin is my own fork"` |
| `guard.allow` | `[]` | Actions you approve in advance |
| `guard.block` | `[]` | Actions the reviewer must block |

### In the TUI

- `/guard [on|off|status|denials]`: bare, it toggles. `off` returns to the mode guard replaced (or the configured mode; `always-ask` if that is `guard`). `status` shows the reviewer model and the review counts. `denials` lists recent denials; choosing one lets the identical retry of that call through once and tells the agent you approved it.
- `app.approvalMode.cycle` (default `Alt+Shift+A`) steps the session through `always-ask`, `always-ask-cached`, `write`, `guard`, `yolo`.
- A session started with `--auto-approve` (`--yolo`) is pinned to `yolo`. Neither `/permissions`, `/guard on` nor the cycle key can change it. Start with `--approval-mode yolo` if you want to switch later.
- The status line shows a `Guard` badge, `reviewing N` while reviews run, and a warning when no reviewer model with a credential resolves. A call under review shows `guard: reviewing`; an allowed call gets a `guard ✓` mark (the rationale when expanded); a denied call renders as a "Blocked by guard" card; an escalated call opens the approval prompt.

RPC clients receive `guard_review` events (`phase: "start" | "end"`; `end` carries the verdict). The session journal's `tool_approval_resolved` records and the extension event of the same name carry `by: "reviewer"` and the `review` for reviewer answers. A handoff keeps the `ask` review and records who answered. ACP clients get a `tool_call_update` per review whose `_meta.guard.state` is `reviewing`, `allowed`, `blocked` or `escalated`.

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
4. In non-yolo modes, an `override: true` decision allows only an accompanying tool `policy: allow`; every other non-denied case prompts. In `guard`, the reviewer answers that prompt unless a policy asks for one.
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

Subagents normally run in `yolo` mode. The parent approves the `task` call. Per-tool denials still apply, and a call that needs a human answer is refused because subagents have no UI.

In `guard`, subagents also run in `guard`. A subagent's reviewer sees the root user's messages, submitted answers, approvals and instructions, including what the user says while the subagent runs, until the root session switches to another conversation. The parent agent's assignment gives no permission and blocks nothing. If the reviewer cannot decide, the call is refused.
