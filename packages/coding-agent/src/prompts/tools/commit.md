Selective commits in a shared worktree: commit only the changes you and your subagents made while other agents and the user keep editing.

The `commit` object exists in JavaScript and Python Eval; it is not a standalone tool.

<instruction>
- `commit.draft()` attributes every changed line (HEAD → worktree) to the agent that wrote it and preselects the in-scope lines. Recorded: whatever your tools, shell commands and eval cells write, including Python, Node or Bun programs they start (text files ≤4 MiB that git does not ignore).
- Unrecorded: every change the journal holds no record of, whoever made it: the user's own edits, and writes of yours that were not recorded; NEVER preselected. `take` the ones your work produced: whole files under Unrecorded, lines in a file you edited as `left out: unrecorded`, your lines rewritten by a formatter under Review. A path with no record at all is listed by status and size (`new, 1.5KB`); its content is read when you `show` or `take` it.
- `agents`: omitted → you plus your subagents; `"self"` → your own edits only; `"ParserFix"` or `["ParserFix", "DocsWriter"]` → those subagents and theirs; `"*"` → every agent of the session.
- `repo`: omitted → the repository of the session cwd; a cwd-relative path into another checkout → that repository, e.g. `commit.draft(repo="../other")`. After `chdir` into another repository, pass an absolute `repo`: an omitted or ambiguous one is refused.
- Summary: Selected (`✓` whole file, `◐` part), Review (`?`), out-of-scope agents, Left out (`·`, deselected in-scope edits), Unrecorded (`·`).
- `show(path=None)` lists hunks. Each run of change lines is headed by its unit id (`3b` = hunk 3, unit b; a unit is one actor's lines in a hunk), a mark (`✓` selected, `?` review, `·` left out), and its owner. No path → every partial or review file.
- `take(path=None, *units, grep=None)` / `drop(…)`: `path` is exact, a glob (`packages/tui/**`), or a unique suffix (`CHANGELOG.md`). No units → the whole file; an exact path or suffix refuses when that adds `pre-existing` or out-of-scope agents' lines: take the named units or use `grep`. `grep` → every unit with a matching line. Without `path`, `take(grep=…)` first reads every unread Unrecorded path, then searches every changed text file; `drop(grep=…)` reads nothing, since unread paths have nothing selected. A grep never matches a whole-file change. `take("**")` reads and selects everything, the user's own work included.
- `only(*globs)` deselects everything outside the globs; use it to split work into several commits.
- Binary, non-UTF-8 and large files, symlinks, and mode-only changes: single unit `1`, committed whole. Changed submodule HEAD: Review unit `1`; check the SHAs, then `take("path")` commits the pointer only.
- `diff()` prints the candidate commit against HEAD; a line edited in place prints once as `!…kept [-removed-]{+added+} kept…`.
- `commit(subject, body=None, *, fixes=None, amend=False, no_verify=False, allow_empty=False)`: body is a string or list of lines; `fixes=123` appends `Fixes #123`. Commits from a private index on HEAD: the worktree and others' staged entries stay untouched; a concurrent commit touching the same lines fails it, so draft again. Hooks run as with `git commit -m`; `no_verify=True` ONLY when the user asks. `allow_empty=True` commits HEAD's tree as a new commit when nothing is selected, like `git commit --allow-empty`; ONLY when the user asks, e.g. to rerun a CI pipeline. `amend=True` replaces HEAD, the commit the draft names, with it plus the selection (message only if nothing is selected; while `Review:` lists changes or no journal attributes them, that also needs `allow_empty=True`): freely when this flow made it in this session, otherwise ONLY when the user asks; refuses once HEAD moved after the draft. Refuses during a merge, rebase, cherry-pick, revert or `git am`, or with unresolved conflicts; commit within those with plain `git commit`. Afterwards the draft holds the remainder, preselected again; keep using it.
- Review reasons — decide from what you did; ask the user only when you cannot tell:
  - "edits lines added by X that were never committed": committing yours commits part of theirs.
  - "in-scope lines rewritten afterwards by …": a formatter or script you ran → take the hunk; otherwise someone else did.
  - "the edit record cannot be replayed": history lost; `show(path)` and take your lines yourself.
- Methods are async and print their result (`silent=True` skips it); `print(d)` repeats the summary. `details()` is synchronous and silent → `{ id, head, scope }`. `commit(…)` returns `{ sha, parent, subject, paths, indexNotes, remaining }`, plus `amended` (the replaced commit) with `amend=True`; `remaining` is the leftover draft's `{ id, head, scope }`.
- JavaScript: same names with an options object: `commit.draft({ agents: "self", repo: "../other" })`, `d.take("src/a.ts", { units: ["2a"] })`, `d.commit("fix: …", { body: ["- …"], fixes: 12, noVerify: true })`.
</instruction>

<examples>
```python
d = await commit.draft()
await d.show()  # only when the summary lists ◐ or ? items
await d.take("packages/catalog/src/compat/rules.json")  # regenerated by my `bun run gen:compat`
await d.take("src/editor.ts", "2")  # my lines, reflowed by the formatter I ran
await d.drop("src/editor.ts", "3")
await d.commit("fix(tui): kept the cursor on wrapped lines", ["- Clamped the column after wrapping."], fixes=812)
```

```python
d = await commit.draft("ParserFix")  # one subagent's work only
await d.commit("feat(parser): added the streaming parser")
```

```python
d = await commit.draft()  # several commits from one draft
await d.only("src/parser/**", "test/parser/**")
await d.commit("feat(parser): added the streaming parser", ["- Added `StreamParser`."])
await d.only("docs/**")  # d now holds what remains, preselected again
await d.commit("docs: documented the streaming parser")
```
</examples>

<critical>
NEVER build a commit in a shared worktree with `git add`, `git commit -a`, `git stash`, `git reset`, `git checkout -- <path>`, or `git restore`; use `commit`.
</critical>
