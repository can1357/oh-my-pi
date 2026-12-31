Lists the agents you can spawn with the model each runs on now, the model roles (`@smol`, `@slow`, …) with the model each resolves to, and whether `task` items and eval `agent()`/`workpool()` accept a per-call `model`, with exactly which values are approved.

- Prefer an existing agent whose model fits, or an agent whose model is the role you want.
- Pass a per-call `model` only for a one-off, and only a listed approved value not marked `unavailable`; append `:level` for a thinking level; an `@upstream` pin is part of the selector.
- `your model` means the spawn runs on your own model; `spawn fails` means a spawn of that agent fails now.
- Credentials are checked as configured, not validated: a listed model whose key the provider rejects still fails at spawn.
- Wanted model not listed? Stop and tell the user; NEVER substitute another model.
