# find

> Semantic grep: describe what you are looking for and get back files and line ranges that implement it, each with a calibrated relevance score. Shown as `Find` in the UI.

## Source

- Entry: `packages/coding-agent/src/tools/jfind/index.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/find.md`
- Key collaborators:
   - `packages/coding-agent/src/tools/jfind/cascade.ts` — the search strategy and its bounded-parallel request dispatcher
   - `packages/coding-agent/src/tools/jfind/keywords.ts` — query → lexical keywords (quoted phrases, stopword removal, cheap stemming)
   - `packages/coding-agent/src/tools/jfind/lexical.ts` — native grep keyword index, IDF weights, file scoring
   - `packages/coding-agent/src/tools/jfind/tree.ts` — eligible file listing (deny lists, credential filter) and the tagged tree rendering
   - `packages/coding-agent/src/tools/jfind/passages.ts` — byte-bounded windows, sketches, heat-range merging
   - `packages/coding-agent/src/tools/jfind/questions.ts` — the three judgment request shapes; question text in `packages/coding-agent/src/prompts/judge/find.json`
   - `packages/coding-agent/src/judgment/index.ts` — resolves the `judge` model role that answers every question
   - `packages/coding-agent/src/ui/tools/find.tsx` — transcript renderer (score gauges, hyperlinked ranges, live phase progress); `packages/coding-agent/src/tools/details/find.ts` — the `FindToolDetails` type

The cascade follows the semantic-search strategy of [jegrep](https://github.com/can1357/jegrep): lexical pre-ranking, filename judgments, passage sketches, then full-passage verification.

## CLI

`omp find "<query>" [path] [-k keyword]... [--hidden] [--json] [-q]` runs the same cascade from the shell (`packages/coding-agent/src/cli/find-cli.ts`): progress goes to stderr and the ranked digest (or JSON with hits and stats) to stdout. A host-directory scope supplies the settings/extensions used to resolve the `judge` role; file/URL scopes use the caller's cwd. Hits are cwd-relative within the cwd, absolute outside it, or internal URLs. Exits 1 for an invalid query/root, for a named file that cannot be searched in full, or when every judgment request failed.

## Inputs

| Field           | Type       | Required | Description                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------- | ---------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `query`         | `string`   | Yes      | Plain-language description of the behavior or concept to locate. Quoted phrases are matched whole in the lexical pass. Whitespace-only queries are rejected.                                                                                                                                                                                                                                                              |
| `grep_keywords` | `string[]` | Yes      | Extra identifiers or terms for the lexical pre-ranking, in addition to those derived from `query`. `[]` when nothing specific comes to mind.                                                                                                                                                                                                                                                                              |
| `path`          | `string`   | No       | Directory or single file to search: a host path or an internal URL (`omp://` for all harness docs, `omp://<file>.md` for one doc, `skill://<name>`, `local://notes`). Paths resolve against the session cwd (`~` expanded, a bare `/` means the workspace root). Omitted or empty defaults to the cwd. A missing path is rejected. A trailing `:start-end` selector on a URL is rejected too — `find` judges whole files. |

Internal URLs are searched in place: the native listing and lexical scan and the file reads go through the session's URL filesystem (`InternalUrlFilesystem`, at the call's approval tier: `read`, or `exec` when `path` names `ssh://`, as for `grep`), which is the same one the bash tool uses. Virtual documents need no local files, and file-backed schemes resolve to their host files. Hits under a URL scope are URLs (`omp://tools/read.md`). Open them directly with `read`, including with `:start-end` selectors (`read omp://tools/read.md:50-100`). Hidden files are excluded unless the file is named as the scope. Host hit paths are cwd-relative within the session cwd and absolute outside it, not relative to the searched directory, so `read` and hyperlinks resolve without knowing the scope.

`find.enabled` defaults to `auto`. It enables `find` when the first usable candidate for the `judge` role is a native judge, such as TypeSafe Jev or OpenAI Decisions. Prompted on-device and chat judges do not qualify for `auto`. `on` enables `find` regardless of the judge, and `off` disables it. Once enabled it is an essential (top-level) tool, never mounted as a tool command.

`find.hitThreshold` (a number above 0, up to 1; unset keeps `0.20`) sets τ, the verified-passage probability a file needs before it is reported as a hit, which is also the floor for the line ranges listed. It applies to the tool and to `omp find`. The default suits TypeSafe Jev. Decision models calibrate differently, and a judge whose probabilities run higher on unrelated passages needs a higher τ to keep the same precision.

`find.timeoutMs` (milliseconds, an integer from `1000` to `600000`; default `20000`) sets the deadline for the keyword scan and judge requests. A slow or serial judge can need a longer budget. This setting does not affect `omp find`.

Use `find` first when the implementing location is unknown. Use `grep` for known literals, regexes, or symbols, and `glob` for names. Scope a known subsystem and batch related questions. Scores below about `0.4` are weak evidence: widen the description or use `grep` before concluding absence. The tool has no hidden-file option; the CLI's `--hidden` is not a tool parameter.

## Outputs

- Single text block, strongest hit first:
   - header `N hit(s) for "query" (τ 0.20), strongest first`
   - per hit: `path  score  N lines judged[, partial]`, then up to three `path:start-end  p  snippet` rows (strongest range first)
   - footer with `listed`, `judged`, files read and bytes sent, request count (plus `N unanswered` when a successful response left questions without a usable answer), input tokens, cost, and wall/API time
   - when anything failed: `failures:` followed by up to five distinct phase-prefixed failure messages
- No hits: `no hits for "query" (τ 0.20)` plus the footer; the result is marked `useless`.
- Some judge requests failed: a `partial: F of R judge requests failed; unjudged files may still match` line follows the header.
- If verification reaches the deadline, the result reports how many passages were verified and keeps the hits found so far. If there are no hits, `find` lists any literal keyword matches from the files it read. These lines are unranked, not verified hits.
- Every judge request failed (for example no judge configured, or the provider rejects the account): the header reads `find unavailable for "query": all R judge requests failed, nothing was judged. This is not evidence of absence; use grep.` and the result is an error. `omp find` prints the same status and exits 1.
- When `path` narrows the search, the header reads `N hit(s) for "query" in <dir>/ …` and the renderer shows `in <dir>/`.
- `details`: `query`, `keywords` (lexical keywords used), `threshold`, `hits` (`rel` as a readable host path or URL, `nameScore`, `contentScore`, merged `ranges` with `start`/`end`/`p`/`snippet`, `linesSeen`, `truncated`), `coverage` (`complete`, `partial`, or `unavailable`; a failed request or an interrupted stage can make coverage partial), `stats` (`failed` counts failed judge requests, `unanswered` counts unusable answers), `timeout` (set when the overall deadline interrupts judging), `elapsedMs`, `cwd` (hyperlink base), and `scopePath` (display form of `path`, absent when searching the cwd).
- Streaming: phase progress (`lexical scan`, `filename ranking 64/128`, `verifying 8 passages in 5 files`, …) is emitted through `onUpdate` and shown in the transcript header while the call runs.

## Flow

With the [Spotlight experiment](../settings.md#spotlight-experiment) on and `spotlight.experiment.find` left at its default (`true`), `find` uses a 1-wave or 2-wave flow instead of the judge's 3-wave sketch cascade:

1. **File listing & direct-scope shortcut.** `listFiles()` walks the root uncontended (gitignore-aware, no hidden files) and drops build output, lockfiles, binary extensions, credential files, and empty files. Linked regular files use their target's size rather than being mistaken for empty files; dangling links are excluded. Explicit `skill://` scopes also descend contained directory links with cycle detection, preserving skill URLs; host scopes do not descend directory links. A named file bypasses hidden-file exclusion and is verified whole or refused, never sampled. If a directory scope holds at most 48 files totaling ≤ 260 KB and its passages pack into one parallel verification wave (≤ 16 multi-file 24 KB batches), `find` skips both filename ranking and sketches and verifies every passage verbatim in a single wave.
2. **Concurrent filename ranking + lexical count scan.** For larger trees, `find` launches Spotlight filename ranking immediately alongside `grepIndex()` (native count-mode per-keyword walks), so lexical indexing overlaps with Spotlight instead of blocking it. Listings up to 240 KB of paths (~6K files) go in one path-ordered request; larger monorepo listings shard whole directories across parallel single-window Spotlight calls (≤ 105 KB each) followed by a compact Pass-2 global tournament over the top 32 candidates per shard. Listings past Spotlight's 1M-token context wait for lexical scores and keep the strongest prefix that fits.
3. **Direct multi-file verification.** Twenty files are read (the two strongest lexical candidates unconditionally, the rest by Spotlight score then lexical rank), cut into 8 KB windows (up to 24 per file), and verified directly without a sketch wave: passages are dealt round-robin across files (lexical hits first, then even spread through unmatched files) up to 240 KB / 48 passages and byte-packed into 24 KB multi-file batches dispatched in one parallel wave of up to 16 requests.

Without Spotlight, or if Spotlight fails, `find` falls back to the 3-wave judge cascade: lexical scan → top 128 filenames in batches of 64 → 384-byte sketches packed 46 per request (cutoff 0.45) → up to 40 verified passages in per-file batches of up to 3. In every mode, only verified passages produce ranges; touching or overlapping ranges at or above τ (0.20) merge while keeping the maximum probability, and a file is a hit when its best verified passage reaches τ.

`find.verifyModel` (unset by default) takes a model role value, for example `openrouter/liquid/d1-ultra` or `nace/drex-max-v1.1`. Only verification uses it; filename and sketch routing stay on `judge`. The selector resolves against the judge role's candidates and is tried first as an explicit candidate, then the `judge` chain without duplicates, under the same fallback rules: a native-only tail after the first native candidate, an attempt timeout while a configured fallback remains, and cooldowns. A selector matching nothing logs a warning and the plain `judge` chain verifies; empty or whitespace-only values are unset. Native decision models are recommended because τ assumes calibrated probabilities. Footer stats and coverage span both judges, while `find.enabled: auto` still gates on `judge` alone. `omp find` reads the setting from the same project settings as the judge role. A slower verifier makes the tool's 20 s partial timeout more likely.

## Side Effects

- Filesystem: reads up to 20 candidate files (4 MB each); a named file is read up to its whole-file budget (320 KB); never writes.
- Network: judgment requests through the session's judge role; usage is summarized in the result footer.
- Cancellation: the tool abort signal stops the native scan and in-flight judgments.

## Limits & Caps

- Spotlight 1-wave direct scope: up to 48 files / 260 KB packing into ≤ 16 multi-file 24 KB batches. Spotlight filename ranking: one request up to 240 KB of paths (~6K files), or up to 12 parallel directory-interleaved ~105 KB shards + a Pass-2 global tournament (top 32 per shard), conservatively capped at 1,048,576 rendered tokens; Spotlight gets at most half of the remaining wall-clock budget so a timeout leaves time for fallback and verification. Spotlight direct verification: up to 240 KB / 48 passages packed into multi-file 24 KB batches (≤ 12 passages per batch). Judge fallback cascade: up to 128 filename candidates; files read: 20; windows per file: 24; window size: 8 KB; sketch: 384 B; passages verified: 40; sketch cutoff 0.45; hit threshold 0.20, or `find.hitThreshold` (`packages/coding-agent/src/tools/jfind/cascade.ts`).
- The keyword scan gets up to a quarter of the remaining tool budget (at most 30 s). The filename judge gets up to a third of the time left, and sketch scoring gets up to half of what remains. Verification can use all remaining time. If a stage reaches its limit, `find` keeps the keyword counts or scores it received and reports partial coverage. The directory listing still has to finish.
- `find.timeoutMs` does not stop file reads. A slow read can extend the call past the deadline and leave no time for verification. The `omp find` CLI has no overall or per-ranking deadline, but its native keyword scan still has a 30 s limit.
- Files over 4 MB are scanned by the lexical pass only up to the native grep cap and read only up to 4 MB (trimmed to the last full line).
- A named file is judged whole or refused: it may hold at most 320 KB (40 passages of 8 KB) and no line may exceed the 8 KB passage limit. A file past either limit is refused with an error instead of being searched in part, so `find` never reports "no hits" for a file it did not read.

## Errors

- `ToolError` for an empty `query`, a `path` that does not exist (`Path not found: …`) or is neither a file nor a directory, a URL `:start-end` selector, or a session without a model registry.
- `ToolError` for a named file that cannot be judged in full (`find cannot judge the whole explicit file: …`): the file is over the 320 KB whole-file budget, holds more than 40 passages, has a line over the 8 KB passage limit, or fails to read (for example `EACCES`). The CLI prints the sanitized message and exits 1.
- Judge failures are not thrown: a failed request leaves its entries unjudged (filename and verification) or routes them onward as unknown (sketch scoring, so an outage never prunes). Failures are listed in the footer; the result becomes an error only when every request failed.
- If the overall deadline expires during the initial scan, the tool reports an error. If it expires after the scan but before verification starts, the result names the interrupted phase and lists any literal matches from files already read. Caller cancellation always stops the search.

## Notes

- Scores are absolute yes/no probabilities from the judge, so they are comparable across calls and batches.
- Keyword extraction lowercases, drops tokens shorter than three bytes, stopwords, and pure numbers, and stems `-ing`/`-ed`/`-es`/`-s` when the stem keeps at least four characters.
- Directory folders are never judged; the tree shown to the judge is structure only, which is why the filename batch carries `criteria.folder` for parity with the reference request shape.
- The lexical scan lists the tree through native `glob()`, so below an ovnfs checkout the ovnfs daemon serving it answers the listing instead of a walk of its NFS mount (`crates/xfs/src/ovnfs.rs`), falling back to the native walk on any daemon failure.
