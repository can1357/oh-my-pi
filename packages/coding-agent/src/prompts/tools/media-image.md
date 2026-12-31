# media.image

Create, edit, and transform images into files. Async; prints a concise summary unless `silent: true`, and shows generated raster images inline. Shown for JavaScript; Python uses snake_case keywords (`outputPath` → `output_path`{% if hosted_image %}, `removeBg` → `remove_bg`{% endif %}).

Every method returns `{ files: [{ path, size, contentType?, field?, width?, height? }], model, provider?, jobId?, text?, adjustments? }`.
- File inputs (`image`, `images`, `mask`, `references`) accept a local path, `PathLike` (Py), `{ path }` (e.g. `res.files[0]`), `https://` URL, or data URI.
- `outputPath`: file path, or directory ending in `/`; omit for a temp directory. Extra outputs are numbered beside a file path. The extension of a file path selects the output format when the model supports it.
- Common options on all methods: `model`, `outputPath`, `silent`, `extra` (raw model-specific fields).
- Minor mismatches (aspect separators, bounds, aliases, unsupported optional knobs) are healed automatically and reported in `adjustments`.

## Generate & Edit

- `media.image.gen(prompt, options?)`: text-to-image.
  - Options: `aspectRatio` (`"1:1"`, `"16:9"`, `"9:16"`, `"4:3"`, `"3:4"`, `"3:2"`, `"2:3"`, `"21:9"`, `"auto"`), `resolution` (`"0.5K"`, `"1K"`, `"2K"`, `"4K"`), `size` (`"WIDTHxHEIGHT"`), `count`, `outputFormat` (`"png"`/`"jpeg"`/`"webp"`), `negativePrompt`, `seed`, `guidanceScale`, `steps`, `style`, `model`, `outputPath`, `extra`.
  - Text inside images: ask for `"sharp, legible, correctly spelled"` and keep it short.
- `media.image.edit(images, prompt?, options?)`: edit or remix one or more images (`images` may be one input or an array).
  - Multiple references: refer to them in `prompt` as `Image 1`, `Image 2`, etc.
  - Options: same as `gen`, plus `strength` (`0..1`), `references` (secondary style/character refs){% if hosted_image %}, `mask` (routes to inpaint){% endif %}.
{% if image_model_required %}
- `model` is required on `gen` and `edit` (no default image role is configured).
{% elif hosted_image %}
- Omit `model` for the default image model; pass a catalog selector or any `fal/<slug>` (discover with `media.job.models(query, { kind: "image" })`).
{% else %}
- Omit `model` for the default image role; pass a catalog selector `provider/model-id` to choose a specific configured model (Gemini, GPT-Image, Codex hosted, xAI, OpenRouter, ...). Role-based runs drop unsupported knobs (e.g. `seed`, `steps`) and report them in `adjustments`.
{% endif %}
{% if image_background %}
- Cutout, logo or icon: `background: "transparent"` (PNG or WebP; role-based OpenAI image models only, a `fal/` `model` ignores it). They also take `quality` (`"auto"`, `"low"`, `"medium"`, `"high"`).
- `edit` with `background: "transparent"` redraws the subject closely, not pixel for pixel.{% if hosted_image %} `removeBg` keeps the original pixels.{% endif %}
{% endif %}

```js
const { files: [img] } = await media.image.gen("red ceramic teapot on walnut table", { aspectRatio: "16:9", outputPath: "teapot.png" });
await media.image.edit(img, "change glaze to cobalt blue", { outputPath: "teapot-blue.png" });
```
{% if hosted_image %}

## Specialized Transforms (Hosted)

- `media.image.removeBg(image, options?)`: transparent PNG cutout (default `fal/bria/background/remove`).
  - Options: `outputFormat`, `outputMask`, `refineForeground`, `cropToBbox`, `seed`, `model`, `outputPath`, `extra`.
- `media.image.upscale(image, options?)`: super-resolution (default `fal/recraft/upscale/crisp`; auto-selects `fal/seedvr/upscale/image` for `scale`/`targetResolution`).
  - Options: `scale` (`2`/`4`), `targetResolution` (`"1080p"`, `"2K"`, `"4K"`), `mode` (`"crisp"` | `"creative"`), `seamless`, `prompt`, `creativity`, `resemblance`, `detail`, `face`, `outputFormat`, `seed`, `model`, `outputPath`, `extra`.
- `media.image.inpaint(image, mask, prompt, options?)`: fill masked white regions (default `fal/flux-pro/v1/fill`).
  - Options: `references`, `negativePrompt`, `size`, `aspectRatio`, `count`, `strength`, `outputFormat`, `seed`, `guidanceScale`, `steps`, `model`, `outputPath`, `extra`.
- `media.image.erase(image, options?)`: remove objects/text without specifying replacement. Pass `mask` (default `fal/bria/eraser`), `prompt` (default `fal/object-removal`), or `boxes` (`fal/object-removal/bbox`).
  - Options: `mask`, `prompt`, `boxes`, `maskExpansion`, `preserveAlpha`, `aspectRatio`, `outputFormat`, `seed`, `model`, `outputPath`, `extra`.
- `media.image.outpaint(image, options?)`: expand canvas or reframe. Pass `expand: { top, right, bottom, left }` (default `fal/flux-2-pro/outpaint`), `aspectRatio`/`size` (default `fal/ideogram/v3/reframe`), or `zoomOut`.
  - Options: `expand` (or `top`/`right`/`bottom`/`left`), `zoomOut`, `aspectRatio`, `size`, `resolution`, `prompt`, `negativePrompt`, `count`, `outputFormat`, `seed`, `model`, `outputPath`, `extra`.
- `media.image.vectorize(image, options?)`: raster to SVG (default `fal/recraft/vectorize`; alt `fal/image2svg`).

```js
const { files: [cut] } = await media.image.removeBg("teapot.png", { outputPath: "cutout.png" });
await media.image.upscale(cut, { scale: 4, outputPath: "cutout-4x.png" });
await media.image.vectorize("logo.png", { outputPath: "logo.svg" });
```

Vision detectors (SAM, Florence, depth/pose preprocessors), virtual try-on, DSP filters, and custom LoRA/finetune models live in `media.job` (`help://eval/media.job`).

<critical>
- Hosted runs are billed. Run once per requested output; if an error names a job id, fetch it with `media.job.get(id)` instead of rerunning.
</critical>
{% endif %}
