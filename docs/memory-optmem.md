# OptMem memory backend

`memory.backend: optmem` is an append-only permanent memory with a rebuildable binary summary tree, ported from [VictorTaelin/OptMem](https://github.com/VictorTaelin/OptMem) (`memo`, MIT). It has no dependencies, no embeddings, no server, and no background jobs.

The raw log is the only source of truth. Summaries are a cache: if one is wrong, `memory_forget` drops it and the next compression rebuilds it from the log. Position is identity: records are fixed width, so a memory or a block is found by seeking to its offset instead of scanning an index.

## Enable

```yaml
memory:
   backend: optmem
```

`optmem.dir` defaults to `<agent memories>/optmem` (`<agentDir>/memories/optmem` for a custom agent directory, or the XDG state location). A leading `~` is the home directory and a relative path resolves against the session cwd.

| Setting                | Default | Meaning                                                        |
| ---------------------- | ------- | -------------------------------------------------------------- |
| `optmem.dir`           | unset   | Store directory                                                |
| `optmem.wakeLines`     | `96`    | Lines of memory context the first prompt may carry             |
| `optmem.entryBytes`    | `280`   | Max UTF-8 bytes for one memory or summary; fixed records cap it |
| `optmem.autoWake`      | `true`  | Inject the first-turn memory tree in main sessions             |

`wakeLines` is a reading budget, not a storage budget: changing it recomputes nothing.

## Layout

```text
<dir>/
  LOG.txt    every memory, one line, append-only, never edited
  TREE/      one file per block size; summaries, rebuildable from the log
  .omp-lock  cross-process writer lock (directory)
```

Each log record is 320 bytes and holds `#<id> <YYYY-MM-DD> <text>`; each tree record is 288 bytes. A block is an aligned power-of-two range `[lo, hi)` of memories. Blocks are built smallest-first: `0-1`, `2-3`, …, then `0-3`, `4-7`, …, and so on. The tree levels are a cache; the log never changes after a memory is appended.

The record format is byte-compatible with upstream `memo`, but omp locks with `.omp-lock` while upstream locks with `.lock`. Sequential use of either tool on one store is safe; concurrent writers are not coordinated.

## First-turn wake

A main session receives one `# Memory` section with the protocol and the wake text: recent memories verbatim, older ones as summaries, within `optmem.wakeLines`. If the cover needs a summary that is not built yet, the wake says `Cannot wake` and hands over the next compression; the agent settles it with `memory_compress`, then calls `memory_wake`.

The wake block is recorded in the session as a `memory_recall` entry. A resumed session resends that block unchanged instead of waking from a changed store, so the system prompt bytes and the provider prompt cache stay stable. A store move, backend switch, context reset, or branch that edits the first prompt wakes afresh.

The block stays in the base prompt for later turns through the session's cached wake snippet. It does not silently refresh: `memory_wake` reads the current tree.

## Tools

| Tool              | Behavior                                                                 |
| ----------------- | ------------------------------------------------------------------------ |
| `retain`          | Append one or more memories in one validated batch; may return the next compression |
| `recall`          | Search every memory; regex, or literal if it does not compile            |
| `memory_wake`     | Read the current tree, or continue a paged snapshot                      |
| `memory_zoom`     | Open a summary node into its two halves                                  |
| `memory_compress` | Settle the pending compression; only the next block is accepted          |
| `memory_forget`   | Drop a summary and everything built on it                                |

`reflect` and `memory_edit` are not offered for this backend: OptMem has no synthesized answer step and raw memories are immutable.

Subagents (`task`, eval agents, `/tan` clones, advisors) have no OptMem tools and receive no wake section. They cannot judge what the primary already knows, so their writes would be duplicated.

`learn` stores a lesson through the same append path when `autolearn.enabled` is on.

## Slash commands

`/memory view`, `/memory stats`, and `/memory diagnose` report the store path, memory count, pending compressions, and the next compression. `/memory queue` lists pending blocks. `/memory clear` removes `LOG.txt`, `TREE/`, and the lock, but keeps the store directory; it never deletes a parent directory. `/memory enqueue` is a no-op: compressions are agent-driven, not scheduled.

## Compaction

OptMem memory is independent of session compaction. Compaction may rewrite the conversation, but the append-only log and its tools are untouched. The injected wake is part of the system prompt, not the conversation, so compaction does not duplicate or drop it.

## Source

- `packages/coding-agent/src/optmem/store.ts` — log, tree, cover, wake, recall, zoom, compression, clear
- `packages/coding-agent/src/optmem/backend.ts` — backend lifecycle, status/search/save/stats/diagnose/queue
- `packages/coding-agent/src/optmem/state.ts` — per-session wake state and persisted-recall reuse
- `packages/coding-agent/src/optmem/config.ts` — settings and path resolution
- `packages/coding-agent/src/tools/memory-{wake,zoom,compress,forget}.ts` — admin tools
- `packages/coding-agent/test/optmem-store.test.ts`, `optmem-backend.test.ts` — tests
