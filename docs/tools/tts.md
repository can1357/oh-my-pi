# tts

> Generate a speech audio file from text using the speech model role and write it to `output_path`.

## Source

- Entry: `packages/coding-agent/src/tools/tts.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/tts.md`
- Speech role selection: `packages/coding-agent/src/config/model-resolver.ts`, role default chains in `packages/catalog/src/compat/rules/runtime/behavior.kdl` (`roleDefaultModels()`)
- Cloud transports: `packages/ai/src/speech/`
- Local voice catalog: `packages/coding-agent/src/tts/models.ts`
- Local worker client: `packages/coding-agent/src/tts/tts-client.ts`
- Session injection: `packages/coding-agent/src/sdk.ts` (`speechgen.enabled`)

The SDK registers this write-approved custom tool when `speechgen.enabled=true` (default `false`), unless tool registration is restricted or a same-named tool is already registered. Live setting changes add or remove the SDK-owned entry. The tool has `strict=false`.

## Inputs

| Field         | Type             | Required | Description                                                                                                                                          |
| ------------- | ---------------- | -------: | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text`        | `string`         |      Yes | Text to synthesize. Must be `1..15000` JavaScript string characters.                                                                                 |
| `voice_id`    | `string`         |       No | Cloud voice id. Omitted: the model's configured `voice`, else xAI's `eve`; OpenAI-compatible speech without either sends no voice. Local synthesis uses `tts.localVoice` instead. |
| `language`    | `string`         |       No | Speech language for xAI; omitted sends `auto` (auto-detect). Ignored by local and OpenAI-compatible speech.                                         |
| `output_path` | `string`         |      Yes | Destination resolved relative to session cwd. Case-insensitive `.wav` requests WAV; any other suffix requests MP3.                                   |
| `sample_rate` | `number.integer` |       No | xAI sample-rate override. Ignored by local and OpenAI-compatible speech.                                                                             |
| `bit_rate`    | `number.integer` |       No | xAI MP3 bit-rate override. Ignored for WAV and by local and OpenAI-compatible speech.                                                                |

## Outputs

- Success returns one text block and `details = { bytes, voiceId, codec, backend }`.
   - Cloud: `Saved <bytes> bytes to <path> (model=<provider>/<model>, voice=<voice>, codec=<codec>).`
   - Local: names the actual WAV path, `<model>/<voice>`, sample rate, and any container substitution.
   - `backend` is `"local-inference"`, `"xai-tts"`, `"openai-speech"`, or `"xiaomi-tts"`.
- No matching speech model, exhaustion of missing-key/HTTP failures, or a `null` local-worker response returns `isError: true` with one text block and no `details`.
- Other exceptions, caller cancellation, and transport timeouts propagate.

## Flow

1. Resolve cwd, destination, and requested codec.
2. Build the available `tts`-kind model pool and resolve `modelRoles.speech` plus `retry.fallbackChains.speech`. When no explicit configuration is present, the priority list is `local/phonon-31m`, `xai/grok-tts`, `xai-oauth/grok-tts`.
3. For MP3, reorder only non-explicit candidates so cloud models precede local models. Explicit primary/fallback slots retain their positions. WAV preserves the resolved chain order.
4. Try candidates sequentially:
   - `local-inference` calls the local worker with the selected model id, `tts.localVoice`, and `tts.localSpeed`, encodes PCM16 WAV, and writes it. Per-call voice, language, sample rate, and bit rate are ignored.
   - `xai-tts` calls the selected model's `<baseUrl>/tts` through the model-registry credential resolver. It sends text, voice, and `language` (`auto` when the caller gives none), and an explicit `output_format` only when WAV or non-default sample/MP3 bit rates require it.
   - `openai-speech` calls the selected model's `<baseUrl>/audio/speech` with `{ model, input, response_format, voice? }`; voice is `voice_id`, else the model's configured `voice`, else omitted. This includes compatible providers such as DeepInfra, not just OpenAI.
   - `xiaomi-tts` posts Xiaomi MiMo's TTS request to `<baseUrl>/chat/completions`: the text as an `assistant` message, `instructions` as a leading `user` message when given, and `{ format, voice? }` under `audio`; the reply carries base64 audio at `choices[0].message.audio.data`.
   - A cloud model whose `speechFormats` lacks the requested codec is asked for the other one (MP3 ↔ WAV) and the result goes to the sibling path with that extension; a model that returns neither is recorded as a failure and skipped.
5. A local model that is not downloaded, a missing API key, and a provider HTTP error advance to the next candidate. When every candidate fails, the result lists each failure, including the command that downloads the local model. A `null` response from a downloaded local model returns its error immediately; other failures do not trigger fallback.

## Modes / Variants

- Local: Phonon 31M on-device inference (native omp-natives runtime, English only, 24 kHz); always WAV/PCM16. Model weights (~68 MB) must be downloaded first with `omp setup speech`.
- xAI: Grok Voice cloud synthesis; MP3 or WAV.
- OpenAI-compatible speech: selected cloud model and endpoint; MP3 or WAV.
- Xiaomi (`xiaomi-tts`): MiMo TTS preset voices; MP3 or WAV.
- Legacy `providers.tts` values (`local`, `xai`, `deepinfra`) migrate to speech-role selectors on settings load. `providers.tts` and `tts.localModel` are removed; local model selection now comes from the speech role.

## Side Effects

- Filesystem: writes the destination, or a sibling `.wav` when the chain reaches local (or a WAV-only cloud model) for a non-WAV destination, or a sibling `.mp3` when an MP3-only cloud model serves a `.wav` destination.
- Network: cloud synthesis calls the selected endpoint; local synthesis never downloads weights.
- Session state: reads cwd, model registry, session id, speech-role settings, `tts.localVoice`, and `tts.localSpeed`.
- Cancellation: cloud requests combine the caller signal with a 60-second timeout; local synthesis receives the caller signal.
- Streaming: single-shot; no `onUpdate` progress.

## Limits & Caps

- Text limit: `1..15_000` JavaScript string characters for every backend.
- xAI defaults: voice `eve`, sample rate `24000`, MP3 bit rate `128000`.
- Built-in xAI voices: `ara`, `eve`, `leo`, `rex`, `sal`; custom voice ids are accepted.
- Default local model: `local/phonon-31m` (`gradium/phonon-31m-en`, pinned revision, q8 GGUF 64.5 MB + 12 voice embeddings).
- Default local voice: `harper`; the settings catalog also includes `hadley`, `delia`, `everly`, `easton`, `preston`, `miles`, `trevor`, `maeve`, `bryony`, `edwin`, and `hugh`. Speaking rate (`tts.localSpeed`) is clamped to `0.8`–`1.3`.

## Errors

- Empty candidate chain: `No available speech model matches the speech role.`
- All retryable candidates failed: `Speech synthesis failed for every candidate: <provider/model>: <error>; ...`.
- Cloud HTTP errors include status and at most the first 300 characters of provider detail.
- A local model that is not downloaded is skipped; its download command is in the error when no other candidate works.
- A local worker `null` response reports the model id and possible worker issue.
- Caller cancellation, the cloud timeout, filesystem write errors, unsupported speech APIs, and thrown local-worker failures propagate rather than becoming fallback results.

## Notes

- No local MP3 encoder is bundled. A local request for `speech.mp3` writes `speech.wav` and reports the substitution.
- There is no per-call model selector. Configure the speech role and fallback chain; local voice selection remains a setting.
- `speech.enabled` (vocalizer) stays on local Phonon unless `speech.cloud` is on. With it on, an explicitly configured cloud model speaks each segment as WAV when it is first in the role chain, or when the local model before it is not downloaded (models whose `speechFormats` lack `wav` are skipped). A downloaded local model that comes first speaks every reply itself, with short sentences joined for smoother speech. A failing model is dropped for the rest of the utterance; one that fails with a missing key, a 4xx other than 408/425/429, or audio that is not decodable WAV is skipped for five minutes. Cloud segments use the model's configured `voice` and the provider's default rate; `speech.voice` and `speech.speed` apply to local synthesis only. Audio from a fallback model with another sample rate is resampled to the utterance's first rate, and a warning is logged when every model in the chain failed.
