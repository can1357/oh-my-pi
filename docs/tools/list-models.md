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

The tool is registered only for sessions that can use `task` and only when `task.perCallModel` is `on` or `eval`; it is off by default and costs no prompt tokens while per-call model is off. Metadata: `approval = "read"`, `loadMode = "discoverable"`; with `tools.commands` on it is mounted as a `bash` tool command.

## Outputs

The tool waits for pending model discovery, then discovers agents afresh, as a spawn does (an agent file edited mid-session shows its new model), and returns one text block:

1. `Your model: <provider/id>`: the caller's model.
2. `Agents (agent: model it runs on now):`: one line per agent a [task](task.md) spawn accepts now (discovered agents and the session's live agents, including ones tagged since the prompt was built, minus `task.disabledAgents` and agents a spawn refuses: the session's spawn policy, the task depth limit, and the agent the session runs as (`PI_BLOCKED_AGENT`); a session agent sharing a discovered agent's name is shadowed by it, as in a spawn): `<name>[ [user|project]]: <model>`. The model is resolved as a spawn without a per-call `model` resolves it: `task.agentModelOverrides`, then the agent's frontmatter `model`, against available models whose provider has configured credentials (keyless providers count), confined to the caller's provider under `models.offline`. Credentials are checked as configured, not validated: listing never resolves a key (no `!cmd` key runs, no OAuth token refreshes), so a configured key the provider rejects still lists the model and fails at spawn. `(@role)` follows when the selector is one role alias. `your model` means the spawn runs on the caller's model: the agent follows it, or none of its configured models is available and the spawn falls back to it (`(@role has no usable model)` / `(its configured model is unavailable)`). A model-mention agent (`m<N>`) still on its user-tagged model is pinned: that model runs or the spawn fails, so when it is unavailable or its provider has no configured credentials the line reads `<selector> (pinned; unavailable: <reason>, spawn fails)` instead of falling back. Under `models.offline`, an agent whose configured models (if any) and the caller's model all fail to resolve on the caller's provider (for example, the caller's provider is signed out) fails the spawn rather than running the caller's model: `no model (unavailable: <reason>, spawn fails)`, with `@role; ` before `unavailable` when its selector is a role alias.
3. `Model roles (@role: model it resolves to):`: each chat model role (built-in, plus custom roles in `modelRoles`) with the first model its role chain resolves to among available models a spawn may use (not on a `disabledProviders` provider; on the caller's provider under `models.offline`), with the `:level` its selector sets (`modelRoles.slow: mock/fast:high` lists `@slow: mock/fast:high (configured)`), marked `(configured)` when the role's own configured value (or configured fallback chain) resolved it, else `(default)` (built-in defaults, or another role an unconfigured role inherits, such as `@advisor` following a configured `@slow`). Roles that resolve to nothing share one `@<role>, @<role>: your model` line.
4. `Per-call model: task <on|off>, eval <on|off> (task.perCallModel: <value>)`; when a project setting differs from the operator's, both are named (`off, project: on`).
   - When either surface is on: ``Approved per-call `model` values:`` with each operator-configured role's approved selector (`<selector> (@role)`), the caller's model (`<selector> (your model)`) unless the allowlist withholds it, and each listed bundled or user agent's own frontmatter selector (`<selector> (<agent>'s own model; only when spawning <agent>)`), which approves it only on a spawn of that agent and is absent for role aliases, globs, models the allowlist excludes, agents with a `task.agentModelOverrides` entry, and session agents pinned by a `^model:level` tag (a per-call `model` is refused for those two); then `Allowlist (task.perCallModelAllow): …` when set. Nothing else is approved. When no listed agent accepts a per-call `model` (each has a `task.agentModelOverrides` entry or is pinned by a `^model:level` tag, as when the spawn policy allows only such agents), no role or caller's-model value is approved and one line says so: ``(none: no listed agent accepts a per-call `model`; …)``, or `(none: no agent can be spawned now)` when no agent is listed.
   - Each listed selector a spawn would refuse now stays listed with `; unavailable: <reason>` inside its parentheses, e.g. `mock/fast (@review; unavailable: provider "mock" is disabled (disabledProviders))`, checked in the order spawn preflight and then the executor check it:
     - The model is unavailable: no available model matches it, its provider is disabled or has no credentials, or it is not a chat model. It is still approved and works once the model is available.
     - The catalog model it resolves to is not approved: approval judges the resolved model's canonical identity, not the selector, so with literal catalog ids `mock/fast` and `mock/fast:low`, a role value `mock/fast:low` names the `mock/fast:low` model, which `task.perCallModelAllow: [mock/fast]` does not list (`it names the catalog model mock/fast:low, which a spawn does not approve: …`).
     - `models.offline` confines spawns to another provider.
     - `task.maxEffort` (or a `task.maxEffortByModel` entry for that model) is below every thinking effort the model supports (`mock/deep has no supported thinking effort at or below task.maxEffort=low`).
   - A selector whose explicit `:level` is above that effort ceiling is accepted and run at the highest supported level at or below it, noted as `; effort capped at <level> by task.maxEffort` (or `task.maxEffortByModel`).
   - When both are off (the setting changed after the tool was registered): a line says an operator enables it with `task.perCallModel: on` (or `eval` for eval calls only) in the user config (`~/.omp/agent/config.yml`); project settings cannot.

## Usage

Prefer spawning an existing agent whose model fits. Pass a per-call `model` (optional `:level`; an `@upstream` pin is part of the selector) on a [task](task.md) item or an eval `agent()` / `workpool()` call only for one-offs, and only a listed approved value. A model that is not approved or not available fails the spawn with an error naming it and the reason; it never runs on another model, including your own. An operator's [`before_subagent_spawn`](../extensions.md) extension may still route the spawn to another model, which must be approved too.
