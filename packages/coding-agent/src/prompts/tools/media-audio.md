Generate, separate, isolate, and edit non-speech audio (SFX, music, stems, foley) with `media.audio`. Methods are async and print a summary unless `silent: true`. Shown for JS; Python uses `snake_case` keywords (`outputPath` → `output_path`, `fromVideo` → `from_video`). For speech, TTS, or transcription use `media.speech`.

All methods return `{ files: [{ path, size, contentType?, field? }], model, provider?, jobId?, adjustments?, raw? }`; `separate` also returns `stems` keyed by output field (`vocals`, `drums`, `target`, `residual`, …). File inputs accept a local path, `{ path }` (e.g. `res.files[0]`), or an `https://` URL. Shared options on every method: `outputPath` (file or `dir/`; extension infers `format`), `format`, `bitrate`, `model` (`fal/<slug>`), `silent`, `extra` (raw model-specific fields).

{% if not hosted_audio %}
**Stencil Cloud audio is not available here, so the `fal/` models and defaults below do not apply.** Always pass a `model` from `media.job.models("", { kind: "audio" })`. Only `music` and `sfx` may omit it, when the user set the `music` or `audio` role.
{% endif %}

- `media.audio.sfx(prompt, opts?)` — sound effects and foley. Default `fal/elevenlabs/sound-effects/v2` (0.5–22s, `loop`, `promptInfluence`); `duration` > 22s auto-routes to `fal/stable-audio-3/small/sfx/text-to-audio` (≤120s).
  - Options: `duration` (seconds or `"8s"`/`"500ms"`), `loop`, `promptInfluence` (0–1), `negativePrompt`, `expandPrompt`, `seed`, `guidance`, `steps`, `fps`, `loras` (`[{ path, scale? }]`).
- `media.audio.music(prompt, opts?)` — generate music. Default `fal/elevenlabs/music` (3–600s, `force_instrumental`; no lyrics field); `lyrics` → `fal/minimax-music/v2.6`; `image` → `fal/lyria3`; `referenceAudio` → `fal/minimax-music` (reference song >15s `.wav`/`.mp3`).
  - Options: `lyrics` (`[Verse]`/`[Chorus]` tags), `instrumental`, `duration` (seconds or `"1:30"`), `tags` (string or list, ACE-Step), `image`, `referenceAudio`, `negativePrompt`, `expandPrompt`, `seed`, `guidance`, `steps`, `sampleRate`.
- `media.audio.separate(input, opts?)` — split stems or extract a prompted/spanned/visual target; also returns `stems` keyed by output field.
  - Default `fal/demucs` (`stems`: `vocals`, `drums`, `bass`, `other`, `guitar`, `piano`; requesting `guitar`/`piano` auto-upgrades `variant` to `htdemucs_6s`; other `variant` values: `htdemucs`, `htdemucs_ft`, `hdemucs_mmi`, `mdx`, `mdx_extra`, `mdx_q`, `mdx_extra_q`).
  - Pass `prompt` → `fal/sam-audio/separate`; `spans` (`[{ start, end, include? }]`) → `fal/sam-audio/span-separate`; video input or `maskVideo` → `fal/sam-audio/visual-separate`. `quality`: `"fast"|"balanced"|"quality"` (SAM).
- `media.audio.isolate(input, opts?)` — strip background noise/music to one clean voice file. Default `fal/elevenlabs/audio-isolation` (accepts audio or video files); `model: "fal/deepfilternet3"` for 48 kHz speech denoising with `format`/`bitrate`.
- `media.audio.fromVideo(video, opts?)` — synchronized foley/score for a video. Default `fal/kling-video/video-to-audio` (3–20s `.mp4`/`.mov`).
  - `sfxPrompt` and `musicPrompt` map to Kling's sound-effect and background-music prompts (each ≤200 chars; omitted prompts are sent as `null` so Kling's built-in drag-race defaults never apply). `prompt` is a general audio/SFX prompt. `asmr` enables ASMR mode.
  - `model: "fal/mmaudio-v2"` generates video-muxed foley up to 30s with `duration`, `negativePrompt`, `seed`, `guidance`, `steps`.
- `media.audio.edit(audio, prompt, opts?)` — remix the whole clip (`strength` 0–1, `duration`) OR inpaint a segment (`start`, `end` in seconds).
  - Remix default: `fal/stable-audio-3/small/music/audio-to-audio`; inpaint default: `fal/stable-audio-3/small/music/audio-inpainting`. Pass `lyrics` (or `mode: "lyrics"` on ACE-Step) to route to `fal/ace-step/audio-to-audio` (remix, where `originalPrompt` defaults to `tags`/`prompt`) or `fal/ace-step/audio-inpaint`.
  - Passing `extendAfter`/`extendBefore`/`after`/`before` routes to outpainting.
- `media.audio.extend(audio, prompt, opts?)` — causal outpainting (`after`, `before` in seconds; `after` defaults to 15 when both omitted). Default `fal/stable-audio-3/small/music/audio-outpainting` (up to 120s; `model: "fal/stable-audio-3/medium/audio-outpainting"` up to 380s); `lyrics` → `fal/ace-step/audio-outpaint`.

Durations accept seconds, numeric strings, `"8s"`, `"500ms"`, `"2m"`, or `"1:30"`. Formats accept `mp3|wav|flac|ogg|opus|m4a|aac|pcm` or ElevenLabs compound values (`mp3_44100_192`); unsupported formats fall back to the closest supported one. Check `result.adjustments` for clamped durations, mapped formats, converted units, or dropped unsupported knobs.

```js
await media.audio.sfx("heavy thunderclap", { duration: 6, outputPath: "thunder.mp3" });
await media.audio.music("lo-fi jazz piano", { duration: "1:00", instrumental: true, outputPath: "lofi.mp3" });
const { stems } = await media.audio.separate("song.mp3", { stems: ["vocals", "drums"], outputPath: "stems/" });
await media.audio.isolate("noisy-interview.mp4", { outputPath: "voice.mp3" });
await media.audio.edit("song.mp3", "warm sax solo", { start: 15, end: 30, outputPath: "edited.mp3" });
```

Exotic audio utilities (`fal/audio-understanding`, `fal/ffmpeg-api/merge-audios`, `fal/workflow-utilities/{audio-compressor,impulse-response}`) run via `media.job`.
