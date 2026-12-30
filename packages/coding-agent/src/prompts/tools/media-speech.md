Use `media.speech` for the speech actions below. Methods are async and print a summary unless `silent: true`. Shown for JS; Python uses snake_case keywords (`outputPath` → `output_path`) and accepts `os.PathLike` paths. Every method takes `model` (a catalog selector{% if hosted_tts or hosted_stt or hosted_audio %}, or a hosted `fal/<slug>`{% endif %}), `outputPath` (file or `dir/`), `silent`, and `extra` (raw model-specific fields). Fixable mismatches (voices, languages, formats, speed bounds, units) are healed and listed in `adjustments`.

{% if tts %}
- `media.speech.speak(text, options?)` → `{ files, model, provider, jobId?, adjustments?, raw? }` — synthesize `text` into audio.
  - Options: `voice`, `language` (ISO code, English name, or `"auto"`), `speed`, `pitch`, `volume`, `emotion`, `instructions` (delivery style or voice-design description){% if hosted_tts %}, `referenceAudio` (local path or `https://` URL for one-step zero-shot voice cloning), `referenceText`{% endif %}, `format` (`mp3`/`wav`/`opus`/`flac`/`aac`/`pcm`), `sampleRate`, `bitRate` (bps or kbps), `seed`, `timestamps`, `outputPath`, `model`, `extra`.
  - Omit `model` to use the session's `speech` role chain{% if speech_local %} (local speech writes WAV and clamps `speed` to 0.8–1.3){% endif %}. Non-WAV formats and non-English languages prefer cloud or hosted models when available.
{% if hosted_tts %}
  - Hosted models: pass `fal/<slug>` — e.g. `fal/elevenlabs/tts/eleven-v3`, `fal/gemini-tts`, `fal/minimax/speech-2.6-hd`, `fal/kokoro/american-english`, `fal/f5-tts`. Omit `model` with `referenceAudio` to auto-route to a cloning model. Find more with `media.job.models("", { kind: "tts" })` or `{ kind: "audio" }`.
  - Voice-design models (`fal/qwen-3-tts/voice-design/1.7b`, `fal/minimax/voice-design`) require `instructions` describing the voice; zero-shot models (`fal/f5-tts`, `fal/zonos2`, `fal/index-tts-2/text-to-speech`) require `referenceAudio`.
{% endif %}
{% endif %}
{% if stt %}
- `media.speech.transcribe(audio, options?)` → `{ text, language?, duration?, segments?, words?, files, model, provider, jobId?, adjustments?, raw? }` — transcribe local audio (or a `{ path }` file from another `media.*` call) or an `https://` URL.
  - Options: `language` (ISO code, name, or `"auto"`), `diarize`, `timestamps` (`true` | `"word"` | `"segment"`), `punctuation`, `keyterms`, `prompt`, `tagAudioEvents`, `task` (`"transcribe"` | `"translate"`), `temperature`, `outputPath` (writes `.txt`, `.srt`, `.vtt`, or `.json`), `model`, `extra`.
  - Omit `model` to use the session's `dictation` role chain{% if stt_local %} (on-device when configured){% endif %}{% if hosted_stt %}; hosted `fal/elevenlabs/speech-to-text/scribe-v2` (diarization, keyterms) and `fal/wizper` (translation) are also available{% endif %}.
{% endif %}
{% if hosted_tts %}
- `media.speech.dialogue(turns, options?)` → `{ files, model, provider, jobId?, adjustments? }` — multi-speaker speech from `turns: [{ text, voice?, speaker?, referenceAudio? }]` or a `"Name: line"` script string with `speakers: { Name: voice | { voice?, referenceAudio? } }`.
  - Options: `speakers`, `language`, `instructions`, `format`, `seed`, `outputPath`, `model`, `extra`. Defaults to `fal/elevenlabs/text-to-dialogue/eleven-v3` (or `fal/vibevoice/7b` when a turn carries `referenceAudio`); `fal/gemini-tts` and `fal/vibevoice` also work.
{% endif %}
{% if hosted_audio %}
- `media.speech.convert(audio, options?)` → `{ files, model, provider, jobId?, adjustments? }` — speech-to-speech voice conversion. Pass `voice` (preset voice, `fal/elevenlabs/voice-changer`) or `referenceAudio` (target voice sample, `fal/chatterbox/speech-to-speech`).
  - Options: `voice`, `referenceAudio`, `removeNoise`, `mode` (`"speech"` | `"singing"`), `format`, `sampleRate`, `bitRate`, `seed`, `outputPath`, `model`, `extra`.
{% endif %}

```js
{% if tts %}const { files: [clip] } = await media.speech.speak("Hello from Stencil.", { outputPath: "hello.mp3" });
{% endif %}{% if stt %}const { text, segments } = await media.speech.transcribe({% if tts %}clip{% else %}"recording.wav"{% endif %}, { diarize: true, outputPath: "out.srt" });
{% endif %}{% if hosted_audio %}await media.speech.dialogue([{ voice: "Rachel", text: "Ready?" }, { voice: "Adam", text: "Let's go." }], { outputPath: "scene.mp3" });
{% endif %}```

{% if hosted_tts or hosted_audio %}
For vendor-specific reusable voice artifacts (Qwen3-TTS `.safetensors` embeddings via `fal/qwen-3-tts/clone-voice/1.7b`, Kling video voice IDs via `fal/kling-video/create-voice`), use `media.job.run(...)`.
{% endif %}
