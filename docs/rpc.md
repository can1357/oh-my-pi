# RPC Protocol Reference

RPC mode runs the coding agent as a newline-delimited JSON protocol over stdio.

- **stdin**: commands (`RpcCommand`), extension UI responses, host-tool updates/results, and host-URI results
- **stdout**: a ready frame, command responses (`RpcResponse`), session/agent events, extension UI requests, and host-tool/host-URI requests and cancellations

This is a custom JSONL protocol, not JSON-RPC 2.0.

Primary implementation:

- `packages/coding-agent/src/modes/rpc/rpc-mode.ts`
- `packages/coding-agent/src/modes/rpc/rpc-types.ts`
- `packages/coding-agent/src/session/agent-session.ts`
- `packages/coding-agent/src/session/agent-session-events.ts`
- `packages/agent/src/agent.ts`
- `packages/agent/src/agent-loop.ts`

## Startup

```bash
omp --mode rpc [regular CLI options]
```

Behavior notes:

- `@file` CLI arguments are rejected in RPC mode.
- `--no-ui` (with `--mode rpc` or `--mode rpc-ui`) runs extensions headless: `ctx.hasUI` is `false`, dialogs resolve to their defaults, and extension presentation updates are dropped. With `rpc-ui`, tool UI such as `ask` remains enabled. With `rpc`, no UI requests are emitted except for a host-issued `login`. See [Extension UI Sub-Protocol](#extension-ui-sub-protocol) for the exact boundaries.
- CLI RPC modes disable automatic session title generation (`PI_NO_TITLE=1`) to avoid an extra model call. `rpc-ui` also sets `PI_NO_PTY=1`.
- RPC/ACP pin neutral defaults for settings declaring the corresponding `protocolDefault`, including task isolation/execution, memory, advisor, and advisor tier settings. RPC additionally pins async-job and bash/eval auto-background defaults. Explicit project/global config, `--config`, and isolated settings remain authoritative; on-disk config changes are watched in long-lived CLI RPC processes. Todo settings are not host-defaulted.
- The process claims stdin before extension discovery, then parses it one non-empty JSONL line at a time. Malformed JSON emits a recoverable `command: "parse"` failure and does not terminate the loop.
- At startup it writes a `ready` frame before processing commands. The frame advertises supported protocol versions and transport limits.
- A startup resume (`--continue`, `--resume`) whose saved models can no longer be resolved (a provider was renamed or removed, a model id changed, or credentials are missing) fails closed rather than send the transcript to another model: the process writes `{ type: "notice", level: "error", message: "Could not restore model <provider/id>", source: "session-model-restore" }` to stdout, then exits with code `1` without a `ready` frame. `--model` at startup picks the model explicitly and skips the check. A host that needs to recover in-process should start without `--continue`/`--resume` and bind the session with [`open_session`](#open_session-payload) or `switch_session`, which fail as a recoverable command error on the same condition and accept an explicit `provider`/`modelId`.
- Extension startup (`session_start`) runs after `ready`. While it runs, only `extension_ui_response` (an extension may be waiting on a dialog) and `set_ask_dialog` are handled; every other valid frame is read and waits, in order, until startup finishes (a malformed line still gets its `parse` failure at once). If stdin closes during startup, dialogs the extension awaits are rejected so startup can finish.
- When stdin closes, pending extension UI, host-tool, and host-URI requests are rejected and pending sandbox host and access requests are denied; accepted commands are drained, the session is disposed, pending stdout is delivered, and normal shutdown exits with code `0`. A session-persistence failure still latched at disposal exits with code `1` after delivering its `notice` frame.
- Responses/events are written as one JSON object per line.

## Transport and Framing

Protocol v1 stdout frames are a single JSON object followed by `\n`. The server caps each physical stdout frame at 1 MiB, including the newline. Inbound frames are always one unchunked JSONL object; clients SHOULD keep them within the advertised physical-frame limit. Input is not reassembled from `rpc_chunk` frames.

A stdin record over the ready frame's `maxReassembledFrameBytes` (64 MiB) is reported as a `parse` error once it passes that cap, and its bytes are skipped through its newline, so the next record still runs. A record that is not valid UTF-8 is reported as a `parse` error and is not run.

The initial ready frame uses protocol v1 and advertises the opt-in lossless transport:

```json
{
	"type": "ready",
	"protocolVersion": 1,
	"supportedProtocolVersions": [1, 2],
	"maxFrameBytes": 1048576,
	"maxReassembledFrameBytes": 67108864,
	"supportsBashExcludeFromContext": true
}
```

Clients that support protocol v2 SHOULD immediately send:

```json
{ "id": "protocol-1", "type": "negotiate_protocol", "protocolVersion": 2 }
```

After the success response, oversized stdout objects use an uninterrupted sequence of `rpc_chunk` frames rather than content truncation. Each chunk carries a base64 segment of the UTF-8 JSON object:

```json
{
	"type": "rpc_chunk",
	"chunkId": "rpc-1",
	"index": 0,
	"count": 7,
	"byteLength": 1600042,
	"data": "eyJ0eXBlIjoicmVzcG9uc2UiLC4uLn0="
}
```

Clients MUST validate `chunkId`, `index`, `count`, and `byteLength`, reject interleaved or interrupted sequences, enforce the advertised reassembly limit, concatenate decoded bytes in index order, decode them as strict UTF-8, and parse the result as one JSON object. The TypeScript `RpcFrameDecoder`, exported from `@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame`, implements this validation. The bundled TypeScript and Python `RpcClient` implementations and the Rust and Go clients negotiate v2 automatically when the ready frame advertises it.

For an oversized `agent_end` in either version, the encoder first removes the leading messages already delivered unchanged in `message_end` frames and adds `messageCount` with the original count. Hosts must retain streamed messages rather than treating `agent_end.messages` as a complete transcript.

Legacy clients may ignore the added ready fields and remain on v1. In v1, an oversized response becomes `success: false` with `error: "RPC response exceeded the transport limit"`; oversized events may have strings, arrays, or object fields elided. If a v2 logical frame exceeds 64 MiB after terminal-frame compaction, responses receive the same overflow error, other events produce `rpc_frame_error`, and `agent_end` falls back to an empty `messages` array plus `messageCount`. Large history APIs should use pagination rather than depending on arbitrarily large logical frames.

Output goes directly to stdout while the reader keeps up. Under backpressure, the server spills pending bytes to private temporary files and drains them in 64 KiB blocks, preserving frame order. At most **128 MiB** of undelivered output is spooled; a reader that keeps draining is never cut off however much output passes through, because each spool file stops taking appends at 16 MiB and is removed once delivered. A frame that would take the undelivered backlog past the limit is not written: the spool is removed and output fails instead of silently dropping protocol events. While the backlog lasts, consecutive `text_delta`, `thinking_delta`, and `toolcall_delta` updates of the same content block (in the session's `message_update` frames and in `subagent_event` payloads) are merged into one `message_update` whose `delta` is their concatenation and whose `message`/`partial` snapshots are the latest, so the spool does not store a full snapshot per token. Merging never crosses another frame of the same stream or any non-delta frame; updates of different streams (the session's message, each subagent) may arrive reordered relative to each other. The files are also removed when the process shuts down. Output or spool failures are logged, dispose the session, and exit with code `1`.

Clients MUST keep reading stdout, including after closing stdin. Normal EOF and extension-requested shutdown wait for pending output delivery as long as the reader keeps accepting it; once no write completes for **30 seconds**, delivery fails (exit code `1`). The deadline applies only to output delivery at shutdown, not to active output, accepted commands or session disposal.

### Outbound frame categories (stdout)

1. Ready frame (`{ type: "ready" }`)
2. `RpcResponse` (`{ type: "response", ... }`)
3. `AgentSessionEvent` objects (`agent_start`, `message_update`, etc.)
4. `RpcExtensionUIRequest` (`{ type: "extension_ui_request", ... }`)
5. Host tool requests/cancellations (`host_tool_call`, `host_tool_cancel`)
6. Host URI requests/cancellations (`host_uri_request`, `host_uri_cancel`)
7. Extension errors (`{ type: "extension_error", extensionPath, event, error }`)
8. Available-commands updates (`{ type: "available_commands_update", commands }`), emitted at startup and whenever command metadata changes
9. Prompt completion (`{ type: "prompt_result", id?, agentInvoked, status, error?, sessionSettled }`), unless the response already completed the prompt locally; see [`prompt` payload](#prompt-payload)
10.   Session quiescence (`{ type: "session_settled" }`); see [Yield vs settled](#yield-vs-settled)
11.   Subagent frames (`subagent_lifecycle`, `subagent_progress`, `subagent_event`), gated by `set_subagent_subscription`
12.   Side-question frames (`btw_delta`, `btw_record`); see [Side questions](#side-questions-btw)
13.   Builtin slash-command side channels (`command_output`, `session_info_update`, `config_update`)
14.   Transport overflow notifications (`rpc_frame_error`), when an event cannot fit within the transport limits
15.   Live voice frames (`live_phase`, `live_levels`, `live_transcript`, `live_end`); see [Live Voice Sub-Protocol](#live-voice-sub-protocol)
16.   Draft-only dictation frames (`dictation_state`, `dictation_transcript`, `dictation_levels`, `dictation_end`); see [Dictation Sub-Protocol](#dictation-sub-protocol)
17.   Sandbox frames (`sandbox_update`; after `set_sandbox_host_prompts` `sandbox_host_request` / `sandbox_host_request_cancelled`; after `set_sandbox_access_prompts` `sandbox_access_request` / `sandbox_access_request_cancelled`); see [Sandbox](#sandbox)

Protocol v2 may wrap oversized logical frames from these categories in `rpc_chunk` frames.

### Inbound frame categories (stdin)

1. `RpcCommand`
2. `RpcExtensionUIResponse` (`{ type: "extension_ui_response", ... }`)
3. Host tool updates/results (`host_tool_update`, `host_tool_result`)
4. Host URI results (`host_uri_result`)

## Request/Response Correlation

All commands accept optional `id?: string`.

- If provided, normal command responses echo the same `id`.
- `RpcClient` relies on this for pending-request resolution.

Important edge behavior from runtime:

- Unknown command responses echo the request `id` when one was provided.
- Malformed JSON and synchronous dispatch failures emit `command: "parse"` without an `id`. Exceptions while handling a recognized command emit a failure with that command's `type` and `id`.
- Ordinary `prompt` handling acknowledges after the message is admitted (queued, given an idle turn slot, or routed to an extension command), not before native `input` handlers or image preparation finish, and without waiting for the agent run. `abort_and_prompt` first awaits the abort, then acknowledges. A failure before admission is the command's error response. A failure after admission can still emit a later error response with the same `id`.
- An accepted `prompt` or `abort_and_prompt` completes exactly once: either its success response carries `data.agentInvoked: false` (finished locally), or a later `prompt_result` frame with the same `id` reports how its work ended. `prompt_result` is always written after the response for that `id`.

## Command Schema (canonical)

`RpcCommand` is defined in `packages/coding-agent/src/modes/rpc/rpc-types.ts`:

### Prompting

- `{ id?, type: "prompt", message: string, images?: ImageContent[], streamingBehavior?: "steer" | "followUp" }`
- `{ id?, type: "steer", message: string, images?: ImageContent[] }`
- `{ id?, type: "follow_up", message: string, images?: ImageContent[] }`
- `{ id?, type: "remove_queued_message", message: string, queue: "steering" | "followUp" }`
- `{ id?, type: "promote_queued_message", message: string }`
- `{ id?, type: "abort" }`
- `{ id?, type: "abort_and_prompt", message: string, images?: ImageContent[] }`
- `{ id?, type: "abort_and_restore_queue" }`
- `{ id?, type: "abort_and_deliver_queue" }`
- `{ id?, type: "resume" }`
- `{ id?, type: "new_session", parentSession?: string, sessionId?: string }` — `sessionId` names the new session in place of a minted ID: a lowercase UUID that no saved or running session carries, else the request fails and the current session stays. Launch with `--session-id <uuid>` to name the first session.
- `{ id?, type: "clear_context" }` — clears the conversation in place like the TUI's `/clear`: session ID, title, model, settings and transcript file are kept, a reset boundary is appended, and extensions receive `session_clear`. On success, earlier queued input does not run in the cleared conversation and outstanding prompts settle. Returns `{ droppedCount }`; fails with `session_busy` while a response streams or a foreground bash/eval runs.
- `{ id?, type: "open_session", sessionDir?: string, sessionId?: string, provider?: string, modelId?: string }`

### Protocol

- `{ id?, type: "negotiate_protocol", protocolVersion: 2 }`

### State

- `{ id?, type: "get_state" }`
- `{ id?, type: "set_fast_mode", enabled: boolean }`
- `{ id?, type: "set_slow_mode", enabled: boolean }`
- `{ id?, type: "goal", op: "get" | "create" | "resume" | "pause" | "drop", objective?: string, token_budget?: number }`
- `{ id?, type: "set_ask_dialog", enabled: boolean }`
- `{ id?, type: "get_available_commands" }`
- `{ id?, type: "get_entries", since?: string }`
- `{ id?, type: "get_tree" }`
- `{ id?, type: "set_todos", phases: TodoPhase[] }`
- `{ id?, type: "set_host_tools", tools: RpcHostToolDefinition[] }`
- `{ id?, type: "set_host_uri_schemes", schemes: RpcHostUriSchemeDefinition[] }`
- `{ id?, type: "set_subagent_subscription", level: "off" | "progress" | "events" }`
- `{ id?, type: "set_event_filter", events: string[] | null, messageUpdates?: "full" | "delta" }`
- `{ id?, type: "get_subagents" }`
- `{ id?, type: "get_subagent_messages", subagentId?: string, sessionFile?: string, fromByte?: number }`
- `{ id?, type: "cancel_subagent", subagentId: string }`
- `{ id?, type: "steer_subagent", subagentId: string, message: string }`

### Model

- `{ id?, type: "set_model", provider: string, modelId: string, thinkingLevel?: ConfiguredThinkingLevel, role?: string }`
- `{ id?, type: "cycle_model" }`
- `{ id?, type: "get_available_models" }`
- `{ id?, type: "get_model_picker", query?: string, limit?: number }`

`get_available_models` waits for background model discovery before returning. `set_model` also waits when the requested model is not already in the available catalog; it returns the selected `Model` or a `Model not found: <provider>/<modelId>` failure. An optional `role` records the model role the switch belongs to (a quick-role pick passes its role); nothing is persisted either way.

`get_model_picker` returns `{ rows, recent, total }`: omp's session model picker (alt+p) served to any client, so a remote picker lists and ranks models exactly as the TUI does. A blank `query` browses with the Recent block first (`recent` counts its leading rows; role-held and recently used models), `provider/` limits matches to a provider, and a query starting with `@` lists the ctrl+p quick roles. A row carries the roles the model holds (`roles`), the steps of its thinking slider (`thinking`) with the level the session would run it at (`thinkingLevel`), `overContext`, and `current`; a quick-role row carries `role`, which `set_model` takes back.

### Thinking

- `{ id?, type: "set_thinking_level", level: ConfiguredThinkingLevel }`
- `{ id?, type: "cycle_thinking_level" }`
- `{ id?, type: "get_available_thinking_levels" }`

`ThinkingLevel` is `"inherit" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "persistent"`. Discovery returns `"off"` followed by the live model's supported efforts, omitting `"inherit"` and the session-only `"auto"` selector. `set_thinking_level` itself takes `ConfiguredThinkingLevel` (that plus `"auto"`), so a client can opt into per-turn auto effort.

### Queue modes

- `{ id?, type: "set_steering_mode", mode: "all" | "one-at-a-time" }`
- `{ id?, type: "set_follow_up_mode", mode: "all" | "one-at-a-time" }`
- `{ id?, type: "set_interrupt_mode", mode: "immediate" | "wait" }`

### Compaction

- `{ id?, type: "compact", customInstructions?: string }`
- `{ id?, type: "set_auto_compaction", enabled: boolean }`

`compact` answers with the `CompactionResult` once the compaction ends. Progress
arrives as `manual_compaction_start` and `manual_compaction_end` events (see
[Progress events](#progress-events)).

### Cache warming

- `{ id?, type: "set_cache_warming", mode: "off" | "streaming" | "idle" }`

Sets `providers.cacheWarming` for the current session without writing `config.yml`.
`off` clears scheduled refreshes and aborts any refresh in flight; `streaming`
warms during active agent runs; `idle` also warms between runs. Enabling warming
does not replay an old, cancelled run: the next real provider request arms it.
Invalid modes return the usual `success: false` response. Success reports the
effective mode after applying the override:

```json
{ "id": "warming-off", "type": "response", "command": "set_cache_warming", "success": true, "data": { "mode": "off" } }
```

The TypeScript client exposes `setCacheWarming(mode): Promise<CacheWarmingMode>`.

### Retry

- `{ id?, type: "set_auto_retry", enabled: boolean }`
- `{ id?, type: "abort_retry" }`

### Bash

- `{ id?, type: "bash", command: string, excludeFromContext?: boolean }`
- `{ id?, type: "abort_bash" }`

`excludeFromContext: true` keeps the run out of model context, like terminal
`!!`: the output is still returned and recorded in the transcript, where
extensions and `get_messages` see it. Non-boolean values are rejected.

The RPC `bash` command is a host command, like the user's `!`: it runs unsandboxed even while the [OS sandbox](./sandbox.md) is enabled. Only the commands the agent issues through its own tools are contained. The sandbox commands below govern those tools, not this one.

Older runtimes ignore unknown fields and would share the output, so send
`excludeFromContext: true` only when the `ready` frame has
`supportsBashExcludeFromContext: true`. `RpcClient.bash()` enforces this; with
the Python, Go and Rust SDKs, check `client.ready` / `Ready()` / `ready()`.

`bash` is dispatched concurrently: the RPC server continues reading commands
while the shell command runs, so `abort_bash` (or any other command) sent
during a long-running `bash` is handled without waiting for it to finish on
its own. The `bash` response is emitted when the command completes; hosts
correlate it via `id`. Ordering across concurrent commands is not guaranteed
— clients MUST match responses on `id`, not on emission order.

### Session

- `{ id?, type: "get_session_stats" }`
- `{ id?, type: "get_session_lease", sessionIds: string[] }` → `data: { held: string[], unknown: string[] }`: which sessions a running omp (this process included) owns, probed without taking their ownership leases. Ids in neither list are free; `unknown` ids could not be probed. `omp session lease --json -- <id>...` answers the same without an RPC child (`--` keeps ids starting with `-` from parsing as options).
- `{ id?, type: "export_html", outputPath?: string }`
- `{ id?, type: "switch_session", sessionPath?: string, sessionId?: string, provider?: string, modelId?: string }` — give exactly one of `sessionPath` (the session file) or `sessionId`. An id resolves as `--resume <id>` does: this session's directory first, then every project's, and a conversation that went on in another file opens there. An unknown id fails with `Session "<id>" not found` before any session change.
- `{ id?, type: "branch", entryId: string }`
- `{ id?, type: "fork", entryId?: string }`
- `{ id?, type: "navigate_tree", entryId: string, summarize?: boolean, customInstructions?: string }` → `data: { cancelled: boolean, aborted?: true, editorText?: string }`
- `{ id?, type: "abort_branch_summary" }`
- `{ id?, type: "set_label", entryId: string, label?: string }`
- `{ id?, type: "get_branch_messages" }`
- `{ id?, type: "get_last_assistant_text" }`
- `{ id?, type: "set_session_name", name: string }`
- `{ id?, type: "handoff", customInstructions?: string, local?: boolean }`

The model `handoff` fails while a response is streaming; on success its payload is `{ savedPath? }`, or `null` when no handoff was produced. `local: true` runs `/handoff --local` instead: without calling a model it saves a continuation brief of the active branch as it stands, even mid-stream, leaves the session unchanged, and returns `{ savedPath }`, or `null` when the session has no recorded task. It refuses non-empty `customInstructions`. Session transitions (`new_session`, `switch_session`, `branch`, `fork`, `open_session`) report cancellation when an extension prevents the transition.

`fork` moves the process onto a new session file and returns `{ cancelled }`; read the new `sessionFile`/`sessionId` with `get_state`. With `entryId` (any `message` entry from `get_entries`, such as a user or assistant message), the new file holds the root-to-entry path including that entry plus the session's artifacts (spills included), so kept `local://N.log` references still resolve, and its header's `parentSession` is the old session file. Inside an assistant tool-call batch, the cut includes its recorded results on the active branch, up to that branch's leaf; off the active branch it follows the newest recorded results. This runs `session_before_branch`/`session_branch` hooks with reason `"fork"`, and the hook's `entryId` is the last kept entry. Without `entryId` it copies the whole session and its artifacts (`/fork`), records the old session id as `parentSession`, runs `session_before_switch`/`session_switch` with reason `"fork"`, and reports `cancelled: true` when the session is not persisted. A non-message `entryId` fails. Both variants fail with `code: "session_busy"` while a response is streaming or bash, eval, compaction, handoff, or retry work is running, including work that starts while the fork's hooks or flushes are awaited; a refused fork keeps the current session, its transcript, and its queued next-turn messages and background jobs. The Python client exposes `fork(entry_id=None) -> CancellationResult`.

`navigate_tree` moves the session's leaf to `entryId` in the same session file, as the interactive `/tree` selector does: a user message rewinds past itself (the leaf moves to its parent and `editorText` carries its text), any other entry becomes the leaf. With `summarize`, the abandoned branch is summarized by the session's model (with `customInstructions`, if given) and the summary entry lands at the target. A refusal never moves the leaf or writes to the transcript. An unknown `entryId` (`code: "entry_not_found"`) and a session already busy when the command runs (`code: "session_busy"`, as for `fork`) are refused before any side effect, so a running `btw` question and a waiting goal continuation are left alone. Two refusals come after the navigation has started, so they still cancel a running `btw` question (a waiting goal continuation is held and then resumes): `code: "session_busy"` when work started while the summary was generated, and `code: "ask_reanswer_unsupported"` for an `ask` tool result whose questions the interactive picker could reopen, since re-answering needs that picker (an `ask` result whose original questions cannot be recovered is a plain leaf move). A goal continuation waiting to start is held until the navigation ends and then runs on the new leaf. Read the new transcript with `get_messages`. `abort_branch_summary` stops a running summary: that `navigate_tree` answers `{ cancelled: true, aborted: true }` and nothing moves; it skips the command queue, which would otherwise hold it behind the `navigate_tree` it stops.

`set_label` sets an entry's label, or clears it when `label` is omitted; it fails for an unknown `entryId`.

### Messages

- `{ id?, type: "get_messages" }`
- `{ id?, type: "get_messages_page", cursor?: string, limit?: number }`

`get_messages_page` returns a stable chronological page with `messages`, `totalMessages`, and an opaque `nextCursor` when more messages remain. Cursors are bound to the session ID, durable leaf, and message count. The server rejects stale cursors if the session changes between requests, and refuses to start a paging walk while the session is streaming or compacting. Failed page requests carry a machine-readable `code` on the error response — `session_busy` (session is streaming or compacting) or `stale_cursor` (the snapshot behind the cursor changed, e.g. a background bash appended a message between pages) — so clients can react without matching error-message text. Pages default to 100 messages; `limit` must be an integer from 1 through 256. The page builder normally caps serialized message content at 768 KiB, but always includes at least one message, so a single large message can exceed that budget. A v1 caller can page ordinary histories, but an individual message whose response exceeds the 1 MiB physical-frame ceiling produces an overflow error; retrieving it losslessly requires negotiated v2 framing.

The bundled TypeScript `RpcClient.getMessages()` and Python `RpcClient.get_messages()` drain this paged endpoint automatically after negotiating v2. They retain the legacy monolithic command when connected to a v1 server, and on either `session_busy` or `stale_cursor` they discard partial pages and fall back to the legacy best-effort snapshot. Direct `getMessagesPage()` and `get_messages_page()` calls remain strict so incremental hosts never mix snapshots silently.

### Login

- `{ id?, type: "get_login_providers" }`
- `{ id?, type: "login", providerId: string }`
- `{ id?, type: "get_logout_accounts", providerId: string }` → `data: { accounts: LogoutAccount[] }`
- `{ id?, type: "logout", providerId: string, credentialId: number }` → `data: { remainingSource?: string }`

Login forwards ordinary OAuth input prompts only after the provider emits an
authorization URL. Prompts marked `secret: true` are always rejected with a
failed `login` response directing the user to the terminal UI; no ordinary
`input` request is emitted because RPC does not negotiate whether a host masks
`secret` inputs. (Extension and tool `input` dialogs may still attach an
unnegotiated `secret?: boolean` hint on `extension_ui_request`; see below.)

Logout works per stored credential, as `/logout` does in the TUI, because one
provider can hold several accounts. `get_logout_accounts` lists them (`credentialId`,
`provider`, `label`, `detail`, `type`, and `active` for credentials the session may
be using), active first. `logout` removes one and refreshes that provider's models;
it fails when the credential is no longer stored. `remainingSource` names the source
that still authenticates the provider: another stored credential, an environment
variable, or a config key.

### Word prediction

- `{ id?, type: "predict_word", text: string, cursor: number }` → `data: { suffix: string | null }`
- `{ id?, type: "predict_word_feedback", text: string, cursor: number, suggestion: string, accepted: boolean }`

Composer ghost text for hosts that render their own input box. `text` is the
whole draft and `cursor` a UTF-16 offset into it. The server applies the same
gates as the terminal editor (the cursor must sit at the end of its line and
end a prose word; code, paths, and slash commands get nothing) and answers from the engine selected by
`spelling.autocomplete`; `off` always answers `suffix: null`.

`predict_word` is dispatched concurrently like `bash`, so a slow prediction
never delays other commands; match responses on `id`. Per session the server
keeps one engine request in flight: a request arriving while one runs waits,
and a newer one replaces it, answering the replaced request `suffix: null`.
Hosts may send on every keystroke; only the newest draft reaches the engine.

The first request may take seconds (worst case about two minutes) while the
shared prediction daemon starts and loads its engine. When the daemon cannot
start or answer, `predict_word` fails (`success: false`), and keeps failing
fast for about 30 seconds while the daemon is backed off. Treat failures as
"no ghost text" rather than surfacing them per keystroke.

Send `predict_word_feedback` with the `text` and `cursor` at which a
suggestion was shown: `accepted: true` when the user took it, `false` when
they typed past it. Feedback tunes the engine's learned state.

### Side questions

- `{ id?, type: "btw", question: string, recordId?: string, inject?: boolean }` → `data: { record: BtwHistoryRecord }`
- `{ id?, type: "btw_cancel", recordId?: string }` → `data: { cancelled: boolean }`
- `{ id?, type: "get_btw_history" }` → `data: { records: BtwHistoryRecord[] }`

See [Side questions (`/btw`)](#side-questions-btw).

### OS sandbox

Every command answers `data: SandboxState` (the state after the change) unless noted; see [Sandbox](#sandbox).

- `{ id?, type: "get_sandbox" }`
- `{ id?, type: "set_sandbox_setting", setting: SandboxSettingId, value: boolean | string | string[] }`
- `{ id?, type: "reset_sandbox_setting", setting: SandboxSettingId }`
- `{ id?, type: "edit_sandbox_list", list: SandboxListId, op: "add" | "remove" | "replace", entry: string, replacement?: string }`
- `{ id?, type: "grant_sandbox_host", host: string, scope: "session" | "always" }`
- `{ id?, type: "revoke_sandbox_host", host: string }`
- `{ id?, type: "set_sandbox_host_prompts", enabled: boolean }` → `data: { enabled: boolean }`
- `{ id?, type: "respond_sandbox_host", requestId: string, decision: "once" | "session" | "always" | "deny" }` (no `data`)
- `{ id?, type: "grant_sandbox_path", kind: "write" | "read", path: string }`
- `{ id?, type: "revoke_sandbox_path", kind: "write" | "read", path: string }`
- `{ id?, type: "revoke_sandbox_exec", target: string }` → `data: SandboxState` (drop a session `exec` grant)
- `{ id?, type: "trust_sandbox_created", path: string }` → `data: SandboxState` (trust a path a sandboxed command created or replaced: drop its record and allow writing it for the session; refused with an `invalid_value` error when the path is or lies under a symlink, or now resolves elsewhere)
- `{ id?, type: "remove_sandbox_created", path: string }` → `data: SandboxState` (drop the record of a created path that no longer exists; `invalid_value` while it exists)
- `{ id?, type: "set_sandbox_access_prompts", enabled: boolean }` → `data: { enabled: boolean }`
- `{ id?, type: "respond_sandbox_access", requestId: string, decision: "session" | "always" | "deny" | "instruct", instructions?: string }` (no `data`)

`SandboxSettingId` is `"enabled" | "mode" | "scope" | "fallback" | "readScope" | "networkMode"` or a `SandboxListId`: `"allowWrite" | "allowRead" | "denyRead" | "allowedHosts"`.

## Response Schema

All command results use `RpcResponse`:

- Success: `{ id?, type: "response", command: <command>, success: true, data?: ... }`
- Failure: `{ id?, type: "response", command: string, success: false, error: string, code?: string }`

Data payloads are command-specific and defined in `rpc-types.ts`.

### `prompt` payload

`prompt` is acknowledged once the message is admitted — an idle turn has started for it, it has been pushed onto the steer/follow-up/aside queue while the agent is busy, or it has been routed to a registered extension command (before that command's handler runs) — not after a model turn finishes. Admission runs any image normalization first (and, for a text-only model with vision description enabled, the vision-description call), so those complete before the acknowledgement. The vision-description call is capped at 20 seconds, which keeps the acknowledgement inside the bundled clients' 30-second request timeout; past the cap the image is still saved and the model is told its description is unavailable. The same applies to a `/skill:` invocation sent through `prompt`. A prompt that settles without ever being admitted (dropped by an `abort`, or failing first) is acknowledged once it settles. Gating the acknowledgement does not change completion: the prompt still completes exactly once, through `data.agentInvoked: false` or its `prompt_result` (below).

`prompt` starts after previously received ordinary commands, such as `new_session` or `set_model`, have completed. Its admission then runs in the background: the RPC server keeps handling later commands — `abort`, `steer`, `follow_up`, `get_state`, and so on — without waiting for slow image normalization or vision description. An `abort` that lands while a prompt's images are still being prepared cancels the vision-description call and drops the prompt, whether it would have started an idle turn or been queued with `streamingBehavior`.

```json
{
	"id": "req_1",
	"type": "response",
	"command": "prompt",
	"success": true,
	"data": { "agentInvoked": false }
}
```

`data.agentInvoked: false` is the completion signal for builtin slash commands that finish synchronously without starting an agent turn; no `prompt_result` follows. Every other accepted `prompt` (and every `abort_and_prompt`) is completed by one `prompt_result` frame carrying the command `id`, once its local outcome or agent yield is known. Background work need not have settled:

```json
{ "type": "prompt_result", "id": "req_1", "agentInvoked": true, "status": "completed", "sessionSettled": true }
```

- `agentInvoked: false`: the prompt finished locally (an extension or custom command that started no turn) or failed before reaching the agent.
- `agentInvoked: true`: the prompt was dispatched or queued for agent work. Normal completion reports when the agent **yielded** — see [Yield vs settled](#yield-vs-settled). An abort that wins before dispatch can still report `true` with `status: "aborted"`. A prompt dispatched as a fresh turn reports the first run that started after it was accepted, at that run's own yield. A late `agent_end` from an earlier run never completes it. A later run never completes it either, also when a steer or follow-up is still queued at its yield. A prompt queued into a live run (`streamingBehavior`) reports at the first yield after its own message left the queue. Other queued messages do not delay it. If `remove_queued_message` or `abort_and_restore_queue` takes its message back before the agent reads it, it reports `status: "aborted"`. After a plain `abort`, a queued prompt whose message stays held waits until that message runs or the host takes it back. An `agent_end` with `yielded: false` (the agent is retrying, compacting, or answering a stop-time reminder) never completes a prompt.
- `status`: `"completed"`, `"aborted"` (interrupted by `abort`, `abort_and_prompt`, or a session transition, dropped by an abort before dispatch, or taken back from the queue by `remove_queued_message` or `abort_and_restore_queue` before the agent read it), or `"error"`.
- `error` (only with `status: "error"`): `{ message, provider?, model?, httpStatus?, retryable, code? }`. `message` is the provider's error text with OMP-local diagnostics (such as saved request-dump paths) removed. `retryable` marks a transient failure; OMP's own automatic retries have already been exhausted. `code: "cost_cap"` means the session reached `session.maxCost` and OMP did not send the next request; the server keeps running, and later prompts end the same way until the cap is raised. A prompt that fails before reaching the agent also gets the legacy error response with the same `id` before its `prompt_result`.
- `sessionSettled`: whether the session is already done when the result is written — see [Yield vs settled](#yield-vs-settled). `false` means background work can still wake the agent, another submission is live, admitted, queued or scheduled, or a session change is still running; a `session_settled` frame follows once the session is done, even when no run starts.

A failed provider turn is not a failed command: the prompt response is still `success: true`, and the turn ends with a normal terminal `agent_end` whose last assistant message has `stopReason: "error"`. Use `prompt_result.status` rather than parsing that message.

Local-only slash commands may emit `command_output` frames before completing. They do not emit `agent_end`.

### Yield vs settled

For agent-invoking work, a prompt's `prompt_result` reports the **agent yield**: it finished its turn (`agent_end` with `yielded: true`), the prompt was aborted before dispatch or by a session transition, or the host took its queued message back before the agent read it. Local-only results and pre-dispatch errors do not require an `agent_end`. The **session is done** only when nothing can wake it again — no run is live or admitted, no steer/follow-up is queued, and no background job (auto-backgrounded `bash`, async `task`, `eval`) or pending delivery will inject its result and start a follow-up turn. A `prompt_result` always comes before the `session_settled` that closes the same stretch.

- `session_settled` is written once per stretch of agent activity, when the session becomes done. A stretch opens at `agent_start`, and also at any `get_state.isSettled` or `prompt_result.sessionSettled` that reported `false`, so a busy report is always closed, even when the work it saw ends before dispatch (an admitted prompt that is dropped, fails or completes locally). If background work was pending at the yield, OMP waits it out; any follow-up runs it triggers stream normally (`agent_start` … `agent_end`) before `session_settled`. It always follows the `prompt_result` frames of the final yield. A prompt that never reached the agent emits no `session_settled` when no stretch was open.
- `prompt_result.sessionSettled` answers the same question at the yield, so a host can tear down immediately when it is `true`.
- `get_state` reports `isSettled` (same predicate) and `hasPendingAsyncWork`, for hosts that attach mid-stream.
- While a session change runs, `get_state.isSettled` and `prompt_result.sessionSettled` answer `false`, even when nothing else is busy. A session change is a session transition (a new, switched, forked or branched session, a tree navigation or a context reset), or an RPC command or extension action that changes the session or moves in its tree, or a builtin slash command that a `prompt` runs (such as `/session delete`), from its start to its end. `session_settled` closes that answer once the change has ended and the session is done, after the `prompt_result` of each prompt that the change ends.

Wait on `prompt_result` to present a turn's answer; wait on `session_settled` (or `isSettled`) before treating the conversation as finished, e.g. before pausing or recycling a sandbox.

### `open_session` payload

`open_session` binds the process to a host-keyed conversation directory — the runtime equivalent of `--session-dir <dir> --continue`, so a pre-spawned process can adopt a thread after startup. It continues the newest non-empty session in `sessionDir` (or, like `--continue` in a terminal with no record of its last session, the copy of that session's conversation with the newest turn when it went on in another file), or starts a fresh session there when none exists. Reopening the session that is already active (including a still-empty fresh session in the same directory) is a no-op that does not interrupt a running turn; otherwise the current run is aborted as with `switch_session`, and open prompts complete with `status: "aborted"`.

```json
{ "cancelled": false, "resumed": true, "sessionId": "01a0...", "sessionFile": "/srv/threads/t1/2026-...jsonl" }
```

With `sessionId` (a lowercase UUID), it opens the session carrying that id instead: found as `switch_session` finds it, or only in `sessionDir` when that is given too. When none is found it starts a fresh session under that id, in `sessionDir` when given. This lets a host key conversations by its own ids and send the same `open_session` whether or not the conversation exists yet. It fails without changing anything when the id is malformed, or when no session is found but one outside `sessionDir` carries it.

`resumed` is `false` when a fresh session was started. The command fails when the process runs without persistence (`--no-session`).

A successful `open_session` also marks still-open RPC prompt tickets aborted, even for an already-open directory; in that no-op case the underlying turn continues streaming. `cancelled: true` leaves the active session and prompt tickets unchanged.

A resumed session restores its saved model, as `--continue` does. When none of its saved models can be restored (for example, after a model id rename or with no credentials for the provider), `open_session` fails with `Could not restore model <provider/id>` rather than send the transcript to another model. The previous session stays active, and the process keeps serving, but a turn that was running in it has been aborted, as with any session switch. `switch_session` fails the same way.

To bind with a specific model instead, pass `provider` and `modelId` together, as in `set_model`. Like `--model` at startup, they replace the saved model and skip its check. An unknown pair fails with `Model not found: <provider>/<modelId>` before any session change. A resumed session records the model when it differs from the saved one, and an already-open or fresh session selects it as `set_model` does. `switch_session` accepts the same pair.

```json
{
	"id": "open-1",
	"type": "open_session",
	"sessionDir": "/srv/threads/t1",
	"provider": "anthropic",
	"modelId": "claude-sonnet-4-5"
}
```

### `remove_queued_message` payload

Remove the first matching user-authored message from the selected pending queue:

```json
{"id":"req_2","type":"remove_queued_message","message":"Use the existing parser","queue":"steering"}
{"id":"req_2","type":"response","command":"remove_queued_message","success":true,"data":{"removed":true}}
```

`message` first matches the original submitted text retained before slash/custom-command rewriting, prompt-template expansion, or `^model` mention substitution; if that finds nothing, it matches the exact queue-chip text. Removal never reruns a command or template to find a match. Queued RPC skill commands retain their original `/skill:<name>` invocation as the chip text. Removal also drops that message's attachments and contiguous preceding hidden user companions (keyword notices, image descriptions, and video source paths), preserving other messages and the other queue.

Companions and their prompt are enqueued and dequeued as a complete group, including in `one-at-a-time` mode. Once that group leaves the pending queue for delivery, a removal request cannot report success after only part of its context has been emitted.

Agent-authored entries never match, including internal handoffs with `role: "user"` and `attribution: "agent"`. With duplicate text, each request removes only the first matching occurrence; repeating a successful request can remove another occurrence.

The check and removal are synchronous: `data.removed: false` means no matching user message is pending in that queue at dispatch time. Already-dequeued messages and inputs still being preprocessed cannot be cancelled by this command. Live-steered input may remain visible in queue snapshots until the transcript records it, even though it has already left the removable pending queue. It does not resend input, abort a turn, or change interruption behavior. Non-string `message` values and missing or invalid `queue` values produce an error response.

A removal request may hide the chip or restore its draft only after `removed: true`; normal delivery still removes chips through queue snapshots. Older runtimes reject this command; clients must not fall back to aborting or resending queued messages. The TypeScript client exposes `removeQueuedMessage(message, queue): Promise<{ removed, images?, imagesDropped? }>`.

When the removed message carried images, `data.images` lists them (the same `ImageContent` entries `abort_and_restore_queue` returns), so a client can restore the draft with its attachments; text-only messages and `removed: false` responses omit it. If the images would exceed the negotiated transport limit (see `abort_and_restore_queue`), the server omits them and sets `data.imagesDropped: true` instead of failing; the message is still removed. Older runtimes return neither field.

When the removed message is the queued message of an RPC `prompt` sent with `streamingBehavior`, that prompt's `prompt_result` reports `status: "aborted"` and `agentInvoked: true`. It is written after this response.

The official Python client exposes `remove_queued_message(message, queue) -> RemoveQueuedMessageResult`; inspect its `.removed` boolean rather than the result object's truthiness.

### `promote_queued_message` payload

Move the first matching user-authored follow-up to the end of the steering queue:

```json
{"id":"req_3","type":"promote_queued_message","message":"Use the existing parser"}
{"id":"req_3","type":"response","command":"promote_queued_message","success":true,"data":{"promoted":true}}
```

The command moves the existing queued message, including its attachments and contiguous preceding hidden user companions, without reprocessing or duplicating it. `message` matches exactly as for `remove_queued_message`, so agent-authored entries never match. With duplicate text, each request moves only the first matching follow-up; repeating a successful request can move another occurrence.

`data.promoted: false` means no matching user follow-up is pending at dispatch time (for example, it was already delivered). Non-string `message` values produce an error response. Existing steering, follow-up, and interrupt modes still apply; promotion does not abort the model stream or guarantee cancellation of running tools. While the agent is idle, a promoted message starts a turn right away, including after a user `abort` — promoting is an explicit request to steer now. The move is reported as one `queue_update` in which the message has already left `followUp` and joined `steering`.

Since `prompt` acknowledges only once the message is admitted (see above), a `promote_queued_message` sent immediately after a queued `prompt`'s acknowledgement reliably observes it. Older runtimes reject this command; clients must not fall back to `steer`, which would enqueue a duplicate. The TypeScript client exposes `promoteQueuedMessage(message): Promise<{ promoted: boolean }>`, and its `prompt(message, images?, streamingBehavior?)` accepts `"steer"` or `"followUp"` to queue a prompt sent while the agent is busy.

The official Python client exposes `promote_queued_message(message) -> PromoteQueuedMessageResult`; inspect its `.promoted` boolean rather than the result object's truthiness.

### `abort_and_restore_queue` payload

Take queued user input back and abort, atomically — the RPC equivalent of pressing Esc in the TUI:

```json
{"id":"req_4","type":"abort_and_restore_queue"}
{"id":"req_4","type":"response","command":"abort_and_restore_queue","success":true,"data":{"steering":[{"text":"Use the existing parser"}],"followUp":[{"text":"Then run the tests","images":[{"type":"image","mimeType":"image/png","data":"..."}]}]}}
```

Before aborting, the server withdraws every user-authored steering and follow-up message, including input the run already took from the queue but never recorded in the transcript: steering the aborted response claimed live, and steering or follow-ups dequeued for its next model call. Visible queued messages that an extension or agent sent (extension cards from `pi.sendMessage`, a parent agent's steer, agent-attributed prompts with their hidden companions, advisor cards) are not returned and not lost: once the run stops, the abort records them in the transcript without starting a turn, so the model sees them with the next prompt. Other hidden queued context is dropped: `display: false` custom messages (goal/plan/budget notices) and synthetic developer directives. The abort starts no turn from the old queue; if another source started a turn while it was finishing, the visible messages join that turn as follow-ups. A plain `abort` instead requeues stranded steers and drains them into a fresh turn; withdrawing them first with `remove_queued_message` races the agent loop.

`data.steering` and `data.followUp` list the withdrawn messages oldest first, as `{ text, images? }` with `text` being the queue-chip text, so a client can put them back in its editor. The command otherwise behaves like `abort`: it stops goal continuation, cancels input received before it that is not yet admitted (that input is dropped, not returned), and responds after the abort completes. Older runtimes reject this command. The TypeScript client exposes `abortAndRestoreQueue(): Promise<{ steering, followUp }>`.

The response always succeeds, even when the withdrawn input is too large for one response under the negotiated protocol (1 MiB per frame on v1, 64 MiB reassembled on v2). Instead of failing with a transport-limit error, which would lose the already-withdrawn input, the server first omits every entry's `images` and sets `data.imagesDropped: true`, keeping all texts. If the texts alone still do not fit, it returns only the oldest entries that fit (steering first, then follow-ups) and sets `data.truncated: true`; entries after the last one listed are gone. Neither flag is present when the full result fits.

A queued RPC `prompt` whose message this command takes back reports `status: "aborted"`. A prompt whose own run the abort ends reports `aborted` at that run's `agent_end`.

### `abort_and_deliver_queue` and `resume` payloads

The TUI's empty Enter and its `.`/`c` continue shortcut:

```json
{"id":"req_5","type":"abort_and_deliver_queue"}
{"id":"req_5","type":"response","command":"abort_and_deliver_queue","success":true,"data":{"aborted":true}}
{"id":"req_6","type":"resume"}
{"id":"req_6","type":"response","command":"resume","success":true}
```

`abort_and_deliver_queue` interrupts a streaming run that has queued user input (or steering the in-flight response took live) and continues it with that input. With no run streaming or nothing queued it does nothing and answers `aborted: false`.

`resume` continues the agent. A running turn is interrupted first; when input is queued, that input continues the run instead of the continue directive. A prompt the model has not answered yet runs again as is. It answers once the continuation is under way, or fails with `Nothing to resume` when the session has no conversation to continue.

Both wait behind user input received before them, so a `prompt` sent just before is queued by the time they run and is the input they deliver. Unlike `abort`, they cancel no earlier input and leave goal continuation running; an `abort` received after them cancels them if they have not started. Older runtimes reject both. The TypeScript client exposes `abortAndDeliverQueue(): Promise<boolean>` and `resume(): Promise<void>`.

### `get_state` payload

`tokensPerSecond` is a number when output throughput is available and `null`
otherwise. `fastModeEnabled` reports the session's selected model-family tier
(`priority` or `ultrafast`), while `fastModeActive` reports the actual computed
active state. For Fireworks and Fireworks Nexus, `providers.fireworksTier: priority`
is independent of the `/fast` family setting, so `fastModeActive` may remain `true`
for a model that `/fast` cannot toggle. Fireworks `-fast` variants and Fireworks Nexus
models without a discovered `priority` lane do not use priority.

For direct Anthropic, a provider rejection of `speed: "fast"` uses a sticky
fallback scoped by the resolved endpoint and exact model: `fastModeEnabled` may
remain `true` while `fastModeActive` is `false`. An explicit `set_fast_mode`
enable expresses retry intent and clears that fallback so the provider attempt
is re-armed.

`planModeEnabled` reports whether plan mode is on. Prompting `/plan on` or
`/plan off` sets it and does nothing when it already has that value; a bare
`/plan` toggles it, and `/plan <task>` turns it on and prompts the task.
Entering is refused while `plan.enabled` is off, in a `--no-tools` or
`--plan-yolo` session, for a `--no-ui` host (which cannot show the plan
approval), or while a goal is set. Plan mode belongs to one transcript: a new,
switched, forked or reopened session starts outside it.

Prompting `/goal <objective>` creates a goal and runs the objective as the
goal's first turn; `/goal set <objective>` replaces the active goal the same
way. `/goal show`, `pause`, `resume`, `drop` and `budget <N|off>` manage the
goal without a turn and answer with `command_output`. `/guided-goal [idea]`
exposes the `goal` tool and prompts the interview that ends with the agent's
`goal create`. Both are refused while `goal.enabled` is off, in plan mode or a
`--no-tools` session. While a turn runs, a command that starts a turn needs a
`streamingBehavior`; without one it is refused before the goal changes.

`fastModeSupported` reports whether turning Fast on for the active model changes its requests, otherwise `set_fast_mode` refuses to enable it. An Anthropic-compatible host supports it when its resolved compat marks it first-party (`firstPartyProvider`); a model whose compat forces Fast (`fastMode`) sends it on every request, so it reports no support while `fastModeActive` stays `true` until the endpoint rejects Fast. Turning Fast off does not depend on it: `fastModeEnabled` can stay true on a model without support. Hosts that predate the field omit it, and support is then unknown.

`extendedContextEnabled` reports whether larger context windows are on, from settings or `/extended-context`. `computerActive` reports whether computer use is loaded in the session, from settings or `/computer`. Neither says whether the mode could be turned on; `/computer on` still reports when computer use is unavailable in the session. `dictationAvailable` reports whether `dictation_start` can start: `stt.enabled` is on and, in offline mode, a `modelRoles.dictation` model matches the session provider. A started capture can still fail, for example without a reachable microphone or when the speech model cannot load.

`slowModeSupported` reports whether `/slow` applies to the active model: the
`flex` service tier on OpenAI- and Google-family models, or the low-priority
lane on direct Anthropic models. `slowModeEnabled` reports whether it is on for
the active model, so it is always `false` when `slowModeSupported` is `false`.
That does not mean a persisted setting was turned off. `slowModeScope` says
where the active model's setting lives: `global` for persisted config that
survives model switches and applies to every session and terminal (Claude low
priority, `providers.anthropic.slowMode`), or `session` for this session's
per-family flex tier. It is absent when unsupported. Re-read all three after a
model change; a `global` change made by another session emits no event.

`usageLimit` reports the active model's account past its usage limit, in a
provider-neutral shape. `stage` is `wrap_up` during a short allowance after the
limit or `low_priority` once the account is served on spare capacity.
`resetsAtSec` is an epoch timestamp for client-local formatting; low priority
may also report `allowanceLeftPercent`, while wrap-up reports whether
`extraUsage` follows. Claude subscriptions are the only producer today. The
field is absent outside both stages. No event carries it, so re-read
`get_state` while a run is active, after `agent_end`, and after slash commands.

`advisorEnabled` reports whether the advisor setting is on for the session, including when it is on by default. `advisors` lists every configured advisor with its `name`, its `status` (`running`, `paused`, `quota_exhausted`, `error` or `no_model`) and, as `model: { provider, id }`, the model that reviews the turns. An entry with `model` has a live runtime attached; a runtime that failed or ran out of quota stays attached, so `model` is present while `status` is `error` or `quota_exhausted`. An entry without `model` has no live runtime and cannot review, so clients can derive whether any advisor is attached as `advisors.some(a => a.model)`. `paused` means the advisor is turned off in the roster (`enabled: false`); the process-wide `/pause` gate is not an advisor status. The list is empty while `advisorEnabled` is `false`. Re-read them after slash commands and after the `advisor_*` events. A role or settings change made outside the session emits no event.

```json
{
	"model": { "provider": "...", "id": "..." },
	"thinkingLevel": "off|minimal|low|medium|high|xhigh|max|persistent",
	"configuredThinkingLevel": "auto|off|minimal|low|medium|high|xhigh|max|persistent",
	"thinkingLevels": ["off", "auto", "low", "medium", "high"],
	"isStreaming": false,
	"isCompacting": false,
	"steeringMode": "all|one-at-a-time",
	"followUpMode": "all|one-at-a-time",
	"interruptMode": "immediate|wait",
	"sessionFile": "...",
	"sessionId": "...",
	"sessionName": "...",
	"fastModeEnabled": false,
	"tokensPerSecond": null,
	"fastModeActive": false,
	"planModeEnabled": false,
	"fastModeSupported": true,
	"extendedContextEnabled": false,
	"computerActive": false,
	"dictationAvailable": false,
	"slowModeSupported": true,
	"slowModeEnabled": true,
	"slowModeScope": "global",
	"usageLimit": {
		"stage": "low_priority",
		"resetsAtSec": 1770000000,
		"allowanceLeftPercent": 62
	},
	"advisorEnabled": true,
	"advisors": [{ "name": "advisor", "status": "running", "model": { "provider": "...", "id": "..." } }],
	"autoCompactionEnabled": true,
	"messageCount": 0,
	"queuedMessageCount": 0,
	"hasPendingAsyncWork": false,
	"isSettled": true,
	"queuedMessages": { "steering": [], "followUp": [] },
	"todoPhases": [
		{
			"name": "Todos",
			"tasks": [
				{
					"content": "Map the tool surface",
					"status": "in_progress"
				}
			]
		}
	],
	"systemPrompt": ["..."],
	"dumpTools": [
		{
			"name": "read",
			"description": "Read files and URLs",
			"parameters": {}
		}
	],
	"contextUsage": {
		"tokens": 1100,
		"contextWindow": 200000,
		"percent": 0.55
	},
	"goal": null,
	"sandbox": { "state": "active", "backend": "seatbelt" }
}
```

`sandbox` is the OS sandbox status of the session's workspace: `state` is `off`,
`active` (with its `backend`) or `unavailable`; `get_sandbox` has the full state
(see [Sandbox](#sandbox)).

Fields whose values are `undefined` are omitted from JSON, including an unset
model/thinking level, session name/file, or unavailable `contextUsage`.
`dumpTools` may also include each tool's `examples` alongside its schema.
It lists only the agent's **top-level tool definitions**, not the full mounted
inventory. With the default `tools.commands: true`, enabled discoverable tools,
including MCP tools, are mounted as bash tool commands instead. An MCP tool's
absence from `dumpTools` does **not** mean its server failed to connect. This
applies to both `--mode rpc` and `--mode rpc-ui`.

The agent invokes a mounted tool by running it as a command in a `bash` call:

- `<tool> --help` prints usage derived from the tool's JSON schema.
- `<tool> --flag value` runs it; required top-level scalars are also accepted positionally, and `-j '{"flag":"value"}'` passes raw JSON arguments.

These are **agent tool calls**, not additional RPC command types, so the outer
`tool_execution_start` / `tool_execution_end` events and result name `bash`. A
host tool mounted as a command is identified by the `host_tool_call` request it
triggers and by the dispatch record in `details.toolCommands` on the bash
result. Use the tool's actual name; MCP runtime names are sanitized and may
differ from the server's original tool name. For invocation verification,
inspect the current turn's frames and result, not just assistant text or an
earlier transcript entry.

MCP configuration follows the normal [MCP configuration rules](./mcp-config.md):
`disabledServers` and `enabledServers` are active-profile **user** lists, and the
denylist wins over the allowlist. Project config can disable a server with its
per-server `enabled: false`; a project `disabledServers` list is not a substitute
for the user denylist. After editing MCP config files externally, restart the
RPC process to apply and verify the new configuration.

`queuedMessages` holds the same displayable queue-chip text as the `queue_update`
event below. Use this text with `remove_queued_message`, subject to its pending-queue
boundary: live-steered input stays visible until recorded but is no longer removable.
Clients should render the queue from these snapshots instead of tracking chips
independently, and treat removal responses as confirmation rather than a second
source of truth. `queuedMessageCount` also includes advisor cards and pending
next-turn messages, so it is not necessarily the number of user-authored chips.

### `goal` payload

`goal` manages goal mode with the same lifecycle as the interactive `/goal` command.
Every op answers `{ goal: Goal | null, state: GoalModeState | null }`; `get_state`
carries the same state as `goal`. `goal_updated` events report every change,
including those made by the agent's `goal` tool.

- `get` only reads. It never starts a turn.
- `create` needs `goal.enabled`, a non-empty `objective`, and no active or paused
  goal. It is refused in plan mode, and `token_budget` must be a positive integer.
  It adds the `goal` tool to the active tools.
- `resume` resumes a paused goal (refused in plan mode). `pause` and `drop` restore
  the active tools from before the goal started.
- Failures are ordinary `success: false` responses.

Goals do not continue on their own over RPC unless `goal.continuationModes`
contains `"rpc"`; this covers both `--mode rpc` and `--mode rpc-ui`. When enabled,
`create`/`resume` and each terminal `agent_end` decide whether to start another goal
turn, sent as a hidden `goal-continuation` message.

- The turn starts once the yielding run has fully unwound. At that moment the goal
  must still be active, the session idle with nothing queued, plan mode off, and
  the session not being disposed.
- While the turn is decided but not yet started, `get_state.isSettled`,
  `prompt_result.sessionSettled` and `session_settled` treat the session as busy.
  `session_settled` follows if the continuation is abandoned.
- `abort` stops continuation before the abort takes effect and pauses the
  interrupted goal, so a later prompt does not restart it; only `goal resume` does
  (or `drop` and a new `create`).
- Continuation also stops after a goal turn with no new tool activity. The next
  turn that is not itself a goal continuation (a host prompt, steer or follow-up,
  for example) re-arms it.
- A session change leaves the previous goal and its tool behind and restores a goal
  journaled in the target session. This covers `new_session`, `switch_session`,
  `branch`, `fork` and `open_session`, and the same changes made by extension commands. As
  in the TUI, an active goal stays active across such a change and continues; a goal
  restored when the process starts is paused until `goal resume`. A change is
  detected by the transcript id, so a host-pinned `--provider-session-id` does not
  hide it. A goal turn that is waiting or becomes due while a change is in progress
  is held. If the change is cancelled, or leaves the session unchanged (tree
  navigation, reopening the open session), the goal continues. While such a turn is
  held, the session is not reported as settled.

When the agent completes the goal, the goal tool is removed again and
`get_state.goal` becomes `null`.

### `/loop` over RPC

Prompting `/loop` runs loop mode as in the interactive TUI: after every yield the loop prompt is sent again as a normal user message (a `/skill:` prompt runs as its skill each time), bounded by a count or duration or gated by a `--while`/`--until` command, with `loop.mode` deciding whether the session is compacted first. The `reset` loop mode is not supported over RPC: `/loop` is refused while it is set, and a loop ends if it is set while the loop runs.

- `/loop` with no prompt turns the loop on and waits: the next host prompt that reaches the agent becomes the loop prompt (a prompt an extension or custom command handles locally does not, and one refused before its turn runs, or taken back from a queue with `remove_queued_message`, is given back). `/loop <prompt>` turns it on and sends the prompt. On an active loop, `/loop <prompt>` replaces the prompt and a bare `/loop` ends it. `/loop off` always ends it.
- `get_state.loop` is `null` when the loop is off, otherwise `{ state: "waiting" | "running" | "paused", limit?, condition? }`. Every change is also sent as `{ type: "loop_updated", loop }`. Why a loop ended (limit reached, condition halted or failed, session changed) is sent as a `notice` with `source: "loop"`.
- `abort`, `abort_and_restore_queue` and `abort_and_prompt` pause the loop; the next host prompt becomes the loop prompt and resumes it. A provider error also pauses it, and so does a repeat that fails before its turn starts, with a `notice` saying why.
- An iteration waits for any turn, compaction or session change in progress, and is counted only once. While it is decided but not yet started, the session is not reported as settled.
- A loop belongs to one transcript: `new_session`, `switch_session`, `branch`, `fork`, `open_session` and the same changes made by extensions end it.
- Goal continuation waits while a loop is on.

### `set_slow_mode` payload

`set_slow_mode` turns `/slow` on or off for the active model, exactly like the
slash command: on OpenAI/Google models it sets or clears this session's `flex`
tier for that family; on direct Anthropic models it writes the persisted global
`providers.anthropic.slowMode` setting (`auto`/`off`), entering an offered
low-priority window on enable and stopping an active one on disable.

```json
{ "id": "req_slow_on", "type": "set_slow_mode", "enabled": true }
```

On success, `data.enabled` reports whether `/slow` is now on for the active
model:

```json
{
	"id": "req_slow_on",
	"type": "response",
	"command": "set_slow_mode",
	"success": true,
	"data": { "enabled": true }
}
```

Enabling on a model without a slow mode fails with
`"Slow mode is unavailable for the current model."`. Disabling on such a model
succeeds with `{ "enabled": false }` and changes nothing, so it never clears
another provider's persisted setting. A non-boolean `enabled` is rejected with
`"set_slow_mode requires boolean enabled"`. A change made mid-run applies from
the next request (stopping an active Claude low-priority window takes effect
immediately); no event announces it, so re-read `get_state`.

### `set_fast_mode` payload

`set_fast_mode` changes whether fast mode is enabled for the session. The
request is:

```json
{ "id": "req_fast_on", "type": "set_fast_mode", "enabled": true }
```

On success, `data` always contains both `enabled` and `active`. These are the
actual computed values: `enabled` reports the session setting, and `active`
reports the resulting active state, including any provider-level Fireworks
priority setting:

For direct Anthropic, an explicit enable also re-arms a provider attempt after
the sticky rejection fallback, even when fast mode was already enabled.

```json
{
	"id": "req_fast_on",
	"type": "response",
	"command": "set_fast_mode",
	"success": true,
	"data": { "enabled": true, "active": true }
}
```

Enabling fast mode on a model without a service-tier family, or an OpenAI-family
model that does not offer the priority tier, fails with the error below:

```json
{
	"id": "req_fast_on",
	"type": "response",
	"command": "set_fast_mode",
	"success": false,
	"error": "Fast mode is unavailable for the current model."
}
```

Disabling fast mode is idempotent, including on an unsupported model. It
succeeds as an off/no-op result, but disabling `/fast` does not override
provider-level settings, so a successful disable does not guarantee
`active: false`. For example, with an unsupported
`fireworks/deepseek-v4-flash` model and `providers.fireworksTier: priority`,
the response reports the session setting as disabled while the provider
priority keeps the computed active state true:

```json
{
	"id": "req_fast_off",
	"type": "response",
	"command": "set_fast_mode",
	"success": true,
	"data": { "enabled": false, "active": true }
}
```

The corresponding `get_state` result reports the same computed state:

```json
{
	"fastModeEnabled": false,
	"fastModeActive": true
}
```

### `set_ask_dialog` payload

`set_ask_dialog` opts the host in to the `ask` extension UI request for extension `ui.askDialog` calls (see [Extension UI Sub-Protocol](#extension-ui-sub-protocol)). It is off by default; until enabled, those calls use `select` and `editor`. This setting does not affect the `ask` tool, which always sends a whole `form`. Builds without the command answer with a failed `response`, so hosts should keep handling extension dialogs through `select` and `editor` when enabling fails.

```json
{ "id": "req_ask", "type": "set_ask_dialog", "enabled": true }
```

```json
{
	"id": "req_ask",
	"type": "response",
	"command": "set_ask_dialog",
	"success": true,
	"data": { "enabled": true }
}
```

### `set_todos` payload

Replaces the todo state for the current session and returns `{ todoPhases }`. The list is recorded on the current session branch and restored when that branch is reloaded, compacted, or resumed, like an interactive `/todo` edit.
Phases use `{ name, tasks }`; tasks retain `{ content, status }`. There
are no phase or task IDs. Status is `"pending"`, `"in_progress"`, `"completed"`,
or `"abandoned"`. Snapshot cloning drops extra fields, including
task `details` and `notes`.

```json
{
	"id": "req_2",
	"type": "set_todos",
	"phases": [
		{
			"name": "Evaluation",
			"tasks": [
				{
					"content": "Map the read tool surface",
					"status": "in_progress"
				},
				{
					"content": "Exercise edit operations",
					"status": "pending"
				}
			]
		}
	]
}
```

This is useful for hosts that want to pre-seed a plan before the first prompt.

### `set_host_tools` payload

Replaces the current set of host-owned tools that the RPC server may call back
into over stdio:

```json
{
	"id": "req_3",
	"type": "set_host_tools",
	"tools": [
		{
			"name": "echo_host",
			"label": "Echo Host",
			"description": "Echo a value from the embedding host",
			"parameters": {
				"type": "object",
				"properties": {
					"message": { "type": "string" }
				},
				"required": ["message"],
				"additionalProperties": false
			}
		}
	]
}
```

The response payload is:

```json
{
	"toolNames": ["echo_host"]
}
```

These tools are registered before the next model call. New non-hidden tools
are enabled automatically; new hidden tools are registered without being enabled.
Re-sending `set_host_tools` replaces the previous host-owned set, preserving the
enabled state of surviving host tools. Names must be unique, cannot conflict
with an existing non-host tool, and cannot start with `mcp__` (reserved for MCP
tools); a violating request fails without changing the registered set.

Definitions also accept `hidden?: boolean`,
`loadMode?: "essential" | "discoverable"`, and `readsSkillUris?: boolean`.
Set `readsSkillUris: true` when the tool can read `skill://` instruction content;
prompt builders use this capability to decide whether to include skill guidance.
An explicit load mode wins. When omitted, known essential built-in names remain
`"essential"`; other host tools default to `"discoverable"`. `toolNames` in the
response lists the registered names.

### `set_host_uri_schemes` payload

Replaces the current set of host-owned URL schemes the RPC server should
dispatch reads/writes through:

```json
{
	"id": "req_4",
	"type": "set_host_uri_schemes",
	"schemes": [
		{
			"scheme": "db",
			"description": "Virtual db row files",
			"writable": true,
			"immutable": false
		}
	]
}
```

The response payload is:

```json
{
	"schemes": ["db"]
}
```

Scheme names are trimmed and lowercased and must match `[a-z][a-z0-9+.-]*`.
`writable` and `immutable` default to `false`. Re-sending `set_host_uri_schemes`
replaces the entire previous set — schemes missing from the new list are
unregistered; an empty list clears all host schemes.

Every built-in scheme (`local://`, `skill://`, `security://`,
`mcp://`, …) is reserved: RPC hosts cannot register or shadow one, and the
request fails with `Host URI scheme is reserved by OMP: <scheme>://`.

## Event Stream Schema

RPC mode forwards `AgentSessionEvent` objects from `AgentSession.subscribe(...)`.

Common event types:

- `agent_start`, `agent_end`
- `turn_start`, `turn_end`
- `message_start`, `message_update`, `message_end`
- `tool_execution_start`, `tool_execution_update`, `tool_stream_update`, `tool_execution_end`
- `auto_compaction_start`, `auto_compaction_end`, `manual_compaction_start`, `manual_compaction_end`
- `auto_retry_start`, `auto_retry_end`
- `cache_warming_start`, `cache_warming_end`
- `retry_fallback_applied`, `retry_fallback_succeeded`
- `model_changed`, `thinking_level_changed`, `config_warnings_changed`
- `advisor_cost_changed`, `advisor_yielded`
- `advisor_catchup_start` (`advisors`: the named advisors the run is parked on), `advisor_catchup_end`
- `ttsr_triggered` (rule injection)
- `todo_reminder`, `todo_auto_clear`, `todo_updated` (`phases`: the list after a change made outside the `todo` tool result, such as a `todo` call inside an eval cell, `/todo`, or `set_todos`)
- `irc_message`, `notice`, `goal_updated`
- `queue_update`

### `queue_update` event

```json
{ "type": "queue_update", "steering": ["Use the existing parser"], "followUp": [] }
```

Emitted whenever the displayable steering/follow-up queue changes: a `steer`,
`follow_up`, or queued `prompt` adds to it; delivery into the transcript,
`remove_queued_message`, an abort that drops in-flight queued messages,
or a session switch removes from or clears it. The server coalesces this
against the last value sent — a mutation that leaves the snapshot unchanged
(for example, an agent-authored aside that never renders as a chip) never
re-emits. `steering`/`followUp` mirror `get_state`'s `queuedMessages` field and
carry the queue-chip text accepted by `remove_queued_message` while the message
is still pending. Live-steered messages stay listed until recorded in the
transcript, even after they cease to be removable. Render the queue from this
event rather than tracking chips independently, and treat removal replies as
confirmation of a change rather than independent queue state.

Extension runner errors are emitted separately as:

```json
{
	"type": "extension_error",
	"extensionPath": "...",
	"event": "...",
	"error": "..."
}
```

`message_update` includes streaming deltas in `assistantMessageEvent` (text/thinking/toolcall deltas).

`message_start`, `message_update`, and `message_end` carry a `messageId` string assigned by RPC mode. One message keeps the same id from its start through every update to its end; ids are unique within the process. Records injected mid-stream (advisor cards, IRC messages) get their own id and do not disturb the id of the reply streaming around them.

`set_event_filter` restricts which session event frames are written: pass the event `type` strings to forward, or `null` to forward everything (the default). The response echoes the active selection as `{ events, messageUpdates }`. The filter applies to all events emitted through the session subscription, not just the common types listed above; every other outbound category (responses, `prompt_result`, `session_settled`, extension UI and host tool/URI requests, `extension_error`, `available_commands_update`, subagent frames, side-question frames, sandbox frames, builtin slash-command side channels, and session-persistence and `btw-history` `notice` frames) is unaffected by this filter. Hosts that fail closed on unknown event kinds can pin the set they understand here instead of breaking when OMP adds an event.

The optional `messageUpdates: "delta"` projects only `message_update` frames to `{ type: "message_update", messageId, message: { role }, assistantMessageEvent }`: `assistantMessageEvent.partial` is omitted, while all other event fields (including subtype, `delta`, and `contentIndex`) are preserved, and enough is added to rebuild the message client-side. `text_start`, `thinking_start`, and `toolcall_start` carry `block`: the shell of the content block at `contentIndex`, with its streamed content emptied (`text` and `thinking` are `""`, a tool call's `arguments` are `{}`; its `id`, `name`, and other metadata are kept), so the deltas that follow always apply from empty. The server snapshots a block when it handles the event, not when the model emitted it, so a start's snapshot can already hold text that a later delta delivers; hence the emptying. `text_end` and `thinking_end` keep `content` and add `block`: the same block without its text, so its signature and other metadata (`textSignature`, `thinkingSignature`, ...) are available; rebuild the block as `{ ...block, text: content }` or `{ ...block, thinking: content }`. `image_end` carries the whole image as `content` and `toolcall_end` the whole tool call as `toolCall`; each is the block at `contentIndex`. A `start` (a restart of the streaming message within a turn) carries `message`: the whole message to restart from; that snapshot can likewise be ahead of the deltas that follow, so treat each block's `*_end` as authoritative for its final content. `text_delta` and `thinking_delta` carry the text to append to the block at `contentIndex`; `toolcall_delta` carries a fragment of the tool call's arguments JSON, and the arguments are complete only in `toolcall_end`'s `toolCall`. Rebuilding covers the message's `content`: `usage`, `responseId`, `stopReason`, and the other message fields arrive only in `message_end`. `message_start`, `message_end`, and all other frames are unchanged; `message_end` still carries the full message and is authoritative: it can differ from the rebuilt content, for example when inline-edit recovery lifts edit payload text out of a text block and synthesizes an `edit` tool call just before it. Block kinds with no start event also arrive only in full there. Hosts must still accept chunked protocol-v2 frames for large blocks and full messages. Switching modes mid-message does not change its `messageId`. The projection applies to the session's own frames only: `subagent_event` payloads forwarded under `set_subagent_subscription` level `"events"` keep their full `message_update` snapshots.

Each command replaces the whole filter state: omitting `messageUpdates` resets it to `"full"`, the default, which retains the original full snapshots. An invalid `events` shape (anything other than `null` or an array of non-empty strings), or a mode other than `"full"` or `"delta"`, returns an error without changing either setting. Event names are not checked against a fixed catalog; unknown non-empty names are accepted. Projection works in protocol v1 and v2, including with `events: null`. Detect support from the echoed `data.messageUpdates` field: older servers ignore the option and do not echo it. This opt-in is raw-protocol only; the TypeScript `RpcClient` and Python client keep their full-message listener contracts.

`agent_end` has this session-level shape (in addition to optional telemetry fields):

```ts
{
  type: "agent_end";
  messages: AgentMessage[];
  isTerminal?: boolean;
  yielded?: boolean;
  awaitingAsyncWork?: boolean;
}
```

`yielded` is `true` when the agent finished its turn: the end is terminal, or the session resumes only for queued input or background-job results. It is `false` while the agent continues its own work (retry, compaction continuation, stop-time reminders). Frames from older runtimes omit it; treat those as yielded only when terminal.

`isTerminal: false` means the run goes on: a continuation, queued input or
outside work resumes it. `awaitingAsyncWork: true` identifies a non-terminal end
whose only possible resume is outside work: a background-job result, a message
from a child agent still running, or a queued peer message. Every run ends with
exactly one terminal `agent_end`, also when that outside work goes away without
resuming it (a cancelled job, a child that finishes without writing back). The
optional fields keep older frames terminal-compatible when `isTerminal` is
absent. Use `yielded` for a prompt's yield and `session_settled` for quiescence.

### Progress events

These events report work the host should show as a thread notice. RPC mode
always forwards them, subject only to `set_event_filter`.
Servers that predate `manual_compaction_start` and `manual_compaction_end`
report a manual compaction only through the `compact` response.

| Event                                          | When                                                                                                                               | Payload                                                                                                                                        |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `manual_compaction_start`                      | A manual compaction began: the `compact` command, `/compact`, or an extension's `ctx.compact()`. The live turn is already aborted. | `mode?`: the `/compact <mode>` subcommand                                                                                                      |
| `manual_compaction_end`                        | That compaction ended.                                                                                                             | `aborted`, and one of: `result` (committed), `skipped: true` with `errorMessage` (nothing to compact), or `errorMessage` (failed or cancelled) |
| `auto_compaction_start`, `auto_compaction_end` | An automatic compaction (threshold, overflow, idle, incomplete response) began or ended. Never sent for a manual compaction.       | `reason`, `action`; `result?`, `aborted`, `willRetry`, `errorMessage?`, `skipped?`                                                             |
| `retry_fallback_applied`                       | A retryable failure switched the session to the next model of a `retry.fallbackChains` chain.                                      | `from`, `to` (model selectors), `role`, `reason?` (the error)                                                                                  |
| `retry_fallback_succeeded`                     | The fallback model answered.                                                                                                       | `model`, `role`                                                                                                                                |
| `ttsr_triggered`                               | Rule injection: a TTSR rule matched the streamed output and its text was injected into the conversation.                           | `rules`: each rule object carries at least `name`, `path`, and `content`                                                                       |
| `goal_updated`                                 | Goal mode changed, through the `goal` command or the agent's `goal` tool.                                                          | `goal` (or `null`), `state?`                                                                                                                   |

Every manual compaction sends exactly one start/end pair. When a configured
method fails and the next one is tried, the fallback stays inside the same pair.
A `compact` call refused before it starts (another compaction is running, or
`/compact <mode>` was given focus text it does not take) sends no pair.

```json
{ "type": "manual_compaction_start" }
{ "type": "manual_compaction_end", "aborted": false, "result": { "summary": "…", "firstKeptEntryId": "…", "tokensBefore": 48210, "details": {} } }
{ "type": "manual_compaction_end", "aborted": false, "skipped": true, "errorMessage": "Already compacted" }
{ "type": "retry_fallback_applied", "from": "anthropic/claude-sonnet-4-5:high", "to": "openai/gpt-4o-mini", "role": "default", "reason": "Request failed: overloaded_error: provider returned error 503" }
{ "type": "ttsr_triggered", "rules": [{ "name": "no-forbidden", "path": "/repo/.omp/rules/no-forbidden.md", "content": "Never write the forbidden word." }] }
```

### Cache warming events

Each refresh handed to the provider stream emits one start and one matching end
(a session disposed mid-refresh emits no end).
Decisions that send no refresh (stop, or bridging the wait with compaction) emit
neither. These are
session events, so **both types must be listed in `set_event_filter` when a filter
is active** to observe complete refresh lifecycles:

```ts
{
  type: "cache_warming_start";
  phase: "streaming" | "idle";
  method: "prewarm" | "replay"; // max_tokens 0 pre-warm, or a replay capped at 16 tokens on Responses and one on Messages or Converse
  provider: string;
  model: string; // model id
}
{
  type: "cache_warming_end";
  phase: "streaming" | "idle"; // same phase as the matching start
  method: "prewarm" | "replay"; // same method as the matching start
  provider: string;
  model: string;
  outcome: "hit" | "miss" | "error" | "aborted";
  usage?: Usage;
  warmingStopReason?: string;
}
```

- `hit`: the refresh read cached tokens without writing a new cache entry.
- `miss`: it read no cached tokens or wrote cache tokens; warming stops.
- `error`: no response was available or the response reported an error; warming stops. A `prewarm`
  the endpoint rejects (HTTP 400) also leaves the model's entries to expire for the rest of the session.
- `aborted`: the run was cancelled or replaced while the refresh was in flight.

`usage` is present only when the refresh was recorded as a `model_usage` entry
(`purpose: "cache-warm"`, or `"cache-warm:extension-override"` when an extension
forced it). This includes paid misses, errors, and `aborted` refreshes the
provider had already accepted (usage reported before the cancellation); an
abort before the provider responded has no usage. Summing `usage.cost.total`
attributes the warming costs already included in `get_session_stats`, rather
than adding another charge.

These events are ordinary session events, so `--mode json` output includes them
as well.

`warmingStopReason` explains why warming stopped because of or during the
refresh, for example `"refresh missed the cache"`, `"refresh failed"`,
`"cache warming disabled"`, or `"conversation context changed"`. It is absent
when warming continues: the refresh rescheduled, or a new request replaced the
run.

### Available commands

`get_available_commands` returns `{ commands }`, and the same array is pushed
in `available_commands_update` frames at startup and after command metadata
changes. Each command has `name`, `source`, and optional `aliases`,
`description`, `input.hint`, and `subcommands`.

Command discovery is intentionally an OMP dialect: Pi's `get_commands` (a
`RpcSlashCommand[]` projection over extensions → prompt templates → skills) is
not served because OMP's richer catalog (builtins/custom/MCP/file commands,
broader `source` enum, no Pi `sourceInfo`) is not wire-compatible with it.

### Pi-compatible history/tree commands with OMP-native entry payloads

The commands and reconciliation semantics below are Pi-compatible, but the
returned `SessionEntry` payload union is OMP-native, not wire-identical to
Pi. Concretely: Pi `model_change` carries `provider` + `modelId` while OMP
carries a combined `model` plus role/fallback metadata; Pi uses a `usage`
entry where OMP uses `model_usage`; and OMP has additional entry types (for
example service-tier, title, mode, credential, and reset records). A
permissive client that consumes the common structural subset
(`id`/`parentId` plus message entries) can share one durable-history
algorithm across both, while a strict Pi `SessionEntry` decoder cannot assume
identical payloads.

`get_entries` reads the canonical append-history (not the active branch only)
and returns `{ entries, leafId }`. Without `since` it returns all entries in
append order; with `since` it returns entries strictly after the matching
durable entry id. An unknown `since` fails explicitly with
`code: "unknown_since"`. `get_tree` returns the raw session tree as
`{ tree, leafId }` straight from `SessionManager`, not a UI projection.

`get_available_thinking_levels` returns `{ levels }`: the selectable levels
for the live model with `"off"` first (it is accepted by
`set_thinking_level` but excluded from the effort-only model helper). OMP-only
`auto`/`inherit` selectors are intentionally omitted from discovery.

Lifecycle stays OMP: `agent_end` carries `isTerminal`, `yielded`, and optional
`awaitingAsyncWork`; `prompt_result` correlates prompt completion and
`session_settled` reports quiescence. There is no Pi `agent_settled` frame.
These, `agentInvoked`, `open_session`, `set_event_filter`, `messageId`, `ready`,
negotiation, chunking, host tools, and subagents are OMP extensions a
Pi-family adapter must dialect around.

### Subagent subscriptions

Subagent forwarding defaults to `"off"`. `set_subagent_subscription` selects:

- `"off"`: no forwarded subagent frames
- `"progress"`: lifecycle and progress frames
- `"events"`: lifecycle, progress, and full subagent event frames

`get_subagents` returns the registry snapshot sorted by subagent index and id.
`get_subagent_messages` selects a transcript by `subagentId` or a registered
`sessionFile` (`subagentId` takes precedence); arbitrary file paths are rejected.
`fromByte` supports incremental reads, defaults to zero, and is clamped to a
non-negative integer. Non-finite values fail. The result contains `sessionFile`,
`fromByte`, `nextByte`, `reset`, raw transcript `entries`, and `messages` from
message entries. Only complete newline-terminated records are consumed; reuse
`nextByte` on the next request. A missing transcript returns empty arrays.
If `fromByte` exceeds the current file size, reading restarts at byte zero and
reports `reset: true`.

### Cancelling subagents

`cancel_subagent` hard-kills one subagent currently listed by `get_subagents`
(foreground or background, at any nesting depth) without aborting the parent
turn. It uses the same path as the Agent Hub kill: the subagent's live turn is
aborted and its registry entry becomes an `aborted` tombstone, so the owning
`task` call settles with an aborted result. The kill stops the subagent without
discarding it: a later `write agent://<id>` message or Agent Hub revive brings it
back from its transcript.
When `set_subagent_subscription` is `"progress"` or `"events"`, a
`subagent_lifecycle` frame with `status: "aborted"` follows.

```json
{ "id": "req_1", "type": "cancel_subagent", "subagentId": "OmpWorker" }
{ "id": "req_1", "type": "response", "command": "cancel_subagent", "success": true, "data": { "cancelled": true } }
```

An agent an extension runs elsewhere (`ctx.startAgent`, see
[extensions](./extensions.md#agents-that-run-elsewhere-ctxstartagent)) is listed
by `get_subagents` and readable through `get_subagent_messages`. It has no local
session: `cancel_subagent` kills it the same way (its `aborted` tombstone stops
the job running it), and `steer_subagent` hands the message to the extension
while a turn runs, returning the extension's refusal as the error. Like a local
subagent whose result was accepted, one idle between turns is not reachable
through `steer_subagent`.

`cancelled` is `false` when the id is not a running subagent of this session:
unknown, another session's same-name agent, finished (including a subagent
whose result the parent already accepted, even before its terminal lifecycle
frame), or already cancelled, so hosts can treat it as idempotent. If the
`aborted` tombstone cannot be persisted, the subagent is still aborted and
disposed, and the command returns an error response with the write failure.

### Steering subagents

`steer_subagent` sends a message to a running subagent as its user, the same
way Agent Hub chat does: a mid-turn subagent is steered at its next step
boundary, and one between turns starts its next turn. The message is recorded
in the subagent's own transcript; it is not attributed to the parent agent,
and the parent sees only the subagent's eventual result. Isolated (worktree)
subagents run in-process and are steered the same way.

```json
{ "id": "req_1", "type": "steer_subagent", "subagentId": "OmpWorker", "message": "Drop the glob, keep the direct path." }
{ "id": "req_1", "type": "response", "command": "steer_subagent", "success": true }
```

The response arrives once the message is accepted: queued into the running
turn, or the subagent's new turn started. It does not wait for the turn to
finish. Like `prompt`, the command starts in queue order but waits for
acceptance in the background, so later commands (including `abort`) are not
held behind it. As in Agent Hub chat (not RPC `steer`), the message goes
through the subagent's `prompt()`: extension, custom and file slash commands
run and prompt templates expand.

Failure responses:

- missing/empty `subagentId` or blank `message` → validation error
- `subagentId` not currently listed as running by `get_subagents` (unknown,
  finished, already cancelled, another session's agent, or one whose result
  the parent already accepted) → `error: "Subagent not running: <id>"`
- the subagent drops or rejects the message before accepting it (for example
  an abort or a usage-limit preflight denial lands first) →
  `error: "Subagent refused the message: <reason>"`

### Side questions (`/btw`)

`btw` asks the TUI's `/btw` side question: one ephemeral model turn over the
current session's context (including a turn still streaming), answered as
text with no tool use. The question and answer are never added to the
transcript; they are checkpointed in the session's BTW history sidecar, which
the TUI `/btw` history reads too. With `recordId`, the question is a follow-up
in that topic and its earlier turns are replayed as context.

An inject turn asks the model, like the TUI, to draft a steering prompt for the main session in one `<inject>…</inject>` block when the question calls for one. Omitting `inject` follows the user's `btw.inject` setting, read on each call; `true` or `false` overrides it for that `btw` call only, so a follow-up that omits it falls back to the setting again. When such a turn completes with a closed, non-blank block, its `btw_record` frame carries the block's text in `inject`, formatted exactly as the TUI sends it; send it to the main session with `prompt` or `steer`.

```json
{ "type": "btw_record", "record": { "id": "1596…", "answer": "Fix the build first.\n<inject>Pause the refactor and fix the failing build first.</inject>", "status": "complete", … }, "inject": "Pause the refactor and fix the failing build first." }
```

```ts
type BtwStatus = "running" | "complete" | "cancelled" | "error" | "interrupted";
interface BtwHistoryTurn {
	question: string;
	answer: string;
	status: BtwStatus;
	createdAt: number;
	updatedAt: number;
	error?: string;
}
interface BtwHistoryRecord extends BtwHistoryTurn {
	id: string;
	leafId: string | null;
	followUps?: BtwHistoryTurn[];
}
```

A record's latest turn is its last follow-up, else the record itself.
`interrupted` marks a turn whose process died while it ran.

```json
{ "id": "req_1", "type": "btw", "question": "why does this test need a lock?" }
{ "type": "btw_record", "record": { "id": "1596…", "question": "why does this test need a lock?", "answer": "", "status": "running", "leafId": "a1b2c3d4", … } }
{ "id": "req_1", "type": "response", "command": "btw", "success": true, "data": { "record": { … } } }
{ "type": "btw_delta", "recordId": "1596…", "delta": "Two workers " }
{ "type": "btw_record", "record": { "id": "1596…", "answer": "Two workers …", "status": "complete", … } }
```

The `btw_record` frame for the started turn and then the response arrive once
the question is checkpointed as running; the turn starts only after that, so
every `btw_delta` and later `btw_record` follows the response. A `btw_record`
frame carries the full record at every lifecycle change (started, complete,
cancelled, error); the last one for an id wins. Side questions run beside the
main agent: they neither wait for nor block a running prompt.

One side question runs at a time per session. `btw_cancel` bypasses the
command queue and cancels the running question, or a `btw` still starting
(which then fails), only if it is topic `recordId` when given. It answers
`cancelled: false` when nothing matching is running, including for a `btw`
still queued behind other commands. `new_session`, `switch_session`,
`branch`, `fork`, `open_session`, extension-initiated session changes and shutdown
cancel a running question and wait for its checkpoint first, even if the
change is then vetoed.

`get_btw_history` lists the current session's records newest first; a running
record carries its partial answer, so a host that reconnects can rebuild its
view. While nothing runs it re-reads the history from disk, so topics the TUI
added are listed and can take follow-ups; a topic another process is still
answering reads as `interrupted`. The list is not paged: a history larger than
the transport limit fails like any oversized response (protocol v2 chunks it).

Failure responses for `btw`:

- blank `question`
- another side question is still running or starting
- `recordId` is unknown
- no active model
- the history cannot be saved (including a topic another process still holds)
- cancelled by `btw_cancel` or a session change before it started

A checkpoint that fails after the response is reported as a
`{ type: "notice", level: "error", source: "btw-history", message }` frame.
The answer is kept in memory: the next `btw` and every session change retry
it first, and while it still cannot be saved they fail with
`/btw history could not be saved: …` and the session stays where it is. At
shutdown the process exits anyway and reports the loss as another such notice.
If the retry finds the topic deleted or rewritten on disk (for example by
another process), it can never succeed: the answer is reported lost as another
such notice and dropped, and the `btw` or session change proceeds.

## Sandbox

The sandbox commands show and edit the [OS sandbox](./sandbox.md) of the
session's workspace (its cwd) with the semantics of the `/sandbox` panel: every
write goes to the global config layer, never to project config. A client
detects support by sending `get_sandbox`; an older server answers
`Unknown command: get_sandbox`.

A client that shows the sandbox:

1. Sends `get_sandbox` once and renders the `SandboxState` it answers.
2. Replaces its copy with the `state` of every `sandbox_update` frame. The
   server pushes one whenever the state changes (any `sandbox.*` setting, a
   host the egress proxy blocked, a host or path granted or revoked, prompts
   turned on or off), at most one per event-loop tick, when `/move` or `/wt`
   moves the session to another directory, and once after `ready` when the sandbox is
   enabled, so an `unavailable` backend is reported without asking. Sandbox
   frames are not session events: `set_event_filter` never drops them.
3. Edits with the mutation commands. Each answers the state after the change;
   a row listed in `locked` is shown read-only, since writing it fails.
4. Optionally answers host prompts and the agent's access requests (below).

```ts
interface SandboxState {
	workspace: string; // directory the policy is resolved for (the session cwd)
	status:
		| { state: "off" }
		| { state: "active"; backend: string; network: "allowlist" | "deny" | "allow"; warnings: string[] }
		| { state: "unavailable"; reason: string; fallback: "warn" | "block" };
	// Scalars as effective here; scope and the lists as the non-project layers hold them (what a write replaces).
	settings: {
		enabled: boolean;
		mode: "workspace-write" | "read-only";
		scope: ("bash" | "eval" | "exec")[];
		fallback: "warn" | "block";
		readScope: "all" | "workspace";
		networkMode: "allowlist" | "deny" | "allow";
		allowWrite: string[];
		allowRead: string[];
		denyRead: string[];
		allowedHosts: string[];
	};
	locked: Partial<Record<SandboxSettingId, string>>; // decided by $PI_SANDBOX, a session override, --config, or project tightening; value = reason
	networkUnavailable: { allow?: string; allowlist?: string }; // network modes this host cannot enforce; value = reason; writing one fails with sandbox_unsupported
	listNotes: Partial<Record<SandboxListId, string>>; // project config narrows the list here
	ignored: { id: string; reason: string }[]; // project values dropped because they would loosen the sandbox
	effective: { readwritePaths: string[]; readonlyPaths: string[]; deniedPaths: string[] }; // resolved policy
	blockedHosts: string[]; // refused this session and still not allowed, most recent first
	sessionHosts: string[]; // allowed for this session only
	sessionPaths: { write: string[]; read: string[] }; // paths allowed for this session only
	sessionExec: string[]; // exec actions allowed for this session only (revoke_sandbox_exec)
	created: { path: string; real: string; workspace: string; at: number; gitDir?: string; exists: boolean }[]; // protected paths a sandboxed command of this workspace created or replaced (trust_sandbox_created, remove_sandbox_created)
	hostPrompts: boolean; // set_sandbox_host_prompts is on
	accessPrompts: boolean; // set_sandbox_access_prompts is on
}
```

`status.network` is the mode as enforced here: a mode the host cannot enforce
runs as `deny` and adds a warning.

`networkUnavailable` lists the network modes the host cannot enforce, each with
the reason shown to the user: on Linux usually the missing packages
(`slirp4netns`, `util-linux`, `iproute2`, `iptables`), otherwise the backend's
reason. A mode that is not a key can be written; `deny` is never a key.
Clients should disable the listed options. The map is empty when the host
enforces every mode, and also when the sandbox has no backend at all (see
`status`); there writes are accepted, because the sandbox's own unavailability
is reported instead. It follows the host, so it is the same in `sandbox_update`.

Mutations:

- `set_sandbox_setting` writes one setting. `enabled` takes a boolean, `mode`,
  `fallback`, `readScope` and `networkMode` take one of their strings (a
  `networkMode` listed in `networkUnavailable` is refused with
  `sandbox_unsupported`), `scope`
  and the four lists take a string array that replaces the whole list.
- `reset_sandbox_setting` removes the setting from the global config, so
  another layer or the default applies.
- `edit_sandbox_list` adds or removes one entry, or replaces `entry` with
  `replacement` (added first, so a rejected replacement leaves `entry` in
  place). Removing an absent entry changes nothing.
- `grant_sandbox_host` with `scope: "session"` allows the host for the rest of
  this process without writing settings (with the rules of an approved
  prompt: private addresses yes, loopback and link-local no); `scope: "always"`
  also appends it to the global `allowedHosts` as an exact entry. `host` must
  be a bare host name or IPv4 literal (IPv6 literals: use `edit_sandbox_list`):
  it is converted from IDNA to punycode, lower-cased, and a trailing dot
  dropped (an IPv4 literal is normalized); wildcards, schemes, ports, paths,
  whitespace and control characters are `invalid_value`, and so is a
  `session` grant of an IP literal, `localhost` or `*.localhost` (only
  `always` can allow one). `revoke_sandbox_host` canonicalizes the same way.
- `revoke_sandbox_host` drops a session grant. A persisted entry is removed
  with `edit_sandbox_list` (`list: "allowedHosts"`, `op: "remove"`).

Failure codes:

| `code` | When |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sandbox_locked` | The setting (for `edit_sandbox_list` the list; for an `always` grant or an `always` answer to `respond_sandbox_host`, `allowedHosts`; for an `always` answer to `respond_sandbox_access`, the list the request's kind writes) is in `locked`: a global write would be shadowed. Nothing is written, and a refused `always` answer leaves the request pending, so the client can answer `session` instead; the message carries the reason. |
| `sandbox_unsupported` | `set_sandbox_setting` of a `networkMode` this host cannot enforce (it is listed in `networkUnavailable`). Nothing is written; the message names the missing package(s) and commands, otherwise the backend's reason. `deny` is never refused.                                                                                                                                                                                             |
| `invalid_value` | Unknown setting or list, wrong value type, unknown enum member or scope, empty entry, unknown `${token}` in a path, `replace` without `replacement`, a `grant_sandbox_host`/`revoke_sandbox_host` host that is not a bare host name or IPv4 literal (a wildcard, scheme, port, path, whitespace, control character or IPv6 literal), a `session` grant of an IP literal or local name, an unknown `decision`, `instruct` without non-blank `instructions`, a path `grant_sandbox_path` refuses; the message names the problem. Nothing is written. |
| `unknown_request` | `respond_sandbox_host` or `respond_sandbox_access` for a request that is not pending (answered, timed out, cancelled, or never sent). |

```json
{ "id": "s1", "type": "set_sandbox_setting", "setting": "networkMode", "value": "deny" }
{ "id": "s1", "type": "response", "command": "set_sandbox_setting", "success": true, "data": { "workspace": "/work/app", "status": { "state": "active", "backend": "seatbelt", "network": "deny", "warnings": [] }, "settings": { "networkMode": "deny", … }, … } }
{ "type": "sandbox_update", "state": { "workspace": "/work/app", … } }
{ "id": "s2", "type": "set_sandbox_setting", "setting": "enabled", "value": false }
{ "id": "s2", "type": "response", "command": "set_sandbox_setting", "success": false, "error": "sandbox enabled cannot be changed here: Set by $PI_SANDBOX", "code": "sandbox_locked" }
{ "id": "s3", "type": "set_sandbox_setting", "setting": "networkMode", "value": "allow" }
{ "id": "s3", "type": "response", "command": "set_sandbox_setting", "success": false, "error": "Network mode \"allow\" is unavailable on this host: package slirp4netns is missing (command: slirp4netns). Install it to use this mode.", "code": "sandbox_unsupported" }
```

### Host prompts

By default an RPC server never asks about hosts: in `allowlist` mode a host off
the list is refused (and listed in `blockedHosts`), so a headless client never
hangs on a prompt. After `set_sandbox_host_prompts { enabled: true }` the server
asks instead:

```json
{ "type": "sandbox_host_request", "id": "1597…", "host": "example.com", "port": 443, "timeoutMs": 120000, "canAlways": true }
{ "id": "r1", "type": "respond_sandbox_host", "requestId": "1597…", "decision": "session" }
{ "id": "r1", "type": "response", "command": "respond_sandbox_host", "success": true }
```

`decision` is `once` (this connection), `session` (the host for this session),
`always` (also appended to the global `allowedHosts`; refused with `sandbox_locked`, leaving the request pending, when the frame said `canAlways: false`, for example when project config narrows the list), or `deny`. A `session`
or `always` answer is recorded by the runtime and followed by a
`sandbox_update`. One request is pending per host; concurrent connections to
it share the answer. `respond_sandbox_host` bypasses the command queue, so it
answers a prompt while another command runs.

A request unanswered for `timeoutMs` (120 s) is denied and closed with
`{ type: "sandbox_host_request_cancelled", id, reason: "timeout" }`. Turning
prompts off, closing stdin, or shutting down denies every pending request
with `reason: "aborted"` and uninstalls the prompt, so unknown hosts are
refused again.

### Access requests

The agent's `sandbox_request` tool asks for one path (to write or read), one
host, or one `exec` action omp performs outside the sandbox, saying why. By
default an RPC server never asks: the request is
refused at once (the refusal says the RPC host has not enabled access prompts) and the agent reports instead. After
`set_sandbox_access_prompts { enabled: true }` each request is sent to the
client:

```json
{ "type": "sandbox_access_request", "id": "1598…", "kind": "write", "target": "/home/me/build-out", "intent": "Run the release build, which writes its artifacts to ~/build-out.", "command": "make release OUT=~/build-out", "alternative": "Write the artifacts to ./out inside the workspace instead.", "effect": "Contained commands will be able to create, change and delete every file in the whole directory /home/me/build-out and its subdirectories, not just one file.", "workspace": "/home/me/app", "canAlways": true }
{ "id": "a1", "type": "respond_sandbox_access", "requestId": "1598…", "decision": "session" }
{ "id": "a1", "type": "response", "command": "respond_sandbox_access", "success": true }
```

| Field | Meaning |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind` | `write` (a single file to change or delete, or a directory whose files and subdirectories it may create, change and delete; implies read; on Linux a single file can be changed in place but not deleted or replaced, so grant its directory for that), `read` (a path to read), `host` (a host to connect to), or `exec` (an action omp performs on the host outside the sandbox, named by a sandbox refusal) |
| `target` | The resolved absolute path, canonical host name, or verbatim `exec` target; a grant covers exactly this target |
| `intent` | What the agent is doing and why it needs `target`, written by the agent |
| `command` | The command that needs the access, verbatim, when the agent gave one |
| `alternative` | What the agent does instead when denied, when it gave one |
| `effect` | The consequence of a grant, written by omp; every client shows the same sentence (for a protected path it carries a warning) |
| `workspace` | The session's workspace |
| `canAlways` | False for `exec`, and when a global write to the backing list (`allowWrite`, `allowRead` or `allowedHosts`) would not take effect (locked, or supplied by project config): offer no `always` |

`target`, `intent`, `command` and `alternative` are supplied by the agent, and
`effect` embeds `target`. Render all of them as plain, escaped text: never as
Markdown, HTML or terminal escape sequences.

`decision` is one of:

- `session`: grant exactly `target` for the rest of this process (`sessionPaths`, `sessionHosts` or `sessionExec`);
- `always`: also append it to the global `allowWrite`, `allowRead` or `allowedHosts`;
  refused with `sandbox_locked`, leaving the request pending, for `exec` (session
  only), while that list is locked, or when the frame said `canAlways: false` (for
  example when project config supplies the list);
- `deny`: grant nothing; the agent is told not to retry or work around it;
- `instruct`: grant nothing and reply with `instructions` (required, non-blank),
  which the agent follows.

A grant is followed by a `sandbox_update`. There is no timeout: the agent's turn
waits like any question to the user. When the tool call is aborted, prompts are
turned off, stdin closes or the session ends, a pending request is denied and
closed with `{ type: "sandbox_access_request_cancelled", id, reason: "aborted" }`.
`respond_sandbox_access` bypasses the command queue.

`grant_sandbox_path` grants a path for the session without a request. `~` is
expanded and a relative `path` resolves against the workspace; the grant
covers the resolved real path. A `write` path that does not exist yet is
created as an empty directory (the policy only takes existing paths). The
runtime refuses a filesystem root, a protected path such as a denied secret
store, or an invalid target with `invalid_value`. `revoke_sandbox_path` drops
a session grant. Persistent entries are edited with `edit_sandbox_list`.

## Prompt/Queue Concurrency and Ordering

Ordinary commands run on a serialized queue. Extension UI responses and host
tool/URI updates/results bypass that queue, so they can complete a request
while its command handler is waiting; so do `respond_sandbox_host` and
`respond_sandbox_access`. `bash`
also bypasses the serial queue and is tracked as background command work; its
response may arrive out of order.
`prompt` and `steer_subagent` start in queue order but await admission in the
background, so their responses may also arrive after later commands'.

### Immediate ack vs completion

Ordinary `prompt` requests are **acknowledged without waiting for the agent run**;
`abort_and_prompt` first waits for the abort. Builtin slash-command handlers and
skill-file loading can delay acknowledgement:

```json
{ "id": "req_1", "type": "response", "command": "prompt", "success": true }
```

That means:

- command acceptance != run completion
- a prompt completes via `data.agentInvoked: false` on its response or via its own `prompt_result`
- a run completes on an `agent_end` frame where `isTerminal !== false`; that frame carries no prompt identity, so correlate prompts through `prompt_result`
- native `input` handlers run once, in submission order, before command, skill, or queue dispatch. Later input waits until the earlier submission is admitted, including an idle skill's vision description, and does not wait for its model turn. An `abort` cancels input received before it that is not yet admitted, even if that input is still in a hook. A successful `new_session`, `switch_session`, `branch`, `fork` or `open_session` does the same for input received before it; a vetoed one cancels nothing, and input sent after the session change runs in the new session.
- the session is done only at `session_settled`: background jobs can wake the agent after it yields

### While streaming

`AgentSession.prompt()` requires `streamingBehavior` during active streaming:

- `"steer"` => queued steering message (interrupt path)
- `"followUp"` => queued follow-up message (post-turn path)

If omitted while a turn the agent started on its own streams (an IRC wake, a background-job delivery, a scheduled continuation), the prompt waits for that run to end and takes the next turn. It fails only while another client prompt is in flight.

Providers supporting live steering may consume queued steering during the
streaming response; otherwise it is delivered at a turn/tool-batch boundary.
`follow_up` waits until the agent would otherwise stop.

### Queue defaults

From `packages/coding-agent/src/modes/settings.ts` (also the core `Agent` defaults):

- `steeringMode`: `"one-at-a-time"`
- `followUpMode`: `"one-at-a-time"`
- `interruptMode`: `"immediate"`

CLI settings can change these initial values. `set_steering_mode`,
`set_follow_up_mode`, and `set_interrupt_mode` affect the calling session only;
they do not write global `config.yml`. `set_auto_compaction` and
`set_auto_retry` likewise use session-scoped settings overrides.

### Mode semantics

- `set_steering_mode` / `set_follow_up_mode`
   - `"one-at-a-time"`: dequeue one delivery group per queue drain, keeping hidden companions with their user message
   - `"all"`: dequeue the entire queue at once
- `set_interrupt_mode`
   - `"immediate"`: queued steering raises a cooperative signal for foreground tools, allowing auto-backgroundable work to step aside; it does not hard-kill or skip non-interruptible tools
   - `"wait"`: omit that cooperative steering signal and let side-effecting work finish before injecting steering at the tool-batch boundary
   - In both modes, interruptible waits are cancelled or skipped when steering arrives. This setting is not equivalent to `abort`.

## Extension UI Sub-Protocol

Extensions in RPC mode use request/response UI frames. `--no-ui` disables the extension runner's UI in both RPC modes: extensions see `ctx.hasUI === false`, dialogs resolve to their defaults without emitting frames, and presentation updates (`notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`) are dropped.

`--mode rpc-ui` independently enables the tool UI context, including with `--no-ui`:

- The `ask` tool sends one `form` request carrying the complete HTML form, without an enable command. Hosts must render the form and reply with submitted `data` or cancellation; the tool no longer walks fields through `select`, `input` or `editor` over RPC. Extension `ui.formDialog` calls send the same `form` request in both RPC modes.
- Other callers using the tool UI context retain its supported dialog methods (`select`, `confirm`, `input`, `editor`, and cancellation) and presentation methods (`notify`, `setStatus`, string-array `setWidget`, `set_editor_text`, and opt-in `setTitle`). `--no-ui` is not a transport-level filter on these methods.
- Tool approval prompts use the extension runner, not the tool UI context. Under `--no-ui`, tools requiring approval fail closed with a no-interactive-UI error rather than sending an approval dialog, just as with `--mode rpc --no-ui`.
- MCP authentication challenges do not gain an RPC UI handler in either mode; the interactive-mode MCP auth handler is not installed.
- A host-issued `login` is independent of both UI settings: it can emit `open_url`, progress `notify`, and non-secret `input` requests after the authorization URL. Provider login prompts marked `secret: true` and prompts before an authorization URL remain unsupported.

Use `--mode rpc --no-ui` for a host without a tool UI surface; use `--mode rpc-ui --no-ui` to answer tool dialogs while keeping extensions headless. Plain `--mode rpc-ui` enables both extension and tool UI.

### Outbound request

`RpcExtensionUIRequest` (`type: "extension_ui_request"`) methods:

- `select`, `confirm`, `input`, `editor`, `ask`, `form`, `cancel`
   - `select` keeps labels in `options: string[]` and, when any option has a
     description, emits a positionally aligned
     `optionDetails: Array<{ description?: string }>` array. Hosts that do not
     render descriptions can continue using `options` alone.
     When the caller supplies them, it also carries `initialIndex?: number`
     (option to focus first), `selectionMarker?: "radio" | "checkbox"`,
     `checkedIndices?: number[]` (options currently checked in a checkbox
     list) and `markableCount?: number` (leading options that get a marker;
     trailing ones are actions; absent means every option when
     `selectionMarker` is set). `checkedIndices` is the authoritative checked state.
     `approval?: boolean` is `true` on tool-approval selects (and when an
     extension passes `approval: true`), so hosts can render the prompt as a
     permission request; it is omitted otherwise and never sent as `false`.
     A tool-approval select also carries `toolCallId?: string`, the id of the
     gated call, so hosts can show the prompt on that call. A call dispatched
     from inside another call (an eval cell or a `bash` tool command) adds
     `parentToolCallId?: string`, the id of that enclosing call; its
     `toolCallId` is the inner call's id, which has no `tool_execution_start`
     of its own, so hosts show the prompt on the `parentToolCallId` call. A
     direct call's `toolCallId` is the one on its `tool_execution_start`.
     A plan approval (sent when the agent calls `propose` in plan mode) is an
     approval select whose title previews the plan's first lines and whose
     options are `Approve and execute` and `Refine plan`. It also carries
     `planFilePath`, the plan file's absolute path, so hosts can open the
     whole plan. Only the approve option approves; the agent then receives
     the plan file as it is at that moment, including edits the host made
     while the approval was open. Any other
     answer, a dismissal, or a cancellation keeps plan mode on, and the agent
     ends its turn and waits for the user's next message before revising the
     plan.
   - `input` carries `title: string` and optional `placeholder?: string`,
     `timeout?: number`, and `secret?: boolean`. `secret` is an unnegotiated
     host hint from `ExtensionUIDialogOptions.secret`; hosts that support
     masked input should hide typed characters when `secret: true`.
   - `ask` is emitted only after `set_ask_dialog` enables it. It carries every
     question of one extension `ui.askDialog` call (the `ask` tool instead sends a `form` request):
     `questions: Array<{ id: string, question: string, header?: string, options: Array<{ label: string, description?: string, preview?: string }>, multi?: boolean, recommended?: number }>`
     plus `timeout?: number`. `options` never include an "Other" entry; hosts
     always offer free text.
   - `form` requires no opt-in. It carries the HTML `<form>` of one `ui.formDialog` call as `html: string`, plus `timeout?: number`. Hosts render the form whole; radio and checkbox groups of two or more options offer a free-text "Other" answer, unless the group already has an option labelled `Other`. Hosts must answer every `form` request with submitted `data` or `{ cancelled: true }`; a host without a form renderer must cancel. An unanswered `form` can block the `ask` call indefinitely, because plan mode disables the ask timeout.
- `notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`
- `open_url` (emitted by RPC login flows): includes `url`, optional `launchUrl`, and optional `instructions`. When present, `launchUrl` is a short loopback redirect and is the recommended copy target so terminal truncation cannot corrupt OAuth query parameters.

Runtime note:

- Automatic session title generation is disabled in RPC mode, and `setTitle` UI
  requests are also suppressed by default because most hosts do not have a
  meaningful terminal-title surface. Set `PI_RPC_EMIT_TITLE=1` to opt back in to
  the UI event only.

Example:

```json
{
	"type": "extension_ui_request",
	"id": "123",
	"method": "confirm",
	"title": "Confirm",
	"message": "Continue?",
	"timeout": 30000
}
```

### Inbound response

`RpcExtensionUIResponse` (`type: "extension_ui_response"`):

- `{ type: "extension_ui_response", id: string, value: string }`
- `{ type: "extension_ui_response", id: string, confirmed: boolean }`
- `{ type: "extension_ui_response", id: string, cancelled: true, timedOut?: boolean }`
- `{ type: "extension_ui_response", id: string, answers: Array<{ id: string, selectedOptions: string[], customInput?: string }> }` (answers an `ask` request)
- `{ type: "extension_ui_response", id: string, data: Record<string, string | number | string[]> }` (answers a `form` request)

`select` and `input` resolve to `undefined`, and `confirm` to `false`, on
cancellation, timeout, or signal abort. Signal abort emits a `cancel` request
with `targetId`. `editor` supports cancellation and signal abort but has no wire timeout.
Presentation methods and `open_url` are fire-and-forget and require no response.

If a dialog has a timeout, RPC mode resolves to a default value when timeout/abort fires, and emits
`{ method: "cancel", targetId }` so the host closes the dialog; a later answer to it is ignored. For `ask`, a timeout
(omp's timer or a host `cancelled: true, timedOut: true` reply) answers every question with its recommended
option, else its first.

`answers` must list one entry per question in request order, with each `id` equal to that question's `id`.
`selectedOptions` holds exact option labels without duplicates; a multi-select may be empty. A single-select
(`multi` absent or false) takes at most one option and not both an option and `customInput`. `customInput`
is trimmed and ignored when empty. Any other shape fails the `ask` tool call instead of guessing.

`data` holds the submitted values by control `name`, as an HTML form submits them. A radio group, a single
`<select>` or a lone checkbox gives one option `value` (omitted when nothing is chosen); a checkbox group or a
multi-select of two or more options gives an array of option values without duplicates (empty when omitted), while one with a single
option gives that one value like a lone checkbox; a text field gives its text, or a number for a
`number`/`range` input (an absent text field counts as empty). A radio or checkbox group of two or more options,
unless it already has an option labelled `Other`, takes one extra string that is not an option value as its "Other"
answer. Hidden inputs keep the form's own values.
Unknown names, disabled options, wrong types, and answers that break `required`, `min`/`max`,
`minlength`/`maxlength`, `email`/`url` or `pattern` fail the `ask` tool call instead of guessing. A `form` timeout
(omp's timer or a host `cancelled: true, timedOut: true` reply) submits the form's defaults. A form whose frame
exceeds the transport limit (1 MiB under protocol v1, 64 MiB after `negotiate_protocol` to v2) fails the `ask` tool
call without being sent, instead of reaching the host truncated.

A valid choice answer, including a permitted "Other" answer, takes precedence over a same-name hidden value. An otherwise invalid choice value that exactly matches that hidden value counts as no selection; it does not satisfy a required field. Inside a checkbox group's or multi-select's array, one entry equal to the hidden value is dropped as the hidden input's echo (as browser form data sends it) when no option carries that value, or when keeping it would make the array invalid.

Fields sharing a `name` share its one entry. Each field whose shape fits the entry takes it; a same-name field that cannot carry it (a radio group beside a checkbox group, a group without "Other" beside a text input) counts as unanswered and must still pass its own constraints. An entry no field of its name can carry fails the call.

An invalid `data` reply fails the whole `ask` call, with no round for correcting a field, so hosts must enforce the form's constraints before sending: `required` (a whitespace-only text answer counts as empty), `min`/`max`, `minlength`/`maxlength`, `email`, `url`, and `pattern` (anchored to the whole value; an invalid pattern is ignored).

```json
{
	"type": "extension_ui_request",
	"id": "ui_9",
	"method": "ask",
	"questions": [
		{
			"id": "db",
			"question": "Which database?",
			"options": [{ "label": "Postgres" }, { "label": "SQLite" }],
			"recommended": 1
		},
		{
			"id": "features",
			"question": "Which features?",
			"options": [{ "label": "Auth" }, { "label": "Billing" }, { "label": "Search" }],
			"multi": true
		}
	]
}
```

```json
{
	"type": "extension_ui_response",
	"id": "ui_9",
	"answers": [
		{ "id": "db", "selectedOptions": [], "customInput": "DuckDB" },
		{ "id": "features", "selectedOptions": ["Auth", "Search"] }
	]
}
```

Terminal-only UI features are unsupported: component factories, custom
headers/footers/editors, raw terminal input, autocomplete composition, theme
switching, and tool expansion. `getEditorText()` returns `""`;
`pasteToEditor()` falls back to `set_editor_text`.

## Host Tool Sub-Protocol

RPC hosts can expose custom tools to the agent by sending `set_host_tools`, then
serving execution requests over the same transport.

### Outbound request

When the agent wants the host to execute one of those tools, RPC mode emits:

```json
{
	"type": "host_tool_call",
	"id": "host_1",
	"toolCallId": "toolu_123",
	"toolName": "echo_host",
	"arguments": { "message": "hello" }
}
```

If the tool execution is later aborted, RPC mode emits:

```json
{
	"type": "host_tool_cancel",
	"id": "host_cancel_1",
	"targetId": "host_1"
}
```

### Inbound updates and completion

Hosts can optionally stream progress:

```json
{
	"type": "host_tool_update",
	"id": "host_1",
	"partialResult": {
		"content": [{ "type": "text", "text": "working" }]
	}
}
```

Completion uses:

```json
{
	"type": "host_tool_result",
	"id": "host_1",
	"result": {
		"content": [{ "type": "text", "text": "done" }]
	}
}
```

Set top-level `isError: true` on `host_tool_result` to reject the pending host tool call and surface the returned text content as a tool error.

## Live Voice Sub-Protocol

RPC hosts can run a GPT live voice session (the realtime surface behind the
terminal's `/live`) bound to the RPC session. The realtime model talks to the
user through the machine's microphone and speakers and delegates work into the
RPC session as ordinary turns, so delegated work runs with the session's model
and any host tools registered through `set_host_tools`. At most one live
session runs per RPC server.

### Commands

- `{ id?, type: "live_start", voice?: string, instructions?: string }` → `data: { voice: string }`
- `{ id?, type: "live_connect", sdpOffer: string, voice?: string, instructions?: string }` → `data: { voice: string, sdpAnswer: string }`
- `{ id?, type: "live_stop" }`
- `{ id?, type: "live_mute", muted?: boolean }` → `data: { muted: boolean }`

`live_start` responds once the session is connected and recording, so it is
dispatched concurrently like `bash`; `live_stop` sent meanwhile cancels the
connection and the pending `live_start` then fails. `voice` defaults to the
`live.voice` setting and the response reports it; with neither, the response
has no `voice` and the call uses the voice selected in the ChatGPT account. An
unknown Codex voice fails the start and lists the account picker’s voices. `instructions`
replaces the bundled live prompt; it is rendered as a template with
`{{username}}` and `{{firstName}}` of the local OS account. Starting while a
session is connecting, active, or closing, or while dictation is active, fails.

`live_connect` starts the same session with the audio on the client's own
WebRTC peer instead of the host's microphone and speakers. `sdpOffer` is that
peer's offer: one sendrecv Opus audio track plus an `oai-events` data channel.
Apply the returned `sdpAnswer` to the peer right away; the response comes once
the call is signaled and its control socket is open. A missing or empty
`sdpOffer` fails without starting anything. The peer handles echo cancellation
and mute: `live_mute` only moves the phase to `muted`, so silence the peer's
microphone track while that phase lasts. The server sends no `live_levels` and
no `speaking` phase for these sessions. `voice`, `instructions`, `live_stop` and
the frames work as for `live_start`. The server cannot see the client's peer, so
send `live_stop` when that peer disconnects (`connectionstatechange` to `failed`
or `closed`); otherwise the session stays open. `live.idleStopMinutes` does not end
these sessions, because the server cannot hear the peer's playback.

`live_stop` responds after the session has stopped and succeeds when none is
active. `live_mute` sets the microphone mute, or toggles it when `muted` is
omitted, and fails when no session is active.

```json
{ "id": "l1", "type": "live_start", "instructions": "You are Carly. Greet {{firstName}}." }
{ "id": "l1", "type": "response", "command": "live_start", "success": true, "data": { "voice": "sol" } }
```

### Frames

Live frames are not session events: `set_event_filter` never drops them.

- `{ type: "live_phase", phase }` on every phase change; `phase` is one of `connecting`, `listening`, `working`, `speaking`, `muted`, `error`.
- `{ type: "live_levels", input: number, output: number }` — microphone and speaker RMS in `[0, 1]`, at most one frame per 100 ms. Intermediate values are dropped; the latest values are always delivered. Not sent for `live_connect` sessions.
- `{ type: "live_transcript", role: "user" | "assistant", turn: number, text: string, final: boolean }` — the accumulated text of one turn; later frames for the same `role` and `turn` replace earlier ones until `final: true`.
- `{ type: "live_end", error?: string }` — exactly once per session when it ends, carrying the failure when it ended on one (including a failed `live_start` or `live_connect`).

Closing stdin, or `pi.shutdown()`, stops an active live session before the
process exits.

### Custom live endpoint

Live sessions run on the service `live.provider` picks: Codex with the session's
ChatGPT (Codex) sign-in, or Stencil Cloud with the Stencil account, billed to the
omp pass (`auto`, the default, uses Codex when signed in to OpenAI Codex, else
Stencil Cloud). `live.model` picks the voice model on Stencil Cloud; with
`xai/grok-voice-3.0` only `/live` and `live_start` on this machine's own
microphone work, since that model has no WebRTC for a peer or a remote viewer
to connect with. Set `live.endpoint` to a server's base URL (for example
`http://127.0.0.1:8080/v1`) to run every live session (`/live`, `live_start`,
`live_connect`, extension `startLive`) on that server instead; no Codex or Stencil
sign-in is needed, and offline mode (`models.offline`) allows it. Empty uses
`live.provider`. The server speaks the public
OpenAI Realtime WebRTC API relative to the base:

1. `POST {base}/realtime/calls` with the SDP offer as the body
   (`Content-Type: application/sdp`); the response body is the SDP answer and
   its `Location` header names the call, whose last path segment is the call ID
   (`/v1/realtime/calls/rtc_123` → `rtc_123`). Only 307/308 redirects to the same
   origin are followed.
2. A WebSocket at `{base}/realtime?call_id=<id>` (`http` → `ws`, `https` → `wss`;
   a trailing slash and any query on the base are kept). omp's first message there is
   `{ "type": "session.update", "session": { "type": "realtime", "instructions", "audio": { "output": { "voice" } }, "delegation": { "type": "client" } } }`;
   the server picks the model. The session then runs the same events as on Codex:
   `session.started`/`session.updated`, `input_transcript.added`,
   `output_transcript.added`, `turn.done`, `delegation.created` and `error` from the
   server, `delegation.context.append`, `session.context.append` and `session.close`
   from omp.

`live.apiKey`, when set, is sent as `Authorization: Bearer <key>` on both
requests and only to this endpoint; Codex credentials and attestation are never
sent there. Like provider API keys in `models.yml`, it is a literal, the name of
an environment variable, or `!command` whose output is the key. `live.voice` is
passed through unchanged, so set it to a voice the server accepts.

## Dictation Sub-Protocol

Draft-only dictation captures from the machine's microphone using the session's
configured `modelRoles.dictation` speech-to-text engine and `stt.language`.
It requires `stt.enabled: true`; when disabled, start fails before opening the
microphone or initializing a speech model. It does not submit a prompt,
interpret speech submit triggers, or play audio.
Live voice and dictation are mutually exclusive, including while either starts
or stops.

- `{ id?, type: "dictation_start", captureId: string }` starts a capture and responds when recording. `captureId` must be a non-blank string of at most 128 UTF-16 code units; the host must choose a unique ID for each capture.
- `{ id?, type: "dictation_stop" }` stops the microphone and flushes transcription, then responds with `data: { text: string }`. With no capture it succeeds with empty text. A failure returns an error response.

Bundled clients allow 600 seconds for both dictation commands: start may need to download and load a cold speech model, and stop may need to finish a slow local or cloud transcription flush. The TypeScript `RpcClient.dictationStart(captureId, timeoutMs)` and `RpcClient.dictationStop(timeoutMs)` accept caller-selected deadlines in milliseconds. A client timeout only stops waiting; it does not cancel the server operation. Send `dictation_stop` (or call `dictationStop()`) to cancel a pending start or stop an active capture, and keep the `dictation_end` subscription active to receive a flush result that arrives after a request deadline.

Stop can be sent while start is pending: it cancels the start, waits for the
microphone to close, and causes the pending start to fail. The terminal frame
may arrive before either response, so subscribe before starting and correlate
by `captureId` rather than response order.

These unsolicited frames bypass `set_event_filter`:

- `{ type: "dictation_state", captureId, state: "starting" | "recording" | "transcribing" }`
- `{ type: "dictation_transcript", captureId, text }` — full accumulated preview; replace the prior preview for this capture rather than appending it.
- `{ type: "dictation_levels", captureId, level: number }` — microphone RMS in `[0, 1]` while the capture is `recording`, at most one frame per 100 ms. Intermediate values are dropped. A value still pending when recording ends is dropped, so no level follows `transcribing` or `dictation_end`.
- `{ type: "dictation_end", captureId, text, error? }` — exactly one terminal frame for a started capture, with its accumulated result and an optional error. The stop result and terminal frame describe the same text; insert it only once into the draft that initiated the capture.

Session changes stop and flush dictation before changing sessions, including
extension-initiated transitions. A transcription failure is reported in the
terminal frame but does not veto the session change once capture has been
released. On stdin EOF, RPC output failure, or process shutdown, active capture
is disposed and the microphone is closed without waiting for transcription.

## Host URI Sub-Protocol

RPC hosts can also own custom URL schemes (virtual files). After
`set_host_uri_schemes`, every read of `<scheme>://…` and write of
`<scheme>://…` (when registered as `writable`) is bounced back to the host
over the same transport.

### Outbound request

When a session tool resolves a host-owned URL, RPC mode emits:

```json
{
	"type": "host_uri_request",
	"id": "uri_1",
	"operation": "read",
	"url": "db://users/42"
}
```

Writes look the same with `"operation": "write"` and an additional
`"content": "..."` field carrying the full replacement text.

If the request is later aborted (caller cancels, session ends), RPC mode
emits:

```json
{
	"type": "host_uri_cancel",
	"id": "uri_cancel_1",
	"targetId": "uri_1"
}
```

### Inbound result

For successful reads:

```json
{
	"type": "host_uri_result",
	"id": "uri_1",
	"content": "id=42\nname=Alice\n",
	"contentType": "text/plain",
	"notes": ["fresh from cache"],
	"immutable": false
}
```

For successful writes, omit content:

```json
{ "type": "host_uri_result", "id": "uri_1" }
```

To reject the request, set `isError: true` and either populate `error` with
a message or fall back to `content` for textual error surfacing:

```json
{
	"type": "host_uri_result",
	"id": "uri_1",
	"isError": true,
	"error": "row 42 not found"
}
```

### Constraints

- The agent's `edit` tool does not target host URIs. Hosts that want to
  mutate virtual files expose `write` and let the model use the `write` tool
  with replacement content.
- Schemes are global to the process; `set_host_uri_schemes` replaces the
  previous set, unregistering anything not in the new list.
- Schemes are normalized to lowercase before registration.
- Send `content` for successful reads; the current bridge treats an omitted
  value as an empty string. `contentType` defaults to `text/plain` and its
  declared values are `"text/plain"`, `"text/markdown"`, or `"application/json"`.
  A result-level `immutable` overrides the registered scheme's value for that read.

## Error Model and Recoverability

### Command-level failures

Failures are `success: false` with string `error`.

```json
{
	"id": "req_2",
	"type": "response",
	"command": "set_model",
	"success": false,
	"error": "Model not found: provider/model"
}
```

### Recoverability expectations

- Most command failures are recoverable; process remains alive.
- Malformed JSONL / parse-loop exceptions emit a `parse` error response and continue reading subsequent lines.
- Empty `set_session_name` is rejected (`Session name cannot be empty`).
- Extension UI responses and valid host-tool/host-URI updates/results with unknown `id` are ignored. These side-channel frames do not receive command response frames.
- Normal termination occurs on stdin close or extension-triggered shutdown. Output/spool failures and unrecovered session-persistence failures are fatal.
- A startup resume whose saved model cannot be restored is fatal before `ready`; its `notice` frame has `source: "session-model-restore"` (see [Startup](#startup)).
- Session-persistence errors emit an unfiltered `{ type: "notice", level: "error", message, source: "session-persistence" }` frame and a stderr mirror. A recovered failure can still shut down normally; a failure still latched during disposal exits with code `1` after draining stdout.

## Compact Command Flows

### 1) Prompt and stream

stdin:

```json
{ "id": "req_1", "type": "prompt", "message": "Summarize this repo" }
```

stdout sequence (simplified; message contents omitted):

```json
{ "id": "req_1", "type": "response", "command": "prompt", "success": true }
{ "type": "agent_start" }
{ "type": "message_update", "messageId": "msg-2", "assistantMessageEvent": { "type": "text_delta", "delta": "..." }, "message": { "role": "assistant", "content": [] } }
{ "type": "agent_end", "messages": [], "isTerminal": true, "yielded": true }
{ "type": "prompt_result", "id": "req_1", "agentInvoked": true, "status": "completed", "sessionSettled": true }
{ "type": "session_settled" }
```

### 2) Prompt during streaming with explicit queue policy

stdin:

```json
{
	"id": "req_2",
	"type": "prompt",
	"message": "Also include risks",
	"streamingBehavior": "followUp"
}
```

### 3) Inspect and tune queue behavior

stdin:

```json
{ "id": "q1", "type": "get_state" }
{ "id": "q2", "type": "set_steering_mode", "mode": "all" }
{ "id": "q3", "type": "set_interrupt_mode", "mode": "wait" }
```

### 4) Extension UI round trip

stdout:

```json
{
	"type": "extension_ui_request",
	"id": "ui_7",
	"method": "input",
	"title": "Branch name",
	"placeholder": "feature/...",
	"secret": false
}
```

stdin:

```json
{ "type": "extension_ui_response", "id": "ui_7", "value": "feature/rpc-host" }
```

## Client libraries

### Wire schema and generated clients

`packages/coding-agent/src/modes/rpc/wire` describes every command (parameters,
success `data`, nullability, timeouts), every unsolicited frame, and every shared
type as omptype schemas. `bun run gen:rpc` emits:

- `rpc-wire.schema.json`: a JSON Schema 2020-12 bundle plus an `x-rpc` section:
  the command table, the stdout frame union (`serverFrame`: responses, host
  requests, notifications), the notification and session-event unions, and the
  host-to-server frame union (`inbound`). It is the language-neutral input for
  client generators, with these decoder rules:
   - objects marked `"x-open": true` are open records (messages, content, usage,
     assistant streaming events): decoders check the `role`/`type` discriminator
     and keep every key, so persisted messages missing newer fields still decode;
   - a property `default` is the value decoders substitute when an older server
     omits the field;
   - string enums are closed: an unknown value fails the frame, which clients then
     surface as an unknown notification instead of stopping;
   - `x-unknown-fallback` on a property (a subagent's forwarded event) degrades a
     value that fails to decode to an unknown notification without failing its
     frame, and `x-scalar-or-array` marks an array older servers sent as a bare
     scalar.
- `rpc-wire.generated.ts`: the wire types in TypeScript.
- `sdk/python/omp-rpc/src/omp_rpc/_wire.py`: Python types, decoders, command methods,
  and frame listeners for the `omp-rpc` package.
- `sdk/rust/omp-rpc/src/wire.rs`: Rust serde types, frame decoders, and a `Command`
  trait implemented by one params struct per command (crate `omp-rpc`).
- `sdk/go/omp-rpc/wire.go`: Go types, frame decoders, and one `Commands` method per
  command (module `github.com/can1357/oh-my-pi/sdk/go/omp-rpc`).

The Rust and Go packages ship hand-written process transports on top of the
generated types: they negotiate v2 and reassemble chunks, page message history,
wait for a prompt's `prompt_result` (`prompt_and_wait` / `PromptAndWait`), and serve
host-owned tools and URI schemes. Their READMEs cover the APIs.

`packages/coding-agent/test/rpc-wire` fails when a committed output is stale, and
type-checks the generated TypeScript against `rpc-types.ts` and the internal types
behind it: a new command, command parameter, event, event field, or enum value on
the server breaks `bun check` until the schema covers it.

### TypeScript helper

`packages/coding-agent/src/modes/rpc/rpc-client.ts` is a convenience wrapper, not the protocol definition.

Current helper characteristics:

- Spawns `bun <cliPath> --mode rpc` by default (`cliPath` defaults to `dist/cli.js`). A `command` argv prefix receives generated agent arguments; a command builder returns complete argv. A custom `spawn` transport takes precedence.
- Correlates responses by generated `req_<n>` ids, negotiates v2, reassembles chunks, and pages message history
- Dispatches recognized core `AgentEvent` types through `onEvent()` and recognized session events through `onSessionEvent()`; the raw server stream can include additional event types
- Exposes `onPromptResult()`, `onSessionSettled()`, command-availability and subagent listeners, plus extension UI requests
- Supports host-owned custom tools via `setCustomTools()` and automatic handling of `host_tool_call` / `host_tool_cancel`
- Drives live voice sessions with `liveStart()`, `liveStop()`, `liveMute()`, and delivers live frames through `onLive()`
- Drives draft-only speech input with `dictationStart(captureId)`, `dictationStop()`, and `onDictation()`
- Shows and edits the sandbox with `getSandbox()`, `setSandboxSetting()`, `resetSandboxSetting()`, `editSandboxList()`, `grantSandboxHost()`, `revokeSandboxHost()`, `grantSandboxPath()`, `revokeSandboxPath()`, `revokeSandboxExec()`, `trustSandboxCreated()`, `removeSandboxCreated()`, `setSandboxHostPrompts()`, `respondSandboxHost()`, `setSandboxAccessPrompts()` and `respondSandboxAccess()`, and delivers `sandbox_update`, `sandbox_host_request`, `sandbox_host_request_cancelled`, `sandbox_access_request` and `sandbox_access_request_cancelled` through `onSandbox()`
- `promptAndWait()` waits for that prompt's result (or synchronous local completion); `waitForSettled()` also waits for session quiescence. `waitForIdle()` and `collectEvents()` stop at the next `agent_end`, including a non-terminal one, and are not settle barriers.
- Wraps common protocol commands including OAuth `getLoginProviders()` / `login(...)` and `getLogoutAccounts(...)` / `logout(...)`; use raw protocol frames for unwrapped surfaces such as host-URI registration or delta-only message updates.

### Python package

The bundled [`omp-rpc`](../sdk/python/omp-rpc/pyproject.toml) distribution provides the process-backed Python client. Its import package is `omp_rpc`; the package API, typed commands and events, host-tool/host-URI helpers, and orchestration examples are maintained in the [`omp-rpc` README](../sdk/python/omp-rpc/README.md).

```python
from omp_rpc import RpcClient

with RpcClient(provider="anthropic", model="claude-sonnet-4-5") as client:
    state = client.get_state()
    turn = client.prompt_and_wait("Reply with just the word hello")
    print(turn.require_assistant_text())
```

By default, `RpcClient` starts `omp --mode rpc`; pass `command=[...]` to own the exact child command. It handles request correlation, typed notifications, v2 negotiation and chunk reassembly, message pagination, extension UI (including the opt-in `ask` dialog), and host-owned tools and URI schemes. Its command methods and `on_<frame type>` listeners are generated from the wire schema, so it wraps every command above; the `messageUpdates: "delta"` projection stays raw-protocol only. The Python package owns that client API and process lifecycle; this document and `rpc-types.ts` remain the canonical wire contract. Use raw protocol frames when a client library does not wrap the surface you need.
