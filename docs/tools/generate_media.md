# generate_media

> Generate or edit images with the image model role, speak text into an audio file with the speech model role, and run any fal model Stencil Cloud hosts (video, 3D, music, speech, images) on the omp pass.

## Source

- Entry: `packages/coding-agent/src/tools/media-gen.ts`
- Image requests: `packages/coding-agent/src/tools/media-image.ts`; provider transports in `packages/ai/src/images/`
- Speech requests: `packages/coding-agent/src/tools/media-speech.ts`; cloud transports in `packages/ai/src/speech/`, the on-device worker client in `packages/coding-agent/src/tts/tts-client.ts`, local voices in `packages/coding-agent/src/tts/models.ts`
- Hosted models: `packages/coding-agent/src/stencil/media-client.ts` (Cloud client), `packages/coding-agent/src/stencil/media-roster.ts` (available kinds), `packages/coding-agent/src/tools/media-files.ts` (local inputs and outputs)
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/media-gen.md`
- Transcript card: `packages/coding-agent/src/ui/tools/media-gen.tsx`
- Session injection: `packages/coding-agent/src/sdk.ts` (`currentMediaTool`)
- Role/candidate resolution: `packages/coding-agent/src/config/model-roles.ts`, `packages/coding-agent/src/config/model-resolver.ts`, default chains in `packages/catalog/src/compat/rules/runtime/behavior.kdl` (`roleDefaultModels()`)

## Availability

The custom tool needs `generate_media.enabled=true` (default `false`) and, when the session has an explicit tool filter, its name in that filter. Its schema and description then follow what the session can run:

| Available            | Tool                                                                        |
| -------------------- | --------------------------------------------------------------------------- |
| nothing              | not registered                                                              |
| only an image model  | the image fields; there is no `op`                                          |
| only a speech model  | the speech fields; there is no `op`                                         |
| only hosted models   | `op`: `models`, `schema`, `run`, `job`; `kind` lists the kinds Cloud offers |
| several of these     | `op`: `image`, `speech`, and the hosted operations, as far as each works    |

- An image model is available when a default candidate, or any model of kind `image`, has credentials, a supported transport, and (for hosted Responses models) a carrier. When only an explicit choice would work, `model` is marked required.
- A speech model is available when the speech role chain has a candidate that can run. On-device speech needs no login, so it is there unless `modelRoles.speech` or offline mode rules it out. `voice` appears with a cloud speech model; `language`, `sample_rate`, and `bit_rate` appear with xAI's.
- Hosted models need a Stencil credential (`/login` → Stencil, `STENCIL_API_KEY`, or the account Tern is signed in to) and at least one listed model. The kinds are remembered across sessions and checked again when older than ten minutes and after a login.
- Logins, model refreshes, a switched session model, and settings changes rebuild the tool. Unchanged availability keeps the same schema and description, so the provider's prompt cache survives.
- A same-named extension tool takes precedence.

`models` and `schema` request `read` approval; every other call requests `write` approval.

## Inputs

Image requests (`op: "image"` when `op` exists):

| Field          | Type                                                            | Required | Description                                                                                                           |
| -------------- | --------------------------------------------------------------- | -------: | --------------------------------------------------------------------------------------------------------------------- |
| `subject`      | `string`                                                        |      Yes | Main image prompt. For edits, describe the desired result and each input image's role.                                |
| `action`       | `string`                                                        |       No | What the subject is doing.                                                                                            |
| `scene`        | `string`                                                        |       No | Location or environment.                                                                                              |
| `composition`  | `string`                                                        |       No | Camera angle and framing.                                                                                             |
| `lighting`     | `string`                                                        |       No | Lighting setup.                                                                                                       |
| `style`        | `string`                                                        |       No | Artistic style.                                                                                                       |
| `text`         | `string`                                                        |       No | Text to render in the image.                                                                                          |
| `changes`      | `string[]`                                                      |       No | Edit instructions for input images.                                                                                   |
| `aspect_ratio` | `"1:1" \| "3:4" \| "4:3" \| "9:16" \| "16:9" \| "3:2" \| "2:3"` |       No | Requested output aspect ratio.                                                                                        |
| `image_size`   | `"1024x1024" \| "1536x1024" \| "1024x1536"`                     |       No | Requested output size where the selected model transport supports it.                                                  |
| `images`       | `Array<{ path?: string; data?: string; mime_type?: string }>`   |       No | Input images by local path or inline base64 data.                                                                     |
| `model`        | `string`                                                        |       No | Image-model selector, for example `openrouter/google/gemini-nano-banana-3`. Omitted: the configured `image` role chain. |

Speech requests (`op: "speech"` when `op` exists):

| Field         | Type      | Required | Description                                                                                                                                                                      |
| ------------- | --------- | -------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text`        | `string`  |      Yes | What to say, up to 15,000 JavaScript string characters.                                                                                                                          |
| `voice`       | `string`  |       No | Cloud voice id. Omitted: the model's configured `voice`, else xAI's `eve`; OpenAI-compatible speech without either sends no voice. On-device speech uses `tts.localVoice` instead. |
| `language`    | `string`  |       No | Speech language for xAI; omitted sends `auto`. Other models ignore it.                                                                                                           |
| `sample_rate` | `integer` |       No | xAI sample rate. Other models ignore it.                                                                                                                                         |
| `bit_rate`    | `integer` |       No | xAI MP3 bit rate. Ignored for WAV and by other models.                                                                                                                           |
| `output_path` | `string`  |       No | A file, or a directory (existing, or ending in `/`). `.wav` requests WAV and any other suffix MP3. Default: a temporary folder, in whatever format the first model returns.       |

Hosted models:

| Field         | Type                                                       |        Required | Description                                                                                     |
| ------------- | ---------------------------------------------------------- | --------------: | ----------------------------------------------------------------------------------------------- |
| `op`          | `"models" \| "schema" \| "run" \| "job"`                   |             Yes | Find models, read one model's input schema, run it, or fetch a job already started.             |
| `query`       | `string`                                                   |              No | `models`: search text.                                                                          |
| `kind`        | `"image" \| "video" \| "audio" \| "tts" \| "3d" \| "stt"` |              No | `models`: output kind.                                                                          |
| `cursor`      | `string`                                                   |              No | `models`: cursor of the next page.                                                              |
| `model`       | `string`                                                   | `schema`, `run` | Model id, for example `fal/fal-ai/veo3.1`. A leading `stencil/` is dropped.                     |
| `input`       | `object`                                                   |           `run` | The model's own input, per its schema.                                                          |
| `id`          | `string`                                                   |           `job` | Id of the job, as an error of this tool named it.                                               |
| `output_path` | `string`                                                   |              No | `run`, `job`: a file, or a directory (existing, or ending in `/`). Default: a temporary folder. |

## Outputs

- Image request: a text block with provider, model, and saved paths (with each image's reported size/quality when the provider returns them), then the images. `details = { op: "image", provider, model, imageCount, imagePaths, responseText?, usage? }`. `model` is the image model the provider reports having run; when it differs from the selected one, the text shows both. A response without an image is an error.
- Speech request: a text block with provider, model, voice, and the saved path with its type and size, and a note when the model returned another container than the one asked for. `details = { op: "speech", model, files }`.
- `models`: one entry per model (id, name, kind, category, description) and the next cursor, if any.
- `schema`: the JSON Schema of the model's input.
- `run`, `job`: the saved paths with type, size, and result field. The first four PNG, JPEG, WebP, or GIF outputs also come back as image blocks. A model without file outputs (a transcript) returns its result as JSON. `details = { op, model, jobId, status, files }`; each file is `{ path, size, contentType?, field? }`.

## Image request flow

1. A request with `model` resolves that selector against available catalog models of kind `image` and attempts only the selected model. Without it, candidates are ordered as explicitly configured image-role/fallback entries, the active model's configured `imageModel` target and then the active model itself when it supports hosted images, then non-explicit role-chain defaults. Duplicate provider/model entries are removed. `retry.fallbackChains.image: []` removes fallback selectors from the role chain, but does not suppress the active model's image candidates.
2. The tool skips candidates with an unsupported API transport, unavailable credentials, or an unavailable hosted carrier. A provider HTTP failure advances to the next model in the resolved chain; validation, parsing, local I/O, cancellation, and timeout failures do not, and neither does a job that is still running, since it is billed.
3. Input images are resolved once, after the first usable model is found. A `path` is resolved relative to session cwd, checked to be a regular file, size-checked, and content-sniffed. Inline `data` may be raw base64 (requiring `mime_type`) or a `data:<mime>;base64,...` URL.
4. The selected catalog model's `api` determines the transport:
   - `openai-images`: OpenAI-compatible `/images/generations` and `/images/edits` requests. OpenAI uses multipart uploads for edits; xAI and xAI OAuth use their own JSON format. Other providers receive JSON `images: [{ image_url: "data:…" }]`. A `404` from the edit endpoint retries the generation endpoint with the edit payload. fal models on the omp pass receive only the size or ratio the caller chose.
   - `openrouter-images`: OpenRouter's native `/images` endpoint, not chat completions. The catalog's request model id is sent directly, for example `google/gemini-nano-banana-3` for selector `openrouter/google/gemini-nano-banana-3`.
   - `google-generative-ai`: Gemini `:generateContent` with `responseModalities: ["IMAGE"]`.
   - `openai-responses`: OpenAI hosted Responses image generation.
   - `openai-codex-responses`: ChatGPT/Codex hosted Responses image generation through a connected subscription.
   - `antigravity-acp`: a one-shot `agy acp` session (Antigravity CLI login) whose only tool is agy's own `generate_image`; reference images are written to a temporary directory and passed as `ImagePaths`, and the saved images are read back from the conversation's brain directory, which is then deleted. Google picks the image model server-side (Nano Banana 3 since 2026-12-08).
5. Hosted Responses transports use a model with the catalog's `hostedImage` capability as carrier. A selected hosted-capable model carries its own request; otherwise the active model is preferred only when it has that capability and the same provider, then the available same-provider carrier with the lowest input cost. For an `openai-responses` image-kind entry, the image tool names the selected image model. For Codex, or a chat model carrying its own image request, the host chooses the image model. The request always selects `image_generation` and requests WebP; a resolved size is sent for both hosted transports.
6. Images are saved as `omp-image-<hash>.<ext>` under the OS temporary directory.

## Speech request flow

1. The available models of kind `tts` are resolved through `modelRoles.speech` and `retry.fallbackChains.speech`. Without configuration the order is `local/phonon-31m`, `xai/grok-tts`, `xai-oauth/grok-tts`. There is no per-call model choice; `run` takes a specific hosted speech model.
2. When `output_path` asks for MP3, candidates that are not explicitly configured are reordered so that cloud models come before on-device ones. Configured candidates keep their place.
3. Candidates are tried in order:
   - `local-inference`: Phonon 31M on-device (English, 24 kHz), with `tts.localVoice` and `tts.localSpeed`. Always PCM16 WAV: no MP3 encoder is bundled. The first use may download the weights (~68 MB).
   - `xai-tts`: Grok Voice at `<baseUrl>/tts`, MP3 or WAV. `output_format` is sent only for WAV or a non-default sample or MP3 bit rate.
   - `openai-speech`: `<baseUrl>/audio/speech` with `{ model, input, response_format, voice? }`. This includes compatible providers such as DeepInfra and the omp pass (`stencil/fal/…`), not just OpenAI.
   - `xiaomi-tts`: Xiaomi MiMo's TTS request to `<baseUrl>/chat/completions`; the reply carries base64 audio.
   - A cloud model whose `speechFormats` lacks the wanted container is asked for the other one (MP3 ↔ WAV); one that returns neither is skipped.
4. A missing API key or a provider HTTP error moves on to the next candidate. A failed on-device synthesis, a cancellation, a timeout (60 seconds for cloud requests), and a job that is still running, since it is billed, do not.
5. The file is saved under the extension of the audio the model actually returned, by the output name rules below.

## Hosted model flow

1. Every local file path in a media field of `input` is uploaded to private storage, straight from this machine and without the Stencil login, and replaced by a read URL valid for 24 hours. Fields ending in `url`/`urls`/`uri` must name an existing file or an `http(s)` URL; fields such as `path`, `image`, or `audio` are replaced only when the file exists. Data URIs are refused.
2. The job is submitted to `POST /v1/media/jobs` with an `Idempotency-Key`. An attempt without a clear answer is repeated with the same key, so one call starts at most one job.
3. The job is polled after 1 second, then at growing intervals up to 5 seconds. Progress updates report the queue position and state.
4. Each output is streamed to disk through a `.part` file. Downloads are tried three times.

An aborted `run` cancels its job, including a job whose submission was still in flight.

`job` starts at step 3 with an existing job, and aborting it leaves the job running. When the session's login does not know the job, the other stored Stencil logins are asked. While hosted models are available, image and speech errors about a job that is still running name the call to make.

Output names, for speech and hosted models:

- Directory or temporary folder: the model's file name, else the result field (`video.mp4`, `model_glb.glb`); speech is `speech.<ext>`. An existing file is never replaced; the new one is numbered.
- File: the first output takes that path and replaces a file there. When the model returned another type, it is saved beside it under the right extension instead. Further outputs are numbered (`clip-2.png`).

## Limits & Caps

- Image requests time out after three minutes. Local input images are capped at 35 MiB; inline base64 has no separate cap.
- `aspect_ratio` and `image_size` support depends on the transport. On xAI the sizes map to `1k`, `2k`, and `2k`. OpenAI-compatible and hosted transports prefer explicit `image_size`; otherwise `1:1` maps to `1024x1024`, `3:4` / `9:16` to `1024x1536`, and `4:3` / `16:9` to `1536x1024`. OpenRouter and Gemini receive the requested ratio/size directly.
- xAI/xAI OAuth edits take up to 3 input images, Stencil edits up to 5.
- xAI speech defaults: voice `eve`, sample rate `24000`, MP3 bit rate `128000`. Built-in voices: `ara`, `eve`, `leo`, `rex`, `sal`; custom voice ids are accepted.
- On-device voices: `harper` (default), `hadley`, `delia`, `everly`, `easton`, `preston`, `miles`, `trevor`, `maeve`, `bryony`, `edwin`, and `hugh`. `tts.localSpeed` is clamped to `0.8`–`1.3`.
- Hosted model inputs: 512 MiB per file; PNG, JPEG, WebP, GIF, MP4, WebM, MOV, MP3, WAV, OGG, FLAC, M4A, AAC, GLB, OBJ, STL.
- `models` lists 20 entries per page. `run` has no overall time limit; abort the call to stop it.

## Errors

- No usable image model in the resolved chain, or every one failed: an `AggregateError` naming the attempted models, collected provider errors, and skipped candidates.
- `No available model matches the speech role.`, or `No speech model could speak: <provider/model>: <error>; …` when every candidate failed.
- `On-device speech failed (<model>)` when the local worker returns nothing.
- Invalid input image: not found, not a regular file, over 35 MiB, unsupported type, missing `path`/`data`, or raw base64 without `mime_type`.
- A Cloud refusal carries its message and what to do about it; a spent media budget names the reset time.
- `<model> failed (job <id>): <reason>` when a hosted model fails.
- After ten failed polls in a row the call gives up and names the `op=job` call that fetches the job later.
- Outputs that cannot be saved are returned as links with `isError`, since the job is already billed.

## Notes

- Name multiple input images in `subject` as `Image 1`, `Image 2`, etc. so the provider receives unambiguous edit instructions.
- Spoken replies (`speech.enabled`) and the shell's `say` do not need this tool.
- Saved sessions with calls of the former `generate_image` and `tts` tools still open and show them.
