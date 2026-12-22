# Non-compaction auto-retry policy

This document describes the standard API-error retry path coordinated by `AgentSession` and implemented by `TurnRecovery`.

It explicitly excludes context-overflow recovery via auto-compaction. Overflow is handled by compaction logic and is documented separately in [`compaction.md`](./compaction.md).

## Implementation files

- [`../packages/coding-agent/src/session/agent-session.ts`](../packages/coding-agent/src/session/agent-session.ts)
- [`../packages/coding-agent/src/session/turn-recovery.ts`](../packages/coding-agent/src/session/turn-recovery.ts) — retry classification, backoff, credential rotation, and model fallback
- [`../packages/coding-agent/src/session/settings.ts`](../packages/coding-agent/src/session/settings.ts) — `retry.*` setting definitions
- [`../packages/coding-agent/src/modes/controllers/event-controller.ts`](../packages/coding-agent/src/modes/controllers/event-controller.ts)
- [`../packages/coding-agent/src/modes/controllers/input-controller.ts`](../packages/coding-agent/src/modes/controllers/input-controller.ts)
- [`../packages/coding-agent/src/modes/rpc/rpc-mode.ts`](../packages/coding-agent/src/modes/rpc/rpc-mode.ts)
- [`../packages/coding-agent/src/modes/rpc/rpc-client.ts`](../packages/coding-agent/src/modes/rpc/rpc-client.ts)
- [`../packages/coding-agent/src/modes/rpc/rpc-types.ts`](../packages/coding-agent/src/modes/rpc/rpc-types.ts)

## Scope boundary vs compaction

Retry and compaction are checked from the same `agent_end` path, but they are intentionally separated:

1. `agent_end` inspects the last assistant message.
2. Terminal-stop recovery, request-body timeout recovery, Fireworks Fast fallback, and `TurnRecovery.isRetryableError(...)` run before the ordinary bottom-of-turn compaction check. Active goal-mode maintenance may check compaction earlier.
3. If retry is initiated, compaction checks are skipped for that turn.
4. Context-overflow errors are excluded from retry classification by `AIError.isContextOverflow(...)`.
5. Overflow therefore reaches `SessionMaintenance.checkCompaction(...)` instead of the standard retry.

So: overload/rate/server/network-style failures use this retry policy; context-window overflow uses compaction recovery.

### Responses request-body-read timeout exception

An exact OpenAI Responses HTTP 408 whose error text says `Timed out reading request body` is special only when the provider recorded that the **actual submitted request** was a full replay, not a `previous_response_id` delta. The transport surfaces that full-replay case after the first response. Delta and unknown/legacy request shapes retain ordinary transport retry behavior: mutating history after a delta can force a larger full replay, so automatic local elision must not infer safety from the diagnostic alone. Before any full-replay recovery, the session preserves the normal replay-safety veto and retry budget, requires enabled compaction with `shake` in `compaction.methodOrder`, then performs one conservative, artifact-backed local `shake elide`. The one-shot marker is scoped to the logical prompt sequence and is cleared by any turn that produced output, so a long prompt that keeps making progress can recover a later timeout over its newly grown history while back-to-back timeouts still get exactly one changed request; prompt generation remains the cancellation/session-transition fence. A retry occurs only when that operation rewrote eligible history; disabled, no-progress, artifact-save failure, cancellation, an exhausted retry budget, or a second matching error terminates the turn without an unchanged replay.

Automatic request-body-timeout recovery elides only eligible tool-result text. It never rewrites assistant/user text, fenced/XML blocks, reasoning, images, or native Responses replay payloads; a session with no eligible tool result terminates rather than submitting another unchanged request.

This is not context-overflow or payload-rejection handling and does not establish a provider byte limit or gateway cause. It never walks configured compaction methods, so it does not select remote compaction, handoff, or snapcompact; ordinary 408/429/5xx retries remain unchanged.

## Retry classification

`TurnRecovery.isRetryableError(...)` requires all of the following:

- assistant `stopReason === "error"`
- message is **not** context overflow
- not a terminal admission refusal (`stopReason === "error"` and `errorDispatchRefused === true`, as checked by `TurnRecovery.isTerminalRefusal`), the specially handled full-replay Responses body-read timeout, or an Anthropic HTTP 400 rejecting mutation of latest-assistant thinking
- one of:
   - the stop is a classifier refusal (`stopDetails.type` is `"refusal"` or `"sensitive"`)
   - the error is an account-scoped policy denial eligible for credential rotation
   - the normalized `AIError` classification is retryable (including stale Responses replay, transient transport/provider failures, and usage limits)

Retry classification runs through `AIError.classifyMessage(...)`, using the persisted `errorId`/status when present and augmenting it from provider-aware message classification. It is not solely a regex policy, although legacy/string-only provider failures still use text classification.

Retry additionally requires no replay-unsafe output: committed non-whitespace visible text, images, tool calls, and Anthropic server-tool blocks normally prevent replay. Thinking-only and whitespace-only partials are safe to discard and retry. Classifier refusals use the same veto.

There is one proven-unexecuted-tool exception for classifier refusals, malformed-function responses, and retryable failures: every emitted call must have a later synthetic result with `details.executed === false`, with no images, server tools, or committed text. Any real result or missing proof retains the veto. Recovery preserves these assistant/result pairs so continuation can reissue the unexecuted calls.

Current retryable categories include:

- transient transport/envelope failures, including Anthropic stream-envelope failures before `message_start`
- overloaded/provider-returned-error wording
- rate limit / usage limit / too many requests
- HTTP-like server classes: 429, 500, 502, 503, 504
- service unavailable / server/internal error
- provider-suggested retry wording, including OpenAI `retry your request` failures
- network/connection/socket failures, refused/closed connections, upstream connect/reset-before-headers, socket hang up, timeout/timed out, fetch failed, terminated, retry delay wording, and unexpected socket close messages
- premature upstream WebSocket closure before `response.completed`, including gateway `stream_incomplete` failures delivered inside an HTTP 200 SSE response; terminal HTTP client errors and replay-unsafe output still prevent retry

The normalized classifier recognizes the transient categories above from structured flags/status and provider-aware text patterns. Classifier refusals remain a separate typed `stopDetails` decision.

Beyond `isRetryableError(...)`, empty generic aborts may enter the same retry engine when no user, dispose, or streaming-edit-guard abort is in progress. An interrupted turn whose tool calls already have matching results can also be continued safely: the failed assistant/tool-result sequence is preserved so completed side effects are not replayed. Resolved stream stalls and HTTP/2 stream resets (`NGHTTP2_INTERNAL_ERROR`, `NGHTTP2_REFUSED_STREAM`, `HTTP2StreamReset`) use the same preserve-and-continue path. Cursor idle-stall recovery continues after every emitted tool call has a result; the Connect stream is already closed by the idle abort. An HTTP/2 RST is the same: the stream is already dead. A text-only turn (no tool calls) that fails mid-stream after its reply text rendered cannot be replayed without duplicating that text, so it keeps the partial turn and continues with a developer reminder (`stream-stall-continue.md`) to resume where it stopped, up to 3 attempts per prompt while auto-retry is enabled (`TurnRecovery.handleCommittedTextStreamStall`).

Non-retryable hard errors may consult a configured fallback chain when switching models is the recovery; without a successful switch they do not back off and retry the same failing model. `retry.fallbackOn` narrows which errors consult a chain: `usage-limit` keeps every other error on the current model (retryable ones back off and retry until the budget runs out, hard errors surface), and `except-usage-limit` keeps usage limits off the chain. Fireworks Fast-to-base degradation is an intrinsic one-shot safety net and can run even when `retry.enabled` is false.

A terminal admission refusal never retries, consults the hard-error fallback chain, or degrades Fireworks Fast to its base model. This covers memory, cost-cap, usage-preflight, queued-preparation and send-time refusals, including a refused live-steering frame; error text does not determine refusal status. A cost-cap refusal also stops an advisor without fallback or model cooldown. A later explicit request is a new request.

Once the session accepts such a refusal, nothing automatic starts a model call, even while the refused run is still ending. The input the refusal held back stays held until an explicit request carries it. What input may do depends on the authority it got where it entered the session:

- **Explicit:** a person's, host's or RPC client's input with `origin: "outside"` through `prompt()`, `steer()`, `followUp()`, `joinActiveTurn()` or `promptCustomMessage()`; `resume()` and `retry()` are explicit too. The model request that sends the explicit input also carries eligible held input once. A textless `resume()` or `retry()` carries it in the first request its run sends. A steer that the provider takes into a response already streaming (live steering) carries nothing held. The next full model request in the same run carries the released input. If the run ends without that request, the input is held again for the next explicit request. A boundary steer or explicit aside carries held input in its own request.
- **Own:** outside input an extension relays through `sendCustomMessage()` or `sendUserMessage()` with `origin: "outside"`; what a command the user ran sends while its handler runs (a timer or promise the command left behind sends as the extension); a host turn (internal `PromptOptions.hostTurn`: the task executor's assignment and step prompts to its subagent, an `omp compress` round, a `/schedule` prompt whose timer fires); an IRC peer message; a background job's result or notice (a yield kind whose dispatcher sets `outside: true`). It starts work but sends only its own input: it carries nothing held and does not end the hold. If explicit input joins the run it started, the model request that sends that explicit input carries the held input.
- **Automatic:** everything else, whatever its attribution or delivery mode: unflagged input, `origin: "inside"`, synthetic or agent-initiated input, and extension requests. It is held for the next explicit request. MCP notices and late diagnostics (yield kinds without `outside`) stay held through the work own input starts.

Held input has two forms. Queued input stays unrecorded until the provider accepts the carrying request, which places it after that request's explicit input. Prompt or wake input already recorded stays in the displayed transcript but is excluded from provider history for main and side calls. When released, those records keep their original transcript positions and may precede the new explicit input. A released record counts as carried only if the accepted full provider request contains it.

Held input reaches the model, the transcript and the user-message count in the form the same input takes with no hold where it was sent: a synthetic prompt sent between runs stays a developer directive, a template is expanded, notices and attachments are kept. While held it shows in the queue display (`getQueuedMessages()`, `queue_update`) as the same input queued with no hold shows: a skill or custom message shows the chip it would show, and the caller's `onPromptQueued` fires. A slash command in held input runs when it arrives, as it would with no hold: an extension or subagent command makes no model call itself, and anything it sends passes its own hold check; the hold applies only to the text a command leaves to send, such as a custom command's returned prompt. Options that steer the held input's own request do not carry, because held input rides the explicit request: a forced tool choice, a solution space, a skipped compaction check, eager todo or task preludes.

The hold starts when the refusal is accepted: by the agent, in the running turn or in a queued-message dequeue or preparation before any run, or by the session, when a usage check, a memory publication or the cost cap refuses a request's setup before its run. The read-only `Agent.refusalGeneration` counts the refusals the agent accepted, and input it withholds records the count it was withheld under. The ended refused run's last assistant message carries `errorDispatchRefused` (`TurnRecovery.isTerminalRefusal`). An explicit request carries the input held by refusals accepted before its explicit input entered the session; input that a later refusal holds waits for the next explicit request, and that refusal's hold stands. Held input that is still being prepared when the request goes out does not delay it, and waits for a later explicit request.

Input counts as sent only once the provider accepts the request that carries it: `Agent.onInputSent` reports a request's input messages when the request is accepted, that is when its provider stream starts or, with no start, when the loop takes a provider reply that is no error or abort as its answer, before it records that reply, and live steering when the provider accepts it (`AgentSession` sets this callback on its agent). A late acceptance after that run's own refusal is ignored and spends no input authority. A request whose reply is re-sampled before its stream starts is not accepted and reports nothing itself; the re-sample sends its input again, and once the re-sample is accepted, its report includes that input. A request that a gate, a failure, an error or an abort ends, or an admission refuses, before it is accepted reports nothing and carries nothing. Uncarried input stays held where it waited: a next-turn message as a next-turn message, a background notice in the yield queue, an already-recorded prompt in the displayed transcript. A person's prompt sent while the refused run still unwinds carries the held input once, as one sent after the run ends does.

A direct prompt is recorded at run start, regardless of origin, unless earlier held-back derived context, queued input or returned asides delay its recording. An abort keeps the prompt and its prepared prelude displayed. A run refusal drops that prelude but leaves the prompt displayed and withheld from provider history.

Queued input refused or aborted before acceptance is requeued. Context prepared for that queued input is dropped and rebuilt on delivery, while context already held with it stays held. Pending tool-surface notices remain ordinary automatic input, not derived context.

Every scheduled continuation passes `AgentSession`'s post-prompt scheduler, which checks the hold before the task runs: TTSR interrupts and deferred notices, reminders, recovery retries and next turns the agent or an extension asked for do not run. Queue drains still deliver queued input that has authority; queued input without it is held, and the work own input starts leaves it queued. A custom message without authority that is sent to the idle session with `triggerTurn` (or as an idle aside) starts no turn: it waits as a next-turn message. `AgentSession.prompt()` and `promptCustomMessage()` input without authority waits as a held follow-up, with the prompt's `followUps` behind it in order. This covers goal continuations and an extension's plan-review picks and refinements.

The hold ends once an accepted explicit request leaves nothing held. Within the same live `AgentSession`, abort, a new session, branch or tree navigation, `/btw`, switching away and back, compaction and disposal do not end the hold. Held transcript records keep their hold by session entry ID across history rebuilds, and compaction keeps them unsummarized. Held background notices survive a new or switched session, and the next explicit request carries what is still held. Disposal discards in-memory history and queues, as described in the [SDK lifecycle guidance](./sdk.md#agentsession-lifecycle-and-disposal). A `/loop` iteration that ends refused pauses the loop, so its next iteration is dropped, not kept.

Already-recorded input belongs to its session's transcript. A new session or a completed switch parks those held records with the old session; a request in the new session cannot carry them. Switching back restores them, still withheld. An in-memory session with no file is not parked; a parked set is discarded once its session file is gone, and disposal clears all parked sets.

The hold is local to the session instance and does not persist across process restarts. Starting a new process with `--continue` creates a new session instance with no retained hold or withheld/released state. Saved withheld records reload as ordinary history and may enter automatic, own or side calls. Restarting is not explicit input authority.

A refused run takes the refused route even after a successful `yield`, so its turn is recorded and nothing is compacted for it. An admission refusal during compaction stops the operation without trying another model, V1 fallback or later provider path. Side requests (`compact()`, `navigateTree()` with a branch summary, `runEphemeralTurn()`, `generateTitle()`, `renameTitle()`) run after the refusal only with `origin: "outside"` or when a command the user ran makes them while its handler runs; every extension binding of them drops the origin. `/compact`, `/btw`, `/rename` and `/tan` that the person types still run. Only an explicit request (`/compact`, RPC compaction, an explicit prompt) can drop the refused message from the transcript. Dropping it does not end the hold, and a side request carries nothing held. Background work sends no request of its own: mid-run threshold compaction reads the run's `AgentTurnEndContext.canStart()` after the turn-end hook's awaits, speculative compaction is cancelled, cache warming stops, automatic session titles, title refreshes, subagent progress probes and the task label of a subagent that starts meanwhile are skipped (a skipped first title is tried again with the reply to the next request; an unlabeled subagent's row shows its assignment), and idle compaction, the idle recap, the advisor review and the TTSR judge wait.

The hold covers only what omp itself puts in a request: an installed extension that rewrites the provider payload in `before_provider_request` is outside it and can send anything, held input included.

Malformed-function failures that cannot replay their committed text preserve the turn and append a corrective developer reminder, capped at three continuations per prompt. These terminal-stop continuations are separate from the standard retry lifecycle.

Retry state is owned by `TurnRecovery`:

- retry attempt counter (`0` means idle)
- retry lifecycle promise and resolver
- retry backoff abort controller

Flow (`#handleRetryableError`):

1. Read the `retry` settings group and stop when retry is disabled (except the intrinsic one-shot Fireworks Fast-to-base fallback).
2. Increment the retry attempt and create the shared retry lifecycle promise on the first attempt.
3. Calculate whether the current model's retry budget is exhausted.
4. Classify the error, parse retry timing, and compute capped jittered backoff: `min(retry.baseDelayMs * 2^(attempt-1), 8000ms) * (75–100% jitter)`. Stale OpenAI Responses replay errors reset the provider session and use delay `0`.
5. For usage limits, apply a successful credential switch or banked Claude/Codex reset immediately when the corresponding reset policy permits it; otherwise wait for the earlier of the provider hint and the next temporarily blocked sibling credential.
6. A `reasoning_extraction` refusal gets a same-model retry if the request carried demoted reasoning (omit it) or stopped mid-stream with replay-safe output (resample). If the same model refuses that retry, the configured fallback chain gets the next attempt. If no fallback takes over, only a refusal that streamed reasoning alone qualifies for one further request at a lower supported effort, within `retry.maxRetries`. No user instructions or tool results are rewritten or sent to an auxiliary model. The effort change is for one inference, not the rest of the session; an unchanged minimum effort or a further refusal ends recovery.
7. When allowed, consult configured model fallback chains. `retry.fallbackOn` decides whether this error class may (`any`, `usage-limit`, `except-usage-limit`). A switch uses delay `0`; classifier refusals and account-policy denials otherwise only continue when a credential or model switch succeeds. Thinking-loop redirects stay on the same model; a temporarily blocked sibling credential within the wait cap is preferred over model fallback.
8. If the current model's retry budget is exhausted, stop unless a model switch or confirmed credential reset permits continuation. A fallback model receives a fresh retry budget; credential recovery keeps the cumulative count. Known thinking-only stream-close routes have a one-retry cap rather than the full configured budget.
9. If the final delay exceeds `retry.maxDelayMs` and no credential/model switch happened, emit final failure without sleeping, except an authoritative usage-reset wait explicitly allowed by `retry.waitForUsageReset`.
10. Record the recoverable error, emit `auto_retry_start`, and remove the failed assistant from active context unless preserving a resolved interrupted tool turn or proven-unexecuted tool-call/result pairs.
11. Sleep with abort support, then schedule `agent.continue()` through the post-prompt task scheduler for the same prompt generation.

### What resets retry counters

`#retryAttempt` resets to `0` in these cases:

- first successful non-error, non-aborted assistant message after retries started (emits `auto_retry_end { success: true }`)
- retry cancellation during backoff sleep
- max retries exceeded path
- max delay exceeded path
- classifier refusal or hard error with no fallback model applied
- a later error settles without retry or compaction continuation

The retry promise resolves and clears whenever the chain ends.

## Backoff and max-attempt semantics

Settings:

- `retry.enabled` (default `true`)
- `retry.maxRetries` (default `10`)
- `retry.baseDelayMs` (default `500`)
- `retry.maxDelayMs` (default `300000`, 5 minutes; `<= 0` disables the fail-fast cap)
- `retry.waitForUsageReset` (default `false`; allows provider-timed usage resets to exceed the delay cap)

Attempt numbering:

- attempt counter is incremented before max-check
- start events use current attempt (1-based)
- max-exceeded end event reports `attempt: this.#retryAttempt - 1` (last attempted retry count)

Backoff sequence with default settings, before jitter:

- attempt 1: 500 ms
- attempt 2: 1000 ms
- attempt 3: 2000 ms
- attempt 4: 4000 ms
- attempt 5+: 8000 ms

The actual local sleep is 75–100% of the nominal value, matching Anthropic-style retry jitter so concurrent sessions do not retry in lockstep.

Delay override inputs can come from parsed retry headers (`retry-after-ms`, `retry-after`, `x-ratelimit-reset-ms`, `x-ratelimit-reset`) or usage-limit backoff. Without provider timing, recognized concurrency/rate-limit reasons can impose their own wait windows. Credential/model fallback switches set delay to `0`; otherwise parsed hints can extend the capped local delay.

If the delay exceeds `retry.maxDelayMs` and no switch succeeds, retry normally fails immediately. `retry.waitForUsageReset: true` permits a longer usage-limit wait only when timing is authoritative (parsed provider reset timing or a complete usage-report future reset), not a guessed exhaustion backoff. Long waits remain abortable and are chunked to avoid timer overflow; they also hold unattended/subagent runs.

Usage-limit waits run to a wall-clock deadline, so time the machine spends asleep counts toward the reset; ordinary backoff stays monotonic.

## Abort mechanics

### Explicit retry abort

`abortRetry()`:

- aborts `#retryAbortController` (if present)
- resolves retry promise (`#resolveRetry()`) so awaiters are unblocked

If abort hits while sleeping, catch path emits:

- `auto_retry_end { success: false, finalError: "Retry cancelled" }`
- resets attempt/controller

### Global operation abort interaction

`abort()` calls `abortRetry()` before aborting the active agent stream. This guarantees retry backoff is cancelled when user issues a general abort.

### TUI interaction

On `auto_retry_start`, EventController (`#handleAutoRetryStart`):

- stops the working loader and clears the status container
- renders a `retryLoader` with text: `Retrying (attempt/maxAttempts) in Ns… (esc to cancel)`

`Esc` cancellation dispatches on live session state rather than a swapped handler: the input controller checks `viewSession.isRetrying` and calls `viewSession.abortRetry()` (alongside its compaction/handoff abort checks).

On `auto_retry_end` (`#handleAutoRetryEnd`), it stops and clears the `retryLoader` and status container.

## Streaming and prompt completion behavior

`prompt()` ultimately waits on `#waitForPostPromptRecovery()` after `agent.prompt(...)` returns; that loop awaits the retry lifecycle promise alongside TTSR resume and deferred post-prompt tasks.

The retry lifecycle promise belongs to the logical prompt execution, but its resolution is not a persistence or event-delivery barrier. Core event subscribers run asynchronously: successful retry recovery can still be rewriting persisted error annotations before it emits `auto_retry_end`, even after the retry promise resolves.

Headless callers that detach listeners or dispose the session after a prompt should wait for session settlement first:

```ts
await session.prompt(input);
await session.waitForIdle();
unsubscribe();
await session.dispose();
```

`AgentSession.waitForIdle()` drains core streaming, pending advisor card events, internal session event handlers, and deferred recovery. It rechecks for streaming and event handlers started during settlement. This keeps a successful retry's `auto_retry_end` observable before the caller unsubscribes, without changing retry policy or the ordering of `agent_end` relative to `auto_retry_end`.

This barrier does not await arbitrary asynchronous work started by public subscribers. Call it outside callbacks whose completion the session itself awaits; otherwise the drain can wait on its own caller. The barrier has no timeout of its own, so hosts still need an external deadline for stalled work.

## Controls: settings and RPC

### Configuration knobs

Defined in `packages/coding-agent/src/session/settings.ts`:

- `retry.enabled`
- `retry.maxRetries`
- `retry.baseDelayMs`
- `retry.maxDelayMs`
- `retry.waitForUsageReset` (default `false`)
- `retry.modelFallback` (default `true`; gates configured retry model-fallback switching)
- `retry.fallbackOn` (default `"any"`; `"usage-limit"` or `"except-usage-limit"` restrict which errors walk the chains)
- `retry.rateLimitWalksChain` (default `false`; `true` walks the chain as soon as a rate limit fails the turn, including after signed thinking, instead of keeping the failing model for its whole retry budget)
- `retry.fallbackChains`
- `retry.fallbackRevertPolicy` (`"cooldown-expiry"` by default; `"never"` disables automatic restoration)
- `retry.usageAwareFallback` (default `false`; runs a preflight for supported coding-plan usage reports)
- `retry.usageReservePct` (default `10`; remaining-quota reserve threshold)
- `retry.usageReservePolicy` (default `"confirm"`; `"auto"` and `"fail-closed"` are also supported)

Programmatic toggles in session:

- `setAutoRetryEnabled(enabled, persist = false)` applies a session-scoped `retry.enabled` override; pass `true` as the second argument to write the global setting
- `autoRetryEnabled` reads `retry.enabled`
- `isRetrying` reports whether retry lifecycle promise is active

### RPC controls

RPC command surface:

- `set_auto_retry` → `session.setAutoRetryEnabled(command.enabled)`
- `abort_retry` → `session.abortRetry()`

Client helpers:

- `RpcClient.setAutoRetry(enabled)`
- `RpcClient.abortRetry()`

## Event emission and failure surfacing

Session-level retry events:

- `auto_retry_start { attempt, maxAttempts, delayMs, errorMessage, errorId?, preserveFailedTurn }`
- `auto_retry_end { success, attempt, finalError?, retryErrors? }`
- `retry_fallback_applied { from, to, role, reason? }`
- `retry_fallback_succeeded { model, role }`

`preserveFailedTurn` is true when the failed assistant turn and its tool results
stay in the retry's request (a resolved interrupted tool turn, or tool calls
proven unexecuted), and false when the retry drops that turn.

`from`, `to`, and `role` retain their existing selector semantics.
The optional `reason` explains the decision using the triggering health snapshot
or provider error. The TUI displays a sanitized, bounded preview below the
source-to-target warning; extensions and RPC receive the complete reason.
Usage preflight notices distinguish plan-ineligible accounts, exhausted or
blocked accounts, and the configured reserve threshold. They include the time
until the earliest reported future reset when available,
and state that no request was sent to the source model for that attempt.
Startup quota skips use the same explanation in `modelFallbackMessage`.
Request-failure notices include the provider's error instead of implying a
preflight skip. A turn the agent loop ended itself (for example, after the
model kept missing a soft tool requirement) reads `Turn stopped: …` instead of
`Request failed: …`, since no request failed. Each switch also records its
cause on the fallback's `model_change` entry (see `docs/session.md`).

On success, `auto_retry_end` also carries additive `retryErrors`: one `RetryErrorUpdate` (`entryId`, `persistenceKey?`, `note`, `retryRecovery`) per persisted error entry left behind by the retry chain, recording how recovery happened (`recovery`: `plain`/`wait`/`credential`/`model`, plus a human-readable `note` such as `rate-limited; switched account; retried`) and which successful message superseded each error (`supersededBy` with timestamp/provider/model/responseId). Extensions and RPC consumers receive the same fields.

Propagation:

- emitted through `AgentSession.subscribe(...)`
- forwarded to extension runner as extension events
- in RPC mode, forwarded directly as JSON event objects (`session.subscribe(event => output(event))`)
- in TUI, consumed by `EventController` for loader/error UI

Final failure surfacing:

- On max-exceeded, max-delay failure, or cancellation, `auto_retry_end.success === false`
- TUI shows: `Retry failed after N attempts: <finalError>`
- Extensions/hooks receive `auto_retry_end` with same fields
- RPC consumers receive same event object on stdout stream

### ACP notifications

ACP delivers retry progress through JSON-RPC extension notifications.

| Method | Params |
| --- | --- |
| `_omp/retry/start` | `sessionId`, `attempt`, `maxAttempts`, `delayMs`, `errorMessage` |
| `_omp/retry/end` | `sessionId`, `attempt`, `success`, optional `finalError` |

`sessionId` is the ACP session handle. A start reports the scheduled retry attempt and its wait in milliseconds. An end reports the result of the retry sequence. `success: false` covers failure and cancellation. For a cancelled prompt, the `session/prompt` response carries `stopReason: "cancelled"`.

Error messages omit local HTTP request diagnostics. The agent buffers these live notifications until the client knows the session. Session replay reads the stored transcript.

## Permanent stop conditions

Retry stops and will not auto-continue when any of these occur:

- the request ended with a terminal admission refusal (`TurnRecovery.isTerminalRefusal`), regardless of retry or fallback settings
- `retry.enabled` is false (except intrinsic Fireworks Fast-to-base degradation and independent terminal-stop handling)
- error is not retry-classified and no eligible hard-error model switch succeeds
- error is context overflow (delegated to compaction path)
- max retries are exceeded and no fallback model is available
- provider-requested delay exceeds `retry.maxDelayMs`, no credential/model switch is available, and the authoritative usage-reset opt-in does not apply
- user cancels retry (`abort_retry` or `Esc` during retry loader)
- global abort (`abort`) cancels retry first

A new retry chain can still start later on a future retryable error after counters reset.

## Operational caveats

- Classification uses normalized `AIError` flags/status plus provider-aware text fallback; it is not limited to structured errors or to regex matching alone.
- Retry strips the failing assistant error from **runtime context** before re-continue, but session history still keeps that error entry. When the retry chain eventually succeeds, each persisted error entry from the chain is marked with a `retryRecovery` marker (`status: "recovered"`, plus kind/attempt/note and the superseding message; entries whose error was rendered moot carry `status: "superseded"` instead). The terminal transcript and session tree show a dim note with a preview of the error. For model fallback, it names the successful request's provider/model route, not the upstream model chosen by that provider. This display works both live (via the success event's `retryErrors`) and after reopening the session. The error entries remain excluded from rebuilt LLM context.
- `RpcSessionState` currently exposes `autoCompactionEnabled` but not an `autoRetryEnabled` field; RPC callers must track their own toggle state or query settings through other APIs.
- Model fallback changes append temporary `model_change` entries and may later restore the primary model when its cooldown expires, depending on `retry.fallbackRevertPolicy`. Restoration honours disposal and prompt-setup cancellation and does not switch models after either.
- A same-provider Anthropic fallback candidate is skipped while the latest assistant turn carries signed or redacted thinking from a different model and another attempt on the signing model follows; a classifier refusal, account-policy denial, non-retryable error, wait past `retry.maxDelayMs`, spent retry budget, or (only when `retry.rateLimitWalksChain` is `true`) a rate limit on the signing model moves to that candidate, and Anthropic drops the earlier thinking blocks the new model cannot read. The exception is a usage-limit wait past `retry.maxDelayMs` that the authoritative usage-reset opt-in (`retry.waitForUsageReset`) waits out: the signing model is retried after the reset, so the candidate stays skipped. While a classifier refusal's fallback credit can still be redeemed, only the credit's target models pass.
- Usage-aware preflight runs before a provider request when `retry.usageAwareFallback` is enabled. It prefers healthy same-provider coding-plan accounts before configured model fallback; ordinary configured API keys are excluded. Unknown/unmapped usage fails open. `retry.modelFallback` gates model switching, not the preflight's account selection or `"fail-closed"` policy. At the reserve threshold, `"confirm"` asks interactive sessions and keeps the current model when declined; sessions without a confirmation UI automatically apply an eligible fallback. `"auto"` applies an eligible fallback without asking. `"fail-closed"` rejects reserve or depleted usage instead of spending it or selecting a fallback. Depleted usage under the other policies applies an eligible fallback without a reserve confirmation.
- A prompt whose active model has no usable credential walks `retry.fallbackChains` (gated by `retry.modelFallback`) before failing with `No API key found`. The switch is not pinned, so `cooldown-expiry` restores the primary once its credential returns.
