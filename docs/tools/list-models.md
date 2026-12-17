# list_models

> List the agents a session can spawn with the model each runs on now, the model roles and what they resolve to, and the per-call `model` values that are approved.

## Source

- Entry: `packages/coding-agent/src/tools/list-models.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/list-models.md`
- Output template: `packages/coding-agent/src/prompts/tools/list-models-result.md`
- Agent list and agent model selectors: `packages/coding-agent/src/task/index.ts` (`listSpawnableAgents`, `configuredAgentModels`)
- Grant rules: `packages/coding-agent/src/task/model-approval.ts`
- Registration: `packages/coding-agent/src/tools/builtin-names.ts`, `packages/coding-agent/src/tools/registry.ts`

## Inputs

`list_models` has no arguments.

The tool is on by default for sessions that can use `task`. Metadata: `approval = "read"`, `loadMode = "discoverable"`; with `tools.commands` on it is mounted as a `bash` tool command.

## Outputs

The tool waits for pending model discovery, then returns one text block:

1. `Your model: <provider/id>`: the caller's model.
2. `Agents (agent: model it runs on now):`: one line per agent the [task](task.md) tool offers (discovered and session agents, minus `task.disabledAgents` and agents the session's spawn policy denies): `<name>[ [user|project]]: <model>`. The model is resolved as a spawn without a per-call `model` resolves it: `task.agentModelOverrides`, then the agent's frontmatter `model`, against available models with working credentials, confined to the caller's provider under `models.offline`. `(@role)` follows when the selector is one role alias. `your model` means the spawn runs on the caller's model: the agent follows it, or none of its configured models is available (`(@role unavailable)` / `(configured model unavailable)`).
3. `Model roles (@role: model it resolves to):`: each chat model role (built-in, plus custom roles in `modelRoles`) with the first model its role chain resolves to among available models, marked `(configured)` or `(built-in default)`. Roles that resolve to nothing share one `@<role>, @<role>: your model` line.
4. `Per-call model: task <on|off>, eval <on|off> (task.perCallModel: <value>)`; when a project setting differs from the operator's, both are named (`off, project: on`).
   - When either surface is on: ``Approved per-call `model` values:`` with each operator-configured role's approved selector (`<selector> (@role)`), the caller's model (`<selector> (your model)`) unless the allowlist withholds it, and `the selected bundled or user agent's own model`; then `Allowlist (task.perCallModelAllow): …` when set. These are exactly the selectors the task and eval descriptions advertise; nothing else is approved.
   - When both are off: a line says an operator enables it with `task.perCallModel: on` (or `eval`) in the user config (`~/.omp/agent/config.yml`); project settings cannot.

`details` carries `activeModel`, `agents` (`{ name, source, model?, modelRole?, unavailable }[]`), `roles` (`{ role, model?, configured }[]`), `perCallModel` (`{ task, eval, setting }`), `approved` (`{ role, patterns }[]`), `parentModel` (when approved) and `allowlist`.

## Usage

Prefer spawning an existing agent whose model fits. Pass a per-call `model` (optional `:level`) on a [task](task.md) item or an eval `agent()` / `workpool()` call only for one-offs, and only a listed approved value. A model that is not approved or not available fails the spawn with an error naming it and the reason; it never runs on another model, including your own.
