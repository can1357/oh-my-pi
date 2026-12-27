Generates or edits images with the configured image-model role.

<instruction>
- Write one detailed `subject` for generation or editing.
- Multiple `input`: identify each image's role in `subject` (for example, `Image 1` composition; `Image 2` lighting).
- Specific catalog model required? Set `model`; otherwise omit it.
- Logo, icon, game item or anything placed on top of something else? `background: "transparent"`. With an `input` it also cuts out an existing picture.
- `quality`: only when the user asks for one. A ChatGPT login picks its own; the result names what was rendered.
- Text: request "sharp, legible, correctly spelled"; keep it short.
</instruction>
