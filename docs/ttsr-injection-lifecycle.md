# TTSR Injection Lifecycle

This document covers the current Time Traveling Stream Rules (TTSR) runtime path from rule discovery to stream interruption, retry injection, extension notifications, and session-state handling.

## Implementation files

- [`packages/coding-agent/src/sdk.ts`](../packages/coding-agent/src/sdk.ts)
- [`packages/coding-agent/src/export/ttsr.ts`](../packages/coding-agent/src/export/ttsr.ts)
- [`packages/coding-agent/src/session/agent-session.ts`](../packages/coding-agent/src/session/agent-session.ts)
- [`packages/coding-agent/src/session/ttsr-coordinator.ts`](../packages/coding-agent/src/session/ttsr-coordinator.ts)
- [`packages/coding-agent/src/session/ttsr-outputs.ts`](../packages/coding-agent/src/session/ttsr-outputs.ts)
- [`packages/coding-agent/src/export/ttsr-settings.ts`](../packages/coding-agent/src/export/ttsr-settings.ts)
- [`packages/coding-agent/src/session/session-manager.ts`](../packages/coding-agent/src/session/session-manager.ts)
- [`packages/coding-agent/src/prompts/system/ttsr-interrupt.md`](../packages/coding-agent/src/prompts/system/ttsr-interrupt.md)
- [`packages/coding-agent/src/prompts/system/ttsr-prose-notice.md`](../packages/coding-agent/src/prompts/system/ttsr-prose-notice.md)
- [`packages/coding-agent/src/prompts/system/ttsr-warning.md`](../packages/coding-agent/src/prompts/system/ttsr-warning.md)
- [`packages/coding-agent/src/prompts/system/ttsr-tool-reminder.md`](../packages/coding-agent/src/prompts/system/ttsr-tool-reminder.md)
- [`packages/coding-agent/src/prompts/system/ttsr-gate-refused.md`](../packages/coding-agent/src/prompts/system/ttsr-gate-refused.md)
- [`packages/coding-agent/src/tools/tool-guard.ts`](../packages/coding-agent/src/tools/tool-guard.ts)
- [`packages/coding-agent/src/capability/index.ts`](../packages/coding-agent/src/capability/index.ts)
- [`packages/coding-agent/src/extensibility/extensions/types.ts`](../packages/coding-agent/src/extensibility/extensions/types.ts)
- [`packages/coding-agent/src/extensibility/hooks/types.ts`](../packages/coding-agent/src/extensibility/hooks/types.ts)
- [`packages/coding-agent/src/extensibility/custom-tools/types.ts`](../packages/coding-agent/src/extensibility/custom-tools/types.ts)
- [`packages/coding-agent/src/modes/controllers/event-controller.ts`](../packages/coding-agent/src/modes/controllers/event-controller.ts)

## 1. Discovery feed and rule registration

At session creation, `createAgentSession()` loads discovered rules, constructs a `TtsrManager`, and buckets rules through `bucketRules(...)`:

```ts
const ttsrSettings = cfgTtsr.get(settings);
// Live source: enable/repeat/interrupt/context changes apply on the next check.
const ttsrManager = new TtsrManager(() => cfgTtsr.get(settings));
const rulesResult =
	options.rules !== undefined
		? { items: options.rules, warnings: undefined }
		: await loadCapability<Rule>(ruleCapability.id, { cwd, agentDir });
const { rulebookRules, alwaysApplyRules } = bucketRules(rulesResult.items, ttsrManager, {
	builtinRules: ttsrSettings.builtinRules,
	disabledRules: ttsrSettings.disabledRules,
	agentName: resolvedAgentName,
});
```

`bucketRules(...)` drops names listed in `ttsr.disabledRules`, drops embedded builtin-defaults rules when `ttsr.builtinRules === false`, drops rules whose `agents` globs do not match this session's agent, registers accepted TTSR rules, and then routes the remaining rules to always-apply/rulebook buckets.

Session-scoped prompt rebuilds re-discover and re-bucket rules (explicit rule sets are only re-bucketed). `replaceRules()` replaces registrations and clears stream buffers, preserving injection records for names still registered. Removed names lose their records; when TTSR is disabled, records are retained for re-enablement. The session-local and top-level active-rule URL snapshots are refreshed too.

### Pre-registration dedupe behavior

`loadCapability("rules")` deduplicates by `rule.name` with first-wins semantics (higher provider priority first). Shadowed duplicates are removed before TTSR registration.

### `TtsrManager.addRule()` behavior

Registration is skipped when:

- TTSR is disabled (`ttsr.enabled === false`)
- `rule.condition` (regex), `rule.astCondition` (ast-grep patterns), and `rule.question` (judged) are all absent, or every regex condition fails to compile and there are neither AST conditions nor a question
- a rule with the same `rule.name` was already registered in this manager
- a gate rule (`gate: before`) has neither `question` nor `command` (logged as a warning)
- a rule with a `command` has no `gate: before`, is project-level, or has neither an AST condition nor a regex condition that compiles, even if it also has a `question` (each logged as a warning; see §11)
- the parsed rule scope excludes all monitored streams

Invalid regex conditions and unreachable scopes are logged as warnings and ignored; session startup continues. AST parse/match failures are logged when matching is attempted and count as no match. If a TTSR rule defines `globs`, those globs are compiled as a global file-path gate for matching.

With no explicit `scope`, a rule monitors assistant text and all tool arguments, but not thinking. Explicit scope tokens can enable `text`, `thinking`, any tool (`tool`/`toolcall`), a named tool, and optional per-tool path globs. A gate rule judges tool calls only: with no `scope` it covers every tool call, and `text`/`thinking` tokens are dropped with a warning.

### AST conditions (`astCondition`)

AST conditions only evaluate on tool-argument streams for tools that expose a reconstructed `matcherDigest` or per-file `matcherEntries`, and only when a candidate path supplies a usable file extension for language inference. Built-in edit/write tools provide these surfaces, but the coordinator resolves them generically from the active tool. They match against the tool's reconstructed source snapshot — the per-file `matcherEntries` digests when available, else the combined `matcherDigest` — not the raw wire delta; streams without a usable file path (prose, thinking, path-less tool calls) skip AST conditions entirely. A rule may mix `condition` and `astCondition`: the regex paths keep working on every scope while AST paths apply only to those tool streams.

The snapshot is source-bearing payload, not the whole prospective file: pre-existing target content is invisible unless the call repeats it. Current edit modes expose `new_string` for replace, added lines for JSON patch, hashline, and apply-patch forms, and the full text of created files (also `*** Add File:` in apply-patch forms); the added lines of a moved file also count under its destination. Write exposes the text it puts in the file: its `content` without the `[path#TAG]` headers and `N:` prefixes hashline mode strips. This holds for every rule, with or without a gate. Multi-file hashline/apply-patch calls are split into separate `{ path, digest }` entries, so AST language, path scope/globs, buffers, and matching are evaluated per file. Matching is in-memory through native `astMatch` with Smart strictness.

### Setting gating

`TtsrSettings.enabled` gates the manager: when `ttsr.enabled === false`, `addRule()` refuses registration and `checkDelta()`/`checkSnapshot()`/`checkAstSnapshot()`/`hasRules()`/`hasAstRules()` all return empty/false, so no matching runs.

Manager defaults when a setting is omitted:

| Setting         | Default                                          |
| --------------- | ------------------------------------------------ |
| `enabled`       | `true`                                           |
| `judge`         | `"auto"` (consumed by the session, not matching) |
| `contextMode`   | `"discard"`                                      |
| `interruptMode` | `"always"`                                       |
| `repeatMode`    | `"once"`                                         |
| `repeatGap`     | `10` completed turns                             |
| `builtinRules`  | `true` (consumed by `bucketRules`, not matching) |
| `disabledRules` | `[]` (consumed by `bucketRules`, not matching)   |

## 2. Streaming monitor lifecycle

TTSR detection is delegated by `AgentSession.#handleAgentEvent` to the session-owned `TtsrCoordinator`.

### Turn start

On `turn_start`, the stream buffer is reset:

- `ttsrManager.resetBuffer()`

Buffers also reset at each assistant `message_start` and on a later provider `start` that replaces the partial response, preventing content from discarded attempts or retries from combining.

### During stream (`message_update`)

When assistant updates arrive and rules exist:

- monitor `text_delta`, `thinking_delta`, `toolcall_delta`, and finalized `toolcall_end` arguments; final arguments seed the snapshot even when a provider emits no argument deltas
- isolate buffers by source or tool-call stream key
- the match context's file paths prefer the tool's `matcherPaths(args)` hook. Edit strategies surface every path the payload touches, embedded in the wire payload (hashline `[path#TAG]` section headers, apply_patch `*** Add/Update/Delete File:` envelope markers, move destinations), tolerant of partially streamed buffers, and fall back to the generic top-level `path`/`paths` argument scan
- for tools exposing `matcherEntries(args)`, the streamed payload is projected per touched file into `{ path, digest }` entries (added lines only, same-path sections/hunks merged); each entry is checked in isolation via `checkSnapshot(entry.digest, perFileContext)` under its own file path and stream key (`<toolcall>#<path>`), so a path-scoped rule like `tool:edit(*.ts)` never fires on text belonging to a sibling Markdown hunk in a multi-file payload
- otherwise, for tools exposing a combined `matcherDigest` (edit/write), replace the scoped buffer with the reconstructed source snapshot and call `checkSnapshot(snapshot, matchContext)`; otherwise append the delta into the scoped manager buffer and call `checkDelta(delta, matchContext)` (synchronous regex matching either way)
- `checkDelta` skips buffering entirely for text/thinking sources when no registered rule allows that source (`canMatchText`/`canMatchThinking`), so unmatched prose/thinking deltas pay no buffering cost
- a non-final check evaluates only rules that can interrupt the stream's source (`TtsrManager.interrupts`: the rule's `interruptMode`, else the global one). A rule that cannot (`never`, like every built-in rule; `prose-only` on tool calls; `tool-only` on text/thinking) is delivered after the output ends either way, so it waits for the `*_end` check and costs nothing per delta. When an interrupting rule matches mid-stream, the deferred rules get their final check on the same buffer in that call, so the interrupt reminder still names every rule the discarded output broke. A `toolcall_delta` for a call no interrupting rule is scoped to (`interruptsToolStream`, path globs aside) is skipped whole: its arguments are neither inspected nor buffered until `toolcall_end`
- at `message_end` of a successful response, `TtsrCoordinator` runs the deferred rules' final check (`TtsrCheckOptions.deferredOnly`) on the text and thinking buffers and on every tool call that never reached `toolcall_end`, so a provider that omits an end event loses no non-interrupting rule
- conditions compile to `LinearRegExp` (`packages/utils/src/regex/linear-regexp.ts`), a `RegExp` whose matching cannot backtrack catastrophically: an automaton over character classes JSC itself computes for the condition's flags (so case folding and line terminators are the `RegExp`'s own) decides whether a match exists, and a memoized backtracker with ECMAScript semantics finds the match itself. Each buffer feeds every delta to the automaton once, so a check costs only the delta and, for a condition without lookarounds or backreferences, gives exactly what `RegExp.test` on the whole buffer would return. A condition whose backtracking explodes (overlapping alternatives under a lazy loop, an indentation backreference) cannot stall the stream
- for a condition with lookarounds, backreferences, or Unicode properties of strings, the automaton approximates them, so its miss is final and its hit is confirmed by scanning with the condition. Those confirmations, and conditions the engine declines (such as variable-width repetitions past its node limit), use incremental scans. A condition that cannot cross a newline (no `s` flag, nothing in it matches `\n`) is re-tested only from the start of the line holding the previous buffer end. A condition that can span lines is re-scanned over the whole buffer only while it is ≤4 KB or once it has grown 25% since the last full scan
- `text_end`, `thinking_end`, and `toolcall_end` run a final whole-buffer check (`TtsrCheckOptions.final`), so a cross-line `RegExp` match deferred by the growth throttle is still caught before the block closes; `checkDelta` defaults to `final: false`, `checkSnapshot` to `final: true` (one-shot callers such as the CLI stay exact). The judged-rule prefilter and `omp ttsr test`/`scan` use the same linear matching

AST matching does not run in the streaming listener. The awaited `beforeToolCall` hook checks the finalized, validated execution arguments using the same per-file or combined source snapshot. An interrupt blocks the tool before its side effects, marks the assistant turn aborted, and follows the existing TTSR injection/retry path; `never` mode allows execution and attaches its reminder to the result. Streaming regex matching remains synchronous.

`checkDelta()`/`checkSnapshot()` iterate registered rules and return all matching rules that pass scope, global path-glob, regex condition, and repeat policy checks. `checkAstSnapshot()` applies the same scope/path/repeat gates, infers language from the candidate file path, then tests each candidate rule's AST patterns. Regex and AST match arrays feed the same trigger-decision handler.

## 3. Trigger decision and immediate abort path

Each rule's `interruptMode` overrides the global setting when present:

- `always` interrupts any matching source
- `prose-only` interrupts text/thinking matches only
- `tool-only` interrupts tool matches only
- `never` never interrupts

If no matched rule interrupts, handling follows the source-specific deferred paths below.

When one or more rules match and at least one matched rule allows interruption:

1. Matched rules are deduplicated into the coordinator's pending injections.
2. The abort-pending flag is set and a TTSR resume gate is created.
3. `agent.abort()` is called immediately. For a tool match, the abort reason is scoped to that tool-call id so sibling calls receive the separate `TTSR interrupt on another tool call` reason.
4. `ttsr_triggered` is emitted asynchronously (fire-and-forget).
5. Retry work is scheduled through the post-prompt task scheduler with a 50ms delay, tagged with the current prompt generation and a retry token.

Abort is not blocked on extension callbacks.

## 4. Retry scheduling, context mode, and reminder injection

After the 50ms timeout, the scheduled task first verifies that its retry token, prompt generation, abort-pending state, and target assistant message are still current. If any check fails, it clears pending TTSR state and resolves the resume gate without retrying. Otherwise it:

1. clears the abort-pending flag and per-tool reminder buckets
2. reads `ttsrManager.getSettings().contextMode`
3. if `contextMode === "discard"`, drops the targeted partial assistant output with `agent.replaceMessages(...slice(0, targetAssistantIndex))`
4. builds injection content from pending rules using `ttsr-interrupt.md` — this is the abort/retry path, where the rule did interrupt the output, so the interrupting template is the truthful one
5. appends a hidden runtime custom message and persists a matching `custom_message` entry with `customType: "ttsr-injection"` and `details.rules`
6. marks/persists those rule names through a `ttsr_injection` entry and schedules a continuation with the session's agent-continue scheduler. If the interrupted run is still busy, the scheduler waits for it to settle and retries; skipped or failed continuations release the resume gate.

Template payload is:

```xml
<system-interrupt reason="rule_violation" rule="{{name}}" path="{{path}}">
...
{{content}}
</system-interrupt>
```

Pending injections are cleared after content generation.

### `contextMode` behavior on partial output

- `discard`: partial/aborted assistant message is removed before retry.
- `keep`: partial assistant output remains in conversation state; reminder is appended after it.

### Non-interrupting matches

Non-interrupting matches split by `matchContext.source`:

- **`source === "tool"` (tool-source match).** The rule is bucketed into `TtsrCoordinator.#perToolInjections`, keyed by the matched tool call's `id`, and marked injected in memory immediately. There is **no** deferred follow-up turn and the stream is not aborted. When the tool actually produces a result, the `afterToolCall` hook returns a rendered `ttsr-tool-reminder.md` block as passive `additionalContext`; agent-core emits it in a separate developer message after the tool result, never as part of tool output (calls dispatched outside the agent loop are covered by the next bullet). It also persists a `ttsr_injection` entry with the consumed rule names. The template payload is:

   ```xml
   <system-reminder reason="rule_violation" rule="{{name}}" path="{{path}}">
   ...
   {{content}}
   </system-reminder>
   ```

   The opening line depends on where the rule comes from: a bundled `builtin-defaults` rule says a built-in style rule matched and asks the model to check what it wrote against the rule, exceptions included, and fix only a real violation; every other rule says a user-defined rule matched and must be complied with.

- **Bridged AgentTool calls (Cursor exec handlers, eval).** These dispatches bypass the agent loop, so `afterToolCall` never runs for them. Finalized inner calls are checked at the `ExtensionToolWrapper` boundary, which passes the call's tool context to `TtsrCoordinator.afterBridgedToolCall`. When that context carries an `addAdditionalContext` sink, the reminder is delivered through it as passive context (the Cursor exec bridge installs a sink whenever the session supplies a tool context, and delivers after its buffered results on the next provider request) and the bridged result stays untouched. A bridged call with no sink has no trusted channel, so the reminder is prepended to its result as a leading text block instead; eval-bridged calls take this fallback today. Prelude host calls (`browser.*`, `computer.*`, `tab.run`) are not AgentTool dispatches and stay outside this path.

- **`source === "text"` / `"thinking"` (prose-source match).** The rule is queued in the pending injections. After a successful non-error, non-aborted assistant message, `TtsrCoordinator` queues the hidden `ttsr-injection` custom message with `agent.followUp()` and schedules continuation after 1ms. These deferred non-interrupting prose matches do not emit `ttsr_triggered`; that event is emitted for actual interrupt paths and for non-interrupting per-tool reminders. The deferred message is rendered with `ttsr-prose-notice.md`: the rule matched output it did not interrupt, so the notice states that the output was not interrupted by the rule. It deliberately claims nothing else about the output — a `length` stop truncates it and a `toolUse` stop continues into tool calls.

  ```xml
  <system-reminder reason="rule_violation" rule="{{name}}" path="{{path}}">
  ...
  {{content}}
  </system-reminder>
  ```

Within a matching batch, each rule is attached to exactly one sibling tool call: if multiple sibling calls would satisfy the same rule, the first claimed bucket wins. Multiple distinct rules can still share one tool call's passive context.

#### Implications for tool authors and transcript readers

- The tool's own `toolResult` content is preserved verbatim. Agent-core emits the rendered reminder in a separate developer message after every result in the batch has settled and before the next provider request.
- Transcript readers looking for non-interrupting TTSR activity on tool-source rules must inspect developer messages that follow tool-result batches (and the persisted `ttsr_injection` entry list), not tool output or synthetic custom-message entries.
- One developer message may carry reminders for several rules or tool calls, concatenated in assistant call order with a blank line between rendered templates.
- If the assistant message ends with `stopReason === "aborted"` or `"error"` before the matched tools run, pending per-tool buckets are cleared and no `ttsr_injection` entry is persisted. Repeat memory is recorded only when a reminder is delivered, so the retry of that turn (after a rate limit, for example) matches the rule again and delivers it.

## 5. Repeat policy and gap logic

`TtsrManager` tracks `#messageCount` and per-rule `lastInjectedAt`.

### `repeatMode: "once"`

A rule with an injection record stays suppressed for the current session, including after `/clear` or compaction. `/new` and RPC `new_session` start a new transcript with no repeat history.

### `repeatMode: "after-gap"`

A rule can re-trigger only when:

- `messageCount - lastInjectedAt >= repeatGap`

`messageCount` increments on `turn_end`, so gap is measured in completed turns, not stream chunks.

### Per-rule override and `repeatMode: "always"`

A rule's own `repeatMode` frontmatter key (`once`, `after-gap`, or `always`) overrides the global setting for that rule; the gap is still the global `repeatGap`.

`always` is rule-level only and is the gap check with `repeatGap = 1`: the rule fires at most once per turn and is eligible again once the turn its reminder landed in has ended. The record is the turn the reminder lands in, never earlier than the current turn:

- Tool reminders (`afterToolCall`) and bridged blocks land in the triggering turn, so the next turn can fire the rule again.
- An interrupt's reminder lands in the `ttsr-interrupt` retry. The coordinator captures that turn (current turn + 1) when it aborts, so the retry stays exempt even if the timer-driven retry task records it before the aborted turn's `turn_end` is processed.
- Deferred reminders and judged warnings are recorded again when their message is delivered, which is after the triggering turn ends; the `ttsr-injection` continuation or aside turn they start is that turn.

A turn spawned by a reminder therefore cannot re-fire the same rule: each firing starts at most one extra turn, and a model that repeats the match while answering the reminder is not interrupted or prompted again.

## 6. Event emission and extension/hook surfaces

### Session event

`AgentSessionEvent` includes:

```ts
{ type: "ttsr_triggered"; rules: Rule[] }
```

### Extension runner

`#emitSessionEvent()` routes the event to:

- extension listeners (`ExtensionRunner.emit({ type: "ttsr_triggered", rules })`)
- local session subscribers

### Hook and custom-tool typing

- extension API exposes `on("ttsr_triggered", ...)`
- hook API exposes `on("ttsr_triggered", ...)`
- custom tools receive `onSession({ reason: "ttsr_triggered", rules })`

### Interactive-mode rendering difference

Interactive mode uses `session.isTtsrAbortPending` to suppress showing the aborted assistant stop reason as a visible failure during TTSR interruption, and renders a `TtsrNotificationComponent` when the event arrives.

## 7. Persistence and resume state (current implementation)

`SessionManager` persists injected-rule state:

- entry type: `ttsr_injection`
- append API: `appendTtsrInjection(ruleNames)`
- query API: `getInjectedTtsrRules()`
- context reconstruction includes `SessionContext.injectedTtsrRules`

`TtsrManager` supports restoration via `restoreInjected(ruleNames)`.

Current runtime wiring:

- interrupted injections append a hidden `custom_message` with `customType: "ttsr-injection"` and append a `ttsr_injection` entry
- deferred non-interrupting prose-source injections are marked/persisted when their queued custom message reaches `message_end`
- non-interrupting tool-source matches are marked in memory when bucketed, then persisted from `afterToolCall` (or the bridged-call postflight) only when the matched tool's result is produced
- `createAgentSession()` restores `existingSession.injectedTtsrRules` into the manager

Injected-rule suppression is therefore restored from the current branch path. Persistence stores names, not the original turn age: `restoreInjected()` records each restored rule at message count zero. In `repeatMode: "after-gap"`, a resumed rule becomes eligible after `repeatGap` newly completed turns, regardless of how many turns elapsed before reload; a resumed `repeatMode: "always"` rule likewise sits out the first turn after resume and is eligible from the second.

## 8. Race boundaries and ordering guarantees

### Abort vs retry callback

- abort is synchronous from TTSR handler perspective (`agent.abort()` called immediately)
- retry is deferred by timer (`50ms`)
- extension notification is asynchronous and intentionally not awaited before abort/retry scheduling

### Multiple matches in same stream window

`checkDelta()` returns all currently matching eligible rules for that scoped buffer. Pending injections are deduplicated by rule name before injection. Trigger notifications track rule names per stream key, so a delta match re-confirmed at `toolcall_end` does not announce the same violation twice; this tracking clears at turn end.

### Between abort and continue

During the timer window, state can change. The retry is guarded by retry token, prompt generation, abort state, and target-message identity; a stale task clears pending state and resolves its gate. `agent.continue()` failures are caught and also resolve the gate.

## 9. Edge cases summary

- Invalid `condition` regex: skipped with warning; other conditions/rules continue.
- Duplicate rule names at capability layer: lower-priority duplicates are shadowed before registration.
- Duplicate names at manager layer: second registration is ignored.
- `ttsr.disabledRules`: listed names are dropped before TTSR registration and are not surfaced through always-apply/rulebook buckets.
- `ttsr.builtinRules: false`: embedded `builtin-defaults` rules are dropped before TTSR registration; user/project rules still load.
- `globs` on a TTSR rule require at least one candidate file path matching either its normalized path or basename; for hashline/apply_patch edit streams those paths come from the tool's `matcherPaths` hook, not top-level arguments.
- Tools without `matcherPaths`/`matcherEntries` keep the generic top-level path scan and combined `matcherDigest` behavior — the per-file hooks are additive.
- Default scope monitors text and tools, not thinking.
- `contextMode: "keep"`: partial violating output can remain in context before reminder retry.
- `interruptMode: "never"`: prose-source matches queue a deferred hidden injection after a successful assistant message; tool-source matches return an OMP-authored `<system-reminder>` through `afterToolCall.additionalContext`, which agent-core emits as a separate developer message after the matched call's tool result (no tool-output mutation, mid-stream abort, or extra follow-up turn). Bridged calls use their own passive-context sink the same way; only a bridged call without one (eval) folds the reminder into its result.
- Tool-source non-interrupting buckets are cleared when the parent assistant message ends with `stopReason === "aborted"` or `"error"`. Their match-time in-memory suppression remains until repeat policy permits another trigger (or reload discards the unpersisted record).
- Repeat-after-gap depends on turn count increments at `turn_end`; after reload, restored injection ages restart at zero.
- Judged (`question`) rules never appear in `checkDelta`/`checkSnapshot`/`checkAstSnapshot` results; see §10.
- Gate rules (`gate: before`) are judged only before a call runs, never after its output (§10) and never mid-stream; `repeatMode`/`interruptMode` on a gate are ignored with a warning. See §11.

## 10. Judged rules (`question`)

A rule with `question` is judged: its natural-language question goes to the `judge` model role after an output completes, never while it streams, so it cannot interrupt.

### When judgment runs

- `ttsr.judge`: `auto` (default) judges only when the judge role resolves to a native System One model (TypeSafe jev); `on` judges with whatever the role resolves to, including the session's chat model; `off` never judges. Question rules still register either way.
- On `message_end` of an assistant message whose `stopReason` is neither `aborted` nor `error`, `TtsrCoordinator` splits the message into outputs: all text blocks as one `text` output, all thinking blocks as one `thinking` output, and each tool call as a `tool` output. Tools exposing `matcherEntries` yield one output per file, with the `{ path, digest }` digest as content; otherwise the `matcherDigest` or the raw JSON arguments.
- For each output, `TtsrManager.judgedCandidates()` selects question rules that pass scope, `globs`, the repeat policy, and (when the rule also declares `condition`/`astCondition`) that prefilter against the completed content. Gate rules (§11) are never candidates here. No candidates → no request.
- One judge request per output carries every candidate's question as a `noul` question over a shared state `{ output, content }` (content cut to its longest prefix within 32,000 Jev tokens, counted locally with `Encoding.Jev`, so each branch stays under Jev's ~33k-token limit). Jev bills the state once per request, so rules sharing an output share its cost. Usage is journaled as `model_usage` with purpose `ttsr` and counts toward the session's cost cap; once the cap is reached, the judge refuses further requests.

### Delivery

- A yes-probability ≥ 0.7 flags the rule. Flagged rules pass through `TtsrManager.claim()`, which drops rules another verdict already claimed or that the repeat policy blocks, and marks the rest injected in memory; one rule flagged by several outputs is therefore delivered once.
- Verdicts arriving after a session replacement (`/new`, session switch) are dropped.
- Survivors emit `ttsr_triggered` and are rendered with `ttsr-warning.md` into a hidden `ttsr-injection` custom message (`details.rules`), sent with `deliverAs: "aside"`: mid-run it joins the next step without interrupting (a running interruptible `wait` ends); on an idle session it starts a turn. Its `message_end` persists the `ttsr_injection` entry.
- The session's `onBeforeYield` hook awaits in-flight judgments (up to 5s) before the agent loop drains asides and stops, so a warning about the final reply or last tool call lands in the same run. Later verdicts still arrive as asides.
- Judge failures (no credentials, timeouts, parse errors) are logged and deliver nothing.

### `/omfg` and CLI

`/omfg` generates `condition`, `astCondition`, or `question` rules, instructed to prefer the pattern triggers. It validates candidates against conversation history through the same completed-output view (`TtsrToolInspector.outputs`); a `question` candidate must pass its scope/prefilter and get a yes from the judge on one of the 8 most recent in-scope outputs. With no judge available, the user decides whether to save it unconfirmed.

`omp ttsr list` shows each rule's `question`, `command`, `gate` and `onJudgeError`, in text and in `--json`. `omp ttsr test` never calls the judge, so question rules report as not triggered, with their question shown, marked as judged before each call for a gate, and their `onJudgeError`. Nor does it run a `command`: such a rule reports as not triggered, with its command and `onJudgeError`. `--rule <file>` loads the named file as a user-level rule, so a project-level command rule can be tested although a session does not register it. `omp ttsr scan` skips question rules and every rule with a `gate`, command rules included: their conditions are prefilters, not violations.

## 11. Pre-execution gates (`gate: before`)

A judged rule with `gate: before` is asked about each in-scope tool call before the call runs, and a yes refuses the call: the tool does not run and the model gets the refusal in place of its result.

```yaml
---
question: Does this command delete files outside the project?
gate: before
onJudgeError: block
scope: tool:bash
---
Never delete files outside the working directory; ask the user first.
```

### Where the gate runs

- `ExtensionToolWrapper` calls the session's tool guard (`ExtensionRunner.setToolGuard`) once per call, after the approval gate, with the arguments that will run. Agent-loop and bridged (eval, Cursor exec) calls both pass through it, as do the special commands the shell runs (`resolve`, `reject`, `propose`; `report_issue` run from the shell does not). Cursor's native delete and MCP resource read, which run without a registry tool, call the guard themselves. A read is gated under the tool name `read_mcp_resource`, and one that downloads to a file also under `write`. A delete and a download are gated on the file they change, and change no other (a delete removes a link itself, not the file it leads to).
- Cursor's MCP resource read matches path rules by the resource's own URI and by `mcp://<uri>`, as a `read` of that resource does; a download matches by the file it writes too, and is judged once for both.
- Cursor's native listing of MCP resources (`list_mcp_resources`) is not gated: it only reads the list of resources the servers offer, not their content.
- What an eval cell does without a tool call is part of the `eval` call. A command run with `sh()` and a file read or written with `read()` or `write()` do not run the `bash`, `read` or `write` tool, so a rule scoped to `tool:bash` or `tool:write` never sees them. Scope a rule on commands or file changes to `tool:eval` too: it then judges the cell's code before the cell runs. Gated under their own names are `tool.<name>()` calls, the tool commands an `sh()` command runs, and the URLs `read()` and `write()` hand to the tool of that name.
- The host calls an eval cell makes are part of the `eval` call too: those of a prelude (`browser`, `computer`, `commit`, `archive`, `dsm`, `ratchet`), `agent()` and `workpool().push()`. Only the harm guard judges each of them on its own; a gate rule judges the cell. The tool calls code in a `browser` or `computer` run makes are gated under their own names.
- `ToolGuard.check()` runs the gate first on every call but those host calls: calls the user approved in a prompt too, and whether or not `tools.guard.enabled` is on. Only then does the harm guard screen calls approval let through on its own; on Windows it does so before the gate, since the gate looks the call's files up on disk and that can contact another host. The harm guard's judge breaker never skips gates.
- A gate refusal counts toward the tool guard's stop rule: three refusals in a row (or 20 in one run) stop the run; the parallel calls of one message, with every call their `eval` cells and `bash` commands make, count as one in a row. A call that runs ends a streak, except a read-tier call no gate rule covers, since nothing could have refused it; a read-tier call a gate rule covers and lets through does end it. The read Cursor sends for its native StrReplace is part of that edit: letting it through does not end a streak, only the write does. A refused tool command keeps the streak of the `bash` call that ran it going, and so does a refused built-in call of the extension tool that delegated to it (`ctx.invokeTool`), and a refused call of the `eval` cell that made it. An advisor's calls count on its own review, and reaching the limit stops that review, not the session; that includes the calls its eval cells make. The calls of a `/btw` side turn and of an auto-learn capture likewise count on, and stop, only that turn or capture.
- While any `gate: before` rule is active, whatever its scope, `task` calls never start subagents early while the call still streams (`task.speculativeLaunch`): the gate judges the whole call first.
- An `edit` or `write` call is judged only after the earlier calls of its batch that it waits for before running (commands, and calls on the same files) have finished, since which file it changes depends on which files exist then. `ttsr.gateTimeoutMs` starts after that wait.

### Matching and judging

- `TtsrCoordinator.gateToolCall()` judges the call under the name the model called the tool by (the wrapper passes the batch's call name when it is the tool's `customWireName`, e.g. `apply_patch`), so rule scopes match as they do on completed output. A call that is not the batch's own, such as `tool.edit(…)` from an eval cell, carries no such name: a tool scope naming either the tool or its `customWireName` covers it, so `tool:apply_patch` and `tool:edit` both gate an edit an eval cell runs in `apply_patch` mode. It builds the call's outputs with `TtsrToolInspector.gateOutputs()`, reading the matcher hooks of the tool instance that runs: the outputs of §10 (per file for `matcherEntries` tools, else the digest or JSON arguments). Per-file digests hold only added lines, so a tool exposing `matcherSections` (multi-file edit modes) also gets each file's section of the call, patch grammar kept, under that file alone: a file the call deletes, moves or only removes lines from is judged there, and a file-scoped gate never sees a sibling file's text. A move destination is judged on what the move carries: in `apply_patch` the source's earlier operations and the move's own rows, not operations on the source path after the move; in hashline mode, which merges a file's sections before applying them, all of the source's sections. Paths resolve against the session's working directory as they do when the edit applies, so an absolute and a relative spelling name one source. When working out what an `apply_patch` move carries, and only then, a path that is not on disk also counts as any file whose path ends with it, since the edit may recover it to that file. An internal URL is also matched by the file its handler opens (`ProtocolHandler.openedNames`, which uses the path function of the handler's own resolver): decoded, without its `[path#TAG]` header, `@` marker and selector, with `//` and `/./` in its path reduced to `/`, and with a file the URL leaves out named. `skill://demo` and `skill://demo/SKILL.md` share both names, as do `memory://root` and `memory://root/memory_summary.md`; `agent://X/<json-path>` also matches as `agent://X`, and `cfg://a.b/save` as `cfg://a/b`. Write a glob for such files that way and with an `ssh` host in lower case, as in `ssh://prod/etc/*.ts`. Every built-in scheme says how its URLs are named, or that they match as written; the router refuses to start with one that does not. A scheme registered by a host or extension without `openedNames` matches as the decoded URL. A `vault://` URL matches under the name of every vault that holds the file, so `vault://_/x` and `vault:///x` also match as `vault://Work/x` while `Work` is the active vault, and the other way round. The gate asks the Obsidian CLI for these names, within its timeout, only for a `vault://` URL and a rule they could make match, and keeps the answer or the failure for 60 seconds; while the names cannot be found, such a rule counts as matching. The path (for `glob`, its `pattern` joined to it) of a `read`, `grep`, `glob`, `find`, `ast_grep` or `ast_edit` call matches as each file it can open: without its selector (`src/a.ts:1-2`), `?q=` query and archive member or database row, for each part of a path list (`README.md;src/a.ts`), and as the file a symlink leads to; a file whose whole name exists on disk is not read as a selector or a list. Some spellings are not resolved: on a remote, which alone knows the file, a `..` segment stays as written (it applies after symlinks there) and a symlink matches by its own path; a URL that a read or a search names matches as that URL, not as the local file behind it or the file a link in its path leads to (a `conflict://N` URL matches as both); a search of a directory or glob matches as that directory or glob, not as the files in it (an `ast_edit` also matches as the files it changes, see below); and a local path never matches a glob on an internal URL. A path that does not exist and that `read` recovers, to the one file in the workspace whose path ends with it or to the approved plan, also matches as that file; the gate searches for it only for a rule it could make match, and such a rule counts as matching when the search fails or runs out of time. A `read`, `grep`, `glob`, `find`, `ast_grep` or `ast_edit` call is judged once the earlier calls of its batch that it waits for itself have run, so a link they make is followed; that wait ends only with them or the call's abort, and `ttsr.gateTimeoutMs` starts after it. A glob that names the file itself, such as `**/a.ts`, covers the most spellings; a rule that has to cover every call should have no `globs`. `ssh://host/~/x` likewise matches as the home path it spells, not as the absolute one. Path scopes and `globs` match both the path the call names and the file the edit writes: with only `src/guarded.ts` on disk, an update of `guarded.ts` edits that file, so a gate scoped to `src/guarded.ts` covers the call, and the judge and the refusal are told which file it writes. A path that is a symlink, or goes through one, likewise also matches as the file it leads to, whether or not that file exists yet; a path with a `..` after a link (`link/../a.ts`) matches as the file beside the link and, except on Windows, as the one beside the directory the link leads to. When the working directory is itself reached through a link, a file in it matches by its path below that directory whichever way the call or a language server spells it. On Windows and macOS an existing file also matches in the letter case the disk has, however the call types it. A path that cannot be followed (a link loop, a directory that may not be searched) may lead to any file, so it matches every path scope and glob; so does, on Windows, a path outside the working directory when it or the working directory is on a network share, since a share can be a local directory under another name. A path an edit deletes or moves away matches as the entry that is removed: links in its directory are followed, and a link it names itself is judged as that link, since the file it leads to stays. An internal URL an edit names also matches as the local file behind it; a URL of a remote file has none. A `write` matches the same way, also as the archive or database whose member or row it writes, the file behind a URL, and each file a `conflict://` write resolves blocks in. An `astCondition` reads a member or row in the language of its own name, never of the archive or database that holds it. A call that changes several files under one name (`conflict://*`) is judged once per file, so an `astCondition` reads the content in each file's own language. The gate looks these files up once and hands the answer to the edit or write (`judgedTargets` in the tool context), which writes only to them and does not search again. A missing path that matches no file, or more than one, or whose search runs out of time, keeps only its own name in the gate, and the edit fails on it. The edit or write also fails, before writing anything, when a file is gone or a path leads to another file by the time it runs. When an extension re-registers `edit` or `write`, the gate judges the extension's call on its own arguments, and a call it delegates through `ctx.invokeTool` a second time, on the parameters and files the native tool gets. When no active `gate: before` rule is scoped to the edit tool, the edit does its own search. A section equal to its file's digest is not judged twice. Some calls write text to a file that their arguments do not hold: the rest of a moved file, a register a hashline edit pastes, a side of a conflict that a `conflict://` write names (`@ours`), an MCP resource Cursor's native frame downloads to a file, the files an `lsp` call changes, or any change in `magic` mode, where another model writes the text. A `condition` or `astCondition` cannot rule such a file out, so a rule on it goes to the judge as if it matched; an `astCondition` still never matches a file in an unsupported language. In `patch` mode the destination of a move gets the added lines and, like the source, the whole call. A `matcherEntries` tool without sections gets the whole call's arguments once more, whose paths are every file the call touches (`matcherPaths`, including moved-to paths). `TtsrManager.gateCandidates()` selects gate rules that pass scope, `globs`, and the `condition`/`astCondition` prefilter. There is no repeat policy: a refused call retried unchanged is judged again.
- A Cursor call that runs another tool than the one it is recorded as matches scopes by both names and is judged once for both. Cursor's native StrReplace and Write are recorded as `edit` and run `write`, so `tool:edit` and `tool:write` both cover them. The gate sees what is written, the whole new text of the file, so a `condition` can also match text the edit leaves as it was. Cursor reads the file before a StrReplace, and that read is gated as `read`: a rule that covers `read` too, such as one without a `scope`, judges the read and then the write, which costs two judge requests. A replacement Cursor sends as an MCP call (`StrReplace`, `search_replace`) runs `edit`, matches by that name too, and is judged as any other edit.
- Every built-in tool says which files its calls name (`openedPaths` or `matcherPaths`) and which earlier calls it waits for (`waitsFor` or `findTargets`), or is listed in `opened-paths.ts` as having no file argument; creating one that does neither throws. The files of an extension, MCP, RPC or custom tool are read from its arguments named `path`, `paths`, `*path` or `*paths`, a link among them also as the file it leads to; such a tool is never refused for declaring nothing. Besides the file tools above:
  - `lsp` matches as its `file`, both ends of a `rename_file` and the files in a `request` payload: each key and string in it counts as a `file:` URI or as a path, absolute or from the working directory, also when it names no file. A language server decides only during the call which further files a rename, a code action, the references of a `rename_file` or an edit it sends back change, and moving or deleting a directory takes along all files and links in it (a link counts as itself, not as what it leads to). Likewise a link that a `rename_file` names is matched as the link, with the links in its directory followed. The files are read from the disk before the edit runs, so an edit they cannot be told for is refused as a whole, whatever the globs of the rule: one that moves, replaces or deletes a link, or a directory with a link in it, and then makes more changes, one that moves files it created or moved itself, and one that writes below a file it replaces with a directory. The refusal asks to split the edit, and counts toward the stop rule like any other. Editing a file after creating or moving it is fine, and so is a `rename_file` of a directory with links. The gate judges those files too, before the edit that changes them is written, in one request per file type, so an `astCondition` reads each file in its own language. A file reached through a link matches by both paths, and the judge is shown where it leads (`realPath`). Where a file moves to is judged with the text the edit wrote to it before the move. It lists them only when a gate rule is scoped to `lsp`; a directory it then cannot list is not moved or deleted. Each edit is judged on its own, and a refusal keeps all of that edit from being written. An edit does not say which call it belongs to: while several calls run on one server, one that is sent back is judged for each of them, and a refusal fails them all. One that arrives when no such call runs any more, because it timed out, was aborted or has returned, is not applied. It does not undo what the call did before: a code action can carry an edit and a command, and when an edit the server sends back for the command is refused, the action's own edit stays and the server has run the command.
  - `ast_edit` on a directory or glob finds the files it changes while it runs. The gate judges them, with the text the rewrite takes out of each and the text it puts there, after the preview has found them and before the rewrite is staged, in one request per file type. A file only searched is not judged. A `condition` or `astCondition` is matched against the call with these changes, as JSON, and against each of these texts as it stands in the file, so it does not see the code around a replaced text; an `astCondition` also counts as matched when such a text does not parse on its own. A rule that covers the call by its paths and allows it is asked again about the files. The `resolve` that applies the rewrite is not matched by these files; it searches again, and writes nothing when it would make a change that was not judged or when the working directory changed since. Without a gate rule scoped to `ast_edit`, the apply does not check this.
  - `debug` matches as the `file` of a breakpoint, the `program` and the files in the `arguments` of a `custom_request`, which are found as in an `lsp` payload, relative paths also from the directory of a running debug session and from one the arguments name (`cwd`). `ask` matches as the local pictures its form opens (`<img src>`), `security_scan` as the paths it includes and reads, relative to the repository root, and the `output_root` of its preflight, `manage_skill` and `learn` as the `SKILL.md` they change, `generate_image` as its input images and `tts` as its output file and the `.mp3` and `.wav` files beside it, since the speech model that answers decides which one is written. `github` and `gitlab` match as `path`, which is a file of the remote repository, for `github` also without its line range (`src/a.ts:10-20`); a `gitlab` `ci_lint` matches as the local CI file it checks.
  - `bash`, `eval` and `task` name files only in the text of the command, code or prompt, which no path scope or `globs` matches: scope a rule to the tool and match the text with `condition`, or ask the judge.
  - A file matches by every path that following its links one at a time gives: with `current` a link to `releases/v2` and that one to `data/v2`, `current/a.ts` also matches as `releases/v2/a.ts` and `data/v2/a.ts`. A path that cannot be followed, or that has more than 256 such paths, matches every path scope and glob.
  - A glob in a path argument is followed through links up to its first wildcard: `link/*.ts` also matches below the directory `link` leads to, but `*/a.ts` not below a link the `*` matches.
  - A call an extension delegates through `ctx.invokeTool` is judged a second time only for `edit`, `write`, `lsp` and `ast_edit`; for `lsp` and `ast_edit`, the files they find while they run are judged as in a direct call.
- Where a handler accepts several names for one target, a gate on one of them covers the others:
  - `session://` by the whole id, for a unique prefix or another letter case of it.
  - `agent://` and `history://` by the agent's registered id, in any letter case; `agent://parent` is the caller's parent, and `history://current` the caller itself, also for `history://current/full` and `history://current/archive`. A rule on `history://current/archive` covers only the archive.
  - `issue://`, `pr://` and `mr://` with and without the default repository, with its name in any letter case (write a glob in lower case), without leading zeros and without the query.
    - The host counts as the one `gh` or `glab` asks: `www.github.com` and any other subdomain of github.com as `github.com`, `api.acme.ghe.com` as `acme.ghe.com`, `www.ghe.example.com` as `ghe.example.com`, and `www.gitlab.com` as `gitlab.com`. Write a glob with the second form; other hosts stay separate.
    - An `mr://` project also counts without a final `.git`, which the handler drops: a glob on `mr://gitlab.com/acme/widget/7` covers `mr://gitlab.com/acme/widget.git/7`. Write the glob without it.
    - `issue://` and `pr://` with one number cover each other, but not a diff or a list: GitHub numbers issues and pull requests in one sequence, and `issue://7` opens pull request 7.
    - Not resolved: without `GH_HOST`, a URL or glob without a host counts as github.com, even when `gh` is logged in to a single Enterprise host and asks that one; the old name of a renamed or moved repository, another alias or address of an Enterprise or self-managed host, and a host that glab's `api_host` or `GITLAB_API_HOST` sends elsewhere match as written; and the same item read with the `github` or `gitlab` tool, from its web page or by a shell command does not match these globs.
  - `git://<rev>` and `git://commit/<rev>`; `mcp://<uri>` and the resource's own URI.
  - `ssh://` with any percent-encoding of the user, host and path, with and without a final `/` or `/.`, and `ssh://root%40host` as `ssh://root@host` unless a configured host has that name. A glob spells a reserved character within a user or host as `%40`, `%3A`, `%2F` or `%25`.

  The gate looks up sessions, retained transcripts, default repositories and configured hosts only for a rule on that scheme (or a glob without `/`), within its timeout. When the lookup of a default repository fails, also outside a git repository or without a remote that `gh` or `glab` knows, a rule counts as matching a URL without a repository if its glob could match a name of that URL, whose last segment is known: `**/7` for `issue://7`, but not `*.ts`. `issue://7` can still open an issue there, of the repository `GH_REPO` names. A URL with a repository then also matches a glob without one. In a call that names several files, a lookup that fails for one of them does not make a rule match that only another one could. Not resolved: `agent://all` matches as itself, not as each agent it reaches; two revisions that lead to one commit match as written; and so does a `proc://` or `vault://` operation that picks its own target.
- An `ssh://` URL without a port and one with the default port 22 match as each other, even when the SSH configuration gives the host another port: a glob on `ssh://prod/etc/*.ts` covers `ssh://prod:22/etc/a.ts`, and the other way round. What only the SSH configuration or the network knows is not resolved: a user or another port that SSH would pick for the host anyway (`ssh://root@prod/…`, `ssh://prod:2222/…`), and another alias or address of the same host, match as written. A glob that has to cover them leaves the host open, as in `**/etc/*.ts`.
- The judge is the same as §10 (`ttsr.judge`, `judge` role, purpose `ttsr`, cost cap). Each output with candidates gets one request for the rules that are decided at once. Rules that wait for an `astCondition` match or a file name are asked about in groups as they become ready: one request once all are, or 50 ms after the first one while others are still waiting, so a slow lookup or grammar never uses up another rule's time. That is one request more in the normal case, and at most one more for each waiting rule. A rule that becomes ready less than 50 ms before the timeout while others are still waiting is left to its `onJudgeError`. A yes-probability ≥ 0.7 refuses. Rules match the arguments that run, but the judge is shown them with configured secrets masked. A refusal holds for the whole call, whichever file it is about: it waits only for the answers to requests sent before it, not for rules that are still undecided, and nothing more is asked after it. Of several refusals, the one asked about first is reported: the rules decided at once in output order, then the groups as they were sent, each in rule order.
- Each request carries at most the first 32,000 Jev tokens of the output (§10). A yes about that prefix still refuses; otherwise a gate does not count a cut output as judged, and the candidate's `onJudgeError` decides it as below.
- The wait is bounded by `ttsr.gateTimeoutMs` (default 10000 ms), read from the operator layers only, and by the call's abort signal. The timeout covers prefiltering too: a rule whose `astCondition` is still undecided then (a grammar download can take minutes) is left to its `onJudgeError`, while the other rules are judged without waiting for it. When that grammar cannot be installed or loaded at all, the rule goes to the judge as if its `astCondition` matched, and `onJudgeError` decides if the judge gives no answer; a file in a language `astCondition` does not support still never matches. An abort at any point of the gate, including candidate prefiltering (an `astCondition` match is asynchronous) and a rule decided without a judge, rejects without a verdict: the call neither runs nor is refused, emits no `ttsr_triggered`, and does not count toward the stop rule.
- Only that timeout is operator-only. `ttsr.enabled`, `ttsr.judge`, `ttsr.disabledRules` and the judge model come from merged settings, so a project layer can still turn a gate or its judge off.
- When the judge is off, fails, times out, returns no number or one outside 0..1, or could read only a prefix of the output, each candidate's `onJudgeError` decides: `allow` (default) logs a warning and runs the call, `block` refuses it. A session whose gate rules have no judge logs a warning at startup.

### Command probes (`command`)

A gate rule can run a shell command instead of asking the judge:

```yaml
---
condition: rm\s
command: ~/.omp/agent/rules/check-rm.sh
gate: before
onJudgeError: block
scope: tool:bash
---
Never delete files outside the working directory; ask the user first.
```

- The rule needs `gate: before` and a `condition` or `astCondition` prefilter; without either, loading logs a warning and does not register the rule, so a probe never runs on every call. With both `command` and `question`, loading warns and the `command` decides; the judge is not asked.
- Only user-level rules may run a command. A rule whose source is project-level (`_source.level: "project"`, e.g. `.omp/rules/`, `.agent/rules/`, `.agents/rules/` or any other rule file inside the checkout) logs a warning and is not registered, so a repository's own rule files cannot run a probe. `question` rules have no such check: they only ask the judge.
- A user-level command gate keeps its name: a project rule with the same name does not replace it, as it would any other user rule. `ttsr.disabledRules` and `ttsr.enabled` can still turn it off from project settings.
- The probe runs in the session cwd, i.e. inside whatever checkout is open. Point `command` at an absolute or home-anchored script, as in the example above; a relative path such as `./scripts/check-rm.sh`, or any script inside the checkout, runs repository-supplied code with the user's privileges.
- `TtsrCoordinator.gateToolCall()` runs the probe at the same point as the judge (after approval, inside the tool guard), once per call however many of the call's outputs the rule covers, alongside any judged gates. It is spawned directly through the user's shell (`getShellConfig()` from the operator layers: `shellPath`, else bash/zsh/sh on Unix and Git Bash, then `cmd.exe`, on Windows) with that shell's command arguments (`-l -c`, `-c` under `PI_BASH_NO_LOGIN`, `/d /s /c` for `cmd.exe`, `-Command` for PowerShell) and spawn environment, in the session cwd. Write the command for that shell. A project's own `shellPath` setting is ignored here. With no `shellPath` in the operator layers, the shell is found through environment variables (`SHELL` on Unix), and a project `.env` can fill in one that omp was started without; set `shellPath` in your own config to rule that out.
- Contract: stdin carries one JSON object, `{"tool": "<name the model called the tool by>", "toolCallId": "<id>", "arguments": { ... }}`, the arguments that will run. `arguments` is a string when the call passes a bare string, as an eval cell can to `ask`. Exit 0 runs the call; any other exit refuses it with the rule body (`ttsr-gate-refused.md`). The exit is the shell's own: a background process the command leaves running neither delays nor changes the verdict, and is killed once the shell exits. Stdout is ignored; when the command refuses the call or does not finish, the last 2,000 characters of its stderr are logged at debug level.
- An edit or write that will change files its arguments do not name (a missing path recovered to the one file it can mean, a symlink, the archive or database holding a member or row, or the file behind a URL) adds `"writes": ["<file>"]`: those files, relative to the session cwd when inside it. An edit an extension hands to the native `edit` tool is probed again on the arguments the native tool gets, under an id of its own that starts with the id of the extension's call (`<id>:invoke:<depth>:<n>`).
- An `lsp` call is probed again on the files the language server changes, before they are written, and an `ast_edit` call on the files its preview found, before the rewrite is staged, under the same id: `arguments` then also holds `"changes": [{"path": "<file>", "removed": ["<old text>"], "text": ["<new text>"], "moved": true, "realPath": "<file the path leads to>"}]`, each field but `path` only when it applies. The text an `lsp` edit removes is not known, so it has no `removed` and a `condition` does not rule out such a file; `globs` do. An `lsp` or `ast_edit` call waits for the earlier calls of its message before it starts when a command rule is scoped to it.
- Cursor's native MCP resource read, downloaded to a file or not, reaches the gate without a call id, so its `toolCallId` is always `cursor:read_mcp_resource`, with `read_mcp_resource` as `tool`, also for a rule scoped to `write`.
- Cursor's native StrReplace and Write give `edit` as `tool`, also for a rule scoped to `write`, with the arguments of the `write` they run: `path` and `content`, the whole new text of the file.
- The probe starts only after every earlier call of the same message has finished, commands the gated call would otherwise run beside included, so it sees what they changed. Later calls do not wait for the probe: a later command of the same message can run beside it and change the checked state after the probe has read it and before the gated call runs. The wait for earlier calls holds for bridged calls too: a call from an eval cell waits for the calls before the cell's own call, and a call Cursor runs for those the run issued before it; if the Cursor run ends during that wait, the call does not run. Calls no command rule matches do not wait for this. A call that makes further calls must not hold what an earlier call needs to finish while such a call waits, so eval cells of a Cursor run start one after another, as cells of one message do elsewhere. While the session has a command rule or a gate that covers `edit` or `write`, an eval cell starts only after every earlier call of its message or Cursor run: an earlier `task` whose subagent calls a kernel-defined tool may need the kernel the cell would hold. A kernel-defined tool a subagent calls likewise starts only after the earlier calls of its message while the session that defined it has such a rule.
- A probe that still waits for those calls when another rule refuses the call never starts, whichever file either is about.
- `ttsr.gateTimeoutMs` bounds the probe from the end of that wait, and the call's abort signal (for a call Cursor runs, the cancel of its turn) ends both, and the call does not run; the probe's process tree is killed when either fires. A descendant that outlives its parent in a process group or session of its own (a daemon, or a job started under `timeout` or `set -m`) is not reached, here or after the shell exits. Only a probe that times out, or whose shell cannot be resolved or spawned, is decided by `onJudgeError` (`allow` by default), like an unanswered judge; once the shell starts, a missing or non-executable probe script is a nonzero exit and a normal refusal.
- The agent never authors the probe: it runs with the user's privileges on every matching call, including calls the user approved. Keep it read-only; any side effect it has is the rule author's.

### Refusal

- The refusal is rendered with `ttsr-gate-refused.md` (rule name, path, the refused call, and the rule body) and thrown by the wrapper, so the call ends as a tool error without running.
- It emits `ttsr_triggered` for the rule. Nothing is persisted and no injection record is written, so a later call is gated the same way.
- `ttsr.enabled: false` registers no rules, so no gates run.
