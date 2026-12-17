# list_models

> List the role presets and exact models a subagent can be spawned on right now, for a per-call `model`.

## Source

- Entry: `packages/coding-agent/src/tools/list-models.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/list-models.md`
- Spawnable-model rules: `packages/coding-agent/src/task/spawnable-models.ts`
- Registration: `packages/coding-agent/src/tools/builtin-names.ts`, `packages/coding-agent/src/tools/registry.ts`

## Inputs

| Field    | Type     | Required | Description                                                                                                                            |
| -------- | -------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `filter` | `string` | No       | Case-insensitive substring matched against each model's `provider/id`. It filters the model list only; role presets are always listed. |

The tool is on by default. Metadata: `approval = "read"`, `loadMode = "discoverable"`; with `tools.commands` on it is mounted as a `bash` tool command.

## Outputs

The tool waits for pending model discovery, then returns one text block:

1. `Role presets:`: one line per chat role (built-in and custom; model-kind roles such as `image`, `web` and `judge` are left out), `smol → provider/id[:level]` for the exact model the role resolves to now or `smol → (no available model)`. Roles the configuration does not set end with ` (built-in default)`.
2. `Models (N):`: one exact `provider/model-id` per line for every chat model whose provider has credentials and is not disabled, narrowed by the session's `enabledModels` scope and by `task.perCallModelAllow` (the operator's and the project's lists, when set).
3. A closing note: pass a role or model as `model` on task items, eval `agent()` or `workpool()`. When `task.perCallModel` is `off`, a line says per-call `model` is disabled by `task.perCallModel`.

## Usage

Pass a listed role (`smol`, `@smol`, `pi/smol`, optional `:level`) or exact model (optional `:level`) as the `model` of a [task](task.md) item or an eval `agent()` / `workpool()` call. A role preset is resolved when the subagent spawns and the subagent stays on that exact model; `default` (and an unconfigured `task`) is your own model, marked `(your model)`. A requested model that is not usable fails the spawn with an error naming it; it never falls back to another model. See [Per-call `model`](../task-agent-discovery.md#per-call-model).
