# Changelog

## [Unreleased]

### Fixed

- Codex usage now distinguishes a missing cache-read count from a reported zero ([#23211](https://github.com/can1357/oh-my-pi/pull/23211) by [@will-bogusz](https://github.com/will-bogusz))
- Codex now retries gateway `upstream_stream_break` failures before output is delivered instead of stopping the turn ([#24654](https://github.com/can1357/oh-my-pi/pull/24654) by [@nakayama-shizuno](https://github.com/nakayama-shizuno)).
- Streaming large tool calls with the Google Interactions provider no longer re-parses the growing arguments on every chunk, so long `write` and `edit` calls stay responsive ([#24639](https://github.com/can1357/oh-my-pi/pull/24639) by [@eggpeat](https://github.com/eggpeat))
- A first Antigravity CLI request no longer fails with a setup timeout while a slow managed download is still progressing; the download now runs outside the ACP setup deadline and the deadline still applies to spawning and initializing the CLI ([#24637](https://github.com/can1357/oh-my-pi/pull/24637) by [@eggpeat](https://github.com/eggpeat)).
- HTTP error messages keep the correct `type=`, `param=`, and `code=` labels when some fields are missing ([#24521](https://github.com/can1357/oh-my-pi/pull/24521) by [@eggpeat](https://github.com/eggpeat))
- Fixed Antigravity CLI follow-up side requests failing on the 150,000-byte replay limit when an earlier side chat was deleted ([#24455](https://github.com/can1357/oh-my-pi/pull/24455) by [@eggpeat](https://github.com/eggpeat))
- `streamSimple` and `completeSimple` now forward `fallbackCreditRedemption`, Responses `include` fields, and `providerRetryWait`, and mask fallback-credit tokens in saved HTTP diagnostics ([#23809](https://github.com/can1357/oh-my-pi/pull/23809) by [@eggpeat](https://github.com/eggpeat))
- `omp usage invalidate` and other usage refreshes no longer drop a provider's saved usage while its usage endpoint is rate limited: nothing could be fetched to replace it, so its accounts showed no usage until the limit lifted, up to an hour for Claude. The refresh is applied to all of its accounts once the limit lifts. ([#23727](https://github.com/can1357/oh-my-pi/pull/23727) by [@baekjosh](https://github.com/baekjosh))
- Fixed Antigravity CLI sign-in on macOS, which failed after a successful Google sign-in and replaced your existing agy sign-in ([#23996](https://github.com/can1357/oh-my-pi/pull/23996) by [@shryu1994](https://github.com/shryu1994)).
- Fixed Kiro Builder ID logins failing model discovery and usage with `HTTP 400` ("Invalid profileArn"); run `/login kiro` again to store the Builder ID profile ([#23637](https://github.com/can1357/oh-my-pi/issues/23637)).
- Fixed large delta tunnel uploads stalling other turns during compression or decompression, and gateway sockets staying open when a request fails to decode during shutdown ([#23819](https://github.com/can1357/oh-my-pi/pull/23819) by [@joshrzemien](https://github.com/joshrzemien)).
- QwenCloud Token Plan login rejects malformed quota Cookies and usage reporting logs re-login guidance for malformed stored Cookies ([#24002](https://github.com/can1357/oh-my-pi/pull/24002) by [@sincerefly](https://github.com/sincerefly)).
- Fixed `textVerbosity` not reaching the model through the auth gateway for both ordinary and scoped pi-native callers ([#23818](https://github.com/can1357/oh-my-pi/pull/23818) by [@joshrzemien](https://github.com/joshrzemien)).
- Fixed tool calls the output limit cut running through the auth gateway's Responses endpoint: a cut function call or custom call such as `apply_patch` now ends the turn with `length` ([#23460](https://github.com/can1357/oh-my-pi/pull/23460) by [@sjawhar](https://github.com/sjawhar)).
- `transport: pi-native` delta tunnel upgrades now forward configured provider `headers` (matching HTTP `POST /v1/pi/stream`), and multiple `pi-native` providers sharing one gateway URL within a session keep separate tunnel sockets so switching providers does not discard each other's delta anchors ([#23391](https://github.com/can1357/oh-my-pi/pull/23391) by [@joshrzemien](https://github.com/joshrzemien)).
- Fixed Codex WebSocket connections reusing a prewarmed socket on the wrong prompt-cache route ([#23836](https://github.com/can1357/oh-my-pi/pull/23836) by [@shoucandanghehe](https://github.com/shoucandanghehe)).
- Switching from Fireworks Nexus Auto to a pinned model keeps the reasoning of turns that same model served, and Auto reports the served model under its public name (`kimi-k3.1-pro`, not `kimi-k3p1-pro`) ([#24574](https://github.com/can1357/oh-my-pi/pull/24574) by [@eggpeat](https://github.com/eggpeat)).
- The auth gateway's `/v1/responses` now honors structured `text.format` (`json_schema`/`json_object`) on OpenAI Responses, Azure, Codex and Chat Completions upstreams, and returns 400 for upstreams that cannot, instead of silently returning free text. `/v1/chat/completions` `response_format` now also reaches Responses, Azure and Codex upstreams ([#24499](https://github.com/can1357/oh-my-pi/issues/24499))
- Scoped auth-gateway clients can no longer use a caller-supplied service tier to select a different credential ([#24196](https://github.com/can1357/oh-my-pi/pull/24196) by [@eggpeat](https://github.com/eggpeat)).
- Claude models behind OpenAI-compatible gateways no longer get stuck on `Invalid signature in thinking block` after the system prompt, tools or earlier messages change: thinking from the refused message on is dropped and the request is retried, as on direct Anthropic and Bedrock connections ([#24119](https://github.com/can1357/oh-my-pi/pull/24119) by [@nopnoppwn](https://github.com/nopnoppwn)).
- Fixed a reply that repeats one tool call until the output limit. The loop guard now cuts it after 16 identical calls in a row and continues the turn ([#24320](https://github.com/can1357/oh-my-pi/pull/24320) by [@nick-maderight](https://github.com/nick-maderight))
- Antigravity CLI now continues the live conversation after shake shortens a long earlier message, instead of replaying the whole chat and possibly failing on the replay size limit ([#24174](https://github.com/can1357/oh-my-pi/pull/24174) by [@eggpeat](https://github.com/eggpeat)).
- Fixed Antigravity CLI failing with an oversized-replay error after local history elisions instead of restoring a recorded checkpoint ([#24220](https://github.com/can1357/oh-my-pi/pull/24220) by [@eggpeat](https://github.com/eggpeat))
- Fixed Antigravity CLI sign-in errors so expired credentials are refreshed or rotated instead of failing immediately ([#24172](https://github.com/can1357/oh-my-pi/pull/24172) by [@eggpeat](https://github.com/eggpeat)).
- Fixed the 21st image in a Claude conversation shrinking earlier images over 2,000 px, which re-billed the conversation at uncached rates ([#24267](https://github.com/can1357/oh-my-pi/pull/24267) by [@Xytronix](https://github.com/Xytronix))
- One tool with a parameter name Claude refuses, such as `$filter` from an OData MCP server, no longer fails every Claude request; that tool is left out and logged ([#24290](https://github.com/can1357/oh-my-pi/issues/24290))
- Fixed Claude progress updates being treated as reasoning and thinking titles not appearing as live status on custom Anthropic endpoints ([#24227](https://github.com/can1357/oh-my-pi/issues/24227)).
- Fixed Devin usage reporting for enterprise accounts billed by plan-period dollar spend showing no limits ([#24244](https://github.com/can1357/oh-my-pi/pull/24244) by [@DusKing1](https://github.com/DusKing1)).
- Fixed Devin usage reporting for ACU-billed enterprise accounts showing no limits and missing the organization name ([#22677](https://github.com/can1357/oh-my-pi/pull/22677) by [@DusKing1](https://github.com/DusKing1)).
- A briefly locked local `agent.db` no longer blocks a signed-in account for five minutes in every running omp session ([#23751](https://github.com/can1357/oh-my-pi/issues/23751)) ([#24068](https://github.com/can1357/oh-my-pi/pull/24068) by [@wolfiesch](https://github.com/wolfiesch))
- A login that another process was still refreshing when its lease lapsed now retries instead of reporting a missing API key ([#24358](https://github.com/can1357/oh-my-pi/pull/24358) by [@eggpeat](https://github.com/eggpeat))
- A session started while the login keychain was locked no longer loses its logins when another session refreshes them: once the keychain is unlocked, its next request picks them up without a restart ([#24328](https://github.com/can1357/oh-my-pi/issues/24328))
- Fixed composer predictions on Claude models with per-message effort re-billing much of the conversation as uncached input in sessions of 30 or more user turns ([#24491](https://github.com/can1357/oh-my-pi/issues/24491))
- Fixed DeepSeek models on Stencil rejecting every request with HTTP 400 when an extension or MCP tool's parameters are a root `anyOf`/`oneOf` of objects ([#24278](https://github.com/can1357/oh-my-pi/issues/24278))
- Fixed the prompt that discovers a stored login was revoked failing with "No API key found", or running on another account or API key, while the account it should use still worked ([#24507](https://github.com/can1357/oh-my-pi/pull/24507) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed `omp usage clients` counting a continuously active client's older requests in a recent window ([#24367](https://github.com/can1357/oh-my-pi/pull/24367) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed auth-gateway chat routes dropping the provider's retry wait: a rate-limited non-streaming request now gets `Retry-After` with its `429` ([#24366](https://github.com/can1357/oh-my-pi/pull/24366) by [@will-bogusz](https://github.com/will-bogusz))
- Direct Anthropic Fast mode turns now report the served priority tier, count as premium requests, and reflect Anthropic's 2x Fast mode pricing without attributing primary Fast speed to unattested server-side fallbacks ([#24985](https://github.com/can1357/oh-my-pi/pull/24985) by [@eggpeat](https://github.com/eggpeat)).
- Several long replies streaming at once through `omp auth-gateway` to omp clients no longer use up its memory ([#24919](https://github.com/can1357/oh-my-pi/issues/24919))
- `omp auth-gateway serve` now limits conversations kept between turns by memory (1 GB by default) as well as to 256, and drops the least recently used past it ([#24772](https://github.com/can1357/oh-my-pi/issues/24772)).
- When a provider rejects an API key, auth broker clients can now retry with another stored key for that provider ([#24936](https://github.com/can1357/oh-my-pi/pull/24936) by [@DragonFSKY](https://github.com/DragonFSKY)).
- Azure OpenAI Responses no longer replays a request after a transient HTTP error response that its transport already retried or chose not to retry ([#24960](https://github.com/can1357/oh-my-pi/pull/24960) by [@sjawhar](https://github.com/sjawhar))
- Provider retries no longer treat a non-400 client error as Aliyun's flaky multimodal gateway error because its message matches that error's text ([#24977](https://github.com/can1357/oh-my-pi/pull/24977) by [@sjawhar](https://github.com/sjawhar))
- The auth broker no longer retries background refreshes for logins without a refresh token or warns that an access-only MCP login has expired based on a guessed lifetime ([#24999](https://github.com/can1357/oh-my-pi/issues/24999)).
- Mistral requests no longer emit orphaned or duplicate assistant bridge messages when empty user or developer messages follow tool results ([#25009](https://github.com/can1357/oh-my-pi/pull/25009) by [@eggpeat](https://github.com/eggpeat))

## [19.9.0] - 2026-12-29

### Added

- Added support for serving-priority tiers on Stencil models that offer them.
- `/usage` now shows the omp pass media budget as a separate 30-day limit. When that budget runs out, image and speech requests switch to another Stencil login if available or report when the budget resets. Chat remains available on the original login.
- Speech results identify the actual audio container when it differs from the requested one.

## [19.8.16] - 2026-12-29

### Added

- DeepSeek V4.1 Flash and Muse Glimmer 1.5 on Stencil now generate edits in the edit tool’s required format, without leading Markdown fences or missing file headers.
- Added `ContextSnapshot.archiveFrames` to show how many snapcompact archive frames were included in the request that produced a reply ([#24363](https://github.com/can1357/oh-my-pi/pull/24363) by [@will-bogusz](https://github.com/will-bogusz)).
- Codex usage reports now show the purchased credit balance, whether those credits can still be used, and whether the plan reports any included usage remaining. These details are available through `UsageReport.credits`, the auth broker and gateway `/v1/usage` endpoint, and `omp usage --json` ([#23397](https://github.com/can1357/oh-my-pi/pull/23397) by [@will-bogusz](https://github.com/will-bogusz)).
- Auth brokers can take a login over from another store with `POST /v1/credential/adopt` (`AuthBrokerClient.adoptCredential`): the broker refreshes it first and says whether it now owns it
- A tool whose schema or description changes mid-conversation reaches Claude on the Anthropic API without breaking the prompt cache, as does one added mid-conversation on GPT-5.4 and later
- Audio and video reach Gemini (Generative AI, Vertex and Interactions), and video reaches Chat Completions models that take it, instead of a placeholder or preview ([#22567](https://github.com/can1357/oh-my-pi/pull/22567) by [@qt715](https://github.com/qt715))

### Fixed

- Codex usage reports now distinguish an unavailable cache-read count from a reported count of zero ([#23211](https://github.com/can1357/oh-my-pi/pull/23211) by [@will-bogusz](https://github.com/will-bogusz)).
- Codex now retries interrupted gateway streams if no output has been delivered, instead of ending the turn immediately ([#24654](https://github.com/can1357/oh-my-pi/pull/24654) by [@nakayama-shizuno](https://github.com/nakayama-shizuno)).
- Large streamed tool calls, such as `write` and `edit`, now stay responsive with the Google Interactions provider ([#24639](https://github.com/can1357/oh-my-pi/pull/24639) by [@eggpeat](https://github.com/eggpeat)).
- Antigravity CLI setup no longer times out while the managed download is progressing. Startup and initialization still have a timeout ([#24637](https://github.com/can1357/oh-my-pi/pull/24637) by [@eggpeat](https://github.com/eggpeat)).
- HTTP errors now preserve the correct `type`, `param`, and `code` labels even when some fields are missing ([#24521](https://github.com/can1357/oh-my-pi/pull/24521) by [@eggpeat](https://github.com/eggpeat)).
- Antigravity CLI follow-up side requests no longer incorrectly hit the 150,000-byte replay limit after an earlier side chat is deleted ([#24455](https://github.com/can1357/oh-my-pi/pull/24455) by [@eggpeat](https://github.com/eggpeat)).
- When Bun’s `fetch` loses a connection before receiving a response, the error now reports the elapsed time and request body size instead of showing only `ECONNRESET` ([#19513](https://github.com/can1357/oh-my-pi/pull/19513) by [@will-bogusz](https://github.com/will-bogusz)).

## [19.8.15] - 2026-12-27

### Breaking Changes

- Removed the `ANTHROPIC_OAUTH_GRANT_TTL_MS` export. Use `authPolicyFor("anthropic")?.grantTtlMs` from `@oh-my-pi/pi-catalog/compat/auth` instead.

### Added

- Preserved prompt caching when a tool’s schema or description changes mid-conversation on the Anthropic API, or when a tool is added mid-conversation on GPT-5.4 and later.
- Added native audio and video input for Gemini via Generative AI, Vertex, and Interactions, and native video input for Chat Completions models that support it ([#22567](https://github.com/can1357/oh-my-pi/pull/22567) by [@qt715](https://github.com/qt715)).

### Fixed

- Fireworks Nexus Auto now reports the public name of the model that served each turn and preserves that turn’s reasoning when you switch to the same pinned model ([#24574](https://github.com/can1357/oh-my-pi/pull/24574) by [@eggpeat](https://github.com/eggpeat)).
- The auth gateway now honors structured output formats across compatible upstreams. `/v1/responses` forwards `text.format` (`json_schema` or `json_object`) to OpenAI Responses, Azure, Codex, and Chat Completions upstreams, and returns HTTP 400 when the upstream cannot honor it instead of silently returning free text. `/v1/chat/completions` now also forwards `response_format` to Responses, Azure, and Codex upstreams ([#24499](https://github.com/can1357/oh-my-pi/issues/24499)).
- Fixed credential isolation for scoped auth-gateway clients: requesting a service tier no longer changes which credential the gateway uses ([#24196](https://github.com/can1357/oh-my-pi/pull/24196) by [@eggpeat](https://github.com/eggpeat)).
- Claude conversations through OpenAI-compatible gateways now recover from thinking-block signature errors after changes to the system prompt, tools, or earlier messages, matching direct Anthropic and Bedrock connections ([#24119](https://github.com/can1357/oh-my-pi/pull/24119) by [@nopnoppwn](https://github.com/nopnoppwn)).
- The tool loop guard now stops a run of 16 identical consecutive tool calls so the turn can continue instead of exhausting the output limit ([#24320](https://github.com/can1357/oh-my-pi/pull/24320) by [@nick-maderight](https://github.com/nick-maderight)).
- Antigravity CLI now resumes conversations after local history is shortened, avoiding full replays that can exceed the replay size limit ([#24174](https://github.com/can1357/oh-my-pi/pull/24174) by [@eggpeat](https://github.com/eggpeat), [#24220](https://github.com/can1357/oh-my-pi/pull/24220) by [@eggpeat](https://github.com/eggpeat)).
- Antigravity CLI now refreshes or rotates expired credentials instead of failing sign-in immediately ([#24172](https://github.com/can1357/oh-my-pi/pull/24172) by [@eggpeat](https://github.com/eggpeat)).
- Adding a 21st image to a Claude conversation no longer resizes earlier images over 2,000 pixels and causes cached input to be billed at uncached rates ([#24267](https://github.com/can1357/oh-my-pi/pull/24267) by [@Xytronix](https://github.com/Xytronix)).
- Claude requests now skip and report tools with unsupported parameter names, such as `$filter`, instead of failing the entire request ([#24290](https://github.com/can1357/oh-my-pi/issues/24290)).
- Custom Anthropic endpoints now show Claude progress updates and thinking titles as live status instead of treating progress updates as reasoning or omitting the titles ([#24227](https://github.com/can1357/oh-my-pi/issues/24227)).
- Devin usage reporting now shows limits for enterprise accounts billed by plan-period spend or ACUs, and includes the organization name for ACU-billed enterprise accounts ([#24244](https://github.com/can1357/oh-my-pi/pull/24244) by [@DusKing1](https://github.com/DusKing1), [#22677](https://github.com/can1357/oh-my-pi/pull/22677) by [@DusKing1](https://github.com/DusKing1)).
- A brief lock on the local account database no longer makes a signed-in account unavailable for five minutes across running `omp` sessions ([#23751](https://github.com/can1357/oh-my-pi/issues/23751), [#24068](https://github.com/can1357/oh-my-pi/pull/24068) by [@wolfiesch](https://github.com/wolfiesch)).
- Requests now retry when a concurrent login refresh outlasts its lease, rather than incorrectly reporting a missing API key. Sessions started with a locked keychain also pick up credentials refreshed by another session on the next request after unlocking, without a restart ([#24358](https://github.com/can1357/oh-my-pi/pull/24358) by [@eggpeat](https://github.com/eggpeat), [#24328](https://github.com/can1357/oh-my-pi/issues/24328)).
- Composer predictions on Claude models with per-message effort no longer cause cached conversation history to be billed as uncached input in sessions with 30 or more user turns ([#24491](https://github.com/can1357/oh-my-pi/issues/24491)).
- DeepSeek requests on Stencil no longer fail with HTTP 400 when an extension or MCP tool uses a top-level `anyOf` or `oneOf` to specify alternative parameter objects ([#24278](https://github.com/can1357/oh-my-pi/issues/24278)).
- The request that detects a revoked stored login no longer reports a missing API key or switches to another account or key when the intended account remains usable ([#24507](https://github.com/can1357/oh-my-pi/pull/24507) by [@will-bogusz](https://github.com/will-bogusz)).
- `omp usage clients` now excludes requests outside the selected time window, even for continuously active clients ([#24367](https://github.com/can1357/oh-my-pi/pull/24367) by [@will-bogusz](https://github.com/will-bogusz)).
- The auth gateway now preserves the provider’s `Retry-After` header on HTTP 429 responses to non-streaming chat requests ([#24366](https://github.com/can1357/oh-my-pi/pull/24366) by [@will-bogusz](https://github.com/will-bogusz)).

## [19.8.13] - 2026-12-24

### Added

- Added the `doses` stream option (`NeuronDose[]`) to adjust individual MLP neurons in models that advertise `supportsDoses`.

### Fixed

- Usage refreshes, including `omp usage invalidate`, now preserve the last known usage for all accounts with a rate-limited provider and refresh them once the limit lifts ([#23727](https://github.com/can1357/oh-my-pi/pull/23727) by [@baekjosh](https://github.com/baekjosh)).
- Fixed Antigravity CLI sign-in on macOS so it completes after Google authentication without replacing an existing `agy` sign-in ([#23996](https://github.com/can1357/oh-my-pi/pull/23996) by [@shryu1994](https://github.com/shryu1994)).
- Fixed an invalid profile error that prevented Kiro Builder ID users from discovering models or checking usage. If affected, run `/login kiro` again to save the correct profile ([#23637](https://github.com/can1357/oh-my-pi/issues/23637)).
- Large delta tunnel uploads no longer block other turns, and the gateway now closes connections if a request cannot be decoded during shutdown ([#23819](https://github.com/can1357/oh-my-pi/pull/23819) by [@joshrzemien](https://github.com/joshrzemien)).
- QwenCloud Token Plan sign-in now rejects malformed quota cookies. If a saved cookie is malformed, usage reporting prompts you to sign in again ([#24002](https://github.com/can1357/oh-my-pi/pull/24002) by [@sincerefly](https://github.com/sincerefly)).
- The auth gateway now passes `textVerbosity` to the model for both standard and scoped `pi-native` requests ([#23818](https://github.com/can1357/oh-my-pi/pull/23818) by [@joshrzemien](https://github.com/joshrzemien)).
- The auth gateway’s Responses endpoint no longer runs function or custom tool calls cut off by the output limit. The turn ends with a `length` stop reason instead ([#23460](https://github.com/can1357/oh-my-pi/pull/23460) by [@sjawhar](https://github.com/sjawhar)).
- `pi-native` delta tunnels now honor configured provider `headers` and preserve each provider’s delta state when switching between providers that share a gateway URL ([#23391](https://github.com/can1357/oh-my-pi/pull/23391) by [@joshrzemien](https://github.com/joshrzemien)).
- Fixed Codex WebSocket connection reuse so requests stay on the correct prompt-cache route ([#23836](https://github.com/can1357/oh-my-pi/pull/23836) by [@shoucandanghehe](https://github.com/shoucandanghehe)).

## [19.8.12] - 2026-12-23

### Breaking Changes

- Tool calls recovered from a model's text now run only with `textToolCalls: true`. By default they are reported as failed tool calls. `textCallLacksIntent` can refuse single calls even then.

### Added

- Providers can declare which conversations they compact server-side and request history compaction after a rejected request ([#22321](https://github.com/can1357/oh-my-pi/pull/22321) by [@jidibinlin](https://github.com/jidibinlin)).

### Fixed

- The `omp auth-gateway` Responses endpoint now accepts `null` for `stream`, `store`, `parallel_tool_calls`, `previous_response_id` and `service_tier` instead of returning a 400 ([#23951](https://github.com/can1357/oh-my-pi/pull/23951) by [@Xytronix](https://github.com/Xytronix)).
- Fixed sessions getting stuck on HTTP 500 behind Anthropic-compatible proxies that check signed turns, after a reply quoted a reasoning tag or an edit header ([#23978](https://github.com/can1357/oh-my-pi/issues/23978)).
- Fixed repeat HTTP 400s on prefix-bound Claude sessions after shake or Spotlight rewrote earlier context ([#23906](https://github.com/can1357/oh-my-pi/issues/23906)).
- Preserved Devin priority-lane availability through the auth gateway's `/v1/pi/models`, so gateway-served Devin models can use `/fast` again ([#23846](https://github.com/can1357/oh-my-pi/pull/23846) by [@eggpeat](https://github.com/eggpeat)).
- Fixed one-off requests on the Antigravity CLI keeping a finished process and its conversation files, even when a session id is set, without dropping the saved conversation of an ordinary chat ([#23786](https://github.com/can1357/oh-my-pi/pull/23786) by [@eggpeat](https://github.com/eggpeat)).
- Cursor usage for Grok Build / weekly-plan accounts now shows the live weekly pool percentage instead of a stale 0% monthly meter ([#23680](https://github.com/can1357/oh-my-pi/pull/23680) by [@bowe0145](https://github.com/bowe0145)).
- Fixed Ollama structured tool calls reusing IDs across turns, preventing unrelated calls from sharing an identity in session history and compaction ([#23520](https://github.com/can1357/oh-my-pi/pull/23520) by [@robbietherobot64](https://github.com/robbietherobot64)).
- A malformed login from an extension's credential source no longer stops the process or blocks login changes of other providers ([#23405](https://github.com/can1357/oh-my-pi/pull/23405) by [@Xytronix](https://github.com/Xytronix)).
- An extension usage provider that throws while checking support no longer hides the usage of all other providers ([#23405](https://github.com/can1357/oh-my-pi/pull/23405) by [@Xytronix](https://github.com/Xytronix)).

## [19.8.11] - 2026-12-23

### Fixed

- Resuming an `antigravity-cli` session at a clean turn-end checkpoint now reloads the existing conversation in place instead of forking to a new `cascade_id`, preserving prompt cache reuse across `omp --resume` ([#23932](https://github.com/can1357/oh-my-pi/issues/23932)).
- Fixed handoffs and other capped requests failing with HTTP 400 on `pi-native` gateways whose models declare `omit-max-output-tokens` ([#23946](https://github.com/can1357/oh-my-pi/issues/23946)).

## [19.8.10] - 2026-12-22

### Added

- `/login fireworks-nexus` signs in to a Fireworks Nexus plan, and `omp usage` shows its 5-hour and monthly limits ([#23851](https://github.com/can1357/oh-my-pi/pull/23851) by [@eggpeat](https://github.com/eggpeat)).
- Added the `ollama-systemone` judgment API for decision models on Ollama and Ollama Cloud, with image support ([#23859](https://github.com/can1357/oh-my-pi/issues/23859)).
- Added `groupResetCreditsByClears`, which groups an account's spendable saved-reset credits by the limits they clear ([#19894](https://github.com/can1357/oh-my-pi/pull/19894) by [@Xytronix](https://github.com/Xytronix)).

### Fixed

- Devin's SWE-2.1, SWE-2 and SWE-2 Flash stay selectable on Pro, Max and Teams plans after the daily or weekly quota is spent, and a quota refused on a metered model no longer blocks them ([#23392](https://github.com/can1357/oh-my-pi/pull/23392) by [@Xytronix](https://github.com/Xytronix)).
- `resets.redeem` no longer spends the Claude grant offered next when the target names no credit and the account holds grants that clear different limits; it returns `credit_choice_required` and spends nothing ([#19894](https://github.com/can1357/oh-my-pi/pull/19894) by [@Xytronix](https://github.com/Xytronix)).
- Fixed turns failing instead of retrying after transient WebSocket closes (1001, 1006, 1012, or 1013) or truncated auth gateway tunnel responses ([#23817](https://github.com/can1357/oh-my-pi/pull/23817) by [@joshrzemien](https://github.com/joshrzemien)).
- Devin's SWE-2.1, SWE-2 and SWE-2 Flash stay selectable on Pro, Max and Teams plans after the daily or weekly quota is spent, and a quota refused on a metered model no longer blocks them ([#23392](https://github.com/can1357/oh-my-pi/pull/23392) by [@Xytronix](https://github.com/Xytronix))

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
- With `cacheRetention: "none"`, side requests now keep their own session route on every provider (Codex, OpenCode, `x-session-id` gateways) instead of routing to the parent conversation ([#22717](https://github.com/can1357/oh-my-pi/pull/22717) by [@TatsukiMeng](https://github.com/TatsukiMeng))

### Fixed

- Auth-gateway judgment routes now send the routed model's configured headers, including `models.yml` header overrides
- Fixed Kimi receiving a dot instead of available reasoning on tool calls after a model switch, and Responses repeating that reasoning in visible history.
- Chat Completions and Ollama now show distinct native and inline thinking together, without repeating mirrored text or showing placeholders.
- Fixed the OpenAI-compatible Responses gateway ignoring `reasoning.summary` levels and `reasoning.effort: "none"`; requests that only set or hide the summary keep the model's default effort instead of forcing `medium`.
- Fixed the OpenAI-compatible Responses gateway's `response.completed` output using different item IDs than the streamed `response.output_item.done` events.
- Fixed OpenRouter side requests (composer predictions, idle recaps) missing the conversation's prompt cache: they now send the parent conversation's `session_id`, so sticky routing reaches the cache-warm provider ([#22582](https://github.com/can1357/oh-my-pi/pull/22582) by [@serverinspector](https://github.com/serverinspector)).
- Fixed side requests (composer predictions, titles, recaps) to OpenAI and OpenAI-compatible gateways missing the conversation's prompt cache: they now send the parent conversation's `session-id`, so gateways that route by it reach the cache-warm backend ([#22717](https://github.com/can1357/oh-my-pi/pull/22717) by [@TatsukiMeng](https://github.com/TatsukiMeng))
- Fixed completed streaming text blocks appearing cut off when secrets are configured and the provider pauses before its next event ([#22608](https://github.com/can1357/oh-my-pi/issues/22608)).
- Fixed `CredentialPool.poll()` returning before credentials another process stored were loaded when a poll was already reloading them; concurrent polls now wait for that reload ([#22632](https://github.com/can1357/oh-my-pi/pull/22632) by [@loup-peluso](https://github.com/loup-peluso)).
- Fixed encrypted credential stores logging "Stored credentials are sealed under a master key this machine's credential vault does not hold" at startup even when the vault key opens every sealed row; sealed OAuth logins now also get their account identity backfilled ([#22606](https://github.com/can1357/oh-my-pi/pull/22606) by [@loup-peluso](https://github.com/loup-peluso))
- Fixed Antigravity CLI token counts and cost leaving out requests that were interrupted because a tool ran longer than the hold limit or a message arrived mid-turn ([#22573](https://github.com/can1357/oh-my-pi/pull/22573) by [@itskaism](https://github.com/itskaism)).

## [19.5.1] - 2026-12-11

### Changed

- Providers with a plan-imposed request cap now default to that cap in a per-credential lane; different credentials do not block each other, and requests still dispatch when no shared slot broker is configured ([#22493](https://github.com/can1357/oh-my-pi/pull/22493) by [@iamtimmy](https://github.com/iamtimmy))

### Fixed

- Fixed an uncaught error when aborting a Cowork HTTPS request that had already been rejected before it was sent ([#22421](https://github.com/can1357/oh-my-pi/pull/22421) by [@sjawhar](https://github.com/sjawhar)).
- Fixed Antigravity CLI losing track of the active request when conversation history is compacted mid-turn ([#22492](https://github.com/can1357/oh-my-pi/pull/22492) by [@Dvitash](https://github.com/Dvitash)).
- Fixed Qwen-Coder models on Ollama showing tool-call markup as chat text. Tool calls now preserve string arguments verbatim, handle embedded HTML without triggering spurious calls, and support Hermes-style JSON ([#22285](https://github.com/can1357/oh-my-pi/issues/22285), [#22359](https://github.com/can1357/oh-my-pi/pull/22359) by [@koeria](https://github.com/koeria)).

## [19.5.0] - 2026-12-11

### Breaking Changes

- Removed `StreamOptions.relocateDemotedReasoning`. When switching to Claude, reasoning from other providers is no longer added to tool results.

### Added

- Added `claudeCacheKeepaliveHeldUntil(sessionId, requestId)` to report when an active Anthropic prompt-cache keepalive expires for a request.
- Enable `StreamOptions.dumpRefusals` to save refused Anthropic requests and any reply streamed before the refusal to `~/.omp/logs/http-400-requests/`. The error includes the dump path. Refusal diagnostics include the request ID, stop details, and an event timeline without payloads, even for long streams. The dump itself can contain private request and reply content.

### Fixed

- On macOS, resuming, forking, rewinding, or running `/btw` after Antigravity CLI exits now restores the saved conversation, even if it exceeds the transcript replay limit ([#22434](https://github.com/can1357/oh-my-pi/pull/22434) by [@wolfiesch](https://github.com/wolfiesch)).
- Fixed an invalid schema for MCP tools with a parameter named `properties` that caused OpenAI Codex to reject every turn ([#22536](https://github.com/can1357/oh-my-pi/issues/22536)).

### Removed

- Anthropic subscription replies no longer continue automatically after a server pause or when an output or time limit is reached. The partial reply is returned instead.

## [19.4.10] - 2026-12-09

### Added

- Raw stream observers registered with `onSseEvent` now receive SSE keep-alive comments as frames with `comment` set.
- Use `AuthStorage.credentials.setSource()` to supply externally managed OAuth logins alongside stored and broker accounts. These logins are never stored, refreshed by omp, or sent to the broker; omp asks the source for credentials again when they near expiry or are rejected. Usage is checked locally and shown alongside broker accounts.
- Image generation and editing now honor provider-specific request fields set in `compat.extraBody` in `models.yml`, such as SenseNova’s `watermark: false` ([#22140](https://github.com/can1357/oh-my-pi/pull/22140) by [@Golden0Voyager](https://github.com/Golden0Voyager)).
- Sign in with Google (AI Ultra) to use Gemini on an eligible plan. Sign-in uses device-held keys and seven-day grants, and Disconnect revokes the grant at Google. If plan access is missing, omp shows the plan as off without signing you out and requests fresh consent on the next sign-in. Ineligible accounts receive upgrade guidance, and Google disabling omp sign-in is reported separately.
- When the shared Google AI Ultra monthly allowance runs out, omp pauses all plan models on that account until reset instead of retrying or switching models, and suggests using a Gemini API key or Antigravity.
- Generate and edit images using an Antigravity CLI login.

### Changed

- The auth gateway now supports Spotlight requests up to 32 MiB over HTTP or stdio, including gzip- and zstd-compressed uploads.

### Fixed

- A gateway's `400 … read body failed` rejection of an oversized request is treated as context overflow, so compaction shrinks the session instead of retrying the same request forever ([#22302](https://github.com/can1357/oh-my-pi/issues/22302), [#22349](https://github.com/can1357/oh-my-pi/pull/22349) by [@koeria](https://github.com/koeria))
- Fixed GLM 4.7+ on Z.ai and Zhipu endpoints losing earlier reasoning between turns ([#22340](https://github.com/can1357/oh-my-pi/pull/22340) by [@brainage04](https://github.com/brainage04))
- Fixed a Claude account sometimes staying blocked by its exhausted 5-hour limit right after a saved reset was spent on it ([#21839](https://github.com/can1357/oh-my-pi/issues/21839)).
- Kiro responses now report billed credits and show missing token counts as unknown rather than zero ([#22200](https://github.com/can1357/oh-my-pi/issues/22200)).
- Antigravity CLI turns now report the equivalent pay-as-you-go cost at model list prices instead of $0 ([#22222](https://github.com/can1357/oh-my-pi/issues/22222)).
- Fixed an uncaught timeout that could make `omp -p` exit shortly after starting with an Anthropic model, and restored connection reuse after prewarming ([#22218](https://github.com/can1357/oh-my-pi/issues/22218)).
- Usage reports now show extension providers’ own quota information during retry-after cooldowns when an auth broker is configured ([#22144](https://github.com/can1357/oh-my-pi/pull/22144) by [@1zun4](https://github.com/1zun4)).
- Cursor sessions now filter IDE tools in direct mode, avoid unnecessary discovery calls for `pi-agent` tools, and preserve correct tool names and conversation state when rebuilding or compacting history ([#22146](https://github.com/can1357/oh-my-pi/pull/22146) by [@eggpeat](https://github.com/eggpeat)).
- Antigravity CLI preserves the live conversation across multi-tool responses and `/shake`, reports oversized history replays instead of dropping the latest prompt, and delivers full tool results even when they exceed the CLI’s roughly 10 KB tool-output limit ([#22176](https://github.com/can1357/oh-my-pi/issues/22176), [#22164](https://github.com/can1357/oh-my-pi/issues/22164), [#22175](https://github.com/can1357/oh-my-pi/issues/22175)).
- Fixed locally stored OAuth accounts being signed out when concurrent omp sessions share a refresh token while an auth broker is configured.
- Anthropic OAuth sessions now recover when credentials reject optional Claude Code beta headers, rather than failing every turn with HTTP 400 ([#22197](https://github.com/can1357/oh-my-pi/issues/22197)).
- Fixed GLM-style tool calls merging adjacent arguments when the model omits an argument’s opening tag ([#22066](https://github.com/can1357/oh-my-pi/pull/22066) by [@abilliontokens](https://github.com/abilliontokens)).
- Fixed OpenRouter Gemini dropping text that accompanies structured tool output.
- Switching to Claude no longer replays another model’s reasoning as assistant text, preventing reasoning-extraction refusals.
- Google, OpenAI, and Anthropic HTTP errors are clearer when the server returns HTML. omp now retries transient Cloudflare 520–524 errors, malformed Gemini responses before output begins, and connection resets in Google streams ([#21799](https://github.com/can1357/oh-my-pi/pull/21799) by [@asuffield](https://github.com/asuffield)).

## [19.4.9] - 2026-12-08

### Added

- Added `onProviderRetry` and `stallSignal` to `StreamOptions`. The callback reports the attempt, HTTP status, reason, and backoff before each provider retry; aborting the signal marks an in-flight request as stalled so it can be retried.

### Changed

- Tool-call errors for missing or unknown arguments now list the expected parameters and identify which are required ([#21988](https://github.com/can1357/oh-my-pi/pull/21988) by [@abilliontokens](https://github.com/abilliontokens)).

### Fixed

- Switching to Claude no longer replays another model’s reasoning as assistant text, preventing reasoning-extraction refusals. To preserve structured reasoning notes in the original turns’ tool results, enable `StreamOptions.relocateDemotedReasoning`.
- Antigravity CLI now keeps the conversation active across batches of tool calls and `/shake` history elisions. If a history replay is too large, it reports an error instead of silently dropping the latest prompt ([#22176](https://github.com/can1357/oh-my-pi/issues/22176), [#22164](https://github.com/can1357/oh-my-pi/issues/22164)).
- Fixed concurrent sessions signing out locally stored OAuth accounts when an auth broker is configured and another session has already used the refresh token.
- Fixed GLM-style tool calls merging a later argument into the previous one when the model omits the argument’s opening tag ([#22066](https://github.com/can1357/oh-my-pi/pull/22066) by [@abilliontokens](https://github.com/abilliontokens)).
- Fixed OpenRouter Gemini models losing surrounding text from tool results.
- Google, OpenAI, and Anthropic HTTP errors no longer include HTML error-page boilerplate. Google streams now retry transient Cloudflare 520–524 errors, connection resets, and Gemini malformed-response errors that occur before any output ([#21799](https://github.com/can1357/oh-my-pi/pull/21799) by [@asuffield](https://github.com/asuffield)).
- Antigravity CLI models now receive full tool results even when the output exceeds the roughly 10 KB MCP limit, avoiding repeated reads caused by truncated previews ([#22175](https://github.com/can1357/oh-my-pi/issues/22175)).

## [19.4.8] - 2026-12-07

### Added

- Native judgments expose `gatewayRoute`, the provider and model that Bifrost reports actually serving the request ([#21542](https://github.com/can1357/oh-my-pi/pull/21542) by [@Xytronix](https://github.com/Xytronix)).

### Fixed

- Antigravity CLI preserves live conversations when older images are omitted to fit the provider’s image budget and reclaims idle processes to prevent runaway memory usage. Idle conversations resume on the next turn ([#21940](https://github.com/can1357/oh-my-pi/pull/21940) by [@y0usaf](https://github.com/y0usaf), [#21757](https://github.com/can1357/oh-my-pi/issues/21757), [#21784](https://github.com/can1357/oh-my-pi/pull/21784) by [@koeria](https://github.com/koeria)).
- Switching from Cursor Agent to Claude no longer sends unsigned reasoning blocks or exposes them as assistant text ([#21933](https://github.com/can1357/oh-my-pi/issues/21933), [#21936](https://github.com/can1357/oh-my-pi/pull/21936) by [@ElNeMeR70](https://github.com/ElNeMeR70)).
- Judgment requests and answers now preserve question IDs such as `__proto__` ([#21502](https://github.com/can1357/oh-my-pi/pull/21502) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Codex and OpenAI Responses now report cache-write token counts correctly when providers report them only by cache lifetime ([#20952](https://github.com/can1357/oh-my-pi/issues/20952), [#20955](https://github.com/can1357/oh-my-pi/pull/20955) by [@koeria](https://github.com/koeria)).
- OpenAI-compatible Chat Completions now show tool arguments as they stream, so tool cards update immediately and subagents can start sooner ([#17551](https://github.com/can1357/oh-my-pi/issues/17551), [#19960](https://github.com/can1357/oh-my-pi/pull/19960) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Claude usage polling checks each account once per cycle regardless of API URL format. When the endpoint returns a rate limit, all accounts and sessions using it honor the server’s `Retry-After` delay ([#16950](https://github.com/can1357/oh-my-pi/issues/16950)).
- Kiro GPT models now accept requests with reasoning effort without returning a schema validation error ([#21332](https://github.com/can1357/oh-my-pi/issues/21332)).
- Sessions on usage-ranked providers keep their API key until it hits a usage limit or fails authentication, and subagents start with their parent’s key. Anthropic also re-ranks keys after an hour of inactivity ([#12034](https://github.com/can1357/oh-my-pi/issues/12034), [#19974](https://github.com/can1357/oh-my-pi/pull/19974) by [@JamieJ5926](https://github.com/JamieJ5926)).
- GitHub Copilot’s Gemini models now retain reasoning context across tool calls ([#19989](https://github.com/can1357/oh-my-pi/pull/19989) by [@ashtacore](https://github.com/ashtacore)).
- Responses requests through Bedrock gateways now recover when the gateway rejects encrypted reasoning from a different account or provider ([#21372](https://github.com/can1357/oh-my-pi/pull/21372) by [@nick-maderight](https://github.com/nick-maderight)).
- `auth.accountPolicies[].reservePct` now applies to Extra Usage on usage-billed Anthropic Enterprise and Team seats. Sessions switch to another account when the reserve is reached and skip accounts with no Extra Usage remaining ([#21384](https://github.com/can1357/oh-my-pi/pull/21384) by [@thiefjim](https://github.com/thiefjim)).
- Amazon Ergo on Bedrock now displays reasoning summaries as thinking and preserves reasoning context for later turns ([#21439](https://github.com/can1357/oh-my-pi/pull/21439) by [@Giardi77](https://github.com/Giardi77)).
- With an updated auth broker, a failed OAuth refresh no longer disables an account whose credentials another session has already rotated. Older brokers still exhibit the previous behavior ([#21428](https://github.com/can1357/oh-my-pi/pull/21428) by [@H4vC](https://github.com/H4vC)).

## [19.4.7] - 2026-12-06

### Fixed

- Fixed Mistral's `model_length` finish reason surfacing as a provider error instead of a length stop ([#18486](https://github.com/can1357/oh-my-pi/pull/18486) by [@its-benjamin](https://github.com/its-benjamin))
- Fixed tool calls whose arguments were one complete JSON object followed by stray closing braces or brackets (e.g. `{"a":1}}`) being rejected as unparseable ([#16644](https://github.com/can1357/oh-my-pi/pull/16644) by [@Komzpa](https://github.com/Komzpa))
- GitHub Copilot Chat Completions replies now record their server-reported AI credits, and a finished Gemini reply that arrives without its billing frame counts as unknown spend ([#21875](https://github.com/can1357/oh-my-pi/issues/21875), [#21944](https://github.com/can1357/oh-my-pi/pull/21944) by [@Bensonluo](https://github.com/Bensonluo))
- Fixed a deterministic 5xx chat-template failure ("got multiple values for keyword argument 'reasoning_effort'") exhausting the whole retry budget; the request now falls back to top-level `reasoning_effort` on the first failure ([#21672](https://github.com/can1357/oh-my-pi/issues/21672))
- Fixed `omitThinking` not hiding thinking for Cursor models; Kimi K3 keeps its thinking because its history is rebuilt from it ([#21999](https://github.com/can1357/oh-my-pi/issues/21999), [#22002](https://github.com/can1357/oh-my-pi/pull/22002) by [@Orbsynated](https://github.com/Orbsynated))

## [19.4.6] - 2026-12-06

### Fixed

- Fixed `SqliteAuthCredentialStore.unlock()` and `rekey()` holding the database write lock while waiting on the OS credential vault, which a pending keyring prompt could stretch indefinitely ([#21953](https://github.com/can1357/oh-my-pi/issues/21953))

## [19.4.5] - 2026-12-05

### Added

- Added `AuthStorage.usage.setRefreshInterval()`: sets how long fetched usage reports stay fresh, or turns background usage polling off with `null` ([#21208](https://github.com/can1357/oh-my-pi/issues/21208), [#20812](https://github.com/can1357/oh-my-pi/issues/20812))
- Added version exchange between auth-broker clients and the broker: clients log a warning when the broker runs a different omp version, and the broker logs each client's version and records it per client ([#19592](https://github.com/can1357/oh-my-pi/pull/19592) by [@will-bogusz](https://github.com/will-bogusz))

### Fixed

- Fixed account selection skipping a Claude or Codex account after a saved reset was spent on it when the follow-up usage refresh failed: the pre-reset quota no longer gates the recovered account ([#21839](https://github.com/can1357/oh-my-pi/issues/21839))

## [19.4.4] - 2026-12-04

### Changed

- OpenCode Zen's free-tier error now uses its new name, OpenCode Console

### Fixed

- Fixed requests through OpenAI-compatible relays that crash with HTTP 500 on reasoning fields: the thinking probe now settles on plain requests when only the plain check succeeds ([#21656](https://github.com/can1357/oh-my-pi/issues/21656))
- Classify `EPROTO` and TLS handshake failures as transient transport errors so provider streams and OAuth refreshes retry instead of failing immediately ([#21689](https://github.com/can1357/oh-my-pi/pull/21689) by [@adao-max](https://github.com/adao-max)).
- `/login openai-codex` no longer fails when port 1455 is in use: it binds the second callback port OpenAI registers for this client, 1457, the same fallback the Codex CLI uses. `auth-broker login --via` stays on the one port it tunnels. Auth rules declare such a port with `fallback-port` on `callback` ([#21434](https://github.com/can1357/oh-my-pi/pull/21434) by [@Xytronix](https://github.com/Xytronix))
- Claude Code-mode requests to a custom Anthropic `baseUrl` no longer send the top-level `diagnostics` field that strict gateways reject with 400 "Extra inputs are not permitted" ([#21756](https://github.com/can1357/oh-my-pi/issues/21756))

## [19.4.3] - 2026-12-04

### Added

- Capture `output_tokens_details.thinking_tokens` (and `reasoning_tokens`) from Anthropic-compatible usage payloads such as MiniMax into `usage.reasoningTokens`, and omit `tools`/`tool_choice` for `toolChoice: "none"` on Anthropic endpoints that declare `supportsNoneToolChoice: false` ([#21592](https://github.com/can1357/oh-my-pi/pull/21592) by [@eggpeat](https://github.com/eggpeat)).

### Changed

- Anthropic subscription (OAuth) requests now match Claude Code 2.1.336: its version, beta list and order, per-request attribution headers, prompt and turn fields in the billing header, `diagnostics`, and `metadata.user_id` key order. The usage probe sends only the OAuth beta, as Claude Code does.

### Fixed

- Preserve `clear_at: "next_user_message"` on string-content Anthropic developer turns combined with effort or tool-change controls by splitting the turn-scoped text into its own system message ([#21592](https://github.com/can1357/oh-my-pi/pull/21592) by [@eggpeat](https://github.com/eggpeat)).
- Anthropic subscription replies that the server pauses (output limit, time limit, or `pause_turn`) and marks resumable now continue in the same message instead of stopping.
- `thinkingProgressUpdates` stream option: on Claude models that write progress updates between tool calls, show those instead of thinking summaries.
- `anthropicCacheKeepalive` stream option: keeps a Claude subscription session's 1-hour prompt cache warm while the session is active, where Anthropic offers it.
- The Anthropic connection warm-up now probes `/api/hello` like Claude Code instead of the API root, so warm-ups no longer log a `cowork transport rejected` 404.

## [19.4.2] - 2026-12-03

### Breaking Changes

- Replace the MCP concurrency classifier in `CursorExecHandlers` with `mcpEffect(call)`. Return the call’s `ToolEffect`, or `undefined` if the call does not execute anything.
- `withThinkingLoopGuard` now takes the request `context`, and its dispatch receives `(context, options)`; `guardThinkingLoopStream` was removed.
- `complete` and `completeSimple` no longer re-sample a request that ends in a thinking-loop error, and `completeSimple` no longer takes `onAttempt`. Pass `onAttempt` to `retryTransientCompletion` to see every attempt, including failed ones it retries.
- OpenAI-compatible requests omit `top_k` unless the route advertises it or `compat.samplingParameters` explicitly includes it.

### Added

- The `chat-template` thinking format now sends `thinking` and `enable_thinking` together in `chat_template_kwargs` (both `false` to turn thinking off), so DeepSeek- and Qwen-style templates on vLLM/SGLang read the same switch; the template `reasoning_effort` is skipped when the model omits effort.
- Thinking-off requests for chat-completions models marked `thinking.dialectUnverified` probe the off encodings concurrently: the resolved one, `reasoning_effort: "none"`, `chat_template_kwargs` `thinking`/`enable_thinking` false, top-level `enable_thinking: false`, and `reasoning: { enabled: false }`. The first encoding that is accepted without reasoning is cached and sent. Effort requests probe the on format within the model's known levels. Requests with `forceReasoningOff` never probe and use only cached results.
- Export `ToolEffect` and `effectWaitsFor` so callers can determine which earlier tool calls in the same message must finish before a call can run.
- `usage.reports()` now estimates quota status for providers without a usage endpoint. Accounts that hit a usage limit are shown as exhausted until the provider’s stated reset time; other accounts are shown at 0% used while a sibling account is blocked.

### Changed

- Cursor now schedules tool calls like local execution: reads can run alongside other reads, shell calls can run alongside other shell calls, reads wait for earlier shell calls, and file writes run exclusively in call order.
- A detected thinking loop no longer fails the request: the reasoning is cut where the repetition began and the turn continues from it in a follow-up request with the same options, so the prompt cache still applies. The request fails only if the follow-up loops too.
- A repetition stop reported by the provider is continued the same way, as a fresh follow-up with the same notice.
- Gemini reasoning that writes 64 consecutive planning headers without a tool call is cut and continued with a reminder to call a tool, keeping the reasoning. Turn this off with `loopGuard.toolCallReminder: false`.

### Fixed

- Unverified models no longer repeat all reasoning-effort checks before every turn when one tier fails temporarily. Verified tiers are remembered for 30 minutes ([#21457](https://github.com/can1357/oh-my-pi/issues/21457)).
- Codex and OpenAI Responses now count cache-write tokens correctly when the provider reports them only in per-TTL breakdowns ([#20952](https://github.com/can1357/oh-my-pi/issues/20952), [#20955](https://github.com/can1357/oh-my-pi/pull/20955) by [@koeria](https://github.com/koeria)).
- Tool-call arguments now appear as they stream on OpenAI-compatible Chat Completions hosts, so tool cards update live and speculative subagent launches can start sooner ([#17551](https://github.com/can1357/oh-my-pi/issues/17551), [#19960](https://github.com/can1357/oh-my-pi/pull/19960) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Claude usage polling now checks each account only once per cycle, regardless of API URL format. A rate-limit response pauses polling for all accounts on that endpoint across sessions for the server’s `Retry-After` interval ([#16950](https://github.com/can1357/oh-my-pi/issues/16950)).
- Fixed request validation errors when setting reasoning effort on Kiro GPT models ([#21332](https://github.com/can1357/oh-my-pi/issues/21332)).
- API-key sessions on providers that rank accounts by usage now keep their key until a usage limit or authentication failure, rather than switching as usage reports change. Subagents start with their parent’s key, and Anthropic sessions still re-rank accounts after an hour of inactivity ([#12034](https://github.com/can1357/oh-my-pi/issues/12034), [#19974](https://github.com/can1357/oh-my-pi/pull/19974) by [@JamieJ5926](https://github.com/JamieJ5926)).
- GitHub Copilot’s Gemini models now preserve reasoning state across tool calls ([#19989](https://github.com/can1357/oh-my-pi/pull/19989) by [@ashtacore](https://github.com/ashtacore)).
- Responses requests routed through Bedrock gateways now recover from encrypted reasoning account or provider mismatches by retrying once without the rejected reasoning ([#21372](https://github.com/can1357/oh-my-pi/pull/21372) by [@nick-maderight](https://github.com/nick-maderight)).
- `auth.accountPolicies[].reservePct` now protects Extra Usage on usage-billed Anthropic Enterprise and Team seats. Sessions switch to a sibling account when the reserve threshold is reached and skip accounts with exhausted Extra Usage before sending a request ([#21384](https://github.com/can1357/oh-my-pi/pull/21384) by [@thiefjim](https://github.com/thiefjim)).
- With an updated auth broker, a failed OAuth refresh no longer disables an account whose credentials another session has already rotated, even if the client hasn’t received the update. Older brokers still disable the account in this case ([#21428](https://github.com/can1357/oh-my-pi/pull/21428) by [@H4vC](https://github.com/H4vC)).
- Workers AI System One decision models such as Clef no longer require `CLOUDFLARE_ACCOUNT_ID` when the configured base URL has no `<account>` placeholder, and can read unwrapped System One responses from proxies ([#21462](https://github.com/can1357/oh-my-pi/pull/21462) by [@asuffield](https://github.com/asuffield)).
- Antigravity CLI sessions now keep the active conversation when stale or uneventful tool results are pruned, preventing history replay from truncating the latest prompt ([#21491](https://github.com/can1357/oh-my-pi/issues/21491)).
- Requests rejected by Google Vertex’s 30 MB size limit now trigger context compaction instead of ending the session, including when OpenRouter relays the error.
- A failed request whose error carries no message (an Anthropic `error` frame without a payload, an error with an empty message, a thrown `undefined`) now reports a cause, naming the provider, HTTP status and error code, instead of an empty error ([#21436](https://github.com/can1357/oh-my-pi/pull/21436) by [@Xytronix](https://github.com/Xytronix))

## [19.4.1] - 2026-12-01

### Added

- Thinking blocks in streamed replies now include a `duration` field giving the model's thinking time in milliseconds. Saved replies keep this value.

### Fixed

- The auth-gateway now passes structured `response_format` (`json_schema`/`json_object`) through to Chat Completions upstreams. If an upstream can't honor it, the gateway returns a 400 error instead of silently returning free text ([#20815](https://github.com/can1357/oh-my-pi/issues/20815)).
- `omp usage` now reports quota for the key that requests actually use. Before, it checked the stored login key even when a `models.yml` key or `--api-key` overrode it ([#16084](https://github.com/can1357/oh-my-pi/pull/16084)).
- When Claude retries after a `reasoning_extraction` refusal, it no longer resends `<think>…</think>` reasoning that another model put at the start of its reply. GPT sometimes does this on the Codex endpoint ([#21112](https://github.com/can1357/oh-my-pi/pull/21112) by [@Mannan-Goyal](https://github.com/Mannan-Goyal)).
- GPT-6.2 on `openai-codex` now keeps its earlier reasoning and prompt cache on side requests and on turns sent in full after a reconnect. Side requests include subagent completion probes, `/btw`, and composer predictions ([#20995](https://github.com/can1357/oh-my-pi/issues/20995), [#21228](https://github.com/can1357/oh-my-pi/pull/21228) by [@alphastorm](https://github.com/alphastorm)).
- Logging in again now clears a block on an account that its organization rejected (`oauth_not_allowed_for_organization`) or that hit an auth or account-policy error. A renewed account no longer has to wait out the seven-day block. If Anthropic still refuses the account, the next request blocks it again ([#21258](https://github.com/can1357/oh-my-pi/issues/21258)).

## [19.4.0] - 2026-11-30

### Added

- Added `POST /v1/spotlight` to `omp auth-gateway`, forwarding Stencil Spotlight ranking to Stencil Cloud under the gateway's stencil.so credential so credential-free omp can rank through it. Scoped clients need `stencil/*` in `models` to call it.

### Fixed

- Compaction and other one-shot requests now retry transient network failures such as `ETIMEDOUT` instead of stopping ([#21111](https://github.com/can1357/oh-my-pi/pull/21111) by [@Maziar123](https://github.com/Maziar123)).
- A Devin per-model rate limit now blocks only that model until its stated reset, instead of marking every Devin model as out of usage while the account still has quota ([#21057](https://github.com/can1357/oh-my-pi/pull/21057) by [@Xytronix](https://github.com/Xytronix)).
- Devin sessions now switch to another stored login when the current one has used up its weekly quota and has no on-demand balance ([#20524](https://github.com/can1357/oh-my-pi/pull/20524) by [@will-bogusz](https://github.com/will-bogusz)).
- Fixed Devin Gemini models (e.g. `devin/gemini-4-neon`) losing their thought signatures during tool loops, which often caused empty stops ([#19840](https://github.com/can1357/oh-my-pi/issues/19840)).
- OAuth credentials formatted by other tools no longer cause refresh timeouts or lost tokens. Failed saves no longer retry for 60 seconds when no other process is refreshing ([#20601](https://github.com/can1357/oh-my-pi/issues/20601), [#20602](https://github.com/can1357/oh-my-pi/pull/20602) by [@noahgaertner](https://github.com/noahgaertner)).
- Sessions now recover on their own when the auth broker URL returns an error, such as a proxy's 403 during a DNS outage, instead of failing until restart ([#19236](https://github.com/can1357/oh-my-pi/issues/19236)).
- Opening the credential store at startup no longer fails with `database is locked` while another process is writing to the agent database ([#17968](https://github.com/can1357/oh-my-pi/pull/17968) by [@sjawhar](https://github.com/sjawhar)).
- `<think>` or `</think>` inside inline code or code blocks is no longer mistaken for the start or end of a thinking block.
- Thinking-loop detection now catches real loops in languages written without spaces between words, such as Chinese, Japanese, and Thai. It no longer interrupts valid reasoning that repeats English tool or metric names ([#20096](https://github.com/can1357/oh-my-pi/issues/20096)).
- Anthropic requests now use `HTTPS_PROXY`, `https_proxy`, and `ALL_PROXY` without requiring `PI_PROXY` ([#21006](https://github.com/can1357/oh-my-pi/issues/21006)).
- Anthropic sessions no longer rebuild the whole prompt cache when a tool-heavy turn follows a pause of more than about 4.5 minutes ([#20606](https://github.com/can1357/oh-my-pi/pull/20606) by [@Phantasma98](https://github.com/Phantasma98)).
- Requests now switch to another account or a fallback model when a provider rejects them for insufficient credit ([#20403](https://github.com/can1357/oh-my-pi/pull/20403) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Context-window overflow errors now trigger compaction and a retry whenever the provider's error code identifies the overflow, even if the error message wording is unfamiliar ([#20401](https://github.com/can1357/oh-my-pi/pull/20401) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Image references that can't be resolved are now replaced with text placeholders instead of causing invalid image requests in OpenAI Responses, Chat Completions, and Cursor ([#20903](https://github.com/can1357/oh-my-pi/issues/20903), [#20906](https://github.com/can1357/oh-my-pi/pull/20906) by [@koeria](https://github.com/koeria)).
- OpenAI Chat Completions now keeps declared tool calls and their results when replaying history, including tools with dotted names such as `power.state` ([#20633](https://github.com/can1357/oh-my-pi/pull/20633) by [@joshuaswarren](https://github.com/joshuaswarren)).
- Replaying stored OpenAI Responses output no longer fails with an unknown-parameter error for `created_by` on OpenAI, Azure, Codex, or WebSocket routes ([#20617](https://github.com/can1357/oh-my-pi/pull/20617) by [@sjawhar](https://github.com/sjawhar)).
- Claude usage reports now label premium Team seats as "Team 5x" instead of "Max 5x" ([#20677](https://github.com/can1357/oh-my-pi/pull/20677) by [@ndecool](https://github.com/ndecool)).
- Z.AI account ranking now handles usage reports that have multiple quota meters or no absolute credit values ([#9979](https://github.com/can1357/oh-my-pi/pull/9979) by [@aleister1102](https://github.com/aleister1102)).
- Pi-native streaming now honors a configured `Authorization` header regardless of capitalization and falls back to the API key when the header is missing or empty ([#20472](https://github.com/can1357/oh-my-pi/pull/20472) by [@enieuwy](https://github.com/enieuwy)).
- Requests canceled while they are being prepared are no longer sent, even when a custom `fetch` ignores abort signals ([#20673](https://github.com/can1357/oh-my-pi/pull/20673) by [@sjawhar](https://github.com/sjawhar)).

## [19.3.0] - 2026-11-28

### Breaking Changes

- Removed `KnownProvider` and `OAuthProvider`. Use `Provider` and `OAuthProviderId`, respectively; provider IDs are plain strings.
- Rename OpenAI `promptCache.breakpoint` from `latest-stable-message` to `message-boundaries` in your configuration. Explicit caching now marks the leading instructions, each user message, and each consecutive group of tool outputs so later requests can reuse cached prefixes. Nested gateway cache markers are rejected ([#12880](https://github.com/can1357/oh-my-pi/pull/12880) by [@ZenAlexa](https://github.com/ZenAlexa)).
- Import the `SPEECH_FORMATS` value from `@oh-my-pi/pi-catalog/types`. The `SpeechFormat` type is still exported by this package ([#19183](https://github.com/can1357/oh-my-pi/pull/19183) by [@Xytronix](https://github.com/Xytronix)).

### Added

- Added encryption at rest for SQLite credentials, backed by the OS credential vault. Set `encrypt: true` on `SqliteAuthCredentialStore.open()` or `.unlock()` to enable it, or `encrypt: false` to decrypt existing credentials and stop using the vault. The `"auto"` mode preserves an existing store’s mode and encrypts a new store only if the vault is available without prompting. Local `agent.db` uses `"auto"` unless overridden by `auth.encrypt` or `OMP_AUTH_ENCRYPT`. macOS builds without a Team ID signature do not access the vault.
- `omp usage` now reports Venice USD and DIEM balances, available bundled credits, and the DIEM epoch reset with a regular API key ([#20701](https://github.com/can1357/oh-my-pi/pull/20701) by [@dagurval](https://github.com/dagurval)).
- Added xAI speech-to-text transcription (`xai-stt`), including through the authentication gateway ([#19184](https://github.com/can1357/oh-my-pi/pull/19184) by [@Xytronix](https://github.com/Xytronix)).
- Mock provider responses can set `upstreamModel` to report a serving model different from the one requested ([#20466](https://github.com/can1357/oh-my-pi/pull/20466) by [@byhow](https://github.com/byhow)).
- Devin models now support the `priority` service tier for faster inference at the corresponding priority price.
- `synthesizeSpeech` uses the model’s configured voice when none is requested. Use `speechModelSupportsFormat` to check which audio formats a model supports via `Model.speechFormats` ([#19183](https://github.com/can1357/oh-my-pi/pull/19183) by [@Xytronix](https://github.com/Xytronix)).
- Added `kimi-code-global` support for streaming and quota reporting through Kimi Code’s global region ([#15889](https://github.com/can1357/oh-my-pi/pull/15889) by [@z80dev](https://github.com/z80dev), [#20509](https://github.com/can1357/oh-my-pi/pull/20509) by [@digi4care](https://github.com/digi4care)).
- Added the `onDiscardedAttempt` stream callback to track attempts discarded during safe retries that may still incur charges. Attempts with neither token usage nor charges are omitted ([#20667](https://github.com/can1357/oh-my-pi/issues/20667), [#20806](https://github.com/can1357/oh-my-pi/pull/20806) by [@wapenshaw](https://github.com/wapenshaw)).
- Factory Droid now supports `xhigh` thinking on Gemini models that offer it, such as Gemini 4 Neon ([#19841](https://github.com/can1357/oh-my-pi/issues/19841)).
- Set `PI_ANTHROPIC_OAUTH_CALLBACK_PORT` to override the Anthropic OAuth callback port. The default is `54545`; use `0` to select a free port automatically ([#14135](https://github.com/can1357/oh-my-pi/issues/14135)).
- Added the `sign-out` provider hook and `OAuthApi.signOut`. Removing a login now runs the provider’s hook to clear secrets stored outside the credential store and revoke the OAuth grant.

### Changed

- GitHub Copilot now distinguishes AI-credit billing from premium-request billing. Claude and GPT replies record server-reported AI-credit charges and their token-type breakdown in `usage.aiu`, or set `usage.aiuMissing` when no charge was reported. AI-credit accounts show “AI Credits” in quota reports and omit `usage.premiumRequests` estimates; request-billed accounts retain their existing reporting, and accounts with unknown billing still retain the estimate ([#20667](https://github.com/can1357/oh-my-pi/issues/20667), [#20806](https://github.com/can1357/oh-my-pi/pull/20806) by [@wapenshaw](https://github.com/wapenshaw), [#20807](https://github.com/can1357/oh-my-pi/pull/20807) by [@wapenshaw](https://github.com/wapenshaw)).
- GitHub Copilot’s `gpt-6.2-sol` now defaults to detailed reasoning summaries to avoid blank summaries. Explicit settings still take precedence ([#20804](https://github.com/can1357/oh-my-pi/pull/20804) by [@wapenshaw](https://github.com/wapenshaw)).
- xAI text-to-speech now supports configurable playback speed, PCM output, and inputs up to 60,000 characters.
- The tool-call loop guard now catches repeated calls that differ only in numeric arguments when the assistant repeats its text, without interrupting pagination or work across distinct file paths ([#13426](https://github.com/can1357/oh-my-pi/pull/13426) by [@nick-maderight](https://github.com/nick-maderight)).

### Fixed

- Codex accounts with only a weekly quota are no longer deprioritized by the 85% short-window usage guard ([#20958](https://github.com/can1357/oh-my-pi/issues/20958)).
- Codex now fires `after_provider_response` for extensions, providing SSE response metadata and one upgrade notification per WebSocket connection ([#20952](https://github.com/can1357/oh-my-pi/issues/20952)).
- OpenAI Responses retries after an empty completion keep their original provider session without restoring it for subsequent turns after a model switch ([#20858](https://github.com/can1357/oh-my-pi/pull/20858) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Fixed DeepSeek requests failing after a tool result quoted reserved chat-template tokens ([#20832](https://github.com/can1357/oh-my-pi/pull/20832) by [@dany-on-demand](https://github.com/dany-on-demand)).
- Usage checks no longer send private gateway credentials to a built-in provider’s public quota service.
- Authentication-gateway (`pi-native`) requests no longer send unsupported options, including `providerOptions`, `cwd`, and fallback-credit replay bodies.
- Speech synthesis now raises `ProviderHttpError` if a successful HTTP response contains JSON instead of audio, using the reported error status or `502` if none is provided ([#19183](https://github.com/can1357/oh-my-pi/pull/19183) by [@Xytronix](https://github.com/Xytronix)).
- `omp usage` now reports Kimi Code plan limits for API-key-only logins, including global-region keys ([#12405](https://github.com/can1357/oh-my-pi/pull/12405) by [@evanmaranzano](https://github.com/evanmaranzano), [#20509](https://github.com/can1357/oh-my-pi/pull/20509) by [@digi4care](https://github.com/digi4care)).
- Signing back in to an MCP OAuth server now clears the disabled credential left by a failed refresh ([#20627](https://github.com/can1357/oh-my-pi/issues/20627)).
- Fixed GitHub Copilot Claude replies being replaced by a cached-data-not-found placeholder ([#20678](https://github.com/can1357/oh-my-pi/issues/20678)).
- `/session pin` now preserves the selected account even when automatic account selection is already in progress ([#20634](https://github.com/can1357/oh-my-pi/issues/20634), [#20638](https://github.com/can1357/oh-my-pi/pull/20638) by [@roboomp](https://github.com/roboomp)).
- OpenAI Responses and Codex now record provider-reported `input_transformations` on the message ([#19721](https://github.com/can1357/oh-my-pi/issues/19721)).
- Vertex AI API-key requests now honor `GOOGLE_CLOUD_PROJECT`, allowing access to models published only in the global location ([#18827](https://github.com/can1357/oh-my-pi/issues/18827)).
- Fixed OAuth login on Android and Termux when the app cannot enumerate network interfaces ([#16127](https://github.com/can1357/oh-my-pi/issues/16127)).
- Anthropic streaming rate limits now report HTTP `429` even after text has started streaming. Overload errors before output report `529` ([#20835](https://github.com/can1357/oh-my-pi/pull/20835) by [@sjawhar](https://github.com/sjawhar)).
- The tool-call loop guard now stops repeated turns that call only nonexistent tools, even when the tool names or arguments vary ([#10876](https://github.com/can1357/oh-my-pi/issues/10876)).
- OpenCode Zen free models now show an explanation and point to `/model` instead of rejecting and disabling stored keys. Those keys remain usable for paid models ([#12306](https://github.com/can1357/oh-my-pi/issues/12306)).
- Fixed Anthropic rejecting follow-up requests after an interrupted Claude turn replayed unsigned reasoning as plain text ([#19740](https://github.com/can1357/oh-my-pi/issues/19740)).
- Authentication-gateway requests now honor configured `Authorization` headers regardless of capitalization and fall back to the API key if the header is empty or absent ([#20472](https://github.com/can1357/oh-my-pi/pull/20472) by [@enieuwy](https://github.com/enieuwy)).
- Inference requests canceled while their bodies are being prepared are no longer sent.
- Reasoning-loop detection now handles Chinese, Japanese, Thai, and other unspaced writing systems without mistaking recurring English terms for loops ([#20096](https://github.com/can1357/oh-my-pi/issues/20096)).
- Claude usage reports now label premium Team seats “Team 5x” rather than “Max 5x.”
- OpenCode Go usage limits remain visible when using first-party models such as Gemini and Jev.
- Devin sessions now switch to another stored login when the active login has exhausted its weekly quota and has no on-demand balance, instead of continuing to fail requests ([#20524](https://github.com/can1357/oh-my-pi/pull/20524) by [@will-bogusz](https://github.com/will-bogusz)).

### Removed

- Removed the paused Google Antigravity provider (`google-antigravity`) and the Gemini CLI Cloud Code Assist transport (`google-gemini-cli`). Gemini remains available through a Gemini API key or Vertex AI.

## [19.2.1] - 2026-11-25

### Added

- Fast-tier requests now prefer eligible credentials, including Codex plans with Ultrafast, Claude accounts with fast mode, and stored or environment API keys. Eligible accounts continue serving on paid overage and within their reserve, while normal load balancing resumes when the requested tier is unavailable or refused.

### Changed

- Embeddings, transcription, and video errors now present upstream error messages clearly when available instead of exposing raw JSON response bodies.

### Fixed

- Fixed Codex requests incorrectly sending a service tier to accounts whose plans do not support it.
- Successful OAuth token refreshes now restore normal account selection after a temporary refresh outage.

## [19.2.0] - 2026-11-25

### Breaking Changes

- maxInFlightRequests limits are now scoped per process unless the host configures a ProviderSlotBroker; the previous cross-process lease-directory mechanism has been removed.

### Added

- Added ProviderSlotBroker support through configureProviderSlotBroker(broker), allowing hosts such as coding-agent to coordinate maxInFlightRequests limits across processes.
- Added AssistantMessage.errorFromAgentLoop to distinguish errors caused by the agent loop from errors returned by the provider.
- OpenAI- and Anthropic-compatible requests to custom hosts now include an x-session-id header when the host does not provide its own session header, preserving conversation affinity through gateways and proxies. Official OpenAI, Anthropic, and Codex APIs are unchanged.
- Added an "Anthropic (Claude Pro/Max, 1-year token)" login that lasts a year instead of 30 days and never refreshes; image uploads to Anthropic's Files API stay with the regular login.
- Added regional and custom endpoint selection to /login otari, storing non-US endpoints with the account so EU and self-hosted deployments do not need OTARI_BASE_URL configured separately.

### Changed

- Requests waiting for maxInFlightRequests capacity now begin immediately when capacity is released, rather than relying on periodic polling.
- omp auth-gateway now preserves Codex session and thread headers and uses Claude Code and OpenCode session identifiers for prompt-cache affinity, improving cache reuse through the gateway.
- Anthropic (Claude Pro/Max) logins now refresh the way Claude Code 2.1.332 does and are disabled only when Anthropic rejects the refresh token with `invalid_grant`; a failed background refresh no longer fails requests while the access token is still valid, and a 403 "OAuth token has been revoked" refreshes the same login before switching accounts.
- Reduced CPU spent scanning streamed DeepSeek prose and long inline code spans that quote template tokens.

### Fixed

- Fixed generate_image edits through OpenAI-compatible gateways that rejected the documented JSON image-edit format.
- Anthropic OAuth accounts explicitly rejected by an organization are now excluded from account rotation for seven days, including across sessions and restarts.
- Fixed text-encoded tool calls from DeepSeek, Kimi K2, and Qwen models on OpenRouter Responses-compatible routes, allowing them to stream as normal tool calls instead of failing or triggering retries.
- Fixed GitHub Copilot Gemini requests failing when MCP tool schemas contain union types such as ["string", "null"].
- Reduced duplicate retries for openai-completions streams that receive an HTTP 500 response.
- Fixed omp usage for Synthetic weekly-only plans so it displays weekly credit usage and the next regeneration time.
- Fixed antigravity-cli quota exhaustion and unavailable-model handling so affected accounts are correctly rotated or blocked and reported reset times are honored.
- Fixed Gemini models on OpenRouter losing reasoning during long tool-call loops.
- Fixed prompt-cache misses for /btw and other side turns on OpenCode Go and Zen.
- Fixed antigravity-cli losing conversation context during OAuth refreshes and when restoring saved turns after generation metadata compaction.

## [19.1.1] - 2026-11-23

### Added

- Added `AssistantMessage.requestId`, populated from Anthropic’s `request-id` response header, so failed or refused requests retain the identifier needed for Anthropic support.
- Added `GET /v1/pi/models` to `omp auth-gateway`, serving the gateway's model catalog (limits, thinking levels, pricing) to pi-native clients.

### Changed

- Devin account selection now prioritizes logins with remaining daily or weekly quota, then accounts funded by on-demand balance, while skipping accounts with no available capacity. Devin logins also track email, user ID, and organization so separate organizations are distinguishable in `omp usage` and `auth.accountPolicies`; existing logins must be reauthenticated to populate this information.
- Billing failures from providers are now treated as usage limits, allowing retries to rotate accounts and continue through the model fallback chain.
- Provider usage reports registered by extensions now persist across omp processes, avoiding unnecessary repeated usage-endpoint checks.
- Requests that stall during provider operations are now classified as timeouts, allowing automatic fallback to another model.
- Reduced idle memory usage by loading prompt-perturbation data only when perturbation is enabled for a request.

### Fixed

- Fixed split tool-call handling so models configured with `splitToolCalls` receive each tool call together with its corresponding result in the correct message order.
- Fixed `apple/on-device` finish-reason handling so requests no longer emit spurious stderr warnings and correctly report recognized stop or length completions.
- Improved local validation for empty Anthropic requests by reporting the model, provider, and received message count instead of an opaque provider error.
- Fixed OpenAI and Codex requests failing on MCP tool schemas containing unsupported unescaped character patterns.
- OpenRouter Responses requests that end in an unbilled encrypted reasoning item now surface the underlying provider failure instead of completing silently.
- Fixed preservation of Gemini thought signatures across tool calls when using Portkey or the authentication gateway.
- Fixed the thinking-loop guard incorrectly retrying final answers containing long Markdown tables or similarly shaped JSON records.
- Fixed strict tool-schema conversion so object properties that accept arbitrary fields are not incorrectly restricted to empty objects.
- Fixed `antigravity-cli` models failing to receive images returned by tools such as `read`.
- Fixed transient proxy errors from disrupting snapshot streaming and disabling usage reporting for the remainder of the process.
- Fixed concurrent Antigravity CLI sessions for the same account failing during credential staging.
- Fixed OpenAI Codex WebSocket continuations so sticky turn routing information is preserved for subsequent requests.
- Improved recovery from a corrupt `agent.db` so readable provider credentials are restored where possible and disabled credentials remain disabled.

## [19.1.0] - 2026-11-21

### Added

- Added provider hooks (`setProviderHooks` in `@oh-my-pi/pi-ai/provider-hooks`), which replace a provider's stream adapter or image generation while its models keep their api.
- Added opt-in prompt perturbation: model-visible prompt prose and tool descriptions use a per-install wording chosen from a committed paraphrase pool covering every static system- and tool-prompt line. Models enable it with the `prompt-perturbation` KDL axis; `OMP_PROMPT_PERTURBATION=1`/`0` forces it on or off.

### Changed

- The Cursor provider forwards `bash` instead of `write` so staged previews can be finalized
- Increased provider stream watchdog defaults from 5 to 15 minutes, preventing slow one-shot completions from being interrupted prematurely.
- Extended Gemini reasoning-stream protection to allow longer planning sequences before interruption.

### Fixed

- Broker-backed credential stores now detect a login the broker stores but does not serve and keep it in the local `agent.db` (`HybridAuthCredentialStore`) instead of losing it on the next snapshot; a broker-only `RemoteAuthCredentialStore` fails the upload with `AuthBrokerUnservedProviderError`.
- OpenAI Codex requests no longer send the `session_id` and `conversation_id` headers; the session goes out only as `session-id`, like the Codex CLI, so proxies that reject underscore header names (Envoy, nginx defaults) pass them ([#20018](https://github.com/can1357/oh-my-pi/issues/20018))
- Preserved the intended conversation structure when a user message follows a tool result for models that fold user messages after tool results.
- LiteLLM requests now rotate to another configured API key when a 422 budget-exceeded response disables the current key. ([#19860](https://github.com/can1357/oh-my-pi/issues/19860))
- GPT-6.2 system prompts are now sent as leading developer messages through third-party Responses proxies, enabling prompt caching and avoiding unnecessary full-rate input charges on subsequent turns. ([openai/codex#62312](https://github.com/openai/codex/issues/62312))
- Improved thinking-mode detection across request formats, avoiding unnecessary retries and correctly remembering formats accepted or rejected by the server. ([#19758](https://github.com/can1357/oh-my-pi/pull/19758) by [@eggpeat](https://github.com/eggpeat))
- Auth refresh failures that could cause an access token to expire before the next retry are now surfaced with a warning instead of remaining visible only in debug logs. ([#19590](https://github.com/can1357/oh-my-pi/pull/19590) by [@will-bogusz](https://github.com/will-bogusz))
- Chat Completions now preserve reasoning returned only in `reasoning_details`, including reasoning from Bifrost Gemini. ([#19595](https://github.com/can1357/oh-my-pi/pull/19595) by [@Xytronix](https://github.com/Xytronix))
- Antigravity quota exhaustion is now reported as a 429 rate-limit error, allowing configured retries, credential rotation, and model fallback behavior to apply correctly instead of treating the response as assistant text. ([#19382](https://github.com/can1357/oh-my-pi/pull/19382) by [@gimso2x](https://github.com/gimso2x))
- Anthropic requests now preserve prompt caching when tools are activated later in a conversation, avoiding unnecessary system-prompt and transcript cache rewrites. ([#19826](https://github.com/can1357/oh-my-pi/issues/19826))

## [19.0.1] - 2026-11-19

### Fixed

- Fixed GIF images failing Liquid AI judgments with HTTP 422; they are now sent as PNG ([#19757](https://github.com/can1357/oh-my-pi/pull/19757) by [@alphastorm](https://github.com/alphastorm))
- Anthropic strict-tool fallback now treats a Vertex org-policy rejection of `structured_outputs` (`allowedPartnerModelFeatures` / "disallowed feature structured_outputs") as a strict-tools rejection, retries once without `strict`, and pins `strictToolsDisabled` ([#19576](https://github.com/can1357/oh-my-pi/issues/19576)) ([#19655](https://github.com/can1357/oh-my-pi/pull/19655) by [@koeria](https://github.com/koeria))
- Kiro requests rejected with `Input is too long.` or `CONTENT_LENGTH_EXCEEDS_THRESHOLD` can now recover through conversation compaction ([#19723](https://github.com/can1357/oh-my-pi/pull/19723) by [@emotionbug](https://github.com/emotionbug))
- Kiro thinking off now turns reasoning off instead of running the model's default effort; models that cannot disable reasoning use their lowest effort ([#19722](https://github.com/can1357/oh-my-pi/pull/19722) by [@emotionbug](https://github.com/emotionbug))
- Kiro `/usage` shows purchased add-on credits, and an account whose plan credits are spent keeps serving while add-on credits remain ([#19724](https://github.com/can1357/oh-my-pi/pull/19724) by [@emotionbug](https://github.com/emotionbug))
- Kiro Identity Center logins in AWS GovCloud (US) now list profiles in `us-gov-west-1` and `us-gov-east-1` instead of the commercial regions, which reject GovCloud tokens ([#19726](https://github.com/can1357/oh-my-pi/pull/19726) by [@TechDufus](https://github.com/TechDufus))
- Statusless gateway errors reading `stream interrupted` now retry like `stream was interrupted` instead of ending the turn ([#19709](https://github.com/can1357/oh-my-pi/issues/19709)).

## [19.0.0] - 2026-11-18

### Added

- Added a `prewarm` stream option for Anthropic Messages requests to refresh prompt caches without generating billable output; it is rejected for budget thinking, forced tool choice, and structured output.
- Claude usage reports now include the account subscription plan in `metadata.subscriptionPlan`, supporting Max 5x, Max 20x, Pro, Team, and Enterprise plans.
- Added `retryUnreachableBroker` and `onBrokerRetry` options to `discoverAuthStorage`, allowing hosts to control startup retries for temporarily unavailable authentication brokers and display retry status.

### Fixed

- Fixed Claude account failover after a shared weekly usage limit recovers, ensuring accounts become available again when usage reporting no longer shows that window.
- Authentication broker startup now tolerates temporary broker restarts and connection interruptions by retrying for up to 30 seconds, while still failing immediately for rejected tokens or malformed snapshots.
- Improved authentication broker compatibility across client and broker versions by tolerating unknown credential, usage, and observed-usage fields and values.
- Fixed Codex Spark usage meters so reports that identify the meter only by `metered_feature` remain correctly scoped to the Spark model.
- Fixed Antigravity CLI requests for models whose available IDs include effort suffixes, such as resolving `gemini-4-hydrogen` when only `gemini-4-hydrogen-high` is offered.

## [18.22.2] - 2026-11-18

### Added

- Added the native Kiro provider: sign in with AWS IAM Identity Center, AWS Builder ID, Google, GitHub, or a Kiro API key (`KIRO_API_KEY`), stream responses with reasoning, tool calls, and images, and report Kiro credits in `/usage` ([#18955](https://github.com/can1357/oh-my-pi/pull/18955) by [@Xytronix](https://github.com/Xytronix), based on [#14215](https://github.com/can1357/oh-my-pi/pull/14215) by [@ajdiyassin](https://github.com/ajdiyassin))
- Added a `definitive` option to `OAuthError`; `isDefinitiveOAuthFailure` now takes the error object and disables a credential marked definitive without matching its message ([#18955](https://github.com/can1357/oh-my-pi/pull/18955) by [@Xytronix](https://github.com/Xytronix))
- `buildAnthropicSearchHeaders` takes `extraBetas`, request-specific betas sent beside the web search beta ([#18125](https://github.com/can1357/oh-my-pi/pull/18125) by [@will-bogusz](https://github.com/will-bogusz))
- Added `omitDemotedReasoning` to `StreamOptions`: an Anthropic request leaves out other models' reasoning that it would otherwise replay as text, and a refused request reports how many such blocks it carried in `demotedReasoningBlocks` ([#10407](https://github.com/can1357/oh-my-pi/issues/10407)) ([#17610](https://github.com/can1357/oh-my-pi/pull/17610) by [@will-bogusz](https://github.com/will-bogusz))

### Fixed

- Fixed shutting down or cancelling an omp session making every other session sharing the agent directory see its OAuth accounts as depleted for 5 minutes; still-valid tokens are also served during shutdown ([#19607](https://github.com/can1357/oh-my-pi/issues/19607))
- OAuth accounts refreshed through an auth broker keep their stored routing metadata (such as an API endpoint) in the key built for the request, instead of losing it after the first refresh ([#18955](https://github.com/can1357/oh-my-pi/pull/18955) by [@Xytronix](https://github.com/Xytronix), based on [#14215](https://github.com/can1357/oh-my-pi/pull/14215) by [@ajdiyassin](https://github.com/ajdiyassin))
- Fenced (```thinking) reasoning with very long unbroken lines no longer slows down as it streams ([#19493](https://github.com/can1357/oh-my-pi/pull/19493) by [@H4vC](https://github.com/H4vC))
- Fixed Anthropic requests that replay a signed server-compaction block still asking for a message thread, which the API refuses (`thread_unsupported_request`), so every such request first paid a rejected round trip before resending without the thread ([#19473](https://github.com/can1357/oh-my-pi/pull/19473) by [@alphastorm](https://github.com/alphastorm))
- Anthropic requests whose connection drops before any response now say how long after the request started it dropped and whether the request body was still uploading or had all been written to the socket, with its size, instead of a bare "Connection error." ([#18624](https://github.com/can1357/oh-my-pi/pull/18624) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed Anthropic requests dropping the reasoning of earlier non-Claude turns signed in under another credential, or kept through a compaction; it is now replayed like other models' reasoning ([#7241](https://github.com/can1357/oh-my-pi/issues/7241)) ([#17610](https://github.com/can1357/oh-my-pi/pull/17610) by [@will-bogusz](https://github.com/will-bogusz))

## [18.22.1] - 2026-11-17

### Added

- Added support for request-specific Anthropic beta headers through the `extraBetas` option in `buildAnthropicSearchHeaders`.
- Added `omitDemotedReasoning` to `StreamOptions`, allowing Anthropic requests to omit other models' reasoning that would otherwise be replayed as text; refused requests report the omitted block count in `demotedReasoningBlocks`.
- Usage reports can now include the credential ID used by API-key or OAuth credentials, and `AuthStorage.sessions.sticky` provides a read-only lookup for the credential serving a session.
- Added `riskAcknowledgement` to `OAuthPrompt`, allowing hosts to display login-warning acceptance text even when they decline input before the authorization URL is shown.
- `remoteCompaction: { api: "anthropic-messages", enabled: true }` opts an Anthropic model at a gateway `baseUrl` outside the known deployments into on-demand compaction; `enabled` alone keeps such a gateway excluded, and a reroute away from the configured endpoint still has to reach a known deployment. `isBuiltinApi()` tells a built-in request adapter from an extension's custom api ([#19580](https://github.com/can1357/oh-my-pi/pull/19580) by [@ryanskidmore](https://github.com/ryanskidmore))

### Changed

- OpenAI Codex requests now track the latest compatible `@openai/codex` client version automatically, with an optional `PI_AI_CODEX_CLIENT_VERSION` override, so newly available Codex models can be used without updating omp.
- Updated OpenAI Codex request formatting and ChatGPT token-refresh reporting to match Codex CLI 0.169.
- Updated Claude Code and Gemini CLI client version identifiers to 2.1.326 and 0.68.0, respectively.

### Fixed

- Fixed OpenAI Decisions usage accounting for gateways that report `prompt_tokens` and `completion_tokens` instead of `input_tokens` and `output_tokens`.
- Improved streaming performance for fenced thinking content containing very long unbroken lines.
- Fixed Anthropic requests replaying signed server-compaction blocks with unsupported thread metadata, avoiding a rejected request before retrying.
- Improved diagnostics for Anthropic connections that drop before a response by reporting elapsed time, upload state, and request size.
- Fixed Anthropic conversations losing reasoning from earlier non-Claude turns or turns retained through compaction.
- Fixed credential rotation and retry timing for custom providers using the Zhipu Coding Plan endpoint so Beijing-time quota resets are honored.
- Fixed Claude Fable and Mythos usage-limit errors so rotation selects a sibling account with available quota when possible.
- Invalid Antigravity CLI tool arguments now return validation errors and the expected schema to the model instead of ending the turn.
- Abandoned Antigravity CLI login directories without credentials are automatically cleaned up after 24 hours.
- Improved reliability of managed Antigravity CLI downloads on slow connections and provided more useful progress and timeout errors.
- Fixed Antigravity CLI host tools with mixed-type union schemas being published incorrectly, allowing subagents to submit results.
- Fixed Codex assistant messages in the `partial_answer` phase losing their phase when stored and replayed.

## [18.22.0] - 2026-11-16

### Fixed

- Fixed slow streaming of Gemma tool calls with large arguments.

## [18.21.0] - 2026-11-16

### Added

- Added automatic detection of thinking capabilities for previously unknown models, with persistent results and support for alternate effort and token-budget request formats.

## [18.20.3] - 2026-11-16

### Breaking Changes

- Removed the public `isXdDevicePath` export from `providers/cursor-pi-args`. Ranged reads of `xd://` documents now use the standard line-selector behavior.

### Fixed

- Fixed rate-limit handling for Mistral and other OpenAI-compatible providers so requests with no available allowance fail immediately with an actionable error suggesting a model or plan change.
- Fixed Anthropic OAuth requests for pooled Claude accounts to report accurate device and account information, including after credentials are rotated during a request.

## [18.20.2] - 2026-11-14

### Added

- Added the Antigravity CLI ACP provider with managed installation, Google sign-in, refreshable distributed credentials, host tools, and retained conversations across tool steps and history changes.

## [18.20.1] - 2026-11-14

### Added

- Added `setUnpausedProviders()` to `@oh-my-pi/pi-ai/oauth`, allowing applications to re-enable providers paused by authentication rules; loaded credential pools and extension logins recognize the change on their next read.

### Changed

- Updated Vertex AI Gemini requests to use the v1beta1 API, restoring support for long Gemini responses.
- Improved Google Antigravity quota recovery so Gemini 4 Argon access can resume after quota or plan changes when shared Gemini capacity is available.
- Improved Amazon Bedrock region selection to honor a configured regional endpoint before falling back to `us-east-1`.

### Fixed

- Fixed Gemini 4 responses that exceed a single output segment across Google, Vertex AI, Gemini CLI, and Antigravity, ensuring long responses continue generating and are delivered as one complete reply.
- Fixed Cursor conversations so hook-added prompt content remains in the current user message and conversation context is correctly preserved across turns.
- Fixed Amazon Bedrock streaming so malformed responses fail promptly and interrupted responses are retried rather than treated as complete.
- Fixed Claude account recovery when usage reports contain only one shared usage window.
- Fixed OpenRouter conversations with Kimi and DeepSeek so reasoning context is preserved when switching models.
- Fixed Xiaomi MiMo Token Plan authentication to use the correct regional endpoint, including for models loaded from bundled or cached configuration.
- Fixed Perplexity sign-in in the login flow and setup wizard, including email-code and browser-based SSO authentication.
- Stopped native judges from retrying gateway errors caused by exhausted upstream credentials while retaining retries for other transient 502 errors.
- Fixed simple completion and authenticated gateway chat routes so supported providers receive stop-sequence and frequency-penalty settings.
- Fixed Muse sessions after credential changes, key rotation, or idle resume so subsequent turns can continue normally.

## [18.20.0] - 2026-11-12

### Added

- Added the `google-decisions` judgment API for Google's Gemini Decisions API (`gemini-decision-1`), with text and image input ([#19060](https://github.com/can1357/oh-my-pi/pull/19060) by [@kevcube](https://github.com/kevcube))
- Added `apiKey` to successful `OAuthAccessResolution` results from `oauth.accessById()` and `oauth.accessAll()`: the key normal requests send for that account, which differs from `accessToken` for providers with structured credentials ([#19030](https://github.com/can1357/oh-my-pi/pull/19030) by [@Xytronix](https://github.com/Xytronix))
- Added an optional `exemptionAlias` to `ToolCallLoopGuard` so transport calls can match the dispatched tool's name in `exemptTools` ([#18860](https://github.com/can1357/oh-my-pi/issues/18860))
- Added the `liquid-systemone` judgment API for Liquid AI's decision models, which rejects image sets over Liquid's 10,000 32×32-patch request cap before sending ([#18076](https://github.com/can1357/oh-my-pi/issues/18076), [#18100](https://github.com/can1357/oh-my-pi/pull/18100) by [@SuperUserA](https://github.com/SuperUserA))
- Added the `nace-systemone` judgment API for Nace's Drex decision models, which sends images as Drex's top-level `images` data URLs and replaces the base64 image, audio, video and PDF data URLs that Drex rejects in judged text with a description ([#18950](https://github.com/can1357/oh-my-pi/pull/18950) by [@alphastorm](https://github.com/alphastorm))

### Fixed

- Fixed a spent Codex account retrying every minute for days when its siblings were only refused the requested model: their short model-policy blocks no longer count as a sibling becoming available, so the usage-limit wait follows the spent account's reset and model fallback can take over ([#17637](https://github.com/can1357/oh-my-pi/issues/17637), [#19019](https://github.com/can1357/oh-my-pi/pull/19019) by [@wolfiesch](https://github.com/wolfiesch))
- Auth-gateway client tokens (`serve --clients`) can no longer set who a request is from, who pays, or how the gateway reaches the provider: chat routes drop their request headers, `userProfileId`, `initiatorOverride`, `metadata`, `serviceTier`, `cacheRetention` and the other gateway-only options, while the gateway token keeps them ([#19067](https://github.com/can1357/oh-my-pi/pull/19067) by [@alphastorm](https://github.com/alphastorm))
- Fixed the auth gateway's `/v1/pi/stream` dropping `taskBudget`, `include` and `anthropicPrefixMismatchBehavior`, which its other chat routes accept ([#19067](https://github.com/can1357/oh-my-pi/pull/19067) by [@alphastorm](https://github.com/alphastorm))
- Fixed requests to Vertex AI Mistral partner models (`mistral-medium-3`, `mistral-small-2503`, `codestral-2`) failing because they were sent in Anthropic's request format ([#19010](https://github.com/can1357/oh-my-pi/issues/19010), [#19022](https://github.com/can1357/oh-my-pi/pull/19022) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- Added Gemini's `xhigh` thinking level, sent on the Gemini API and Vertex for models whose ladder exposes it (Gemini 4 Hydrogen).
- Fixed omp failing to start with `ENOTDIR: not a directory, stat '~/.aws/credentials'` when `~/.aws` is a file instead of a directory ([#19083](https://github.com/can1357/oh-my-pi/pull/19083) by [@iamshatter](https://github.com/iamshatter))

## [18.19.0] - 2026-11-12

### Added

- Added the `liquid-systemone` judgment API for Liquid AI decision models, including validation that rejects image sets exceeding Liquid’s 10,000 32×32-patch request limit before submission.

### Fixed

- Fixed Gemini CLI and Antigravity responses losing or misordering thought signatures and reply text, including responses that follow tool calls.
- Fixed Gemini CLI and Antigravity merging reply text around a thought signature, dropping signatures at the start of a reply or after a tool call, and placing a thought ahead of reply text that streamed before it ([#18942](https://github.com/can1357/oh-my-pi/pull/18942) by [@JustasMasiulis](https://github.com/JustasMasiulis))
- Fixed Google Antigravity judging Gemini models by quota buckets they do not consume: Gemini 3.x requests ignore the Gemini 4 Argon weekly bucket, and Argon requests ignore `gemini-weekly`, so an exhausted or low bucket no longer blocks, reserves, or caps an account for the other models ([#16104](https://github.com/can1357/oh-my-pi/issues/16104)).

## [18.18.9] - 2026-11-11

- Fixed Anthropic OAuth turns ending on a model-specific `404 not_found_error` instead of switching to another logged-in Anthropic account that serves the model while keeping the denied account available for other models ([#18799](https://github.com/can1357/oh-my-pi/issues/18799), [#18807](https://github.com/can1357/oh-my-pi/pull/18807) by [@alphastorm](https://github.com/alphastorm))

### Added

- Added `SOFYA_API_KEY` as the env key for the `sofya` provider ([#18185](https://github.com/can1357/oh-my-pi/pull/18185) by [@yusufgurdogan](https://github.com/yusufgurdogan))

### Fixed

- Devin requests no longer send `temperature: 0`: the catalog's `temperature-floor` raises it to `0.0001`, so session titles and Mnemopi memory extraction work on Devin instead of failing with Cascade's opaque `invalid_argument` and silently falling back to another model ([#18423](https://github.com/can1357/oh-my-pi/issues/18423))
- Auth-gateway `/v1/messages` now answers `400 invalid_request_error` for `output_config.format` (and the pre-GA `output_format`) instead of returning 200 with output the schema never constrained, so structured-output clients fall back to prompt-side schemas ([#18842](https://github.com/can1357/oh-my-pi/issues/18842))
- Auth-gateway requests denied only the requested model (Codex ChatGPT account, Cursor plan) now switch to another account and keep the denied one usable for other models, instead of marking a working credential suspect; gateway rotation now follows the same rules as local sessions, including waiting out a sibling's short usage block

## [18.18.8] - 2026-11-11

- Fixed provider in-flight lock cleanup failures being swallowed silently — they are now logged instead of ignored ([#18654](https://github.com/can1357/oh-my-pi/pull/18654) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- Fixed Claude account-wide usage blocks outliving recovery when the account has no running 5-hour window: `/usage` answers `five_hour: null` with no `session` row, and healing and saved-reset clearing treated that as an incomplete report, so a stale block idled a healthy account until its weekly reset and could leave a turn with no account to switch to after a real 429 ([#18801](https://github.com/can1357/oh-my-pi/pull/18801) by [@baekjosh](https://github.com/baekjosh))
- A usage-limited request now moves to another account whose old block live usage shows has lifted, instead of ending the turn because every other account looked blocked ([#18801](https://github.com/can1357/oh-my-pi/pull/18801))

### Fixed

- Fixed concurrent OAuth requests rejected as `claude_code_version_too_old` failing instead of retrying with the required version ([#18651](https://github.com/can1357/oh-my-pi/issues/18651))
- Chat Completions gateway requests preserve explicit tool strict-mode choices, so Codex tools can omit optional arguments when callers set `strict: false` ([#18672](https://github.com/can1357/oh-my-pi/pull/18672) by [@0xeb](https://github.com/0xeb)).

## [18.18.7] - 2026-11-10

### Added

- LiteLLM usage adapter (`@oh-my-pi/pi-ai/usage/litellm`) reporting a gateway's key and user USD budgets ([#17873](https://github.com/can1357/oh-my-pi/pull/17873) by [@maykonmichel](https://github.com/maykonmichel))
- `UsageApi.replaceConfiguredProviders` registers configuration-sourced usage providers between runtime overrides and the built-in resolver, and `UsageProvider.usesRequestKey` makes aggregate usage probe only the key inference would send ([#17873](https://github.com/can1357/oh-my-pi/pull/17873) by [@maykonmichel](https://github.com/maykonmichel))

### Changed

- Providers with a `login-warning` auth rule show their account risk before a new login and start it only after the user answers `yes`; any other answer or a cancel stores nothing, and their login-list entry is marked "(at your own risk)" ([#18499](https://github.com/can1357/oh-my-pi/issues/18499))

### Fixed

- Claude Fable launch resets now report the Fable weekly limit they clear instead of an unknown window ([#18661](https://github.com/can1357/oh-my-pi/pull/18661) by [@TheAifam5](https://github.com/TheAifam5))

## [18.18.4] - 2026-11-09

### Added

- Added the `base64SkipThoughtSignature` compat flag so Gemini gateways that decode `thoughtSignature` as base64 (such as the Hyperspace AI LLM proxy) can receive the unsigned-tool-call bypass sentinel without rejecting the request with a 400 ([#18586](https://github.com/can1357/oh-my-pi/pull/18586) by [@tuandinh0801](https://github.com/tuandinh0801)).

### Changed

- Providers paused by a `disabled` auth rule (currently Google Antigravity) are left out of the built-in login list, refuse login, token refresh and usage probes, resolve no key from any source, and refuse requests and image generation with the pause reason; stored logins are kept and work again once the rule is removed, and an extension that registers its own login under the paused id takes it back ([#18622](https://github.com/can1357/oh-my-pi/pull/18622) by [@H4vC](https://github.com/H4vC))

### Fixed

- Exclusive tools (`edit`, `write`, `eval`, …) called as Cursor MCP tools now keep their place in the tool batch, so a shell or read sent with an edit no longer runs against the old file or starts before an earlier call finishes ([#18502](https://github.com/can1357/oh-my-pi/pull/18502) by [@eggpeat](https://github.com/eggpeat))

## [18.18.2] - 2026-11-08

### Added

- Added edit execution context support for Cursor handlers, allowing integrations to identify frames that materialize native file edits and detect when server-side edits have settled.
- Exported Responses replay utilities so callers can determine which turns are sent as native payload items when estimating or trimming context.

### Fixed

- Fixed rotated credential pools reporting a stale sibling credential's authentication error instead of the exhausted credential's usage-limit status and reset time.
- Fixed OpenAI image edits with multiple input images failing because image parameters were duplicated.
- Fixed Cursor-provider reads of xd:// devices failing due to incorrect device URL handling.
- Fixed Anthropic sessions getting stuck after refused turns containing thinking or redacted-thinking blocks when followed by a steer, reminder, or new prompt.
- Fixed Codex Responses requests losing tool namespaces and developer-provided additional tools when replayed through the authentication gateway.
- Fixed Gemini malformed responses being treated as unhandled stop reasons and losing token usage; they are now handled as transient transport errors.
- Improved Cursor compatibility with TLS-intercepting proxies that block HTTP/2 by falling back to HTTP/1 for subsequent turns.

## [18.18.1] - 2026-11-08

### Fixed

- Cursor exec frames keep tool-batch order: a file mutation (native StrReplace and Write, `write`, `delete`, `pi_edit`, `pi_write`) waits for the calls issued before it, and the calls issued after it wait until it lands, so a Shell sent in the same batch as a StrReplace no longer runs before the edit's write ([#18434](https://github.com/can1357/oh-my-pi/pull/18434) by [@KadirBerkpolat1](https://github.com/KadirBerkpolat1))
- ChatGPT Pro Max (`promax`) counts as Pro for Codex account routing, so a blocked Pro account no longer wins over an open or pinned Pro Max account ([#18399](https://github.com/can1357/oh-my-pi/pull/18399) by [@serverinspector](https://github.com/serverinspector))
- Cursor Shell results no longer end with `Timeout clamped to 3600s (requested 86400s; …)`: Cursor's 24 h `hard_timeout` is capped at the bash tool's 3600 s ceiling before it reaches the tool ([#18433](https://github.com/can1357/oh-my-pi/pull/18433) by [@KadirBerkpolat1](https://github.com/KadirBerkpolat1))
- A 429 or 402 worded like a context overflow (Bedrock's "429 Too many tokens, please wait…") is treated as a rate limit, so it retries and walks the fallback chain instead of compacting ([#18345](https://github.com/can1357/oh-my-pi/pull/18345) by [@nick-maderight](https://github.com/nick-maderight))
- `auth-gateway stdio` and `serve` no longer reject credentialless Apple on-device models ([#18370](https://github.com/can1357/oh-my-pi/issues/18370))

## [18.17.0] - 2026-11-06

### Added

- Added opt-in standard Responses WebSockets for catalog-supported models, with incremental turns and automatic HTTP/SSE fallback; enable through OMP settings ([#17354](https://github.com/can1357/oh-my-pi/pull/17354) by [@TatsukiMeng](https://github.com/TatsukiMeng))
- `AuthStorage` can now be constructed over an `AuthStorageBackend` instead of a credential store, so another thread's instance can serve every call
- Anthropic official-API sessions use message threads, sending only new messages per turn for faster first tokens; toggle with `statefulResponses: false` or `PI_ANTHROPIC_MESSAGE_THREADS=0`/`1`
- Added `devin-cli` (Devin CLI seat key) and `devin-windsurf` (Windsurf Enterprise sign-in) logins, both stored as a `devin` API key ([#13637](https://github.com/can1357/oh-my-pi/pull/13637) by [@pavel-kalmykov](https://github.com/pavel-kalmykov), [#13288](https://github.com/can1357/oh-my-pi/pull/13288) by [@pavel-kalmykov](https://github.com/pavel-kalmykov))
- Factory Droid Gemini 4 Argon requests now match Droid's request and conversation handling ([#17861](https://github.com/can1357/oh-my-pi/pull/17861) by [@will-bogusz](https://github.com/will-bogusz))

### Changed

- Changing the Codex ultrafast service tier now opens a connection for the selected tier, so requests route correctly
- Factory Droid requests and login now match the current Droid client
- Codex HTTP requests (turns, compaction, image generation, web search, model discovery) no longer send `OpenAI-Beta: responses=experimental`, matching the official Codex client

### Fixed

- Fixed account switching stopping at rate-limited accounts; other eligible stored accounts are now tried first
- Fixed OpenRouter Decisions judges ignoring `compat.openRouterRouting` and `compat.extraBody`, including `@provider` pins ([#18140](https://github.com/can1357/oh-my-pi/issues/18140))
- OAuth broker now validates residency, inference-region, and selected-organization metadata in uploaded credentials and remote snapshots
- Fixed Muse Code subscription sessions failing with `403 client_attestation_denied` when tools were available ([#17435](https://github.com/can1357/oh-my-pi/issues/17435), [#17515](https://github.com/can1357/oh-my-pi/pull/17515) by [@harshav167](https://github.com/harshav167), continued in [#18053](https://github.com/can1357/oh-my-pi/pull/18053) by [@abilliontokens](https://github.com/abilliontokens))
- Fixed `xai-tts` failing with `422 missing field language`; `language` now defaults to `auto` ([#17992](https://github.com/can1357/oh-my-pi/pull/17992) by [@Mirceone](https://github.com/Mirceone))
- Fixed Codex WebSocket turns sending malformed incremental input after reconnects or `onPayload` edits, and prewarming busy sockets ([#17809](https://github.com/can1357/oh-my-pi/pull/17809) by [@xiangnan0811](https://github.com/xiangnan0811))
- API-key logins now store keys under the auth rule's `store-as` provider ([#13637](https://github.com/can1357/oh-my-pi/pull/13637) by [@pavel-kalmykov](https://github.com/pavel-kalmykov))
- Fixed `openai-responses`, Codex, and Muse Code continuations after an output limit cut a tool call, including reasoning-first models ([#17847](https://github.com/can1357/oh-my-pi/issues/17847), [#18189](https://github.com/can1357/oh-my-pi/pull/18189) by [@mttzzz](https://github.com/mttzzz))
- Gemini and Vertex malformed-response finishes now report the correct stop reason and keep token usage; RPC prompt errors are reported as retryable
- Fixed reranking when Cohere-compatible responses omit the model field
- Reranking requests now send configured model headers, including custom `Authorization`
- Provider retries no longer retry responses explicitly marked non-retryable

## [18.16.0] - 2026-11-02

### Added

- `/login mistral` signs in through the browser like the Mistral Vibe CLI and stores the minted API key, whose usage counts against the plan's Vibe Code quota instead of pay-as-you-go API credits; `MISTRAL_API_KEY` still works ([#13875](https://github.com/can1357/oh-my-pi/pull/13875) by [@Gauthier-Huguenin](https://github.com/Gauthier-Huguenin), continued in [#17672](https://github.com/can1357/oh-my-pi/pull/17672) by [@abilliontokens](https://github.com/abilliontokens))
- Added `dropsForeignReasoningPayload(turn, model)`, which tells whether `transformMessages` certainly strips a turn's thinking signatures and redacted thinking on the way to `model`, and, for Factory Droid's Gemini wire, `isFactoryDroidGeminiWire(model)` and `keepsFactoryGeminiReasoning(turn)` ([#17607](https://github.com/can1357/oh-my-pi/pull/17607) by [@will-bogusz](https://github.com/will-bogusz))
- Factory Droid Beam 1.0 requests accept tool-call turns that arrive without reasoning ([#17766](https://github.com/can1357/oh-my-pi/pull/17766) by [@will-bogusz](https://github.com/will-bogusz))

### Changed

- Deprecated `formatError` on the embeddings, images, rerank, speech, transcriptions, video, pi-native and SystemOne server modules (now aliases of `codedErrorResponse` / `noStoreErrorResponse` in `auth-gateway/http`) and `asStrict` in `providers/aws-sigv4` (now `asStrictBytes` from `@oh-my-pi/pi-utils`)

### Fixed

- Fixed Factory Droid Fable requests offering Opus 5 as the refusal fallback when your organization's model policy excludes Opus 5; Claude requests now offer only fallback models your account can use, and a request served by another organization's login than the one your model list came from offers none ([#17772](https://github.com/can1357/oh-my-pi/pull/17772) by [@will-bogusz](https://github.com/will-bogusz))

## [18.15.0] - 2026-11-01

### Fixed

- Fixed Codex conversation replay failing with an unknown `internal_chat_message_metadata_passthrough.content_token_count` parameter by omitting backend-internal response metadata from replayed input ([#17590](https://github.com/can1357/oh-my-pi/pull/17590), [#17597](https://github.com/can1357/oh-my-pi/pull/17597) by [@briankeefe](https://github.com/briankeefe)).
- Fixed `service_tier: "ultrafast"` being dropped for OpenAI-family models on custom providers even when the model's `serviceTiers` lists it ([#17577](https://github.com/can1357/oh-my-pi/pull/17577) by [@jakehemmerle](https://github.com/jakehemmerle))
- Fixed Google Vertex requests with Workforce Identity Federation ADC failing token refresh against the wrong endpoint ([#17447](https://github.com/can1357/oh-my-pi/issues/17447)).
- Fixed Anthropic (and other rotating-token) OAuth accounts being signed out automatically when a background usage poll's token refresh got `invalid_grant`, including refreshes a client delegates to an auth broker; usage polling no longer disables credentials, so only a real request's refresh can do that ([#17468](https://github.com/can1357/oh-my-pi/issues/17468))

## [18.14.2] - 2026-10-31

### Breaking Changes

- Replaced `isLoopGuardedModel` with `loopGuardLevel`, which returns `"off"`, `"exact"`, or `"semantic"` from the model's `thinking-loop-guard` catalog rule

### Added

- Added `disableServerSideFallback` to `FactoryDroidOptions` and `SimpleStreamOptions`: a Factory Droid request leaves out the server-side refusal fallback chain and fails, before any of its content is streamed, if another model answers it ([#12229](https://github.com/can1357/oh-my-pi/pull/12229) by [@Xytronix](https://github.com/Xytronix))

### Changed

- DeepSeek and Grok models on Amazon Bedrock now get the same near-duplicate reasoning-loop checks as on other hosts

### Fixed

- Fixed Claude turns failing with "Thinking loop detected" when summarized thinking repeated a progress line such as "Still writing the parser..."; Claude models no longer run the loop guard
- Fixed the loop guard discarding turns from other models whose reasoning summary repeats one status line a few times; whole-line repetition now has to cover about 1 KB before it counts as a loop
- Fixed per-request OpenAI-compatible headers being combined with differently cased model headers instead of overriding them ([#17513](https://github.com/can1357/oh-my-pi/pull/17513) by [@jchanghong023](https://github.com/jchanghong023))
- Fixed a stalled Anthropic stream that keeps sending empty content deltas never timing out, because those deltas were treated as stream progress ([#17484](https://github.com/can1357/oh-my-pi/pull/17484) by [@jchanghong023](https://github.com/jchanghong023))
- Fixed Anthropic-compatible endpoints that put a thinking signature on the streamed content block losing it, so replayed reasoning keeps its signed block ([#17483](https://github.com/can1357/oh-my-pi/pull/17483) by [@jchanghong023](https://github.com/jchanghong023))
- Fixed `AuthStorage.close()` and `replaceStore()` losing a rotated OAuth refresh token when a refresh was still in flight, with or without durable refresh leases; the store now stays open until that token is saved, and new refreshes are refused ([#17518](https://github.com/can1357/oh-my-pi/issues/17518))
- Fixed `/usage` showing Cursor's "Other Models" meter as an inflated dollar amount; it now shows the percentage Cursor reports, like Cursor Models ([#17462](https://github.com/can1357/oh-my-pi/pull/17462) by [@eggpeat](https://github.com/eggpeat))
- Fixed the `omp auth-gateway` Responses endpoint rejecting documented null values for temperature, `top_p`, output limits, reasoning, and reasoning summaries ([#17466](https://github.com/can1357/oh-my-pi/pull/17466) by [@Xytronix](https://github.com/Xytronix)).
- Fixed provider HTTP errors printing the response body twice when the thrown error already carried it, including responses with a retry header ([#17503](https://github.com/can1357/oh-my-pi/pull/17503) by [@metaphoric-dev](https://github.com/metaphoric-dev))
- Fixed Gemini tool calls through the `omp auth-gateway` chat-completions endpoint failing on the next turn: the gateway now returns each call's thought signature in `extra_content` and replays the one a client sends back ([#17509](https://github.com/can1357/oh-my-pi/pull/17509) by [@justdoGIT](https://github.com/justdoGIT))

## [18.14.1] - 2026-10-31

### Added

- Added the `codexAccessPrograms` stream option and `configureCodexAccessPrograms()` process default to turn off the automatic Daybreak Blue `access_programs` request on Codex ([#17508](https://github.com/can1357/oh-my-pi/pull/17508) by [@H4vC](https://github.com/H4vC))
- Added `waitForSibling` to `RotateCredentialOptions`; set it to `false` to skip the short sibling-unblock wait in `limits.rotate()` while still blocking the failed credential ([#17439](https://github.com/can1357/oh-my-pi/pull/17439) by [@wolfiesch](https://github.com/wolfiesch))

### Changed

- Cursor runs served through `omp auth-gateway` are limited to the client's own tools, all advertised as MCP; Cursor's built-in tools (file, shell, edit, todo, web fetch, SCM) are no longer offered on that path ([#17382](https://github.com/can1357/oh-my-pi/pull/17382) by [@eggpeat](https://github.com/eggpeat))

### Fixed

- Fixed native judgment requests (TypeSafe, OpenRouter Decisions, OpenAI Decisions, Workers AI) sending credentials in their state unredacted while credential redaction was on ([#17443](https://github.com/can1357/oh-my-pi/pull/17443))
- Fixed every new Codex session, including each subagent, losing a response and retrying when the native turn lane refuses live steering; once refused, later sessions on the same account, endpoint, and model queue follow-ups for four hours ([#14158](https://github.com/can1357/oh-my-pi/issues/14158), [#17438](https://github.com/can1357/oh-my-pi/pull/17438) by [@wolfiesch](https://github.com/wolfiesch))
- Fixed Cursor models served through `omp auth-gateway` being told their file and shell tools were unavailable while the client ran the calls anyway, in Cursor's own argument shape (edits failed validation); each call now reaches the client as one of its own tools and the turn stops with `toolUse` until the result comes back ([#17382](https://github.com/can1357/oh-my-pi/pull/17382) by [@eggpeat](https://github.com/eggpeat))
- Fixed Cursor models served through `omp auth-gateway` being told each tool call was handed off, which left Composer issuing calls blind and answering their results with empty stops; the gateway now keeps the Cursor run open while the client runs a step's calls and answers them in-band with the client's results on its next request (up to 30 minutes; otherwise the turn is rebuilt from history as before) ([#17382](https://github.com/can1357/oh-my-pi/pull/17382) by [@eggpeat](https://github.com/eggpeat))
- Fixed Anthropic-compatible endpoints behind a relay opening a new connection for every turn: the response body is now drained for up to 2.5 s after `message_stop` instead of being cancelled, so the kept-alive connection is reused ([#17432](https://github.com/can1357/oh-my-pi/pull/17432) by [@flosrn](https://github.com/flosrn))

## [18.14.0] - 2026-10-29

### Breaking Changes

- Moved Anthropic header and endpoint helpers, along with Codex session/transport inspection and OpenAI Responses replay/storage helpers, to dedicated provider modules. Update imports from the previous locations.
- Updated auth-gateway model resolvers to receive `ModelResolveOptions`, including the route's native API wire and the scoped client's accepted grants. Scoped client IDs no longer fall back to scanning all models; resolvers now select the best permitted candidate.

### Added

- Added mTLS support for Anthropic connections through the `CLAUDE_CODE_CLIENT_CERT` and `CLAUDE_CODE_CLIENT_KEY` environment variables.

### Changed

- Provider implementations are now loaded on demand, reducing startup and memory overhead while preserving existing stream timeouts, cancellation, and host overrides.
- Account policy `priority` now takes precedence when usage information is temporarily unavailable, keeping new sessions on the preferred account.
- Improved provider-specific credential usage lookups so they no longer wait for unrelated providers, while preserving cache freshness, cancellation isolation, and complete aggregate reports. The corresponding server-side latency improvement requires an updated auth broker.
- Credential usage is now prefetched during session setup without selecting, pinning, or advancing the OAuth account rotation.

### Fixed

- Fixed Mistral thinking-message replay requests that could be rejected by LiteLLM with a `422 extra_forbidden` error.
- Fixed native Judge API requests missing the `omp/<version>` User-Agent, so omp usage is correctly identified in upstream statistics.
- Fixed Codex capacity-error retries over WebSocket and SSE ignoring provider-supplied `Retry-After` delays and retrying too early.
- Fixed cancelled OAuth refresh requests aborting the entire session, and ensured requests joining an existing refresh can still use the refreshed credential when the original request is cancelled.
- Fixed Cursor models losing omp system-prompt context, including context files, skills, and rules, on subsequent turns or when earlier messages precede the active turn.
- Fixed short-lived commands that refresh OAuth credentials, such as `omp token --force-refresh`, remaining open for several seconds after completing.
- Fixed TypeSafe authentication when `TYPESAFE_BASE_URL` is configured by validating keys against the correct `/v1/models` endpoint.
- Fixed forced tool calls on non-reasoning models causing an unhandled reasoning-effort error.
- Fixed interrupted turns reporting a transport error instead of the caller-provided cancellation reason.
- Fixed long-running pi-native turns being terminated before their first event by fetch or proxy timeouts by supporting keepalives and the configured first-event timeout.
- Fixed pi-native clients crashing when the auth gateway reports an upstream failure during streaming.
- Fixed Cursor turns failing after a mid-turn stream interruption when an automatic retry receives a zero-token provider error; retries now continue on the rotated conversation.
- Corrected auth-gateway debug logs so they no longer claim a retry occurred when a usage-limit error was returned without retrying.

## [18.13.3] - 2026-10-28

### Changed

- Updated Bun engine requirement to ≥1.4.4

## [18.13.2] - 2026-10-27

### Fixed

- Fixed OAuth logins shared by several processes being disabled with `invalid_grant` when they refreshed at the same time or one of them quit mid-refresh ([#17128](https://github.com/can1357/oh-my-pi/pull/17128) by [@sjawhar](https://github.com/sjawhar))
- Fixed transient Google 429 rate-limit and capacity responses retrying in place without blocking or rotating credentials, while daily caps and zero-entitlement limits still rotate ([#17127](https://github.com/can1357/oh-my-pi/pull/17127) by [@GTanger](https://github.com/GTanger))
- Fixed Aliyun DashScope's multimodal gateway failing a turn on its intermittent `InvalidParameter` 400s for valid inline images ("provided URL does not appear to be valid", "Download multimodal file timed out"); they are now retried ([#17101](https://github.com/can1357/oh-my-pi/pull/17101) by [@shuairongzeng](https://github.com/shuairongzeng))
- Fixed a revoked or rejected GitHub Copilot credential continuing to show its last cached usage quota instead of being dropped ([#17081](https://github.com/can1357/oh-my-pi/issues/17081))
- Fixed Devin requests compressing the request body on the UI thread, which briefly froze the TUI on long conversations; requests under 1 KiB are now sent uncompressed

## [18.13.1] - 2026-10-27

### Fixed

- Codex accounts whose spend cap is used up are no longer picked through credit overage or from usage cached before the upgrade ([#16973](https://github.com/can1357/oh-my-pi/pull/16973) by [@DusKing1](https://github.com/DusKing1))
- Fixed Codex capacity 429s (`turn_rate_limit_exceeded`, "Codex is at capacity") reporting "Try again in ~N min" from the plan's usage-window reset, which made retries wait hours instead of the response's Retry-After ([#17087](https://github.com/can1357/oh-my-pi/pull/17087) by [@H4vC](https://github.com/H4vC))

## [18.13.0] - 2026-10-26

### Breaking Changes

- `OpenAIRequestSetupModel` now requires the catalog-policy fields (`api`, `reasoning`), so callers building a reduced model for `resolveOpenAIRequestSetup` must pass them ([#16988](https://github.com/can1357/oh-my-pi/pull/16988) by [@rafalopilowski1](https://github.com/rafalopilowski1))

### Added

- Added `PI_ANTHROPIC_API_VERSION=2026-10-21` to send Anthropic API version 2026-10-21 to the official Anthropic API; sampling parameters are omitted under that version, which rejects them ([#16706](https://github.com/can1357/oh-my-pi/pull/16706) by [@H4vC](https://github.com/H4vC))
- OpenCode Go requests on lanes that opt into shared prompt caching send an explicit prompt-cache key as `x-opencode-session`, so Task siblings, forks and their parent reuse one gateway cache; custom providers declaring `providerType: "opencode-go"` get the same OpenCode headers ([#16988](https://github.com/can1357/oh-my-pi/pull/16988) by [@rafalopilowski1](https://github.com/rafalopilowski1))

### Changed

- Reduced the CPU spent preparing tool schemas on every model call, so requests with many tools start faster ([#16780](https://github.com/can1357/oh-my-pi/pull/16780) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- Fixed tool schema normalization modifying the caller's schema in place, which added the folded `const` value to a tool's own `enum` array ([#16780](https://github.com/can1357/oh-my-pi/pull/16780) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- Google Antigravity requests now carry the same request labels as the official 2.26.0 client (`cascade_id`, `root_cascade_id`, `request_id`, `used_non_gemini_model`), and image model lookup sends the account's project ([#17012](https://github.com/can1357/oh-my-pi/pull/17012) by [@apoc](https://github.com/apoc))
- Google Antigravity requests now send each model tier's own `model_enum` label, output cap and thinking setting from the serving account's model list, as the official client does: Claude 5.5 and Gemini 4 Argon tiers send a thinking level, Gemini 3.8 Flash tiers the tier's thinking budget ([#17012](https://github.com/can1357/oh-my-pi/pull/17012) by [@apoc](https://github.com/apoc))
- Google Antigravity requests now number conversation steps like the official client (the first request is step 1, and each model turn and tool result adds one), send `Accept-Encoding: gzip` without an explicit `Accept`, and no longer send the Claude thinking beta header to Claude 5.5 ([#17012](https://github.com/can1357/oh-my-pi/pull/17012) by [@apoc](https://github.com/apoc))

### Fixed

- Anthropic-compatible endpoints that require a `thinking` block on every turn of the current turn no longer replay a 400 when the history holds a turn an upstream answered without reasoning; the serializer pads those turns ([#16739](https://github.com/can1357/oh-my-pi/pull/16739) by [@lz37](https://github.com/lz37))
- Fixed an Anthropic stream that a gateway or proxy cuts after `message_start`, substituting an in-band `error` frame, being reported as a completed-turn provider failure instead of a retryable stream truncation ([#16990](https://github.com/can1357/oh-my-pi/pull/16990) by [@Maziar123](https://github.com/Maziar123))
- Fixed Kimi Code, Z.AI, and ClinePass usage polls logging a warning every poll for accounts without a metered plan ([#17057](https://github.com/can1357/oh-my-pi/pull/17057) by [@trukhinyuri](https://github.com/trukhinyuri))
- Fixed Codex usage showing no limits for credit-billed ChatGPT Business/Enterprise seats: `/wham/usage` returns `rate_limit: null` for them, and their per-user credit cap (`spend_control.individual_limit`) is now reported as a `Spend cap (credits)` limit that also gates chat requests when no plan windows exist ([#16973](https://github.com/can1357/oh-my-pi/pull/16973) by [@DusKing1](https://github.com/DusKing1))
- Fixed overlapping OpenAI Codex requests in the same session (e.g. concurrent auth-gateway requests) closing the WebSocket another request was still streaming on; the later request now goes over SSE ([#16812](https://github.com/can1357/oh-my-pi/pull/16812) by [@Abelo9996](https://github.com/Abelo9996))
- Fixed Codex WebSocket turns dying with `unsupported_native_inflight_message` when the native turn lane was still busy; the turn is now retried as an independent full-context request instead of surfacing the error ([#17065](https://github.com/can1357/oh-my-pi/pull/17065) by [@AgileInnov8tor](https://github.com/AgileInnov8tor))
- Fixed OpenRouter native failures appearing as successful empty stops and malformed Responses being replayed before corrective recovery; metadata permission/rate-limit failures no longer trigger malformed-response recovery ([#17063](https://github.com/can1357/oh-my-pi/pull/17063) by [@martijnberger](https://github.com/martijnberger))
- Fixed Xiaomi MiMo API-key login failing with `Unsupported model mimo-v2.5` after the V2.5 retirement ([#16727](https://github.com/can1357/oh-my-pi/pull/16727) by [@LiPu-jpg](https://github.com/LiPu-jpg))
- Fixed Xiaomi MiMo login rejecting `ttp-` Token Plan keys with `401 Invalid API Key`; they now validate against the regional Token Plan hosts like `tp-` keys ([#17045](https://github.com/can1357/oh-my-pi/issues/17045))
- Fixed Xiaomi MiMo Token Plan login reporting `401 Invalid API Key` when the key's own region rejected the probe for another reason; that region's actual error is now shown ([#17045](https://github.com/can1357/oh-my-pi/issues/17045))
- Fixed non-streaming requests reporting a missing API key when the credential resolver actually failed, hiding auth broker, OAuth and network outages behind "No API key" ([#16655](https://github.com/can1357/oh-my-pi/pull/16655) by [@adi-IL](https://github.com/adi-IL))
- Fixed Claude subagents with large structured output schemas failing with `Schemas contains too many optional parameters` ([#16887](https://github.com/can1357/oh-my-pi/pull/16887) by [@alphastorm](https://github.com/alphastorm))
- Fixed auth-gateway requests failing when a client requests an unsupported thinking effort; the gateway now uses the nearest supported tier ([#16671](https://github.com/can1357/oh-my-pi/pull/16671) by [@codyw912](https://github.com/codyw912))
- Fixed Codex requests failing with `array schema must define items` when a tool or a task's `outputSchema` declares an array without `items` ([#16886](https://github.com/can1357/oh-my-pi/pull/16886) by [@alphastorm](https://github.com/alphastorm))
- Fixed Anthropic tools whose parameters are a root `anyOf`/`oneOf`/`allOf` of objects being sent as an empty closed object that only accepts `{}`; variant properties now fold into the root `input_schema` ([#16630](https://github.com/can1357/oh-my-pi/issues/16630))
- Fixed OAuth logins failing with `invalid_grant` after a token refresh took longer than 10 seconds: the refresh now finishes in the background and saves the provider's new refresh token ([#16291](https://github.com/can1357/oh-my-pi/pull/16291) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed a tool call from a Claude model that declined mid-response still running after its server-side fallback model took over ([#16250](https://github.com/can1357/oh-my-pi/pull/16250) by [@will-bogusz](https://github.com/will-bogusz))
- Added 1h prompt caching on Factory Droid's Claude models (Anthropic, Vertex, Bedrock and Azure upstreams) when you set cache retention to long, and cache warming plus cache-timed idle compaction on those models ([#16296](https://github.com/can1357/oh-my-pi/pull/16296) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed Factory Droid accounts whose login token lacks an organization getting 401 "User not affiliated with an organization" on every request: omp now resolves the account's organization at login and refresh ([#14061](https://github.com/can1357/oh-my-pi/issues/14061)) ([#16257](https://github.com/can1357/oh-my-pi/pull/16257) by [@will-bogusz](https://github.com/will-bogusz))
- Added image generation and editing through a Factory Droid login: `generate_image` runs Factory's GPT Image 2.5, GPT Image 2.5 Flare and Gemini 3 Pro Image, with up to 16 reference images for GPT Image edits ([#16316](https://github.com/can1357/oh-my-pi/pull/16316) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed OpenAI-compatible chat completions with Anthropic-style prompt caching (`cacheControlFormat: "anthropic"`, e.g. OpenRouter Claude) re-sending a turn's tool calls and results uncached on every tool-loop request; the cache breakpoint now advances onto the latest tool result ([#16845](https://github.com/can1357/oh-my-pi/issues/16845))
- Fixed native Google (`google-generative-ai`, `google-vertex`) requests failing with `The operation timed out.` after ~5 minutes of slow prefill even when `providers.streamFirstEventTimeoutSeconds` allowed longer ([#16991](https://github.com/can1357/oh-my-pi/issues/16991))
- Fixed `model.loopGuard` settings being ignored for providers routed through the shared option mapping, such as `openai-responses` models from `models.yml` ([#11129](https://github.com/can1357/oh-my-pi/issues/11129), [#16963](https://github.com/can1357/oh-my-pi/pull/16963) by [@SipgateSteffenPaul](https://github.com/SipgateSteffenPaul))
- Fixed Google Antigravity's Gemini 4 Argon weekly bucket sharing the generic "Gemini" label with the shared Gemini weekly bucket, leaving usage rows indistinguishable; the Argon bucket now reads "Gemini (Argon)" ([#16790](https://github.com/can1357/oh-my-pi/issues/16790))
- Fixed Anthropic API-key requests with thinking off failing with 400 "context_management: Extra inputs are not permitted" on Claude Opus 5.5 and Fable 5.1, and on Claude Haiku 5.5 after an effort change (for example a retry fallback from a model without reasoning) ([#17047](https://github.com/can1357/oh-my-pi/pull/17047) by [@sjawhar](https://github.com/sjawhar))
- Fixed every GitLab Duo Agent request failing with 4400 "Flow configuration failed security validation" when a context file (such as an `AGENTS.md`) contains an HTML comment ([#17044](https://github.com/can1357/oh-my-pi/pull/17044) by [@trukhinyuri](https://github.com/trukhinyuri))
- Fixed a GitLab Duo Agent session that GitLab rejects on close (WebSocket 4000–4999) ending as an empty answer that was silently retried three times; it now ends with an error naming GitLab's reason and HTTP status ([#17044](https://github.com/can1357/oh-my-pi/pull/17044) by [@trukhinyuri](https://github.com/trukhinyuri))
- Fixed Cursor GitHub and Google logins never getting an account email ([#17048](https://github.com/can1357/oh-my-pi/pull/17048) by [@trukhinyuri](https://github.com/trukhinyuri))
- Fixed Cursor X Subscription usage treating the weekly Grok/Composer pool as third-party budget; third-party models are now metered by prepaid credit ([#17048](https://github.com/can1357/oh-my-pi/pull/17048) by [@trukhinyuri](https://github.com/trukhinyuri))
- Fixed Google models (`google-generative-ai`, `google-vertex`, `google-gemini-cli`/Antigravity) running out of output on small `maxTokens` requests with reasoning on, ending with thinking only and no answer; the requested `maxTokens` now leaves room for thinking on top, as on other providers ([#16943](https://github.com/can1357/oh-my-pi/pull/16943) by [@Mouriya-Emma](https://github.com/Mouriya-Emma))

## [18.12.5] - 2026-10-21

### Added

- Added OpenAI 12-hour prompt caching for GPT-5.6+ on the Responses API: `cacheRetention: "long"` now requests `prompt_cache_options.ttl: "12h"` (instead of the ignored legacy `prompt_cache_retention: "24h"`), and `promptCache.ttl` accepts `"12h"`

### Fixed

- Fixed every OpenAI Codex request failing with HTTP 404 `{"detail":"Not Found"}` on personal ChatGPT accounts whose token is not region-pinned ([#16493](https://github.com/can1357/oh-my-pi/issues/16493))

## [18.12.4] - 2026-10-20

### Added

- Added opt-in `reclaimAbovePct` to `auth.accountPolicies`: sessions automatically moved to a lower-priority account return to the preferred one once it has that much quota left ([#14237](https://github.com/can1357/oh-my-pi/pull/14237) by [@will-bogusz](https://github.com/will-bogusz))
- Added `reachesBudgetedHost()`: whether the catalog's host request budgets (inline image bytes, official image count) apply to a request, true on a model's official endpoint and on Factory Droid's own hosts ([#16288](https://github.com/can1357/oh-my-pi/pull/16288) by [@will-bogusz](https://github.com/will-bogusz))
- Added Inception API-key login (`/login inception`) and `INCEPTION_API_KEY` environment authentication ([#16439](https://github.com/can1357/oh-my-pi/pull/16439) by [@eggpeat](https://github.com/eggpeat))
- Added image support for native OpenAI Decisions and Workers AI judgments, prompted vision chat, and auth-gateway System One requests; images exceeding a judgment API's documented caps (e.g. Clef's 4 images, 4 MiB each) are rejected locally ([#15471](https://github.com/can1357/oh-my-pi/pull/15471) by [@anatoli-tsinovoy](https://github.com/anatoli-tsinovoy)).
- `isSurvivingAssistant` in `providers/transform-messages`: whether an assistant turn reaches a replay, malformed tool calls dropped first, so callers outside `transformMessages` pick the same latest turn ([#15791](https://github.com/can1357/oh-my-pi/pull/15791) by [@will-bogusz](https://github.com/will-bogusz))
- Broker account-pool files (`OMP_AUTH_BROKER_ACCOUNT_POOL_FILE`) can hide whole providers and API keys: `"*": false` makes the file an allow-list, and an entry can be `true`, `false`, or `{ "accounts": [...], "apiKeys": false }` ([#14235](https://github.com/can1357/oh-my-pi/pull/14235) by [@will-bogusz](https://github.com/will-bogusz))

### Changed

- `cursorRawReadPath()` writes a bare start line as `raw:N-` (`file:10` → `file:raw:10-`), so Cursor exec reads of such a path still read from line `N` onward now that `read` takes `N:raw` as one line ([#16438](https://github.com/can1357/oh-my-pi/pull/16438) by [@will-bogusz](https://github.com/will-bogusz))

### Fixed

- Fixed Anthropic and Bedrock logging one warning per dropped thinking block (hundreds for one request) after a conversation change; the drop now logs one warning with the count ([#16392](https://github.com/can1357/oh-my-pi/pull/16392) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed Factory Droid Core models (Kimi, GLM, DeepSeek and others) dropping calls to tools with names over 64 characters and their results from later requests; such names now shorten to 64 characters, and shorter names are sent unchanged ([#16384](https://github.com/can1357/oh-my-pi/pull/16384) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed Devin `/usage` showing no data for accounts signed in with `/login devin`, and Devin chat sending a failing extra auth request for legacy Windsurf Enterprise keys ([#13677](https://github.com/can1357/oh-my-pi/pull/13677) by [@will-bogusz](https://github.com/will-bogusz))
- Turns stopped for a thinking loop now keep the tokens and cost the provider had reported, the response id, the request's start time, and its time to first token and duration, instead of recording zero usage and no timing ([#16437](https://github.com/can1357/oh-my-pi/pull/16437) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed Claude requests answering a turn whose attachment is a video, PDF, HEIC or other format sent outside a JPEG/PNG/GIF/WebP image as if nothing were attached; the turn now fails with an error naming the format ([#16407](https://github.com/can1357/oh-my-pi/pull/16407) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed the repeated-tool-call guard missing a loop the model interleaves with a `wait` that elapses with nothing new; a wait that returns finished work still ends the repetition ([#11874](https://github.com/can1357/oh-my-pi/pull/11874) by [@dickyudhandika](https://github.com/dickyudhandika))
- Fixed Google Antigravity chat and image requests failing with false 429 quota-exhausted errors ([#11849](https://github.com/can1357/oh-my-pi/pull/11849) by [@jotafurtado](https://github.com/jotafurtado))
- Fixed the stream loop guard never stopping a model stuck repeating punctuation or symbols (`?!?!`, `✓✓✓`) until the output limit; such runs now trip once they repeat for 1 KB, while digit and whitespace runs such as padding and hexdumps are left alone ([#14436](https://github.com/can1357/oh-my-pi/pull/14436) by [@F0Rextasy](https://github.com/F0Rextasy))
- Fixed native remote compaction for supported Bedrock Claude models without changing ordinary Converse turns; a custom non-AWS `baseUrl` needs `remoteCompaction.enabled: true` ([#16343](https://github.com/can1357/oh-my-pi/pull/16343) by [@anatoli-tsinovoy](https://github.com/anatoli-tsinovoy))
- Fixed Anthropic compaction blocks dropping their signed `tool_changes`, which made the replayed block fail its signature ([#16343](https://github.com/can1357/oh-my-pi/pull/16343) by [@anatoli-tsinovoy](https://github.com/anatoli-tsinovoy))

## [18.12.3] - 2026-10-19

### Added

- Added `validateToolArguments(tool, call, { keepUnknownRootKeys: true })` to keep unknown root keys that a closed schema would otherwise drop during argument repair ([#16317](https://github.com/can1357/oh-my-pi/issues/16317))

### Fixed

- Fixed Claude streams that a gateway cut off before `message_delta` failing the turn instead of being retried ([#16341](https://github.com/can1357/oh-my-pi/pull/16341) by [@lz-lunzi](https://github.com/lz-lunzi))
- Fixed Gemini pairing parallel same-name tool results with the wrong call when history stores them out of call order (sessions from before 18.4.2, SDK-built contexts) ([#16259](https://github.com/can1357/oh-my-pi/pull/16259) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed Factory Droid Gemini dropping calls to tools with names over 64 characters (most MCP tools) and their results from later requests, so the model called the tool again; such names now shorten to 64 characters ([#16283](https://github.com/can1357/oh-my-pi/pull/16283) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed Factory Droid Gemini requests failing with 400 "For schema with items, schema type should be ARRAY" when a tool parameter accepts a string or a list, as the default `task` tool's `model` field does ([#16249](https://github.com/can1357/oh-my-pi/pull/16249) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed `PI_REQ_DEBUG=1` request dumps writing your API key, bearer token and response cookies to disk in plain text: credential headers now read `[redacted]`, as in rejected-request dumps ([#16293](https://github.com/can1357/oh-my-pi/pull/16293) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed finalized signed reasoning disappearing from displayed thinking when no deltas streamed ([#16227](https://github.com/can1357/oh-my-pi/issues/16227))

## [18.12.2] - 2026-10-18

### Added

- Added `nativeJudgmentImageBounds()`: the image bounds a native judge enforces, its wire's transport limits tightened by the catalog's model bounds
- Added Box judgment questions (`BoxQuestion`/`BoxAnswer`, TypeSafe Jev 1.14+ direct or through OpenRouter): each names the request image it searches by `image` index, and comes back as that image's edges as 0–1 fractions; text, OpenAI Decisions, and Workers AI judges reject them

### Fixed

- Fixed Muse Code usage going stale whenever its 5-hour window sits idle: the idle window now reports as unused, and weekly usage carries over from the last active window until its reset ([#16193](https://github.com/can1357/oh-my-pi/pull/16193) by [@eggpeat](https://github.com/eggpeat))
- Fixed DeepSeek tool calls never running when the model writes them as chat-template tokens with `_` in place of `▁`, a missing `｜`, or no per-call close (e.g. `<｜tool_calls_begin｜>…<｜tool_calls_end｜>`): they now run as tool calls, and any that still cannot be parsed are removed from history and reported to the model as a failed call ([#16216](https://github.com/can1357/oh-my-pi/pull/16216) by [@H4vC](https://github.com/H4vC))

## [18.12.1] - 2026-10-17

### Fixed

- Fixed every request failing behind a TLS-inspecting proxy that refuses compressed uploads: a 400/403/415 whose body is not JSON, or the Anthropic API's "request body is not valid JSON" after a proxy drops `Content-Encoding`, now resends the body uncompressed and stops compressing for that host ([#16108](https://github.com/can1357/oh-my-pi/pull/16108) by [@alphastorm](https://github.com/alphastorm))

## [18.12.0] - 2026-10-17

### Breaking Changes

- `PI_CODEX_ZSTD` is replaced by `PI_REQUEST_COMPRESSION`; set `PI_REQUEST_COMPRESSION=0` to send Codex (and every other) request body uncompressed ([#16086](https://github.com/can1357/oh-my-pi/pull/16086) by [@H4vC](https://github.com/H4vC))

### Added

- Added `ThinkingContent.narration`, set on Anthropic and Bedrock thinking blocks whose signature marks them as between-tool narration, and `presentNarrationAsAnswer(message)` to show those blocks as reply text while replay keeps them as signed thinking
- Added `keys.peek(provider, { includeExpired: true })` to name the stored account behind an expired OAuth token for reads that never send it, such as keying an offline model-cache lookup ([#16061](https://github.com/can1357/oh-my-pi/pull/16061) by [@gchai](https://github.com/gchai))
- Added `prewarmModelConnection(model)` (`providers/connection-prewarm`), which opens the model's API connection ahead of a request using the same transport and TLS settings so the request reuses it instead of paying the connection handshake ([#16086](https://github.com/can1357/oh-my-pi/pull/16086) by [@H4vC](https://github.com/H4vC))

### Changed

- Anthropic requests to the official API now gzip the request body, so long conversations reach the model sooner on slow uplinks; set `PI_REQUEST_COMPRESSION=0` to disable it ([#16044](https://github.com/can1357/oh-my-pi/pull/16044) by [@H4vC](https://github.com/H4vC))
- GitHub Copilot requests (chat completions, Responses, and Claude messages) now send zstd-compressed bodies, cutting upload size by roughly 60–75% on long conversations; set `PI_REQUEST_COMPRESSION=0` to disable it ([#16086](https://github.com/can1357/oh-my-pi/pull/16086) by [@H4vC](https://github.com/H4vC))
- A rejected request-body encoding now only disables compression for that host, and only after the uncompressed resend succeeds, so a genuine 400 no longer turns compression off ([#16086](https://github.com/can1357/oh-my-pi/pull/16086) by [@H4vC](https://github.com/H4vC))
- Connection warm-up now covers every catalog provider, not only the official Anthropic API: it re-warms the origin a model's requests actually reach (Copilot plan hosts, `MOONSHOT_BASE_URL`, regional hosts), throttled per host; custom providers, built-in provider ids routed to a gateway, local hosts, and Anthropic gateways are never probed ([#16086](https://github.com/can1357/oh-my-pi/pull/16086) by [@H4vC](https://github.com/H4vC))

### Fixed

- Fixed Ollama and Ollama Cloud streaming errors being silently accepted as successful responses ([#16039](https://github.com/can1357/oh-my-pi/pull/16039) by [@mottopanikeiku](https://github.com/mottopanikeiku))
- Fixed the hermes in-band scanner exposing a truncated tool name for streaming tool calls: `toolStart` now waits for the complete JSON name, so a stream that splits or stops mid-name never reports a partial tool name ([#16064](https://github.com/can1357/oh-my-pi/pull/16064) by [@adi-IL](https://github.com/adi-IL))
- Fixed `keys.peek()` rotating through stored accounts on each call; it now returns the first account whose token has not expired, every time, so model discovery keeps reading one account's cached catalog ([#16061](https://github.com/can1357/oh-my-pi/pull/16061) by [@gchai](https://github.com/gchai))
- Fixed local JSON Schema references with URI-percent-encoded, JSON Pointer-escaped, or empty definition names resolving incorrectly during dereferencing, strict conversion, and value validation ([#15926](https://github.com/can1357/oh-my-pi/pull/15926) by [@jchanghong023](https://github.com/jchanghong023)).
- Fixed network failures showing a generic "Connection error."; offline, connection-refused, and TLS-verification failures now name the host and the cause ([#16036](https://github.com/can1357/oh-my-pi/pull/16036) by [@jorgoose](https://github.com/jorgoose))
- Fixed Jev image limits rejecting inputs for unrelated native judges and redundant TypeSafe image judgments when only detail changes ([#16002](https://github.com/can1357/oh-my-pi/pull/16002) by [@anatoli-tsinovoy](https://github.com/anatoli-tsinovoy)).
- Fixed SIGTERM interrupting an in-flight OAuth token rotation before its replacement refresh token was saved ([#15845](https://github.com/can1357/oh-my-pi/issues/15845)).
- Fixed sessions getting stuck on HTTP 400 after replaying tool names unsupported by the target provider, including invented `proc://*` calls and Google tool names sent to Bedrock ([#15839](https://github.com/can1357/oh-my-pi/issues/15839))

## [18.11.3] - 2026-10-16

### Fixed

- Fixed JSON Schema dereferencing rewriting literal values in `const`, `enum`, `default`, examples, and custom annotations, or treating property names as schema keywords ([#15927](https://github.com/can1357/oh-my-pi/pull/15927) by [@jchanghong023](https://github.com/jchanghong023)).
- Fixed Anthropic requests hanging forever on Bun 1.3 when the upstream accepted the request but never sent headers: aborting the request (including the first-event timeout) now fails it, so the turn retries instead of waiting until the user interrupts it ([#16010](https://github.com/can1357/oh-my-pi/pull/16010) by [@ca-io-systems](https://github.com/ca-io-systems))
- Fixed the auth gateway's `POST /v1/chat/completions` streams being dropped (`terminated`) after ~255 s without upstream output, e.g. while xAI generates a large tool call's arguments, which arrive only when complete; the stream now sends an SSE `: keepalive` comment every 15 s ([#15940](https://github.com/can1357/oh-my-pi/pull/15940) by [@radkawar](https://github.com/radkawar))
- Fixed Anthropic models with mid-conversation system messages (e.g. Claude Opus 5.5) receiving `@file` mention contents and hidden extension messages as a trailing `system` message instead of ending the request on the user's turn ([#15881](https://github.com/can1357/oh-my-pi/issues/15881))

## [18.11.2] - 2026-10-16

### Breaking Changes

- `resolveGatewayApiKey` and `buildGatewayApiKeyResolver` (`@oh-my-pi/pi-ai/auth-gateway`) take the request's route options (`{ storage, client? }`) instead of an `AuthStorage`, their resolver callback receives the resolved credential, and `resolveGatewayAccount` takes that credential ([#15900](https://github.com/can1357/oh-my-pi/pull/15900) by [@alphastorm](https://github.com/alphastorm))

### Added

- Added scoped clients to `startAuthGateway` (`clients`, `setClients`): each client bearer is limited to its own models and OAuth accounts, with no fallback to other accounts or API keys, and request log lines name the client and the credential a request started on ([#5098](https://github.com/can1357/oh-my-pi/issues/5098), [#15900](https://github.com/can1357/oh-my-pi/pull/15900) by [@alphastorm](https://github.com/alphastorm))
- Added experimental native image judgments for TypeSafe Jev's `jev-latest`, `jev-preview`, `jev-1.13.0`, and `jev-1.14.0`, plus OpenRouter's `typesafe/jev-1.13`, `typesafe/jev-1.14`, and `~typesafe/jev-latest` models; images outside Jev's documented size bounds fall through to a vision chat judge instead of failing ([#15887](https://github.com/can1357/oh-my-pi/pull/15887) by [@anatoli-tsinovoy](https://github.com/anatoli-tsinovoy))

### Fixed

- Fixed error results from non-first-party providers regaining partial output the provider had discarded; an error with empty content now stays empty ([#14516](https://github.com/can1357/oh-my-pi/issues/14516), [#14572](https://github.com/can1357/oh-my-pi/pull/14572) by [@oleg494](https://github.com/oleg494))
- Fixed the auth gateway's `POST /v1/audio/speech` answering 502 for requests the speech adapter rejects (unsupported format, over-long input); they now get 400 `invalid_request_error` ([#14508](https://github.com/can1357/oh-my-pi/pull/14508) by [@F0Rextasy](https://github.com/F0Rextasy))
- Fixed a single-string tool call with two or more mislabelled string fields silently dispatching whichever field came first in the JSON; such ambiguous calls now fail validation and the model sees its own arguments back ([#14414](https://github.com/can1357/oh-my-pi/pull/14414) by [@F0Rextasy](https://github.com/F0Rextasy))
- Fixed GLM-5.2 on Ollama Cloud losing its reasoning between turns; Ollama Cloud now keeps assistant thinking in history for models verified to accept it ([#14440](https://github.com/can1357/oh-my-pi/pull/14440) by [@Dante-dan](https://github.com/Dante-dan))
- Fixed GPT Image generation and edits failing on gateways that validate request parameters, such as LiteLLM; `response_format` is no longer sent to GPT Image models ([#14619](https://github.com/can1357/oh-my-pi/pull/14619) by [@jimhester](https://github.com/jimhester))
- Fixed OpenRouter errors such as "Access denied by security policy" dropping the routed upstream's own explanation from `error.metadata.raw` ([#10906](https://github.com/can1357/oh-my-pi/issues/10906), [#14435](https://github.com/can1357/oh-my-pi/pull/14435) by [@F0Rextasy](https://github.com/F0Rextasy))
- Fixed GitHub Copilot usage reporting an AI-credit allowance as "Premium Requests" in request units; the unit each billing item reports is now honoured ([#13849](https://github.com/can1357/oh-my-pi/issues/13849), [#14501](https://github.com/can1357/oh-my-pi/pull/14501) by [@F0Rextasy](https://github.com/F0Rextasy))
- Fixed an OpenAI-compatible server's `finish_reason: "repetition"` or `stop_reason: "repetition_detected"` not being treated as a thinking loop, so the degenerate partial reasoning was kept and replayed into the next turn ([#12525](https://github.com/can1357/oh-my-pi/issues/12525), [#14535](https://github.com/can1357/oh-my-pi/pull/14535) by [@F0Rextasy](https://github.com/F0Rextasy))

## [18.11.1] - 2026-10-15

### Added

- Added image support for native OpenAI Decisions and Workers AI judgments, prompted vision chat, and auth-gateway System One requests; images exceeding a judgment API's documented caps (e.g. Clef's 4 images, 4 MiB each) are rejected locally ([#15471](https://github.com/can1357/oh-my-pi/pull/15471) by [@anatoli-tsinovoy](https://github.com/anatoli-tsinovoy)).
- `isSurvivingAssistant` in `providers/transform-messages`: whether an assistant turn reaches a replay, malformed tool calls dropped first, so callers outside `transformMessages` pick the same latest turn ([#15791](https://github.com/can1357/oh-my-pi/pull/15791) by [@will-bogusz](https://github.com/will-bogusz))

### Fixed

- Fixed Codex-hosted image generation ignoring the requested `aspect_ratio`/`image_size`, and `3:2`/`2:3` requests sending no size to OpenAI image models ([#15601](https://github.com/can1357/oh-my-pi/pull/15601) by [@chulmin-dev](https://github.com/chulmin-dev))
- Fixed Claude subagents failing to return structured results when `yield` arguments arrived as invalid JSON ([#15605](https://github.com/can1357/oh-my-pi/pull/15605) by [@farnoy](https://github.com/farnoy))
- Fixed turns stopping instead of retrying when a gateway reports its upstream WebSocket closed before `response.completed` ([#15628](https://github.com/can1357/oh-my-pi/pull/15628) by [@nqrwhal](https://github.com/nqrwhal)).
- Fixed Claude on Google Vertex ignoring `cacheRetention: "long"`: prompt caches now get the 1h TTL instead of expiring after 5 minutes, and the `extended-cache-ttl` beta (which Vertex rejects) is never sent there ([#15505](https://github.com/can1357/oh-my-pi/pull/15505) by [@hpost](https://github.com/hpost))
- Fixed Gemini tool continuations failing on OpenAI-compatible gateways that return `reasoning_signature`, including restored sessions ([#15678](https://github.com/can1357/oh-my-pi/pull/15678) by [@Zzz141592653](https://github.com/Zzz141592653))
- Fixed Cursor sessions failing every rebuilt request with `PROVIDER_ERROR` after the server re-sent a tool call: the call is recorded once, and histories that already repeat it replay it once with its latest result ([#15749](https://github.com/can1357/oh-my-pi/issues/15749))
- Fixed Cursor turns cut off mid-stream failing every retry with `PROVIDER_ERROR` until you sent a new message; the retry now starts a fresh Cursor conversation ([#15830](https://github.com/can1357/oh-my-pi/issues/15830))
- Fixed malformed image-generation inputs being forwarded to providers or reported as credential/upstream errors ([#15765](https://github.com/can1357/oh-my-pi/pull/15765) by [@anatoli-tsinovoy](https://github.com/anatoli-tsinovoy)).
- Fixed broker-backed auth-gateway processes retaining a cache entry for every distinct client session indefinitely under sustained traffic ([#15841](https://github.com/can1357/oh-my-pi/issues/15841)).
- Fixed turns ending on a pinned error when a provider reports "temporarily unavailable" or finishes with an `unknown`, `other` or `unspecified` finish reason: these now retry automatically ([#15424](https://github.com/can1357/oh-my-pi/pull/15424) by [@lockwo](https://github.com/lockwo))

## [18.11.0] - 2026-10-14

### Fixed

- Fixed parallel tool calls failing with "Tool call arguments are not valid JSON" on some OpenAI-compatible gateways, such as Gemini ([#15682](https://github.com/can1357/oh-my-pi/pull/15682) by [@Zzz141592653](https://github.com/Zzz141592653))
- Fixed Anthropic fallback-credit redemption losing its credit on errors that only mention `400` in their text, such as an overload message ([#15702](https://github.com/can1357/oh-my-pi/pull/15702) by [@H4vC](https://github.com/H4vC))
- Fixed Anthropic fallback-credit redemption sending an extra `fallback-credit-2026-06-01` beta when the refused request used a newer one ([#15702](https://github.com/can1357/oh-my-pi/pull/15702) by [@H4vC](https://github.com/H4vC))
- Fixed Anthropic fallback-credit redemptions failing when the refused turn included unsigned thinking ([#15702](https://github.com/can1357/oh-my-pi/pull/15702) by [@H4vC](https://github.com/H4vC))
- Fixed turns ending without automatic retry when a gateway forwards Go's `use of closed network connection` transport error; it now retries like other dropped connections ([#15385](https://github.com/can1357/oh-my-pi/issues/15385))
- Fixed Codex SSE streams failing with an abort instead of retrying when the first event stalls ([#15542](https://github.com/can1357/oh-my-pi/issues/15542))
- Fixed Codex (ChatGPT subscription) requests with reasoning disabled, such as judges, titles, commit messages, and thinking `off`, leaving effort to the server default; they now send the lowest supported effort, or `none` where the model accepts it ([#15514](https://github.com/can1357/oh-my-pi/issues/15514))
- Fixed a Codex account whose token OpenAI rejects (401/403) continuing to show its last quota as healthy; `omp usage` now drops the stale report and `omp auth-gateway check` reports the credential as failing ([#15439](https://github.com/can1357/oh-my-pi/issues/15439))
- Fixed usage reports being served indefinitely while their provider keeps failing; the last successful report is now shown for at most 24 hours after it was fetched ([#15439](https://github.com/can1357/oh-my-pi/issues/15439))
- Fixed Responses requests 400ing (DeepSeek: "The `reasoning_text` in the thinking mode must be passed back to the API") after a tool call whose arguments were invalid JSON: the call is now replayed with its parse diagnostic instead of being dropped and leaving a trailing `[Orphan tool result]` note ([#15568](https://github.com/can1357/oh-my-pi/issues/15568))
- Fixed DeepSeek on OpenAI-compatible gateways leaving doubled-pipe DSML markup (`</｜｜DSML｜｜parameter>`) in assistant text and reasoning ([#15485](https://github.com/can1357/oh-my-pi/issues/15485))
- Fixed sessions failing every request with `400 … thinking or redacted_thinking blocks in the latest assistant message cannot be modified` after a response fell back to another model mid-turn (e.g. through a gateway that opts into Anthropic server-side fallback); the turn now replays one model's reasoning, and a session already stuck on such a turn recovers by dropping that turn's reasoning and retrying ([#15654](https://github.com/can1357/oh-my-pi/pull/15654) by [@abilliontokens](https://github.com/abilliontokens))
- Fixed `omp auth-gateway`'s Anthropic `/v1/messages` stream misnumbering content blocks after a redacted reasoning block, which misrouted every later delta in index-addressed clients ([#15654](https://github.com/can1357/oh-my-pi/pull/15654) by [@abilliontokens](https://github.com/abilliontokens))

## [18.10.4] - 2026-10-13

### Fixed

- Fixed Codex cybersecurity policy errors incorrectly retrying without Daybreak and disabling it for subsequent requests, while preserving retries without Daybreak when access is rejected ([#15472](https://github.com/can1357/oh-my-pi/pull/15472) by [@taibenvenuti](https://github.com/taibenvenuti))

### Removed

- Removed the `toolNamespacesInfo` stream option; Codex requests no longer send `tool_namespaces_info` turn metadata, and `code_mode_tool_names`/`tool_namespaces_info` are no longer reserved client metadata keys.

## [18.10.3] - 2026-10-12

### Breaking Changes

- `isOfficialCodexApiUrl` moved from `@oh-my-pi/pi-ai` to `@oh-my-pi/pi-catalog/wire/codex`, next to `CODEX_BASE_URL`, so the catalog's compat resolver classifies Codex endpoints with the same check ([#15434](https://github.com/can1357/oh-my-pi/pull/15434) by [@will-bogusz](https://github.com/will-bogusz))

### Added

- Added `withoutUnverifiedThinking` utility to filter reasoning capability from models when no effort is requested
- Added `reachesOfficialEndpoint(model)`: whether a request to the model reaches the official endpoint its compat was built for, following `ANTHROPIC_BASE_URL` and Foundry's `FOUNDRY_BASE_URL` reroutes of first-party Anthropic models ([#15434](https://github.com/can1357/oh-my-pi/pull/15434) by [@will-bogusz](https://github.com/will-bogusz))
- Added `AssistantMessage.elidedOutputTokens`, the visible output tokens a history rewrite (shake) has removed from the turn, which `usage.output` still counts ([#15446](https://github.com/can1357/oh-my-pi/pull/15446) by [@will-bogusz](https://github.com/will-bogusz))
- Exported `shouldDropTruncatedThinkingOnlyAssistant` from `providers/transform-messages`, `isColdReplayableResponsesTurn` from `providers/openai-shared` and the new `openAIResponsesReplaysNativeHistory` from `providers/openai-responses`, so local token estimates can follow which turns replay drops and whether a session replays native history ([#15447](https://github.com/can1357/oh-my-pi/pull/15447) by [@will-bogusz](https://github.com/will-bogusz))

### Fixed

- Fixed Claude on Google Antigravity failing every turn with "image exceeds 5 MB maximum" once a large image entered the conversation; images are now downscaled to the host's limits before sending, as on the Anthropic API ([#15444](https://github.com/can1357/oh-my-pi/pull/15444) by [@will-bogusz](https://github.com/will-bogusz))

## [18.10.2] - 2026-10-12

### Added

- Added support for `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` on the `anthropic` provider: when set, requests omit pre-release fields (`context_management`, beta tool fields such as `strict` and `defer_loading`, task budgets, structured-output format, `thinking.block_binding`, and Anthropic server compaction) along with their beta headers, so `ANTHROPIC_BASE_URL` gateways that reject them keep working ([#15458](https://github.com/can1357/oh-my-pi/pull/15458) by [@H4vC](https://github.com/H4vC))

## [18.9.2] - 2026-10-11

### Breaking Changes

- Renamed `TypeSafeJudge` to `NativeJudge` and `TypeSafeApiError` to `JudgmentApiError`, including their associated option types. `JUDGMENT_ROUTES` has been removed; use `isJudgmentApi` or create a judge for catalog models with `createNativeJudge(model, { apiKey })`.

### Added

- Added native judge support for OpenAI’s Decisions API and Cloudflare Workers AI decision models, including the `openai-decisions` and `workers-ai-systemone` APIs. The auth gateway’s System One route supports both providers.
- Added `createNativeJudge(model, { apiKey, headers, fetch })` for creating judges from catalog models with their configured request model IDs and question limits.
- Added Cloudflare Workers AI authentication with `loginCloudflareWorkersAi`, storing the API token and account ID; logging in again with the same token replaces the existing credential.
- Added automatic question batching to `NativeJudge` for endpoints with question limits, with up to four concurrent batches and merged answers and usage reporting. Usage from successful batches is reported through partial-usage callbacks and both session and auth-gateway usage ledgers, even if another batch fails.

### Changed

- Improved Anthropic prompt caching for long conversations, reducing memory usage while selecting cache breakpoints.

### Fixed

- Fixed Devin-routed OpenAI models returning `invalid_argument` on every turn after an existing session was switched from `openai-codex`.

## [18.9.1] - 2026-10-11

### Added

- Added `compat.supportsThinkingBindingControls` for Bedrock Converse: setting it to `false` stops prefix-bound Claude requests from sending `thinking.block_binding`, the `thinking-binding-controls-2026-08-01` beta and the `/input_transformations` response path, for gateways or regions that reject them ([#15316](https://github.com/can1357/oh-my-pi/pull/15316) by [@harshaygadekar](https://github.com/harshaygadekar))

### Fixed

- Fixed Bedrock Claude Fable 5.1 requests with thinking off and a forced tool choice sending the forced choice next to adaptive thinking; the choice now falls back to `auto` ([#15316](https://github.com/can1357/oh-my-pi/pull/15316) by [@harshaygadekar](https://github.com/harshaygadekar))

## [18.9.0] - 2026-10-11

### Breaking Changes

- Removed the `retainTextSignature` option from `consumeGoogleStream` and `streamGoogleGenAI`; Google routes now consistently preserve text reply signatures.
- Custom `SessionsApi` implementations must implement `permits(provider, sessionId, credentialId)`.

### Added

- Exported `matchesReplacementCredential` and `isSameOAuthAccount` to help identify credential replacement and account ownership.
- Added `AuthStorage.sessions.permits(provider, sessionId, credentialId)` for checking whether a stored account may serve a session restricted to an account pool.
- Added `judgeQuestions()` for loading judge questions from JSON with inferred choice labels and answer types, plus `renderQuestion()` for templated instructions.

### Changed

- Devin chat turns now use the native Devin CLI sampling settings by default, while continuing to honor explicitly configured temperature, top-p, and stop sequences.
- Added `parentSessionId` and `minimizeEffort` stream options. Branched side requests can reuse a conversation's prompt cache, and supported models can run them at their lowest effort without losing cache reuse.
- Improved cross-host continuation for supported models so confirmed prior reasoning is preserved as reasoning context rather than exposed as `<think>` text in replies.

### Fixed

- Fixed Anthropic subscription quota not appearing in `/usage` when an OAuth token is supplied through `ANTHROPIC_API_KEY`.
- Fixed custom OpenAI-compatible Responses streams truncating reasoning and incorrectly invoking custom tools with empty input.
- Fixed Codex WebSocket prewarming so optional service tiers and model routing are handled consistently with normal requests.
- Fixed OAuth sign-in result pages breaking or rendering injected markup when provider errors or callback values contain special characters.
- Fixed Anthropic requests failing when tools are added to a conversation or when resumed sessions no longer include earlier tools.
- Fixed Anthropic requests rejecting tall or oversized historical screenshots by resizing or re-encoding images to the host's limits.
- Improved compatibility with Anthropic-compatible endpoints that reject prompt-cache options by retrying without unsupported caching features and reporting the disabled capability.
- LiteLLM proxy logs now group requests by omp conversation instead of displaying a separate session for each request.
- Fixed Gemini-family integrations echoing prior thinking as visible fenced `thinking` blocks; thinking is now restored as model reasoning across Google, Vertex, Antigravity, Gemini CLI, and Factory Droid routes.
- Fixed Gemini-family integrations losing text reply signatures needed for subsequent requests across Google, Vertex, Antigravity, Gemini CLI, and Factory Droid routes.
- Fixed Cursor integrations losing previously recorded reasoning, including signed and redacted reasoning, when continuing or resuming a conversation.
- Fixed invalid `auth.accountPolicies` entries referring to unavailable accounts from preventing startup, account selection, or login; such entries are now skipped with a warning.
- Fixed Factory Droid Claude turns with thinking disabled from replaying unsupported earlier thinking blocks, and aligned high-effort Sonnet 5.5 thinking behavior with the native client.
- Fixed side requests for GPT-6 Responses and Codex models from losing prompt-cache context or applying unsupported reasoning-effort configuration changes.

## [18.8.9] - 2026-10-10

### Changed

- Updated state field rendering to trim trailing whitespace and normalize empty collection formatting for consistent prompt output

## [18.8.8] - 2026-10-10

### Fixed

- Fixed OpenAI Responses and Codex tool calls running with empty `{}` arguments when a compatible host or proxy ends the call with an empty arguments payload after streaming the real ones ([#15099](https://github.com/can1357/oh-my-pi/pull/15099) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed truncated Factory Droid Gemini responses ending as a hard error or a half-received tool call instead of being retried ([#15103](https://github.com/can1357/oh-my-pi/pull/15103) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed Factory Droid Gemini ignoring an error the server reports mid-response, which hid its status and retried errors that cannot succeed ([#15103](https://github.com/can1357/oh-my-pi/pull/15103) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed resumed OpenAI Responses sessions (xAI, Factory Droid, OpenAI and other hosts) dropping all earlier encrypted reasoning on their first request; GitHub Copilot still rebuilds history until its first response ([#15148](https://github.com/can1357/oh-my-pi/pull/15148) by [@will-bogusz](https://github.com/will-bogusz))

## [18.8.7] - 2026-10-09

### Added

- Added routing-session cleanup for OpenAI Responses and Codex while preserving shared provider fallbacks ([#14334](https://github.com/can1357/oh-my-pi/pull/14334) by [@iliaal](https://github.com/iliaal)).

### Fixed

- Fixed Claude Haiku 5.5 requests silently enabling adaptive thinking when reasoning is off, on native Bedrock (main and helper calls) and the Anthropic API; conversations whose earlier effort controls rule out disabled thinking fall back to lowest-effort adaptive thinking instead of failing ([#14996](https://github.com/can1357/oh-my-pi/pull/14996) by [@bse-ai](https://github.com/bse-ai)).
- Fixed `/session pin` being ignored when every stored account is quota-blocked, which routed the next request to a different exhausted account instead of the pinned one ([#14997](https://github.com/can1357/oh-my-pi/issues/14997)).
- Fixed `minimax-code-cn` sessions staying pinned to a key whose Token Plan quota is exhausted (`用量上限` 429) instead of rotating to a sibling credential ([#15053](https://github.com/can1357/oh-my-pi/issues/15053)).

## [18.8.6] - 2026-10-08

### Fixed

- Fixed Google Gemini and Cloud Code Assist (Antigravity) requests failing when tool schemas contain unsupported JSON Schema keywords or fields that allow multiple types.
- Fixed auth broker account selection and usage-limit enforcement to consistently use the selected account’s quota when multiple accounts are present.
- Fixed Anthropic-family model streaming so encoded marker tokens are decoded correctly in text, tool-call updates, partial messages, and completed tool calls.

## [18.8.5] - 2026-10-08

### Added

- `oauth.refresh(id, signal, { reason: "auth-recovery" })` forwards provider-401 recovery intent to a delegated (auth broker) refresh, and `AuthStorageOptions.refreshOAuthCredentialMints` marks a `refreshOAuthCredential` hook that exchanges tokens itself so its tokens are reused for auth recovery ([#14752](https://github.com/can1357/oh-my-pi/pull/14752) by [@will-bogusz](https://github.com/will-bogusz))
- `SessionsApi.inherit` accepts an optional filter, called with each provider and whether the source's affinity is an explicit user pin, to copy only the affinities it accepts ([#14749](https://github.com/can1357/oh-my-pi/pull/14749) by [@will-bogusz](https://github.com/will-bogusz))

### Changed

- `AuthApiKeyOptions.accountIds` also matches the login email, or else the project id, of credentials that carry no account id (see `oauthAccountKey`), so Antigravity requests prefer accounts that serve the requested model ([#14924](https://github.com/can1357/oh-my-pi/issues/14924)).

### Fixed

- Fixed accounts sitting exactly at their `reservePct` (e.g. 70% used with a 30% reserve) still being picked and reported healthy instead of being held in reserve ([#14765](https://github.com/can1357/oh-my-pi/pull/14765) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed `oauth.accessById` with `forceRefresh` returning the stored token unchanged while it was still valid; it now re-mints that one account (through the auth broker when configured) and returns that account's token even if another row is removed meanwhile ([#14752](https://github.com/can1357/oh-my-pi/pull/14752) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed `omp -p` and other short-lived auth-broker clients missing from `omp usage clients`: usage still waiting for the 10-second report batch is now sent to the broker before the process exits ([#14899](https://github.com/can1357/oh-my-pi/pull/14899) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed Cursor web fetches that were cut off by a dropped connection disappearing from resumed and rebuilt sessions; they now show as interrupted ([#14819](https://github.com/can1357/oh-my-pi/pull/14819) by [@jchanghong023](https://github.com/jchanghong023))
- Anthropic hosted web search can honor custom providers' OAuth-style request shaping and configured headers consistently with conversations ([#14919](https://github.com/can1357/oh-my-pi/pull/14919) by [@farnoy](https://github.com/farnoy))

## [18.8.4] - 2026-10-08

### Breaking Changes

- `AuthBrokerClient.notifyUsageStale` and `UsageLedgerStore.invalidateUsageCache` (including `RemoteAuthCredentialStore.invalidateUsageCache`) now take an optional leading `provider` argument: the signature is `(provider?: string, signal?: AbortSignal)` instead of `(signal?: AbortSignal)` ([#14761](https://github.com/can1357/oh-my-pi/pull/14761) by [@will-bogusz](https://github.com/will-bogusz))

### Added

- Auth gateway route option `excludeProviders` leaves those providers' accounts out of `/v1/usage` and `/v1/credentials/check` ([#14755](https://github.com/can1357/oh-my-pi/pull/14755) by [@will-bogusz](https://github.com/will-bogusz))

### Fixed

- Fixed a single-provider usage refresh from an auth broker client (`omp usage invalidate --provider`, Codex auto-redeem, a saved-reset redeem) wiping the broker's cached usage for every provider, so other accounts showed no usage on every client until their next successful probe ([#14761](https://github.com/can1357/oh-my-pi/pull/14761) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed Anthropic sessions missing the prompt cache a second time after the API dropped thinking blocks from a changed conversation ([#14748](https://github.com/can1357/oh-my-pi/pull/14748) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed Cursor logins never renewing: every refresh was rejected with "Invalid User API Key", so logins lapsed about 60 days after sign-in; a session Cursor has ended is now disabled with a re-login hint ([#14753](https://github.com/can1357/oh-my-pi/pull/14753) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed the auth broker logging caller-supplied `X-Forwarded-For` / `X-Real-IP` values and unknown request paths; peers come from the socket unless `trustProxyHeaders` is set ([#14762](https://github.com/can1357/oh-my-pi/pull/14762) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed false thinking-loop detections on Gemini, DeepSeek, and Grok when the model drafts or answers with repetitive code or markup (VRML, SVG, JSON); such output is no longer discarded and retried.
- Fixed Cursor provider leaking conversation checkpoints, blob stores and abort listeners after requests end ([#14669](https://github.com/can1357/oh-my-pi/pull/14669) by [@H4vC](https://github.com/H4vC))
- Fixed session-affinity pins growing without bound in long-lived gateways (now capped at 256 sessions per provider) ([#14672](https://github.com/can1357/oh-my-pi/pull/14672) by [@H4vC](https://github.com/H4vC))
- Fixed completed Cursor turns failing with "Cursor stream ended before turnEnded" when the connection closed after the answer had fully arrived ([#14851](https://github.com/can1357/oh-my-pi/pull/14851) by [@kyle-elliott-asymptote](https://github.com/kyle-elliott-asymptote)).
- Fixed Cursor provider errors that Cursor marks as not retryable being retried until the retry budget ran out ([#14851](https://github.com/can1357/oh-my-pi/pull/14851) by [@kyle-elliott-asymptote](https://github.com/kyle-elliott-asymptote)).

## [18.8.3] - 2026-10-07

### Added

- Added `OAuthRefreshUnavailableError`, a retryable error that `keys.getWithCredential` and `oauth.access` reject with when every usable OAuth credential failed to refresh transiently; `keys.get` resolves `undefined` instead so availability probes move on to their next candidate ([#14843](https://github.com/can1357/oh-my-pi/pull/14843) by [@H4vC](https://github.com/H4vC))

### Fixed

- Fixed a single transient OAuth token-refresh failure (network blip, timeout, 5xx) ending a running session, including subagents restricted to an account pool, with a non-retryable "No API key for provider" error while the stored credential was still valid; the refresh error now surfaces and the request is retried ([#14843](https://github.com/can1357/oh-my-pi/pull/14843) by [@H4vC](https://github.com/H4vC))

## [18.8.1] - 2026-10-07

### Added

- Added session restrictions for OAuth account pools via `AuthStorage.sessions.restrict`, limiting selection, fallback, rotation, and authentication to specified accounts until the returned lease is released with `sessions.unrestrict`. API keys and other accounts are not used when a session is restricted.
- Exported `resolveCredentialIdentityKey` for determining the identity key used to match credentials with broker account pools and session restrictions.

### Fixed

- Fixed Codex Fast (`priority`) and Ultrafast usage being recorded, billed, and reported as Standard when the backend echoed a default service tier; the requested tier is now preserved in usage and performance records.

## [18.8.0] - 2026-10-07

### Breaking Changes

- The environment API-key helpers (`getEnvApiKey`, `getEnvApiKeyName`, and `listProvidersWithEnvKey`) are no longer exported from `@oh-my-pi/pi-ai/stream`; import them from `@oh-my-pi/pi-ai` or `@oh-my-pi/pi-ai/env-api-key` instead.
- `TranscriptionRequest.audio` now accepts `Uint8Array | Blob`. Consumers must handle `Blob` values when reading transcription requests.

### Changed

- Improved CPU and memory efficiency across streamed model responses, including Cursor, Devin, Codex, OpenAI Responses, and GitLab Duo Workflow.
- Improved request and authentication performance, including account ranking, OAuth preflight, credential rate-limit checks, credential synchronization, and auth gateway requests.
- Improved tool-call parsing performance for long calls and Apple Foundation Models requests.
- Improved Cloudflare AI Gateway request performance and AWS credential-source detection.
- Reduced memory usage when handling generated images and usage reports.

### Fixed

- Fixed false thinking-loop detections for Gemini, DeepSeek, and Grok when responses contain repetitive code or markup such as VRML, SVG, or JSON; valid output is no longer discarded and retried.
- Fixed the Cursor provider retaining request resources after requests completed.
- Fixed session-affinity pins growing without bound in long-lived gateways; pins are now capped at 256 sessions per provider.
- Fixed Anthropic sessions failing every request with HTTP 400 ("role 'system' must precede an 'assistant' message") after a tool change coincided with compaction or an interrupted or failed reply; sessions already stuck this way recover on the next message ([#14746](https://github.com/can1357/oh-my-pi/issues/14746)).

## [18.7.0] - 2026-10-06

### Added

- Added `getOAuthCredentialProvider()` to resolve login aliases, such as `openai-codex-device`, to the provider where their credentials are stored.

### Fixed

- Fixed Ultrafast service-tier billing and usage accounting: GPT-6 Astra now applies its published premium rates—6× on the OpenAI API and 8× included usage on Codex—and is counted toward the premium-request limit.
- Fixed Vertex AI authentication on Windows when credentials are created with `gcloud auth application-default login`.
- Fixed selecting Cursor accounts by email through `auth.accountPolicies` and `/session pin`; newly refreshed and existing accounts now retain the account email.

## [18.6.3] - 2026-10-06

### Added

- Added per-model `compat.statefulResponses` to enable or disable stored Responses chaining (`previous_response_id` with `store: true`) for one endpoint without the official-only request fields that `compat.officialEndpoint` implies ([#13686](https://github.com/can1357/oh-my-pi/pull/13686) by [@alphastorm](https://github.com/alphastorm)).
- Added Snowflake Cortex with browser OAuth, token refresh, PAT environment authentication, and streaming Claude/OpenAI models with local tool execution ([#14507](https://github.com/can1357/oh-my-pi/pull/14507) by [@jorgoose](https://github.com/jorgoose)).
- `AuthStorage.health.check()` accepts `excludeProviders` to skip credentials of providers the caller does not serve ([#14234](https://github.com/can1357/oh-my-pi/pull/14234) by [@will-bogusz](https://github.com/will-bogusz))

### Changed

- Reduced CPU spent on thinking-loop detection while streaming long reasoning ([#14284](https://github.com/can1357/oh-my-pi/pull/14284) by [@abilliontokens](https://github.com/abilliontokens)).
- Added `recordAffinity: false` to credential resolution options, selecting as the session would without pinning the choice to that session ([#14512](https://github.com/can1357/oh-my-pi/pull/14512) by [@will-bogusz](https://github.com/will-bogusz))

### Fixed

- Codex native-lane steering rejections (`unsupported_native_inflight_message`) now classify as retryable from their error text alone, matching the provider's own classification, and `AIError.isCodexSteerRejection()` identifies them so the agent retry can stay on the same model ([#14242](https://github.com/can1357/oh-my-pi/pull/14242) by [@alphastorm](https://github.com/alphastorm))
- Fixed replayed Responses and Codex history, including persisted Codex user/developer and assistant items, sending `detail: "original"` images to endpoints whose `supportsImageDetailOriginal` is off ([#13687](https://github.com/can1357/oh-my-pi/pull/13687) by [@alphastorm](https://github.com/alphastorm)).
- Fixed thinking in turns kept after Anthropic native compaction being rejected or dropped on the next request ([#14251](https://github.com/can1357/oh-my-pi/pull/14251) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed Claude usage being re-polled every 10 seconds while Anthropic rate-limits the account; a failed refresh now waits a minute before trying again ([#14515](https://github.com/can1357/oh-my-pi/pull/14515) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed Devin requests skipping the `onPayload` hook, so payload capture now sees each Devin chat request and a returned replacement is what gets sent ([#14506](https://github.com/can1357/oh-my-pi/pull/14506) by [@will-bogusz](https://github.com/will-bogusz))
- An OpenAI Responses turn whose connection drops mid-stream can now recover the finished answer from the provider (on hosts that store results, such as Muse Code) instead of re-running the whole turn and discarding the reasoning already done. Storage is opt-in: pass `storeResponses: true`, set `PI_MUSE_STORE_RESPONSES=1`, or set a process-wide default with `configureProviderStoreResponses` ([#14293](https://github.com/can1357/oh-my-pi/pull/14293) and [#14534](https://github.com/can1357/oh-my-pi/pull/14534) by [@abilliontokens](https://github.com/abilliontokens)).
- Fixed the auth broker exiting when a background OAuth refresh sweep cannot read the credential store; the failure is now logged and the next sweep retries ([#14538](https://github.com/can1357/oh-my-pi/issues/14538))
- Fixed Anthropic OAuth billing headers changing during developer-first sessions and side turns, preserving the prompt-cache prefix ([#14495](https://github.com/can1357/oh-my-pi/issues/14495)).
- Fixed OpenAI-compatible chat-completions gateways recording completed turns as client-cancelled because the connection closed before their `[DONE]` sentinel arrived ([#14481](https://github.com/can1357/oh-my-pi/issues/14481)).

## [18.6.1] - 2026-10-04

### Fixed

- Fixed compatibility with Command Code DeepSeek and other DeepSeek-family models by preserving the reasoning context required for warm OpenAI Responses sessions and correctly handling incomplete DSML tool-call wrappers in visible output.

## [18.6.0] - 2026-10-03

### Fixed

- Fixed Antigravity chat and image requests sending an outdated client version when the model list came from cache, which could make newer models such as Claude Opus 5.5 unavailable.
- When a DeepSeek model writes a broken DSML tool call (for example with the opening `<｜DSML｜tool_calls>` and `<｜DSML｜invoke>` tags missing), its closing tags are now kept in the streamed text instead of being dropped. This lets the agent remove exactly the broken call while keeping any text after it ([#14202](https://github.com/can1357/oh-my-pi/pull/14202) by [@H4vC](https://github.com/H4vC)).

## [18.5.1] - 2026-10-03

### Fixed

- Fixed DeepSeek and OpenAI Responses requests failing or entering retry loops when replayed tool calls contained repaired arguments, orphaned tool results, or missing reasoning context.
- Fixed requests to models that do not support sampling parameters from failing with HTTP 400 errors when accessed through non-native providers. Sampling parameters are now omitted for incompatible models, including requests made by chat judging, title generation, skill descriptions, and memory extraction.
- Fixed OpenRouter BYOK usage being reported as free; provider inference costs and applicable credits charges are now included in session and status-line cost reporting.
- Fixed Claude background and long-running bash commands losing their requested timeout and being terminated at the default deadline.
- Fixed cleared credential cooldowns being incorrectly restored by another concurrently running session.
- Fixed retryable Cursor provider errors, such as “Unable to reach the model provider,” from prematurely ending a turn.
- Fixed resumed OpenAI Responses sessions losing earlier plaintext reasoning, which could cause self-hosted Responses servers to reprocess the entire context after a restart.
- Fixed non-retryable HTTP 4xx responses being retried when their error messages contained transient-error terms such as “server_error,” “timeout,” or “overloaded.”
- Fixed Cursor models receiving earlier multi-step tool calls as if they occurred simultaneously instead of in their original execution order.

## [18.5.0] - 2026-10-03

### Fixed

- Fixed AWS `credential_process` on Windows stripping backslashes from unquoted paths such as `C:\Users\me\helper.exe`; commands are now split with Windows command-line rules there, matching the AWS CLI.

## [18.4.12] - 2026-10-02

### Added

- Added `createAuthGatewayRouter`, the auth-gateway's routes without the HTTP listener, and `serveAuthGatewayStdio`, which serves them as JSON lines (`{"id", "path", "body"}` in, `{"id", "status", "body"}` out) for a parent process.

## [18.4.11] - 2026-10-02

### Fixed

- Fixed Cursor cached prompt token accounting to prevent duplicate input-token and cost reporting on cached turns.
- Fixed auth-broker credential handling so late token-refresh responses cannot restore logged-out credentials or overwrite a newer login.

## [18.4.10] - 2026-10-02

### Fixed

- Factory Droid login now reports the account's organization error instead of accepting a credential that every request rejects ([#14032](https://github.com/can1357/oh-my-pi/issues/14032)).
- Fixed Cursor turns being aborted with "Provider stream stalled while waiting for the next event" right after a long local tool finished; the provider now gets a full idle window once local tool work completes ([#13682](https://github.com/can1357/oh-my-pi/pull/13682) by [@eggpeat](https://github.com/eggpeat))
- Tool calls whose final argument JSON is cut off or followed by trailing text are no longer executed from an auto-closed preview. OpenAI Completions, Anthropic, Bedrock, Responses, Codex, Devin, Ollama, Apple, Cursor, GitLab Duo, and the in-band JSON dialects now give such a call the existing parse-error arguments, so the tool is not run and the model receives the parse error and can resend the call ([#13868](https://github.com/can1357/oh-my-pi/pull/13868) by [@alphastorm](https://github.com/alphastorm))
- Fixed Cursor "prepaid balance is used up" (`USAGE_PRICING_REQUIRED`) failures repeating on the same account instead of rotating to a sibling Cursor credential ([#14053](https://github.com/can1357/oh-my-pi/issues/14053))
- Sessions no longer get stuck on `400 string_above_max_length` after a model writes its whole tool invocation into the tool name. Tool calls with blank names, names longer than 128 characters, or names containing whitespace or control characters are dropped from replayed history, together with their tool results. This also applies when OpenAI Responses replays its stored native history ([#13985](https://github.com/can1357/oh-my-pi/pull/13985) by [@Xytronix](https://github.com/Xytronix)).
- Fixed Bedrock Converse requests failing with a "bound to a different conversation" 400 after the system prompt changed under signed thinking: the request is retried once without replayed reasoning ([#14019](https://github.com/can1357/oh-my-pi/pull/14019) by [@nick-maderight](https://github.com/nick-maderight))

## [18.4.9] - 2026-10-01

### Fixed

- Fixed rejected HTTP 400 requests from consuming unbounded disk space by automatically cleaning up old request logs and enforcing a size limit.
- Fixed unnecessary credential and session updates that could trigger needless authentication reloads in other running processes.
- Fixed context-overflow recovery for Strata requests that exceed the model context limit but return no usage information.

## [18.4.6] - 2026-10-01

### Fixed

- Fixed forced tool calls failing for Claude Opus 5.5 and Sonnet 5.5 through Amazon Bedrock, including required-tool retries in plan mode.

## [18.4.5] - 2026-09-30

### Added

- Added Factory Droid OAuth, HTTP streaming across Anthropic, OpenAI and Gemini protocols, and pool-aware usage reporting ([#8577](https://github.com/can1357/oh-my-pi/pull/8577) by [@will-bogusz](https://github.com/will-bogusz), continued in [#13276](https://github.com/can1357/oh-my-pi/pull/13276) by [@DusKing1](https://github.com/DusKing1)).
- `AuthStorage.keys.setConfig(provider, value, { fallback: true })` registers a key that is used only when no stored OAuth or `/login` credential exists, instead of overriding them; `removeConfig`/`clearConfig` also clear these fallbacks ([#13815](https://github.com/can1357/oh-my-pi/pull/13815) by [@H4vC](https://github.com/H4vC))
- Cursor turns now fall back to Cursor's HTTP/1 streaming transport when HTTP/2 is unavailable, surface Cursor's structured service errors, and resume from the last safe server checkpoint after a dropped stream ([#11613](https://github.com/can1357/oh-my-pi/pull/11613) by [@will-bogusz](https://github.com/will-bogusz)).

### Fixed

- Auth gateway checks for configured bearer tokens in URLs or forwarded/logged headers only after authentication; unauthorized requests use socket peers and redact unknown paths. Authenticated requests with misplaced tokens are rejected before provider dispatch ([#13827](https://github.com/can1357/oh-my-pi/pull/13827) by [@shawnkoh](https://github.com/shawnkoh)).
- Codex sessions no longer keep spending an account's credits after its plan limit is reached while another logged-in account still has plan usage left; new and ongoing sessions switch to that account, and credits are used only when no account has plan usage left ([#13889](https://github.com/can1357/oh-my-pi/issues/13889)).
- Runtime usage providers (`usage.setProvider`, extension `registerProvider({ usage })`) now key cached reports by their own `cacheVersion`, so reports written by processes without the override are no longer served to it ([#13814](https://github.com/can1357/oh-my-pi/issues/13814)).
- xAI OAuth accounts with active weekly credits no longer switch away solely because an uncertain monthly counter exceeds its limit ([#13806](https://github.com/can1357/oh-my-pi/issues/13806)).
- Cursor retries after a rejected conversation now keep the tool calls and results already completed in the turn, instead of re-sending the last message and redoing that work ([#11613](https://github.com/can1357/oh-my-pi/pull/11613) by [@will-bogusz](https://github.com/will-bogusz)).

## [18.4.4] - 2026-09-29

### Added

- Added the `ultrafast` service tier. It is sent to the OpenAI API as-is, and to Codex only for models that list it in their discovered service tiers; other providers never receive it. On Codex websockets, switching into or out of `ultrafast` starts a new response chain instead of reusing `previous_response_id`, matching the Codex CLI. Ultrafast turns are costed at standard rates because no Ultrafast price is published yet ([#13782](https://github.com/can1357/oh-my-pi/pull/13782) by [@H4vC](https://github.com/H4vC)).

### Changed

- Changed to fall back to adaptive thinking when between_tools is used with xhigh effort
- xAI requests (`xai`, `xai-oauth` chat and image generation) honor `XAI_BASE_URL` again when the model uses the bundled `https://api.x.ai/v1` endpoint; a custom `baseUrl` from models.yml still wins, and `xai-oauth` OAuth access tokens always stay on the bundled endpoint.

### Fixed

- Fixed Claude on Amazon Bedrock's Anthropic Messages routes (`/anthropic` on bedrock-runtime and bedrock-mantle): runtime requests no longer fail with a request-metadata 400, and both routes use Anthropic's on-demand compaction ([#13311](https://github.com/can1357/oh-my-pi/pull/13311) by [@mustafaabidali](https://github.com/mustafaabidali)).
- `/usage` no longer shows an always-empty `gpt-4 requests` row for Cursor accounts on usage-based plans; the Cursor Models and Other Models meters remain ([#13726](https://github.com/can1357/oh-my-pi/pull/13726) by [@will-bogusz](https://github.com/will-bogusz)).
- Cursor turns routed through an HTTP proxy now finish instead of hanging after the response completes ([#13724](https://github.com/can1357/oh-my-pi/pull/13724) by [@will-bogusz](https://github.com/will-bogusz)).
- Fixed Codex requests sending `priority` (and `scale`) to models whose discovered service tiers list other tiers but not that one, matching the Codex CLI; an empty or missing list is treated as not reported, so `priority` is still sent and `/fast` keeps working on accounts whose `/models` lists no tiers (`flex` is always allowed) ([#13782](https://github.com/can1357/oh-my-pi/pull/13782) by [@H4vC](https://github.com/H4vC)).
- Fixed Codex priority cost: a turn the backend reports as served at `default` is no longer billed at the priority multiplier ([#13782](https://github.com/can1357/oh-my-pi/pull/13782) by [@H4vC](https://github.com/H4vC)).

## [18.4.3] - 2026-09-28

### Added

- Added Command Code usage limits (5-hour, weekly, and credit balance) to /usage and the status line ([#13666](https://github.com/can1357/oh-my-pi/pull/13666) by [@riicodespretty](https://github.com/riicodespretty))

### Changed

- Reduced per-token CPU and allocations while streaming: the leaked-thinking scanner used for OpenAI-compatible and custom endpoints no longer allocates per character, chat-completions and Bedrock look up a delta's content block in constant time, Google, Gemini CLI, Codex, and chat-completions streams skip raw SSE line capture unless an `onSseEvent` listener is attached, and event streams drain backlogs without `Array#shift` ([#13650](https://github.com/can1357/oh-my-pi/pull/13650) by [@H4vC](https://github.com/H4vC)).

## [18.4.2] - 2026-09-28

### Fixed

- Fixed successful Cursor agent turns being treated as context overflows, which ran overflow compaction and showed "Compaction freed too little context to make progress" while `/context` read well under the window; overflow detection now uses the reported context size instead of input totals summed across a turn's model calls ([#13608](https://github.com/can1357/oh-my-pi/pull/13608) by [@H4vC](https://github.com/H4vC))
- Fixed Anthropic requests with thinking enabled failing on models whose output ceiling cannot fit the minimum thinking budget; thinking is now disabled for those requests instead ([#13359](https://github.com/can1357/oh-my-pi/pull/13359) by [@jchanghong023](https://github.com/jchanghong023))
- Fixed Cursor native Grep/Glob results showing no matches or raw output, Write failing to create files, StrReplace missing edits beyond the read limit, and Read/Shell/Delete results misreporting content or metadata ([#13600](https://github.com/can1357/oh-my-pi/issues/13600)).

## [18.4.1] - 2026-09-28

### Fixed

- Fixed extension-provided usage reports missing from broker-connected clients when the broker does not have that provider ([#13579](https://github.com/can1357/oh-my-pi/issues/13579)).
- Fixed signed LiteLLM `thinking_blocks` being dropped on openai-completions tool-call turns ([#13407](https://github.com/can1357/oh-my-pi/issues/13407)).
- Fixed Anthropic turns ending on a bare `aborted` error with no retry when the connection dropped mid-response (typically during long thinking). The first-party Anthropic transport runs on `node:https`, whose Bun shim reports a response cut off mid-body as `Error("aborted")` (ECONNRESET) — indistinguishable from a cancellation, so it classified as unknown. It now surfaces as "The socket connection was closed unexpectedly…", the same wording native `fetch` uses, so the drop classifies as transient and the turn is retried; caller aborts keep their original error ([#13384](https://github.com/can1357/oh-my-pi/pull/13384) by [@jerryfane](https://github.com/jerryfane))
- Fixed a stale Z.AI quota block pinning sessions to a fallback model after live usage recovered ([#13343](https://github.com/can1357/oh-my-pi/issues/13343)).
- Fixed OAuth credentials being re-minted on every provider 401 during an outage; recently minted tokens are reused for auth recovery ([#13350](https://github.com/can1357/oh-my-pi/issues/13350)) ([#13485](https://github.com/can1357/oh-my-pi/pull/13485) by [@ShivamB25](https://github.com/ShivamB25)).
- Fixed Claude usage reports intermittently dropping an account's saved resets when the separate reset probe was rate-limited or timed out; the last known saved resets now stay visible until the probe answers again ([#13474](https://github.com/can1357/oh-my-pi/pull/13474) by [@schickling-assistant](https://github.com/schickling-assistant))
- Fixed transient Windows `EPERM` when creating the provider in-flight lock failing the request instead of retrying ([#13334](https://github.com/can1357/oh-my-pi/pull/13334) by [@1Morganmore](https://github.com/1Morganmore)).
- Fixed rolling per-minute TPM/RPM 429s worded as quota errors being treated as exhausted quota and ending the turn ([#13253](https://github.com/can1357/oh-my-pi/issues/13253)).
- Fixed keyless Anthropic-compatible endpoints receiving `Authorization: Bearer N/A` and `X-Api-Key: N/A` headers ([#13043](https://github.com/can1357/oh-my-pi/pull/13043) by [@jchanghong023](https://github.com/jchanghong023)).
- Fixed legacy Windsurf Enterprise API keys being rejected because they were always sent with the Devin session-token prefix ([#12960](https://github.com/can1357/oh-my-pi/pull/12960)).
- Fixed an exhausted Cursor "Other Models" pool blocking Grok and Composer, which Cursor bills to its own pool ([#13198](https://github.com/can1357/oh-my-pi/issues/13198)).
- Fixed Anthropic OAuth requests leaving the agent system prompt without its own cache breakpoint: the breakpoint on the short Claude Code identity block now moves to the last system block, so a request whose messages miss the cache (such as the first after a compaction) reads the cached system prompt instead of writing it again ([#13104](https://github.com/can1357/oh-my-pi/issues/13104), [#13556](https://github.com/can1357/oh-my-pi/pull/13556) by [@aktanazat](https://github.com/aktanazat)).
- Fixed the Anthropic system cache breakpoint covering working-directory-specific system text: it now sits before the first `<project-context>` or `<memories>` block, and on OAuth it replaces the identity-block breakpoint instead of taking a message breakpoint ([#13104](https://github.com/can1357/oh-my-pi/issues/13104)).

## [18.4.0] - 2026-09-28

### Breaking Changes

- Changed `LimitsApi.rotate()` to return a `CredentialRotation` object (`{ switched, afterSiblingWait? }`) instead of a boolean. Check `.switched` explicitly, since the returned object is always truthy.

### Added

- Added image metadata to hosted OpenAI image-generation results, including the model used and each generated image’s dimensions and quality.

### Changed

- Redesigned the browser page displayed during OAuth login.

### Fixed

- Fixed Anthropic accounts remaining blocked after quota resets, including for broker-connected clients, while preserving independent authentication and model-limit restrictions.
- Fixed concurrent usage refreshes repeatedly probing providers after failures, reducing unnecessary usage-endpoint requests.
- Fixed Gemini and Antigravity usage and cost reporting when upstream responses omit prompt-token counts or report more cached tokens than prompt tokens.
- Fixed credential failover after authentication errors so stored credentials rotate through every distinct sibling instead of stopping after one attempt; rotation can also wait briefly for a temporarily blocked healthy sibling to become available.
- Fixed native judge responses without token counts producing invalid usage and cost values.
- Fixed Cursor usage, cost, and context accounting to include final input, cache, reasoning, and output metrics, improving compaction and handoff sizing.
- Fixed Cursor MCP tool calls routed through external executors being returned as text instead of tool calls.
- Fixed Cursor shell-tool timeouts being displayed in milliseconds rather than seconds.
- Fixed fetch requests over Unix sockets when `PI_PROXY` is configured.
- Fixed Ollama chat turns being recorded with zero cost; usage is now priced using the model’s cost information.
- Fixed Anthropic requests failing after native compaction when per-message effort settings were present; effort controls are now handled correctly with compaction.

## [18.3.5] - 2026-09-27

### Breaking Changes

- Removed the stream-level Anthropic prompt-cache keep-alive: `StreamOptions.anthropicCacheRefresh`, `StreamOptions.anthropicCacheRefreshRequest`, and the zero-output refresh request path. Prompt-cache warming now lives in the coding agent's session-level cache warmer ([#12699](https://github.com/can1357/oh-my-pi/pull/12699) by [@KamijoToma](https://github.com/KamijoToma)).

## [18.3.4] - 2026-09-27

### Fixed

- Fixed Anthropic OAuth requests capping output at 64k tokens; they now request the model's full ceiling (128k on Opus 5.5), matching Claude Code and API-key requests

## [18.3.2] - 2026-09-25

### Fixed

- Fixed capped Anthropic and Bedrock Claude requests with thinking enabled, including on-demand compaction, ending at `max_tokens` with no answer; every capped request now gets its effort's thinking budget on top of the requested output ([#13300](https://github.com/can1357/oh-my-pi/pull/13300) by [@alphastorm](https://github.com/alphastorm))

## [18.3.1] - 2026-09-25

### Added

- Added live steering support for GPT-6 models, allowing queued user messages to be delivered during an active streaming response.
- Added the `anthropicSlowMode` stream option for first-party Claude OAuth requests, enabling slow-mode rate-limit handling, per-account rate-limit reporting, and server-paced retries during capacity limits.
- Added support for capturing and redeeming Anthropic fallback credit tokens, including prompt-cache repricing for classifier refusals.
- Added Vercel AI Gateway app attribution by sending `http-referer: https://omp.sh/` and `x-title: omp` by default; user-provided header values take precedence.

### Fixed

- Fixed account selection for OpenCode Go and SuperGrok (xai-oauth) so accounts without available funds or included quota are skipped in favor of eligible accounts.
- Improved visibility into automatically disabled authentication credentials by logging a warning and including the affected account details in credential-disabled events.

## [18.3.0] - 2026-09-24

### Added

- Added support for Anthropic User Profiles, including schema-validated API responses.
- Added support for Apple Foundation Models running on-device, including tool calling and vision capabilities.
- Added multi-account authentication and authorization for Codex cyber access programs, including automatic request replay after access-program rejections.
- Added credential-aware authentication routing with per-account OAuth policies, deterministic account selection, protected quota reserves, persistent rate-limit tracking, automatic recovery, and sticky session-to-credential affinity.
- Added deprecated `getApiKey` and `reload` methods for backward compatibility.

## [18.2.11] - 2026-09-23

### Fixed

- Fixed Claude Opus 5.5 not applying a mid-session switch to high-effort reasoning when the session started without an explicit effort setting.
- Fixed Alibaba Token Plan monthly quotas not appearing in usage reports or the status line.

## [18.2.9] - 2026-09-22

### Added

- Added Claude saved-reset discovery and redemption, including session-only resets, grant eligibility, expiry, and safe retry handling.

### Fixed

- Fixed custom OpenAI-compatible extension streamers failing when no compatibility configuration was provided.
- Fixed local provider sign-in for LM Studio, llama.cpp, and vLLM so an empty API key is not treated as successful authentication.
- Fixed Vercel AI Gateway models backed by non-Anthropic providers failing tool calls because of strict schema validation; requests now retry with compatible non-strict tool handling.
- Improved AWS Bedrock authentication by refreshing expired AWS SSO sessions automatically, reducing the need to run `aws sso login` again.
- Fixed Bedrock tool-enabled requests when tool descriptions are included in the system prompt.
- Improved Alibaba Token Plan (Beijing) quota reporting across workspaces and made gateway rejection codes visible in error logs.
- Fixed the tool-call loop guard so repeated identical calls continue to be redirected after the detection threshold is reached.
- Fixed valid required null values inside tool argument unions being removed before dispatch ([#12523](https://github.com/can1357/oh-my-pi/pull/12523) by [@cswenor](https://github.com/cswenor)).
- Signing in to a local provider (lm-studio, llama.cpp, vllm) with an empty key paste no longer reports the provider as logged in while its requests go out unauthenticated. ([#12436](https://github.com/can1357/oh-my-pi/pull/12436) by [@xiechimon](https://github.com/xiechimon))
- Fixed every turn failing with `400 Invalid schema for function '<tool>' … Missing '<param>'` on Vercel AI Gateway models served from a non-Anthropic upstream (e.g. `openai/gpt-5.6-sol`): the translated strict-tool rejection now triggers the existing non-strict retry instead of failing the turn ([#12760](https://github.com/can1357/oh-my-pi/pull/12760) by [@primitive-type](https://github.com/primitive-type)).
- Expired AWS SSO access tokens are now refreshed via the SSO OIDC `refresh_token` grant instead of failing with `sso-token-expired`, so Bedrock profiles keep working between `aws sso login` runs the same way the AWS CLI does ([#12736](https://github.com/can1357/oh-my-pi/pull/12736) by [@nwbb](https://github.com/nwbb)).
- Fixed Bedrock rejecting tool-enabled requests when tool descriptions are inlined into the system prompt ([#12732](https://github.com/can1357/oh-my-pi/pull/12732) by [@mustafaabidali](https://github.com/mustafaabidali)).
- Alibaba Token Plan (Beijing) quota reporting no longer pins requests to a single workspace, and HTTP-200 gateway rejections now log their error code ([#12395](https://github.com/can1357/oh-my-pi/pull/12395) by [@Dante-dan](https://github.com/Dante-dan)).
- The tool-call loop guard keeps redirecting when a model continues the same identical call past the detection threshold instead of firing only once ([#12709](https://github.com/can1357/oh-my-pi/pull/12709) by [@F0Rextasy](https://github.com/F0Rextasy)).
- Fixed OpenAI-compatible Gemini gateways losing message-level thought signatures when replaying tool-call history.
- Added support for explicitly disabling reasoning with `reasoning_effort: "none"` through Chat Completions authentication gateways.
- Improved Bedrock resilience by retrying transient in-stream internal server, service unavailable, and throttling errors.
- Fixed Anthropic prompt-cache keep-alive refreshes for turns that used forced tool selection.
- Fixed auth-broker usage reports incorrectly sharing usage limits between Team members with shared workspace and organization identifiers.
- Fixed OpenAI Codex requests hanging when an error response body is delayed.
- Fixed Kimi usage reporting so monthly totals and code quotas are shown alongside the five-hour usage window.
- Bedrock no longer sends provider-invalid payloads when an errored tool result contains an image; the image is hoisted into a sibling block ([#12865](https://github.com/can1357/oh-my-pi/pull/12865) by [@roboomp](https://github.com/roboomp)).
- Gemini, Vertex, and Cloud Code Assist requests no longer include the unsupported `minP`/`repetitionPenalty` sampling fields, which caused 400s when set globally ([#12850](https://github.com/can1357/oh-my-pi/pull/12850) by [@roboomp](https://github.com/roboomp)).

## [18.2.8] - 2026-09-21

### Added

- Added support for text embeddings, document reranking, video generation, image generation across multiple providers, audio speech synthesis, and audio transcription services.
- Added support for the System One judgment API, including configurable request headers for proxy routing and custom authentication.

### Changed

- Updated API response cost reporting to use aggregate usage totals.
- Model list responses now optionally include a model kind.

### Fixed

- Fixed detection of Claude usage-limit errors.

## [18.2.7] - 2026-09-21

### Breaking Changes

- Anthropic streaming and provider request helpers must now be imported from `@oh-my-pi/pi-ai/providers/anthropic` instead of the package root.
- Moved the public `NO_AUTH_SENTINEL` export from `providers/openai-shared` to `auth-retry`.

### Fixed

- Anthropic organization-level OAuth permission errors now reliably rotate to sibling credentials and persist blocks across usage reports.
- Fixed error handling for provider responses that do not include token usage information.

## [18.2.6] - 2026-09-18

### Fixed

- Fixed Anthropic prompt-cache head re-baselining on every memory recall refresh: the system breakpoint now anchors on the last stable segment instead of the volatile recall suffix, and the stable-system fingerprint ignores recall blocks, so a recall refresh re-bills only the suffix instead of the whole tools+system head.
- Fixed auth-broker client config resolution failing silently on Windows when reading the token file or `config.yml`; reads now use `node:fs` instead of `Bun.file`.

## [18.2.5] - 2026-09-17

### Added

- Added support for templating and custom base and authentication URLs in OAuth flows.

### Fixed

- Fixed Anthropic prompt-cache breakpoints stalling when conversations include mid-conversation tool changes, preventing growing message tails from being unnecessarily re-billed as uncached input.

## [18.2.4] - 2026-09-17

### Added

- Added the `judgment` module for typed questions over JSON state, including choice, yes/no, and score judgments through the `Judge` interface.
- Added `TypeSafeJudge` support with TypeSafe System One authentication, credential rotation on unauthorized responses, and retry-aware backoff.
- Added `TextJudge` and `chatTextBackend` for model-based judgments, with structured state rendering and safeguards that prevent embedded requests from being executed.
- Added automatic format-correction retries to `TextJudge` when models return malformed output.
- Added the `guardState` option to `TextBackend` to control whether safety guidance is included in prompts.

## [18.2.3] - 2026-09-17

### Added

- `stream()` and `streamSimple()` support asynchronous model header resolution for each request attempt, including authentication retries and cancellation.
- Provider login prompts can request masked entry with `secret: true`.

## [18.2.2] - 2026-09-16

### Added

- Added configurable `baseUrl` support for `bedrock-converse-stream` requests, enabling Amazon Bedrock providers and compatible custom providers to use VPC or PrivateLink endpoints, FIPS hosts, and internal gateways, including endpoints mounted under a path or authenticated with query parameters.

### Fixed

- Corrupt credential databases are now backed up privately and recreated instead of preventing startup; signing in again restores credentials.
- Fixed malformed Anthropic thinking signatures that could freeze sessions at 100% CPU.
- Fixed Anthropic-compatible gateway tool-call handling so client-declared tools are reported with `stop_reason: "tool_use"` and already-executed native provider tools are not exposed for clients to run again.
- Fixed gateway session isolation when clients omit a session key, preventing one conversation's retained provider state from affecting another.
- Fixed retained provider state across credential switches so account-specific capabilities are re-evaluated while reusable endpoint capabilities remain available.
- Fixed session retention limits closing provider state while a request is still streaming.
- ChatGPT accounts that have exhausted a plan's usage window but still have available Codex credit can now continue to be selected for Codex requests.
- Cursor requests now honor explicit max-mode markers on wire-backed models instead of inferring the mode from the model suffix.
- OpenAI-compatible chat responses containing only structured tool calls now report time to first token correctly.

## [18.2.1] - 2026-09-15

### Added

- Added support for Cerebras Qwen 3.8-27b with improved reasoning effort control
- Added optional host browser-session callbacks for Perplexity SSO login, keeping browser automation out of pi-ai and preserving email and authenticator-code login.

### Fixed

- Fixed the auth-gateway sending a model's own reasoning back to Anthropic as demoted plain text, which tripped the `reasoning_extraction` classifier on Fable, leaked reasoning into visible answers on Opus, Sonnet and Haiku, and broke the prompt cache prefix on every tool-calling turn. Replayed assistant turns now carry the model id the request resolves to and a `stopReason` derived from the turn's own tool calls, so same-model thinking blocks keep their signatures and replay natively ([#12115](https://github.com/can1357/oh-my-pi/pull/12115) by [@Zhu-Aemon](https://github.com/Zhu-Aemon)).
- Fixed custom OpenAI-compatible Responses streams crashing on omitted delta payloads or reasoning-summary fields, and recovered text delivered only in completed snapshots ([#11863](https://github.com/can1357/oh-my-pi/pull/11863) by [@moodiness](https://github.com/moodiness)).
- Fixed streaming CPU blowup on long Responses turns: per-delta content-index lookups are now O(1) instead of re-scanning the accumulated content blocks, eliminating the quadratic work that could freeze the TUI for tens of seconds to minutes while a subagent streams ([#10605](https://github.com/can1357/oh-my-pi/issues/10605)).
- Fixed sessions permanently wedged by `400 Invalid signature in thinking block` after a failover proxy swapped upstream models mid-conversation (e.g. Claude -> GLM -> Claude): when the unsigned-demotion retry fails identically, the anthropic-messages transport now retries once with replayed thinking dropped and pins that mode for the session, so the conversation continues without starting a new session ([#12006](https://github.com/can1357/oh-my-pi/pull/12006) by [@Damin-Lee](https://github.com/Damin-Lee)).
- Fixed OpenAI Codex backend rejecting requests with HTTP 400 (`string_above_max_length`) when replaying tool call IDs exceeding 64 characters or containing composite delimiters (`|`, `\n`) by sanitizing and deterministically clamping call IDs on the wire ([#11342](https://github.com/can1357/oh-my-pi/pull/11342)).
- Fixed OpenRouter multi-turn tool-call sessions failing with `400 Referenced reasoning item ... was not found or has expired` on Meta Muse Spark models by suppressing reasoning reconstruction when history is filtered and synthetic replay is disallowed, while preserving Anthropic and DeepSeek replay ([#10966](https://github.com/can1357/oh-my-pi/issues/10966)).
- The auth gateway now keeps provider session state per session, so a model reached through it stops re-learning the same rejection every turn. Sticky fallbacks such as strict-tools and fast mode previously did nothing on the `pi-native` transport used by containerized and robomp deployments, because the state cannot cross the wire and the gateway kept none of its own ([#12058](https://github.com/can1357/oh-my-pi/pull/12058) by [@camjac251](https://github.com/camjac251)).
- Fixed full OpenAI Responses request-body timeout recovery so the exact HTTP 408 is surfaced for a changed-request recovery instead of repeated unchanged transport retries when eligible tool-result history can be safely elided ([#11878](https://github.com/can1357/oh-my-pi/pull/11878) by [@hellofrommorgan](https://github.com/hellofrommorgan)).
- Fixed Codex sessions producing unrelated visible output on later turns after a progress-only response. ([#11466](https://github.com/can1357/oh-my-pi/issues/11466))
- Fixed OpenRouter reasoning models (e.g. Meta Muse Spark) rejecting every turn with `400 Provider returned error` after the session history contains a tool-call turn from another provider, by no longer sending a fabricated reasoning item id ([#11791](https://github.com/can1357/oh-my-pi/pull/11791) by [@brndnmtthws](https://github.com/brndnmtthws)).
- Fixed statusless stream-drop diagnostics (stream disconnected/closed before `response.completed`, upstream stream interrupted or ended before its terminal chunk, socket disconnected before the secure TLS handshake) classifying as terminal errors, so they now retry like their status-tagged twins instead of settling the turn ([#11805](https://github.com/can1357/oh-my-pi/issues/11805)).
- OpenAI-compatible endpoints that report `ReasoningEffort` in CamelCase now trigger effort-downgrade retries instead of terminating turns with HTTP 400 ([#11804](https://github.com/can1357/oh-my-pi/issues/11804)).
- Fixed openai-responses replay wedging a repaired orphan tool-result note between another call's `function_call` and `function_call_output`, which broke round pairing on strict validators (e.g. DeepSeek) with `400 No tool output found for tool call …`: orphan-output/call repair now runs before the interleaved-message hoist, so any injected note is relocated out of the tool-call batch ([#11473](https://github.com/can1357/oh-my-pi/issues/11473)).
- A stale Anthropic tier block (`tier:fable`, `tier:mythos`) is now cleared once a live usage report shows headroom on both the tier row and the shared windows, instead of idling a usable account until the reported reset. Healing requires a live report, and a credential held by an unscoped block spends no usage request on a probe that cannot lift it ([#11334](https://github.com/can1357/oh-my-pi/pull/11334) by [@AshishKumar4](https://github.com/AshishKumar4)).
- A running session now picks up credentials another process committed: adding an account in a second terminal is visible to credential selection and rotation without restarting the session, and a session's pinned account is re-resolved by row id so a row another process deleted cannot hand its slot to a sibling ([#11329](https://github.com/can1357/oh-my-pi/pull/11329) by [@AshishKumar4](https://github.com/AshishKumar4)).
- Fixed rate-limit/overload failures that arrive _inside_ an HTTP 200 body (Azure, LiteLLM-style aggregators, and reverse proxies that already committed to the stream) not advancing `retry.fallbackChains`: a `{"error":{…}}`/`{"code":429}` chunk or a plain-text throttle frame (`429 Too Many Requests`, an nginx page) is now classified as a retryable 429/5xx through the same path an HTTP-status 429 takes, so a busy provider backs off and fails over instead of ending the session. Only bodies the provider actually reported are used: no status is inferred from error wording, and an unreadable body can no longer consume a credential.
- Fixed tool schema normalization and cycle detection for frozen, sealed, and nonextensible schemas.
- Reduced memory retained by `complete()` and `completeSimple()` while streaming responses.
- Antigravity quota summaries now identify Claude/GPT routing copies as one shared upstream pool while preserving model-specific quota selection ([#11268](https://github.com/can1357/oh-my-pi/issues/11268)).
- Fixed the auth-gateway rejecting `content: null` on `/v1/responses` and `/v1/chat/completions` message items with a 400; Codex and other OpenAI clients that emit null content on empty turns now work, matching OpenAI's tolerance ([#10956](https://github.com/can1357/oh-my-pi/issues/10956)).
- Fixed Azure GPT-6 Astra Chat Completions requests with function tools sending a non-`none` reasoning effort, which Azure rejects with HTTP 400 ([#11052](https://github.com/can1357/oh-my-pi/issues/11052)).
- Fixed Z.AI and Zhipu usage-limit credential blocks and oneshot completion retries (titles, summaries, classifiers) resolving eight hours late when provider responses omit the reset timestamp timezone ([#11014](https://github.com/can1357/oh-my-pi/issues/11014)).
- Fixed provider requests failing with `ENOENT` when another process removes a stale shared concurrency lock during acquisition.
- Fixed Devin-hosted Gemini models rejecting turns that include nullable tool parameters by normalizing tool schemas to Gemini's supported JSON Schema dialect ([#8647](https://github.com/can1357/oh-my-pi/issues/8647), [#10233](https://github.com/can1357/oh-my-pi/pull/10233) by [@will-bogusz](https://github.com/will-bogusz)).
- Fixed Devin gateway failures leaking raw proxy HTML into turn errors; HTTP status and retry metadata remain available for recovery ([#10233](https://github.com/can1357/oh-my-pi/pull/10233) by [@will-bogusz](https://github.com/will-bogusz)).

## [18.2.0] - 2026-09-15

### Added

- Assistant turns from Anthropic-compatible hosts (direct, or via OpenRouter's `reasoning_details`) carry `upstreamModel`, the serving model id recovered from the signed thinking block, so callers can detect a router substituting a different model than requested.

### Fixed

- Fixed OpenCode Go window-limit 429s (`5-hour`/`Weekly`/`Monthly usage limit reached. Resets in …`) not pinning the exhausted credential to the server-stated reset; the window phrasing is now covered by a regression test over the rotation classifier. ([#12091](https://github.com/can1357/oh-my-pi/pull/12091) by [@H4vC](https://github.com/H4vC))

## [18.1.22] - 2026-09-14

### Fixed

- 400-request debug dumps now redact provider-specific auth headers (`x-goog-api-key`, `x-amz-security-token`, and any header whose name carries a key/token/secret), not just a fixed allow-list, so a shared dump can no longer leak a live API key ([#12007](https://github.com/can1357/oh-my-pi/issues/12007)).

## [18.1.20] - 2026-09-13

### Fixed

- Fixed Windows OAuth sign-in failing on every attempt after an upgrade when a previous run left a stale native callback registration behind; handlers registered by older binaries are now recognized as owned and rolled back instead of blocking recovery ([#11967](https://github.com/can1357/oh-my-pi/pull/11967) by [@H4vC](https://github.com/H4vC)).

## [18.1.19] - 2026-09-12

### Added

- Charm Hyper accounts now report their remaining prepaid credit balance in `/usage` ([#11656](https://github.com/can1357/oh-my-pi/pull/11656) by [@oldschoola](https://github.com/oldschoola)).

### Fixed

- Fixed Kimi Code's 7-day rate-limiting window being mislabeled as "Total quota" in `omp usage`, causing accounts whose monthly subscription pool is exhausted to appear 100% free while chat completions fail; parsed `totalQuota` add-on packs into the true "Total quota" row when present, and recognized Kimi's HTTP 403 `access_terminated_error` as a credential-rotatable usage limit. ([#11827](https://github.com/can1357/oh-my-pi/pull/11827) by [@revofusion](https://github.com/revofusion))
- Fixed provider streams that die after emitting `toolcall_start` but before any argument content failing validation with empty `{}` arguments; the uncommitted attempt is now discarded and retried ([#11823](https://github.com/can1357/oh-my-pi/pull/11823) by [@justdoGIT](https://github.com/justdoGIT)).
- Fixed Windows `zcode://` (Z.AI coding-plan) OAuth sign-in never completing after a successful browser authorization: the native callback handler is now registered with a path the Windows shell can launch, so the `zcode://zai-auth/callback` redirect reaches omp instead of being silently dropped by the browser ([#11907](https://github.com/can1357/oh-my-pi/pull/11907) by [@oldschoola](https://github.com/oldschoola)).
- Codex OAuth login now accepts valid account tokens that expose an email but omit `chatgpt_account_id`, without fabricating a workspace header ([#11847](https://github.com/can1357/oh-my-pi/pull/11847) by [@nguyennguyenit](https://github.com/nguyennguyenit)).
- Fixed Muse Code login failing when Meta returns no assigned subscription tier (`subs_tier_id`/`subs_tier_name` as null); sign-in now succeeds and usage is reported without a tier ([#11843](https://github.com/can1357/oh-my-pi/pull/11843) by [@John-Cusack](https://github.com/John-Cusack)).

## [18.1.18] - 2026-09-11

### Added

- Anthropic server-side compaction (`compact-2026-01-12` beta): `anthropicCompaction` on `StreamOptions` sends the `compact_20260112` context-management edit, the streamed `compaction` block is surfaced as an `anthropicCompaction` provider payload, the `compaction` stop reason is a normal stop tagged in `stopDetails` (exempt from the empty-completion retry), and usage sums `usage.iterations` whenever a compaction iteration ran. A user-role compaction summary carrying that payload replays as a leading assistant `compaction` block — folded into the retained assistant turn when one follows — with the beta and a never-firing strategy attached automatically; other providers keep reading the summary text. Everything compaction-related is gated on the model line (`compat.supportsServerCompaction`, rule-owned in the catalog) and on the endpoint the request actually reaches (`supportsAnthropicCompaction`: the official API for the first-party provider, resolved through Foundry / `ANTHROPIC_BASE_URL` reroutes, or an explicit `remoteCompaction.enabled` opt-in), so a rerouted session or an older model line falls back to the text summary instead of sending a block the API rejects. Caller-owned clients are gated on their own endpoint (the client's `baseURL`, or an explicit `remoteCompaction.enabled` opt-in when it exposes none) and receive the compaction beta per request, like the effort and control betas. A block held by its originating assistant message — a caller that appends the compacting response itself — replays at the head of that turn. The block's opaque `encrypted_content` is captured from the stream, kept on the payload as `encryptedContent`, and replayed verbatim. A compacting turn is priced per sampling iteration (like a server-side fallback turn), so a long-context tier applies only to an iteration whose own prompt crosses the threshold, never to the summed totals.
- Added historical decimation prompt-cache breakpoints every 15 user turns on Anthropic requests, so long conversations retain stable cached prefixes during branching, rewinds, and session resume ([#11665](https://github.com/can1357/oh-my-pi/pull/11665) by [@camjac251](https://github.com/camjac251)).

### Changed

- Defaulted Anthropic OAuth requests to 1h prompt-cache retention where supported, matching Claude Code subscriber behavior and preventing cache expiry during idle intervals ([#11667](https://github.com/can1357/oh-my-pi/pull/11667) by [@camjac251](https://github.com/camjac251)).

### Fixed

- Fixed Codex HTTP response-body transport failures forwarded through Anthropic-compatible proxies being treated as terminal errors; replay-safe turns now use the existing transient recovery without re-executing completed tools.
- GitHub Copilot Enterprise requests keep the Copilot CLI identity accepted by private Enterprise endpoints, and Business requests denied with HTTP 400 `model_not_supported` now retry once as the Copilot CLI (matching the existing 403 fallback), restoring models that 18.1.17 rejected as unsupported ([#11669](https://github.com/can1357/oh-my-pi/issues/11669)).
- Fixed provider stream truncations reported as a bare `unexpected EOF` (and other stream-parse diagnostics) classifying as terminal errors, so they now retry like every other transient transport failure ([#11745](https://github.com/can1357/oh-my-pi/issues/11745)).
- GitHub Copilot streams remember the working `Copilot-Integration-Id` per credential after a denied chat identity retries as the Copilot CLI, so later streams start at the working shape instead of replaying the denial ([#11669](https://github.com/can1357/oh-my-pi/issues/11669)).
- Fixed Anthropic OAuth requests omitting the tool-array cache breakpoint, so tool definitions are now cached across session rewrites and sibling subagents ([#11660](https://github.com/can1357/oh-my-pi/pull/11660) by [@camjac251](https://github.com/camjac251)).
- Fixed Amazon Bedrock OpenAI models rejecting image-bearing tool results by sending each image as a sibling user content block ([#11681](https://github.com/can1357/oh-my-pi/issues/11681)).

## [18.1.17] - 2026-09-10

### Fixed

- Fixed transient Python HTTP/2 stream resets and HTTP/1.1 chunked response interruptions being treated as terminal errors when forwarded by a proxy ([#11160](https://github.com/can1357/oh-my-pi/pull/11160) by [@cyriusweng](https://github.com/cyriusweng)).
- Ollama cache hits now populate cached-token usage: `prompt_eval_cached_count` from the `/api/chat` done chunk maps to `cacheRead`, with `input` reduced to the uncached portion, so status-line `cache_turn`/`cache_hit` segments and cache-prefix audits report real hit rates instead of false misses.
- Fixed requests that run across a price change being costed at the newer rate; peak/off-peak estimates now use the rate in effect when the request started.
- Fixed GitHub Copilot Business seats getting HTTP 403 on every model while the same token succeeds with a Chat client identity: chat and model-policy requests now identify as `copilot-chat`, denied requests retry once as the Copilot CLI (`copilot-developer-cli`), and `COPILOT_INTEGRATION_ID` pins the `Copilot-Integration-Id` header up front; model discovery keeps the CLI identity and the 403 message names the identity and the remedies ([#11372](https://github.com/can1357/oh-my-pi/issues/11372)).

## [18.1.16] - 2026-09-09

### Fixed

- Anthropic `credits_required` responses now rotate to another account instead of retrying the same one: the entitlement wall is a quota outcome, so a session no longer repeats the request against an account that cannot serve the model ([#11333](https://github.com/can1357/oh-my-pi/pull/11333) by [@AshishKumar4](https://github.com/AshishKumar4)).
- Codex SSE streams that end without a terminal completion event now retry when replay-safe and remain transient errors when partial output prevents replay ([#11349](https://github.com/can1357/oh-my-pi/issues/11349)).
- Anthropic subscription usage now falls back to the canonical `api.anthropic.com` OAuth usage endpoint when a custom provider `baseUrl` does not serve it, instead of leaving the report to rate-limit headers — those carry the model-scoped weekly window only on responses for that model family, so `/usage` could report a scoped window far below its real utilization.

## [18.1.15] - 2026-09-08

### Fixed

- GitHub Copilot sign-in keeps the GitHub-owned Copilot CLI OAuth app on Enterprise domains: private instances run their own OAuth registry and reject the github.com-registered OpenCode client, which is now used only for public github.com sign-ins ([#11285](https://github.com/can1357/oh-my-pi/pull/11285) by [@H4vC](https://github.com/H4vC))
- GitHub Copilot sign-in uses the minimal-grant OpenCode OAuth app again (`read:user` only): GitHub renders each app's existing per-user grant on the consent page, so Enterprise organizations that block the Copilot CLI app's broad historic grant can log in as on 18.1.4. API request identity still mimics the Copilot CLI, and tokens minted by either app keep working ([#11280](https://github.com/can1357/oh-my-pi/pull/11280) by [@H4vC](https://github.com/H4vC)).
- GitHub Copilot plan/model-policy 403s no longer count as credential failures for credential-lifetime decisions: the token is valid, so stored credentials are preserved instead of wiped ([#11280](https://github.com/can1357/oh-my-pi/pull/11280) by [@H4vC](https://github.com/H4vC)).
- Fixed custom `google-generative-ai` providers failing mid-turn model fallback when Gemini 3 tool calls are replayed without their original thought signature ([#11270](https://github.com/can1357/oh-my-pi/issues/11270)).
- Fixed Linux `zcode://` (Z.AI coding-plan) OAuth sign-in hanging at the paste prompt after a successful browser authorization: native scheme registration now runs `update-desktop-database`, so `xdg-desktop-portal-gtk` resolves the handler on the first attempt instead of reporting "No Apps available" and no longer routes the callback to a stale transaction directory ([#11279](https://github.com/can1357/oh-my-pi/issues/11279)).

## [18.1.14] - 2026-09-07

### Fixed

- Fixed reasoning-off requests (e.g. GitHub Copilot `gpt-6-astra`) surfacing `400 Unsupported value: 'none' … Supported values are: …` instead of retrying at the lowest allowed effort: the reasoning-effort fallback now recognizes `Supported values` phrasing ([#11128](https://github.com/can1357/oh-my-pi/pull/11128) by [@H4vC](https://github.com/H4vC)).
- Fixed Cursor GPT off-tier requests sending raw `-none` sibling ids (e.g. `gpt-5.6-sol-none-fast`), which the Run endpoint rejects; they now normalize to the base model id with no reasoning parameter, matching every other effort tier ([#11128](https://github.com/can1357/oh-my-pi/pull/11128) by [@H4vC](https://github.com/H4vC)).

## [18.1.12] - 2026-09-06

### Added

- Added Muse Code subscription sign-in, credential refresh, inference, and quota reporting in `/usage`, with durable rate-limit backoff so quota refresh recovers instead of repeatedly retrying.

### Fixed

- Fixed Codex compaction timeouts triggering prolonged retries instead of advancing to the next compaction method.

## [18.1.11] - 2026-09-05

### Fixed

- Fixed OpenCode Go usage polls (`GET /zen/go/v1/usage`) missing `x-opencode-session` and omp's `User-Agent`: background polls now attribute with the stable install id so the requests OpenCode flags as `Bun fetch` carry the required session header.
- GitHub Copilot sign-in now requests only basic profile access, restoring login for Enterprise organizations that reject repository, gist, and Codespaces permissions ([#10656](https://github.com/can1357/oh-my-pi/issues/10656)).

## [18.1.9] - 2026-09-04

### Added

- Added recoverable native custom-scheme OAuth callbacks for macOS, Linux desktops, and Windows, with a manual fallback for unavailable or remote sessions.

### Fixed

- Fixed Gemini tool continuations through custom Anthropic Messages proxies and OpenAI Responses relays, preserving tool-call and result associations across multi-turn requests.

## [18.1.8] - 2026-09-03

### Added

- Added GPT-6 Astra support for preserving prompt caching when changing the thinking level during a conversation across the OpenAI and OpenAI Codex providers.

### Changed

- Updated OpenAI Codex requests to improve routing by communicating the selected model and service tier across Responses, WebSocket, and remote-compaction requests.

## [18.1.7] - 2026-09-03

### Fixed

- Fixed DeepSeek-family Responses replay (e.g. opencode-go) rejecting a resumed thinking-mode turn with `400 The reasoning_text in the thinking mode must be passed back to the API` when compaction dropped the turn's reasoning; a non-empty placeholder is now synthesized instead of an empty `reasoning_text` ([#10690](https://github.com/can1357/oh-my-pi/issues/10690)).
- Fixed pi-native streams treating a connection that closed before its terminal event as a successful empty response; incomplete streams and namespaced gateway 5xx failures now remain retryable.

## [18.1.6] - 2026-09-03

### Breaking Changes

- Renamed `claudeCodeSessionId` to `sessionId` in `AnthropicClientOptionsArgs`.
- Renamed `openAISessionId` to `sessionId` in `OpenAIRequestSetupOptions`.

### Added

- Added Amazon Bedrock `requestMetadata` support for cost and usage attribution in AWS invocation logs.

### Changed

- Codex GPT-5.6 requests now use full Responses by default, enabling independent tool calls to run in parallel; provider-native compaction continues to use catalog-selected Responses Lite.
- Inference requests now identify as omp by default while preserving explicit provider and OAuth User-Agent fingerprints. Amazon Bedrock requests use an `omp/<version>` User-Agent by default and honor configured `User-Agent` overrides.

### Fixed

- Fixed Antigravity usage reporting to match the official client's five-hour and weekly quota buckets.
- Anthropic and OpenRouter credit-exhaustion errors now automatically switch to a sibling account instead of stopping the turn with a retry hint.
- Fixed OpenCode Go and Zen requests by including the required stable per-conversation session identification.
- Improved Anthropic prompt caching so explicit cache breakpoints preserve reusable tools and system prompts when the message tail changes.
- Anthropic and OpenRouter 402 credit-exhaustion errors ("would exceed your available credits", "Insufficient credits") now switch to a sibling account instead of stopping the turn with a retry hint.

## [18.1.5] - 2026-09-03

### Added

- Added `/login abliteration` with API key validation against `/v1/models`, supporting the `ABLITERATION_API_KEY` and `ABLIT_KEY` environment variables.

### Changed

- Modernized provider authentication and token refresh across the catalog, with shared support for API-key, authorization-code, and device-code sign-in flows and clearer sign-in progress messages for OpenRouter, Kimi, and xAI.

### Fixed

- GitHub Copilot now uses the official Copilot CLI identity and OAuth application for requests and new sign-ins, restoring access to client-gated models while preserving existing credentials.
- GitHub Copilot now reports `model_not_supported` responses immediately instead of repeatedly retrying unsupported models.
- Improved account recovery after Google rate limits are lifted earlier than the reported reset time.
- Fixed unmetered autocomplete models being reported as exhausted when quota is limited.
- Fixed Gemini 3 cross-model sessions in Cloud Code Assist when replaying tool calls without a thought signature.
- Fixed Cursor models behind an authentication gateway incorrectly retrying valid client-declared tool calls.
- Fixed reasoning from models that prefill `<think>` (including DeepSeek-R1 and hosted Qwen3-Thinking) being shown in the response instead of as a separate thinking block.

## [18.1.3] - 2026-09-02

### Fixed

- Fixed Gemini 3 sessions on Antigravity/Cloud Code Assist and Vertex AI getting permanently stuck on `400 INVALID_ARGUMENT` after a turn with parallel tool calls ([#9638](https://github.com/can1357/oh-my-pi/issues/9638)).
- Preserved Anthropic thinking now survives side requests, tool-description drift, turn-scoped reminders, and recoverable prefix mismatches without corrupting the conversation prefix.
- Fixed Anthropic-compatible endpoints backed by Amazon Bedrock permanently rejecting a session once an unsigned thinking block entered its history. The transport now recognizes Bedrock's `ValidationException … thinking.signature: Field required` as the same unsigned-thinking rejection it already heals for other signing proxies, so it demotes the unsigned block to text, retries once, and remembers the endpoint for the rest of the session instead of failing every turn and walking the model fallback chain.
- Fixed the DeepSeek DSML markup healer leaking orphan `</｜DSML｜parameter>`/`</｜DSML｜invoke>` close tags into visible text, which poisoned long-session history and reinforced the model's XML-protocol mimicry until tool calls stopped dispatching ([#10556](https://github.com/can1357/oh-my-pi/issues/10556)).
- Fixed repeated parallel tool-call batches bypassing the configured loop guard.
- Fixed Cursor tool-schema composition failures by projecting unsupported keywords only for confirmed Fable models; Grok and other Cursor models retain canonical schemas.
- Fixed API-key account rotation to honor provider-reported quota reset windows, including overlapping exhausted windows ([#10325](https://github.com/can1357/oh-my-pi/pull/10325) by [@usr-bin-roygbiv](https://github.com/usr-bin-roygbiv)).

## [18.1.2] - 2026-09-01

### Added

- Added thinking controls for Amazon Bedrock models.
- Added dynamic mid-conversation updates for Anthropic system prompts, tools, and reasoning effort.
- Added deferred tool loading and prompt caching for Anthropic models.
- Added configurable handling for invalid Anthropic thinking blocks through `anthropicPrefixMismatchBehavior`.

### Fixed

- Fixed compatibility issues with Anthropic thinking and prompt-cache breakpoints across deployments, preserving valid reasoning context while preventing invalid-signature errors.
- Fixed incorrect operating-system information reported in request headers on non-Linux systems.
- Fixed Google Antigravity quota handling so requests rotate to another account with available usage instead of unnecessarily switching models.
- Fixed Anthropic authentication for newer models by updating the Claude Code request fingerprint.

## [18.1.0] - 2026-09-01

### Added

- Added an optional `completeSimple` callback that observes every result, including results from internal thinking-loop retries.
- Added compatibility options for Anthropic-compatible proxies that reject `context_management` and OpenAI Responses proxies that provide incomplete reasoning-summary streams.
- Added ClinePass API-key authentication via the official `CLINE_API_KEY` environment variable, with account validation, actionable subscription and quota errors, support for eligible ClinePass model rosters, and rolling quota-window reporting in `omp usage`.
- Added Devin router-model support, including assignment of the concrete model before each request, routed-model metadata, credit usage reporting, and plan, quota-window, and account details through `omp usage`.

### Changed

- Provider behavior is now driven by each model's resolved compatibility, identity, thinking, and behavior policies rather than model-name matching, improving support for model-specific request formatting, vision, reasoning, routing, pricing, and quota handling.
- Devin integrations now use the current released CLI identity and support parallel tool calls when the model declares that capability.

### Fixed

- Fixed OpenAI remote-compaction replay for persisted sessions, allowing sessions with previously stored compaction items to resume successfully.
- Fixed Cursor Fable requests failing when advertised tools used JSON Schema composition keywords.
- Fixed Z.AI (GLM Coding Plan) browser sign-in by using the registered CLI callback address.
- Fixed OpenAI Codex/Responses tool results being lost when composite call identifiers could not be paired with the corresponding assistant call.
- Fixed native OpenAI Responses history replay becoming stuck on malformed or truncated function-call arguments; invalid history items are now discarded so the session can recover.

## [18.0.11] - 2026-08-29

### Fixed

- Fixed automatic session retries for Anthropic-compatible streams that end prematurely without a completion signal.
- Fixed Gemini 3.x tool-call continuations through OpenAI-compatible endpoints.
- Fixed credential fallback for HTTP 402 payment-required and deactivated-workspace responses, preventing them from being misclassified as quota exhaustion.
- Fixed Perplexity email sign-in for accounts protected by authenticator-based two-factor authentication.
- Fixed Qianfan API-key login validation for keys that cannot access the validation model.
- Fixed Z.AI browser sign-in to report an occupied callback port before opening the browser.

## [18.0.9] - 2026-08-28

### Fixed

- Improved OAuth sign-in flows, including a fallback message when the browser cannot automatically close the OAuth success tab.
- Fixed Cloudflare AI Gateway onboarding and routing so gateway account and endpoint configuration is preserved correctly while gateway credentials are not sent as upstream OpenAI authorization headers.
- Fixed Codex OAuth quota handling so chat and Spark usage remain independent, legacy shared quota limits continue to work, and incomplete usage reports are not incorrectly treated as unlimited.

## [18.0.8] - 2026-08-27

### Added

- Added Z.AI GLM Coding Plan usage tracking: credit-based `CREDIT_LIMIT` windows (5h + weekly) now surface in `omp usage` and the status line with the plan tier (`plan: lite/pro/max`).

### Fixed

- Fixed Amazon Bedrock requests to OpenAI-schema models (the `gpt-5.x` SKUs) failing with HTTP 400 `unknown_parameter: 'thinking'` when reasoning was enabled, by sending `reasoning.effort` instead of Anthropic's `thinking` budget block for models the catalog marks as effort-controlled.
- Fixed Cursor replay rejecting sessions with orphaned tool results while preserving their output as assistant context.

Older entries are archived in [packages/ai/CHANGELOG.md@40b3b53e305a](https://github.com/can1357/oh-my-pi/blob/40b3b53e305a102e6cd11916cbabb7744c56c124/packages/ai/CHANGELOG.md).
