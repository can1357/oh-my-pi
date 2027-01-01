Generate, retexture, rig and animate 3D models with `media.mesh`. Methods are async and print what they did unless `silent`. Shown for JavaScript; Python takes the same options as snake_case keywords (`outputPath` → `output_path`). Every method returns `{ files, model, provider?, jobId?, adjustments?, raw? }`, where each file is `{ path, size, contentType?, field? }`. File arguments accept a local path, `{ path }` file object from another `media` call, or `https://` URL.

{% if not hosted_mesh %}
**Stencil Cloud 3D models are not available here, so the `fal/` models and defaults below do not apply.** Always pass a `model` from `media.job.models("", { kind: "3d" })`. Only `gen` may omit it, when the user set the `mesh` role.
{% endif %}

- `media.mesh.gen(input?, options?)`: generate a 3D mesh from a text prompt, single image, multi-view image array, or named `{ front, back, left }` views.
  - Positional `input`: prompt (`"red ceramic teapot"`), image path/URL/`{ path }` (`"kettle.png"`), image array (`["front.png", "back.png", "left.png"]`), or full options object (`{ image, prompt, ... }`).
  - Defaults follow your input and options: `fal/trellis` (single image), `fal/trellis/multi` (image array), `fal/hunyuan3d/v2/multi-view/turbo` (`views: { front, back, left }`), `fal/hyper3d/rodin/v2.5/text-to-3d` (text). A non-GLB format or `.usdz`/`.fbx`/`.obj`/`.stl` `outputPath`, `rig`, `topology: "quad"`, `pose`, `pbr`, `bbox`, `tier`, or image+prompt automatically picks a capable model unless `model` is pinned.
  - Options: `prompt`, `image`, `images`, `views`, `model`, `outputPath` (extension infers `format`), `format` (`glb`|`obj`|`fbx`|`usdz`|`stl`), `textured`, `pbr`, `material` (`pbr`|`shaded`|`all`|`none`), `textureSize` (`512`..`4096` or `"1K"`..`"4K"`), `hdTexture`, `texturePrompt`, `textureImage`, `topology` (`triangle`|`quad`), `polycount` (e.g. `50000` or `"50k"`), `resolution` (`256`..`1536`), `remesh`, `simplify` (`0.9`..`0.98`), `pose` (`t-pose`|`a-pose`|`none`), `rig` (`true` or rig options), `tier` (`fast`..`max`), `quality`, `conditionMode`, `bbox`, `steps`, `guidanceScale`, `seed`, `extra`, `silent`.
  - Pinned specialized models: `fal/sam-3/3d-objects` (object segmentation + reconstruction; omitting `prompt` sends `prompt: null` instead of fal's `"car"` default) and `fal/sam-3/3d-body` (body shape/pose). Pass model-specific knobs (`mask_urls`, `box_prompts`, `point_prompts`, `mask_url`, `include_mhr_params`, …) via `extra`.
- `media.mesh.retexture(mesh, image, options?)`: retexture an existing mesh from a reference image (`fal/trellis-2/retexture`). `mesh` accepts a local `.glb`/`.obj`/`.ply`/`.stl` or an `https://` URL.
  - Options: `textureSize` (`1024`|`2048`|`4096`, default `2048`), `resolution` (`512`|`1024`), `steps`, `guidanceScale`, `seed`, `outputPath`, `model`, `extra`, `silent`. Also accepts one options object `{ mesh, image, ... }`.
- `media.mesh.rig(mesh, options?)`: auto-rig a humanoid GLB mesh and optionally apply Meshy preset animations. Uses `fal/meshy/rigging`, automatically switching to `fal/meshy/rigging/multi-animation` for 2+ animation IDs.
  - Options: `height` (meters, e.g. `1.75` or `"180cm"`), `fingers`, `skeleton` (`mixamo`, `ue5_mannequin`, `unity_humanoid`, `maya_human_ik`, `blender_rigify_basic_human`, `max_biped`, `cc5_hd_neutral_base`, `daz_genesis9`, `meshyrig`; short aliases like `"ue5"`, `"unity"`, `"blender"` work), `animation` (single ID `0..696`, or `true` for `92`), `animations` (`1..10` IDs in `0..696`), `outputPath`, `model`, `extra`, `silent`.
- `media.mesh.motion(prompt, options?)`: generate 3D human skeletal motion from text (`fal/hunyuan-motion`, or `fal/hunyuan-motion/fast` with `fast: true`).
  - Options: `duration` (`0.5`..`12` seconds, e.g. `"4.5s"` or `"6500ms"`), `format` (`fbx`|`dict`; `.json` `outputPath` selects `dict`), `fast`, `guidanceScale` (`1`..`10`), `seed`, `outputPath`, `model`, `extra`, `silent`.
  - With `format: "dict"`, the motion payload is returned in `raw` and written to `outputPath` when given (e.g. `"walk.json"`); `files` is empty without `outputPath`.

```js
const { files: [glb] } = await media.mesh.gen("teapot.png", { outputPath: "teapot.glb", textureSize: "2K" });
const { files: [rigged] } = await media.mesh.rig("hero.glb", { skeleton: "unity", height: "180cm", animations: [0, 92] });
await media.mesh.motion("person waving hello", { duration: "4s", outputPath: "wave.fbx" });
```

- Safe mismatches (enum snapping, unit strings like `"50k"`/`"4K"`/`"95%"`/`"180cm"`/`"4.5s"`, Rodin bbox/addons shapes, seed wrapping, unsupported optional knobs) are healed automatically and listed in `result.adjustments`.
- Cost safety: `hdTexture`/`textureSize: "4K"` never auto-enables Rodin `addons: HighPack` (3× cost); Hunyuan3D `textured_mesh` is only enabled by explicit `textured: true` (3× cost). Pass `addons` explicitly in `extra` to enable HighPack.
- Specialized models not covered above (e.g. `fal/sam-3/3d-align`) run via `media.job`.
- Every call is billed and can take minutes (cell timeout pauses while waiting); recover interrupted runs with `media.job.get(jobId)`.
