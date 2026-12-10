# CLI reference

`omp` is invoked as:

```sh
omp [command] [flags] [messages...]
```

When the first positional argument is **not** a registered subcommand, `omp`
normally routes to the default [`launch`](#launch-the-default-command) command.
So `omp "fix the build"` launches a session with that message, while `omp models`
runs the `models` subcommand. Bare plugin-management words such as `marketplace`,
`uninstall`, or `extensions` instead produce a hint to use `omp plugin …`;
use `omp launch <word>` when such a word is the intended prompt.

A recognized subcommand can follow leading launch flags. Those flags are
forwarded to `launch` and `acp`, but recognized launch-only flags before other
subcommands are stripped, not applied (for example, `omp --cwd dir update`).

`--profile` is applied before subcommand routing, so it also scopes commands
such as `config`, `models`, and `update`.

Runtime help is also available:

- `omp --help` lists user-facing subcommands and common launch flags.
- `omp <command> --help` prints that command's public flags and examples.

This page is the consolidated reference for the shared **launch surface** (the
flags accepted by `omp` / `omp launch`) and every top-level **subcommand**.
Per-subcommand flags (for example `omp auth-broker --json`) are documented by
each command's `--help`.

## Launch (the default command)

`omp` and `omp launch` start a coding session. Positional arguments become the
initial message(s):

```sh
# Interactive session
omp

# Interactive session with an initial prompt
omp "List all .ts files in src/"

# Attach files/images to the initial message (prefix with @)
omp @prompt.md @image.png "What color is the sky?"

# Non-interactive: process the prompt and exit (headless / print mode)
omp -p "List all .ts files in src/"

# Continue the previous session
omp --continue "What did we discuss?"
```

Argument handling:

- `@<path>` attaches a file or image to the initial message.
- Outside protocol modes, non-TTY stdin is read to EOF automatically as prompt
  text; do not add a `-` marker. Piped input or a non-TTY stdin selects print mode
  when `--mode` is omitted. Without stdin text, an argv prompt or attachment is
  required.
- Stdin text, text attachments, and the first positional message are combined
  into the initial prompt; remaining positional messages are sent as later turns.
- `--` ends flag parsing; everything after it is literal message text, even if it
  looks like a flag.

### Launch flags

#### Session and workspace

| Flag                  | Description                                                                                  |
| --------------------- | -------------------------------------------------------------------------------------------- |
| `--cwd <dir>`         | Directory to start in (overrides the launch cwd).                                            |
| `--add-dir <dir>`     | Add a workspace directory beyond the working directory (repeatable).                         |
| `--allow-home`        | Allow starting in `~` without auto-switching to a temp dir.                                  |
| `--profile <name>`    | Use an isolated profile for auth, sessions, settings, and caches.                            |
| `--alias <name>`      | Create a shell shortcut for a named profile and exit; requires `--profile` or `OMP_PROFILE`. |
| `--config <file>`     | Load an extra `config.yml`-style overlay for this run (repeatable). An overlay that sets a setting the early composer draws (`tui.screen`, theme, symbols, composer shape, …) skips that frame; see `--prepaint`. |
| `--session-dir <dir>` | Directory for session storage and lookup.                                                    |
| `--no-session`        | Don't save the session (ephemeral).                                                          |

#### Session history

| Flag                                    | Description                                                                                                                                                                                                                                                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--continue`, `-c`                      | Continue the previous session.                                                                                                                                                                                                                                                                                |
| `--resume [id]`, `-r`, `--session [id]` | Resume a session by ID prefix or path, or open the picker when no value is given.                                                                                                                                                                                                                             |
| `--restore [id]`                        | Resume a session as `--resume` does, then go on with what its last process left unfinished when it crashed or was killed: the interrupted turn and the subagents it was running. Interactive only; takes no prompt. See [session operations](./session-operations-export-share-fork-resume.md#cli---restore). |
| `--fork <session>`                      | Fork a saved session (by ID prefix or path) into a new session. See [session operations](./session-operations-export-share-fork-resume.md).                                                                                                                                                                   |
| `--session-id <uuid>`                   | Open the saved session with this ID (a lowercase UUID) as `--resume <uuid>` does, or start a new session under it when none exists, so a launcher can pass the same ID every time. With `--session-dir`, it looks only there. `--fork` and `--no-session` always start a session under the ID, which must then be unused. Fails beside `--continue`, `--resume` or `--restore`, or when the ID is unused where it looked but taken elsewhere. The provider session ID follows it unless `--provider-session-id` is set. |
| `--from-claude`                         | Import a Claude Code session into OMP.                                                                                                                                                                                                                                                                        |
| `--from-codex`                          | Import a Codex session into OMP.                                                                                                                                                                                                                                                                              |
| `--from-agy`                            | Import an Antigravity CLI (`agy`) session into OMP.                                                                                                                                                                                                                                                           |
| `--export <session>`                    | Export a session file to HTML and exit.                                                                                                                                                                                                                                                                       |
| `--no-title`                            | Disable title auto-generation (equivalent to the `PI_NO_TITLE` [environment variable](./environment-variables.md)).                                                                                                                                                                                           |

`--continue`, `--resume`, `--restore`, `--fork`, and foreign-session imports require
persistence and cannot use `--no-session`. `--from-claude`, `--from-codex`, and
`--from-agy` are mutually exclusive and cannot be combined with `--continue`, `--resume`,
or `--fork`.

#### Model selection

| Flag                         | Description                                                                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `--model <id-or-role>` | Model or configured role to use (role: `slow` or `@slow`; fuzzy model match: `opus`, `gpt-5.2`; with a provider the id must be exact: `openai/gpt-5.2`). Optional `:level` and `:speed` suffixes in either order: `opus:high:fast` (speeds: `fast`, `ultrafast`, `slow`, `std`). |
| `--smol <id>`                | Smol/fast model for lightweight tasks (or `PI_SMOL_MODEL`).                                                                |
| `--slow <id>`                | Slow/reasoning model for thorough analysis (or `PI_SLOW_MODEL`).                                                           |
| `--plan <id>`                | Plan model for architectural planning (or `PI_PLAN_MODEL`).                                                                |
| `--preset <name>`            | Start on a saved model preset: its role models and default thinking level apply for that run only, and `--model`, `--smol`, `--slow` and `--plan` still win for the roles they name. |
| `--models <a,b,c>`           | Comma-separated model patterns for `Ctrl+P` cycling.                                                                       |
| `--provider <name>`          | Provider to use (legacy; prefer `--model`).                                                                                |
| `--api-key <key>`            | API key (defaults to env vars).                                                                                            |
| `--provider-session-id <id>` | Reuse a specific provider-side session id for continuity and cache scoping.                                                |
| `--prompt-cache-key <key>`   | Override the provider prompt-cache key for this session.                                                                   |
| `--service-tier <tier>`      | OpenAI service tier: `none`, `auto`, `default`, `flex`, `scale`, `priority`, or `ultrafast` (`none` omits `service_tier`). |
| `--no-judge`                 | Run judge-role calls only on the active model's provider; with no active model, nothing is judged.                         |
| `--no-spotlight`             | Send no Spotlight requests, unless the active model's provider is `stencil` and `spotlight.url` is the default.           |
| `--offline`                  | Both of the above, and keep memories, titles, commit messages, subagents, fallback models, web search, X reads, speech, image generation and descriptions, image questions, skill and MCP hints, job widgets and eval `completion()` on the active model's provider; a feature with no model there is skipped or fails. Not a network firewall: MCP servers and web fetches still go out. X URLs go to Grok only when the active model runs on xAI; otherwise they are read like any other page. |

See [providers](./providers.md) and [models](./models.md) for model resolution.

#### Thinking and reasoning

| Flag                  | Description                                                                                                                                               |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--thinking <level>`  | Set the thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or `auto`.                                                             |
| `--hide-thinking`     | Hide thinking blocks in TUI output (display only; does not disable model thinking).                                                                       |
| `--print-thoughts`    | Include thinking blocks in print-mode text output.                                                                                                        |
| `--external-thinking` | Use a private scratchpad while disabling supported GPT/Claude/Gemini reasoning. Use at your own risk: providers have flagged this request shape as abuse. |

#### Prewalk and plan modes

| Flag                            | Description                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--prewalk`                     | Arm a one-shot handoff at the first eligible edit/write turn, gated on a successful todo call when `todo` is active (default off). See [prewalk](./prewalk.md).                                                                                                                                                                                                       |
| `--no-prewalk`                  | Disable prewalk even if `prewalk.enabled` is set, and keep `prewalk.auto` out of the startup session; incompatible with `--prewalk`/`--prewalk-into`.                                                                                                                                                                                                                 |
| `--prewalk-into <id-or-role>`   | Arm prewalk with this target instead of the `smol` role.                                                                                                                                                                                                                                                                                                              |
| `--plan-yolo`                   | Start in read-only plan mode, auto-approve the model's plan proposal, then switch to the execution target to implement it.                                                                                                                                                                                                                                            |
| `--plan-yolo-into <id-or-role>` | Target model for plan-yolo execution (default the `smol` role); requires `--plan-yolo`.                                                                                                                                                                                                                                                                               |
| `--goal <objective>`            | Start a fresh interactive session in goal mode and begin working on the objective, without typing `/goal`. Requires `goal.enabled`; interactive only. Bypasses `autoResume`, and is rejected with a positional prompt, `@file` or stdin input, `--resume`/`--continue`/`--fork`/imports, `--plan-yolo`, `--no-tools`, or startup plan mode (`plan.defaultOnStartup`). |

#### Tools, approvals, and runtime

| Flag                       | Description                                                                                                                                                                                          |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--tools <a,b,c>`          | Comma-separated list of tools to enable (default: tools enabled in settings; a tool whose setting is off stays off).                                                                                 |
| `--no-tools`               | Restrict the session to the built-in tools named in `--tools` (none without it). Nothing else is loaded: no MCP servers, LSP, extensions (including extension-registered providers and hooks), custom tools, memory backend, auto-learn, Auto-QA or IRC. Subagents inherit the restriction. With `--output-schema`, `yield` is also kept. Goal and plan mode are unavailable. Cannot be combined with `--extension`, `--hook` or `--trusted-extension`. |
| `--no-lsp`                 | Disable LSP tools, formatting, and diagnostics.                                                                                                                                                      |
| `--no-pty`                 | Disable PTY-based interactive bash execution.                                                                                                                                                        |
| `--approval-mode <mode>`   | Override `tools.approvalMode` for this session (`always-ask`, `always-ask-cached`, `write`, or `yolo`). See [approval mode](./approval-mode.md).                                                     |
| `--auto-approve`, `--yolo` | Force yolo tier approval; explicit tool/user policies and provider safety checks still apply.                                                                                                        |
| `--advisor`                | Enable the advisor runtime (passively reviews each turn and injects notes). See [advisor / watchdog](./advisor-watchdog.md).                                                                         |
| `--wait-async` | Print mode: keep the run open for ordinary backgrounded calls and subagent results, even when `async.printWake` is off. See [Headless / print mode](#headless--print-mode). |
| `--max-time <duration>`    | Stop the session after this duration (e.g. `600`, `10m`, `1h`).                                                                                                                                      |
| `--output-schema <json\|path>` | Headless runs only: end the run with a `yield` whose data matches this schema (JTD or JSON Schema). A value starting with `{` is inline JSON; anything else is a file path. Adds the `yield` tool, also under `--no-tools`. See [structured output](#structured-output---output-schema). |
| `--output-schema-mode <mode>` | With `--output-schema`: `strict` (default) fails the run when the result cannot be made to fit the schema; `permissive` accepts a result that still fails it after the yield tool's retries and warns on stderr. |
| `--motion <mode>`          | Animation preset: `full` (default), `reduced` (250 ms spinners, no shimmer or blink/fade) or `none` (static spinners and title). Streaming text is unaffected; see `--max-fps`. Overrides `tui.motion` and `PI_MOTION` for this run.                  |
| `--spinner-interval <ms>`  | Milliseconds between spinner frames, terminal title included (default `80`, terminal title `250`; `0` = static). Overrides `tui.spinnerInterval` and `PI_SPINNER_INTERVAL` for this run.                                                                                  |
| `--max-fps <n>`            | Repaint ceiling in frames per second (default `30`; `1`–`120`), streaming text included; keystroke echo keeps 30 fps. Overrides `tui.maxFps` and `PI_MAX_FPS` for this run.                                                                          |
| `--prepaint <mode>`        | Draw the composer before startup finishes, so typing lands at once: `on` (default) skips it when another flag or a `--config`/`PI_CONFIG_FILES` overlay would change that frame, `off` never draws it early, `force` always does.                     |
| `--warn-cost <usd>`        | Warn once when the session's spend, subagents included, reaches this many USD. Overrides `session.warnCost`.                                                                                         |
| `--max-cost <usd>`         | Stop sending model requests once the session's spend reaches this many USD; a request already in flight can carry spend past it. Overrides `session.maxCost`.                                        |

#### Extensions, hooks, skills, and rules

| Flag                              | Description                                                                                                                                                                               |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--extension <path>`, `-e <path>` | Load an extension (repeatable). See [extensions](./extensions.md).                                                                                                                        |
| `--hook <path>`                   | Load a hook/extension file (repeatable). See [hooks](./hooks.md).                                                                                                                         |
| `--trusted-extension <abs-path>`  | Exact allowlist of existing absolute module files (repeatable); disables ambient extension discovery and package-root sub-discovery. Cannot be combined with `--extension`/`-e`/`--hook`. |
| `--plugin-dir <dir>`              | Add a local plugin directory to discovery (repeatable).                                                                                                                                   |
| `--no-extensions`                 | Disable extension, custom tool, and custom command module discovery (explicit `-e` paths still work).                                                                                                                             |
| `--skills <globs>`                | Comma-separated glob patterns to filter [skills](./skills.md) (e.g. `git-*,docker`).                                                                                                      |
| `--skill <path>`                  | Load a skill directory, `SKILL.md` file, or skills root outside discovery (repeatable); works under `--no-skills` and replaces a discovered skill of the same name. |
| `--only-mcp <names>`              | Comma-separated MCP server names; load only these and skip every other discovered server. Overrides `mcp.allowedServers` for this run; see [Scoping a session to named servers](./mcp-config.md#scoping-a-session-to-named-servers). |
| `--no-skills`                     | Disable skills discovery and loading.                                                                                                                                                     |
| `--no-rules`                      | Disable rules discovery and loading. See [context files](./context-files.md).                                                                                                             |
| `--no-context-files`              | Disable [context files](./context-files.md) (`AGENTS.md`, `CLAUDE.md`, ...) for the working directory and every `--add-dir` root. Subagents inherit it.                                   |

#### System prompt

| Flag                                  | Description                                                                                                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--system-prompt <text\|file>`        | Plain-text system prompt override (default: coding assistant prompt). See [system prompt customization](./system-prompt-customization.md).                                     |
| `--system-prompt-template <path>`     | Strictly read `<path>` as a system-prompt template; mutually exclusive with `--system-prompt`. See [system prompt customization](./system-prompt-customization.md). |
| `--agent-name <name>` | Agent name that rule `agents` frontmatter is matched against (default `main`), so a standalone `--mode rpc` or `-p` process can load the rules scoped to a named agent such as `implementer`. Only rule scoping changes: tools, model, prompt and main-session behaviour stay the same. |
| `--append-system-prompt <text\|file>` | Append plain text or file contents to the system prompt.                                                                                                                       |

#### Output mode

| Flag            | Description                                                                                                           |
| --------------- | --------------------------------------------------------------------------------------------------------------------- |
| `--mode <mode>` | Output/transport mode: `text` (default), `json`, `rpc`, `acp`, or `rpc-ui`. See [output modes](#output-modes---mode). |
| `--print`, `-p` | Process prompts non-interactively and exit.                                                                           |
| `--no-ui`       | With `rpc`/`rpc-ui`, make extensions headless without disabling rpc-ui tool UI.                                       |

#### Information

| Flag              | Description                                   |
| ----------------- | --------------------------------------------- |
| `--help`, `-h`    | Show help for `omp` or a subcommand and exit. |
| `--version`, `-v` | Print the installed version and exit.         |

### Headless / print mode

`--print` / `-p` runs `omp` non-interactively: it processes the prompts, writes
the last assistant response to stdout, and exits without entering the TUI. Text
output is emitted after the turn completes, not token-by-token; a `Working...`
indicator goes to stderr. This is the entry point for scripting and automation.

```sh
# Print the answer and exit
omp -p "Summarize the changes in the last commit"

# Include the model's thinking blocks in the printed text
omp -p --print-thoughts "Explain your reasoning for this refactor"

# Machine-readable output for pipelines
omp -p --mode json "List every TODO in src/" > todos.json

# Pipe a prompt via stdin
echo "review this diff" | omp -p
```

Related flags for headless runs:

- `--print-thoughts` — include thinking blocks in the printed text output.
- `--mode json` — emit structured events instead of rendered text.
- `--no-title` — skip title auto-generation (also `PI_NO_TITLE`).
- `--max-time <duration>` — bound the run.
- `--wait-async` — keep the run open for ordinary backgrounded calls and subagent results even when `async.printWake` is off (below).
- `--warn-cost <usd>` / `--max-cost <usd>` — warn at, or stop sending model requests from, a spend.

By default, print and JSON runs stay open for ordinary commands and eval cells
that move to the background, and for background subagents. A result can start
another turn in the same session. Text mode prints the answer of the last turn.
Use `--max-time` to bound unattended runs.

With `async.printWake: false`, print and JSON runs return once their prompts are
answered. Slow `bash` and `eval` calls stay in the foreground instead of moving
to the background on a timer. `--wait-async` restores the default behavior for
one run.

When a shell command returns, any jobs it leaves running (such as `cmd &` or
`nohup cmd &`) get their own job IDs. They do not keep a non-interactive run
open, even with `--wait-async`. Use `wait` before answering if you need their results.

Interactive sessions stop unregistered background work at session end, even
with `nohup` or `disown`. Print, JSON, RPC, and ACP do not perform this cleanup
and do not offer `o2ctl services`. Shell builtins still running in the background
end when omp exits. Named services launched with bash's `name` option are
available in every mode when `launch.enabled` is on.

```sh
# Run a long command directly and use its result in the same session
omp -p --max-time 2h "Run the integration suite and fix what fails"
```

`--mode json` emits a session header followed by events as JSON lines.
Incremental `message_update` events omit full partial-message snapshots; completed
messages arrive in `message_end`, and opaque provider replay payloads are omitted.
Terminal turn failures produce a nonzero exit status in both text and JSON modes.
A run stopped by `--max-cost` exits with status `3`: the cap message goes to
stderr (a `cost-gate` notice in JSON mode) and no answer is printed.

#### Structured output (`--output-schema`)

`--output-schema <json|path>` turns a headless run into a function that returns
JSON shaped by your schema. The model must finish with the `yield` tool, and its
`data` is checked against the schema (JTD or JSON Schema). A schema the `yield`
tool cannot enforce, such as one with an unresolvable `$ref`, is a usage error.
A value that starts with `{` is read as inline JSON; any other value is a path
to a schema file. The flag works with `-p`, piped stdin, and `--mode text` or
`--mode json`; interactive, `rpc`, `rpc-ui`, and `acp` launches are refused with
a usage error. `--no-tools` still applies: the run keeps the tools named in
`--tools` (none without it) plus `yield`; `--extension` stays rejected with it.
While the `yield` tool is required, `todo` is not offered unless prewalk claims
it: an explicit `--prewalk` or `prewalk.enabled` on a new session, or
`prewalk.auto` once its first plan nudge fires mid-run. Naming `todo` in
`--tools` does not add it; only prewalk claiming it does. A relative schema
path is read from the directory you launched omp in, even with `--cwd`.

```sh
omp -p --no-tools --output-schema schema.json "Classify this change: $(git diff)" > result.json
omp -p --output-schema '{"properties":{"ok":{"type":"boolean"}}}' --output-schema-mode permissive "Is the build green?"
```

- In text mode stdout carries only the assembled result as JSON and a newline.
  The assistant's prose is not printed; diagnostics go to stderr.
- `--mode json` adds no event and the stream is otherwise unchanged. The result
  is the `data` of the last `tool_execution_end` event with `toolName: "yield"`,
  `isError: false` and `details.status: "success"`, and it counts only when the
  exit status is `0`. A result submitted in parts (`type` labels) ends at the
  closing yield, the one whose `type` is not a list: if it carries `data`, that
  `data` is the whole result and replaces the sections; only a closing yield
  without `data` merges the sections by label. `complete: true`, or a section
  sent on the forced last reminder, also closes the result. Text mode assembles
  it for you. Yields of `task` subagents are not emitted as `yield` events.
- The yield tool asks the model to correct a result that fails the schema up to
  three times. After that `strict` mode aborts the `yield` with the schema error
  and the run fails (exit `4`). `permissive` mode accepts the data instead
  (`schemaOverridden` in the event's `details`) and warns on stderr, so the
  printed JSON can still violate the schema. The yield tool checks each section
  alone and the assembled result only when the run finishes, so a successful
  `yield` event is not proof of a valid result: trust it only at exit `0`.
- Each prompt of the run (the piped or `@file` message and every positional
  message) starts fresh: only the last prompt's result is printed. The result of a
  job that holds the run, arriving after a `yield`, invalidates it, and the
  model must yield again; a `cmd &` job's result does not.
- A model that stops without calling `yield` gets up to three reminders; the
  last one forces the tool where the provider supports it, and a section
  submitted then ends the run. A reminder starts only once the run has ended:
  with `async.printWake` on (the default) omp first waits for jobs that hold the
  run (ordinary backgrounded calls and subagents; `cmd &`/`nohup` jobs never
  do); with it off, a run still waiting on jobs gets no reminder and exits `4`.
  A provider error, the `--max-cost` cap, `--max-time`, or a signal ends the run
  without further reminders.
- The schema and the mode (`strict` unless you pass `--output-schema-mode`) are
  also the defaults of the `task` subagents the run starts.

Exit status:

| Status | Meaning |
| ------ | ------- |
| `0` | A result was printed (a permissive override still exits `0`, with a stderr warning). |
| `1` | `--max-time` expired, or the turn failed (provider error, aborted turn), even after a `yield`. |
| `2` | Usage error, including an unreadable or invalid schema and a non-headless launch. |
| `3` | `--max-cost` stopped the run. |
| `4` | The run ended without a valid result: no `yield` after the reminders, a `yield` that reported an error or was aborted by `strict`, a result that fails the schema in `strict` mode, a `yield` superseded by a holding job's result and never replaced, or a run still waiting on jobs with `async.printWake` off. |

`plan.defaultOnStartup` is ignored in print mode because there is no plan-review
UI. Use `--plan-yolo` for unattended planning and implementation.

In print mode the system prompt omits TUI-only guidance (visuals, LaTeX/color
formatting, emoji reactions, personality).

The [advisor / watchdog](./advisor-watchdog.md#headless-runs) doc describes
print-mode disposal semantics when the advisor runtime is enabled.

### Output modes (`--mode`)

| Mode     | Description                                                                                                                                                       |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text`   | Rendered text. Omitting `--mode` allows the TUI; explicit `--mode text` selects non-interactive text output.                                                      |
| `json`   | Newline-delimited JSON event stream for headless/machine consumption; `-p` is optional.                                                                           |
| `rpc`    | Line-delimited JSON command/response/event transport over stdio (not JSON-RPC 2.0). See [RPC](./rpc.md).                                                          |
| `rpc-ui` | RPC transport with UI extension events enabled.                                                                                                                   |
| `acp`    | Agent Client Protocol server over stdio. Equivalent to the [`acp`](#subcommands) subcommand; see [approval mode → ACP sessions](./approval-mode.md#acp-sessions). |

`--no-ui` (with `--mode rpc` or `--mode rpc-ui`) runs extensions headless: `ctx.hasUI` is `false`, extension dialogs resolve to defaults, and extension presentation updates are dropped. In `rpc-ui`, tool UI such as `ask` still sends `extension_ui_request` frames for the host to answer. Host-issued `login` UI is unaffected. See [RPC startup](./rpc.md#startup).

## Subcommands

Run `omp <command> --help` for each command's own flags and examples.

| Command                     | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | See also                                                                                                                                             |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `launch`                    | Start a coding session (the default command).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | [Launch flags](#launch-flags)                                                                                                                        |
| `acp`                       | Run omp as an ACP (Agent Client Protocol) server over stdio.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | [approval mode](./approval-mode.md#acp-sessions)                                                                                                     |
| `auth-broker`               | Manage the omp auth-broker (credential vault).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | [auth broker / gateway](./auth-broker-gateway.md)                                                                                                    |
| `auth-gateway`              | Run an auth-gateway: an HTTP forward proxy backed by the configured broker (`serve`), or JSON lines on stdin/stdout for a parent process with your own credentials (`stdio`).                                                                                                                                                                                                                                                                                                                                                                                                                                          | [auth broker / gateway](./auth-broker-gateway.md)                                                                                                    |
| `agents`                    | Manage bundled task agents.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | [task agent discovery](./task-agent-discovery.md)                                                                                                    |
| `bench`                     | Benchmark models: TTFT/prefill vs decode throughput with p50/p95 across chat, prefill, generation, and prompt-cache workloads, rendered in a live dashboard (`--prefill-bytes` sizes the synthetic prefill input). `--detailed` runs single-user, `--par`-way parallel (aggregate tok/s and scaling), and prefill phases per model.                                                                                                                                                                                                                                                                                    |                                                                                                                                                      |
| `browser-relay`             | Run the local CDP relay used by Eval's browser API to drive your own Chrome tabs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | [computer use](./computer-use.md)                                                                                                                    |
| `cleanse`                   | Detect and fix project diagnostics with weighted parallel subagents.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |                                                                                                                                                      |
| `collab`                    | List active local Collab hosts without exposing URLs; `collab link <instanceId\|pid>` retrieves a control link (`--view` for view-only).                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | [collab](./collab.md)                                                                                                                                |
| `clip`                      | Upload a `/record` recording to live.omp.sh as a public clip and print its URL.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |                                                                                                                                                      |
| `commit`                    | Generate a commit message and update changelogs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |                                                                                                                                                      |
| `completions`               | Print a shell completion script (bash, zsh, or fish).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |                                                                                                                                                      |
| `compress`                  | Rewrite a text file into the dense prompt register, reporting what it drops.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |                                                                                                                                                      |
| `config`                    | Manage configuration settings.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | [config usage](./config-usage.md), [settings](./settings.md)                                                                                         |
| `debug`                     | Profile (main thread and every subagent worker), dump a report bundle, or collect memory stats of a running omp session from another terminal over SIGUSR2; results land in `~/.omp/reports`. Only signals a session that advertises the handler (`~/.omp/debug/<pid>.ready`), and needs the target's main event loop to come back: a wedged main thread cannot answer.                                                                                                                                                                                                                                                |                                                                                                                                                      |
| `dry-balance`               | Dry-run OAuth account balancing across random session ids.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |                                                                                                                                                      |
| `find`                      | Semantic search for implementing files and line ranges.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |                                                                                                                                                      |
| `gc`                        | Run storage garbage collection.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |                                                                                                                                                      |
| `grep`                      | Test the grep tool from the CLI. (The [`grep` tool](./tools/grep.md) is a separate agent tool.)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |                                                                                                                                                      |
| `gallery`                   | Preview tool, composer, and status-line renderers in a deterministic gallery.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |                                                                                                                                                      |
| `git`                       | Interactive fullscreen git UI: split diff viewer, staging sidebar, and commit composer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |                                                                                                                                                      |
| `grievances`                | View, clean, or push reported tool issues (auto-QA grievances).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |                                                                                                                                                      |
| `if-bench`                  | Benchmark instruction following and working memory: one cached thread of glyph array actions with a cat-sound directive that moves through the prompt.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |                                                                                                                                                      |
| `images`, `img`             | Inspect, diagnose, probe, and purge image publication backends.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |                                                                                                                                                      |
| `install`                   | Install or link an extension package (alias of `plugin install` / `plugin link`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | [extensions](./extensions.md)                                                                                                                        |
| `join`                      | Join a shared collab session (same as `/join`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | [collab](./collab.md)                                                                                                                                |
| `login`                     | Log in to a model provider from the terminal (counterpart of `/login`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |                                                                                                                                                      |
| `models`                    | List, search, and refresh available models.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | [models](./models.md)                                                                                                                                |
| `plugin`, `plugins`         | Manage plugins (install, uninstall, list, etc.).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | [extensions](./extensions.md), [marketplace](./marketplace.md)                                                                                       |
| `play`                      | Replay a `/record` recording in the terminal; Space pauses and `q` quits.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |                                                                                                                                                      |
| `predict`                   | Compare word-completion engines' live ghost text for a prompt.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |                                                                                                                                                      |
| `ps`                        | List and control daemon-supervised background processes (logs, stop, kill, restart).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |                                                                                                                                                      |
| `say`                       | Synthesize text with the local TTS engine and play it through the speakers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | [tts tool](./tools/tts.md)                                                                                                                           |
| `share`                     | Share a saved session via an encrypted link (same as the `/share` slash command).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | [session operations](./session-operations-export-share-fork-resume.md)                                                                               |
| `setup`                     | Run onboarding setup or install dependencies for optional features.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |                                                                                                                                                      |
| `shell`                     | Interactive shell console.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |                                                                                                                                                      |
| `read`                      | Show what the read tool will return for a path, URL, or internal URI. (The [`read` tool](./tools/read.md) is a separate agent tool.)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |                                                                                                                                                      |
| `render`                    | Draw a session's entire thread through the production transcript pipeline (with repaint timing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |                                                                                                                                                      |
| `skill`, `skills`           | Install, search, publish, and manage skills on skills.omp.sh.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | [skills](./skills.md)                                                                                                                                |
| `ssh`                       | Manage SSH host configurations.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |                                                                                                                                                      |
| `stats`                     | View usage statistics.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |                                                                                                                                                      |
| `stream`                    | Broadcast local OMP session screens and chat to a public live channel.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |                                                                                                                                                      |
| `update`                    | Check for and install updates; `--canary`/`--stable` switch release channels.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |                                                                                                                                                      |
| `usage`                     | Show provider usage limits for every authenticated account, flagging saved resets close to expiry; `usage clients` breaks token burn down per client (with `--days`), `usage invalidate` drops cached reports, `usage accounts` lists each OAuth account's provider and identity key (the key `task.agentAccountPools` and broker account pools take; no tokens, `--json` supported), and `usage reset` lists each Codex and Claude account's saved rate-limit resets by `<provider>/<credential id>` (`--json`, `--redact`) and `usage reset <provider>/<credential id>` spends one, also from an auth-broker client. | [Task agent discovery](./task-agent-discovery.md#model-and-structured-output-precedence), [saved resets](./settings.md#saved-reset-auto-consumption) |
| `tiny-models`               | Download tiny local models for session titles, memory, and word completion.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | [local models](./local-models.md)                                                                                                                    |
| `token`                     | Get the API key or OAuth token for a provider.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | [secrets](./secrets.md)                                                                                                                              |
| `toks`                      | Count file or text tokens with the embedded offline tokenizers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |                                                                                                                                                      |
| `ttsr`                      | Inspect and test Time-Traveling Stream Rules (TTSR). (Covers the CLI command; the [TTSR feature](./ttsr-injection-lifecycle.md) is documented separately.)                                                                                                                                                                                                                                                                                                                                                                                                                                                             |                                                                                                                                                      |
| `worktree`, `wt`            | Add, list, or clear git worktrees; uses clone-first behavior when enabled.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |                                                                                                                                                      |
| `wm-bench`                  | Estimate reliable working-memory span by filtering and sorting shuffled lists of Korean and Chinese names. | [Working-memory benchmark](#working-memory-benchmark) |
| `size-bench`                | Estimate model parameter count and parametric memory profile via incompressible Wikidata facts and public-domain text memorization. | [Parameter-size benchmark](#parameter-size-benchmark) |
| `search`, `q`, `web-search` | Test web search providers from the CLI.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | [web_search tool](./tools/web_search.md)                                                                                                             |

> `install`, `join`, `browser-relay`, `auth-gateway`, and `tiny-models` are also
> reachable through related mechanisms (the `plugin` command, the `/join` slash
> command, and so on). The table lists each as it is registered in
> `packages/coding-agent/src/cli-commands.ts`.

### Working-memory benchmark

```bash
omp wm-bench opus:off sonnet:off --seed 42
```

Each model or effort gets the same seeded lists in fresh requests, starting at
`--start` (default: 8) and doubling until the first non-pass or `--max`
(default: 6,000 names), then bisecting between the last pass and first task
failure (`--refine`, default: 2 steps) to narrow the cutoff. Each list mixes
Korean names in Hangul and Chinese names in Hanzi in `[N] Name` form; the task
is to copy only the Korean entries, sorted by their original numeric labels.

The output reports the estimated reliable working-memory span (`~N` items),
whether the model solved it via direct attention (`direct`) or chain-of-thought
(`CoT`), the failure's set-match fidelity or ordering breakdown, and where the
span lands relative to calibrated open-weight reference models in the same mode.
Token-limit and provider errors report a lower bound (`≥N`) rather than a
measured upper cutoff. `--json` includes attempted fixtures, replies, span
estimates, and token counts.

### Parameter-size benchmark

```bash
omp size-bench opus sonnet haiku
```

Estimates total parameter count from two deterministic, zero-judge probe sets
grounded in incompressible knowledge capacity scaling (Allen-Zhu & Li 2024;
arXiv:2604.24827; arXiv:2605.29223):

1. **Wikidata founding years** (96 probes stratified across 6 Wikipedia
   sitelink tiers, from globally famous institutions to 1–2 sitelink long-tail
   entities).
2. **Public-domain text memorization** (96 unique mid-text next-word probes
   across 16 Project Gutenberg classics).

Reasoning is disabled by default so scores measure static weight capacity
rather than test-time compute (pass an explicit suffix such as `opus:high` to
override). The calibration curve was fit on 30 open-weight models (3B–1T across
7 vendors: combined LOO $R^2 = 0.87$, 1.41× median fold error; dense LOO
$R^2 = 0.88$, 100% within 2×). Alongside the estimated parameter band and
dense/MoE equivalents, output reports epistemic refusal deflation (flagging
heavy refusers as lower bounds with a refusal-immune verbatim-only estimate),
median year miss on wrong guesses, encyclopedic-vs-verbatim corpus skew, and
the `T1→T6` frequency-tier recall curve. Use `--probes 48` for a faster
stratified half-run.

`__complete` is an internal, hidden subcommand used by shell completion scripts.

### Worktree clones

When `worktree.clone` is enabled, `omp worktree add` and other clone-first
worktree callers carry relocatable ignored caches such as `node_modules`.
Directories containing `pyvenv.cfg` or `CMakeCache.txt` are not carried, even
when they are nested or ignore themselves. Recreate Python environments and
CMake build trees in the new worktree so their absolute paths name the new
checkout. Tracked files inside excluded directories are restored from Git;
when keeping changes, their live source contents and staged state are preserved.

Clean clones also discard carried files that are untracked under the target
commit's own ignore rules, after its tree and index have been written. Caches
ignored by the target remain, even if the source did not ignore them. Nested
repositories are preserved and symlinks are not followed. This target-ignore
cleanup is skipped when keeping the source's uncommitted changes.

Apart from those, every ignored file is carried, not only build caches: `.env` files,
local credentials, signing configs such as `key.properties`, and editor or tool
state arrive in the new worktree as independent copies. Those copies do not
follow later changes in the source checkout, and a `post-checkout` hook that
links a shared file will find a regular file already in place. There is no
per-path exclude list; set `worktree.clone: false` to create worktrees with a
plain checkout instead.
