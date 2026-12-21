# Changelog

## [Unreleased]

### Added

- `/login fireworks-nexus` signs in to a Fireworks Nexus plan, and `omp usage` shows its 5-hour and monthly limits ([#23851](https://github.com/can1357/oh-my-pi/pull/23851) by [@eggpeat](https://github.com/eggpeat)).

## [19.8.9] - 2026-12-22

### Added

- Added `thinkingTitles` to show short, live titles of what Claude is working on instead of thinking summaries.
- Stencil now supports image generation and editing with `xai/grok-imagine-image-2.0` and `xai/grok-imagine-image`, using up to five reference images.
- `video_read` results can now include a `note` after the frames to give the model additional context, such as why the audio is missing ([#23848](https://github.com/can1357/oh-my-pi/pull/23848) by [@camjac251](https://github.com/camjac251)).

### Changed

- Strict tools on Claude Opus 5.6 and Sonnet 5.6 no longer have the optional and union parameter limits imposed on earlier models.

### Fixed

- Fixed HTTP 422 errors in Gemini Decision on OpenRouter when question IDs contain characters such as `/` or `:`, or when images accompany structured state.
- System One now reports provider refusals as refusals rather than malformed responses.
- Fixed Claude Opus 5.6 and Sonnet 5.6 requests timing out during long reasoning, and fixed Amazon Bedrock requests using medium effort when thinking was disabled.
- Gemini now honors the selected Google service tier when using a thinking budget. Turning reasoning off now disables thinking in Ollama and Devin without dropping chats that still have an unused persistent setting ([#23536](https://github.com/can1357/oh-my-pi/pull/23536) by [@eggpeat](https://github.com/eggpeat)).
- Claude prompt-cache keepalive now stops when you close or switch sessions, disable keepalive, or abort a stream. It also stops after stream failures or an hour of inactivity on a stalled stream ([#23608](https://github.com/can1357/oh-my-pi/pull/23608) by [@eggpeat](https://github.com/eggpeat)).
- Removing a Claude account during credential selection no longer transfers its quota block or Fast-mode refusal to a healthy account. Fast requests also check other accounts if the only confirmed Fast-capable account becomes blocked during a usage check ([#23578](https://github.com/can1357/oh-my-pi/pull/23578) by [@eggpeat](https://github.com/eggpeat)).
- Fixed MCP tool calls being rejected when schema rules in `pattern` or `patternProperties` use Unicode escapes such as `\p{L}` ([#23838](https://github.com/can1357/oh-my-pi/issues/23838)).
- Neuralwatt usage reports now show daily free energy and its 14-day history, subscription energy, API credits, and the current month's metered cost ([#23831](https://github.com/can1357/oh-my-pi/pull/23831) by [@dany-on-demand](https://github.com/dany-on-demand)).

## [19.8.8] - 2026-12-21

### Fixed

- Claude Opus 5.6 and Sonnet 5.6 replies that end with `schema_enforcement_failed` are now treated as failed and retried instead of being accepted with invalid tool input
### Fixed

- The Responses refused-reasoning retry also recognizes "encrypted reasoning was created for a different account or model", the 400 a gateway in front of Bedrock Mantle serves for a blob issued under the same live model. The turn retries once without the refused blobs ([#12612](https://github.com/can1357/oh-my-pi/pull/12612) by [@nick-maderight](https://github.com/nick-maderight))

## [19.8.7] - 2026-12-21

### Changed

- Reduced preparation time for Anthropic requests with large, nested tool arguments ([#23037](https://github.com/can1357/oh-my-pi/pull/23037) by [@itskaism](https://github.com/itskaism)).
- Reduced CPU usage when streaming custom tools with Lark grammars in OpenAI Responses and Codex ([#23023](https://github.com/can1357/oh-my-pi/pull/23023) by [@itskaism](https://github.com/itskaism)).
- Antigravity CLI now checks saved checkpoints faster after edits to long conversations ([#23008](https://github.com/can1357/oh-my-pi/pull/23008) by [@itskaism](https://github.com/itskaism)).

### Fixed

- Fixed SubQ encrypted reasoning traces being lost, duplicated, displayed as plain reasoning, or attributed to another model. The auth gateway now returns them as opaque `thinking_blocks` in both streaming and non-streaming responses and preserves them for SubQ across turns. Long traces also stream more efficiently ([#23704](https://github.com/can1357/oh-my-pi/pull/23704) by [@RONNCC](https://github.com/RONNCC)).
- Fixed Antigravity CLI replaying the transcript after compacting tool results. The live conversation now continues in place ([#23782](https://github.com/can1357/oh-my-pi/pull/23782) by [@eggpeat](https://github.com/eggpeat)).
- Fixed `omp usage` occasionally showing rate limits for the wrong OAuth credential after switching credentials ([#23636](https://github.com/can1357/oh-my-pi/issues/23636)).
- OpenAI-compatible Chat Completions, Responses, and Azure providers now return HTTP 429 immediately when `Retry-After` exceeds `retry.maxDelayMs`, so retry and `retry.fallbackChains` policies can take over ([#23550](https://github.com/can1357/oh-my-pi/issues/23550)).
- Fixed HTTP 400 errors when Mistral sessions continued a reasoning loop ([#23096](https://github.com/can1357/oh-my-pi/issues/23096)).
- Provider usage checks and GitHub Copilot billing-mode detection now respect the configured provider proxy ([#22706](https://github.com/can1357/oh-my-pi/pull/22706) by [@iamSmallY](https://github.com/iamSmallY)).
- Fixed Anthropic tool-call replay dropping literal `__proto__` keys from tool arguments containing malformed text ([#23037](https://github.com/can1357/oh-my-pi/pull/23037) by [@itskaism](https://github.com/itskaism)).

## [19.8.5] - 2026-12-20

### Changed

- OpenAI GPT-5.6+ requests cache the tools and static system prompt as one head that every session, subagent and fork reads, and no longer send a per-session `prompt_cache_key`, which kept sessions from reading each other's cached prompt.
- `cacheRetention: "long"` on OpenAI GPT-5.6+ now keeps only that system-prompt head for 12 hours. Conversation writes stay at the 30-minute rate instead of the 12-hour rate, which costs twice as much.

### Fixed

- Fixed Google AI Ultra showing an upgrade-your-subscription error when Google requires account verification; the error now keeps Google's verification link ([#23483](https://github.com/can1357/oh-my-pi/issues/23483)).
- Fixed relay errors reading `upstream_http2_stream_error: Upstream HTTP/2 stream failed` ending the turn; they now auto-retry. Codex turns cut by a gateway's `upstream_stream_truncated` error event now retry instead of failing outright ([#23444](https://github.com/can1357/oh-my-pi/issues/23444), [#23487](https://github.com/can1357/oh-my-pi/issues/23487)).
- Fixed in-band tool calls stopping after one is refused as incomplete. The refused call and its parse error are now shown to the model as written, without a zero-width space after `<` that the model previously copied into later calls ([#23472](https://github.com/can1357/oh-my-pi/issues/23472)).

## [19.8.3] - 2026-12-19

### Breaking Changes

- Removed the Factory Droid provider (`factory-droid`) after Factory began rejecting requests that declare omp’s built-in tools. This removes device-code login, the `factory-droid-agent` transport, image generation, and usage reporting for that provider ([#23382](https://github.com/can1357/oh-my-pi/pull/23382) by [@Xytronix](https://github.com/Xytronix)).
- Removed the `geminiNativeContent` provider payload and the `disableServerSideFallback`, `omitClaudeCodeAppHeaders`, and `omitStainlessTimeoutHeader` stream options. OAuth credentials no longer include `inferenceRegion` or `activeOrganizationId`; `OAuthRequestIdentity` and `CompletionProbeCredential` no longer include `orgId` or `region`, and `OAuthAccess` no longer includes `region` ([#23382](https://github.com/can1357/oh-my-pi/pull/23382) by [@Xytronix](https://github.com/Xytronix)).
- Removed the `normalizeSchemaForFactoryDroid`, `mapStopReasonString`, `FunctionCallOrder`, `GoogleTextBlocks`, `googleStreamChunkError`, `extractGoogleErrorMessage`, `parseImageApiResponse`, and `shouldStripThinkingHistory` exports ([#23382](https://github.com/can1357/oh-my-pi/pull/23382) by [@Xytronix](https://github.com/Xytronix)).

### Added

- Added the `subq-systemone` judgment API for SubQ Snap, with image inputs in `{ mediaType, base64 }` format. A `systemone` probe validates API keys even when the provider’s model list is public ([#21959](https://github.com/can1357/oh-my-pi/pull/21959) by [@pbondoer](https://github.com/pbondoer), [#22535](https://github.com/can1357/oh-my-pi/pull/22535) by [@abilliontokens](https://github.com/abilliontokens)).
- Pi-native providers can opt into `deltaTunnel` to upload only what changed since the previous session turn. Usage attribution is preserved, and requests fall back to HTTP if the gateway does not support the tunnel.
- Added `Tool.editPayload` so tools that accept free-form edits can show models examples of edit headers without copied headers being interpreted as edit instructions.

### Fixed

- SubQ Savant no longer displays encrypted reasoning traces as thinking text, while preserving reasoning context across turns ([#22535](https://github.com/can1357/oh-my-pi/pull/22535) by [@abilliontokens](https://github.com/abilliontokens)).
- Chat Completions streams now retry when the provider reports a `server_error` mid-turn instead of ending the session.
- Requests without tool-call markup to escape no longer insert zero-width spaces into system prompts or replayed edit calls.
- Auth gateway Responses streams no longer repeat large Gemini thought signatures in tool argument updates, and completed responses preserve the tool call item IDs used during streaming.
- Cache replays now honor the Responses minimum output limit and keep adaptive thinking within the replay budget ([#23347](https://github.com/can1357/oh-my-pi/pull/23347) by [@ryanskidmore](https://github.com/ryanskidmore)).
- LiteLLM streams now report the proxy’s per-request cost even for routing aliases without a fixed price ([#23254](https://github.com/can1357/oh-my-pi/issues/23254), [#23274](https://github.com/can1357/oh-my-pi/pull/23274) by [@J4ck1e2000](https://github.com/J4ck1e2000)).
- Anthropic-compatible models now expose the Fast toggle for aliases that resolve to first-party models, but not for models explicitly marked `firstPartyProvider: false` or models that always use Fast ([#23207](https://github.com/can1357/oh-my-pi/pull/23207) by [@pasquale95](https://github.com/pasquale95)).
- Rejecting a concurrent request on the same Antigravity CLI session no longer triggers an idle shutdown that interrupts the active request ([#19391](https://github.com/can1357/oh-my-pi/pull/19391) by [@eggpeat](https://github.com/eggpeat)).
- Fixed the README quick start and examples so they use the published catalog APIs and available bundled models ([#19192](https://github.com/can1357/oh-my-pi/pull/19192) by [@eggpeat](https://github.com/eggpeat))
- Built-in provider streams now report the cancellation reason a caller supplied (such as "Interrupted by user") instead of a generic abort message; a bare cancellation still reports `Request was aborted` ([#20644](https://github.com/can1357/oh-my-pi/pull/20644) by [@eggpeat](https://github.com/eggpeat))
- Antigravity CLI reports an oversized conversation replay as a context-overflow error, so automatic compaction starts instead of the turn failing ([#23376](https://github.com/can1357/oh-my-pi/pull/23376) by [@eggpeat](https://github.com/eggpeat))
- Antigravity CLI side requests (composer predictions, recaps) stop their `agy` process and delete their forked conversation as soon as they finish, instead of lingering until the idle stop and the conversation sweep ([#22085](https://github.com/can1357/oh-my-pi/pull/22085) by [@eggpeat](https://github.com/eggpeat))

## [19.8.2] - 2026-12-18

### Added

- Check Spotlight access through the auth gateway with `GET /v1/spotlight` without running a ranking.

### Changed

- Malformed DeepSeek tool calls now appear as failed calls that name the tool, rather than prompting a retry. When `StreamOptions.textToolCalls` is disabled, all text-based tool calls are reported as failures and none are executed.
- DeepSeek chat-template tokens are now stripped from replies on all hosts while remaining visible in inline code.

### Fixed

- Text-based tool calling no longer executes tool-call or edit syntax quoted from files, web pages, or messages, including with DeepSeek, Kimi K2, and Qwen on Ollama. DeepSeek tool-call markup in fenced code blocks stays visible, and file rewrites preserve the original text.
- When using a third-party model endpoint, reasoning tags such as `<think>` quoted from files, web pages, or messages no longer hide the rest of the reply.
- The status-line `usage` segment, the `/usage` active-account marker, and rate-limit reset lookups now use the quota reported by the Stencil (omp pass) OAuth account ([#23317](https://github.com/can1357/oh-my-pi/issues/23317)).

### Removed

- DeepSeek tool-call markup is no longer stripped from structured tool-call arguments or reasoning output.

## [19.8.1] - 2026-12-18

### Fixed

- xAI-compatible models quarantine tools whose object-typed root still carries an object-branch `anyOf`/`oneOf`, instead of failing the whole turn with HTTP 400 ([#23277](https://github.com/can1357/oh-my-pi/issues/23277), [#23308](https://github.com/can1357/oh-my-pi/pull/23308) by [@azharpratama](https://github.com/azharpratama)).
- Fixed Antigravity CLI steering giving up after the 5s cancellation timeout while the previous model call settles; steer acceptance now has its own 120s timeout ([#23238](https://github.com/can1357/oh-my-pi/pull/23238) by [@koeria](https://github.com/koeria))
- Native judges now reject a yes/no probability outside 0 to 1, so the judgment falls back to the next judge instead of returning and caching it ([#23231](https://github.com/can1357/oh-my-pi/pull/23231) by [@Xytronix](https://github.com/Xytronix)).
- A rejected native judgment response now reports the usage its provider billed through `onPartialUsage`, including a failing chunk of a split judgment ([#23231](https://github.com/can1357/oh-my-pi/pull/23231) by [@Xytronix](https://github.com/Xytronix)).
- Fixed tool calls failing with "expected string, received function" when they omit an optional argument named like a built-in object member such as `toString` or `constructor` ([#23293](https://github.com/can1357/oh-my-pi/issues/23293)).
- Fixed a crash when a session reused a saved OAuth login with no refresh token ([#22630](https://github.com/can1357/oh-my-pi/issues/22630), [#23275](https://github.com/can1357/oh-my-pi/pull/23275) by [@J4ck1e2000](https://github.com/J4ck1e2000)).
- Fixed `/login otari` opening a stale API keys page and suggesting the old `tk_` key prefix; it now opens `app.otari.ai/keys` and shows `otk_v1_...` ([#23306](https://github.com/can1357/oh-my-pi/pull/23306) by [@koeria](https://github.com/koeria))
- Codex streaming quota errors now preserve the reset time so `retry.waitForUsageReset` can resume an interrupted turn even when cached usage still shows quota remaining ([#23252](https://github.com/can1357/oh-my-pi/pull/23252) by [@SAKANA-MOONLIGHT](https://github.com/SAKANA-MOONLIGHT)).
- LiteLLM chat streams now record the gateway's reported cost for dynamically routed models, including free requests ([#23254](https://github.com/can1357/oh-my-pi/issues/23254), [#23279](https://github.com/can1357/oh-my-pi/pull/23279) by [@callmejie6](https://github.com/callmejie6)).

## [19.8.0] - 2026-12-17

### Added

- Added the `stencil-systemone` API for Stencil Cloud judgments at `/v1/systemone`, with image inputs sent as OpenRouter media parts.
- Chat Completions now supports WAV and MP3 attachments from prompts and tool results when the model accepts audio.
- Added omp pass usage tracking for the `stencil` provider. The 5-hour and weekly usage windows update from inference responses and periodic checks that follow Stencil Cloud’s refresh interval.
- Added a beta WebSocket delta tunnel for the `stencil` provider’s omp pass. Enable it with the `deltaTunnel` stream option to upload only what changed after the first request in a session. The tunnel uses Stencil bearer authentication at `/v1/tunnel` on Stencil Cloud and is also available through `omp auth-gateway` at `GET /v1/tunnel`.

### Changed

- The auth gateway now forwards `/v1/spotlight` requests to the Stencil Cloud instance configured by `STENCIL_CLOUD_URL`.

### Fixed

- `/fast` and `/ultrafast` now switch to an eligible account before falling back to standard speed while account checks are pending. Concurrent Fast refusals no longer disable the selected speed setting.
- OpenAI Codex requests over WebSocket now fail after the pong timeout (60 seconds by default) if the connection stops responding to pings, instead of hanging indefinitely.

## [19.7.1] - 2026-12-17

### Added

- Added the `xiaomi-tts` speech API for Xiaomi MiMo text-to-speech ([#22940](https://github.com/can1357/oh-my-pi/pull/22940) by [@Golden0Voyager](https://github.com/Golden0Voyager)).
- Antigravity CLI now checks daily for saved conversations that have been idle for 14 days and deletes them. To disable this cleanup, call `configureAgyConversationSweep(false)` from `providers/antigravity-cli/conversation-store`.
- Managed `agy` updates now free disk space by removing downloaded releases older than the previous version.

### Fixed

- Antigravity CLI now resumes saved conversations after an account rotation or restart, even when the conversation exceeds agy's roughly 150 KB replay limit.
- Fixed Antigravity CLI turns failing when tool call notifications arrive late.
- OpenAI usage-policy refusals now end the request without retrying, even when a gateway reports them as a 5xx error ([#23151](https://github.com/can1357/oh-my-pi/pull/23151) by [@Xytronix](https://github.com/Xytronix)).
- Fixed Z.ai Coding Plan sign-in after Z.ai retired its API key-copy endpoint. Sign-in now uses short-lived project tokens that renew automatically ([#22712](https://github.com/can1357/oh-my-pi/pull/22712) by [@rico-vz](https://github.com/rico-vz)).

## [19.7.0] - 2026-12-15

### Added

- GPT-5.4 and later on OpenAI and OpenCode Go can enable tools mid-conversation without invalidating the cached prompt prefix or losing earlier reasoning. Disabled tools remain declared until compaction. Endpoints that reject incremental tool declarations fall back to standard declarations for the rest of the session.
- Gemini 3 and later on Vertex AI and Google AI Ultra can stream tool-call arguments as they are generated. Enable `streamFunctionCallArguments` to see progress on large calls; it is off by default because long streamed calls are more likely to fail as malformed.

### Changed

- Custom grammar tools on OpenAI Responses and Codex accept a trailing `*** End Patch` line and strip it from live previews and final tool input unless the grammar explicitly includes it.

### Fixed

- OpenAI Codex now cuts off and retries tool calls that repeat the same lines instead of letting them exhaust the model’s output budget.
- Slow or unreachable quota endpoints no longer delay model requests. Credential selection uses the last known quota while reports refresh in the background.
- Google AI Ultra now retries malformed Gemini tool calls with a corrective reminder and shows the provider’s reason if the turn still fails. Gemini no longer carries unparseable calls or their “not executed” results into later turns.
- When an Anthropic API key runs out of credit, requests can switch to another key or a configured usage-limit fallback instead of stopping on HTTP 400 ([#22952](https://github.com/can1357/oh-my-pi/issues/22952)).
- Reduced Claude prompt-cache invalidations in conversations with more than 20 images by keeping previously downscaled images at a consistent size.
- Reduced prompt-cache invalidations on models that require a thinking block on every turn, such as DeepSeek through an Anthropic-compatible endpoint, by preserving the placeholder for turns without reasoning.

## [19.6.1] - 2026-12-14

### Fixed

- Fixed transient errors marked with `x-should-retry: false` so they skip retries on the same model and proceed directly to the fallback chain, or end the turn if no fallback is available ([#22735](https://github.com/can1357/oh-my-pi/issues/22735)).

## [19.6.0] - 2026-12-12

### Added

- Codex requests and the OpenAI-compatible gateway now accept `persistent` reasoning on supported models such as GPT-6.3 Astra.
- Native judges answer through GitHub Copilot decision models with the stored Copilot login, on each credential's own plan or enterprise host, honoring `COPILOT_INTEGRATION_ID` ([#22722](https://github.com/can1357/oh-my-pi/pull/22722) by [@Xytronix](https://github.com/Xytronix))

### Changed

- Google AI Ultra usage now reports one shared monthly allowance per account, with each model's share of usage.
- `resolveModelServiceTier` degrades an `ultrafast` family selection to `priority` on a model that cannot send Ultrafast but realizes Fast
