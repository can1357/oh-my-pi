Lists the models a subagent can run on right now and the role presets you can name instead.

Output:
- Role presets: each chat role (`smol`, `slow`, …) and the exact model it resolves to now.
- Models: one exact `provider/model-id` per line: credentialed chat models inside this session's model scope and `task.perCallModelAllow`.

Pass a role preset or one listed model as `model` on `task` items, eval `agent()` or `workpool()`; append `:level` for a thinking level. A model not listed here fails the spawn: pick a listed one, never substitute.
