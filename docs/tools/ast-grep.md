# ast_grep

> Structural code search over supported source files via native ast-grep.

## Source

- Entry: `packages/coding-agent/src/tools/ast-grep.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/ast-grep.md`
- Key collaborators:
   - `crates/natives/src/ast.rs` — native scan, parse, match engine
   - `crates/ast/src/language/mod.rs` — language aliases and extension inference used by the native wrapper.
   - `crates/ast/src/ops.rs` — pattern compilation and JSON member-fragment fallback
   - `packages/coding-agent/src/tools/path-utils.ts` — path/glob parsing (host paths and internal URLs) and multi-path resolution
   - `packages/coding-agent/src/internal-urls/url-filesystem.ts` — `InternalUrlFilesystem`, the URL filesystem native ast-grep walks and reads through
   - `packages/coding-agent/src/utils/render-utils.ts` — parse-error dedupe and display caps
   - `packages/coding-agent/src/tools/match-line-format.ts` — hashline match rendering
   - `packages/coding-agent/src/utils/file-display-mode.ts` — hashline vs line-number output mode
   - `packages/natives/native/index.d.ts` — JS-visible native binding contract

## Inputs

| Field  | Type     | Required | Description                                                                                                                                                                                                                               |
| ------ | -------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pat`  | `string` | Yes      | Single AST pattern. The wrapper trims it and rejects empty strings.                                                                                                                                                                       |
| `path` | `string` | No       | One file, directory, glob, internal URL or internal-URL glob, or fetched web URL — or several of those as a semicolon-delimited list (`"src; tests"`). Omitted or empty defaults to `.` (the workspace root). Empty entries are rejected. |
| `lang` | `string` | No       | Language override for all candidate files, for example `cpp` for ambiguous `.h` files. Without it, language is inferred per file. A blank override is treated as omitted by the native layer.                                             |
| `skip` | `number` | No       | Match offset. Defaults to `0`, then `Math.floor(...)`; negatives and non-finite values fail.                                                                                                                                              |

Pattern grammar and language support exposed to the model:

- `$NAME` — capture one AST node.
- `$_` — match one AST node without binding.
- `$$$NAME` — capture zero or more AST nodes; ast-grep stops lazily at the next satisfiable node.
- `$$$` — match zero or more AST nodes without binding.
- Metavariable names must be uppercase and must stand for whole AST nodes, not partial tokens or string fragments.
- Reusing the same metavariable requires identical code at each occurrence.
- Prompt guidance requires one valid AST node for the inferred or explicitly selected language. The native compiler also accepts JSON member fragments such as `"key": $V` by wrapping them in an object and selecting the `pair` node; this fallback applies only to `MultipleNode` parse failures.
- `.cu` and `.cuh` infer as C++. In C++, a pattern with a trailing `;` matches only whole statements. A `::`-qualified call such as `ns::f($A)` matches nothing without the `;`; `$CALLEE($A)` finds it inside expressions too, together with every other one-argument call.
- Supported canonical languages come from `SupportLang::all_langs()` in `crates/ast/src/language/mod.rs`: `astro`, `bash`, `c`, `cmake`, `cpp`, `csharp`, `dart`, `clojure`, `css`, `diff`, `dockerfile`, `emacs-lisp`, `elixir`, `erlang`, `fortran`, `go`, `graphql`, `haskell`, `hcl`, `html`, `ini`, `java`, `javascript`, `json`, `just`, `julia`, `kotlin`, `lua`, `make`, `markdown`, `nix`, `objc`, `ocaml`, `odin`, `php`, `powershell`, `protobuf`, `python`, `r`, `regex`, `ruby`, `rust`, `scala`, `solidity`, `sql`, `starlark`, `svelte`, `swift`, `toml`, `tlaplus`, `tsx`, `typescript`, `verilog`, `vue`, `xml`, `yaml`, `zig`.

`ast_grep` is disabled by default (`astGrep.enabled = false`) and is a discoverable tool when enabled.

## Outputs

- Single-shot tool result.
- Model-facing `content` is one text block:
   - grouped by file for directory/multi-file searches,
   - match lines rendered under `[PATH#HASH]` as `*LINE:text` in hashline mode or `*LINE|text` otherwise,
   - continuation lines for multi-line matches rendered with a leading space,
   - an optional `meta: NAME=value, …` line per match when ast-grep captured metavariables.
- If no matches are found, text is `No matches found` or `No matches found. Parse issues mean the query may be mis-scoped; narrow \`path\` before concluding absence.` plus formatted parse issues.
- If the wrapper truncates visible results, the text ends with `Result limit reached; narrow path or use skip to page through results.`
- `details` includes counts and metadata, not full match payloads:
   - `matchCount`, `fileCount`, `filesSearched`, `limitReached`
   - optional `parseErrors`, `parseErrorsTotal`, `scopePath`, `searchPath`, `cwd`, `files`, `fileMatches`, `displayContent`, `meta`
- Native ranges (`byteStart`, `byteEnd`, `startLine`, `startColumn`, `endLine`, `endColumn`) exist only inside the native result; the wrapper does not emit them directly to the model.

## Flow

1. `AstGrepTool.execute()` validates `pat`, normalizes `skip`, then delegates path resolution to `resolveToolSearchScope()` in `packages/coding-agent/src/tools/path-utils.ts`, which normalizes entries, expands semicolon-delimited lists (plus conditional comma/whitespace splits), and rejects empty `path` entries.
2. The call builds one `InternalUrlFilesystem` from `sessionResolveContext()` at its approval tier (`read`, or `exec` when the raw `path` names `ssh://`, as for `grep`). Internal URLs stay URLs (URL globs split into base URL + glob like host globs); native ast-grep resolves them through that filesystem, so virtual schemes (`omp://`) are searchable too. Readable external URLs are materialized to immutable local files for searching.
3. For multiple path inputs, `partitionExistingPaths()` stats each base through the URL filesystem and drops missing bases only when at least one surviving base remains; if all bases are missing the call fails.
4. `parseSearchPathPreferringLiteral()` splits a single path into `basePath` plus optional `glob`. `resolveExplicitSearchPaths()` collapses multiple host inputs into a common base plus a brace-union glob, or separate `targets` when the common ancestor is not itself one of the requested paths; every internal URL input is its own target.
5. The wrapper stats the resolved base path through the URL filesystem to decide whether output should be grouped as a directory result.
6. Execution dispatches to either:
   - one native `astGrep(...)` call for a single resolved base, or
   - `runMultiTargetAstGrep(...)`, which calls the native binding once per target, rebases host paths back to the common root (URL hits stay full URLs), sorts globally, then applies `skip` and the wrapper limit.
     Every native call gets `filesystem: urlFilesystem.shellFilesystem()`.
7. Native `ast_grep` in `crates/natives/src/ast.rs`:
   - normalizes and deduplicates patterns,
   - resolves a `MatchStrictness` (`smart` by default),
   - collects candidate files from a file or gitignore-aware directory scan,
   - filters to supported source files when `lang` is omitted; a nonblank `lang` treats every candidate as that language,
   - infers language per candidate from extension unless `lang` was provided,
   - compiles the pattern separately for each language present,
   - reads each file, reports syntax-error trees as parse issues, runs `find_all`, and optionally captures metavariable bindings.
8. Native results are sorted by path and source position, then paged by `offset`/`limit`.
9. The TS wrapper normalizes parse-error strings, deduplicates them, groups matches by formatted path, renders anchor lines, appends limit/parse notices, and returns `toolResult(...).text(...).done()`.

## Modes / Variants

- Single file: native path is the file; output is a flat list of rendered match lines.
- Directory + optional glob: native scan walks the directory, then filters by compiled glob.
- Multiple explicit paths/globs: wrapper unions them into one synthetic scope or runs per-target native calls when paths only meet at root.
- Internal URL inputs: walked and read natively through the URL filesystem; hits are named by full URL (`local://src/a.ts`). Readable external URLs are materialized to immutable temporary files; hits are named by the URL without credentials, query, or fragment, with ` [1 of 2]`, ` [2 of 2]` in list order when different pages end up with one name; URLs that redirect to one page share a heading naming each. Page hits get no anchor.
- Hashline output mode vs plain line-number mode: controlled by `resolveFileDisplayMode()`; hashline mode requires the edit tool and hashline edit mode, and per-file anchors additionally require a successful whole-file snapshot (`getEditStore(session).recordSnapshotFile()`) — over-cap or unreadable files fall back to plain output. URL hits of immutable schemes get no anchor; a mutable file-backed URL (`local://`) is snapshotted against the host file `router.locate()` returns.

## Side Effects

- Filesystem
   - Stats input paths in the TS wrapper through the URL filesystem.
   - Native code reads matched files and scans directories through the URL filesystem (host paths stay native and use `fs_cache`).
- Session state (transcript, memory, jobs, checkpoints, registries)
   - None beyond normal tool transcript/result metadata.
- Background work / cancellation
   - Native work runs on a blocking worker via `task::blocking(...)`.
   - Cancellation and optional native timeout are cooperative through `CancelToken::heartbeat()`.

## Limits & Caps

- Wrapper-visible result cap: `DEFAULT_AST_LIMIT = 50` in `packages/coding-agent/src/tools/ast-grep.ts`.
   - Single-target calls rely on the native default limit of 50 in `crates/natives/src/ast.rs`.
   - Multi-target calls fetch `skip + 50 + 1` matches per target, then re-page after global sort.
- Native `limit` is clamped to at least `1`; omitted `offset` defaults to `0` in `crates/natives/src/ast.rs`.
- Parse issues are rendered with at most `PARSE_ERRORS_LIMIT = 20` lines in `packages/coding-agent/src/utils/render-utils.ts`; `capParseErrors()` also caps `details.parseErrors` to those 20 unique entries, with `details.parseErrorsTotal` holding the pre-cap deduplicated total.
- Directory scans use `include_hidden: true`, `use_gitignore: true`, and skip `node_modules` unless the glob text explicitly mentions `node_modules` in `crates/natives/src/ast.rs`.
- No hard file-count cap is applied by the wrapper or native `ast_grep`; candidate count is whatever the resolved path/glob expands to after gitignore filtering.
- Multi-path union deduplicates identical path inputs before resolution in `resolveExplicitSearchPaths()`.

## Errors

- TS wrapper throws `ToolError` for empty patterns, invalid `skip`, empty path entries, internal URLs the URL filesystem cannot stat (`Cannot search <url>: <handler diagnosis or tier refusal>`), and missing paths.
- A failed or blocked external URL fetch stops the entire search, even when other paths are valid. A successful download with an empty body is searched as an empty file.
- Native code returns hard errors for:
   - unreadable search roots or bad glob compilation,
   - cancellation (`Aborted: Signal`) or timeout (`Aborted: Timeout`).
- File-level parse failures and per-language pattern compile failures are non-fatal: they are accumulated in `parseErrors` and surfaced alongside successful matches; a file whose language has no compilable pattern is skipped.
- `no matches` is not an error, even when parse issues were recorded. The wrapper marks zero-match results as useless for context maintenance.
- An unsupported `lang` is reported as a non-fatal per-candidate parse issue; if the scope has no candidates, there is no language-resolution error to report.

## Notes

- `pat` is always wrapped into a one-element `patterns` array by the TS tool; the model cannot send multiple patterns through `ast_grep` even though the native binding supports it.
- `ast_grep` can search mixed-language trees because native compilation happens per discovered language, but the prompt still tells the model to keep calls single-language when possible to reduce parse noise.
- Pattern compilation is per language present in the candidate set. One pattern can succeed for some languages and generate per-file parse errors for others in the same run.
- A file with tree-sitter error nodes still gets searched; the syntax warning is additive, not a skip condition.
- For glob semantics, `*.ts` matches only direct children while `**/*.ts` recurses; this is covered by native tests in `crates/natives/src/ast.rs`.
- Output anchors are intended for follow-up tools, but the exact anchor format depends on session edit mode (`hashline` vs line-number mode).
