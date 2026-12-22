# Model and Provider Configuration (`models.yml` / `models.yaml`)

This document describes how the coding-agent currently loads models, applies overrides, resolves credentials, and chooses models at runtime.

## What controls model behavior

Primary implementation files:

- `packages/coding-agent/src/config/model-registry.ts` — loads built-in + custom models, provider overrides, runtime discovery, auth integration
- `packages/coding-agent/src/config/model-resolver.ts` — parses model patterns and selects initial/smol/slow models
- `packages/coding-agent/src/config/model-settings.ts` — model selection settings (`modelRoles`, `enabledModels`, `disabledProviders`, `modelProviderOrder`, `cycleOrder`)
- `packages/coding-agent/src/session/settings.ts` — provider transport preferences (`providers.*`)
- `packages/coding-agent/src/config/models-config.ts` and `models-config-schema-bundle.ts` — custom provider/model validation
- `packages/coding-agent/src/session/auth-storage.ts` — re-exports `AuthStorage` from `@oh-my-pi/pi-ai`; credential precedence is implemented in `packages/ai/src/auth/cascade.ts`
- `packages/catalog/src/compat/resolve.ts` and `compat/rules/` — compatibility and model policy resolution
- `packages/catalog/src/models.ts` and `packages/catalog/src/types.ts` — built-in providers/models and public model types

## Config file location and legacy behavior

Default-profile config paths, in precedence order:

- `~/.omp/agent/models.yml`
- `~/.omp/agent/models.yaml`

These are relative to the active agent directory returned by `getAgentDir()`. Named profiles use
`~/.omp/profiles/<name>/agent/`; `PI_CONFIG_DIR` changes the config-root directory name, and
`PI_CODING_AGENT_DIR` can override the default-profile agent directory. A programmatic
`ModelRegistry` path overrides the directory-derived location.

Legacy behavior still present:

- If both YAML files are missing and `models.json` exists at the same location, it is migrated to `models.yml`.
- Explicit `.json` / `.jsonc` config paths are still supported when passed programmatically to `ModelRegistry`.

## `models.yml` / `models.yaml` shape

```yaml
providers:
   <provider-id>:
      # provider-level config
```

`provider-id` is the canonical provider key used across selection and auth lookup.

`providers` configures model behavior. `fallbackImageCountBudget` sets the image limit for unbudgeted hosts and `providerIcons` sets picker marks (both below). Unknown root keys are not rejected by the current schema.

### Image budget for unbudgeted hosts (`fallbackImageCountBudget`)

```yaml
fallbackImageCountBudget: 50 # or: off
```

How many images one request may carry when no catalog rule names the host and the model entry sets no `imageCountBudget`, which covers newly discovered models too. Default 5. Above the limit, OMP drops the oldest images. `off` sends every image and leaves the endpoint to reject an oversized request; byte limits still apply. An `imageCountBudget` on a model entry, or a catalog rule for the host, takes precedence.

An entry that fails validation is skipped alone and the rest of the file loads: one declared model, one model override, a provider's declared models when the provider gives them no `baseUrl` or key, or the provider itself when its own fields are invalid. A provider whose own `baseUrl`, key and headers are valid keeps them; a skipped model no longer scopes the provider `baseUrl`, so the entries that remain decide its scope (below). The error names each skipped entry (`omp models` prints it under `Warning: models.yml validation failed`). A file that fails to parse or fails the schema still loads nothing.

### Provider icons (`providerIcons`)

```yaml
providerIcons:
   my-provider: provider-icons/my-provider-1a2b3c4d.png
   other-gateway: provider:openai
```

Each entry sets a provider's mark in Tern's pickers (and, with `composer.providerIcon`, its composer model chip): an icon name (`cpu`), another provider's logo (`provider:openai`), or a picture file (`.png`, `.jpg`, `.gif`, `.webp`, `.bmp`, `.ico`, …; relative to `models.yml`'s directory, `~` expands), scaled to a 64×64 square. The `/model` hub's `Set icon` (F7) writes it. The map lives outside `providers` so builds that predate it, which reject a provider entry holding nothing they know, still load the file.

## Provider-level fields

```yaml
providers:
   my-provider:
      baseUrl: https://api.example.com/v1
      apiKey: MY_PROVIDER_API_KEY
      api: openai-completions
      headers:
         X-Team: platform
      authHeader: true
      auth: apiKey
      disableStrictTools: false # set true for Anthropic-compatible endpoints that reject the strict field
      discovery:
         type: ollama
         timeoutMs: 10000 # optional per-provider HTTP probe timeout in milliseconds
      modelOverrides:
         some-model-id:
            name: Renamed model
         "gpt-6*": # wildcard key, see below
            maxTokens: 32000
      models:
         - id: some-model-id
           name: Some Model
           api: openai-completions
           reasoning: false
           input: [text]
           imageInputDecoder: stb # local STB decoder; OMP converts WebP before dispatch
           cost:
              input: 0
              output: 0
              cacheRead: 0
              cacheWrite: 0
           contextWindow: 128000
           maxContextWindow: 256000 # optional extended-context window
           maxTokens: 16384
           headers:
              X-Model: value
           compat:
              supportsStore: true
              supportsDeveloperRole: true
              supportsReasoningEffort: true
              maxTokensField: max_completion_tokens
              openRouterRouting:
                 only: [anthropic]
              vercelGatewayRouting:
                 order: [anthropic, openai]
              extraBody:
                 gateway: m1-01
                 controller: mlx
```

A `modelOverrides` key may contain `*`, which matches any run of characters (including `/`): `gpt-6*` or `*/gpt-6*`. Every matching key applies: wildcard keys layer in file order, then the model's exact key on top. `compat`, `headers`, `cost`, `promptCache`, and `remoteCompaction` merge field by field; every other field, including `thinking`, replaces as a whole.

`maxContextWindow` is available on both `models` entries and `modelOverrides`.

Set `contextWindow` to the normal prompt window and `maxContextWindow` to the
larger prompt window accepted by the provider. `/extended-context on` selects
the larger window; `off` restores the normal one. An override specifying only
`contextWindow` remains fixed in both modes, as before. This changes OMP's
local context budget, not the provider's server-side limit; verify the endpoint
accepts requests of the configured size.
Configured maxima do not replace provider-advertised capacity. Models governed
by a catalog override ceiling (such as Codex Astra) still clamp to that ceiling.
Per-model overrides, including retired variant aliases, are resolved before
selecting the extended window.

Custom `models` entries can set their own `baseUrl`; otherwise they inherit the provider URL.
For built-in models, a provider `baseUrl` override is scoped to the effective APIs of custom models
that inherit it, or to the provider's `api` for an override-only configuration. Without either
scope it applies provider-wide. `transport: pi-native` always applies the gateway URL provider-wide.
An unscoped OpenRouter `baseUrl` names the `/api/v1` chat root, so OpenRouter Decisions (judge)
models use its `/api/alpha` sibling on the same host, e.g. a `.../api/v1` relay serves judges at
`.../api/alpha/decisions`.

`omitMaxOutputTokens` omits the model-derived output cap.

Speech (`openai-speech`/`xai-tts`/`xiaomi-tts`) models take `voice`, sent when the `tts` tool or the vocalizer names none (some OpenAI-compatible gateways, such as Bifrost, answer a voiceless speech request with 400 `voice is required`), and `speechFormats`, the only containers the endpoint returns (`mp3`, `wav`, `pcm`, `opus`, `aac`, `flac`; absent means any). A WAV-only model asked for MP3 is asked for WAV instead and the `tts` tool writes the sibling `.wav`:

```yaml
providers:
  my-gateway:
    baseUrl: https://gateway.example.com/v1
    api: openai-completions
    apiKey: GATEWAY_API_KEY
    models:
      - id: gemini/gemini-2.5-flash-preview-tts
        api: openai-speech
        voice: kore
        speechFormats: [wav]
```

`compat.base64SkipThoughtSignature` (Google APIs, default `false`): sends the unsigned-tool-call bypass sentinel base64-encoded. Set it on a `google-generative-ai` model behind a gateway that decodes `thoughtSignature` as base64 and answers the raw `skip_thought_signature_validator` literal with a 400, for example when Gemini replays another model's tool-call history:

```yaml
providers:
   my-gemini-gateway:
      baseUrl: https://gateway.example.com/gemini/v1beta
      api: google-generative-ai
      models:
         - id: gemini-3.8-flash
           compat:
              base64SkipThoughtSignature: true
```

Text becomes a tool call only while `tools.textToolCalls` is on (the default); with it off, a call written as text is shown as a failed tool call. This recovery is not sound: see the warning below.

`compat.streamMarkupHealingPattern` (OpenAI-compatible APIs, default `thinking`): which markup omp recovers from a model's plain text. `thinking` recovers leaked reasoning only. `dsml` (DeepSeek), `kimi` (Kimi K2) and `qwen` (Qwen) also turn tool calls the model writes as text into real tool calls, and let an edit written as text be applied. DeepSeek and Kimi K2 models get theirs on any provider, and Qwen on Ollama's API; set one yourself only for a model omp does not recognize on a server that has no working tool-call parser, or set `thinking` to turn a model's off. Warning: once text can become a tool call, markup the model merely repeats from a file or web page is all that stands between that file and your shell; omp sends that model tool-call and edit syntax from files, pages and messages in a spelling that cannot run (a zero-width space in each opener, taken back out of the arguments of the calls it makes), so a copy that keeps that spelling does nothing; a model that retypes the syntax without it, or reads it from an image, still gets its call run.

```yaml
providers:
   my-inference-box:
      baseUrl: https://inference.example.com/v1
      api: openai-completions
      models:
         - id: deepseek-ai/DeepSeek-V4.1-Flash
           compat:
              streamMarkupHealingPattern: dsml
```

### Endpoint type (`type`)

`type` names the serving engine or gateway behind a provider (table below). The provider's models then follow that engine's catalog rules (`packages/catalog/src/compat/rules/providers/<type>.kdl`: thinking dialect, effort ladder, tool and message quirks) under the configured provider name, URL, and credentials. A custom-named provider that neither declares nor implies a type is fingerprinted (see [Detected endpoint type](#detected-endpoint-type)); one that stays unrecognized learns its reasoning models' thinking controls by probing (see [Probed thinking controls](#probed-thinking-controls)) and otherwise gets generic OpenAI-compatible defaults, which do not know how its engine turns thinking off.

- `api` defaults to `openai-completions` when `type` is set.
- `discovery.type` values that name an engine or gateway (`llama.cpp`, `lm-studio`, `ollama`, `litellm`, `openrouter`) imply the same `type`. An explicit `type` naming a different one is rejected; `openai-models-list` and `proxy` discovery accept any `type`.
- Without either, the provider's name implies a type when it is a type or alias, starts with one (`X-…`), or ends with one (`…-X`): `vllm-fast`, `acme-sglang`, and `aphrodite-prod` take `vllm`, `sglang`, and `vllm`. A name carrying two different types takes neither, and built-in catalog providers such as `ollama-cloud` keep their own rules. Only an explicit `type` defaults `api`.
- A `type` value that is not in the table maps to the closest one, with a warning: an alias (`aphrodite`, `sonar`, `nim` → `vllm`; `llamafile`, `llama-server` → `llama.cpp`; `trtllm`, `trtllm-serve` → `tensorrt-llm`; `exllama`, `exllamav2`, `exllamav3` → `tabbyapi`), the same spelling up to case and punctuation (`vLLM`, `llama_cpp`), a name carrying a type (`vllm-nightly`), an abbreviation of exactly one type (`mlx`, `kobold`), or a typo within two edits of exactly one (`sgalng`). A value with nothing close is ignored with a warning. `compat.reasoningDisableMode` values map the same way (`none` → `none-effort`).
- Without a type from any of these, a detected type applies ([Detected endpoint type](#detected-endpoint-type)). Precedence: `type` > `discovery.type` > name > detected.
- Without any type, thinking controls are probed, then generic defaults apply. Full order: `type` > `discovery.type` > name > detected engine > probed thinking controls > generic OpenAI-compatible defaults.
- The type applies to every model of the provider: `models` entries, `modelOverrides` targets, and discovered models.

| `type`         | Engine or gateway        | Thinking on the wire (off / on)                                                                                              |
| -------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `vllm`         | vLLM                     | `chat_template_kwargs` `thinking`/`enable_thinking` false / true + `reasoning_effort`; gpt-oss: top-level `reasoning_effort` |
| `sglang`       | SGLang                   | same as `vllm`                                                                                                               |
| `dynamo`       | NVIDIA Dynamo            | `chat_template_kwargs`, as `vllm`                                                                                            |
| `lmdeploy`     | LMDeploy `api_server`    | `chat_template_kwargs`, as `vllm`                                                                                            |
| `mlx-lm`       | `mlx_lm.server`          | `chat_template_kwargs`, as `vllm`; `tool_choice` is never sent (the server ignores it)                                       |
| `tabbyapi`     | TabbyAPI                 | `chat_template_kwargs`, as `vllm`                                                                                            |
| `localai`      | LocalAI                  | `chat_template_kwargs`, as `vllm`                                                                                            |
| `tensorrt-llm` | NVIDIA `trtllm-serve`    | top-level `reasoning_effort: none` / the effort                                                                              |
| `mistral.rs`   | `mistralrs serve`        | top-level `reasoning_effort: none` / the effort (`minimal` → `low`, `max` → `xhigh`); no streamed usage                      |
| `koboldcpp`    | KoboldCpp                | top-level `reasoning_effort: none` / the effort as a thinking budget (`xhigh`, `max` → `high`)                               |
| `xinference`   | Xinference               | top-level `enable_thinking` false / true; no effort is sent                                                                  |
| `llama.cpp`    | llama-server             | no effort field; Qwen templates: top-level `enable_thinking` false / true                                                    |
| `lm-studio`    | LM Studio                | top-level `reasoning_effort`: the lowest effort / the effort                                                                 |
| `ollama`       | Ollama                   | top-level `reasoning_effort: none` / the effort                                                                              |
| `litellm`      | LiteLLM proxy (gateway)  | top-level `reasoning_effort`: the lowest effort / the effort                                                                 |
| `openrouter`   | OpenRouter API (gateway) | `reasoning: { effort }`                                                                                                      |

Engines without their own type are aliases of the closest one: llamafile → `llama.cpp`; Aphrodite Engine and Sonar → `vllm`; NVIDIA NIM runs vLLM or SGLang depending on the container, and its `nim` alias picks `vllm` — name `sglang` for SGLang images. Hugging Face TGI and MLC-LLM expose no thinking controls and need no `type`: an untyped `api: openai-completions` provider works.

A DeepSeek deployment served by SGLang behind a hosted URL:

```yaml
providers:
   hosted-deepseek:
      type: sglang
      baseUrl: https://llm.example.com/deepseek-sglang/v1
      apiKey: DEEPSEEK_API_KEY
      models:
         - id: deepseek-ai/DeepSeek-V4.1-Flash
           name: DeepSeek V4.1 Flash (SGLang)
```

With `type: sglang`, thinking rides the chat template (`thinkingFormat: chat-template`): `--thinking off` sends `chat_template_kwargs: { thinking: false, enable_thinking: false }` rather than `reasoning_effort: low`.

Gateways work the same way. A relay that serves OpenRouter's API under its own URL uses OpenRouter's request rules (such as `reasoning: { effort }`) for the models it lists:

```yaml
providers:
   my-relay:
      type: openrouter
      baseUrl: https://relay.example.com/api/v1
      apiKey: RELAY_API_KEY
      models:
         - id: anthropic/claude-sonnet-4.5
```

#### Detected endpoint type

A provider without a declared or implied type is fingerprinted when the model catalog refreshes online (any refresh other than an offline one, such as the one at startup) if it is a custom (not built-in catalog) provider, its provider-level `api` is `openai-completions` (models.yml or `registerProvider`), and its `baseUrl` is `http(s)`. Detection sends only `GET` requests, never a completion, with the provider's own headers and API key (as discovery does), each with a 3 s timeout:

1. `{baseUrl}/models`. A listing that identifies the server (for example `owned_by: "vllm"`, a `Server: llama.cpp` header, or `x-litellm-*` headers) settles it in one request.
2. Otherwise, concurrently, the engine routes under the server root (`baseUrl` without a trailing `/v1`): `/`, `/.well-known/serviceinfo`, `/live`, `/v1/cluster/auth`, `/v1/system/info`, `/version` (7 requests in all).

The fingerprints are the `detect` rules in each engine's `providers/<type>.kdl`. A response that names the server itself (a header or an engine-only route such as Ollama's `Ollama is running`) outranks a model-card owner, which outranks a model-card shape. When two engines match equally, or none matches, the provider stays untyped.

The result is cached in `models.db` per provider and `baseUrl`: a detected type for 7 days, no match for 1 day. A host that cannot be reached is not cached and is probed again on the next online refresh. Offline startup only reads the cache. To skip detection or override a wrong result, set `type`; changing `baseUrl` probes again.

#### Probed thinking controls

A reasoning model whose thinking request format nothing establishes learns it from the server. That is a model of a custom `api: openai-completions` provider with no type (declared, implied or detected), not a built-in catalog provider, at a `baseUrl` that is not a known host (local and LAN servers included), and without `compat.thinkingFormat` or `compat.reasoningDisableMode`. The catalog may still know the model's levels (DeepSeek V4.1 Flash: `low`, `high`, `max`), but not which request fields the engine behind the URL honors.

Probes are small real completions of a fixed arithmetic question, sent apart from your conversation, tools and session:

- **Off.** The first request with thinking off sends one probe per off encoding, all at once, each capped at 128 output tokens: the generic default (`reasoning_effort` at the lowest level), `reasoning_effort: "none"`, `chat_template_kwargs: { thinking: false, enable_thinking: false }`, top-level `enable_thinking: false`, and `reasoning: { enabled: false }`. That is 5 requests. The first in this order that the server accepts and answers without reasoning becomes the off request. If none stops reasoning, the generic off request stays.
- **On.** The first request with a thinking level tries the format the catalog resolved first, with one probe per level of the model plus one plain request (4 for DeepSeek V4.1 Flash). The other formats are tried only if that one is rejected.

Each direction is probed once per provider, API, endpoint and wire model ID, and saved in `models.db` without overwriting the other direction. A found switch is kept for 30 days. A result with no working switch is kept for 1 day. A result where a preferred probe failed or timed out is kept for 30 minutes. Internal requests that force thinking off (scratchpad turns, compaction summaries) never probe; they use only what earlier requests learned. A learned off switch also sets the request format used with thinking on, as a configured `compat.reasoningDisableMode` does. For example, `chat-template-thinking-false` sends the level as `chat_template_kwargs.reasoning_effort`.

To skip probing, set `type`, or set `compat.thinkingFormat` or `compat.reasoningDisableMode` on the provider or model. Discovery does not copy whether another provider's bundled row for the same model takes `reasoning_effort`, so the provider's own type, settings and defaults decide it when probing is skipped.

### Standard Responses WebSockets

Standard Responses uses HTTP/SSE by default, including at the official OpenAI
endpoint. To opt in from OMP, set this in `config.yml`:

```yaml
providers:
  openaiResponsesWebsockets: true
```

The catalog's `supports-websockets` KDL rule marks capability, not enablement.
It covers OpenAI `openai-responses`, including custom providers that inherit that
provider type. Copilot, OpenRouter and other unmarked provider/API combinations
remain on HTTP/SSE. The independent `providers.openaiWebsockets: auto|off|on` setting
and `PI_CODEX_WEBSOCKET` continue to govern Codex only.

Model and request `preferWebsockets` can only narrow OMP's setting: **either explicit
`false` disables WS**, even if the other is `true`. Turning the setting off cannot
be overridden. Standalone pi-ai SDK callers have no OMP settings dependency: they
must explicitly opt in with a request or model `true`; either `false` still vetoes it.

For a gateway with uneven support, keep the existing provider entry in `models.yml`
and disable WS for the affected model:

```yaml
providers:
  openai:
    api: openai-responses
    baseUrl: https://gateway.example.com/v1
    modelOverrides:
      gpt-5:
        preferWebsockets: false
```

Custom `models` entries accept the same boolean. WS uses the existing `/responses`
endpoint and authentication; the gateway must implement `response.create`.
SDK `fetch` overrides affect HTTP/SSE, not sockets. Explicit WS opt-in bypasses that
HTTP override for the socket; an HTTP fallback still uses it.

Payload construction and `onPayload` precede connecting, including for cancelled
requests. A pre-send handshake network failure, connect timeout, or upgrade
404/405/426/501 rebuilds the full HTTP candidate with its normal storage/chaining
rules and calls `onPayload` again. The hook may replace each candidate; it does not
see the final socket-local delta. Other upgrade statuses retain normal error
classification. Diagnostics preserve status and available headers, not a buffered
rejected-upgrade body.

When handshake headers are available, `onResponse` reports the physical WS
handshake once, marked with `metadata.transport="websocket"` and
`metadata.phase="handshake"`. Reusing the socket does not emit another handshake.
These are not per-generation headers; no generation request ID is invented.
`omp bench --json` includes the transport when response metadata makes it
observable. Standard WS cache benchmarks still measure generation usage, but
cannot claim per-generation request IDs or HTTP response-cache headers.

A healthy retained socket can send incremental `previous_response_id` turns,
including with `store: false`. Changed history/options, credentials, concurrent
temporary sockets, or a replacement after the **30-second idle limit** require
full input without an old socket's anchor. Continuation follows the same opt-outs
as HTTP chaining: `statefulResponses: false`, `PI_OPENAI_STATEFUL=0`, or a model's
`compat.statefulResponses: false` sends full history on every WS turn, so set the
compat flag for gateways that ignore `previous_response_id`. Three consecutive
stale-anchor rejections stop sending anchors for the logical session. Official HTTP
can already use stored stateful chaining independently of that socket lifetime; WS
is not guaranteed to save traffic or latency there.

Injected `previous_response_id` and `background: true` are rejected. A definite
first-frame stale-anchor rejection permits one full-history resend on the same
healthy socket before generation evidence. WS does not inherit HTTP transient,
resume, or empty-completion retries; a successful empty WS response submits once.

After an uncertain send, a transport failure or stream timeout fails the call
without hidden HTTP replay. Partial output remains available; existing Agent
recovery may start an SSE continuation under its own rules, retaining completed
tool results and never executing incomplete arguments. Caller abort and protocol/
queue errors do not mark transport incompatibility.

An upgrade rejection (404/405/426/501) or a post-send transport failure makes the
SSE downgrade sticky for the logical session, endpoint and model until
`releaseSession`/provider-state `close` or a new scope. A pre-send network failure or
connect timeout falls back for that request only; a second consecutive one becomes
sticky, and a completed WS exchange resets the count. Embedders retaining provider
state must release finished sessions. Calls without a logical session ID do not
share sticky state; without `providerSessionState`, it lasts only for that call.
Normal idle retirement is not a downgrade. Codex's protocol and recovery remain
independent.

### Delta tunnel

The delta tunnel is a WebSocket transport for the omp pass (the `stencil`
provider). Stencil Cloud serves it at `GET /v1/tunnel` (subprotocol
`omp-tunnel.v1`) next to its HTTP routes. It carries the same request bodies omp
POSTs to `/v1/messages`, `/v1/responses` and `/v1/chat/completions`, but each
request after a session's first uploads only the bytes that changed since the
previous one; Cloud rebuilds the full body and answers with the route's usual
response. A 60-turn session whose requests grow to 700 KB uploads under 1% of what
the same session sends over HTTP.

It is on by default. A server that refuses the upgrade gets the request over HTTP
instead (see below), so a Cloud without the tunnel keeps working. Turn it off with
the `providers.deltaTunnel` setting (formerly `providers.stencilDeltaTunnel`; an
existing value carries over):

```yaml
providers:
   deltaTunnel: false
```

With the setting off, omp opens no tunnel socket and every request is plain HTTP.
With it on, session turns of a provider whose catalog rule sets
`supports-delta-tunnel` use the tunnel, and so do `transport: pi-native`
providers (see below); the bundled `stencil` rule is the only one that sets it.
Other providers are unaffected.

Behavior:

- The socket goes to the Stencil Cloud origin the model's requests go to
  (`STENCIL_CLOUD_URL`, default `https://cloud.stencil.so`) and authenticates with
  the same bearer: the `/login stencil` access token or `STENCIL_API_KEY`. A
  refreshed token opens a new socket.
- One socket per session id, one request at a time. A request made while the
  session's previous response is still ending waits for it, for up to 3 seconds. A
  request without a session id, one whose session is still streaming after that
  wait, and a body over the server's limit go over HTTP as before.
- Credentials, and a pi-native client's `x-omp-*` usage attribution, travel on
  the upgrade only. Of the request headers, `content-type`,
  `accept`, `anthropic-version`, `anthropic-beta`, `x-session-id` and
  `idempotency-key` are sent with each turn; others are dropped.
- If the upgrade fails, the request goes over HTTP; a refused upgrade keeps that
  origin on HTTP for 5 minutes, and two failed connections keep the session there.
- Both ends hold the previous request body and the end of its response in memory
  while the socket is open, and nowhere else. The server closes a socket after
  5 minutes without a request and after 60 minutes in total; the next request
  reconnects and uploads the full body once.
- A socket that fails after a request was sent surfaces as a network error, and the
  provider's normal retry policy applies.
- Requires Bun 1.4.5 or newer (zstd dictionaries); older runtimes stay on HTTP.

`omp auth-gateway` serves the same tunnel at `GET /v1/tunnel` for its own routes,
including `/v1/pi/stream`. A `transport: pi-native` provider's session turns use
it: the socket goes to `<baseUrl>/v1/tunnel` with the gateway bearer, and a
gateway without the route keeps getting HTTP. A gateway behind a proxy that mounts
it under a path prefix works as long as the proxy forwards WebSocket upgrades.

### Bedrock request options

Provider-level `guardrailIdentifier`, `guardrailVersion`, and `guardrailTrace` attach a guardrail to
Converse requests. The version defaults to `"DRAFT"` when an identifier is set; trace accepts
`enabled`, `disabled`, or `enabled_full`. `requestMetadata` supplies invocation-log tags. Invalid
entries and entries beyond Bedrock's 16-entry limit are dropped before dispatch; per-request tags
override matching model tags. These fields do not configure the Anthropic Messages route.

### Compaction options

- `compactionModel` (per model, including `modelOverrides`) — preferred compaction model, tried before the active model, chat-role candidates, and a largest-context fallback. It does not switch the active conversation model.
- `remoteCompaction` (provider level or per model) — opts eligible models into provider-native compaction. Supported keys: `enabled`, `api`, `endpoint`, `model`, `v2StreamingEnabled`, `v2Endpoint`, `streamingEndpoint`. Provider-level settings are the baseline; per-model keys override them.

### Allowed provider/model `api` values

- `openai-completions`
- `openai-responses`
- `openai-codex-responses`
- `azure-openai-responses`
- `anthropic-messages`
- `bedrock-converse-stream`
- `google-generative-ai`
- `google-vertex`
- `typesafe`
- `openrouter-decisions`
- `openai-decisions`
- `google-decisions`
- `workers-ai-systemone`
- `liquid-systemone`
- `nace-systemone`
- `subq-systemone`

`typesafe`, `openrouter-decisions`, `openai-decisions`, `google-decisions`, `workers-ai-systemone`, `liquid-systemone`, `nace-systemone`, and `subq-systemone` are judgment APIs, not chat transports: a model declared with one answers judgment requests and is selected by the `judge` model role. `typesafe` posts TypeSafe's System One body to `{baseUrl}/v1/systemone` (any System One server: TypeSafe, OpenJEV, Kev, self-hosted Clef); `openrouter-decisions` posts the same body to `{baseUrl}/decisions`; `openai-decisions` translates questions and answers to OpenAI's Decisions API at `{baseUrl}/decisions` (the bundled `openai/gpt-6-luna-decisions` row sends the wire model `gpt-6-luna`); `google-decisions` translates them to Google's Gemini Decisions API at `{baseUrl}/decisions` with the key in `x-goog-api-key` (the bundled `google/gemini-decision-1` row); `workers-ai-systemone` posts the System One body to Cloudflare Workers AI at `{baseUrl}/{model id}`, where `<account>` in the base URL is filled from the stored credential's account id or `CLOUDFLARE_ACCOUNT_ID`; a base URL without the placeholder (a proxy) needs no account id, and its response may be Cloudflare's `{ result }` envelope or the bare System One body. `liquid-systemone` posts to `{baseUrl}/decisions/v1/systemone`, `nace-systemone` to `{baseUrl}/v1/systemone`, and both carry image data URLs in a top-level `images` array. `subq-systemone` posts to `{baseUrl}/v1/systemone` and carries images as `{ mediaType, base64 }` objects. The key is sent as `Authorization: Bearer`; `headers` carry gateway routing or authentication (`cf-aig-gateway-id`, `cf-aig-authorization`) or custom headers for that traffic.
Judgment requests can share image attachments with vision-chat requests. Native OpenAI Decisions, Gemini Decisions, TypeSafe Jev, OpenRouter Jev, Workers AI, Liquid AI, Nace Drex, and SubQ Snap judges, plus prompted vision-chat models, support images; text-only candidates are skipped for image requests. `Judge.supportsImages` identifies compatible candidates, and a judge chain with no image-capable model fails explicitly rather than dropping images. Prompted judgments normalize images for the selected candidate, including upscaling undersized rasters and converting WebP for models with STB-backed decoders; native judges continue to receive the original image bytes. When constructing a `NativeJudge` directly for System One, set `supportsImages: true`; `createNativeJudge` derives this flag from the catalog.

Catalog-backed native judges apply the selected model's image bounds. Direct `NativeJudge` constructors can supply `imageInput` bounds explicitly; opting into images does not inherit Jev's size limits for unrelated System One models.

Image generation (`openai-images`) merges `compat.extraBody` into its generation and JSON edit bodies, so provider-specific parameters such as SenseNova's `watermark: false` can be configured per model; multipart edit uploads receive scalar entries as form fields.

`openrouter-decisions` judges honor the model's `compat.openRouterRouting` and `compat.extraBody` as OpenRouter chat models do, under any base URL: routing (including an `@provider` selector pin) becomes the request's `provider` field, then `extraBody` is merged over the body. `openRouterRouting` accepts only `only` and `order`; for other [provider preferences](https://openrouter.ai/docs/provider-routing) such as `allow_fallbacks` or `data_collection`, set the whole `provider` object in `extraBody`, which replaces the routing block. Other judgment APIs ignore both keys.

```yaml
providers:
   openrouter:
      modelOverrides:
         typesafe/jev-1.14:
            compat:
               extraBody:
                  provider: { only: [typesafe], allow_fallbacks: false, data_collection: deny }
```

OpenAI Decisions forwards embedded `ImageContent.detail`, and different explicit fidelity settings retain separate native image-judgment cache entries. TypeSafe Jev has no image-detail equivalent: detail is ignored on the wire and in cache identity, so requests that differ only by detail can reuse an answer. Omitted detail and explicit `auto` share the default setting.

Image inputs are validated before any candidate runs; malformed images fail as caller errors rather than exhausting the chain. Providers may enforce additional limits. Workers AI Clef accepts at most 4 PNG, JPEG, or WebP images of up to 4 MiB and 16 MP each, 8 MiB in total. Valid padded and unpadded base64, and MIME case variants, share one cache identity.

After image filtering, the same native-only tail policy used for text judgments applies: a failed native judge may fall through to another compatible native, never to a prompted chat model. Filtering removes natives without image support and natives whose image-count cap the request exceeds, so when no compatible native remains, eligible prompted candidates and a vision-capable session-model fallback can still answer. Size bounds never filter a native: each image is fitted into them first (see below).

#### Jev images (experimental)

Native image judgments for Jev are experimental. Direct TypeSafe Jev supports `jev-latest`, `jev-preview`, `jev-1.13.0`, `jev-1.14.0`, and `jev-1.16.0`. OpenRouter supports `typesafe/jev-1.13`, `typesafe/jev-1.14`, `typesafe/jev-1.16`, and `~typesafe/jev-latest`.

The default `judge` chain starts with `stencil/jev-1.16.0`, then `typesafe/jev-1.14.0`, and reaches `openrouter/typesafe/jev-1.16` later as a fallback. To judge with Jev 1.16 directly on TypeSafe, set `modelRoles.judge` to `typesafe/jev-1.16.0`; it supports native image input and keeps the 32-question limit per request. TypeSafe's stable `jev-latest` alias has served `jev-1.14.0` since 2026-10-22.

Images join `state` without replacing it: an object root keeps its fields and gains them under a collision-safe `__omp_judgment_images` key (with a numeric suffix if the key is taken), an array root gains them at the end, and a string root becomes `[original, ...images]`. Direct TypeSafe requests add each image as a referenced `assets` entry and put its reference in `state`, setting `TypeSafe-Danger-Zone-Images: true` only when images are attached; caller-supplied assets (auth gateway) must each be referenced in `state`, `instructions`, or `criteria`, and each split request carries only the assets it references. OpenRouter encodes each image as an `image_url` data URL part and uses neither the TypeSafe header nor a top-level `images` field.

Text-only requests retain their original request shape and bytes. Image support is limited to the listed TypeSafe Jev and OpenRouter Jev models; it does not imply support for other System One-compatible servers or OpenRouter Decisions models.

Both paths accept PNG and JPEG of 280–1568 pixels per side and 78,400–2,458,624 pixels in total, and reject anything else rather than resizing it. The judge chain therefore fits every image into a native judge's bounds before sending: an image already inside them keeps its original bytes; any other is scaled down past a maximum, or up toward a minimum as far as the maximums allow, without distortion, then padded with its top-left pixel when an extreme aspect ratio still leaves a side short (a 401×41 toolbar crop becomes 1568×160 centered on 1568×280), and re-encoded as PNG, or JPEG when the PNG exceeds the byte cap. TypeSafe Jev has no image-detail equivalent, so `ImageContent.detail` is ignored on direct TypeSafe requests.

[Box questions](https://docs.typesafe.ai/primitives/box) (`{ type: "box", instructions, image }`) need Jev 1.14 or later and go only to TypeSafe and OpenRouter Decisions judges; the chain skips every other candidate for a request that has one, with no prompted or session-model fallback. `image` indexes the request's `images` and never reaches the wire, so `instructions` must still name the image to search among several. Jev answers with edges as fractions of the image it was sent; when fitting padded that image, the chain maps the edges back onto the image you passed and clamps any edge that lands in the padding.

See TypeSafe's [image documentation](https://docs.typesafe.ai/images) and OpenRouter's [multimodal Decisions guide](https://openrouter.ai/docs/guides/community/multimodal-decisions) for their image constraints.

OpenRouter's guide lists a 256 px minimum side, but a [report of a live Jev 1.14 request](https://github.com/can1357/oh-my-pi/pull/15887#issuecomment-6218295982) says a 270×300 PNG received HTTP 400; the 280 px minimum side is intentional and remains in effect.

For example, configure TypeSafe Jev as the judge and attach an image in JavaScript or Python:

```yaml
modelRoles:
   judge: typesafe/jev-1.14.0
```

```js
await judge(state, question, { images: ["./chart.png"] });
```

```python
await judge(state, question, images=["./chart.png"])
```

A model or `modelOverrides` entry may also use a runner API, which serves one model `kind`; `RUNNER_API_KINDS` in `packages/catalog/src/types.ts` lists them (for example `openai-images` serves `image`, `openai-embeddings` serves `embedding`, `openai-speech` serves `tts`). `web-search` is built in and cannot be named here, so neither can `kind: search`. `kind` defaults to the api's kind (`chat` for chat transports), and an explicit `kind` must be one its api serves. Chat transports serve `chat` and `tiny` (small models for the `tiny`, `memory`, and `judge` roles); those that `generate_image` runs (`openai-responses`, `openai-codex-responses`, `google-generative-ai`) also serve `image`: on `openai-responses`, the image is generated through the Responses `image_generation` tool, carried by a GPT-5+ chat model on the same provider, instead of `/images/generations`. This moves discovered gateway models to the image role:

```yaml
providers:
   my-gateway:
      api: openai-responses
      discovery:
         type: openai-models-list
      modelOverrides:
         gpt-image-2:
            api: openai-images # kind: image, generated via /images/generations
         gpt-image-1.5:
            kind: image # stays on openai-responses, generated via the hosted image tool
```

A configured `kind`, explicit or implied by a runner API, outranks the bundled catalog's classification of the same id and survives `modelOverrides` and refreshes.

Loading models.yml checks a `modelOverrides` `kind` only against an api the file names: the override's own `api`, or that of a `models` entry with the same id. A built-in or discovered model gets its api later, so its override `kind` is checked against that api when the override applies; a kind the api does not serve is ignored and logged. An `api` override without `kind` takes a runner API's kind, keeps a kind the new api still serves, and otherwise makes the model `chat`. A `models` entry that redefines a built-in id on a different api follows the same rule, so redefining an image row on `openai-completions` makes it `chat`.

### Allowed auth/discovery values

- `auth`: `apiKey` (default), `none`, or `oauth`. `none` and `oauth` waive the custom-provider `apiKey` requirement, but `oauth` does not create credentials or register a login flow. It forces OAuth-style request shaping; a usable credential must come from stored auth, environment, or a configured key. Custom `anthropic-messages` models also use OAuth-style shaping when `auth` is omitted; set `auth: apiKey` for plain API-key shaping.
- `type`: an engine or gateway id from the [Endpoint type](#endpoint-type-type) table.
- `discovery.type`: `ollama`, `llama.cpp`, `lm-studio`, `openai-models-list`, `proxy`, `litellm`, `openrouter`, or `apple-foundation-models`. Apple's transport is registered implicitly on supported Macs; `apple-foundation-models` is not an allowed `api` value in this YAML schema.
- `discovery.injectV1`: optional boolean, default `true`, for `openai-models-list`. Set `false` to fetch the model list from `{baseUrl}/models` without injecting `/v1` — for gateways that root their OpenAI-compatible surface at a versioned path (e.g. `https://api.opper.ai/v3/compat`) where the forced `/v1/models` returns a different, smaller model list. Query strings in `baseUrl` are ignored, matching the default mode.
- `discovery.advertisedReasoning`: optional boolean, default `true`, for `openai-models-list`, `lm-studio`, and `proxy`. Discovery reads what a `/v1/models` row states about its own reasoning surface (`supported_reasoning_levels` / `default_reasoning_level`, or the OpenRouter-style `reasoning: { supported_efforts, default_effort, mandatory }` object, plus a boolean `reasoning`, top-level or under `metadata`; a row sending both ladder shapes keeps the flat ladder and its default) and lets it outrank the bundled-reference guess, so a gateway that dispatches with its own catalog offers exactly the tiers its route accepts. On a model not served over the Anthropic Messages API, a Gemini API (`google-generative-ai`, `google-vertex`) or Bedrock Converse (`bedrock-converse-stream`), a row that lists `none` gets `reasoningDisableMode: none-effort` and, unless it states `reasoning_required: true`, no effort lock, so a thinking-off request sends the off-switch instead of being clamped to the lowest tier; a model served over those APIs keeps the catalog's thinking mode and ignores a listed `none`. An advertised ladder also pins `defaultLevel` inside itself, so catalog policy cannot inject a tier the row omits. A row reporting `reasoning: false` overrides a reasoning-enabled reference for that id. Set the flag to `false` when an endpoint advertises levels its route rejects: discovery then builds each model's thinking surface from the bundled reference alone. A row that says nothing about reasoning is unaffected either way. Explicit `modelOverrides.<id>.thinking` and `compat.supportsReasoningEffort` still win over both. `litellm` does not accept the flag: its authoritative reasoning metadata comes from `/model_group/info`, so the setting would only apply to its `/v1/models` fallback.
- `transport`: `pi-native` only. When set, every model under that provider is sent to an `omp auth-gateway` compatible `baseUrl` via `POST /v1/pi/stream`; `apiKey` is the gateway bearer. The provider's model list is the gateway's: omp reads it from `GET /v1/pi/models`, so models the gateway discovered at runtime are selectable and models it cannot route disappear. A gateway without that route leaves the provider on the bundled list. Session turns ride the gateway's [delta tunnel](#delta-tunnel) (`GET /v1/tunnel`) unless `providers.deltaTunnel` is off.
- `gateway`: `litellm` only, on the built-in `anthropic`, `openai` and `google` providers. The `baseUrl` is a LiteLLM model gateway, and the provider offers the chat models that gateway lists for it, asked with the entry's `apiKey`. See [A built-in provider at a LiteLLM gateway](#a-built-in-provider-at-a-litellm-gateway).
- `imageInputDecoder`: `stb` only. Set this on a custom model or `modelOverrides` entry when the serving backend uses an STB-compatible image decoder that cannot accept WebP; OMP converts attached and historical WebP images before provider dispatch.
- `imageCountBudget`: positive integer. Set this on a custom model or `modelOverrides` entry to state how many images one request to its host may carry. It replaces the catalog budget, which is `fallbackImageCountBudget` (default 5) for a provider no catalog rule names. A gateway in front of a vendor with a higher limit needs it: once a session holds more images than the budget, OMP drops the oldest ones, which changes the cached prompt prefix.
- `snapcompactShape`: `{ variant, frameSize? }`. Set this on a custom model or `modelOverrides` entry to choose the snapcompact frame shape its archive pages use, in place of the shape OMP picks for the model line. `variant` is a `snapcompact.shape` value other than `auto` (for example `11on16-bw`); `frameSize` is the frame edge in px, an integer from 64 to 2576, and defaults to the variant's own. The `snapcompact.shape` setting, when not `auto`, still wins, the frame is still shrunk to the host's `image-max-edge`, and billing estimates still follow the model.
- `tokenizer`: opt into a specific embedded local tokenizer when a proxy's model id is ambiguous or noncanonical. Allowed values: `claude-v3`, `claude-v47`, `claude-v5`, `claude-v5-sonnet`, `qwen3`, `deepseek-v3`, `kimi-k2`, `glm5`, `qwen2` (Qwen 2–3.0 and Xiaomi MiMo), `minimax` (MiniMax M1–M3.x), `llama4` (Llama 4 and Meta Muse), `cl100k` (OpenAI GPT-3.5 and GPT-4) and `o200k` (OpenAI GPT-5 and later). Omit it to use catalog identity policy; models without one count in o200k.

## Validation rules (current)

Every `baseUrl`, on a provider or a custom model, loses its surrounding whitespace first, in
`models.yml`, in a runtime provider registration and in the rows its `fetchDynamicModels` returns.
A blank one (empty or only whitespace) then counts as unset. In a runtime registration and in its
rows a value that is not a string at all, such as `null` from a JavaScript extension, counts as
unset too; in `models.yml` the schema still requires a string. A custom model with a blank
`baseUrl` uses its provider's, and a provider-level blank value meets none of the rules below that
ask for `baseUrl`: they fail with the same message as an omitted one. A row from
`fetchDynamicModels`, fetched or restored from its cache, with no `baseUrl` of its own takes the
registration's address, which its cache stores with it (the address is part of the cache's
name). When the registration sets no address, the row takes the provider's effective one for the
row's API (the registration's API when the row names none) at each read: a `models.yml` URL
scoped by `api` moves only that API's rows. A row with neither is offered with
no root: whether its request has one is known only when it is sent, where the transport resolves a
root from its own endpoint, an environment variable or a credential. A transport that resolves
none then refuses the request instead of sending it to a relative URL.

### Full custom provider (`models` is non-empty)

Required:

- `baseUrl`
- `apiKey` unless `auth: none` or `auth: oauth`
- `api` at provider level or each model (provider `type` defaults it to `openai-completions`)

### Override-only provider (`models` missing or empty)

Must define at least one of:

- `baseUrl`
- `apiKey`
- `auth: none`
- `headers`
- `compat`
- `disableStrictTools: true`
- `guardrailIdentifier`
- `requestMetadata`
- non-empty `modelOverrides`
- `discovery`
- `remoteCompaction`

### Discovery

- `discovery.timeoutMs` overrides that provider's runtime HTTP probe timeout in milliseconds. It must be a positive finite number.
- Without an override, Ollama and llama.cpp loopback probes use short endpoint-specific budgets (150–250 ms); remote/LAN probes use 10 s. Generic model-list and proxy probes default to 10 s.
- `discovery` requires provider-level `api` or `type`, except `discovery.type: proxy` (per-model wire auto-detected).
- A provider `type` must match the type its `discovery.type` implies (`llama.cpp`, `lm-studio`, `ollama`, `litellm`, `openrouter`).

### Remote compaction

`remoteCompaction` is independently sufficient for an override-only provider.
It supports `enabled`, `api`, `endpoint`, `model`, `v2StreamingEnabled`,
`v2Endpoint`, and `streamingEndpoint`.

`openai-responses` models on Amazon Bedrock's OpenAI routes (`/openai/…` on
`bedrock-runtime.<region>.amazonaws.com` or `bedrock-mantle.<region>.api.aws`,
Mantle's `/v1` base, the runtime FIPS host, and PrivateLink hosts of both endpoints)
use native OpenAI compaction without an opt-in, for any provider id. Set
`enabled: false` to turn it off, or `v2StreamingEnabled: false` to keep only
the V1 `/responses/compact` request. See [compaction](./compaction.md).

Bedrock Converse Claude models compact natively through a Bedrock Runtime side request on AWS endpoints;
a custom non-AWS `baseUrl` needs `remoteCompaction.enabled: true`, and `enabled: false` opts out. See
[compaction](./compaction.md#summary-generation). The separate Anthropic Messages `/anthropic` route has
its own [setup](./models.md#claude-on-bedrocks-anthropic-messages-api-anthropic).

### Model value checks

- `id` is required and non-empty; optional `name`, `contextPromotionTarget`, and `compactionModel` must also be non-empty, and a blank model `baseUrl` counts as unset
- custom `models` entries require positive `contextWindow` and `maxTokens` when provided; the current auxiliary positivity check does not cover `modelOverrides`
- on both custom models and overrides, `maxContextWindow` must be a positive safe integer no smaller than `contextWindow` when both are set

### Unknown compatibility keys

Unknown keys in provider, model, and `modelOverrides` `compat` blocks produce non-fatal warnings: a notification at interactive startup, and a stderr line in print and RPC modes and when listing models (including JSON output; stdout is unchanged). Each warning names the config file and the dotted key path; model array entries use zero-based indices, as schema errors do. The configuration still loads and unknown keys are preserved for forward compatibility. A registry reports each unknown key path only once, even after forced refreshes or re-reading an unchanged file.

Known record-level keys, at the top level of `compat` and inside its `whenThinking` override, come from both the models.yml compatibility schemas and the runtime compatibility vocabulary (wire axes). The schemas validate only a curated subset, so a runtime-recognized key such as `streamFirstEventTimeoutMs` does not warn merely because the file schema omits it. A nested `whenThinking.whenThinking` still warns: a thinking override cannot contain another thinking override. Thinking and catalog axes belong outside `compat` and are not included. Other nested checking follows only schema-declared fixed-field objects, including routing blocks and `reasoningEffortMap`; open maps such as `extraBody` accept arbitrary keys and nested payloads. Runtime extension provider registrations are not checked against the file schema: they can register custom APIs with their own compatibility fields.

The runtime vocabulary is not filtered by the provider's `api`: a wire key that only another API family reads (for example an Anthropic-only key in an `openai-completions` provider) does not warn, even though it has no effect there.

### Command-resolved secrets

Provider `apiKey` values and provider/model `headers` values may start with `!` to read a secret from command stdout. Commands run asynchronously with a 10 s timeout; stdout is trimmed, and empty/failing commands are omitted. Loading or inspecting the catalog does not execute them: credentials resolve when a request or online credential probe needs them.

```yaml
providers:
   openai:
      apiKey: "!op read op://dev/openai/api-key"
      headers:
         X-Team-Key: "!bw get password omp-team-key"
```

Successful command outputs are cached for the process lifetime, and concurrent requests share an in-flight execution. Failures back off for 30 seconds. Refresh callers that request `refreshCommandCredentials` (including the model hub's explicit refresh) and 401 credential recovery invalidate the relevant cached API keys and headers; an ordinary catalog refresh does not. Runtime API-key overrides, including `--api-key`, take precedence over configured credentials.

## Merge and override order

ModelRegistry composition order:

1. Load `models.yml` / `models.yaml` to establish provider overrides, custom models, model overrides, and discovery configuration.
2. Load built-in models from `@oh-my-pi/pi-catalog` (`getBundledProviders` / `getBundledModels`), applying provider overrides and context policies.
3. Merge cached and runtime-discovered rows. Authoritative provider catalogs can replace their bundled chat roster.
4. Merge configured custom `models`, then extension-registered models:
   - a matching `provider + id` replaces transport metadata and patches defined model fields
   - otherwise append a model, filling omitted metadata from a bundled reference or local defaults
5. Collapse effort-tier variants, apply `modelOverrides`, and select configured extended windows.
6. Apply provider Bedrock fields, runtime provider overrides, discovery wire policies, and extension OAuth catalog projections.

Background discovery repeats the merge with custom definitions and model overrides applied after
the discovered rows, so explicit user configuration remains effective.

### A built-in provider at another endpoint

A built-in provider whose `baseUrl` points somewhere other than its vendor (a gateway, proxy or
mirror) takes that endpoint's model list as its roster, except for the providers named after
this list:

- When the endpoint's model list answers, its ids are what the provider offers, of every kind
  (chat, embedding, image, speech, judge): the endpoint's list is the authority for every kind it
  serves. A catalog model the endpoint did not list is not offered: `omp models` does not list it,
  and no role, picker or fallback selects it. An id the catalog does not know is offered, unless
  it is in another vendor's model family (below) or, for OpenAI, its name is not one OpenAI's chat
  filter admits (an unbundled alias such as `team-chat`); when its row names one output
  (`embeddings` or `image`, in `output`, `output_modalities` or `architecture.output_modalities`)
  and the provider runs that kind, it is offered as that kind.
  Models declared under the provider's `models` are always offered. omp offers only models it can
  run: a listed Gemini id the catalog lacks is offered when its native row lists
  `generateContent`; a non-chat Gemini model (a Decisions judge, an `embedContent` embedding)
  needs a catalog row or a runner before it is offered.
- An unlisted catalog model still resolves by its exact selector, so a person can still name it
  and a saved session still resumes on it; the endpoint answers the request.
- When the provider's `api` scopes the `baseUrl` to one API, only models of that API go to the
  endpoint, and the roster covers only them. A catalog model of another API, such as the Decisions
  judge under `api: openai-completions`, keeps its vendor root and stays offered whether the
  endpoint lists it or not. Anthropic's listed rows take the `baseUrl` whatever the scope, as
  before.
- For a listed model, each field below that the endpoint gives wins over the catalog, and a field
  it omits keeps the catalog's value:

   | Field          | Read from                                                                                                                                                                                |
   | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Context window | `context_length`, else `max_input_tokens` (Gemini: `inputTokenLimit`)                                                                                                                    |
   | Maximum output | `max_completion_tokens`, else `top_provider.max_completion_tokens`, else `max_tokens` (Gemini: `outputTokenLimit`)                                                                       |
   | Input types    | `architecture.input_modalities`, else `input_modalities`                                                                                                                                 |
   | Reasoning      | a `reasoning: false` on the row (under `metadata` when the row puts `reasoning` there, else top level), else `supports_reasoning`, else whether `supported_parameters` lists `reasoning` |
   | Effort levels  | the row's effort ladder, unless the model does not reason (below)                                                                                                                        |

   The wire protocol stays the provider's own. A model the provider serves over the Anthropic
   Messages API, a Gemini API or Bedrock Converse keeps the catalog's thinking mode and ignores a
   listed `none`; it takes the rest of the endpoint's ladder.

   The effort ladder is `supported_reasoning_levels` (strings or `{ effort }` records) with
   `default_reasoning_level`, else the `reasoning` object's `supported_efforts` with `default_effort`
   and `mandatory`. The object is read whole: `metadata.reasoning` when that is an object, else the
   top-level `reasoning`. Every other field is read under `metadata` when the row puts it there,
   else at the top level. Either ladder also takes `reasoning_effort_map` (requested to served
   aliases) and `reasoning_required`, the effort lock, which outranks `mandatory: true`. With
   neither `reasoning_required` nor `mandatory: true`, a model served over any other API that lists
   `none` sends it as the thinking-off value and is unlocked, whatever lock the catalog keeps; any
   other model keeps the catalog's lock. A default must be on the ladder; else the catalog's
   default is used if it is on the ladder, else the lowest tier.

   The table applies to every built-in provider that takes its roster from such an endpoint. A
   provider whose list names a field its own way reads that name too, ahead of the table's:
   vLLM's `max_model_len`; NanoGPT's `max_output_tokens`; Vercel AI Gateway's `context_window`,
   `max_tokens` and `tags` (a row without the `reasoning` or `vision` tag does not reason or take
   images); ZenMux's `capabilities.reasoning`; Wafer's `wafer` envelope; Fireworks' `contextLength`
   and `supportsImageInput`; and the context length and capabilities that Ollama's `/api/show`
   reports. A listed model offered as any kind other than chat does not reason.

- The roster is cached per endpoint, configured key and list headers, so it never answers for the vendor or
  for another endpoint. A first start with no cache and no answer offers the catalog. Once the
  endpoint has answered with a nonempty list, a failed refresh, or a restart while its list is
  down, keeps offering the last list it gave. An empty list is used until the next refresh and
  is not kept, so a transient empty answer recovers at once.
- The cache row is named by the configured key reference and list headers. Without a configured
  key reference, logins with the same endpoint and header configuration share a row. Use
  `omp models refresh` to fetch a list that needs a `!` header command. If a required command
  fails, omp does not fetch an untagged list. A runtime key (`--api-key`,
  `keys.setRuntime`) is sent with the list request. Its list adds to the models already offered,
  including models restored from the configured key's cache. omp does not store the runtime
  key's list. If the pass gets no endpoint list, including when offline, it keeps the existing
  models and their descriptions. It does not add models found only on models.dev by that pass.
- The endpoint is asked again 30 minutes after each online refresh, and the cached list is fresh for
  30 minutes. A running session keeps the address, headers, wire id and output ceiling its model
  had when it started: a later list applies when a model is next picked from the picker or with
  `/model`, at a context-window setting change, or at a restart. A `--models` cycle keeps the rows
  the CLI resolved at startup, including its one re-resolution when startup discovery lands; a later
  list does not change them. The one exception is the startup refinement (#10488):
  when the session starts before the first list lands, that first list re-describes its model once.
- Changing the provider's `baseUrl`, configured key or list headers drops the old list and cancels
  its discovery. Cancellation stops new list requests and
  pending cache writes. It cannot undo a request already sent or a cache write already committed.
  The catalog is offered until the new endpoint answers. A running session keeps the address
  and headers its model was picked with until its next model pick or a restart; its next request
  takes the provider's current key.

A provider is at another endpoint when the origin of its `baseUrl` (scheme, host and port) is
not that of its vendor's default discovery address, bundled models or `endpoint-hosts`. Nothing
changes at the vendor's own endpoint, nor for:

- a provider whose catalog entry or discovery already makes discovery authoritative (for example
  `typesafe` and `ollama-cloud`);
- `github-copilot`, whose list already decides its models (its catalog entry makes discovery
  authoritative) and whose cached models belong to its credential;
- `amazon-bedrock`, `cloudflare-workers-ai`, `firepass`, `google-vertex`, `liquid`, `local`, `nace`
  and `web`, which read no model list and offer their catalog wherever they point;
- Anthropic in Foundry mode (`CLAUDE_CODE_USE_FOUNDRY` with `FOUNDRY_BASE_URL` at another address,
  path included), whose requests go to Foundry: its list adds to the catalog, as at the vendor's own
  endpoint;
- a provider an extension registers with its own `fetchDynamicModels`.

A built-in provider that sets `gateway: litellm` takes its gateway's chat list instead ([A built-in
provider at a LiteLLM gateway](#a-built-in-provider-at-a-litellm-gateway)).

Google's native model list is asked of the configured `baseUrl` too. No model list request
carries its key in its URL: Google's takes it in the `x-goog-api-key` header.

A models.yml entry under a name of your own that sets `api` to `anthropic-messages`,
`openai-responses`, `openai-completions` or `google-generative-ai` and a `baseUrl`, but declares
neither `models` nor `discovery`, behaves like the built-in provider of that protocol pointed at
that address. It lists from that protocol's own model list API (Anthropic's
`GET {baseUrl}/v1/models` with its key headers, OpenAI's `GET {baseUrl}/models`, Gemini's native
`GET {baseUrl}/models`), offers the models listed there, takes the endpoint's description of
each one by the table above, and fills the rest from the catalog for an id it knows. Its list is
fresh for 30 minutes, and the endpoint is asked again 30 minutes after each online refresh, as for
a built-in provider at another endpoint:

```yaml
providers:
  claude-team:
    api: anthropic-messages
    baseUrl: https://gateway.example/teams/claude
    apiKey: CLAUDE_TEAM_GATEWAY_KEY
```

An extension that registers the entry at another address, or supplies its models, stops this list;
one that registers only a key keeps it, and the list asks the entry's address with that key. The
list carries only the entry's own `headers`, never headers an extension registers for it.
The runtime-key rules above also apply to this entry.
Entries that declare `models` or `discovery` keep their own rules.

### A built-in provider at a LiteLLM gateway

A built-in `anthropic`, `openai` or `google` entry whose `baseUrl` is a LiteLLM model gateway can
set `gateway: litellm`. The provider then offers the chat models the gateway lists for it, and no
catalog model the gateway does not list:

```yaml
providers:
   openai:
      baseUrl: https://gateway.example/v1
      apiKey: GATEWAY_TOKEN # the environment variable that holds the gateway's key
      gateway: litellm
```

- **The list request.** omp asks `GET {baseUrl}/models` (Anthropic: `{baseUrl}/v1/models`, unless
  `baseUrl` already ends in `/v1`) once per refresh, with a 10-second deadline and no retry.
  It sends the entry's own `apiKey`, resolved as models.yml resolves any key (a literal, an
  environment variable name or a `!command`): OpenAI and Google as `Authorization: Bearer`,
  Anthropic as `x-api-key` without `anthropic-version`, the request the gateway answers with each
  entry's `mode`. The request carries no configured `headers`.
- **Chat by `mode`.** An entry is a chat model only by its own `mode`: `chat` for Anthropic and
  Google. OpenAI's models run over the Responses API, so for OpenAI an entry is a chat model when
  its mode is `responses`, or `chat` for an id the OpenAI catalog bundles, an id the Responses name
  rule recognises, or exactly `chat-latest`. An entry with another mode (`embedding`, `realtime`,
  `rerank`) or none is not offered.
- **Whose entry.** An entry under the provider's own prefix (`openai/gpt-6.3-astra`) is the
  provider's, and is offered and sent under that listed id; the catalog's own entry stays available
  by its exact name (`gpt-6.3-astra`). Whether it is a chat model is read from its id without the
  prefix, but it is a model of its own: it takes no name, reasoning, limit or price from the catalog
  entry. Google also takes `vertex_ai/` entries, under their listed id. An entry under another
  prefix (`team-a/`) is not the provider's. A bare entry is the provider's when its catalog lists the
  id or the id's model family.
- **The rows.** Each model uses the provider's gateway API: `anthropic-messages`,
  `openai-responses`, or `openai-completions` for Google, also where an `api: openai-completions`
  scopes the `baseUrl`: the gateway's list decides every Google model. A model the catalog
  bundles keeps its catalog name, reasoning, input types and price; another is named by its id,
  takes text input, states no reasoning and has price 0. The context window is the entry's
  `max_input_tokens`, else `context_length`, and the output limit its `max_output_tokens`; a limit
  the entry omits stays the catalog's. `max_completion_tokens` sets nothing.
- **Declared models.** A model the entry declares under `models` is offered whether or not the
  gateway lists it, under its declared id and spelling; the gateway may refuse a spelling it does
  not list.
- **Its own cache.** The gateway's list is cached per address and key reference in a row of its
  own, which the provider reads and writes only while it lists at the gateway. Without
  `gateway: litellm` the provider reads the row of the section above, which a gateway answer
  never changes. Once the gateway has listed models, a failed refresh or a restart while it is down
  keeps offering its last list. An exit, such as the end of a print run (`-p`), waits up to 5
  seconds for a list request still in progress, so its answer reaches the cache.
- **Saved sessions.** Resuming a session at startup on a model that only the gateway's list names
  asks the gateway once, when no list is cached, before it fails.

The `gateway` option is inert, and the provider follows the section above, while:

- the entry cannot use it: a provider other than these three, an entry with `discovery`,
  `transport: pi-native`, a provider-level `api` other than the gateway API above, or no
  provider-level `apiKey`. omp then drops the `gateway` option, reports why, and loads the rest of
  the entry;
- an extension registers the provider's key, a `fetchDynamicModels` manager or a `discoverModels`
  hook, or moves its address with a registration that declares no models. Removing the
  registration brings the gateway back;
- Anthropic runs in Foundry mode (`CLAUDE_CODE_USE_FOUNDRY` with `FOUNDRY_BASE_URL`), also at the
  same address. omp reads it when it loads models config, so a change takes effect at the next
  load, such as a refresh that re-mints credentials.

Known limits:

- A runtime key (`--api-key`, an SDK or `keys.setRuntime`, or `keys.setConfig`) changes the key a
  model request sends, not the list request: the picker shows the gateway's list for the
  configured key.
- A key is its reference: a `!command` or an environment variable whose value switches between
  accounts is one credential. Give each account its own key reference.
- Accounts that share one `models.db` can see each other's model names.
- Before the gateway has first answered for a provider, the provider offers its catalog, not a
  list the section above cached: a model only that list names is not offered on a restart while
  the gateway is down. A model only the gateway lists is not offered on a cold start whose list
  request fails.
- An empty list is not kept: a failed refresh after it, and a restart, offer the catalog again.
- A list request that passes its deadline logs no warning.
- A few OpenAI entries the gateway marks `chat` do not serve the Responses API (for example
  `gpt-audio-mini`); they are offered and fail when used.

### Provider-model cache and static fingerprint

Cached per-provider model lists are persisted in `models.db` (schema version 13) as materialized
models. A materialization-policy stamp includes the application version, builder version, and
compiled-rule hash; incompatible rows are invalidated. Request-header values are never persisted
and must be restored from trusted local metadata or configuration.

`static_fingerprint` hashes the current static slice and merge policy. It is recomputed from the
array's current contents, not stored on the array. When a fresh authoritative cache matches and no
headers remain unresolved, `resolveProviderModels` can skip the full merge. Additive shared-catalog
caches still reapply static rows, and returned models pass through variant collapsing.
The model-manager default cache TTL is two hours (individual providers can override it);
non-authoritative snapshots use a five-minute retry interval.

### Shared catalog refresh

The bundled catalog remains the startup and offline baseline. Startup loads configuration and cached rows, materializing provider slices lazily; a local-only credential-scoped hydration pass precedes selector validation. Background refresh fetches the shared models.dev catalog through `https://catalog.stencil.so/models.json.zstd` for supported providers. New model IDs are merged additively into each provider's bundled slice, normalized through that provider's catalog descriptor, and persisted in the model-cache database. This allows newly published models to appear without waiting for a new OMP binary.

Remote rows can supply current limits, pricing, modalities, and capability flags for newly added IDs, but they cannot introduce code, arbitrary headers, or an unregistered provider. Providers whose descriptors declare endpoint discovery authoritative use that result for their available chat roster. The shared catalog is not authoritative: it does not remove bundled models when a remote row disappears.

Fresh cached snapshots avoid a network request. If refresh fails, OMP keeps the last usable cached snapshot and marks it stale; without a cache, it falls back to the bundled catalog. Provider discovery state records `source` (`bundled`, `models.dev`, `provider`, or `cache`) and `fetchedAt` so callers can distinguish current remote data from an offline fallback.

For every built-in provider, an empty or whitespace-only `baseUrl` means no URL override. Its
models keep their bundled request URLs, and discovery, where the provider has it, uses the same
endpoint, cache and seed models as when the field is omitted.

When a built-in provider uses a `baseUrl` outside its own catalog endpoints, discovery calls that
configured endpoint and stores the result under an endpoint-scoped cache key. Its dynamic rows are
limited to model families the built-in provider owns: an Anthropic entry cannot add a Gemini or GPT
row, for example. When that list is the provider's roster ([A built-in provider at another
endpoint](#a-built-in-provider-at-another-endpoint)), a listed id in no known family (an embedding
model, a new id) is kept as well. A provider whose manager defines its own cache namespace keeps
its full roster. Configure a custom provider with `discovery.type: proxy` or `openai-models-list`
when an aggregate proxy roster is intentional.

Each discovered model is sent only under ids its endpoint lists. A model the endpoint lists under
its own prefix is offered under that id; the catalog's own entry stays available by its exact name.
Such a listing (`openai/gpt-6.3-astra`) is a model of its own, sent under the listed id: it takes no
name, limit, price or reasoning from the catalog entry of its bare id (`gpt-6.3-astra`), and with no
name of its own it is named by its listed id. A name the listing gives replaces the catalog's name,
except a name that is empty, blank or only the model's id: an empty or blank name is no name, and a
name that is only the id yields to the catalog's or models.dev's name. So a catalog model keeps its
catalog name when its listing gives no name or only its id. A few providers keep the catalog's name
whatever the listing says: OpenAI Codex (`keep-bundled-names`), CoralBricks and DeepInfra, which
name a catalog model from the catalog, Alibaba Token Plan, which offers its catalog row as it is, xAI
OAuth for its curated models, and Cline Pass for its subscription models. CoreWeave and GitHub
Copilot follow the rule for catalog models too: CoreWeave offers the catalog models its endpoint
lists from that listing. A bare listing that nothing names takes models.dev's name where the
provider's discovery reads models.dev and keeps its id where it does not. An effort variant or an
alias's target goes out only under the exact id the endpoint lists; an effort whose variant the
endpoint does not list is not offered, and an alias whose target it does not list is not offered.
When that list is the provider's roster ([A built-in provider at another
endpoint](#a-built-in-provider-at-another-endpoint)), an alias it lists without its target is offered
and sent under its authored target (`gpt-5.6-sol-pro` sends `gpt-5.6-sol`): a gateway can serve a
target it does not list.
A proxy can serve an authored seed such as the Decisions judge by listing its request target
(`gpt-6-luna` or `openai/gpt-6-luna`), without listing the local selector `gpt-6-luna-decisions`.
If the URL override applies only to a particular API, only seeds using that API need a proxy
listing. A judge that still calls the vendor keeps its vendor URL and target, regardless of
the proxy's listing. A provider-wide `pi-native` override still redirects all APIs. Until an
endpoint lists its models, a provider pointed at that endpoint offers its bundled models, judges
included; once a list lands, the list decides. When the scope changes, a seed still sent to the
same endpoint keeps its cached row, and a seed moved to the vendor uses its bundled row.

If discovery removes all routed efforts, the base model offers no reasoning by default. A
`modelOverrides` entry can still enable reasoning or set `thinking` for that model. Use this
when the listed base model itself accepts reasoning requests. A configured
`compat.trustExplicitThinkingOnly` still applies: enabling `reasoning` alone does not add effort levels.

## Provider and model identity

The registry retains concrete `provider` + `id` identities. Use an exact
`provider/modelId` selector when the same model id exists under multiple providers. Session state
and transcripts record the concrete provider/model that executed the turn.

Provider defaults vs per-model overrides:

- Provider `headers`, `compat`, and `remoteCompaction` are baselines.
- Model `headers` override provider header keys.
- `modelOverrides` can override model metadata (`name`, `api`, `kind`, `reasoning`, `thinking`, `input`,
  `imageInputDecoder`, `imageCountBudget`, `snapcompactShape`, `tokenizer`, `supportsTools`, `cost`, `promptCache`, `premiumMultiplier`, `voice`, `speechFormats`, `contextWindow`,
  `maxContextWindow`, `maxTokens`, `omitMaxOutputTokens`, `preferWebsockets`, `headers`, `compat`,
  `contextPromotionTarget`, `compactionModel`, and `remoteCompaction`).
- `compat` is deep-merged for nested routing blocks (`openRouterRouting`, `vercelGatewayRouting`,
  `extraBody`, and `whenThinking`).
- A `maxTokens` set on a custom model or in `modelOverrides` is the request ceiling on OpenAI-compatible
  APIs. Catalog-only limits stay clamped to 64000 output tokens unless the endpoint is local or catalog
  policy lifts the clamp.

## Prompt cache lifetimes

`promptCache` states how long the provider keeps a prompt cache entry alive for each retention tier
OMP can request (`short` is normally the default; Anthropic OAuth subscriber requests default to
`long` where supported, unless an explicit retention setting or `PI_CACHE_RETENTION` overrides it). Values are seconds and are
estimates: providers publish ranges, so pick the conservative end.

```yaml
providers:
   anthropic:
      modelOverrides:
         claude-sonnet-5:
            promptCache: { short: 300, long: 3600 }
```

An explicit `promptCache` replaces the model's catalog lifetimes rather than
merging with them: `promptCache: {}` drops them, so every tier is assumed to last
5 min, and a `short`-only value does not inherit a catalog `long` lifetime. For a matching
model, `modelOverrides.promptCache` has highest priority. A runtime-registered
model definition replaces the matching YAML `models` definition for lifetime
selection, even when the runtime `promptCache` is omitted: the actual effective
model's catalog defaults apply instead of the YAML lifetime. Without a runtime
replacement, the matching YAML lifetime applies, or catalog defaults if absent.

The ordinary `bun run gen:models` command recomputes bundled prompt-cache
lifetimes from current catalog policy; there is no separate cache-regeneration
command.

Direct Anthropic keeps its existing 5 min / 1 h lifetimes (`short: 300`, `long: 3600`),
defaulting to 5 min for API keys and 1 h for OAuth subscriber sessions; API keys can
explicitly select `long`. Claude on native Amazon Bedrock Converse has a 5 min TTL; 1 h is
available only where both catalog metadata and the request wire support it. Claude on
Bedrock Runtime or Mantle's Anthropic Messages route has a 5 min lifetime under existing
request support; an explicit `long` request falls back to `short` when unsupported. A tier
without a declared lifetime is assumed to last 5 min: the status line's cache marker and idle
compaction on a cold resume count from it.

Lifetimes alone do not warm a model: the warmer refreshes an entry only with the refresh the
catalog declares for the provider's endpoint (`prompt-cache-refresh`). First-party Anthropic
pre-warms with `max_tokens: 0`; Amazon Bedrock Converse replays under a one-token output cap,
for any model whose responses report cache usage. Everything else — gateways and proxies
reusing a provider id, Bedrock's Anthropic Messages routes, OpenRouter (which
bills a cancelled replay in full) — is left to expire. See `providers.cacheWarming` in
[Settings](./settings.md).

## Usage costs and time-based pricing

OMP estimates token costs from the selected provider/model's catalog pricing, preferring server-reported monetary costs when available. Completed messages retain their recorded costs: crossing a pricing boundary, switching models, or reopening a session does not reprice accumulated usage.

For `litellm` routing aliases, [enable cost reporting in streaming usage](https://docs.litellm.ai/docs/completion/usage#proxy-include-cost-in-streaming-usage) to track each request even when the alias has no fixed price. OMP uses the proxy's `usage.cost` in USD, including zero, and falls back to the catalog estimate if the amount is missing or invalid.

For the first-party `deepseek` provider, the catalog follows [DeepSeek's official pricing](https://api-docs.deepseek.com/quick_start/pricing):

- Peak hours are **Monday–Friday, 01:00–04:00 and 06:00–10:00 UTC** (start inclusive, end exclusive). All other times, including weekends, cost **50% of peak rates**.
- Flash pricing covers `deepseek-flash` and the retired-but-still-accepted `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp` ids, all billed at the Flash card. Peak rates per million tokens are $0.30 uncached input, $0.006 cached input, and $1.20 output.
- `deepseek-v4-pro` initially uses peak rates of $1.32 uncached input, $0.044 cached input, and $3.96 output per million tokens. From **2026-09-14 04:00 UTC**, its estimates use the Flash rate card, with the same peak/off-peak schedule.

Some catalog prices change on a date without a peak/off-peak tariff. Gemini 4 Argon on `google`, `google-vertex`, and `cursor` is estimated at $2 input / $0.10 cached input / $10 output per million tokens through 2026-11-30, and at Google's $4 / $0.20 / $20 list price from **2026-12-01 08:00 UTC** (midnight US Pacific). The request's timestamp picks the price, so a model loaded before the change prices later requests at the new rate without a catalog update, and the model browser and `omp models --json` show the price in force.

Local estimates use the assistant message's **request-start timestamp** to choose both the rate card and tariff for the whole request. This is OMP's estimation convention: DeepSeek's pricing page does not specify how its server bills a request spanning a boundary. When importing historical usage without recorded cost, the stats importer leaves scheduled pricing unpriced if no request timestamp can be recovered, rather than choosing a wall-clock tariff.

The status line's `cost` segment appends **↑** for peak or **↓** for off-peak pricing on the **currently active provider/model**, using the current wall clock. It refreshes at tariff boundaries even while idle; the arrow is not a label for the accumulated session total. Models without a peak/off-peak tariff, including dated price changes and explicit flat-price overrides, show no arrow.

An explicit model `cost` in `models.yml`, including `modelOverrides`, is a flat-price override and disables inherited time-based pricing for that model. Omitting `cost` preserves catalog pricing. `models.yml` does **not** configure a `timeBased` schedule; that metadata belongs to the catalog's [KDL pricing rules](../packages/catalog/src/compat/rules/README.md#time-based-pricing).

A new custom model in `models.yml` that omits `cost` inherits its bundled reference row's card,
schedule included. References are matched by model id and prefer larger context/output limits,
then complete cache pricing and first-party OpenAI rows. A same-provider, same-id custom entry
instead preserves the existing model's pricing when `cost` is omitted. Generic proxy and
OpenAI-model-list discovery keeps pricing local-unknown (zero) rather than borrowing upstream
prices; rich provider discovery such as LiteLLM can supply its own prices.

## Runtime discovery integration

### Implicit Ollama discovery

If `ollama` is not explicitly configured, registry adds an implicit discoverable provider:

- provider: `ollama`
- api: `openai-responses`
- base URL: `OLLAMA_BASE_URL`, or `OLLAMA_HOST`, or `http://127.0.0.1:11434`
- context window: `OLLAMA_CONTEXT_LENGTH` if set, otherwise Ollama `/api/show` metadata, otherwise `128000`
- auth mode: keyless (`auth: none` behavior)

Runtime discovery calls Ollama endpoints and normalizes discovered OpenAI-compatible models to `openai-responses`. An Ollama entry's key, or a token stored by `/login ollama` for an authenticated host, goes to `/api/tags` and `/api/show` as a bearer, as chat requests carry it.

`OLLAMA_CONTEXT_LENGTH` does not configure Ollama's runtime `num_ctx`; set that in Ollama/model configuration separately.

### Implicit llama.cpp discovery

If `llama.cpp` is not explicitly configured, registry adds an implicit discoverable provider:

- provider: `llama.cpp`
- api: `openai-responses`
- base URL: `LLAMA_CPP_BASE_URL` or `http://127.0.0.1:8080`
- auth mode: keyless (`auth: none` behavior)

Runtime discovery calls llama.cpp model endpoints and synthesizes model entries with local defaults.

The provider `api` is the default for discovered chat models; catalog rules can override it per model class. Qwen-class chat models on any `discovery.type: llama.cpp` provider (implicit or explicit) are discovered as `openai-completions`, because the Responses API cannot carry the chat template's thinking controls (`enable_thinking` / `chat_template_kwargs`). The override lives in `packages/catalog/src/compat/rules/providers/llama.cpp.kdl` (`discovery-api`).

Models that advertise `decisions` in `architecture.output_modalities` are discovered as native `typesafe` judges, not chat models. Set `modelRoles.judge` to `llama.cpp/<model-id>` to use them.

After a first response loads a lazy llama.cpp model, OMP re-probes its runtime context and input
metadata. Explicit custom-model and `modelOverrides` limits take precedence over that probe.
The implicit provider is keyless only when no credential source is configured.

### Implicit LM Studio discovery

If `lm-studio` is not explicitly configured, registry adds an implicit discoverable provider:

- provider: `lm-studio`
- api: `openai-completions`
- base URL: `LM_STUDIO_BASE_URL` or `http://127.0.0.1:1234/v1`
- auth mode: keyless (`auth: none` behavior)

Runtime discovery fetches the OpenAI-compatible model list and native LM Studio metadata when
available. Native `loaded_context_length` takes precedence over the training window; after a first
response JIT-loads a model, OMP refreshes that runtime metadata. Explicit custom-model and
`modelOverrides` limits remain authoritative. Discovered LM Studio models use `imageInputDecoder: stb`.

Decision models (`type: "decision"` in LM Studio's native `GET /api/v1/models`) are discovered as
`judge` models on the `openai-decisions` API: judgments post to `{baseUrl}/decisions`, LM Studio's
OpenAI-compatible Decisions endpoint, instead of chat completions. They accept images when LM Studio
reports `has_vision_adapter: true`. Select one with `modelRoles.judge: lm-studio/<model>`.

This path also works for local OpenAI-compatible servers that are not LM Studio. For example, if oMLX is bound to Ollama's usual port, set `LM_STUDIO_BASE_URL=http://127.0.0.1:11434/v1` to discover it through the existing `/v1/models` flow. Running oMLX and Ollama side by side requires assigning a different port to one of them. Do not configure oMLX as `ollama`: Ollama discovery uses native `/api/tags` and `/api/show` endpoints, not OpenAI `/v1/models`.

### Implicit Apple Foundation Models discovery

On Apple Silicon macOS, an unconfigured, non-disabled `apple` provider is probed through the
in-process Foundation Models bridge. When the bridge reports it usable, `apple/on-device` is
available without credentials, with context size, reasoning, image input, and tool support derived
from bridge metadata. It is not selected automatically: its on-device context window may be
smaller than the default coding-agent prompt and project instructions. Select it deliberately with
`--model apple/on-device` or `/model`; otherwise use `/login` or configure another local model.
Ineligible devices, disabled Apple Intelligence, and builds without the bridge yield no models.
Its internal API is `apple-foundation-models`; no HTTP endpoint is used.

### LiteLLM provider discovery

When `litellm` is active (for example through `LITELLM_API_KEY` or stored auth), runtime discovery uses the LiteLLM proxy:

- provider: `litellm`
- api: `openai-decisions` (kind `judge`) for model groups with `mode: decisions`; `openai-responses` for OpenAI-backed models; `openai-completions` for other models
- base URL: explicit provider `baseUrl` / `models.yml` config, otherwise `LITELLM_BASE_URL`, otherwise `http://localhost:4000/v1`
- auth mode: `LITELLM_API_KEY` or stored LiteLLM auth when the proxy requires a key

Runtime discovery probes LiteLLM management metadata in order: `GET /model_group/info`, `GET /v2/model/info`, `GET /model/info`, and `GET /v1/model/info`. The configured key must be authorized to read at least one of these routes; on deployments that restrict management endpoints, grant the route through LiteLLM's `allowed_routes` access controls or use a master/admin key for discovery.

If every metadata route is unavailable, discovery falls back to the OpenAI-compatible `GET /models` list. A forbidden or failed metadata request is logged once with its endpoint and status; `404` is treated as an absent route. Both paths exclude models explicitly marked with known task-specific LiteLLM modes: `audio_speech`, `audio_transcription`, `batch`, `embedding`, `guardrail`, `image_edit`, `image_generation`, `moderation`, `ocr`, `rerank`, `search`, `vector_store`, and `video_generation`. Missing, null, and unrecognized modes remain selectable so router aliases continue to work. Rich metadata maps per-model context, capability, and upstream-provider fields. OpenAI-backed models use LiteLLM's Responses route so reasoning summaries remain available; mixed-provider groups stay on Chat Completions. Bare fallback ids use the known OpenAI model families for routing and bundled reference metadata when available. Fallback pricing remains unknown (represented by zero); configured generic discovery uses a 128,000-token context default when neither the endpoint nor a bundled reference supplies a limit. Rich management metadata can supply provider-specific prices. Later probes fill or override reported metadata for models in the first usable roster rather than unioning every endpoint's roster.

### Bifrost provider discovery

When `bifrost` has a credential (`BIFROST_API_KEY` or stored `/login bifrost` auth), runtime discovery reads the gateway's `GET /models` roster from the provider `baseUrl` / `models.yml` config, otherwise `BIFROST_BASE_URL`, otherwise `http://localhost:8080/v1`. Model ids keep Bifrost's `<bifrost-provider>/<model>` form. Chat models use `openai-completions`; decision models become `openai-decisions` judges on `POST {baseUrl}/decisions`. The roster is authoritative and cached per key and base URL. Row mapping, decision-model detection, and judge retry guidance are in [Bifrost](provider-quirks.md#bifrost-bifrost).

When a native judgment's response carries Bifrost routing headers saying it was served by a model other than the one sent (`x-bifrost-routing-info-requested-provider`/`-requested-model` echo the sent selector and `x-bifrost-routing-info-provider`/`-model` name a different model, as after a routing-rule rewrite or a fallback to another model), the result records that route as `gatewayRoute`. Such an answer is not cached, and when the response reports no cost its tokens are priced from the catalog entry for the served model: `<judge provider>/<provider>/<model>`, then `<provider>/<model>`. Entries with unknown pricing are skipped (a declared free tier counts as priced); if none is priced, the configured judge model's rates apply. A judgment split into several requests prices each request at its own route.

### OpenRouter-fronting discovery

`discovery.type: openrouter` is for endpoints that serve OpenRouter's API under their own URL and
auth. Discovery reads OpenRouter's public
`https://openrouter.ai/api/v1/models` roster without credentials: the provider's `apiKey` and
`headers` never reach openrouter.ai. Tool-capable rows keep OpenRouter's context and output limits,
input modalities, reasoning ladders, and prices; the prices are OpenRouter's list prices, not the
fronting host's billing. Requests go to the provider's `baseUrl` (OpenRouter itself when omitted)
with its `api` and credentials, under OpenRouter's provider rules, so thinking is sent as
`reasoning: { effort }`.

```yaml
providers:
   my-gateway:
      baseUrl: https://gateway.example.com/openrouter/v1
      api: openai-completions
      apiKey: GATEWAY_API_KEY
      discovery:
         type: openrouter
```

### Generic OpenAI-compatible discovery

`openai-models-list` reads `{baseUrl}/v1/models` by default (without adding a second `/v1`).
`discovery.injectV1: false` treats the configured URL as the complete API root. Reported
`max_model_len` wins over `context_length`. If both are absent, nested
`limits.max_input_tokens` and `limits.max_output_tokens` supply their sum as context only when both
are positive safe integers and the sum is safe. A valid `limits.max_output_tokens` independently sets the
chat output cap, clamped to the resolved context; an incomplete or invalid context pair does not
discard a valid output limit. Without it, a valid top-level `max_output_tokens`, then
`max_completion_tokens`, then `top_provider.max_completion_tokens`, then the generic `max_tokens`
sets the cap, ahead of any bundled-reference limit. Each spelling is validated on its own, so an
unusable value on one never suppresses a usable sibling. Otherwise, context and output follow the
existing native/reference/default fallback.
Silent endpoints can inherit bundled-reference limits, reasoning, and input modalities; unknown models
use 128,000 context and 32,768 output as generic chat defaults. Output caps are bounded by the resolved context;
Anthropic-routed models use an 8,192-token fallback output cap.

When neither configuration, discovery nor the catalog establishes reasoning support, thinking is
**unverified**, not disabled. The first request with a thinking level (including the session default)
runs small, separate capability probes before sending your turn. The requested level is tried first;
all six levels are tested in parallel. If that format fails, alternate effort, toggle or token-budget
formats are tried for the API. Probes contain only a fixed arithmetic question, never your conversation
or tools. They add requests and latency on the first use of an unknown model.

Accepted levels, request format and observed reasoning are saved in `models.db`, scoped to provider,
API, endpoint and wire model ID. Later turns reuse the result and clamp unsupported levels. Positive
results expire after 30 days; results with no reasoning controls expire after one day. Auth failures,
rate limits, outages and timeouts are inconclusive and are not saved as lack of support. Parameter
acceptance counts even if the provider returns no visible reasoning. Explicit capability settings,
including `reasoning: false`, take precedence over probing.

A row advertising only image output becomes an image-generation runner; embedding-only output
becomes an embedding runner. `speech` as the only output becomes a `tts` runner on `openai-speech`,
and `transcription` an `stt` runner on `openai-transcriptions`. Outputs come from the row's
modality arrays or OpenRouter's `architecture.modality` summary
(`text->speech`). Mixed outputs, a bare `audio` output (Poe lists TTS voices and music generators
alike as `text->audio`), and rows that declare no modalities remain chat models. These runners are
visible with `omp models --kind all`, not the default chat listing.

### Explicit provider discovery

You can configure discovery yourself:

```yaml
providers:
   ollama:
      baseUrl: http://127.0.0.1:11434
      api: openai-responses
      auth: none
      discovery:
         type: ollama

   llama.cpp:
      baseUrl: http://127.0.0.1:8080
      api: openai-responses
      auth: none
      discovery:
         type: llama.cpp
```

Custom LiteLLM gateways can use the same rich discovery path:

```yaml
providers:
   litellm-gateway:
      baseUrl: http://gateway.example:4000/v1
      apiKey: LITELLM_API_KEY
      api: openai-completions
      discovery:
         type: litellm
```

LiteLLM metadata endpoints use the configured base URL with a trailing `/v1` stripped for discovery only, preserving any preceding proxy path. Runtime model calls keep the configured OpenAI-compatible `/v1` base URL.

### Proxy discovery (`discovery.type: proxy`)

For Anthropic+OpenAI-compatible proxies (new-api / one-api / similar)
that expose both `/v1/messages` and `/v1/chat/completions` behind the same
host. Discovery hits `GET /v1/models` (10s timeout, OpenAI-style payload) and
derives each model's `api` from the entry's `supported_endpoint_types`:

- contains `"anthropic"` -> `api: anthropic-messages` (routes via `/v1/messages`)
- contains `"openai"` -> `api: openai-completions` (routes via `/v1/chat/completions`)
- otherwise -> falls back to provider-level `api`, or `openai-completions` when it is omitted

Provider-level `api` is **optional** with `discovery.type: proxy` because the
per-model wire is auto-detected. The Anthropic SDK strips a trailing `/v1`
from `baseUrl` before appending `/v1/messages`, so a single discovery `baseUrl`
(ending in `/v1`) round-trips correctly to both wires.

```yaml
providers:
   newapi-reseller:
      baseUrl: https://api.example.com/v1
      apiKey: xxxx
      authHeader: true # injects Authorization: Bearer for openai models
      disableStrictTools: true # most anthropic-fronted proxies reject `strict`
      discovery:
         type: proxy
```

### Extension provider registration

Extensions can register providers at runtime (`pi.registerProvider(...)`), including:

- model replacement/append for a provider
- custom stream handler registration for new API IDs
- custom OAuth provider registration
- `fetchDynamicModels` for a credential-aware live roster (a successful roster is cached for two hours; a failed or partial one is retried after five minutes)
- custom usage reporting and OAuth `modifyModels` projections reapplied after catalog rebuilds

An extension's discovered roster is cached separately for each extension source, endpoint and configured key.
Replacing the fetcher prevents an earlier fetch from overwriting the replacement's cache.

## Auth and API key resolution order

When requesting a key for a provider, effective order is:

1. Runtime override (CLI `--api-key`)
2. Config override (`models.yml` `providers.<name>.apiKey`)
3. Stored OAuth credential (with refresh)
4. Login-sourced stored API key
5. Extension-registered config fallback (`keys.setConfig(..., { fallback: true })`)
6. Environment variable mapping (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, etc.)
7. Other stored API key, such as a broker-migrated copy

The fallback tier is for registered providers with their own login flow. Keys explicitly supplied
in `models.yml` belong to tier 2, not this fallback tier.

`models.yml` `apiKey` behavior:

- Value is first treated as an environment variable name.
- If the env var is unset or empty, the literal string is used as the token.

If `authHeader: true` and provider `apiKey` is set, models get:

- `Authorization: Bearer <resolved-key>` header injected.

Resolution does not fail for a missing variable: with `apiKey: MY_PROVIDER_API_KEY`
and `authHeader: true`, an unset or empty `MY_PROVIDER_API_KEY` produces
`Authorization: Bearer MY_PROVIDER_API_KEY`. Launchers using env-backed keys must
check that the variable is set and non-empty before starting OMP.

[Command-resolved secrets](#command-resolved-secrets) do not use this literal
fallback: a failing command or empty trimmed stdout resolves to no value, so it
does not add a derived bearer header.

Keyless providers:

- Providers marked `auth: none`, implicit local providers, and optional-key logins stored in keyless mode can be available without credentials.
- `ModelRegistry.getApiKey*` returns `kNoAuth` when a provider is keyless and no real credential source is configured; configured credentials still take precedence.

### Broker mode

When `OMP_AUTH_BROKER_URL` (or `auth.broker.url`) is set, the local SQLite credential store is replaced by `RemoteAuthCredentialStore`. Layers 3, 4, and 7 above (stored OAuth and API-key credentials) are served from a broker-supplied snapshot whose `refresh` tokens are redacted; expiry triggers `POST /v1/credential/:id/refresh` on the broker rather than a local refresh.

`AuthStorage.keys.setConfig` lets a `models.yml` `apiKey` win over a broker-resolved OAuth token without overriding a runtime `--api-key`. See [`auth-broker-gateway.md`](./auth-broker-gateway.md) for the full broker / gateway design and env surface (`OMP_AUTH_BROKER_URL`, `OMP_AUTH_BROKER_TOKEN`, `auth.broker.url`, `auth.broker.token`).

## Model availability vs all models

- `getAll()` returns chat models by default; `getAll("all")` includes every catalog kind.
- `getAvailable()` is also chat-only by default; a kind or `"all"` includes the corresponding runners.
- Availability excludes `disabledProviders` and requires a keyless provider or configured credential source. It does not execute secret commands or refresh OAuth tokens.

A model can exist in the registry without being available, and a configured credential can still
fail when resolved for a request.

## Runtime model resolution

### CLI and pattern parsing

`model-resolver.ts` supports:

- exact `provider/modelId`
- exact model id (provider inferred)
- fuzzy/substring matching for bare ids (`opus`, `gpt-5.2`); a `provider/modelId` selector must match exactly
- glob scope patterns in `--models` (e.g. `openai/*`, `*sonnet*`)
- optional `:thinkingLevel` suffix (`off|minimal|low|medium|high|xhigh|max|persistent|auto|inherit`)
- optional `:speed` suffix on `--model`, `/model`, `/switch` and `^` mentions (`fast|ultrafast|slow|std`), before or after the thinking suffix (`opus:high:fast`): sets the model family's service tier to priority, ultrafast, or flex, or clears it with `std`; a speed the model cannot run is refused, and an exact literal model id still wins
- `@upstream` routing suffix on OpenRouter and Vercel Gateway selectors (for example, `openrouter/anthropic/claude-sonnet-5@anthropic:high`); an exact literal model id still wins

`--provider` is legacy; `--model` is preferred. An exact `provider/modelId` is unambiguous; bare ids
and fuzzy patterns are resolved against the available concrete models.

Resolution precedence for exact selectors:

1. exact `provider/modelId` reference
2. exact bare id (case-insensitive); when several providers carry the same id, a preference ranking picks the winner (see below)
3. retired effort-tier variant alias (collapsed catalog entries, e.g. `X`/`X-thinking` twins)
4. substring matching with an alias-vs-dated pick (bare ids only)

A `provider/modelId` selector whose provider is known stops after the exact phases: it never runs a similarly named sibling. A miss fails with `Model "…" not found`, which suggests up to three close ids from that provider. A configured default model that misses produces a warning naming it and the model that runs instead, unless a configured `retry.fallbackChains` entry takes over; a configured dictation model that misses warns the same way.

Glob scope patterns (used by `enabledModels` and CLI `--models`) run separately over concrete models after exact matching.

When a bare id matches models from multiple providers, preference order is:

1. recently used model variants
2. provider priority (`modelProviderOrder` setting, then built-in catalog provider priority)
3. recently used providers
4. registry order

### Initial model selection priority

At startup, the session model is chosen in this order:

1. explicit CLI `--model`
2. when a model scope is active (`--models` or `enabledModels`) and the session is not being resumed:
   - if the scope resolves at startup: the configured `default` role when it resolves within the scope; otherwise the first scoped model, except under `enabledModels` with a configured `default` (see the last case)
   - if a `--models` scope resolves to nothing at startup (its selectors name only models that extension or discovery providers register later): once those providers register, the `--models` selectors are tried in order; the `default` role is not consulted
   - if an `enabledModels` scope is empty at startup, or the configured `default` does not resolve in it yet: once extensions register, the `default` role is retried within `enabledModels`; when it still does not resolve, the choice falls through to the provider defaults below, restricted to `enabledModels`, which need not be the first listed model
3. saved default provider/model
4. known provider defaults (e.g. OpenAI/Anthropic/etc.) among available models; a provider whose discovery marks the account's default model (`isProviderDefault`, e.g. Devin) uses it in place of its bundled `default-model`
5. first available model

The automatic fallback first restricts the pool to providers with concrete credentials (including
keyless locals) when any exist. Ambient AWS/Vertex credential sentinels remain usable, but do not
displace providers with explicit credentials. Session restoration is handled separately and checks
that the saved model still exists and resolves a usable credential.

### Role aliases and settings

Model roles assign model selectors to workloads. Configure them under `modelRoles` in `config.yml`, not in `models.yml`; `models.yml` defines providers and model metadata.

Built-in roles are grouped in the model picker:

- **Chat roles:** `default`, `smol`, `slow`, `vision`, `plan`, `commit`, `tiny`, `memory`, `task`, `advisor`, and `widget`. The `tiny` and `memory` roles accept both ordinary chat models and `tiny` catalog models.
- **Model-kind roles:** `image`, `web`, `speech`, `dictation`, and `judge`. These select image generation, search/grounded chat, text-to-speech, speech-to-text, and judgment runners respectively. The `judge` role also accepts tiny and chat models.

`vision` and `image` are different workloads: `vision` selects a chat model for image analysis, such as `read screenshot.png?q=...`; `image` selects a model with catalog kind `image` for `generate_image`. Assigning a model to `vision` does not give it image-input support: image questions additionally check that the model can send image input to its provider.

The `tiny` role selects lightweight models for background work such as session titles and, when `display.stepSummaries` is on, the one-line step captions built from each step's text and its tool calls and results; when unset, it resolves through `@smol`. The `memory` role resolves through `@tiny` when unset. The `widget` role writes the specs for background jobs' live widgets and resolves through `@smol` when unset. See [model settings](./settings.md#models) for configuration and fallback-chain examples.

Assigning a non-default role in `/models` normally saves its selector without switching the active conversation model. A workload uses the role when invoked; assigning `plan` does not itself enter plan mode, and calling `todo` does not itself select the plan model. While plan mode is active, changing the `plan` role reapplies its model. Assigning `default` normally also switches the active model, unless a higher-priority settings layer overrides the edited assignment. The session-only model picker changes the active model without rewriting role assignments.

Role aliases like `@smol` expand through `settings.modelRoles`; `*` selects `@default`. Quote `@` aliases in YAML values (`plan: "@slow"`). Chat-role values can append a thinking selector such as `:minimal`, `:low`, `:medium`, or `:high`; model-kind roles do not use chat thinking suffixes.

Role values can contain comma-separated selectors; selection uses the first available match,
not a per-request retry chain. Request-failure fallbacks are configured separately under
`retry.fallbackChains` (role, exact model, or provider-wildcard keys; see [Settings](./settings.md)).
Custom role names
can be introduced through `modelRoles`, `modelTags`, or `cycleOrder`; they use chat models.
Unset `smol` and `slow` inherit an explicitly configured `default` before their built-in priority
lists. The advisor uses an explicitly configured `slow`, otherwise its own strong-model priority
chain rather than inheriting the active conversation model.

If a role points at another role, the target model still inherits normally and any explicit suffix on the referring role wins for that role-specific use.

### Model presets

A model preset is a named set of role assignments plus `defaultThinkingLevel`, so you can swap a whole setup at once:

```text
/modelpreset save cheap      # save the current roles and thinking level
/modelpreset switch deep     # apply a saved preset
/modelpreset                 # pick one from a list (interactive)
/modelpreset clear           # leave the preset for the configured roles
/modelpreset list | delete <name>
```

Start a session on a preset with `omp --preset <name>`: the session (a resumed one too) is put on that preset without changing the preset new sessions start on, and `--model`, `--smol`, `--slow` and `--plan` still win for the roles they name. An explicit `--thinking` or selector level outranks the preset's `defaultThinkingLevel`; so does the saved model and effort of a resumed session, which `--preset` does not re-apply. A fresh session on a preset, from `--preset` or `modelPreset`, starts at the preset's `defaultThinkingLevel` over the model's own default, matching `/modelpreset switch`. A preset defined by a project config routes the run but never widens the per-call model grants only the operator can grant. `--preset` is a reserved built-in flag name, so an extension flag of the same name no longer takes effect. A missing or malformed preset stops the launch with an error, and a bare `--preset` is a usage error.

In `/models`, press `s` in the Roles view to save the current setup under a name. Presets live under `modelPresets` in `config.yml`:

```yaml
modelPresets:
   deep:
      modelRoles:
         default: anthropic/claude-opus-4-5:high
         smol: anthropic/claude-sonnet-4-5
         plan: null # unset, even where config assigns it
      defaultThinkingLevel: high
```

A session is on a preset by name, recorded in its session file. The preset's roles, as it is defined now, override `modelRoles` from the global and project config, so editing the preset reaches every session on it. Roles the preset leaves out still come from config, and a `null` role is unset even where config assigns it. Its `defaultThinkingLevel`, when set, replaces the configured one. A `--config` file and the per-role launch flags still win over the preset. A resumed session gets its own preset back. With global or project storage, one recorded before presets were kept per session keeps the preset already in use, or starts on `modelPreset` when `omp --resume` opens it.

**Session-only mode:** Set `modelRoleStorage: session` to keep `/models` role and effort edits local to the session, on a preset or not. They are recorded in the session file, so resuming it brings them back, and they never reach config or another session; `/modelpreset save <name>` keeps them in a preset. Switching or clearing a preset does not update `modelPreset`. `/new` and resuming another session start from the launch flags (`--model`, `--smol`, `--preset`, `--thinking`) and configured defaults, then the resumed session's own preset and edits, never the previous session's selection.

Switching puts the current session on the preset, drops `--model`/`--smol` session overrides (with session storage, only until `/new` or a resume) and the session's own edits, and, with global or project storage, records the preset as `modelPreset`, the one new sessions start on. It writes neither `modelRoles` nor `defaultThinkingLevel`, so a switch in another omp instance never changes a running session or its subagents. It then switches the active model to the preset's `default` (an automatic provider-default selection when the preset has none) and sets the session's thinking level from the `:level` suffix on that selector, or else the preset's `defaultThinkingLevel`; a `:inherit` suffix leaves the level the model switch set. When a preset's `default` model is unavailable, nothing is changed.

Assigning or clearing a role in `/models` while on a preset changes only that session, over the preset and any launch flag for that role (with `modelRoleStorage: project`, no project or global scope is asked for); a cleared role stays unset even where the preset or config assigns it. Picking Auto thinking for the default role keeps `:auto` on that role instead of changing `defaultThinkingLevel`. No preset shows as active until `/modelpreset save <name>` writes the preset's roles with those edits (a cleared role as `null`) and puts the session on that preset again; when a project or `--config` file defines a preset of that name, which wins over the saved one, the session keeps its edits instead. A write that would otherwise be hidden behind the preset (a role the preset sets or the preset's `defaultThinkingLevel`, changed through `/settings`, `cfg://` or any other config write from this session) is made the same kind of session edit rather than written to config; removing such a role (a `null` entry in a `cfg://` patch) unsets it for the session, like clearing it in `/models`. Resuming, forking or rewinding a session with unsaved edits shows a warning. A preset only a project config defines routes the session but never widens the per-call model grants only the operator can grant; the edits you make on it do grant.

`/modelpreset clear` (or the "no preset" entry of the `/modelpreset` picker) takes the session off its preset: it drops `--model`/`--smol` session overrides and the session's own edits and switches to the configured `default` role. With global or project storage it also unsets `modelPreset`, so new sessions start on config `modelRoles` too. A resumed session that left its preset stays off it. Deleting the preset `modelPreset` names unsets `modelPreset` as well.

When several config layers define a preset of the same name, the highest layer (command line, then `--config` file, then project config, then global config) wins whole: entries are never merged across layers, so a project `deep` that only sets `default` applies without the global `deep`'s other roles. A `null` entry in a `--config` file (or a command-line override) hides the preset from lists and switches; a `null` entry in a project config is ignored, so the global preset of that name still applies. Saving always writes the named entry to the global config and reports when a higher layer still takes precedence for that name.

On a session with no preset, saving captures the effective assignments — including any `--model` session override — and the configured `defaultThinkingLevel`, not the session's live thinking level.

Related settings:

- `modelRoles` (record)
- `enabledModels` (scoped pattern list)
- `modelProviderOrder` (provider precedence when equivalent concrete choices share an id)
- `providers.kimiApiFormat` (`auto|openai|anthropic`; `auto` follows server-declared model metadata)
- `providers.openaiWebsockets` (`auto|off|on` websocket preference for OpenAI Codex transport)
- `providers.openaiResponsesWebsockets` (opt-in standard Responses transport; see [Standard Responses WebSockets](#standard-responses-websockets))
- `providers.openaiLiveSteering` (deliver mid-response user messages into GPT-6 responses over the Codex WebSocket)
- `providers.deltaTunnel` (omp pass and auth-gateway transport, on by default; see [Delta tunnel](#delta-tunnel))

`modelRoles` stores model selectors such as `provider/modelId`; `enabledModels` and CLI `--models`
accept exact selectors, globs, and fuzzy matches. The resulting scope restricts chat models only
(Ctrl+P cycling, the startup model, chat roles in `/model`); judge, search, image, and speech
models stay available for their roles, so entries naming them are accepted but have no effect.

`enabledModels` and `disabledProviders` entries may also be scoped to a path prefix:

```yaml
enabledModels:
   - claude-sonnet-4-5
   - path: ~/work
     models:
        - anthropic/claude-opus-4-5
disabledProviders:
   - ollama
   - path: ~/private
     providers:
        - anthropic
```

String entries apply everywhere. Scoped entries apply when the current working directory is the configured path or one of its subdirectories. Use `path`, `paths`, `pathPrefix`, or `pathPrefixes`; use `models` for `enabledModels`, `providers` for either provider setting, or `values` for any of them.

## `/model` and `omp models`

Both surfaces keep provider-prefixed concrete models visible and selectable.

- `/model` / `/models` opens the model hub with role assignments and provider catalogs; the session-only picker changes the active model without saving a role assignment.
- `omp models` (default `ls` action) prints provider-grouped tables of available **chat** models; `--kind <kind>` selects another catalog kind and `--kind all` includes every kind.
- `omp models find <substring>` filters by provider, id, or name; `omp models refresh` forces an online catalog re-fetch ignoring the model cache TTL; a provider name doubles as an `ls` filter (e.g. `omp models openai-codex`).
- `ls` and `find` read metadata only: they never run `!command` API keys or headers, so a provider whose key comes from a command is still listed but its catalog is not re-fetched. Only `omp models refresh` runs those commands.
- Other flags: `--json`, `-e <path>` / `--extension <path>` (repeatable), `--no-extensions` (skip ambient discovery; explicit `-e` still loads), and `--config <overlay>` (repeatable).

JSON includes `provider`, `kind`, `id`, `selector`, `name`, limits, reasoning/thinking metadata,
declared `input`, and `cost`; it does not expose the model's transport `api`.

Selecting a provider row stores its explicit `provider/modelId`.

The table's `images` column reports what the transport will actually send, so a model whose images are
stripped (`compat.stripImageInput`, see [Image handling](#compatibility-and-routing-fields)) shows `no`
even when its spec declares `input: [text, image]`; `--json` keeps the declared `input`.

## Context promotion

Context promotion switches to an explicitly configured larger-context model before compaction.
It is attempted on context overflow errors and at pre-prompt or post-turn compaction thresholds.

Context promotion and [retry model fallback](./non-compaction-retry-policy.md) are independent.
Turning off **Auto-Promote Context** (`contextPromotion.enabled`) does not disable
`retry.fallbackChains`: provider errors still switch the active model while `retry.modelFallback`
is on, even when the fallback model happens to have a larger context window. To stop those
switches, set `retry.modelFallback: false`; same-model retries (`retry.enabled`) and automatic
compaction (`compaction.enabled`) are unaffected.

### Trigger and order

When a turn fails with a context overflow error (e.g. `context_length_exceeded`), `AgentSession` attempts promotion **before** falling back to compaction:

1. If `contextPromotion.enabled` is true, resolve a promotion target (see below).
2. If a target is found, switch to it and retry the request — no compaction needed.
3. If no target is available, fall through to auto-compaction on the current model.

### Target selection

Selection is explicit and model-driven:

1. `currentModel.contextPromotionTarget` (if configured)

Only the configured target is considered; context promotion does not automatically choose a larger same-provider/API sibling. The target must be available, differ from the current model, have a strictly larger known context window, and resolve a usable credential (`ModelRegistry.getApiKey(...)`).

### OpenAI Codex websocket handoff

If switching from/to `openai-codex-responses`, session provider state key `openai-codex-responses` is closed before model switch. This drops websocket transport state so the next turn starts clean on the promoted model.

### Persistence behavior

Promotion uses temporary switching (`setModelTemporary`):

- recorded as a `model_change` with the ephemeral role `"fallback"` (not a durable user model selection)
- does not rewrite saved role mapping

### Configuring promotion targets

Configure the target directly in model metadata via `contextPromotionTarget`.

`contextPromotionTarget` accepts either:

- `provider/model-id` (explicit)
- `model-id` (resolved within current provider)

Example (`models.yml`) for an explicit OpenAI promotion target:

```yaml
providers:
   openai-codex:
      modelOverrides:
         gpt-5.5:
            contextPromotionTarget: openai-codex/gpt-5.4
```

Do not rely on a model-name-derived chain: configure the target explicitly or use a target supplied
by the provider's discovered metadata.

## Compatibility and routing fields

The `compat` block supplies sparse overrides to `packages/catalog/src/compat/resolve.ts`, after
endpoint detection and the KDL provider/model rules in `packages/catalog/src/compat/rules/`.
The YAML schema is constructed in `packages/coding-agent/src/config/models-config-schema-bundle.ts`.
The resolved shape depends on the model's API: `OpenAICompat` is the sparse OpenAI input type, while
chat-completions and Responses transports consume their corresponding resolved records from
`packages/catalog/src/types.ts`.

Endpoint-specific exceptions that interact with these fields are cataloged in [Provider endpoint constraints](./provider-endpoint-constraints.md).

`models.yml` supports the following keys (all optional; unset uses catalog rules and endpoint defaults).
Fields only affect APIs whose resolved compatibility record declares them:

Request shaping:

- `supportsStore` — emit `store: false` on requests. Default: auto (off for non-standard endpoints).
- `supportsDeveloperRole` — use the `developer` system role for reasoning models instead of `system`. Default: auto. On `openai-responses`, GPT-6.2 and later send `developer` items regardless; turn that off with `uncachedInstructions: false`.
- `supportsMultipleSystemMessages` — preserve separate leading system/developer messages instead of coalescing them. Default: auto (known OpenAI-compatible hosted APIs preserve; strict-template/local hosts coalesce).
- `supportsUsageInStreaming` — send `stream_options: { include_usage: true }` to receive token usage on streaming responses. Default: auto (normally on, off for Cerebras hosts).
- `maxTokensField` — `"max_completion_tokens"` or `"max_tokens"`. Default: auto.
- `supportsToolChoice` — allow the `tool_choice` parameter. Default: auto. Set `false` for endpoints that 400 on `tool_choice` (e.g. DeepSeek when reasoning is on).
- `supportsForcedToolChoice` — accept a forced `tool_choice` that requires a specific tool. Default: auto. When `false`, a forced selector is downgraded to `auto` so the tool stays available for endpoints that reject forced tool calls (e.g. some thinking-required OpenAI-compatible models).
- `disableReasoningOnForcedToolChoice` — drop `reasoning_effort` / OpenRouter `reasoning` whenever `tool_choice` forces a call. Default: auto (Kimi/Anthropic-fronted endpoints).
- `disableReasoningOnToolChoice` — drop reasoning fields whenever any `tool_choice` is sent. Default: auto (DeepSeek reasoning models).
- `disableReasoningWithTools` — suppress reasoning when tools are present even without forced tool choice. Default: `false` unless catalog policy overrides it.
- `alwaysSendMaxTokens` — always send a max-token field when the caller did not provide one. Default: auto (Kimi-family models derive TPM limits from `max_tokens`).
- `strictResponsesPairing` — Responses-API tool-call/result history must be strictly paired. Default: auto (Azure OpenAI, GitHub Copilot).
- `statefulResponses` — enable or disable stored `previous_response_id` chaining for `openai-responses`. Enabling it sends `store: true` and delta input on later turns; disabling it replays full context with `store: false`. Precedence: call option > `PI_OPENAI_STATEFUL` > `compat.statefulResponses` > `compat.officialEndpoint` (on for official OpenAI, off elsewhere). This key does not enable `officialEndpoint` or official-only fields such as `text.verbosity`; it does not change Codex or Azure Responses behavior.
- `streamIdleTimeoutMs` — stream-watchdog idle-timeout floor in ms for slow reasoning hosts. Default: auto (GLM coding-plan hosts, direct DeepSeek reasoning).
- `streamMarkupHealingPattern` — recover leaked stream control markup with the `kimi`, `dsml`, `qwen`, or `thinking` grammar. Default: endpoint/model policy.
- `cacheControlFormat` — `"anthropic"` to include Anthropic-style prompt-cache markers in chat-completions payloads. Default: auto (OpenRouter `anthropic/*` models).
- `promptCacheSessionHeader` — request header that carries the prompt-cache key, so the host keeps a conversation on the worker holding its cached prefix (e.g. a runner-hint header on a KV-cache-aware host). Not sent when prompt caching is off. Default: catalog rules (`x-grok-conv-id` on xAI).
- `sessionHeader` — request header that carries the conversation session id, sent even with prompt caching off. Default: catalog rules (`x-litellm-session-id` on LiteLLM). Setting either header stops the generic `x-session-id` that other OpenAI-compatible hosts receive.
- `supportsLongPromptCacheRetention` — host honors `prompt_cache_retention: "24h"` on the Responses API. Default: auto (api.openai.com).
- `supportsImageDetailOriginal` — allow the Responses API's nonstandard `detail: "original"` image
  mode where the endpoint supports it. Default: `true` for OpenAI, Azure OpenAI, and Codex;
  `false` for other hosts, including custom/local endpoints, xAI, and Copilot. Custom hosts receive
  `auto` for snapcompact frames and computer screenshots unless they opt in with
  `compat.supportsImageDetailOriginal: true`. An explicit `false` also overrides the known-host default.
- `supportsConfigurationUpdate` — let the Responses API change `reasoning.effort` mid-session through a `configuration_update` input item while the request-level effort stays pinned for prompt caching (GPT-6 Astra). Default: auto (`true` for `gpt-6-astra` on every host, `false` otherwise). Set `false` for custom `openai-responses` / `openai-codex-responses` endpoints that reject the item type with HTTP 400; effort changes are then sent as the top-level `reasoning.effort` and no update items are emitted.
- `supportsSteering` — let the Codex WebSocket transport send `response.steer`, so a message typed while the model responds joins that response instead of waiting for the next request. Default: auto (`true` for the GPT-6 family). Set `false` for proxies that reject the event.
- `uncachedInstructions` — send system prompts as leading `developer` input items instead of the top-level `instructions` field, which GPT-6.2 and later never prompt-cache. Default: auto (`true` for GPT-6.2+ on every host). Set `false` for `openai-responses` proxies that reject `developer` items; unless `supportsDeveloperRole` is on, system prompts then go in `instructions` and are billed uncached every turn.
- `extraBody` — extra top-level fields merged into every request body (gateway hints, controller selectors, etc.).

Image handling:

- `stripImageInput` — drop image parts before an `openai-completions` request is encoded (including the OpenRouter chat fallback, `PI_OPENROUTER_RESPONSES=0`). The catalog's
  class rules set it for model lines that endpoints commonly serve as text-only (e.g. the DeepSeek class),
  independently of the provider's own `input` declaration, so a model can declare `input: [text, image]`
  and still send no image. Per-model `compat` is deep-merged over those rules and wins: set
  `stripImageInput: false` for an id whose endpoint really accepts `image_url` — a vision-augmenting
  proxy, for example. Default: auto (catalog class and provider rules). The Responses and Anthropic/Google
  encoders ship the modalities the model declares, as does the `pi-native` transport (it forwards the
  original context to the gateway, so the guard never runs client-side and the `images` column reports
  the declared `input`).

Reasoning / thinking:

Custom models and overrides may define `thinking` with required `mode` and `efforts`, plus
`defaultLevel`, `effortMap`, `supportsDisplay`, and `requiresEffort`. Modes are `effort`, `budget`,
`google-level`, `anthropic-adaptive`, and `anthropic-budget-effort`. Efforts are ordered
`minimal|low|medium|high|xhigh|max`. Supported Codex models can also list `persistent` explicitly;
a depth range never enables it. Legacy `levels` or `minLevel`/`maxLevel` shapes are normalized to
`efforts`; explicit `efforts` wins over either.
`requiresEffort` defaults to auto-detection; set it to `false` only when the
configured backend has been verified to accept an explicit reasoning-off
request. This keeps the `:off` selector from being clamped to the lowest effort.

For a custom model with the default `thinkingFormat: openai`, `--thinking off`
has no explicit off payload on `openai-completions`: when `reasoning_effort` is
sent, it requests the first effort listed in `efforts`, even with
`requiresEffort: false` (for example, `efforts: [low, medium, high]` sends
`reasoning_effort: low`), so list efforts lowest-first. Turning reasoning off
requires a request shape the server treats as off: set the provider `type` to
the serving engine, or pick the dialect directly; for example,
`thinkingFormat: qwen-chat-template` sends
`chat_template_kwargs: { enable_thinking: false }`.

- `supportsReasoningEffort` — accept `reasoning_effort`. Default: endpoint/model policy; supported dialects can vary within a provider.
- `supportsReasoningParams` — whether request shaping may send reasoning params at all. Default: auto (off for GitHub Copilot chat-completions).
- `supportsReasoningSummary` — allow Responses reasoning summaries. Default: endpoint/model policy; set `false` for endpoints that reject `reasoning.summary`.
- `encryptedReasoningTrace` — treat `rt1.<version>.<base64>` reasoning-field payloads as encrypted traces: hold them out of thinking text, store them as redacted thinking, and replay them on the reasoning field (`reasoningContentField`). Only the first trace of a turn replays, and on a turn that also carries plain reasoning the trace wins: it replaces the plain content on that field and the other reasoning fields are dropped, so no second channel carries different text (the same with or without `replayReasoningContent`). A field's reasoning run (up to the answer, a tool call, or the stream's end) is a trace only when its whole text is one; any other run streams as thinking. Default: off, except for SubQ.
- `reasoningEffortMap` — partial map from internal effort levels (`minimal|low|medium|high|xhigh|max|persistent`) to provider-specific strings (e.g. Fireworks GLM maps `minimal -> "none"`).
- `thinkingFormat` — request shape for thinking: `"openai"` (`reasoning_effort`), `"openrouter"` (`reasoning: { effort }`), `"zai"` (`thinking: { type: "enabled" }`), `"kimi"` (`thinking: { type: "enabled", effort }`), `"qwen"` (top-level `enable_thinking`), `"qwen-chat-template"` (`chat_template_kwargs.enable_thinking`), or `"chat-template"` (the vLLM/SGLang template dialect: `chat_template_kwargs.thinking` and `chat_template_kwargs.enable_thinking` together, plus `chat_template_kwargs.reasoning_effort` for the selected effort). Default: endpoint/model policy including the provider `type`, normally `"openai"`.
- `reasoningDisableMode` — escape hatch for the request `--thinking off` sends, when the one `thinkingFormat` implies does not turn the server's thinking off: `"omit"` or `"lowest-effort"` (no off payload; see above), `"none-effort"` (`reasoning_effort: "none"`), `"openrouter-enabled-false"` / `"cline-enabled-false"` (`reasoning: { enabled: false }`), `"venice-disable-thinking"` (`venice_parameters.disable_thinking`), `"zai-thinking-disabled"` (`thinking: { type: "disabled" }`), `"qwen-enable-thinking-false"` (top-level `enable_thinking: false`), `"qwen-template-false"` (`chat_template_kwargs.enable_thinking: false`), or `"chat-template-thinking-false"` (`chat_template_kwargs: { thinking: false, enable_thinking: false }`). Default: derived from `thinkingFormat`.
- `qwenTemplateReasoningEffort` — route the selected effort onto the Qwen 3.8+ chat template's `reasoning_effort` kwarg (`chat_template_kwargs.reasoning_effort`, plus the top-level field on the `qwen` dialect). Default: catalog policy (enabled for Qwen 3.8+ on LM Studio, llama.cpp discovery, and vLLM). Set `false` for strict servers that reject unknown `chat_template_kwargs`; effort selections are then not sent for the Qwen dialects and the template runs at its own default.
- `reasoningContentField` — assistant field carrying chain-of-thought: `"reasoning_content"`, `"reasoning"`, or `"reasoning_text"`. Default: auto.
- `requiresReasoningContentForToolCalls` — assistant tool-call turns must round-trip the reasoning field. Default: endpoint/model policy (including DeepSeek, Kimi, and reasoning-enabled OpenRouter).
- `allowsSyntheticReasoningContentForToolCalls` — allow a placeholder reasoning field when a prior assistant tool-call turn lacks provider reasoning content. Default: endpoint/model policy; set `false` for providers that validate the exact reasoning value.
- `requiresAssistantContentForToolCalls` — assistant tool-call turns must include non-empty text content. Default: endpoint/model policy (including Kimi and direct DeepSeek reasoning).
- `whenThinking` — partial compat overrides applied only when a request actually engages thinking mode (deep-merged over the baseline compat).

Tool / message normalization:

- `requiresToolResultName` — tool-result messages need a `name` field (Mistral). Default: auto.
- `requiresAssistantAfterToolResult` — a user message after a tool result needs an assistant turn in between. Default: auto.
- `requiresThinkingAsText` — convert thinking blocks to text wrapped in `<thinking>` delimiters (Mistral). Default: auto.
- `requiresMistralToolIds` — normalize tool-call ids to exactly 9 alphanumeric chars. Default: auto.
- `supportsStrictMode` — accept the per-tool `strict` field on tool schemas. Default: conservative auto-detect per provider/baseUrl.
- `toolStrictMode` — `"all_strict"` forces strict on every tool, `"none"` forces it off; unset uses endpoint/model policy (normally mixed, all-strict on Cerebras hosts).

Gateway routing (only applied when `baseUrl` matches the gateway):

- `openRouterRouting.only` / `openRouterRouting.order` — provider routing on `openrouter.ai` (see <https://openrouter.ai/docs/provider-routing>).
- `vercelGatewayRouting.only` / `vercelGatewayRouting.order` — provider routing on `ai-gateway.vercel.sh` (see <https://vercel.com/docs/ai-gateway/models-and-providers/provider-options>).

Provider-level `compat` is the baseline; per-model `compat` is deep-merged on top, with
`openRouterRouting`, `vercelGatewayRouting`, `extraBody`, and `whenThinking` merged as nested objects.

### Anthropic compatibility (`anthropic-messages`)

For `anthropic-messages` models the runtime uses a separate `AnthropicCompat` shape
(`packages/catalog/src/types.ts`). The `models.yml` schema exposes the strict-tools opt-out as a
top-level provider field; inside `compat` it honors every shared key that also names an
`AnthropicCompat` field: `supportsContextManagement`, `supportsEagerToolInputStreaming`,
`supportsForcedToolChoice`, `supportsNoneToolChoice` (`false` sends `toolChoice: "none"` by omitting
`tools` and `tool_choice`, for endpoints that ignore `{ type: "none" }`), `allowAnthropicHeaderOverrides`, `requiresToolResultId`,
`replayUnsignedThinking`, `bedrockMessagesApi`, `stripImageInput`, and `streamIdleTimeoutMs`. Other Anthropic-side knobs
are supplied by built-in catalog metadata and are not configurable here — `applyCompatOverrides`
drops override keys the resolved shape does not declare.

### Bedrock compatibility (`bedrock-converse-stream`)

The same `compat` slot accepts `promptCacheMode` (`none`, `automatic`, or `explicit`),
`supportsLongPromptCacheRetention`, `promptCacheMinimumTokens`,
`promptCacheMaximumCheckpoints`, `supportsForcedToolChoice` (forced `any`/`tool` choices
fall back to `auto` when `false`; built in for Claude Opus/Sonnet 5.5), and
`supportsThinkingBindingControls` for Bedrock models. Prefix-bound Claude models (Fable 5.1+,
Opus/Sonnet/Haiku 5.5) send `thinking.block_binding`, the `thinking-binding-controls-2026-08-01`
beta and the `/input_transformations` response path by default; set
`supportsThinkingBindingControls: false` for a gateway or region that rejects them. Local
prefix-binding safeguards stay on, and a prefix-mismatch rejection is retried once with
bound thinking stripped.

By default `bedrock-converse-stream` requests go to `bedrock-runtime.{region}.amazonaws.com`.
An explicit per-request region or a model ARN's region wins. Otherwise an ambient region from
`AWS_REGION`/`AWS_DEFAULT_REGION`/the AWS profile is used when compatible with the inference
profile's geo prefix; a compatible guardrail ARN region or the geo's default region is the
fallback. Models without a recognized geo prefix use the ambient region, then the guardrail ARN
region, then a regional `baseUrl` region, then `us-east-1`. Set `baseUrl` on `providers.amazon-bedrock`
(or on a custom provider using
`api: bedrock-converse-stream`) to send requests somewhere else instead — a VPC/PrivateLink
endpoint, a FIPS host, or a gateway. Any path or query string on the `baseUrl` is kept — the path
as a prefix, the query appended to the final URL (and included in SigV4's canonical request when
signing) — so `{baseUrl}/model/{id}/converse-stream[?query]` is the final URL. That covers gateways
that authenticate via a query parameter instead of a header:

```yaml
providers:
   amazon-bedrock:
      baseUrl: https://vpce-0123456789abcdef0.bedrock-runtime.us-east-1.vpce.amazonaws.com
```

One host shape is not taken literally: a `baseUrl` of exactly
`bedrock-runtime.{region}.amazonaws.com` is AWS's own endpoint, and its region segment is replaced
with the resolved region — signing has to match the region it sends to, and every bundled Bedrock
model already carries such a `baseUrl`. Use a distinct host (VPC endpoint, `-fips`, gateway) to
pin an origin exactly.

For models without a recognized geo prefix, a regional `baseUrl` sets the region when the ambient
and guardrail ARN regions are unset. SigV4 signs with that region instead of the `us-east-1` default.
An ambient region or region-scoped model id/ARN overrides it. A gateway that accepts a bearer token
instead of SigV4 needs no AWS signing credentials: set the
provider's `apiKey` (or `AWS_BEARER_TOKEN_BEDROCK`) and signing is skipped. Region resolution still
controls AWS's default host.

### Claude on Bedrock's Anthropic Messages API (`/anthropic`)

Amazon Bedrock also serves Claude through the Anthropic Messages API, under `/anthropic` on both of
its endpoints. AWS recommends `bedrock-runtime` for new applications
([Inference using Anthropic Messages API](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-messages-api.html)).
Claude Opus 4.7 and later are served here; Opus 4.6 and earlier stay on Converse
([Claude in Amazon Bedrock](https://platform.claude.com/docs/en/build-with-claude/claude-in-amazon-bedrock)).

| Route           | Base URL                                                   | Provider         | Model id                                               |
| --------------- | ---------------------------------------------------------- | ---------------- | ------------------------------------------------------ |
| bedrock-runtime | `https://bedrock-runtime.<region>.amazonaws.com/anthropic` | `amazon-bedrock` | inference profile, e.g. `us.anthropic.claude-opus-5-5` |
| bedrock-mantle  | `https://bedrock-mantle.<region>.api.aws/anthropic`        | `bedrock-mantle` | `anthropic.claude-opus-5-5`                            |

The FIPS host (`bedrock-runtime-fips.<region>.amazonaws.com`) and AWS PrivateLink endpoint-specific
hosts (`<vpce-id>[-<az>].bedrock-runtime.<region>.vpce.amazonaws.com`, likewise for
`bedrock-runtime-fips` and `bedrock-mantle`) are recognized as the same routes. A VPC endpoint with
private DNS enabled needs no change: it answers on the public hostnames
([Bedrock VPC endpoints](https://docs.aws.amazon.com/bedrock/latest/userguide/vpc-interface-endpoints.html)).

Define the model under the provider shown in the table, with `api: anthropic-messages`. Those two
provider ids carry the catalog rule that enables Claude's on-demand compaction
([Compaction](./compaction.md)). Set `auth: apiKey` so OMP sends plain API-key requests; without
it, custom `anthropic-messages` models get Claude Code request shaping. The examples authenticate
with an [Amazon Bedrock API key](https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys.html);
OMP does not sign runtime-route requests with SigV4. Write the region into the runtime URL. Mantle
URLs may keep `{region}`, which OMP fills in from your AWS region settings.

```yaml
providers:
   amazon-bedrock:
      baseUrl: https://bedrock-runtime.us-east-1.amazonaws.com
      apiKey: AWS_BEARER_TOKEN_BEDROCK
      auth: apiKey
      models:
         - id: us.anthropic.claude-opus-5-5
           api: anthropic-messages
           baseUrl: https://bedrock-runtime.us-east-1.amazonaws.com/anthropic
           reasoning: true
           input: [text, image]
   bedrock-mantle:
      baseUrl: https://bedrock-mantle.{region}.api.aws/openai/v1
      apiKey: AWS_BEARER_TOKEN_BEDROCK
      auth: apiKey
      models:
         - id: anthropic.claude-opus-5-5
           api: anthropic-messages
           baseUrl: https://bedrock-mantle.{region}.api.aws/anthropic
           reasoning: true
           input: [text, image]
```

Requests on these routes are shaped by `compat.bedrockMessagesApi`, which OMP detects from a Bedrock
`/anthropic` `baseUrl` under any provider id. Both routes reject the tool `strict` field, so OMP drops
it. OMP also fits `metadata.user_id` to
Bedrock's [request-metadata pattern](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Converse.html),
which the runtime route enforces: a value that fits is kept, otherwise its session id is sent,
otherwise it is left out. Both run after any `onPayload` hook. Both routes verify thinking
signatures, so by default OMP does not replay unsigned thinking to them.

The URL check cannot see a Bedrock route behind a proxy or an `ANTHROPIC_BASE_URL` reroute of the
first-party `anthropic` provider; those keep plain Anthropic requests unless you opt in. Set the flag
in `compat` (provider-wide or under `modelOverrides`) to opt in, or to `false` to opt a Bedrock URL
out:

```yaml
providers:
   anthropic:
      compat:
         bedrockMessagesApi: true # ANTHROPIC_BASE_URL points at bedrock-runtime /anthropic
```

On-demand compaction still needs a model line the catalog grants it to (`amazon-bedrock`,
`bedrock-mantle`, `anthropic`, or `google-vertex` provider ids); an arbitrary proxy provider id does
not acquire that capability just from `bedrockMessagesApi`.

### Strict tool schemas (`disableStrictTools`)

Anthropic's API supports a `strict` field on tool definitions that forces the model to always follow the provided schema exactly. OMP enables it by default for a small allowlist of high-frequency built-in `anthropic-messages` tools (`python`, `edit`, and `find`) whose schemas fit Anthropic's strict grammar limits; other tools still send normalized schemas but omit `strict`. `bash` is left out: strict decoding fixes property order, so once a call has written `async`, the `timeout` declared before it can no longer be emitted.

Third-party providers that front the Anthropic API (AWS Bedrock, Azure, self-hosted proxies) do not always implement this field and will reject requests that include it. Set `disableStrictTools: true` at the provider level to opt out of strict mode for the allowlisted tools:

```yaml
providers:
   bedrock-anthropic:
      baseUrl: https://bedrock-runtime.us-east-1.amazonaws.com/anthropic
      apiKey: AWS_BEARER_TOKEN
      api: anthropic-messages
      disableStrictTools: true
      models:
         - id: claude-sonnet-4-20250514
           name: Claude Sonnet 4 (Bedrock)
           input: [text, image]
           contextWindow: 200000
           maxTokens: 16384
           cost:
              input: 3.00
              output: 15.00
              cacheRead: 0.30
              cacheWrite: 3.75
```

`disableStrictTools` is a provider-level flag that applies to all models in the provider. It disables the Anthropic `strict` marker only for tools that OMP would otherwise mark strict; it does not change runtime tool argument validation. OMP can automatically retry without strict tools after Anthropic reports a strict-grammar-too-large error before the first streamed token, but proxies that reject the `strict` field for other reasons should set this flag explicitly. Claude on `google-vertex` can also reject strict tools when the GCP organization policy `vertexai.allowedPartnerModelFeatures` disallows `structured_outputs`; OMP retries once without `strict` and pins `strictToolsDisabled` for the session. Set `disableStrictTools: true` for `google-vertex` to skip that failed first request.

Tool schemas going on the wire are normalized by the unified flow in
`packages/ai/src/utils/schema/normalize.ts` (Google/MCP dispatchers
plus the OpenAI strict-mode sanitize+enforce pipeline). See
[`ai-schema-normalize.md`](./ai-schema-normalize.md) for the strict-mode
edge cases (local `$ref` inlining, single-item `allOf` collapse,
`anyOf`-wrapper description hoist, enum/const primitive-type inference)
and the per-provider dispatcher mapping.

## Practical examples

### Local OpenAI-compatible endpoint (no auth)

```yaml
providers:
   local-openai:
      baseUrl: http://127.0.0.1:8000/v1
      auth: none
      api: openai-completions
      models:
         - id: Qwen/Qwen2.5-Coder-32B-Instruct
           name: Qwen 2.5 Coder 32B (local)
```

For oMLX or another local OpenAI-compatible server with a discoverable `/v1/models` endpoint, prefer discovery instead of listing models by hand. Set `api` to the endpoint family your server actually exposes: `openai-completions` uses `/v1/chat/completions`; servers that expose `/v1/responses` need `openai-responses` instead.

```yaml
providers:
   omlx:
      baseUrl: http://127.0.0.1:11434/v1
      auth: none
      api: openai-completions
      discovery:
         type: openai-models-list
```

The built-in vLLM provider can be pointed at a non-default endpoint without declaring a custom discovery type. OMP uses vLLM's `/v1/models` metadata and preserves vLLM's `max_model_len` field as the discovered context window.

```yaml
providers:
   vllm:
      baseUrl: http://192.168.5.3:8085/v1
      auth: none
```

For multiple vLLM endpoints, use arbitrary provider IDs with `type: vllm` and the generic OpenAI-compatible discovery path, so every discovered model follows vLLM's catalog rules. Set `auth: none` for local no-auth servers or `apiKey` for authenticated ones. Generic discovery reads `max_model_len` first and then `context_length` as a generic OpenAI-compatible fallback.

```yaml
providers:
   vllm-fast:
      type: vllm
      baseUrl: http://host-a:8000/v1
      auth: none
      discovery:
         type: openai-models-list
   vllm-long:
      type: vllm
      baseUrl: http://host-b:8000/v1
      auth: none
      discovery:
         type: openai-models-list
```

### Hosted proxy with env-based key

```yaml
providers:
   anthropic-proxy:
      baseUrl: https://proxy.example.com/anthropic
      apiKey: ANTHROPIC_PROXY_API_KEY
      api: anthropic-messages
      auth: apiKey
      authHeader: true
      disableStrictTools: true # if the proxy doesn't support strict tool schemas
      models:
         - id: claude-sonnet-4-20250514
           name: Claude Sonnet 4 (Proxy)
           reasoning: true
           input: [text, image]
```

### Override built-in provider route + model metadata

```yaml
providers:
   openrouter:
      baseUrl: https://my-proxy.example.com/v1
      headers:
         X-Team: platform
      modelOverrides:
         anthropic/claude-sonnet-4:
            name: Sonnet 4 (Corp)
            compat:
               openRouterRouting:
                  only: [anthropic]
```

## Legacy consumer caveat

Most model configuration now flows through `models.yml` / `models.yaml` via `ModelRegistry`.
Explicit `.json` / `.jsonc` paths remain supported when passed programmatically; the active agent
directory's `models.yml` takes precedence over `models.yaml`.

## Failure mode

If `models.yml` / `models.yaml` fails schema or validation checks:

- registry keeps operating with built-in models
- error is exposed via `ModelRegistry.getError()` and surfaced in UI/notifications
