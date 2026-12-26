# Autonomous Memory

omp supports six memory modes. Memory is disabled by default; select one backend via `/settings` or `config.yml`:

| `memory.backend` | Storage and behavior                                                                               | Guide                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `off`            | No memory backend                                                                                  | —                                                       |
| `local`          | Project-scoped summaries and lessons generated from persisted sessions                             | This page                                               |
| `hindsight`      | Remote, bank-scoped Hindsight memory                                                               | [Hindsight](#hindsight-remote-backend)                  |
| `mnemopi`        | Local Mnemopi SQLite memory                                                                        | [Mnemopi memory backend](./mnemosyne-memory-backend.md) |
| `supermemory`    | Remote Supermemory memory, one opaque namespace per repository (or global)                         | [Supermemory](#supermemory-remote-backend)              |
| `sharpshooter`   | Friction-gated project decision files (architecture/product/style), consolidated in the background | [Sharpshooter](#sharpshooter-backend)                   |

Enable the local summary pipeline:

```yaml
memory:
   backend: local
```

## Usage

### What gets injected

At session start, if a consolidated summary or manually captured lesson exists for the current project, it is injected into the system prompt as a **Memory Guidance** block. The summary and lessons share `memories.summaryInjectionTokenLimit`.

If startup consolidation finishes after the first prompt build, the active session's summary snapshot is refreshed. Captured lessons remain pinned to the initial snapshot, so a concurrent `learn` call still affects only later sessions.

- Treat memory as heuristic context — useful for process and prior decisions, not authoritative on current repo state.
- Cite the memory artifact path when memory changes the plan, and pair it with current-repo evidence before acting.
- Prefer repo state and user instruction when they conflict with memory; treat conflicting memory as stale.

### Reading memory artifacts

The agent can read memory files directly using `memory://` URLs with the `read` tool:

| URL                                    | Content                                                                                                                            |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `memory://root`                        | Compact summary injected at startup                                                                                                |
| `memory://root/MEMORY.md`              | Full long-term memory document                                                                                                     |
| `memory://root/learned.md`             | Lessons captured by the `learn` tool                                                                                               |
| `memory://root/skills/<name>/SKILL.md` | A generated skill playbook                                                                                                         |
| `memory://<memory-id>`                 | Full Mnemopi row (`mnemopi`) or Supermemory memory with versions, links and source (`supermemory`), with a YAML frontmatter header |

The `memory://<memory-id>` form returns the full stored row; under `mnemopi` that is more than the clipped recall preview (recall content that exceeds the preview cap ends with a trailing `…`), and agents are instructed to read it before any `memory_edit update`. Under `supermemory` it resolves in the calling session's namespace and adds the memory's earlier and later versions, linked memories and source document.

The `memory://root[/…]` rows are file-backed and only exist with `memory.backend: local`, which populates the on-disk memory root via the consolidation pipeline. Under `hindsight`, `mnemopi` or `supermemory` the root is never written, so those URLs do not resolve — use `recall` (`reflect` on `hindsight` and `mnemopi`; `read memory://<memory-id>` on `mnemopi` and `supermemory`) instead.

### `/memory` slash command

| Subcommand            | Effect                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `view`                | Show the current backend injection payload                                                                               |
| `stats`               | Show backend-specific memory statistics, when supported                                                                  |
| `diagnose`            | Show backend-specific diagnostics, when supported                                                                        |
| `queue`               | Show pending memory deltas awaiting consolidation                                                                        |
| `sync`                | Run memory consolidation now                                                                                             |
| `clear` / `reset`     | Delete active backend memory data/artifacts; Hindsight and Supermemory clear only local state, never server memories     |
| `enqueue` / `rebuild` | Force consolidation/retention work for the active backend                                                                |
| `mm …`                | Hindsight mental-model maintenance (`list`/`show`/`refresh`/`history`/`seed`/`delete`/`reload`); unsupported in ACP mode |

### Capturing lessons

Enable `autolearn.enabled` to make the `learn` tool available:

```yaml
autolearn:
   enabled: true
```

A `learn` call (or `manage_skill`) may also create or update a managed skill under `~/.omp/agent/managed-skills`, stamped with the sessions and projects it was learned from. Review them with `/skills learned`; delete one with `/skills forget <name>`.

With the local backend active, `learn` saves explicit durable lessons to the project's `learned.md`. Lessons are newest-first, deduplicated, secret-redacted, capped at 100 entries, and injected starting with the next session; a `learn` call does not mutate the active session's prompt-cache prefix. Each lesson's content is capped at 2,000 characters and optional context at 400 characters. Structured memory search, `recall`, `retain`, `reflect`, and `memory_edit` are not available for the local backend.

## How it works

Local summary memories are built by a background pipeline that runs at startup; `/memory enqueue` marks consolidation work that the next startup picks up. The pipeline is skipped for subagents and for sessions that are not persisted to a session file.

**Phase 1 — per-session extraction:** For each past session that has changed since it was last processed, a model reads the session history and extracts durable signal: technical decisions, constraints, resolved failures, recurring workflows. Sessions that are too recent, too old, currently active, or beyond the configured scan/age limits are skipped. Each extraction produces a raw memory block and a short synopsis for that session.

**Phase 2 — consolidation:** After extraction, a second model pass reads all per-session extractions and produces three generated outputs written to disk:

- `MEMORY.md` — a curated long-term memory document
- `memory_summary.md` — the compact text injected at session start
- `skills/` — reusable procedural playbooks, each in its own subdirectory

The separately maintained `learned.md` is not overwritten by consolidation.

Phase 2 uses a lease and heartbeat to prevent double-running when multiple processes start simultaneously. Stale skill directories from prior runs are pruned automatically.

Consolidated output is redacted for common secret/token patterns before `MEMORY.md`, `memory_summary.md`, or generated skills are written to disk.

### Extraction behavior

Memory extraction and consolidation behavior is driven by static prompt files in `packages/coding-agent/src/prompts/memories/`.

| File                      | Purpose                                          | Variables                                   |
| ------------------------- | ------------------------------------------------ | ------------------------------------------- |
| `stage_one_system.md`     | System prompt for per-session extraction         | —                                           |
| `stage_one_input.md`      | User-turn template wrapping session content      | `{{thread_id}}`, `{{response_items_json}}`  |
| `consolidation_system.md` | System prompt for cross-session consolidation    | —                                           |
| `consolidation.md`        | User-turn prompt for cross-session consolidation | `{{raw_memories}}`, `{{rollout_summaries}}` |
| `read-path.md`            | Memory guidance injected into live sessions      | `{{memory_summary}}`, `{{learned}}`         |

### Model selection

Memory piggybacks on the model role system.

| Phase                   | Role                                                                | Purpose                          |
| ----------------------- | ------------------------------------------------------------------- | -------------------------------- |
| Phase 1 (extraction)    | `default`                                                           | Per-session knowledge extraction |
| Phase 2 (consolidation) | `smol` (falls back to `default`, then current/first registry model) | Cross-session synthesis          |

If the requested memory role is not configured, memory model resolution falls back to the `default` role, then the active session model, then the first model in the registry.

## Configuration

| Setting                               | Default | Description                                                                                                                              |
| ------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `memory.backend`                      | `off`   | Select `local` for this pipeline; legacy `memories.enabled: true` is migrated to `memory.backend: local` when no explicit backend is set |
| `memories.maxRolloutAgeDays`          | `30`    | Sessions older than this are not processed                                                                                               |
| `memories.minRolloutIdleHours`        | `12`    | Sessions active more recently than this are skipped                                                                                      |
| `memories.maxRolloutsPerStartup`      | `64`    | Cap on sessions processed in a single startup                                                                                            |
| `memories.threadScanLimit`            | `300`   | Maximum recent session records scanned at startup                                                                                        |
| `memories.maxRawMemoriesForGlobal`    | `200`   | Maximum per-session extractions supplied to global consolidation                                                                         |
| `memories.stage1Concurrency`          | `8`     | Concurrent per-session extraction jobs                                                                                                   |
| `memories.stage1LeaseSeconds`         | `120`   | Extraction job lease duration                                                                                                            |
| `memories.stage1RetryDelaySeconds`    | `120`   | Delay before a failed extraction becomes claimable again                                                                                 |
| `memories.phase2LeaseSeconds`         | `180`   | Consolidation lease duration                                                                                                             |
| `memories.phase2RetryDelaySeconds`    | `180`   | Delay before failed consolidation is retried                                                                                             |
| `memories.phase2HeartbeatSeconds`     | `30`    | Consolidation lease heartbeat interval                                                                                                   |
| `memories.rolloutPayloadPercent`      | `0.7`   | Fraction of the selected model's context budget available to rollout payloads                                                            |
| `memories.phase1InputTokenLimit`      | `4000`  | Per-session extraction input cap                                                                                                         |
| `memories.fallbackTokenLimit`         | `16000` | Model token budget used when the model has no finite declared context window                                                             |
| `memories.summaryInjectionTokenLimit` | `5000`  | Shared approximate token cap for the summary and captured lessons injected into the system prompt                                        |

## Hindsight remote backend

Hindsight requires a reachable [Hindsight](https://hindsight.vectorize.io/) server. The default endpoint is `http://localhost:8888`; set a token when the server requires authentication:

```yaml
memory:
   backend: hindsight
hindsight:
   apiUrl: http://localhost:8888
   apiToken: ${HINDSIGHT_API_TOKEN}
```

`HINDSIGHT_*` environment variables override `hindsight.*` settings, which override built-in defaults. See the [complete Hindsight environment-variable table](./environment-variables.md#hindsight-memory-backend) for all 18 supported overrides, accepted values, parsing rules, precedence, and defaults.

By default, Hindsight uses `per-project-tagged` scoping: writes go to a shared bank with a project tag, while recall includes project-tagged and untagged global memories. With `hindsight.globalScope: true` (off by default), `retain` and `learn` accept `scope: "global"` to write such an untagged memory, so a preference or lesson that holds everywhere reaches every project. Recall finds the global fact itself in every project. Per-project mental models refresh with strict project-tag matching, so they never include global memories; the untagged `user-preferences` model does. Consolidation may also fold a global fact into an existing project-tagged observation, so observation results in other projects can miss that consolidated form. A bank configuration that tags extracted facts (an `entity_labels` group with `tag: true`) adds a tag to every fact carrying such a label, and a global fact tagged that way no longer surfaces in other projects. `per-project` isolates each working-directory project in its own bank and does not offer `scope: "global"`; `global` uses one shared bank. An explicit `hindsight.bankId` selects the bank base. Changes to the bank ID, prefix, or scoping rebuild the primary session state so later operations use the new scope.

Both project-scoped modes name the project the same way: take the repository's primary checkout root (so every linked worktree of one repository resolves to the same directory), then lowercase its basename. A checkout at `~/code/General` therefore tags `project:general`. Tags are matched literally, so this fold is what keeps one repository in one memory scope no matter how the path is capitalised.

The primary session recalls on its first model turn (`hindsight.autoRecall: true`) and automatically retains completed conversation turns every three user turns by default. `/memory enqueue` flushes queued tool retains and forces retention of the current session. At agent end, the primary state schedules cadence-based retention and flushes the retain queue; session disposal drains that queue before releasing the state. Request failures and configured timeouts are logged and leave the coding session usable. Subagents alias the parent's client, bank, and scope for explicit `recall`, `retain`, and `reflect` calls, but do not run their own automatic recall or retention.

Set `hindsight.conversationTags` in `config.yml` to add tags to conversation transcripts retained automatically or by `/memory enqueue`. The list defaults to empty. These tags are combined with any project tags, with duplicates removed.

```yaml
hindsight:
   conversationTags:
      - source:chat
      - harness:omp
```

This setting does not affect explicit `retain` or `learn` writes or change recall filters. Changing it does not bulk-update previously retained transcripts.

Tool-initiated `retain` and `learn` writes go through a durable outbox: each memory is written to a private file under `<agentDir>/hindsight-outbox/` (without the bearer token, with recognizable secrets redacted) before the tool reports it queued, and the file is deleted once the server accepts it. Failed deliveries stay on disk and retry with exponential backoff; the next primary session for the same API URL and bank delivers what earlier processes left. Each memory's id doubles as its server `document_id`, so a resend replaces instead of duplicating. Requests the server refuses (HTTP 400, 413, 422), malformed files, and events undelivered for 7 days move to `hindsight-outbox/quarantine/` with a warning and are deleted 30 days later. A 2xx response means server acceptance, not completed extraction. Accepted async retains from the outbox and automatic transcript retention are tracked by operation id in the destination directory; the current or a later session polls them and warns when Hindsight reports a failure or cancellation. Past 7 days, stuck or permanently rejected handles expire with a warning; transient status errors keep the handle. Automatic transcript retention does not use the outbox.

Recall is injected as background context, not instructions, and recalled memory is also available as extra context during compaction. The first-turn recall is stored in the session file, so resuming, switching to, or forking the session sends it unchanged instead of recalling again; a context reset, a different bank or tag filter, or a branch that edits the first prompt recalls afresh. If the first-turn recall fails or times out, the session continues without it and later prompts do not retry, so the system prompt stays the same; a resumed session recalls afresh. Hindsight memories cannot be looked up by id, so changes to them since the recall are not reported. Mental models are still reloaded when a new process starts. Selecting Hindsight exposes `recall`, `retain`, and `reflect`; `memory_edit` is not available because upstream Hindsight memories are not edited through this backend.

`/memory view`, `/memory stats`, `/memory diagnose`, and `/memory enqueue` operate through the active Hindsight state. `/memory clear` first drains pending retains, then clears only the local session state and recall cache. It **does not delete the server-side bank**; delete that bank with the Hindsight UI or API.

## Supermemory remote backend

Select `memory.backend: supermemory` and supply the API key through the environment. The backend uses the Supermemory v5 namespace API (`/ns/{namespace}/…`). The key, the API origin and the namespace override are environment-only (unlike Hindsight's `hindsight.apiUrl`/`apiToken`), so a repository's project config cannot send your key to another origin, swap in another account, or choose an arbitrary namespace of your account (say, a personal one); `supermemory.scoping` only switches between `omp-global` and the per-repository namespace. For the same reason, if the project's own dotenv files (`.env`, `.env.local`, mode files) define `SUPERMEMORY_API_KEY`, `SUPERMEMORY_BASE_URL`, `SUPERMEMORY_NAMESPACE` or a variable that selects the agent or config dir (`PI_CODING_AGENT_DIR`, `PI_CONFIG_DIR`, `PI_PROFILE`, `OMP_PROFILE`), whatever the value, the backend stays inert with a warning naming those variables, never falling back to your own files, the public endpoint or scoping; set them in your shell or in your own `~/.env` or agent-dir `.env`:

```sh
export SUPERMEMORY_API_KEY=sm_...
# optional: SUPERMEMORY_BASE_URL=https://api.supermemory.ai
# optional: SUPERMEMORY_NAMESPACE=my-namespace   # overrides supermemory.scoping
```

```yaml
memory:
   backend: supermemory
supermemory:
   scoping: per-project # or global
```

- **Scoping**: `per-project` (default) stores memories in the namespace `omp-project-<24 hex>`, a SHA-256 of the primary repository root (falling back to the cwd outside a repository), so subdirectories and linked worktrees share one namespace. `global` uses `omp-global`. `SUPERMEMORY_NAMESPACE`, when set and not blank, is the namespace for every session and overrides both (blank falls back to `supermemory.scoping`); it must be 1–100 characters of `A-Z a-z 0-9 _ : -`, otherwise the backend stays inert (it warns without echoing the value) and the memory tools are absent.
- **Privacy**: Derived namespaces never contain local paths; transcript text, prompts and retained items are sent as written (after secret redaction). The namespace hashes the absolute primary checkout root, so a checkout moved or re-cloned to another path starts a new namespace, while the same canonical path on another machine yields the same one.
- **Recall**: with `supermemory.autoRecall` (default on), the first turn of a transcript fetches the namespace profile and searches for the prompt (`supermemory.searchMode`, `supermemory.recallLimit`, `supermemory.threshold`, all sent explicitly; query rewriting is off). The escaped results are added to the system prompt as `<supermemory_profile>`/`<supermemory_recall>` and replayed unchanged on resume; a `/tan` fork sends the copied block unchanged without recalling again. Profile facts carry `(id: …)` for `memory_edit`, except synthesized `aggregated_` summaries, which are no single memory; `<supermemory_recall>` items use the `recall` tool's markers: memories carry `(id: …)` and `[inferred]` when Supermemory inferred rather than read them as stated, document chunks are marked `[document chunk]` without an id. The `recall` tool searches the same namespace.
- **Compaction**: when a compaction summary is written, the primary session searches the namespace once with the latest user turn of the summarized messages (redacted, same search settings) and adds the matching memories to the summary prompt, so a compacted session keeps its recall. It follows `supermemory.autoRecall`, never runs for a subagent, and any failure yields no context rather than holding up compaction.
- **Recall timeout**: `supermemory.recallTimeoutMs` (default 4000, clamped to 500–60000) bounds each request of automatic first-turn and compaction recall, like `hindsight.recallTimeoutMs`, so a server that hangs holds a turn only that long. The `recall`, `retain`, `learn` and `memory_edit` tools keep the 15 s request timeout. When both first-turn requests fail (a hung server, say), the `Memory recall failed` notice appears and the session continues without recall; later prompts do not retry, so the system prompt stays the same (as for Hindsight). A turn cancelled during recall leaves the next prompt as the first turn; a resumed session recalls afresh.
- **Retain**: with `supermemory.autoRetain` (default on), every `supermemory.retainEveryNTurns` (default 3) user turns the window is sent as one document with a stable document `id`; Supermemory adds content sent again under the same `id` to that document, so a retry or a grown window extends the same document and later windows never touch earlier ones. Due windows are sent when the run ends or the model yields its turn while background jobs, subagents or peers keep the run open (as for Hindsight); an answer added to a sent window afterwards (a continuation, or a job's result) re-sends that window under its `id`. Windows over 60,000 characters keep their newest part and record the truncation in metadata. After each complete window the session file records a `supermemory_retention` cursor (for this server, account and namespace); a resumed or switched-to session continues from it, so a window that failed or that the 2 s shutdown flush cut off is retried under the same `id`. When the transcript's latest cursor belongs to another server, account or namespace, retention starts at the current turn and records a cursor at once, so turns made under one namespace are never sent to another. Retention follows the active branch: a window's `id` comes from its first user message and cursors are read from the branch, so after a `/tree` move a continuation updates that branch's window, never another branch's (branches that split inside a window share its document). Retention marks each of its runs in the session file (a start at the run's start, a stop at its end, a `supermemory.*` change, a backend switch or exit); only messages written inside such a run are ever sent, on any branch, so turns exchanged with the backend off, in another process, or after leaving and reopening the transcript stay out (a run a crash left open counts for nothing, nor does anything written after it; after an exit mid-answer, `/retry` or a resume completes the turn in a new run). An answer counts only with its user turn, so continuing a turn begun with memory off never extends an older window. A window left open at a stop continues with the next run's turns. A window the server refuses for good (HTTP 400, 404, 410, 413 or 422) is skipped with a warning instead of blocking later windows. A branch without any cursor was never retained by Supermemory, so retention starts at its current turn and never uploads those turns; a copy (`/fork`, `/branch`, `/btw`) continues after its source's last retained turn, so the source's unsent open window still goes out. Without `autoRetain`, `/memory enqueue` on such a branch sends its open tail. With `autoRetain` off, `/memory enqueue` is the one exception to the run rule above: it sends the branch's unsent turns as written, including a partial window written while automatic retention was off, and records no cursor. An in-place `/clear` restarts retention after it, also on resume: unsent turns from before it are never uploaded. A failed `/memory enqueue` or `/memory sync` upload is reported to the caller and leaves the window unsent; a window the server refuses for good is skipped as above, the windows after it are still sent, and the caller is told which turns were skipped. `/memory enqueue` stores every due complete window (advancing the cursor), then the unretained partial tail as one document without advancing it, so a resumed process's next window may add to that tail's document. `retain` and `learn` queue items in a durable outbox under `<agentDir>/supermemory-outbox/` (the same machinery, limits, quarantine and notices as Hindsight's; see [retain](tools/retain.md)) and deliver each under its event id as the document `id`, so retries never duplicate. v5 treats content that is only a URL as a link to fetch, so retain such a fact with surrounding text. Subagents can use the tools but never auto-recall or auto-retain.
- **Base URL**: an `https:` URL, or `http:` on `localhost`, `127.0.0.1` or `[::1]`, optionally with a path prefix (requests go to `<base URL>/ns/…`), with no credentials, query or fragment (an empty `?` or `#` counts); redirects are refused. Anything else leaves the backend inert.
- **Clear**: `/memory clear` waits for pending writes and drops the cached recall; the backend stays active. Server-side memories are untouched; delete them from the Supermemory console.
- **Edit**: `memory_edit` edits memories by the `(id: …)` that `recall` or the profile block shows, in the session namespace. Supermemory v5 has no memory update: `update` stores the corrected content (redacted) as a new document with instant processing (one extra billed Supermemory operation), then forgets the old memory; Supermemory forms the new memory from that document asynchronously, so it may take a moment and may be worded differently. If the forget fails the error names the stored document and the reason. `importance` is unsupported. `invalidate` and `forget` both soft-forget (`DELETE /ns/{namespace}/memories`): the memory leaves search but stays on the server; an already-forgotten memory counts as done. v5 keeps no forget reason, so `invalidate` accepts `replacement_id` but does not record it; unlike Mnemopi, `forget` is not a hard delete. Forgetting a memory leaves its source documents (including retained conversation windows), so with the default `hybrid` search mode their old text can still be recalled as `[document chunk]` results; delete those documents from the Supermemory console. Document-chunk results have no editable id. `preview_forget` with a natural-language `query` lists what a semantic forget would match (a dry run, never applied); the model then forgets the reviewed ids one by one. `read memory://<id>` shows a memory's versions, links and source document.
- **Subagents** alias the parent session's state, in-process or on a worker thread: their `recall`, `retain`, `learn` and `memory_edit` calls and `memory://<id>` reads run on the parent's namespace and land in the parent's outbox (its notices included). Their prompt does not carry the parent's recall; they use `recall` themselves. They never auto-recall, auto-retain or write retention cursors; `/memory clear` or disposing a subagent leaves the parent's state alone. A subagent whose parent has no Supermemory state gets its own tool-only state when it runs in-process; on a worker thread it stays inert and gets no memory tools or instructions, since a worker re-reads the environment against a possibly changed project directory. A session restricted to an explicit tool list starts no memory backend, so it gets no Supermemory tools either. A parked subagent revived from its transcript on a worker thread aliases the state of the main session that owns it (none after `/resume` to another main session); revived on the main thread it gets its own tool-only state. A subagent started before a `supermemory.*` settings change keeps the old parent state, so its writes are refused (not lost) until it restarts.
- `reflect` is not available with this backend.

## Sharpshooter backend

Sharpshooter keeps three short project decision files — `architecture.md`, `product.md`, and `style.md` — and injects them into the system prompt. It needs no server; files live under `<agentDir>/memories/sharpshooter/<bank>/`, where the bank is derived from the working directory, so each project has its own decisions.

```yaml
memory:
   backend: sharpshooter
sharpshooter:
   minPromptLength: 4
   intervalMinutes: 5
```

**Extraction:** each user prompt in the main session (subagents are skipped) goes to the extraction model, which records durable decisions the user made — architecture, product, and style decisions, constraints, rejected approaches, and corrections — as deltas in a per-session queue. Slash commands and prompts shorter than `sharpshooter.minPromptLength` characters are not sent; a session runs one extraction at a time, and a prompt that arrives while one is running is not extracted. Short replies such as "opt 2" are resolved against the preceding assistant message, but at the default of 16 characters they are too short to be sent — lower `sharpshooter.minPromptLength` to capture them.

**Consolidation:** a scheduler checks every minute and, once `sharpshooter.intervalMinutes` have passed since the last run, applies the queued deltas to the three files in one model pass and removes them from the queue. `/memory enqueue` consolidates immediately; `/memory queue` lists pending deltas and `/memory clear` deletes the project's files and queue.

| Setting                            | Default | Description                                                                                                                                                                                                                                                                        |
| ---------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory.backend`                   | `off`   | Set to `sharpshooter` to enable this backend                                                                                                                                                                                                                                       |
| `sharpshooter.model`               | unset   | Model selector for extraction and consolidation; unset uses the `smol` role                                                                                                                                                                                                        |
| `sharpshooter.minPromptLength`     | `16`    | Prompts shorter than this many characters are not sent for extraction; values below `2` act as `2`. Characters are counted as displayed (one CJK character or emoji is one), the same in every language, so Chinese users may lower it to capture short replies such as "用方案二" |
| `sharpshooter.intervalMinutes`     | `5`     | Minimum minutes between consolidation runs                                                                                                                                                                                                                                         |
| `sharpshooter.injectionTokenLimit` | `15000` | Approximate token cap for the decision files injected into the system prompt                                                                                                                                                                                                       |

## Key files

- `packages/coding-agent/src/memories/index.ts` — pipeline orchestration, injection, clear/enqueue entry points (the `/memory` command routes here via `packages/coding-agent/src/memory-backend/local-backend.ts`)
- `packages/coding-agent/src/memories/storage.ts` — SQLite-backed job queue and thread registry
- `packages/coding-agent/src/prompts/memories/` — memory prompt templates
- `packages/coding-agent/src/internal-urls/memory-protocol.ts` — `memory://` URL handler
