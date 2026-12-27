Generates and edits images, and cuts subjects out of a picture in under a minute (no mask to trace).

<instruction>
- Write one detailed `subject` for generation or editing.
- Multiple `input`: identify each image's role in `subject` (for example, `Image 1` composition; `Image 2` lighting).
- Specific catalog model required? Set `model`; otherwise omit it.
- Cutout, logo, icon or game item? `background: "transparent"`. With an `input` it removes that picture's background in under a minute. It redraws the subject closely, not pixel for pixel: tell the user, and mask the original only when it must stay exact.
- `quality`: only when the user asks for one. A ChatGPT login picks its own; the result names what was rendered.
- Text: request "sharp, legible, correctly spelled"; keep it short.
</instruction>
