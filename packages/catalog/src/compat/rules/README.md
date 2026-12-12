# Compatibility taxonomy and cascade

This tree is the checked-in source of model identity and compatibility policy. A **class** is a vendor lineage such as `gemini` or `anthropic`; a **family** is a product line within one class, such as `flash`, `pro`, `sonnet`, or `opus`; and a **revision** is a `major.minor.patch` triple extracted from a model name. Missing minor and patch components compare as zero.

There are three ownership strata:

- `taxonomy/*.kdl` defines identity: class membership, product families, revision extraction, reviewed exact corrections, and suffix collapse.
- `classes/*.kdl` defines model-lineage truths: behavior inherent to a model line, optionally scoped to the providers or request adapters where the census established it.
- `providers/<id>.kdl` is a provider's entry: its catalog identity (default model, env keys, discovery wiring, optional authored seed rows — see [Provider catalog grammar](#provider-catalog-grammar)) plus its deployment contract: behavior imposed by the host and documented per-model residue that taxonomy cannot express exactly.
- `runtime/behavior.kdl` defines heuristics used before or outside exact model lookup: responses routing, API routes, quota tiers, plan requirements, model limits, roster exclusions, hosted defaults, pricing peers.
- `auth/<provider>.kdl` defines the provider's auth contract: display name, env-var fallback, credential storage/format, and the declarative login / refresh flow that `@oh-my-pi/pi-ai`'s registry engines interpret (see [Auth grammar](#auth-grammar)).

Do not move a statistically common provider behavior into a class file, or a lineage truth into a provider file. Absence is not evidence that a capability is stripped. Preserve comments that record census provenance, reviewed exceptions, and why a `models` residue remains.

Both grammars are KDL v2. Unknown nodes/directives and malformed value shapes are errors. Declaration and file order never break cascade ties.

## Regeneration and validation

```sh
cd packages/catalog
bun run gen:compat        # compiles rules/ → src/compat/rules.json (committed)
bun test test/compat-compile.test.ts test/compat-conformance.test.ts \
         test/compat-taxonomy.test.ts test/compat-cascade.test.ts test/compat-parity.test.ts
```

`compat-compile.test.ts` fails when `rules.json` drifts from the KDL sources; `compat-parity.test.ts` proves the engine reproduces every baked `models.json` compat/thinking value. Commit `rules.json` together with the KDL change.

## Taxonomy grammar

At a taxonomy document root, the only permitted nodes are `class`, `collapse`, and `discovery`; a source may contain multiple class nodes. Class names and override IDs must be unique across all bundled sources. Exactly one non-empty `collapse` definition is required across the inventory; at most one `discovery` definition may appear.

```kdl
class "anthropic" {
    namespace "anthropic" bounded=#true
    bounded "claude"

    family "sonnet" glob="*sonnet*"
    family "opus" glob="*opus*"

    revision prefix="claude-" anywhere=#true

    override id="reviewed-distill" provider="example-host" model="opaque-model" \
        logical="author/opaque-model" class="anthropic" family="opus" revision="4.6" \
        effort="high" thinking-variant=#true expires-at-ms=1799712000000 \
        rationale="Reviewed teacher lineage" provenance="frozen census case identity-01"
}
```

### Class membership matchers

Classification trims and lowercases the full model identifier. The **bare name** is the segment after its final `/`. Matcher tokens are also lowercased while parsing.

| Node                              | Rank | Match                                                                                                                             |
| --------------------------------- | ---: | --------------------------------------------------------------------------------------------------------------------------------- |
| `exact "token"`                   |    4 | The whole bare name equals `token`.                                                                                               |
| `bounded "token"`                 |    3 | The bare name equals `token`, or starts with it followed by `-`, `_`, `.`, `:`, or an ASCII digit.                                |
| `namespace "token"`               |    2 | A non-empty `/`-separated segment of the full identifier equals `token`.                                                          |
| `namespace "token" bounded=#true` |    2 | Split the full identifier on `/`, `.`, and `:`; a segment must satisfy the bounded rule above. This is the only matcher property. |
| `prefix "token"`                  |    1 | The bare name starts with `token`.                                                                                                |
| `glob "pattern"`                  |    0 | An anchored `*` wildcard match over the bare name. `*` spans any substring; all non-wildcard text remains anchored in order.      |

A class match is ranked by `(matcher-kind rank, token byte length)`. The greatest tuple wins. Equal tuples from different classes are an ambiguity error; source order is not a tiebreak. If nothing matches, classification returns class `unknown` with no family or revision.

### Product families

A family rule has one name, a required `glob` property, and an optional signed integer `priority` (default `0`):

```kdl
family "flash" glob="*flash*"
family "lite" glob="*flash-lite*" priority=10
```

The glob is anchored, ASCII-case-insensitive, and matched against the lowercased bare name. Matching families rank by `(priority, non-wildcard byte count in the glob)`. When equal-ranked family globs tie, a leading `class.` or `class:` namespace matching one of the selected class's tokens is removed and family matching is retried; a remaining tie is an ambiguity error. No match produces no family. Repeating rules for the same family ID is allowed, as in the checked-in `o-series` taxonomy.

### Revision extraction

A class may contain both forms:

```kdl
revision prefix="gemini-"
revision prefix="claude-" anywhere=#true
revision skip-bare "o1" "o3" "o4"
```

- `prefix=` adds a lowercased extraction prefix. Without `anywhere=#true`, it must begin the bare name. With it, the first occurrence may appear anywhere in the bare name.
- `collapsed=#true` reads two lone digits as major and minor, for hosts that drop the dot: `claude-opus-45` produces `4.5.0` and `gpt-52-codex` produces `5.2.0`. The digits must not be followed by another digit, a letter, or `.`, so `gpt-oss-20b` keeps no revision. Rules therefore match these ids by their real revision, with no separate two-digit ranges.
- Prefixes are tried in declaration order; the first matching prefix is used.
- `skip-bare` takes one or more bare names that intentionally carry no revision and overrides extraction.
- After removing or locating the prefix, extraction starts at the first ASCII digit. It reads at most three unsigned 8-bit numeric components separated by `.` or by `-` followed by a digit. Missing components become zero. Thus `claude-opus-4-6` produces `4.6.0`.

### Reviewed identity overrides

`override` has properties only and no child block. Required string properties are `id` (stable, globally unique review ID), `rationale`, and `provenance`, plus exactly one selector: `model` (exact bare identifier) or `glob` (anchored `*` wildcard over the bare identifier). Both selectors compare case-insensitively; namespace prefixes before the final `/` are ignored.

Optional properties are:

| Property           | Shape and meaning                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `provider`         | Exact provider key, compared case-insensitively. A matching provider-specific override wins over a provider-agnostic one. |
| `logical`          | Corrected logical model identifier.                                                                                       |
| `class`            | Corrected class ID; a non-empty string.                                                                                   |
| `family`           | Corrected product-family ID; a non-empty string.                                                                          |
| `revision`         | One to three unsigned 8-bit components separated by `.` or `-`.                                                           |
| `effort`           | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.                                                             |
| `thinking-variant` | Boolean marker for a separately exposed thinking sibling.                                                                 |
| `expires-at-ms`    | Non-negative Unix time in milliseconds. The override is inactive when the observation time is at or after this value.     |

The tuple `(provider, selector-kind, selector)` must also be unique, including provider-agnostic selectors. Active exact overrides take precedence over every glob. Within each selector kind, provider-scoped overrides precede provider-agnostic ones; matching globs rank by non-wildcard byte count. Equal-ranked globs are an ambiguity error, never resolved by declaration order. When no observation time is supplied, an expiring override remains active.

### Suffix collapse

The single collapse vocabulary has this grammar:

```kdl
collapse {
    thinking-suffix "-thinking"
    pair-token "thinking" "reasoning" "reasoner"
    effort-suffix "-minimal" tier="minimal"
    effort-suffix "-max" tier="max" except-bare-prefix="qwen"
    effort-lane-suffix "-fast" "cursor" bare-prefix="cursor-grok"
    effort-family "cursor" "gpt-5.6-luna"
    routing-variant-suffix "-wm" "openai-codex" "openai-codex-device"
    variant-family "devin" "claude-opus-5" name="Claude Opus 5" { /* reviewed routing */ }
    provider-alias "devin" "opus" "claude-opus-5"
}
```

`variant-family` declares one reviewed provider-scoped collapsed family: positional provider and logical id, `name=` display name, and a body of `members "a" "b" …` (wire ids in priority order), `route "<tier>" "<wire-id>"` per effort tier (`off` included), and optional `mode`, `efforts`, `default-level`, `default-member`, `retired-members`, `effort-budget "<tier>" <n>`, `requires-effort`, `suppress-when-off`, `no-thinking`, `preserve-absent-effort-routes`, and `extra-aliases`. A `{rev}` placeholder in the logical id makes the node a **template**: it is instantiated once per revision found in live ids (`gemini-{rev}-flash` matches `gemini-3.8-flash-low` → family `gemini-3.8-flash`), every wire id in the body and the `name=` carry the same placeholder, and an optional `revision=` constraint (`">=3.6"`) bounds the generations it applies to. A concrete family with the same instantiated id wins over the template. `provider-alias` maps one provider-scoped selector spelling onto a logical id without making it a family member.

`thinking-suffix` accepts one non-empty suffix and no properties. `pair-token` declares bounded (possibly infix) tokens naming the thinking sibling of a live bare twin (`sonar-reasoning-pro` beside `sonar-pro`); it drives thinking-pair derivation only — never identity suffix collapse — and negated `no-`/`non-` forms never match. `effort-suffix` additionally requires `tier` with one of the effort values above, and may have `except-bare-prefix`. `routing-variant-suffix` takes one non-empty suffix followed by one or more provider IDs: a wire identifier carrying the suffix on one of those providers is a **routing variant** of its plain identifier — discovery derives base-model metadata from the plain bundled SKU while keeping the suffixed wire identifier for requests; routing variants never participate in effort collapse. `effort-lane-suffix` takes one non-empty lane suffix followed by one or more provider IDs, plus an optional `bare-prefix` gate: on a declared provider, an identifier ending in the lane suffix collapses the effort suffix wedged before the lane token while keeping the lane on the logical id. `effort-family` takes a provider, the canonical logical id, and zero or more exact aliases that fold onto it.

### Discovery vocabulary

```kdl
discovery {
    recover-canonical-params "gmi-cloud"
    borrow-responses-route "opencode-go" "opencode-zen"
    billing-variant-suffix "-free" "-contributor"
    trailing-marker "nitro" "fp8"
    reference-only-trailing-marker "search" "tee"
    frontier-fold-trailing-marker "tee"
    pro-reasoning-alias "openai" "gpt-5.6-luna" "gpt-5.6-sol" "gpt-5.6-terra"
    pro-reasoning-sweep "openai" "openai-codex"
    canonical-family-token "claude" "gemini" "gpt"
    wrapper-prefix "duo-chat-"
    synthetic-prefix "hf:"
    display-token "GLM" "DeepSeek" "MiniMax"
}
```

`recover-canonical-params` names providers whose runtime discovery recovers intrinsic base-model parameters from the bundled canonical reference index. `borrow-responses-route` declares sibling-gateway groups whose bundled catalogs hint the responses route; a provider may belong to at most one group. `responses-route-models` pins exact ids onto a provider's responses route. `billing-variant-suffix` declares suffixes (`-free`, `-contributor`) that share a transport with their base id; nothing else — pricing in particular — is derived from the base SKU.
`trailing-marker` declares routing/quantization markers (`[-:]<marker>$`) a reseller appends without changing model identity; `reference-only-trailing-marker` markers are stripped only when recovering bundled metadata for a proxied id or matching catalog metrics (`int`/`tps`), never during canonical coalescing. `frontier-fold-trailing-marker` names the reference-only markers, declared before it, whose routes the model frontier chart plots as the model they serve; these routes are separately priced, so a custom model's cost fallback never borrows a price across one. A reference-only marker left out (`search`) keeps its own point and still lends pricing. `pro-reasoning-alias` names the reviewed base ids the generator projects `-pro` reasoning aliases from, per provider; `pro-reasoning-sweep` names providers swept for stale generated aliases during regeneration.
`canonical-family-token` lists the vendor-lineage tokens that anchor generator-side canonical-family extraction and attached-version separator insertion (`gpt5` → `gpt-5`) — deliberately broader than the class taxonomy so open-weight lineages without a compat class still coalesce. `wrapper-prefix` and `synthetic-prefix` declare reseller wrapper (`duo-chat-`) and synthetic namespace (`hf:`) prefixes stripped during canonical candidate expansion; the candidate-generation and scoring algorithms stay in `scripts/equivalence.ts`, but every authored token they consume lives here.
`display-token` lists alphabetic brand tokens in their canonical spelling; `cleanModelName` rewrites every case variant bounded by non-letters in a display name (`Glm 5.3`, `deepseek-chat` → `GLM 5.3`, `DeepSeek-chat`), so bundled, discovered, and custom names agree.

## Cascade grammar

A cascade document starts with `class`, `provider`, or `on-api`. Root `on-api` declares a transport contract independent of model identity and provider name. Every selector adds a conjunct to the current rule. `on` scopes by deployment provider; `on-api` scopes by request adapter, including custom provider names. Axis directives may appear directly in any permitted scope, and nested selector blocks may appear alongside them.

```kdl
class "gemini" {
    on-api "google-generative-ai" {
        revision ">=3" {
            requires-skip-thought-signature #true
        }
    }
    on "google" "google-vertex" "openrouter" {
        family "flash" {
            revision ">=2.5 <3.8" {
                thinking-efforts "minimal" "low" "medium" "high"
            }
        }
    }
}
provider "openrouter" {
    thinking-format "openrouter"
    models "openai/o1:batch" "vendor/*-reasoning" priority=10 {
        thinking-requires-effort #true
    }
}
```

### Selectors and nesting

| Selector      | Form                                     | Matching semantics                                                                                                                                                                                                            |
| ------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `class`       | `class "id" { ... }`                     | Exact class ID. At document root it may contain `on`, `on-api`, `family`, `revision`, and `models`. Under `provider` it may contain `family`, `revision`, and `models`.                                                       |
| `provider`    | `provider "id" { ... }`                  | Exact provider ID. It is root-only and may contain `class`, `on-api`, and `models`.                                                                                                                                           |
| `on`          | `on "provider-a" "provider-b" { ... }`   | One or more provider IDs, combined as OR. It is allowed under a root `class`, and may contain `on-api` to conjoin an API scope plus `family`, `revision`, and `models`.                                                       |
| `on-api`      | `on-api "adapter-a" "adapter-b" { ... }` | One or more request adapter IDs, combined as OR. At document root it may contain `class` and `models`; under a root `class` (directly or nested inside `on`) or `provider` it may contain `family`, `revision`, and `models`. |
| `family`      | `family "id" { ... }`                    | Exact classified family ID. It may contain `revision` and `models`. A target with no family does not match.                                                                                                                   |
| `revision`    | `revision ">=2.5 <4" { ... }`            | A non-empty, whitespace-separated conjunction of comparisons. It may contain `models`. A target with no revision does not match.                                                                                              |
| `models`      | `models "id" "vendor/*" { ... }`         | One or more alternatives, combined as OR. It contains no nested selectors. `token="name"` matches an ASCII-case-insensitive token bounded by non-alphanumerics.                                                               |

Class, provider/`on`, `on-api`, and family values are compared exactly and case-sensitively to the structured resolve target. Revision operators are `>=`, `>`, `<=`, `<`, and `=`; operands have one to three dot-separated unsigned 8-bit components, omitted components zero.

An `on-api` nested inside `on` under a class requires both the selected provider and request adapter; values within each selector remain alternatives.

A `models` string without `*` is an exact, case-sensitive match against the provider-relative model identifier. A string containing `*` is an anchored, ASCII-case-insensitive wildcard match. Prefer taxonomy ranks; retain exact/glob lists only when they isolate the census member set exactly, and keep a `// residue:` comment explaining why ranks do not.

A row whose own id classifies as `unknown` but whose `requestModelId` does not resolves under the wire id: classification and `models` matching both use it, so the model the row sends gets its own rules.

`priority=N` is an optional signed integer property on the block that owns axis assignments. Its default is zero. Use it only to resolve an intentional equal-specificity overlap; do not use it to encode declaration order.

`buildDiscoveredModel(spec, providerType)` resolves the catalog `discovery-api` axis before materializing compatibility. It preserves the credential-bearing provider ID and records `providerType` as the backend used for provider selectors on subsequent rebuilds. Ordinary `buildModel` preserves its input API. This lets custom-named llama.cpp deployments reuse the same rules without model-specific discovery code.

### Axis vocabulary and value shapes

The directive vocabulary is closed and lives in **`src/compat/axes.ts`** — one table mapping each kebab-case directive to its resolved camelCase field, namespace (`wire` / `thinking` / `catalog`), value shape, applicable compat records, and (for enums) accepted values. The compiler rejects unknown directives and out-of-vocabulary values against that table; consult it rather than a duplicated table here.

The three value shapes are:

- **Scalar**: exactly one KDL boolean, integer, float, or string argument and no children. `#null` is rejected.
- **Array**: one or more scalar arguments and no children; it resolves to a JSON array. Axes marked `emptyArray` in `axes.ts` also accept a bare directive, which assigns an explicit empty list: bare `thinking-efforts` keeps a reasoning-capable deployment without selectable effort tiers off the effort dial.
- **Object**: no arguments and a child block, including an empty block. Child names are kebab-case: an axis-directive spelling compiles to its resolved axis key (`template-reasoning-effort` → `qwenTemplateReasoningEffort`), anything else converts mechanically (`input-threshold` → `inputThreshold`); camelCase names are a compile error. `extra-body` payloads (top-level or nested) are the exception — their child names are literal wire JSON keys copied verbatim (`enable_thinking`). Each child is either one scalar or another object; arrays are not representable inside an object payload.

A rule cannot assign the same resolved axis twice in one block.
One object axis carries a computed form: `long-context-cost` accepts either the absolute rates (`input-threshold` + `input`/`output`/`cache-read`/`cache-write`) or `input-threshold` + `multiplier` (with optional `input-threshold-inclusive`, and `output-multiplier` when the tier raises output by a different factor than the other legs), which derives the tier from the row's base price at build time, after `cost-patch` and `cost-fallback`, so the rule tracks upstream list-price updates (xAI's SuperGrok 200K tier). Rows without a token price carry no tier. An empty `long-context-cost {}` adds no tier; a more specific rule uses it to opt a host out of a broader rule's band (GitHub Copilot's Haiku 5.5 rows, whose long tier is the `-1m` sibling).

`cost-patch` and `cost-fallback` accept an optional `effective-rates` block of named dated cards, each with a distinct ISO UTC `effective-from` (`YYYY-MM-DDTHH:mm:ssZ` or with three fractional-second digits) and any of `input`/`output`/`cache-read`/`cache-write` as nonnegative rates; a malformed card fails `buildModel` rather than leaving the old price in force. A card overwrites those legs from its date: for `cost-patch` over whatever upstream reports, for `cost-fallback` only when it seeded the row. A patch may carry the dated cards alone, leaving the upstream price in place until the first one starts; pin the current price beside them when upstream may later report the new one, or a row built after that loses the earlier period (Gemini 4 Argon's 2026-12-01 list-price increase in [`classes/gemini.kdl`](classes/gemini.kdl) pins both). `buildModel` sets the row's legs to the card due when it is built, and compiles every price period into `ModelCost.timeBased.effectiveRates` (complete cards, long-context tier and cache-rate derivations included, with a leading card for the price before the first change) under a schedule with no peak windows and a 1x off-peak multiplier. Requests are therefore priced at the card in force when they were made, even on rows built before a change (bundles, caches, long sessions); price displays read `getEffectiveTokenCost`, which selects the same card, and such a schedule reports no peak/off-peak period. Rebuilding a row that already carries such a schedule (dynamic merges, overrides) starts from the card due at the rebuild, and Cursor lanes priced from a sibling slug's card keep that card's schedule, scaled by the lane's multiplier. Cards that leave the price unchanged (a fallback the upstream price outranks) add no schedule. A rule cannot combine these cards with `time-based-cost` `effective-rates`; it may add them to a recurring `time-based-cost` tariff without its own.

`context-window-authoritative #true` preserves a host's supplied context window through runtime model selection instead of applying inferred expansion or reference-price-tier caps. Explicit user context overrides still apply afterward. It applies to rows materialized through `buildModel` (discovery and regenerated bundles). See [`providers/stencil.kdl`](providers/stencil.kdl).

`tier-cache-follows-input #true` marks a host's long-context tier as billing cache reads and writes at the same multiple of its source row as input. GitHub Copilot discovery scales the cache legs `billing.token_prices` omits on a synthesized `-1m` row by that input ratio; a reported `cache_price` wins, and unmarked tiers carry the source row's cache legs unscaled. See [`providers/github-copilot.kdl`](providers/github-copilot.kdl).

`long-context-window-uncapped #true` keeps a model's `long-context-cost` tier from capping its runtime context window while extended context is off: the coding agent normally lowers the window to the tier's input threshold so compaction fires before a request crosses into premium pricing. Use it where the tier is an API-equivalent estimate on a subscription host (`xai-oauth`) or where the model is served at its full window regardless (GPT-5.4, except on GitHub Copilot). `buildModel` materializes it as `Model.longContextWindowUncapped`; explicit user context overrides still apply.

`thinking-effort-map` maps served efforts to wire values. An entry for an effort the ladder does not serve whose value is a served effort is an alias instead: clamping a request for that effort follows it rather than stepping down to the next lower tier (Refuseless sends `medium` to `high` on its `low|high|max` ladder). `thinking-effort-aliases` holds aliases only: its entries for efforts a ladder serves are ignored, so a lineage rule can fold unserved efforts without rewriting a host's published ladder (DeepSeek V4 folds `medium`/`xhigh` into `high`). `reasoning-effort-map` entries never alias.

`max-tokens-fallback` seeds `maxTokens` only when the row reports none, and `max-tokens-ceiling` lowers a larger reported `maxTokens` to the host's output cap (an unknown budget stays unknown unless a fallback seeded it). Both apply in `buildModel` after `limits-patch`, so discovery mappers pass upstream output budgets through verbatim. See the Kimi rules in [`providers/fireworks.kdl`](providers/fireworks.kdl).

`inline-image-byte-budget` caps retained base64 image characters for a deployment's request body. It leaves room for tool schemas and text beneath the provider's body-size limit; the coding agent reads it through `resolveInlineImageByteBudget` before sending live history, and snapcompact gives its archive frames half of it (`frameDataBytesBudget`). The budget applies only while the request reaches the host the rules describe (the Anthropic API, first-party OpenAI, the Codex backend at its default URL, or DeepSeek's API), which callers decide with pi-ai's `reachesBudgetedHost`: `compat.officialEndpoint` for the configured `baseUrl`, and for first-party Anthropic models also the `ANTHROPIC_BASE_URL` or Foundry `FOUNDRY_BASE_URL` reroute applied at request time. A custom or rerouted endpoint imposes its own body limit.

`request-body-byte-limit` is the largest request body the host accepts (Anthropic's Messages API: 128,000,000 bytes), under the same gate. Where it is set, the byte clamp also keeps inline images within what the request's other serialized bytes leave of the limit, and keeps the inline images of the newest user message and then of the newest image-bearing tool result even past `inline-image-byte-budget`, each only while the kept images fit the limit less the request's other serialized bytes, and evicts older images instead; read through `resolveRequestBodyByteLimit`.

`native-tool-calls #true` says the provider's own endpoint supports native tool calls. A call its models write as text is then never run or offered to the user, whatever `tools.textToolCalls` says. It holds only for requests to that endpoint (see `isCatalogEndpointUrl`); a custom `baseUrl` counts as an unknown host.

`audio-input` describes what a wire API takes as one inline recording: accepted `formats` and the `transcode` order for the rest (comma-separated short names), plus optional `max-duration-sec` and `max-encoded-bytes` (`data:<mime>;base64,…` characters). It is a property of the API, so it applies on any host. The coding agent reads it through `resolveAudioInputRule`; an `openai-audio-formats` list takes precedence.

`inline-media-byte-budget` is the most base64 characters of inline audio and video one request may carry (Google AI Ultra: 94,371,840), under the same gate. The coding agent reads it through `resolveInlineMediaByteBudget` for the size of one clip and of all clips in a request; unassigned hosts get its default of 20 MiB.

`media-upload-byte-limit` is the largest audio or video file, in raw bytes, uploaded to the host's file store when it does not fit inline (Gemini Files API: 104,857,600), under the same gate. The coding agent reads it through `resolveMediaUploadByteLimit`.

`catalog-endpoint-budgets #true` makes these host budgets apply whenever a request reaches the provider's own catalog endpoint (an unset `baseUrl`, or an `endpoint-hosts` host; see `isCatalogEndpointUrl`), for a hosted gateway whose compat names no official endpoint, or a first-party provider such as DeepSeek whose `openai-completions` compat resolves no `officialEndpoint`. Unassigned, they apply only on the official endpoint.

`image-count-budget` is the most images one request may carry, archive frames, screenshots and imaged tool results combined. The coding agent reads it through `resolveImageCountBudget`, drops the oldest images past it, and caps snapcompact frames at it; unassigned hosts get a floor of 5. `official-image-count-budget` replaces it while the request reaches the host the rules describe (same gate as `inline-image-byte-budget`), for limits established on the host's own endpoint (Anthropic: 600, 100 on 200k-window models; Codex: 2,000; DeepSeek: 600); a custom or rerouted endpoint keeps `image-count-budget` (Anthropic 90, Codex 200, DeepSeek 5).

`decoded-audio-byte-budget` is the most decoded audio one request may carry, across every recording in context (earlier turns, tool results, replayed native history and `video_read` soundtracks included), and `decoded-audio-bytes-per-second` is what one second of any recording costs against it. They are a model-lineage truth, set in `classes/` beside the audio input they bound and not gated on the host, since the model's audio decoder enforces them behind any proxy; OpenAI's are declared for its Responses APIs (OpenAI, Codex, Azure), where `input_audio` is sent. The coding agent reads both through `resolveDecodedAudioBudget` and drops the oldest recordings past the budget, in `images.evictionStep` steps, replacing each with a note naming its source where it has one; models without audio input ignore them. Every bundled Responses model with audio input must resolve both (`compat-conformance.test.ts`). OpenAI: 60 MiB against the documented 64 MiB, at 48,000 bytes per second (each recording counts as 24 kHz mono 16-bit PCM whatever its rate and channels, measured on Codex).

`endpoint-hosts` lists the HTTPS hostnames a provider serves besides its bundled base URL's host, such as Copilot's per-plan `api.<plan>.githubcopilot.com` hosts. That host plus these define the provider's own endpoint (`isCatalogEndpointUrl`), which separates first-party traffic from a custom model or provider override that keeps a catalog provider id but points `baseUrl` at a gateway, proxy, or local server. Connection prewarming and request compression act only on the provider's own endpoint.

`request-encodings` lists the `Content-Encoding`s (`zstd`, `gzip`) a provider's own endpoint decodes on request bodies, most preferred first; pi-ai's `wrapFetchForRequestCompression` reads them through `resolveRequestCompression` and compresses bodies of 1 KiB or more. A proxy, relay, or `ANTHROPIC_BASE_URL` reroute never receives bytes it cannot read. `request-encoding-rejection` is a regular expression for the JSON 400/415 error body the host returns when it cannot decode the body; unassigned, every JSON 400/415 is re-checked with an uncompressed resend. A 400/403/415 whose body is not JSON (empty included) is presumed to come from a proxy in front of the host, such as a TLS-inspecting gateway that refuses compressed uploads, and is re-checked either way, until the uncompressed resend draws the same status from that host. A rejected encoding is dropped for that host only after the uncompressed resend succeeds. Assign them only from a live probe of every endpoint host: a compressed body, the same plain JSON mislabeled as compressed (a decoding host must reject it), and a real request.

`judgment-questions-max` is the most questions one System One judgment request may carry (razorback16/openjev: 256; Cloudflare Clef on Workers AI and through OpenRouter Decisions: 64; Ollama: 64; unidentified `*openjev*` deployments: 16). The coding agent reads it through `resolveJudgmentQuestionsMax` and `NativeJudge` splits larger requests into parallel chunks; unassigned means the endpoint takes any batch size. [`providers/judgment-questions.kdl`](providers/judgment-questions.kdl) lists the servers verified uncapped or not isolatable.

`judgment-base-path` is the path a deployment serves a native judgment API under, between the request base URL and the wire's own route (GitHub Copilot's OpenAI Decisions route: `/v1`, since the wire posts `/decisions` and Copilot's rows keep the path-less host discovery used). `NativeJudge` appends it per attempt, after provider overrides and the credential's own host apply, through `resolveJudgmentBasePath`, so a provider `baseUrl` override names the deployment's root, not its `/v1` base; unassigned means the wire's route sits directly under the base URL.

`judgment-image-input` assigns model-specific native judgment image bounds, read through `resolveJudgmentImageInput`. Its object accepts `mime-types` as a comma-separated lowercase MIME list and positive integer `max-count`, `max-bytes`, `max-total-bytes`, `min-pixels`, `max-pixels`, `min-side`, and `max-side`; byte limits count decoded data. `NativeJudge` enforces these alongside its wire's encoding constraints without resizing, and candidate filtering skips models whose bounds reject the images. Unassigned adds no model-specific bounds. The Jev selectors in [`providers/typesafe.kdl`](providers/typesafe.kdl) and [`providers/openrouter.kdl`](providers/openrouter.kdl) own Jev's limits rather than imposing them on every model using those APIs.

`prompt-cache-lookback` is how many block positions back from a cache breakpoint the model's prompt cache looks for an earlier request's entry (Claude: 20, counting the breakpoint; a run of consecutive `tool_use` or `tool_result` blocks is one position). The coding agent reads it through `resolvePromptCacheLookback` and keeps warm-cache tool-result pruning inside the window; unassigned means no known bound.

`prompt-cache-refresh` names how a provider's endpoint refreshes a prompt-cache entry without a real reply. `"prewarm"`: a `max_tokens: 0` request reads the prompt, writes or refreshes the cache at its breakpoints, and returns usage with empty content and no output billed (Anthropic; rejected with streaming, budget thinking, forced `tool_choice`, and structured outputs); only the provider's own endpoint qualifies, a custom `baseUrl` reusing the provider id does not. `"replay"`: re-send with the wire API's minimum output cap (16 tokens on Responses, one on Messages or Bedrock Converse), read to its terminal usage; any base URL qualifies. The coding agent's cache warmer reads it through `promptCacheRefresh`. Unassigned means no refresh: the entry expires.

`remote-image-urls #false` marks a provider that rejects remote https image URLs and accepts only inline base64 data URLs. The coding agent's image broker reads it through `rejectsRemoteImageUrls` and never attaches mirror URLs for that provider. Unassigned means the API shape decides.

`prompt-cache-persistent #true` marks a provider whose own endpoint keeps prompt-cache entries indefinitely (logged-in Codex accounts). The coding agent reads it through `isPromptCachePersistent` and skips idle compaction, which would only discard a prefix that stays warm; a custom `baseUrl` reusing the provider id does not qualify. Unassigned means entries expire.

`side-turn-cache` declares when a forked `:side:` turn shares the live conversation's prompt cache (`"always"`, `"turn-end"`, or `"never"`; unassigned defaults to `"always"`). Read through `compat/side-turn-cache.ts` (`resolveSideTurnCache`, `canCacheMidTurnSideTurn`, `canCacheTurnEndSideTurn`). `"turn-end"` gates mid-turn automatic forks (`title-fork`, completion probes, speculative/bridge `handoff`); `"never"` additionally gates turn-end automatic forks (composer/precise predictions, idle recaps, idle-timer `handoff`). User-explicit turns (`/btw`, `/omfg`) are unaffected.

`handoff-session "live"` runs a blocking threshold `handoff` between turns on the conversation's own session id instead of a `:side:` fork, so it reads the warm prefix even under `side-turn-cache "never"`. omp's transcript always wins: the handoff turn never joins later requests, and it may be cancelled mid-reply. Assign it only to a host that compares each request's `context` with the conversation it holds and rebuilds from `context` when they differ; a host that appends blindly would keep a turn omp does not have. The host must also enforce `toolChoice: "none"`. omp sends a live handoff once, without retries. Mid-turn, speculative, idle-timer, and manual handoffs always fork. Unassigned means `"fork"`. Read through `compat/side-turn-cache.ts` (`assignedHandoffSession`, `canCacheTurnEndHandoff`).

`shared-prompt-cache #true` marks a lane that rewards routing related requests under one shared prompt-cache key instead of each conversation's own identity. Missing or `#false` keeps per-conversation routing. Two consumers read it against the model each request actually sends (primary turns, handoff, side requests, and remote compaction under its `remoteCompaction.api`/`model` override):

- The coding agent gives a Task child the derived sibling key `<parent cache key>:<agent>` only on opted-in models; an explicit key (`--prompt-cache-key`, an SDK key, or a full fork's inherited key) always wins. The candidate is persisted on the session header at its first eligible request and survives full forks, `/tan`, and reopening; new and partial sessions discard it.
- OpenCode Go (`providerType ?? provider` is `opencode-go`) sends any explicit prompt-cache key as `x-opencode-session`, so siblings, forks, and their parent share one gateway cache. Without an explicit key the header keeps the conversation id. Credentials and response state stay per conversation.

Opted in: Muse Code `muse-spark-1.3`, `muse-spark-1.3-contributor`, and the four Wonder variants over `openai-responses` (Meta documents shared-prefix `prompt_cache_key` routing; sibling reuse measured on Spark 1.3 Contributor). OpenCode Go `muse-spark-1.3-contributor`, `muse-spark-1.2-contributor`, `gpt-5.6-luna`, `gpt-6-luna`, and `grok-4.6` over `openai-responses`, and `deepseek-v4-pro` and `omen-alpha` over `openai-completions`. A Go lane qualifies only when a cold / different-family / same-family probe warms on the repeated key and stays cold under the different key; [`providers/opencode-go.kdl`](providers/opencode-go.kdl) records the per-lane tallies and the lanes that warmed under any key (and so gain nothing). The standard Go `muse-spark-1.3`/`1.2` ids stay off: the gateway answers "Model is unavailable". Custom providers opt in only by declaring a matching `providerType`.

`kimi-code-endpoint #true` marks a Kimi Code managed `/coding/v1` deployment (declared at the provider root of [`providers/kimi-code.kdl`](providers/kimi-code.kdl) and [`providers/kimi-code-global.kdl`](providers/kimi-code-global.kdl)). The AI runtime reads it through `isKimiCodeEndpoint` and routes these streams through the dedicated Kimi stream dispatcher, prepends the shared Kimi CLI client headers on the OpenAI-completions transport, and sends the shared prompt-cache affinity identity on the Anthropic transport so both transports warm one cache. The provider's regional base URL and its override env name come from the same files' `base-url` node via `providerBaseUrl` / `providerBaseUrlEnv`; consumers keep env override resolution and any gateway/proxy-specific behavior in code. Unassigned keeps generic dispatch.

`image-max-edge` is the longest image edge, in pixels, a host passes to the model; it downscales larger images to fit first (Cursor: 1024 for Claude and GPT). Snapcompact reads it through `resolveImageMaxEdge` and renders frames no wider, so their glyphs reach the model at the size they were drawn; unassigned means the host keeps the image's size.

`snapcompact-variant`, `snapcompact-frame-size`, and `snapcompact-dense-max-frame-size` set the frames a reader's snapcompact archive is drawn in: the grid (one of the `SHAPE_VARIANTS` names in `@oh-my-pi/snapcompact`), for a resolution tier that reads larger frames at no extra cost their edge in pixels, and the largest edge at which foveated middle frames may step down to the wire family's dense grid (`8on16-bw`). Snapcompact reads them through `resolveSnapcompactVariant`, `resolveSnapcompactFrameSize`, and `resolveSnapcompactDenseMaxFrameSize`. Lineage rules live in `classes/*.kdl`; [`providers/snapcompact-shape.kdl`](providers/snapcompact-shape.kdl) holds the residue. Unassigned: the wire API's grid at its own size (and its dense companion at any frame size); frames never exceed `image-max-edge`. A model's configured `snapcompactShape` overrides `snapcompact-variant` and `snapcompact-frame-size`, and an explicit setting overrides both; `snapcompact-dense-max-frame-size` still governs whether foveated middle frames step down at the resulting edge.

`snapcompact-image-reads #true` opts a reader in to getting a fresh `read` result as snapcompact frames when `snapcompact.toolResults` is on; `"catalog-endpoint"` restricts that opt-in to direct requests against the provider's own catalog endpoint (`isCatalogEndpointUrl`, excluding `transport: "pi-native"`). Frames collapse whitespace, so snapcompact draws each row's leading indentation as a count bracket (`[»2]`, `[·4]`) and keeps the `[path#TAG]` header as text beside them. On 3–4 frame reads Opus 5.5 then made exact first edits from frames within one of text (38 vs 39 of 40), so Opus 5.5+ opts in class-wide ([`classes/anthropic.kdl`](classes/anthropic.kdl)); Sonnet 5.5 (37 vs 40) and Haiku 5.5 (35 vs 40) still miscounted deep tab indents. Google AI Ultra Gemini 4 Carbon (`google-interactions`) opts in with `"catalog-endpoint"` ([`classes/gemini.kdl`](classes/gemini.kdl)): 77/80 vs 79/80 exact first edits at 2048px with 82.6% fewer input tokens. Unassigned: `read` results stay text; other tools' results are imaged either way.

`snapcompact-text-archive #true` gives a reader its snapcompact archive's kept text in place of the frames, the view a reader without image input gets, and its own snapcompact compaction sizes the archive by that text. DeepSeek V4.1 Flash bills images by area and cannot read 8px glyphs, so no frame layout matched its text recall at fewer tokens; it opts in on every host, as does the V4.1 Flash DeepSeek's API serves under its V4.0 ids ([`classes/deepseek.kdl`](classes/deepseek.kdl)). Gemini 3.5 Flash-Lite (`family "lite"`, `revision ">=3.5 <3.6"`) also opts in class-wide ([`classes/gemini.kdl`](classes/gemini.kdl)): on Google AI Ultra real archives its recall collapsed on frames (`0.019` at 2048px, `0.310` even at 1568px with high thinking and ultra-high media resolution, `0.000` on exact identifiers) versus `0.835` (`1.000` on exact identifiers) as plain text. Other images it is sent stay images. Unassigned: frames.

### Time-based pricing

The catalog object axis `time-based-cost` materializes into `ModelCost.timeBased`. It uses **named child objects**, not KDL arrays or repeated anonymous windows. For example, inside a matching provider/model scope:

```kdl
time-based-cost {
    off-peak-multiplier 0.5
    peak-windows {
        morning {
            weekdays "1,2,3,4,5"
            start-minute 60
            end-minute 240
        }
        afternoon {
            weekdays "1,2,3,4,5"
            start-minute 360
            end-minute 600
        }
    }
    effective-rates {
        flash-pricing {
            effective-from "2026-09-14T04:00:00Z"
            input 0.30
            output 1.20
            cache-read 0.006
            cache-write 0
        }
    }
}
```

`morning`, `afternoon`, and `flash-pricing` are arbitrary unique object names, discarded when the payload is normalized into arrays. `weekdays` is a comma-separated string of distinct UTC weekday numbers (`0` = Sunday through `6` = Saturday), without spaces. Each window has integer minutes with `0 <= start-minute < end-minute <= 1440`; its start is inclusive and end exclusive. Split overnight windows across days. Outside the union of peak windows, the nonnegative `off-peak-multiplier` applies to token costs.

`effective-rates` is optional. Each entry requires a distinct valid ISO UTC `effective-from` (`YYYY-MM-DDTHH:mm:ssZ` or with three fractional-second digits) and all four nonnegative per-million-token rates. The latest entry at or before the request timestamp replaces the entire base card; before the first entry, the base card applies. An entry may contain a `long-context` object with `input-threshold`, optional `input-threshold-inclusive`, and all four absolute rates. Effective rates do not inherit the base card's long-context tier. Selection order is effective card, context tier, then tariff multiplier.

The recurring schedule and dated DeepSeek transition above come from [DeepSeek's official pricing](https://api-docs.deepseek.com/quick_start/pricing); see `providers/deepseek.kdl` for the complete rules and [the catalog API](../../../README.md#cost-calculation) for timestamp semantics. This is catalog policy metadata, not a supported schedule syntax for the coding agent's `models.yml`.

### Precedence and ambiguity

Rules resolve independently per axis. A matching rule is ranked by:

```text
(model-selector exactness, constrained-dimension count, priority)
```

The tuple is compared lexicographically, greatest first:

- model exactness is `2` when any matching `models` selector is exact, `1` when the best matching selector is a glob or token, and `0` when the rule has no `models` selector;
- dimension count is the number of present dimensions among class, provider/`on`, API/`on-api`, family, revision, and models;
- priority is the local block's `priority`, defaulting to `0`.

The highest-ranked matching assignment wins for that axis. Two distinct rules that tie on all three components and assign the same axis are an ambiguity error even if their values are equal. File and declaration order never resolve the tie; add an explicit priority only after confirming the overlap is intentional.

### Capability gating

Wire axes are considered for every matching target. Thinking axes require `reasoning`, except that an exact model selector declaring `thinking-efforts` opens the gate for reviewed corrections. A winning `thinking-upgrade-neutral #true` scoped to a recognized class, family, revision, or model selector also opens it when a matching effort ladder exists; provider-wide opt-in alone does not. Materializing a neutral spec as reasoning-capable requires that opt-in and no explicit thinking vocabulary. A winning `thinking-unverified #true` (scoped `class "unknown"` on hosts whose model list carries no capability metadata) instead offers an unclassified neutral spec its ladder as `ThinkingConfig.unverified`: off until the user picks an effort, and sent as non-reasoning without one; it never changes compat. Family and revision selectors never match targets missing that rank. An unmatched target resolves to empty maps; the cascade does not infer negative capabilities from absence.

## Runtime behavior grammar

`runtime/behavior.kdl` has one root `behavior` node. Child node kinds (all optional, strict shapes):

```kdl
behavior {
    openai-responses-heuristic {
        include-prefix "gpt-" "o1"
        exclude-prefix "whisper-"
        exclude-substring "embedding"
    }
    model-operations provider="openai" { exact "o3"; prefix "gpt-"; operation "generate_image" }
    cursor-effort family-marker="gpt-" { tier "minimal" "low" "medium" "high" "xhigh" "max" }
    cursor-model-parameter model="composer-2.5" id="fast" value="false"
    quota-tiers provider="openai-codex" {
        tier "spark" "gpt-5.3-codex-spark"
        fallback "chat" substring="gpt-"
    }
    hosted-default provider="zai-search" model="glm-4.7"
    spotlight-models "whiskers-latest" "whiskers-1.0.0"  // /v1/spotlight wire ids, default first
    api-routes provider="cloudflare-ai-gateway" {
        route "anthropic-messages" prefix="anthropic/" strip-prefix=#true
        route "openai-completions" prefix="openai/" strip-prefix=#true
    }
    model-limits provider="github-copilot" { limits "gpt-5.6" context=272000 max-tokens=128000 }
    exclude-discovery-modes "embedding" "moderation" provider="litellm"
    exclude-models provider="nanogpt" substring="embed" substring="tts"
    plan-requirement provider="openai-codex" { tier "pro" substring="-spark" }
    retry-reset-timezone provider="zhipu-coding-plan" base-url="https://open.bigmodel.cn/api/coding/paas/v4" offset="+08:00"
    pricing-peer provider="xai-oauth" peers="xai" {
        alias "grok-4.20-multi-agent-0309" peer-id="grok-4.20-multi-agent-beta-latest"
    }
    role-defaults "smol" {
        model "claude-haiku-5-5"
        model "openai-codex/gpt-5.3-codex-spark"
    }
}
```

`retry-reset-timezone` matches the provider ID first; `base-url` also applies its offset to custom IDs using the same upstream endpoint. An explicit timezone in the response overrides either assumption.

`exclude-discovery-modes` takes one or more exact, case-sensitive upstream mode strings plus `provider=`; discovery mappers preserve missing, malformed, and unknown modes unless the provider policy explicitly lists them. Matcher properties on `route` / `exclude-models` / `tier` nodes are `exact=` / `prefix=` / `substring=` / `glob=`, repeatable. `strip-prefix=#true` on a prefix route strips the matched prefix off the wire id. Values are copied verbatim from the TS constants they replaced; runtime accessors live in `src/compat/behavior.ts`.

`model-tokenizer "<family>" "<id>" …` assigns a raw-text tokenizer to exact wire IDs, compared case-insensitively after the last `/`. A nested gateway prefix does not change the tokenizer, but an unlisted variant or rolling alias does not inherit it. `ModelSpec.tokenizer` takes precedence, followed by `requestModelId` when it differs from the catalog ID.

`role-defaults "<role>"` declares one agent role's built-in default model selector chain, one `model "<selector>"` child per entry, most preferred first. Selectors are copied verbatim (`provider/id`, bare ids, fuzzy fragments such as `-mini`, and `@role` references); duplicates within a role and repeated roles are compile errors. `roleDefaultModels()` returns every chain keyed by role in declaration order.

## Auth grammar

Every provider has exactly one `auth "<id>" { … }` node under `auth/`; `auth/_order.kdl` holds a single `login-order "id" …` node pinning the `/login` roster order (every provider with a `login` and `show-in-login-list` unset/true must appear; providers without a login sort alphabetically after it) and the `login-group` menus described below. Runtime accessors live in `src/compat/auth.ts`. Every catalog provider (a `providers/<id>.kdl` with `default-model`) needs an auth node; `gen:compat` rejects one without.

```kdl
auth "anthropic" {
    name "Anthropic (Claude Pro/Max)"
    env hook="anthropic-foundry"                 // or: env "ANTHROPIC_OAUTH_TOKEN" "ANTHROPIC_API_KEY"
    login "oauth-code" {
        client-id "OWQxYzI1…" encoding="base64"  // env="VAR" adds an override; child `env "A" "B"` an ordered list
        base-url "https://api.example" { env "X_BASE_URL" }      // optional; `{base}` placeholder (API origin)
        auth-url "https://auth.example" { env "X_AUTH_URL" }     // optional; `{auth}` placeholder for authorize/token/userinfo
        authorize-url "https://claude.ai/oauth/authorize"
        scopes "org:create_api_key" "user:profile"      // separator=" " default
        pkce #true
        state "hex"                              // hex | uuid | none
        authorize-params { code "true" }         // standard=#false drops client_id/response_type/redirect_uri/scope/PKCE/state
        instructions "Complete login in your browser…"
        callback port=54545 path="/callback" hostname="localhost" redirect-uri="…" redirect-uri-env="VAR" port-fallback=#true fallback-port=54546 manual-only=#false native-scheme=#false   // fallback-port: a second registered port tried when `port` is busy
        token url="https://api.anthropic.com/v1/oauth/token" body="json" { params { state "{state}" } headers { X "y" } }
        credential {
            access "access_token"                // dot path; `claim="a|b"` reads JWT claims; `literal="…"` pins a value
            refresh "refresh_token"
            expires "seconds" path="expires_in" from="created_at" skew-ms=300000 fallback-ms=3600000   // or `expires "jwt" fallback-ms=N` / `expires "timestamp" path="expire_time"` (RFC 3339) / `expires "never"`
            refresh-expires-in "refresh_token_expires_in"   // seconds until the refresh token ends → `refreshExpires`
            email "account.email_address"        // also account-id, org-id, org-name, project-id, api-endpoint, enterprise-url, scope
        }
        userinfo url="https://…/userinfo" email="email" account-id="sub"
        after-exchange hook="anthropic-identity"
        paste-key prefix="sk-or-" validate-url="https://…"   // manual input starting with prefix is an API key
    }
    refresh {                                   // or `refresh "none"` / `refresh hook="name"` (optionally `{ window-ms … }`)
        token url="…" body="json" { headers { User-Agent "…" } }   // defaults to the login token request
        require "projectId"
        scopes "user:profile" "user:inference"   // sent space-joined as `scope`; a 400 `invalid_scope` retries once without it
        window-ms 300000                         // renew this close to expiry (default 60000)
        dead-grant "invalid_grant" except-description="account_on_hold"   // only 400/401 refusals with these codes disable the login
        credential { … }                        // defaults to the login map
        after-refresh hook="…"
    }
    store-as "openai-codex"                      // persist under another provider id
    callback-port 54545                          // defaults to the oauth-code callback port
    paste-code #true                             // defaults to #true for oauth-code logins
    device-bound #true                           // logins need a key only this machine holds: kept out of the auth broker
    sign-out hook="name" label="Disconnect Acme Account" // revokes the grant upstream; label adds a separate disconnect action
    api-key-format "structured"                  // bearer (default) | structured (JSON credential as API key)
    expiry "jwt-or-never"                        // session-JWT expiry policy
    result "api-key"                             // OAuth login persists only credentials.access as a plain API key
    allows-missing-api-key #true
    org-scoped-identity #true                   // qualify credential/report identity by org (one email can have multiple subscriptions)
    oauth-token-env "PROVIDER_OAUTH_TOKEN"      // dedicated OAuth bearer env vars, excluding borrowed API-key aliases in provider env
    native-auth-api "bedrock-converse-stream"     // provider transport resolves auth; scan plans pin this API without secrets
    available #false
    show-in-login-list #false
    listed-from "2026-12-02T18:00:00Z"           // login pickers leave it out until this ISO UTC instant
    disabled "Why it is paused, shown to users" from="2026-12-18T00:00:00Z" // turns the provider off: no login, no credential reaches it; from= optional
    login-warning "Account risk to accept"       // a new login asks the user to type "yes" first
    logo "acme"                                  // show another provider's brand logo (regional or alternate deployment)
    connected-name "Acme Pro plan"               // display label override; unlinked sign-in prompts still use `name`
    active-notice "Using your Acme Pro plan"     // transcript line when a session starts using one of the provider's models
    login-notice "Requests follow Acme's terms"  // shown once after each successful sign-in
    manage-url "https://acme.example/apps" label="Acme Account Connections" // the host page for managing this app's access
    required-scope "acme.inference"              // a login without this scope stays signed in with the provider off
}
```

`org-scoped-identity #true` keeps credentials and usage reports for different organizations separate even when they share an email; absent or `#false` uses ordinary account identity. `oauth-token-env` takes one or more ordered, non-empty env names carrying this provider's own OAuth bearer. When present, availability ignores other provider-env aliases, and usage probes accept only stored OAuth credentials or the first set bearer from that list; absent providers keep the ordinary API-key env behavior.

`login-subscription #true` marks login-sourced API keys as subscription billing, leaving pasted and environment keys metered; absent or `#false` keeps all API keys metered.

`max-in-flight <n>` declares the plan's concurrent LLM request cap, per credential. Hosts treat it as a ceiling: a `providers.maxInFlightRequests` entry may lower it but never raise it. A declared cap becomes the default limit in a credential-scoped lane through the configured slot broker, on the same best-effort path as ordinary limits: with no broker, or a lost one, the request still dispatches under this process's own lane. A gateway rejection of over-limit concurrency is the backstop; the client does not claim to guarantee the cap. Absent keeps the ordinary broker/local fallback.

`disabled "<reason>"` turns a provider off without removing its code or anyone's stored credentials: it leaves the built-in login roster, `login` and token refresh refuse it, usage probes skip it, and no key source (runtime, `models.yml`, stored, broker, env) resolves for it, so nothing calls the provider; a request names the reason. An optional `from="<instant>"` (same ISO UTC form as `listed-from`) schedules the pause: the provider works as usual until that instant, then turns off in running sessions too — loaded credential pools refilter on their next read. Use it for announced shutdowns. An extension that registers its own OAuth login under the paused id takes the id back, since that is the end user's choice, as does listing the id in the coding agent's `auth.unpausedProviders` setting (`setUnpausedProviders` in `@oh-my-pi/pi-ai/oauth`). Delete the line to turn it back on for everyone — stored logins come back as they were.

`login-warning "<text>"` keeps a provider usable but makes every new login accept a risk first: the login list marks it "(at your own risk)", and `login` shows the text and starts the flow only after the user types `yes`; any other answer or a cancel stores nothing. Stored logins, token refresh and requests are not asked again. An extension that registers its own OAuth login under the id owns that prompt instead.

`listed-from "<instant>"` (ISO UTC, `YYYY-MM-DDTHH:mm:ssZ` or with three fractional-second digits) holds a launch: until that instant the provider is left out of every login picker — `/login`, setup, `omp login`, `omp auth-broker login`/`list` and RPC `get_login_providers`. A machine that already holds a login for it lists it as before. Nothing else waits: `/login <id>` still reaches it, and stored logins, token refresh, requests and `/logout` work as usual. An extension that registers its own OAuth login under the id is listed at once. A login group left with one listed member shows that member in its place.

`login-group "<id>" "<id>" … title="<menu title>" label="<row label>"` in `auth/_order.kdl` puts one vendor's sign-in methods, regions and plans under one row of the interactive picker, placed where the first member sits in `login-order`; opening it lists the members in the order given under `title`. The row shows the first member's logo and the first configured member's credential state. Members must have a listed login and belong to one group; a group needs two. A linked member uses its provider display label; before sign-in it uses `name`. A group left with one listed member shows that member in its place.

`logo "<provider id>"` makes the provider show another provider's brand logo wherever provider marks appear (pickers, the composer chip, notices), for a regional or alternate deployment whose own id has no logo (`kimi-code-global` → `kimi-code`, `siliconflow-cn` → `siliconflow`). Absent, the provider's own id names its logo.

Provider displays — login success lines, model picker provider scopes, logout and account rows, usage and status output — use `connected-name "<text>"` when set, then the auth `name`, then the provider id verbatim if no auth entry exists. Set `connected-name` only when `name` includes sign-in details that do not belong in the display label. Sign-in prompts for unlinked accounts still use `name`.

`active-notice "<text>"` adds one dim transcript line, `<text> · <model name>`, when the session switches to one of the provider's models or first runs a turn on one; it shows once per model per session.

`login-notice "<text>"` adds a warning-toned line under the login success line. `manage-url "<url>" label="<text>"` is the host's page where the user turns the app's access on or off; `label` is optional. Login output links it, and the model picker can open it. A `label` on `sign-out hook="…"` tells the account picker to offer two distinct actions: signing out on this device (without running the hook) and disconnecting the account (running the hook and removing the stored login). The same picker links to `manage-url`. Without a sign-out label, the existing sign-out action still runs the hook when present. `required-scope "<scope>"` names the OAuth scope a login must hold to serve requests; a login whose granted `scope` lacks it stays signed in, but the provider appears off.

Login kinds:

- `login "api-key" { auth-url "…"; instructions "…"; prompt "…" placeholder="…"; empty-fallback "…"; normalize "strip-bearer"; validate … }` — `validate "chat-completions" base-url= model= tolerate-model-denied= max-tokens-field= max-tokens=`, `validate "anthropic-messages" base-url= model=`, `validate "systemone" url= model=`, or `validate "models-endpoint" url= model= base-url-env= base-url-path= base-url-append= headers-hook=` (`model=` requires that id in the response roster, proving plan entitlement; `base-url-path`, default `/models`, is appended to the `base-url-env` value and needs it; `base-url-append` ensures a path segment on that value first, e.g. `/v1` for bases that may be bare origins); all accept `label=` (error-message label, defaults to `name`), `optional=#true` (only auth failures reject), and `trust-forbidden=#true` (requires `optional=#true`; a 403 no longer rejects, so only a 401 does).
- `login "oauth-code" { … }` as above; `token`/`refresh` `params` string values may use `{code}`, `{state}`, `{redirect_uri}`, `{code_verifier}`, `{client_id}`, `{client_secret}`, `{refresh_token}`, `{scope}`, and a numeric value (`expires_in 31536000`) is sent as a JSON number; the standard grant parameters are sent unless `standard=#false`.
- `login "device-code" { client-id …; base-url "…"; scopes …; headers-hook "…"; device url="{base}/…" body="form" { params {…} headers {…} }; token url="…" url-hook="…"; response user-code= device-code= verification-uri= verification-uri-complete= interval= expires-in=; instructions "Enter code: {user_code}"; credential {…}; userinfo …; after-exchange hook=… }`.
- `login "custom" hook="name"` — the whole flow is a named `@oh-my-pi/pi-ai` hook (`src/registry/hooks/custom.ts`).

Hook names are validated against the hook tables in `@oh-my-pi/pi-ai/src/registry/hooks` by that package's `auth-hooks-registry` test. Values marked `encoding="base64"` are public OAuth client ids stored obfuscated to keep secret scanners quiet; they are decoded at runtime.

## Provider catalog grammar

The root `provider "<id>"` node of `providers/<id>.kdl` carries the catalog entry next to the cascade rules. A file that declares `default-model` is a catalog provider; a file without it is wire-compat only (custom provider ids such as `llama.cpp`) and may not carry any other entry node. The compiled entries live in `rules.json` under `providers`, keyed by id; runtime accessors are in `src/compat/providers.ts`, and `provider-models/descriptors.ts` pairs each entry with its model-manager factory — the only provider fact that stays in code.

```kdl
provider "sakana" {
    default-model "fugu"                          // required for a catalog entry
    env "SAKANA_API_KEY" "FUGU_API_KEY"           // runtime API-key env fallback, in order
    base-url "https://api.sakana.ai/v1" {         // optional managed deployment URL (chat,
        env "SAKANA_BASE_URL"                     // discovery, usages, search); optional override env
    }
    reported-cost "total"                       // usage.cost in USD; "credits" adds upstream BYOK spend
    dynamic-models-authoritative #true            // replaces bundled chat rows; add runners=#true to replace non-chat rows too
    allow-unauthenticated #true                   // runtime manager without a key
    skip-cross-provider-reference-fills #true     // generator never backfills from same-id rows elsewhere
    keep-bundled-names #true                      // discovery never renames a bundled row
    use-model-names-in-picker #true              // model rows show display names, not model IDs
    discovery label="Sakana AI" oauth-provider="sakana" allow-unauthenticated=#true {
        env "SAKANA_GEN_KEY"                      // generation-time keys; defaults to the provider env
    }
    seed api="openai-responses" base-url="https://api.sakana.ai/v1" bundle="fallback" {
        model "fugu-ultra" name="Fugu Ultra" {
            reasoning #true
            input "text"
            cost input=5 output=30 cache-read=0.5 cache-write=0
            limits context=1000000                // max-tokens omitted → null
            thinking-mode "effort"                // thinking-* axes → row.thinking
            thinking-efforts "high" "max"
            include-encrypted-reasoning #false    // wire axes → row.compat
        }
    }

    // cascade rules follow, as before
    include-encrypted-reasoning #false
}
provider "muse-code" {
    default-model "muse-spark-1.3"
    seed api="openai-responses" base-url="https://api.meta.ai/v1" {
        models-from "meta"                        // copies meta's seed rows under this provider
    }
}
```

`endpoint-type "engine"` or `endpoint-type "gateway"` at a provider root makes the id a models.yml endpoint `type`: a custom provider naming it gets `providerType: "<id>"`, so this file's rules apply under the custom provider's name. Wire-compat-only files may declare it (`providers/sglang.kdl`); it compiles into `endpointTypes` in `rules.json`, read through `endpointTypes()`. Adding an engine is one file: the marker plus its `on-api "openai-completions"` dialect. An `alias "<name>" …` child under the marker names other engines that serve the same wire (e.g. `aphrodite` under `vllm`); a models.yml `type` naming one resolves to the marked id. Aliases compile into `endpointTypeAliases` (`endpointTypeAliases()`); an alias may not repeat or name another endpoint type.

`detect` children under the marker fingerprint the type for custom providers that declare no `type`. Detection makes only GETs, never inference: `{base}/models` plus every path a `detect` names, under the server root (the base URL minus a trailing `/v1`; `endpointProbePlan` / `endpointRootUrl` in `src/compat/endpoint-detection.ts`). One `detect` is one sufficient signal; its properties must all hold, and a type matches when any of its `detect` nodes does:

```kdl
endpoint-type "engine" {
    detect owned-by="vllm"                                       // every /models entry's owned_by
    detect owned-by="organization_owner" entry-keys="id object owned_by"  // entry-keys: exact keyset; entry-has: required keys
    detect server="llama.cpp"                                    // some probed response's Server header starts with this
    detect header-prefix="x-litellm-"                            // some probed response has a header name with this prefix (lowercase)
    detect get="/live" json-key="message" json-equals="Service is live"  // root-relative GET, 2xx, dotted JSON key (equals / present)
    detect get="/" text-prefix="Ollama is running"               // …or a text-prefix body; `get` alone needs a 2xx JSON body
}
```

Entry properties read every entry of a successful, non-empty listing. `detectEndpointType` keeps only the strongest matching level — server identity (`server`, `header-prefix`, `get`) over card owner (`owned-by`) over card shape (`entry-keys`, `entry-has`) — and yields no type when two types match there. So a gateway's headers or a frontend's own route beat the card of an engine behind it; encode a weak signal (a generic owner literal, a stock `Server` header, a bare keyset) only together with the signal that makes it specific. Rules compile into `endpointTypeDetection`; the compiler rejects unknown or empty properties, positional values, body checks without `get`, `json-equals` without `json-key`, a `get` path not starting with `/`, a `detect` outside `endpoint-type`, and one rule declared for two types. Probe outcomes are cached per provider and base URL (`readEndpointTypeDetection` / `writeEndpointTypeDetection`): a detected type for 7 days, no match for 1 day, transport failures not at all.

Only `discovery` enrolls a provider in `generate-models.ts`; providers without it are never fetched at generation time (see the `charm-hyper` entry for why a live gateway deliberately omits it).

`automatic-default #false` keeps a provider available for explicit selection but excludes it from startup fallback and automatic model presets. The default is `#true`; `apple` opts out because its on-device context cannot accommodate the standard coding-agent prompt in many projects.

`kind-apis { <kind> "<api>" }` maps each non-chat kind (`image`, `tts`, `stt`, `embedding`, `rerank`, `video`) to the API discovery assigns rows of that kind. A runner API must sit under the kind it serves (`RUNNER_API_KINDS` in `src/types.ts`); chat APIs, which serve hosted image generation, and multi-kind `local-inference` may back any kind.

### Seed rows

A `seed` _defines_ bundled rows for providers whose catalog cannot be discovered at generation time — credential-scoped rosters, unauthenticated regens, or models ahead of upstream catalogs. Every other stratum patches rows; this one authors them. Runtime model managers hand the rows to `staticModels` through `seedModels(provider)`; the generator bundles them per the seed's `bundle` policy. Values are literal — a seed never derives from another provider's row, and pricing is never borrowed.

`seed` properties: `api` and `base-url` are per-row defaults (a `model` may override either with the same property names); `bundle` defaults to `always`; `precedence="seed"` is optional. `model` takes the row id positionally, requires `name=`, and its body MUST declare `reasoning`, `input` (`"text"` and/or `"image"`), `cost` (all four per-million rates), and `limits` (`context=` / `max-tokens=`, an omitted limit is `null`); `supports-tools #true` is optional, and `request-model-id "<wire id>"` sets the row's `requestModelId` when the upstream id differs from the row id (an OpenAI Decisions judge row beside the same-id chat model). Any other directive is an axis from the cascade vocabulary: thinking axes become the row's explicit `thinking` (then `thinking-mode` and `thinking-efforts` are both required), wire axes become its explicit `compat` and must apply to the row's API, and catalog axes are rejected because they stay rule-owned in the cascade block. Explicit `thinking`/`compat` on a seed row win over the cascade exactly as they do for any authored spec.

`bundle` decides when the generator includes the rows:

| Policy     | Rows enter the bundle                                                     |
| ---------- | ------------------------------------------------------------------------- |
| `always`   | Every regeneration. Same-id upstream/discovery rows win dedup.            |
| `fallback` | Only when the provider's authoritative catalog discovery did not succeed. |
| `empty`    | Only when no other source produced a row for the provider.                |
| `never`    | Never; the provider's runtime model manager is the only consumer.         |

`precedence="seed"` prepends the rows after the previous-snapshot merge and cross-provider reference fills, so the authored row wins dedup and same-id rows on other hosts never overwrite its name or capabilities (QwenCloud Token Plan, Meta). The default `upstream` precedence appends before the snapshot merge, so the current seed — not a stale snapshot copy — is the fallback row.

## Vendoring provenance

This tree was vendored from the o2 catalog census (`census 2026-08`), pruned of providers pi does not ship (agnes, agnes-plan, cohere, crofai, friendli, inception, ovhai, poolside, sarvam, scaleway, stepfun, stepfun-plan, yandex — provider files and `on` tokens only; class/taxonomy files remain), and re-authored where pi's baked `models.json` values are the ground truth. No provider-id renames were required.
