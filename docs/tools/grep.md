# grep

> Grep file contents with a regex across files, directories, globs, and internal URLs.

## Source

- Entry: `packages/coding-agent/src/tools/grep.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/grep.md`
- Key collaborators:
   - `packages/coding-agent/src/tools/match-line-format.ts` — model-facing anchor formatting.
   - `packages/coding-agent/src/tools/path-utils.ts` — path normalization, glob splitting (host paths and internal URLs), result-path joining.
   - `packages/coding-agent/src/internal-urls/url-filesystem.ts` — `InternalUrlFilesystem`, the URL filesystem native grep walks and reads through.
   - `packages/coding-agent/src/tools/file-recorder.ts` — file ordering for grouped output.
   - `packages/coding-agent/src/tools/grouped-file-output.ts` — grouped per-file text layout.
   - `packages/coding-agent/src/tools/streaming-output.ts` — inline output budgets and final byte truncation.
   - `packages/coding-agent/src/edit/store.ts` — session-scoped native `EditStore` snapshots and seen-line tracking.
   - `packages/coding-agent/src/tools/settings.ts` — default context lines.
   - `packages/natives/native/index.d.ts` — native `grep()` types exposed to TS.
   - `crates/natives/src/grep.rs` — native regex/file search implementation.
   - `docs/natives-text-search-pipeline.md` — native search pipeline overview.

## Inputs

| Field       | Type             | Required | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------- | ---------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pattern`   | `string`         | Yes      | Regex pattern. `grep.ts` rejects whitespace-only input but preserves it verbatim. The native matcher tries Rust regex first, then PCRE2 for features such as lookaround/backreferences, then targeted literal recovery for malformed braces/parentheses. Multiline is enabled only when the pattern contains a literal newline or the two-character sequence `\\n`.                                                                                                                                                                                                            |
| `path`      | `string`         | No       | One file path, directory path, glob-like path, archive member, readable external URL, internal URL, or one-file line selector such as `src/foo.ts:50-100` — or several of those as a semicolon-delimited list (`"src; tests"`). Omitted or empty defaults to `.`. Empty entries are rejected. Semicolon-delimited lists split unconditionally; entries accidentally joined with comma or whitespace are expanded only after existence validation; existing paths containing delimiters stay intact. Internal URLs may glob below their root (`local://*.md`, `omp://**/*.md`). |
| `case`      | `boolean`        | No       | Case-sensitive search. Defaults to `true`. Passed to native `ignoreCase`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `gitignore` | `boolean`        | No       | Respect `.gitignore` during directory scans. Defaults to `true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `skip`      | `number \| null` | No       | File-page offset for multi-file results. Omitted or `null` means `0`; `grep.ts` floors finite numbers and rejects negative or non-finite values. Single-file searches ignore it because they do not paginate by file.                                                                                                                                                                                                                                                                                                                                                          |

`grep` is enabled by default (`grep.enabled = true`) and is discoverable rather than essential. Context defaults are configurable with `grep.contextBefore` and `grep.contextAfter`.

## Outputs

The tool returns a single text block in `content[0].text` plus structured `details`.

- Match lines are formatted by `formatMatchLine()` as `*LINE:content` for matches and ` LINE:content` for context under a `[PATH#TAG]` header in hashline mode.
   - Hashline mode: `[src/login.ts#1F2A]`, `*5:content`, ` 9:content`.
   - Plain mode: `*5|content`, ` 9|content`.
- Directory and multi-file results are grouped through `formatGroupedFiles()` as a multi-level, prefix-folded directory tree: one `#` per nesting level, directory headers end with `/`, and file headers carry a `#TAG` suffix when editable hashline anchors are available.
- `details` may include:
   - `scopePath` — formatted search scope.
   - `matchCount`, `fileCount`, `files`, `fileMatches` — counts for the returned page.
   - `fileLimitReached` — more matching files remain beyond the current 20-file page.
   - `perFileLimitReached` — a hot file was trimmed to the per-file match cap.
   - `linesTruncated` — one or more matched lines exceeded the `512`-byte UTF-8 budget. Native output keeps the line's head plus `...` when the first match fits there; otherwise it keeps a window centred on that match with `...` on each cut side (e.g. `*1|...aaaadeadline [s120]bbbb... [col 12001]`). A cut match line ends with `[col N]`, the 1-indexed character column where its first match starts. Context lines keep the head plus `...`.
   - `truncated` — any file/match/native/line/output limit was reached; `truncation` and `meta.truncation` describe final byte truncation by `truncateHead()`.
   - `displayContent` — TUI-only rendering text with `│` gutters instead of model anchors.
   - `missingPaths` — multi-path entries skipped because their base path did not exist.
   - `binaryMatches` — cwd-relative paths of files skipped as binary during directory or glob scans although their content matches.
- No-match result text is `No matches found` (`No matches in text files` when only skipped binary files match, `No matches in searched content` when a multiline search limited large files to their first 4MB, or `No more results (<total> files total; skip=<N> is past the end)` when `skip` points past the last file page), optionally followed by skipped missing-path, unreadable-archive, oversized-file, or binary-match notes. The binary-match note names up to five matching binary files. Matching results append the same notes in the closing trailer, and `grepPresenter` (`packages/coding-agent/src/ui/tools/grep.tsx`) shows a `binary matches` count in both terminal (`renderResult`) and native Tern (`describeResult`) views.
- A pattern that is no valid regex even with its stray parentheses escaped is searched as literal text, and one note says so with or without matches, e.g. `[Invalid regex (repetition operator missing expression); searched as literal text]`.

## Flow

1. `GrepTool.execute()` validates and normalizes input in `packages/coding-agent/src/tools/grep.ts`:
   - rejects whitespace-only patterns while preserving the pattern verbatim;
   - defaults omitted or empty `path` to `["."]` (the workspace root);
   - normalizes `skip` to a non-negative integer;
   - expands delimiter-flattened `path` entries with `expandDelimitedPathEntries()`, keeping existing delimiter-containing paths intact, splitting semicolon-delimited lists unconditionally, accepting comma splits when at least one part resolves, and accepting whitespace splits only when every part resolves;
   - peels any line-range selector from each resulting entry;
   - reads `grep.contextBefore` and `grep.contextAfter` from session settings (`0` and `0` by default: match lines only);
   - enables multiline only when `pattern` contains `\n` or an actual newline.
2. Each `path` root is normalized with `normalizePathLikeInput()` again during shared scope resolution; this is a no-op for entries already normalized by delimiter expansion.
3. Archive member paths such as `bundle.zip:src/foo.ts` are materialized to temporary UTF-8 scratch files before native grep. Binary or non-UTF-8 archive members are reported as skipped/unreadable.
4. Each call builds one `InternalUrlFilesystem` from the session's `sessionResolveContext()` and the tier the call was approved at (`resolveToolTier()`, i.e. `router.readTier()` over the raw paths). Internal URLs stay URLs (single-slash aliases normalized by `router.normalize()`); they are never located or materialized by the tool:
   - internal URL globs split like host globs (`parseSearchPath()`): the base stays a URL, the glob tail (percent-decoded; encoded metacharacters stay literal) matches raw entry names. `router.isGlob()` decides whether a URL globs at all, so the query (`?key=…`, e.g. `issue://?search=fix*`), fragment, and authority brackets (an IPv6 host) are never glob syntax;
   - readable external URLs (`http(s)://`, collapsed `http(s):/host`, `www.` spellings when no local path exists) are fetched and materialized to immutable local files; `ftp`/`ws`/`wss` and declined fetches fail with an explicit error.
5. For multi-path calls, `partitionExistingPaths()` stats every base through the URL filesystem and skips only ENOENT entries. If every entry is missing, the tool errors.
6. Path resolution branches:
   - one entry: `parseSearchPath()` splits `basePath` and optional glob;
   - multiple entries: `resolveExplicitSearchPaths()` (via `resolveToolSearchScope()`) computes a common base directory, brace-union glob, exact-file list, or per-entry target list over host entries; every internal URL entry is its own target. Targets fan out when the common ancestor is not itself a requested scope, or when a plain-file entry would otherwise be demoted into a directory walk's glob union (`fanOutFileTargets`).
7. Line-range selectors are validated after path/archive resolution. They are allowed only for single files (host files, archive members, or internal URL files); glob (including internal-URL glob)/directory line-range selectors error.
8. `resolveToolSearchScope()` stats the resolved base through the URL filesystem to decide file vs directory behavior. A URL that fails carries its handler's diagnosis (a missing `local://` file, say); a URL whose scheme needs a higher tier fails with the filesystem's approval error.
   File selectors filter match starts and context to the requested line ranges. Existing literal filenames such as `test:1-2` take precedence over selector parsing. Internal URLs also accept `:raw` / `:conflicts` as whole-resource searches, with any accompanying ranges retained; host paths accept line ranges only.
9. It calls native `grep()` from `@oh-my-pi/pi-natives` with:
   - `pattern`, `ignoreCase`, `multiline`, `gitignore`;
   - `hidden: true`;
   - `contextBefore` / `contextAfter` from settings;
   - `maxColumns: DEFAULT_MAX_COLUMN` (`512` UTF-8 bytes, including the `...` marker);
   - `maxCount: INTERNAL_TOTAL_CAP` (`2000`) for ordinary searches;
   - `maxCountPerFile`: the per-file match cap plus one for ordinary searches. Line-range searches enlarge both native fetch caps before filtering so earlier out-of-range matches do not exhaust the visible in-range budget;
   - `mode: content`;
   - the combined abort `signal` and `timeoutMs: SEARCH_GREP_TIMEOUT_MS` (`30_000`);
   - `filesystem`: the URL filesystem's `shellFilesystem()`. URL paths resolve through it natively: file-backed schemes (`local://`, `skill://`) redirect to their host files, virtual schemes (`omp://`, `history://`) serve rendered read-only files and enumerated directories. Host paths never leave native code.
10.   Native execution happens in `crates/natives/src/grep.rs`:

- `build_matcher()` sanitizes non-quantifier braces and first tries the Rust regex engine;
- patterns unsupported by Rust regex (including lookaround/backreferences) retry with PCRE2;
- group-balance errors retry with literal parentheses; if both engines still reject the pattern, the original pattern is searched literally.

11. Grep dispatch differs by resolved path set:

- exact explicit files or fanned-out multi-targets: JS loops over targets, merges `grep()` results itself, and deduplicates overlapping targets by absolute path + line number;
- single file/directory base: one `grep()` call handles native scanning.

12. Native result paths are root-relative with raw entry names; below a URL root `resolveSearchResultPath()` joins them back into full URLs with percent-encoded segments (`local://notes/a%20b.md`). Archive scratch paths are remapped back to user-facing selectors before rendering, and fetched pages to their URL without credentials, query, or fragment; different pages whose names match get ` [1 of 2]`, ` [2 of 2]` in list order, and URLs that redirect to one page share a heading naming each.
13. JS output shaping then:

- caps multi-file output to 20 files per page (`DEFAULT_FILE_LIMIT`), using `skip` as the next file offset;
- caps matches per file to 10 for multi-file scopes and 50 for single-file scopes, and names the rendered files the cap trimmed in a closing line placed past the byte cap (`More than 10 matches in a.ts; grep keeps the first 10 per file when searching several. Search one file alone for up to 50.`; a single file gets `More than 50 matches; …` with a line-range hint). The page label's total reads `N+` only when native grep stopped at `INTERNAL_TOTAL_CAP`, not when a per-file cap bit;
- round-robins selected per-file matches so one file does not monopolize the page;
- sanitizes emitted match and context lines with `sanitizeText()` (`packages/utils/src/sanitize-text.ts`, stripping ANSI escapes, NUL, and other control characters), then formats lines through `formatMatchLine()` for the model and `formatCodeFrameLine()` (`packages/coding-agent/src/utils/render-utils.ts`) for TUI;
- in hashline mode, calls `getEditStore(session).recordSnapshotFile()` for each eligible rendered file to mint the `#TAG` anchor, then hands its rows to `creditOutputRows()`, which records the ones still whole after the artifact spill and Spotlight. Archive entries, immutable external materializations, and immutable URL schemes are skipped; a mutable file-backed URL (`local://`) is snapshotted against its backing host file (`resultSnapshotPath()`). Files too large or unreadable for snapshots fall back to plain line output.

14. Final text is passed through `truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER })`, so the effective cap is the default byte cap from `packages/coding-agent/src/tools/streaming-output.ts`, not the default line cap.
15. `toolResult()` attaches text plus limit/truncation metadata.

## Modes / Variants

1. **Single file path**
   - Native `grep()` searches one file as text, including files containing NUL bytes across buffered files, streamed oversized files, and multiline searches within the leading 4 MiB window; named files are never answered by an ovnfs daemon (see Notes).
   - Output is a flat list of match/context lines.
   - Visible limit is the first `50` matches after native matching and JS per-file capping.
2. **Single directory path or single glob-like path**
   - `parseSearchPath()` may split the input into `path` + `glob`.
   - One native `grep()` scans the directory tree with `gitignore` and `hidden:true`.
   - Binary detection skips files with a NUL byte in the first 64 KiB and stops scanning a file when a later reported match or context line contains a NUL (keeping earlier matches); skipped files whose content matches are listed in `details.binaryMatches`.
   - Results are grouped into a 20-file page; use `skip` with the next file offset shown in the limit message.
   - JS round-robins the selected files' matches.
3. **Multiple explicit paths/globs**
   - `resolveExplicitSearchPaths()` collapses them into a common base and either a brace-union glob, an explicit file list, or per-target searches when the common ancestor is not itself a requested scope (or a plain-file entry would be demoted into a directory walk).
   - Missing entries are skipped non-fatally unless all are missing.
   - An entry starting with `!` (unless it names an existing path) is an exclusion glob, not a search root: `!*.test.ts` drops matching files at any depth, `!vendor` drops that folder anywhere, `!src/legacy` (or `!./gen`) drops it relative to cwd only. Like `rg -g '!…'`, exclusions filter what is walked below each named path, never a named path itself (`src/app.test.ts;!*.test.ts` searches that file). With only exclusions the search covers `.`. `exclusionsForRoot()` rebases them onto each native search root as `exclude`, marking a cwd-relative one as root-anchored with a leading `/`; the walker's `WalkFilter::exclude` skips matching files and does not walk matching folders, so excluded files never count toward the match cap or the 20-file page. `approvalCacheTargets` drops exclusion entries, so they grant nothing, and keys cwd as well for any list holding one, since execution may search cwd.
4. **Archive member paths**
   - Supported for UTF-8 text entries only. The member is extracted to a temporary scratch file for native grep, then displayed as `archive.ext:member`.
5. **Internal URL paths**
   - Native grep walks and reads them through the URL filesystem (`skill://<name>` searches the skill directory; `omp://` walks every embedded documentation file, so it works as a docs search root). Hits are named by full URL.
   - URL globs split into base URL + glob (`local://notes/**/*.md`, `local://*.md`).
   - Remote `ssh://` directories expose structured entries through the URL filesystem, so directory and glob scopes search real remote file contents and retain `ssh://` identities. Listing responses above 1 MiB are refused rather than silently truncated; the existing 1 MiB UTF-8 per-file limit still applies.
   - Sources from immutable schemes suppress editable hashline anchors; `local://` hits keep them.

## Side Effects

- Filesystem
   - Stats resolved search roots and input paths.
   - Reads matched files through native `grep()`.
   - Records eligible whole-file snapshots and emitted seen lines in the session's native `EditStore` for hashline anchors.
   - Extracts searchable archive members to temporary UTF-8 scratch files and removes them in `finally`; external web content may be materialized through the read cache.
- Session state (transcript, memory, jobs, checkpoints, registries)
   - Reads session settings for context defaults.
   - Resolves internal URLs through `InternalUrlFilesystem` with the session's `sessionResolveContext()`; `router.locate()` only maps mutable URL hits to their host files for hashline snapshots.
   - Populates tool `details.meta` with truncation/limit metadata.
- Background work / cancellation
   - Wrapped in `untilAborted(signal, ...)` at the JS level.
   - `grep.ts` passes the abort `signal` and `timeoutMs: SEARCH_GREP_TIMEOUT_MS` (`30_000`) into native `grep()`, so native scans are cancellable and time-bounded.

## Limits & Caps

- File page limit: `20` files (`DEFAULT_FILE_LIMIT` in `packages/coding-agent/src/tools/grep.ts`).
- Per-file match caps: `10` for multi-file scopes (`MULTI_FILE_PER_FILE_MATCHES`), `50` for single-file scopes (`SINGLE_FILE_MATCHES`).
- Ordinary native preselection cap: `2000` matches per invocation (`INTERNAL_TOTAL_CAP`). Line-range filters increase the fetch caps before JS filtering.
- Line truncation: `512` UTF-8 bytes per emitted line content, including the native `...` markers but not the line prefix or `[col N]` suffix (`DEFAULT_MAX_COLUMN` in `packages/coding-agent/src/tools/streaming-output.ts`). Native grep windows a cut match line around the first match the searcher found (re-run over the search buffer from the line's start, as ripgrep's printer does) and reports its `column`; JS reports `linesTruncated`.
- Final text truncation: `truncateHead()` default byte cap `50 * 1024` bytes (`DEFAULT_MAX_BYTES` in `packages/coding-agent/src/tools/streaming-output.ts`). `grep.ts` overrides `maxLines` to `Number.MAX_SAFE_INTEGER`, so normal grep output is byte-capped, not line-capped.
- Context defaults: `grep.contextBefore = 0`, `grep.contextAfter = 0` in `packages/coding-agent/src/tools/settings.ts`.
- Pagination: `skip` is a file-page offset for multi-file scopes. The result text says `Use skip=<N> for the next page` when more files remain.
- Native directory-scan cache: disabled natively for this tool — `GrepOptions` has no `cache` field; `build_grep_walk_request` hard-codes `.cache(false)` in `crates/natives/src/grep.rs`.
- Native grep wall-clock budget: `30_000ms` per invocation (`SEARCH_GREP_TIMEOUT_MS` in `packages/coding-agent/src/tools/grep.ts`); hitting it raises `Grep timed out after 30s; ...`.
- Native per-file search window: `4 * 1024 * 1024` bytes (`MAX_FILE_BYTES` in `crates/natives/src/grep.rs`, mirrored as `NATIVE_GREP_MAX_FILE_BYTES` in `grep.ts`). Oversized host and internal-URL files are searched only over their leading window; directory scans defer them until normal-sized files have been searched and may omit that pass once the match budget is satisfied. Explicit oversized file scopes receive a partial-coverage note; oversized files whose prefix cannot be read contribute a skipped-file count.

## Errors

- `Pattern must not be empty` when trimmed `pattern` is empty.
- `Skip must be a non-negative number` for negative or non-finite `skip`.
- `Search scope entries must be non-empty paths or globs` when any normalized `path` entry is empty.
- `Cannot search <url>: <reason>` when an internal URL (or a URL glob's base) cannot be stat'ed through the URL filesystem: the handler's diagnosis (a missing `local://` file, `skill:// URL requires a skill name` for `skill://*/SKILL.md`) or the tier refusal (`ssh:// access needs exec approval; …`).
- `… lists only through the read tool` (from native grep) for a directory resource with neither structured entries nor a local path.
- `Cannot search external URL: ... Use \`read\` to fetch web content, then search the returned text.` for non-fetchable external URL schemes (`ftp`/`ws`/`wss`) or declined fetches.
- Line-range selector errors include `Line-range selector requires a single file, not a glob: ...`, `Line-range selector requires a single file: ... is a directory`, and `Path not found for line-range selector: ...`.
- `Cannot search archive member(s): ...` when all archive selectors are unreadable, binary, or non-UTF-8.
- `Path not found: ...` when a filesystem-backed resolved base path is missing (multi-path calls append the hint `(\`path\` list entries must each exist relative to cwd)`), or `Path not found: ...; list each target in the semicolon-delimited \`path\`` when every multi-path filesystem entry is missing (with an archive hint when unreadable archive members contributed).
- After [SnapCompact](../compaction.md#snapcompact-method), a missing local path that matches an archived tool call's `path` argument also suggests `history://current/archive` when both `grep` and `read` are active.
- Native search normally falls back from Rust regex to PCRE2 and finally to a literal pattern rather than rejecting regex syntax; a residual native regex error surfaces as `Invalid regex: ...`.
- Multi-file native scans skip per-file open/search failures inside `grep.rs`; the scan continues with surviving files.
- ``Grep timed out after 30s; narrow paths or pattern, or scope with `glob` first`` when native grep hits `SEARCH_GREP_TIMEOUT_MS`.

## Notes

- Every search, host path or internal URL, uses Rust regex first and PCRE2 when the pattern needs features such as lookaround or backreferences.
- Native `build_matcher()` auto-escapes braces that cannot be valid quantifiers. Valid quantifiers such as `a{2,4}` remain regex syntax.
- If Rust regex and PCRE2 both reject group syntax, native compilation retries after escaping unescaped parentheses, then finally treats the original pattern literally.
- Internal URLs never become host paths in the tool: native grep resolves them through the URL filesystem, and hits keep their URL spelling.
- Approval is the router's `readTier` over the raw `path` text (substring scan, so a delimited list cannot hide an exec-tier scheme such as `ssh://`); the URL filesystem refuses any scheme whose read tier exceeds it. With `tools.guardRules` on, a path or glob that can match a credential file also gets a safety override, which prompts as a critical `bash` command does; see [Fixed guard rules](../approval-mode.md#fixed-guard-rules).
- A bare glob such as `*.ts` matches at any depth. `dir/*.ts` matches only direct children; use `dir/**/*.ts` to recurse. Literal existing paths containing glob characters take precedence over host-path glob parsing.
- `hidden:true` is hard-coded in `grep.ts`; there is no model-facing flag to exclude dotfiles.
- `gitignore:false` only affects native directory traversal. It does not disable the tool's own path normalization or explicit-file handling.
- When `path` resolves to multiple exact files, each target gets its own native fetch cap before JS grouping (`2000` ordinarily; enlarged for line-range filters).
- The section tag in hashline mode is a four-hex opaque snapshot tag from the session snapshot store; `grep` records whole-file snapshots when possible and prints bare line numbers beneath the header.
- Below an ovnfs checkout, native `grep()` asks the ovnfs daemon serving it instead of walking the NFS mount (`crates/xfs/src/ovnfs.rs`): omp-xfs finds ovnfs mounts in the host mount table and the daemon's admin socket from the mount source or ovnfs's state directory, and the daemon searches the checkout's overlay in-process. No ovnfs setting or binary is involved. Named files, `onMatches` streaming, and `type` filters always use the native walker; any daemon failure (no daemon, another protocol version, a daemon serving another mount, an error reply) falls back to the native walk, and cancelling the search closes the daemon connection, which cancels its search. Daemon replies carry no binary-match field, so daemon-answered directory searches leave `binaryMatches` unset.
