# generate_sound

> Generate sound effects, ambience, instrumental music or speech as a WAV file with OpenAI Sound.

## Source

- Entry: `packages/coding-agent/src/tools/generate-sound.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/generate-sound.md`
- Service client: `packages/ai/src/sound/`
- WAV joining and metadata: `packages/coding-agent/src/tts/wav.ts`
- Web card: `packages/collab-web/src/tool-render/tools/generate-sound.tsx`
- Default model: `role-defaults "sound"` in `packages/catalog/src/compat/rules/runtime/behavior.kdl`

## Requirements

- `generate_sound.enabled=true` (default `false`).
- A ChatGPT login (`/login openai-codex`) on a paid plan. An OpenAI API key cannot use Sound: OpenAI does not offer it through the API.

Every generation counts against the plan's Sound limits. omp learns of a limit only when the service refuses a request, and does not switch accounts for it. If chat switches a session to a second ChatGPT login, clips and voices from the first login are no longer visible until that login is active again.

## Inputs

| Field | Type | Used by | Description |
| --- | --- | --- | --- |
| `op` | `"generate" \| "voices" \| "create_voice" \| "result"` | all | Operation. |
| `description` | `string` | `generate`, `create_voice` | What to hear, or how the new voice sounds. Required. |
| `seconds` | `0.1`–`180` | `generate` | Length of the new audio, in 0.1 s steps. Required. |
| `output_path` | `string` | `generate`, `result`, voice preview | `.wav` file to write, relative to the session directory. |
| `genres`, `instruments`, `keywords` | `string[]` | `generate` | Up to five each. |
| `language` | `string` | `generate` | Language of the transcript. |
| `transcript` | `{ text, start?, end? }[]` | `generate` | Lines, in seconds from the start of the new audio. Without times, a line applies to the whole clip, and the clip cannot be extended. |
| `transcript_mode` | `"transcript" \| "description"` | `generate` | Whether lines are exact words or prose about vocal sounds. Default `transcript`. |
| `sections` | `{ description, label?, start?, end? }[]` | `generate` | Parts of the clip. Without times, a section describes the whole clip. `label` takes no brackets. |
| `voice_id` | `string` | `generate`, `voices` | Voice to speak with, show or preview. |
| `extend` | `string` | `generate`, `result` | Path of an unmodified clip this tool wrote. Exclusive with `voice_id`. |
| `seed` | `integer` | `generate` | Reuse for similar takes. |
| `sampling` | `object` | `generate` | Denoising controls, see [Sampling](#sampling). |
| `retry_task_id` | `string` | `generate` | Task the service left unconfirmed, resumed with its original request. |
| `script` | `string` | `create_voice` | Sentence the voice is made from, 8 to 12 seconds long when spoken. Required. |
| `query` | `string` | `voices` | Whole-word search query. |
| `source` | `"saved" \| "catalog"` | `voices` | Limit the list to the account's saved voices or OpenAI's catalog. |
| `limit` | `1`–`50` | `voices` | Voices to list. Default `10`. |
| `task_id` | `string` | `result` | Clip to fetch again. |
| `after` | `string` | `result` | Cursor from the previous list, for older clips. |

## Operations

- `generate` writes a 48 kHz stereo 16-bit WAV. With `voice_id` it speaks the transcript in that voice. With `extend` it writes the earlier clip and its continuation as one file.
- `voices` lists the account's saved voices, marked as saved, then OpenAI's voice catalog. A query ranks them by whole-word matches in their description. With `voice_id` it shows that voice, and with `output_path` as well it saves the voice's preview. Only catalog voices have previews.
- `create_voice` makes a voice from a description and saves it to the ChatGPT account. The voice can then be used here and in ChatGPT.
- `result` downloads a finished clip again. Pass `extend` with the earlier file when fetching a pending extension so both parts are joined. Without `task_id` it lists the account's clips, newest first, 20 at a time.

## Outputs & Side Effects

- File-writing calls stage to a temporary sibling and rename into place, so a failed in-place extension leaves the earlier clip intact.
- `voices` and `result` without an `output_path` need read approval; everything that writes a file needs write approval.
- OpenAI offers no way to delete a saved voice, so `create_voice` asks for confirmation in every approval mode except `yolo` (which is the default, and also what subagents run in). There, only the model's instructions make it ask first. Set `tools.approval.generate_sound` to `prompt` to confirm every call, or `deny` for unattended runs.

## Extending clips

Each saved clip carries its task ID as a comment in the WAV metadata, so `extend` needs only the file. It must still be a 48 kHz stereo 16-bit WAV with that comment intact. Editing a clip does not change what the service continues: it always continues the audio it generated.

A clip fetched through `result` without `extend` holds only its own audio, so an extension fetched alone holds only the new part.

## Sampling

| Field | Type | Description |
| --- | --- | --- |
| `steps` | `1`–`128` | Denoising steps per block. |
| `guidance` | `0`–`5`, or `{ until, scale }[]` | How strongly the audio follows the request. `0` turns guidance off. |
| `noise` | `0`–`100` | Noise added while denoising. `0` adds none. |
| `transcript` | `{ until, keep }[]` | Phases in which guidance compares against audio that also has the transcript. |

Phases run up to and including step `until`, in increasing order, and the last one ends at `steps`.

## Limits & Errors

- The whole recording, including an extended clip, can last 180 seconds.
- A request stops waiting after five minutes. The service may still finish the clip: check `result` without `task_id` before generating again.
- If a download or local save fails after a clip is generated, the error includes its task ID so it can be recovered with `result` without paying again.
- No songs with vocals, no imitation of a named artist, no voice cloning, and no audio as input.
- Loudness is whatever the service returns, which ranges from near silence to full scale. The tool does not change it.
