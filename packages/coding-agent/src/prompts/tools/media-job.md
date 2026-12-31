Use `media.job` for model discovery, scheduling across cells, and operations without a specialized method. Hosted kinds here: {{ kinds }}.
{% if extension_jobs %}
Models of the user's extensions are listed first, as `<provider>/<id>`, and run only through `media.job`. Pass their ids unchanged.
{% endif %}

Shown for JS; Python uses snake_case keywords (`output_path`, `silent`).

## Methods
- `await media.job.models(query?, { kind?, category?, cursor?, limit?, silent? })` → `{ models, nextCursor? }`
  - Search hosted models. `kind`: {{ kinds }}. `category`: e.g. `text-to-image`, `image-to-video`, `video-to-video`, `text-to-audio`, `image-to-3d`, `speech-to-text`.
- `await media.job.schema(model, { silent? })` → `{ model, name, kind, category, description, required, requiredAlternatives?, summary, schema }`
  - Inspect a model's input fields. Prints a compact field summary (`*` = required); the full JSON Schema is on `.schema`. Cached in memory.
- `await media.job.run(model, input, { outputPath?, heal?, silent? })` → `{ files, model, provider, jobId, text?, adjustments?, raw? }`
  - Heal `input` against the model's schema (`heal: true` by default), upload local files, run the job, wait, and save outputs. Non-file models return `files: []` with `raw` (and `text` if present).
- `await media.job.submit(model, input, { heal?, silent? })` → `{ jobId, model, status, queuePosition?, adjustments? }`
  - Upload inputs and enqueue once. Keep the handle or copy `jobId` to another cell. Choose where to save files when collecting them.
- `await media.job.get(id, { outputPath?, wait?, silent? })` → unified result (or `{ jobId, model, status, queuePosition?, files: [] }` when `wait: false` and still running)
  - Fetch or wait for an existing job (`wait` defaults to `true`). Starts and bills nothing; aborting stops waiting without cancelling the job.
- `await media.job.cancel(id, { silent? })` → `{ jobId, model, status }`
  - Request cancellation of a queued or running job; finished jobs are left as-is. Both `get` and `cancel` take an ID or a `submit` result.

## Example
```js
const { models } = await media.job.models("tryon");
const model = "fal/fashn/tryon/v1.5";
await media.job.schema(model);
const task = await media.job.submit(model, { model_image: "person.jpg", garment_image: "coat.png" });
// In a later cell, collect the same job. Do not submit it again.
const { files: [out] } = await media.job.get(task, { outputPath: "tryon.png" });
```

## Notes
- **Schema healing (`heal: true`):** camelCase and typo keys, scalar/array coercions, unit conversions (`"30s"` ↔ `30000` ms, `"4K"` ↔ `"2160p"`, `"16x9"` → `"16:9"`), nearest-enum snapping, range clamping, partial nested object merging over defaults, and boolean `sync_mode` stripping happen automatically and are logged in `adjustments`. Set `heal: false` for strict raw submission.
- **File fields:** pass local file paths (or `{ path }` / `Path`), or `https://` URLs. Local files are uploaded automatically; data URIs are rejected (1 MiB body limit).
- **Pricing refusals:** if a model is refused as impossible to price in advance, nothing ran or was billed — pick another model.
- **Long runs:** `run` and `get(..., { wait: true })` pause the cell timeout while waiting. Check `schema(model)` before running an unfamiliar model rather than guessing required inputs.
