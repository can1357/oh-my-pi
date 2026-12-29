{% if image and hosted %}
Generates or edits images with the configured image-model role (`op: "image"`), and runs hosted models that make {{ kinds }} on the user's omp pass.
{% elif image %}
Generates or edits images with the configured image-model role.
{% else %}
Runs hosted models that make {{ kinds }} on the user's omp pass.
{% endif %}

<instruction>
{% if image %}
{% if hosted %}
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
{% if hosted %}
{% if image %}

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
