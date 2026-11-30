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
- not a usage-preflight block, the specially handled full-replay Responses body-read timeout, or an Anthropic HTTP 400 rejecting mutation of latest-assistant thinking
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
6. A `reasoning_extraction` classifier refusal of a request that replayed other models' reasoning as text (`demotedReasoningBlocks > 0`), on a model whose catalog sets `classifier-cot-extraction`, with retry budget left, is retried once on the same model with delay `0` and that reasoning omitted (`omitDemotedReasoning`), before any fallback chain. The session keeps omitting it on such models for its main and side requests; the decision is not saved, so a reloaded session relearns it from its next such refusal. A refusal that outlives the strip continues with the next step.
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
- `retry.usageAwareFallback` (default `false`; runs a preflight for supported coding-plan usage reports; after a failed request, the fallback walk skips a model whose usage is spent; an account-policy, plan or 401 block does not count, since it lasts minutes, not a quota window)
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

- `auto_retry_start { attempt, maxAttempts, delayMs, errorMessage, errorId? }`
- `auto_retry_end { success, attempt, finalError?, retryErrors? }`
- `retry_fallback_applied { from, to, role, reason? }`
- `retry_fallback_succeeded { model, role }`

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

## Permanent stop conditions

Retry stops and will not auto-continue when any of these occur:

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
- Model fallback changes append temporary `model_change` entries and may later restore the primary model when its cooldown expires, depending on `retry.fallbackRevertPolicy`. Every fallback walk (the walk after a failed request, the switch before a model call with `retry.usageAwareFallback` on, the switch off a model with no credential, and an advisor's fallback walk) passes over an entry whose resolved model is in cooldown, whatever spelling resolves to it: a role alias such as `pi/default`, a spelling without the catalog revision suffix (`google-vertex/claude-opus-4-8` for `claude-opus-4-8@default`), a dotted spelling (`anthropic/claude-fable-5.1`), a wire-route id, a Bedrock inference profile, or a spelling without the `@upstream` route that the model's routing adds. A cooldown is kept per route, so an entry that names another route of the same model is still tried. The `cooldown-expiry` restore waits the same way: it stays on the fallback while the model the recorded primary resolves to is in cooldown, also when a fallback picked at startup recorded the primary in such a form, such as the role alias `pi/slow`.
- A same-provider Anthropic fallback candidate is skipped while the latest assistant turn carries signed or redacted thinking from a different model and another attempt on the signing model follows; a classifier refusal, account-policy denial, non-retryable error, wait past `retry.maxDelayMs`, spent retry budget, or (only when `retry.rateLimitWalksChain` is `true`) a rate limit on the signing model moves to that candidate, and Anthropic drops the earlier thinking blocks the new model cannot read. The exception is a usage-limit wait past `retry.maxDelayMs` that the authoritative usage-reset opt-in (`retry.waitForUsageReset`) waits out: the signing model is retried after the reset, so the candidate stays skipped. While a classifier refusal's fallback credit can still be redeemed, only the credit's target models pass. With `retry.usageAwareFallback` on, when the walk reaches a fallback whose usage is spent and finds no other fallback from it (below), the credit counts as absent: the same-provider Claude models it held back are tried in chain order.
- After a classifier refusal, no fallback in the same turn sends a request to a model that refused in it, under any name: a role alias such as `pi/default`, another spelling or route that resolves to it, or the same model served by another provider. This holds for the refusal's own walk down the chain (each model is visited at most once per turn), for the walk after a later failure of any other kind, for the step past a spent fallback (below), and for the switch before a model call with `retry.usageAwareFallback` on; each goes on to the next entry instead. The record lasts until the retry saga ends. The same model on another provider, or a spelling or route of it, shares a catalog product key (`productIdentityKey`) with it: its class, family and revision and the words that name the product in an id, read from the model's name on (a vendor or region prefix is left out), without the words that name only a route (`batch`, `flex`, `priority`, `discounted`, `cheaper`, `latest`, `highspeed`, `nothinking` and `non-reasoning`, `fast` except for xAI, and `turbo` for Qwen only) or the catalog's own variant and effort words, except `max`, which stays a product word for OpenAI (GPT-5.1 Codex Max) and in an id that starts with `qwen` (Qwen Max); for example, `anthropic/claude-opus-4-8`, `google-vertex/claude-opus-4-8@default` and `openrouter/anthropic/claude-opus-4.8-fast` share one key. The walk records two keys of the model that refused and compares them with two keys of each fallback (`productIdentityKeys`): the key of the id the provider is sent and the key of the model's own catalog id. So after a refusal from `openai/gpt-5.6-luna-pro`, which OpenAI sends as `gpt-5.6-luna`, the walk passes over `openrouter/openai/gpt-5.6-luna-pro` and `openai/gpt-5.6-luna`, and after a refusal from `openrouter/openai/gpt-5.6-luna-pro` it passes over `openai/gpt-5.6-luna-pro`. Different products that share a class, family and revision have different keys, so a refusal from `gpt-5.6` still lets the walk ask `gpt-5.6-sol` or `gpt-5.6-luna`, and a refusal from `gpt-5.1-codex-max` still lets it ask `gpt-5.1-codex`. A model the catalog gives no family or no revision is matched by provider and id only.
- Usage-aware preflight runs before a provider request when `retry.usageAwareFallback` is enabled. It prefers healthy same-provider coding-plan accounts before configured model fallback; ordinary configured API keys are excluded. Unknown/unmapped usage fails open. `retry.modelFallback` gates model switching, not the preflight's account selection or `"fail-closed"` policy. At the reserve threshold, `"confirm"` asks interactive sessions and keeps the current model when declined; sessions without a confirmation UI automatically apply an eligible fallback. `"auto"` applies an eligible fallback without asking. `"fail-closed"` rejects reserve or depleted usage instead of spending it or selecting a fallback; the fallback walk after a failed request differs (below). Depleted usage under the other policies applies an eligible fallback without a reserve confirmation. After a failed request, the fallback walk reads usage the same way, for the fallback it would switch to once that fallback has passed the walk's other checks and its key read. That fallback's usage is spent when an exhausted quota window or a usage-limit block holds each of its accounts. An account-policy, plan or 401 block does not count (it lasts minutes, not a quota window), because the walk must still reach the other accounts and models of that provider. When the walk reaches a fallback whose usage is spent, it sends no request there and takes the fallback that the search of the check before each model call finds from that model, by that search's rules with four differences. First, only a fallback whose usage is spent is skipped: one at the reserve or with unknown usage is taken, whether the walk reaches it before a spent fallback or after one, and the check before its model call then applies `retry.usageReservePolicy` to it (under `"fail-closed"` that check rejects a fallback at the reserve, and the turn ends on its `Usage preflight blocked:` error). Second, the walk takes what the search finds under every reserve policy, where under `"fail-closed"` the check itself picks nothing for a depleted model and rejects the request. Third, after a usage limit whose wait is past `retry.maxDelayMs` on a provider whose catalog rules set `long-usage-limit-fallback` (OpenCode Go), the walk passes over every model of that provider, and so does the search; when the walk switches, that exclusion also binds the check before the next model call, which then passes over that provider's models too, and no later check. Fourth, after such a limit the walk wraps around each chain to the entries before the failed model, and the search wraps around each chain it reads to the entries before the spent model. As in that search, a fallback whose key read fails is passed over, and so are a fallback whose resolved model is in cooldown and a model that refused in the turn (above); the spent model's own chain is read as well, and no refusal credit holds a model back. Like that check's switch, this switch is pinned, so `cooldown-expiry` does not restore the primary after it. When the fallback it takes names no thinking level, it takes the level the switch onto the spent fallback would have set: that fallback's selector's level, else the session's, clamped to the effort ceiling and to what the spent model supports (no level when the spent model has no thinking). If that search finds none, the models a classifier refusal's live fallback credit held back are tried in chain order, by the same rules and at the session's level; else the walk switches to no model and the retry goes on as with no fallback left. If the fallback it takes is the model already in use, with no level in its entry or with the level in use (only after a failure other than a refusal, when the cooldown that failure put on the model ended while the walk read usage and keys), the walk makes no switch and the retry counts as none: as with no fallback left, that model's own retry budget and backoff apply, and a spent retry budget ends the turn; when that model is itself a fallback, it is pinned as a switch would pin it. The walk sends no request to a Codex fallback whose usage is spent, so `codexResets.autoRedeem` does not spend a saved reset for that fallback after a walk. The check before a turn works the same way.
- A prompt whose active model has no usable credential walks `retry.fallbackChains` (gated by `retry.modelFallback`) before failing with `No API key found`. The switch is not pinned, so `cooldown-expiry` restores the primary once its credential returns.
