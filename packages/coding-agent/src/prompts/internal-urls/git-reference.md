git:// routes:
- `git://` — compact overview (HEAD, working tree summary, local branches, worktrees, tags, recent commits).
- `git://status` (`?untracked=no|normal|all`, repeatable `?path=`) — working-tree status buckets (`Unmerged`, `Staged`, `Unstaged`, `Untracked`) and upstream ahead/behind.
- `git://log[/<rev>|<a..b>]` (`?limit=<1-200>` default 30, `?path=<p>`, `?grep=<text>`) — commit history.
- `git://diff`, `git://diff/staged`, `git://diff/unstaged`, `git://diff/<base>`, `git://diff/<a..b>`, `git://diff/<a...b>` (`?stat=1`, repeatable `?path=`) — numstat + patch (patches >64 KiB spill to `local://<N>.log`).
- `git://commit/<rev>` (`?stat=1`, repeatable `?path=`) — commit metadata, numstat, and patch (spills >64 KiB).
- `git://branch/<name>` — branch tip, ahead/behind vs default branch, recent commits.
- `git://tag/<name>` — tag target commit details and co-located tags.

Range semantics: `a..b` compares tips directly (or lists commits in `b` excluding `a`); `a…b` (on `git://diff`) uses `merge-base(a, b)` as the base (`merge-base..b`).

For historical file/tree inspection and search at a git revision, `read`, `grep`, `glob`, `ast_grep`, and `find` accept `rev`.
