# Media in eval

`media` is a JavaScript and Python global, not a command or a standalone tool. Eval offers it by default when the session can run at least one action. Set `media.enabled` to `false` to disable it. Mention `@media` (**Media generation** under `@int:`) to enable it for one session without changing your config.

Read `help://eval/media` for the live index. It lists only the methods supported by the session's logins, local models and offline policy. The eval description links to the index rather than including all the guides.

| Topic | Actions |
| --- | --- |
| `help://eval/media.image` | `gen`, `edit`, `removeBg`, `upscale`, `inpaint`, `erase`, `outpaint`, `vectorize` |
| `help://eval/media.speech` | `speak`, `transcribe`, `dialogue`, `convert` |
| `help://eval/media.audio` | `sfx`, `music`, `separate`, `isolate`, `fromVideo`, `edit`, `extend` |
| `help://eval/media.sound` | `gen`, `extend`, `voices`, `preview`, `clips`, `fetch` (off by default, see [OpenAI Sound](#openai-sound)) |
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
- [Restricted folders](../approval-mode.md#restricted-folders) cover the `outputPath` of every action that saves files, wherever the session runs. They do not cover the local files that hosted actions read.
- The action translates common options to the model's own fields. For example `duration: "5s"` may become a number, a supported duration like `"6s"`, a millisecond count, or a frame count. Check `adjustments` for changes. Missing essential inputs such as a mask for inpainting are errors. For hosted actions, pass model-specific options in `extra`.

## Selecting models

`model` pins a catalog selector (`provider/model-id`) or a hosted `fal/<slug>` model. Otherwise:

- `media.image.gen(prompt)` and `media.image.edit(images, prompt)` use the image role, the active provider's image candidates and configured fallbacks. For multiple references, identify `Image 1`, `Image 2`, etc. in the prompt. Dedicated operations like `removeBg(image)` use hosted models. `edit` with a `mask` uses inpainting.
- `media.speech.speak(text)` uses the speech role, including local Phonon (English WAV), xAI, Xiaomi and OpenAI-compatible voices. `voice` and `speed` override local settings. For hosted speech, both `tts` and `audio` catalog entries can speak, including `fal/gemini-tts` and `fal/elevenlabs/tts/eleven-v3`. `transcribe(audio)` supports on-device dictation, compatible transcription providers and hosted recognizers. It returns `text` and available timing data. Spoken replies and `omp say` do not require eval.
- `media.video.gen(prompt, { image, lastFrame })` selects a first/last-frame model. Omit anchors for text-to-video or pass `references` for subject references. OpenRouter also supports `gen`; editing and post-processing use hosted jobs.
- `media.mesh.gen` accepts a prompt, one image or multiple views. `media.audio` handles non-speech sound: e.g. `sfx(prompt, { duration: 2 })` or `separate(file, { stems: ["vocals", "drums"] })`.

## Hosted jobs

Hosted actions need a Stencil login and a model available on the omp pass. Use `media.job` for raw model inputs, new operations and cross-cell scheduling. Discovery and schema lookup request read approval; all other hosted methods use write approval under `media`.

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

## OpenAI Sound

`media.sound` makes sound effects, ambience, instrumental music and speech, together in one clip if you like, as 48 kHz stereo WAV files. It is off by default and needs:

- `media.sound.enabled` set to `true`, with `media.enabled` left on.
- A ChatGPT login (`/login openai-codex`) on a paid plan. An OpenAI API key cannot use Sound.

It changes nothing about `media.audio` and `media.speech`, which never use Sound. Every generation counts against the plan's Sound limits. omp learns of a limit only when the service refuses a request, and does not switch accounts for it. Clips and voices belong to the login that made them.

```js
const { files: [hum] } = await media.sound.gen("a low engine hum in a metal hallway", { duration: 5, outputPath: "hum.wav" });
await media.sound.extend(hum, "the same hum, then a heavy door slams", { after: 4, outputPath: "hum-long.wav" });
```

- `gen(prompt, options)` needs `duration`, 0.1 to 180 seconds in 0.1 s steps. Options: `voice`, `transcript`, `transcriptMode`, `sections`, `genres`, `instruments` and `keywords` (up to five each), `language`, `seed`, `sampling` and `retryId`. Unknown options are errors.
- `extend(audio, prompt, options)` continues a clip that `media.sound` saved (`audio` is a path or one entry of `files`), for `after` more seconds (default 15), and saves both parts as one file of up to 180 seconds. It keeps the clip's voice. A saved clip carries its task ID and a digest of its audio, and the service continues its own copy, so a clip that was made louder, trimmed or otherwise edited is refused.
- `voices(query, { source, limit })` lists your saved voices, then OpenAI's catalog. A query ranks them by whole words in their description. `preview(voice)` saves a catalog voice's sample; saved voices have none.
- `clips({ cursor })` lists past clips, 20 at a time. `fetch(id, options)` saves one again without generating it. To fetch an extension, pass the clip it continues as `audio`, or you get only the new part. The joined clip is saved next to `audio` under a free name, or at `outputPath` when that names another file; the clip passed as `audio` is never replaced. The service does not say which clip an extension continues, so omp cannot tell if an ID belongs to a different one: check before you use the joined file. Without `audio`, `fetch` refuses to replace a file. It also refuses to add the same extension twice.

`transcript` is a list of `{ text, start, end }` in seconds from the start of the new audio. Without times a line applies to the whole clip, and that clip cannot be extended. `transcriptMode` says whether lines are exact words (`"transcript"`, the default) or prose about vocal sounds (`"description"`). `sections` is a list of `{ description, label, start, end }`. `sampling` takes `steps` (1 to 128), `guidance` (0 to 5, or phases of `{ until, scale }`), `noise` (0 to 100) and `transcript` (phases of `{ until, keep }`). Phases run up to and including step `until`, in increasing order, and the last one ends at `steps`.

**A generation can count even if the connection drops.** The output folder, file and earlier clip are checked before anything is requested, and a failed or cancelled save leaves an existing file as it was. If the file changed while the call ran, it is kept too, and the clip is saved next to it under a free name. If a clip was made but not saved, the error gives the `fetch` call that gets it. If the reply was lost or you cancelled the call, check `clips()` before generating again. A request waits up to three minutes and its download up to 90 seconds; the cell timeout pauses meanwhile. A clip that is not ready returns `status: "running"` and no files.

`voices` and `clips` request read approval; the other methods use write approval under `media`. [Restricted folders](../approval-mode.md#restricted-folders) also cover the `audio` a `media.sound` call reads.

Sound cannot sing, imitate a named artist or take your own recordings as input. omp cannot create voices with it, because OpenAI offers no way to delete one.
