Use `await media.<kind>.<action>(…)` in eval. Read the topic for your task first:
{% for group in namespaces %}
- `media.{{ group.name }}`: {{ group.actions }} → `help://eval/media.{{ group.name }}`
{% endfor %}

JavaScript takes positional arguments and a trailing options object. Python takes snake_case methods and keyword options (`outputPath` → `output_path`). Results have the same keys in both.

- File inputs: a path, Python `Path`, HTTPS URL, or a previous result's `files[0]`. Hosted models receive local files via upload.
- `outputPath`: file or `dir/`; omit for a temporary directory. Use the actual returned path; the extension follows the format produced.
- File-producing actions return `{ files: [{ path, size, contentType?, field? }], model, provider?, jobId?, text?, adjustments? }`. `silent: true` suppresses the printed summary, not images or errors.
- Use `model` to pin a model; otherwise the action uses the one the user configured for it, or selects one for the inputs. `adjustments` records conversions such as snapping a duration to a supported length.
{% if hosted %}
- Pass hosted model-specific fields in `extra`. For actions not listed above, inspect `media.job.models` and `media.job.schema`, then `run` to wait or `submit` to collect in a later cell.
- Hosted runs are billed. If a call returns a job ID or reports an unsettled job, recover it with `media.job.get(id)` rather than submitting again.
{% endif %}
