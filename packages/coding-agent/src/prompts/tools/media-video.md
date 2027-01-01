# media.video

Generate and process video files with `media.video`. Async; prints a concise summary unless `silent: true`. Shown for JavaScript; Python uses snake_case keywords (`outputPath` → `output_path`, `firstFrame` → `first_frame`). Every method returns `{ files, model, provider, jobId?, adjustments? }`; each file is `{ path, size, contentType?, field? }` and can be passed straight into another `media.*` call.

File inputs take a local path (`os.PathLike` in Python), a `{ path }` result item, a `data:` URI, or an `https://` URL. Arguments are healed to the target model's schema (units, enums, frame counts, sizes); any snapping or dropped option is listed in `adjustments`.

## Generate

- `media.video.gen(prompt?, options?)`: new clip from text, a start image, first+last keyframes, reference images, or driving audio.
  - Anchors: `image` (alias `firstFrame`), `lastFrame`, `references` (one or more images), `referenceVideos`, `audio` (boolean toggles generated audio; a file path/URL is driving audio — use `generateAudio` when passing both).
  - Controls: `duration` (`6` or `"6s"`), `resolution` (`"480p"`, `"720p"`, `"1080p"`, `"2K"`, `"4K"`), `aspectRatio` (`"16:9"`, `"9:16"`, `"1:1"`, `"auto"`), `fps`, `negativePrompt`, `promptExpansion`, `seed`.
{% if hosted_video %}
  - Omit `model` to auto-route, unless the user set the `video` role: text → `fal/veo3.1/fast`; `image` → `fal/veo3.1/fast/image-to-video`; `firstFrame`+`lastFrame` → `fal/veo3.1/fast/first-last-frame-to-video`; `references` → `fal/veo3.1/fast/reference-to-video` (`referenceVideos` → `fal/wan/v2.7/reference-to-video`); driving `audio` → `fal/ltx-2.3/audio-to-video` (with image + prompt → `fal/wan/v2.7/image-to-video`).
{% if openrouter_video %}
  - Pass an OpenRouter video model id (e.g. `google/veo-3.1`) to run `gen` on OpenRouter instead.
{% endif %}
{% elif openrouter_video %}
  - Runs on OpenRouter (`google/veo-3.1` default; also supports `alibaba/wan-2.7`, `minimax/hailuo-3`); every anchor maps onto `/v1/videos`.
{% endif %}
{% if extension_video and not hosted_video %}
  - {% if openrouter_video %}Pass `model` to run an extension's model instead{% else %}Pass `model` unless the user set the `video` role: there is no default{% endif %}. Find one with `media.job.models("", { kind: "video" })`.
{% endif %}
{% if hosted_video or extension_video %}

## Edit, Extend, Upscale, Lip-sync, Interpolate

{% if not hosted_video %}
These have no default here: always pass a `model` that fits the operation. Only `edit` may omit it, when the user set the `videoEdit` role.
{% endif %}

- `media.video.edit(video, prompt?, options?)`: restyle, retake, reframe, inpaint, swap subjects, or transfer motion onto an existing video.
  - Options: `image` (character/subject), `references`, `mask` (mask video/image or text prompt), `keepAudio` (preserve source sound), `generateAudio`, `duration`, `resolution`, `aspectRatio`, `startTime` (retake offset), `strength` (`0..1`), `orientation` (`"video"` | `"image"`), `negativePrompt`, `seed`.
{% if hosted_video %}  - Defaults to `fal/wan/v2.7/edit-video`; auto-routes to `fal/kling-video/o3/pro/video-to-video/edit` (2+ refs), `fal/pixverse/swap` / `fal/kling-video/v3/pro/motion-control` (subject image), `fal/void-video-inpainting` / `fal/ltx-2.3-quality/inpaint` (`mask`), `fal/ltx-2.3/retake-video` (`startTime`), `fal/ltx-2.3/reframe` (promptless `aspectRatio`).{% endif %}
- `media.video.extend(video, prompt?, options?)`: append (or prepend) new footage in time.
  - Options: `duration`, `direction` (`"forward"` | `"backward"`), `lastFrame`, `resolution`, `aspectRatio`, `audio`, `negativePrompt`, `seed`.
{% if hosted_video %}  - Defaults to `fal/veo3.1/fast/extend-video` (7s, 720p); `direction: "backward"` → `fal/ltx-2.3/extend-video`; `fal/vidu/q2/video-extension/pro` and `fal/pixverse/v6/extend` take 1080p or custom lengths.{% endif %}
- `media.video.lipsync(target, audio?, options?)`: sync a video or still portrait image to spoken `audio` (or `text` + `voice`).
  - Options: `video`, `image`, `text`, `voice`, `syncMode` (`"cut_off"` | `"loop"` | `"bounce"` | `"silence"` | `"remap"`), `prompt`, `resolution`, `emotion`, `seed`.
{% if hosted_video %}  - Defaults to `fal/sync-lipsync/v2` for video; still image → `fal/sync-lipsync/v3/image-to-video` (`fal/bytedance/omnihuman/v1.5` with `prompt`/`resolution`); `text` → `fal/pixverse/lipsync`; video + `emotion` → `fal/sync-lipsync/react-1`.{% endif %}
- `media.video.upscale(video, options?)`: super-resolve by `scale` (`2`, `4`) or target `resolution` (`"1080p"`, `"2K"`, `"4K"`, `"8K"`).
  - Options: `scale`, `resolution`, `fps`, `format` (`"mp4"`, `"webm"`, `"mov"`, `"gif"`), `seed`.{% if hosted_video %} Defaults to `fal/seedvr/upscale/video`; 6K/8K or FPS > 60 → `fal/bytedance-upscaler/upscale/video`.{% endif %}
- `media.video.interpolate(video, options?)`: smooth motion / raise frame rate{% if hosted_video %} via RIFE (`fal/rife/video` default; `fal/film/video` for large motion; frame-array input → `fal/rife/exr`){% endif %}.
  - Options: `factor` (`2`–`5` multiplier), `insertedFrames` (`1`–`4`), `fps`, `loop`, `sceneDetection`.
{% endif %}

Common options on every method: `model`, `outputPath` (a file or `dir/`; omit for a temp directory), `silent`, `extra` (raw model-specific fields).

```js
const clip = await media.video.gen("slow push-in on a steaming red teapot", {
  image: "teapot.png", duration: 6, resolution: "1080p", outputPath: "teapot.mp4",
});
{% if hosted_video %}
const edited = await media.video.edit(clip.files[0], "make the glaze cobalt blue", { keepAudio: true });
const longer = await media.video.extend(edited.files[0], "camera orbits to show a sunlit window");
const hd = await media.video.upscale(longer.files[0], { resolution: "4K", outputPath: "teapot-4k.mp4" });
const smooth = await media.video.interpolate(hd.files[0], { factor: 2, outputPath: "teapot-smooth.mp4" });
{% endif %}
```

<critical>
- Video jobs take 30s–5m and bill per run. Run independent clips in parallel (`Promise.all`, `asyncio.gather`); run once per requested output.
{% if hosted_video or extension_video %}
- Never rerun after an error that names a `jobId`: recover it with `media.job.get(jobId)` (billed once).
{% else %}
- Never rerun after an error; a job that started may still bill.
{% endif %}
</critical>
