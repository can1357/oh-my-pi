# vibe-acp-orchestrator — assumptions and protocol report

A small Bun runner that drives the **official** Mistral Vibe ACP agent
(`vibe-acp`, Vibe 3.2.1, `agent_client_protocol` 1.0.0, ACP schema v1.23.0,
protocol version 1) from OMP as an ACP **client**, one scoped prompt per run.
It uses OMP's own ACP implementation (`@oh-my-pi/pi-utils/acp`:
`ClientSideConnection`, `ndJsonStream`, `RequestError`) — the same surface the
Antigravity CLI provider host (`packages/ai/src/providers/antigravity-cli/host.ts`)
uses. That host is a provider-specific, stateful bridge for `agy`; no generic
or Vibe ACP runner existed, so this subtree adds one rather than duplicating it.

```
<credential-wrapper> bun tools/vibe-acp-orchestrator/cli.ts \
  --allowed-root <dir> [--cwd <dir>] (--prompt <text> | --prompt-file <file|->) \
  [--agent <path/to/vibe-acp>] [--model <name> | --keep-model] [--allow-write] \
  [--timeout-ms <n>] [--verbose]
```

Exit codes: `0` stop reason `end_turn`, `1` run failed, `2` usage or scope
error (nothing spawned), `124` timeout, `130` interrupted.

## OMP extension: `delegate_to_vibe`

`src/extension.ts` is an extension factory (default export) that registers
exactly **one** tool, `delegate_to_vibe`, and nothing else. It is **not a
model provider**: it never calls `registerProvider`, never exposes other OMP
tools to Vibe, and Vibe keeps its own tool loop inside the bounded cwd.

- Parameters (via `pi.zod`): `task` (string), optional `cwd`, `model`,
  `write` (boolean). Arguments are re-checked at runtime.
- Scope: the allowed root is `resolveSessionRoot(ctx.cwd, ctx.cwd)`; `cwd` is
  resolved against it and refused (before anything is spawned) when it falls
  outside, including through symlinks.
- Each call spawns one `vibe-acp` from `PATH` (no arguments, no other
  binary), with the caller's prepared environment unchanged, runs
  `runSession`, and always terminates the child's process tree. The caller's
  abort signal is propagated (plus a 15-minute ceiling).
- Supports **basic read/write tasks** only: reads inside cwd; writes inside cwd
  only with `write: true`; **execute permissions and terminal requests are
  rejected**, as are fetch, mode switches and unknown tool kinds.
- Result: Vibe's final text (redacted) plus a one-line summary; `isError` for
  every outcome except stop reason `end_turn` — other and unknown stop reasons
  are refused. `details`: `outcome`, `stopReason`, `error`, `sessionId`, `cwd`
  (relative), `model` (requested/status/current), tool-call, permission and
  file-operation counts, refused requests, `usage`, `context`,
  `agentExitCode`. No credentials, environment or raw protocol frames.
- Approval tier: `write` when `write: true`, otherwise `read`.

## Wire flow

| Step | ACP call                    | Runner behavior                                                                                                                                                                                   |
| ---- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `initialize`                | `protocolVersion: 1`; `clientCapabilities: { fs: { readTextFile, writeTextFile }, terminal: false }`; `clientInfo: omp-vibe-acp-orchestrator 0.1.0`. A different protocol version aborts the run. |
| 2    | `session/new`               | `cwd` = real path of `--cwd`, which must lie inside the real `--allowed-root`; `mcpServers: []`; no `additionalDirectories`.                                                                      |
| 3    | `session/set_config_option` | `configId: "model"`, only when the requested model differs from `currentValue`.                                                                                                                   |
| 4    | `session/prompt`            | One text block.                                                                                                                                                                                   |
| 5    | `session/close`             | When `agentCapabilities.sessionCapabilities.close` is advertised (Vibe does).                                                                                                                     |
| —    | `session/cancel`            | Sent on timeout/interrupt before the process tree is killed.                                                                                                                                      |

The runner never calls `authenticate`. An `auth_required` error (`-32000`,
Vibe's `UNAUTHENTICATED`, e.g. "Missing API key for mistral provider.") is
reported as such and the run ends.

## Model selection

Vibe 3.2.1 exposes `configOptions` ids `mode`, `model`, `thinking` (plus
`agent` when several agents exist). The `model` select's values are catalog
aliases (e.g. `deepseek-v4-1-flash-1017`); names are display names. The
default request is `DeepSeek V4.1 Flash`, matched as: exact value → same
normalized key (lowercase alphanumerics) of value or name → unique prefix
match (the dated alias). Results:

When the initial model picker omits or ambiguously matches the requested model,
one `config_option_update` is awaited for at most ten seconds (adjustable with
`modelSelectionTimeoutMs`). The option appearing there updates the selection;
continued unavailability, ambiguity, or timeout still fails closed without an
inference attempt. A selector that never names a model is preserved as
`unsupported`. A timeout falls back to the first `session/new` option list, not
serving Mistral Large implicitly.

- `active`: already current — no `set_config_option` call. Vibe implements the
  set with `config.write_model`, which persists to `VIBE_HOME`; skipping a
  no-op set keeps the config file untouched.
- `set`: the call is made and the returned `currentValue` must equal the
  chosen value, otherwise the run fails before prompting.
- `unavailable` / `ambiguous`: the run fails **before prompting**; it never
  silently prompts another model.
- `unsupported` (no `model` select option): the agent's configured model is
  kept and reported.
- `--keep-model` skips selection entirely (`not-requested`).

## Client callbacks

- `session/update`: only the run's own session. Text from
  `agent_message_chunk` is concatenated (redacted) into `text`; thought chunks
  are only counted; `tool_call`/`tool_call_update` are tracked (title, kind,
  status, locations); `usage_update` and `config_option_update` feed the
  report. Other updates are ignored.
- `session/request_permission`: kind and locations come from the request or the
  tracked tool call (Vibe sends only the id for main-session calls). Only
  `allow_once` is ever selected — never `allow_always`,
  `allow_always_permanent` or the path-scoped session/permanent grants, which
  Vibe would persist. `read`/`search`/`think` are allowed when every named path
  is inside the workspace; `edit`/`delete`/`move` additionally need
  `--allow-write` and at least one named path; everything else (`execute`,
  `fetch`, `switch_mode`, `other`, unknown) gets `reject_once`. Without a
  `reject_once` option the answer is `cancelled`.
- `fs/read_text_file`: absolute path whose real path (symlinks resolved) is
  under the workspace; 1-based `line` and `limit` honored. Otherwise
  `-32602` (scope) or `-32002` (not found).
- `fs/write_text_file`: refused unless `--allow-write`. The nearest existing
  ancestor is resolved for real, dangling symlinks are refused, the target must
  be strictly inside the workspace, and the file is opened with `O_NOFOLLOW`.
- `terminal/create`: explicitly refused (`-32601`, recorded in `refused`).
  `terminal: false` is advertised, so Vibe runs shell commands through its own
  tool, which asks permission as kind `execute` — rejected above.
- `elicitation/*`: not advertised; Vibe then disables its interactive tools.
- Extension notifications are acknowledged by name in verbose status only.

Why advertise fs write even without `--allow-write`: Vibe routes file tools
through the client only when the client advertises them (`_client_descriptor`
→ `client_tools: filesystem/read|write`). Advertising them makes every file
access pass through the scoped handlers instead of Vibe touching disk itself
under its `accept-edits` policy.

## Process and output hygiene

- `vibe-acp` is spawned as given (`--agent` must be named `vibe-acp`; default is
  the one on `PATH`) with `detached: true` (own session and process group), the
  session root as cwd, and the caller's environment **unchanged** — the runner
  never reads, resolves or adds credentials, metadata or User-Agent fields.
- Shutdown (normal end, timeout, SIGINT/SIGTERM): snapshot the descendants
  (`/proc`, pid + start time), close stdin, wait up to 2 s, then SIGTERM and
  later SIGKILL the process group plus the snapshotted descendants (catching
  helpers that started their own session). Zero, one, and our own group are
  never signalled; a reused pid is never signalled (start time must match).
- stdout: exactly one JSON result line (`ok`, `timedOut`, `stopReason`,
  `sessionId`, `agent`, `model`, `text`, `toolCalls`, `permissions`, `fs`,
  `refused`, `usage`, `context`, `error`, `agentExitCode`). No environment, no
  raw protocol frames, no stderr content.
- stderr: without `--verbose`, at most one `error: …` line. With `--verbose`,
  `[vibe-acp] …` status lines plus, on failure, the agent's last stderr line.
  Every printed message is redacted (Bearer/Basic values, `*key|token|secret…=`
  values, JWTs, `sk-…`, mixed-case 32+ char tokens) and cut to one line.
- Prompt input (`--prompt-file`, `-` for stdin) is capped at 256 KiB.

## Assumptions and limits

- Linux host: descendant tracking reads `/proc`; elsewhere only the process
  group is signalled.
- Permission location checks are lexical (the tool call's paths may not exist
  yet); the fs handlers enforce real-path scoping. A path swapped for a symlink
  between check and use is narrowed by `O_NOFOLLOW` on the final component.
- Tools Vibe runs itself (MCP disabled here; shell via permission) are bounded
  only by the permission answers above and Vibe's own policy in `VIBE_HOME`.
- One prompt per run; no `session/load`/`resume`/`fork`.

## Evidence (2026-12-07/08, no credentials)

- `bun test tools/vibe-acp-orchestrator/test` — scope, policy/normalization,
  approval, in-process fake-agent transport, CLI end-to-end (fake `vibe-acp`
  over stdio, including timeout teardown of an in-group and a
  separate-session grandchild), and the extension tool (single registration,
  summary/usage, write gating, cwd refusal, stop-reason refusal, abort
  teardown).
- Real `vibe-acp` 3.2.1 under `env -i` with a scratch `VIBE_HOME` and no key:
  `initialize` → protocol 1, agent `@mistralai/mistral-vibe` 3.2.1, auth method
  `browser-auth`, capabilities `loadSession`, `promptCapabilities`,
  `mcpCapabilities`, `sessionCapabilities`, `auth`; `session/new` → `-32000`
  "Missing API key for mistral provider."; the CLI exits 1 with that error, no
  prompt sent, no leftover processes.
