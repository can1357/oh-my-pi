{% if several %}
Generates media files:
{% if image %}
- `op: "image"`: makes or edits images with the configured image-model role.
{% endif %}
{% if speech %}
- `op: "speech"`: speaks text into an audio file with the configured speech-model role.
{% endif %}
{% if hosted %}
- `op: "models"`, `"schema"`, `"run"`, `"job"`: run hosted models that make {{ kinds }} on the user's omp pass.
{% endif %}
{% elif image %}
Generates or edits images with the configured image-model role.
{% else %}
Speaks text into an audio file with the configured speech-model role.
{% endif %}

<instruction>
{% if image %}
{% if several %}
`op: "image"`, the default choice for a picture:
{% endif %}
- Write one detailed `subject` for generation or editing.
- Multiple `images`: identify each image's role in `subject` (for example, `Image 1` composition; `Image 2` lighting).
{% if image_model_required %}
- Set `model` to an image model's catalog selector: no default is configured.
{% else %}
- Specific catalog model required? Set `model`; otherwise omit it.
{% endif %}
- Text: request "sharp, legible, correctly spelled"; keep it short.
{% endif %}
{% if speech %}
{% if several %}
{% if image %}

{% endif %}
`op: "speech"`, the default choice for spoken audio:
{% endif %}
- `text`: exactly the words to say, at most {{ speech_max_chars }} characters.
{% if speech_cloud %}
- `output_path` ending in `.wav` → WAV; any other file → MP3. A model that returns only the other format writes that, under its own extension.
{% if xai_voices %}
- `voice` on xAI: {{ xai_voices }}, or a custom voice id.
{% endif %}
{% if speech_local %}
- On-device speech always writes WAV and takes its voice from the user's `tts.localVoice` setting, not `voice`. Asking for MP3 prefers a cloud model.
{% endif %}
{% else %}
- Runs on-device and always writes WAV. The voice is the user's `tts.localVoice` setting.
{% endif %}
- Omit `output_path` for a temporary directory.
{% endif %}
{% if hosted %}
{% if image or speech %}

{% endif %}
Hosted models, in three steps:
1. `op: "models"`: find a model by `query` and/or `kind`. `cursor` continues a listing.
2. `op: "schema"`: read the chosen `model`'s input schema. Field names differ per model; NEVER guess them.
3. `op: "run"`: run `model` with `input` built from that schema.

- `input` fields that name a file (`…_url`) take an `https` URL or a local file path; local files are sent for you.
- `output_path`: a file, or a directory ending in `/`. Omit it for a temporary directory. A file takes the extension of what the model returned; further outputs are numbered beside it.
- Returns the saved paths. Open the files with their own tools.
- A run can take minutes and waits for the result.
- `op: "job"` with `id`: fetch a job started earlier (an error named its id): waits if it still runs, saves its outputs, starts and bills nothing.
{% endif %}
</instruction>
{% if hosted %}

<critical>
- Every run is billed. Run once per requested result; NEVER rerun to "check" or after an error that says the job may still be running; an error that names a job id → `op: "job"`.
- Validation error → fix `input` against the schema before running again.
</critical>
{% endif %}
