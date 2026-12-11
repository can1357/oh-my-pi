# search_mental_models

> Search the session bank's curated Hindsight mental models.

## Source

- Entry: `packages/coding-agent/src/tools/memory-search-mental-models.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/search-mental-models.md`
- Backend: `HindsightSessionState.searchMentalModels(query, limit?)` in `packages/coding-agent/src/hindsight/state.ts`, against the session's current bank.

## Registration / Visibility

- Tool metadata: `approval = "read"`, `strict = true`, `loadMode = "discoverable"`.
- Registered only for `memory.backend = "hindsight"` when Hindsight is configured (`isHindsightConfigured(loadHindsightConfig(...))`, same gate as `reflect`); absent for `"mnemopi"`, `"local"`, and `"off"`.
- Listed in `MEMORY_BACKEND_TOOL_NAMES`, so it follows backend switches with `recall`/`retain`/`reflect`.
- In unrestricted sessions with an explicit tool list, registration auto-includes it for Hindsight. Restricted lists are not widened.
- In an ordinary `tools.commands` session with `bash` active it is presented as a tool command (`search_mental_models --help`); an explicitly requested tool remains top-level.
- Read-only: allowed for read-only agents.

## Inputs

| Field   | Type      | Required | Description                         |
| ------- | --------- | -------: | ----------------------------------- |
| `query` | `string`  |      Yes | What to look for.                   |
| `limit` | `integer` |       No | Maximum models to return (>= 1).    |

## Outputs

- No match: `No mental models matched.`
- Otherwise `Found N mental model(s):` followed by `i. [score] name (id)` and an opening snippet (up to 280 characters, not the full model), one block per model. `details = { count }`.

## Errors

- Search requires Hindsight 1.3.2 or later, `hindsight.mentalModelsEnabled`, and a nonblank query.
- Throws `Hindsight backend is not initialised for this session.` when no state exists.
- Backend failures are logged (`search_mental_models failed`) and rethrown.
