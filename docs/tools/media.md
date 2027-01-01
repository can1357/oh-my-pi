# Media in eval

`media` is a JavaScript and Python global, not a command or a standalone tool. Eval offers it by default when the session can run at least one action. Set `media.enabled` to `false` to disable it. Mention `@media` (**Media generation** under `@int:`) to enable it for one session without changing your config.

Read `help://eval/media` for the live index. It lists only the methods supported by the session's logins, local models and offline policy. The eval description links to the index rather than including all the guides.

| Topic | Actions |
| --- | --- |
| `help://eval/media.image` | `gen`, `edit`, `removeBg`, `upscale`, `inpaint`, `erase`, `outpaint`, `vectorize` |
| `help://eval/media.speech` | `speak`, `transcribe`, `dialogue`, `convert` |
| `help://eval/media.audio` | `sfx`, `music`, `separate`, `isolate`, `fromVideo`, `edit`, `extend` |
| `help://eval/media.mesh` | `gen`, `retexture`, `rig`, `motion` |
| `help://eval/media.video` | `gen`, `edit`, `extend`, `upscale`, `lipsync`, `interpolate` |
| `help://eval/media.job` | `models`, `schema`, `run`, `submit`, `get`, `cancel` |

## Calling actions

Every action is async. JavaScript takes a trailing options object, Python takes snake_case keywords and method names (`remove_bg`, `from_video`). Both return the same keys. `silent` suppresses the printed summary, not images or errors.

```js
const { files: [still] } = await media.image.gen("a red enamel kettle on a table", { aspectRatio: "16:9" });
const { files: [cutout] } = await media.image.removeBg(still, { outputPath: "kettle.png" });
await media.mesh.gen(cutout, { outputPath: "kettle.glb" });
```

```python
from pathlib import Path
speech = await media.speech.speak("Please take your seats.", voice="harper", output_path=Path("welcome.wav"))
transcript = await media.speech.transcribe(speech["files"][0])
print(transcript["text"])
```

- File-producing actions return `files` (each with `path`, byte `size`, and optionally `contentType` and `field`), `model`, and, where applicable, `provider`, `jobId`, `text`, `adjustments` and `raw`. Text-only results can have an empty `files` list.
- In Tern, saved audio, video, 3D models and other supported files appear under the eval cell, even with `silent`. A scheduled job shows its previews when you collect its files with `media.job.get`. Images already shown inline are not repeated.
- Inputs accept local paths relative to the session directory, Python `Path` objects, HTTPS URLs and file records from earlier results. Remote providers receive the selected inputs. Stencil uploads local files directly to private storage, using read links valid for a day; the upload cap is 512 MiB per file.
- `outputPath` can be a file, an existing directory, or a new directory ending in `/`. Omit it for a temporary location. A named file can be replaced. Additional files are numbered; when a provider returns a different format, use the path in `files` rather than guessing the extension.
- The action translates common options to the model's own fields. For example `duration: "5s"` may become a number, a supported duration like `"6s"`, a millisecond count, or a frame count. Check `adjustments` for changes. Missing essential inputs such as a mask for inpainting are errors. For hosted actions, pass model-specific options in `extra`.

## Selecting models

Set `modelRoles` in `config.yml` to choose providers independently. Replace these example IDs with models your providers offer. An extension registers a job provider's models and their kinds, see [Media jobs and speech](../extensions.md#media-jobs-and-speech); a URL alone does not teach omp a new wire format.

```yaml
modelRoles:
  image: studio/illustration
  imageEdit: studio/retouch
  video: studio/video
  videoEdit: studio/video-edit
  music: sound/music
  sfx: sound/effects
  mesh: studio/mesh
  speech: local/phonon-31m
  dictation: studio/transcribe
```

An explicit `model` wins. Otherwise the matching role can name one selector or an ordered list. Entries that cannot run now are skipped. Once a media job was submitted, no other entry is tried, because the job may be billed. Catalog image, speech and dictation models send no job: when a provider answers with an error, the next one is tried, for `image` and `imageEdit` also one the role does not name. A `speech` or `dictation` role that lists only catalog models runs the first entry that matches, then its fallback chain; once it lists a job model or an extension's voice, every entry is tried in order. Media jobs ignore a thinking level such as `:high` in a selector. `image` applies to `media.image.gen` and `media.image.edit`, or only to `gen` once you set `imageEdit`; an `edit` with a `mask` uses neither. `music` applies only to `media.audio.music`, `sfx` only to `media.audio.sfx`. `video` applies only to `media.video.gen` and `videoEdit` only to `media.video.edit`; neither stands in for the other, and extending, upscaling, lip-syncing or interpolating a video uses neither. `mesh` applies only to `media.mesh.gen`.

When no listed entry can run, `dictation` uses the on-device model, and `speech` the built-in defaults: the on-device voice, and xAI, which comes first when you ask for a format other than WAV. Both also follow a provider's error. An explicit `retry.fallbackChains` list for those two roles replaces the built-in defaults. `image` tries the other image models of the catalog, whichever provider they belong to, then the hosted `fal/` default; if it lists a job model of a loaded extension or of `fal/`, it fails instead. `imageEdit` does the same and never turns to the entries of `image`. `video`, `videoEdit`, `music`, `sfx` and `mesh` fail. `/model` lists catalog models only, so set the last four roles, and any extension or `fal/` job model, in `config.yml`. `referenceAudio` uses the first job model of the `speech` role that can clone a voice, else a hosted cloning model. If a listed extension model cannot run or its inputs cannot be read, and no other listed model can clone, the request fails, so your voice sample does not go to another service.

A `retry.fallbackChains` list also works while its role is unset. `speech` and `dictation` then try their default model first; the other roles start with the list. The exception is `imageEdit`, whose list is ignored, with a warning at startup, until you set the role. A `provider/*` entry moves a failing chat model to another provider, so media actions skip it.

A `video`, `videoEdit`, `music`, `sfx`, `mesh` or `imageEdit` role that names only catalog models for other work, such as `video` set to a chat model that answers questions about videos, or only aliases of chat roles such as `@smol` that name no model for the task, counts as unset here. In a mixed list those entries are skipped. A `speech` or `dictation` role like that also falls back to its built-in defaults, but still counts as set: speech in other languages then starts on the on-device voice instead of xAI. An `imageEdit` like that leaves edits to `image`. So an edit uses the first of these that applies:

1. The explicit `model`.
2. The entries of `imageEdit`, then of `retry.fallbackChains.imageEdit`. When `imageEdit` is unset or names only models for other work, the same two lists of `image` instead.
3. The active provider's image model, then the other default image models of the catalog.
4. The hosted `fal/` default.

Steps 3 and 4 do not apply when the list in step 2 has a job model of a loaded extension or of `fal/`.

With no role and no fallback chain for it, the existing input-based defaults apply:

- `media.image.gen(prompt)` and `media.image.edit(images, prompt)` use the image role, the active provider's image candidates and configured fallbacks. For multiple references, identify `Image 1`, `Image 2`, etc. in the prompt. Dedicated operations like `removeBg(image)` use hosted models. `edit` with a `mask` uses inpainting.
- `media.speech.speak(text)` uses the speech role, including local Phonon (English WAV), xAI, Xiaomi and OpenAI-compatible voices. `voice` and `speed` override local settings. For hosted speech, both `tts` and `audio` catalog entries can speak, including `fal/gemini-tts` and `fal/elevenlabs/tts/eleven-v3`. `transcribe(audio)` supports on-device dictation, compatible transcription providers and hosted recognizers. It returns `text` and available timing data. Spoken replies and `omp say` do not require eval.
- `media.video.gen(prompt, { image, lastFrame })` selects a first/last-frame model. Omit anchors for text-to-video or pass `references` for subject references. OpenRouter also supports `gen`; editing and post-processing use hosted jobs.
- `media.mesh.gen` accepts a prompt, one image or multiple views. `media.audio` handles non-speech sound: e.g. `sfx(prompt, { duration: 2 })` or `separate(file, { stems: ["vocals", "drums"] })`.

## Hosted jobs

`fal/<slug>` and `stencil/fal/<slug>` use the Stencil login and omp pass. Extension jobs use the named provider's own credentials and billing. Use `media.job` for raw model inputs, new operations and cross-cell scheduling. Discovery and schema lookup request read approval; all other methods use write approval under `media`.

```js
const page = await media.job.models("flux", { category: "text-to-image" });
const info = await media.job.schema("fal/flux/schnell"); // prints a summary; info.schema is the full JSON Schema
const ticket = await media.job.submit(info.model, { prompt: "a small clay vase" });
```

```js
// Later, in the same kernel. Across kernels or sessions, pass the job ID string.
const result = await media.job.get(ticket, { outputPath: "vase.png" });
```

- `models` searches by text, `kind` and `category`. Pass `cursor: page.nextCursor` if it is present. `limit` defaults to 20, maximum 200.
- `run(model, input, options?)` submits, waits and saves. `submit(model, input)` returns a handle containing `jobId`, `model` and `status` without waiting. Both adapt field names, types and units to the live schema by default. `heal: false` preserves raw fields; file upload and the guard against inline binary responses still apply.
- `get(id, { wait: false })` polls once, saving outputs if already complete. The default waits. `cancel(id)` requests cancellation and returns the resulting status. Both accept the handle itself. Aborting `run` cancels its job; aborting `get` leaves the earlier job running.
- **Runs can be billed even if the connection drops.** When a failure names a job, use `get` to recover it, not another `run` or `submit`. A pricing refusal before submission means nothing ran. If a download fails, the error includes the output links and job ID.
