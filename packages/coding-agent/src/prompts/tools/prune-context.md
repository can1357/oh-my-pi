Inspect what fills the active context, then surgically drop stale images and bulky tool outputs you no longer need.

Modes:
- `inspect` (default): totals plus the heaviest tool results (`toolCallId`, tool, turn, tokens, preview). Changes nothing. `limit` caps the list (default 15).
- `images`: replace older images with a short placeholder; `keepRecent` keeps the newest N (default 0).
- `elide`: replace tool-result text with a one-line placeholder pointing at a recoverable `local://` artifact. Name results via `toolCallIds` from `inspect`, and/or sweep every result of at least `minTokens` tokens outside the last `keepRecent` turns (default 2). `summary` replaces the placeholder's default label.
- `shake`: mechanical sweep eliding heavy tool results and large fenced/XML blocks across history, keeping a small recent tail.

Rules:
- `inspect` before `elide`; elide only output you have finished using.
- Elided output stays recoverable: read the placeholder's `local://` URL when needed again.
- Skill content and already-pruned results are never elided.
