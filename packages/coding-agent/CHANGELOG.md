# Changelog

## [Unreleased]

### Changed

- `/btw` and mid-turn asides now show the model's thinking in the usual thinking color, following your thinking display settings. It is not kept in the saved `/btw` history.

## [19.9.1] - 2026-12-30

### Added

- `omp auth-gateway serve --session-memory=<MB>` sets how much memory the gateway uses for conversations kept between turns, for running it on small devices ([#24772](https://github.com/can1357/oh-my-pi/issues/24772)).
- `models.yml` now documents and checks `compat.supportsObfuscationOptOut`; `false` stops omp sending `stream_options` on Responses requests, for proxies that reject it.
- ACP clients receive automatic session titles and live title changes, and can rename sessions with `session/set_title` ([#23021](https://github.com/can1357/oh-my-pi/pull/23021) by [@Phoenix-](https://github.com/Phoenix-))

### Changed

- Fuzzy search in large lists like the model picker is faster as you type, with the same result order ([#24820](https://github.com/can1357/oh-my-pi/pull/24820) by [@wraithen0](https://github.com/wraithen0)).
- Typing and rendering stay smoother while a bash command with a busy loop or a lot of output runs: its live view is prepared off the UI thread.

### Fixed

- Prompt-cache warming now weighs refreshes and compaction at the price of the speed you were actually served, and keeps the billed Fast mode cost when a refresh is cancelled ([#24985](https://github.com/can1357/oh-my-pi/pull/24985) by [@eggpeat](https://github.com/eggpeat)).
- Subagents start faster when an extension only registers a stream handler for a provider: the model catalog is no longer rebuilt for each one ([#24398](https://github.com/can1357/oh-my-pi/pull/24398) by [@iliaal](https://github.com/iliaal)).
- Print, RPC and other non-interactive sessions start with less CPU and memory: cached model lists of providers you have no credential for are built only when something reads them ([#24276](https://github.com/can1357/oh-my-pi/pull/24276) by [@iliaal](https://github.com/iliaal)).
- Fixed the subagent worker prewarm counting `task` calls over the whole session instead of per assistant message, which could start workers no subagent used or none for a wide fan-out ([#24275](https://github.com/can1357/oh-my-pi/pull/24275) by [@iliaal](https://github.com/iliaal)).
- An ACP session that an extension moved to a new conversation shows as one entry in the client's list, and opening, renaming or forking it uses that conversation ([#23021](https://github.com/can1357/oh-my-pi/pull/23021) by [@Phoenix-](https://github.com/Phoenix-))
- When an `apply_patch` hunk misses in a list of similar records, the error shows the record the hunk names instead of a neighbour ([#25153](https://github.com/can1357/oh-my-pi/pull/25153) by [@alphastorm](https://github.com/alphastorm)).
- Reviewers that finish while a security scan is stopping no longer stay behind after it, and SDK sessions with `bindProcessState: false` and no `agentId` no longer end the host's subagents ([#24945](https://github.com/can1357/oh-my-pi/pull/24945) by [@Xytronix](https://github.com/Xytronix))
- On Windows, Bash and Eval file tracking no longer probes named pipes such as the ConPTY input pipe before `node-pty` opens them ([#24762](https://github.com/can1357/oh-my-pi/issues/24762)).
- In the browser tool, `tab.requests({ limit: 0 })` now returns an empty list instead of every recorded request ([#24768](https://github.com/can1357/oh-my-pi/issues/24768))
- `find` now reports an error when an explicitly named file cannot be read instead of reporting no hits ([#24853](https://github.com/can1357/oh-my-pi/pull/24853) by [@eggpeat](https://github.com/eggpeat))
- In `bash`, `kill $!` now ends what a background `( … )` or pipeline runs, which kept running unseen, and its traps run ([#25154](https://github.com/can1357/oh-my-pi/pull/25154) by [@alphastorm](https://github.com/alphastorm)).
- On macOS, Node commands run through the bash tool no longer resolve the `und` locale from an empty `LC_ALL` and format dates as `M01 4` ([#24880](https://github.com/can1357/oh-my-pi/pull/24880) by [@cthulhu-bot](https://github.com/cthulhu-bot)).
- In `bash`, a loop that a killed background job was waiting for no longer runs on unseen, and output sent to `>(tee log)` is no longer lost when the script or subshell exits first ([#25155](https://github.com/can1357/oh-my-pi/pull/25155) by [@alphastorm](https://github.com/alphastorm)).
- `tab.uploadFile()` finds the file chooser that a button opens even when the click takes longer than 400 ms, as on a busy machine ([#24918](https://github.com/can1357/oh-my-pi/pull/24918) by [@nick-maderight](https://github.com/nick-maderight)).
- `lsp` names the longer name when a symbol is only part of one, instead of saying it occurs nowhere in the file ([#25156](https://github.com/can1357/oh-my-pi/pull/25156) by [@alphastorm](https://github.com/alphastorm)).
- `wait` no longer watches, reports, or consumes background `/tan` jobs, so a finished tangent still delivers its result card instead of interrupting the owner's wait ([#24952](https://github.com/can1357/oh-my-pi/pull/24952) by [@eggpeat](https://github.com/eggpeat))
- Hidden managed skills stay hidden and disabled skills stay disabled after an update ([#24975](https://github.com/can1357/oh-my-pi/pull/24975) by [@jasonharrison](https://github.com/jasonharrison))
- An `eval` cell's `sh()` command with its own `timeout` now runs to that timeout instead of being cut off when the cell's shorter timeout expires ([#25010](https://github.com/can1357/oh-my-pi/pull/25010) by [@eggpeat](https://github.com/eggpeat))
- `tool_call` and `tool_result` hooks now get the real target files in `path`/`paths` for `edit` calls in every edit format, including the default `sloppy` one; before, the fields were missing or held a bracketed row of file text ([#25012](https://github.com/can1357/oh-my-pi/issues/25012))
- `proc://` and `wait` reports now name a running task's `agent://` handle when its job id differs from its agent's id (workpool batches, woken turn jobs, `/tan` clones), so the worker can be messaged ([#25024](https://github.com/can1357/oh-my-pi/pull/25024) by [@eggpeat](https://github.com/eggpeat))
- Sessions stuck on HTTP 400 because remote compaction cut an emoji in half work again when reopened ([#24857](https://github.com/can1357/oh-my-pi/issues/24857)).
- Resumed long sessions no longer repeatedly plan a history trim while a turn is running ([#25001](https://github.com/can1357/oh-my-pi/issues/25001)).
- Goal and other automatic follow-up turns stay blocked after a failed compaction pass even when the turn ends just over the trigger, where a background summary used to stand in for the retry ([#25014](https://github.com/can1357/oh-my-pi/pull/25014) by [@eggpeat](https://github.com/eggpeat))
- In Tern, `/mcp reauth` shows the OAuth instructions, link, and progress in the same native text style, without `fallback` markers ([#24790](https://github.com/can1357/oh-my-pi/issues/24790)).
- Typing in a password field inside an `ask` form in Tern no longer jumps the cursor back to the start of the field after each character ([#24805](https://github.com/can1357/oh-my-pi/pull/24805) by [@jackjinke](https://github.com/jackjinke)).
- When `Ctrl+P` can't cycle models, omp identifies unset cycle roles and points to `/model` → **Roles** ([#24871](https://github.com/can1357/oh-my-pi/issues/24871)).
- `!` and `$` runs started while the agent works move into the transcript when the turn ends or pauses, instead of staying pinned above the editor until your next message ([#24872](https://github.com/can1357/oh-my-pi/issues/24872)).
- In Tern, `/usage` Details keeps the Account column when an account name is long, shortening the name instead, and no longer repeats the email for Anthropic accounts with the default organization name ([#24892](https://github.com/can1357/oh-my-pi/issues/24892)).
- `/usage` no longer truncates the `Last 30 days` headline figure beside its sparkline (wrapping the sparkline below on narrow views), and hovering `Past year`, `Last 30 days`, or `Busiest day` now shows the full cost and request counts ([#24947](https://github.com/can1357/oh-my-pi/pull/24947) by [@sjha2048](https://github.com/sjha2048)).
- Plan Review now ignores `Enter` and Approve actions during the first 500 ms after opening, and says so, so a stray key already in flight cannot approve a plan ([#24948](https://github.com/can1357/oh-my-pi/pull/24948) by [@azharpratama](https://github.com/azharpratama), fixes [#24930](https://github.com/can1357/oh-my-pi/issues/24930)).
- Collapsed write previews now fold long lines, including single-line JSON files created by Bash ([#25006](https://github.com/can1357/oh-my-pi/pull/25006) by [@hexwander](https://github.com/hexwander))
- In Python eval cells on Python 3.9, `write()` no longer fails with `unexpected keyword argument 'newline'` when it runs after an interrupted cell or without a tool bridge ([#24770](https://github.com/can1357/oh-my-pi/issues/24770)).
- Closing an SDK session releases its model registry subscriptions without disconnecting caller-owned registries ([#24819](https://github.com/can1357/oh-my-pi/pull/24819) by [@wraithen0](https://github.com/wraithen0)).
- Browser `open` reports an error when `argv` is passed without an executable path in `app`, instead of silently dropping the flags ([#24826](https://github.com/can1357/oh-my-pi/pull/24826) by [@koeria](https://github.com/koeria)).
- `omp auth-broker migrate --include-oauth` now moves OAuth logins to the broker instead of leaving a second active copy locally, finishes moves that were cut short, and reports a login whose refresh token no longer works as failed instead of uploaded. This also works with brokers that run an older version
- Automatic compaction that cannot get context under your compaction limit no longer repeats Spotlight, `@smol` or summary requests at every step: omp reports the failure, finishes the turn, and tries them again at the end of each turn. `shake` still trims as it goes.
- Automatic `smolscan` that would free too little now lets the next compaction method try first, and temporary Spotlight or `@smol` failures are retried once.
- An aside or `/btw` follow-up no longer loses the earlier questions and answers of its side conversation after one of them fails or is stopped, or after a restart.
- omp no longer starts another background daemon while the last one it started is still hanging, which could pile up thousands of processes; the error names the hung process ([#24061](https://github.com/can1357/oh-my-pi/issues/24061))
- `/compact spotlight` asks for Spotlight access again after a refusal, instead of failing for up to six hours after you get access ([#24537](https://github.com/can1357/oh-my-pi/issues/24537))
- `ultrathink` and `chillax` now apply when a message sent while the agent works is passed on by the side conversation ([#24073](https://github.com/can1357/oh-my-pi/issues/24073))
- Reloading a symlinked extension follows the link to its new target, as after a NixOS or home-manager switch
- `/reload tree`, and `/reload` in a subagent's view, give running subagents their parent's current rules, skills and context files instead of leaving them on those of their start
- When a multi-line edit does not match, the suggested retry now corrects every line instead of replacing them all with one, which could duplicate code ([#24199](https://github.com/can1357/oh-my-pi/pull/24199) by [@eggpeat](https://github.com/eggpeat))
- Cursor's StrReplace edits no longer write Spotlight's continuation markers into the file ([#24232](https://github.com/can1357/oh-my-pi/pull/24232) by [@eggpeat](https://github.com/eggpeat))
- Images published through `images.urls.backends` destinations that store files by name (shared folder, S3, R2, FTP, cloud drives) no longer overwrite each other, so the model no longer gets a newer image in place of an older one ([#24326](https://github.com/can1357/oh-my-pi/issues/24326))
- In Tern, the arrow, Page Up/Down, Home and End keys now scroll the answer in the `/btw` history, opening or sending a follow-up jumps to its end, and picking another question starts at its top ([#24211](https://github.com/can1357/oh-my-pi/issues/24211)).
- Fixed eval's `sh()` returning cut output as if complete when the shell stopped delivering it early; it now starts with the same notice as `bash` ([#24397](https://github.com/can1357/oh-my-pi/pull/24397) by [@will-bogusz](https://github.com/will-bogusz))
- `task` now reports an error instead of success when the background job limit let none of its agents start ([#24383](https://github.com/can1357/oh-my-pi/pull/24383) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed Spotlight treating `tsc` errors and Bun's pass, fail, skip and todo counts as ordinary output when it shortened a long test log ([#24425](https://github.com/can1357/oh-my-pi/pull/24425) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed `wait` saying a working subagent or `judge_batch` job had produced "no output since launch" under its progress line ([#24430](https://github.com/can1357/oh-my-pi/pull/24430) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed image omission notices changing on a later request, which rewrote the cached prompt ([#23687](https://github.com/can1357/oh-my-pi/pull/23687) by [@koeria](https://github.com/koeria))
- A prompt that fails because a stored login cannot be decrypted, as with a locked macOS keychain, now says so and how to unlock it instead of reporting a missing API key ([#24328](https://github.com/can1357/oh-my-pi/issues/24328))
- Fixed images dropped to fit a provider's limit coming back after a resume, fork, session switch or rewind, which rewrote the cached prompt ([#24267](https://github.com/can1357/oh-my-pi/pull/24267) by [@Xytronix](https://github.com/Xytronix))
- Fixed `/btw`, advisors and auto-learn changing which images the main conversation sends ([#24267](https://github.com/can1357/oh-my-pi/pull/24267) by [@Xytronix](https://github.com/Xytronix))
- Fixed large tool results sent as images being dropped, text and all, to fit an image size limit ([#24243](https://github.com/can1357/oh-my-pi/pull/24243) by [@Xytronix](https://github.com/Xytronix))
- `todo` `append` errors no longer tell the model to use `list`, which only `init` accepts; an `append` with a non-empty `list` is now rejected with the accepted shape instead of dropping those tasks ([#24286](https://github.com/can1357/oh-my-pi/issues/24286)).
- Images, pages and SVG figures in `/btw` and aside answers now show as pictures instead of raw `<img>`, `<iframe>` or SVG source.
- Background job results and `wait` progress no longer show what crosses a job's internal pipes, such as the unfiltered JSON in `echo "$json" | jq .field > /dev/null`; `proc://<id>/streams` still reads it on request ([#24279](https://github.com/can1357/oh-my-pi/issues/24279)).
- A parent and its subagents no longer sit blocked for minutes when all of them `wait` on each other: the last one to wait is told at once who is waiting on it ([#24146](https://github.com/can1357/oh-my-pi/issues/24146), [#24224](https://github.com/can1357/oh-my-pi/pull/24224) by [@ArcueidMP](https://github.com/ArcueidMP)).
- The setup wizard's composer step again previews each layout with its status line, including the default Status Band ([#23640](https://github.com/can1357/oh-my-pi/issues/23640), [#24171](https://github.com/can1357/oh-my-pi/pull/24171) by [@ArcueidMP](https://github.com/ArcueidMP)).
- In `bash` on Linux, `cmd | diff - <(program)` and `cmd | while read f; do program "$f" & done` no longer skip or reorder input that a running program inherited but never read ([#23555](https://github.com/can1357/oh-my-pi/issues/23555), [#24225](https://github.com/can1357/oh-my-pi/pull/24225) by [@ArcueidMP](https://github.com/ArcueidMP)).
- A `magic` edit that touches several files at once no longer fails on the Antigravity CLI provider, and its session ends when the edit does ([#24285](https://github.com/can1357/oh-my-pi/pull/24285) by [@eggpeat](https://github.com/eggpeat))
- On Windows, `omp bash script.sh` and `omp sh script.sh` now find a script that is in a `PATH` directory instead of failing with `No such file or directory` ([#24331](https://github.com/can1357/oh-my-pi/issues/24331)).
- In the bash tool, `bash script.sh`, `sh script.sh` and `zsh -o pathscript script.sh` now find a script that is only on `PATH` ([#24514](https://github.com/can1357/oh-my-pi/issues/24514)).
- Fixed `read()` of a web URL in an eval cell returning only the first 300 lines or 50 KiB with no sign that the rest was cut, and line ranges ending in a note on how to continue ([#24385](https://github.com/can1357/oh-my-pi/pull/24385) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed a `bash` service that exits with an error before passing its `ready` check showing as a successful call ([#24384](https://github.com/can1357/oh-my-pi/pull/24384) by [@will-bogusz](https://github.com/will-bogusz))
- On Chromium and cmux tabs, `tab.waitForText` now takes a `RegExp` instead of throwing, and finds a string in any case ([#24405](https://github.com/can1357/oh-my-pi/pull/24405) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed `history://` and `session://` views with a `budget` returning no messages when one message at full detail was larger than the budget; only that message is dropped now ([#24421](https://github.com/can1357/oh-my-pi/pull/24421) by [@will-bogusz](https://github.com/will-bogusz))
- Closing the terminal while a browser sign-in window is open no longer leaves that browser's temporary profile folder behind, nor does an SDK program that exits with a headless tab open ([#24506](https://github.com/can1357/oh-my-pi/pull/24506) by [@will-bogusz](https://github.com/will-bogusz))
- Browser refs from `tab.ariaSnapshot()` stay with their element when a later snapshot sees a changed page, instead of clicking or typing into whichever element took the number ([#24453](https://github.com/can1357/oh-my-pi/pull/24453) by [@will-bogusz](https://github.com/will-bogusz))
- `tab.text()`, `tab.html()` and `tab.extract()` no longer return `null` or fail when called before a new page's `<body>` has arrived (Chromium, WebKit and Tern; frames in Chromium only) ([#24451](https://github.com/can1357/oh-my-pi/pull/24451) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed `browser.open` on omp's WebKit browser closing a page that had arrived but never finished loading (a hung image, script or iframe): the tab now stays open to read, as on Chromium ([#24449](https://github.com/can1357/oh-my-pi/pull/24449) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed `browser.open` in Tern closing a page that had arrived but never finished loading: the tab now stays open to read, as on Chromium and WebKit
- On omp's WebKit browser and in Tern, `tab.goto` and a reopened tab no longer return the previous page as the new one when a frame on it had not finished loading ([#24493](https://github.com/can1357/oh-my-pi/pull/24493) by [@will-bogusz](https://github.com/will-bogusz))
- On Chromium, `tab.screenshot()` of a page that can't draw yet, such as one whose stylesheet never arrives, no longer breaks every later screenshot in that tab, and its error names the cause ([#24492](https://github.com/can1357/oh-my-pi/pull/24492) by [@will-bogusz](https://github.com/will-bogusz))
- On Chromium, a screenshot of a page that stopped drawing now says that it may be out of date, and that it shows the whole viewport when an element or the full page was asked for
- On Chromium, a browser call that has finished no longer waits for a busy page before answering, which could end with its result lost and the tab closed ([#24516](https://github.com/can1357/oh-my-pi/pull/24516) by [@will-bogusz](https://github.com/will-bogusz))
- `tab.expect()` right after a click or `tab.act()` no longer judges a Chromium page from before that step had landed, which returned `false` for steps that worked ([#24517](https://github.com/can1357/oh-my-pi/pull/24517) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed sessions that run many subagents re-reading their whole session file after each subagent finished, on the next subagent launch, `agent://` or `history://` read, or Agent Hub open ([#21921](https://github.com/can1357/oh-my-pi/pull/21921) by [@will-bogusz](https://github.com/will-bogusz))
- Killing an `&` job or a subagent now tells the agent once how it ended, with its last output, instead of also listing it as running or completed and sending a completion notice later ([#24422](https://github.com/can1357/oh-my-pi/pull/24422) by [@will-bogusz](https://github.com/will-bogusz))
- SnapCompact keeps background job results and matching output lines from jobs and services in archived history ([#23394](https://github.com/can1357/oh-my-pi/pull/23394) by [@will-bogusz](https://github.com/will-bogusz))
- `grep` and `ast_grep` now head matches from web pages with the page's URL instead of a cache file name, and no longer lose matches when two jq filters (`?q=`) read one JSON URL ([#24404](https://github.com/can1357/oh-my-pi/pull/24404) by [@will-bogusz](https://github.com/will-bogusz))

## [19.9.0] - 2026-12-29

### Breaking Changes

- Media generation now requires eval. Replace the `generate_image` and `tts` tools with `media.image.gen`, `media.image.edit`, and `media.speech.speak`, and update approval rules to use `media`.
- Replace `generate_image.enabled` and `speechgen.enabled` with `media.enabled`, which defaults to `true`.
- Removed the public exports `imageGenTool`, `imageGenSchema`, `getImageGenTools`, `getImageGenToolsWithRegistry`, and `ttsTool`.

### Added

- RPC `get_state` and collaboration guests now show saved model presets and the active preset ([#23161](https://github.com/can1357/oh-my-pi/pull/23161) by [@mttzzz](https://github.com/mttzzz)).
- RPC hosts can use `get_context_breakdown` to show token usage by `/context` category and read `compactionBoundaries` from `get_state` and subagent progress to show where automatic compaction is prepared and run ([#24731](https://github.com/can1357/oh-my-pi/pull/24731) by [@pasquale95](https://github.com/pasquale95), [#24733](https://github.com/can1357/oh-my-pi/pull/24733) by [@pasquale95](https://github.com/pasquale95)).
- Eval cells support image, speech, audio, video, and 3D mesh workflows, with examples at `help://eval/media` and file outputs you can pass directly to another action. Image and speech calls use configured model roles unless you specify a `model`; `media.speech.transcribe` accepts recordings and speech files. Speech output uses the returned audio format’s file extension and goes to a temporary directory if no path is specified. Mention `@media` to direct the agent to these capabilities or enable them for the current session without changing your config.
- Discover hosted media models and their options with `media.job.models` and `media.job.schema`. Use `media.job.run` to wait for results, or `media.job.submit` to start a job you can collect with `media.job.get` or stop with `media.job.cancel`. Hosted requests report any adjustments made to fit the model’s supported options. Tern previews audio, video, and 3D outputs inline, including results collected later.
- Opt in to sending a summary of omp’s CPU hotspots and stalls to your own service every 12 hours. Reporting requires `dev.perfSampling`, `dev.perfPush.endpoint`, and `dev.perfPush.token`, and excludes extension, project, and eval code.

### Changed

- OpenAI headline-only reasoning summaries appear as one flowing paragraph in the terminal, with the current headline highlighted while the model thinks.
- Shell activity rows are left-aligned, with timing, annotations, status, and the selection marker on the right. Effect indicators are dimmed while another step runs.
- Pastes over `paste.autoFileThreshold` (2,000 lines by default) now open a menu with “Attach as local file” selected instead of writing to a `local://` file without confirmation.
- Tern shows questions above the composer, like approval and secret prompts, with the answer count beside Cancel and Submit.
- Gemini 4 models on Stencil now support up to 128k output tokens, including thinking, up from 64k.
- The `perl` builtin runs loops, array access, subroutine calls, and method calls several times faster.

### Fixed

- Provider-discovered models stay available in `/model` and `^` mentions during sign-in token rotation or account switches, until a fresh model list is fetched.
- The `perl` builtin now preserves regex match variables after matching `if` and `unless` conditions and restores them after postfix `for` loops. It also fixes `Getopt::Long` array and hash options passed via scalar references and supports `Exporter` tag helpers used by modules such as `Text::Balanced`.
- The `perl` builtin uses system Perl for programs that call `fork` or load `threads` or `B`. If system Perl cannot be used, `fork` raises an error instead of returning `undef`.
- Invalid credential values are no longer written to logs when their type is incorrect.
- Running omp from Bash no longer causes session cleanup to stop shared speech, LSP, or MCP servers that other sessions may still be using.
- Tern no longer crashes when resuming a session that skips an automatic chart while redrawing an inline image, or when compacting a conversation after an aside follow-up and another aside ([#24901](https://github.com/can1357/oh-my-pi/issues/24901), [#24926](https://github.com/can1357/oh-my-pi/issues/24926)).
- Named Bash services on Unix can finish their `TERM` and `EXIT` handlers before the daemon’s shutdown deadline ([#24644](https://github.com/can1357/oh-my-pi/issues/24644), [#24944](https://github.com/can1357/oh-my-pi/pull/24944) by [@ArcueidMP](https://github.com/ArcueidMP)).
- Tern preserves the beginning of subagent transcripts in long sessions compacted after a read with a Spotlight notice.
- `/fast` and the `:fast` suffix now work for Gemini 4 Neon on Stencil with a Max pass.
- Generating an agent in `/agents` no longer interrupts subagent messaging or prevents parked subagents from resuming. Completing a security scan now ends only the scan’s own agents, leaving the session’s parked subagents available ([#24908](https://github.com/can1357/oh-my-pi/pull/24908) by [@Xytronix](https://github.com/Xytronix)).
- Automatic compaction shortens long tool output before removing images when Spotlight or `shake` cannot free enough context. When resuming with an expired prompt cache, idle Shake and Spotlight run and appear on the context meter only if they free at least 20% of the context ([#24869](https://github.com/can1357/oh-my-pi/pull/24869) by [@Xytronix](https://github.com/Xytronix)).
- `/git` no longer fails or hangs on very large files or diffs and explains when a file cannot be shown. Diffs with more than 5,120 added and removed lines combined may mark more lines as changed when blocks are moved or repeated ([#24843](https://github.com/can1357/oh-my-pi/pull/24843) by [@Xytronix](https://github.com/Xytronix), [#24896](https://github.com/can1357/oh-my-pi/pull/24896) by [@Xytronix](https://github.com/Xytronix)).
- Diffs no longer mistake an embedded `diff --git` string after a carriage return or Unicode line separator for a new file in reviews, PR diffs, `omp git`, or merged changes from isolated agents ([#24842](https://github.com/can1357/oh-my-pi/pull/24842) by [@Xytronix](https://github.com/Xytronix)).

## [19.8.16] - 2026-12-29

### Added

- Connect StepFun China and Step Plan accounts through `/login` or their respective API-key environment variables. The `stepfun` provider now supports Step 5, DeepSeek V4.1 Flash, and video input ([#24500](https://github.com/can1357/oh-my-pi/pull/24500) by [@RND332](https://github.com/RND332)).
- Extensions can check the session’s approval mode at any time with `ctx.getApprovalMode()` and veto final tool inputs with `tool_call_final` after rewrites and host approval. Approval handlers can inspect the input and what triggered the prompt through `tool_approval_requested`, and pass a reason to `ctx.resolveToolApproval(id, answer, { reason })`. Denial reasons are shown to the model ([#23878](https://github.com/can1357/oh-my-pi/pull/23878) by [@geibos](https://github.com/geibos), [#23883](https://github.com/can1357/oh-my-pi/pull/23883) by [@geibos](https://github.com/geibos)).
- Terminals that support OSC 7501 program status, such as Rex, now show the agent’s current activity, what a paused run is waiting for, and each running background job or agent separately. Once support is confirmed, the window title no longer duplicates the run status ([#23712](https://github.com/can1357/oh-my-pi/pull/23712) by [@ryanskidmore](https://github.com/ryanskidmore)).
- In Spotlight experiment sessions, `web_search` surfaces the most relevant passages from long snippets without lengthening results ([#23424](https://github.com/can1357/oh-my-pi/pull/23424) by [@will-bogusz](https://github.com/will-bogusz)).
- `omp usage`, `/usage`, and the status line show purchased Codex credits separately from saved resets and indicate when credits are paying for requests or a cap prevents their use ([#23397](https://github.com/can1357/oh-my-pi/pull/23397) by [@will-bogusz](https://github.com/will-bogusz)).
- After SnapCompact, `grep` and `read` can recover earlier tool inputs and outputs from `history://current/archive` on the current branch since the last `/clear`. Enable `compaction.snapcompactReminder` to remind the model after each SnapCompact ([#23419](https://github.com/can1357/oh-my-pi/pull/23419) by [@will-bogusz](https://github.com/will-bogusz)).

### Changed

- Clipboard paste can read Finder selections directly on macOS and no longer requires clipboard utilities on X11 or on Wayland with data-control support.
- Reading or mentioning audio files is more efficient, and recordings rejected for length or size are no longer saved in the session ([#24630](https://github.com/can1357/oh-my-pi/pull/24630) by [@eggpeat](https://github.com/eggpeat)).
- The `/rewind` filter keeps the selection near your starting point as you type. `/copy` and `/annotate session` now use the same navigation as `/rewind`: `←` and `→` jump between user turns, `f` filters by words, and `Tab` browses blocks within a turn. `/copy` also hides context messages, so pressing `Enter` after resuming copies the last reply.
- On Linux and macOS, each project or `app` browser profile limits cached pages and compiled scripts to about 100 MB each without clearing logins or site data. Windows retains Chromium’s default limits ([#24581](https://github.com/can1357/oh-my-pi/pull/24581) by [@will-bogusz](https://github.com/will-bogusz)).

### Fixed

- Switching back to a recently used model compacts context before your next message when enough has accumulated. Resuming a long session shortly after a recap or composer prediction no longer compacts a prompt the provider still has cached ([#24502](https://github.com/can1357/oh-my-pi/pull/24502) by [@will-bogusz](https://github.com/will-bogusz)).
- Tern updates background job cards in place instead of posting a new card for every progress update.
- `/review pr://<N>` reviews the pull request in the checkout’s repository, and `/review` accepts `pr://` references on GitHub Enterprise hosts ([#24054](https://github.com/can1357/oh-my-pi/pull/24054) by [@pwagland](https://github.com/pwagland)).
- Spotlight keeps tool-call secrets out of the search-ranking model even when secret masking is disabled, and preserves section headers when shortening non-test `bash` output ([#23878](https://github.com/can1357/oh-my-pi/pull/23878), [#24432](https://github.com/can1357/oh-my-pi/pull/24432) by [@will-bogusz](https://github.com/will-bogusz)).
- An extension that suspends itself during `tool_call` no longer causes the next extension’s veto to be skipped. Extension asides can also start a turn in an idle session again after you interrupt the agent with `Enter` to send a queued message ([#23878](https://github.com/can1357/oh-my-pi/pull/23878), [#24597](https://github.com/can1357/oh-my-pi/issues/24597)).
- Automatic compaction no longer repeats requests at every step when it can’t reach the configured limit. It reports the failure and tries again at the end of the turn while `shake` continues trimming. It also moves on when `smolscan` would free too little context and retries temporary Spotlight or `@smol` failures once.
- Fixed intermittent timeouts when reading multiple PDF pages with Chromium as the fallback renderer.
- Chromium downloads and `mailto:` links no longer delay the next browser call while the current page is loading. Click and `tab.check()` timeouts for hidden checkboxes and radio buttons now suggest a label selector when one uniquely identifies the label ([#24662](https://github.com/can1357/oh-my-pi/pull/24662) by [@will-bogusz](https://github.com/will-bogusz), [#21724](https://github.com/can1357/oh-my-pi/pull/21724) by [@will-bogusz](https://github.com/will-bogusz)).
- On macOS and Windows, omp preserves `PYTHONPATH`, `NODE_OPTIONS`, and `BUN_OPTIONS` set before startup or exported in a `bash` call. With the shell minimizer enabled, changes to omp-provided variables such as `CI` and `PAGER` now apply to the rest of the command ([#24844](https://github.com/can1357/oh-my-pi/pull/24844) by [@alphastorm](https://github.com/alphastorm), [#24846](https://github.com/can1357/oh-my-pi/pull/24846) by [@alphastorm](https://github.com/alphastorm)).
- The Codex cache indicator, its tooltip, and `/session` show actual cache usage for the last reply instead of predicting the next request’s cache hit ([#23211](https://github.com/can1357/oh-my-pi/pull/23211) by [@will-bogusz](https://github.com/will-bogusz)).
- Text-only retry models are no longer skipped when they can fit the text of a compacted session archive but not its images ([#24363](https://github.com/can1357/oh-my-pi/pull/24363) by [@will-bogusz](https://github.com/will-bogusz)).
- Session ownership is reported as unknown rather than available when the daemon stalls while registering an offline claim ([#24659](https://github.com/can1357/oh-my-pi/pull/24659) by [@eggpeat](https://github.com/eggpeat)).
- Rejected edits that overlap an earlier operation in the same call now show a single explanation ([#24534](https://github.com/can1357/oh-my-pi/pull/24534) by [@eggpeat](https://github.com/eggpeat)).
- `read` returns the requested bioRxiv or medRxiv preprint revision with version-specific article and PDF links. If the revision doesn’t exist, it returns the latest version and explains why ([#24528](https://github.com/can1357/oh-my-pi/pull/24528) by [@gudkovWay](https://github.com/gudkovWay)).
- In eval, Python tasks that outlive their cells can still write files with `write()`. If they attempt a tool call, the error now explains why it failed ([#24845](https://github.com/can1357/oh-my-pi/pull/24845) by [@alphastorm](https://github.com/alphastorm)).
- Starting `/live` mid-chat no longer fails when truncating an earlier message would split an emoji or icon ([#24515](https://github.com/can1357/oh-my-pi/pull/24515) by [@camjac251](https://github.com/camjac251)).
- `tab.waitForText` matches case-insensitively on non-native Tern tabs unless `exact` is set ([#24482](https://github.com/can1357/oh-my-pi/pull/24482) by [@eggpeat](https://github.com/eggpeat)).
- `help://read` and its topics work in `omp read` and through `read`, `grep`, and `bash` when a `read` override delegates without providing its own documentation ([#24436](https://github.com/can1357/oh-my-pi/pull/24436) by [@DragonFSKY](https://github.com/DragonFSKY)).
- Hindsight warns when a loaded mental model failed its last refresh, explains how to refresh it, and flags it in `/memory mm list` ([#24407](https://github.com/can1357/oh-my-pi/pull/24407) by [@rgeraskin](https://github.com/rgeraskin)).
- Fixed a Linux startup hang when an `ldd` wrapper took over terminal input during the update check ([#24605](https://github.com/can1357/oh-my-pi/issues/24605)).
- Manual subagent effort changes can exceed `task.capEffortAtParent` and `task.maxEffort` and persist when a subagent is revived. Automatic and agent-initiated changes still respect those caps using the child model’s effort aliases. Model selectors, `/effort`, and model mentions now apply and display the actual tier each alias represents.

## [19.8.15] - 2026-12-27

### Added

- Use `--untrusted-project` to ignore project-provided configuration, prompts, and code and disable LSP. Start omp outside the untrusted project and point `--cwd` at it.
- When `web_search` shortens a source excerpt, it now provides a `local://` path to read the full excerpt returned by the search provider without fetching the page ([#23426](https://github.com/can1357/oh-my-pi/pull/23426) by [@will-bogusz](https://github.com/will-bogusz)).
- omp reminds you once a day during the final three days before your Claude login expires and points you to `/login` to renew it.
- Send video directly to compatible models through `read`, paste, or `@` mentions, and send audio to Gemini through `read`. The `read` tool accepts local files and URLs, including clips selected with `path:start-end`. Pasted or mentioned MKV, AVI, WMV, and M4V videos are converted to MP4. Requests omit the oldest media if needed to fit provider limits, and omp shows how to install `ffprobe` when it is missing ([#22568](https://github.com/can1357/oh-my-pi/pull/22568) by [@qt715](https://github.com/qt715), [#22571](https://github.com/can1357/oh-my-pi/pull/22571) by [@qt715](https://github.com/qt715), [#22570](https://github.com/can1357/oh-my-pi/pull/22570) by [@qt715](https://github.com/qt715)).
- Use `read recording:transcript` to get a timestamped transcript of an audio or video file, or add a time range to transcribe just a clip. Transcription uses an audio-capable active model or one configured for the vision or default role ([#16611](https://github.com/can1357/oh-my-pi/pull/16611) by [@will-bogusz](https://github.com/will-bogusz)).

### Changed

- Custom models can declare `video` input in `models.yml`, and an explicit `input` list now takes precedence over the catalog’s supported input types ([#22540](https://github.com/can1357/oh-my-pi/pull/22540) by [@qt715](https://github.com/qt715)).
- `tab.screenshot()` captures JPEG and WebP in a single pass when change detection is off ([#24648](https://github.com/can1357/oh-my-pi/pull/24648) by [@wolfiesch](https://github.com/wolfiesch)).
- `/btw` and mid-turn asides can search files, code, and the web and use read-only LSP queries; lookups that aren’t read-only, such as `ssh://` paths, are refused. In Tern, asides can also list and read blocks and open new blocks, tabs, sessions, or files on request. Disable `btw.ternActions` to prevent those opening actions.
- Mid-turn asides stay in their own cards where you sent them, and starting a new aside collapses the previous one in place.
- `/reload` and `/reload keep` refresh extensions, extension shortcuts, and standalone custom tools without restarting the session. Load failures are reported and the last working version stays active. Reloading during a reply waits for the agent to yield; extensions receive `session_shutdown` with `reason: "reload"` before replacement ([#15774](https://github.com/can1357/oh-my-pi/pull/15774) by [@mvid](https://github.com/mvid)).
- `/extended-context` now affects only the current session. Set the saved default under Extended Context in `/settings`. Changing or resetting a setting in `/settings` now takes effect even if a command or launch flag previously overrode it for the session.
- Compatible Claude models pick up tool changes from reloads, settings, and MCP servers immediately without invalidating the prompt cache, including with `/reload keep`. GPT-5.4 and later support the same behavior for newly added tools on the OpenAI API, Stencil Cloud, and OpenCode Go.
- Claude requests can now include up to 90 images on NanoGPT and 20 on Snowflake, up from five on each, subject to provider request-size limits ([#24243](https://github.com/can1357/oh-my-pi/pull/24243) by [@Xytronix](https://github.com/Xytronix)).
- Usage-aware fallback automatically returns to the original model when its usage recovers. While the fallback is active, the `/switch` picker and bare `/switch` or `/model` show which model it will return to ([#23395](https://github.com/can1357/oh-my-pi/pull/23395) by [@will-bogusz](https://github.com/will-bogusz)).
- When an update changes the default for a setting you’ve customized, omp asks once whether to keep your value or try the new default, and explains the difference. This first applies to `steeringTarget`, whose default changes from `steer` to `aside`.

### Fixed

- The editor stays responsive while large sessions are saved after compaction, without losing history ([#24664](https://github.com/can1357/oh-my-pi/issues/24664)).
- Chromium screenshots capture the selected element even if scrolling changes whether it matches the selector. A page that cannot render no longer breaks later screenshots; errors explain the cause, and fallback captures warn when they may be stale or show only the viewport ([#24648](https://github.com/can1357/oh-my-pi/pull/24648) by [@wolfiesch](https://github.com/wolfiesch), [#24492](https://github.com/can1357/oh-my-pi/pull/24492) by [@will-bogusz](https://github.com/will-bogusz)).
- Switching sessions or working directories discards pending tool approvals instead of carrying them into the new context ([#23884](https://github.com/can1357/oh-my-pi/pull/23884) by [@geibos](https://github.com/geibos)).
- Long-running `bash` loops no longer make typing progressively slower. Their cards show the latest 10 tool calls and count earlier ones.
- `/btw` and aside follow-ups retain their conversation history after a failed or stopped reply or a restart. Messages forwarded by an aside also preserve `ultrathink` and `chillax` ([#24073](https://github.com/can1357/oh-my-pi/issues/24073)).
- omp no longer starts duplicate background daemons when a startup hangs, and identifies the hung process. Open sessions reconnect after daemon restarts or upgrades and continue saving after a slow daemon response ([#24061](https://github.com/can1357/oh-my-pi/issues/24061), [#24173](https://github.com/can1357/oh-my-pi/pull/24173) by [@wolfiesch](https://github.com/wolfiesch)).
- `/compact spotlight` retries access after a refusal instead of continuing to fail after permission is granted ([#24537](https://github.com/can1357/oh-my-pi/issues/24537)).
- Reloading a symlinked extension picks up its new target. `/reload tree` and `/reload` from a subagent view refresh running subagents with the parent’s current rules, skills, and context files.
- Suggested retries for unmatched multiline edits correct each line without duplicating code. Cursor’s StrReplace no longer writes Spotlight continuation markers into files, and `apply_patch` preserves unchanged context exactly as written ([#24199](https://github.com/can1357/oh-my-pi/pull/24199) by [@eggpeat](https://github.com/eggpeat), [#24232](https://github.com/can1357/oh-my-pi/pull/24232) by [@eggpeat](https://github.com/eggpeat), [#24585](https://github.com/can1357/oh-my-pi/pull/24585) by [@alphastorm](https://github.com/alphastorm)).
- Image publishing backends configured through `images.urls.backends` no longer overwrite earlier images with the same filename ([#24326](https://github.com/can1357/oh-my-pi/issues/24326)).
- Tern’s `/btw` history supports keyboard scrolling, opens or sends follow-ups at the end, and starts at the top when you select a different question. `/btw` and aside answers render images, embedded pages, and SVGs instead of showing their markup ([#24211](https://github.com/can1357/oh-my-pi/issues/24211)).
- Eval’s `sh()` warns when shell output stops early, and eval’s `read()` makes truncated web responses and continuation instructions clear without appending them to requested line ranges ([#24397](https://github.com/can1357/oh-my-pi/pull/24397) by [@will-bogusz](https://github.com/will-bogusz), [#24385](https://github.com/can1357/oh-my-pi/pull/24385) by [@will-bogusz](https://github.com/will-bogusz)).
- `task` reports failure when the background-job limit prevents every agent from starting, and `bash` services report failure when they exit with an error before becoming ready ([#24383](https://github.com/can1357/oh-my-pi/pull/24383) by [@will-bogusz](https://github.com/will-bogusz), [#24384](https://github.com/can1357/oh-my-pi/pull/24384) by [@will-bogusz](https://github.com/will-bogusz)).
- Spotlight preserves TypeScript errors and Bun test totals when shortening long logs ([#24425](https://github.com/can1357/oh-my-pi/pull/24425) by [@will-bogusz](https://github.com/will-bogusz)).
- `wait` no longer claims that a subagent or `judge_batch` job with visible progress has produced no output. It includes images from completed jobs, including eval cells that moved to the background ([#24430](https://github.com/can1357/oh-my-pi/pull/24430) by [@will-bogusz](https://github.com/will-bogusz), [#24586](https://github.com/can1357/oh-my-pi/pull/24586) by [@alphastorm](https://github.com/alphastorm)).
- `edit` rejects changes to lines the agent never saw because a `read`, `grep`, or `ast_grep` result was shortened ([#24401](https://github.com/can1357/oh-my-pi/pull/24401) by [@will-bogusz](https://github.com/will-bogusz)).
- Image omission notices stay stable across requests. Images omitted to meet provider limits stay omitted after a resume, fork, session switch, or rewind, and `/btw`, advisors, and auto-learn no longer change which images the main conversation sends. Oversized tool-result images no longer cause the accompanying text to be dropped ([#23687](https://github.com/can1357/oh-my-pi/pull/23687) by [@koeria](https://github.com/koeria), [#24267](https://github.com/can1357/oh-my-pi/pull/24267) by [@Xytronix](https://github.com/Xytronix), [#24243](https://github.com/can1357/oh-my-pi/pull/24243) by [@Xytronix](https://github.com/Xytronix)).
- When saved credentials can’t be decrypted, such as when the macOS keychain is locked, omp explains the credential problem and how to unlock the keychain instead of reporting a missing API key ([#24328](https://github.com/can1357/oh-my-pi/issues/24328)).
- Reading a web page returns its content rather than substituting a linked PDF. Web matches from `grep` and `ast_grep` show the original URL and no longer disappear when different jq filters query the same JSON URL ([#24587](https://github.com/can1357/oh-my-pi/pull/24587) by [@alphastorm](https://github.com/alphastorm), [#24404](https://github.com/can1357/oh-my-pi/pull/24404) by [@will-bogusz](https://github.com/will-bogusz)).
- Rust definitions and references work in checkouts that pin their own toolchain even if the session started elsewhere. Empty lookups explain when rust-analyzer hasn’t loaded a crate containing the file. LSP failures are reported as errors, and shell invocations exit with status 1 and write the error to stderr ([#24588](https://github.com/can1357/oh-my-pi/pull/24588) by [@alphastorm](https://github.com/alphastorm), [#24589](https://github.com/can1357/oh-my-pi/pull/24589) by [@alphastorm](https://github.com/alphastorm), [#24393](https://github.com/can1357/oh-my-pi/pull/24393) by [@will-bogusz](https://github.com/will-bogusz)).
- GitHub resource reads, including `issue://` and `pr://`, retry once when the connection drops ([#24590](https://github.com/can1357/oh-my-pi/pull/24590) by [@alphastorm](https://github.com/alphastorm)).
- Overlapping `bash` calls no longer misreport live background jobs as killed. `wait` and `kill` recognize those jobs, and `jobs` shows their exit status once they finish ([#24596](https://github.com/can1357/oh-my-pi/pull/24596) by [@alphastorm](https://github.com/alphastorm)).
- `todo append` rejects a non-empty `list` with guidance on the accepted format instead of silently dropping tasks ([#24286](https://github.com/can1357/oh-my-pi/issues/24286)).
- Local `read` requests accept audio clips starting at zero and clip or video-frame timestamps ending in `:00` ([#24613](https://github.com/can1357/oh-my-pi/pull/24613) by [@will-bogusz](https://github.com/will-bogusz)).
- Background job results and `wait` progress no longer include intermediate pipeline output. You can still inspect it explicitly through `proc://<id>/streams` ([#24279](https://github.com/can1357/oh-my-pi/issues/24279)).
- `wait` immediately explains when a parent agent and its subagents are waiting on one another, and an idle `wait` returns within 10 minutes ([#24146](https://github.com/can1357/oh-my-pi/issues/24146), [#24224](https://github.com/can1357/oh-my-pi/pull/24224) by [@ArcueidMP](https://github.com/ArcueidMP)).
- The setup wizard again previews each composer layout with its status line, including the default Status Band ([#23640](https://github.com/can1357/oh-my-pi/issues/23640), [#24171](https://github.com/can1357/oh-my-pi/pull/24171) by [@ArcueidMP](https://github.com/ArcueidMP)).
- Fixed `bash` pipelines that could skip or reorder input when a child process inherited the pipeline but left some input unread ([#23555](https://github.com/can1357/oh-my-pi/issues/23555), [#24225](https://github.com/can1357/oh-my-pi/pull/24225) by [@ArcueidMP](https://github.com/ArcueidMP)).
- Stop now stops the subagent you’re viewing without losing your draft, and returns queued messages to the editor. Agents running outside the session offer Kill but no longer show the misleading Stop turn action ([#24369](https://github.com/can1357/oh-my-pi/pull/24369) by [@Xytronix](https://github.com/Xytronix)).
- Multi-file `magic` edits work with the Antigravity CLI provider and no longer leave the editing session open ([#24285](https://github.com/can1357/oh-my-pi/pull/24285) by [@eggpeat](https://github.com/eggpeat)).
- Scripts on `PATH` are found by `omp bash` and `omp sh` on Windows and by `bash`, `sh`, and `zsh -o pathscript` in the bash tool ([#24331](https://github.com/can1357/oh-my-pi/issues/24331), [#24514](https://github.com/can1357/oh-my-pi/issues/24514)).
- On Chromium and cmux, `tab.waitForText()` accepts regular expressions, matches strings case-insensitively, and finds non-exact text matches inside open shadow roots ([#24405](https://github.com/can1357/oh-my-pi/pull/24405) by [@will-bogusz](https://github.com/will-bogusz), [#24625](https://github.com/can1357/oh-my-pi/pull/24625) by [@will-bogusz](https://github.com/will-bogusz)).
- Budgeted `history://` and `session://` views skip individual messages that are too large rather than returning an empty history ([#24421](https://github.com/can1357/oh-my-pi/pull/24421) by [@will-bogusz](https://github.com/will-bogusz)).
- Temporary browser profiles are cleaned up when the terminal closes during browser sign-in or an SDK process exits with a headless tab open ([#24506](https://github.com/can1357/oh-my-pi/pull/24506) by [@will-bogusz](https://github.com/will-bogusz)).
- Accessibility references from `tab.ariaSnapshot()` stay attached to their original elements as the page changes, and models that start with `tab.snapshot()` get an accessibility snapshot on the first call ([#24453](https://github.com/can1357/oh-my-pi/pull/24453) by [@will-bogusz](https://github.com/will-bogusz), [#24450](https://github.com/can1357/oh-my-pi/pull/24450) by [@will-bogusz](https://github.com/will-bogusz)).
- `tab.text()`, `tab.html()`, and `tab.extract()` wait for the page body on Chromium, WebKit, and Tern, including inside Chromium frames. WebKit and Tern keep readable pages open when a resource stalls and no longer mistake a previous page for the new one during navigation or reopening ([#24451](https://github.com/can1357/oh-my-pi/pull/24451) by [@will-bogusz](https://github.com/will-bogusz), [#24449](https://github.com/can1357/oh-my-pi/pull/24449) by [@will-bogusz](https://github.com/will-bogusz), [#24493](https://github.com/can1357/oh-my-pi/pull/24493) by [@will-bogusz](https://github.com/will-bogusz)).
- Completed Chromium browser calls return their results even when the page is busy. `tab.expect()` checks the page after the preceding click or `tab.act()`, rather than the earlier state ([#24516](https://github.com/can1357/oh-my-pi/pull/24516) by [@will-bogusz](https://github.com/will-bogusz), [#24517](https://github.com/can1357/oh-my-pi/pull/24517) by [@will-bogusz](https://github.com/will-bogusz)).
- Sessions with many subagents stay responsive when launching agents, opening Agent Hub, or reading `agent://` and `history://` after subagents finish ([#21921](https://github.com/can1357/oh-my-pi/pull/21921) by [@will-bogusz](https://github.com/will-bogusz)).
- Killing a background job or subagent reports its final status and last output once, without leaving a stale running entry or sending a second completion notice. SnapCompact preserves background job results and matching job and service output in archived history ([#24422](https://github.com/can1357/oh-my-pi/pull/24422) by [@will-bogusz](https://github.com/will-bogusz), [#23394](https://github.com/can1357/oh-my-pi/pull/23394) by [@will-bogusz](https://github.com/will-bogusz)).
- Eval’s `commit.draft()` no longer silently targets the session repository after a cell changes into a different repository. It identifies both repositories and asks for an absolute `repo` path ([#24463](https://github.com/can1357/oh-my-pi/pull/24463) by [@will-bogusz](https://github.com/will-bogusz)).
- `tab.frame()` accepts partial frame URLs on Chromium, WebKit, and Tern, using the same matching rules as `waitForUrl`, and lists the candidates when a match is ambiguous ([#21661](https://github.com/can1357/oh-my-pi/pull/21661) by [@will-bogusz](https://github.com/will-bogusz)).
- Chromium `text/` selectors match visible button labels with CSS capitalization or nonbreaking spaces. Browser `fill` and `type` recognize when a field reformats the entered value instead of reporting a failure ([#24497](https://github.com/can1357/oh-my-pi/pull/24497) by [@will-bogusz](https://github.com/will-bogusz), [#24495](https://github.com/can1357/oh-my-pi/pull/24495) by [@will-bogusz](https://github.com/will-bogusz)).
- Entering `/vibe` with an open checkpoint no longer causes repeated replies about being unable to run `rewind` ([#23720](https://github.com/can1357/oh-my-pi/issues/23720), [#24077](https://github.com/can1357/oh-my-pi/pull/24077) by [@wolfiesch](https://github.com/wolfiesch)).
- Sessions can be resumed and prompted again even if saved assistant messages lack model information, as in some imported sessions ([#24448](https://github.com/can1357/oh-my-pi/issues/24448)).
- Lines containing only tool commands no longer trigger a critical bash approval prompt just because a quoted argument contains shell metacharacters ([#24201](https://github.com/can1357/oh-my-pi/issues/24201)).
- Answers to `ask` forms survive `/shake`, automatic shake, and Spotlight compaction, so the agent doesn’t ask the same questions again ([#24075](https://github.com/can1357/oh-my-pi/issues/24075)).

## [19.8.14] - 2026-12-24

### Added

- Nix users can install prebuilt stable releases on Linux and macOS with `nix profile add github:can1357/oh-my-pi/nix-release` ([#23399](https://github.com/can1357/oh-my-pi/pull/23399) by [@CherkaSSH](https://github.com/CherkaSSH)).

## [19.8.13] - 2026-12-24

### Breaking Changes

- Import `splitPathAndSel`, `splitInternalUrlSel`, `InternalUrlSelectorSpec`, `LINE_RANGE_CHUNK_SOURCE`, and `splitUrlScheme` from `@oh-my-pi/pi-utils` ([#23843](https://github.com/can1357/oh-my-pi/pull/23843) by [@eggpeat](https://github.com/eggpeat)).
- Eval tool results now use `isError` instead of `hasError`. Update checks in your cells and tools; in Python, `result.isError` is `False` on success ([#24099](https://github.com/can1357/oh-my-pi/pull/24099) by [@alphastorm](https://github.com/alphastorm)).

### Added

- Configure Spotlight separately for file search and subagents. Set `spotlight.experiment.find` to `false` to keep judge-based file ranking in `find` while Spotlight shapes tool output, or use `task.agentSpotlightOverrides` to enable or disable Spotlight by exact subagent name ([#24102](https://github.com/can1357/oh-my-pi/pull/24102) by [@alphastorm](https://github.com/alphastorm), [#23691](https://github.com/can1357/oh-my-pi/issues/23691), [#24103](https://github.com/can1357/oh-my-pi/pull/24103) by [@alphastorm](https://github.com/alphastorm)).
- When an update changes the default for a setting you explicitly configured, omp prompts once to keep your value or try the new default, and explains the change.
- Use `/dose` with Muse Glimmer 1.5 on Stencil Cloud to apply, scale, or mix presets or adjust individual neurons. Use `/dose off` to disable the adjustments.

### Changed

- Click the first line of a mid-turn aside to fold it and see whether the request reached the agent. In Tern, asides and `/btw` notes have an always-visible fold chevron.
- With `steeringTarget: aside`, press Enter twice quickly to send a message directly to the running agent instead of opening an aside.
- When server compaction is unavailable, automatic compaction now prefers a background handoff that reuses the prompt cache and falls back to the next method if the handoff fails. To restore the old priority, put `snapcompact` before `handoff` in `compaction.methodOrder`.

### Fixed

- Compaction and stale-read cleanup now distinguish literal filenames such as `notes:-60` from line selections on `notes` ([#23843](https://github.com/can1357/oh-my-pi/pull/23843) by [@eggpeat](https://github.com/eggpeat)).
- List prices covered by a plan now display with a correctly positioned strikethrough in the model picker, `/models`, and model mentions.
- `commit.draft()` uses less memory when a large file has been edited and committed repeatedly, and now includes changes made by LSP renames and code actions ([#24011](https://github.com/can1357/oh-my-pi/pull/24011) by [@rmagur1203](https://github.com/rmagur1203), [#23670](https://github.com/can1357/oh-my-pi/issues/23670)).
- Handoffs and compaction summaries now include files named only inside an `edit` patch, including both paths when a file is moved ([#23429](https://github.com/can1357/oh-my-pi/pull/23429) by [@will-bogusz](https://github.com/will-bogusz)).
- Spotlight now keeps changes under the correct filename when shortening Git diffs ([#23432](https://github.com/can1357/oh-my-pi/pull/23432) by [@will-bogusz](https://github.com/will-bogusz)).
- Secrets display by label in summaries, guest prompts, message cards, tangent reports, and advisor notes. Secret names retain underscores, and display math is no longer mistaken for a secret ([#23975](https://github.com/can1357/oh-my-pi/pull/23975) by [@Xytronix](https://github.com/Xytronix)).
- `/context` and context estimates now reflect the tool definitions sent to the active model ([#23321](https://github.com/can1357/oh-my-pi/pull/23321) by [@wolfiesch](https://github.com/wolfiesch)).
- Terminal clicks now work on buttons in extension-rendered tool cards, including built-in tool overrides and cards shown inside a `bash` run ([#23894](https://github.com/can1357/oh-my-pi/pull/23894) by [@Gitter09](https://github.com/Gitter09)).
- Expanded custom slash-command prompts now appear above their replies ([#23910](https://github.com/can1357/oh-my-pi/issues/23910)).
- Extension Control Center search now ranks results by relevance and selects the best match ([#23963](https://github.com/can1357/oh-my-pi/pull/23963) by [@JamieJ5926](https://github.com/JamieJ5926)).
- In ACP mode, `bash` calls with `pty: true` now run without a terminal and return their output ([#23898](https://github.com/can1357/oh-my-pi/issues/23898)).
- When `python` resolves to a mise shim, the `bash` tool now honors the Python version pinned by the current directory's `mise.toml` ([#23880](https://github.com/can1357/oh-my-pi/issues/23880)).
- Full output from truncated `!` commands and direct RPC `bash` calls is now saved to a session log, linked in the terminal and available through the RPC `artifactId` ([#23205](https://github.com/can1357/oh-my-pi/issues/23205), [#23622](https://github.com/can1357/oh-my-pi/pull/23622) by [@woustachemaxd](https://github.com/woustachemaxd)).
- Fixed intermittent `/live` startup failures when using a custom `live.endpoint` ([#24017](https://github.com/can1357/oh-my-pi/pull/24017) by [@jackjinke](https://github.com/jackjinke)).
- `omp update` now uses Homebrew when an inactive mise shim forwards to a Homebrew installation ([#23964](https://github.com/can1357/oh-my-pi/pull/23964) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Browser relay installation and sync now continue for other browsers when one browser's native host folder is unwritable. Installation also provides manual setup steps ([#23815](https://github.com/can1357/oh-my-pi/issues/23815)).
- Hindsight now warns when extraction fails after the server accepts a retain request ([#23957](https://github.com/can1357/oh-my-pi/pull/23957) by [@rgeraskin](https://github.com/rgeraskin)).
- Helper sessions no longer override the active session's skills and rules for unscoped `skill://` and `rule://` lookups ([#23595](https://github.com/can1357/oh-my-pi/pull/23595) by [@sjawhar](https://github.com/sjawhar)).
- ACP subagents now inherit MCP servers from `session/new.mcpServers` and `mcp.acpServers` and can read their `mcp://` resources ([#23390](https://github.com/can1357/oh-my-pi/issues/23390), [#23522](https://github.com/can1357/oh-my-pi/pull/23522) by [@azharpratama](https://github.com/azharpratama)).
- Rich-text pastes now keep `[image N]` markers aligned with attachment numbers after images are deleted or replaced ([#23952](https://github.com/can1357/oh-my-pi/pull/23952) by [@Xytronix](https://github.com/Xytronix)).
- `browser.open` can now reuse running Chrome instances launched through nested wrapper scripts ([#23907](https://github.com/can1357/oh-my-pi/pull/23907) by [@Maziar123](https://github.com/Maziar123)).
- Headless browser tabs now default to `en-US` formatting even on hosts with a different locale, and `tab.emulate({ locale: null })` restores that default ([#22507](https://github.com/can1357/oh-my-pi/issues/22507)).
- Browser tabs, JavaScript eval workers, and computer workers now close cleanly when asked to stop during startup ([#23501](https://github.com/can1357/oh-my-pi/pull/23501) by [@sjawhar](https://github.com/sjawhar)).
- `bash` no longer warns that a timeout was clamped when no timeout was explicitly requested ([#24003](https://github.com/can1357/oh-my-pi/issues/24003)).
- After restoring an interrupted turn, `proc://` now reports an unknown outcome for unfinished background Bash jobs, including those started from eval. Overlapping Bash calls now warn when later calls cannot access their background jobs ([#23566](https://github.com/can1357/oh-my-pi/issues/23566), [#24101](https://github.com/can1357/oh-my-pi/pull/24101) by [@alphastorm](https://github.com/alphastorm)).
- Concurrent writes to `local://` now work when the session's temporary directory is accessed through a symlink ([#23450](https://github.com/can1357/oh-my-pi/pull/23450) by [@asuffield](https://github.com/asuffield)).
- `lsp reload <file>` now detects moved or removed language-server executables ([#23811](https://github.com/can1357/oh-my-pi/issues/23811)).
- `/vibe` worker cards and job progress now show the worker's stage and estimated completion, including estimates for `vibe_send` follow-ups ([#23750](https://github.com/can1357/oh-my-pi/issues/23750)).
- Ratchet requests a rerun when a candidate is missing target or guardrail metrics from the matching reference row, and reverts the candidate if regrading recovers none of them ([#23733](https://github.com/can1357/oh-my-pi/pull/23733) by [@mattmireles](https://github.com/mattmireles)).
- Extension and hook `tool_result` handlers now have typed access to `write` result details such as `resolvedPath` ([#23648](https://github.com/can1357/oh-my-pi/pull/23648) by [@Mouriya-Emma](https://github.com/Mouriya-Emma)).
- Reading a version-specific PyPI URL now shows the requested release instead of the latest one ([#23575](https://github.com/can1357/oh-my-pi/issues/23575), [#23644](https://github.com/can1357/oh-my-pi/pull/23644) by [@holny](https://github.com/holny)).
- GitHub code search now labels file object IDs as blob SHAs, not commit SHAs ([#23571](https://github.com/can1357/oh-my-pi/issues/23571), [#23643](https://github.com/can1357/oh-my-pi/pull/23643) by [@holny](https://github.com/holny)).
- The all-projects resume picker now honors `--session-dir` both at launch and within a session ([#23598](https://github.com/can1357/oh-my-pi/pull/23598) by [@BeachFrontMT](https://github.com/BeachFrontMT)).
- With `steeringTarget: aside`, messages entered while an approval or question is pending now go to the agent and close the prompt. Completed aside cards no longer keep subsequent output out of terminal scrollback ([#24021](https://github.com/can1357/oh-my-pi/pull/24021) by [@Xytronix](https://github.com/Xytronix), [#23338](https://github.com/can1357/oh-my-pi/issues/23338), [#23371](https://github.com/can1357/oh-my-pi/pull/23371) by [@azharpratama](https://github.com/azharpratama)).
- Long group names in chat charts now wrap across two lines instead of truncating on the first line ([#23684](https://github.com/can1357/oh-my-pi/pull/23684) by [@koeria](https://github.com/koeria)).
- GLSL files now have syntax highlighting in Read and Write cards and are identified as GLSL by configured language servers ([#23853](https://github.com/can1357/oh-my-pi/issues/23853)).
- `/mcp list`, `/mcp test`, `/mcp reauth`, and server-name completion now consistently honor explicit MCP enablement and disablement ([#23373](https://github.com/can1357/oh-my-pi/issues/23373), [#23467](https://github.com/can1357/oh-my-pi/pull/23467) by [@azharpratama](https://github.com/azharpratama)).
- Codex forks now reuse the parent session's prompt cache for turns and compaction while keeping separate response histories ([#23836](https://github.com/can1357/oh-my-pi/pull/23836) by [@shoucandanghehe](https://github.com/shoucandanghehe)).
- `read` now explains when a range in a comma-separated selection reaches the line limit and how to continue ([#24088](https://github.com/can1357/oh-my-pi/pull/24088) by [@alphastorm](https://github.com/alphastorm)).
- When an `lsp` action cannot find a symbol on the specified line, it now suggests nearby lines containing that symbol. Requests canceled because files are changing are retried more reliably ([#24089](https://github.com/can1357/oh-my-pi/pull/24089) by [@alphastorm](https://github.com/alphastorm), [#24090](https://github.com/can1357/oh-my-pi/pull/24090) by [@alphastorm](https://github.com/alphastorm)).
- `apply_patch` now preserves patch lines that resemble diff headers and shows the differing lines when a patch cannot be matched ([#24091](https://github.com/can1357/oh-my-pi/pull/24091) by [@alphastorm](https://github.com/alphastorm), [#24092](https://github.com/can1357/oh-my-pi/pull/24092) by [@alphastorm](https://github.com/alphastorm)).
- Valid Dockerfiles no longer trigger false syntax warnings for valueless `RUN --mount` options or certain heredocs ([#24093](https://github.com/can1357/oh-my-pi/pull/24093) by [@alphastorm](https://github.com/alphastorm)).
- `grep` now tells you when an invalid regex was searched as literal text ([#24096](https://github.com/can1357/oh-my-pi/pull/24096) by [@alphastorm](https://github.com/alphastorm)).
- Printing a commit draft in eval now shows only its summary. `d.commit(subject, amend=True)` can reword HEAD with nothing selected; pass `allow_empty=True` if changes are awaiting review ([#24097](https://github.com/can1357/oh-my-pi/pull/24097) by [@alphastorm](https://github.com/alphastorm), [#24098](https://github.com/can1357/oh-my-pi/pull/24098) by [@alphastorm](https://github.com/alphastorm)).

## [19.8.12] - 2026-12-23

### Breaking Changes

- Tool calls and edits a model writes as plain text no longer run by default, since a file, web page or image can get a model to write one. The first time a model does it, omp shows what it tried to do and asks whether to dangerously enable them for that model for good (`tools.textToolCallModels`); `/text-tools` changes that later. A model that has made a regular tool call is refused without asking, and hosts known to support regular tool calls (OpenAI, Anthropic, Google, DeepSeek, Moonshot, Kimi Code and xAI on their own APIs) never run or offer them and ignore in-band `tools.format` values. With intent tracing on, a text call missing the intent its tool asks for is refused even when enabled. Models without native tool support have no tools until you allow it. Set `tools.textToolCalls: true` to allow them for every model on other hosts, or `false` to refuse them silently. Project settings cannot turn them on.
- All files of one `@@` or magic edit call must now be in the same repository, so text copied into an edit cannot redirect it to your home directory, another project or a git hook. Edits elsewhere take a call of their own.

### Added

- `omp auth-broker` and `omp auth-gateway` accept `-e` and `--no-extensions`, as `omp usage` does ([#23405](https://github.com/can1357/oh-my-pi/pull/23405) by [@Xytronix](https://github.com/Xytronix)).

### Changed

- Changed the default `steeringTarget` setting to `aside`, so messages sent while the agent works are answered right away in a side conversation and only actionable requests steer the active run.
- Long responses with many encrypted reasoning blocks use less CPU when secret redaction is active ([#23813](https://github.com/can1357/oh-my-pi/pull/23813) by [@DragonFSKY](https://github.com/DragonFSKY)).

### Fixed

- Sessions with server-managed context no longer compact or switch models just because the local transcript is large when the server reports enough headroom ([#22321](https://github.com/can1357/oh-my-pi/pull/22321) by [@jidibinlin](https://github.com/jidibinlin)).
- When a provider rejects a history rebuild, omp tries compaction up to twice in a row, then stops without switching models or silently continuing if the request still fails or compaction cannot help ([#22321](https://github.com/can1357/oh-my-pi/pull/22321) by [@jidibinlin](https://github.com/jidibinlin)).
- In Tern, a minimized aside or `/btw` note with long text now ends in an ellipsis instead of running past the edge of the transcript, and code in the request it passed on shows as code instead of with raw backticks.
- Sessions and auto-compactions waiting for a usage limit to reset now continue within seconds when you sign in with another usable account, including from a different omp process ([#24007](https://github.com/can1357/oh-my-pi/issues/24007)).
- Prompts already saved in `history.db` are kept when saving a prompt finds only its write-ahead log (`history.db-wal`) damaged while omp is running ([#24012](https://github.com/can1357/oh-my-pi/pull/24012) by [@Xytronix](https://github.com/Xytronix)).
- `omp plugin doctor` can check whether enabled npm, git, or linked plugin extensions fail to load (such as one importing `@earendil-works/pi-tui`) when opted in via `plugins.doctor.loadExtensions: true` in `config.yml` or `--load-extensions` ([#23995](https://github.com/can1357/oh-my-pi/issues/23995)).
- Fixed `omp update` upgrading Node instead of omp when omp was installed with `npm install -g` under a Node that mise manages ([#23993](https://github.com/can1357/oh-my-pi/issues/23993)).
- `--model provider/id:level` now works for models an extension registers, instead of failing with `Model "…" not found` ([#23987](https://github.com/can1357/oh-my-pi/issues/23987)).
- Gemini models behind an Anthropic-compatible proxy no longer get stuck on HTTP 400 `missing a thought_signature` after their reasoning mentions a hidden secret ([#23977](https://github.com/can1357/oh-my-pi/issues/23977)).
- Fixed sessions getting stuck on repeated HTTP 500s after a shake with proxies that check signed history: shortening a reply now also drops its signed empty thinking ([#23979](https://github.com/can1357/oh-my-pi/issues/23979)).
- Secrets in `/btw` questions and answers now show as their label, as in the main transcript, instead of as math ([#23972](https://github.com/can1357/oh-my-pi/pull/23972) by [@Xytronix](https://github.com/Xytronix)).
- A run whose reasoning-only `length` stops are separated by completed tool calls now keeps recovering instead of giving up ([#23962](https://github.com/can1357/oh-my-pi/pull/23962) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Held system prompt and tool changes now also apply when an extension's `context` hook removes an already-sent message or puts it back, not only when it edits one ([#23936](https://github.com/can1357/oh-my-pi/issues/23936)).
- Messages after several parallel `wait` calls interrupted together now reach terminal scrollback, live and after resuming the session ([#23920](https://github.com/can1357/oh-my-pi/issues/23920)).
- Switching sessions no longer keeps a running subagent's yield payloads and nested results in memory while something still holds the subagent rows the switch dropped ([#23917](https://github.com/can1357/oh-my-pi/pull/23917) by [@sjawhar](https://github.com/sjawhar)).
- In Tern, clicking into a `/git` text field, such as the commit summary, no longer stops typing after one letter ([#23900](https://github.com/can1357/oh-my-pi/pull/23900) by [@f81](https://github.com/f81)).
- In Tern, `/pause` now updates its settlement status to "Paused — ready to suspend" and clears the unsettled turn and job counts once in-flight work finishes ([#23897](https://github.com/can1357/oh-my-pi/pull/23897) by [@jackjinke](https://github.com/jackjinke)).
- In Tern, compaction no longer shows messages of a long chat twice for a moment when rows above them go away ([#23866](https://github.com/can1357/oh-my-pi/pull/23866) by [@Xytronix](https://github.com/Xytronix)).
- The daemon now honors `OMP_DAEMON_IDLE_GRACE_MS` for how long it lingers after its last client disconnects, including `-1` for no idle exit (while `0` keeps the 3 s default), and a grace past the timer limit no longer shuts it down at once ([#23847](https://github.com/can1357/oh-my-pi/pull/23847) by [@eggpeat](https://github.com/eggpeat)).
- Timed-out eval `wait()` calls now cache already-finished handles before raising `TimeoutError`, and `wait()` with `raise_errors=False` / `raiseErrors: false` places unresolvable handles in their result slot while still waiting on running siblings ([#23829](https://github.com/can1357/oh-my-pi/pull/23829) by [@eggpeat](https://github.com/eggpeat)).
- OpenAI-compatible model discovery now keeps the advertised `minimal` reasoning level instead of silently switching to `low` ([#23821](https://github.com/can1357/oh-my-pi/pull/23821) by [@vladon](https://github.com/vladon)).
- `lsp` `code_actions` now waits for fresh diagnostics when cached diagnostics are missing or from an older document version, such as immediately after applying a quick fix ([#23790](https://github.com/can1357/oh-my-pi/pull/23790) by [@eggpeat](https://github.com/eggpeat)).
- On Windows, cancelling or timing out a queued Python eval cell while another cell is running now cancels only the queued cell instead of interrupting the active cell or killing the shared Python kernel ([#23787](https://github.com/can1357/oh-my-pi/pull/23787) by [@eggpeat](https://github.com/eggpeat)).
- One-shot requests such as annotate summaries, session titles, commit messages, image questions, and memory extraction no longer leave an Antigravity CLI process and its conversation files running after finishing ([#23786](https://github.com/can1357/oh-my-pi/pull/23786) by [@eggpeat](https://github.com/eggpeat)).
- Surfaced `@smol` model call failures during smolscan compaction so plain `/compact` falls back to the next configured method and `/compact smolscan` reports the error instead of committing deterministic fallback marks ([#23773](https://github.com/can1357/oh-my-pi/pull/23773) by [@SlimeSB](https://github.com/SlimeSB)).
- `history://<id>` for a running subagent homed on another thread now shows every turn, including those compacted away, instead of only the post-compaction context ([#23772](https://github.com/can1357/oh-my-pi/pull/23772) by [@eggpeat](https://github.com/eggpeat)).
- MCP prompt commands now treat positional paths or URLs containing `=` as positional values and validate required prompt arguments locally before calling the server ([#23742](https://github.com/can1357/oh-my-pi/pull/23742) by [@comicchang](https://github.com/comicchang)).
- `/live` now accepts additional Codex voices such as Haetsal and Hanul even when the ChatGPT voice picker omits them ([#23722](https://github.com/can1357/oh-my-pi/pull/23722) by [@devgony](https://github.com/devgony)).
- Fixed background groups such as `(a & b & wait) &` losing output from the commands they wait for ([#23560](https://github.com/can1357/oh-my-pi/issues/23560), [#23679](https://github.com/can1357/oh-my-pi/pull/23679) by [@shoucandanghehe](https://github.com/shoucandanghehe)).
- Running omp in macOS terminals without Mode 2031 notifications (such as Terminal.app) now follows system dark/light switches automatically ([#23645](https://github.com/can1357/oh-my-pi/pull/23645) by [@yukeyao20-star](https://github.com/yukeyao20-star)).
- On Windows, `read`, `write`, `edit`, `grep`, and other file tools resolve `/tmp/...` to the system temp directory, matching `bash`, and `bash` no longer treats `/\host\share` UNC paths as `/tmp` ([#23611](https://github.com/can1357/oh-my-pi/pull/23611) by [@c-w-z](https://github.com/c-w-z)).
- `edit` patch mode now reports the missing `diff` clearly on rename-only `update` entries before rename validation, and `edit` error displays shorten home paths to `~` ([#23586](https://github.com/can1357/oh-my-pi/pull/23586) by [@phuongvonesto](https://github.com/phuongvonesto)).
- Subagents waiting on background work now hand off running bash jobs (or surface the pending-job notice) immediately when a wake turn yields or hits its soft request budget ([#23499](https://github.com/can1357/oh-my-pi/pull/23499) by [@RiriAgent](https://github.com/RiriAgent)).
- `worktree add` now checks Windows volume block-clone support up front and stays silent on expected unsupported-filesystem fallbacks in `auto` mode and under `--quiet` ([#22373](https://github.com/can1357/oh-my-pi/issues/22373), [#23492](https://github.com/can1357/oh-my-pi/pull/23492) by [@baisiqi6](https://github.com/baisiqi6)).
- Fixed extension web search hooks being skipped for custom-API models when the built-in grounding backend does not support their API ([#23414](https://github.com/can1357/oh-my-pi/pull/23414) by [@Xytronix](https://github.com/Xytronix)).
- `omp auth-broker` and `omp auth-gateway serve` support opt-in extension provider discovery via `auth.broker.extensions` / `auth.gateway.extensions` in `config.yml` (or explicit `-e` files), skip broken ones with a warning, and malformed `oauth.modifyModels` output no longer crashes discovery ([#23405](https://github.com/can1357/oh-my-pi/pull/23405) by [@Xytronix](https://github.com/Xytronix)).
- Pausing a goal no longer triggers hidden todo reminders that restart the agent while it waits on you ([#22752](https://github.com/can1357/oh-my-pi/issues/22752)).
- Fixed marketplace plugins pinned by `sha` installing different code when the plugin's repository has a branch named after that SHA (same flaw as CVE-2026-86063); installs now fail unless the exact pinned commit is checked out, and `sha` must be a full commit SHA. Reported by 2cb2 ([@anagnorisis2peripeteia](https://github.com/anagnorisis2peripeteia)).

## [19.8.11] - 2026-12-23

### Added

- Threshold handoffs between turns can reuse the conversation's warm cache on providers that opt in with `"handoff-session": "live"` ([#23948](https://github.com/can1357/oh-my-pi/issues/23948)).
- Extensions can use new rule directives without failing on omp versions that lack them, through `optionalRules` in `registerProvider` or a `pi.supportsCatalogRule(name)` check ([#23949](https://github.com/can1357/oh-my-pi/issues/23949)).
- `sideTurnCache` can be set per model in `models.yml` and by extensions ([#23950](https://github.com/can1357/oh-my-pi/issues/23950)).

### Changed

- Mid-turn asides now park at their query position in the transcript as soon as they are minimized, when `ask`/approval or main's answer takes over, or once stale during long runs; collapsed asides and `/btw` notes render as a thin single line, `/btw` offers actionable steers by default with a clickable send action and `Alt+I` in Tern, and both rewrite steers into concrete standalone prompts.
- Automatic threshold compaction now skips `handoff` in favor of the next usable method when the handoff would miss the model's prompt cache ([#23947](https://github.com/can1357/oh-my-pi/issues/23947)).
- Automatic forked side turns (`title-fork`, subagent completion probes, speculative/bridge/idle `handoff`, composer and precise predictions, and idle recaps) now respect each model's `side-turn-cache` capability, avoiding cold full-transcript replays on stateful transports such as `antigravity-acp` ([#23932](https://github.com/can1357/oh-my-pi/issues/23932), [#21841](https://github.com/can1357/oh-my-pi/issues/21841)).

### Fixed

- An extension that takes over a provider registered by another extension now keeps its own request, image, web search, and discovery hooks and rules, and a rejected takeover leaves the current one untouched.
- Pressing Escape right after approving a plan or continuing with `.` stops only that turn, instead of sometimes rewinding the session to before your last typed prompt and dropping the work since.

## [19.8.10] - 2026-12-22

### Added

- With Steering Target set to `aside`, `Tab` on an empty prompt minimizes the open aside above it; a shown prediction still takes `Tab` first
- The Fireworks Tier setting now also applies to Fireworks Nexus models that have a Priority lane ([#23851](https://github.com/can1357/oh-my-pi/pull/23851) by [@eggpeat](https://github.com/eggpeat)).
- Added a hidden `--resume-prefix '<json argv array>'` flag so launchers that wrap omp are kept when a terminal restores the session ([#21064](https://github.com/can1357/oh-my-pi/pull/21064) by [@Dangerboi](https://github.com/Dangerboi))
- `omp usage reset` and `/usage reset` list each saved reset's id and title, and for Claude the limits it clears; the `/usage reset` picker shows the selected account's resets too ([#19894](https://github.com/can1357/oh-my-pi/pull/19894) by [@Xytronix](https://github.com/Xytronix)).

### Changed

- Changed the `advisor` role to try its own model preferences before the `slow` chain when no advisor or slow role is configured, so Claude-only logins review with a different model than the default
- In Tern, interactive (`pty`) commands open in a compact terminal floating at the top of the pane instead of a sheet covering the chat.
- In Tern, `/btw` answers now look like mid-turn asides, open and minimized, and their text and code blocks select and copy like the agent's own replies. Right-click the question for the side chat's own actions.
- In Tern, the minimize button on a mid-turn aside now shows only while the pointer is on the aside, like the buttons on a `/btw` answer.

### Fixed

- Bash calls in Zed and other ACP editors now always run in omp's own shell, so built-in utilities, internal URLs and persistent shell state work there. Zed still shows a live terminal for each command, with its colors
- When an editor starts omp on another machine (`ssh host omp acp`), omp now reads and writes its own files instead of same-named files on the editor's machine, and says so
- Starting omp from a source checkout no longer repoints Chrome's browser relay at that checkout
- Zed and other ACP editors now show one line when a background job finishes, instead of the full notice written for the model
- In Tern, mid-turn asides no longer show a "/btw answer ready" message when they finish.
- `/usage` now shows how far a window past its limit is used (for example, `107% used` in red) instead of `0% free` or `100%`.
- Opening a folder that came with its own `.git` (an unpacked archive, a shared drive) no longer runs commands set in that repository's git config ([#23864](https://github.com/can1357/oh-my-pi/issues/23864)).
- Ollama and Ollama Cloud decision models such as Clef now work as the `judge` role without a `models.yml` entry, instead of failing with HTTP 400 and falling back to the next judge ([#23859](https://github.com/can1357/oh-my-pi/issues/23859)).
- `omp usage reset` and `/usage reset` take `<provider>/<credential id>:<credit id>` to spend exactly that saved reset, refuse a bare target when the account holds resets that clear different limits, show per-reset rows in the `/usage reset` picker, name the expiring grant in the expiry banner, and hold wider automatic Claude restores when a narrower grant is banked ([#19894](https://github.com/can1357/oh-my-pi/pull/19894) by [@Xytronix](https://github.com/Xytronix)).
- Fixed an Anthropic `403 oauth_not_allowed_for_organization` on a failover account also blocking the healthy pinned account for seven days ([#23357](https://github.com/can1357/oh-my-pi/issues/23357), [#23521](https://github.com/can1357/oh-my-pi/pull/23521) by [@azharpratama](https://github.com/azharpratama)).
- Fixed sessions leaving out images after model discovery reported image support when `models.yml` sets the model's `contextWindow` ([#23840](https://github.com/can1357/oh-my-pi/pull/23840) by [@pedropaulovc](https://github.com/pedropaulovc))
- Reading a PowerPoint deck now shows speaker notes under the slide they belong to ([#23856](https://github.com/can1357/oh-my-pi/pull/23856) by [@wolfiesch](https://github.com/wolfiesch))
- Keyless Exa web search results include page excerpts and publication dates again instead of only titles and links ([#23461](https://github.com/can1357/oh-my-pi/pull/23461) by [@tuschla](https://github.com/tuschla)).
- Web search queries that contain prose such as `Agent host: tgrep ...` are no longer turned into a `site:` filter that returns nothing; `site: example.com` with a space still filters by domain ([#23462](https://github.com/can1357/oh-my-pi/pull/23462) by [@tuschla](https://github.com/tuschla)).
- Web search queries such as `Retry after: 5 seconds` keep the word after `after:`, `before:`, `since:` or `until:` when it is not a date, instead of silently dropping it ([#23464](https://github.com/can1357/oh-my-pi/pull/23464) by [@tuschla](https://github.com/tuschla)).
- Threshold compaction now stops once spotlight and shake together free enough context, instead of judging each by its own savings and running the next method anyway ([#23549](https://github.com/can1357/oh-my-pi/pull/23549) by [@sharifhh](https://github.com/sharifhh)).
- Edit, Rewind and Fork now list a prompt started with `/skill:<name>`, which was silently missing from the branch picker. ([#23731](https://github.com/can1357/oh-my-pi/pull/23731) by [@mattmireles](https://github.com/mattmireles))
- Fixed local memory consolidation keeping the oldest raw memories and cutting mid-age entries in half when the corpus exceeds its prompt budget; it now keeps the newest whole entries and drops the oldest ([#23681](https://github.com/can1357/oh-my-pi/issues/23681)).
- `omp usage` and `omp usage --json` now fail with an error when the auth broker's usage fetch fails, instead of exiting 0 with every account listed as having no usage data ([#23725](https://github.com/can1357/oh-my-pi/pull/23725) by [@baekjosh](https://github.com/baekjosh)).
- `ast_grep` reports when a URL could not be fetched instead of saying no matches were found ([#23428](https://github.com/can1357/oh-my-pi/pull/23428) by [@will-bogusz](https://github.com/will-bogusz))

## [19.8.9] - 2026-12-22

### Added

- Enable `thinkingTitles` to see what Claude is working on in the thinking block and on the working line.
- Use Grok Voice 3.0 for Stencil Cloud `/live` calls by setting `live.model` to `xai/grok-voice-3.0`. Calls use the local microphone and speakers, not the remote viewer’s. Switch between GPT-Live and Grok Voice during a call by pressing `m` or clicking the model name in Tern. The call reconnects with the conversation so far and remembers your choice for the session.
- Use `generate_image` with just a Stencil login. It falls back to Grok Imagine Image 2.0 when no other image provider is available.
- Minimize mid-turn asides to one line with `Alt+S` (`app.btw.fold`) or Tern’s minimize button. Asides also minimize when you send another aside or the agent finishes its turn, but requests passed to the agent stay visible. In Tern, `Alt+S` minimizes the `/btw` note instead if it’s newer than the latest aside.
- Connect Neuralwatt models with `/login neuralwatt` or `NEURALWATT_API_KEY`. `/usage` and `omp usage` show free energy and its 14-day history, subscription energy, API credits, and this month’s metered cost ([#23831](https://github.com/can1357/oh-my-pi/pull/23831) by [@dany-on-demand](https://github.com/dany-on-demand)).

### Changed

- Claude Opus 5.6 and Sonnet 5.6 now discard turns that fail schema validation and retry them up to three times.

### Fixed

- `after_provider_response` now includes the signing credential ID so extensions can attribute rate-limit headers to the correct stored account ([#23841](https://github.com/can1357/oh-my-pi/issues/23841)).
- With Hide Thinking Blocks enabled, Tern now shows a live `Thinking…` indicator without revealing reasoning text or leaving an entry in chat history ([#23830](https://github.com/can1357/oh-my-pi/issues/23830)).
- Tern now shows a `/btw` question below the mid-turn aside that preceded it.
- GPT-6.3 Astra sessions no longer fail with `audio_too_large` after accumulating more than 64 MiB of decoded audio. Requests omit the oldest recordings as needed and include notes pointing to their sources so they can be retrieved ([#23115](https://github.com/can1357/oh-my-pi/pull/23115) by [@YupiG123](https://github.com/YupiG123), [#23848](https://github.com/can1357/oh-my-pi/pull/23848) by [@camjac251](https://github.com/camjac251)).
- `/usage` and `omp usage` now label overdrawn dollar balances as debt instead of showing a negative amount left.
- Spotlight no longer rewrites `read`, `bash`, or `eval` results consumed by programs through Eval or shell commands, so those programs receive the full output ([#23491](https://github.com/can1357/oh-my-pi/pull/23491) by [@eggpeat](https://github.com/eggpeat)).
- LSP `code_actions` now targets diagnostics on the requested line, so a quick fix no longer edits an earlier line with the same fix title ([#23576](https://github.com/can1357/oh-my-pi/pull/23576) by [@eggpeat](https://github.com/eggpeat)).
- Circular model fallback chains now end the turn with an error instead of switching models indefinitely ([#23537](https://github.com/can1357/oh-my-pi/pull/23537) by [@eggpeat](https://github.com/eggpeat)).
- The idle status-line clock now starts and stops with time-limited `/loop` mode ([#23775](https://github.com/can1357/oh-my-pi/pull/23775) by [@eggpeat](https://github.com/eggpeat)).
- Eval `agent()` handles remain usable across later cells after completed jobs leave the job list, preserving access to results and structured data through `wait()`, `handle.wait()`, `handle.status`, and `handle.cancel()` ([#23788](https://github.com/can1357/oh-my-pi/pull/23788) by [@eggpeat](https://github.com/eggpeat)).
- Completed background shell commands now save their full output to the advertised `local://` file, which remains readable after the job leaves the list ([#23781](https://github.com/can1357/oh-my-pi/pull/23781) by [@eggpeat](https://github.com/eggpeat)).
- Moving a session to another project or starting a new ephemeral session no longer carries the previous project’s memory into the system prompt ([#23779](https://github.com/can1357/oh-my-pi/pull/23779) by [@eggpeat](https://github.com/eggpeat)).
- `write` now reports when automatic formatting changes the saved file so follow-up edits can use the actual on-disk content ([#23776](https://github.com/can1357/oh-my-pi/pull/23776) by [@eggpeat](https://github.com/eggpeat)).
- `tab.observe({ viewportOnly: true })` now stops promptly when its deadline expires or the caller cancels it ([#23777](https://github.com/can1357/oh-my-pi/pull/23777) by [@eggpeat](https://github.com/eggpeat)).
- SQLite `?q=` and `?where=` reads now preserve literal `+` signs so arithmetic and date modifiers run as written ([#23774](https://github.com/can1357/oh-my-pi/pull/23774) by [@eggpeat](https://github.com/eggpeat)).
- Enabling an MCP server now respects disabled project MCP configuration: it neither loads project server definitions nor sends the project’s Exa key ([#23768](https://github.com/can1357/oh-my-pi/pull/23768) by [@eggpeat](https://github.com/eggpeat)).
- Configured Exa MCP servers now stay connected when native Exa is disabled or when `web_search` cannot use Exa because `providers.webKeyless` is off and no Exa key is configured ([#23768](https://github.com/can1357/oh-my-pi/pull/23768) by [@eggpeat](https://github.com/eggpeat)).
- Resuming an idle chat no longer incurs duplicate prompt-cache charges when an MCP server connects during the first request.

## [19.8.8] - 2026-12-21

### Fixed

- Models that cannot turn thinking off no longer offer Off as a thinking level; choosing it applies their lowest effort

## [19.8.7] - 2026-12-21

### Breaking Changes

- Collab guests no longer run their own turns. Scheduled prompts in the host transcript, `/btw`, and continue or retry actions now run on the host, keeping guest credentials away from the host’s model endpoint.
- `set_host_tools` now rejects tool names beginning with `mcp__`, which is reserved for MCP tools. Rename host tools that use this prefix ([#23058](https://github.com/can1357/oh-my-pi/issues/23058)).

### Added

- Custom providers serving SubQ models can enable redacted `rt1` reasoning traces with `encryptedReasoningTrace` in `models.yml` ([#23704](https://github.com/can1357/oh-my-pi/pull/23704) by [@RONNCC](https://github.com/RONNCC)).
- Tern supports model suffixes like `:high:fast` and lets you steer, stop, kill, or switch models for multiple running or queued agents at once.
- Disable `task.capEffortAtParent` to let subagents use their configured reasoning effort even when it exceeds their parent’s. The cap remains on by default ([#23614](https://github.com/can1357/oh-my-pi/pull/23614) by [@turgaybulut](https://github.com/turgaybulut)).
- Set `modelRoleStorage: session` to save `/models` role edits and preset switches with the current session. Resuming restores them without changing your config or new-session defaults ([#23675](https://github.com/can1357/oh-my-pi/pull/23675) by [@brymko](https://github.com/brymko)).
- Tern’s native view can handle extension links registered with `pi.registerLinkScheme`. Views that advertise `links` emit `link_activate` on click, just like the terminal ([#23683](https://github.com/can1357/oh-my-pi/pull/23683) by [@materemias](https://github.com/materemias)).
- Add Markdown files under `~/.omp/agent/model-instructions/` or `.omp/model-instructions/` to insert model-specific instructions into a named system prompt section. Frontmatter globs select which models receive them ([#23546](https://github.com/can1357/oh-my-pi/pull/23546) by [@wolfiesch](https://github.com/wolfiesch)).
- Connect to Sarvam Token Factory models with `/login sarvam` or `SARVAM_API_KEY` ([#22986](https://github.com/can1357/oh-my-pi/pull/22986) by [@vikashmaddi-sarvam](https://github.com/vikashmaddi-sarvam)).
- Desktop and Chrome relay cursors show the acting agent’s colors. Set `tools.agentCursorStyle` to choose a light or dark arrow ([#23503](https://github.com/can1357/oh-my-pi/pull/23503) by [@will-bogusz](https://github.com/will-bogusz)).
- RPC clients can display a live microphone meter using `dictation_levels` events, emitted up to 10 times per second while recording ([#23476](https://github.com/can1357/oh-my-pi/pull/23476) by [@pasquale95](https://github.com/pasquale95)).
- RPC clients receive `todo_updated` events for todo changes made outside the `todo` tool, including by subagents. ACP clients receive the same changes as plan updates ([#23533](https://github.com/can1357/oh-my-pi/pull/23533) by [@pasquale95](https://github.com/pasquale95)).
- RPC clients can run `/loop` in prompt or compact mode with count or duration limits and `--while` or `--until` conditions. Track progress with `get_state.loop` or `loop_updated`, pause with `abort`, or end the loop by switching sessions. Reset mode is not supported ([#23610](https://github.com/can1357/oh-my-pi/pull/23610) by [@pasquale95](https://github.com/pasquale95)).
- RPC clients can use `/goal <objective>` to create a goal and start its first turn, manage it with `set`, `show`, `pause`, `resume`, `drop`, and `budget`, or start an interview with `/guided-goal` ([#23618](https://github.com/can1357/oh-my-pi/pull/23618) by [@pasquale95](https://github.com/pasquale95)).
- Collab guests now see the same model fallback warning as the host when a retry switches models ([#22984](https://github.com/can1357/oh-my-pi/pull/22984) by [@mttzzz](https://github.com/mttzzz)).
- ACP clients now receive tool approval requests as permission cards attached to the relevant tool call ([#21473](https://github.com/can1357/oh-my-pi/pull/21473) by [@Phoenix-](https://github.com/Phoenix-)).

### Changed

- `/switch` and `/models` show each provider’s models as they arrive. Opening either command refreshes lists older than five minutes and retries failed providers in the background.
- Explicit agent addresses take precedence over the chat you’re viewing, and you can address the focused agent directly from the composer.
- Long sessions spend less time saving messages and checking compaction state. Status-line updates are also faster when the `tree` segment is disabled ([#22680](https://github.com/can1357/oh-my-pi/pull/22680) by [@itskaism](https://github.com/itskaism), [#23024](https://github.com/can1357/oh-my-pi/pull/23024) by [@itskaism](https://github.com/itskaism), [#22672](https://github.com/can1357/oh-my-pi/pull/22672) by [@itskaism](https://github.com/itskaism)).
- Concurrent omp sessions share stdio MCP server processes by default, including servers that require a startup handshake.
- Spotlight automatically reactivates within a minute of subscribing if it was disabled because of a missing or unpaid plan (HTTP 402).
- `read` uses your GitLab token or `glab` login for gitlab.com URLs, supporting private projects, READMEs, merge requests, and issues, including in nested groups. It can renew expired `glab` credentials, and slow or failed `glab` lookups no longer hold up reads ([#23281](https://github.com/can1357/oh-my-pi/pull/23281) by [@connect-kai](https://github.com/connect-kai)).
- Text-only terminals show a short `/copy` hint instead of raw inline SVG when SVG rendering is enabled ([#23146](https://github.com/can1357/oh-my-pi/pull/23146) by [@Yahiro025](https://github.com/Yahiro025)).

### Fixed

- Eval `commit` writes portable symlink targets on Windows, preserves symlinks checked out as plain files with `core.symlinks=false`, and keeps executable bits unchanged on text-only edits with `core.fileMode=false` ([#22893](https://github.com/can1357/oh-my-pi/issues/22893), [#22923](https://github.com/can1357/oh-my-pi/issues/22923)).
- When redrawing a snapcompact archive for another model, omp includes as many frames as that model’s request budget allows instead of stopping at 3 MB ([#23689](https://github.com/can1357/oh-my-pi/pull/23689) by [@materemias](https://github.com/materemias)).
- Fixed Bun 1.5 startup failures involving the legacy Pi compatibility module or extensions that import `@oh-my-pi/pi-natives` in npm installations ([#23748](https://github.com/can1357/oh-my-pi/pull/23748) by [@H4vC](https://github.com/H4vC)).
- Closed sessions now release their conversation messages from memory ([#23748](https://github.com/can1357/oh-my-pi/pull/23748) by [@H4vC](https://github.com/H4vC)).
- SDK model resolution no longer mutates caller-provided model lists ([#23748](https://github.com/can1357/oh-my-pi/pull/23748) by [@H4vC](https://github.com/H4vC)).
- Chrome relay’s `tab.waitForDownload()` now returns files from resumed downloads and downloads that finish while omp is detached or the tab worker is shutting down. Later waits no longer pick up downloads older than five minutes ([#23760](https://github.com/can1357/oh-my-pi/pull/23760) by [@H4vC](https://github.com/H4vC), [#23160](https://github.com/can1357/oh-my-pi/pull/23160) by [@nick-maderight](https://github.com/nick-maderight)).
- Session change tracking now includes files written by Node and Bun programs launched by omp.
- Fixed intermittent Chromium timeouts when rendering PDF pages as images ([#23805](https://github.com/can1357/oh-my-pi/pull/23805) by [@H4vC](https://github.com/H4vC)).
- Tern keeps the conversation visible while a hibernating chat wakes up.
- Redirected and piped output now appears live in bash cards and wait-card consoles, and remains available in the jobs sheet for completed background jobs.
- Chromium-based browser sessions display valid UTF-8 local HTML correctly even when the file does not declare an encoding.
- `omp --help` and shell completions now list `--session`, `--fork`, `--plugin-dir`, `--trusted-extension`, `--provider-session-id`, and `--prompt-cache-key` ([#23780](https://github.com/can1357/oh-my-pi/pull/23780) by [@eggpeat](https://github.com/eggpeat)).
- Replacing `time.sleep` in a Python eval cell no longer causes sustained 100% CPU usage ([#23707](https://github.com/can1357/oh-my-pi/pull/23707) by [@mavliev](https://github.com/mavliev)).
- `omp worktree clear` no longer deletes live PR checkouts created with Git’s `worktree.useRelativePaths` option ([#23505](https://github.com/can1357/oh-my-pi/pull/23505) by [@camjac251](https://github.com/camjac251)).
- Failed `@@:find` edits no longer suggest ready-to-apply replacements for unrelated text ([#23431](https://github.com/can1357/oh-my-pi/pull/23431) by [@will-bogusz](https://github.com/will-bogusz)).
- `lsp diagnostics *` uses the project’s TypeScript compiler or `tsc` on `PATH`. If neither is installed, it skips the check rather than downloading a package ([#23729](https://github.com/can1357/oh-my-pi/issues/23729)).
- XLSX, PPTX, and EPUB files now open correctly when their XML uses non-default namespace prefixes ([#23567](https://github.com/can1357/oh-my-pi/issues/23567)).
- Restarting, quitting, or receiving SIGTERM no longer hangs at high CPU usage while a subagent has a tool call running ([#23596](https://github.com/can1357/oh-my-pi/issues/23596)).
- `read` displays shell scripts and configuration files served over HTTP as text rather than treating them as binary ([#23109](https://github.com/can1357/oh-my-pi/issues/23109)).
- `/session info` no longer displays `Title: undefined` for unnamed sessions in RPC, ACP, or focused subagent views ([#22975](https://github.com/can1357/oh-my-pi/issues/22975)).
- Extensions running in compiled binaries can import `@oh-my-pi/pi-coding-agent/goals/guided-interview` and other `goals` modules ([#22268](https://github.com/can1357/oh-my-pi/issues/22268)).
- Tern immediately hides agent cards when the Agents tray or Pinned Agents is turned off, while keeping agent mentions and actions available. Pinned previews and model badges follow session settings, and completed tangent jobs clear their running notes even with the tray off ([#23627](https://github.com/can1357/oh-my-pi/pull/23627) by [@Xytronix](https://github.com/Xytronix)).
- RPC hosts started with `--no-ui` no longer list the unavailable `/plan` command.
- `/goal budget` rejects suffixes such as `12k` instead of silently setting a budget of 12 tokens.
- `omp update` updates mise-managed installs through mise using the configured tool name, including aliases like `oh-my-pi`, instead of overwriting the binary ([#23624](https://github.com/can1357/oh-my-pi/pull/23624) by [@a-glapinski](https://github.com/a-glapinski)).
- Initial analysis in Ghidra, IDA, and Binary Ninja stops when the originating subagent or session ends, or when omp exits.
- Opening or closing a session no longer fails if the shared session daemon restarts or upgrades mid-request. Active sessions can continue writing ([#23736](https://github.com/can1357/oh-my-pi/issues/23736)).
- LSP references, rename previews, and other read-only queries recover from transient `content modified` errors when another file changes mid-query ([#23572](https://github.com/can1357/oh-my-pi/issues/23572)).
- `grep` skips and reports missing entries in semicolon-separated path lists instead of searching unintended paths ([#23568](https://github.com/can1357/oh-my-pi/issues/23568)).
- Subagent turns aborted by the provider without an error are reported as aborted with no reported cause, not as cancelled by the caller ([#23574](https://github.com/can1357/oh-my-pi/issues/23574)).
- `@` completion no longer lists a running session twice.
- Tab completion in `/prewalk restart` no longer replaces model roles such as `@plan` or `@default` with file paths ([#22960](https://github.com/can1357/oh-my-pi/issues/22960)).
- `--restore`, anonymized dumps, and `history://` no longer report `changes.jsonl` as a subagent ([#22953](https://github.com/can1357/oh-my-pi/issues/22953)).
- Local memory no longer extracts resumed sessions that are still active in another project and uses the latest session write to track extraction freshness ([#22997](https://github.com/can1357/oh-my-pi/issues/22997)).
- Clearing search in the Extension Control Center restores the full list for the active tab after toggling an extension or switching tabs ([#23625](https://github.com/can1357/oh-my-pi/issues/23625), [#23632](https://github.com/can1357/oh-my-pi/pull/23632) by [@woustachemaxd](https://github.com/woustachemaxd)).
- Tern’s Files pane correctly follows working directories on Windows network shares ([#23619](https://github.com/can1357/oh-my-pi/issues/23619)).
- `glob` works in `/btw` side turns without rejecting the intent argument ([#23542](https://github.com/can1357/oh-my-pi/issues/23542)).
- ACP clients now receive advisor notes and other custom messages live as `user_message_chunk` updates, and prompt responses wait for pending updates to arrive, with a bounded wait on cancellation ([#23515](https://github.com/can1357/oh-my-pi/issues/23515), [#21525](https://github.com/can1357/oh-my-pi/pull/21525) by [@Phoenix-](https://github.com/Phoenix-)).
- `/reload` picks up system prompt files (including CLI-specified files), skills, task agents, custom commands, plugins, and TUI MCP servers. It also reloads skills and custom commands in print mode.
- A malformed auto-discovered `SYSTEM_TEMPLATE.md` now warns and falls back to the bundled prompt. Startup reports an error if it cannot inspect a path passed to `--system-prompt` or `--append-system-prompt`, instead of treating the path as prompt text.
- User-level `~/.agents/` files and `~/.claude/skills` keep their user scope when `$HOME` is accessed through a symlink, so context-file settings and deduplication work correctly ([#23128](https://github.com/can1357/oh-my-pi/issues/23128)).
- If Anthropic server compaction loses its connection, omp moves on to the next configured compaction method instead of repeatedly retrying remote compaction ([#23377](https://github.com/can1357/oh-my-pi/issues/23377)).
- Free OpenCode Go models remain eligible in `retry.fallbackChains` during a long Go usage limit; only paid models are skipped ([#23359](https://github.com/can1357/oh-my-pi/issues/23359)).
- Edit headers copied from files, pages, or messages are treated as literal text rather than executed as edit operations.
- Browser and computer helpers treat page-supplied values as data rather than executable code.
- Opening URLs on Windows now safely handles typographic quotes when invoking PowerShell.
- MCP OAuth login now accepts only HTTP and HTTPS authorization URLs.
- `ask` dialogs wrap long preformatted lines instead of truncating them ([#23339](https://github.com/can1357/oh-my-pi/issues/23339)).
- The todo tool accepts JSON-encoded operations in its `op` argument ([#23332](https://github.com/can1357/oh-my-pi/pull/23332) by [@Jayvinz](https://github.com/Jayvinz)).
- `provider/*` globs match all models from that provider, including model IDs containing slashes ([#23334](https://github.com/can1357/oh-my-pi/pull/23334) by [@justdoGIT](https://github.com/justdoGIT)).
- Model discovery, including `/models`, endpoint probes, and local runtime metadata, now honors `PI_PROXY_<PROVIDER>` just like inference. The shared models.dev catalog still connects directly ([#23150](https://github.com/can1357/oh-my-pi/pull/23150) by [@Xytronix](https://github.com/Xytronix)).
- Vim Normal mode completion navigation works after reopening the menu with Tab ([#23141](https://github.com/can1357/oh-my-pi/pull/23141) by [@Yahiro025](https://github.com/Yahiro025)).
- Numbers in image, paste, and audio chip labels no longer trigger PR or issue suggestions ([#23155](https://github.com/can1357/oh-my-pi/issues/23155)).
- MCP calls preserve empty optional strings when the server schema explicitly accepts them; invalid placeholders are ignored rather than causing the call to fail ([#23198](https://github.com/can1357/oh-my-pi/pull/23198) by [@koeria](https://github.com/koeria)).
- Repeated empty `wait` calls now trigger the loop guard so agents do not wait indefinitely ([#23194](https://github.com/can1357/oh-my-pi/pull/23194) by [@daemonsysph](https://github.com/daemonsysph)).
- Fixed rejected Responses API cache refreshes and excess output during adaptive Claude replays ([#23347](https://github.com/can1357/oh-my-pi/pull/23347) by [@ryanskidmore](https://github.com/ryanskidmore)).
- Inline output from `bash` and `eval` now honors `tools.artifactSpillThreshold`, `tools.artifactTailBytes`, and `tools.artifactTailLines` ([#23172](https://github.com/can1357/oh-my-pi/issues/23172)).
- Switching to or resuming a session works when the same working directory is spelled differently through a symlink, including on repeated ACP `session/load` and `session/resume` calls ([#23311](https://github.com/can1357/oh-my-pi/issues/23311), [#23316](https://github.com/can1357/oh-my-pi/pull/23316) by [@koeria](https://github.com/koeria)).
- Simultaneous first starts of the auth broker or gateway now share one bearer token, preventing clients from being rejected with HTTP 401 ([#23062](https://github.com/can1357/oh-my-pi/pull/23062) by [@pasquale95](https://github.com/pasquale95)).
- The draft cursor stays visible and follows edits while tool approval is pending ([#22064](https://github.com/can1357/oh-my-pi/issues/22064), [#22115](https://github.com/can1357/oh-my-pi/pull/22115) by [@J4ck1e2000](https://github.com/J4ck1e2000)).
- Tool commands invoked from `bash` after `cd` no longer misinterpret path-like arguments, such as MCP’s `areaPath` or numeric options like `max_per_file`. MCP servers keep their own working directory; use absolute paths to reference files in the shell’s directory ([#22656](https://github.com/can1357/oh-my-pi/issues/22656), [#22738](https://github.com/can1357/oh-my-pi/pull/22738) by [@jefgen](https://github.com/jefgen)).
- `edit` consistently rejects remote URLs as add-file targets, and patch previews list actual file changes without mistaking context lines for headers ([#22852](https://github.com/can1357/oh-my-pi/pull/22852) by [@pasquale95](https://github.com/pasquale95)).
- Dialogs such as `/mcp add` and the Agent Hub transcript viewer remain responsive when an embedded list or field redraws ([#22844](https://github.com/can1357/oh-my-pi/pull/22844) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Repeating a prompt now repairs a damaged history index that could prevent the prompt from being saved ([#22818](https://github.com/can1357/oh-my-pi/pull/22818) by [@metaphoric-dev](https://github.com/metaphoric-dev)).
- `learn` ignores blank optional `skill` values on lesson-only calls instead of failing or requesting write approval ([#22888](https://github.com/can1357/oh-my-pi/issues/22888)).
- Replies to `/skill:<name>` now stream below the skill card ([#22861](https://github.com/can1357/oh-my-pi/issues/22861)).

## [19.8.6] - 2026-12-20

### Fixed

- Images dropped to fit a provider's image count or size limit stay dropped for the rest of the session while that model's prompt cache stays warm, so pruning a result or removing an attachment no longer brings an old image back and rewrites the whole cached prompt.
- Snapcompact no longer switches an already-sent tool result between frames and text when an earlier image is pruned or a new one arrives, so the provider prompt cache stays warm until the session rewrites its prefix anyway

## [19.8.5] - 2026-12-20

### Added

- With `task.promptCacheFanout` on (off by default), subagents started together on OpenAI GPT-5.6+ write their shared system prompt to the prompt cache once and read it from there, instead of each paying to write it.
- `/live` calls now end after 10 minutes without speech or agent work, so a forgotten or muted call stops billing by the minute. Set `live.idleStopMinutes` to change the wait, or `0` to keep calls open ([#23409](https://github.com/can1357/oh-my-pi/pull/23409) by [@camjac251](https://github.com/camjac251)).
- `/live` calls end after 10 minutes without speech or agent work, so a forgotten or muted call stops billing by the minute; set `live.idleStopMinutes` to change the wait or `0` to keep calls open ([#23409](https://github.com/can1357/oh-my-pi/pull/23409) by [@camjac251](https://github.com/camjac251))
- `OMP_OTEL_JUDGMENT_ATTRIBUTES=1` makes exported traces readable by Judgment Labs: model calls carry cached and non-cached input separately plus omp's cost when it knows one, and every span carries the root session and user, so a run with subagents stays one Judgment session ([#23053](https://github.com/can1357/oh-my-pi/pull/23053) by [@arg3t](https://github.com/arg3t))
- `OMP_OTEL_USER_ID` stamps exported spans with who they belong to (`user.id`), so several people can share one tracing project ([#23053](https://github.com/can1357/oh-my-pi/pull/23053) by [@arg3t](https://github.com/arg3t))
- `modelOverrides` keys accept `*` wildcards (e.g. `codex/gpt-6*`), so one entry can cover a family of models; matching entries layer in file order under the model's exact key, merging nested settings field by field

### Changed

- The line that explains a stalled reply's request (waiting for a response, retrying, no data) now waits a minute instead of twenty seconds before it shows. Set `display.requestStatusDelaySeconds` to change the wait.
- The subagent tray and the Tape now list running and queued agents newest first. Rows still never move as agents work.
- Subagents never think harder than the agent that spawned them. The parent's current thinking level (its resolved level under `auto`) caps the child's `auto` turns, agent-definition and `:level` selections, `effort` hints and later effort changes, including after a revive. A parent thinking `off` spawns subagents with thinking off. A subagent model whose lowest effort is above the parent's runs at that lowest effort. A model you tag with a level (`^model:level`) keeps that level.

### Fixed

- Passing a URL from `browser.targets()` back as `target` now adopts that tab, not an earlier-listed tab whose longer URL contains it (e.g. `/docs/1` picked `/docs/10`) ([#23563](https://github.com/can1357/oh-my-pi/issues/23563)).
- Bash and other streamed tool output no longer reorders text when a multi-byte character lands on the edge of the retained head window ([#23559](https://github.com/can1357/oh-my-pi/issues/23559))
- `read` on a SQLite database now shows INTEGER values beyond 2^53 (e.g. 64-bit IDs) exactly instead of rounding adjacent IDs to the same number ([#23556](https://github.com/can1357/oh-my-pi/issues/23556))
- `lsp rename` no longer writes the new name onto stale lines of a file the language server had not opened when that file was edited outside OMP just before the rename ([#23553](https://github.com/can1357/oh-my-pi/issues/23553))
- `OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT` (and its `OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT` fallback) now truncates exported span attribute values; it was ignored before, so captured prompts and tool results could exceed a backend's span size limit ([#23053](https://github.com/can1357/oh-my-pi/pull/23053) by [@arg3t](https://github.com/arg3t))
- After you switch to a model with a different tokenizer (e.g. GPT to Claude), the context meter now shows the history as the new model counts it, instead of the previous model's count until the next reply. A switch that pushes the session past its compaction point no longer looks half-full right before compacting.
- Spotlight compaction now drops old thinking blocks before it compacts or elides any file reads. Before, it could keep reasoning that Spotlight ranked as relevant while dropping the files that reasoning led to.
- Importing `@oh-my-pi/pi-coding-agent` no longer overwrites `Buffer.prototype.toBase64` or fails the type-check with TS2345 in `session-move-notice.ts`, so programs that embed it build with Bun 1.5's `bun compile` ([#23507](https://github.com/can1357/oh-my-pi/issues/23507), [#23512](https://github.com/can1357/oh-my-pi/issues/23512)).
- `omp browser-relay chill` now always restarts the browser. A browser that does not quit within 15s is force-quit and its tabs are restored, instead of the command failing with "did not quit within 20s".
- In Tern, links in the `ask` card's option labels and descriptions are now clickable, both bare `http(s)://` and `tern://` URLs and Markdown links.
- In Tern, an SVG image in an `ask` form the model is still writing now draws on shape by shape as it grows, instead of blanking and redrawing from scratch on every update.
- In Tern, commenting on a plan under review no longer resets its scroll position when the Contents sidebar hides to make room for comments.
- `/restart`, and Tern restoring a session, no longer rerun the last turn with "Previous OMP process exited before completing the turn." when your last action was a `!` or `$` command such as `!omp update`.
- `-p --wait-async` no longer ends the run and cancels a backgrounded eval cell that is waiting with `wait()` on a subagent it started. A `wait` called from inside an eval cell or bash command no longer waits on that cell or command itself.
- Turns on Codex models such as GPT-6.3 Astra no longer fail with `undefined is not an object (evaluating 'r.thinking')` when the provider retries a request after an empty reasoning block while secret redaction is active ([#22707](https://github.com/can1357/oh-my-pi/issues/22707)).
- Auto-retry now retries the same model once when a gateway reports `upstream_stream_truncated` after the model streamed reasoning, instead of switching to the fallback chain on the first attempt ([#23487](https://github.com/can1357/oh-my-pi/issues/23487)).
- `/guided-goal`, `/goal`, a resumed goal and RPC goal mode now make the `goal` tool callable right away, even mid-conversation on a model whose prompt cache is warm. Before, the interview could not finish with `goal create` until the next context refresh ([#23504](https://github.com/can1357/oh-my-pi/issues/23504)).
- Cancelling a tool call while a shared language server is still starting no longer breaks that server for the rest of the session. Before, every later LSP call failed with the original "The operation was aborted." and `rename_file` moved files without rewriting their imports ([#23558](https://github.com/can1357/oh-my-pi/issues/23558)).

## [19.8.4] - 2026-12-19

### Changed

- Pastes over the new `paste.autoFileThreshold` setting (2000 lines by default; 0 disables) now save straight to a `local://` file instead of opening the large-paste menu.

### Fixed

- `edit` no longer adds stray blank lines when blank rows end a replacement, such as a blank row left before the next `@@:open` or `@@:find` header.
- In Tern, images the agent read no longer turn blurry when zoomed in the lightbox: the read gallery, its hover preview and the lightbox now show the file itself, an SVG as a drawing, instead of the model's downscaled copy.
- `bash` and `eval` no longer fail with `undefined is not an object (evaluating 'to.file')` when a call deletes more files of identical content than it recreates, e.g. a `mv` loop that also drops duplicates.

### Removed

- Removed omp Wrapped: the `/wrapped` command, `omp wrapped`, and the once-a-year startup offer to replay your year.

## [19.8.3] - 2026-12-19

### Breaking Changes

- `RpcClient.handoff` now takes an options object (`{ customInstructions?, local? }`). The Python SDK’s `handoff` now accepts keyword arguments only ([#23369](https://github.com/can1357/oh-my-pi/pull/23369) by [@pasquale95](https://github.com/pasquale95)).

### Added

- Editor extensions and other hosts can render native-style tool cards with the standalone `<omp-tool-view>` component shipped in `dist/tool-views.js` ([#23346](https://github.com/can1357/oh-my-pi/pull/23346) by [@pasquale95](https://github.com/pasquale95)).
- RPC clients can pass `local: true` to `handoff` to save a brief without calling a model or changing the session. The response returns its path as `savedPath` ([#23369](https://github.com/can1357/oh-my-pi/pull/23369) by [@pasquale95](https://github.com/pasquale95)).
- Use `/login subq` to sign in with a SubQ API key ([#21959](https://github.com/can1357/oh-my-pi/pull/21959) by [@pbondoer](https://github.com/pbondoer), [#22535](https://github.com/can1357/oh-my-pi/pull/22535) by [@abilliontokens](https://github.com/abilliontokens)).
- Agent Hub’s `/` filter now searches agent task summaries ([#23147](https://github.com/can1357/oh-my-pi/pull/23147) by [@Yahiro025](https://github.com/Yahiro025)).
- RPC `get_state` now exposes advisor settings and status (`advisorEnabled`, `advisors`), dictation availability (`dictationAvailable`), extended context (`extendedContextEnabled`), and whether computer use is loaded (`computerActive`). Advisor entries include a model when the advisor has an active runtime ([#23206](https://github.com/can1357/oh-my-pi/pull/23206) by [@pasquale95](https://github.com/pasquale95), [#23372](https://github.com/can1357/oh-my-pi/pull/23372) by [@pasquale95](https://github.com/pasquale95), [#22892](https://github.com/can1357/oh-my-pi/pull/22892) by [@pasquale95](https://github.com/pasquale95)).
- RPC hosts can control plan mode with `/plan on`, `/plan off`, or `/plan <task>`, read `planModeEnabled` from `get_state`, and approve plans through a prompt that names the plan file. ACP clients can also switch plan mode with `/plan` ([#23176](https://github.com/can1357/oh-my-pi/pull/23176) by [@pasquale95](https://github.com/pasquale95)).

### Changed

- Model and thinking-level changes take effect on the next message. Reselecting the current model or switching back before sending preserves OpenAI Responses continuity, the Codex connection, and inherited prompt caches in forked sessions. Returning to a model with a warm cache now reports it as warm and skips unnecessary compaction.
- Compaction, `find` ranking, and `omp spot` use Stencil Spotlight only when `spotlight.experiment.enabled` is on. Signing in to Stencil no longer enables Spotlight compaction by itself, and Spotlight-specific compaction options are hidden while the experiment is off.
- `providers.stencilDeltaTunnel` was renamed to `providers.deltaTunnel`, and existing values carry over. The setting now also lets `omp auth-gateway` providers using `transport: pi-native` upload only what changed since the previous request.
- Node hosts can now bundle `@oh-my-pi/pi-coding-agent/tiny/text` and `@oh-my-pi/pi-coding-agent/tools/html-form/data` without `bun:sqlite` or `bun:ffi`. `tiny/text` still requires a Node replacement for `Bun.stripANSI`, such as `node:util`’s `stripVTControlCharacters` ([#23299](https://github.com/can1357/oh-my-pi/pull/23299) by [@pasquale95](https://github.com/pasquale95)).
- RPC `btw` now follows `btw.inject` when the caller omits `inject` ([#23067](https://github.com/can1357/oh-my-pi/pull/23067) by [@pasquale95](https://github.com/pasquale95)).
- `/fast` and `set_fast_mode` only enable Fast when it changes requests for the active model. Models that always use Fast report it as active even when the toggle is off. RPC `get_state` exposes whether the toggle has an effect as `fastModeSupported`; Anthropic-compatible hosts support it when their compatibility settings mark them as first-party ([#23207](https://github.com/can1357/oh-my-pi/pull/23207) by [@pasquale95](https://github.com/pasquale95)).

### Fixed

- Spotlight excerpts from Markdown tables now show the requested rows with their table titles and column names instead of repeating headers.
- JSON mode now retries transient provider errors even after the response has started streaming text ([#22088](https://github.com/can1357/oh-my-pi/pull/22088) by [@abilliontokens](https://github.com/abilliontokens)).
- Long GPT-6.3 Astra sessions on Amazon Bedrock leave more room for output and can automatically compact after a context-limit validation error instead of repeating the same failed request ([#23407](https://github.com/can1357/oh-my-pi/issues/23407)).
- Edit commands copied into replacement text are now written literally rather than interpreted as additional edit operations, regardless of the model.
- Collaboration guests no longer run scheduled prompts, side questions, or continued or retried turns from the host’s session. Those turns stay with the host, so guest credentials aren’t sent to the host’s model endpoint.
- Browser and computer helpers now treat function-shaped page data as data, not executable code.
- File previews no longer execute terminal control sequences embedded in file content.
- Fixed unsafe handling of typographic quotes when opening URLs on Windows.
- MCP OAuth sign-in now accepts only HTTP and HTTPS authorization URLs.
- The browser relay now accepts connections only from extensions registered with omp.
- `ask` forms now wrap preformatted lines that are wider than the dialog instead of truncating them ([#23339](https://github.com/can1357/oh-my-pi/issues/23339)).
- The todo tool now accepts a JSON-encoded operation in its `op` argument ([#23332](https://github.com/can1357/oh-my-pi/pull/23332) by [@Jayvinz](https://github.com/Jayvinz)).
- `provider/*` now matches all models from the provider, including model IDs that contain slashes ([#23334](https://github.com/can1357/oh-my-pi/pull/23334) by [@justdoGIT](https://github.com/justdoGIT)).
- Model discovery now honors `PI_PROXY_<PROVIDER>` just like inference. The shared models.dev catalog still connects directly ([#23150](https://github.com/can1357/oh-my-pi/pull/23150) by [@Xytronix](https://github.com/Xytronix)).
- Reads from gitlab.com now use your GitLab environment token or `glab` login, enabling access to private projects, merge requests, issues, and READMEs, including in nested groups. This avoids unauthenticated rate limits, and slow or failed `glab` lookups no longer block reads ([#23281](https://github.com/can1357/oh-my-pi/pull/23281) by [@connect-kai](https://github.com/connect-kai)).
- Fixed completion menu navigation in Vim Normal mode after reopening autocomplete with Tab ([#23141](https://github.com/can1357/oh-my-pi/pull/23141) by [@Yahiro025](https://github.com/Yahiro025)).
- Numbers in image, paste, and audio chip labels no longer trigger pull request or issue suggestions ([#23155](https://github.com/can1357/oh-my-pi/issues/23155)).
- Text-only terminals now show a short `/copy` hint instead of raw SVG source when SVG rendering is enabled ([#23146](https://github.com/can1357/oh-my-pi/pull/23146) by [@Yahiro025](https://github.com/Yahiro025)).
- MCP tool calls now preserve optional empty strings when the server schema explicitly accepts them and discard invalid placeholders without aborting the call ([#23198](https://github.com/can1357/oh-my-pi/pull/23198) by [@koeria](https://github.com/koeria)).
- The tool-call loop guard now catches repeated empty `wait` calls so agents can recover instead of waiting indefinitely ([#23194](https://github.com/can1357/oh-my-pi/pull/23194) by [@daemonsysph](https://github.com/daemonsysph)).
- Fixed rejected OpenAI Responses cache refreshes and excess output when replaying adaptive Claude responses ([#23347](https://github.com/can1357/oh-my-pi/pull/23347) by [@ryanskidmore](https://github.com/ryanskidmore)).
- `bash` and `eval` now honor `tools.artifactSpillThreshold`, `tools.artifactTailBytes`, and `tools.artifactTailLines` for inline output ([#23172](https://github.com/can1357/oh-my-pi/issues/23172)).
- Sessions can now be switched or resumed through another path to the same directory without changing the active working directory or breaking subsequent ACP loads and resumes ([#23311](https://github.com/can1357/oh-my-pi/issues/23311), [#23316](https://github.com/can1357/oh-my-pi/pull/23316) by [@koeria](https://github.com/koeria)).
- Fixed startup authentication failures when auth broker or gateway instances are launched concurrently for the first time ([#23062](https://github.com/can1357/oh-my-pi/pull/23062) by [@pasquale95](https://github.com/pasquale95)).
- Python Eval’s `wait(handles, raise_errors=False)` now returns schema validation errors alongside the other handle results instead of aborting the entire call ([#23389](https://github.com/can1357/oh-my-pi/pull/23389) by [@eggpeat](https://github.com/eggpeat)).
- `local://` log links in `/tan` clones now resolve to the clone’s own output ([#23362](https://github.com/can1357/oh-my-pi/pull/23362) by [@eggpeat](https://github.com/eggpeat)).
- After a daemon reconnect, sessions no longer retain ownership of replaced services, block waiting on completed services, or unnecessarily keep persistent services leased ([#22845](https://github.com/can1357/oh-my-pi/pull/22845) by [@eggpeat](https://github.com/eggpeat)).
- Advisor reviews now honor configured thinking budgets and the Kimi API format, while retaining each model’s default budget when none is set ([#22842](https://github.com/can1357/oh-my-pi/pull/22842) by [@eggpeat](https://github.com/eggpeat)).
- `read` no longer treats new audio renders or changed video previews as duplicates just because their file metadata matches ([#22710](https://github.com/can1357/oh-my-pi/pull/22710) by [@korri123](https://github.com/korri123)).
- ACP and RPC `/todo done` and `/todo drop` with no argument mark every task completed or abandoned instead of leaving the list unchanged while reporting success, and a rejected `/todo` edit reports the error instead of claiming success ([#20680](https://github.com/can1357/oh-my-pi/pull/20680) by [@eggpeat](https://github.com/eggpeat))
- Fixed the token rate overlapping time to first token on usage rows in narrow Tern panes ([#22763](https://github.com/can1357/oh-my-pi/pull/22763) by [@eggpeat](https://github.com/eggpeat)).
- `/mcp enable` and `/mcp disable` no longer copy a discovered MCP server's definition into your config, and a server held off by `disabledServers` is no longer reported as already enabled ([#20079](https://github.com/can1357/oh-my-pi/pull/20079) by [@eggpeat](https://github.com/eggpeat))
- ACP steering requests sent while a background run streams before the client prompt has started its own run now wait for the client prompt's run instead of being injected into the background run, where their answer never reached the client ([#19316](https://github.com/can1357/oh-my-pi/pull/19316) by [@eggpeat](https://github.com/eggpeat))
- Reopening or switching to a session whose only thinking level came from a temporary retry fallback now uses the configured default thinking level instead of the fallback's ([#19394](https://github.com/can1357/oh-my-pi/pull/19394) by [@eggpeat](https://github.com/eggpeat))
- Spotlight's compacted view of a fixed-width ASCII table keeps an empty cell in its column instead of shifting later values left ([#22433](https://github.com/can1357/oh-my-pi/pull/22433) by [@eggpeat](https://github.com/eggpeat))
- Fixed the SDK examples and README quick reference so they work with the published package APIs ([#19192](https://github.com/can1357/oh-my-pi/pull/19192) by [@eggpeat](https://github.com/eggpeat))

### Removed

- Removed the Factory Droid provider (`factory-droid`), its `/login factory-droid` sign-in, and its credit-rate badges from the model picker ([#23382](https://github.com/can1357/oh-my-pi/pull/23382) by [@Xytronix](https://github.com/Xytronix)).

## [19.8.2] - 2026-12-18

### Added

- Added `tools.textToolCalls` (on by default). Turn it off to prevent model-generated text from running as tool calls, including text calls from DeepSeek, Kimi K2, and Qwen on Ollama, in-band calls via `tools.format`, and inline edit recovery. These calls are reported as failed without running. When enabled, recovery may still mistake quoted content for an intended call.
- Set `steeringTarget` to `aside` to get immediate answers in the agent’s voice without interrupting its work. Requests that require action are forwarded as steering messages, and any unanswered messages are passed to the agent unchanged when it finishes.
- `/btw` can use read-only `read`, `grep`, and `glob` tools when the conversation doesn’t contain the answer, without changing the main agent’s files or state.
- `/live` voice calls now support Stencil Cloud, billed to your omp pass, without an OpenAI Codex login. Set `live.provider` to `codex` or `stencil` to choose a service, or keep the default `auto` to use Codex when signed in and Stencil Cloud otherwise. On Stencil Cloud, the assistant’s turn ends after a short silence even if you don’t speak.

### Changed

- Steering messages from `/btw`, including those sent via `app.btw.inject`, now appear in the transcript as `btw → main` rather than as your own messages.
- MCP servers above `mcp.namespaceThreshold` (12 tools by default) now expose a single `mcp-<server>` Bash command with subcommands and a server namespace in eval, instead of one command per tool. Tools are grouped by name prefix, with documentation available on demand.

### Fixed

- Spotlight no longer sends dummy ranking requests to check access or warm up. If Stencil Cloud rejects a ranking request because your omp pass is missing, you’re out of credit, or your plan is past due, Spotlight shows the reason once and pauses requests for a few hours.
- Fixed unintended edits when a model quotes an edit payload from a file, webpage, or message. Inline edit recovery (`edit.recoverInlineEdits`) now runs only for models that emit tool calls as text and is disabled when `tools.textToolCalls` is off.

## [19.8.1] - 2026-12-18

### Changed

- Model pickers show the list price of models a plan includes (the omp pass) struck through, marked "(included)"

### Fixed

- Stopping the text prediction unit (`omp ps stop`, or its 15-minute idle stop) now frees its completion engines; previously each restart loaded another engine (about 500 MB for SmolLM) into the background process without releasing the old one.
- Pressing Tab with text selected in the composer no longer replaces your selection with the end of a suggestion ([#23301](https://github.com/can1357/oh-my-pi/pull/23301) by [@wolfiesch](https://github.com/wolfiesch))
- A tool approval or question that arrives while a full-screen report such as `/context` is open no longer takes the keys from it; Esc closes the page, then the prompt gets the keys ([#23280](https://github.com/can1357/oh-my-pi/pull/23280) by [@koeria](https://github.com/koeria)).
- The browser relay no longer brings Chrome (or Brave) in front of your app when omp brings a tab forward (`Page.bringToFront`, `Target.activateTarget`): the tab is selected in its window without focusing it ([#23227](https://github.com/can1357/oh-my-pi/pull/23227) by [@koeria](https://github.com/koeria)).
- Editors using the bundled MCP schema now accept server names with colons or single internal spaces ([#23284](https://github.com/can1357/oh-my-pi/pull/23284) by [@callmejie6](https://github.com/callmejie6)).
- Background `task` subagents now show their short generated label in the task call's rows, as foreground subagents already do, instead of their full assignment ([#23272](https://github.com/can1357/oh-my-pi/pull/23272) by [@connect-kai](https://github.com/connect-kai)).
- Fullscreen extension views in the terminal keep keyboard focus until closed, then hand it to any waiting question or approval ([#23258](https://github.com/can1357/oh-my-pi/issues/23258), [#23273](https://github.com/can1357/oh-my-pi/pull/23273) by [@J4ck1e2000](https://github.com/J4ck1e2000)).
- Extension widgets with invalid content, or a factory that throws, now show a warning instead of crashing the session ([#23289](https://github.com/can1357/oh-my-pi/issues/23289), [#23296](https://github.com/can1357/oh-my-pi/pull/23296) by [@azharpratama](https://github.com/azharpratama)).
- Keys typed ahead of a large or native paste no longer stall Send, and a native paste now places what the clipboard held when you pasted rather than something copied afterwards ([#23218](https://github.com/can1357/oh-my-pi/pull/23218) by [@Xytronix](https://github.com/Xytronix)).
- `commit.draft()` now selects files that `lsp.formatOnWrite` formatted when several `edit`/`write` calls in one message were batched, instead of holding them for review as rewritten by an unrecorded change ([#23250](https://github.com/can1357/oh-my-pi/issues/23250)).
- OpenRouter web searches now respect provider ordering and restrictions (`compat.openRouterRouting`, `@provider` pins, and `compat.extraBody.provider` overrides) and are attributed to omp on OpenRouter ([#23220](https://github.com/can1357/oh-my-pi/pull/23220) by [@stevenwhitlow](https://github.com/stevenwhitlow))
- Eval `commit()` offers the deletion of files behind a symlinked directory, such as the old side of a `git mv` replaced by a link, and refuses a selection that would put a file and a directory at the same path instead of writing a tree `git fsck` and remotes reject ([#23214](https://github.com/can1357/oh-my-pi/issues/23214))

## [19.8.0] - 2026-12-17

### Added

- Attach WAV or MP3 audio to prompts for GPT-6.3 Astra on the omp pass. Run `omp models` to see which models accept audio.
- omp pass sessions now send only what changed after the first request, reducing upload size on later turns. Sessions fall back to HTTP if the server declines the WebSocket connection. Set `providers.stencilDeltaTunnel` to `false` to disable this behavior.
- Export omp Wrapped cards as an animated GIF. Press `s` to star cards, then `g` to save the starred cards (or the current card if none are starred) as `omp-wrapped-<year>.gif` in Downloads. The GIF omits prompts, session titles, and MCP and other non-omp tool names, and replaces project names with labels such as Project A ([#23257](https://github.com/can1357/oh-my-pi/pull/23257) by [@wolfiesch](https://github.com/wolfiesch)).
- When you're signed in to Stencil without a Parallel key, `web_search` uses Stencil Cloud's Parallel key and bills searches to your Stencil account. Results are still labeled Parallel. Without Stencil Cloud access, searches continue to use Parallel's public MCP.

### Changed

- Set `STENCIL_CLOUD_URL` to use a different Stencil Cloud deployment for Spotlight, Stencil web search, and omp pass models. Set `STENCIL_SEARCH_URL` to override only the search endpoint. Stencil Cloud web search now honors the configured endpoint.
- Spotlight `:raw` reads now preserve text verbatim. For multiline reads over roughly 12,000 characters, Spotlight shows the opening lines verbatim and tells you which line range to read next instead of trimming by relevance.
- The downloaded Chrome for Testing now follows the current Chrome Stable release instead of the version pinned at omp's release. Newer releases (checked twice a day) download in the background, resume across sessions, and are used from the next session; outdated copies are deleted once no browser runs them.

### Fixed

- Fixed session freezes during large file rewrites in `commit.draft()` and other selective-commit calls. Edit auto-repair now also leaves a syntax warning instead of freezing when an edit rewrites most of a large file and introduces a syntax error.
- Fixed malformed `edit` calls from GPT models on OpenAI and Codex. If a header follows `@@:find`, `@@:before`, or `@@:after` without the required content, the call now reports which rows are missing rather than treating the header as edit content.
- Fixed Spotlight incorrectly hiding files as already seen when the agent read or printed them after writing them.
- Fixed `completion()` failing on the `smol` or `slow` tier without a `modelRoles` entry when the role's preferred default model is unavailable. It now uses the next available model in the role's default list.

## [19.7.1] - 2026-12-17

### Breaking Changes

- Replace `/reload-plugins` with `/reload keep` to reload the same sources without invalidating the prompt cache.
- Import `splitBtwInject` and `BtwInjectParts` from `@oh-my-pi/pi-coding-agent/session/btw-inject` instead of `@oh-my-pi/pi-coding-agent/session/btw-history-model`. RPC hosts can bundle the new module without native or Bun-only dependencies ([#22962](https://github.com/can1357/oh-my-pi/pull/22962) by [@pasquale95](https://github.com/pasquale95)).

### Added

- Click a Tern composer attachment to edit text in place or open it in an editor, annotate images, or play audio and video.
- Review your year in omp with omp Wrapped, a card-by-card recap with a soundtrack. omp offers it once at startup during the December 1–January 15 window; `/wrapped [year]` and `omp wrapped [year]` open it anytime.
- RPC tool approval requests include `toolCallId` and, for calls from Eval or a `bash` tool command, `parentToolCallId`, so hosts can display each approval on the call it controls ([#22870](https://github.com/can1357/oh-my-pi/pull/22870) by [@pasquale95](https://github.com/pasquale95)).
- Use `xiaomi-tts` models such as Xiaomi MiMo TTS with `tts` and cloud speech vocalization ([#22940](https://github.com/can1357/oh-my-pi/pull/22940) by [@Golden0Voyager](https://github.com/Golden0Voyager)).
- Batch background `task` results into one follow-up with `wake: "all"`, set for the whole call or per item. Results wait briefly for one another without letting a slow agent hold up the rest ([#21446](https://github.com/can1357/oh-my-pi/pull/21446) by [@Xytronix](https://github.com/Xytronix)).
- Set `providers.antigravity-cli.conversationSweep: false` in the config file to keep Antigravity CLI conversations beyond the default 14 idle days.
- On Linux, the agent's workstation context now reports container memory and CPU limits when they are lower than the host's available resources.

### Changed

- `/refresh` is now `/reload`, with `/refresh` retained as an alias. Reload updates system prompt files (including those supplied on the command line), skills, task agents, custom commands, plugins, and TUI MCP servers. It also updates skills and custom commands in print mode. Run `/reload` from a subagent's view, or use `/reload tree` to include all live descendant subagents. The completion message tells you when context changes are held back to preserve the prompt cache.

### Fixed

- History search (Ctrl+R) no longer lags while you type in a large history: results update once you pause, and the sheet keeps its height as the matches narrow.
- Fixed the browser relay cursor lagging during drags and showing “Dragging” after a drag was canceled ([#22967](https://github.com/can1357/oh-my-pi/pull/22967) by [@will-bogusz](https://github.com/will-bogusz)).
- Spawning an `m<N>` agent for a model tagged with `^` no longer silently falls back to the session model when the requested model is unavailable. The error names the model and tells you which `/login` to run if sign-in has expired.
- Fixed Tern push-to-talk so holding Space doesn't type repeated spaces during transcription and rapid taps don't start dictation.
- Clarified in the Eval tool description that images returned by nested tool calls attach automatically, without being printed ([#23189](https://github.com/can1357/oh-my-pi/pull/23189) by [@alphastorm](https://github.com/alphastorm)).
- `read` now renders PDF pages as images without external tools for supported documents, including on Linux arm64 and in minimal containers. It still tries external renderers when needed and reports the document's page count for out-of-range requests. When Chromium is needed but missing, `read` and the browser explain what to install and detect it once installed without restarting omp.
- Snapcompact now works on systems without installed fonts, including minimal Linux containers.
- On Linux, omp gives its Bash commands, Eval kernels, and debug adapters higher priority for termination under memory pressure, reducing the risk of losing the session.
- Daemon upgrades can proceed with sessions open and no longer stall when an omp process is suspended or stops responding. `/new`, `/fork`, and `/wt` can open sessions during a restart, and existing sessions keep saving without losing ownership or allowing another process to write to the same session if the daemon disconnects or stops responding. The daemon log explains when an upgrade must wait ([#23152](https://github.com/can1357/oh-my-pi/issues/23152), [#22857](https://github.com/can1357/oh-my-pi/issues/22857), [#22868](https://github.com/can1357/oh-my-pi/issues/22868)).
- Repeated repair failures no longer make the session persistence warning grow ([#22866](https://github.com/can1357/oh-my-pi/issues/22866)).
- A malformed discovered `SYSTEM_TEMPLATE.md` now triggers a warning and falls back to the bundled prompt. If omp cannot inspect a path passed to `--system-prompt` or `--append-system-prompt`, startup fails instead of treating the path as prompt text.
- `read` now honors `?q=` JSON selectors for `git://show` and other internal file URLs such as `skill://`. Bash `ls` can now list `git://show` directories ([#23187](https://github.com/can1357/oh-my-pi/pull/23187) by [@alphastorm](https://github.com/alphastorm)).
- An Eval cell ending in a commit draft operation now prints the output once, or not at all when `silent` is set ([#23188](https://github.com/can1357/oh-my-pi/pull/23188) by [@alphastorm](https://github.com/alphastorm)).
- Reduced memory use in long sessions after compaction ([#23077](https://github.com/can1357/oh-my-pi/pull/23077) by [@wolfiesch](https://github.com/wolfiesch)).
- Large rich-text pastes with images now prompt once for all the text. Attaching the text as a local file keeps every message and marks image positions, while the actual images attach separately and unloaded placeholders are skipped ([#22490](https://github.com/can1357/oh-my-pi/pull/22490) by [@Xytronix](https://github.com/Xytronix)).
- Long pastes beginning with `!` or `$ ` are now sent as messages instead of being executed as shell or Python commands ([#23149](https://github.com/can1357/oh-my-pi/pull/23149) by [@Xytronix](https://github.com/Xytronix)).
- In Tern, prompts that arrive while a sheet is open no longer steal keyboard input. Esc closes the sheet before the prompt takes focus.
- OpenAI-compatible endpoints now receive the configured `maxTokens` from `models.yml` or `modelOverrides` without a silent 64,000-token cap ([#23190](https://github.com/can1357/oh-my-pi/issues/23190)).
- With `--no-session`, messages to `agent://<id>` can wake parked subagents. In Eval, `write()` now throws when a tool write fails, including when a message cannot be delivered to a subagent.
- Composer chips survive prompt rewrites by custom slash commands, slash-command files, and prompt templates, including in steered and queued messages. Model chips retain the exact model selected.
- Model mentions now resolve next to closing punctuation, and URI mentions such as `agent://` and `git://` exclude unmatched trailing brackets or quotes.
- Composer predictions, `/btw`, recaps, handoff, and auto-learn now reuse the conversation's prompt cache in Persistent mode without inheriting its deadline, even when extensions rewrite context. Side requests honor the conversation's thinking budgets, Kimi API format, and sampling settings. Handoff keeps the active system prompt and reasoning effort, and auto-learn preserves mid-session reasoning effort changes on GPT-6 Codex. With External Thinking enabled, side requests and native compaction keep native reasoning disabled; native compaction also respects conversation reasoning effort and configured thinking budgets ([#22767](https://github.com/can1357/oh-my-pi/issues/22767)).
- In Persistent mode, `/fork`, cut forks, and `/tan` clones preserve the conversation's request settings so their first request can reuse its prompt cache.
- Todo replanning no longer replaces a session title with an example copied from the title-generation prompt.

## [19.7.0] - 2026-12-15

### Breaking Changes

- Removed `provider.appendOnlyContext`. Stable prompt and tool definitions are now the default, and obsolete values are discarded on load.
- The `edit` tool rejects unknown `@@:` headers, including the former `@@:begin` and `@@:end` markers. Escape literal headers with `\`. An `@@:open` patch may end with `*** End Patch`.

### Added

- `/live` picks up the recent conversation when started mid-session and lets you keep talking while the agent works. It acknowledges new requests immediately, speaks results as they arrive, and saves the voice transcript and reported billable duration with the session, including an estimated Codex budget equivalent where available.
- `/live` adds microphone and speaker pickers (`i`/`o`) for local devices or remote Tern viewers. Remote calls default to the initiating viewer’s audio. Configure devices with `live.inputDevice` and `live.outputDevice`, and toggle audio processing with `live.echoCancellation`, `live.noiseSuppression`, and `live.autoGain`.
- Tern lets you edit pasted text directly from its composer chip or inline label. Replies render code-formatted commit hashes as commit chips.
- `providers.geminiStreamToolArguments` enables incremental tool-call arguments for Gemini 3+ on Vertex AI and Google AI Ultra. It is off by default because long arguments are more likely to produce malformed calls.
- `images.evictionStep` controls how many images are dropped when a conversation exceeds the provider’s limit. It defaults to 25% of the limit; `0` drops only the excess but breaks the prompt cache with every new image once the limit is reached.
- Computer use displays a separate animated cursor on macOS, Windows, and composited X11. It is excluded from screenshots and can be disabled with `computer.agentCursor`.
- Computer use can display animated, click-through annotations over a window without screen capture or control permission. `win.presentCanvas()` reports the canvas, display status, and duration in JavaScript and Python; overlays default to 60 seconds and support batched drawing.
- Computer use adds window-scoped capture and live frame sampling (`win.captureScoped()`, `win.frames()`), foreground gestures, and field-level pasting (`win.paste()`) with confirmation of the target or action. It can also read a confirmed remote-viewer window without sending input.
- `win.axDelta()` reports accessibility changes since the last read. On macOS, accessibility reads include link and file destinations, and page navigation appears as a changed web area.
- `computer.systemAudio.record()` records system output in real time, preserving silence, and saves only to a new `.wav` file you name after you approve each recording. `computer.features()` reports platform support, and `tools.approval` can deny individual operations without prompting.
- Tern’s `/btw` notes support Follow up and Steer with this; right-click to copy the conversation.
- `@` file-path completion now works in ask forms, notes, and other dialog editors.
- Inline images redraw faster in kitty and Ghostty when the terminal can read local image files. This is disabled over SSH or in terminal multiplexers and can be turned off with `PI_NO_KITTY_FILES=1`.
- Tern’s interactive Console can be minimized while it runs, reopened from Background jobs, or force-stopped from its context menu. Customize the composer bar’s items and order with `composer.bar`; active plans, goals, and loops stay visible on narrow layouts.
- `glob` supports `!` exclusion patterns like `grep` and skips excluded directories.
- Extensions can assign icons to select options and use `ctx.ui.searchSelect` for searchable, paginated choices, with a dialog fallback over RPC and ACP.

### Changed

- `/live` uses your ChatGPT account voice unless `live.voice` specifies a name or ID. Unavailable voices are reported immediately with available options. The `live_start` and `live_connect` RPC results include `voice` only when a voice was selected.
- `/live` speaks more naturally and asks the agent’s questions one at a time. The transcript distinguishes your speech, voice replies, and delegated requests.
- Mid-session prompt and tool changes normally wait for the next context refresh while the prompt cache is warm. Run `/refresh` to apply pending settings, skills, tools, MCP, or instruction-file changes immediately at the cost of one cache break, or enable `context.applyToolChangesImmediately` for tool and MCP changes. `/refresh` is a no-op when current, and `/reload-plugins` no longer forces a refresh. Security and privacy changes, and changes on models with non-expiring prompt caches such as ChatGPT sign-in, still apply immediately.
- Rewind leaves the previous path available in `/tree` instead of showing an Undo toast. Searching `/tree` for Spotlight also finds entries labeled “Spotlit.”
- Closing a `/debug` viewer returns directly to the session. The debug menu identifies tools with icons and opens above the composer in Tern.
- Large sets of file previews from one bash run or eval cell share an expandable summary with per-file line counts. In Tern, streaming edit diffs stay inline until complete.
- Tern shows queued and steering messages above active work, with one Edit action. Background jobs use scrollable tabs with command and output together and a cancel button on running jobs.
- Consecutive `wait` calls share one card and timer. Tern marks waits that timed out without new output without opening an idle note.
- Agent and job chips now require explicit `agent://<id>` or `proc://<id>` references; ordinary words matching their names stay plain text.
- Checking Codex reset credits reuses the latest cached usage snapshot.
- Mention pickers and chips more clearly identify integrations, Computer use, and Browser use. Terminal category tabs are visually separated from search results.
- Bash tool calls display nested tool commands compactly under Output, without empty-output placeholders. Tern also highlights shell flags, paths, strings, and numbers.
- Tern’s prompts, selectors, and tool approvals open above the composer so your draft stays accessible. Use Enter to select and Esc to dismiss menus. Approvals show the command and expand only when there is more to see. Confirmations you trigger no longer send waiting notifications.
- Pasted secrets use one masked confirmation. Enter keeps the secret hidden for the session, entering a name saves it as `@s:<name>`, Down marks it as not a secret, and Esc pastes it as ordinary text.
- Queued compaction appears at its target on the context line. Cancel it with Backspace at the start of the draft or by clicking the marker in Tern.
- The terminal status line identifies the current draft mode, including bash, Python, `/btw`, and tangents.
- The Agent Hub and Tern agent tray show a model switch immediately, with the previous model noted until the agent replies.
- `edit` fuzzy matching tolerates only whitespace and punctuation differences and reports approximate matches. It prefers whole lines at the requested indentation, flags partial-line replacements, and reports partially applied edits as errors while preserving the applied diff.
- `lsp` uses a language server rooted in the file’s linked worktree or ovnfs checkout when it belongs to the session repository.
- When filename scoring runs out of time, `find` prioritizes verification. Concurrent searches share a session-wide limit of 16 judge requests.
- Agents see runnable MCP command names in their instructions. Bash clearly rejects `o2ctl` and tool commands in `name` services and `pty` commands.
- `history://` and `session://` support a default `detail` level with per-kind overrides, such as `brief,user:full`.
- URL reads no longer follow delayed redirects to another host and only use `llms.txt` from the page’s own directory. Results explain when a redirect, linked document, or URL containing the original line selector was used.
- Ask forms support multiline notes on any answer, selected or not. In Tern, notes open beneath their answer, and Other answers can be typed directly in their row.
- Model pickers, account screens, and usage reports show friendly provider names. The terminal `/switch` picker searches model names and IDs and shows the selected model’s exact `provider/id`.
- Long sessions fork faster through `/fork`, `--fork`, and Tern, and resume faster in the terminal, especially on Windows.
- The `/review` and `/annotate code-review` pickers search all open pull and merge requests as you type, support loading more results, and open a request directly from its number or URL ([#22760](https://github.com/can1357/oh-my-pi/issues/22760)).

### Fixed

- `/live` no longer sends completion notifications for every delegated turn. Short spoken answers carry their question context, and playback is smoother on unstable connections without noise from empty audio packets.
- On macOS, a blocked microphone no longer freezes `/live` or dictation. Calls and dictation can still be canceled ([#23002](https://github.com/can1357/oh-my-pi/pull/23002) by [@brymko](https://github.com/brymko)).
- ACP replay hides internal reminders, prompt responses wait for pending updates with a bounded wait on cancellation, and ordinary tool approvals appear as permission cards linked to their calls. `write` reports the file size after client-side formatting ([#23047](https://github.com/can1357/oh-my-pi/issues/23047), [#21525](https://github.com/can1357/oh-my-pi/pull/21525) by [@Phoenix-](https://github.com/Phoenix-), [#21473](https://github.com/can1357/oh-my-pi/pull/21473) by [@Phoenix-](https://github.com/Phoenix-)).
- Switching back from a subagent no longer repeats the Google AI Ultra plan notice. Slash commands and context or cache reports in a focused subagent view now show that agent’s own panels.
- Tern previews SVG drawings in the gallery and on hover, even when read as source text.
- Reduced avoidable prompt-cache breaks from late tool results, workpool workers moving between active and idle batches, and switches back to models with cached images.
- Tern’s over-composer pickers dismiss correctly when you return to the draft, and the draft cursor stays visible and follows edits during tool approval ([#22064](https://github.com/can1357/oh-my-pi/issues/22064), [#22115](https://github.com/can1357/oh-my-pi/pull/22115) by [@J4ck1e2000](https://github.com/J4ck1e2000)).
- `@` completion no longer lists running sessions twice. Restore, anonymized dumps, and `history://` no longer misidentify `changes.jsonl` as a subagent ([#22953](https://github.com/can1357/oh-my-pi/issues/22953)).
- Composer and transcript layout no longer jumps unnecessarily when attachments, panels, or todos appear or disappear. Turn metrics sit under the answer, and mention pickers use the full width.
- Computer-use window selectors accept regular expressions in JavaScript and Python. Window lookups distinguish closed windows, apps without windows, and apps that are not running.
- On macOS, computer use clicks the intended control rather than an overlapping element, scrolls eligible offscreen controls into view, and reads accessibility data more reliably in busy apps and large windows. Reads after input give the UI time to settle, and incomplete searches are flagged.
- Computer-use errors explain failed background input and takeover attempts, indicate whether input may have been sent, and suggest next steps after user intervention. Timed-out waits identify the condition and elapsed time.
- `computer.run` recognizes `computer` as well as `desktop`, and key chords accept named punctuation and suggest close matches for unknown keys. Browser popup notices no longer suggest unavailable computer helpers.
- MCP and other tool commands work after `cd` in bash even when an argument’s name looks like a path but it is not a local file path. For MCP servers, pass absolute local paths when needed; shell `cd` does not change the server’s working directory ([#22656](https://github.com/can1357/oh-my-pi/issues/22656), [#22738](https://github.com/can1357/oh-my-pi/pull/22738) by [@jefgen](https://github.com/jefgen)).
- `omp plugin doctor --fix` restores missing user-level marketplace links from cache without deleting plugin settings ([#22873](https://github.com/can1357/oh-my-pi/pull/22873) by [@materemias](https://github.com/materemias)).
- `edit` rejects remote URLs in Add File patches consistently. Patch previews identify the actual target files, including in indented or heredoc-wrapped patches ([#22852](https://github.com/can1357/oh-my-pi/pull/22852) by [@pasquale95](https://github.com/pasquale95)).
- Dialogs such as `/mcp add` and the Agent Hub transcript viewer retain keyboard focus when their contents redraw ([#22844](https://github.com/can1357/oh-my-pi/pull/22844) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Repeating a prompt repairs a damaged history index that could prevent the prompt from being saved ([#22818](https://github.com/can1357/oh-my-pi/pull/22818) by [@metaphoric-dev](https://github.com/metaphoric-dev)).
- An image originally sent inline switches to its uploaded reference when necessary to stay within the provider’s inline size limit, instead of evicting an older image.
- Tern no longer duplicates shake or Spotlight compaction results. Job hover text and wait consoles show the full command or pipeline.
- Package names resembling credentials are no longer incorrectly detected as secrets.
- `/add-dir` accepts escaped paths copied from Finder or a shell.
- Expanded Learn calls show the saved lesson, and long ask-form notes wrap within their boxes.
- Usage-limit retries show a live reset countdown.
- `todo append` treats an empty phase like an omitted phase and uses the active phase.
- `wait` shows deadlines for background bash commands with a timeout and prints the job’s output before the command continues.
- `glob` and `grep` path filters match empty alternatives in brace patterns.
- `lsp` finds manifests created after startup or above the working directory, and `lsp reload *` discovers language servers added to PATH after startup.
- `read` handles URL line ranges and `:raw` without sending them as part of the URL and reports HTTP status for failed or empty responses. It extracts text from PDFs and Office documents served without clear file extensions and returns the actual patch for GitHub PR `.diff` and `.patch` URLs.
- `history://` and `session://` include turns from before compaction, and agent progress no longer links to unreachable transcripts in other instances.
- Eval’s `sh()` can run `o2ctl`. Background bash jobs retain access to tool commands and internal URL paths after the launching call returns, and report when a command cannot run because it needs approval.
- `find` reports slow judge requests as timeouts and temporarily skips routes that do not serve the requested model.
- `edit` handles diff-style prefixes and literal ellipses, preserves line boundaries on fuzzy matches, and prevents overlapping hunks from matching text inserted by earlier hunks in the same call. Missing `@@:rep` blocks produce a clear error.
- Model presets stay isolated across running instances and SDK sessions and restore correctly after retries or failed turns. SDK overlays with their own preset no longer inherit unspecified roles from the parent preset ([#22741](https://github.com/can1357/oh-my-pi/pull/22741) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Session-only `cfg://modelRoles` approvals apply only to changed roles. Saving preset-controlled roles or `defaultThinkingLevel` through `cfg://…/save` identifies the result as an unsaved preset edit and directs you to `/modelpreset save`.
- Binary bash output no longer produces spurious image attachments ([#22744](https://github.com/can1357/oh-my-pi/issues/22744)).
- `/precise` checks for changes to sessions, services, user data, and version history before acting on a predicted follow-up.
- A `/tan` transcript no longer ends with a duplicate card for the tangent itself.

### Removed

- Removed redundant status messages for session creation and resume, navigation, retries, queued sends, cancellations, and other actions already visible in the UI. `/loop`, `/vibe`, and `/precise` now simply confirm that the mode is enabled. Provider and model information for stalled requests remains available in expanded details.

## [19.6.1] - 2026-12-14

### Breaking Changes

- `/modelpreset switch` now sets `modelPreset`, the default preset for new sessions, instead of rewriting `modelRoles`. Sessions remember their preset by name, so saved preset edits apply when they resume. Presets override only the roles they specify: omitted roles fall back to `modelRoles`, `null` unsets a role, and `--config` takes precedence. Changes to preset-controlled roles or `defaultThinkingLevel` stay local to the session until you run `/modelpreset save`; config saves report these as unsaved preset edits, and resuming, forking, or rewinding warns about them ([#22741](https://github.com/can1357/oh-my-pi/pull/22741) by [@JustasMasiulis](https://github.com/JustasMasiulis)).

### Added

- Use `/modelpreset clear` or choose “no preset” in the picker to return to the configured role models and start new sessions without a preset ([#22741](https://github.com/can1357/oh-my-pi/pull/22741) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Replies now support callouts, collapsible details, tabs, columns, card grids, timelines, stat tiles, and trees. Inference markers stand out, file-and-line references are clickable, and diff blocks highlight changes line by line.
- `/precise` now follows up on suspected anomalies with measurements or diagnosis, checking whether a proposed action would affect running sessions, services, user data, or version history before proceeding.
- Click a pasted-text label in a sent Tern message to open the full text in the editor.
- Enable `wait.watchdog: true` to interrupt long waits when a background job or subagent goes quiet, no update reaches you, or completed results are waiting to be processed.
- Extensions can use `ctx.ui.searchSelect` to fetch options as users type and page through results. The `searchSelect` helper falls back to dialogs on RPC and ACP.

### Changed

- Subagents now edit a shared working tree. The main agent acts on each result as it arrives and builds and validates once per wave instead of having each subagent build separately.
- File moves and renames from Bash commands or eval cells now appear as a single move rather than a deletion and a write.
- Consecutive waits interrupted by background job output now appear in one card with all reported lines and the total wait time.
- Long sessions fork faster through `/fork`, `--fork`, and Tern. Resuming long sessions in the terminal is also faster, especially on Windows.
- The pull and merge request picker in `/review` and `/annotate code-review` now searches all open requests as you type, lets you load more results, and opens request numbers or pasted links directly ([#22760](https://github.com/can1357/oh-my-pi/issues/22760)).

### Fixed

- Old Homebrew kegs on macOS are now cleaned up during updates when `lsof` only reports stat warnings for other mounts, such as an unreachable Time Machine share, instead of being kept because of those unrelated warnings
- A keg is still kept when `lsof` warns about the mount that actually holds it
- SVG images embedded in replies stay sharp when zoomed in Tern.
- `/clear` now prevents earlier history from resurfacing during exit recovery, manual retries, or checkpoint restoration ([#22812](https://github.com/can1357/oh-my-pi/pull/22812) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Tern stays responsive as transcripts grow, including while tool output streams.
- Forking or navigating into a batch of tool calls now uses the active branch’s recorded results without pulling in answers from sibling branches. Outside the active branch, it uses the newest answer ([#22813](https://github.com/can1357/oh-my-pi/pull/22813) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Rewinding or branching a prompt now restores its original attachment sources in the draft without carrying over old notices. `/tree` summaries include the rewound prompt, even at the root, and `history://` cutoffs keep attachment notices with their originating prompt ([#22814](https://github.com/can1357/oh-my-pi/pull/22814) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Messages queued after a model switch now use the compaction shown in the composer before sending. Over-limit requests no longer attempt server-side compaction or retry with inlined images before compaction can recover.
- Approving a session-only `cfg://modelRoles` change no longer approves untouched roles assigned by project config or a project-defined preset.
- SDK sessions created without explicit settings no longer share preset changes. An SDK settings overlay bound to its own preset no longer inherits omitted roles from its parent session’s preset.
- Binary output from Bash commands no longer produces spurious image attachments ([#22744](https://github.com/can1357/oh-my-pi/issues/22744)).
- Pasting code with angle-bracketed types no longer triggers a false secret warning.
- Viewing a `/tan` tangent no longer shows the tangent’s own card at the end of its transcript.
- Composer predictions, `/btw`, recaps, handoff, auto-learn, and native compaction now preserve the conversation settings and context needed to reuse its prompt cache, including in Persistent mode and with External Thinking enabled. Persistent-mode forks and tangents also reuse the cache on their first request ([#22767](https://github.com/can1357/oh-my-pi/issues/22767)).
- Replanning todos no longer replaces the session title with an example title from the title-generation prompt.
- With `memory.backend: mnemopi`, the first `omp -p` or RPC prompt after startup now includes automatically recalled memories, and `recall` works on that first turn ([#22729](https://github.com/can1357/oh-my-pi/issues/22729)).

### Removed

- Removed the `out://` mid-turn reply channel and its `out.enabled` setting. The agent now replies in its final message.

## [19.6.0] - 2026-12-12

### Added

- Toggle `/precise` mode (exclusive with `/plan`, `/vibe`, and `/goal`) to automatically continue turns when Jev detects cut corners, up to 3 corrections before marking the session done.
- Choose `/effort persistent` or `--thinking persistent` on supported Codex models such as GPT-6.3 Astra for long-running work with a renewable task deadline.
- Read a file or directory at a Git revision with `git://show/<rev>:<path>`, without checking it out.
- Set `compat.uncachedInstructions: false` in `models.yml` for an OpenAI Responses proxy that rejects `developer` messages; GPT-6.2 and later then send system prompts in `instructions` ([#22716](https://github.com/can1357/oh-my-pi/pull/22716) by [@TatsukiMeng](https://github.com/TatsukiMeng))
- See each turn's time, tokens and cost under the answer that ends it in the terminal UI too (`4.0s · 3K tok · $0.02 this turn`), the same line Tern shows.
- Pick what usage lines show with `display.usage.items`: turn time, tokens and cost under a turn's last answer (the default), and each request's time, Δ, duration, input, output, cache, time to first token, speed and cost under it. Turn them all off with `display.usage.enabled`.

### Changed

- `display.usage.items` replaces `display.showTokenUsage` and `display.showTurnTime`; your existing values carry over. Usage Items is hidden in settings while Usage Lines is off.
- In Tern, `/tan` shows its card as soon as you send it, with animated dots until the tangent is named, instead of "Naming background tan…" and "Dispatched background tan …" lines in chat.
- `omp usage` and `/usage` now show one Google AI Ultra monthly allowance and list each model's share below it. The status line shows the account total.
- `/fast` and `/ultrafast` autocomplete now indicate when the current model has no matching speed tier
- Switching models with `/switch` or Alt+P now applies immediately, even when the context exceeds the new model's window. Compaction runs before your next message, starting with spotlight → shake (even below the idle compaction threshold when the new model would compact anyway), and you can dismiss it from the composer. Cancelling compaction no longer cancels the switch.
- In a terminal ask form, PgUp/PgDn now page through a question taller than the card before moving to the previous or next question ([#22645](https://github.com/can1357/oh-my-pi/pull/22645) by [@RiriAgent](https://github.com/RiriAgent)).
- The mouse wheel over a terminal ask form now scrolls a question taller than the card, then the transcript once the question's edge is reached ([#22646](https://github.com/can1357/oh-my-pi/pull/22646) by [@RiriAgent](https://github.com/RiriAgent)).

### Fixed

- The Agent Hub transcript viewer shows a duration for turns started by a `/skill:` or collab prompt.
- Codex request usage rows now count orchestration tokens, so their input, output and cache add up to the turn's totals and match its cost.
- Returning to an idle session or subagent view no longer times its next run without a prompt from the earlier prompt.
- Typing into a cold session no longer offers or starts Spotlight compaction for a Stencil account whose Spotlight access is unconfirmed: the pending-compaction chip shows the next method while omp checks access, then switches to Spotlight once access is confirmed
- <kbd>Home</kbd>/<kbd>End</kbd> in the Agent Hub now select the first/last agent in the roster and the first/last row in Activity ([#22675](https://github.com/can1357/oh-my-pi/issues/22675))
- Launches with `--append-system-prompt`, which Tern passes to every omp it starts, show the first frame right away instead of ~300 ms later
- ACP `tool_call` locations for edits carry the first changed line, so hosts such as Zed follow the edit instead of reopening the file at its first line ([#22551](https://github.com/can1357/oh-my-pi/pull/22551) by [@brainrake](https://github.com/brainrake))
- Magic keywords in a `/skill:` draft now glow in the sent skill card, as they do in a user bubble ([#22575](https://github.com/can1357/oh-my-pi/issues/22575)).
- A bash result saved to the session file no longer keeps the arguments of the programs the command started, so a token passed as `curl -H "Authorization: Bearer $(secret-tool lookup …)"` stays out of it, as other expanded values already did ([#22555](https://github.com/can1357/oh-my-pi/pull/22555) by [@tenko-labs](https://github.com/tenko-labs))
- HTML session exports now show text and images in skill prompts and other custom messages instead of raw JSON ([#22628](https://github.com/can1357/oh-my-pi/pull/22628) by [@Epiphany-Leave](https://github.com/Epiphany-Leave)).
- On Windows, `omp plugin marketplace add` and `update` of a git marketplace no longer fail with `EPERM` while antivirus software scans the fresh clone ([#22661](https://github.com/can1357/oh-my-pi/pull/22661) by [@coconutbird](https://github.com/coconutbird)).
- `omp -p` runs whose subagents ran on worker threads no longer exit with code 1 and "the event loop drained while it was still pending" while the last subagent session shuts down ([#22629](https://github.com/can1357/oh-my-pi/pull/22629) by [@Dangerboi](https://github.com/Dangerboi))
- A printed `tab.observe()` element now lists its states right after its role (`[5] checkbox checked=false "…"`), so the output's column cap cuts a paragraph-long label before a checkbox's `checked=false` ([#22652](https://github.com/can1357/oh-my-pi/pull/22652) by [@will-bogusz](https://github.com/will-bogusz))
- A Chromium the browser tool starts from an `app` executable path on omp's own profile now has printing off and no password-leak dialog, like managed Chromium ([#22653](https://github.com/can1357/oh-my-pi/pull/22653) by [@will-bogusz](https://github.com/will-bogusz))
- Thinking panels now hide placeholder-only reasoning, including `reasoning unavailable`, without hiding real thinking from the same reply.
- Idle compactions now show one expandable divider with the trigger and token counts, including when reopening older sessions.
- In Tern, consecutive reasoning summaries now share one timeline and timer instead of starting another “Thinking…” section.
- Shake no longer leaves `[shaken ~N tokens …]` placeholders inside past tool calls, which led models to repeat those calls with the placeholder as their input. A large tool input is now dropped together with its output, and sessions shaken by earlier versions show those inputs intact again.
- Fixed raw SSE diagnostics keeping large decoded stream chunks in memory through short captured lines and event names ([#22612](https://github.com/can1357/oh-my-pi/pull/22612) by [@brendangreenley](https://github.com/brendangreenley)).
- Waking a parked subagent in the same process no longer brings hidden skills back into its prompt ([#22610](https://github.com/can1357/oh-my-pi/pull/22610) by [@shgew](https://github.com/shgew)).
- `find` reserves time to verify matches when the keyword scan or ranking stalls, and checks the strongest candidates first ([#18335](https://github.com/can1357/oh-my-pi/issues/18335), [#18853](https://github.com/can1357/oh-my-pi/issues/18853), [#22613](https://github.com/can1357/oh-my-pi/pull/22613) by [@Dave3991](https://github.com/Dave3991)).
- Shake, spotlight, smolscan, and per-turn pruning now trim history behind an OpenAI remote compaction when the active model reads that history instead of replaying the remote compaction.
- MCP OAuth logins now request the scope named by the server's `WWW-Authenticate` challenge (such as `offline_access`) over the resource's `scopes_supported`, so the login can be refreshed ([#22631](https://github.com/can1357/oh-my-pi/pull/22631) by [@loup-peluso](https://github.com/loup-peluso)).
- `/ultrafast` and a configured `ultrafast` tier now fall back to Fast on models such as GPT-6.3 Astra. `/ultrafast` reports the fallback instead of saying Ultrafast is enabled.
- rejected `/fast` and `/ultrafast` commands now fail instead of reporting success to ACP hosts
- An MCP OAuth login that expired without a refresh token, or whose refresh its authorization server refused, is no longer sent: the server is connected without credentials and a warning names the reason and `/mcp reauth`; a server that then refuses reports the login as needing renewal ([#22633](https://github.com/can1357/oh-my-pi/pull/22633) by [@loup-peluso](https://github.com/loup-peluso)).
- Closing one session under a supervisor that kills its process tree (such as Paseo) no longer takes down the shared omp daemon that other sessions use, and closing a session after its daemon connection was lost no longer fails with "Session lease daemon connection was lost" ([#22618](https://github.com/can1357/oh-my-pi/issues/22618))
- Removed `KEY=value` environment-assignment guessing from pasted secret detection; pasting now flags only known credential patterns, connection-URL passwords, and standalone high-entropy tokens.
- Tern shows compaction results once, on the token divider. Model switches, speed changes, tool toggles and settings saves no longer repeat what’s on screen. Command output and warnings stay readable in chat.
- Terminal program status (OSC 7501) and the title now report `working` as soon as you submit a prompt, instead of after its preparation finishes, and return to `idle` if the prompt is cancelled or fails before the turn starts ([#22637](https://github.com/can1357/oh-my-pi/issues/22637)).
- Provider warnings from a subagent’s task completion probe now identify the subagent’s session instead of its parent’s ([#22609](https://github.com/can1357/oh-my-pi/pull/22609) by [@shgew](https://github.com/shgew)).
- An `eval` cell that moved to the background no longer keeps its spinner turning, and the terminal repainting, after the call returns; finished tool cards always draw still ([#22585](https://github.com/can1357/oh-my-pi/pull/22585) by [@glowingsteam](https://github.com/glowingsteam)).
- Fixed queued ACP prompts hanging when their session is closed ([#22599](https://github.com/can1357/oh-my-pi/pull/22599) by [@jorgoose](https://github.com/jorgoose)).
- Fixed the status line usage segment staying blank on an idle session after switching model or account while a usage fetch was still running, until the next event or usage poll (none with `usage.refreshInterval` off) ([#22596](https://github.com/can1357/oh-my-pi/pull/22596) by [@jorgoose](https://github.com/jorgoose))
- Fixed a hidden goal-continuation turn sometimes starting while the exit prompt asks whether to remove this session's worktrees, writing into a worktree about to be removed ([#22597](https://github.com/can1357/oh-my-pi/pull/22597) by [@jorgoose](https://github.com/jorgoose))
- Fixed background `/compact handoff` summaries being discarded when threshold auto-compaction starts during generation ([#22600](https://github.com/can1357/oh-my-pi/pull/22600) by [@jorgoose](https://github.com/jorgoose)).
- Fixed an abort during the short delay before a TTSR retry leaving the TTSR abort flag set, so a later unrelated abort was treated as a silent TTSR rewind ([#22601](https://github.com/can1357/oh-my-pi/pull/22601) by [@jorgoose](https://github.com/jorgoose))
- A running session now uses an MCP OAuth login stored by another omp process (for example `/mcp reauth` in another terminal) on its next connect, instead of connecting without an `Authorization` header until it restarts ([#22632](https://github.com/can1357/oh-my-pi/pull/22632) by [@loup-peluso](https://github.com/loup-peluso)).
- ACP sessions now pick up rule and context-file edits made while `omp acp` runs; each `session/new`, `session/load` and `session/fork` reads them from disk ([#22627](https://github.com/can1357/oh-my-pi/pull/22627) by [@nick-maderight](https://github.com/nick-maderight))
- A session no longer keeps running after the `yield` that completes a workpool batch: it ends the run, as the task executor already did ([#22554](https://github.com/can1357/oh-my-pi/pull/22554) by [@Dangerboi](https://github.com/Dangerboi))
- In `/btw` questions and follow-ups, you can see pasted images instead of raw attachment tags and local file paths ([#22724](https://github.com/can1357/oh-my-pi/pull/22724) by [@wolfiesch](https://github.com/wolfiesch))

### Removed

- Removed the `read` tool's `rev` parameter; read files at a revision with `git://show/<rev>:<path>` instead.
- `/fast` and `/ultrafast` now update the model indicator in Tern without a redundant popup. Unsupported speeds show a warning instead, with `/fast on` suggested when available.
- Charts and SVG figures now draw their six series colors (`--c1`…`--c6`) distinct in every theme; in themes such as `mahogany` and `onyx` the first two series of a stacked bar no longer share one color ([#22605](https://github.com/can1357/oh-my-pi/issues/22605))

## [19.5.1] - 2026-12-11

### Added

- Added the CoralBricks subscription provider (`coralbricks-subscription`) for DeepSeek V4.1 Flash Value, DeepSeek V4.1 Flash Abliterated, and Amazon Ergo 1.0 Value. Its one-at-a-time plan limit defaults per subscription credential across omp processes in a config root, best-effort when the shared slot broker is unavailable ([#22493](https://github.com/can1357/oh-my-pi/pull/22493) by [@iamtimmy](https://github.com/iamtimmy))
- Use `omp -p --output-schema <json|path>` to return a schema-valid result from a headless run, even with `--no-tools`. Text mode prints only the result JSON. Validation is strict by default; use `--output-schema-mode permissive` to opt out of strict mode. The run exits with code 4 if it produces no valid result ([#22397](https://github.com/can1357/oh-my-pi/pull/22397) by [@Dangerboi](https://github.com/Dangerboi)).
- Press Escape before a turn produces any output to withdraw it and restore the prompt to the editor without leaving an empty interrupted turn.
- Large `read` results on Google AI Ultra Gemini 4 Carbon now use Snapcompact frames on the direct Google Interactions endpoint when `snapcompact.toolResults` is enabled ([#22401](https://github.com/can1357/oh-my-pi/pull/22401) by [@will-bogusz](https://github.com/will-bogusz)).
- Set `mnemopi.denseMinCosine` to control the minimum cosine similarity for vector-only memory recall. It overrides both `MNEMOPI_DENSE_MIN_COSINE` and the model default ([#21805](https://github.com/can1357/oh-my-pi/issues/21805)).
- JavaScript eval cells can cancel individual tool calls with `tool.<name>(args, { signal })` without stopping the cell or its other calls. Cancellation also stops a running shell command, and an already-aborted signal prevents the call from starting ([#22369](https://github.com/can1357/oh-my-pi/pull/22369) by [@gregheerkens](https://github.com/gregheerkens)).
- Inspect repositories with `git://status`, `git://log`, and `git://` diff ranges (`..` and `...`), with `?stat=1` and `?path=` filters. Use `read` with `rev` to inspect files or directories at a Git revision without checking it out ([#22495](https://github.com/can1357/oh-my-pi/pull/22495) by [@asuffield](https://github.com/asuffield), [#22497](https://github.com/can1357/oh-my-pi/pull/22497) by [@asuffield](https://github.com/asuffield)).

### Changed

- The Max In-Flight Requests settings editor shows a provider's plan limit, refuses a value above it, and says that clearing your limit keeps the plan limit. Step summaries skip plan-capped providers the same way they skip providers you capped ([#22493](https://github.com/can1357/oh-my-pi/pull/22493) by [@iamtimmy](https://github.com/iamtimmy))
- Hashline edit errors show surrounding lines that can be used immediately to retry the edit. An edit header with no operations now lists the supported operation forms.
- `git://diff` and `git://commit` now preserve patches for large files and save patches larger than 64 KiB to `local://<N>.log` ([#22496](https://github.com/can1357/oh-my-pi/pull/22496) by [@asuffield](https://github.com/asuffield)).

### Fixed

- Separated the automatic thinking marker from the resolved thinking-level icon in the status line ([#22512](https://github.com/can1357/oh-my-pi/pull/22512) by [@akainth015](https://github.com/akainth015)).
- Corrected the environment variable guide: `PI_NO_SYNC_OUTPUT` disables synchronized terminal output only when set to `1`, and unused terminal flags are no longer listed ([#22538](https://github.com/can1357/oh-my-pi/pull/22538) by [@eggpeat](https://github.com/eggpeat)).
- When a response stream stalls, recovery now preserves text already shown and discards unfinished tool calls ([#22511](https://github.com/can1357/oh-my-pi/pull/22511) by [@yeongjunyoo](https://github.com/yeongjunyoo)).
- On macOS, Homebrew upgrades initiated by omp retain older versions to protect active sessions. Later upgrades try to remove unused versions according to Homebrew cleanup preferences. If cleanup is deferred, close sessions using older versions before running `brew cleanup can1357/tap/omp` ([#22529](https://github.com/can1357/oh-my-pi/pull/22529) by [@AbyssSkb](https://github.com/AbyssSkb)).
- The status line’s `cache_hit` rate now reflects only the main agent’s assistant turns since the most recent compaction or reset, excluding auxiliary and subagent calls ([#22366](https://github.com/can1357/oh-my-pi/issues/22366)).
- Headless runs with `-p --wait-async` now wait for shell jobs with a finite timeout so the model receives their results. Without the flag, those jobs remain observe-only ([#22422](https://github.com/can1357/oh-my-pi/issues/22422)).
- Observe-only background jobs no longer invalidate a subagent’s completed `yield`. Running-job notices now list only jobs that keep the run open ([#22457](https://github.com/can1357/oh-my-pi/pull/22457) by [@Dangerboi](https://github.com/Dangerboi)).
- Structured subagent reminders now identify the final chance to submit a complete `yield`, explain when workpool workers must return a keyed item, and clarify strict-mode requirements in task and `yield` retries ([#22456](https://github.com/can1357/oh-my-pi/pull/22456) by [@Dangerboi](https://github.com/Dangerboi)).
- When a subagent run reopens, newly yielded sections can replace its previous result. Finalizing without data no longer pulls in sections from before that finalization ([#22458](https://github.com/can1357/oh-my-pi/pull/22458) by [@Dangerboi](https://github.com/Dangerboi)).
- The setting to hide thinking blocks now also hides them while responses stream ([#22414](https://github.com/can1357/oh-my-pi/issues/22414)).
- Session titles made from leaked model control tokens are discarded and regenerated on the next turn ([#22502](https://github.com/can1357/oh-my-pi/pull/22502) by [@Xytronix](https://github.com/Xytronix)).
- URL reads no longer launch a headless browser when `browser.enabled` is off ([#22403](https://github.com/can1357/oh-my-pi/issues/22403), [#22427](https://github.com/can1357/oh-my-pi/pull/22427) by [@Yahiro025](https://github.com/Yahiro025)).
- HTML session exports now show Python code and output in the transcript, with searchable code previews in the sidebar ([#22531](https://github.com/can1357/oh-my-pi/pull/22531) by [@Epiphany-Leave](https://github.com/Epiphany-Leave)).
- Non-interrupting stream rules now fire on retried tool calls when the original turn failed, such as after a rate limit ([#22484](https://github.com/can1357/oh-my-pi/pull/22484) by [@Xytronix](https://github.com/Xytronix)).
- `history://current` and `history://current/full` now honor `?detail=`, `?budget=`, and `?turns=` just like `history://<id>`. Invalid `?detail=` values now report the supported kinds and levels ([#22441](https://github.com/can1357/oh-my-pi/pull/22441) by [@wolfiesch](https://github.com/wolfiesch)).
- Experimental context rollover now preserves the original request alongside later user corrections and cancellations that are still in the retained conversation ([#22429](https://github.com/can1357/oh-my-pi/pull/22429) by [@vgy789](https://github.com/vgy789)).
- When a setting changes a tool’s parameters mid-session, the tool catalog in the system prompt now updates to match. This includes Gemini’s default configuration ([#22509](https://github.com/can1357/oh-my-pi/pull/22509) by [@Xytronix](https://github.com/Xytronix)).
- ACP sessions closed in plan mode now reopen in ACP with the model and effort used before planning. Opening the same session in the terminal UI resumes it in plan mode ([#22426](https://github.com/can1357/oh-my-pi/pull/22426) by [@antiquelooper](https://github.com/antiquelooper)).
- The task tool’s agent list now shows each agent’s configured model override or frontmatter model, including fallback candidates in order ([#22485](https://github.com/can1357/oh-my-pi/pull/22485) by [@Xytronix](https://github.com/Xytronix)).
- Switching models now respects the new model’s Snapcompact frame rules even when both models use the same primary frame size ([#22399](https://github.com/can1357/oh-my-pi/pull/22399) by [@will-bogusz](https://github.com/will-bogusz)).
- Structured subagent results preserve JSON-looking strings as written when the schema already accepts them ([#22397](https://github.com/can1357/oh-my-pi/pull/22397) by [@Dangerboi](https://github.com/Dangerboi)).
- The model frontier chart no longer plots TEE and Vertex AI MaaS routes as duplicate models. Workers and the main thread now report consistent intelligence and speed ratings when providers classify the same model ID differently ([#22431](https://github.com/can1357/oh-my-pi/pull/22431) by [@wolfiesch](https://github.com/wolfiesch)).
- Failed ACP `session/prompt` requests now include the provider’s error message, such as a usage-limit or invalid-model error ([#22407](https://github.com/can1357/oh-my-pi/issues/22407)).
- Approving a plan and compacting context now uses the model selected under “continue with” even when planning did not use a dedicated `plan` model ([#22392](https://github.com/can1357/oh-my-pi/issues/22392)).
- RPC `select` prompts for tool approvals now include `approval: true` so headless hosts can display them as permission requests ([#22046](https://github.com/can1357/oh-my-pi/issues/22046), [#22406](https://github.com/can1357/oh-my-pi/pull/22406) by [@sachinsingh018](https://github.com/sachinsingh018)).
- Hindsight now preserves the final turns when a session ends during a memory write and retries the save on the next start. `full-session` mode updates the existing session document, while `last-turn` mode saves the final turns separately ([#22024](https://github.com/can1357/oh-my-pi/issues/22024)).
- Sessions and advisors that switch to a fallback model during a long tool loop now return to the primary model on the next turn after its cooldown ends, without requiring a new prompt ([#22363](https://github.com/can1357/oh-my-pi/pull/22363) by [@sjawhar](https://github.com/sjawhar)).
- In Tern, pressing Escape twice opens rewind with the latest item selected, even if you quickly press Escape a third time.
- Saved `wait` results no longer include live bash widgets, which can contain text from intermediate pipes ([#22556](https://github.com/can1357/oh-my-pi/issues/22556)).
- Fixed first-turn memory auto-recall (Hindsight, Mnemopi) searching the injected skill instructions instead of what you typed after `/skill:<name>` ([#22543](https://github.com/can1357/oh-my-pi/issues/22543))

## [19.5.0] - 2026-12-11

### Breaking Changes

- Use `@int:` (Integrations) in place of `@mcp:` and rename the theme symbol `mention.mcp` to `mention.integration`.

### Added

- Select Computer use or Browser via `@computer`, `@browser`, or `@int:` and send your prompt to enable it for the session.
- Right-click a running or queued job in Tern’s working row to view its details or cancel it individually.
- Recover from repeated reasoning-only refusals by trying configured fallbacks, then retrying once at a lower reasoning effort when available, without sharing tool output with another model. The next tool round uses the original effort.
- Use `/handoff --local` to save a reviewable brief for a fresh session in the same workspace, even if the provider refuses or is offline. The brief includes the task, tool outcomes, and paths referenced by tool calls, but excludes assistant reasoning and raw tool output.
- Opt in to Save Refused Requests under Settings → Providers → Privacy (`providers.anthropic.dumpRefusals`) to save refused Claude requests and partial replies to `~/.omp/logs/http-400-requests/`. Each report shows response events in order, with timing and token counts; raw payloads are kept in a separate private log.
- Run slash commands and subcommands without sending your draft. Enter runs the selected command, and Tab completes a command name or runs the highlighted subcommand.
- Move a Tern session with the folder picker in the composer, which runs `/move` for the selected directory.
- Enable `providers.webSearchProviderChoice` to let the model select a configured search engine for each `web_search` call. If the selected engine fails, the call reports the failure instead of falling back ([#21775](https://github.com/can1357/oh-my-pi/pull/21775) by [@Xytronix](https://github.com/Xytronix)).
- Inspect the shared context given to newly spawned subagents by expanding it above their assignments.
- Follow running `/tan` tangents in live Tern cards without interrupting the main conversation. Cards show current activity, then the full report with duration, token usage, and cost. Click a card header to message the tangent directly; its reply appears in a separate card without waking the main agent.

### Changed

- Tern renders streamed images at their final size as soon as they appear and places consecutive images side by side.
- Prompt-cache warming now uses only known low-cost refreshes: first-party Anthropic pre-warming and one-token Amazon Bedrock Converse requests. OpenRouter, gateways and proxies, Factory Droid, and Bedrock’s Anthropic Messages routes let their caches expire instead. If an Anthropic endpoint rejects pre-warming, OMP stops refreshing rather than replaying the request.
- The `cache` indicator assumes a five-minute prompt-cache lifetime when the model declares none. For Claude subscriptions, `providers.anthropic.cacheKeepalive` is now on by default: while it keeps the cache warm, OMP skips its own refresh requests and does not compact on resume.
- Idle compaction (`compaction.idleEnabled`) is now on by default. After the prompt cache goes cold, sessions over 200K tokens compact before the next prompt using Spotlight, or shake if Spotlight is unavailable. Compaction labels identify the method and mark cold resumes with a snowflake or `[cold]` in ASCII. Disable idle compaction under Settings → Context → Idle Compaction.
- Removed the “Carry Foreign Reasoning to Claude” setting. Tool results no longer include notes from another model’s reasoning, and archived reasoning is excluded from Claude’s history and archive tools and from SDK profiler display snapshots. Saved transcripts and native reasoning replay are unchanged.
- Returning from a subagent updates only new or changed messages in the main transcript instead of redrawing the conversation.
- File mentions and path completion no longer suggest OS metadata files such as `.DS_Store`, AppleDouble sidecars, `Thumbs.db`, and `desktop.ini`.
- The default edit mode is now `sloppy`. Start edits with `@@:open path`; pair `@@:find` with `@@:rep` for one match or `@@:repn` for all matches, or use `@@:before` and `@@:after` to insert text. Edit bodies use raw source text; escape literal header lines with a leading backslash.
- Tern’s wait consoles show the current shell step, or the last completed step, instead of a clipped copy of the script.
- `/tan` output identifies tangents by name rather than job ID.
- Imports from Claude Code, Codex, and Antigravity display recorded calls as native OMP tool cards, with details such as exit codes, line numbers, and diffs. Imported plans become session todos, and Claude Code `!` commands appear as bash executions with their recorded output.
- Import pickers now work like `--resume`: they show sessions from the current folder by default, and Tab switches to sessions from all projects.
- `--from-codex` supports newer Codex sessions, including code-mode scripts displayed as `eval` cards and replies recorded only as turn items.
- Imported Codex and Claude Code sessions no longer display injected context and notifications as your prompts, but the model still receives them. Claude Code slash commands run with arguments are displayed as `/name args`.
- `/move` changes the directory of an empty session without adding a transcript notice.
- Tern and the terminal show readable summaries of eval helper calls, including targets, results, and errors. Tern also supports expandable result details and shows phases and agents the cell is waiting on.
- `omp mv` supports moves across filesystems and, with a compatible daemon, pauses and resumes live sessions at the new location without stopping their processes. Moves still work without daemon coordination.
- Install scripts and automatic WebKit installation verify Stencil’s signed release manifest and use its checksums to validate downloads. Install scripts now require `openssl` on macOS and Linux ([#22419](https://github.com/can1357/oh-my-pi/pull/22419) by [@H4vC](https://github.com/H4vC)).
- Search ranking, table charts, parallel-task planning, and memory recall use fewer input tokens in judge requests.
- The judgment cache uses about one-third as much disk space and retains the newest 10,000 answers per question across judge models. Existing caches migrate automatically in the background.
- The jobs sheet follows output redirected to a file or pipe. You can pin an output source from the menu and switch back with Follow live.
- Tern’s rewind page shows branch counts on the turns where conversations fork and lets you compare branches side by side. At a fork, Left and Right stay within its branches. Up and Down let you select individual messages, reasoning blocks, reply text, or tool calls; rewinding keeps the selected item and any corresponding tool results, while later content stays on the old branch.

### Fixed

- Rewind shows alternate branches even when a reminder or model change was recorded between turns.
- The browser side panel honors the installing OMP instance’s `PI_CONFIG_DIR`, `PI_NATIVES_DIR`, and `XDG_*_HOME` paths even when the browser starts without your shell profile. This preserves existing logins and prevents duplicate native add-ons that macOS may block ([#22524](https://github.com/can1357/oh-my-pi/issues/22524)).
- The model picker reports “pricing unknown” rather than “free” for Cursor models without a known rate ([#22528](https://github.com/can1357/oh-my-pi/issues/22528)).
- Unranked `find` matches preserve source indentation, including tabs when copying snippets in Tern.
- `--from-codex` imports compressed `.jsonl.zst` session logs.
- Manual and automatic shakes preserve the visible chat history while reducing the context sent to the model. Switching models checks whether compaction is needed before the next prompt, automatic compaction shows progress immediately, and repeated auto-shakes no longer briefly freeze the terminal.
- Local text prediction no longer crashes while compiling shaders on macOS 27.
- Failed requests show a single error in Tern, including when retries are exhausted.
- Backspace at the start of a Tern draft removes its `?`, `!`, or `$` mode chip.
- Table charts interpret scores such as `24/24` consistently even when row labels contain slashes, and no longer plot unrelated quantities on the same axis.
- On macOS, Antigravity CLI imports preserve session titles and hide auxiliary conversations even when `agy` is not running ([#22434](https://github.com/can1357/oh-my-pi/pull/22434) by [@wolfiesch](https://github.com/wolfiesch)).
- `omp mv` finishes in seconds rather than minutes on large session stores.
- Chat text preserves shell and template interpolations such as `${a}-${b}` instead of rendering them as math.
- Reduced UI stalls during model selection, request preparation with browser tools enabled, judge and background-job activity, and extension provider synchronization.
- Selecting a background job step that redirects output to a file shows the file’s live output instead of “No output yet.”
- Reduced UI stalls when checking long conversations for secrets or processing tool output with Spotlight.
- Fixed UI freezes when opening large sessions or resuming long sessions with background agents.
- OMP no longer freezes when another process locks the judgment cache.
- Syntax highlighting no longer freezes the UI on large Git diffs.
- `/force` reports when the current model cannot force a tool (including Claude Opus 5.5 and Sonnet 5.5), and eager todos use a reminder instead of claiming a forced call ([#22468](https://github.com/can1357/oh-my-pi/issues/22468)).
- On Windows, headed managed Chromium (`headed: true`) opens a visible desktop window instead of a hidden one ([#22459](https://github.com/can1357/oh-my-pi/issues/22459))

## [19.4.11] - 2026-12-10

### Breaking Changes

- A `disabledExtensions` list in a project config or a `--config` file now adds to the global list instead of replacing it, so an extension disabled globally stays disabled there unless that layer lists it in `enabledExtensions`; `disabledExtensions: []` still clears it ([#22389](https://github.com/can1357/oh-my-pi/pull/22389) by [@H4vC](https://github.com/H4vC))
- SDK: `cfgDisabledExtensions` is now the read-only effective list; write `cfgDisabledExtensionList` instead ([#22389](https://github.com/can1357/oh-my-pi/pull/22389) by [@H4vC](https://github.com/H4vC))

### Added

- Import Antigravity CLI (`agy`) conversations with `omp --from-agy` or `/resume @agy`: prompts, replies, thinking, tool calls with their results, images, agy's compactions, and the agy model and effort carry over ([#22386](https://github.com/can1357/oh-my-pi/pull/22386), with [#21005](https://github.com/can1357/oh-my-pi/pull/21005) by [@wtfsayo](https://github.com/wtfsayo))
- Caption each tool-calling step in one plain-English line above its usage metrics with `display.stepSummaries`, written by the `tiny` model role from the step's text, tool calls, and results ([#17456](https://github.com/can1357/oh-my-pi/pull/17456) by [@wolfiesch](https://github.com/wolfiesch))
- `enabledExtensions` setting: keeps an extension on even where another config layer disables it, e.g. a project re-enabling a global disable ([#22389](https://github.com/can1357/oh-my-pi/pull/22389) by [@H4vC](https://github.com/H4vC))

### Changed

- `omp update`, auto-update and the update notice install only builds whose signed build manifest verifies against Stencil's release key, taking the file's size and checksum from that manifest; a build without one is refused ([#22420](https://github.com/can1357/oh-my-pi/pull/22420) by [@H4vC](https://github.com/H4vC))
- `omp update --force` no longer downgrades to an older build than the one running ([#22420](https://github.com/can1357/oh-my-pi/pull/22420) by [@H4vC](https://github.com/H4vC))

### Fixed

- `/tree` (entry list and Branches graph), `/rewind` and `/resume` no longer grow one lane or nesting level per rewind: side branches close before the line they left continues at its own depth, and graphs or `/rewind` branch columns wider than the sheet show the ones around the selection with the rest behind `…`
- `/fork` inside Tern during a session's first turn opens the fork in a new pane instead of aborting the turn and forking in place; `/fork pane|window` in a multiplexer no longer launches the fork on a session file that was not written yet
- Local ONNX title models (e.g. LFM2.5 230M) load again instead of failing with `Cannot access 'worker' before initialization` (shown minified as `'l'` in release builds)
- `/extensions` no longer copies a project's `disabledExtensions` into the global config when an item is toggled; an item another config layer disables or re-enables shows why its switch is blocked instead of silently doing nothing ([#22389](https://github.com/can1357/oh-my-pi/pull/22389) by [@H4vC](https://github.com/H4vC))
- Fixed images and charts in Windows Terminal looking squashed and blurry when the profile sets a custom cell width or height (`font.cellWidth` / `font.cellHeight`); `/debug` terminal info shows the cell size images are laid out in ([#22385](https://github.com/can1357/oh-my-pi/pull/22385) by [@nszceta](https://github.com/nszceta)).

## [19.4.10] - 2026-12-09

### Breaking Changes

- The Bash tool no longer accepts `async`. Use `cmd &` to return immediately; `notify` watches output without backgrounding the command. Bash and eval now share a 60-second foreground window, and `async.enabled`, `bash.autoBackground.*`, and `eval.autoBackground.*` have been removed.
- The `bash.reapBackground` setting has been removed. Interactive sessions stop unregistered shell children at session end, even with `nohup`. Non-interactive sessions do not clean up external children or expose `o2ctl services`; work inside the embedded shell still ends with the host.
- Extension widgets and `onTerminalInput` listeners are scoped to a conversation. Register them again in `session_switch` when `/new`, `/resume`, `ctx.newSession`, or `ctx.switchSession` changes conversations. Forks, branches, and cancelled switches keep existing registrations ([#22277](https://github.com/can1357/oh-my-pi/pull/22277) by [@asuffield](https://github.com/asuffield)).

### Added

- Added `task.agentCacheRetentionOverrides` to set `providers.cacheRetention` per spawned agent by exact name (for example `reviewer: short` while the main session stays on `auto`); the entry also covers that agent's cache warming and cold revive, and is not inherited by its own children ([#22154](https://github.com/can1357/oh-my-pi/pull/22154) by [@ZiwayZhao](https://github.com/ZiwayZhao))
- Added `composer.predictionTimeoutMs` (default 15000): how long a composer prediction may take before it is abandoned, for slow providers where the built-in 15 seconds was too short ([#22244](https://github.com/can1357/oh-my-pi/issues/22244), [#22337](https://github.com/can1357/oh-my-pi/pull/22337) by [@thekitaev](https://github.com/thekitaev))
- Import a saved Claude Code conversation into a specific checkout without starting a model turn with `omp session import-claude <transcript.jsonl> --cwd <dir>` ([#22184](https://github.com/can1357/oh-my-pi/pull/22184) by [@redfellow](https://github.com/redfellow)).
- Added the `browser.relayBrowser` setting: `omp browser-relay install` and `chill` act on the browser it names instead of always on Google Chrome, and Helium joins the supported browsers ([#22311](https://github.com/can1357/oh-my-pi/pull/22311) by [@peterrauscher](https://github.com/peterrauscher))
- Added `hindsight.conversationTags` to label synced Hindsight conversations without changing manual memory writes or recall ([#22282](https://github.com/can1357/oh-my-pi/pull/22282) by [@jerviscui](https://github.com/jerviscui)).
- Added `task.maxIdleAgents` to limit how many finished subagents stay in memory. The default is 16; older idle agents are parked and restored when messaged. Set it to `0` to remove the limit.
- RPC sessions emit `advisor_catchup_start` with advisor names and `advisor_catchup_end` when a turn boundary waits for advisor review.
- Enable `dev.perfSampling` (off by default) to capture CPU hotspots and event-loop stalls during agent runs. Use `/perf [days]` to inspect the results, with charts in Tern.
- Background shell commands started with `&`, including `nohup` or `disown`, get job IDs. Use `wait` for completion and new output, or browse and search `proc://` for job status and output streams ([#22315](https://github.com/can1357/oh-my-pi/pull/22315) by [@alphastorm](https://github.com/alphastorm)).
- `tab.waitForText` accepts regular expressions against rendered page or selector text, and `tab.goto` accepts URLs relative to the current page.
- `pi.registerProvider` accepts a `credentials` source for externally refreshed OAuth logins alongside locally stored accounts.
- Set `statusLine.segmentOptions.path.truncate` to `end` to keep the beginning of a shortened path. The default, `start`, still keeps the end ([#22152](https://github.com/can1357/oh-my-pi/pull/22152) by [@ZiwayZhao](https://github.com/ZiwayZhao)).
- `web_search` supports Google Search grounding with a Google AI Ultra login (`google-ai-ultra`).
- `omp collab list --json` reports `inputKind` (`approval`, `ask`, or `dialog`) while the host is waiting for input ([#22028](https://github.com/can1357/oh-my-pi/pull/22028) by [@alphastorm](https://github.com/alphastorm)).
- `generate_image` can use an Antigravity CLI login as a fallback after API-key image providers.
- ACP clients receive live notifications when automatic model retries start and end ([#21955](https://github.com/can1357/oh-my-pi/issues/21955), [#22172](https://github.com/can1357/oh-my-pi/pull/22172) by [@wufei-png](https://github.com/wufei-png)).
- Added `omp spot` to rank and highlight lines in a file or piped input using Stencil Spotlight. Use `--query` to rank for a goal, `--json` for raw scores, and `--name` to label input.
- Added `omp render-system` to inspect the system prompt for a fresh session or pipe it into `omp spot`. It supports print mode, model and template selection, context exclusions, and viewing individual or all tool prompts.
- Added `omp mv --virtual` to transfer sessions, prompt history, and recaps after moving a project directory yourself. Existing sessions at the destination are preserved.

### Changed

- In ask swipe decks, use `↑` or `k` to attach a note to a card, `s` to skip, and `↓` to revisit the previous card without losing its answer. Tern also lets you preview cards by hovering over the navigation dots and jump to them by clicking.
- `/shake` elision and shake or Spotlight compaction now move older thinking blocks to the `local://` spill while preserving recent thinking and blocks the provider replays natively.
- Running Bash and eval jobs show their latest output and elapsed time below the working row. In supported Tern versions, click a row or use `/jobs` to open the jobs sheet; the tray now shows only agents.
- Bash sets `PYTHONUNBUFFERED` only for the Python program it launches, not for other commands or that program’s children. Use `unset PYTHONUNBUFFERED` to disable it.
- `/compact` suggests `spotlight` only for Stencil accounts with confirmed access. Completion can check access once if it is unknown; OMP processes share the result, remembering access until login expires and refusals for six hours.
- Spotlight ranks long inputs without clipping individual lines, rejects requests over 32 MiB before upload, and lets `find` rank filenames beyond its initial shortlist.
- Spotlight groups repeated lines without hiding changed values and shows the full passage on a narrower follow-up, even when switching between `read` and Bash.
- Large arrays and deeply nested values in tool arguments and JSON results now use compact, indexed previews.
- Browser selector waits without an explicit timeout fail sooner when nothing matches. Browser errors identify obstructing elements when applicable and suggest `waitUntil: "domcontentloaded"` when a page never finishes loading.
- `/modelpreset` opens on the active preset and filters as you type ([#22210](https://github.com/can1357/oh-my-pi/issues/22210)).
- `/annotate` on a local file inserts only `path:line — note` entries instead of the full file ([#22158](https://github.com/can1357/oh-my-pi/issues/22158)).
- `/session` counts provider calls even when the provider reports no token usage ([#22200](https://github.com/can1357/oh-my-pi/issues/22200)).
- Mounted tool commands accept `--help` alongside invocation arguments, space-separated boolean values such as `--comments false`, and JSON objects for map parameters ([#22234](https://github.com/can1357/oh-my-pi/issues/22234), [#22307](https://github.com/can1357/oh-my-pi/issues/22307)).
- Mounted extension commands can receive the current shell directory through parameters marked `"x-omp-path": "cwd"` and exempt remote paths from local checks with `"x-omp-path": false` ([#22234](https://github.com/can1357/oh-my-pi/issues/22234)).
- `omp size-bench` runs all models concurrently by default; use `--par` to limit concurrency.
- Prewalk lets the planning model inspect the code before asking for a plan, including on `/prewalk restart` and automatic prewalk runs.

### Fixed

- Fixed extension `mode_changed` handlers getting `busy` from `ctx.sessionModes.set()` when a resumed session restores a saved mode
- Fixed `ctx.sessionModes` being exposed to extension handlers serving an advisor; it is now `undefined` there, as documented for subagents
- Fixed cache warming refreshing too late, or after the entry expired, when a response reported a different cache retention tier than assumed at send ([#22273](https://github.com/can1357/oh-my-pi/issues/22273), [#22356](https://github.com/can1357/oh-my-pi/pull/22356) by [@koeria](https://github.com/koeria))
- Secret placeholders minted earlier in a session keep resolving in tool arguments after `secrets.enabled` is switched off and after `branch`, `fork` or a `/btw` branch, instead of reaching the shell raw, where `$$` expanded to its PID ([#22257](https://github.com/can1357/oh-my-pi/pull/22257) by [@harshaygadekar](https://github.com/harshaygadekar))
- The subagents dock nests subagents under the agent that spawned them, showing each child by its own name and keeping a dim placeholder row for a parent that has already finished ([#22181](https://github.com/can1357/oh-my-pi/pull/22181) by [@Serein-Zhang](https://github.com/Serein-Zhang))
- `omp --restore` and `/restart` no longer fail a workpool worker cut off in its second or later batch with `schema_violation: missing required fields` naming its first batch's items; the restored batch is checked against its own items ([#22352](https://github.com/can1357/oh-my-pi/pull/22352) by [@joswha](https://github.com/joswha))
- A woken subagent that yielded while its own background job still ran, then answered the job's outcome without yielding again, no longer publishes that outdated `yield` as its result: `agent://<id>` keeps its last accepted result ([#22353](https://github.com/can1357/oh-my-pi/pull/22353) by [@joswha](https://github.com/joswha))
- `/skill:` chips whose `SKILL.md` path contains Markdown-sensitive characters such as `@` keep their link and color instead of rendering the path fragment ([#22350](https://github.com/can1357/oh-my-pi/pull/22350) by [@nurseiit](https://github.com/nurseiit))
- A subagent that answers a message or a typed prompt after it has finished, without a new `yield` or final text, no longer shows as failed in the tray and fleet receipts (which offered Retry) while its answer reached the waker; such a turn fails only on an error, an abort, an unanswered tool result or a finalize throw ([#22348](https://github.com/can1357/oh-my-pi/pull/22348) by [@joswha](https://github.com/joswha))
- Fixed background `task` subagents staying marked as running when cancelled before execution or when result finalization fails ([#22205](https://github.com/can1357/oh-my-pi/pull/22205) by [@asuffield](https://github.com/asuffield)).
- Extensions importing `@oh-my-pi/pi-coding-agent/cli-commands` resolve it from a compiled binary: the subpath is now an explicit export, so the bundled registry carries a loader for it ([#22254](https://github.com/can1357/oh-my-pi/issues/22254), [#22279](https://github.com/can1357/oh-my-pi/pull/22279) by [@koeria](https://github.com/koeria))
- Codex and Kiro accounts added after model discovery now participate in load balancing and are eligible for `/ultrafast` when their plan supports it.
- `omp git` AI staging includes imports and callers required by selected changes and stages new files before applying hunks ([#22186](https://github.com/can1357/oh-my-pi/pull/22186) by [@MonsieurBarti](https://github.com/MonsieurBarti)).
- Dropping a video into an `ask` free-text field inserts its path instead of freezing the form.
- Long sessions no longer accumulate memory with each compaction. Older content remains available in the session tree, exports, and history.
- Bash and eval operations that change many files now cap the number and size of diff cards and summarize the remaining changes.
- Turns no longer remain stuck waiting for background work after the last result settles or while an independent `/tan` is running.
- Fixed Windows live dictation failing with `LoadLibrary failed` when the voice activity detector loaded before a cached Whisper model ([#22342](https://github.com/can1357/oh-my-pi/issues/22342)).
- `/tan` no longer creates an assignment todo it cannot complete when the `todo` tool is unavailable.
- The working row now shows advisor review instead of a finished tool and no longer sticks after a cancelled `/skill:` command or disappears after maintenance ([#20313](https://github.com/can1357/oh-my-pi/issues/20313), [#22277](https://github.com/can1357/oh-my-pi/pull/22277) by [@asuffield](https://github.com/asuffield)).
- EPUB, PowerPoint, and Excel conversion preserves numeric-looking text and identifies the archive member containing malformed XML.
- Terminal hyperlinks retain their labels without exposing hidden URLs in session titles or plain-text previews.
- SDK task, Vibe, and extension subagents now use the parent session’s custom storage so their transcripts survive restarts ([#22327](https://github.com/can1357/oh-my-pi/issues/22327)).
- Prewalk no longer loops on read-only tasks and makes the `todo` tool available for planning even when `todo.enabled` is off, until `/new` ([#22247](https://github.com/can1357/oh-my-pi/pull/22247) by [@flyzstu](https://github.com/flyzstu)).
- Streaming replies appear below preceding extension messages, hook messages, file mentions, and IRC cards in the correct order ([#22245](https://github.com/can1357/oh-my-pi/pull/22245) by [@YibaiMeng](https://github.com/YibaiMeng)).
- Detached child processes are no longer reported as leftovers while their background job is still running.
- CPU profiles and `.cpuprofile` summaries redact regular expression sources that could contain secrets.
- Eval preserves printed lines that mix structured values and text, renders repeated prints consistently, and displays more than 16 structured results per cell.
- Session mentions display conversation titles, and `@` completion finds running sessions across projects.
- Failed turns are saved and emit `message_end` even if session bookkeeping fails. ACP and logs distinguish agent failures from provider failures.
- Tern selects the first visible match rather than a hidden duplicate. Browser uploads support file inputs hidden behind styled controls, and `tab.scrollIntoView` reaches elements inside nested scroll containers.
- Browser screenshots handle pages that have not yet rendered a frame. In `tab.run`, `page.screenshot({ path })` saves files on WebKit and cmux and reports unsupported options by name ([#22317](https://github.com/can1357/oh-my-pi/pull/22317) by [@alphastorm](https://github.com/alphastorm)).
- Python programs launched by Bash no longer see OMP’s internal hook module, and relative interpreter paths such as `.venv/bin/python` use the intended virtual environment ([#22309](https://github.com/can1357/oh-my-pi/issues/22309), [#22316](https://github.com/can1357/oh-my-pi/pull/22316) by [@alphastorm](https://github.com/alphastorm)).
- `/login` shows the full, copyable sign-in URL for grouped providers when the dialog has room ([#22303](https://github.com/can1357/oh-my-pi/pull/22303) by [@koeria](https://github.com/koeria)).
- `git worktree add -b` no longer creates a Write card or `/commit` entry for every checked-out file ([#22291](https://github.com/can1357/oh-my-pi/issues/22291)).
- Pressing Enter again on an empty composer no longer cancels a queued message that is already being sent after an interrupt.
- The connection line appears when switching to an agent with a waiting or stalled request, counts SSE keep-alives as pings, and preserves the silence notice when a stream goes quiet after replying.
- Spotlight reports proxy and Cloudflare errors concisely, including the Cloudflare ray ID when available, instead of dumping HTML.
- Debug commands and reports now cover live subagents and advisors, including provider requests and streams, without hanging on unresponsive workers. The raw stream viewer and F5 restart follow the viewed agent.
- Collab guests no longer retain stale retry, compaction, or terminal progress indicators after the host goes idle or they leave the room. Guests with write access can review and approve submitted plans without returning to the terminal ([#22275](https://github.com/can1357/oh-my-pi/pull/22275) by [@asuffield](https://github.com/asuffield), [#22029](https://github.com/can1357/oh-my-pi/pull/22029) by [@alphastorm](https://github.com/alphastorm)).
- Subagent and speculative compaction indicators stop when work finishes. Compaction rows retain their label and elapsed time when you switch focus ([#22274](https://github.com/can1357/oh-my-pi/pull/22274) by [@asuffield](https://github.com/asuffield), [#22204](https://github.com/can1357/oh-my-pi/pull/22204) by [@asuffield](https://github.com/asuffield)).
- Terminal title and progress indicators clear on startup failure and shutdown and reflect main-session work even when a subagent is focused. Menus you open yourself no longer trigger waiting-for-input alerts ([#22276](https://github.com/can1357/oh-my-pi/pull/22276) by [@asuffield](https://github.com/asuffield)).
- Selective commits handle very large files without stack overflows and work in reftable repositories. Old drafts expire once their combined file text exceeds 32 million characters, while the newest draft stays available ([#22238](https://github.com/can1357/oh-my-pi/issues/22238)).
- Named Bash services use the requesting project’s `.env` rather than the project that started the shared daemon. The daemon now honors `OMP_DAEMON_IDLE_GRACE_MS` ([#22264](https://github.com/can1357/oh-my-pi/issues/22264)).
- Cursor native edits can write to internal URLs such as `local://` ([#22146](https://github.com/can1357/oh-my-pi/pull/22146) by [@eggpeat](https://github.com/eggpeat)).
- ACP `session/cancel` sends terminal `failed` updates for open tool calls so client cards stop spinning ([#22194](https://github.com/can1357/oh-my-pi/pull/22194) by [@asuffield](https://github.com/asuffield)).
- Progress indicators clear when MCP connections, model downloads, `/cleanse`, or login stop progressing. Cancelled tool cards and historical or evicted job replays no longer show live animations or timers ([#22202](https://github.com/can1357/oh-my-pi/pull/22202) by [@asuffield](https://github.com/asuffield), [#22201](https://github.com/can1357/oh-my-pi/pull/22201) by [@asuffield](https://github.com/asuffield), [#22206](https://github.com/can1357/oh-my-pi/pull/22206) by [@asuffield](https://github.com/asuffield)).
- Closing OMP no longer interrupts SSH commands another session is running over a shared connection ([#22256](https://github.com/can1357/oh-my-pi/pull/22256) by [@4evy](https://github.com/4evy)).
- Cancelling an automatic retry stops pending and in-flight attempts and clears the retry indicator. One Esc is enough, with confirmation when `input.confirmInterrupt` is enabled. Model fallback runs once quota retries are exhausted ([#22136](https://github.com/can1357/oh-my-pi/pull/22136) by [@dagurval](https://github.com/dagurval)).
- Tools in the same message wait for preceding `local://` writes, so `propose` reviews the plan just written instead of an older version ([#22180](https://github.com/can1357/oh-my-pi/issues/22180)).
- Resuming a session file from a named profile selects that profile and rejects a conflicting `--profile` ([#22120](https://github.com/can1357/oh-my-pi/issues/22120)).
- Custom `SYSTEM.md` content is separated from appended skills, rules, and secret placeholders by a blank line ([#22208](https://github.com/can1357/oh-my-pi/issues/22208)).
- `git://` reads and completions, plus unqualified `issue://`, `pr://`, and `mr://` reads, use the session’s active child checkout ([#22318](https://github.com/can1357/oh-my-pi/pull/22318) by [@alphastorm](https://github.com/alphastorm)).
- Tool approval prompts pause the Bash timeout while you decide and close when the run ends. You can navigate and confirm approval choices while composing a draft; confirming Deny still sends the draft as steering input ([#22214](https://github.com/can1357/oh-my-pi/issues/22214), [#22074](https://github.com/can1357/oh-my-pi/issues/22074), [#22171](https://github.com/can1357/oh-my-pi/pull/22171) by [@koeria](https://github.com/koeria)).
- `/settings` and `/model` update immediately even when the main config file is also listed in `PI_CONFIG_FILES` or `--config` ([#22221](https://github.com/can1357/oh-my-pi/issues/22221)).
- `read` correctly reports login and bot-check pages instead of treating successful HTTP responses as failed fetches ([#22236](https://github.com/can1357/oh-my-pi/issues/22236)).
- `glob` preserves the search path when the separate `pattern` is empty or whitespace-only ([#22232](https://github.com/can1357/oh-my-pi/pull/22232) by [@eggpeat](https://github.com/eggpeat)).
- ACP clients restore saved plain-text user, developer, and custom messages when loading sessions ([#22225](https://github.com/can1357/oh-my-pi/pull/22225) by [@sjawhar](https://github.com/sjawhar)).
- `/loop` waits until the composer is empty rather than replacing an unsent draft ([#22216](https://github.com/can1357/oh-my-pi/pull/22216) by [@Quentin-M](https://github.com/Quentin-M)).
- The status line’s `cache` marker turns cold when the prompt cache expires, even without a `time` segment ([#22211](https://github.com/can1357/oh-my-pi/issues/22211)).
- If an active session transcript is deleted externally, the next save recreates the full transcript ([#22160](https://github.com/can1357/oh-my-pi/pull/22160) by [@itsvedantkumar](https://github.com/itsvedantkumar)).
- Starting or resuming a session no longer hangs on an unresponsive network mount; repository lookup times out after five seconds ([#22147](https://github.com/can1357/oh-my-pi/pull/22147) by [@yigithanyigit](https://github.com/yigithanyigit)).
- Redis session storage lists only its own sessions when its key prefix contains wildcard characters or backslashes ([#22263](https://github.com/can1357/oh-my-pi/pull/22263) by [@sjawhar](https://github.com/sjawhar)).
- `omp size-bench` gives models that reason despite disabled reasoning enough room to answer and marks truncated non-answers as unscored.
- Anthropic remote compaction preserves retained tool results in summaries when an extension adds messages through a `context` hook ([#22308](https://github.com/can1357/oh-my-pi/issues/22308)).
- `edit.autoRepair` no longer overwrites concurrent saves. Auto-repair and magic edits also omit prompt and reply contents from `model_usage.completion` entries ([#22270](https://github.com/can1357/oh-my-pi/pull/22270) by [@asuffield](https://github.com/asuffield)).

## [19.4.9] - 2026-12-08

### Breaking Changes

- Removed the `encourageEdits` setting. The agent is now always instructed to use `edit` for individual file edits rather than Python scripts run through `bash`; `sed` and `perl` remain allowed.

### Added

- Paste images into ask form text fields, Other answers and option notes. Tern and the TUI show them as colored image chips you can move across or delete in one keystroke.
- `python` commands in the bash tool start in a few milliseconds: the shell hands each one to an interpreter it started in advance, with common standard modules already imported, and every command still runs in a process of its own; `PI_DISABLE_WARM_PYTHON=1` opts a command out.
- The Work Tape breaks a `bash` call or job down into the programs its run started, with each one's command, timing and exit, and names a call that ran several programs by them (`Bash rg · sed · python3`) instead of its raw script.
- Extensions can run their own work as background jobs with `ctx.startAsyncJob()`: the agent can `wait` on them, see them in the job list, cancel them, and receives their results like native background jobs ([#20785](https://github.com/can1357/oh-my-pi/pull/20785) by [@Xytronix](https://github.com/Xytronix)).
- Extensions can show agents they run elsewhere as subagents with `ctx.startAgent()`: they appear in the roster, Agent Hub and subagent HUD, `wait` and `cancel` work on them, peer messages and operator chat (Agent Hub, tray, collab, RPC `steer_subagent`) reach the extension, RPC `cancel_subagent` kills them, an optional `onFollowUp` runs further turns when they are messaged after finishing (until the extension calls `close()`), and their transcripts are readable through `agent://`, `history://` and RPC ([#20818](https://github.com/can1357/oh-my-pi/pull/20818) by [@Xytronix](https://github.com/Xytronix)).
- Auto-charts show daily counts spanning several weeks as a calendar heatmap, highlighting the busiest day and distinguishing missing days from zeroes.
- Mixed-unit comparison tables now draw as scorecards, with the original figures, separately scaled bars, and the best result marked for each measure with a known direction.
- Markdown tables that split a total across many categories can now draw a treemap, with tile area showing each category's share.
- Auto-charts show tradeoffs such as latency versus throughput with labeled points, logarithmic axes where useful, and notes for missing measurements.
- Transition tables now draw Sankey charts showing where counts or amounts flow between states.
- Added `task.agentMcp` to choose an agent's MCP servers from settings without unpacking it (e.g. `scout: none` keeps MCP tools away from the bundled scout) ([#8599](https://github.com/can1357/oh-my-pi/issues/8599)).
- Agent definitions accept `mcp:` to choose which MCP servers a subagent sees (`none`, or a list of server names); tools, instructions and resources of other servers are hidden from it and from the agents it spawns ([#8599](https://github.com/can1357/oh-my-pi/issues/8599)).
- Added `relocateForeignReasoning` (Model → Thinking, off by default) to keep code blocks and technical notes from other models' reasoning in their tool results after switching to Claude, instead of dropping that reasoning.
- `omp auth-gateway serve` accepts role selectors such as `@smol` as the request `model`, resolving to the first served model of the role's `modelRoles` value, then its `retry.fallbackChains` entry, else its built-in priority list.
- Added `task.pendingJobs` to choose what happens when a subagent finishes with background jobs still running: `handoff` (default) returns its result at once and passes its running bash jobs to the parent, naming them in the result; `block` keeps reminding the subagent to wait for or cancel its jobs before it may end a turn.
- A reply that shows no progress for twenty seconds now shows, next to a spinner, what its request is doing: waiting for a response, a provider retry counting down (`529 · retry 3/10 in 18s`), waiting for the first event, or how long no data has arrived. Expand it for the request id, timeline, event rate and retries, and (in Tern) to open the raw stream, copy diagnostics, or abort and retry.
- `/debug <tool>` runs a debug tool directly (`/debug raw-sse`, `/debug logs`, …), and the new `/debug request` follows the latest provider request live: its phase, timing, retries and response headers.
- Replies whose request was retried by the provider, went silent for a minute or more, or took a minute to its first token keep a note saying so; the turn's usage line hover shows the request's first-token time, duration and request id.
- The "Secret detected" prompt on paste now offers "Not a secret", which pastes the value as ordinary text; Esc still protects it for the session, and saving under a name is its own choice.
- `/secrets rm #<n>` removes a session-only secret, so its value is no longer hidden from the model.
- Paste images into `ask` form text fields, Other answers, and option notes. Tern and the TUI display them as chips you can navigate past or delete with one keystroke.
- Python commands in the `bash` tool now start in a few milliseconds while still running in separate processes. Set `PI_DISABLE_WARM_PYTHON=1` to opt out for a command.
- The Work Tape shows the command, timing, and exit status of each program started by a `bash` call or job. Calls that run multiple programs are labeled with their program names.
- Automatic table charts now include calendar heatmaps for daily counts, scorecards for mixed-unit comparisons, treemaps for shares of a total, scatter plots for tradeoffs, and Sankey diagrams for flows between states.
- Choose which MCP servers a subagent and its descendants can access with `mcp:` in the agent definition or `task.agentMcp` in settings. Specify a list of server names or `none`; excluded servers' tools, instructions, and resources are hidden ([#8599](https://github.com/can1357/oh-my-pi/issues/8599)).
- Enable `relocateForeignReasoning` under Model → Thinking to preserve code blocks and technical notes from another model's reasoning in tool results when switching to Claude. It is off by default.
- `omp auth-gateway serve` accepts role selectors such as `@smol` in the request's `model` field. It picks the first served model from the role's `modelRoles` setting, then its `retry.fallbackChains` entry, then its built-in priority list.
- Requests that show no progress for 20 seconds now display their status, including provider retry countdowns. Expand the status for diagnostics or use `/debug request` to follow the latest request live. Tern also lets you inspect the raw stream, copy diagnostics, or abort and retry. Replies retain a note about retries or delays of a minute or more, and the usage line shows request timing and ID on hover. Use `/debug <tool>` to open a debug tool directly.
- Choose “Not a secret” to paste a flagged value as plain text, or press Esc to keep it protected for the session. Use `/secrets rm #<n>` to remove session-only protection and make the value visible to the model.

### Changed

- The `read` tool translates foreign range and `raw` arguments (`offset`/`limit`, `start_line`/`end_line`, `from`/`to`, `view_range`, `line_range`, `range`, `lines`, `raw`) into inline `path` selectors instead of silently ignoring them, rejecting only malformed or conflicting inputs.
- Subagents now return results immediately and hand off any running background `bash` jobs to the parent, listing those jobs in the result. Set `task.pendingJobs` to `block` to make subagents wait for or cancel their jobs before finishing; `handoff` is the default.
- Esc Esc, `/branch` (`/rewind`), `/tree`, and turn Edit and Retry now rewind within the current session, preserving the old path as a branch. They stop running work, offer a branch summary, reopen past `ask` forms, and provide Undo. Selecting a notice or tool call in `/tree` preserves the notice or recorded results.
- The `pragmatic` personality preset now leads with answers and recommendations, keeps post-action reports brief, and avoids emotional language ([#21780](https://github.com/can1357/oh-my-pi/pull/21780) by [@asuffield](https://github.com/asuffield)).
- When the subagent you're viewing finishes, is parked, or is stopped, the view returns to its parent or to the main session if the parent is no longer active.
- Print mode (`-p`, `--mode json`) omits TUI color and LaTeX guidance and the personality section from the system prompt ([#21969](https://github.com/can1357/oh-my-pi/pull/21969) by [@abilliontokens](https://github.com/abilliontokens)).
- Pressing F5 (Alt+R) during an active request now aborts it and triggers an automatic retry.
- Automatically named background jobs with single-word names now get a numeric suffix, such as `test-1`, so replies can mention them without turning ordinary words into job chips. Names such as `bun-test` are unchanged.
- `ask` forms now appear in the transcript as the model writes them, including questions, options, and SVG images in Tern and image-capable terminals.

### Fixed

- Browser number fields accept valid values with surrounding whitespace or a leading plus.
- Images now work with Refuseless models by being sent inline rather than as remote links.
- Pasting common code identifiers no longer triggers false secret warnings.
- SVG images in `ask` forms now render gradients, clip paths, and filters correctly.
- `/shake thinking` preserves reasoning held in the live Antigravity CLI conversation and no longer reports it as freed context ([#22164](https://github.com/can1357/oh-my-pi/issues/22164)).
- Rewinding or forking to a notice, such as a job or agent completion, no longer fails with an invalid entry ID.
- Agent and job mentions now open the correct view and stop appearing as clickable chips when their targets are gone.
- Interrupting a running `bash` command or `eval` cell moves it to the background instead of canceling it, even when interrupted early.
- `history://` queries omit agent reasoning unless a compatible model explicitly requests it, avoiding Claude refusals when reading a sibling agent's assignment.
- `wait` and `proc://` report when a subagent is retrying without passing temporary provider errors to the parent. Final failures still include the error.
- Switching agents in Tern now opens the selected chat at its latest message.
- Ranged reads without line numbers now return only the selected lines, so copying text for an edit no longer includes lines outside the range ([#21987](https://github.com/can1357/oh-my-pi/pull/21987) by [@abilliontokens](https://github.com/abilliontokens)).
- Codex and OpenAI remote compaction now reuse the previous turn's prompt cache, including on GPT-6 after a mid-session thinking-level change.
- When XDG caching is enabled, file-tracking hooks and JavaScript eval package environments now use `$XDG_CACHE_HOME/omp/cache` instead of the agent configuration directory ([#22145](https://github.com/can1357/oh-my-pi/pull/22145) by [@Parsifa1](https://github.com/Parsifa1)).
- The browser relay now explains when another omp session holds the tab through an outdated omp extension, rather than blaming unrelated extensions.
- Completed background `bash` and `eval` jobs now retain their final output and show file changes as edit and write cards, including after resuming and in the Agent Hub, copy, and rewind views.
- Web reads now accept compressed responses on the first request, avoiding a redundant fetch.
- With secrets configured, mid-turn replies written to `out://` once again stream as response text rather than appearing as write cards.
- `omp read proc://` now reconnects when an older daemon disconnects immediately after its welcome message ([#22111](https://github.com/can1357/oh-my-pi/issues/22111)).
- `omp gc --archive` no longer archives sessions in use by a running process, including sessions with active nested artifacts ([#22121](https://github.com/can1357/oh-my-pi/issues/22121)).
- ACP sessions now use the configured `plan` role model and thinking effort in plan mode, then restore the previous selection on exit ([#22112](https://github.com/can1357/oh-my-pi/issues/22112)).
- Exiting omp now reliably restores the terminal to its normal state ([#21761](https://github.com/can1357/oh-my-pi/pull/21761) by [@asuffield](https://github.com/asuffield)).
- Automatic charts keep legends, labels, and axis ticks readable in tight layouts, with less clipping and more distinguishable labels.
- The `/tree` keyboard help wraps on narrow terminals so filter shortcuts stay visible ([#22128](https://github.com/can1357/oh-my-pi/issues/22128)).
- Automatic charts now distinguish measurements from identifiers and settings, correctly plot annotated timings and upper bounds, and keep prices in different currencies off the same axis.
- Print, RPC, ACP, and SDK sessions no longer make unnecessary model requests for background-job widgets or captions unless `async.widgets: true` is set. Print and SDK sessions also avoid generating unused titles after todo replanning ([#22063](https://github.com/can1357/oh-my-pi/pull/22063) by [@abilliontokens](https://github.com/abilliontokens)).
- Python eval cells now support `asyncio.run(...)` without a running-event-loop error ([#21967](https://github.com/can1357/oh-my-pi/pull/21967) by [@abilliontokens](https://github.com/abilliontokens)).
- The `workflowz` notice no longer recommends the `todo` tool when it isn't available ([#21969](https://github.com/can1357/oh-my-pi/pull/21969) by [@abilliontokens](https://github.com/abilliontokens)).
- Fixed a composer crash when a pasted-text chip preview contains Indic conjuncts ([#22037](https://github.com/can1357/oh-my-pi/issues/22037)).
- Tool approval prompts now show the relevant pattern, query, path, or arguments so you can see what you're approving ([#22044](https://github.com/can1357/oh-my-pi/issues/22044)).
- Typing in an open `/settings` menu such as Dark Theme or Light Theme filters its choices again, as its "Type to search" hint says ([#22209](https://github.com/can1357/oh-my-pi/issues/22209)).
- Images sent to Refuseless models are now sent inline instead of as remote image links, which Refuseless rejects with a 400 error.
- `/shake thinking` keeps reasoning already held in the live Antigravity CLI conversation and no longer counts it as freed context ([#22164](https://github.com/can1357/oh-my-pi/issues/22164)).
- Rewinding (Esc Esc) or forking to a notice row, such as a background job or agent completion, no longer fails with "Invalid entry ID for forking".
- A word in a reply that matches a background job's name (`test`, `build`) is no longer drawn as that job's chip; only job names with a digit or `-` are.
- Agent and job mentions in replies no longer stay chips once nothing would open them (the job was cleared, or the agent left the tray and its session ended); clicking an agent mention no longer opens the jobs sheet, and a job mention opens the jobs sheet that lists the job (the main session's, while viewing a subagent whose jobs do not include it).
- Interrupting a running `bash` command or `eval` cell backgrounds it again instead of cancelling it, including when the interrupt reaches the call before it starts waiting for the job.
- `history://` queries no longer copy agent thinking into tool results unless explicitly requested by a compatible model, avoiding Claude refusals when reading a sibling's assignment.
- `wait` and `proc://` report when a subagent is retrying without feeding its temporary provider error to the parent; terminal failures still report what went wrong.
- Switching the viewed agent in Tern (the MAIN bar, a tray card, the viewing header) now always opens that chat at its end, instead of at whatever scroll position the previous chat was left at.
- Ranged reads without line numbers (such as `replace` mode) no longer show the out-of-range opening and closing lines of a block, which looked like part of the selection and broke copied `old_string` text ([#21987](https://github.com/can1357/oh-my-pi/pull/21987) by [@abilliontokens](https://github.com/abilliontokens))
- Codex and OpenAI remote compaction now reuse the prompt cache from the preceding turn instead of re-reading the whole conversation uncached: compaction sends the same Text Verbosity setting and the same Responses Lite or full request format as normal turns.
- Codex and OpenAI remote compaction on GPT-6 models now stays cached after you change the thinking level mid-session.
- File-tracking hook scripts and JavaScript eval package environments now live under `$XDG_CACHE_HOME/omp/cache` when XDG caching is enabled, instead of the agent configuration directory ([#22145](https://github.com/can1357/oh-my-pi/pull/22145) by [@Parsifa1](https://github.com/Parsifa1)).
- The browser relay's "Another debugger is already attached" error now names the actual cause, another omp session holding the tab through an outdated omp extension, instead of blaming other extensions.
- Files changed by a backgrounded `bash` command or `eval` cell (`async`, or moved to the background) now show as edit and write cards once its job finishes, and stay visible after a rebuild, after resuming, in the Agent Hub viewer, and in the copy and rewind pickers.
- Cards of backgrounded calls now keep their job's final output after resuming a session, in the Agent Hub viewer, and in the copy and rewind pickers, instead of reverting to the "backgrounded" notice.
- Web reads now accept compressed responses on the first request instead of fetching binary-looking pages twice.
- With secrets configured, replies the agent writes to `out://` mid-turn stream in as response text again instead of a `write` card, and no longer label the working row.
- Fixed `omp read proc://` exiting without reconnecting when an older daemon disconnects immediately after its welcome ([#22111](https://github.com/can1357/oh-my-pi/issues/22111)).
- `omp gc --archive` no longer moves a session while a running process owns it or any session nested in its artifacts ([#22121](https://github.com/can1357/oh-my-pi/issues/22121)).
- ACP sessions now use the configured `plan` role model and thinking effort in plan mode, then restore their previous selection on exit ([#22112](https://github.com/can1357/oh-my-pi/issues/22112)).
- Fixed terminal state (raw mode, input listeners, and playback cleanup) occasionally remaining active after exiting ([#21761](https://github.com/can1357/oh-my-pi/pull/21761) by [@asuffield](https://github.com/asuffield))
- Untitled table charts wrap a wide legend under their note instead of cutting the first entries off the left edge, and long legend names that would clip alike keep the end that tells them apart.
- Auto-charts keep enough room for readable axis ticks, fit paired values inside the chart, and show distinguishable path names in treemap tiles.
- Auto-charts let row names use empty plot space, so fewer names are cut off while bars, figures, and axis ticks stay readable.
- The `/tree` key help now wraps across rows instead of cutting off the filter keys on narrower terminals ([#22128](https://github.com/can1357/oh-my-pi/issues/22128)).
- Auto-charts reserve Sankey diagrams for flows between recurring states, use scatter plots for genuine tradeoffs, and skip single-series charts with fewer than three values.
- Auto-charts no longer plot identifiers, settings, or the first figure of a bundled specification as measurements. Timing values with speedup annotations and bars with upper bounds now plot correctly, and prices in different currencies no longer share an axis.
- Auto-charts keep row numbers, model versions, HTTP status codes, and benchmark settings off measurement axes.
- Fixed print, RPC, ACP and SDK sessions without a UI sending background-job widget and caption model requests on `wait` or `proc://` reads (an explicit `async.widgets: true` still asks for them), and print and SDK sessions naming an untitled session after a todo replan although nothing displays the title ([#22063](https://github.com/can1357/oh-my-pi/pull/22063) by [@abilliontokens](https://github.com/abilliontokens))
- Fixed `asyncio.run(...)` failing inside Python eval cells with "cannot be called from a running event loop" ([#21967](https://github.com/can1357/oh-my-pi/pull/21967) by [@abilliontokens](https://github.com/abilliontokens))
- The `workflowz` notice no longer tells the model to capture work in `todo` when the session has no `todo` tool ([#21969](https://github.com/can1357/oh-my-pi/pull/21969) by [@abilliontokens](https://github.com/abilliontokens))

Older entries are archived in [packages/coding-agent/CHANGELOG.md@ee63e13fe782](https://github.com/can1357/oh-my-pi/blob/ee63e13fe78238973135db91f7efd84b5cfe41ec/packages/coding-agent/CHANGELOG.md).
## [19.4.8] - 2026-12-07

### Added

- Added `input.continueShortcuts` to control which of `.` and `c` continue the session. Set it to `[]` to send both as normal messages. RPC `get_state` reports the active shortcuts in `continueShortcuts` ([#22034](https://github.com/can1357/oh-my-pi/issues/22034)).
- Added `omp browser-relay chill` to restart Chrome, restore its tabs, and hide the debugging banner while omp controls tabs.
- Home and End now jump to the first and last sessions in `/resume`.

### Fixed

- On Windows, `omp browser-relay install` now registers the extension in Chrome instead of falling back to manual setup.
- On Linux, `omp browser-relay` now finds Chrome, Chromium, and Brave started through their launcher scripts, such as `/usr/bin/google-chrome`.
- Apple Universal Clipboard now pastes plain text into the composer instead of a staged RTFD file path ([#21382](https://github.com/can1357/oh-my-pi/pull/21382) by [@SenCha930511](https://github.com/SenCha930511)).
- Sessions without an agent ID no longer see other agents’ evicted background-job records ([#21268](https://github.com/can1357/oh-my-pi/pull/21268) by [@eggpeat](https://github.com/eggpeat)).
- Bash `pgrep -f`, `pkill -f`, and `pidwait -f` now match processes without a command line by name, consistent with system tools. The guard against broad `pkill -f .` commands also works when those processes are present ([#21318](https://github.com/can1357/oh-my-pi/pull/21318) by [@sjawhar](https://github.com/sjawhar), [#21335](https://github.com/can1357/oh-my-pi/pull/21335) by [@sjawhar](https://github.com/sjawhar)).
- `browser.open` now handles slow Chromium startup and reports when Chrome exits before its DevTools endpoint is ready ([#21292](https://github.com/can1357/oh-my-pi/issues/21292)).
- Extensions that preserve the base system prompt in `before_agent_start` no longer trigger a spurious tool inventory notice on the first request ([#21168](https://github.com/can1357/oh-my-pi/issues/21168)).
- In ACP, messaging a background `task` agent after its first run ends now reports the new run’s progress and result on the original task call ([#21169](https://github.com/can1357/oh-my-pi/issues/21169)).
- In ACP plan mode, `propose` waits for approval without timing out after 60 seconds or opening duplicate approval dialogs ([#21296](https://github.com/can1357/oh-my-pi/issues/21296)).
- `edit` no longer stalls when writing files over 4 MB. It skips syntax checks and syntax-aware diff context for those files ([#21323](https://github.com/can1357/oh-my-pi/issues/21323)).
- The Tern composer bar stays visually stable during session loading and applies clicks on model, context, and thinking-effort controls once the session is ready.
- Word completion continues to offer n-gram suggestions while the SmolLM worker is unavailable ([#22091](https://github.com/can1357/oh-my-pi/issues/22091)).
- Fixed Bash `rm` failing with permission errors on read-only files on Windows, including in AppContainers ([#22084](https://github.com/can1357/oh-my-pi/issues/22084)).
- Fixed typing freezes while Mnemopi processes large memory stores ([#22061](https://github.com/can1357/oh-my-pi/issues/22061)).
- `tab.id(n)` and `tab.ref(id)` now return elements with methods such as `.click()` inside `tab.run` ([#22073](https://github.com/can1357/oh-my-pi/issues/22073)).
- Fixed the status line’s usage display staying blank after switching models or accounts during a usage refresh ([#22039](https://github.com/can1357/oh-my-pi/pull/22039) by [@jorgoose](https://github.com/jorgoose)).
- Errors from asynchronous extension shortcuts are now reported as extension errors instead of crashing omp ([#22052](https://github.com/can1357/oh-my-pi/pull/22052) by [@jorgoose](https://github.com/jorgoose)).
- JSON mode, RPC, and ACP now escape Unicode line separators in tool output so line-based readers don’t split a single record ([#22062](https://github.com/can1357/oh-my-pi/pull/22062) by [@abilliontokens](https://github.com/abilliontokens)).
- Quitting immediately after an idle goal-mode prompt no longer sends an unseen continuation turn into the closing session ([#22040](https://github.com/can1357/oh-my-pi/pull/22040) by [@jorgoose](https://github.com/jorgoose)).
- Fixed a composer crash when a pasted-text preview contains Indic conjuncts ([#22037](https://github.com/can1357/oh-my-pi/issues/22037)).
- Bash traces now show the latest value for repeated assignments, and background job cards no longer flicker between the command and its live trace ([#22057](https://github.com/can1357/oh-my-pi/pull/22057) by [@JustasMasiulis](https://github.com/JustasMasiulis), [#22055](https://github.com/can1357/oh-my-pi/pull/22055) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Tern now shows startup “What’s New” notes as a card with collapsible categories.
- Fixed quitting immediately after cancelling an eval `sh()` or `/loop` condition leaving behind a process that ignores SIGTERM ([#22048](https://github.com/can1357/oh-my-pi/pull/22048) by [@jorgoose](https://github.com/jorgoose)).
- Esc and cell timeouts no longer interrupt a concurrent Python `agent()` call while it merges isolated changes ([#22051](https://github.com/can1357/oh-my-pi/pull/22051) by [@jorgoose](https://github.com/jorgoose)).
- Pressing Esc while a `user_bash` hook is running now cancels the pending `!` command before it starts ([#22049](https://github.com/can1357/oh-my-pi/pull/22049) by [@jorgoose](https://github.com/jorgoose)).
- The leftover-process reminder no longer flags processes started by still-running background Bash jobs ([#21942](https://github.com/can1357/oh-my-pi/pull/21942) by [@itskaism](https://github.com/itskaism)).
- An invalid `models.yml` entry is now reported and skipped without discarding valid settings such as provider URLs, keys, and headers ([#21837](https://github.com/can1357/oh-my-pi/pull/21837) by [@sjawhar](https://github.com/sjawhar)).
- Multiple `conflict://` writes to the same file in one message now preserve all resolutions, and writes that resolve nothing report an error ([#22018](https://github.com/can1357/oh-my-pi/pull/22018) by [@STRML](https://github.com/STRML)).
- When GitLab OAuth expires or returns `invalid_grant`, `mr://` and the `gitlab` tool now show the host-specific `glab auth login --hostname <host>` command ([#21798](https://github.com/can1357/oh-my-pi/pull/21798) by [@asuffield](https://github.com/asuffield)).
- A slow response to a `wait` card’s job listing no longer crashes the subagent worker and fails its running agents ([#21680](https://github.com/can1357/oh-my-pi/issues/21680), [#21833](https://github.com/can1357/oh-my-pi/pull/21833) by [@itskaism](https://github.com/itskaism)).
- Deleting a SQL- or Redis-backed session now removes its local history and stats once the transcript is gone, even if a later cleanup step fails. The error is still reported ([#21804](https://github.com/can1357/oh-my-pi/pull/21804) by [@sjawhar](https://github.com/sjawhar)).
- In `ask` forms with one radio button or checkbox per table row, options now use their own labels and row text instead of repeating the column header ([#21849](https://github.com/can1357/oh-my-pi/pull/21849) by [@tuschla](https://github.com/tuschla)).
- Reloading a session or failing to switch sessions no longer lets another omp process take over the active session ([#21811](https://github.com/can1357/oh-my-pi/pull/21811) by [@sjawhar](https://github.com/sjawhar)).
- Changing tool-gating settings no longer invalidates the prompt cache when the active tools stay the same ([#21793](https://github.com/can1357/oh-my-pi/pull/21793) by [@pedropaulovc](https://github.com/pedropaulovc)).
- Terminal prompt navigation (OSC 133) now preserves earlier prompts across display resets. VS Code behavior is unchanged ([#21752](https://github.com/can1357/oh-my-pi/pull/21752) by [@rafi](https://github.com/rafi)).
- Fixed model requests failing when another agent runs browser code in the same process ([#21736](https://github.com/can1357/oh-my-pi/pull/21736) by [@joswha](https://github.com/joswha)).
- A subagent’s final `yield` no longer cancels writes or other tool calls made earlier in the same message ([#21685](https://github.com/can1357/oh-my-pi/pull/21685) by [@Epiphany-Leave](https://github.com/Epiphany-Leave)).
- Hashline edits based on stale reads now report that the file changed rather than incorrectly claiming the tag came from another session ([#21848](https://github.com/can1357/oh-my-pi/pull/21848) by [@tuschla](https://github.com/tuschla)).
- RPC prompts now receive their own `prompt_result` when aborted or removed from the queue, rather than receiving a later run’s result or none at all. Prompts rejected by the cost cap report `error` with code `cost_cap` ([#21801](https://github.com/can1357/oh-my-pi/pull/21801) by [@sjawhar](https://github.com/sjawhar), [#21681](https://github.com/can1357/oh-my-pi/pull/21681) by [@sjawhar](https://github.com/sjawhar)).
- RPC `waitForSettled()` now waits for session changes to finish and resolves when the session becomes idle even if no prompt ran. RPC clients receive `session_settled` after an unsettled state becomes settled ([#21770](https://github.com/can1357/oh-my-pi/pull/21770) by [@sjawhar](https://github.com/sjawhar)).
- Restored subagents now enforce `task.maxEffort` and `task.maxEffortByModel` on effort changes and fallback retries, and refuse to resume on models with no supported effort at or below the limit ([#21688](https://github.com/can1357/oh-my-pi/pull/21688) by [@sjawhar](https://github.com/sjawhar)).
- In RPC mode, a refused session change no longer prevents a goal continuation that makes no progress from stopping the goal loop ([#21760](https://github.com/can1357/oh-my-pi/pull/21760) by [@sjawhar](https://github.com/sjawhar)).
- Saved sessions now preserve large OpenAI remote-compaction state, preventing `invalid_encrypted_content` errors after reload ([#21619](https://github.com/can1357/oh-my-pi/pull/21619) by [@sjawhar](https://github.com/sjawhar)).
- When Bifrost routes a native judgment to a different model and returns no cost, pricing uses the serving model’s catalog rates. The result is no longer cached under the configured judge ([#21542](https://github.com/can1357/oh-my-pi/pull/21542) by [@Xytronix](https://github.com/Xytronix)).
- Subagent task cards now preserve actual command output that resembles runner notices ([#21405](https://github.com/can1357/oh-my-pi/pull/21405) by [@jchanghong023](https://github.com/jchanghong023)).
- Collaboration guests no longer lose entries in the Agent Hub transcript viewer when a subagent transcript is pruned ([#21460](https://github.com/can1357/oh-my-pi/pull/21460) by [@sjawhar](https://github.com/sjawhar)).
- SDK sessions with a custom `agentDir` now save, read, and delete idle recaps in that directory’s journal. This also applies to archive `recaps()` and recap display on resume ([#20743](https://github.com/can1357/oh-my-pi/pull/20743) by [@sjawhar](https://github.com/sjawhar)).
- Codex quota errors and other provider failures during a background compaction handoff now trigger automatic retries and model fallback ([#22023](https://github.com/can1357/oh-my-pi/issues/22023)).

## [19.4.7] - 2026-12-06

### Added

- Added `completionPercent` to running task jobs in `ctx.getAsyncJobSnapshot()`, so extensions can show a subagent's latest completion estimate ([#15338](https://github.com/can1357/oh-my-pi/pull/15338) by [@ff-zeno](https://github.com/ff-zeno))
- Added `functions.<name>(…)` as an alias of `tool.<name>(…)` in Python and JavaScript eval cells, the spelling OpenAI models write unprompted ([#21212](https://github.com/can1357/oh-my-pi/pull/21212) by [@aktanazat](https://github.com/aktanazat))
- Added `renderGuidedGoalInterview()` (`goals/guided-interview`) so RPC and SDK hosts can start the `/guided-goal` interview without the TUI ([#16073](https://github.com/can1357/oh-my-pi/pull/16073) by [@oyty](https://github.com/oyty))
- Added `/cd` as an alias of `/move`, so relocating the session reads like the shell command it mirrors ([#18591](https://github.com/can1357/oh-my-pi/pull/18591) by [@iacore](https://github.com/iacore)).
- Extensions can await `ctx.getContextBreakdown()` to read the session's per-category context usage, including free space, the auto-compaction buffer, and the snapcompact wire savings ([#14208](https://github.com/can1357/oh-my-pi/pull/14208) by [@listellm](https://github.com/listellm)).
- Added a repeatable `--skill <path>` flag (SDK `skillPaths`) that loads a skill file or directory outside the discovery roots, also under `--no-skills`; it replaces a discovered skill of the same name ([#8766](https://github.com/can1357/oh-my-pi/issues/8766), [#21563](https://github.com/can1357/oh-my-pi/pull/21563) by [@JamieJ5926](https://github.com/JamieJ5926))
- Added a `skills` allowlist to agent definitions: subagents receive only the parent skills whose names match its entries (exact names or globs); `skills: []` passes none ([#21665](https://github.com/can1357/oh-my-pi/pull/21665) by [@alphastorm](https://github.com/alphastorm))

### Changed

- Exa web search with an API key now defaults to Exa's low-latency `lite` search with query-relevant highlights as snippets, instead of billed per-result summaries; set `exa.searchMode: full` for the previous summaries and synthesized answer ([#21444](https://github.com/can1357/oh-my-pi/pull/21444) by [@Xytronix](https://github.com/Xytronix))
- Running subagent rows in `wait` and `read proc://` now show an automatic retry in progress, such as `retrying 7/10 in 45s: <provider error>`, so a subagent that is only re-sending a failed request no longer reads as working ([#19015](https://github.com/can1357/oh-my-pi/pull/19015) by [@wolfiesch](https://github.com/wolfiesch))

### Fixed

- Fixed ACP clients (such as Zed) listing an empty history entry for every new session that was never prompted; such sessions are now hidden from `session/list` and deleted on `session/close` ([#22033](https://github.com/can1357/oh-my-pi/pull/22033))
- Fixed closing the `/btw`, `/omfg`, cleanse or command-report panel leaving a blank gap above the composer until the screen was redrawn
- Eval `commit` accepts `allowEmpty: true` (`allow_empty=True` in Python) to create a new commit with HEAD's tree when nothing is selected; other staged work stays staged ([#21558](https://github.com/can1357/oh-my-pi/pull/21558) by [@JamieJ5926](https://github.com/JamieJ5926), fixes [#21463](https://github.com/can1357/oh-my-pi/issues/21463)).
- Fixed `git worktree add` against a bare repository failing with `not a repository` when run through the bash tool: `omp worktree add` now finds a bare repository the way git does (also when it sits inside a checkout) and gives its worktrees a plain checkout ([#21995](https://github.com/can1357/oh-my-pi/pull/21995) by [@Xytronix](https://github.com/Xytronix))
- Python language servers such as pyright now see the project's installed packages: when the project has a `.venv` or `venv`, omp starts its language servers with that environment activated, instead of leaving pyright to report installed imports as unresolved unless the venv was activated before launching omp ([#21077](https://github.com/can1357/oh-my-pi/pull/21077) by [@XL-Lewis](https://github.com/XL-Lewis))
- Resume refreshes typo matches when the full session listing arrives ([#21700](https://github.com/can1357/oh-my-pi/pull/21700) by [@jchanghong023](https://github.com/jchanghong023))
- Images you paste into a prompt now show under your sent message in terminals that draw images (Kitty, iTerm2, SIXEL), not only in Tern; `terminal.showImages` hides them ([#9931](https://github.com/can1357/oh-my-pi/issues/9931), [#19185](https://github.com/can1357/oh-my-pi/pull/19185) by [@Skare69](https://github.com/Skare69))
- Fixed typing while `/loop` is active replacing the recurring loop prompt: typed input is now a one-off steer, `/loop <prompt>` replaces the prompt, and after Esc pauses the loop the next typed prompt resumes it ([#7348](https://github.com/can1357/oh-my-pi/issues/7348), [#21570](https://github.com/can1357/oh-my-pi/pull/21570) by [@JamieJ5926](https://github.com/JamieJ5926))
- Fixed `/export` splitting a quoted output path that contains spaces (`/export "my report.html"`) into two arguments ([#10785](https://github.com/can1357/oh-my-pi/pull/10785) by [@oleg494](https://github.com/oleg494))
- Fixed legacy memory banks being omitted from recall when their WAL sidecar files are missing ([#16694](https://github.com/can1357/oh-my-pi/issues/16694), [#21986](https://github.com/can1357/oh-my-pi/pull/21986) by [@holny](https://github.com/holny))
- Fixed functions exported with `export -f` not reaching bash 4.2 child shells (CentOS/RHEL 7): both the `BASH_FUNC_f%%` and `BASH_FUNC_f()` spellings are now exported and imported ([#21402](https://github.com/can1357/oh-my-pi/pull/21402) by [@jchanghong023](https://github.com/jchanghong023)).
- Fixed `@path` imports in `APPEND_SYSTEM.md` and `SYSTEM.md` being inserted into the system prompt as literal text instead of the imported file contents; an `--append-system-prompt` file path expands them too, while literal prompt text is left as is ([#17294](https://github.com/can1357/oh-my-pi/pull/17294) by [@Abelo9996](https://github.com/Abelo9996))
- Fixed provider tool descriptions being stripped off the wire when `inlineToolDescriptors` is `auto`/`on` and a custom `SYSTEM.md`, `SYSTEM_TEMPLATE.md`, or `systemPrompt` callback omits `{{toolInventory}}` ([#21939](https://github.com/can1357/oh-my-pi/pull/21939) by [@y0usaf](https://github.com/y0usaf))
- In RPC mode, a session change while a goal continuation turn's run waits on background work (for example a tree navigation) no longer starts a second continuation turn into that run. Before, the extra turn also left one continuation turn counted after the run ended, so the next turn nobody prompted did not restart the goal loop ([#21789](https://github.com/can1357/oh-my-pi/pull/21789) by [@sjawhar](https://github.com/sjawhar))
- Fixed `--model` failing with `Model "…" not found` for a model an extension registers when its id has a colon that is not a thinking level, such as a gateway's `auto:eea`; it now resolves once extensions load, as an id without a colon does. An unknown id with a thinking suffix (`id:high`) still fails at once ([#21963](https://github.com/can1357/oh-my-pi/pull/21963) by [@rolandrabben-prog](https://github.com/rolandrabben-prog))
- Fixed multi-second startup stalls when omp runs from a temp or cache directory with thousands of entries ([#20049](https://github.com/can1357/oh-my-pi/pull/20049) by [@arfoux](https://github.com/arfoux)).
- Fixed `/tree` indenting an unbranched conversation as if it had branches when the only other branches hold entries the current filter hides (such as model-usage records)
- Fixed memory growing with every tool call in a long session: tool cards removed from the transcript (compaction, session switch, fork, resume, a closed subagent view) are now released ([#22013](https://github.com/can1357/oh-my-pi/pull/22013) by [@H4vC](https://github.com/H4vC))
- Fixed finished bash runs staying in memory for the whole session through their transcript results ([#22014](https://github.com/can1357/oh-my-pi/pull/22014) by [@H4vC](https://github.com/H4vC))
- Fixed sessions that used the edit tool, subagents included, staying in memory after they ended; an edit that streamed its arguments but never ran is now cleaned up with its session ([#22012](https://github.com/can1357/oh-my-pi/pull/22012) by [@H4vC](https://github.com/H4vC))
- Fixed a batch `task` subagent that was started early while the call streamed, then dropped because the finished call changed, staying behind as a `parked` child with no output that never reported to its parent; it now ends as a killed agent ([#22001](https://github.com/can1357/oh-my-pi/issues/22001))
- Fixed subagent turns that stop after a tool result without answering or yielding being treated as successful or leaving their parent without a failure notice ([#22001](https://github.com/can1357/oh-my-pi/issues/22001))
- Fixed providers routed through an auth gateway (`transport: pi-native`) losing their gateway-listed models after a restart loaded them from the model cache ([#21930](https://github.com/can1357/oh-my-pi/issues/21930))
- Fixed `yield` answering only "expected object, received string" when `data` is a string of malformed JSON; the error now includes the parse failure and asks for the object or array itself ([#21982](https://github.com/can1357/oh-my-pi/pull/21982) by [@alphastorm](https://github.com/alphastorm))
- Fixed raw `read` ranges of text ending in a newline reporting a line number past the returned lines ([#21873](https://github.com/can1357/oh-my-pi/issues/21873))
- Fixed the daemon staying on an old build after an upgrade when tool steps were open at session start: a newer session now keeps retrying the upgrade with backoff while its connection lives, and deferred upgrades are logged ([#21943](https://github.com/can1357/oh-my-pi/issues/21943))
- Fixed `:raw` reads whose ranges all start past the end of the file returning an empty result instead of the beyond-end notice ([#21983](https://github.com/can1357/oh-my-pi/pull/21983) by [@alphastorm](https://github.com/alphastorm))
- Fixed `omp worktree clear` failing for unprivileged users on retained overlayfs workspaces whose mount was already gone ([#21749](https://github.com/can1357/oh-my-pi/issues/21749))
- Fixed the Nix package keeping an unused second copy of the native addon (146 MiB on x86_64-linux) in its runtime closure ([#22000](https://github.com/can1357/oh-my-pi/pull/22000) by [@shgew](https://github.com/shgew))
- Fixed auto-compaction in a session that used `eval` rewriting the whole session file to correct the compaction's token count, which froze the UI for seconds on large sessions; the divider's after-count, `/compact` included, now counts the eval state note from the start ([#21926](https://github.com/can1357/oh-my-pi/pull/21926) by [@will-bogusz](https://github.com/will-bogusz))

## [19.4.6] - 2026-12-06

### Fixed

- Fixed `/tree`'s Branches graph and the rewind page's branch map counting usage records, sampling changes and extension state (subagent spend, session exits) as branches, which buried a session's real branches under dozens of empty "nothing new yet" lanes
- Fixed the eval `commit` docs describing `commit()`'s result as `{ id, head, scope }`; it returns `sha`, `parent`, `subject`, `paths`, `indexNotes` and `remaining` ([#21979](https://github.com/can1357/oh-my-pi/pull/21979) by [@alphastorm](https://github.com/alphastorm))
- Fixed the rewind page's sibling column stopping at a prompt when a usage record was journaled under it after the reply
- Fixed a session waiting on a keyring prompt (e.g. an unanswered Secret Service unlock dialog) holding `agent.db`'s write lock for as long as the prompt stayed open, so every other omp start failed with `database is locked`; that failure now also says to close older omp sessions ([#21953](https://github.com/can1357/oh-my-pi/issues/21953))
- Fixed auto-compaction replaying a failed Anthropic server-side (`remote`) compaction several times, each after the provider's own retries, before trying the next method in `compaction.methodOrder`; it now moves to the next method after the first failure, instead of blocking the session for minutes ([#21885](https://github.com/can1357/oh-my-pi/issues/21885))
- Fixed pasting a Windows path (Explorer's quoted "Copy as path", `~\…`, `notes\mem\…`) or an `@` file mention of one opening the "Secret detected" dialog ([#21949](https://github.com/can1357/oh-my-pi/issues/21949), [#21965](https://github.com/can1357/oh-my-pi/issues/21965))
- Reading a bare `mcp://` now lists every connected MCP server's resources and URI templates instead of failing with `mcp:// URL requires a resource URI` ([#21957](https://github.com/can1357/oh-my-pi/issues/21957))
- Fixed a `find.enabled: auto` judge rejection that lands while the first request is in flight rewriting the system prompt on prefix-bound thinking models, which failed the next request with `Invalid signature in thinking block` ([#21918](https://github.com/can1357/oh-my-pi/issues/21918))
- Fixed Ghidra analysis on Windows opening a console window for each database when it uses the managed PyGhidra environment ([#21895](https://github.com/can1357/oh-my-pi/issues/21895))
- Fixed `agent://` saying "No final output yet" for a main agent, which never publishes one ([#21947](https://github.com/can1357/oh-my-pi/pull/21947) by [@JustasMasiulis](https://github.com/JustasMasiulis))
- Fixed `agent://` for a finished `/tan` showing its progress and "No final output yet" instead of its report ([#21946](https://github.com/can1357/oh-my-pi/pull/21946) by [@JustasMasiulis](https://github.com/JustasMasiulis))
- Fixed an agent's report being replaced by its closing "marked the todo done" line when a todo reminder arrived after it reported ([#21945](https://github.com/can1357/oh-my-pi/pull/21945) by [@JustasMasiulis](https://github.com/JustasMasiulis))
- Fixed the macOS `computer` tool's `apps.open` returning no sign that the app it opened without `activate` came in front of yours anyway: the result now holds your app in `inFrontOf` and the run output names both apps, so a script opening several items can stop at the first that does ([#21929](https://github.com/can1357/oh-my-pi/pull/21929) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed resuming large sessions being slow on Windows ([#21922](https://github.com/can1357/oh-my-pi/pull/21922) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed "Background job limit reached" not saying which agents hold the running jobs: it now lists them with a count each ([#21834](https://github.com/can1357/oh-my-pi/pull/21834) by [@itskaism](https://github.com/itskaism))
- Fixed the shared browser's start error showing Chrome's "Failed to create a ProcessSingleton" output when another browser, such as an older omp version's shared browser, still holds the project's browser profile; the error now names that browser and its pid (not on Windows) ([#21847](https://github.com/can1357/oh-my-pi/pull/21847) by [@tuschla](https://github.com/tuschla))

## [19.4.5] - 2026-12-05

### Added

- Every saved-reset spend attempt, automatic or from `/usage reset` and `omp usage reset`, is now recorded in the omp log, so it shows which process spent an account's reset and why ([#19626](https://github.com/can1357/oh-my-pi/pull/19626) by [@will-bogusz](https://github.com/will-bogusz))
- Added the local omp version to `omp auth-broker status`, flagging a broker that runs a different version ([#19592](https://github.com/can1357/oh-my-pi/pull/19592) by [@will-bogusz](https://github.com/will-bogusz))
- Added `usage.refreshInterval` (`30s`, `1m`, `5m`, `off`): how often omp polls provider usage endpoints for the status-line quota and account ranking; `off` stops background polls ([#21208](https://github.com/can1357/oh-my-pi/issues/21208), [#20812](https://github.com/can1357/oh-my-pi/issues/20812))
- Added `fallbackImageCountBudget` to `models.yml`: the per-request image limit for models no catalog rule or `imageCountBudget` covers (default 5), or `off` to send every image ([#20477](https://github.com/can1357/oh-my-pi/issues/20477))
- `/resume` folds a conversation's rewinds, edits and retries into one row that resumes its newest branch ([#21826](https://github.com/can1357/oh-my-pi/issues/21826))
- `/tree` has a Branches graph of where the session's branches part and end, and opens on it once a session has branched; Alt+B (`app.tree.graph`) swaps between it and the entry list, keeping the selection, and Tern shows the graph beside every tab ([#21826](https://github.com/can1357/oh-my-pi/issues/21826))
- In Tern, `/rewind` docks a clickable map of the current branch's split points, each counting the branches (and forked sessions) that leave it; fork columns count the branches under them ([#21826](https://github.com/can1357/oh-my-pi/issues/21826))
- Alt+E in `/resume` unfolds a conversation into its tree: the prompt each branch split after, and each resumable branch named by what it asked next ([#21826](https://github.com/can1357/oh-my-pi/issues/21826))

### Changed

- `/` command autocomplete ranks commands by frecency: recent uses count more than old ones, so commands you have stopped using drift down

### Fixed

- Fixed the browser's in-page dialog watcher renewing the page's user activation twice a second during runs, which let pages open popups and pass other activation checks no one made
- Fixed a PDF a link opened in a relay tab not being saved as the tab's download when Chrome's viewer took longer than 1.5s to show it
- Fixed `pty` commands and services ended by a signal exiting before the programs they ended were gone
- Fixed eval cells on a slow machine dropping file changes from their result while the change tracker was still starting
- Fixed pasting a Chinese or other non-Latin sentence with an English word in it (`为什么我的Docker容器启动之后马上就退出了`) opening the "Secret detected" dialog as a high-entropy token ([#21845](https://github.com/can1357/oh-my-pi/issues/21845))
- Fixed folded `ask` questions highlighting the options you did not pick; the picked option now carries the highlight ([#21602](https://github.com/can1357/oh-my-pi/issues/21602))
- Fixed the browser `tab.frame()` miss listing a malformed iframe URL with its raw control characters, and log redaction keeping credentials in an unparseable URL whose password holds `/` or `@`
- Fixed a saved reset the provider applied being recorded and reported as an error when omp then failed to write its reset marker
- Fixed isolated runs outside Git rejecting their own patch when a file's timestamp changed but its contents did not ([#21818](https://github.com/can1357/oh-my-pi/pull/21818) by [@jchanghong023](https://github.com/jchanghong023))
- Fixed two Evals starting together on Windows failing or hanging while both set up the touch hook ([#21819](https://github.com/can1357/oh-my-pi/pull/21819) by [@jchanghong023](https://github.com/jchanghong023))
- Fixed ACP `session/new`, `session/load` and `session/resume` failing on Windows when the client passes a `\\?\`-prefixed cwd ([#21783](https://github.com/can1357/oh-my-pi/issues/21783), [#21788](https://github.com/can1357/oh-my-pi/pull/21788) by [@koeria](https://github.com/koeria))
- Bash utility builtins (`touch`, `cp`, `mkdir`, …) keep non-UTF-8 file name operands as the bytes the shell expanded instead of replacing them with U+FFFD ([#21785](https://github.com/can1357/oh-my-pi/issues/21785), [#21786](https://github.com/can1357/oh-my-pi/pull/21786) by [@zhaob1n](https://github.com/zhaob1n))
- Sessions launched with flags are resumed again after a Rex restart: the OSC 7577 resume report puts `--restore` right after the command ([#21769](https://github.com/can1357/oh-my-pi/issues/21769), [#21787](https://github.com/can1357/oh-my-pi/pull/21787) by [@koeria](https://github.com/koeria))
- A kept-alive subagent restarted by an advisor now delivers its revised result to the parent when it consumed a parent steer ([#21768](https://github.com/can1357/oh-my-pi/issues/21768), [#21806](https://github.com/can1357/oh-my-pi/pull/21806) by [@koeria](https://github.com/koeria))
- A new session whose memory context reset fails (Mnemopi, Hindsight) keeps answering prompts instead of going silent ([#21762](https://github.com/can1357/oh-my-pi/pull/21762) by [@sjawhar](https://github.com/sjawhar))
- Fixed a background job or subagent's status chip appearing inside longer words in replies (a job named `run` chipped "running"), and inside code, paths and links
- Fixed macOS background drags reporting success when their slider or scroll bar did not move; a web slider finished by a press at the release has its value named in the drag's output ([#19195](https://github.com/can1357/oh-my-pi/pull/19195) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed `computer` results repeating the macOS secure-input note on every run while a password field kept focus; it now comes in full with the first run after secure input turns on or its holder changes, and later runs while it holds carry a one-line reminder ([#21667](https://github.com/can1357/oh-my-pi/pull/21667) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed `eval` results leaving out the cell's `log()` lines, which reached only the user's status display, so a cell that only logged read as `(no output)` to the model; the result now carries them after the printed text, in Python and JavaScript ([#21678](https://github.com/can1357/oh-my-pi/pull/21678) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed browser `tab.waitFor` and `tab.waitForSelector` (and their frame versions) given a `timeout` waiting it out on a selector Chromium cannot parse; they fail at once, as without one ([#21662](https://github.com/can1357/oh-my-pi/pull/21662) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed the browser tool's `tab.frame()` refusing a miss without saying which frames exist on Chromium, WebKit and Tern tabs: the refusal lists the page's child frames by name and URL, without each URL's query or fragment, and names the `iframe[src*="…"]` selector that picks a frame by part of its `src` ([#21795](https://github.com/can1357/oh-my-pi/pull/21795) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed DeepSeek V4.1 Flash getting its snapcompact archive as image frames whose 8px glyphs it can barely read: it now reads the archive's text, as a model without image input does, and its own snapcompact compaction sizes the archive by that text. Screenshots and other images it is sent still go as images ([#21647](https://github.com/can1357/oh-my-pi/pull/21647) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed the compaction check before a resumed session's first request, and the fit check for a retry or switch onto a model on another compaction boundary, counting a snapcompact archive's frames for a model that reads its text instead (a model without image input, or DeepSeek V4.1 Flash) ([#21647](https://github.com/can1357/oh-my-pi/pull/21647) by [@will-bogusz](https://github.com/will-bogusz))
- A snapcompact archive is now re-rendered in the frame shape of the model reading it after a model switch, from its kept text, instead of sending the frames drawn for the model that compacted: a Gemini model after GPT gets Gemini's 2048 px frames, and a model given its own `snapcompactShape` gets that shape. Switching back sends the original frames. When no installed font can draw that model's frames, it reads the archive as text within its share of the window, as compaction falls back to text ([#19620](https://github.com/can1357/oh-my-pi/pull/19620) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed a subagent's `browser.open` taking over a tab another agent opened under the same name: it drove the other agent's page, or, on another browser, was told to close it. The open is now refused and names the agent that holds the tab; a subagent can still reuse a tab its parent opened, as it is ([#21676](https://github.com/can1357/oh-my-pi/pull/21676) by [@will-bogusz](https://github.com/will-bogusz))
- The `computer` tool's guidance now says `UserIntervened` also comes from Windows takeovers, which wait for you to pause before they start ([#20019](https://github.com/can1357/oh-my-pi/pull/20019) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed quitting printing the "Resume this session with" hint before omp finished handing the terminal back, so the last screen update and terminal resets landed after the hint; `/restart` likewise waits for the hand-back before starting the new process ([#21829](https://github.com/can1357/oh-my-pi/pull/21829) by [@oshinop](https://github.com/oshinop))
- Fixed Auto-Learn capture running indefinitely in the background: each capture stops after `autolearn.maxTurns` model requests (default 10), or earlier when it keeps repeating a tool call, and shows a notice saying why ([#21828](https://github.com/can1357/oh-my-pi/issues/21828))
- Fixed Node and Bun programs run from the bash tool in an interactive Windows session reporting `process.connected` as `true`, because they inherited omp's restart-supervisor IPC channel ([#21748](https://github.com/can1357/oh-my-pi/issues/21748))

## [19.4.4] - 2026-12-04

### Added

- The model hub (Alt+M) shows the price vs intelligence chart atop the All models screen's side column when the terminal is wide enough

### Changed

- `/settings` now explains that turning off Todo Reminders also turns off Mid-Run Todo Nudges ([#21649](https://github.com/can1357/oh-my-pi/pull/21649) by [@freeformz](https://github.com/freeformz))
- `--help` lists OpenCode Zen and Umans AI Coding Plan under their new names, OpenCode Console and Umans AI
- Model frontier charts color models assigned to a role as their own "Assigned" group and name the roles on hover; the smartest/cheapest/fastest labels are gone

### Fixed

- Fixed hashline edits that repeat a file's `[path]` header writing the second section's first rows into the first section's last edit (follow-up to [#21606](https://github.com/can1357/oh-my-pi/pull/21606))
- Fixed the hashline "never displayed" rejection not saying when to re-read with `:raw` (follow-up to [#21606](https://github.com/can1357/oh-my-pi/pull/21606))
- Bash and eval no longer wait for daemon startup when the operating system denies access to the daemon socket ([#21720](https://github.com/can1357/oh-my-pi/pull/21720) by [@mrcfps](https://github.com/mrcfps)).
- Fixed `ask` dialogs (extension `askDialog`, `/ratchet` approvals) cutting a long question to four rows with no visible way to read the rest: a `Ctrl+O expand`/`collapse` hint now shows under the cut text ([#21743](https://github.com/can1357/oh-my-pi/issues/21743))
- Fixed `bun run dev` on Windows failing with `ENOENT … Could not change directory to "packages/coding-agent"`
- Fixed the `computer` tool guide not saying that `windows()` record ids are strings, so agents compared them with numbers (`w.id === 39452`) and never matched ([#21677](https://github.com/can1357/oh-my-pi/pull/21677) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed fuzzy replace-all hanging on empty files or trailing blank lines ([#21620](https://github.com/can1357/oh-my-pi/pull/21620) by [@dogac-fal](https://github.com/dogac-fal))
- In Tern, turning the Agents tray off and back on now updates the cards of agents that finished meanwhile, and the HUD pills count agents while the tray is off ([#21582](https://github.com/can1357/oh-my-pi/pull/21582) by [@Xytronix](https://github.com/Xytronix))
- Extensions that handle `session.compacting` now merge their `context` and `preserveData` instead of the last handler discarding the others ([#20004](https://github.com/can1357/oh-my-pi/issues/20004), [#21546](https://github.com/can1357/oh-my-pi/pull/21546) by [@JamieJ5926](https://github.com/JamieJ5926))
- Fixed browser `tab.extract({format: "text"})`, and Python `tab.extract(format="text")`, failing with "produced empty [object Object] content": an options object passed alone is read as the options, and an unknown format such as `"outline"` is refused with the valid ones named ([#21658](https://github.com/can1357/oh-my-pi/pull/21658) by [@will-bogusz](https://github.com/will-bogusz))
- A selective commit no longer adopts a staged rename when more than one source or destination matches, so a file staged independently is left as is with a note instead of being overwritten (follow-up to [#20298](https://github.com/can1357/oh-my-pi/issues/20298), [#21693](https://github.com/can1357/oh-my-pi/pull/21693) by [@jchanghong023](https://github.com/jchanghong023))
- Legacy Streamable HTTP MCP servers that send notifications without event ids, or that close their notification stream after each event, keep delivering notifications: omp reopens the stream instead of going silent ([#21699](https://github.com/can1357/oh-my-pi/pull/21699) by [@jchanghong023](https://github.com/jchanghong023))
- A `*** Paste` after a rejected `*** Cut` reports that nothing is cut instead of moving the block of an earlier cut ([#21692](https://github.com/can1357/oh-my-pi/pull/21692) by [@jchanghong023](https://github.com/jchanghong023))
- A bash script read from standard input no longer runs a half-parsed command or here-document when a line exceeds the input limit ([#21691](https://github.com/can1357/oh-my-pi/pull/21691) by [@jchanghong023](https://github.com/jchanghong023))
- A subagent that `omp --restore` revives and that answers with `yield` reaches its parent once, as its job, instead of a second time as `<id>-2` ([#21739](https://github.com/can1357/oh-my-pi/pull/21739) by [@AdamDureyAtWillship](https://github.com/AdamDureyAtWillship))
- Fixed models found by `openai-models-list`, `proxy` or `litellm` discovery sending no `reasoning_effort` when another provider's bundled row for the same model does not take it, which showed once `compat.thinkingFormat`, `compat.reasoningDisableMode` or `type` stopped thinking probes ([#21664](https://github.com/can1357/oh-my-pi/pull/21664) by [@byhow](https://github.com/byhow))
- Fixed models found by `openai-models-list` discovery sending the `reasoning_effort` values another provider's bundled row for the same model uses (for example `high` in place of `xhigh`) instead of the levels you picked ([#21664](https://github.com/can1357/oh-my-pi/pull/21664) by [@byhow](https://github.com/byhow))
- Pasting several image paths or Finder file URLs and pressing Enter immediately now submits with every attachment in the draft instead of a partial batch, and a pasted video whose preview fails keeps its original path in the same submission ([#21701](https://github.com/can1357/oh-my-pi/pull/21701) by [@jchanghong023](https://github.com/jchanghong023)). Esc or Ctrl+C cancels a paste that is still loading, keeping its unloaded paths as text, and a video preview gives up after 30 seconds
- Fixed the browser relay's "No local omp browser relay found" error sending agents to open Chrome when it was already open; it now lists each repair, including re-registering the native host without restarting Chrome, and flags a native host launcher that cannot run ([#21663](https://github.com/can1357/oh-my-pi/pull/21663) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed `omp browser-relay install` leaving a native host launcher that had lost its execute permission, so Chrome still could not start the relay ([#21663](https://github.com/can1357/oh-my-pi/pull/21663) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed browser `tab.extract()` failing with "found no readable content" on pages with little article text, such as a sign-in form; it now returns the page's text in every browser backend ([#21657](https://github.com/can1357/oh-my-pi/pull/21657) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed browser `request(id)` returning GraphQL (`application/graphql`) and NDJSON (`application/x-ndjson`) response bodies as `{ base64 }` instead of text ([#21666](https://github.com/can1357/oh-my-pi/pull/21666) by [@will-bogusz](https://github.com/will-bogusz))
- A tool call whose arguments have the wrong types (for example `edit` with `edits` as a string) shows the generic tool card instead of crashing omp
- In Tern with Fold work on, background-job notices and late diagnostics fold into the work run around them instead of splitting it
- A memory embedding model load that times out no longer leaves the stuck worker leased: the next load starts on a fresh worker, and the daemon stops a worker that never finishes starting
- The Transformers and speech-to-text runtimes reinstall when an earlier install left their native packages missing, instead of failing every load
- LSP rename in a workspace reached through a symlink or junction names files as the language server opened them, so the renamed file's open document is closed instead of left stale
- Models listed by hand in `models.json` for a custom provider no longer take another provider's `reasoning_effort` settings for the same model, so the thinking level you pick is sent
- A retry that ends because the retry budget ran out, a refusal, or a hard error now also names the fallback models skipped because their context window could not hold the conversation
- Browser `tab.extract()` text no longer includes hidden content (closed `<details>`, `hidden`, `display:none`, `aria-hidden`), matching its markdown, and a selection holding only hidden content returns nothing
- With symlinked ancestors, LSP rename reports that the link itself moved rather than its target, and a dangling final symlink is moved instead of being reported missing ([#21698](https://github.com/can1357/oh-my-pi/pull/21698) by [@jchanghong023](https://github.com/jchanghong023))
- Parallel `web_search` and URL reading use Parallel's GA `/v1/search` and `/v1/extract` endpoints and its new MCP host instead of the beta endpoints ([#21601](https://github.com/can1357/oh-my-pi/pull/21601) by [@RowanAldean](https://github.com/RowanAldean))
- A browser relay chat whose Chrome service worker died without disconnecting no longer leaves its `omp --mode rpc` process running: the native host stops it after 5 minutes without a heartbeat ([#21726](https://github.com/can1357/oh-my-pi/issues/21726), [#21741](https://github.com/can1357/oh-my-pi/pull/21741) by [@koeria](https://github.com/koeria))
- Fixed parked task subagents keeping their disposed session and tool output in memory when spawned with a per-call `model` or under `models.offline` ([#21723](https://github.com/can1357/oh-my-pi/issues/21723))
- Fixed the Agent Hub hiding a running security scan's coordinator and reviewers; the scan's spend now counts toward the session's subagent spend ([#21715](https://github.com/can1357/oh-my-pi/issues/21715))
- Fixed stdio MCP servers of both protocol eras built on the TypeScript SDK v2 (e.g. `@upstash/context7-mcp`) being recorded as handshake-era and started once per session instead of shared ([#21673](https://github.com/can1357/oh-my-pi/issues/21673))
- A prewalk handoff off Gemini sends the next model its tool descriptions, so Bedrock no longer rejects the first request after the handoff ([#21651](https://github.com/can1357/oh-my-pi/pull/21651) by [@akhosravian](https://github.com/akhosravian))
- OSC 7577 session restore and `/restart` name the launcher you started omp through (e.g. mise's `latest/omp`, Homebrew's `bin/omp`) instead of its versioned install path, so terminals can still resume the session after the old version is pruned ([#21641](https://github.com/can1357/oh-my-pi/issues/21641))
- Fixed unseen-line edit rejections to ask for the exact range to anchor, with `:raw` when a line was truncated ([#21606](https://github.com/can1357/oh-my-pi/pull/21606) by [@Xytronix](https://github.com/Xytronix))
- Fixed a malformed op header at the top of a section (`PUT 184*=192:`) being reported as a body row with no hunk header; it is now reported as a malformed header with the valid op shapes ([#21606](https://github.com/can1357/oh-my-pi/pull/21606) by [@Xytronix](https://github.com/Xytronix))
- Fixed prompt history failing every write ("Prompt history could not be saved"), across restarts too, once its full-text index was damaged: the failing write now quarantines the store, copies its readable prompts into a fresh one and retries ([#21611](https://github.com/can1357/oh-my-pi/pull/21611) by [@Xytronix](https://github.com/Xytronix))
- Fixed notebook edits saving new cells without IDs and rounding some unchanged metadata decimals to the wrong value ([#21621](https://github.com/can1357/oh-my-pi/pull/21621) by [@dogac-fal](https://github.com/dogac-fal)).
- Fixed files that Git checks out through Bash or eval (`git worktree add`, `clone`, `checkout`, `switch`, `reset`) appearing as Write or Edit cards and being recorded for `/commit`. A file is skipped only when it changed exactly as Git's latest checkout, reset, merge or pull changed it; discarding uncommitted work, or writing and committing in one command, still shows ([#21612](https://github.com/can1357/oh-my-pi/issues/21612))
- `/debug` → Clear: artifact cache removes only saved tool outputs from sessions unused for 30 days. It keeps transcripts, subagent transcripts, drafts, `/btw` conversations, and all other files. The confirmation counts saved tool outputs ([#21361](https://github.com/can1357/oh-my-pi/issues/21361), [#21475](https://github.com/can1357/oh-my-pi/pull/21475) by [@sjawhar](https://github.com/sjawhar)).
- An approved plan tells the agent to track its steps with `todo` again when the `todo` tool is enabled ([#21583](https://github.com/can1357/oh-my-pi/pull/21583) by [@Xytronix](https://github.com/Xytronix))
- The leftover-process reminder no longer suggests `o2ctl services add` when `launch.enabled` is off, where that command always fails ([#21583](https://github.com/can1357/oh-my-pi/pull/21583) by [@Xytronix](https://github.com/Xytronix))
- The edit, `recall`, `memory_edit`, `security_scan`, autoresearch and output-shaping prompts no longer state tool names, error messages, fields and thresholds the code does not have ([#21583](https://github.com/can1357/oh-my-pi/pull/21583) by [@Xytronix](https://github.com/Xytronix))
- `openai-models-list`, proxy, and LiteLLM fallback discovery now read a row's flat `context_window`, so a gateway model whose id is absent from the bundled catalog no longer shows the 128K discovery default when it advertises a larger window ([#21581](https://github.com/can1357/oh-my-pi/pull/21581) by [@rmagur1203](https://github.com/rmagur1203)).
- Find previews no longer crash OMP when `grep_keywords` is not an array of strings ([#21566](https://github.com/can1357/oh-my-pi/pull/21566) by [@sauerdaniel](https://github.com/sauerdaniel)).
- In Tern with Fold work on, an IRC message (a parent agent's message, an incoming DM, an auto-reply, relayed or pool traffic) no longer splits the work run around it into separate `Worked for` rows: it folds into the run as a note ([#21508](https://github.com/can1357/oh-my-pi/pull/21508) by [@Xytronix](https://github.com/Xytronix))
- Antigravity CLI login over RPC now directs users to the terminal UI for masked authorization codes instead of telling them to retry ([#21554](https://github.com/can1357/oh-my-pi/issues/21554)).
- When a rate-limit wait ends a retry and every fallback model was skipped because its context window could not hold the conversation, the error now names those fallbacks ([#21531](https://github.com/can1357/oh-my-pi/issues/21531), [#21568](https://github.com/can1357/oh-my-pi/pull/21568) by [@JamieJ5926](https://github.com/JamieJ5926)).
- The ask card stays within a one- or two-row dock instead of drawing past the terminal, leaving the composer on screen ([#12398](https://github.com/can1357/oh-my-pi/issues/12398), [#21486](https://github.com/can1357/oh-my-pi/pull/21486) by [@JamieJ5926](https://github.com/JamieJ5926))
- Memory recall and shutdown no longer hang indefinitely when the local embedding worker never finishes starting; the load fails after 15 minutes instead ([#12276](https://github.com/can1357/oh-my-pi/issues/12276), [#21552](https://github.com/can1357/oh-my-pi/pull/21552) by [@JamieJ5926](https://github.com/JamieJ5926)).
- In RPC mode, a client that stops reading stdout can no longer fill the disk or keep the process from exiting: the output spool holds at most 128 MiB of undelivered output, and shutdown gives up on pending output after 30 seconds without progress, exiting with code `1` ([#21437](https://github.com/can1357/oh-my-pi/pull/21437) by [@Xytronix](https://github.com/Xytronix))

Older entries are archived in [packages/coding-agent/CHANGELOG.md@b3ffba5ac9eb](https://github.com/can1357/oh-my-pi/blob/b3ffba5ac9ebaf7f7ac98e713e3e11ba8275fd95/packages/coding-agent/CHANGELOG.md).
## [19.4.3] - 2026-12-04

### Added

- Added the `compat.supportsNoneToolChoice` boolean option to the `models.yml` schema for Anthropic-compatible endpoints that ignore `tool_choice: { type: "none" }` ([#21592](https://github.com/can1357/oh-my-pi/pull/21592) by [@eggpeat](https://github.com/eggpeat)).
- "Progress updates instead of summaries" setting (Model → Thinking): Claude Fable 5, Mythos 5.1+, Opus 5.5 and Sonnet 5.5 show short notes between tool calls in place of thinking summaries.
- "Anthropic Cache Keepalive" setting (Model → Retry & Fallback): keeps a Claude subscription session's prompt cache warm while you are active, where Anthropic offers it.
- Added `tools.approvalKeys: strict` so approval prompts ignore Enter and the arrow keys and answer only to a click, the approve key (Ctrl+Enter) or Esc ([#21419](https://github.com/can1357/oh-my-pi/issues/21419))
- Added `agent://peers` details (cwd, session file and ID, last activity) and `agent://peers?json` ([#21567](https://github.com/can1357/oh-my-pi/issues/21567))
- Added `--agent-name <name>` to set the agent name that rule `agents` scoping matches in `--mode rpc` / `-p` sessions ([#21415](https://github.com/can1357/oh-my-pi/issues/21415))
- Added a per-pool `freshAgents` option to eval `workpool()` (Python `fresh_agents`) that overrides `eval.workpool.freshAgents` ([#16699](https://github.com/can1357/oh-my-pi/issues/16699))
- Added `eval.envPassthrough.names` and `eval.envPassthrough.prefixes` to pass extra environment variables to Python eval kernels; provider API keys stay blocked ([#14960](https://github.com/can1357/oh-my-pi/issues/14960))
- Added an `inject` option to the RPC `btw` command; the completed `btw_record` frame carries the parsed `<inject>` prompt ([#21389](https://github.com/can1357/oh-my-pi/issues/21389))
- Added `/session unpin` to drop an account pinned with `/session pin` ([#21368](https://github.com/can1357/oh-my-pi/issues/21368))
- Added opt-in `input.confirmClear` (`off` / `double` / `confirm`) so Ctrl+C asks before clearing a non-empty prompt ([#21547](https://github.com/can1357/oh-my-pi/issues/21547))
- Added opt-in `input.confirmInterrupt` so Esc asks before stopping a running main-agent turn ([#21229](https://github.com/can1357/oh-my-pi/issues/21229))
- Added a `platforms` field to MCP server entries; servers for other operating systems are skipped and listed under "Other platforms" in `/mcp list` ([#20909](https://github.com/can1357/oh-my-pi/issues/20909))
- Added `--only-mcp <names>` and `mcp.allowedServers` to limit a session to named MCP servers ([#19573](https://github.com/can1357/oh-my-pi/issues/19573))
- Added `lsp.projectConfig`, `lsp.localBinaries` and `lsp.workspaceDiagnostics` (user config only) to stop a project from supplying LSP config, server binaries, or workspace diagnostic commands ([#18204](https://github.com/can1357/oh-my-pi/issues/18204))
- Added `task.maxEffortByModel` to cap subagent thinking effort per model, including retry fallbacks ([#16728](https://github.com/can1357/oh-my-pi/issues/16728))
- The AutoQA consent prompt now shows the report it would send before you allow sharing ([#17217](https://github.com/can1357/oh-my-pi/issues/17217))
- Added agent frontmatter `memory: false` to run a subagent without memory recall, memory tools, or auto-learn ([#19785](https://github.com/can1357/oh-my-pi/issues/19785))
- Added `task.peerMessaging`; set it to `false` to stop subagents messaging peers and the main agent ([#20963](https://github.com/can1357/oh-my-pi/issues/20963))
- Added `live.sleepPrevention` (`off`/`idle`/`display`) to keep the machine awake for a connected `/live` call ([#21221](https://github.com/can1357/oh-my-pi/issues/21221))
- Added `tui.titlePrefix` to put a marker (e.g. a per-profile emoji) in front of the live terminal title ([#20839](https://github.com/can1357/oh-my-pi/issues/20839))
- Added `launch.ownerNotifications`; set it to `false` so bash services stay in `proc://` without sending exit or notify events to a session ([#21015](https://github.com/can1357/oh-my-pi/issues/21015))
- Added `mcp.acpServers` to load named on-disk MCP servers into ACP sessions alongside the host's `mcpServers` ([#16783](https://github.com/can1357/oh-my-pi/issues/16783))
- Extensions can hide skills from the `<skills>` listing with `ctx.hideSkill(name)` / `ctx.unhideSkill(name)` and read `ctx.skills`; hidden skills stay loadable ([#21279](https://github.com/can1357/oh-my-pi/issues/21279))
- Extensions can read the composer's Vim mode, pending command and Visual selection through `ctx.ui.composer.vimState()` and `onVimChange()` ([#20861](https://github.com/can1357/oh-my-pi/issues/20861))
- Extensions can answer tool approvals on the user's behalf, for example from another device; the first answer wins and the terminal dialog closes with a notice ([#21356](https://github.com/can1357/oh-my-pi/pull/21356) by [@Rinai-R](https://github.com/Rinai-R))

### Fixed

- On Windows the bash tool resolves paths the way Git Bash does: `test -x`, `ls`, `stat` and running `dir/java` find `dir/java.exe`, so Gradle, `gradlew` and Maven accept `JAVA_HOME`; `/usr/bin`, `/bin` and `/etc` reach Git's install, so `/usr/bin/env` and `#!/usr/bin/env` scripts run; and `/tmp` is the temp directory in shell builtins as in the utilities ([#18937](https://github.com/can1357/oh-my-pi/issues/18937))
- Fixed `tui.autoGraph` chart category names running into the bars, and bold group names into their members, when the chart sets in DejaVu Sans ([#16623](https://github.com/can1357/oh-my-pi/issues/16623))
- Plan Review's `a` annotates the plan line the cursor is on, so after End it reaches the plan's final lines and every line of a plan taller than the screen can be annotated ([#21394](https://github.com/can1357/oh-my-pi/issues/21394), [#21496](https://github.com/can1357/oh-my-pi/pull/21496) by [@JamieJ5926](https://github.com/JamieJ5926))
- `/login` shows the sign-in link under the dialog box without borders, so selecting it in the terminal copies only the URL ([#21550](https://github.com/can1357/oh-my-pi/issues/21550))
- Resumed sessions reuse the memory block from their first request, so a lesson learned in another session no longer rewrites the prompt cache ([#15704](https://github.com/can1357/oh-my-pi/issues/15704), [#21557](https://github.com/can1357/oh-my-pi/pull/21557) by [@JamieJ5926](https://github.com/JamieJ5926))
- Fixed subagents in the parent's working directory editing the wrong checkout: they are told where relative paths resolve and to use absolute paths for another checkout ([#13370](https://github.com/can1357/oh-my-pi/issues/13370))
- Fixed attached sessions launching redundant daemons during an in-place daemon upgrade or after a daemon exit ([#21595](https://github.com/can1357/oh-my-pi/issues/21595))
- Fixed browser `tab.type()` refusing a field whose focus handler opens a picker with its own input; the keys now go to the picker's input, as a user's would
- Fixed relay `tab.waitForDownload()` returning a download that finished before the wait without letting the site start more downloads, so Chrome's "download multiple files" prompt could still appear
- Fixed an ACP client disconnecting right after `session/new` causing an unhandled error when omp sent the session's first updates
- Fixed `/fork pane` and `/fork tab` in Herdr desktop app terminals reporting that no multiplexer was detected; they now open the fork as a pane of the current tab or a new tab of the current space ([#21387](https://github.com/can1357/oh-my-pi/issues/21387))
- Fixed thinking, replies and tool-call previews arriving only once each block finished while secret redaction is on; they stream again, holding back only text that may still be part of a secret
- Fixed the raw SSE debug view staying empty while secret redaction is on; provider frames are now shown with secrets masked
- Fixed Bash and eval file-change previews freezing the terminal on large edits; changes that exceed the preview limit are still listed
- Fixed terminal pauses when loading Git tags in repositories with many tags
- Fixed todo "Task not found" errors to explain tasks are named by exact text and list open task labels ([#20822](https://github.com/can1357/oh-my-pi/issues/20822))
- Fixed omp crashing on startup on Windows when a junction-linked plugin is refused (e.g. inside Tern or over SSH); the plugin is now skipped with a warning ([#14315](https://github.com/can1357/oh-my-pi/issues/14315))
- Fixed Cursor sessions growing by megabytes per turn: server records are stored once in the session blob store ([#15816](https://github.com/can1357/oh-my-pi/issues/15816))
- Fixed the RPC backpressure spool growing to tens of GB by merging streaming deltas while the host lags ([#16139](https://github.com/can1357/oh-my-pi/issues/16139))
- Fixed browsers launched through `app.path` running forever after their tabs closed without `kill`; they now end with the session that opened them ([#15953](https://github.com/can1357/oh-my-pi/issues/15953))
- Fixed `/usage` showing pooled quota as available when an account's exhausted longer window blocks its shorter ones ([#20085](https://github.com/can1357/oh-my-pi/issues/20085))
- Stopped warning when default local model servers aren't running. Sessions share a one-minute retry window; manual refresh still probes immediately.
- Fixed `glob` returning nothing for names with spaces or literal braces, and explained when a path was split into several entries ([#12179](https://github.com/can1357/oh-my-pi/issues/12179))
- Fixed block edits anchored at the first `///` or `/** */` doc comment of a C#, C++, TypeScript or Java declaration being refused as a single-line block ([#16360](https://github.com/can1357/oh-my-pi/issues/16360))
- Fixed read-only task subagents arming prewalk and getting nudges they cannot act on ([#16385](https://github.com/can1357/oh-my-pi/issues/16385))
- Fixed the daemon client respawning a daemon on every dial when it cannot bind its endpoint, writing one fatal log per attempt; start failures now back off and log once ([#19628](https://github.com/can1357/oh-my-pi/issues/19628))
- Fixed `lsp diagnostics` reporting OK while a language server is still indexing; `lsp status` shows the open progress ([#17716](https://github.com/can1357/oh-my-pi/issues/17716))
- Fixed the shared LSP daemon not saying why one server split into several identities; `lsp status` names the differing inputs ([#21540](https://github.com/can1357/oh-my-pi/issues/21540))
- Fixed terminal pauses when preparing shell command visualizations and replay
- Fixed bash results storing the whole shell trace in session files; the saved trace keeps only its newest replay records ([#21490](https://github.com/can1357/oh-my-pi/issues/21490))
- Fixed saved bash traces keeping expanded arguments and assignment values ([#18709](https://github.com/can1357/oh-my-pi/issues/18709))
- Fixed bash runs silently losing their output tail when the native output stream stopped early; the result now carries an `[output incomplete …]` notice ([#18250](https://github.com/can1357/oh-my-pi/issues/18250))
- Fixed `lsp` reporting "no pyproject.toml … in the file's directory or its parents" for files in a project outside the session directory; a root marker above the file now starts that server from PATH (never from the other project's `.venv` or `node_modules`) ([#21604](https://github.com/can1357/oh-my-pi/issues/21604))
- In a Tern pane, Stencil services (Spotlight, `omp stream`, `omp clip`, `omp skill`) use the Stencil account Tern is signed in to when omp has no Stencil `/login` or `STENCIL_API_KEY`; Tern keeps the refresh token and hands omp short-lived access tokens.
- Tool approvals answered in an ACP client are now saved in the session file like terminal approvals, so `omp stats` and session observers can see them and tell when a session is waiting on the client's permission dialog
- Pasting a file name or readable slug such as `PrayStation_POEM_6_DOME_v2.mp4` no longer triggers "Secret detected (High-entropy token)" ([#21586](https://github.com/can1357/oh-my-pi/issues/21586))
- A project's `AGENTS.md` or `CLAUDE.md` now loads when the repository root (or the working directory, outside a repository) has a name starting with `.`, such as a dotfiles repository cloned to `~/.dotfiles` ([#21590](https://github.com/can1357/oh-my-pi/issues/21590))

Older entries are archived in [packages/coding-agent/CHANGELOG.md@3df74c1c914b](https://github.com/can1357/oh-my-pi/blob/3df74c1c914b6aef6b31625e800d34d2bf07ca7d/packages/coding-agent/CHANGELOG.md).
## [19.4.2] - 2026-12-03

### Breaking Changes

- `/slow` now toggles slow mode without arguments and accepts `on` or `off`. Use `/session info` to check slow mode and the fast tier; `/slow status` was removed.
- Replace `images.autoResize: false` with `images.noAutoResize: true` to keep attachments at their original size. Images resize by default, and the old setting is not migrated ([#18196](https://github.com/can1357/oh-my-pi/issues/18196), [#20432](https://github.com/can1357/oh-my-pi/pull/20432) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Browser `select()` now returns the selected option as `{value, label, index}`, `null` when none is selected, or an array of option objects for a multi-select, instead of an array of values.
- RPC `switch_session` now takes `sessionId` instead of `sessionPath`, using the same ID lookup as `--resume <id>`.

### Added

- An opt-in `input.confirmExit` gate (off by default) for the exit chord on an empty editor: `double` asks for a second `Ctrl+D` within a short window (like double `Ctrl+C`), and `confirm` shows a yes/no dialog whose default keeps the session ([#21378](https://github.com/can1357/oh-my-pi/issues/21378), [#21465](https://github.com/can1357/oh-my-pi/pull/21465) by [@koeria](https://github.com/koeria))
- Pasted credentials become lock chips before entering the draft. Save them by name for `@s:` autocomplete, or leave the name blank for a session-only secret. Manage saved IDs with `/secrets` or `omp secrets`. `secrets.enabled: on` also scans configured and credential-shaped values; `off` disables protection.
- Images, videos, pasted text, model tags, skills, mentions, and secrets keep their chips through the editor, queue, transcript, and RichText clipboard in omp and Tern. Numbered chips show the icon before `#N` and stay colored inside inline code.
- Replies can cite attachments, pasted blocks, and tagged models as `$$IMG1$$`, `$$VID1$$`, `$$ATT1$$`, or `$$MDL1$$`; they render as chips whose hover card previews the image, block, or model in Tern. Short pastes collapsed while drafting now send as plain text.
- Set a provider's `type` in `models.yml` to a serving engine (`vllm`, `sglang`, `tensorrt-llm`, `dynamo`, `lmdeploy`, `mlx-lm`, `mistral.rs`, `tabbyapi`, `koboldcpp`, `localai`, `xinference`, `llama.cpp`, `lm-studio`, or `ollama`) or gateway (`litellm` or `openrouter`) to give a custom-named endpoint that engine's or gateway's model rules, such as how thinking is turned off; `api` then defaults to `openai-completions`. Custom-named `ollama` and `lm-studio` discovery providers now get their engine's rules too, and a provider named after an engine (`vllm-fast`, `acme-sglang`) gets its rules without `type`. An unknown `type` or `compat.reasoningDisableMode` maps to the closest known value with a warning (`vLLM` → `vllm`, `aphrodite` → `vllm`, `none` → `none-effort`) instead of failing the file. `compat.thinkingFormat` now accepts `kimi` and `chat-template`.
- Custom OpenAI-compatible providers without a `type` now have their serving engine or gateway detected. Detection uses only GET requests with the provider's own credentials: `/models`, plus a few engine-specific routes when the model list doesn't identify the server. The provider then follows that engine's rules, as if `type` were set. Results are cached per provider and base URL for 7 days, or 1 day when nothing matched. Set `type` to skip detection or override its result.
- Reasoning models on custom OpenAI-compatible providers with no type, detected engine, or known host now learn their thinking controls from the server. The first request with thinking off sends 5 small probes at once (one per off encoding) and uses the first one that actually stops reasoning. The first request with a thinking level checks the model's own levels in the format the catalog resolved. Each direction is probed once per endpoint and model and cached in `models.db` for 30 days. To skip probing, set `type`, `compat.thinkingFormat`, or `compat.reasoningDisableMode`.
- Use `/sampling temperature|top_p|top_k <value>` to set a sampling override saved with the current session. `/sampling` shows all three values; use `default` to clear an override.
- `omp wm-bench` estimates models' reliable working-memory span by filtering and sorting progressively larger shuffled lists of up to 6,000 Korean and Chinese names, bisecting the cutoff and anchoring against measured open models.
- `omp size-bench` estimates model parameter count, dense/MoE equivalents, refusal deflation, and frequency-tier recall using incompressible Wikidata founding years and Project Gutenberg next-word memorization, calibrated on 30 open-weight models.
- Windows release executables and native addons now carry timestamped Authenticode signatures. GitHub release binaries can be verified against an attested checksum manifest with a detached signature (`SHA256SUMS.txt.p7s`).
- Eligible text changes made through Bash and eval now appear as Edit or Write cards and are preselected by `/commit` and `commit.draft()` in the destination Git worktree, including sibling worktrees and Git-backed ovnfs checkouts. This covers new files and writes by any program on Linux, and by Python, Node or Bun elsewhere. Ignored files, sensitive paths, binaries and files over 4 MiB are skipped. `ovnfs apply`, `land` and `pull` also record net text changes with a compatible ovnfs daemon.
- Use `/model` or `/switch` to change the session model, or `--model` to choose it at startup. All three accept service-tier suffixes such as `opus:fast` alongside thinking levels. The TUI commands share a picker with tier and thinking controls and still complete role aliases. `@model` and `^model` mentions can set a subagent's tier, including `:std` to override `/fast`; unsupported tiers are rejected for startup and left as plain text in mentions.
- Browser `tab.form(selector?)` summarizes form fields, labels, current values, choices and submit buttons without raw HTML and masks passwords. Browser `fill` and `type` also verify submitted values for custom controls such as date pickers and warn when the values remain unchanged.
- Browser clicks and double-clicks can wait for overlays to clear with `waitUnobscured`, including frame and element-handle clicks. Blocked clicks and inputs identify the covering element or dialog when possible.
- Browser calls report in-page dialogs as they appear. Use `tab.pageDialogs()` to list open dialogs or `tab.onDialog(fn)` inside `tab.run` to handle new ones. On macOS, browser calls also report native Chrome prompts with their text and buttons; use `browser.chromeDialogs()` to list them and `browser.answerChromeDialog()` to answer or dismiss them.
- `tab.act` opens hover menus as needed and accepts parent-qualified targets. `tab.observe()` provides paths for menu items and duplicate names so you can target the right element.
- `tab.waitForDownload()` accepts a destination folder and filename, and `tab.fetchFile()` saves a URL using the page's session. Download results report filenames, final URLs, MIME types, and completion, interruption or blocking details. PDFs opened in Chrome's viewer are saved as downloads, and downloads without an active wait report where they were saved. In relay mode, `browser.allowDownloads(origin)` permits multiple downloads for a site; download waits request that permission automatically and report when Chrome still blocks it.
- `omp stats --predictions` reports how often you accepted composer alternatives in saved sessions.
- The `usage` status segment shows how many accounts for the active model are quota-limited and when they reset. `/usage` lists the affected accounts as exhausted until reset.
- `completion(model="@<role>")` runs a configured model role: the first available model it lists answers; `retry.fallbackChains` entries are tried on failure ([#21263](https://github.com/can1357/oh-my-pi/issues/21263), [#21497](https://github.com/can1357/oh-my-pi/pull/21497) by [@JamieJ5926](https://github.com/JamieJ5926))
- SDK sessions using `restrictToolNames` can opt in to tools from their bound extensions with `allowRestrictedExtensionTools: true`, including same-name overrides and restricted subagents. These tools start active only when listed in `toolNames` ([#20291](https://github.com/can1357/oh-my-pi/issues/20291)).
- The prompt editor now supports redo outside Vim mode. The default shortcut is `Ctrl+^`, configurable with `tui.editor.redo` ([#20587](https://github.com/can1357/oh-my-pi/issues/20587), [#20712](https://github.com/can1357/oh-my-pi/pull/20712) by [@softsock](https://github.com/softsock)).
- Launchers can supply their own session UUID with `--session-id` or RPC `open_session` to open an existing session or create it if missing. The CLI also accepts the ID with `--fork` and `--no-session`, and RPC `new_session` accepts a caller-supplied `sessionId`.
- Set `providers.openaiExternalWebAccess: false` to limit OpenAI API web search to cached results without live page fetches. Healthcare models then search only their clinical index.
- MCP elicitation forms display server-provided choice labels and render Markdown emphasis and code in messages ([#21195](https://github.com/can1357/oh-my-pi/pull/21195) by [@akainth015](https://github.com/akainth015)).
- Added `local/gigaam-multilingual-v2` for local dictation in 21 languages, including Russian, Kazakh, Uzbek and Tatar, with punctuation ([#21425](https://github.com/can1357/oh-my-pi/pull/21425) by [@CherkaSSH](https://github.com/CherkaSSH)).
- `/resume` shows the provider and model of each session's last reply when available and lets you search by either ([#20513](https://github.com/can1357/oh-my-pi/pull/20513) by [@thekitaev](https://github.com/thekitaev)).
- Native frontends distinguish queued steering messages from messages waiting for the turn to yield with send and clock icons ([#21442](https://github.com/can1357/oh-my-pi/pull/21442) by [@Xytronix](https://github.com/Xytronix)).
- Native frontends preview images when you hover over their read rows, even when the image gallery is collapsed.
- ACP `tool_call` updates carry the call's intent label as `_meta.intent` (live and on session load), so clients can show it beside command and eval titles that otherwise hide it ([#21517](https://github.com/can1357/oh-my-pi/pull/21517) by [@aiguy110](https://github.com/aiguy110)).
- `prewalk.escalateTimeoutMs` (default 1000) sets how long `prewalk.auto: escalate` waits for the judge, so a judge slower than a second can still move tasks to the planning model ([#21432](https://github.com/can1357/oh-my-pi/pull/21432) by [@akhosravian](https://github.com/akhosravian))

### Changed

- A turn that loops in its reasoning is now recovered within the model request. If it still fails, the session retries the unchanged turn without adding a hidden redirect message.
- When Gemini plans for 64 headers without calling a tool, the reasoning is now kept and the turn continues within the same model request. It is no longer discarded and restarted, and no "Interrupted … planning headers" notice is shown.
- Independent tool calls in the same model reply now run in parallel. Calls that depend on earlier work still wait for it, so searches see earlier shell and file edits while unrelated tools can proceed.
- The shell's `find` walks large directory trees up to 1.8× faster.
- The eval commit helper can amend any commit that was `HEAD` when the draft was made, including your own commits. It refuses to amend if `HEAD` has since moved.
- The model switcher lists display names and shows exact `provider/id` identifiers in tooltips and in the highlighted model's thinking bar.
- Native frontends show filenames in multi-file read and edit headers instead of just a file count.
- Background Bash and eval jobs use readable IDs such as `cargo-build` and `eval-py`, with numeric suffixes for repeats.
- The all-projects `/resume` view ranks sessions by recency or search relevance rather than grouping them by folder. Each result still names its folder, and compatible Tern clients can scroll large session lists more quickly.
- Bash `pgrep`, `pkill` and `pidwait` treat unquoted pattern words as a single phrase rather than matching each word separately.
- Grouped providers in `/login` now show whether any of their sign-in methods is connected.

### Fixed

- Edits now preview and apply the final patch even when the provider skips or revises streamed arguments, instead of failing with “Missing file target” or writing a stale edit.
- The TUI no longer crashes when `read` displays a semicolon-separated path list starting with a URL or a URL result with non-URL details ([#21579](https://github.com/can1357/oh-my-pi/issues/21579)).
- Mid-prompt skill autocomplete, including after `/queue`, now uses command history to break ties between equally good matches ([#21578](https://github.com/can1357/oh-my-pi/issues/21578)).
- The full-screen `/btw` history view keeps the keys when a question or approval opens behind it, so Esc still closes it and the prompt takes the keys afterwards instead of the TUI appearing frozen ([#21573](https://github.com/can1357/oh-my-pi/issues/21573)).
- The usage status-line segment shows the Claude subscription plan (e.g. `Max 20x`) when the plan is only in the report metadata ([#21537](https://github.com/can1357/oh-my-pi/issues/21537), [#21549](https://github.com/can1357/oh-my-pi/pull/21549) by [@JamieJ5926](https://github.com/JamieJ5926))
- A `skill://` read of a name no loaded skill owns no longer rebuilds the base system prompt, so rule and context file edits made on disk no longer invalidate the prompt cache ([#21526](https://github.com/can1357/oh-my-pi/issues/21526), [#21535](https://github.com/can1357/oh-my-pi/pull/21535) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Thinking off now stops reasoning for models such as DeepSeek V4.1 Flash on a hosted SGLang app whose engine cannot be detected. These models no longer keep reasoning because they were sent `reasoning_effort: "low"`.
- `omp if-bench` no longer aborts a turn solely because the model reuses reasoning vocabulary; exact repetition still trips the loop guard.
- `/dirs` shows the workspace directories in a "Workspace Directories" report that stays visible and can be copied, instead of a status toast that expired ([#21536](https://github.com/can1357/oh-my-pi/issues/21536)).
- Repeated `/restart` on Windows no longer leaves old OMP processes holding memory. The terminal stays attached until you quit ([#21544](https://github.com/can1357/oh-my-pi/issues/21544)).
- Esc closes `/settings` and returns input to the waiting prompt even if a question or selector opened behind it ([#21522](https://github.com/can1357/oh-my-pi/issues/21522)).
- Incoming IRC messages reach busy agents immediately in `interruptMode: wait` by moving running Bash or eval work to the background.
- `fd --prune` lists matching directories and skips only their contents.
- Chrome relay download helpers now find downloads started in popups or new tabs and report what they saw on timeout instead of hanging or returning an empty list.
- Printing browser tab, frame or element handles in JavaScript eval shows a short identifier instead of listing every helper method.
- Browser calls that exceed their time budget now raise a catchable eval error identifying the call and its time limit instead of hanging the cell.
- Interrupting JavaScript eval during a host call now preserves JavaScript globals. Eval reports which call was interrupted and whether state survived. On Windows, cancelling or timing out a Python cell now interrupts it without immediately discarding the kernel and its variables ([#20716](https://github.com/can1357/oh-my-pi/issues/20716)).
- Chrome relay tabs stay attached to the session when they visit PDF viewers, browser pages or other extension pages. Errors identify the current destination, navigation helpers still work, and normal browser control resumes on a supported page.
- Reopening a named browser tab reports its current URL and title, and `browser.targets()` lists each Chrome tab only once across relays.
- `omp browser-relay install --profile <dir>` installs into the requested profile even if the extension is already installed in another profile ([#21456](https://github.com/can1357/oh-my-pi/issues/21456)).
- Nerd Font symbols are restored after startup in Tern and after the icon handshake in Glyph Protocol terminals such as Rio.
- Stale hashline edits show where anchored lines moved or changed and reject edits aimed at an old line number that now points to unrelated text ([#17874](https://github.com/can1357/oh-my-pi/issues/17874)).
- Local multilingual Whisper detects the spoken language when `stt.language` is unset instead of defaulting to English ([#17409](https://github.com/can1357/oh-my-pi/issues/17409)).
- Approving a plan with too little context to compact now runs it on the intended execution model. Manual compaction and compact-first model switching report “Nothing to compact” as a warning rather than a failure ([#21409](https://github.com/can1357/oh-my-pi/issues/21409)).
- `omp models` and `omp models find` no longer execute `!command` credentials or headers while listing models. `omp models refresh` still executes them ([#21217](https://github.com/can1357/oh-my-pi/pull/21217) by [@dev-dami](https://github.com/dev-dami)).
- Mounted tool output reaches pipes and redirects in full, and reading spilled logs preserves long single-line output without requiring `:raw` ([#21396](https://github.com/can1357/oh-my-pi/issues/21396), [#13947](https://github.com/can1357/oh-my-pi/pull/13947) by [@pedropaulovc](https://github.com/pedropaulovc)).
- Python installed through proto now works in `omp setup python --check` and Python eval ([#21364](https://github.com/can1357/oh-my-pi/issues/21364), [#21418](https://github.com/can1357/oh-my-pi/pull/21418) by [@J4ck1e2000](https://github.com/J4ck1e2000)).
- ACP prompts return a JSON-RPC error when the final provider request fails instead of reporting a successful turn ([#11644](https://github.com/can1357/oh-my-pi/issues/11644), [#21417](https://github.com/can1357/oh-my-pi/pull/21417) by [@J4ck1e2000](https://github.com/J4ck1e2000)).
- The Bash tool advertises its effective timeout ceiling so the model can request valid timeouts ([#21328](https://github.com/can1357/oh-my-pi/issues/21328), [#21381](https://github.com/can1357/oh-my-pi/pull/21381) by [@koeria](https://github.com/koeria)).
- Advisors paused by quota limits resume queued reviews without losing their conversation when credentials become available. Advisor configuration also warns about unavailable models and preserves the existing selection until you replace it ([#20551](https://github.com/can1357/oh-my-pi/issues/20551), [#21145](https://github.com/can1357/oh-my-pi/pull/21145) by [@J4ck1e2000](https://github.com/J4ck1e2000), [#21144](https://github.com/can1357/oh-my-pi/pull/21144) by [@J4ck1e2000](https://github.com/J4ck1e2000)).
- Background job notices show deadlines without implying jobs have stopped, and the transcript distinguishes failed and cancelled jobs from successful ones ([#21227](https://github.com/can1357/oh-my-pi/issues/21227), [#21250](https://github.com/can1357/oh-my-pi/pull/21250) by [@Bensonluo](https://github.com/Bensonluo), [#21357](https://github.com/can1357/oh-my-pi/issues/21357)).
- TTSR rules inspect the replacement text in batch edits, so removing blocked text no longer triggers a rule and multiline replacements are checked correctly ([#21261](https://github.com/can1357/oh-my-pi/pull/21261) by [@eggpeat](https://github.com/eggpeat)).
- Automatic context compaction respects provider retry settings and quota reset waits on the final fallback without compounding retries ([#21137](https://github.com/can1357/oh-my-pi/pull/21137) by [@Maziar123](https://github.com/Maziar123)).
- Typing in the `/marketplace` plugin picker filters the plugin list to the names you type, including plugins below the first page ([#21395](https://github.com/can1357/oh-my-pi/issues/21395), [#21494](https://github.com/can1357/oh-my-pi/pull/21494) by [@JamieJ5926](https://github.com/JamieJ5926))
- ACP keeps plan mode active if the client cannot show approval forms. When the client supports them, approval waits as long as needed without opening duplicate dialogs ([#11686](https://github.com/can1357/oh-my-pi/issues/11686), [#20424](https://github.com/can1357/oh-my-pi/pull/20424) by [@JamieJ5926](https://github.com/JamieJ5926), [#21296](https://github.com/can1357/oh-my-pi/issues/21296)).
- Hindsight no longer injects memories mid-session after a failed first-turn recall, and it retains unsaved turns when the session ends, including sessions shorter than the auto-retain interval ([#21424](https://github.com/can1357/oh-my-pi/issues/21424), [#21426](https://github.com/can1357/oh-my-pi/pull/21426) by [@pedropaulovc](https://github.com/pedropaulovc), [#21290](https://github.com/can1357/oh-my-pi/pull/21290) by [@enieuwy](https://github.com/enieuwy)).
- `wait` returns promptly when a background job finishes or the wait is cancelled, even if the background service is still connecting ([#16303](https://github.com/can1357/oh-my-pi/issues/16303)).
- ACP tool permission requests emit `tool_approval_requested` and `tool_approval_resolved` so extensions can track pending approvals ([#18637](https://github.com/can1357/oh-my-pi/issues/18637)).
- Steering a vibe worker as it yields no longer stops it, and `/pause` reports readiness when only paused workers remain ([#16490](https://github.com/can1357/oh-my-pi/issues/16490), [#17381](https://github.com/can1357/oh-my-pi/issues/17381), [#21143](https://github.com/can1357/oh-my-pi/pull/21143) by [@J4ck1e2000](https://github.com/J4ck1e2000)).
- Linux headless browsers configured to present as Windows now report x86 and Windows 11 consistently in client hints ([#15979](https://github.com/can1357/oh-my-pi/issues/15979)).
- Chromium input helpers report when a field or checkable control does not retain the requested value ([#16356](https://github.com/can1357/oh-my-pi/issues/16356), [#21141](https://github.com/can1357/oh-my-pi/pull/21141) by [@J4ck1e2000](https://github.com/J4ck1e2000)).
- `tab.run` preserves the original error if cleanup fails, stops pending navigation that would stall cleanup, and reports meaningful messages for non-`Error` failures without killing the tab worker. A custom `page.on("dialog")` listener can handle a dialog before the default handler ([#16617](https://github.com/can1357/oh-my-pi/issues/16617)).
- `find` searches a single named file in full and reports an error if it is too large to search, rather than returning misleading partial results or no matches ([#16027](https://github.com/can1357/oh-my-pi/issues/16027), [#16114](https://github.com/can1357/oh-my-pi/pull/16114) by [@yuzu-octopus](https://github.com/yuzu-octopus)).
- Prompt-cache warming no longer incurs unnecessary requests after context rewrites or after a resumed subagent finishes ([#20898](https://github.com/can1357/oh-my-pi/issues/20898), [#21385](https://github.com/can1357/oh-my-pi/issues/21385)).
- When XDG directories are enabled, configuration migration and task caching respect them, preserving completed migration reviews ([#21388](https://github.com/can1357/oh-my-pi/pull/21388) by [@Parsifa1](https://github.com/Parsifa1)).
- The first snapcompact run no longer freezes the TUI, and switching a snapcompacted session to a text-only model preserves your recent instructions ([#21366](https://github.com/can1357/oh-my-pi/issues/21366), [#8792](https://github.com/can1357/oh-my-pi/issues/8792), [#21146](https://github.com/can1357/oh-my-pi/pull/21146) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Sessions without an agent ID no longer see other agents' evicted background-job records ([#21268](https://github.com/can1357/oh-my-pi/pull/21268) by [@eggpeat](https://github.com/eggpeat)).
- Bash still refuses the broad `pkill -f .` pattern when zombie processes or empty command lines are present ([#21318](https://github.com/can1357/oh-my-pi/pull/21318) by [@sjawhar](https://github.com/sjawhar)).
- Marketplace plugins load their dependencies after install or upgrade. `omp plugin doctor` reports missing marketplace dependencies, and `--fix` installs them ([#16602](https://github.com/can1357/oh-my-pi/issues/16602), [#19977](https://github.com/can1357/oh-my-pi/pull/19977) by [@JamieJ5926](https://github.com/JamieJ5926)).
- `browser.open` tolerates slow Chromium startup and reports when Chrome exits before it can connect ([#21292](https://github.com/can1357/oh-my-pi/issues/21292)).
- Extensions that preserve the base system prompt no longer cause the first request to repeat the full tool inventory ([#21168](https://github.com/can1357/oh-my-pi/issues/21168)).
- ACP clients receive progress and results on the original `task` call when a completed background agent is messaged and starts another run ([#21169](https://github.com/can1357/oh-my-pi/issues/21169)).
- Home and End in `/resume` jump to the first and last session.
- Skill descriptions reach the system prompt in full so truncation does not remove trigger phrases ([#15598](https://github.com/can1357/oh-my-pi/issues/15598), [#21105](https://github.com/can1357/oh-my-pi/pull/21105) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Edits to files over 4 MB no longer stall on syntax analysis. The editor also accepts quoted `Replace Block` patches and handles CRLF patch payloads without writing stray carriage returns ([#21323](https://github.com/can1357/oh-my-pi/issues/21323), [#21251](https://github.com/can1357/oh-my-pi/pull/21251) by [@eggpeat](https://github.com/eggpeat)).
- Model selection hides Claude on Vertex models when the project or location needed to build their request URL is missing. Vertex Gemini models are unaffected ([#21158](https://github.com/can1357/oh-my-pi/pull/21158) by [@sjawhar](https://github.com/sjawhar)).
- `/restart` and OSC 7577 session restore preserve the active working directory instead of reusing a stale startup path ([#21257](https://github.com/can1357/oh-my-pi/pull/21257) by [@eggpeat](https://github.com/eggpeat)).
- With `images.describeForTextModels` enabled, new prompt images are described in the current turn instead of being replaced with omission placeholders ([#21280](https://github.com/can1357/oh-my-pi/issues/21280)).
- Reading an `arxiv.org/pdf/<id>` URL returns the full paper text again ([#21297](https://github.com/can1357/oh-my-pi/pull/21297) by [@Xytronix](https://github.com/Xytronix)).
- The prompt composer keeps attachment chips, borders and the status line visible when space is tight. Spellcheck and autocorrect no longer affect skill, mention or attachment chips ([#21288](https://github.com/can1357/oh-my-pi/issues/21288), [#21377](https://github.com/can1357/oh-my-pi/pull/21377) by [@aleister1102](https://github.com/aleister1102)).
- `ast_edit` calls with a JSON-encoded `paths` value no longer crash the transcript or prevent sessions from resuming ([#21343](https://github.com/can1357/oh-my-pi/issues/21343)).
- New Hindsight seed mental models get a full refresh every Sunday at 03:00 UTC to limit growth from incremental updates. This requires Hindsight 1.1 or later; existing models keep their schedules ([#21353](https://github.com/can1357/oh-my-pi/pull/21353) by [@enieuwy](https://github.com/enieuwy)).
- Clearing the artifact cache from `/debug` removes only artifact directories from sessions unused for 30 days and preserves session transcripts ([#21361](https://github.com/can1357/oh-my-pi/issues/21361)).
- Persistent headless and WebKit tabs can close when idle after you leave their session. Forks and branches retain them, and Chrome relay tabs stay open ([#21359](https://github.com/can1357/oh-my-pi/issues/21359), [#21386](https://github.com/can1357/oh-my-pi/pull/21386) by [@joesphan](https://github.com/joesphan)).
- A subagent or `/tan` clone named after a session folder entry (`local`, `mcp`, …), a Windows device name, or another agent in different letter case now gets a numbered id such as `local-2`, so a failed `/tan` start no longer deletes the session's `local://` files ([#21518](https://github.com/can1357/oh-my-pi/pull/21518) by [@sjawhar](https://github.com/sjawhar))
- Subagent ids are cleaned to letters, digits, `-` and `_` (a task named `my task` gets the id `mytask`), and a nested subagent no longer reuses the id of an earlier child of its parent ([#21518](https://github.com/can1357/oh-my-pi/pull/21518) by [@sjawhar](https://github.com/sjawhar))
- The agent no longer re-reads an image file you attached just to look at it ([#21458](https://github.com/can1357/oh-my-pi/pull/21458) by [@koeria](https://github.com/koeria))
- `models.yml` `discovery:` providers and extension providers now refetch their model list once it is 2 hours old, like built-in providers, so a model they start serving reaches new sessions and the model picker within hours instead of staying hidden for up to a day ([#21441](https://github.com/can1357/oh-my-pi/pull/21441) by [@Xytronix](https://github.com/Xytronix))
- A failure to list the processes a session's bash calls left running no longer ends the run without its `session_stop` hooks and the other end-of-run steps; the leftover reminder and session-end cleanup are skipped with a warning instead ([#21435](https://github.com/can1357/oh-my-pi/pull/21435) by [@Xytronix](https://github.com/Xytronix))
- The push-to-talk microphone glyph shows again in the prompt while recording, also with the hardware cursor (`showHardwareCursor`, the default) and in Vim normal mode, and the hardware cursor stays hidden meanwhile ([#21422](https://github.com/can1357/oh-my-pi/pull/21422) by [@kml93](https://github.com/kml93))
- The plugin settings detail shortens a marketplace plugin's install path from the OS home directory, so native Windows shows `~/.omp/...` instead of a full `C:\Users\...` path ([#21397](https://github.com/can1357/oh-my-pi/pull/21397) by [@jchanghong023](https://github.com/jchanghong023))
- Python discovery on Windows skips the Microsoft Store `python.exe`/`python3.exe` execution aliases, so venv setup no longer fails and Eval no longer selects an interpreter that opens the Store ([#21401](https://github.com/can1357/oh-my-pi/pull/21401) by [@jchanghong023](https://github.com/jchanghong023))
- On Windows, a redirected file's stream label no longer mixes `\` and `/` in its path, showing the file with the host's separators ([#21403](https://github.com/can1357/oh-my-pi/pull/21403) by [@jchanghong023](https://github.com/jchanghong023))
- `/fast` and `/ultrafast` TUI autocomplete again show whether Fast or Ultrafast is on, instead of only the static description ([#21404](https://github.com/can1357/oh-my-pi/pull/21404) by [@jchanghong023](https://github.com/jchanghong023))
- `omp mv` no longer fails on a stale or partially written session draft marker left by a crashed session, and no longer reads dead sessions' markers ([#21398](https://github.com/can1357/oh-my-pi/pull/21398) by [@jchanghong023](https://github.com/jchanghong023))
- The status line's active-time meter and spinner stop when the session reports idle, even if no `agent_end` reaches the UI, instead of counting up for the rest of the session ([#21399](https://github.com/can1357/oh-my-pi/pull/21399) by [@jchanghong023](https://github.com/jchanghong023))

## [19.4.1] - 2026-12-01

### Added

- With `task.crossInstance`, typing in a session gives the omp instances it messaged in the last 10 minutes a fresh 20-message budget, so human-in-the-loop exchanges between sessions are no longer refused. RPC-mode sessions (`--mode rpc`) now join cross-instance messaging, and RPC client prompts also refresh the budget ([#21241](https://github.com/can1357/oh-my-pi/issues/21241))
- Transcript blocks for aborted replies now flag the interruption, including Esc interrupts
- Signing in with `/login` or the setup wizard re-discovers the provider's models and selects a default model when none is set, so the status line no longer shows `no-model`
- Added `toolInterceptor.enabled` and `toolInterceptor.rules` to catch matching tool calls before approval, using regex patterns and/or `judge`-model questions, and redirect the agent with custom guidance ([#19642](https://github.com/can1357/oh-my-pi/pull/19642) by [@asuffield](https://github.com/asuffield))
- Added `hindsight.mentalModelMaxTokens` (env `HINDSIGHT_MENTAL_MODEL_MAX_TOKENS`). The built-in seed budgets went up to 4096 tokens, so mental model refreshes no longer get cut off ([#6300](https://github.com/can1357/oh-my-pi/issues/6300))
- Added the `ssh.multiplexing` setting (env `PI_SSH_MULTIPLEXING`); turning it off uses ssh_config as written, without ControlMaster options ([#17532](https://github.com/can1357/oh-my-pi/issues/17532))
- Status line: the `full` and `nerd` presets now include the `usage` segment, `showResetCredits: false` hides the saved-reset badge, and the model segment gains `showProvider`, `display` and `maxLength` options ([#9929](https://github.com/can1357/oh-my-pi/issues/9929), [#12915](https://github.com/can1357/oh-my-pi/issues/12915), [#20559](https://github.com/can1357/oh-my-pi/pull/20559) by [@Xytronix](https://github.com/Xytronix))
- GitHub tool: added `pr_update` to edit a PR's title, body, base, reviewers, assignees, labels, draft status and open/closed state. `file_read` lists directories and reads line ranges, `search_code` shows the matched line, and `pr_create` suggests the `owner:branch` form for fork branches ([#20968](https://github.com/can1357/oh-my-pi/pull/20968) by [@asuffield](https://github.com/asuffield))
- Added an opt-in `gitlab` tool (`gitlab.enabled`) for projects, files, issues, merge requests, discussions, search and CI pipelines/logs. `mr://` URLs now also support MR listings and cached overviews ([#20396](https://github.com/can1357/oh-my-pi/pull/20396) by [@asuffield](https://github.com/asuffield))
- The shell's `rg` rejects grep-style `-rn`/`-nr` with an error explaining that `-r` means `--replace`
- `edit` accepts `*** Insert Before Block:` and `*** Insert After Block:`
- Bash cards show whether a call read files, wrote them or ran an outside program, and show a diff or the new content for each changed file
- Added the `models.yml` options `compat.promptCacheSessionHeader`/`compat.sessionHeader` to set the session id header, and `compat.neutralizeDeepseekSpecialTokens`. `omp models --json` now reports compat overrides, with `extraBody` values redacted ([#20832](https://github.com/can1357/oh-my-pi/pull/20832) by [@dany-on-demand](https://github.com/dany-on-demand), [#17092](https://github.com/can1357/oh-my-pi/issues/17092))
- Added `--preset <name>` to start a session on a saved model preset ([#20306](https://github.com/can1357/oh-my-pi/pull/20306) by [@nick-maderight](https://github.com/nick-maderight))
- Credentials in `agent.db` can be encrypted with a master key stored in the OS credential vault. Fresh installs encrypt automatically when the vault can be used without a prompt. `auth.encrypt` (or `OMP_AUTH_ENCRYPT`) forces encryption on or off, and `omp auth key` prints or installs the key
- Added OSC 7577 Program Resume Protocol reporting, so supporting terminals can restore omp sessions after a crash or restart
- Added `display.toolActivity` (`detailed`, `concise`, `hidden`), which replaces `display.hideToolActivity` and migrates its saved values. `Ctrl+Shift+O` cycles through the modes ([#2785](https://github.com/can1357/oh-my-pi/issues/2785))
- Added the settings `wait.idleTimeout`, `compaction.summaryMaxTokens`, `find.timeoutMs`, `images.questionRouting: active`, `codexResets.expirySalvage` and `git.childRepoDiscovery` ([#18485](https://github.com/can1357/oh-my-pi/issues/18485), [#20029](https://github.com/can1357/oh-my-pi/issues/20029), [#18688](https://github.com/can1357/oh-my-pi/issues/18688), [#18335](https://github.com/can1357/oh-my-pi/issues/18335), [#18308](https://github.com/can1357/oh-my-pi/issues/18308), [#18232](https://github.com/can1357/oh-my-pi/issues/18232))
- Added `tui.showLinkUrl` to hide the URL shown after clickable named Markdown links ([#13162](https://github.com/can1357/oh-my-pi/pull/13162) by [@pavel-kalmykov](https://github.com/pavel-kalmykov))
- Speech: dictation supports xAI speech-to-text models and the local `local/parakeet-tdt-0.6b-v2` model. `models.yml` speech models accept `voice` and `speechFormats`, and `speech.cloud` speaks output through cloud speech models. Codex's 17 new live voices are available in `live.voice` ([#19184](https://github.com/can1357/oh-my-pi/pull/19184) by [@Xytronix](https://github.com/Xytronix), [#19183](https://github.com/can1357/oh-my-pi/pull/19183) by [@Xytronix](https://github.com/Xytronix))
- `/fast` now switches Devin models to their fast lanes, replacing the separate Devin Fast entries; set `tier.devin: priority` to start every session in fast mode
- The glob tool header shows the globs being searched, with syntax highlighting ([#20616](https://github.com/can1357/oh-my-pi/pull/20616) by [@JustasMasiulis](https://github.com/JustasMasiulis))
- Ask forms highlight `<mark>` text in the terminal and in Tern ([#19559](https://github.com/can1357/oh-my-pi/pull/19559) by [@pavel-kalmykov](https://github.com/pavel-kalmykov))
- Added a centered `tui.titleSpinner` style and made it the default; `braille` restores the old spinner ([#20729](https://github.com/can1357/oh-my-pi/issues/20729))
- `omp gc` now includes `tool_approvals` in session statistics and purges ([#20294](https://github.com/can1357/oh-my-pi/pull/20294) by [@asuffield](https://github.com/asuffield))
- Learned skills record where they came from; review them with `/skills learned` and remove one with `/skills forget <name>`. A notice appears when auto-learn creates a skill ([#2189](https://github.com/can1357/oh-my-pi/issues/2189), [#20440](https://github.com/can1357/oh-my-pi/pull/20440) by [@BadAd84](https://github.com/BadAd84))
- Esc hides slash-command output previewed above the editor while the agent streams, without interrupting the turn ([#17954](https://github.com/can1357/oh-my-pi/issues/17954))
- The install scripts can uninstall omp (`--uninstall`/`-Uninstall`); add `--purge` to also remove `~/.omp` ([#3351](https://github.com/can1357/oh-my-pi/issues/3351))
- Added an opt-in `tui.screen: fullscreen` mode with scrollback, search (`Alt+/`), jumping between prompts, and mouse selection and copy ([#2040](https://github.com/can1357/oh-my-pi/issues/2040), [#2103](https://github.com/can1357/oh-my-pi/pull/2103) by [@shoucandanghehe](https://github.com/shoucandanghehe), [#20766](https://github.com/can1357/oh-my-pi/pull/20766) by [@camjac251](https://github.com/camjac251))
- RPC: the `logout` response includes `signOutError` when the provider could not confirm revoking the login, and a new `clear_context` command (`RpcClient.clearContext()`) is available ([#16686](https://github.com/can1357/oh-my-pi/issues/16686))
- Added the `kimi-code-global` provider (kimi.ai) for accounts outside mainland China, and relabeled `kimi-code` as "Kimi Code (China)". `KIMI_API_KEY` and `KIMI_CODE_GLOBAL_API_KEY` authenticate each provider. Quota usage accepts API keys, and web search follows your login region ([#15889](https://github.com/can1357/oh-my-pi/pull/15889) by [@z80dev](https://github.com/z80dev), [#960](https://github.com/can1357/oh-my-pi/pull/960) by [@tsubus](https://github.com/tsubus), [#12405](https://github.com/can1357/oh-my-pi/pull/12405) by [@evanmaranzano](https://github.com/evanmaranzano), [#20509](https://github.com/can1357/oh-my-pi/pull/20509) by [@digi4care](https://github.com/digi4care))
- Copilot sessions show server-reported AI credits, including subagent credits, in the footer, status line, `/session`, `/usage` and RPC stats. Billed attempts that a retry discards now count toward session usage and `omp stats` ([#20667](https://github.com/can1357/oh-my-pi/issues/20667), [#20806](https://github.com/can1357/oh-my-pi/pull/20806) by [@wapenshaw](https://github.com/wapenshaw))
- Extension API additions: `parentToolCallId`/`itemIndex` on `before_subagent_spawn`, `ctx.cancelAsyncJob(id)`, and the `agent_view_changed` event ([#19807](https://github.com/can1357/oh-my-pi/issues/19807), [#18033](https://github.com/can1357/oh-my-pi/issues/18033), [#16546](https://github.com/can1357/oh-my-pi/issues/16546))
- Added an "Insert as editable text" option to the large-paste menu ([#17037](https://github.com/can1357/oh-my-pi/issues/17037))
- `task` results include `model` and `fallback` attributes ([#16017](https://github.com/can1357/oh-my-pi/issues/16017))
- Added a terminal notification when a plan is ready for approval (controlled by `completion.notify`) ([#7724](https://github.com/can1357/oh-my-pi/issues/7724))
- MCP servers can ask you questions during tool calls, `mcp://` reads and prompt commands, shown as a form you can submit, decline or cancel ([#20270](https://github.com/can1357/oh-my-pi/pull/20270) by [@ilayu-blip](https://github.com/ilayu-blip))
- Session reports and toggles (such as `/tools`, `/context`, `/stats` and `/fast`) now run against a focused subagent instead of being refused. Sent to a headless subagent, they run against its session without using a model turn

### Changed

- The working row keeps showing the last tool's intent while the model works
- Opening a compacted session no longer shows a notice; the context gauge shows the compaction count instead
- `/move` and `/wt` interrupt a running turn instead of waiting, and tell the agent its new working directory
- Shell command previews show negation as `!` and draw `until` loops as `until`
- Tern: images the agent reads appear as cards, other files appear as chips, finished background commands show receipts with Show/Re-run, and clicking an agent opens its chat
- Pasted or dropped media shows its chip immediately with load progress instead of blocking typing
- Spotlight limits how much of long source ranges and eval output it shows, and collapses rows written by an edit
- The linux-x64 standalone binary is smaller
- Background results, notices and IRC messages that reach an idle agent within a second of each other now start a single turn
- Auto-QA reports strip personal data and secrets
- Faster rendering of grep, AST grep, LSP hover and folded shell previews; expanded grep always shows the first match ([#21200](https://github.com/can1357/oh-my-pi/pull/21200) by [@JustasMasiulis](https://github.com/JustasMasiulis), [#21199](https://github.com/can1357/oh-my-pi/pull/21199) by [@JustasMasiulis](https://github.com/JustasMasiulis))
- `statusLine.separator` now applies to the plain bar and to `top-rule-chip` ([#19084](https://github.com/can1357/oh-my-pi/issues/19084))
- `tui.motion` `reduced`/`none` skips the setup animations and the splash screen ([#18066](https://github.com/can1357/oh-my-pi/issues/18066))
- Session titles are more reliable with small local models ([#17386](https://github.com/can1357/oh-my-pi/issues/17386))
- The "Could not restore model" warning now explains how to log in again ([#12024](https://github.com/can1357/oh-my-pi/issues/12024))
- The browser tool redacts Authorization, Cookie, Set-Cookie and Proxy-Authorization header values ([#19582](https://github.com/can1357/oh-my-pi/issues/19582), [#20427](https://github.com/can1357/oh-my-pi/pull/20427) by [@JamieJ5926](https://github.com/JamieJ5926))

### Fixed

- `read` directory listings include sockets, FIFOs and device files, and show size, type and age for recently modified entries ([#16014](https://github.com/can1357/oh-my-pi/issues/16014))
- Resuming a session that continued in another file reliably opens the newer copy
- `/extensions` selection is no longer slow ([#21289](https://github.com/can1357/oh-my-pi/issues/21289), [#21101](https://github.com/can1357/oh-my-pi/issues/21101))
- In VS Code's integrated terminal, the terminal title no longer animates, so closing another terminal works on the first click ([#21270](https://github.com/can1357/oh-my-pi/pull/21270) by [@yusufgngor](https://github.com/yusufgngor))
- Esc cancels extension dialogs opened while no turn is running ([#21272](https://github.com/can1357/oh-my-pi/issues/21272))
- An image pasted after a follow-up send no longer merges into the sent message's image chip ([#21267](https://github.com/can1357/oh-my-pi/issues/21267))
- Tool-call loop guard: repeated idle `vibe_wait` calls now trip it, and `tool_result` handlers no longer reset it ([#19938](https://github.com/can1357/oh-my-pi/pull/19938) by [@JamieJ5926](https://github.com/JamieJ5926))
- MCP fixes: resource links include their MIME type, title and description; legacy and handshake-era Streamable HTTP servers connect; results keep images and save binary/audio resources ([#16561](https://github.com/can1357/oh-my-pi/pull/16561) by [@mottopanikeiku](https://github.com/mottopanikeiku), [#21053](https://github.com/can1357/oh-my-pi/pull/21053) by [@ThaddeusJiang](https://github.com/ThaddeusJiang), [#21079](https://github.com/can1357/oh-my-pi/issues/21079), [#14598](https://github.com/can1357/oh-my-pi/issues/14598))
- Session search and `/resume` rank title matches higher and open large histories faster
- Prompts sent through ACP/RPC/SDK while the agent is busy now queue instead of failing
- The first frame of a new launch shows your configured default model and thinking level again
- Tern fixes: messages and receipts are saved where they appeared, resumed sessions keep durations, SVG figures keep their colors, config warnings appear under the composer, All agents opens on phones, and Copy message includes images
- Running `/tan` agents show their current call instead of "Thinking"
- Fixed spacing when typing punctuation after a Tab word completion
- Ask forms: long questions and wide tables wrap, IME input works, forms fit the terminal, arrow keys scroll long text, and rows pushed off screen move into scrollback ([#21231](https://github.com/can1357/oh-my-pi/issues/21231), [#21176](https://github.com/can1357/oh-my-pi/issues/21176), [#21129](https://github.com/can1357/oh-my-pi/pull/21129) by [@loishi](https://github.com/loishi), [#20920](https://github.com/can1357/oh-my-pi/pull/20920) by [@loishi](https://github.com/loishi), [#20788](https://github.com/can1357/oh-my-pi/pull/20788) by [@jaredlyon](https://github.com/jaredlyon), [#20816](https://github.com/can1357/oh-my-pi/issues/20816))
- The localhost-run image backend publishes the correct tunnel URL ([#21147](https://github.com/can1357/oh-my-pi/issues/21147))
- Key hints respect the theme's `key.*` symbol overrides ([#20926](https://github.com/can1357/oh-my-pi/issues/20926), [#21128](https://github.com/can1357/oh-my-pi/pull/21128) by [@JamieJ5926](https://github.com/JamieJ5926))
- A positive `tools.maxTimeout` now caps bash and eval calls that pass `timeout: 0` ([#21164](https://github.com/can1357/oh-my-pi/issues/21164))
- Eval commit helpers: `write()` output is credited to the agent, hooks behave as with `git commit -m`, and selective commits handle deselected edits, session env vars, bare `take(path)` and files moved with `git mv` ([#21165](https://github.com/can1357/oh-my-pi/issues/21165), [#21065](https://github.com/can1357/oh-my-pi/pull/21065) by [@Dangerboi](https://github.com/Dangerboi), [#20397](https://github.com/can1357/oh-my-pi/pull/20397) by [@alphastorm](https://github.com/alphastorm), [#20364](https://github.com/can1357/oh-my-pi/issues/20364), [#20367](https://github.com/can1357/oh-my-pi/pull/20367) by [@Eridanus117](https://github.com/Eridanus117), [#20036](https://github.com/can1357/oh-my-pi/issues/20036), [#20221](https://github.com/can1357/oh-my-pi/pull/20221) by [@JamieJ5926](https://github.com/JamieJ5926), [#20298](https://github.com/can1357/oh-my-pi/issues/20298), [#20308](https://github.com/can1357/oh-my-pi/pull/20308) by [@koeria](https://github.com/koeria))
- `issue://`/`pr://` list URLs reject unsupported query parameters and say when results were truncated ([#17536](https://github.com/can1357/oh-my-pi/issues/17536))
- On Windows, sessions started in a temp folder with an 8.3 short path no longer split across two folders ([#18305](https://github.com/can1357/oh-my-pi/issues/18305), [#21127](https://github.com/can1357/oh-my-pi/pull/21127) by [@koeria](https://github.com/koeria))
- Browser fixes: URL queries and credentials are hidden in summaries, Chrome panel and profile tab handling is corrected, named CDP opens attach only matching tabs, `frame.ariaSnapshot` respects `diff`, and cmux `requests` accepts globs ([#17724](https://github.com/can1357/oh-my-pi/issues/17724), [#20447](https://github.com/can1357/oh-my-pi/issues/20447), [#20293](https://github.com/can1357/oh-my-pi/pull/20293) by [@xiaolikt](https://github.com/xiaolikt), [#20865](https://github.com/can1357/oh-my-pi/issues/20865), [#16621](https://github.com/can1357/oh-my-pi/issues/16621), [#16622](https://github.com/can1357/oh-my-pi/issues/16622), [#21007](https://github.com/can1357/oh-my-pi/pull/21007) by [@H4vC](https://github.com/H4vC))
- Table chart fixes for column sizing, label wrapping, day-first dates, non-ASCII units and spurious comparison charts ([#16331](https://github.com/can1357/oh-my-pi/issues/16331))
- Documentation: removed the defunct `PI_TUI_TSP_RECORD` variable, corrected `browser.freezeOnTurnEnd`, and clarified that the checkpoint tool marks a conversation checkpoint, not a Git one ([#21095](https://github.com/can1357/oh-my-pi/issues/21095), [#21098](https://github.com/can1357/oh-my-pi/issues/21098), [#20230](https://github.com/can1357/oh-my-pi/issues/20230), [#20404](https://github.com/can1357/oh-my-pi/pull/20404) by [@JamieJ5926](https://github.com/JamieJ5926))
- `edit` is more robust with deletions, blank lines, multi-file parse failures, empty Replace Block bodies and slightly malformed edits, and gives clearer errors
- Bash `pgrep`/`pkill`/`pidwait` use POSIX extended regex, and `pkill` refuses overly broad signals
- `--restore` and `/restart` no longer re-run interrupted tool calls, and only restart subagents from the last run ([#16868](https://github.com/can1357/oh-my-pi/issues/16868))
- Claude `reasoning_extraction` refusals are retried for unrecognized Claude model ids, including in resumed sessions ([#21172](https://github.com/can1357/oh-my-pi/issues/21172), [#21113](https://github.com/can1357/oh-my-pi/pull/21113) by [@Mannan-Goyal](https://github.com/Mannan-Goyal))
- Long advisor reviews stay within the advisor model's context window
- Recalled memories show the part that matches the task ([#21203](https://github.com/can1357/oh-my-pi/pull/21203) by [@itskaism](https://github.com/itskaism))
- JS eval syntax errors explain backtick escaping problems ([#14275](https://github.com/can1357/oh-my-pi/issues/14275), [#21106](https://github.com/can1357/oh-my-pi/pull/21106) by [@JamieJ5926](https://github.com/JamieJ5926))
- Vibe-mode wait cards no longer cause flicker ([#21243](https://github.com/can1357/oh-my-pi/issues/21243))
- Bash cards show a hoisted `cd` again, draw scripts as the command that ran them, and cap large traces ([#19627](https://github.com/can1357/oh-my-pi/issues/19627), [#20882](https://github.com/can1357/oh-my-pi/issues/20882))
- Large sessions avoid needless temporary transcript copies ([#21102](https://github.com/can1357/oh-my-pi/pull/21102) by [@joshuaswarren](https://github.com/joshuaswarren))
- Saving settings keeps comments and formatting in `config.yml` ([#11477](https://github.com/can1357/oh-my-pi/issues/11477), [#21119](https://github.com/can1357/oh-my-pi/pull/21119) by [@XYZ1024-alt](https://github.com/XYZ1024-alt))
- Ctrl+R no longer closes dialogs shown in the composer's place ([#21072](https://github.com/can1357/oh-my-pi/pull/21072) by [@Dangerboi](https://github.com/Dangerboi))
- Bash commands no longer inherit `OSC7577_TOKEN` ([#21056](https://github.com/can1357/oh-my-pi/issues/21056))
- `--offline` reads X URLs with the active provider ([#21058](https://github.com/can1357/oh-my-pi/pull/21058) by [@Dangerboi](https://github.com/Dangerboi))
- `/rewind` opens on the cancelled prompt ([#20867](https://github.com/can1357/oh-my-pi/issues/20867))
- LSP reports server exits instead of timing out, `lsp reload` restarts TypeScript analysis, and references work across symlinked checkouts ([#19238](https://github.com/can1357/oh-my-pi/issues/19238), [#20459](https://github.com/can1357/oh-my-pi/pull/20459) by [@J4ck1e2000](https://github.com/J4ck1e2000), [#20402](https://github.com/can1357/oh-my-pi/pull/20402) by [@alphastorm](https://github.com/alphastorm))
- Isolated task merge-back no longer fails on a root runtime lock ([#12328](https://github.com/can1357/oh-my-pi/issues/12328), [#20414](https://github.com/can1357/oh-my-pi/pull/20414) by [@JamieJ5926](https://github.com/JamieJ5926))
- RPC stdin rejects commands over 64 MiB and commands that are not valid UTF-8 ([#20410](https://github.com/can1357/oh-my-pi/pull/20410) by [@JamieJ5926](https://github.com/JamieJ5926))
- Switching away from an OpenAI model after a remote compaction no longer fails on long sessions ([#20099](https://github.com/can1357/oh-my-pi/issues/20099), [#20342](https://github.com/can1357/oh-my-pi/pull/20342) by [@lemonleks](https://github.com/lemonleks))
- Fixed grep output highlighting for single-file matches and near hidden context lines ([#21090](https://github.com/can1357/oh-my-pi/pull/21090) by [@JustasMasiulis](https://github.com/JustasMasiulis))
- Prompt-cache reuse works again after rewinds, forks, `/tan` clones of vibe sessions and resumed notebook sessions ([#21110](https://github.com/can1357/oh-my-pi/issues/21110), [#16855](https://github.com/can1357/oh-my-pi/issues/16855), [#18836](https://github.com/can1357/oh-my-pi/issues/18836), [#20391](https://github.com/can1357/oh-my-pi/pull/20391) by [@JamieJ5926](https://github.com/JamieJ5926))
- The model picker chart uses the selected row's scores, `/model` fallback chains accept only chat-eligible models, and thinking chips use the symbol preset ([#20897](https://github.com/can1357/oh-my-pi/issues/20897), [#20907](https://github.com/can1357/oh-my-pi/pull/20907) by [@koeria](https://github.com/koeria), [#21016](https://github.com/can1357/oh-my-pi/issues/21016))
- Running tool cards keep updating across turns, and the working row no longer names finished tools ([#11136](https://github.com/can1357/oh-my-pi/issues/11136), [#20313](https://github.com/can1357/oh-my-pi/issues/20313))
- On Linux, prompts no longer hang when `systemd-logind` doesn't respond ([#20307](https://github.com/can1357/oh-my-pi/issues/20307))
- Extension fixes: transcript presenters receive TTSR notices and todo reminders, invalid `context` hook messages are dropped with an error, tools run inside `bash` report `parentToolCallId`, and compiled binaries can import autolearn settings ([#20994](https://github.com/can1357/oh-my-pi/issues/20994), [#20910](https://github.com/can1357/oh-my-pi/issues/20910), [#21045](https://github.com/can1357/oh-my-pi/issues/21045), [#16454](https://github.com/can1357/oh-my-pi/issues/16454))
- Codex auto-reset no longer uses another Team member's saved reset ([#20619](https://github.com/can1357/oh-my-pi/issues/20619))
- Anthropic `compaction_content_mismatch` errors end the turn instead of retrying ([#15377](https://github.com/can1357/oh-my-pi/issues/15377))
- Mouse input works in fullscreen screens when `tui.mouse` is off
- Parallel `web_search` keeps results under `site:` paths and reports engines whose results fell out of scope ([#21082](https://github.com/can1357/oh-my-pi/issues/21082))
- Reduced memory use from subagents, SSE capture, file snapshots, `fd`, service logs and the subagent tray. Service logs collapse in-place redraws, and detached service logs are capped at 25 MiB ([#21030](https://github.com/can1357/oh-my-pi/pull/21030) by [@sjawhar](https://github.com/sjawhar), [#20982](https://github.com/can1357/oh-my-pi/pull/20982) by [@sjawhar](https://github.com/sjawhar), [#20983](https://github.com/can1357/oh-my-pi/pull/20983) by [@sjawhar](https://github.com/sjawhar), [#20981](https://github.com/can1357/oh-my-pi/pull/20981) by [@sjawhar](https://github.com/sjawhar), [#21050](https://github.com/can1357/oh-my-pi/issues/21050), [#21156](https://github.com/can1357/oh-my-pi/pull/21156) by [@sjawhar](https://github.com/sjawhar), [#21152](https://github.com/can1357/oh-my-pi/pull/21152) by [@sjawhar](https://github.com/sjawhar))
- Status line presets: time segments tick, and the `pr`/`cache`/`hostname` segments update ([#20911](https://github.com/can1357/oh-my-pi/issues/20911), [#21014](https://github.com/can1357/oh-my-pi/pull/21014) by [@hyeonggyu](https://github.com/hyeonggyu))
- In-process shell utilities no longer stall other tools, and `fd | head` stops early ([#21050](https://github.com/can1357/oh-my-pi/issues/21050))
- Tool command `--help` lists array item fields, array flags take multiple values, and relative or omitted paths after `cd` are rejected ([#21045](https://github.com/can1357/oh-my-pi/issues/21045), [#20271](https://github.com/can1357/oh-my-pi/issues/20271), [#20288](https://github.com/can1357/oh-my-pi/pull/20288) by [@koeria](https://github.com/koeria))
- `/skill:<name>` CLI prompts run the skill, and the session picker previews them correctly ([#16506](https://github.com/can1357/oh-my-pi/issues/16506), [#16502](https://github.com/can1357/oh-my-pi/issues/16502))
- `/review` and diff views work with reftable repos, and cached PR/MR diffs are refreshed ([#16591](https://github.com/can1357/oh-my-pi/issues/16591), [#20905](https://github.com/can1357/oh-my-pi/pull/20905) by [@anatoli-tsinovoy](https://github.com/anatoli-tsinovoy))
- Ollama models without tool support use the text tool-call dialect, LiteLLM reasoning levels follow the deployment, and llama.cpp decision models are available to `judge` ([#21041](https://github.com/can1357/oh-my-pi/issues/21041), [#11353](https://github.com/can1357/oh-my-pi/issues/11353), [#20997](https://github.com/can1357/oh-my-pi/issues/20997))
- The todo reminder no longer auto-continues after a recommendation ([#17253](https://github.com/can1357/oh-my-pi/issues/17253))
- On Windows, calling task/agent tools from Python cells fails clearly instead of deadlocking ([#18644](https://github.com/can1357/oh-my-pi/issues/18644))
- Hindsight recall caps its query length, avoiding HTTP 400 errors ([#17787](https://github.com/can1357/oh-my-pi/issues/17787))
- Eval starts even when the working directory was deleted ([#16376](https://github.com/can1357/oh-my-pi/issues/16376))
- Composer predictions work on reasoning models that can't lower effort, and resumed sessions restore the last prediction ([#20992](https://github.com/can1357/oh-my-pi/pull/20992) by [@shryu1994](https://github.com/shryu1994))
- Git app diffs wrap at word boundaries ([#21020](https://github.com/can1357/oh-my-pi/pull/21020) by [@aleister1102](https://github.com/aleister1102))
- Subagent fixes: costs are counted under `--no-session`, id reuse no longer clobbers live agents, MCP tool views are correct, revived agents stay in the Agent Hub, activity status is accurate, assignments display as written, and the Tape reopens from `/hub` ([#21029](https://github.com/can1357/oh-my-pi/pull/21029) by [@sjawhar](https://github.com/sjawhar), [#21033](https://github.com/can1357/oh-my-pi/pull/21033) by [@sjawhar](https://github.com/sjawhar), [#21031](https://github.com/can1357/oh-my-pi/pull/21031) by [@sjawhar](https://github.com/sjawhar), [#21032](https://github.com/can1357/oh-my-pi/pull/21032) by [@sjawhar](https://github.com/sjawhar), [#20989](https://github.com/can1357/oh-my-pi/pull/20989) by [@sjawhar](https://github.com/sjawhar), [#20922](https://github.com/can1357/oh-my-pi/pull/20922) by [@Xytronix](https://github.com/Xytronix), [#21155](https://github.com/can1357/oh-my-pi/pull/21155) by [@sjawhar](https://github.com/sjawhar), [#21152](https://github.com/can1357/oh-my-pi/pull/21152) by [@sjawhar](https://github.com/sjawhar))
- CPU profiles cover the whole capture and show idle time
- Large outputs with many `{`/`[` lines no longer stall
- Background processes: self-detaching daemons and macOS wrapper-launched services are left alone, reminders are more accurate, and `cmd &` servers survive exit in non-interactive modes ([#20572](https://github.com/can1357/oh-my-pi/issues/20572), [#20828](https://github.com/can1357/oh-my-pi/pull/20828) by [@koeria](https://github.com/koeria))
- `@` completion lists all folder entries and no longer flashes unrelated files
- `bash` reports when `exit` or `set -e` ended a call ([#18879](https://github.com/can1357/oh-my-pi/issues/18879), [#21002](https://github.com/can1357/oh-my-pi/pull/21002) by [@Bensonluo](https://github.com/Bensonluo))
- Sessions with missing images continue with placeholders ([#20903](https://github.com/can1357/oh-my-pi/issues/20903), [#20906](https://github.com/can1357/oh-my-pi/pull/20906) by [@koeria](https://github.com/koeria))
- `!` commands that probe the terminal no longer wait about 5 seconds ([#10214](https://github.com/can1357/oh-my-pi/issues/10214), [#19946](https://github.com/can1357/oh-my-pi/pull/19946) by [@JamieJ5926](https://github.com/JamieJ5926))
- ACP turns interrupted by signals can be resumed, and signal exit codes are reported correctly ([#20446](https://github.com/can1357/oh-my-pi/pull/20446) by [@nick-maderight](https://github.com/nick-maderight), [#20400](https://github.com/can1357/oh-my-pi/pull/20400) by [@JamieJ5926](https://github.com/JamieJ5926))
- Collaboration guests keep history, and large joins no longer close the room ([#20990](https://github.com/can1357/oh-my-pi/pull/20990) by [@sjawhar](https://github.com/sjawhar), [#17286](https://github.com/can1357/oh-my-pi/issues/17286))
- Paged SQLite reads no longer stall on row counts ([#17554](https://github.com/can1357/oh-my-pi/pull/17554) by [@Bensonluo](https://github.com/Bensonluo))
- Timed-out model discovery no longer overwrites the model cache ([#20720](https://github.com/can1357/oh-my-pi/pull/20720) by [@lij113](https://github.com/lij113))
- Cursor sessions no longer compact prematurely, and they show completed tool output after interruptions ([#20510](https://github.com/can1357/oh-my-pi/issues/20510), [#20356](https://github.com/can1357/oh-my-pi/pull/20356) by [@morali](https://github.com/morali))
- Sessions saved with a web-search model restore the default chat model ([#17314](https://github.com/can1357/oh-my-pi/issues/17314), [#20383](https://github.com/can1357/oh-my-pi/pull/20383) by [@JamieJ5926](https://github.com/JamieJ5926))
- SQL/Redis sessions stay writable during rewrites and save idle recaps ([#20740](https://github.com/can1357/oh-my-pi/pull/20740) by [@sjawhar](https://github.com/sjawhar), [#20743](https://github.com/can1357/oh-my-pi/pull/20743) by [@sjawhar](https://github.com/sjawhar))
- `omp --help` works without the native addon ([#20733](https://github.com/can1357/oh-my-pi/pull/20733) by [@Quantum-Quasar](https://github.com/Quantum-Quasar))
- `/usage` shows Z.AI quotas as percentages ([#9979](https://github.com/can1357/oh-my-pi/pull/9979) by [@aleister1102](https://github.com/aleister1102))
- Fixed startup failures when several omp processes start on the same database ([#17968](https://github.com/can1357/oh-my-pi/pull/17968) by [@sjawhar](https://github.com/sjawhar))
- The TUI no longer freezes on unresponsive filesystems or while streaming large edits under TTSR
- Tall SVG figures fit on short SIXEL/iTerm2 terminals ([#20977](https://github.com/can1357/oh-my-pi/issues/20977))
- Python eval tool results can be read as attributes (e.g. `result.text`) as well as keys, and a missing field lists the available ones ([#21210](https://github.com/can1357/oh-my-pi/pull/21210) by [@aktanazat](https://github.com/aktanazat))
- A theme that fails to load now shows a warning with the reason instead of silently falling back to `dark` ([#21185](https://github.com/can1357/oh-my-pi/pull/21185) by [@ahashim](https://github.com/ahashim))
- Interactive sessions whose parent shell and terminal are gone shut down instead of lingering as orphans ([#21135](https://github.com/can1357/oh-my-pi/pull/21135) by [@itskaism](https://github.com/itskaism))
- The bash tool's `compgen -G`/`-f`/`-d` list matching paths, and `compgen -X` matches as bash does ([#21237](https://github.com/can1357/oh-my-pi/pull/21237) by [@itskaism](https://github.com/itskaism))
- `/models` explains why a role or preset name is refused, and Tern shows the naming rule beside the field ([#21226](https://github.com/can1357/oh-my-pi/pull/21226) by [@peterrauscher](https://github.com/peterrauscher))
- Mnemopi first-turn auto-recall no longer holds the first prompt while the embedder is busy; after 10 seconds it recalls by keyword instead ([#21173](https://github.com/can1357/oh-my-pi/issues/21173))
- `timeout` in the bash tool waits for commands that handle its signal, and sends `KILL` only with `-k`, as GNU `timeout` does ([#21166](https://github.com/can1357/oh-my-pi/issues/21166))

Older entries are archived in [packages/coding-agent/CHANGELOG.md@90c6a7ac2531](https://github.com/can1357/oh-my-pi/blob/90c6a7ac25315171505f03c82fa3c66dc9140c9e/packages/coding-agent/CHANGELOG.md).
## [19.4.0] - 2026-11-30

### Breaking Changes

- System prompt overrides and command templates now use Jinja-style syntax. Plain `{{ variable }}` placeholders and `$1` arguments still work. To migrate Handlebars blocks and helpers, see the system prompt customization guide.
- Subagents no longer start their own subagents by default because `task.maxRecursionDepth` now defaults to `1`. To allow nesting again, set it to `2` or higher, or to `-1` for no limit.

### Added

- Spotlight can rank through an auth gateway: set `spotlight.url` to `<gateway>/v1/spotlight` and `STENCIL_API_KEY` to the gateway token. `omp auth-gateway stdio` serves the route on the CLI's own Stencil login.
- Added `o2ctl mcp` shell commands so agents can mount, inspect, reconnect, and unmount MCP servers at runtime; a server that needs OAuth opens its login page in Tern or your browser
- Added `/schedule <when> <prompt>` to send a prompt later: after a duration (`2h30m`), at a clock time (`14:05`), or when your provider's usage limit resets (`reset`). `/schedule` lists scheduled prompts, `/schedule cancel <id>|all` cancels them, and the status line counts down to the next one. Scheduled prompts are kept when you quit and resume.
- Added `omp mv <source> <destination>` to move a folder on the same filesystem along with its sessions, saved prompts and recaps. Close sessions in the folder before moving it.
- `omp toks` now counts tokens for Gemma 3, Gemma 4 E4B, Qwen 2 / Xiaomi MiMo, MiniMax and Llama 4 / Meta Muse, and adds an offline Gemini 4 count.
- Added `omp debug profile|report|memory <pid>` to debug a running session from another terminal. `profile` captures the main thread and all subagent workers over the same window (`--seconds`, default 10). Results are saved to `~/.omp/reports`. Setting `OMP_JITDUMP=1` makes the dev launcher write a JavaScriptCore jitdump so native profilers can name JIT frames.
- `o2ctl services` now shows service status and recent logs, restarts services with their saved launch commands, and can unregister adopted services without stopping their processes.
- Python `eval` kernels now reclaim memory after five unused turns when usage is above 2 GB, and prompt the agent to reset the kernel at 4 GB. On macOS, freed memory is returned to the system by default.
- Tern agent and job management: tray cards are sorted by urgency, show failure reasons and offer Retry/Re-run actions. Live details can be expanded in the conversation. Finished background agents leave a receipt showing time, cost and lines changed. The card menu adds Steer…, Stop turn and Kill. A new Tape view (`/hub`) shows a timeline of all agents and jobs.
- A draft that starts with an `@agent` chip is sent to that agent without switching views. In Tern, the composer shows the addressed agent and its state, and Esc clears the address.
- Added `tab.act(intent)`/`tab.expect(condition)` for browser tabs and `win.act`/`win.expect` for computer-use windows, so the judge model can run multi-step navigation in one loop. These are controlled by `act.enabled` (default `auto`). Eval `judge()` also supports `box` questions that locate a target in an image.
- `ask` can show quick yes/no questions as a swipeable deck of cards (`<booldeck>`) with images, SVG or Mermaid diagrams, plus skip and undo. `ask` forms also render Mermaid diagrams, and the terminal now displays `<img>` pictures.
- Added the `tui.codeFrame` setting (off by default), which draws terminal code blocks between dashed lines labeled with the language ([#20913](https://github.com/can1357/oh-my-pi/pull/20913) by [@wapenshaw](https://github.com/wapenshaw)).
- In Tern, the `/model` hub can assign an icon to a provider that has no logo. The icon is saved under `providerIcons` in `models.yml`. The model switcher also shows a Frontier chart that plots models by price against intelligence.

### Changed

- `/restart` now cuts off running work the way a crash does, so the relaunch picks up the interrupted turn and every running subagent, foreground or background, exactly like `omp --restore`.
- MCP servers that connect, reconnect with new instructions, or disconnect mid-conversation no longer rewrite the system prompt; the agent learns of the change from a hidden notice before its next request, even mid-turn, so the prompt cache survives.
- When a retry fallback can't read the primary model's server compaction, compaction uses the next configured method instead, so switching back no longer re-reads the full history ([#21114](https://github.com/can1357/oh-my-pi/pull/21114) by [@Mannan-Goyal](https://github.com/Mannan-Goyal)).
- After a fork or branch, the status line's cost starts from zero and shows the session's earlier spend in brackets, such as `$0.42 [$3.10]`.
- The agent no longer refuses related work as out of scope, removes old aliases only when replacing code, and tests every edge case the request names before finishing.
- `/resume` shows compact results with highlighted matches, opens large histories faster, ranks matches better, and can group sessions by folder.
- Improved `@` completion: Tab picks the highlighted row, folder completion lists every entry, and the list no longer flickers while you type.
- `timeout` in the bash tool now also kills processes left running by its command, except `nohup` programs, self-detaching daemons and `timeout --foreground`.

### Fixed

- An HTTP MCP server that answers `resources/templates/list` (or another resource/prompt listing) with 401/403 no longer puts omp into an endless OAuth refresh and re-attach loop; after one refresh the listing is logged and skipped, and the server stays connected ([#21130](https://github.com/can1357/oh-my-pi/issues/21130)).
- `/copy` no longer lists empty assistant turns, such as a cancelled reply, that had nothing to copy ([#20869](https://github.com/can1357/oh-my-pi/issues/20869))
- Fixed mouse input in `/settings` and other fullscreen screens when `tui.mouse` is off.
- Fixed session persistence: large sessions no longer make unnecessary temporary transcript copies, SQL- and Redis-backed sessions stay writable during rewrites, and starting several `omp` processes on one database no longer fails ([#21102](https://github.com/can1357/oh-my-pi/pull/21102) by [@joshuaswarren](https://github.com/joshuaswarren), [#20740](https://github.com/can1357/oh-my-pi/pull/20740) by [@sjawhar](https://github.com/sjawhar), [#20743](https://github.com/can1357/oh-my-pi/pull/20743) by [@sjawhar](https://github.com/sjawhar), [#17968](https://github.com/can1357/oh-my-pi/pull/17968) by [@sjawhar](https://github.com/sjawhar)).
- Saving settings no longer strips comments and formatting from a hand-edited `config.yml` ([#11477](https://github.com/can1357/oh-my-pi/issues/11477), [#21119](https://github.com/can1357/oh-my-pi/pull/21119) by [@XYZ1024-alt](https://github.com/XYZ1024-alt)).
- Fixed model and provider issues: Claude `reasoning_extraction` refusals are no longer repeated after a resume, switching away from OpenAI after a remote compaction no longer fails, Anthropic `compaction_content_mismatch` errors no longer trigger useless retries, and Cursor sessions no longer compact too early ([#21113](https://github.com/can1357/oh-my-pi/pull/21113) by [@Mannan-Goyal](https://github.com/Mannan-Goyal), [#20099](https://github.com/can1357/oh-my-pi/issues/20099), [#20342](https://github.com/can1357/oh-my-pi/pull/20342) by [@lemonleks](https://github.com/lemonleks), [#15377](https://github.com/can1357/oh-my-pi/issues/15377), [#20510](https://github.com/can1357/oh-my-pi/issues/20510), [#20356](https://github.com/can1357/oh-my-pi/pull/20356) by [@morali](https://github.com/morali)).
- Ctrl+R no longer closes dialogs that are shown in place of the composer ([#21072](https://github.com/can1357/oh-my-pi/pull/21072) by [@Dangerboi](https://github.com/Dangerboi)).
- The eval `commit` helper now runs hooks the same way `git commit -m` does ([#21065](https://github.com/can1357/oh-my-pi/pull/21065) by [@Dangerboi](https://github.com/Dangerboi)).
- Commands no longer inherit the terminal's `OSC7577_TOKEN` ([#21056](https://github.com/can1357/oh-my-pi/issues/21056)).
- `--offline` now keeps reads of X URLs on the active model's provider ([#21058](https://github.com/can1357/oh-my-pi/pull/21058) by [@Dangerboi](https://github.com/Dangerboi)).
- Fixed MCP issues: connections to legacy Streamable HTTP servers and servers with empty GET listeners now work, and tool results keep images inline and save other binary content to files ([#21053](https://github.com/can1357/oh-my-pi/pull/21053) by [@ThaddeusJiang](https://github.com/ThaddeusJiang), [#21079](https://github.com/can1357/oh-my-pi/issues/21079), [#14598](https://github.com/can1357/oh-my-pi/issues/14598)).
- Fixed ask forms and dialogs: they now fit the terminal and scroll, and rows they push off screen go to scrollback ([#20920](https://github.com/can1357/oh-my-pi/pull/20920) by [@loishi](https://github.com/loishi), [#20788](https://github.com/can1357/oh-my-pi/pull/20788) by [@jaredlyon](https://github.com/jaredlyon), [#20816](https://github.com/can1357/oh-my-pi/issues/20816)).
- `/rewind` now opens on the cancelled prompt instead of an empty interrupted turn ([#20867](https://github.com/can1357/oh-my-pi/issues/20867)).
- LSP now reports server exits instead of timing out, handles checkouts reached through symlinks, and `lsp reload` restarts TypeScript analysis ([#19238](https://github.com/can1357/oh-my-pi/issues/19238), [#20459](https://github.com/can1357/oh-my-pi/pull/20459) by [@J4ck1e2000](https://github.com/J4ck1e2000), [#20402](https://github.com/can1357/oh-my-pi/pull/20402) by [@alphastorm](https://github.com/alphastorm)).
- Fixed browser tool issues: query strings are hidden from relay status, sensitive headers are redacted in `request(id)`, pages from multiple Chrome profiles are listed, named tabs attach correctly over `app.cdp_url`, `ariaSnapshot({ diff: true })` returns diffs, and `tab.requests` accepts `*` globs ([#20447](https://github.com/can1357/oh-my-pi/issues/20447), [#19582](https://github.com/can1357/oh-my-pi/issues/19582), [#20427](https://github.com/can1357/oh-my-pi/pull/20427) by [@JamieJ5926](https://github.com/JamieJ5926), [#20293](https://github.com/can1357/oh-my-pi/pull/20293) by [@xiaolikt](https://github.com/xiaolikt), [#16621](https://github.com/can1357/oh-my-pi/issues/16621), [#16622](https://github.com/can1357/oh-my-pi/issues/16622), [#21007](https://github.com/can1357/oh-my-pi/pull/21007) by [@H4vC](https://github.com/H4vC)).
- Fixed isolated task merge-back failing on a root runtime lock ([#12328](https://github.com/can1357/oh-my-pi/issues/12328), [#20414](https://github.com/can1357/oh-my-pi/pull/20414) by [@JamieJ5926](https://github.com/JamieJ5926)).
- RPC stdin now rejects oversized or invalid UTF-8 commands as parse errors ([#20410](https://github.com/can1357/oh-my-pi/pull/20410) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Fixed grep output highlighting ([#21090](https://github.com/can1357/oh-my-pi/pull/21090) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Fixed Tern on phones, where All agents didn't open the agent hub, and copying a sent prompt in Tern now includes its images.
- Fixed prompt-cache reuse after rewinds, branches, forks, clones and resumes ([#21110](https://github.com/can1357/oh-my-pi/issues/21110), [#16855](https://github.com/can1357/oh-my-pi/issues/16855), [#18836](https://github.com/can1357/oh-my-pi/issues/18836), [#20391](https://github.com/can1357/oh-my-pi/pull/20391) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Fixed slow selection movement on the `/extensions` ALL tab ([#21101](https://github.com/can1357/oh-my-pi/issues/21101)).
- `web_search` on Parallel now respects `site:` paths and reports engines whose results were all out of scope ([#21082](https://github.com/can1357/oh-my-pi/issues/21082)).
- Fixed memory retention from finished subagents, debug capture, stale file snapshots and `fd` on large trees. `bash` also limits traces of large scripts ([#21030](https://github.com/can1357/oh-my-pi/pull/21030) by [@sjawhar](https://github.com/sjawhar), [#21050](https://github.com/can1357/oh-my-pi/issues/21050), [#20982](https://github.com/can1357/oh-my-pi/pull/20982) by [@sjawhar](https://github.com/sjawhar), [#20983](https://github.com/can1357/oh-my-pi/pull/20983) by [@sjawhar](https://github.com/sjawhar), [#20981](https://github.com/can1357/oh-my-pi/pull/20981) by [@sjawhar](https://github.com/sjawhar), [#20882](https://github.com/can1357/oh-my-pi/issues/20882)).
- Fixed status line segments under built-in presets ([#20911](https://github.com/can1357/oh-my-pi/issues/20911), [#21014](https://github.com/can1357/oh-my-pi/pull/21014) by [@hyeonggyu](https://github.com/hyeonggyu)).
- Fixed shell tool issues: long in-process utilities no longer stall other tools, `fd … | head` exits early, large outputs no longer stall, and `!` commands that probe the terminal no longer hang for about 5 seconds ([#21050](https://github.com/can1357/oh-my-pi/issues/21050), [#10214](https://github.com/can1357/oh-my-pi/issues/10214), [#19946](https://github.com/can1357/oh-my-pi/pull/19946) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Tool commands run inside `bash` now accept multiple values for array flags, validate paths after a `cd`, show array item fields in `--help`, and report `parentToolCallId` ([#21045](https://github.com/can1357/oh-my-pi/issues/21045), [#20271](https://github.com/can1357/oh-my-pi/issues/20271), [#20288](https://github.com/can1357/oh-my-pi/pull/20288) by [@koeria](https://github.com/koeria)).
- A CLI prompt that starts with `/skill:<name>` now runs the skill ([#16506](https://github.com/can1357/oh-my-pi/issues/16506), [#16502](https://github.com/can1357/oh-my-pi/issues/16502)).
- `/review` and diff views now work with reftable repositories, and `/annotate`/`/review` check for newer PR revisions before reusing a cached diff ([#16591](https://github.com/can1357/oh-my-pi/issues/16591), [#20905](https://github.com/can1357/oh-my-pi/pull/20905) by [@anatoli-tsinovoy](https://github.com/anatoli-tsinovoy)).
- Fixed restore: `omp --restore` restarts only subagents that were active in the last run, and interrupted ACP turns can be resumed ([#16868](https://github.com/can1357/oh-my-pi/issues/16868), [#20446](https://github.com/can1357/oh-my-pi/pull/20446) by [@nick-maderight](https://github.com/nick-maderight), [#20400](https://github.com/can1357/oh-my-pi/pull/20400) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Fixed model discovery: Ollama models without tool support now use text tool calls, llama.cpp exposes decision models to the `judge` role, LiteLLM shows the correct reasoning levels, and a timed-out discovery no longer overwrites the cached model list ([#21041](https://github.com/can1357/oh-my-pi/issues/21041), [#20997](https://github.com/can1357/oh-my-pi/issues/20997), [#11353](https://github.com/can1357/oh-my-pi/issues/11353), [#20720](https://github.com/can1357/oh-my-pi/pull/20720) by [@lij113](https://github.com/lij113)).
- Fixed models hub issues: thinking-level chips follow the symbol preset, and fallback chains list only chat-eligible models ([#21016](https://github.com/can1357/oh-my-pi/issues/21016), [#20897](https://github.com/can1357/oh-my-pi/issues/20897), [#20907](https://github.com/can1357/oh-my-pi/pull/20907) by [@koeria](https://github.com/koeria)).
- Extensions loaded by the compiled binary can now import `autolearn/settings` ([#16454](https://github.com/can1357/oh-my-pi/issues/16454)).
- The todo reminder no longer automatically continues a turn that ends with a recommendation ([#17253](https://github.com/can1357/oh-my-pi/issues/17253)).
- Fixed eval issues: on Windows, subagent calls that previously deadlocked now fail with an explanation, and eval starts even if the working directory was deleted ([#18644](https://github.com/can1357/oh-my-pi/issues/18644), [#16376](https://github.com/can1357/oh-my-pi/issues/16376)).
- Hindsight auto-recall now respects the server's 500-token query limit ([#17787](https://github.com/can1357/oh-my-pi/issues/17787)).
- Fixed table charts with day-first dates and non-ASCII units ([#16331](https://github.com/can1357/oh-my-pi/issues/16331)).
- The bash visualization now shows script shims as the command that ran ([#19627](https://github.com/can1357/oh-my-pi/issues/19627)).
- Composer predictions now work on more reasoning models and reappear after a resume ([#20992](https://github.com/can1357/oh-my-pi/pull/20992) by [@shryu1994](https://github.com/shryu1994)).
- Wrapped diff rows in the git app now break at word boundaries ([#21020](https://github.com/can1357/oh-my-pi/pull/21020) by [@aleister1102](https://github.com/aleister1102)).
- Fixed subagent cost totals, workspace reuse, MCP tool views, and state display in the Agent Hub, HUD and tray ([#21029](https://github.com/can1357/oh-my-pi/pull/21029) by [@sjawhar](https://github.com/sjawhar), [#21033](https://github.com/can1357/oh-my-pi/pull/21033) by [@sjawhar](https://github.com/sjawhar), [#21031](https://github.com/can1357/oh-my-pi/pull/21031) by [@sjawhar](https://github.com/sjawhar), [#21032](https://github.com/can1357/oh-my-pi/pull/21032) by [@sjawhar](https://github.com/sjawhar), [#20989](https://github.com/can1357/oh-my-pi/pull/20989) by [@sjawhar](https://github.com/sjawhar), [#20922](https://github.com/can1357/oh-my-pi/pull/20922) by [@Xytronix](https://github.com/Xytronix)).
- Fixed service logs: progress-bar redraws are collapsed into one line, memory use is bounded, and logs are cleared at 25 MiB. CPU profiles also cover the whole capture.
- Fixed `edit` patch handling and error messages.
- Fixed background process handling: daemons are no longer killed by mistake, and `cmd &` servers keep running after omp exits in non-interactive modes ([#20572](https://github.com/can1357/oh-my-pi/issues/20572), [#20828](https://github.com/can1357/oh-my-pi/pull/20828) by [@koeria](https://github.com/koeria)).
- A `bash` call that ends through `exit` or `set -e` now reports how it ended, and commands killed by a signal report the correct exit code ([#18879](https://github.com/can1357/oh-my-pi/issues/18879), [#21002](https://github.com/can1357/oh-my-pi/pull/21002) by [@Bensonluo](https://github.com/Bensonluo)).
- Sessions with missing images now show placeholders instead of failing ([#20903](https://github.com/can1357/oh-my-pi/issues/20903), [#20906](https://github.com/can1357/oh-my-pi/pull/20906) by [@koeria](https://github.com/koeria)).
- The checkpoint tool description now explains that it creates conversation checkpoints, not Git checkpoints ([#20230](https://github.com/can1357/oh-my-pi/issues/20230), [#20404](https://github.com/can1357/oh-my-pi/pull/20404) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Collaboration guests keep earlier history, and joining a large session no longer closes the room ([#20990](https://github.com/can1357/oh-my-pi/pull/20990) by [@sjawhar](https://github.com/sjawhar), [#17286](https://github.com/can1357/oh-my-pi/issues/17286)).
- Fixed selective commit summaries, hook variables, `take(path)` safety, and files that were moved and then edited ([#20397](https://github.com/can1357/oh-my-pi/pull/20397) by [@alphastorm](https://github.com/alphastorm), [#20364](https://github.com/can1357/oh-my-pi/issues/20364), [#20367](https://github.com/can1357/oh-my-pi/pull/20367) by [@Eridanus117](https://github.com/Eridanus117), [#20036](https://github.com/can1357/oh-my-pi/issues/20036), [#20221](https://github.com/can1357/oh-my-pi/pull/20221) by [@JamieJ5926](https://github.com/JamieJ5926), [#20298](https://github.com/can1357/oh-my-pi/issues/20298), [#20308](https://github.com/can1357/oh-my-pi/pull/20308) by [@koeria](https://github.com/koeria)).
- Paged reads of large SQLite tables no longer stall ([#17554](https://github.com/can1357/oh-my-pi/pull/17554) by [@Bensonluo](https://github.com/Bensonluo)).
- Sessions saved with a web-search model selected now restore the default chat model ([#17314](https://github.com/can1357/oh-my-pi/issues/17314), [#20383](https://github.com/can1357/oh-my-pi/pull/20383) by [@JamieJ5926](https://github.com/JamieJ5926)).
- A notice is now shown when auto-learn creates a skill ([#20440](https://github.com/can1357/oh-my-pi/pull/20440) by [@BadAd84](https://github.com/BadAd84)).
- `omp --help` now works without the native addon ([#20733](https://github.com/can1357/oh-my-pi/pull/20733) by [@Quantum-Quasar](https://github.com/Quantum-Quasar)).
- `/usage` now shows percentage-only Z.AI quotas as percentages ([#9979](https://github.com/can1357/oh-my-pi/pull/9979) by [@aleister1102](https://github.com/aleister1102)).
- The TUI no longer freezes on unresponsive filesystems or while streaming large edits with TTSR rules.
- Tall SVG figures now fit on short SIXEL and iTerm2 terminals ([#20977](https://github.com/can1357/oh-my-pi/issues/20977)).
- Lookups by session id now find Chrome side panel sessions ([#20865](https://github.com/can1357/oh-my-pi/issues/20865)).
- Running tool cards keep updating across new turns ([#11136](https://github.com/can1357/oh-my-pi/issues/11136), [#20313](https://github.com/can1357/oh-my-pi/issues/20313)).
- On Linux, prompts no longer hang when `systemd-logind` doesn't respond ([#20307](https://github.com/can1357/oh-my-pi/issues/20307)).
- Extension presenters now receive TTSR notices and todo reminders, and invalid `context` hook output is dropped and reported ([#20994](https://github.com/can1357/oh-my-pi/issues/20994), [#20910](https://github.com/can1357/oh-my-pi/issues/20910)).
- Codex auto-reset no longer uses another Team member's reset ([#20619](https://github.com/can1357/oh-my-pi/issues/20619)).
- Explicit session id lookups now find Chrome side panel sessions ([#20865](https://github.com/can1357/oh-my-pi/issues/20865)).
- Running tool cards keep updating across new turns, and the working row no longer shows finished tools ([#11136](https://github.com/can1357/oh-my-pi/issues/11136), [#20313](https://github.com/can1357/oh-my-pi/issues/20313)).
- On Linux, prompts no longer hang when `systemd-logind` doesn't answer the sleep-inhibitor call ([#20307](https://github.com/can1357/oh-my-pi/issues/20307)).
- Extension transcript presenters now receive TTSR notices and todo reminders as `event` blocks ([#20994](https://github.com/can1357/oh-my-pi/issues/20994)).
- A `context` hook that returns invalid message content no longer breaks the next request. The message is dropped and the error is reported ([#20910](https://github.com/can1357/oh-my-pi/issues/20910)).
- Codex auto-reset no longer uses another ChatGPT Team member's saved reset ([#20619](https://github.com/can1357/oh-my-pi/issues/20619)).
- Anthropic `compaction_content_mismatch` errors now end the turn instead of triggering futile retries or fallbacks ([#15377](https://github.com/can1357/oh-my-pi/issues/15377)).
- Fixed the TUI keeping every finished subagent's yields and task results in memory for the whole session ([#21030](https://github.com/can1357/oh-my-pi/pull/21030) by [@sjawhar](https://github.com/sjawhar)).
- The status line's `time`/`time_spent` segments tick from startup under a saved built-in preset, and switching to a preset that shows `pr` fills the pull request segment right away instead of leaving it empty until the next git event ([#20911](https://github.com/can1357/oh-my-pi/issues/20911), [#21014](https://github.com/can1357/oh-my-pi/pull/21014) by [@hyeonggyu](https://github.com/hyeonggyu)).
- The shell's `fd` no longer holds memory for every file it walks past while searching a large tree ([#21050](https://github.com/can1357/oh-my-pi/issues/21050))
- A long `fd`, `grep` or other in-process shell utility no longer stalls later bash calls and other native tools, and `fd … | head` ends as soon as `head` has its lines ([#21050](https://github.com/can1357/oh-my-pi/issues/21050))
- Extension `tool_call` and `tool_result` events for a tool run as a command inside `bash` now carry the `bash` call's id as `parentToolCallId` ([#21045](https://github.com/can1357/oh-my-pi/issues/21045))
- Tool command `--help` now lists the fields of array items (`--items <JSON_OBJECT>...` followed by `.name <STRING>`, …) instead of leaving the model to guess them ([#21045](https://github.com/can1357/oh-my-pi/issues/21045))
- A CLI prompt starting with `/skill:<name>` (`omp "/skill:implement …"`, also with `-p`) runs the skill instead of sending the literal text; piped stdin and `@file` text go to the skill as context and never select one ([#16506](https://github.com/can1357/oh-my-pi/issues/16506))
- The session picker previews a session started with `/skill:<name>` by that invocation instead of a later prompt or "(no messages)" ([#16502](https://github.com/can1357/oh-my-pi/issues/16502))
- MCP tool results keep embedded image resources inline and save other binary resources and audio to session files the agent can open, instead of showing only `[Resource: uri]` or dropping audio ([#14598](https://github.com/can1357/oh-my-pi/issues/14598))
- `/review` and diff/commit views work in repositories using the reftable ref format, falling back to the git CLI ([#16591](https://github.com/can1357/oh-my-pi/issues/16591))
- `omp --restore` restarts only subagents that were active in the session's last run, not ones abandoned in earlier runs; sessions from older versions, which lack the run boundary, restore no subagents ([#16868](https://github.com/can1357/oh-my-pi/issues/16868))
- Auto-discovered Ollama models whose `/api/show` capabilities lack `tools` now use the text tool-call dialect under dialect `auto`, so their tool calls run instead of being printed as plain text ([#21041](https://github.com/can1357/oh-my-pi/issues/21041))
- Models hub thinking-level chips now use the configured symbol preset (NerdFont, ascii) instead of always drawing unicode glyphs ([#21016](https://github.com/can1357/oh-my-pi/issues/21016))
- Extensions loaded by the compiled binary can import `@oh-my-pi/pi-coding-agent/autolearn/settings` ([#16454](https://github.com/can1357/oh-my-pi/issues/16454))
- The todo reminder no longer auto-continues a turn that ends a question round with a recommendation (`➡️ Recommended: …`, `I recommend …`) ([#17253](https://github.com/can1357/oh-my-pi/issues/17253))
- On Windows, `task`/`agent()`/`workpool()` called from a running Python cell with Python kernel-defined `tools` now fail at once with an explanation instead of deadlocking eval ([#18644](https://github.com/can1357/oh-my-pi/issues/18644))
- Browser tabs opened by name against `app.cdp_url` attach only the tabs the name matches, so one hung tab no longer makes every open fail after 10 s; the not-ready error now names the tab's URL ([#16621](https://github.com/can1357/oh-my-pi/issues/16621))
- Hindsight auto-recall caps its query at the server's 500-token limit, so long or CJK prompts no longer fail with HTTP 400 "Query too long" ([#17787](https://github.com/can1357/oh-my-pi/issues/17787))
- Table charts read day-first dates (`9 Oct`, `3–4 paź`) as dates instead of plotting their day numbers, keep units and nouns with non-ASCII letters (`zł`) whole, and no longer read Polish `ok.` ("about") as a status ([#16331](https://github.com/can1357/oh-my-pi/issues/16331))
- The bash visualization draws an executed script file (an npm global shim such as `codex` on Windows) as the command that ran it, instead of expanding the shim's internals ([#19627](https://github.com/can1357/oh-my-pi/issues/19627))
- `frame.ariaSnapshot({ diff: true })` returns revisioned results per frame instead of ignoring `diff` ([#16622](https://github.com/can1357/oh-my-pi/issues/16622))
- Python and JS eval start after the session's working directory was deleted (e.g. a removed worktree), running from the project or home directory instead of failing to spawn ([#16376](https://github.com/can1357/oh-my-pi/issues/16376))
- A `/tan` clone of a vibe-mode session sends the parent's tool schemas (including `vibe_*`, which fail in the clone), so its first request reuses the parent's prompt cache ([#16855](https://github.com/can1357/oh-my-pi/issues/16855))
- Composer predictions no longer come back empty on reasoning models that cannot lower effort per message, such as Gemini through OpenRouter.
- The git app's wrapped diff rows now break at word boundaries instead of splitting words mid-token ([#21020](https://github.com/can1357/oh-my-pi/pull/21020) by [@aleister1102](https://github.com/aleister1102))
- Fixed the subagent cost total (status line, `/session`, RPC and ACP) leaving out the subagents of a `--no-session` run ([#21029](https://github.com/can1357/oh-my-pi/pull/21029) by [@sjawhar](https://github.com/sjawhar)).
- Fixed a subagent launch that reused the id of a live or still-starting agent deleting that agent's isolated workspace and overwriting its transcript and output file ([#21033](https://github.com/can1357/oh-my-pi/pull/21033) by [@sjawhar](https://github.com/sjawhar)).
- Fixed subagents of a worker that exited keeping their MCP tool view on the main thread ([#21031](https://github.com/can1357/oh-my-pi/pull/21031) by [@sjawhar](https://github.com/sjawhar)).
- Fixed a revived subagent or `/tan` clone registering MCP tools that only another session's calls loaded, instead of the tools its own view had; one revived from its transcript still offers its first request only the tools that transcript started with ([#21032](https://github.com/can1357/oh-my-pi/pull/21032) by [@sjawhar](https://github.com/sjawhar)).
- LiteLLM providers in `models.yml` now offer exactly the reasoning levels their deployments declare in `model_info.reasoning_effort_levels`, and a declared `none` turns thinking off ([#11353](https://github.com/can1357/oh-my-pi/issues/11353))
- In Tern, Copy message on a sent prompt copies its images too: pasted into another omp composer, they attach again instead of leaving `[Image #1, …]` markers.
- Service logs (`o2ctl services logs`, `read proc://<name>`, `omp ps logs`), `notify` lines and `ready.log` matches now read a line the service redrew in place (progress bars, spinners) once, in its last state, instead of piling every redraw and escape sequence onto one line.
- CPU profiles in `/debug` performance reports and `omp debug profile` now cover the whole capture and show idle time as `(idle)`. Before, they kept only the last fraction of a second, charged idle gaps to whichever function ran next, and stopped the event-loop watchdog's sampler for the rest of the session.
- Two-row tables whose row names only mention words like "new" or "previous" in passing (commit summaries, for example) no longer get an auto-drawn comparison chart.
- `edit`: a `*** Replace Block:` with no body, followed by another operation or `*** End Patch`, now deletes the block instead of failing the whole edit.
- Large command outputs full of lines ending in `{` or `[` (code, logs, unbalanced text) no longer stall while their JSON blocks are compacted.
- `/resume` opens and filters large histories more responsively. Prompt history matches by word prefix, and recent matching prompts no longer sit below weeks-old partial title matches.
- Daemons that bash commands launch and that detach themselves (such as `ovnfs serve` started by `ovnfs start`) are no longer reported as leftover background processes or killed when the session ends.
- Large bursts of output from detached or adopted services no longer require loading the entire unread log into memory.
- Detached services started by omp have their logs cleared at 25 MiB while the daemon is running. Adopted services' own log files are left untouched.
- An edit rejected for a `*** Find` without a `*** Replace` or other action now says which `*** Find` it was (`*** Find 6 of 6`), so the agent fixes that one instead of guessing.
- A stray last `*** Find` closed directly by `*** End Patch` no longer fails the whole edit: the other operations on its file apply and the result warns that it was ignored.
- Background-process reminders no longer tell the agent to adopt self-managed daemons or register `nohup` jobs just to keep them alive.
- Servers an agent starts with `cmd &` in print, JSON or ACP mode now keep running after omp exits, as they already did in RPC mode; non-interactive runs no longer remind the agent about leftover background processes.
- `@` completion for a folder (such as `@src/`) now lists every entry in it, so you can scroll past the first 20.
- The `@` list no longer flashes unrelated changed files on each keystroke before the real matches arrive; it narrows as you type.
- LiteLLM providers in `models.yml` now offer exactly the reasoning levels their deployments declare in `model_info.reasoning_effort_levels`, and a declared `none` turns thinking off ([#11353](https://github.com/can1357/oh-my-pi/issues/11353))
- In cmux browser tabs, `tab.requests({ filter })` now accepts `*` glob patterns, as other browser backends do ([#21007](https://github.com/can1357/oh-my-pi/pull/21007) by [@H4vC](https://github.com/H4vC)).
- A `bash` call that `exit` or `set -e` ended now says so with a bracketed notice that names how the call ended, so the model can tell the abort from a plain exit status ([#18879](https://github.com/can1357/oh-my-pi/issues/18879), [#21002](https://github.com/can1357/oh-my-pi/pull/21002) by [@Bensonluo](https://github.com/Bensonluo)).
- llama.cpp discovery now makes decision models available to the `judge` role without a custom provider entry ([#20997](https://github.com/can1357/oh-my-pi/issues/20997)).
- Sessions with missing images, such as sessions synced from another machine, now show text placeholders and continue instead of failing every turn ([#20903](https://github.com/can1357/oh-my-pi/issues/20903), [#20906](https://github.com/can1357/oh-my-pi/pull/20906) by [@koeria](https://github.com/koeria)).
- The checkpoint tool now clarifies that it marks a conversation checkpoint for rewind, not a Git checkpoint ([#20230](https://github.com/can1357/oh-my-pi/issues/20230), [#20404](https://github.com/can1357/oh-my-pi/pull/20404) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Agent Activity now shows a subagent’s first response even if the previous refresh showed only its prompt. The subagent HUD and tray no longer show finished subagents as active after late updates or when a collaboration guest joins ([#20989](https://github.com/can1357/oh-my-pi/pull/20989) by [@sjawhar](https://github.com/sjawhar), [#20922](https://github.com/can1357/oh-my-pi/pull/20922) by [@Xytronix](https://github.com/Xytronix)).
- Fixed unnecessary memory retention when raw SSE debug capture discards events, subagents finish, or file snapshots are no longer needed after `/new` or an advisor restart ([#20982](https://github.com/can1357/oh-my-pi/pull/20982) by [@sjawhar](https://github.com/sjawhar), [#20983](https://github.com/can1357/oh-my-pi/pull/20983) by [@sjawhar](https://github.com/sjawhar), [#20981](https://github.com/can1357/oh-my-pi/pull/20981) by [@sjawhar](https://github.com/sjawhar)).
- Fixed `!`/`!!` commands that probe the terminal, such as `gh api`, waiting about 5 seconds for a reply that never came ([#10214](https://github.com/can1357/oh-my-pi/issues/10214), [#19946](https://github.com/can1357/oh-my-pi/pull/19946) by [@JamieJ5926](https://github.com/JamieJ5926))
- ACP turns interrupted by SIGTERM or SIGHUP can now resume with `omp --restore`. ACP terminal commands terminated by a signal now report the corresponding exit code, such as 143 for SIGTERM ([#20446](https://github.com/can1357/oh-my-pi/pull/20446) by [@nick-maderight](https://github.com/nick-maderight), [#20400](https://github.com/can1357/oh-my-pi/pull/20400) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Collaboration guests now retain earlier conversation history when joining after tool calls or when the host compacts the session or switches branches with `/tree`. Joining a large session while tools are running no longer closes the room due to a send backlog ([#20990](https://github.com/can1357/oh-my-pi/pull/20990) by [@sjawhar](https://github.com/sjawhar), [#17286](https://github.com/can1357/oh-my-pi/issues/17286)).
- Selective commit summaries now list deselected agent edits under “Left out.” Git hooks run by selective commits also receive `PI_SESSION_ID`, `PI_SESSION_FILE`, and `PI_TOOL_CALL_ID`, just like `bash` commands ([#20397](https://github.com/can1357/oh-my-pi/pull/20397) by [@alphastorm](https://github.com/alphastorm), [#20364](https://github.com/can1357/oh-my-pi/issues/20364), [#20367](https://github.com/can1357/oh-my-pi/pull/20367) by [@Eridanus117](https://github.com/Eridanus117)).
- Resuming a session can now reuse more of the prompt cache when a new context notebook was created mid-session. Replacing an already loaded notebook still causes a cache miss ([#18836](https://github.com/can1357/oh-my-pi/issues/18836), [#20391](https://github.com/can1357/oh-my-pi/pull/20391) by [@JamieJ5926](https://github.com/JamieJ5926)).
- Paged reads of large SQLite tables no longer stall while counting remaining rows. The footer shows a lower bound when there are too many rows to count quickly ([#17554](https://github.com/can1357/oh-my-pi/pull/17554) by [@Bensonluo](https://github.com/Bensonluo)).
- On macOS, background-process reminders and session cleanup no longer flag or terminate service processes launched through shell wrappers ([#20572](https://github.com/can1357/oh-my-pi/issues/20572), [#20828](https://github.com/can1357/oh-my-pi/pull/20828) by [@koeria](https://github.com/koeria)).
- Timed-out model discovery no longer overwrites the cached model list and hides available models ([#20720](https://github.com/can1357/oh-my-pi/pull/20720) by [@lij113](https://github.com/lij113)).
- `lsp` now finds references in other checkouts reached through symlinks and reports diagnostics against the correct checkout ([#20402](https://github.com/can1357/oh-my-pi/pull/20402) by [@alphastorm](https://github.com/alphastorm)).
- Reopening a pull or merge request in `/annotate` or `/review` now checks for newer revisions before reusing a cached diff ([#20905](https://github.com/can1357/oh-my-pi/pull/20905) by [@anatoli-tsinovoy](https://github.com/anatoli-tsinovoy)).
- Cursor sessions no longer compact or hand off prematurely after tool-heavy turns. Resuming or refocusing a chat after an interrupted Cursor turn also shows completed tool output instead of the turn error ([#20510](https://github.com/can1357/oh-my-pi/issues/20510), [#20356](https://github.com/can1357/oh-my-pi/pull/20356) by [@morali](https://github.com/morali)).
- The `/model` hub no longer offers fallback chips or lists non-chat models for fallback chains. Model-specific chains now accept any model eligible for a chat role, including `tiny` ([#20897](https://github.com/can1357/oh-my-pi/issues/20897), [#20907](https://github.com/can1357/oh-my-pi/pull/20907) by [@koeria](https://github.com/koeria)).
- Ask forms and dialogs now fit the available terminal space, and arrow keys let you scroll through long form text before moving between questions ([#20788](https://github.com/can1357/oh-my-pi/pull/20788) by [@jaredlyon](https://github.com/jaredlyon), [#20816](https://github.com/can1357/oh-my-pi/issues/20816)).
- Sessions saved with a web-search model selected now restore the default chat model instead of failing on the next turn ([#17314](https://github.com/can1357/oh-my-pi/issues/17314), [#20383](https://github.com/can1357/oh-my-pi/pull/20383) by [@JamieJ5926](https://github.com/JamieJ5926)).
- SQL- and Redis-backed sessions remain writable when new entries arrive during a transcript rewrite. They also save idle recaps so `archive`’s `recaps()` and resumed sessions can display them ([#20740](https://github.com/can1357/oh-my-pi/pull/20740) by [@sjawhar](https://github.com/sjawhar), [#20743](https://github.com/can1357/oh-my-pi/pull/20743) by [@sjawhar](https://github.com/sjawhar)).
- Sessions now show a notice when auto-learn creates a skill ([#20440](https://github.com/can1357/oh-my-pi/pull/20440) by [@BadAd84](https://github.com/BadAd84)).
- `bash` now limits traces of large scripts loaded at runtime, reducing memory use and session file size. The visualization shows only the retained portion of the trace ([#20882](https://github.com/can1357/oh-my-pi/issues/20882)).
- `omp --help` now works without loading the native addon ([#20733](https://github.com/can1357/oh-my-pi/pull/20733) by [@Quantum-Quasar](https://github.com/Quantum-Quasar)).
- `/usage` now displays percentage-only Z.AI quotas as percentages rather than labeling them as credits used ([#9979](https://github.com/can1357/oh-my-pi/pull/9979) by [@aleister1102](https://github.com/aleister1102)).
- Fixed startup failures when multiple `omp` processes initialize the same database or another process is writing to an up-to-date database ([#17968](https://github.com/can1357/oh-my-pi/pull/17968) by [@sjawhar](https://github.com/sjawhar)).
- The TUI no longer freezes and ignores input while `read`, `grep`, file mentions, pasted paths, or image loading wait on an unresponsive filesystem such as a dead network mount.
- The TUI no longer freezes for minutes while an agent streams a large edit and a time-traveling stream rule (TTSR) applies to the edit tool.
- Tall SVG figures and charts no longer render as a blank gap on short SIXEL and iTerm2 terminals: they are sized to fit above the composer ([#20977](https://github.com/can1357/oh-my-pi/issues/20977)).
- `--resume <id>`, `/resume <id>` and other explicit id lookups now find Chrome side panel sessions, which only the picker, `--continue` and session lists hide ([#20865](https://github.com/can1357/oh-my-pi/issues/20865)).
- Selective commits: a bare `take(path)` now refuses, naming the units, when it would add `pre-existing` lines or another agent's lines to the commit ([#20036](https://github.com/can1357/oh-my-pi/issues/20036), [#20221](https://github.com/can1357/oh-my-pi/pull/20221) by [@JamieJ5926](https://github.com/JamieJ5926)).
- The `cache` status segment shows again under the built-in `nerd` and `full` presets, and the preset's `hostname`, `time` and `time_spent` segments update on their own again ([#20911](https://github.com/can1357/oh-my-pi/issues/20911)).
- A tool card that is still running, such as a `hub` wait, keeps animating and shows its result when a new turn starts before it finishes ([#11136](https://github.com/can1357/oh-my-pi/issues/11136)).
- A selective commit of a file moved with `git mv` and then edited no longer leaves the moved path staged with its pre-edit content, so the next `git rebase` doesn't stop on it ([#20298](https://github.com/can1357/oh-my-pi/issues/20298), [#20308](https://github.com/can1357/oh-my-pi/pull/20308) by [@koeria](https://github.com/koeria)).
- On Linux, a prompt no longer hangs at `Working…` when `systemd-logind` doesn't answer the sleep-inhibitor call: the call gives up after 2 seconds and sleep prevention is disabled for the rest of the session ([#20307](https://github.com/can1357/oh-my-pi/issues/20307)).
- The working row no longer keeps naming a finished tool beside the final answer; with parallel tools it falls back to the latest one still running ([#20313](https://github.com/can1357/oh-my-pi/issues/20313)).
- Tool commands in `bash` now take several values after an array flag (`--paths a b c`), and refuse a relative path argument after a `cd` instead of silently resolving it against the session directory ([#20271](https://github.com/can1357/oh-my-pi/issues/20271), [#20288](https://github.com/can1357/oh-my-pi/pull/20288) by [@koeria](https://github.com/koeria)).
- Tool commands in `bash` now take several values after an array flag (`--paths a b c`), and refuse a relative or omitted path argument after a `cd` instead of silently resolving it against the session directory ([#20271](https://github.com/can1357/oh-my-pi/issues/20271), [#20288](https://github.com/can1357/oh-my-pi/pull/20288) by [@koeria](https://github.com/koeria)).
- Extension transcript presenters (`registerTranscriptPresenter`) now receive TTSR notices and todo reminders as `event` blocks, so they can compact or hide them, and are asked again when a TTSR notice gains rules ([#20994](https://github.com/can1357/oh-my-pi/issues/20994)).
- A `context` hook or extension that returns a message without valid `content` no longer makes the next request fail with `undefined is not an object`: the message is dropped and the handler's error is reported ([#20910](https://github.com/can1357/oh-my-pi/issues/20910)).
- Codex auto-reset no longer spends another ChatGPT Team member's saved reset: usage reports are matched to the member's own credential, not just the shared workspace account ([#20619](https://github.com/can1357/oh-my-pi/issues/20619)).
- An Anthropic `compaction_content_mismatch` rejection of server-compacted content now ends the turn with its error instead of retrying, rotating credentials, compacting or falling back to another model, none of which can succeed ([#15377](https://github.com/can1357/oh-my-pi/issues/15377)).
- Extension transcript presenters (`registerTranscriptPresenter`) now receive TTSR notices and todo reminders as `event` blocks, so they can compact or hide them, and are asked again when a TTSR notice gains rules ([#20994](https://github.com/can1357/oh-my-pi/issues/20994)).
- A `context` hook or extension that returns a message without valid `content` no longer makes the next request fail with `undefined is not an object`: the message is dropped and the handler's error is reported ([#20910](https://github.com/can1357/oh-my-pi/issues/20910)).
- Codex auto-reset no longer spends another ChatGPT Team member's saved reset: usage reports are matched to the member's own credential, not just the shared workspace account ([#20619](https://github.com/can1357/oh-my-pi/issues/20619)).
- An Anthropic `compaction_content_mismatch` rejection of server-compacted content now ends the turn with its error instead of retrying, rotating credentials, compacting or falling back to another model, none of which can succeed ([#15377](https://github.com/can1357/oh-my-pi/issues/15377)).
### Fixed

- Resuming a session shows its last composer prediction again, including in sessions that used eval: it is read from the session file, so no model request is sent and an unsent draft is kept ([#20992](https://github.com/can1357/oh-my-pi/pull/20992) by [@shryu1994](https://github.com/shryu1994))
- A classifier refusal now ends the turn and is handed back to the agent instead of re-sending the refused content to every fallback chain entry at full price; only the zero-cost retry Anthropic's fallback credit grants still switches, and `retry.fallbackRevertPolicy: cooldown-expiry` restores the primary after it ([#17304](https://github.com/can1357/oh-my-pi/pull/17304) by [@nick-maderight](https://github.com/nick-maderight))
- Provider content-filter stops (Bedrock `content_filtered`, Anthropic's content filtering policy, Gemini's blocked-by-content-filters wording) no longer retry or walk the fallback chain ([#17304](https://github.com/can1357/oh-my-pi/pull/17304) by [@nick-maderight](https://github.com/nick-maderight))

Older entries are archived in [packages/coding-agent/CHANGELOG.md@b5de5f338a1f](https://github.com/can1357/oh-my-pi/blob/b5de5f338a1f0b261b92a53b45209b4167a94a8d/packages/coding-agent/CHANGELOG.md).
## [19.3.0] - 2026-11-28

### Breaking Changes

- `/fast`, `/ultrafast`, and `/computer` now toggle with no arguments and accept `on` or `off`. Check their state with `/session info`. `/fast ultra` still enables Ultrafast.
- Snapcompact uses one installed font for the whole transcript. If it cannot cover the content, automatic compaction and manual compaction without a specified method try the next configured method; inline content stays text. The `silver16-bw` layout is now `cjk16-bw`.
- The `bash` tool and eval `sh` helper no longer accept `cwd`. Commands start in the session directory; use `cd <path> && …` to run them elsewhere.
- Use `providers.fetch: local` in place of `native`, `trafilatura`, or `lynx`.
- RPC and SDK `logout` no longer accept `disconnect`. Logout revokes the credential when the provider supports revocation.
- omp no longer imports other agents’ user configuration automatically. The first launch offers to migrate previously inherited settings to `~/.omp/agent`. Project discovery is limited to supported MCP servers, skills, commands, and `.claude/CLAUDE.md`; Gemini CLI, Copilot, Cursor, Windsurf, VS Code, and Cline configuration discovery was removed.
- Use `MOONSHOT_API_KEY` for Moonshot. `KIMI_API_KEY` is for mainland Kimi Code; use `KIMI_CODE_GLOBAL_API_KEY` for global Kimi Code ([#20509](https://github.com/can1357/oh-my-pi/pull/20509) by [@digi4care](https://github.com/digi4care), [#15889](https://github.com/can1357/oh-my-pi/pull/15889) by [@z80dev](https://github.com/z80dev), [#960](https://github.com/can1357/oh-my-pi/pull/960) by [@tsubus](https://github.com/tsubus), [#12405](https://github.com/can1357/oh-my-pi/pull/12405) by [@evanmaranzano](https://github.com/evanmaranzano)).
- Replace `display.hideToolActivity` with `display.toolActivity`, which supports `detailed`, `concise`, and `hidden` ([#2785](https://github.com/can1357/oh-my-pi/issues/2785)).

### Added

- **Startup and recovery:** Start with a saved model preset for one run using `--preset <name>`. Control early composer rendering with `--prepaint=on|off|force`. Compatible terminals can restore open sessions through OSC 7577 ([#20306](https://github.com/can1357/oh-my-pi/pull/20306) by [@nick-maderight](https://github.com/nick-maderight)).
- **Terminal:** Opt in to fullscreen with `tui.screen: fullscreen` for scrollback search, prompt navigation, and text selection. Press Esc to hide streaming command output without interrupting the turn, or choose “Insert as editable text” when pasting a large block ([#17954](https://github.com/can1357/oh-my-pi/issues/17954), [#2040](https://github.com/can1357/oh-my-pi/issues/2040), [#2103](https://github.com/can1357/oh-my-pi/pull/2103) by [@shoucandanghehe](https://github.com/shoucandanghehe), [#20766](https://github.com/can1357/oh-my-pi/pull/20766) by [@camjac251](https://github.com/camjac251), [#17037](https://github.com/can1357/oh-my-pi/issues/17037)).
- **Display:** `tui.showLinkUrl` can hide the printed URL after a named terminal hyperlink. `statusLine.segmentOptions.model` controls the provider label, model name or ID, and maximum label length. `completion.notify` alerts the terminal when a plan is ready for approval ([#13162](https://github.com/can1357/oh-my-pi/pull/13162) by [@pavel-kalmykov](https://github.com/pavel-kalmykov), [#20559](https://github.com/can1357/oh-my-pi/pull/20559) by [@Xytronix](https://github.com/Xytronix), [#7724](https://github.com/can1357/oh-my-pi/issues/7724)).
- **Credentials:** Encrypt stored credentials with `auth.encrypt` or `OMP_AUTH_ENCRYPT`, using the OS credential vault where available. Manage the master key with `omp auth key`.
- **Providers:** Added `kimi-code-global` for accounts outside mainland China, with regional login, API keys, quota reporting, and web search. Copilot AI credits now appear in session status, usage views, RPC statistics, and related scan and retry usage ([#15889](https://github.com/can1357/oh-my-pi/pull/15889) by [@z80dev](https://github.com/z80dev), [#960](https://github.com/can1357/oh-my-pi/pull/960) by [@tsubus](https://github.com/tsubus), [#12405](https://github.com/can1357/oh-my-pi/pull/12405) by [@evanmaranzano](https://github.com/evanmaranzano), [#20509](https://github.com/can1357/oh-my-pi/pull/20509) by [@digi4care](https://github.com/digi4care), [#20667](https://github.com/can1357/oh-my-pi/issues/20667), [#20806](https://github.com/can1357/oh-my-pi/pull/20806) by [@wapenshaw](https://github.com/wapenshaw)).
- **Voice:** Added xAI transcription, including `xai-oauth/grok-voice-transcribe-2.0`; local English dictation with `local/parakeet-tdt-0.6b-v2`; and 17 Codex live voices. Configure speech output formats with `models.yml` `voice` and `speechFormats`, and cloud playback with `speech.cloud` ([#19184](https://github.com/can1357/oh-my-pi/pull/19184) by [@Xytronix](https://github.com/Xytronix), [#19183](https://github.com/can1357/oh-my-pi/pull/19183) by [@Xytronix](https://github.com/Xytronix)).
- **GitLab:** The opt-in `gitlab` tool covers projects, files, issues, merge requests, discussions, search, worktrees, and CI. `mr://` resources now expose listings, cached overviews, and diff slices ([#20396](https://github.com/can1357/oh-my-pi/pull/20396) by [@asuffield](https://github.com/asuffield)).
- **Annotations and skills:** `/annotate` highlights source, selections, and diffs in ANSI terminals and Tern. Use `/skills learned` to inspect where learned skills came from and `/skills forget <name>` to remove one ([#20776](https://github.com/can1357/oh-my-pi/pull/20776) by [@anatoli-tsinovoy](https://github.com/anatoli-tsinovoy), [#2189](https://github.com/can1357/oh-my-pi/issues/2189)).
- **Routing and budgets:** Keep image questions on the active model with `images.questionRouting: active`. Set the compaction summary budget with `compaction.summaryMaxTokens`, the `find` deadline with `find.timeoutMs`, and the `wait` deadline with `wait.idleTimeout`, including unlimited waits. `codexResets.expirySalvage` controls early redemption of expiring Codex resets ([#18485](https://github.com/can1357/oh-my-pi/issues/18485), [#20029](https://github.com/can1357/oh-my-pi/issues/20029), [#18688](https://github.com/can1357/oh-my-pi/issues/18688), [#18335](https://github.com/can1357/oh-my-pi/issues/18335), [#18308](https://github.com/can1357/oh-my-pi/issues/18308)).
- **Model configuration:** Set `compat.neutralizeDeepseekSpecialTokens` per model in `models.yml`. `omp models --json` reports compatibility overrides under `compat`, with sensitive `extraBody` values redacted ([#20832](https://github.com/can1357/oh-my-pi/pull/20832) by [@dany-on-demand](https://github.com/dany-on-demand), [#17092](https://github.com/can1357/oh-my-pi/issues/17092)).
- **Extensions and RPC:** Cancel a session job with `ctx.cancelAsyncJob(id)`, validate todo updates with the backend’s `apply` hook, and track active agents and subagent models through events and task metadata. `clear_context` and `RpcClient.clearContext()` reset context without changing the transcript or session ID ([#20355](https://github.com/can1357/oh-my-pi/pull/20355) by [@Dangerboi](https://github.com/Dangerboi), [#19807](https://github.com/can1357/oh-my-pi/issues/19807), [#18033](https://github.com/can1357/oh-my-pi/issues/18033), [#16686](https://github.com/can1357/oh-my-pi/issues/16686), [#16546](https://github.com/can1357/oh-my-pi/issues/16546), [#16017](https://github.com/can1357/oh-my-pi/issues/16017)).
- **Repository discovery:** Disable automatic adoption of a lone child checkout with `git.childRepoDiscovery`.
- **Uninstall:** Use `--uninstall` (`-Uninstall` on PowerShell); add `--purge` (`-Purge`) to remove `~/.omp` too ([#3351](https://github.com/can1357/oh-my-pi/issues/3351)).

### Changed

- Interactive startup reaches the composer sooner. The model picker puts primary roles first and sorts background-role models by recent use. Tool-mount and model-scope notices are off by default; restore them with `tools.commandNotices` and `startup.modelScopeNotice` ([#20643](https://github.com/can1357/oh-my-pi/pull/20643) by [@Petyok](https://github.com/Petyok)).
- Find and message peer agents across projects. Mentions show folder context and separate models, agents, sessions, Git, pull requests, issues, MCP resources, and SSH hosts.
- `/tan` uses the parent conversation as reference, stops when the tangent is done, and reports back on the next message. Subagents can run scoped checks on their own changes; the parent handles full builds and suites.
- Million-token models compact at 690,000 tokens by default. Override the threshold with `compaction.thresholdPercent`, `compaction.thresholdTokens`, or a per-model limit. Idle waits now follow the prompt-cache lifetime up to 30 minutes, instead of using a fixed four-minute window.
- Shell and search tools block accidental filesystem-root searches. Explicit shallow searches and `--allow-root`/`-allow-root` still work. `bash.gitGuard` covers more history-changing operations in shared checkouts, and Bash can load approved `.envrc` and opt-in `.env` files without `direnv`.
- URL reads keep cookies across redirects, follow meta refreshes, and use browser fallback or site-specific readers where supported. Raw reads bypass rendering.
- Local dictation defaults to Fluid Speech Pro; existing Parakeet v3 roles and fallbacks migrate automatically. Live voice uses Codex’s `gpt-live-1.1-codex`.
- Language servers shut down after 15 minutes of inactivity by default. Set `idleTimeoutMs: 0` to keep them running. Configured MCP OAuth scopes take precedence during sign-in and reauthorization ([#17477](https://github.com/can1357/oh-my-pi/issues/17477), [#7841](https://github.com/can1357/oh-my-pi/issues/7841)).
- Recovery messages show what failed and which retry or fallback worked. Account usage-limit errors are clearer ([#20770](https://github.com/can1357/oh-my-pi/pull/20770) by [@dagurval](https://github.com/dagurval), [#10733](https://github.com/can1357/oh-my-pi/issues/10733)).
- Clarified in `/settings` and the settings reference that `statusLine.separator` applies to built-in `box` and `band` composer layouts (and `top-border`/`top-band` attachments) and is ignored by other layouts ([#20890](https://github.com/can1357/oh-my-pi/pull/20890) by [@5UM-4N](https://github.com/5UM-4N)).
- Print mode (`-p`, `--mode json`) now waits for the run's background jobs and continues the session with their results before exiting, instead of cancelling them; set `async.printWake: false` to restore single-shot runs, which also keep slow `bash`/`eval` calls in the foreground ([#20971](https://github.com/can1357/oh-my-pi/issues/20971))
- MCP/extension tool mount notices (`Tool commands: added …`) are now off by default; set `tools.commandNotices: true` to show them ([#20643](https://github.com/can1357/oh-my-pi/pull/20643) by [@Petyok](https://github.com/Petyok))
- The startup `Model scope: … (Ctrl+P to cycle)` notice is now off by default; set `startup.modelScopeNotice: true` to show it
- The model picker pins only the `default`, `smol`, `slow` and `plan` role models to the top; models holding background roles (`tiny`, `memory`, `commit`, `vision`, …) sort by recent use
- Launches with `--config` draw the composer before startup finishes unless an overlay sets a setting that frame shows (`tui.screen`, theme, symbols, composer shape, vim mode, quiet startup); `PI_CONFIG_FILES` overlays that set one now skip it too
- OTLP export runs on OpenTelemetry JS SDK 3; `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG`, `OTEL_BSP_*` and the span limit variables are no longer read (the documented `OTEL_*` variables work as before)
- On public sites, browser `tab.console()` and `tab.errors()` record from the first call on a tab (the result's `captureStartedAt` marks when), so pages cannot detect the capture; local and dev pages still record from load
- Interactive startup loads fewer modules, and reading settings or caches no longer unlocks stored credentials.
- Startup no longer blocks the event loop while scanning session folders, relay endpoints, or old logs.
- Startup loads the selected or saved model’s provider first when possible and reuses matching local catalog entries between launch and session setup.
- Interactive startup resolves more configured default models without waiting for the full catalog and discovers task agents earlier.
- The composer accepts commands sooner at startup, including in projects with large session histories.
- Fresh interactive sessions can finish loading model caches after first paint when no native judge is available and startup only needs the selected model.
- Cross-instance agent messaging now spans projects: `agent://peers` still lists this folder's instances, `agent://peers?all` lists every project's, and `agent://<pid>` reads or messages an instance in any folder; `@chat:` includes peers from every project and labels them with their folder when different
- The `@` mention palette and mention chips draw their icons from the symbol preset: Nerd Font glyphs under `nerd`, plain ASCII under `ascii`, and a single-width unicode set otherwise (themes can override the `mention.*` symbols)
- The `@` mention palette is colored: icons take their category's color, or the status of the row (running/idle/aborted agent, dirty file, open/merged/closed PR), and status badges take their tone
- Use `@chat:` to mention live peers from any project or past conversations from this project. Live peers rank first; the Chat scope replaces the separate Peers and Sessions scopes.
- A bare `@` predicts files, and typing searches every category. Before you type, Tab and Shift+Tab walk the categories as scopes (Files, Models, Chat, Git, MCP, SSH) in a scope bar over the list, and Backspace leaves the scope; once you type, Tab completes the highlighted row. In Tern what you type after the `@` goes into the scope bar's search field instead of showing in the message, the list stays open while nothing matches, and a click on a scope enters or leaves it
- Mixed mention results head each category with its icon and match count
- Role mentions now insert only the model without an explicit thinking level
- Models with 1M-class context windows (Claude extended context, GPT-6.2 Astra and Sol at 922K) auto-compact at 690K tokens by default instead of 85% of the window, cutting cache-read cost on long sessions; set `compaction.thresholdPercent`, `compaction.thresholdTokens`, or a `/models` compaction limit to compact later
- Back-to-back idle `wait` calls on jobs and services stretch their top window to the session's prompt-cache lifetime less 1m (up to 30m) instead of a fixed 4m, as reply waits already did
- Models configuration accepts `supportsPromptCacheBreakpoints` for custom OpenAI-compatible gateways ([#12880](https://github.com/can1357/oh-my-pi/pull/12880) by [@ZenAlexa](https://github.com/ZenAlexa)).
- Updated task prompt to forbid full builds or test suites mid‑flight and allow quick scoped checks
- The shell's `find`, `grep -r`, `rg`, `fd` and `ast-grep` refuse to search a filesystem root such as `/` and explain why; `find`, `rg` and `fd` still allow a shallow look (max depth 2), and `-allow-root` (`find`) or `--allow-root` searches the whole disk on purpose
- The `grep`, `glob`, `ast_grep` and `ast_edit` tools refuse a search scope that resolves to a filesystem root (`/usr/..`, `../../..`, `C:\`) and explain why; a bare `/` still means the workspace
- `/tan` agents now treat the conversation they fork from as reference only and stop after finishing your request, instead of picking up or deferring to the main agent's in-progress work
- The main agent no longer sees `/tan` dispatch notices or gets woken when a tangent finishes; with your next message it gets a short record linking the tangent's output
- Subagents may now run quick checks on their own files; only full builds and whole test suites wait for the parent agent.
- Recovered retry notices preview the saved error and show the successful fallback route ([#20770](https://github.com/can1357/oh-my-pi/pull/20770) by [@dagurval](https://github.com/dagurval)).
- Redesigned the `/live` call panel in Tern: your voice as a moving wave in the call's color, the transcript as a caption, and the call's status beside Mute and End call.
- Redesigned the composer's dictation control in Tern: while recording it shows a live wave of your voice and the time recorded beside a stop button.
- In Tern, only a click on a `/btw` note's question line points the composer at the note; clicking its answer to read or select it no longer does.
- Bash can now load approved `.envrc` files and opt-in `.env` files without requiring `direnv`, using the exact approved file contents.
- URL reading now preserves cookies across redirects, follows meta refreshes, falls back to the headless browser when plain fetching is blocked, and uses the native reader for X, YouTube, docs.rs, Discourse, and Mastodon while raw reads bypass site-specific rendering.
- Expanded `bash.gitGuard` protection in shared checkouts to cover more history-changing Git operations, including rebase, merge, pull, cherry-pick, revert, amend, and non-dry-run clean operations.
- Improved bash approval guidance by explaining which shell syntax prevents a `bash.patterns` rule from bypassing approval prompts.
- Exiting or restarting no longer flashes a "Closing session…" toast; a status appears only when closing takes longer than 3 seconds.
- Local dictation now defaults to Fluid Speech Pro (`local/fluid-speech-pro`), a further-trained Parakeet TDT 0.6B v3 that stays accurate with noise or music in the room. `local/parakeet-tdt-0.6b-v3` roles and fallback chains migrate to it automatically.
- Live voice mode now uses Codex's `gpt-live-1.1-codex` realtime model.
- Updated the local speech runtimes to sherpa-onnx 2.0.3 and Transformers.js 4.3.2; they reinstall on first use.
- Shortened and bracketed bash's notices, e.g. `[next call: cwd → …, set -e off]`, `[timeout clamped: 7200s → 3600s]`, `[backgrounded as bg_3, killed at 300s total; …]`, `[took 1.23s]`, `[exit code 3]`, `[timed out after 30s]`, `[cancelled]`; eval's notices follow suit, e.g. `[Python kernel restarted; earlier state gone]`, `[timed out after 30s; kernel interrupted, state kept]`.
- `cfg://` writes to map settings such as `modelRoles` now change only the entries they name (`null` removes one), so approval prompts and transcripts show just those entries instead of the whole map, and saving one entry keeps the others in your config.
- During `/live`, the coding agent is told that requests arrive by voice and its final message is read aloud, so it answers in speakable prose instead of tables; it is also told when the live session ends ([#20700](https://github.com/can1357/oh-my-pi/pull/20700) by [@materemias](https://github.com/materemias))
- The task tool's agent list now shows each restricted agent's tools (e.g. `scout` has no shell), and `scout` reports a requested method it cannot perform instead of silently substituting a weaker one ([#7020](https://github.com/can1357/oh-my-pi/issues/7020))
- The tool-call loop guard now also flags consecutive tool calls whose arguments drift only in numbers when the assistant's text repeats, and the loop-guard setting's description covers the wider detection. Progress-bearing arguments such as `grep`'s `skip` and file names inside shell commands stay distinct. Valid pagination and file sweeps are not interrupted ([#13426](https://github.com/can1357/oh-my-pi/pull/13426) by [@nick-maderight](https://github.com/nick-maderight))
- Moonshot no longer accepts `KIMI_API_KEY` as a fallback alias for `MOONSHOT_API_KEY`: the alias silently authenticated Moonshot and exposed Moonshot models whenever a Kimi Code key was set. `KIMI_API_KEY` now belongs to the `kimi-code` / `kimi-code-global` providers; set `MOONSHOT_API_KEY` for Moonshot ([#20509](https://github.com/can1357/oh-my-pi/pull/20509) by [@digi4care](https://github.com/digi4care)).
- Moonshot no longer accepts `KIMI_API_KEY` as a fallback alias for `MOONSHOT_API_KEY`: the alias silently authenticated Moonshot and exposed Moonshot models whenever a Kimi Code key was set. `KIMI_API_KEY` now belongs to the `kimi-code` / `kimi-code-global` providers; set `MOONSHOT_API_KEY` for Moonshot ([#20509](https://github.com/can1357/oh-my-pi/pull/20509) by [@digi4care](https://github.com/digi4care)).
- The eval `commit` draft summary now ends Review with a scoped recovery hint (`show(path)`, then `take(path, units)` for the units your edits or commands such as a formatter produced), and Unrecorded points to `take(path, units)` for part of a file ([#20556](https://github.com/can1357/oh-my-pi/issues/20556))
- LSP servers now shut down after 15 minutes idle by default instead of staying alive for the whole session; set `idleTimeoutMs: 0` in `lsp.json` to keep them running ([#17477](https://github.com/can1357/oh-my-pi/issues/17477))
- `omp plugin disable` and the Settings → Plugins enable toggle now note that running sessions keep the plugin until they restart ([#9722](https://github.com/can1357/oh-my-pi/issues/9722))
- Status line keeps the auto indicator on an auto-resolved thinking effort (e.g. `⟳ high`) so it is distinguishable from a pinned level ([#5951](https://github.com/can1357/oh-my-pi/issues/5951))
- A configured MCP `oauth.scope` now overrides scopes advertised by the server on initial authorization and `/mcp reauth`, so you can request a narrower (or different) scope set than discovery reports ([#7841](https://github.com/can1357/oh-my-pi/issues/7841))

### Fixed

- **Sessions:** Fixed stale output after restart or resume, unexpected jumps in rewind and copy, and todo updates hiding subsequent tool output. Fixed lost background-job status, subagent cleanup, and model restoration on resume ([#20964](https://github.com/can1357/oh-my-pi/issues/20964), [#20811](https://github.com/can1357/oh-my-pi/pull/20811) by [@satansdeer](https://github.com/satansdeer), [#20705](https://github.com/can1357/oh-my-pi/pull/20705) by [@JustasMasiulis](https://github.com/JustasMasiulis), [#20724](https://github.com/can1357/oh-my-pi/pull/20724) by [@JustasMasiulis](https://github.com/JustasMasiulis), [#20656](https://github.com/can1357/oh-my-pi/pull/20656) by [@loishi](https://github.com/loishi), [#20603](https://github.com/can1357/oh-my-pi/pull/20603) by [@JustasMasiulis](https://github.com/JustasMasiulis), [#20610](https://github.com/can1357/oh-my-pi/pull/20610) by [@JustasMasiulis](https://github.com/JustasMasiulis), [#20597](https://github.com/can1357/oh-my-pi/pull/20597) by [@daandden](https://github.com/daandden), [#20533](https://github.com/can1357/oh-my-pi/pull/20533) by [@g0spel](https://github.com/g0spel), [#17611](https://github.com/can1357/oh-my-pi/issues/17611), [#16448](https://github.com/can1357/oh-my-pi/issues/16448)).
- **Terminal and Tern:** Fixed focus, selection, shortcuts, and rendering across forms, pickers, overlays, plan review, and fullscreen. Images size and place correctly more often, including WebP and GIF embeds and annotated pastes. Collab hosts now show when the relay reconnects ([#20969](https://github.com/can1357/oh-my-pi/issues/20969), [#20945](https://github.com/can1357/oh-my-pi/issues/20945), [#20912](https://github.com/can1357/oh-my-pi/pull/20912) by [@thebtf](https://github.com/thebtf), [#20873](https://github.com/can1357/oh-my-pi/issues/20873), [#20791](https://github.com/can1357/oh-my-pi/pull/20791) by [@anatoli-tsinovoy](https://github.com/anatoli-tsinovoy), [#20843](https://github.com/can1357/oh-my-pi/issues/20843), [#20845](https://github.com/can1357/oh-my-pi/issues/20845), [#20842](https://github.com/can1357/oh-my-pi/issues/20842), [#20844](https://github.com/can1357/oh-my-pi/issues/20844), [#20819](https://github.com/can1357/oh-my-pi/issues/20819), [#20793](https://github.com/can1357/oh-my-pi/issues/20793), [#20123](https://github.com/can1357/oh-my-pi/issues/20123), [#17369](https://github.com/can1357/oh-my-pi/issues/17369), [#20771](https://github.com/can1357/oh-my-pi/issues/20771), [#20774](https://github.com/can1357/oh-my-pi/pull/20774) by [@C-W-Z](https://github.com/C-W-Z), [#20746](https://github.com/can1357/oh-my-pi/issues/20746), [#20731](https://github.com/can1357/oh-my-pi/issues/20731), [#20753](https://github.com/can1357/oh-my-pi/pull/20753) by [@yyydddkkk](https://github.com/yyydddkkk), [#20694](https://github.com/can1357/oh-my-pi/issues/20694), [#20681](https://github.com/can1357/oh-my-pi/issues/20681), [#20675](https://github.com/can1357/oh-my-pi/pull/20675) by [@H4vC](https://github.com/H4vC), [#20715](https://github.com/can1357/oh-my-pi/pull/20715) by [@JustasMasiulis](https://github.com/JustasMasiulis), [#20658](https://github.com/can1357/oh-my-pi/pull/20658) by [@H4vC](https://github.com/H4vC), [#20651](https://github.com/can1357/oh-my-pi/issues/20651), [#20620](https://github.com/can1357/oh-my-pi/pull/20620) by [@JustasMasiulis](https://github.com/JustasMasiulis), [#20628](https://github.com/can1357/oh-my-pi/issues/20628), [#20569](https://github.com/can1357/oh-my-pi/issues/20569), [#20576](https://github.com/can1357/oh-my-pi/pull/20576) by [@FYWinds](https://github.com/FYWinds), [#20539](https://github.com/can1357/oh-my-pi/issues/20539), [#20537](https://github.com/can1357/oh-my-pi/issues/20537), [#20552](https://github.com/can1357/oh-my-pi/issues/20552), [#20521](https://github.com/can1357/oh-my-pi/pull/20521) by [@shgew](https://github.com/shgew), [#20512](https://github.com/can1357/oh-my-pi/issues/20512), [#20503](https://github.com/can1357/oh-my-pi/pull/20503) by [@SenCha930511](https://github.com/SenCha930511), [#20642](https://github.com/can1357/oh-my-pi/pull/20642) by [@Petyok](https://github.com/Petyok), [#20548](https://github.com/can1357/oh-my-pi/issues/20548), [#20532](https://github.com/can1357/oh-my-pi/issues/20532), [#20636](https://github.com/can1357/oh-my-pi/issues/20636), [#20691](https://github.com/can1357/oh-my-pi/pull/20691) by [@Quik95](https://github.com/Quik95), [#18605](https://github.com/can1357/oh-my-pi/issues/18605), [#17411](https://github.com/can1357/oh-my-pi/issues/17411), [#16923](https://github.com/can1357/oh-my-pi/issues/16923), [#10664](https://github.com/can1357/oh-my-pi/issues/10664), [#20880](https://github.com/can1357/oh-my-pi/pull/20880) by [@brianzilla](https://github.com/brianzilla)).
- **Compaction and recovery:** Automatic compaction no longer gets in the way of plan review; failed or incomplete responses recover more reliably, and calls to nonexistent tools no longer loop ([#18031](https://github.com/can1357/oh-my-pi/issues/18031), [#10876](https://github.com/can1357/oh-my-pi/issues/10876), [#20754](https://github.com/can1357/oh-my-pi/pull/20754) by [@Waldenz](https://github.com/Waldenz), [#20662](https://github.com/can1357/oh-my-pi/issues/20662), [#15101](https://github.com/can1357/oh-my-pi/issues/15101), [#7932](https://github.com/can1357/oh-my-pi/issues/7932)).
- **Providers:** Fixed Copilot web search, OpenAI-compatible pricing and reasoning metadata, Bedrock model references, OpenRouter prompts, and model switching during streaming. Usage views now handle quota windows, authorization failures, and retry accounting more reliably ([#20667](https://github.com/can1357/oh-my-pi/issues/20667), [#20806](https://github.com/can1357/oh-my-pi/pull/20806) by [@wapenshaw](https://github.com/wapenshaw), [#20858](https://github.com/can1357/oh-my-pi/pull/20858) by [@JustasMasiulis](https://github.com/JustasMasiulis), [#20678](https://github.com/can1357/oh-my-pi/issues/20678), [#20701](https://github.com/can1357/oh-my-pi/pull/20701) by [@dagurval](https://github.com/dagurval), [#20581](https://github.com/can1357/oh-my-pi/issues/20581), [#18756](https://github.com/can1357/oh-my-pi/issues/18756), [#16568](https://github.com/can1357/oh-my-pi/issues/16568), [#16487](https://github.com/can1357/oh-my-pi/issues/16487), [#16081](https://github.com/can1357/oh-my-pi/issues/16081), [#15655](https://github.com/can1357/oh-my-pi/issues/15655), [#15551](https://github.com/can1357/oh-my-pi/issues/15551), [#20879](https://github.com/can1357/oh-my-pi/pull/20879) by [@Xytronix](https://github.com/Xytronix)).
- **Shell and file tools:** Improved GNU compatibility for Bash built-ins, including `grep`, `sed`, and `awk`. Fixed false approval prompts, nested-shell cleanup, and wildcard-rule freezes. File edits no longer treat truncated reads as complete; SSH fixes cover concurrent changes, symlinks, and remote notebooks ([#16631](https://github.com/can1357/oh-my-pi/pull/16631) by [@lHyperionl](https://github.com/lHyperionl), [#20591](https://github.com/can1357/oh-my-pi/issues/20591), [#20686](https://github.com/can1357/oh-my-pi/pull/20686) by [@asuffield](https://github.com/asuffield), [#20241](https://github.com/can1357/oh-my-pi/issues/20241), [#20244](https://github.com/can1357/oh-my-pi/pull/20244) by [@roboomp](https://github.com/roboomp), [#20317](https://github.com/can1357/oh-my-pi/issues/20317), [#20047](https://github.com/can1357/oh-my-pi/issues/20047), [#18855](https://github.com/can1357/oh-my-pi/issues/18855)).
- **Browser:** Fixed relay discovery, concurrent tab use, viewport emulation, and selector and storage validation, along with browser reuse and hidden windows on Windows ([#20809](https://github.com/can1357/oh-my-pi/pull/20809) by [@taibenvenuti](https://github.com/taibenvenuti), [#5397](https://github.com/can1357/oh-my-pi/issues/5397), [#5524](https://github.com/can1357/oh-my-pi/pull/5524) by [@dragonbaba](https://github.com/dragonbaba), [#18858](https://github.com/can1357/oh-my-pi/issues/18858), [#16100](https://github.com/can1357/oh-my-pi/issues/16100), [#16618](https://github.com/can1357/oh-my-pi/issues/16618)).
- **MCP and sign-in:** Fixed discovery on HTTP 415 responses, proxy TLS, OAuth reauthentication, and project-server precedence. Canceled sign-ins and revoked credentials now give clearer errors ([#20588](https://github.com/can1357/oh-my-pi/issues/20588), [#20499](https://github.com/can1357/oh-my-pi/pull/20499) by [@eggpeat](https://github.com/eggpeat), [#20627](https://github.com/can1357/oh-my-pi/issues/20627), [#18609](https://github.com/can1357/oh-my-pi/issues/18609)).
- **Extension and editor tooling:** Fixed JSX/TSX extension loading, custom editor behavior, widget restoration, and stale configuration overlays. Fixed LSP watcher crashes, diagnostics timeouts, and memory use in large trees ([#20853](https://github.com/can1357/oh-my-pi/issues/20853), [#20840](https://github.com/can1357/oh-my-pi/issues/20840), [#20725](https://github.com/can1357/oh-my-pi/issues/20725), [#20546](https://github.com/can1357/oh-my-pi/pull/20546) by [@rierek](https://github.com/rierek), [#20532](https://github.com/can1357/oh-my-pi/issues/20532), [#20517](https://github.com/can1357/oh-my-pi/issues/20517), [#20372](https://github.com/can1357/oh-my-pi/issues/20372), [#17092](https://github.com/can1357/oh-my-pi/issues/17092), [#10701](https://github.com/can1357/oh-my-pi/issues/10701)).
- **Git and worktrees:** Fixed selective commit and cross-worktree edit reporting, including handling of stale or conflicting remote changes ([#20801](https://github.com/can1357/oh-my-pi/pull/20801) by [@Quantum-Quasar](https://github.com/Quantum-Quasar), [#20823](https://github.com/can1357/oh-my-pi/pull/20823) by [@Quantum-Quasar](https://github.com/Quantum-Quasar), [#17446](https://github.com/can1357/oh-my-pi/issues/17446), [#20252](https://github.com/can1357/oh-my-pi/issues/20252)).
- **Dictation:** Fixed live transcription, GPU fallback messages, and completion notifications ([#11040](https://github.com/can1357/oh-my-pi/issues/11040), [#16121](https://github.com/can1357/oh-my-pi/issues/16121)).
- **Settings reference:** Documented 14 `tui.*` settings, including boxed-prompt IME layout, Kitty text sizing, inline image budget placeholders, and Mermaid diagrams ([#20863](https://github.com/can1357/oh-my-pi/issues/20863), [#20956](https://github.com/can1357/oh-my-pi/pull/20956) by [@koeria](https://github.com/koeria)).
- Background job results delivered while the agent is idle are freed once delivered, not kept in memory until the whole turn they started ends ([#20886](https://github.com/can1357/oh-my-pi/pull/20886) by [@sjawhar](https://github.com/sjawhar))
- Kept the prompt at the bottom when `/compact` shortens a long session or a cancelled submission restores the draft and rebuilds the same transcript ([#20912](https://github.com/can1357/oh-my-pi/pull/20912) by [@thebtf](https://github.com/thebtf))
- In fullscreen mode, the terminal can select and copy text in `/session` info, the background jobs sheet, and command reports (`/context`, `/changelog`, `/tools`, …), which there always open as a full-screen page instead of above the editor.
- Scrolling a long command report (`/tools`, `/changelog`, …) past its end no longer stalls the next upward scroll.
- Misspelled words in the prompt editor are marked with a red curly underline again in kitty, Ghostty, WezTerm and iTerm2, instead of a plain underline.
- Restored provider logos in `/login` and `/logout` and made `/model` searchable by the name shown for a connected account.
- `/tan` forks reuse the parent session's prompt cache: their first request no longer re-sends the whole conversation uncached, and Claude and GPT-6.2 keep the parent's earlier reasoning instead of dropping it.
- `/resume` into a session without subagents no longer keeps showing the previous session's subagents above the composer
- Fixed stealth injection registry to preserve native function source strings across frames
- Sign-in prompts now refer to the address or code shown in your browser instead of authorization jargon.
- In Tern, `/copy` and `/annotate session` share the same block picker on desktop and mobile. Clicking a side preview accepts the full item and closes the picker ([#20791](https://github.com/can1357/oh-my-pi/pull/20791) by [@anatoli-tsinovoy](https://github.com/anatoli-tsinovoy)).
- Resuming a session after its omp crashed or was killed now reminds about, and at session end reaps, the background processes that omp left running, while a second live omp on the same session still leaves them alone
- `glob` now returns up to 200 paths instead of rejecting requests for more ([#20893](https://github.com/can1357/oh-my-pi/pull/20893) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Restored automatic discovery of the Windows Chrome relay from WSL2 with mirrored networking ([#20809](https://github.com/can1357/oh-my-pi/pull/20809) by [@taibenvenuti](https://github.com/taibenvenuti)).
- Managed Chromium tabs now use the browser's own hardware concurrency in pages and workers rather than overriding it in pages alone.
- Emulating a larger viewport on an attached Chromium tab no longer resizes the browser window shared with the user's other tabs.
- The bash tool's builtin `grep` prints invalid-regex errors as one GNU-style line (`grep: Unmatched ( or \(`), treats an unclosed `-E` interval such as `a{1` as literal text, prints `--` between groups for `-A0`/`-B0`/`-C0`, and no longer ends file errors with `(os error N)`
- The bash tool's builtin `sed` reports script errors in GNU form (``sed: -e expression #1, char 3: unterminated `s' command``), reports an unreadable input file as `can't read FILE` and continues with the rest, and supports GNU's `e`, `R` and `s///Ng`
- The bash tool's builtin `awk` leaves redirected input just after the last record it read when it exits early, so `{ awk 'NR==1{print; exit}'; cat; } < file` prints the whole file
- The bash tool's builtin `grep` honors `--line-buffered`, leaves redirected input just after the last selected line for `-m`, and reports binary input as `binary file matches` on stderr instead of sending raw bytes down the pipe
- The bash tool's builtin `sed` reads only up to the current line with `-u` (so `ps | { sed -u 1q; sort; }` keeps the header idiom working), leaves redirected input after the last line read on `q`/`Q`, and splits records on NUL with `-z`
- The bash tool's builtin `awk` keeps the `\r` of CRLF lines instead of silently converting them to LF
- The bash tool's builtin `grep` rejects malformed basic regexes (`\(`, `[`, `a\{1`, `[z-a]`, a trailing `\`, …) with GNU's error and exit status 2 instead of silently reporting no match
- The bash tool's builtin `tee` stops with SIGPIPE when its reader exits instead of hanging (`yes | tee file | head -1`), and `tee -p` ends quietly once every output pipe is gone
- The bash tool's builtin `xargs` starts each batch as soon as it is full instead of waiting for end of input, reports commands killed by a signal as GNU does (exit 125), and still runs the arguments before an unmatched quote
- Commands the bash tool's builtins start after the downstream reader exited now get SIGPIPE on their first write instead of exiting 0, so `yes | xargs -n1 /bin/echo | head` ends
- The bash tool's builtin `sort -c` names stdin as `-` instead of an internal temp file
- The bash tool's builtin `cut` reports bad `-b`/`-c`/`-f` lists in GNU's words (`fields are numbered from 1`) with the `--help` hint, `tr` adds that hint to operand errors, `sort` file errors no longer end with `(os error N)`, and `xargs` words a 255 exit as GNU does (`sh: exited with status 255; aborting`)
- `xargs` treats an external command that exits 141 as an ordinary failure (status 123), as GNU does; only a command really ended by SIGPIPE stops it with status 125
- The bash tool's builtin `sed` reports regex and runtime errors in GNU's words and locations, supports `W`, `F`, the `M` address/substitution flag and backslash delimiters, and reports unopenable `w`/`-f` files and directory operands with GNU's messages and exit status 4
- The bash tool's builtin `sed` refuses a `*` or interval stacked on another repetition (`s/a**/X/`) as GNU does, and with `M` a `[^x]` no longer matches the newline between lines; stacked quantifiers such as `a*\?` or `-E 'a*?'` in `grep`, `sed` and `nl` now repeat the whole piece instead of acting as a lazy star
- The bash tool's builtin `sed` locates a newline used as the `s`/`y` delimiter where GNU does, and reads `-f DIR` as an empty script instead of failing
- The bash tool's builtin `head` now leaves redirected input where it stopped, so `{ head -n1; cat; } < file` prints the whole file and a second `head` continues on the next line instead of mid-file; `head` and `wc` errors no longer end with `(os error N)`
- `tui.maxInlineImages` takes effect again: the configured number of inline images stays live as terminal graphics, `0` keeps every image, and changing it redraws the transcript under the new limit ([#20843](https://github.com/can1357/oh-my-pi/issues/20843))
- Ctrl+C and Ctrl+D on an empty startup composer exit cleanly even while an extension or custom tool is loading.
- Changing `tui.resizeScrollback` while a session runs (`/settings`, `cfg://`, a config reload) now applies to the next resize instead of only after a restart ([#20845](https://github.com/can1357/oh-my-pi/issues/20845))
- Fixed `tui.autoGraph` charts not appearing below numeric tables in graphics-capable terminals outside Tern ([#20842](https://github.com/can1357/oh-my-pi/issues/20842)).
- `tui.spinnerInterval` (`--spinner-interval`) and `tui.motion` apply to every spinner in the terminal UI again, not only the terminal title; `tui.motion: reduced`/`none` also stops decorative blink, fade, and pulse ([#20844](https://github.com/can1357/oh-my-pi/issues/20844))
- Once-mode TTSR rules can fire again after `/new` or RPC `new_session` without restarting omp ([#20851](https://github.com/can1357/oh-my-pi/issues/20851)).
- The shared daemon no longer balloons to gigabytes when an LSP file watcher over a very large tree (such as a directory of many git worktrees) loses changes: the rescan checks files directory by directory instead of holding every path below the watched base at once ([#20853](https://github.com/can1357/oh-my-pi/issues/20853))
- Switching models while a response streams over OpenAI Responses or Codex WebSockets (`/model`, a model preset, model cycling) no longer cuts that response off; the new model takes effect on the next request ([#20858](https://github.com/can1357/oh-my-pi/pull/20858) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Extensions whose `.tsx`/`.jsx` files use `/** @jsxImportSource @oh-my-pi/pi-tui */` load in the compiled omp binary instead of failing with `Cannot find package '@oh-my-pi/pi-tui'` ([#20840](https://github.com/can1357/oh-my-pi/issues/20840))
- Fixed web search with GitHub Copilot Claude models: it now uses the Copilot login's token and endpoint (Enterprise included) and sends the same Copilot and session headers as chat, so replies are no longer rejected or blocked ([#20678](https://github.com/can1357/oh-my-pi/issues/20678))
- Session mentions whose title carries a card icon no longer show a second session icon in front of it
- Git mention chips in the composer draw in the git color instead of plain text
- Re-registering a fixed-model gateway now pairs the replacement URL with its credential and does not reuse another credential’s cached model list.
- Discovered chat and embedding prices now honor the advertised per-token or per-million unit.
- Oversized jq results no longer label a truncated preview as the full output, and `write` rejects incomplete read projections when creating archive members.
- Fullscreen extension overlays can scroll with the mouse wheel again by enabling mouse reporting in `ctx.ui.custom` and handling it on the canvas ([#20819](https://github.com/can1357/oh-my-pi/issues/20819)).
- Fixed `ExtensionRunner.emitInput` propagating `null` `text` or `images` returned by an extension input handler, which crashed interactive and RPC input handling ([#20862](https://github.com/can1357/oh-my-pi/pull/20862) by [@asuffield](https://github.com/asuffield))
- Edit results now show the edited branch and the session branch when a file is changed in another linked Git worktree ([#20801](https://github.com/can1357/oh-my-pi/pull/20801) by [@Quantum-Quasar](https://github.com/Quantum-Quasar)).
- Cross-worktree edit notices now also cover multi-file `magic` edits, both ends of cross-worktree moves, writes through file symlinks, Cursor-materialized edits, and browser/HTML transcript views, while skipping hashline no-ops ([#20823](https://github.com/can1357/oh-my-pi/pull/20823) by [@Quantum-Quasar](https://github.com/Quantum-Quasar)).
- A running subagent no longer publishes a task progress update when only its elapsed time changed: such updates now go out at most every 5 seconds, which keeps elapsed timers moving and cuts task update traffic to RPC clients, session observers and transcripts by about 8x ([#20810](https://github.com/can1357/oh-my-pi/pull/20810) by [@Xytronix](https://github.com/Xytronix))
- The Hindsight retain outbox sends queued memories in the order they were queued, on every filesystem ([#20817](https://github.com/can1357/oh-my-pi/pull/20817) by [@sjawhar](https://github.com/sjawhar))
- Fixed `omp render` (or a second omp opening the same session) killing the background processes of the live omp that owns the session ([#20811](https://github.com/can1357/oh-my-pi/pull/20811) by [@satansdeer](https://github.com/satansdeer))
- Spotlight no longer cuts tool results in sessions without the `read` tool (such as an RPC host's own tools under `--no-tools`), where the agent could not read the hidden lines back
- Fixed a handoff model that never stops streaming holding automatic compaction indefinitely: handoff output is now capped like a summary, and the new `compaction.handoffTimeoutSeconds` setting (off by default) fails a handoff that runs too long so automatic compaction moves on to the next method and `/handoff` reports the timeout ([#18031](https://github.com/can1357/oh-my-pi/issues/18031))
- Fixed the tool-call loop guard never stopping a model that keeps calling nonexistent tools (`wri`, `ed`, `ba`) with varying names or arguments; it now redirects after `model.toolCallLoopGuard.threshold` such turns in a row, while a single typo followed by a valid call is unaffected ([#10876](https://github.com/can1357/oh-my-pi/issues/10876))
- Fixed eval `sh()` running commands the bash interceptor (`bashInterceptor.patterns`) redirects to dedicated tools; it now fails with the same guidance as the bash tool ([#20033](https://github.com/can1357/oh-my-pi/issues/20033))
- User prompts emit OSC 133 marks only on first entering terminal history, keeping repaints from piling up markers in the VS Code terminal ([#20793](https://github.com/can1357/oh-my-pi/issues/20793)).
- Terminals that list OSC 133 commands (such as tuios' scrollback browser) now find each user prompt as a command instead of an empty entry ([#20123](https://github.com/can1357/oh-my-pi/issues/20123)).
- `/resume` of a session from another directory, and `/move`, no longer close the session when Mnemopi memory had already failed to start: the session opens in the new directory with memory off and a warning. When memory was running before, the move is still refused and the session stays where it was ([#20760](https://github.com/can1357/oh-my-pi/pull/20760) by [@sjawhar](https://github.com/sjawhar))
- `hideThinkingBlock: true` now hides thinking blocks from the moment the TUI starts, instead of showing them until the first streamed reasoning arrives ([#17369](https://github.com/can1357/oh-my-pi/issues/17369))
- Alt+L (reset terminal display), Ctrl+T, Ctrl+R, Ctrl+G and Ctrl+Shift+O work again while an ask form or ask dialog holds focus ([#20771](https://github.com/can1357/oh-my-pi/issues/20771))
- `/context` in Tern scrolls an entry's full content (such as the system prompt) with `tui.select.up`, `tui.select.down`, `tui.select.pageUp`, and `tui.select.pageDown` again, not only with the mouse wheel ([#20774](https://github.com/can1357/oh-my-pi/pull/20774) by [@C-W-Z](https://github.com/C-W-Z))
- Thinking-only replies now retry instead of ending without an answer while a speculative handoff is still running ([#20754](https://github.com/can1357/oh-my-pi/pull/20754) by [@Waldenz](https://github.com/Waldenz)).
- A local page embedded with a `#fragment` or `?query` (`<iframe src="demo/index.html#B">`) now opens at that fragment instead of failing with "No such file or directory"
- Browser helper calls (`tab.goto`, `tab.click`, `tab.evaluate`, etc.) and tab reuse on Tern, WebKit, and cmux tabs no longer queue behind another tab's long-running `tab.run()`, and queued `tab.run()` timeouts now name the tab and agent holding the queue
- Fixed `tab.waitFor(1500)`, `tab.waitFor(() => …)` and other non-string selectors on Tern and WebKit tabs failing with `Unsupported selector engine undefined` or `null is not an object (evaluating 'sel.engine')`; they now fail like on Chromium, naming the sleep or `page.waitForFunction` to use instead
- Fixed a Chromium action on a selector the page cannot parse (`'input[name=q], label/Query'`) waiting out the whole action timeout; it now fails at once, and says that a `label/`-style prefix cannot join a CSS list
- `tab.wait()`, `tab.waitForTimeout()`, `tab.waitForLoadState()`, `tab.waitForURL()`, `tab.navigate()`, `tab.$()`, `tab.$$()`, `tab.on()` and `tab.setExtraHTTPHeaders()` in eval JavaScript now say what to call instead of failing with `is not a function`
- `page.setExtraHTTPHeaders()` in `tab.run` on Tern and WebKit tabs now says to use `tab.emulate({ credentials })` for basic auth or omp's own browser for other headers, instead of failing with `is not a function`
- An eval JavaScript cell that uses `document`, `window`, `location` or another page-only global now says to run that code in the page with `tab.evaluate(...)`
- A timed-out direct helper call on Tern, WebKit and cmux tabs now names the helper that stalled and how to raise the time limit
- `tab.storage()` without a storage kind and `tab.setCookies([])` now say what they expected instead of "Storage kind must be local or session" and "malformed cookie input"
- A relay tab Chrome refuses because another debugger already holds every new tab now says what holds it and how to get past it
- The resume picker's **All projects** scope shows each session's folder in rows and the preview, and search matches folder paths there ([#20746](https://github.com/can1357/oh-my-pi/issues/20746))
- Reading `history://current/full` on Claude no longer returns the model's own earlier reasoning as text, which Anthropic refuses as `reasoning_extraction` ([#19740](https://github.com/can1357/oh-my-pi/issues/19740))
- The completion popup keeps the selected entry visible when descriptions wrap and hides its scrollbar when all entries fit ([#20731](https://github.com/can1357/oh-my-pi/issues/20731))
- Turning an extension off in `/extensions` hides its editor widgets; turning it back on restores them ([#20725](https://github.com/can1357/oh-my-pi/issues/20725)).
- On Windows, closing the terminal that first started the shared omp daemon no longer kills the daemon and the services of other sessions, as long as the terminal's job object allows breakaway ([#20722](https://github.com/can1357/oh-my-pi/issues/20722))
- Fixed async compaction paying for a second summary during ordinary growth through a wide pre-threshold band ([#20739](https://github.com/can1357/oh-my-pi/issues/20739)).
- Turn recovery no longer re-sends a request whose provider already used up its own 503/504 retries; it moves to the next `retry.fallbackChains` model at once or ends the turn with the provider's message
- Declining a provider's consent screen during `/login` or `omp login` now reports the sign-in as canceled, in the terminal and on the browser page, instead of as a failed login
- `/resume` search uses the new session title immediately after you rename it, without reopening the picker. ([#20753](https://github.com/can1357/oh-my-pi/pull/20753) by [@yyydddkkk](https://github.com/yyydddkkk))
- `/todo import` preserves multiline tasks from `/todo export` ([#20757](https://github.com/can1357/oh-my-pi/pull/20757) by [@yyydddkkk](https://github.com/yyydddkkk)).
- `edit` on `ssh://` files no longer contacts the host before the call is approved, and refuses to overwrite a file that changed on the host after the edit fetched it. Writable RPC host URIs get the same check as a read just before the write, so a change landing between that read and the write is not caught ([#16631](https://github.com/can1357/oh-my-pi/pull/16631) by [@lHyperionl](https://github.com/lHyperionl))
- `edit` refuses `ssh://` symbolic links instead of replacing them with a regular file, and refuses creating, deleting or moving `ssh://` files before its preview ([#16631](https://github.com/can1357/oh-my-pi/pull/16631) by [@lHyperionl](https://github.com/lHyperionl))
- `read` and `edit` give `ssh://host/~/x` and its absolute spelling one tag, and `read` shows `ssh://` notebooks as cells like local ones ([#16631](https://github.com/can1357/oh-my-pi/pull/16631) by [@lHyperionl](https://github.com/lHyperionl))
- A todo update no longer hides the rest of a long turn: tool output after it stays in terminal scrollback instead of vanishing behind a one-row todo line and a clipped empty card frame ([#20705](https://github.com/can1357/oh-my-pi/pull/20705) by [@JustasMasiulis](https://github.com/JustasMasiulis))
- `/tree` opens on long sessions instead of failing with "Maximum call stack size exceeded" ([#20702](https://github.com/can1357/oh-my-pi/pull/20702) by [@JustasMasiulis](https://github.com/JustasMasiulis))
- `/copy` and `/rewind` open quickly on long sessions with few prompts: they draw the turns within the last 600 entries instead of reaching back to the prompt before them, often the whole session; `a` or a rewind filter query loads the rest ([#20703](https://github.com/can1357/oh-my-pi/pull/20703) by [@JustasMasiulis](https://github.com/JustasMasiulis))
- The rewind, copy and tree pickers show "Loading the session history…" in the composer's hint while a long session's history draws, instead of seeming to ignore `/rewind`, `/copy`, `/tree` or Esc Esc until they appear ([#20704](https://github.com/can1357/oh-my-pi/pull/20704) by [@JustasMasiulis](https://github.com/JustasMasiulis))
- ACP `/usage` shows remaining balances and uses one fallback account label per report ([#20701](https://github.com/can1357/oh-my-pi/pull/20701) by [@dagurval](https://github.com/dagurval)).
- Long answers in an ask form's single-line inputs, including the Other field, now scroll with the caret and indicate hidden text on either side ([#20694](https://github.com/can1357/oh-my-pi/issues/20694)).
- Backgrounded Bash cards keep updating until their first content row enters terminal scrollback, and stay in order when the transcript is rebuilt ([#20724](https://github.com/can1357/oh-my-pi/pull/20724) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- Pasting text that ends in an `@name` no longer opens the file completion list, so the next Enter sends the message instead of replacing the name with a file ([#20681](https://github.com/can1357/oh-my-pi/issues/20681))
- Rebuilding a long transcript in place (compaction, `/shake`, a display setting change) no longer stalls Tern: the block list is recomputed once for the rebuild instead of once per replayed block ([#20675](https://github.com/can1357/oh-my-pi/pull/20675) by [@H4vC](https://github.com/H4vC))
- `lsp` tool calls with `new_name: null` or `line: null` no longer crash the TUI while rendering ([#20663](https://github.com/can1357/oh-my-pi/issues/20663)).
- IRC message cards draw the quoted message's rail and the recipient branches as one continuous line instead of a rail two cells right of the branches, and cancelled-job branches on `proc://` cards sit two cells in to match ([#20715](https://github.com/can1357/oh-my-pi/pull/20715) by [@JustasMasiulis](https://github.com/JustasMasiulis))
- Rebuilding the transcript now removes replaced blocks in one update instead of updating the view for each block ([#20658](https://github.com/can1357/oh-my-pi/pull/20658) by [@H4vC](https://github.com/H4vC))
- Output after a running background task remains accessible in terminal scrollback when omp rebuilds the transcript. ([#20656](https://github.com/can1357/oh-my-pi/pull/20656) by [@loishi](https://github.com/loishi))
- `/plugins` (and `/plugins list`) shows installed plugins in an "Installed Plugins" report with one plugin per line, like `/mcp list`, instead of a status line that ran them together ([#20653](https://github.com/can1357/oh-my-pi/issues/20653)).
- The ask form's `<textarea>` wraps long lines in the terminal and keeps the caret row in view instead of cutting each line to one row with `…` ([#20651](https://github.com/can1357/oh-my-pi/issues/20651)).
- Single-file reads and read preview titles now highlight the path like grouped reads (dim directory, colored file name, muted line range) instead of painting it flat in the accent color ([#20615](https://github.com/can1357/oh-my-pi/pull/20615) by [@JustasMasiulis](https://github.com/JustasMasiulis))
- Large pictures in assistant replies (`<img>` embeds, page stills, SVG fences) now fit within 80% of the terminal's height instead of drawing at full size past the screen ([#20620](https://github.com/can1357/oh-my-pi/pull/20620) by [@JustasMasiulis](https://github.com/JustasMasiulis))
- `todo.eager: preferred` or `always` no longer logs an `Eager todo enforcement skipped` warning for every subagent (or other session) running without the `todo` tool ([#20649](https://github.com/can1357/oh-my-pi/issues/20649)).
- Advisor transcripts opened from the Agent Hub respond to `Esc`, the scroll keys and the hub key again instead of ignoring every key ([#20628](https://github.com/can1357/oh-my-pi/issues/20628)).
- Fixed task tools listing agents from another session's extension roots, and omitting agents from their own, when sessions share a directory ([#20751](https://github.com/can1357/oh-my-pi/pull/20751) by [@sjawhar](https://github.com/sjawhar))
- With `mnemopi.autoRetain` off, and in subagents, the Mnemopi memory instructions no longer tell the model that completed turns are retained automatically ([#20748](https://github.com/can1357/oh-my-pi/pull/20748) by [@sjawhar](https://github.com/sjawhar)).
- Blob-broker tunnels no longer flash console windows on Windows, including when a tunnel fails to start and is retried ([#20599](https://github.com/can1357/oh-my-pi/issues/20599)).
- `/restart` keeps the session open if its working directory was deleted and suggests using `/move` before retrying ([#20594](https://github.com/can1357/oh-my-pi/issues/20594)).
- `http` MCP servers that answer `server/discover` with a plain HTTP 415 (rmcp 0.2, e.g. `elastic/mcp-server-elasticsearch`) now connect through the `initialize` handshake instead of failing ([#20588](https://github.com/can1357/oh-my-pi/issues/20588)).
- `/usage` shows OpenCode Go quota windows again instead of `API key — usage unavailable` after the model catalog refreshes ([#20581](https://github.com/can1357/oh-my-pi/issues/20581)).
- Terminal images at the edges of assistant replies no longer disappear or draw above their allotted rows ([#20569](https://github.com/can1357/oh-my-pi/issues/20569)).
- While the agent waits on background jobs or subagents after answering, the working row keeps naming what it waits for instead of reverting to `Working…` or disappearing after an error, a refused prompt, `/fork`, `/wt`, `/compact`, or a `/tree` branch summary ([#20603](https://github.com/can1357/oh-my-pi/pull/20603) by [@JustasMasiulis](https://github.com/JustasMasiulis))
- After `/fork` or `/wt` while the agent waits on background jobs or subagents, the status line keeps showing it as working instead of idle ([#20610](https://github.com/can1357/oh-my-pi/pull/20610) by [@JustasMasiulis](https://github.com/JustasMasiulis))
- Stopping a service also ends descendants that started their own session and ignored SIGTERM, such as a Playwright `webServer`; they used to keep running with no parent after the service stopped ([#20597](https://github.com/can1357/oh-my-pi/pull/20597) by [@daandden](https://github.com/daandden))
- The `/debug` menu takes keys again outside Tern; it no longer opens with every key ignored, leaving omp to be killed ([#20576](https://github.com/can1357/oh-my-pi/pull/20576) by [@FYWinds](https://github.com/FYWinds))
- Bash tab completion preserves spaces in file and directory names ([#20604](https://github.com/can1357/oh-my-pi/pull/20604) by [@yyydddkkk](https://github.com/yyydddkkk)).
- `bash.patterns` rules with several `*` wildcards no longer freeze the session and its subagents for minutes when checked against long commands ([#20591](https://github.com/can1357/oh-my-pi/issues/20591)).
- `/prewalk`, `/prewalk restart`, and `/switch` now accept `^provider/id[:level]` model references inserted by `^` completion ([#20564](https://github.com/can1357/oh-my-pi/issues/20564)).
- Resuming or rewinding a session with an aborted task result no longer throws while the transcript renders; the card shows the cancellation text ([#20533](https://github.com/can1357/oh-my-pi/pull/20533) by [@g0spel](https://github.com/g0spel))
- Save in Plan Review now accepts a custom path and shows where the plan was saved without requiring you to dismiss the review ([#20539](https://github.com/can1357/oh-my-pi/issues/20539)).
- The focused diff in Tern's native `/git` preview now scrolls with the arrow keys, Page Up/Page Down, and Home/End ([#20537](https://github.com/can1357/oh-my-pi/issues/20537)).
- The Bash interceptor no longer redirects read-only Perl commands mentioning `-i` to `edit`, and now recognizes clustered in-place switches such as `perl -lpi` ([#20558](https://github.com/can1357/oh-my-pi/issues/20558)).
- `omp --help` no longer lists the unsupported `ANTHROPIC_SEARCH_BASE_URL` override ([#20562](https://github.com/can1357/oh-my-pi/pull/20562) by [@eggpeat](https://github.com/eggpeat))
- In a compiled omp with no `bun` on PATH, `bun` in a JS eval cell now reports that bun is not installed instead of starting a headless omp ([#19241](https://github.com/can1357/oh-my-pi/pull/19241) by [@mccraigmccraig](https://github.com/mccraigmccraig))
- In Tern, the agent tray no longer keeps showing the previous session's agents after `/resume` switches to another session.
- In Tern, finishing an annotation of a pasted image now updates its attachment, and the prompt sends the annotated image instead of the original.
- The Gemini planning-header loop guard interrupts at most once until the model calls a tool, so long reasoning on hard or tool-free tasks finishes instead of being interrupted and restarted repeatedly.
- The `/agents` hub accepts keys again after opening a model pattern input, the model picker, or the New agent form; the terminal no longer stops responding ([#20552](https://github.com/can1357/oh-my-pi/issues/20552))
- The external editor (Ctrl+G) opened from an extension `ctx.ui.editor` dialog, the ask prompt, or the advisor instructions editor no longer has omp drawing over it and taking its keys ([#20546](https://github.com/can1357/oh-my-pi/pull/20546) by [@rierek](https://github.com/rierek))
- Fixed WebP tool results showing a text placeholder instead of the image, and enabled WebP and GIF image embeds in the terminal ([#20521](https://github.com/can1357/oh-my-pi/pull/20521) by [@shgew](https://github.com/shgew))
- Extension transcript presenters' compact tool-call and read rows draw their `TspSpan` theme styles again, and consecutive compact tool, read, `!`/`$` run and message blocks pack without blank rows between them ([#20512](https://github.com/can1357/oh-my-pi/issues/20512)).
- Restored `tui.imeSafeCursor`, which moves the prompt's bottom border to its own row so macOS IME preedit cannot displace it ([#20503](https://github.com/can1357/oh-my-pi/pull/20503) by [@SenCha930511](https://github.com/SenCha930511))
- A tool card taller than the room left above the editor (a Task call with a long shared context) now shows its title and newest rows instead of collapsing to a two-row `╭─ Task · running` stub over blank space ([#20642](https://github.com/can1357/oh-my-pi/pull/20642) by [@Petyok](https://github.com/Petyok)).
- Re-enabling advisors reloads `WATCHDOG.yml` and its imported rules from disk ([#20541](https://github.com/can1357/oh-my-pi/issues/20541)).
- Renaming a session from `/resume` accepts keyboard input again and returns focus to the picker after saving or cancelling ([#20548](https://github.com/can1357/oh-my-pi/issues/20548)).
- Custom composer shapes can add blank rows above the input and keep the caret on the text row ([#20532](https://github.com/can1357/oh-my-pi/issues/20532)).
- Fixed ACP and RPC `/mcp` commands to respect project-server precedence, enable/disable overrides, and the session working directory. ([#20499](https://github.com/can1357/oh-my-pi/pull/20499) by [@eggpeat](https://github.com/eggpeat))
- Fixed `bash.patterns` approval false positives on benign flags (`go test -race`, `rg -e`, `jq -c`, quoted commit messages with `-e`/`-c`, ANSI-C `$'...'` strings) by parsing commands with omp's native Bash/Zsh parser and a command-aware argument guard ([#20686](https://github.com/can1357/oh-my-pi/pull/20686) by [@asuffield](https://github.com/asuffield))
- Fixed headless browser automation on Windows sometimes showing a blank white Chrome window by launching its hidden native window off-screen ([#5397](https://github.com/can1357/oh-my-pi/issues/5397), [#5524](https://github.com/can1357/oh-my-pi/pull/5524) by [@dragonbaba](https://github.com/dragonbaba))
- Fixed agents writing implementation details and session notes into README and other docs after every fix: the system prompt now asks for docs/changelog updates only when documented or user-visible behavior changes, in user terms and following the repository's own conventions ([#16155](https://github.com/can1357/oh-my-pi/issues/16155))
- `/reload-plugins` now reports only what it reloaded (skills, slash commands, task agents and MCP servers in the TUI; skills and slash commands over ACP/RPC) and says extension hooks and tools need an omp restart, instead of claiming it reloaded them ([#7260](https://github.com/can1357/oh-my-pi/issues/7260))
- Dictation now warns once when the speech model cannot load on the GPU (e.g. out of VRAM) and falls back to CPU, naming the fallback device and the reason ([#11040](https://github.com/can1357/oh-my-pi/issues/11040))
- Fixed `wait` guidance sending agents to ask the user to check back later on an outside condition (a CI run, a deploy): the tool description and the back-to-back wait reminder now name one async `bash` watcher that exits once the condition holds, then ending the turn or calling `wait`, and limit the `sleep` job rule to sleeping just to keep calling `wait` ([#18900](https://github.com/can1357/oh-my-pi/issues/18900))
- RPC mode now writes a `notice` frame with `source: "session-model-restore"` before exiting when a startup `--continue`/`--resume` cannot restore the saved model, so hosts can tell the fail-closed exit from a crash and rebind via `open_session`/`switch_session` with an explicit model ([#17611](https://github.com/can1357/oh-my-pi/issues/17611))
- Corrected the theme docs: markdown code fences render as `mdCodeBlockBorder`-colored fence rows, not `boxRound.*` frames ([#20111](https://github.com/can1357/oh-my-pi/issues/20111))
- Fixed routine absolute-path `rm -f` and `rm -r` commands ignoring the bash allow policy in `write` mode; home directories and protected system roots still require approval ([#20241](https://github.com/can1357/oh-my-pi/issues/20241), [#20244](https://github.com/can1357/oh-my-pi/pull/20244) by [@roboomp](https://github.com/roboomp))
- `omp usage` no longer reports a disabled MCP OAuth login as `re-login to restore` after the server has been logged into again ([#20627](https://github.com/can1357/oh-my-pi/issues/20627))
- Fixed extensions importing an old-API `@oh-my-pi/pi-tui` subpath (e.g. `@oh-my-pi/pi-tui/prompt/custom-editor`) failing with a misleading `Cannot find package` error, sometimes naming `@oh-my-pi/pi-natives`; the load error now names the unsupported import and the pi-tui migration guide ([#20517](https://github.com/can1357/oh-my-pi/issues/20517))
- Fixed JPEG and WebP tool-result images (e.g. browser screenshots, auto-resized reads) rendering as `[Image: …]` placeholders instead of inline images ([#20636](https://github.com/can1357/oh-my-pi/issues/20636), [#20691](https://github.com/can1357/oh-my-pi/pull/20691) by [@Quik95](https://github.com/Quik95))
- Fixed an LSP watched-files crash when a file watcher reports an event without a filename; the watcher now rescans instead of throwing ([#20372](https://github.com/can1357/oh-my-pi/issues/20372))
- `bash.patterns` `deny`/`prompt` rules and critical-command patterns no longer refuse or prompt a bash line made only of tool commands because a tool's argument text contains the rule's words; each tool is still approved by its own `tools.approval` policy ([#20317](https://github.com/can1357/oh-my-pi/issues/20317))
- Idle auto-compaction no longer summarizes the conversation while a submitted plan awaits your answer in Plan Review; the idle timer restarts once the review is answered or dismissed ([#20662](https://github.com/can1357/oh-my-pi/issues/20662))
- Fixed `todo` `init` and `append` accepting non-string task entries (such as phase objects passed in flat `items`) and storing their JSON text as task labels; the call now fails with an error pointing at `list: [{phase, items}]` ([#20669](https://github.com/can1357/oh-my-pi/issues/20669))
- Fixed `bash script.sh`, `sh -c '…'` and other nested `bash`/`sh` shells in the bash tool skipping their `EXIT` trap when the script ends without `exit`, which left `trap 'rm -rf "$tmp"' EXIT` cleanups undone ([#20047](https://github.com/can1357/oh-my-pi/issues/20047))
- Documented that extension `getThinkingLevel()` returns `undefined` when the model has no concrete effort (e.g. off/auto-only models on `auto`) ([#20128](https://github.com/can1357/oh-my-pi/issues/20128))
- Fixed Hindsight mental models being truncated when the complete block fits the render cap, and redistributed unused space from short models to longer ones ([#19857](https://github.com/can1357/oh-my-pi/issues/19857))
- Fixed `context_notes` rejecting writes with "session branch changed" when the same session branch advanced while the notebook was being saved, such as after resuming a session that called `new_context` ([#19802](https://github.com/can1357/oh-my-pi/issues/19802))
- Fixed self-hosted FTP/FTPS blob uploads hanging publication forever on a stalled server; the curl upload is now killed after `options.timeoutMs` (default 120s) ([#19684](https://github.com/can1357/oh-my-pi/issues/19684))
- `commit` refuses colocated Jujutsu workspaces and points to `jj`, instead of advancing Git HEAD and leaving a duplicate of jj's working-copy change ([#19815](https://github.com/can1357/oh-my-pi/issues/19815))
- Fixed `omp skill publish` producing different package integrities for the same files on macOS and Linux ([#19402](https://github.com/can1357/oh-my-pi/issues/19402))
- The `encourageEdits` rule now applies only to content-addressed edits and permits scripts for mechanical bulk or encoding transforms (cross-file patterns, line endings, whitespace) that `edit` cannot express ([#19350](https://github.com/can1357/oh-my-pi/issues/19350))
- Logged automatic compactions vetoed by a `session_before_compact` hook, and mid-run compaction logs now report whether the attempt committed, was vetoed, or hit a dead end instead of always claiming it ran ([#19563](https://github.com/can1357/oh-my-pi/issues/19563))
- Fixed `registerProvider` with a fixed `models` list ignoring the provider's `transport` ([#18960](https://github.com/can1357/oh-my-pi/issues/18960))
- The `task.maxRecursionDepth` setting now states that `0` disables subagents entirely (it is labelled `Disabled`, not `None`) and `1` allows one generation, and `--tools task` names the setting when it removed `task` ([#19077](https://github.com/can1357/oh-my-pi/issues/19077))
- Fixed `write` creating a new file from a truncated `read` result; content ending in a read truncation notice is now refused for missing targets too ([#18855](https://github.com/can1357/oh-my-pi/issues/18855))
- Fixed the ACP model picker omitting background-discovered models (such as Copilot 1M variants) and rejecting their selection by waiting for in-flight model discovery before returning session config options or switching models ([#19127](https://github.com/can1357/oh-my-pi/issues/19127))
- Fixed `browser` open silently reusing a running Chromium that lacks the requested `app.args`; it now reports the missing args and asks to quit the browser first ([#18858](https://github.com/can1357/oh-my-pi/issues/18858))
- The `[raw output: …]` footer on minimized or byte-capped tool output now names `local://N.log:raw`, so reading it returns the original text instead of a paged, column-capped view ([#18764](https://github.com/can1357/oh-my-pi/issues/18764))
- Fixed Claude marketplace plugins with a root-level `SKILL.md` and no `skills/` directory loading zero skills; the root `SKILL.md` now loads as one skill, matching Claude Code ([#18695](https://github.com/can1357/oh-my-pi/issues/18695))
- Fixed OpenRouter rejecting every request with `403 Request blocked: prompt injection patterns detected` on accounts with a blocking prompt-injection guardrail: system prompts and tool text no longer contain the role-tag-like `<tool>` placeholder ([#18756](https://github.com/can1357/oh-my-pi/issues/18756))
- Fixed MCP OAuth discovery, token exchange and refresh ignoring a `NODE_EXTRA_CA_CERTS` CA loaded after startup, which broke reauth behind TLS-inspecting proxies ([#18609](https://github.com/can1357/oh-my-pi/issues/18609))
- Fixed the `ask` form duplicating and shifting rows when a field `placeholder` spans several lines; its line breaks now collapse to spaces ([#18605](https://github.com/can1357/oh-my-pi/issues/18605))
- A task's `effort` hint no longer overrides an explicit `:level` on the same spawn's per-call `model`; e.g. `model: "anthropic/claude-opus-5-5:xhigh"` with `effort: "hi"` now runs at `xhigh` instead of `max` ([#18597](https://github.com/can1357/oh-my-pi/issues/18597))
- Fixed split commits on Windows aborting with "Split commit plan missing staged files" after changelog entries were applied ([#17446](https://github.com/can1357/oh-my-pi/issues/17446))
- Fixed Gemini web search ignoring `NODE_EXTRA_CA_CERTS` set in the agent `.env` ([#17811](https://github.com/can1357/oh-my-pi/issues/17811))
- Fixed `omp completions` output repeating its first 8192 bytes when stdout is a pipe ([#17625](https://github.com/can1357/oh-my-pi/issues/17625))
- `omp plugin install` now rejects `--local`, and `--scope project` for npm or local-path packages, before installing anything instead of silently writing to the user plugin registry ([#18112](https://github.com/can1357/oh-my-pi/issues/18112))
- With both eval runtimes enabled, the eval tool helper list now names the JS spelling `judgeBatch` alongside Python's `judge_batch` ([#17273](https://github.com/can1357/oh-my-pi/issues/17273))
- Fixed the working row keeping the previous turn's tool intent (e.g. a lone `todo init`) while the next model request is pending; it now falls back to the default label at each turn start ([#17347](https://github.com/can1357/oh-my-pi/issues/17347))
- Fixed `todo` init/append with an unknown field such as `tasks` failing as "Missing list for init operation"; the error now names the unknown field and the expected shape, and the tool description includes parameter examples ([#17052](https://github.com/can1357/oh-my-pi/issues/17052))
- Fixed `omp config get`/`list` ignoring `--config` overlays, whether passed before or after `config` ([#17092](https://github.com/can1357/oh-my-pi/issues/17092))
- Setup wizard key hints (provider sign-in, step footer) now spell out keys as words (`Enter`, `Esc`, `Up`/`Down`) instead of keycap glyphs that terminals without those glyphs showed as `?` ([#17411](https://github.com/can1357/oh-my-pi/issues/17411))
- Fixed a `:max` thinking suffix on Bedrock inference-profile ARNs being sent as part of the model id, causing HTTP 400 ([#16568](https://github.com/can1357/oh-my-pi/issues/16568))
- Fixed the setup sign-in step showing only a keycap glyph (`⎋`) for the key that continues; it now also spells out the key name (`⎋ (Esc)`), honoring custom `tui.select.cancel` bindings ([#16923](https://github.com/can1357/oh-my-pi/issues/16923))
- Fixed `/usage reset` reporting "no saved resets usable right now" when loading an account's saved resets failed; it now shows the load error ([#16487](https://github.com/can1357/oh-my-pi/issues/16487))
- Fixed the Mnemopi LLM Mode setting copy to say online mode uses the MEMORY role first, then TINY, then @smol ([#16408](https://github.com/can1357/oh-my-pi/issues/16408))
- Fixed `mnemopi.embeddingApiKey` and `mnemopi.llmApiKey` sending an environment variable name literally instead of resolving it, matching `models.yml` `apiKey` ([#16334](https://github.com/can1357/oh-my-pi/issues/16334))
- Waking a parked isolated subagent after a restart now says it is not resumable by design instead of "no reviver registered", and later wakes fail fast without re-reading its transcript ([#16448](https://github.com/can1357/oh-my-pi/issues/16448))
- Fixed hold-to-talk ending right after it started when opening the microphone blocked the TUI for slightly longer than the release window, which left the recording empty ([#16121](https://github.com/can1357/oh-my-pi/issues/16121))
- Fixed `browser.open()` over a connected relay with no eligible tabs waiting 10 seconds and failing with a raw timeout; it now fails at once and says to open a normal web page ([#16100](https://github.com/can1357/oh-my-pi/issues/16100))
- Fixed `read` JSON queries returning an empty `0B` result when a single output line exceeded the display limit; they now show a byte prefix with a partial-line notice ([#16018](https://github.com/can1357/oh-my-pi/issues/16018))
- Fixed `/usage` and `omp usage` showing nothing for an extension usage provider on a custom provider whose key is only set in `models.yml`; the quota is now fetched with that key ([#16081](https://github.com/can1357/oh-my-pi/issues/16081), reported by [@feihu-lgtm](https://github.com/feihu-lgtm))
- Python browser helpers keep an explicit `None` before keyword options, so `tab.ariaSnapshot(None, interactive=True)` and `tab.extract(None, selector="main")` work; a non-string file path or a missing selector now fails with an error naming the expected value ([#16618](https://github.com/can1357/oh-my-pi/issues/16618))
- Fixed `find` reporting a bare "no hits" when only the lexical shortlist was judged; it now states how many eligible files were judged and read so the result is not mistaken for an exhaustive search ([#15531](https://github.com/can1357/oh-my-pi/issues/15531))
- Fixed `openai-models-list` discovery ignoring OpenRouter-style `pricing` on `/v1/models` rows (e.g. ModelRelay), which showed every model at $0 cost ([#15655](https://github.com/can1357/oh-my-pi/issues/15655))
- The `worktree.clone` setting and worktree docs now state that clone-first worktrees copy every gitignored file, including `.env` files and other local secrets, not only build caches ([#15476](https://github.com/can1357/oh-my-pi/issues/15476))
- `omp commit` no longer saves its agent session, so it no longer clutters `omp --resume` and `/resume` ([#15247](https://github.com/can1357/oh-my-pi/issues/15247))
- `omp usage` and `/usage` now show "usage auth rejected (401); re-login to restore usage" instead of "no usage data" when a provider rejects the usage fetch as unauthorized, e.g. an expired Muse Code account token ([#15551](https://github.com/can1357/oh-my-pi/issues/15551))
- Corrected the extension authoring guide: native project extensions load only from `<cwd>/.omp/extensions/`, not ancestor directories ([#15067](https://github.com/can1357/oh-my-pi/issues/15067))
- Repeated `vibe_wait` calls on a still-running worker no longer trip the tool-call loop guard; `vibe_wait` is now exempt by default ([#15011](https://github.com/can1357/oh-my-pi/issues/15011))
- Advisors now use their own `retry.fallbackChains.advisor` chain on their first fallback instead of inheriting the main session's active fallback chain ([#15101](https://github.com/can1357/oh-my-pi/issues/15101))
- Fixed eval `agent()` spawning past an exhausted Goal Mode token budget that `budget()` reported as a hard ceiling ([#14946](https://github.com/can1357/oh-my-pi/issues/14946))
- Fixed hashline edits reusing stale line numbers after a shifting edit being accepted one line high, duplicating a line, when the body echoed the line above the range ([#15035](https://github.com/can1357/oh-my-pi/issues/15035))
- Defaulted the saved Codex/Claude reset prompt to "Not now" and split redeeming once from enabling auto-redeem, so a stray Enter no longer spends a reset or persists consent ([#13327](https://github.com/can1357/oh-my-pi/issues/13327))
- Account usage-limit failures (e.g. an exhausted Anthropic subscription window reported as `rate_limit_error`) now show as "account usage limit reached; resets in …" in the error banner and retry row instead of the raw rate-limit body ([#10733](https://github.com/can1357/oh-my-pi/issues/10733))
- Fixed the status-line session segment showing identical IDs for sessions created within about a minute by rendering 13 characters (the full UUIDv7 timestamp) ([#9572](https://github.com/can1357/oh-my-pi/issues/9572))
- Glob and batch `lsp diagnostics` now wait as long for each file as single-file diagnostics, retain completed reports at the call deadline, and identify unverified files ([#10701](https://github.com/can1357/oh-my-pi/issues/10701))
- Fixed bash `gh issue`/`gh pr` cache invalidation dropping the wrong row when a numeric flag value (e.g. `--parent 100`) preceded the target, and invalidating only the first of several targets ([#10626](https://github.com/can1357/oh-my-pi/issues/10626))
- Fixed extensions crashing when they call `isFocused()` on the overlay handle from `ctx.ui.custom(..., { overlay: true, onHandle })`; the handle now reports whether the overlay holds keyboard focus ([#10664](https://github.com/can1357/oh-my-pi/issues/10664))
- `/retry` in a focused subagent view now retries that agent's last failed turn, matching Alt+R, instead of being refused as a main-session command ([#7369](https://github.com/can1357/oh-my-pi/issues/7369))
- A refused or failed turn that had emitted tool calls is now dropped from the model's context together with its placeholder tool results, instead of being replayed on the next prompt or retry ([#7932](https://github.com/can1357/oh-my-pi/issues/7932))
- A long session no longer keeps every finished background job, with its full output, in memory after the job's result reaches the agent ([#20836](https://github.com/can1357/oh-my-pi/pull/20836) by [@sjawhar](https://github.com/sjawhar))
- Skipped prompt-cache writes for one-off memory extraction and consolidation in the local memory backend ([#20783](https://github.com/can1357/oh-my-pi/pull/20783) by [@farnoy](https://github.com/farnoy))
- Starting or resuming a session no longer prints a `Tool commands: added mcp__…` line listing every MCP tool; MCP tools mounted later are still shown ([#20643](https://github.com/can1357/oh-my-pi/pull/20643) by [@Petyok](https://github.com/Petyok)).
- Ask form option notes wrap as you type in the terminal, with a visible caret on pasted carriage returns and title arrows when a very long draft is only partly shown ([#20880](https://github.com/can1357/oh-my-pi/pull/20880) by [@brianzilla](https://github.com/brianzilla)).
- Model discovery reads the reasoning effort ladder, default level and mandatory flag from `/v1/models` rows that publish them as a `reasoning: { supported_efforts, default_effort, mandatory }` object (the OpenRouter shape), not only from flat `supported_reasoning_levels` ([#20879](https://github.com/can1357/oh-my-pi/pull/20879) by [@Xytronix](https://github.com/Xytronix))
- Declining a provider's consent screen during `/login` or `omp login` now reports the sign-in as canceled, in the terminal and on the browser page, instead of as a failed login
- A classifier refusal now ends the turn and is handed back to the agent instead of re-sending the refused content to every fallback chain entry at full price; only the zero-cost retry Anthropic's fallback credit grants still switches, and `retry.fallbackRevertPolicy: cooldown-expiry` restores the primary after it ([#17304](https://github.com/can1357/oh-my-pi/pull/17304) by [@nick-maderight](https://github.com/nick-maderight))
- Provider content-filter stops (Bedrock `content_filtered`, Anthropic's content filtering policy, Gemini's blocked-by-content-filters wording) no longer retry or walk the fallback chain ([#17304](https://github.com/can1357/oh-my-pi/pull/17304) by [@nick-maderight](https://github.com/nick-maderight))

### Removed

- Removed speculative reads and shadow eval execution, along with `tools.speculativeExecution.enabled` and `tools.speculativeExecution.maxInFlight`. `task.speculativeLaunch` is unchanged.
- Removed unused public CLI parser exports for configuration, grep, plugins, setup, shell, web search, and updates ([#20526](https://github.com/can1357/oh-my-pi/pull/20526)).
- Removed the experimental `tools.speculativeExecution.enabled` and `tools.speculativeExecution.maxInFlight` settings (off by default); speculative `read` and eval shadow-cell execution are gone, while `task.speculativeLaunch` is unchanged
- omp no longer reads Gemini CLI's `~/.gemini` and `.gemini/` config (MCP servers, `GEMINI.md`, system prompts, extensions, settings); the `gemini` discovery provider id is gone.
- Removed unused `parse*Args`/`print*Help` exports from `@oh-my-pi/pi-coding-agent/cli/{config,grep,plugin,setup,shell,web-search,update}-cli`; the subcommands parse flags through `src/commands/*` ([#20526](https://github.com/can1357/oh-my-pi/pull/20526))
- Fixed an empty toast with only a checkmark appearing in Tern each time dictation finished transcribing.
- Fixed `bash` running its command approval analysis in yolo mode without `bash.patterns` rules, which failed every command when the native addon was out of date.
- Fixed garbled live dictation (stray words like "Yeah. Oh. Hey.") with quiet microphones or background music: recordings are now split at pauses by the Silero voice activity detector instead of a loudness threshold that chopped speech into sub-second pieces. A recording with no detected speech, such as a song, is transcribed in one pass when recording stops.
- Fixed terminal completion, focus, scrolling, and keyboard handling across prompts, ask forms, plugin and agent views, debugger and plan review screens, session management, and external editors.
- Fixed transcript rebuilding so compaction, shaking, display changes, forks, and worktree operations remain responsive while preserving terminal scrollback and background-task status.
- Fixed rendering of images and rich content in the terminal, including image sizing, edge placement, WebP and GIF embeds, annotated pasted images, Markdown styling, and syntax-highlighted paths.
- Fixed crashes and rendering errors for LSP calls with null fields and for resumed or rewound sessions containing cancelled task results.
- Fixed session and service lifecycle issues, including restarting after a deleted working directory, cleaning up descendant processes, reloading advisor rules, and restoring the correct session state after resume.
- Fixed MCP connectivity for HTTP servers that reject discovery with HTTP 415, and restored OpenCode Go quota windows in `/usage`.
- Fixed bash behavior for tab completion, read-only Perl commands, complex approval patterns, and benign command flags; long wildcard rules no longer freeze sessions.
- Fixed model reference handling in `/prewalk`, `/switch`, and related commands when using provider/model/level completion.
- Fixed Gemini planning behavior so long tool-free reasoning is not repeatedly interrupted.
- Fixed ACP and RPC `/mcp` commands to honor project-server precedence, enable/disable overrides, and the session working directory.
- Fixed unsupported `ANTHROPIC_SEARCH_BASE_URL` from appearing in `omp --help`, and improved the error shown when `bun` is unavailable in compiled JavaScript evaluation.
- Selective commits now leave HEAD and staging unchanged if the shared index stays locked. Retry once the lock is released ([#20252](https://github.com/can1357/oh-my-pi/issues/20252)).
- Cache warming no longer sends a refresh after sleep or another timer delay leaves less than ten seconds before cache expiry ([#20366](https://github.com/can1357/oh-my-pi/issues/20366)).
- Removed the paused Google Antigravity provider (`google-antigravity`) and the Gemini CLI (Cloud Code Assist) transport (`google-gemini-cli` api); Gemini remains available through a Gemini API key and Vertex AI
- omp no longer reads Gemini CLI's `~/.gemini` and `.gemini/` config (MCP servers, `GEMINI.md`, system prompts, extensions, settings); the `gemini` discovery provider id is gone.

## [19.2.1] - 2026-11-25

### Breaking Changes

- Removed several internal utility exports from the coding-agent package. Import `errorMessage` from `@oh-my-pi/pi-utils/type-guards`, `flattenLine` from `@oh-my-pi/pi-tui/text/sanitize`, and `fuzzyHits` from `@oh-my-pi/pi-coding-agent/utils/fuzzy`; import `stripInlineMarkdown` from `plan-mode/plan-toc`.

### Added

- Background processes started by the bash tool are now detected when the agent stops, allowing them to be registered as services or terminated; background jobs using `&` are cleaned up when the session ends. Configure this behavior with `bash.reapBackground` (RPC mode does not reap processes).
- Added the `o2ctl services` shell commands for adopting an existing process as a named service, listing services, and stopping services.
- Agents can change their own model or a live child agent's model through the `agent://<id>/model` interface, including permitted user-tagged models, and adjust reasoning effort through `agent://<id>/effort` or a model suffix.
- In Tern, pasted-image attachments can be opened in the image annotator; completing annotation replaces the attachment with the edited image.
- Added `archive.transcript(id, { detail, budget, turns })` for rendering compacted, budget-limited views of previous evaluation sessions, with controls for transcript detail and turn ranges.

### Changed

- Session identifiers and session-file paths are now available to all commands run within a session, including evaluation shell commands, `!` commands, `/loop` conditions, and autoresearch runs.
- Isolated subagent and `/wt` ovnfs checkouts now record the session that created or moved into them, and `ovnfs ls` displays that session after the supporting daemon is restarted.
- `/fast` and `/fast ultra` automatically select an eligible account or stored API key, fall back to other accounts at standard speed when limits are reached, and resume using the fast account when it recovers. Refused fast-mode requests no longer disable `/fast` when another eligible credential remains available.
- `history://<id>` now uses the enhanced transcript view with numbered turns, grouped consecutive reads and searches, and `budget`, `detail`, and `turns` query parameters.
- Tern's agent tray now shows running and queued agents before completed agents, with each group ordered by spawn time.

### Fixed

- A queued or steered message keeps its queue pill until it appears in the transcript, instead of vanishing while its request is still being prepared.
- Fixed LSP diagnostics failing to load when imported before the LSP tool.
- Model lookups now reflect catalog changes from an extension provider’s OAuth login, including in mirrored registries.
- Tern browser actions now report the last observed reason a target was not actionable and discard target coordinates received after the deadline.
- Fixed checkout and workspace detection for paths inside directories whose names begin with `..`, so scoped settings, plugin roots, and folder restrictions apply correctly.
- Fixed broadcasts arriving while a subagent is finishing so they no longer replace the subagent's final report.
- On Linux, bash `time -l` and `time -v` now report the measured program's peak memory usage rather than the agent process's usage.
- Fixed zsh scripts rendered in the pseudo shell so shell syntax is displayed correctly instead of replacement characters.
- Fixed ACP session loading and resuming for saved Copilot 1M models during background model-catalog refreshes.
- Fixed Tern browser actions that ran out of time mid-wait reporting a transport timeout instead of why the element was not actionable (disabled, covered, moving).
- Fixed extension OAuth catalog modifiers (`oauth.modifyModels`) not rerunning on a model-catalog refresh when `models.yml` is unchanged or missing, so a login no longer leaves other providers' models unmodified until restart.
- Fixed `tui.colorfulMarkdown: false` and `tui.renderMermaid: false` so they apply consistently to assistant replies, thinking, user prompts, extension messages, summaries, and tool output.
- Fixed rules supplied by extensions in configuration overlays from disappearing when the system prompt is rebuilt.
- Fixed idle follow-ups becoming stuck after extension messages or compaction summaries.
- Fixed resuming goals whose token budget is exhausted so they remain budget-limited, and prevented incomplete-goal reminders from asking the agent to continue while budget-limited.
- Assistant replies show SVG fences and HTML image and page embeds inline again on terminals that support graphics ([#20508](https://github.com/can1357/oh-my-pi/issues/20508)).

Older entries are archived in [packages/coding-agent/CHANGELOG.md@d2d2c7ece7dd](https://github.com/can1357/oh-my-pi/blob/d2d2c7ece7ddd3aa153a8ea7838514b91dd4f6e2/packages/coding-agent/CHANGELOG.md).
## [19.2.0] - 2026-11-25

### Breaking Changes

- Migrated extension, hook, and custom-tool UI rendering to the host's `@oh-my-pi/pi-tui` implementation. Renderers now return pi-tui nodes or row objects, UI factories receive a lightweight UI host, and renderers receive the host theme and text-style helpers. Extensions that import bundled or alternate pi-tui packages no longer load; see [Migrating from pi-tui](../../docs/extensions.md#migrating-from-pi-tui).
- Removed `ctx.ui.setEditorComponent` and `getEditorComponent`; use the `ctx.ui.composer` hooks instead. `registerComposerShape` now accepts a `ComposerShape`, and tools must return nodes from `renderCall` and `renderResult` instead of implementing `describeCall` and `describeResult`.
- Updated `ctx.ui.custom` options: pi-tui overlay options are no longer supported, `fullscreen` is a standalone option, and `onHandle` receives a `{ closed, close() }` handle.
- The package root no longer re-exports pi-tui components and helpers; use the supported theme service and `ansiSpans` exports instead.
- `--no-tools` now restricts the model and subagents to the built-in tools named by `--tools`. MCP, extension, custom, memory, and auto-learn tools are unavailable; memory is not read or saved; extensions and LSP do not load; goal and plan modes are unavailable; and `-e`/`--hook`/`--trusted-extension` cannot be combined with this option.

### Added

- Added prewalk escalation controls: `prewalk.auto: escalate` can front-load a task on a stronger model and return to the starting model for the next task, while `prewalk.autoTarget: "@initial"` returns to the model and thinking level that began the task. Planner suggestions now report when escalation would occur.
- Added OpenRouter-backed model discovery with `discovery.type: openrouter`, including OpenRouter catalog discovery and request formatting for providers that expose their own endpoint and credentials.
- Added archive evaluation APIs for listing calls and results, searching transcripts and reasoning, computing usage statistics, and reading complete records; archive listings can be narrowed with `since` and `until` and can include subagent transcripts.
- Expanded Vim editing support across prompts and forms, including Normal-mode history navigation and search, clipboard paste/yank controls, slash-command entry, configurable start mode, command display, and Vim editing in dialog fields. Added `tui.vimYankToClipboard`, `tui.vimStartMode`, and `tui.vimShowCommand`.
- Expanded the shell built-ins with BSD-compatible `tail`, `stat`, and `time` behavior; additional `ast-grep`, `fd`, and macOS command compatibility; and support for more platform-compatible process, file, date, and text operations.
- Added clearer subagent waiting indicators and retry-fallback metadata, including the model-change reason and whether a turn stopped because of an unmet requirement.
- The bash tool now detects and removes a stray heredoc continuation character when it can safely parse the command, with a notice.

### Changed

- `omp usage` times Anthropic re-login warnings by the expiry Anthropic reports at login, including 1-year logins, and falls back to the ~30-day estimate for older logins.
- Rebuilt the interactive UI on `@oh-my-pi/pi-tui` while preserving the existing appearance and layout, and restored configured key mappings throughout dialogs, pickers, forms, and settings.
- Eval-defined tools are now disabled by default; enable them with `eval.tools.enabled`. Cross-instance agent messaging is now enabled by default and can be disabled with `task.crossInstance`.
- Vim mode now starts each new prompt according to `tui.vimStartMode` (Insert by default), and plain `y` no longer copies to the system clipboard unless `tui.vimYankToClipboard` is enabled; use `"+y` or `"*y` for explicit clipboard yanks.
- `providers.maxInFlightRequests` is coordinated across omp processes through the daemon, so queued requests start promptly and capacity is returned immediately when a process exits.
- Config files are reloaded by polling every 500 ms, improving support for network drives and systems with exhausted file-watch limits. Repository status is refreshed at run boundaries and relevant commands instead of continuously polling.
- Subagents created with one step now receive that step without additional framing. Shell previews preserve actual `&&`/`||` operators and display directory changes as written.
- The agent performs narrower, final verification for requested work rather than repeatedly checking between edits, and reports the check and result in its response.
- Interrupting with queued input backgrounds a running bash command or eval cell instead of cancelling it; `interruptMode: wait` follows the same behavior. Quitting preserves visible output in terminal history, and pasting followed immediately by Enter submits the pasted text.
- The model picker uses the full terminal width, and the UI provides clearer live tool-call status, model/effort controls, and cross-instance session titles.
- `/wt` now identifies ovnfs checkouts explicitly, and `--offline` keeps routing, image descriptions, and related auxiliary operations on the active provider.
- Selective commits preserve the drafted contents and Git filtering for large, binary, and non-text files, while avoiding overwrites when the file changed concurrently.
- The daemon and package now use less idle memory by loading catalogs, browser relay support, and prompt perturbation data only when needed.
- The prompt bubble’s Edit & resend button now stops the current response, discards queued input, and rewinds the transcript to before the selected prompt.
- The eval `commit` draft exposes its record as the synchronous `details()` method instead of a `details` field.
- Rewinding (Esc Esc, `/branch`/`/rewind`, a turn's Edit and Retry) branches into a new session again instead of moving within the current one; the session you left stays unchanged and the toast's Undo resumes it.
- Model hub search prepares its index between input turns and shares fuzzy matches with the provider sidebar.
- ovnfs checkout guidance now has agents commit in the checkout and `land` the commits (`--rebase` when the branch moved, `--markers` on conflicts), keeping `apply` for when you want uncommitted edits.
- Streaming text and tool progress no longer repaint unchanged status-bar content.
- Reduced repeated model lookups during catalog discovery and model-role selection.
- Startup can resolve `--model @role` and `--model pi/role` without composing the full catalog when the role names an available provider/model.
- The terminal welcome animation now waits until the composer is ready for input.
- The working terminal title now updates four times per second by default; an explicit spinner interval still controls both the title and the TUI.
- Waiting on unchanged background jobs no longer polls for progress; the wait card's visible elapsed clocks continue to run.
- `/model` opens faster after the session's model picker has warmed up.
- Reduced CLI bootstrap work by loading session construction, the Cursor execution bridge, peer mesh, and persisted-agent support when needed.
- Opening a full model catalog on subsequent launches reuses unchanged catalog data instead of rebuilding it.
- The ask dialog submits with questions left unanswered instead of reopening them; an unchecked multi-select could previously trap Enter between questions, and collab guests now get Next on a multi-select before checking anything.
- `ask` forms no longer block Submit on `required`, `pattern`, `min`/`max` and similar rules: broken answers are flagged as you type and still sent, so you can reply to the question instead of satisfying it.
- `--continue` (and auto-resume) now resumes the newest session that no other running omp process has open, instead of starting a new session when the most recent one is open elsewhere.

### Fixed

- Fixed image handling across model switches: vision models receive images, text-only models receive reusable descriptions, and compaction, branching, resumes, and advisor reviews preserve the appropriate representation.
- Fixed numerous Tern and terminal UI regressions, including missing attachment thumbnails and icons, media viewers, prompt-cache details, ask/approval controls, autocomplete placement, key hints, symbol presets, tight layout, subagent navigation, draft selection, clipboard input, and copy/expand behavior.
- Fixed submission and interaction failures so failed submissions restore the draft instead of exiting, queued input and attachments are not lost or misapplied, pending approvals can be edited safely, and keyboard and pointer actions work across forms and views.
- Fixed plan-mode cleanup, interruption notes, model/thinking restoration, automatic compaction fallbacks, and resume behavior so stale planning or reasoning instructions are not sent after the mode ends and oversized handoffs do not repeat indefinitely.
- Fixed model selection and routing across enabled-model scopes, presets, provider order, ACP sessions, session restore, upstream pins, and auto-thinking transitions. Model catalogs now retain extended context metadata and refresh appropriately in long-running sessions.
- Improved provider and authentication resilience: restricted subagents and `omp usage` identify OAuth accounts limited by usage or organization policy; MCP OAuth can request missing scopes and retry after approval; strict and newer MCP handshake variants connect successfully; and OpenRouter credit-limit responses retry after the provider's requested delay.
- Fixed `/usage` synchronization in npm installs and when the statistics database is temporarily locked, while retaining available history. Fixed `/fast` to report when the selected model does not support service tiers.
- Fixed extension, plugin, and SDK compatibility issues, including host-package resolution, Claude plugin variables and tool mappings, project-scoped discovery, `--no-extensions` isolation, and importing the published SDK from npm.
- Fixed language-server startup, timeout, duplicate-process, diagnostics, TypeScript resolution, and file-watch behavior, including safer handling of inotify limits and linked worktrees or submodules.
- Fixed shell compatibility and state isolation across macOS and other platforms, including `set -e`, working-directory changes, process IDs, ACLs, timestamps, `uptime`, `top`, `ps`, `find`, `sed`, `grep`, and removal of iCloud placeholder folders.
- Fixed tool and file-operation issues involving heredocs, `ask` prefilled HTML-like text, AST searches and edits across symlinks and multiple targets, Magic Edit retries and syntax checks, selective commits, binary content, and format-on-write.
- Fixed MCP and browser behavior, including streamable HTTP handshakes, 403 scope authorization, browser downloads on Windows, media reads, SDK session settings, and browser API validation.
- Fixed prompt, transcript, and context correctness issues, including context-token accounting, signed-thinking prompt caches, OpenAI Responses tool results, TTSR interruptions, collab titles, archive/session history, background-job outcomes, and advisor truncation.
- Fixed safety and control-flow issues: refused or pending tool calls are not replayed on retries, selective commits do not modify HEAD or staging when the index is locked, models no longer commit without being asked, and failed commands provide accurate state and error information.
- Improved diagnostics for provider failures, model discovery, truncated search results, language-server timeouts, and shell resets so errors identify the relevant command, provider, executable, request, or next action.
- Sloppy edits now recover common file-header typos and unambiguous update-only patch hunks instead of asking the model to resend an edit that already names its target.
- A broadcast from the main agent now interrupts its waiting subagents: it reaches them as a parent steer (or interrupt) instead of sitting queued until their current `wait` window elapses. Broadcasts between peers still queue without interrupting.
- Fixed the shared mnemopi embedding server and local tiny-model workers staying loaded for as long as any session that used them stays open; they now unload 15 minutes after their last request ([#20452](https://github.com/can1357/oh-my-pi/issues/20452))
- LSP `idleTimeoutMs` now shuts down idle language servers even while other processes keep changing files in the workspace; forwarded watched-file changes no longer count as activity ([#20451](https://github.com/can1357/oh-my-pi/issues/20451)).
- Opening `/model` reuses fresh provider catalogs instead of fetching them again. F5 still forces a provider refresh.
- Restored the composer's `->` / `=>` queue shorthand display: typing the prefix opens a dim `Queueing ➤` header line again, sequential list markers (`1.`, `2.`, …) are highlighted, and Tern keeps the dimmed prefix inline.

### Removed

- Removed `fileToUri`, `uriToFile`, and `EquivalentUriMap` from `@oh-my-pi/pi-coding-agent/lsp/utils`; import them from `@oh-my-pi/pi-coding-agent/lsp/uri` instead.
- Hindsight forks now retain only turns added by the fork, rather than the inherited parent transcript.

## [19.1.1] - 2026-11-23

### Breaking Changes

- The native shell Rust API now stores indexed variables as `IndexedArray` instead of `Vec`; construct `VarValue::Indexed` values with `items.into()`.

### Added

- Added the opt-in `tree` status segment, which shows a session’s position in the session tree after a rewind or on a branch; in Tern, the segment opens `/tree` when clicked.
- Providers routed through an auth gateway (`transport: pi-native`) now list the gateway's models, so models the gateway discovered at runtime (such as new Codex models) can be selected without declaring them in `models.yml`, and models the gateway cannot route are hidden.
- Added `computer.takeover` as the replacement for `computer.backgroundFallback`, with `fallback`, `foreground`, and `always` modes for controlling when the computer tool takes over the foreground window. Existing fallback behavior is preserved by default.
- Added a portable `column` shell builtin with util-linux-compatible options, including table formatting, named columns, alignment, hiding, ordering, JSON output, tree display, and width controls.
- Added extension todo backends through `pi.registerTodoBackend()` and the `todo.backend` setting. Registered backends can mirror the session’s complete todo list to an external store and can be selected and configured from `/settings` → Tools → Todos.
- `/wt` now runs the new worktree’s `post-checkout` hook, displays progress in the TUI, and loads skills and commands created by the hook. Failed hooks leave the worktree intact and display a warning.

### Changed

- Empty-stop recovery now records each retry with the selected model, provider, and stop metadata, making repeated empty model responses visible in the session log.
- The quick model picker refreshes stale provider catalogs in the background, so long-running sessions can discover newly available models.
- On Linux, language-server file watching now adapts to the inotify watch limit so large workspaces are less likely to interfere with other file watchers and system services.
- The `eval` tool now documents its default 30-second cell deadline in its prompt and timeout parameter.

### Fixed

- Improved Magic Edit so it can search and read the current draft, retry failed replacements without losing successful edits, validate syntax before writing, and support models that emit tool calls as text.
- Fixed shell tool command handling when `bash` is replaced by an extension, including support for tool-only command lines with remote or sandboxed shells.
- Fixed browser scrolling validation and documentation so invalid object forms explain the correct pixel-delta signature and equivalent call.
- Fixed `ask` handling of fieldsets whose radio buttons use different names, preventing a preselected option from being submitted alongside the user’s choice.
- Fixed title generation to stop when a model explicitly declines with `<title/>` or `none`, while continuing to the next candidate for errors or unusable replies.
- Fixed automatic and speculative compaction so oversized or non-retriable handoff requests move on to the next available compaction method instead of being repeatedly sent to a provider.
- `wait()` in eval cells now accepts displayed subagent IDs, including the `agent://id` form, while still rejecting handles belonging to other sessions.
- Fixed startup and session model configuration so thinking levels, model-provider ordering, enabled-model allowlists, routed selections, and pinned upstream routes remain consistent across model switches, cycling, restore, plan mode, and metadata refreshes.
- Fixed queued follow-up messages being lost when interrupted responses are discarded, and fixed TTSR interruptions that could leave a session unable to continue.
- Fixed OpenAI Responses sessions rewriting previously sent tool results, which could cause later reasoning items to be rejected.
- Fixed format-on-write and symlink-related file editing issues, including incorrect write failures, missing snapshots, duplicated `local://` paths, and incorrect symlinked filenames in previews and journals.
- Fixed Windows browser downloads occasionally retaining temporary GUID filenames when the downloaded file was briefly locked.
- Fixed RPC shutdown leaving MCP subprocesses running after the session ended.
- Fixed advisor and Spotlight output so truncated or repeated tool results are represented accurately without losing the original content.
- Fixed first-run startup warnings that persisted after a default model had been selected.
- Fixed context rollover handling so concurrent bookkeeping no longer silently drops an explicit rollover, and skipped rollovers produce a warning.
- `/omfg` now closes its panel after successfully saving a rule and shows the saved path; errors keep the panel open.
- Fixed shell handling of leading `cd` commands that use glob, brace, or named-user home expansion.
- Claude-format plugin agents now correctly map Claude tool names such as `WebFetch`, `WebSearch`, `TodoWrite`, `AskUserQuestion`, `MultiEdit`, and `Agent` to their OMP equivalents.
- Startup extension notifications now remain visible instead of being overwritten by later notices or MCP startup status.
- Fixed CLI parsing so `--plan` no longer consumes a following CLI flag as its value during startup, restart, fork, or subcommand routing.
- Fixed `/usage` when the usage database is temporarily locked; stored history remains visible and is marked unsynced if it cannot be refreshed.
- Model discovery now classifies speech-only and transcription-only models as TTS and STT models rather than chat models.
- Subagents stopped by their parent now record that they were stopped by the parent agent.
- Fixed SDK and extension imports, examples, and session-specific extension discovery for RPC and ACP sessions.
- Fixed X and YouTube URL reads to honor SDK session settings even when global settings have not been initialized.
- Restored sessions now correctly report background jobs whose outcome is unknown, and `omp --restore` no longer replays completed turns after idle compaction or interruption.
- Selective commits now preserve the drafted contents and Git clean-filter results for binary, non-text, oversized, and Git LFS files, and avoid overwriting files changed since the draft was created.
- Fixed `read` hanging on images and other non-text files when speculative execution and `beforeToolCall` hooks are enabled.
- Provider error logs now include the request ID needed for troubleshooting Anthropic refusals.
- Sessions started from collaboration prompts now receive automatic titles.
- Fixed `/tan` forks ending an idle wait prematurely when their assignment remains blocked.

Older entries are archived in [packages/coding-agent/CHANGELOG.md@40b35be5b6a1](https://github.com/can1357/oh-my-pi/blob/40b35be5b6a1779240a940b6ee6e3f46477a3705/packages/coding-agent/CHANGELOG.md).
## [19.1.0] - 2026-11-21

### Breaking Changes

- Replaced `xd://` tool devices with tool commands: rarely-used tools now run as bash commands (`<tool> --help`, `<tool> <args>`) while `bash` is active and are ordinary tools otherwise
- Renamed the `tools.xdev`, `tools.xdevDocs`, `tools.xdevInlineDevices` and `tools.xdevNotices` settings to `tools.commands`, `tools.commandDocs`, `tools.commandInline` and `tools.commandNotices`
- Staged previews, plan submission and Auto-QA reports now use the `resolve`, `reject`, `propose` and `report_issue` commands, and tool doc topics moved from `xd://<tool>/<topic>` to `help://<tool>/<topic>`
- Removed the `tui.completeScrollback` setting; transcript rows covered by the HUD, dialogs, or draft now always move to scrollback, and the input returns to the bottom row when overlays close.
- Replaced the standalone MCP transport and tool-cache SDK exports and removed `DeferredMCPTool` plus MCP cache and reconnect-policy manager options. MCP servers are now accessed through the MCP host APIs.
- Browser relay hosting now runs through the omp extension's native host while Chrome is open. Removed the on-demand `omp browser-relay` server command and its `--port`, `--token`, and `--no-group` options; `browser.relayUrl` remains available for relays forwarded from another machine. Reload the omp extension once after upgrading, or restart Chrome.
- Changed `archive.search(query)` to search session titles, idle recaps, and user/assistant content across all history and return matching session records; use `archive.prompts({ query })` for prompt-only searches. Searches match query terms at the beginning of words.
- RPC hosts must handle the `ask` tool as one complete HTML-form `form` request and respond with submitted data or cancellation; field-by-field prompts are no longer emitted.

### Added

- Extensions can take over a built-in provider through `registerProvider`: `stream` replaces its request adapter, `generateImage` its image generation, and `webSearch` its grounded search request, and `discoverModels` its model discovery request. `rules` sets KDL rule directives (such as `prompt-perturbation`) for its models.
- Added the `magic` edit mode, which accepts Markdown bulleted change descriptions grouped under `# path` headings and uses a configurable fast model or role to generate and apply patches. It supports concise block replacement, deletion, movement, and identifier-renaming descriptions, and presents the resulting diffs.
- Added remote session model controls through RPC, including the model picker, thinking-level and role selection, `auto` thinking, and commands to resume, abort while delivering queued messages, or continue the host agent. Collab guests can now continue, interrupt, and queue follow-up prompts for the host.
- Added support for Unicode set mode (`v`) in slash-delimited `secrets.yml` regular expressions.
- Moved MCP servers into the omp daemon, with optional process sharing across sessions, lazy startup, idle shutdown, shared discovery caching, and `/mcp list` status including process and session information. Configure sharing with `mcp.shared` and idle shutdown with `mcp.idleStopMinutes`.
- Added MCP protocol revision 2026-07-28 support, including server discovery, per-request metadata, root input rounds, subscriptions, and cache controls, while retaining compatibility with servers that require the initialize handshake.
- Added native browser-relay integration for the Chrome extension, including side-panel sessions, extension installation and synchronization, automatic profile registration, and in-tab action overlays. Side-panel sessions remain separate from terminal resume, recent-session, `--continue`, and ACP session lists unless explicitly resumed.
- Added a coloured extension-status variant to `omp gallery --segment status`.
- Added notifications and waiting status when a program running in a bash `pty` is waiting for keyboard input, such as a password or confirmation prompt; disable notifications with `pty.notify`.
- Eval `completion()` now records raw provider frames for `/debug` inspection and saves frames from failed calls as log files in the session artifacts directory.
- Added `parentToolCallId` to extension `tool_call` and `tool_result` events so nested tool calls can be associated with the eval cell or kernel-defined tool that dispatched them.
- Added full-text transcript search indexing for `archive.search`, covering user and assistant messages across session history.
- Session files now record approval requests and their outcomes, allowing dashboards and sidebars to show when a session is waiting for tool approval.
- Added live visibility into output redirected to files by background bash jobs, including job streams, the jobs sheet, job widgets, and command cards; selecting a command shows the output for its relevant pipeline or redirected stream.
- Added Binary Ninja as a disassembler backend for read analysis views and the `dsm` namespace. Select it with `disassembler.backend = binja` and configure its installation with `binja.installDir` or `$BN_INSTALL_DIR`.
- Clicking the usage-limit segment in native terminal hosts such as Tern now opens `/usage`. Changing Tern's Agents tray setting immediately switches between tray cards and the running-agent and job counters without restarting omp.

### Changed

- Images a command prints as kitty or sixel graphics are saved to a temp file and linked in the bash output, in addition to being attached
- `generate_image` returns its images as attachments
- Spotlight tool calls use `Label: detail`; activity shows only the label, while output ranking uses the full intent.
- Improved regex performance for TTSR and secret-redaction scans, including SIMD acceleration and faster candidate matching, without changing matching semantics.
- Improved performance when listing sessions across all projects, especially with thousands of project directories.
- Interactive `wait` now waits up to four minutes on its first call for background jobs instead of returning after five seconds.
- Updated the MCP OAuth client name to `Codex`.
- Made automatic retries less disruptive: failed attempts stay out of the transcript, retry status explains the reason, and successful recovery leaves only a brief indication.
- Selective commits now attribute edit-tool and shell-built-in changes more accurately, distinguish external program changes for review, and use a substantially smaller change journal. Long-line commit previews now highlight only the changed words while preserving the original patch.
- TTSR rules that cannot interrupt streaming are evaluated at the end of the relevant response, reasoning, or tool call, reducing unnecessary work while preserving matches and reminders.
- Eval `completion()` now accepts user-tagged model agents, such as models pinned with `^model`, and uses their tagged effort level.
- `read` recognizes SQLite-backed `.i64` and `.idb` files as IDA databases and reports disassembler-backend mismatches clearly.

### Fixed

- A tool card left unfinished by a stream that never completed no longer keeps the rest of the transcript out of scrollback and squeezed to one-line rows; it is closed when the next reply starts
- Spotlight keeps short relevant passages from multiple large function bodies together with their signatures, even when a code outline is cut again.
- A usage-limit reset inside `retry.maxDelayMs` is now waited out even without a `Retry-After` header.
- Logging in while an auth broker is configured no longer reports success for a provider the broker stores but does not serve (such as one an older broker pauses); the login is kept in this machine's `agent.db` instead, survives restarts, and login/logout now name where credentials were saved.
- Spotlight keeps more high-relevance lines with their neighbours in long results and large code outlines, while preserving visible intent matches within the window budget.
- Fixed Tern tray cards and subagent live previews showing stale calls, models, or thinking states while an agent was running or after a model switch; completed cards now retain the model and thinking level used.
- Fixed extension side-panel sessions launching omp's own browser instead of driving only the user's Chrome window.
- Preserved answer footers and Copy controls in Tern after resuming, compacting, or rebuilding a transcript.
- Prevented `--continue` and `autoResume` from attaching to a session currently being written by another omp process.
- Added visible progress reporting while `/handoff` writes its summary.
- Fixed access to cloud-only files on macOS iCloud Drive, Desktop & Documents, Google Drive, and Dropbox locations.
- Prevented pathological TTSR condition and secret-redaction regular expressions from freezing sessions or requests.
- Fixed prompt-cache handling for IRC-woken subagents and sessions whose context hooks provide an initial message.
- Improved shell `rg` and `fd` path output and option handling to match their native tools, including paths beginning with `-`, null-separated output, and explicit current-directory prefixes.
- Fixed sloppy-edit validation and block matching for incomplete actions, numeric `||` expressions, nested or partial block endings, JSDoc comments, and hashline headers with trailing whitespace.
- Fixed OpenCode v2 MCP configuration discovery from `mcp.servers` while preserving support for legacy flat `mcp` entries.
- Fixed `ovnfs` commands when `ovnfs.path` contains Windows backslashes, spaces, or `$` characters.
- Stopped failed browser launches from logging URL credentials, query strings, OAuth device codes, or fragments.
- Fixed `web_search` to honor the search order and exclusions configured for the current session.
- Fixed MCP OAuth refresh for Microsoft Entra servers where the client is also the resource; previously saved credentials may require one `/mcp reauth`.
- Fixed model resolution for OpenRouter route variants used by per-call subagents and roles.
- Fixed secret redaction in shared sessions so provider-encrypted reasoning is not retained unexpectedly.
- Fixed bash approval handling for compound commands with environment assignments and flags, including wildcard allow rules.
- Fixed selective commits when HEAD changes during a commit hook and when edits from multiple writers are reordered or overlap; ambiguous changes are now sent to review instead of being duplicated or silently misapplied.
- Fixed archive records to include all documented keys with `null` for missing values.
- Fixed unnecessary empty session log files for inline bash/eval output and request-timeout recovery.
- Improved `read` suggestions for line, range, and column selectors and preserved source line metadata for in-memory and converted text reads.
- Fixed agent lifecycle races involving duplicate IDs, pending messages, shutdown, and revival.
- Fixed browser tab handling on CDP engines that use separate connections per page, including recovery after timeouts or worker exits.
- Fixed browser interaction reporting for overlay-only clicks, hidden frames containing inline SVG or MathML, and search fields that update on key events.
- Fixed browser computer-use inspection of minimized macOS windows and fully covered Windows Chrome, Edge, and Electron windows.
- Fixed `/goal` on Anthropic from unnecessarily rewriting the cached system prompt and transcript.
- Fixed isolated task subagents in bare Git repositories by refusing early and identifying available work trees instead of starting without a usable work tree.
- Fixed Nix browser-relay builds to fetch all dependencies without falling back to the npm registry.
- Fixed extension, plugin, custom-tool, hook, command, and share-script loading for paths containing `?`, with a useful error identifying the path and remedy.

## [19.0.1] - 2026-11-19

### Added

- `/session` shows the path of the session's `local://` directory, and `/copy local` copies it, creating the directory first so it can be entered before anything was written there ([#19778](https://github.com/can1357/oh-my-pi/pull/19778) by [@farnoy](https://github.com/farnoy))
- `snapcompactShape` on `models.yml` models, `modelOverrides` and extension `registerProvider` models sets that model's snapcompact frame shape ([#19591](https://github.com/can1357/oh-my-pi/pull/19591) by [@ryanskidmore](https://github.com/ryanskidmore))

### Fixed

- Fixed PTY command transcripts sometimes gaining a blank line where a `\r\n` line ending was split across two terminal reads.
- Fixed the shell's `dirname` builtin on Windows ignoring `\` separators and drive prefixes (`dirname 'C:\a\b'` printed `.`), which broke scripts like VS Code's `code` launcher (`./Code.exe: No such file or directory`)
- Fixed bash output minimizing being skipped on Windows when a command is named by a `\` path or with `.exe` (`"C:\Program Files\Git\cmd\git.exe" status`, `git.exe log`)
- Fixed the bundled `omp://tools` docs still describing the removed `ida` tool; `tools/dsm.md` now documents eval's `dsm` namespace and `disassembler.*` settings, and `tools/read.md` documents metadata-only executable reads ([#19608](https://github.com/can1357/oh-my-pi/issues/19608))
- Fixed native terminal hosts such as Tern placing extension aboveEditor widgets and a blank row between the status row and the tray; the widgets now sit above the status row ([#19767](https://github.com/can1357/oh-my-pi/issues/19767))
- Fixed `^model` mentions in queued messages (`->`/`=>` while the agent is busy, later items of a numbered list, RPC `steer`/`follow_up`, ACP steering) reaching the model as literal `^provider/model` text instead of registering their `m<N>` agent ([#19683](https://github.com/can1357/oh-my-pi/pull/19683) by [@a-glapinski](https://github.com/a-glapinski))
- Fixed `^model` mentions in extension messages sent with `sendUserMessage({ deliverAs: "steer" | "followUp" | "aside" })` while the agent is busy reaching the model as literal text ([#19799](https://github.com/can1357/oh-my-pi/pull/19799) by [@H4vC](https://github.com/H4vC))
- Fixed every message queued behind an undelivered `^model` mention repeating the "`m<N>` now available" notice to the model ([#19799](https://github.com/can1357/oh-my-pi/pull/19799) by [@H4vC](https://github.com/H4vC))
- A plugin manifest with a non-string `extensions` entry (e.g. an object) no longer crashes extension loading with `ERR_INVALID_ARG_TYPE`; the entry is reported as not found and valid entries still load ([#19674](https://github.com/can1357/oh-my-pi/pull/19674) by [@koeria](https://github.com/koeria))
- Fixed embedded `bash script.sh` resolving `BASH_SOURCE[0]` to `bash` instead of the script path, which broke scripts loading files beside themselves ([#19792](https://github.com/can1357/oh-my-pi/issues/19792))
- Fixed proxy model discovery ignoring a gateway's advertised input modalities and output-token cap ([#19754](https://github.com/can1357/oh-my-pi/pull/19754) by [@zhyc9de](https://github.com/zhyc9de)).
- Fixed a provider routed through an auth gateway (`transport: pi-native` in `models.yml`) still listing models from the provider's own endpoint, sending the gateway key there; such providers now skip the provider's model discovery and keep their bundled and cached models ([#19646](https://github.com/can1357/oh-my-pi/pull/19646) by [@ray8828](https://github.com/ray8828))
- Fixed a spurious "cache miss" marker on the first turn after a compaction: compaction rewrites the prompt prefix, so that miss is expected and no longer flagged ([#19679](https://github.com/can1357/oh-my-pi/pull/19679) by [@Petyok](https://github.com/Petyok))
- Fixed `omp --resume <id>` under `--mode rpc`, `--mode rpc-ui` and `--mode acp` failing at start when the session's directory no longer exists; the session now opens where it is stored, with the launch directory as its working directory, without asking whether to move it ([#19651](https://github.com/can1357/oh-my-pi/pull/19651) by [@sjawhar](https://github.com/sjawhar))
- Fixed the browser relay extension dying silently in a browser whose loaded permission set predates the `downloads` permission: it now keeps working without download pairing, and the relay reports a download tracking gap instead of a generic not-found ([#19659](https://github.com/can1357/oh-my-pi/pull/19659) by [@pavel-kalmykov](https://github.com/pavel-kalmykov))
- Sharing a session whose subagents report progress faster than the uplink drains no longer ends with "collab send backlog exceeded its limit" while a guest joins
- Fixed `/loop` iterations and `/goal` continuations firing ~800ms after a turn yields to wait on background subagents or jobs; they now wait until the run finishes ([#19781](https://github.com/can1357/oh-my-pi/issues/19781))
- Fixed Codex and OpenAI API web search ignoring the `web` role's thinking level (`openai-codex/gpt-6-luna:xhigh`); the level now reaches the request as `reasoning.effort` ([#19793](https://github.com/can1357/oh-my-pi/issues/19793))
- Fixed plan review measuring "Approve and keep context" against the pre-plan model instead of the tier chosen in the "continue with" slider, so switching to a larger-context tier now enables it ([#19660](https://github.com/can1357/oh-my-pi/issues/19660))

## [19.0.0] - 2026-11-18

### Breaking Changes

- Changed SDK cache warming controls: createAgentSession.cacheWarming now accepts the mode cap "off", "streaming", or "idle"; the lower of this value and providers.cacheWarming applies. Use "off" instead of false.
- Replaced artifact://N links with readable, listable, and completable local://N.log files at the session's local:// root. artifact:// links in existing sessions are not migrated.
- Replaced session.handoff(focus) with session.compact(focus, { mode: "handoff" }); use abortCompaction() to cancel it.
- Consolidated shared background processes under one per-user daemon rather than project-specific brokers. Daemons and services from older versions are not adopted; omp ps now reports global, project, and session units together, removes --global, changes --json output to {daemon, reports}, and no longer adds ?project= to dsm:// handles.
- Renamed SDK deferSkillDescriptionCompression to deferHintCompression and startSkillDescriptionCompression() to startHintCompression(); these settings and methods now also cover MCP namespace hints.

### Added

- Added built-in MCP transforms, including the Codex Desktop node_repl replacement. Built-ins can be disabled with mcp.builtinTransforms; /mcp list identifies replaced servers and /mcp enable node_repl can explicitly connect one.
- Added optional MCP eval namespaces through mcp.evalNamespaces, exposing servers as JavaScript and Python namespaces with documentation at xd://eval/<server>. Results preserve text and structured data, and binary resources are saved as local:// files.
- Added model-generated names for /tan agents and their tray cards, with a readable random fallback when naming fails or times out.
- Added configurable cache-warming strategies (auto, keepalive, and compact), including long-tool-call keepalive and pre-expiry prompt compaction. Cache-warming events now report the selected method and costs.
- Added optional cross-instance task discovery and messaging with task.crossInstance, exposing same-folder instances through agent://peers.
- Added btw mode: drafts beginning with ? submit as /btw questions and receive distinct UI indication.
- Added Tern live cards for running subagents and background jobs, including progress, tool counts, status, controls, transcripts, and restored access to finished agents.
- Added daemon update survival and optional TCP hosting through OMP_DAEMON_TCP, preserving running services, PTYs, and language servers across daemon upgrades.
- Loaded speech-to-text and text-to-speech models once per machine, unloading them after 15 minutes of inactivity.
- Added ovnfs worktree support to /wt, the project resume picker, and omp worktree list/clear, while preserving session resume from the source repository after checkout removal.
- Added Claude subscription plans to omp usage and /usage output.
- Added progress reporting for background skill-description and MCP namespace hint generation.
- Added excludeFromContext to pi.sendMessage payloads so extensions can display and save per-turn messages without sending them to the model.
- Added a 30-second retry window for CLI and print-mode commands while the authentication broker restarts or is briefly unavailable.
- Added a notify option to the bash tool for reporting matching output from background commands and named services, waking idle sessions or ending blocked waits.

### Changed

- Improved cache warming for Anthropic-compatible providers with no-output prewarming where supported and billing based on actual replay costs; task subagents now keep prompt caches warm during long tool calls when streaming warming is enabled.
- Generated skill descriptions and MCP namespace hints once per machine, sharing results and progress across omp windows.
- Preserved thinking levels when switching models, adjusting only when the selected model cannot support the current level; model defaults apply only when no level is set.
- Extended repeated reply and subagent waits to use the session's prompt-cache lifetime, and made subagent waits follow the live parent's next message when appropriate.
- Made /handoff run as background compaction while preserving the current response and newly arriving messages.
- Redesigned ask prompts as a single scrolling form above the composer, preserving partial answers and allowing users to skip pending questions by sending a message.
- Enabled composer predictions by default, showing the active model's suggested next message after completed turns; disable them in Settings → Interaction.
- Disabled tool-call intent tracing by default in print, RPC, ACP, and SDK sessions; enable it with tools.intentTracing or PI_INTENT_TRACING.
- Updated ovnfs checkout guidance and git guard messages to explain how to land, pull, or discard changes.
- Improved subagent completion probes and side requests so they focus on deliverables and do not include still-streaming reasoning as plain history.
- Standardized wait behavior to a 5-second initial idle wait followed by four-minute back-to-back waits.
- Always provide subagents with the shared LSP tool; task.enableLsp now controls only LSP formatting and diagnostics for edits.
- Improved bash services, PTYs, and embedded shells with session environment inheritance, session-file URL support, clearer readiness validation, and more transparent minimized output.
- Named managed Chromium clearly when running in a window and improved browser, screenshot, upload, frame, selector, network, and CDP behavior across tabs and browser backends.
- Improved hashline editing with verbatim replacement bodies, safer range and path validation, clearer parse and syntax diagnostics, support for larger files and SSH files, and more predictable raw reads and line selectors.
- Improved MCP reliability with ten-minute tool-call deadlines, longer deadlines when progress is reported, clearer timeout and connection errors, and one retry after expired HTTP sessions.
- Expanded the embedded shell with portable built-ins and internal-URL support for common workflows, including file inspection, archiving, process control, environment loading, file watching, locking, speech, opening files, and patch application.
- Improved LSP and debugging diagnostics, language coverage, workspace detection, references, rename, code actions, and server lifecycle reporting.
- Improved eval tooling with Python 3.9+ validation, UTF-8 execution, package installation refreshes, full tool results, protocol-file access, threaded Python helpers, and clearer kernel-loss and timeout messages.
- Improved commit drafts and summaries to handle hooks, amend operations, worktrees, filters, line endings, large untracked trees, review files, and JavaScript/Python API parity more accurately.
- Improved URL, archive, GitHub, Terraform Registry, package documentation, web search, and remote-file handling, including filtering, pagination, binary conversion, archive member access, and clearer provider errors.
- Improved usage and account policy reporting so subscription limits and scoped exhaustion identify the affected plan or meter accurately.
- Improved worktree, process, wait, agent messaging, session restore, memory retention, Spotlight, Windows shell, and macOS performance behavior.

### Fixed

- Fixed MCP resource links and binary resources so they remain accessible as readable files or inline content rather than being dropped or shown only as placeholders.
- Fixed commit drafts after pre-commit hooks and partial prior commits so the index, diff, selected blocks, amended parent, review files, and generated summaries remain accurate.
- Fixed automatic Hindsight and Mnemopi retention during runs with async work, subagents, or peer messages, preventing duplicate or overlapping retention.
- Fixed blocked agents and waits by reporting waiters and dependency chains, delivering messages to queued agents, and correctly handling killed, evicted, resumed, or empty-output jobs.
- Fixed session resume and process-result handling across unified-daemon upgrades.
- Fixed thinking-level display and model-switcher behavior for subagents, auto-thinking sessions, and manually adjusted levels.
- Fixed worktree cloning, ovnfs/Git transitions, service readiness checks, shell environment inheritance, Windows junction removal, process substitution, checksums, and background command cancellation.
- Fixed browser automation reliability across screenshots, clicks, fills, tabs, frames, dialogs, uploads, CDP endpoints, stale connections, concurrent evaluations, browser startup, viewport emulation, clipboard, and platform-specific input.
- Fixed hashline, AST editing, generated-file detection, numbered content, remote-file editing, syntax diagnostics, path handling, and line-ending behavior.
- Fixed eval kernels, Python and JavaScript helpers, package imports, nested tool calls, internal URLs, and moved working directories.
- Fixed LSP, language-server startup, diagnostics, references, rename, code actions, project loading, file types, and debugger adapter selection.
- Fixed command-output summarization so relevant context, metadata, Git output, test timing, AWS output, lint diagnostics, and binary detection are preserved instead of being misclassified.
- Fixed read, grep, glob, URL, archive, SQLite, video, RSS, GitHub, package-documentation, SSH, and web-search handling across selectors, filters, pagination, archives, binary content, and provider failures.
- Fixed todo operations, ask compatibility and timeout behavior, image generation validation, GitHub PR pushes, plan proposals, and session accounting for side-channel model calls.
- Fixed MCP OAuth reauthentication errors to expose registration endpoints, status details, and remedies, and fixed auth-broker shutdown so refreshed tokens are saved safely.
- Fixed Spotlight retry and account handling, including waitlisted accounts, rate limits, outages, and request identification.
- Fixed cross-platform shell and desktop behavior, including macOS startup and redraw performance, Windows file operations and application lookup, speech output, and desktop opening.

Older entries are archived in [packages/coding-agent/CHANGELOG.md@2bafb3dd0812](https://github.com/can1357/oh-my-pi/blob/2bafb3dd08126eab86142d59244e8244d550e797/packages/coding-agent/CHANGELOG.md).
## [18.22.2] - 2026-11-18

### Added

- Computer `el.setValue(75)` now writes the number as `"75"` instead of refusing a non-string; `NaN`, `Infinity`, booleans and objects are still refused, as are a whole number past 2^53 and a number that prints with an exponent, which are passed as text in digits instead ([#19405](https://github.com/can1357/oh-my-pi/pull/19405) by [@will-bogusz](https://github.com/will-bogusz))
- Added a report of native windows to browser results on macOS for visible managed browsers, spawned Chromium browsers and a loopback relay: a `<select>` menu, colour or date picker, or a print, save, sign-in, passkey or permission sheet or bubble a call raised over its tab is named with its `computer.window()` id while the browser's tab list shows that tab in front of its window, by the next call when it shows just after the call returned, and on failed calls too; connected CDP endpoints, remote relays and page-backed popup windows are excluded ([#18925](https://github.com/can1357/oh-my-pi/pull/18925) by [@will-bogusz](https://github.com/will-bogusz))
- Added Kiro as a built-in provider: run `/login kiro`, pick Identity Center, Builder ID, or an API key, and choose a discovered `kiro/<model-id>` model. Each `/login kiro` adds an account ([#18955](https://github.com/can1357/oh-my-pi/pull/18955) by [@Xytronix](https://github.com/Xytronix), based on [#14215](https://github.com/can1357/oh-my-pi/pull/14215) by [@ajdiyassin](https://github.com/ajdiyassin))
- Added Google and GitHub to `/login kiro`: approve a one-time code at `app.kiro.dev`, then sign in with that account ([#18955](https://github.com/can1357/oh-my-pi/pull/18955) by [@Xytronix](https://github.com/Xytronix), based on [#14215](https://github.com/can1357/oh-my-pi/pull/14215) by [@ajdiyassin](https://github.com/ajdiyassin))
- `/usage` and `omp usage` now show Kiro credits: the monthly plan credits with their reset date, active bonus credits with their expiry, and overage credits and charges when overage is enabled ([#18955](https://github.com/can1357/oh-my-pi/pull/18955) by [@Xytronix](https://github.com/Xytronix), based on [#14215](https://github.com/can1357/oh-my-pi/pull/14215) by [@ajdiyassin](https://github.com/ajdiyassin))

### Changed

- Model registries in one process (SDK embedders, tests) now share discovered-model builds, so refreshing another registry skips rebuilding models an earlier one already built

### Fixed

- Fixed the UI freezing briefly when a prompt is submitted: prompt history is now written to disk in the background (within 100 ms, and on exit) instead of on the Enter keystroke
- Fixed the UI freezing while discovered models from large provider catalogs are merged: the merge now runs in slices that yield to the event loop
- Fixed closing omp's headless browser taking about 7 s when Chromium never finishes a graceful shutdown (seen with Chrome for Testing 150 on macOS 27): a browser on an omp-created profile is now killed at once
- Failed computer runs retain text and screenshots already produced in JavaScript and Python Eval, so agents can inspect partial actions without losing the error; direct computer calls also show the failure's name and message alongside partial output ([#19100](https://github.com/can1357/oh-my-pi/pull/19100) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed Exa and Firecrawl web searches silently falling back to their keyless public endpoints when a configured credential failed to resolve (for example a failing `!command`); they now report the credential error
- Fixed eval cells being able to call `yield` (directly or through `xd://yield`) without finishing the delegated task; eval now rejects `yield` and points to the direct tool ([#19470](https://github.com/can1357/oh-my-pi/pull/19470) by [@alphastorm](https://github.com/alphastorm))
- Fixed service `ready.log` and wait patterns not matching `^` and `$` at line boundaries after earlier output ([#19471](https://github.com/can1357/oh-my-pi/pull/19471) by [@alphastorm](https://github.com/alphastorm))
- Fixed the shell's `stat`, `diff` and `find` builtins ignoring `TZ` when printing file times; `find -ls` now prints times in the shell's time zone instead of UTC, and `find -newermt` reads dates like `Nov 15, 2023` in the shell's time zone ([#19482](https://github.com/can1357/oh-my-pi/pull/19482) by [@alphastorm](https://github.com/alphastorm))
- With TTSR rules active, large `write` and `edit` calls no longer slow down as their arguments stream ([#19494](https://github.com/can1357/oh-my-pi/pull/19494) by [@H4vC](https://github.com/H4vC))
- Fixed `/commit` and eval `commit` creating a single-parent commit during a merge; committing now refuses while a merge, cherry-pick, revert, rebase or `git am` is in progress or the index has unresolved conflicts ([#19474](https://github.com/can1357/oh-my-pi/pull/19474) by [@alphastorm](https://github.com/alphastorm))
- Fixed the `apply_patch` tool description calling it a shell command and forbidding absolute paths ([#19325](https://github.com/can1357/oh-my-pi/issues/19325), [#19468](https://github.com/can1357/oh-my-pi/pull/19468) by [@alphastorm](https://github.com/alphastorm))
- Fixed the shell's `rg` builtin ignoring `--glob` patterns that contain a slash ([#19476](https://github.com/can1357/oh-my-pi/pull/19476) by [@alphastorm](https://github.com/alphastorm))
- Fixed eval `commit` `only(...)` failing when one of its paths or globs matched no changed file; unmatched ones are now reported ([#19472](https://github.com/can1357/oh-my-pi/pull/19472) by [@alphastorm](https://github.com/alphastorm))
- Fixed a Tern browser block answering every later browser call with "Tab is busy: another call on this tab is still running" after a call whose page evaluation never returned, such as one cut off by a redirect; such a call now ends at its time limit or when cancelled, and the tab takes the next call
- Fixed the browser tool reporting a JavaScript `confirm` or `prompt` as still open, and failing page calls on it, after the user clicked it away or another CDP client answered it ([#19481](https://github.com/can1357/oh-my-pi/pull/19481) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed `computer` `setValue` on a `<select>` in Chrome or an Electron app on macOS failing with an empty list of options; it now chooses the option the value names ([#19224](https://github.com/can1357/oh-my-pi/pull/19224) by [@will-bogusz](https://github.com/will-bogusz))
- A relay tab is no longer closed when another extension's frame, such as a password manager's autofill menu that undoes the relay clearing it, keeps Chrome refusing omp: the call fails saying what holds the tab, the tab stays open as the user left it, and the next call reattaches to it ([#19178](https://github.com/can1357/oh-my-pi/pull/19178) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed the computer tool telling the model that only an X11 takeover can end with nothing sent because the user kept typing; a macOS takeover now waits for the user's pause too and reports `UserIntervened` the same way ([#19296](https://github.com/can1357/oh-my-pi/pull/19296) by [@will-bogusz](https://github.com/will-bogusz))
- When the browser relay hides another extension's frame in a tab omp drives (a password manager's inline menu or save card), the call that ran into it, or a later one on that tab, now names the frame's page, the extension's id and the page's own title, and says the frame is hidden for the user too ([#19001](https://github.com/can1357/oh-my-pi/pull/19001) by [@will-bogusz](https://github.com/will-bogusz))
- Anthropic web search now passes `site:`-scoped queries to Claude with the domain and path still in the text, and tells Claude to always search, so those lookups and queries it thought it could answer from memory no longer fail with "returned no sources" ([#18125](https://github.com/can1357/oh-my-pi/pull/18125) by [@will-bogusz](https://github.com/will-bogusz))
- Anthropic web search on models with a refusal fallback (Opus 5 and 5.5, Sonnet 5.5, Fable 5) has Anthropic retry a query the safety classifier declines on another Claude model, and reports a refusal or a failed search (`too_many_requests`, …) by name instead of "returned no sources" ([#18125](https://github.com/can1357/oh-my-pi/pull/18125) by [@will-bogusz](https://github.com/will-bogusz))
- Subagents without an output schema (including eval `agent()` calls without `schema`) no longer get a `yield` tool; their final message is the result.
- A `yield` without `data` no longer uses the subagent's last message as the result; it only finalizes incremental sections that were already submitted.
- A `computer` key press that opens a macOS popup button's or menu button's menu in the background now fails listing the items and naming the press or click that chooses one, instead of leaving the menu open with your keyboard ([#19179](https://github.com/can1357/oh-my-pi/pull/19179) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed Claude not seeing the reasoning of earlier Codex, Kimi, Grok and other non-Claude turns after a model switch, including turns kept through a compaction; it now gets that reasoning as text. When Claude refuses a turn with `Refusal (reasoning_extraction)` because of that carried reasoning, the turn is retried once without it, and the session stops sending it to Claude ([#7241](https://github.com/can1357/oh-my-pi/issues/7241)) ([#17610](https://github.com/can1357/oh-my-pi/pull/17610) by [@will-bogusz](https://github.com/will-bogusz))
- After an Anthropic refusal, later turns no longer resend the refusal text with the tool calls it stopped: those calls now replay as "not executed" only, so one `reasoning_extraction` refusal stops making every following turn of the session likely to be refused too ([#19419](https://github.com/can1357/oh-my-pi/pull/19419) by [@flosrn](https://github.com/flosrn))
- Fixed selective commits skipping updated submodule pointers; existing initialized gitlinks can now be reviewed and explicitly selected without committing changes inside the submodule ([#19556](https://github.com/can1357/oh-my-pi/pull/19556) by [@kim-dali](https://github.com/kim-dali))
- Fixed git reads such as `/commit`'s status scan hanging when a background git process kept the output pipe open ([#19478](https://github.com/can1357/oh-my-pi/pull/19478) by [@alphastorm](https://github.com/alphastorm))
- Fixed the browser falling back to Chromium on the first launch of a new WebKit engine build on macOS: the WebKit host now gets 60 seconds instead of 10 to answer its greeting while macOS scans the engine's binaries and libraries ([#19423](https://github.com/can1357/oh-my-pi/pull/19423) by [@shgew](https://github.com/shgew))
- Fixed `--continue` opening a new empty session when the terminal's last session was started in another directory and closed before its first message; it now resumes the current directory's newest session ([#19495](https://github.com/can1357/oh-my-pi/issues/19495)).
- Fixed a rejecting `pre-commit` hook's stdout (e.g. the `pre-commit` framework's per-hook report) missing from the error raised by the eval `commit` namespace and `omp commit` ([#19449](https://github.com/can1357/oh-my-pi/issues/19449))
- `/commit` now shows the subject a commit-msg hook wrote onto the commit, instead of the subject from before the hook ran ([#19448](https://github.com/can1357/oh-my-pi/pull/19448) by [@eggpeat](https://github.com/eggpeat))
- `^model` references followed by sentence punctuation now register their model agent instead of remaining literal ([#19445](https://github.com/can1357/oh-my-pi/pull/19445) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- Selective commits in sparse checkouts no longer report paths outside the cone as unstaged deletions to commit hooks ([#19453](https://github.com/can1357/oh-my-pi/pull/19453) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- Custom providers pointing at the Zhipu Coding Plan endpoint now retry at the Beijing-time quota reset instead of waiting eight hours too long ([#19446](https://github.com/can1357/oh-my-pi/pull/19446) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- `/copy` now copies what a mid-turn `out://` reply showed, instead of the reply tool's own "Shown to the user." result, and lists the reply's code blocks in the turn's blocks ([#19551](https://github.com/can1357/oh-my-pi/pull/19551) by [@bannert1337](https://github.com/bannert1337))
- Fixed tools enabled during goal mode becoming unavailable after leaving it ([#19514](https://github.com/can1357/oh-my-pi/pull/19514) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- Fixed the status-line usage segment showing another account's quota for multi-credential API-key providers such as `opencode-go`; it now follows the credential row the session router actually serves from ([#19456](https://github.com/can1357/oh-my-pi/issues/19456)) ([#19492](https://github.com/can1357/oh-my-pi/pull/19492) by [@thekitaev](https://github.com/thekitaev)).
- Fixed Objective-C message results and arm64 retain-register data flow in Ghidra analysis of Mach-O binaries, including previously analyzed cache-extracted frameworks ([#19558](https://github.com/can1357/oh-my-pi/pull/19558) by [@shgew](https://github.com/shgew)).
- With a modal dialog open, browser `fill`, `type` and `press` aimed at a field behind it now fail naming what covers it, as `click` does, instead of typing into the dialog's button and reporting success (on Chromium tabs and Tern tabs without native DOM reads); `press` also refuses a disabled element (on Chromium tabs and Tern tabs without native DOM reads), and Chromium `drag` refuses a covered start or end ([#19524](https://github.com/can1357/oh-my-pi/pull/19524) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed RPC `login` refusing providers with an at-your-own-risk warning (`antigravity-cli`, `google-antigravity`): the warning now reaches the host as an `extension_ui_request` `input`, and login continues on "yes" and cancels on anything else ([#19523](https://github.com/can1357/oh-my-pi/issues/19523))
- On Linux, file watching for language servers no longer puts an inotify watch on every directory under `node_modules` and `.git/objects`, which could use up the system's inotify watch limit and keep other programs such as systemd from adding watches ([#19459](https://github.com/can1357/oh-my-pi/issues/19459))
- `/restart` now re-execs through the launcher omp was started by, so an open session moves onto an upgraded binary instead of re-running a retained old install ([#19529](https://github.com/can1357/oh-my-pi/pull/19529) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- RPC hosts now always receive a terminal `agent_end` after an over-quota 429: usage-limit bookkeeping is bounded so a stalled usage report can no longer hold the event ([#19411](https://github.com/can1357/oh-my-pi/issues/19411), [#19417](https://github.com/can1357/oh-my-pi/pull/19417) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- Rex and other OSC 7501 terminals no longer play a success sound mid-run when a stale agent end arrives after another run has opened ([#17307](https://github.com/can1357/oh-my-pi/issues/17307), [#19418](https://github.com/can1357/oh-my-pi/pull/19418) by [@yuzu-octopus](https://github.com/yuzu-octopus))

## [18.22.1] - 2026-11-17

### Breaking Changes

- The JavaScript eval `commit` helper now validates its arguments strictly: unknown option names and non-object options throw a `TypeError` that lists the supported options. Update scripts that pass extra options. Committing an unchanged draft repository now reports that it is unchanged instead of suggesting `take()`.

### Added

- Added the `providers.webKeyless` setting, enabled by default, to control whether web search and URL reading may use keyless services. Disable it to restrict these operations to configured providers; individual `omp q --model web/<engine>` requests can still explicitly run a keyless engine.
- Added configurable live voice endpoints and API keys through `live.endpoint` and `live.apiKey`. Live voice can now connect to any OpenAI Realtime WebRTC-compatible server without Codex or ChatGPT sign-in, including offline use, and `live.voice` accepts arbitrary voice names.
- Computer `el.setValue()` now accepts finite safe integer and decimal numbers and writes them as text, while continuing to reject unsupported values such as booleans, objects, `NaN`, and `Infinity`.
- On macOS, browser results now report relevant native windows—such as pickers, print or save sheets, sign-in prompts, passkey dialogs, and permission bubbles—with their `computer.window()` identifiers.
- Browser `select()` now accepts label-, value-, and zero-based index-based choices, including mixed choices for multi-select controls, across Chromium, Tern, and cmux tabs.

### Changed

- Keyless Parallel searches no longer send session or model identifiers; only the search query is sent.
- The `computer` tool's macOS takeover messages now describe the actual keyboard handoff state and explain the behavior of background window moves and hover-only controls.
- Chromium `tab.observe()` and `tab.ariaSnapshot()` now wait briefly for page updates triggered by preceding actions, producing more reliable post-action results.
- When another agent controls the desktop, `InputBusy` now identifies that agent and its omp process.
- Subagents now use their own browser context by default instead of opening tabs in the user's Chrome, Tern, or cmux session; relay or Tern access can still be requested explicitly.
- Browser task guidance is now delivered automatically after the first browser call, with safety guidance available before the first call and restored after compaction or rewind.
- Named-menu reads now include nested commands with their complete command paths.
- The eval `commit` helper now runs configured Git hooks in addition to hooks in `.git/hooks/`, matching `git commit` behavior. Configured hooks may cause commits to take longer or be rejected.
- Service readiness patterns now match line boundaries correctly, and shell file-time commands honor the configured `TZ` timezone.
- Large `write` and `edit` calls remain responsive while their arguments stream.
- Selective commits now handle initialized submodule pointers and sparse checkouts more accurately, and report unmatched paths explicitly.
- Git commit operations now provide clearer status and hook feedback, including unchanged repositories, hook output, hook-modified commit subjects, and repositories with an in-progress operation or unresolved conflicts.
- `/continue` now resumes the newest session for the current directory when the most recent session was created elsewhere before receiving its first message.
- `/copy` now copies the content displayed by mid-turn `out://` replies and preserves their code blocks.
- Tools enabled in goal mode remain available after leaving that mode.
- Status-line usage now reflects the credential actually selected for multi-credential providers.
- Custom providers using the Zhipu Coding Plan endpoint now retry at the correct Beijing-time quota reset.
- `^model` references followed by sentence punctuation now resolve as model-agent references.
- `/restart` now restarts through the original launcher so upgraded installations are used by the resumed session.
- RPC hosts reliably receive completion events after quota errors, and OSC 7501 terminals no longer play stale success notifications during a newer run.

### Fixed

- Fixed configured Exa and Firecrawl credentials silently falling back to keyless endpoints when credential resolution failed; credential errors are now reported.
- Fixed eval cells bypassing delegated-task completion with `yield`; use the direct tool instead.
- Fixed `/commit` and eval commits creating incorrect single-parent commits during merge and other Git operations; commits are now refused while an operation is in progress or conflicts remain.
- Fixed the `apply_patch` tool documentation incorrectly describing it as a shell command and disallowing absolute paths.
- Fixed the shell `rg` builtin ignoring slash-containing `--glob` patterns.
- Fixed `eval commit only(...)` failing when a selected path or glob matched no changed files.
- Fixed browser calls becoming permanently busy after interrupted page evaluation, and fixed stale JavaScript `confirm` or `prompt` dialogs causing subsequent calls to fail.
- Fixed macOS Chrome and Electron `computer.setValue()` failing to select an option from an empty option list.
- Fixed browser relay tabs being closed when another extension—such as a password manager—holds the tab; the tab now remains available for reattachment.
- Fixed macOS computer takeovers failing to report user intervention when the user continued typing.
- Improved browser relay errors for hidden extension frames by identifying the frame, extension, and page involved.
- Fixed Anthropic web search for `site:` queries and safety-refused searches, including clearer refusal and provider-error reporting and appropriate retry behavior.
- Subagents without an output schema no longer receive an unnecessary `yield` tool, and `yield` without data no longer incorrectly uses the last message as its result.
- Fixed macOS popup and menu interactions that could leave menus open or press the wrong control.
- Fixed Claude losing reasoning from earlier non-Claude model turns after model switches or compaction, and prevented refusal text from contaminating later requests.
- Fixed selective commits skipping updated submodule pointers and incorrectly reporting sparse-checkout paths as deletions.
- Fixed Git status scans hanging when background Git processes kept output pipes open.
- Fixed first-launch WebKit startup on macOS falling back to Chromium while the engine was still initializing.
- Fixed rejecting pre-commit hook output being omitted from commit errors.
- Fixed Ghidra analysis of Objective-C message results and arm64 retain-register data in Mach-O binaries, including cached frameworks.
- Fixed browser interactions behind modal dialogs incorrectly reporting success; covered fields and disabled elements are now rejected, and covered drag endpoints are detected.
- Fixed RPC login for providers that require an at-your-own-risk confirmation; the confirmation is now presented to the host and login proceeds only after approval.
- On Linux, language-server file watching no longer consumes excessive inotify watches in `node_modules` and `.git/objects`.

Older entries are archived in [packages/coding-agent/CHANGELOG.md@0343ba7ee817](https://github.com/can1357/oh-my-pi/blob/0343ba7ee817276c054e554ddf062702e64af4fe/packages/coding-agent/CHANGELOG.md).
## [18.22.0] - 2026-11-16

### Breaking Changes

- Moved binary analysis from the standalone `ida` and `ghidra` tools into the backend-neutral `dsm` namespace (`xd://eval/dsm`).
- Replaced the `ida.enabled`, `ida.maxOpen`, and `ida.idleCloseSec` settings with `disassembler.backend`, `disassembler.maxOpen`, and `disassembler.idleCloseSec`; shared disassembler database APIs are now available under `@oh-my-pi/pi-coding-agent/disasm`.

### Added

- Added Tern plan review editing and comments: double-click plans to edit them, select text to add Google Docs-style comments, and send comments to Refine.
- Added Ghidra support with automatic setup of Ghidra, JDK, and PyGhidra when analysis is explicitly requested; Auto mode uses an installed IDA Pro when available and otherwise falls back to Ghidra.
- Added support for sharing live analysis databases with child agents through `db.handle()` and `dsm.open(handle)`.
- Added a `Force Remove` option to `worktree.onExit` that removes session-created worktrees without prompting, including worktrees with uncommitted changes; new commits remain on the worktree branch.

### Changed

- Updated Tern plan review with a single Approve control, comment-aware Refine option, model selection, and a Save action that writes the plan while keeping review open and plan mode active.
- Plain executable reads now display Mach-O, ELF, and PE metadata without opening an analysis database or downloading a backend; request an overview, function details, or `dsm.open()` to begin analysis.
- Improved the model switcher (`Alt+P` / `/switch`) with provider filtering and per-switch thinking-level selection. In Tern, it now opens above the composer with integrated search, provider and Task/Main filters, and a thinking-level slider.

### Fixed

- Deleting or moving large directory trees inside a project no longer stalls language-server file watching ([#19490](https://github.com/can1357/oh-my-pi/pull/19490) by [@H4vC](https://github.com/H4vC)).
- Reduced CPU and memory usage for long-running subagents as their sessions grow ([#19486](https://github.com/can1357/oh-my-pi/pull/19486) by [@H4vC](https://github.com/H4vC)).
- Fixed `commit.draft()` incorrectly classifying files deleted or renamed through bash or eval as “Not yours”; they now appear under Review.

### Removed

- Removed the legacy standalone disassembler tools and their associated prompt instructions.
- Removed the Copy and Edit-in-editor buttons from the Tern plan review sheet; use selection copying and double-click editing instead.

## [18.21.0] - 2026-11-16

### Breaking Changes

- Updated the `AgentSession` run lifecycle API: `agent_end` is emitted once when a run can no longer resume, and `agent_pause` reports runs that stop while awaiting work. Replaced `hasPendingAsyncWork()`, `settleAsyncWork()`, and `suppressAutoResumeUntilPrompt()` with `isRunActive`, `wakeSources`, and `waitForRunEnd()`. Calling `abort()` now also ends runs paused on background work; RPC, JSON print, collaboration, and extension streams retain their existing per-loop `agent_end` behavior.

### Added

- Added configurable automatic subagent prewalk through `task.agentPrewalkAuto`, allowing per-agent `on`/`off` settings or model patterns while preserving unconditional subagent prewalk.
- Unknown custom and discovered models now automatically detect reasoning support and remember supported reasoning effort levels for future sessions.
- Added inline image and web-page replies: supported terminals can display local, data, and HTTP(S) images and embedded pages, while other terminals receive linked fallbacks. Added `tui.renderEmbeds` to disable this rendering.
- Added interactive embedded pages in Tern replies, including click-to-visit and Escape-to-return navigation; common host, path, and `file:` URL forms are accepted.
- Bash redirects can now write to all writable internal URLs, including job cancellation endpoints and handler-backed `agent://`, `cfg://`, `ssh://`, and `xd://` URLs.
- Added image pasting to `ask` form notes and `ui.formDialog` options via `acceptImages`; pasted images are returned with `[Image #N]` markers and described for text-only models. Unsupported prompts now clearly reject image pastes.

### Changed

- Changed the default local text-to-speech model to Phonon 31M for faster synthesis, smaller downloads, and additional voices. Existing Kokoro voice settings migrate automatically; speaking rates now range from 0.8× to 1.3×.
- Tern `/btw` responses now appear as folded, interactive notes at the point where they were requested, with follow-up, copy, branch, inject, and stop actions; `/btw` without a prompt still opens the history view.
- Overlapping Bash calls now share shell state, including variables, functions, aliases, options, and traps, and background jobs started by those calls continue running independently.
- Extensions enabled or reconfigured through `extensions` or `disabledExtensions` now load into the active session without requiring a restart.
- Rich-text pastes made during approval steering or in dialogs now preserve Markdown formatting and images when inserted into the chat editor.
- Moving a task or resuming a session in another project now switches its agents, extensions, custom tools, and MCP servers to match the destination project without a restart.

### Fixed

- Fixed status indicators incorrectly showing the agent as idle while subagents or background work could still resume the run.
- Fixed subagents and security scans completing while child agents were still running or queued peer messages remained.
- Fixed conflict-region resolution when a selected side is empty or shares edge lines with surrounding code.
- MCP stdio server failures before a response now report the process exit code or terminating signal instead of only reporting closed stdout.
- Fixed prewalk handoffs so model and reasoning-effort changes are preserved, and automatic handoffs return to the planning model when automatic prewalk is changed or disabled.

## [18.20.3] - 2026-11-16

### Breaking Changes

- Renamed the browser `tab.clickAt()` option from `clickCount` to `count`, matching `tab.click()`.
- Browser viewport screenshot coordinates now use the displayed image coordinates when the screenshot is scaled for the model; pass `css: true` (or `{ x, y, css: true }` for drag points) to provide viewport CSS pixels explicitly.
- Added opt-in `mnemopi.recallRelevance` (`off`, `auto`, or `on`; default `off`) to filter automatic memory recall for task relevance using the `judge` role.
- Added path-scoped entries for `bash.patterns` and `bashInterceptor.patterns`, resolved per working directory. Project and `--config` overlays now prepend these rules to global rules instead of replacing them.
- Added `bash.allowedEnvVars` and per-rule `env` lists to permit explicitly named environment-variable prefixes on matching `allow` rules.
- Subagents now preserve `@upstream` provider pinning on inherited models.
- Added `--no-judge`, `--no-spotlight`, and `--offline` options to restrict auxiliary services to the active model's provider or disable cross-provider services.
- Added per-rule TTSR `repeatMode` frontmatter (`once`, `after-gap`, or `always`) to override the global repeat policy.
- Compound bash approval prompts now show each command segment separately, distinguishing allowed segments from those requiring approval.
- Removed the `seance` agent, `/seance` command, and the task tool's `sourceSession` parameter.

### Added

- Added `mnemopi.embeddingQueryPrefix` and `mnemopi.embeddingInputType` configuration for asymmetric and instruction-tuned embedding models, including providers that require an `input_type`.

### Changed

- Browser screenshots are delivered to the model in CSS pixels up to the supported unscaled size, making viewport screenshot coordinates directly usable with browser actions; scaling guidance remains for scaled full-page and element captures.
- Browser `waitForUrl`, `waitForResponse`, and `requests({ filter })` now support `*` glob patterns in URL strings, while other strings retain substring matching.
- The WebKit browser engine now automatically installs and updates to the newest stable ABKit release, with versioned installations that allow updates without waiting for existing browser hosts to exit.
- Improved browser responsiveness and recovery: unresponsive WebKit pages fail fast with actionable errors, navigation can recover busy pages, and browser operations provide clearer diagnostics for timeouts, closed tabs, unsupported event listeners, invalid routes, cookie data, and viewport changes.
- Pressing Delete at the end of the Ctrl+R search field removes the selected prompt from history.
- `/copy` now works while viewing a subagent and copies from that subagent's transcript.
- `find` now returns unranked literal keyword matches when all judge requests fail.
- `take()` and `drop()` now reject nonexistent hunk units with a clear error.
- `edit` rejection messages now suggest the file's current tag, and edits made before conflict resolution carry over to the resolved file.
- `/marketplace` and marketplace install/uninstall commands now report picker and catalog-load errors without exiting the session.
- ACP sessions honor `mcp.startupTimeoutMs` for MCP servers declared by the client, and ACP form elicitations no longer repeat field labels unnecessarily.
- Task progress from every `task.steps` subagent step is now preserved, rather than only the final step's report.
- Pasting HTML into the composer now preserves spaces from whitespace-only inline elements and indentation inside `<pre>` blocks.
- Queued follow-ups edited with Alt+Up are restored as queued messages instead of being sent into the active turn.

### Fixed

- Fixed `ida` `exec` output on IDA 9.5+ by suppressing helper deprecation warnings and preserving the updated function metadata API.
- Expired Perplexity logins and cookies no longer return an error page as a search answer; the provider is reported as expired and the search chain continues.
- Fixed browser WebMCP discovery and invocation on Chrome and Chromium 157 and later.
- Private hosts written with a trailing dot are now correctly handled by Ask and `always-ask-cached` before file tools access them.
- Fixed the TUI freezing when switching sessions from an open tool-approval prompt.
- Fixed `/commit` and eval `commit` dropping UTF-8 BOMs or mishandling quoted and Unicode filenames during change tracking and selective commits.
- Fixed misleading Wayland clipboard warnings when pasting an image or when the clipboard is empty.
- Fixed JavaScript evaluation after an in-place Linux upgrade by keeping session workers tied to the session's build.
- Deleting a session that cannot be removed no longer deletes its prompt history and statistics.
- Fixed `read` and `write` handling of line selectors on `xd://` device URLs.
- Fixed `eval wait()` rejecting or mishandling numeric delays; browser waits now direct users to the appropriate wait helpers.
- Fixed browser `open` with an existing Arch Chromium profile, Tern navigation, closed external Tern blocks, and docked Tern viewport emulation.
- Fixed Tern and WebKit browser calls that incorrectly exposed unsupported page event-listener APIs; errors now identify the supported alternatives.
- Fixed browser timeout and busy-page errors to include the current URL, affected tab, and actionable recovery guidance.
- Fixed Mnemopi embedding failures being silently downgraded to keyword search; provider errors now produce a warning, including in print mode on stderr.

## [18.20.2] - 2026-11-14

### Added

- Added the `antigravity-cli` provider for Google Antigravity over ACP, with managed binary installation, `/login antigravity-cli` Google sign-in, host tool execution, and retained conversations across tool steps and history changes.

## [18.20.1] - 2026-11-14

### Added

- Added `/commit` to create commits containing only changes made by the agent or a selected subagent, while preserving other agents’ and the user’s work. The workflow is also available through the eval `commit` namespace, supports targeting repositories outside the session directory, handles binary and non-UTF-8 files, symlinks, file mode changes, and initial commits, and can optionally skip commit hooks with `no_verify`; use `commit.enabled` to disable it.
- Added `auth.unpausedProviders` (the **Unpaused Providers** setting) to re-enable paused providers such as Google Antigravity at your own risk while preserving their stored login state.
- Added configurable long-turn todo reminders through `todo.midRunNudges`, including options to disable reminders, limit them to two, or continue with increasing intervals.
- Pasting styled content into the composer now preserves Markdown formatting and places embedded images at their original positions, while code copied from editors remains plain text.
- Added the `session_clear` hook and extension event, emitted when `/clear` resets the current session context without changing its session ID.
- Added path-scoped Bash allow rules, project and configuration overlay precedence, and environment-variable controls through `bash.allowedEnvVars` and per-rule `env` settings.
- Subagents now preserve `@upstream` provider pinning when inheriting models.
- Added deletion of individual prompts from Ctrl+R history with the Delete key.
- Added `--no-judge`, `--no-spotlight`, and `--offline` options to restrict or disable auxiliary services outside the active model’s provider.
- Added per-rule TTSR `repeatMode` settings (`once`, `after-gap`, or `always`) to control reminder repetition.
- Bash approval prompts now show compound command segments individually and identify which segments are allowed or require approval.
- Todo `done`, `drop`, and `rm` operations now accept multiple tasks in a single request, including newline-, semicolon-, comma-, or space-separated input without splitting exact task-name matches.
- Todo status lines now display task counts when multiple targets are involved.

### Changed

- `/fork` and fork-from-transcript now abort an active response and fork immediately.
- Reduced default `grep` output by showing only matching lines and limiting matches per file; configure `grep.contextBefore` and `grep.contextAfter` to include surrounding context.
- Changed the default `spotlight.thinking` level from `low` to `med` for deeper result analysis and improved ranking, at a higher request cost.
- When Spotlight is enabled, commonly reread source and issue or pull-request content is shown more completely before outlining, including support for additional source file types.

### Fixed

- `/loop` now pauses after a provider error such as a rate limit instead of resubmitting the same prompt and attaching its `@file` mentions again ([#19272](https://github.com/can1357/oh-my-pi/issues/19272)).
- Resuming a session whose directory was deleted now continues in the current directory with a warning instead of failing.
- Model mentions and `/switch` completions now recover discovered models after provider discovery fails at startup, retrying discovery when needed.
- Background job results that arrive after an ACP prompt ends are now carried into the next prompt instead of starting an invisible turn.
- OpenAI server compaction failures now proceed to the next available compaction method instead of retrying server compaction on another model.
- Language servers now recognize edits made shortly after a file is created, including on macOS.
- Bash commands displayed in the Pseudo shell view now remain accurate while streaming through heredocs, substitutions, loops, continuations, arithmetic expressions, and background execution.
- Resuming a session or reviving a subagent after a retry fallback with a thinking suffix (e.g. `:xhigh`) now restores the primary model's own thinking level instead of keeping the fallback's ([#19273](https://github.com/can1357/oh-my-pi/issues/19273)).

## [18.20.0] - 2026-11-12

- With the Spotlight experiment on, a `read` with `:raw` returns the selected bytes instead of an outlined, compacted, collapsed or cut rendering ([#18713](https://github.com/can1357/oh-my-pi/pull/18713) by [@eggpeat](https://github.com/eggpeat))
- With the Spotlight experiment on, a `;`/`,` path `read` is shaped as one call: each part as that read alone would be (an outlined source file beside a `:raw` part kept verbatim), no part collapsed as already shown against another, and one trace whose notice opens the original ([#18713](https://github.com/can1357/oh-my-pi/pull/18713) by [@eggpeat](https://github.com/eggpeat))
- ACP `/session delete` no longer leaves an empty, untitled session in `session/list`; the replacement session is written only once it has content ([#19068](https://github.com/can1357/oh-my-pi/issues/19068))

### Breaking Changes

- `secrets.yml` regex rules are now Rust `regex` patterns run natively, in linear time: lookarounds and backreferences are no longer supported, and a `(?P<secret>…)` group marks the part to redact (text around it is context that stays); `\d`, `\w` and `\s` are Unicode-aware. A regex rule that does not compile stops startup with an error naming the file and entry instead of being skipped. Migrate `(?<=password=)\S+` to `password=(?P<secret>\S+)`; see [docs/secrets.md](https://github.com/can1357/oh-my-pi/blob/main/docs/secrets.md) ([#18965](https://github.com/can1357/oh-my-pi/pull/18965) by [@H4vC](https://github.com/H4vC))
- Secret placeholders are now four camelCased words after the friendly name, e.g. `GitHubToken_correctHorseStapleBattery`, with no `$$` delimiters, and the transcript shows the real value wherever the model wrote one. Placeholders in the old `$$NAME_HASH:CASE$$` form, in sessions saved before this change, stay literal text, including in tool calls the model copies them into; start a new session to get working placeholders ([#19014](https://github.com/can1357/oh-my-pi/pull/19014) by [@H4vC](https://github.com/H4vC))
- What the model writes from placeholders (replies, thinking, tool calls, summaries) is stored as written and replayed byte-identical, keeping thinking signatures and prompt caches valid; model output that still holds a value (written while redaction was off, or before the secret was configured) is redacted on replay. Values a regex rule finds later no longer rewrite earlier history. A `friendlyName` is shown to the model as written and is dropped only when it spells out its own secret ([#19014](https://github.com/can1357/oh-my-pi/pull/19014) by [@H4vC](https://github.com/H4vC))
- Nix builds with `withAppleFm = false` no longer compile the Apple Foundation Models bridge with the host's Xcode ([#18911](https://github.com/can1357/oh-my-pi/pull/18911))
- Apple Silicon Nix builds include Apple Foundation Models support instead of silently building without it ([#16584](https://github.com/can1357/oh-my-pi/pull/16584) by [@honsunrise](https://github.com/honsunrise))
- `ask` over RPC hosts without a form dialog now shows each prompt with the form's surrounding paragraphs, lists, preformatted blocks and tables instead of only the question ([#18927](https://github.com/can1357/oh-my-pi/issues/18927))

### Added

- Added the Gemini Decision 1 judge (`google/gemini-decision-1`) for the `judge` role, and `models.yml` accepts the `google-decisions` API ([#19060](https://github.com/can1357/oh-my-pi/pull/19060) by [@kevcube](https://github.com/kevcube))
- `ssh://` host listing, `ssh://` autocomplete and `/ssh list` now include the `Host` aliases from `~/.ssh/config` and `/etc/ssh/ssh_config` (following `Include`); `ssh.json` entries win on a name clash
- Added `find.verifyModel`, a model selector whose judge answers only `find`'s passage verification while filename and sketch ranking stay on the `judge` role ([#19006](https://github.com/can1357/oh-my-pi/pull/19006) by [@alphastorm](https://github.com/alphastorm))
- Added `omp bench --account` to benchmark a specific stored OAuth account, and report rejected priority requests instead of silently benchmarking standard speed.
- Text a browser or computer call types into a page or app, such as a password, no longer appears in plain text in an eval cell's status lines or the session file ([#18981](https://github.com/can1357/oh-my-pi/pull/18981) by [@will-bogusz](https://github.com/will-bogusz))
- Browser page-script observations in Tern and WebKit now mask password values, including values used as accessible names or descriptions ([#18983](https://github.com/can1357/oh-my-pi/pull/18983) by [@will-bogusz](https://github.com/will-bogusz))
- Chromium main-world `waitForFunction` calls no longer expose Puppeteer's internal ARIA query bindings to page scripts ([#18883](https://github.com/can1357/oh-my-pi/pull/18883) by [@will-bogusz](https://github.com/will-bogusz))
- On macOS a `computer` run that ends while secure input is on now starts with a note naming the app holding it and saying the user's Escape and typing go unseen until it ends, instead of nothing while `capabilities()` still reported `globalEscape: true` ([#18982](https://github.com/can1357/oh-my-pi/pull/18982) by [@will-bogusz](https://github.com/will-bogusz))
- Windows computer runs now explain when a locked or disconnected session, or a secure desktop, prevents capture and input from confirming your app's state ([#18947](https://github.com/can1357/oh-my-pi/pull/18947) by [@will-bogusz](https://github.com/will-bogusz))
- Computer helpers now reject unknown option and filter keys instead of silently ignoring them, including keys unused by the selected `wait` or element `press` overload, and name valid keys and likely spelling corrections ([#18753](https://github.com/can1357/oh-my-pi/pull/18753) by [@will-bogusz](https://github.com/will-bogusz))
- Selector waits on Chromium-backed browser tabs and their frames now accept `state: "attached" | "detached" | "visible" | "hidden"` alongside Puppeteer's `visible`/`hidden` forms, including live snapshot refs and waits that span a navigation, and reject unknown options, invalid values or conflicting visibility flags instead of silently ignoring them. Frame wait timeouts remain catchable later in the same run; Tern and cmux tabs are unchanged ([#18924](https://github.com/can1357/oh-my-pi/pull/18924) by [@will-bogusz](https://github.com/will-bogusz))
- Chromium main-world `waitForFunction` calls rearm across navigation after an earlier wait instead of rejecting with "Waiting failed" ([#18884](https://github.com/can1357/oh-my-pi/pull/18884) by [@will-bogusz](https://github.com/will-bogusz))
- In Chromium browser tabs, `tab.hover` and element-handle `hover()` on a hidden match now wait for it to appear and, if it never does, fail with the reason (and a selector's match count), as clicks do, instead of failing at once with Puppeteer's "Node is either not clickable or not an Element" ([#18750](https://github.com/can1357/oh-my-pi/pull/18750) by [@will-bogusz](https://github.com/will-bogusz))
- Treating the result of browser `tab.console()` or `tab.errors()` as an array now fails with a message saying to read its `.entries`, instead of `slice is not a function`, and the browser docs state the `{ entries, nextSeq, dropped }` shape ([#18738](https://github.com/can1357/oh-my-pi/pull/18738) by [@will-bogusz](https://github.com/will-bogusz))
- A printed browser `tab.observe()` result, including a full observation returned through `tab.run()` (not arbitrary objects with an `elements` array), or one left as a JavaScript Eval cell's last value, shows every element, one line each, instead of the first 100 followed by `... N more items`; an observation changed after it returned, including in-place prototype edits, prints as plain inspect output, every element included ([#18772](https://github.com/can1357/oh-my-pi/pull/18772) by [@will-bogusz](https://github.com/will-bogusz))

### Changed

- Secret redaction no longer rescans the whole conversation on every request: text already redacted in an earlier request is reused until a new secret changes the outcome, and `secrets.yml` regex rules skip text missing their leading literal, cutting redaction on a large session from 17–55 ms to about 1 ms per request and the first request after loading by 2–4×
- Trimmed the default system prompt: the tool-choice rules now only point to `read`, `edit` and `find`; the reasoning-format, AST and subagent-limit guidance is gone (`ast_edit`/`ast_grep` state their preference in their own summaries); the workflow, delivery and critical rules are shorter and no longer repeat each other; Spotlight's note on how tool results are shaped is a short list under Tool I/O instead of a paragraph at the end; and xd:// devices are listed by bare name
- `edit.modelVariants` now picks the longest matching model pattern instead of the first, so a specific key like `openai/gpt-5` wins over `gpt` whatever the config order ([#17835](https://github.com/can1357/oh-my-pi/pull/17835) by [@DeprecatedLuke](https://github.com/DeprecatedLuke))
- Browser tabs open in omp's own headless WebKit engine instead of managed Chromium when the engine, ABKit, is installed (`~/.o2/lib/abkit/ABHost`, `ABHost.exe` on Windows, the location Tern uses too; or the `browser.webkitPath` setting / `PI_BROWSER_WEBKIT_PATH`): pages see a visible, focused window with no automation flag, and a default tab runs no omp script in the page (console, errors and the request log come from the engine; `route`, geolocation/locale/offline emulation, `vitals` and `reactEnable` add page code only when called; response bodies are unavailable there). Chromium still opens `headed` tabs where the engine ships no viewer and takes over, saying why, when the engine cannot start; `app: "chromium"` picks Chromium for one open and `app: "webkit"` requires WebKit (with `headed: true` its tab opens in a window), and the `browser.webkit` setting or `PI_BROWSER_WEBKIT=0` turns it off. On macOS the engine has WebGL, WebGPU, silent video and audio playback, Web Audio, WebRTC, WebAuthn, gamepads and Web Share, and its TLS handshake, HTTP/2 settings and request headers are the ones Safari sends
- omp downloads its WebKit engine, ABKit, from build.stencil.so into `~/.o2/lib/abkit` (checked against the build's SHA-256) for `app: "webkit"` when it is missing, and before Chrome for Testing when an open finds no browser installed; a failed download leaves that open on Chromium and says why
- The `task` tool description now lists only the delivery rules (results auto-deliver, `wait`, unverified `completed`); the `read proc://`, `write proc://<id>/kill`, job-expiry and `write agent://` reference arrives with the session's first spawn result
- The `ask.timeout` setting, README and RPC schema docs now describe the `ask` tool as an HTML form that submits its current values on timeout, not a question picker that auto-selects an option
- The `bash` tool description lists the embedded shell's in-process builtins again, straight from the shell, so it follows every `PI_DISABLE_*` switch and the platform
- `read`'s selectors for SQLite, archives, JSON queries, executables, video and SVG, and the sub-path grammar of `proc://`, `ssh://` and `issue://`/`pr://`, no longer ship with every request: the model reads them on demand at `xd://read/sources` and `xd://read/urls`, and they stay inline when `read` is off
- `/browser visible` and `/browser headless` now show and hide the windows of omp's WebKit tabs at once instead of waiting for the next open: where the engine ships its viewer (macOS), each tab gets a window of its own that the user can also click, scroll and type in, and `headed: true` or `browser.headless` off keeps a tab on WebKit with a window instead of sending it to Chromium. Chromium tabs still change mode with the next open
- In a Tern whose engine reads the DOM natively, browser `observe`, selectors, clicks, typing, element reads and waits no longer run script in the page: the engine finds elements (across frames and closed shadow roots) and every action is trusted input at the point it resolved; `type` then types at the caret its click places, and `text/` selectors ignore case
- A browser screenshot's text is one line (the size the model sees, the full-size file when one was kept, and the coordinate factor for `tab.clickAt`) instead of four lines with byte sizes and formats, and `browser.open` reports the tab, the page it landed on when that is not the requested URL (using navigation's normalized URL comparison), and the title on one line ([#18776](https://github.com/can1357/oh-my-pi/pull/18776) by [@will-bogusz](https://github.com/will-bogusz))
- RPC `select` requests carry `initialIndex`, `selectionMarker`, `checkedIndices` and `markableCount`, so hosts can show which `ask` checkbox options are already checked instead of letting users toggle them blind ([#18929](https://github.com/can1357/oh-my-pi/pull/18929) by [@andrebrait](https://github.com/andrebrait))
- Every language server now hands file watching to omp (it was only TypeScript 7); set `watchFiles: false` on a server to keep its own watcher
- A failed JavaScript Eval cell prints the error's message and the cell's own frames, with one line counting the hidden frames from omp's runtime, its dependencies and the engine, instead of the full host stack; project-local dependency frames stay visible, cached stacks whose headers no longer match the error stay intact, floating rejections retain their current message and missing-await hint even with a cached stack, and `print(e.stack)` in a `catch` still shows every frame ([#18775](https://github.com/can1357/oh-my-pi/pull/18775) by [@will-bogusz](https://github.com/will-bogusz))
- Snapcompact compaction resolves the frame shape once in its preflight and passes it to `compact()`, which re-derived it with the `auto` shape setting; the preflight scans the transcript once instead of twice, runs as the `compaction.snapcompact` loop phase, and yields to the event loop before rendering ([#15689](https://github.com/can1357/oh-my-pi/issues/15689), [#18867](https://github.com/can1357/oh-my-pi/pull/18867) by [@wolfiesch](https://github.com/wolfiesch))
- Full session file rewrites (pruning, image drops, rescue stamping) run as the `session.rewrite` loop phase, so their stalls are attributed in `ui.loop-blocked` logs ([#15027](https://github.com/can1357/oh-my-pi/issues/15027), [#18867](https://github.com/can1357/oh-my-pi/pull/18867) by [@wolfiesch](https://github.com/wolfiesch))

### Fixed

- With the Spotlight experiment on, a `read` with `:raw` returns the selected bytes instead of an outlined, compacted, collapsed or cut rendering ([#18713](https://github.com/can1357/oh-my-pi/pull/18713) by [@eggpeat](https://github.com/eggpeat))
- With the Spotlight experiment on, a `;`/`,` path `read` is shaped as one call: each part as that read alone would be (an outlined source file beside a `:raw` part kept verbatim), no part collapsed as already shown against another, and one trace whose notice opens the original ([#18713](https://github.com/can1357/oh-my-pi/pull/18713) by [@eggpeat](https://github.com/eggpeat))
- Fixed false unknown-model fallback warnings on cold or stale caches for authenticated `openai-codex`, `google-antigravity`, and `google-gemini-cli` providers, stopped disabled cold-cache providers from deferring fallback warnings, and stopped lazy catalog loads from overwriting completed or failed discovery states ([#19017](https://github.com/can1357/oh-my-pi/pull/19017) by [@PGupta-Git](https://github.com/PGupta-Git))
- ACP clients such as Orca now show an `ask` HTML form's "Other" text box inside its radio/checkbox question instead of as a second, duplicate question ([#19028](https://github.com/can1357/oh-my-pi/issues/19028))
- Fixed background jobs (`&`), subshells and command substitutions in the `bash` tool seeing changes the parent shell made after they started; they now keep the variables, positional parameters (`$1`, `$@`), functions, aliases and shell options they started with, as in bash ([#19072](https://github.com/can1357/oh-my-pi/pull/19072) by [@H4vC](https://github.com/H4vC); reported in [#18990](https://github.com/can1357/oh-my-pi/pull/18990) by [@alphastorm](https://github.com/alphastorm))
- MCP tools returning lists or strings no longer repeat their payload in the model's context when the server also sends SDK-wrapped structured content ([#18894](https://github.com/can1357/oh-my-pi/issues/18894), [#18920](https://github.com/can1357/oh-my-pi/pull/18920) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- In Chromium browser tabs, `page.evaluate`, `evaluateHandle`, `$eval`, `$$eval` and `waitForFunction` inside `tab.run` now see the page's own globals and custom elements, as `tab.evaluate` does, instead of `null` or `undefined`; waits support concise methods, poll at page-side intervals, reject invalid polling options, preserve abort reasons and stop polling on cancellation, disposing late results ([#18751](https://github.com/can1357/oh-my-pi/pull/18751) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed `omp bench --account`, `omp dry-balance --bench`, and security scans pinned to one OAuth account sending the raw access token to providers whose API key is a structured credential (GitHub Copilot, Gemini CLI, Antigravity, Snowflake); they now send the same key normal requests do ([#19030](https://github.com/can1357/oh-my-pi/pull/19030) by [@Xytronix](https://github.com/Xytronix))
- A hashline `PUT` whose body repeats the line just outside its range and otherwise leaves the range unchanged now adds that copy, instead of silently doing nothing while reporting an auto-repaired boundary echo ([#18234](https://github.com/can1357/oh-my-pi/pull/18234) by [@eggpeat](https://github.com/eggpeat))
- `omp --help` lists the tool names `--tools` accepts, grouped into enabled-by-default and optional; browser and computer use are documented as `eval` features ([#19064](https://github.com/can1357/oh-my-pi/pull/19064) by [@nibblebot](https://github.com/nibblebot))
- Added Liquid AI judges (`liquid/d1.1`, `liquid/d1-ultra`) for the `judge` role; images are resized to fit Liquid's per-request patch budget ([#18076](https://github.com/can1357/oh-my-pi/issues/18076), [#18100](https://github.com/can1357/oh-my-pi/pull/18100) by [@SuperUserA](https://github.com/SuperUserA))
- Added Nace Drex judges (`nace/drex-max-v1.1`, `nace/drex-max-finance`, `nace/drex-v2.0`) for the `judge` role, including Drex Max image judgments ([#18950](https://github.com/can1357/oh-my-pi/pull/18950) by [@alphastorm](https://github.com/alphastorm))
- Added the `find.hitThreshold` setting (above 0, up to 1; unset keeps 0.2): the probability a verified passage needs before `find` and `omp find` report its file or list its range, so a judge other than TypeSafe Jev can run at the cutoff that fits its calibration ([#18963](https://github.com/can1357/oh-my-pi/pull/18963) by [@alphastorm](https://github.com/alphastorm))
- GitHub Actions watches now show per-step progress, states, and durations, with Ctrl+O expansion and native Tern Surface Protocol views ([#18945](https://github.com/can1357/oh-my-pi/pull/18945) by [@anatoli-tsinovoy](https://github.com/anatoli-tsinovoy)).
- Computer instructions now describe macOS `StaleRef` refusals for relabelled controls, including the new ref and the weaker role-and-label recovery candidate from a partial window read ([#18892](https://github.com/can1357/oh-my-pi/pull/18892) by [@will-bogusz](https://github.com/will-bogusz))
- Computer-use guidance tells the agent to reread the window after `UserIntervened` on X11 as well as macOS, without undoing or replaying over the user's input ([#18784](https://github.com/can1357/oh-my-pi/pull/18784) by [@will-bogusz](https://github.com/will-bogusz))
- Computer raise refusals say that on X11 a covered window's screenshot needs a compositing manager, instead of promising one plain X11 cannot supply ([#18783](https://github.com/can1357/oh-my-pi/pull/18783) by [@will-bogusz](https://github.com/will-bogusz))
- The `computer` tool's takeover `type` on Windows no longer loses the end of the text in apps that read keys slowly, such as Chrome, while reporting success, and says in its output when the text was sent but the app was not seen reading it ([#19037](https://github.com/can1357/oh-my-pi/pull/19037) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed `wait` returning "Nothing to wait for" after a directly messaged agent sent an `agent://all` broadcast before replying, instead of blocking for its direct reply ([#18976](https://github.com/can1357/oh-my-pi/pull/18976) by [@alphastorm](https://github.com/alphastorm))
- Fixed the TUI marking pending or in-progress todos completed when a subagent with a matching or similar description finishes; matching todos still highlight while the subagent runs and are marked completed only through `todo` or `/todo` ([#18975](https://github.com/can1357/oh-my-pi/pull/18975) by [@alphastorm](https://github.com/alphastorm))
- Fixed worker-thread subagents logging `Failed to bind extension … <inline-0>` on every spawn and subagents reporting themselves to Warp as separate sessions; an SDK inline extension that worker threads cannot load now logs one warning naming it ([#18980](https://github.com/can1357/oh-my-pi/pull/18980) by [@alphastorm](https://github.com/alphastorm))
- Fixed the shell's `ls` builtin so non-numeric `-T`/`--tabsize` values (such as `ls -laT dir`, which previously listed the working directory) and overflowing `-w`/`--width` values with trailing non-digits now fail with exit 2 ([#18985](https://github.com/can1357/oh-my-pi/pull/18985) by [@alphastorm](https://github.com/alphastorm))
- Fixed `read` JSON queries (`archive.tar:member.json?q=.x`) on text archive members failing with `not found inside archive` while preserving literal `?` member names and member or query-output line selectors ([#18970](https://github.com/can1357/oh-my-pi/pull/18970) by [@alphastorm](https://github.com/alphastorm))
- Fixed `write` LSP diagnostics warning that a `#!` script is not executable (such as Ruff `EXE001`) on calls that mark the file executable (`chmod +x`) ([#18978](https://github.com/can1357/oh-my-pi/pull/18978) by [@alphastorm](https://github.com/alphastorm))
- Fixed `read xd://<tool>` and `write xd://<tool>` for unambiguous wire aliases of enabled tools (such as `xd://apply_patch` when `edit` uses `apply_patch` mode) so they return tool docs, run with the tool's approval tier, and no longer fail with `No such tool` ([#18977](https://github.com/can1357/oh-my-pi/pull/18977) by [@alphastorm](https://github.com/alphastorm))
- Fixed `yield` rejecting a JSON-string `data` payload with `expected object, received string` when the decoded value fails the output schema; it now reports the decoded field violations ([#18971](https://github.com/can1357/oh-my-pi/pull/18971) by [@alphastorm](https://github.com/alphastorm))
- Fixed `github` `run_watch` marking failed-job logs unavailable when they contain ANSI or other terminal escape sequences, returning plain-text logs on both current and older GitHub CLI (`gh`) releases ([#18968](https://github.com/can1357/oh-my-pi/pull/18968) by [@alphastorm](https://github.com/alphastorm))
- Fixed `edit` results after `lsp.formatOnWrite` (or an editor's format-on-save) reformatted the file showing the lines as sent under the formatted file's `[path#TAG]`; the result now shows the written lines and no longer blames the editor ([#18998](https://github.com/can1357/oh-my-pi/issues/18998))
- Fixed prewalk handing off to the cheaper model on exec-tier `xd://` device calls (test runners, remote commands, extension devices) and on `proc://` service stdin or mode writes, before any file was changed ([#19002](https://github.com/can1357/oh-my-pi/issues/19002))
- TypeScript 7 (`typescript-native`) no longer runs its own file watcher: omp watches the files it registers and reports changes, including ones made outside omp, so on Linux it sees edits from other tools instead of keeping stale diagnostics, and on network drives such as ovnfs checkouts its watcher no longer loops, keeping the drive's file server busy and stalling every checkout on it. Other servers opt in with the `watchFiles` server setting ([#18964](https://github.com/can1357/oh-my-pi/pull/18964) by [@H4vC](https://github.com/H4vC))
- Folders moved into a watched project now report their files to language servers, and folders moved out or renamed report their deletion, so servers no longer keep stale or missing files after `mv` or a package install
- Language servers that watch files through omp no longer get changes under `node_modules` packages or `.git` object stores unless they asked for those directories, matching VS Code's default watcher excludes
- On Linux, a project too large for inotify's watch limit is watched one directory at a time instead of losing all file watching, and on network drives a lagging server clock no longer hides changes found after a watcher overflow
- Fixed the `grep` tool so directly named files containing NUL bytes are searched as text, directory and glob searches name skipped binary files that match instead of reporting `No matches found`, and returned match and context lines strip NUL, ANSI escape, and control characters ([#18988](https://github.com/can1357/oh-my-pi/pull/18988) by [@alphastorm](https://github.com/alphastorm))
- Added the `encourageEdits` setting (default on), which makes the system prompt require the `edit` tool and forbid sed/perl/python file edits; turn it off to drop that guidance.
- A browser call from Eval that sets no timeout of its own, such as `tab.evaluate(…)` or `tab.run(fn)`, now runs as long as the Eval cell's `timeout` instead of failing at 30 seconds, and a call that runs out of time says what happened to the tab and how to give it longer ([#18737](https://github.com/can1357/oh-my-pi/pull/18737) by [@will-bogusz](https://github.com/will-bogusz))
- Cancelling a browser call now releases an unresponsive worker after its cancellation grace instead of waiting for the full call budget, and recovery after a timeout has its own bounded startup budget ([#18737](https://github.com/can1357/oh-my-pi/pull/18737) by [@will-bogusz](https://github.com/will-bogusz))
- Cmux browser helpers now use the active browser call's remaining time instead of cutting long evaluations off at the socket's 30-second default or giving late helpers a fresh full timeout; cancelling discards queued helpers and interrupts active socket requests so later calls can proceed ([#18737](https://github.com/can1357/oh-my-pi/pull/18737) by [@will-bogusz](https://github.com/will-bogusz))
- MCP tools called through `write` to `xd://` devices now honor their device names in `model.toolCallLoopGuard.exemptTools`, in both the main agent and advisor ([#18860](https://github.com/can1357/oh-my-pi/issues/18860))
- `computer.close()` no longer disables desktop control for the rest of the session: the next `computer` call opens a fresh desktop session instead of failing with `Computer session is closed`
- An extension provider with an `oauth.modifyModels` hook no longer loads the whole model catalog at registration while that provider has no login ([#18821](https://github.com/can1357/oh-my-pi/pull/18821) by [@iliaal](https://github.com/iliaal))
- Saving each session entry no longer blocks the UI for several milliseconds on Windows, where on-access scanning delayed the two re-opens of the session file that every write performed ([#18819](https://github.com/can1357/oh-my-pi/pull/18819))
- A `retry.fallbackChains` model key written with a dotted revision (`anthropic/claude-sonnet-5.5`) now applies to the model it names ([#18951](https://github.com/can1357/oh-my-pi/pull/18951) by [@wolfiesch](https://github.com/wolfiesch))
- Sharpshooter consolidation no longer gets stuck retrying every minute once the memory files grow large: the output budget now fits three full files, a cut-off reply is reported as truncated instead of `must call replace_memory_files exactly once`, and failed runs back off (one interval, doubling up to 6 hours) ([#18938](https://github.com/can1357/oh-my-pi/issues/18938))
- The advisor now backs off between failed turns (doubling per failure, with jitter) and waits for a provider `Retry-After` hint, instead of retrying every second in step with other sessions ([#18957](https://github.com/can1357/oh-my-pi/pull/18957) by [@joshuaswarren](https://github.com/joshuaswarren))
- In ACP mode, an `ask` form the client fails to show (e.g. a JSON-RPC `-32602` for an unsupported field) now returns the client's error to the agent instead of reporting `Ask tool was cancelled by the user` and aborting the turn ([#18887](https://github.com/can1357/oh-my-pi/issues/18887))
- `omp update` runs mise, Homebrew, bun, and npm on the terminal's own output, so their progress bars redraw in place instead of printing every frame as a new line ([#18874](https://github.com/can1357/oh-my-pi/pull/18874) by [@a-glapinski](https://github.com/a-glapinski))
- Fixed Anthropic prompt caching freezing for the rest of a turn when a `context` extension rewrites messages the same way on every request (for example a stable tag prefix on each message): every rewritten message was marked per-call, so the rolling breakpoint could not land on anything the tool loop appended and each step re-billed the whole tail as uncached input. A rewritten message is now per-call only once its bytes differ from the previous request; streamed assistant messages are no longer marked per-call just because `structuredClone` dropped their streaming symbols ([#12392](https://github.com/can1357/oh-my-pi/issues/12392), [#18869](https://github.com/can1357/oh-my-pi/pull/18869) by [@tsankotsanev](https://github.com/tsankotsanev))

### Removed

- Removed `task.file` and the task tool's `taskFile` field; subagent instructions are always inline
- Todo tasks can no longer be blocked: the `blocked` status and `blocker` note are gone from the `todo` tool, `/todo edit` (`[!]` is now an unknown marker), the HUD, ACP plans, goal continuation (which no longer pauses on a blocked-only list) and the RPC `TodoStatus`/`TodoItem` wire types and SDKs (Go, Python, Rust). A saved todo list that still holds a blocked task reads back with it pending on resume

## [18.19.0] - 2026-11-12

### Breaking Changes

- Changed the browser `open` API: `ignore_https_errors` is now `insecure`, `allow_file_access` has been removed, and `file:` pages can access other local files.
- Changed the browser `open` and `targets` `app` option from an object to a string or CDP endpoint/executable path. Use `argv` instead of `app.args` and the top-level `target` instead of `app.target`.
- Removed `task.file` and the task tool's `taskFile` field; subagent instructions must now be provided inline.
- Removed blocked todo tasks and the `blocked` status/blocker metadata. Existing blocked tasks are restored as pending.

### Added

- Added `systemPromptTemplates`, which maps model-selector patterns to Handlebars template files for customizing system prompts. Templates re-render when switching models, with warnings and fallback to the bundled prompt for missing or invalid templates.
- Added ordered multi-step tasks through `task.steps`. Subagents receive steps sequentially, and the final step determines the task result; interrupted tasks resume with their remaining steps.
- Added Liquid AI judge models `liquid/d1.1` and `liquid/d1-ultra`, including image resizing for Liquid's request limits.
- Added per-step progress, state, and duration reporting for GitHub Actions watches, with expandable details and native Tern Surface Protocol views.
- Added `task.autoParallel` (`off`, `suggest`, or `on`) to identify subtasks that can run concurrently and optionally delegate them in a single parallel task call.
- Added portable `awk`, `tar`, `lsof`, `shasum`, `md5`, and `strings` support to the `bash` tool, including Windows support and internal-URI paths.

### Changed

- Browser sessions now prefer the bundled ABKit WebKit engine when available, with automatic installation and SHA-256 verification. WebKit provides headed, user-visible tabs and broader browser compatibility; Chromium remains the fallback and can be selected explicitly with `app: "chromium"`, while `app: "webkit"` requires WebKit. Configure this behavior with `browser.webkit` and `browser.webkitPath` or the corresponding environment variables.
- Browser visibility controls now show or hide WebKit tab windows immediately. Headed WebKit tabs can be interacted with directly, while Chromium tabs retain their existing mode-switching behavior.
- In Tern environments with native DOM access, browser observation and interaction use trusted native input across frames and closed shadow roots, with caret-aware typing and case-insensitive text selectors.
- `edit.modelVariants` now uses the longest matching model pattern, so specific patterns take precedence over generic ones regardless of configuration order.
- The `ask` tool now submits the form's current values when its timeout expires; updated settings and documentation reflect this behavior.
- The `read` tool loads detailed format selectors and URI sub-path syntax on demand, reducing the default request description while retaining inline details when `read` is disabled.
- The default system prompt and tool descriptions have been streamlined, with guidance moved closer to the tools and detailed task/procedure references provided when relevant.
- The `bash` pseudo view renders words built from literals and expansions as f-strings (`f"repos/org/{r}/rulesets"`) instead of `concat(...)` calls.

### Fixed

- Fixed `computer.close()` so subsequent computer-control calls start a fresh desktop session instead of failing.
- Fixed extension providers with `oauth.modifyModels` so they do not load the full model catalog before login.
- Fixed resuming sessions so it no longer scans unrelated later session transcripts.
- Fixed session saving on Windows to avoid UI stalls caused by repeated session-file access.
- Fixed automatic chart selection so generated charts use compatible data and chart types.
- Fixed `bash` previews for `env -i` commands so they display the requested command rather than generated shell setup code.

## [18.18.9] - 2026-11-11

### Added

- Added Sofya as a web search engine (`web/sofya`), using `SOFYA_API_KEY` or a stored `sofya` credential ([#18185](https://github.com/can1357/oh-my-pi/pull/18185) by [@yusufgurdogan](https://github.com/yusufgurdogan))
- Documented autoresearch mode in [docs/autoresearch.md](https://github.com/can1357/oh-my-pi/blob/main/docs/autoresearch.md): activation and its git gates, the three stop conditions, the per-segment iteration cap that defaults to none, the harness `METRIC`/`ASI` contract, and the on-disk store that `OMP_AUTORESEARCH_DB_DIR` relocates ([#18655](https://github.com/can1357/oh-my-pi/pull/18655) by [@sjawhar](https://github.com/sjawhar))
- Extensions can import the form theme, the native span helpers (`styledSpans`, `compactText`, `rowsText` and the rest of the ANSI/span conversions), the `xd://` URL helpers (`parseXdUrl` and friends) and the `cfgExtensionTranscriptPresenters` setting handle from `@oh-my-pi/pi-coding-agent` instead of internal module paths, which stop the extension from loading when a file moves ([#18849](https://github.com/can1357/oh-my-pi/pull/18849) by [@materemias](https://github.com/materemias))
- `/context` shows loaded instruction files and skills in their own categories; System Prompt marks where each one sits without counting it twice, and notes when an extension or SDK callback changed the prompt after it was built ([#17971](https://github.com/can1357/oh-my-pi/pull/17971) by [@c-w-z](https://github.com/c-w-z))
- Added Hacker News search (`web/hackernews`): `web_search` queries scoped to `site:news.ycombinator.com` now search HN stories and comments through the keyless HN Search API before the configured engines

### Changed

- A role edit in another omp instance no longer rewrites the `task` and `eval` tool descriptions of every running session, which was invalidating the Anthropic prompt cache from the tool definitions onward and dropping signed thinking blocks on prefix-bound models; the per-call model advertisement is now frozen into the base prompt surface and changes only when that surface rebuilds ([#18716](https://github.com/can1357/oh-my-pi/issues/18716), [#18732](https://github.com/can1357/oh-my-pi/pull/18732) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- Agent-to-agent messages now always reach the recipient as user turns: one that ends a `wait` arrives right after it instead of inside the `wait` tool result, and none is sent with developer or system authority
- Launch services now persist for non‑interactive sessions
- The shell's built-in `jq` now behaves like jq 1.8.2 instead of jaq: the same output (number formatting, colors, `-S`, `--indent`, `--seq`, `--stream`), error messages and exit statuses, jq's full option set (`--version` reports `jq-1.8.2`), and its grammar and builtins (`?//`, `$__loc__`, modules, `getpath`/`setpath` creating missing paths, `|=` deletions, Oniguruma regexes, dates); it passes jq 1.8.2's own test suite

### Fixed

- Nix builds with `withAppleFm = false` no longer compile the Apple Foundation Models bridge with the host's Xcode ([#18911](https://github.com/can1357/oh-my-pi/pull/18911))
- Apple Silicon Nix builds include Apple Foundation Models support instead of silently building without it ([#16584](https://github.com/can1357/oh-my-pi/pull/16584) by [@honsunrise](https://github.com/honsunrise))
- On Windows, the bash tool runs external commands when omp itself runs in an AppContainer sandbox, instead of failing every one with `Permission denied` (exit 126) ([#18800](https://github.com/can1357/oh-my-pi/pull/18800) by [@devjay4561](https://github.com/devjay4561))
- Explicit Bash prompt rules remain enforced in yolo mode when a command also matches a critical pattern ([#18788](https://github.com/can1357/oh-my-pi/pull/18788) by [@jasonharrison](https://github.com/jasonharrison)).
- Fixed job widgets and captions failing outright when the `widget` model errors: they now try the role's next model (`retry.fallbackChains.widget`, else the built-in `smol` defaults) and fail only once every candidate has ([#18793](https://github.com/can1357/oh-my-pi/issues/18793))
- Failed job-widget, job-caption, cache-warm, composer-prediction, and subagent completion-probe calls now keep the provider's error message in their session usage records ([#18792](https://github.com/can1357/oh-my-pi/issues/18792))
- `/changelog`, `/changelog full`, and `/changelog last N` now list releases newest-first, matching `CHANGELOG.md` and the startup release notes ([#18809](https://github.com/can1357/oh-my-pi/issues/18809))
- Fixed a `read` placed after a `bash` call in the same message returning the file as it was before that command changed, created or deleted it, in primary and advisor turns ([#16274](https://github.com/can1357/oh-my-pi/pull/16274) by [@will-bogusz](https://github.com/will-bogusz))
- RPC/ACP `/session delete` now switches the live session before deleting its file, so later turns save to a new, resumable session ([#18665](https://github.com/can1357/oh-my-pi/issues/18665)).
- Browser `tab.click`, `tab.dblclick`, `tab.check`, `tab.uncheck`, `tab.uploadFile` and `frame.click` on Chromium tabs now look their selector up again when the page replaces the element before the click goes out, including during and after delivery watcher setup, instead of waiting out the action timeout on the replaced element; a click through an element handle or an `aria-ref` whose element was replaced fails at once ([#18676](https://github.com/can1357/oh-my-pi/pull/18676) by [@will-bogusz](https://github.com/will-bogusz))
- A browser `tab.run` whose code uses `document`, `window`, `location` or another page-only global now says the code runs in omp's runtime, not the page, and to use `tab.evaluate`, instead of only "document is not defined" ([#18840](https://github.com/can1357/oh-my-pi/pull/18840) by [@will-bogusz](https://github.com/will-bogusz))
- JavaScript eval cells and `tab.run`/`computer.run` strings ending in assignments, blocks, loops, or declarations now return nothing; trailing expressions and explicit returns still produce values ([#18865](https://github.com/can1357/oh-my-pi/pull/18865) by [@will-bogusz](https://github.com/will-bogusz))
- A page calling `window.print()` no longer hangs the browser omp launches: `print()` returns at once and `tab.pdf()` still makes PDFs ([#18838](https://github.com/can1357/oh-my-pi/pull/18838) by [@will-bogusz](https://github.com/will-bogusz))
- `tab.select()` and element-handle `select()` return the options selected after the page's `input` and `change` handlers ran, instead of the choice the page then reset (Chromium tabs) or an option the page's handler had just replaced (cmux and Tern tabs) ([#18829](https://github.com/can1357/oh-my-pi/pull/18829) by [@will-bogusz](https://github.com/will-bogusz))
- `tab.waitForDownload()` fails, naming the path it looked for, when no file is there on omp's machine, as with a browser reached through `app.cdp_url` on another machine, instead of returning a path that does not exist; such a download is left out of `tab.downloads()` ([#18830](https://github.com/can1357/oh-my-pi/pull/18830) by [@will-bogusz](https://github.com/will-bogusz))
- When Chrome detaches omp from a relay tab omp opened and omp cannot reattach, the error now says omp tried to close that tab and to open a new one, instead of telling the agent to navigate it in Chrome; a failed close may be deferred until the relay reconnects ([#18832](https://github.com/can1357/oh-my-pi/pull/18832) by [@will-bogusz](https://github.com/will-bogusz))
- A relay `app.target` that matches no tab now recommends omitting `app.target` to open omp's own tab ([#18833](https://github.com/can1357/oh-my-pi/pull/18833) by [@will-bogusz](https://github.com/will-bogusz))
- Judgments skip a judge candidate for five minutes after it answers 404 for its model, as they already do after a 401/402/403, instead of re-sending the failing request on every judgment of a `find` call ([#18854](https://github.com/can1357/oh-my-pi/issues/18854))
- Fixed Tern and other OSC 7501 terminals showing a session as `working`, with no needs-you alert, while a dialog waits on you, such as a `ctx.ui.confirm` an extension's `tool_call` handler opens to gate a command: every dialog the TUI shows (extension and hook dialogs, tool approvals, `ask`, `cfg://` changes, the coding-plan reserve confirm, plan review) now reports `blocked` with what it asks until you answer, and a tool approval reports `working` again as soon as you answer it ([#15107](https://github.com/can1357/oh-my-pi/issues/15107), [#18868](https://github.com/can1357/oh-my-pi/pull/18868) by [@wolfiesch](https://github.com/wolfiesch))
- The shell's built-in `jq` no longer slows down quadratically on repeated updates such as `reduce range(n) as $i ([]; . + [$i])`
- `/tan` completion notices now quote the user's request and mark the result as the user's tangent, so the main agent no longer mistakes it for its own work
- `omp zsh` with zsh-autosuggestions' `completion` strategy no longer echoes each typed key onto new lines: `vared` inside a `zpty` command now edits on the pty instead of the shell's terminal
- An instruction file that leaves a code fence open has it closed at its end, so the rest of the system prompt is formatted as usual ([#17971](https://github.com/can1357/oh-my-pi/pull/17971) by [@c-w-z](https://github.com/c-w-z))
- Read-only activity stays visible after snap-compaction or another mid-turn transcript rebuild instead of leaving the UI stuck on “Working…” ([#18876](https://github.com/can1357/oh-my-pi/pull/18876) by [@JustasMasiulis](https://github.com/JustasMasiulis)).
- With the Spotlight experiment on, a session now warns when Spotlight finds no Stencil credential, once each time the credential goes missing, and says how to sign in again; the `spotlight:shape` journal entry records failed Spotlight calls by cause (`failureCauses`) ([#18850](https://github.com/can1357/oh-my-pi/pull/18850) by [@wolfiesch](https://github.com/wolfiesch))

### Removed

- Removed `/mcp smithery-search`, `/mcp smithery-login` and `/mcp smithery-logout`; Smithery shut down its API on October 31, 2026 ([#18822](https://github.com/can1357/oh-my-pi/pull/18822) by [@samettemizer](https://github.com/samettemizer))

## [18.18.8] - 2026-11-11

### Changed

- `curl -fsSL https://omp.sh/install | sh` and `install.ps1` now install the standalone binary by default, even when bun is present, so installs get delta updates; pass `--source`/`-Source` for a bun package install
- Ask forms can attach notes to selected options; those notes accompany the answers separately from submitted form values ([#18779](https://github.com/can1357/oh-my-pi/pull/18779) by [@Shadorain](https://github.com/Shadorain))

### Fixed

- Claude auto-redeem now spends a full saved reset on an account blocked by its weekly limit when the reset also clears the Fable cap; such resets were treated as Fable-only and skipped while Fable usage had room ([#18801](https://github.com/can1357/oh-my-pi/pull/18801))
- Fixed agents showing as idle in the Agent Hub while still running after a failed streaming edit preview (`edit.streamingAbort`) auto-recovered the turn ([#18790](https://github.com/can1357/oh-my-pi/pull/18790) by [@H4vC](https://github.com/H4vC))
- A browser call on a tab that is not open now says to open it with `await browser.open({ name })` (Python: `await browser.open(name=…)`) and the url and app it was opened with, instead of pointing at the removed `action:"open"` ([#18739](https://github.com/can1357/oh-my-pi/pull/18739) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed `computer.window({ app })` and `computer.windows({ app })` matching similarly named apps when the exact app name has an open window, such as Google Chrome alongside Google Chrome for Testing ([#18744](https://github.com/can1357/oh-my-pi/pull/18744) by [@will-bogusz](https://github.com/will-bogusz))
- In Tern, browser `role/` selectors keep input roles and names under Turkish and Azeri locales ([#18658](https://github.com/can1357/oh-my-pi/pull/18658) by [@will-bogusz](https://github.com/will-bogusz))
- Chrome `role/RootWebArea` waits with `visible` return the document instead of failing, and `hidden` waits keep waiting ([#18658](https://github.com/can1357/oh-my-pi/pull/18658) by [@will-bogusz](https://github.com/will-bogusz))
- An `omp -p` or other omp that your session's bash tool or eval cell starts inside Tern or cmux no longer picks Tern or cmux from the pane it inherited, so its browser tabs stop floating over your pane ([#18773](https://github.com/can1357/oh-my-pi/pull/18773) by [@will-bogusz](https://github.com/will-bogusz))
- Browser relay connections sharing a tab no longer lose cross-site frames when another connection disables auto-attachment on its page; automatic children detach locally when their last armed page leaves, while explicitly attached frame subtrees remain usable after opting out ([#18657](https://github.com/can1357/oh-my-pi/pull/18657) by [@will-bogusz](https://github.com/will-bogusz))
- Browser agents now say when a step can't be done through the page, instead of patching the page with scripts and reporting the step as done ([#18761](https://github.com/can1357/oh-my-pi/pull/18761) by [@will-bogusz](https://github.com/will-bogusz))
- An extension's `assistant_message` rewrite now reaches the next Codex Responses request: same-model native replay used to resend the captured original text while the transcript showed the rewritten one ([#18312](https://github.com/can1357/oh-my-pi/issues/18312))
- MCP reconnects and tool-list refreshes now keep extension-deactivated tools inactive while enabling newly discovered tools ([#18678](https://github.com/can1357/oh-my-pi/issues/18678)).
- Exiting after aborting a `bash` command now waits for its TERM-resistant foreground processes to be killed ([#18669](https://github.com/can1357/oh-my-pi/issues/18669)).
- An `edit` touching several files that anchors lines no read displayed now reveals those lines for every file in one rejection, so the identical resend applies instead of being rejected again for the next file ([#18742](https://github.com/can1357/oh-my-pi/pull/18742) by [@MaisonnatM](https://github.com/MaisonnatM))
- `omp auth-gateway stdio` now serves judge, image, speech, embedding, rerank and video models: `/v1/models` lists them, and `/v1/systemone` answers `typesafe/jev-*` or `@judge` instead of 404, or 422 from a chat model ([#18740](https://github.com/can1357/oh-my-pi/pull/18740) by [@andyhite](https://github.com/andyhite))
- `omp auth-gateway stdio` no longer cuts its last responses off at 128 KiB when its input ends before a slow reader has read them ([#18740](https://github.com/can1357/oh-my-pi/pull/18740) by [@andyhite](https://github.com/andyhite))
- `omp --session <id> --restore` restores that session, as `omp --restore --session <id>` does, instead of opening the session picker: a bare `--restore` keeps a session `--session` or `--resume` already named ([#18685](https://github.com/can1357/oh-my-pi/pull/18685) by [@AdamDureyAtWillship](https://github.com/AdamDureyAtWillship))
- The legacy Pi virtual module now builds in an npm install that keeps the bundled Pi packages nested: it is anchored to the installed package, so its imports resolve through that package's own dependency graph ([#15208](https://github.com/can1357/oh-my-pi/issues/15208), [#18733](https://github.com/can1357/oh-my-pi/pull/18733) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- User-level agents, commands, and other `~/.omp/agent` config (including agents saved from the agents hub) now follow `PI_CODING_AGENT_DIR`, matching where `omp agents unpack` writes ([#18684](https://github.com/can1357/oh-my-pi/issues/18684))
- Fixed `grep` and `glob` treating a `;` list that starts with an internal URL and includes a local path, such as `artifact://1;notes.txt`, as one address; each listed target is now searched ([#18714](https://github.com/can1357/oh-my-pi/pull/18714) by [@eggpeat](https://github.com/eggpeat))
- Isolated tasks that edit a file whose name contains spaces now commit that file, including in a nested git repository, instead of leaving it unstaged or committing a different file that shares part of the name ([#18715](https://github.com/can1357/oh-my-pi/pull/18715) by [@eggpeat](https://github.com/eggpeat))
- A disposed or switched session now releases every persistent shell it owns, including the ones a surface keeps under a name of its own (`/loop` conditions), instead of holding one native shell per surface for the life of the process ([#18717](https://github.com/can1357/oh-my-pi/pull/18717) by [@eggpeat](https://github.com/eggpeat))

## [18.18.7] - 2026-11-10

### Added

- `/usage` and `omp usage` show LiteLLM key and user budgets for the built-in `litellm` provider and every models.yml provider with `discovery.type: litellm`, unless listed in `disabledProviders` ([#17873](https://github.com/can1357/oh-my-pi/pull/17873) by [@maykonmichel](https://github.com/maykonmichel))
- Extensions can ask the operator before an interactive quit, or cancel it, with `session_before_shutdown`; a further `/exit` or Ctrl+D skips the pending prompts and closes ([#18424](https://github.com/can1357/oh-my-pi/pull/18424) by [@aw1cks](https://github.com/aw1cks))

### Changed

- Saved-reset auto-redeem is set per window: `codexResets.autoRedeem5h`/`autoRedeemWeekly` and `claudeResets.autoRedeem5h`/`autoRedeemWeekly`/`autoRedeemFable` replace each provider's `autoRedeem`, whose value migrates into the 5h and weekly keys; a Claude Fable launch reset is governed by `autoRedeemFable` alone and spent only for a block that includes the Fable weekly cap, or before expiry when Fable usage is above zero ([#18661](https://github.com/can1357/oh-my-pi/pull/18661) by [@TheAifam5](https://github.com/TheAifam5))
- Sessions without a prompt UI (such as `omp -p`) no longer spend saved resets while auto-redeem is `unset`, even ones about to expire ([#18661](https://github.com/can1357/oh-my-pi/pull/18661))
- Google Antigravity is back in `/login` and `omp login`, marked "(at your own risk)": a new login first explains that Google may suspend accounts that sign in from third-party tools and continues only after you type `yes`; saved Antigravity logins work again ([#18499](https://github.com/can1357/oh-my-pi/issues/18499))
- On Windows, the bash tool's description tells the model it runs in an emulated bash environment, not cmd or PowerShell, so it writes bash instead of `dir`, `%VAR%` and other cmd syntax

### Fixed

- Extension prompts shown from `session_before_*` handlers no longer time out after 30 seconds while the operator is still answering ([#18424](https://github.com/can1357/oh-my-pi/pull/18424) by [@aw1cks](https://github.com/aw1cks))
- A second exit request now skips pending `worktree.onExit` prompts and keeps those worktrees instead of waiting for an answer ([#18424](https://github.com/can1357/oh-my-pi/pull/18424) by [@aw1cks](https://github.com/aw1cks))
- Advice that makes the agent keep working after it finished no longer comes back a second time, often as a blocker, while the agent is fixing it: advisor reviews of the earlier answer are cancelled and the advisor reviews the fix instead ([#18735](https://github.com/can1357/oh-my-pi/pull/18735) by [@H4vC](https://github.com/H4vC))
- On Windows, the bash tool's shell resolves MSYS drive paths (`/c/Users/...`, `/mnt/c/...`) everywhere, so running `/c/.../tool.exe`, `cd /c/...`, `[ -f /c/... ]` and `< /c/...` reach drive C: like they already did for `ls` and other built-in utilities
- On Windows, cmd-style command lines such as `dir | find /c /v ""`, `sort /r`, `timeout /t 5` and `whoami /all` in the bash tool run the Windows programs they were written for, instead of pi's GNU-style `find`/`sort`/`timeout`/`whoami` (which read `/c` as drive C: and could walk the whole drive)
- Changing or unsetting `PATH` in the bash tool's shell now forgets remembered command locations, as bash does, so a command no longer runs from a directory that has left `PATH`
- One slow or flooding collab guest no longer ends sharing for the room: the host drops that guest's backlog and asks it to rejoin, sessions larger than the send budget can be joined, and guest questions nobody received settle as unavailable ([#18629](https://github.com/can1357/oh-my-pi/pull/18629) by [@iliaal](https://github.com/iliaal))

## [18.18.6] - 2026-11-09

### Added

- In Tern, a turn's long-press menu on a phone can edit and resend a prompt, retry the turn, open the rewind page on it, or fork the session from it into a new session
- A rewind from the transcript says how many turns it dropped and offers Undo on its toast in Tern, which puts the turns and your draft back

### Changed

- Browser `role/` selectors in Chrome tabs now match the role and name Chrome's accessibility tree reports, so they reach open shadow roots and skip hidden elements; in Tern every name `observe()` reports selects its element again ([#18632](https://github.com/can1357/oh-my-pi/pull/18632) by [@will-bogusz](https://github.com/will-bogusz))

### Fixed

- A late usage-limit error from a previous provider no longer blocks or cools down the selected provider; when the old provider has spent its retry budget, a replay-safe turn still tries the selected model without the old quota delay ([#17098](https://github.com/can1357/oh-my-pi/issues/17098), [#17571](https://github.com/can1357/oh-my-pi/pull/17571) by [@Bensonluo](https://github.com/Bensonluo))
- Multi-question ask forms in Tern show Submit on the last question tab, not only on the Review tab
- MCP `headers` and stdio `env` values that use `!command` now run again on a 401/403 (the request is retried once), on `/mcp reconnect` and other reconnects, and on `/mcp reload`, so servers whose command mints short-lived tokens keep working past expiry instead of staying 401 until restart ([#18631](https://github.com/can1357/oh-my-pi/issues/18631))
- Pausing an unapproved plan no longer tells the agent that the draft was approved or to continue executing it, and pausing with `/plan` closes an open plan review so it can no longer save and execute the plan ([#18610](https://github.com/can1357/oh-my-pi/issues/18610)).
- Turning off `lsp.enabled` now also stops `write` and `edit` from starting language servers for diagnostics or formatting; previously only the `lsp` tool was disabled ([#18205](https://github.com/can1357/oh-my-pi/issues/18205), [#18490](https://github.com/can1357/oh-my-pi/pull/18490) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- Fixed background tabs omp borrows (relay `app.target`, `app.cdp_url`) ignoring omp's clicks and keys or timing out on hover and drag; the page reads as visible while omp drives it and hidden again once released ([#17831](https://github.com/can1357/oh-my-pi/pull/17831) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed the transcript jumping at the screen's top edge while scrolled back during a streamed reply, and the screen dropping two rows when a reply finished ([#12307](https://github.com/can1357/oh-my-pi/issues/12307), [#16117](https://github.com/can1357/oh-my-pi/pull/16117) by [@galtamam-cmyk](https://github.com/galtamam-cmyk))
- Focusing a subagent or returning to the main session no longer loses or freezes the next assistant reply when a fast tool turn finishes before the previous reply's links finish resolving, and messages and tool runs that arrive during the switch show exactly once, in order ([#18564](https://github.com/can1357/oh-my-pi/pull/18564) by [@eggpeat](https://github.com/eggpeat))
- `omp gc --strip` now keeps every response of the latest replay turn (including earlier tool-call steps joined by their tool results), reference-only images, and the transcript's file permissions ([#18636](https://github.com/can1357/oh-my-pi/pull/18636) by [@eggpeat](https://github.com/eggpeat))
- Session files whose entries were written without ids are re-indexed when loaded, and migrating old sessions no longer gives two entries the same id ([#18636](https://github.com/can1357/oh-my-pi/pull/18636) by [@eggpeat](https://github.com/eggpeat))
- `wait` and `write proc://<id>/kill` now say how a settled job's result reached the caller: delivered by the call itself (it finished while the call ran), handed over by this snapshot (it superseded the job's queued completion push, so no duplicate follows), or genuinely late — the last keeps its "not auto-delivered; recovered by this snapshot" warning and adds how long before the call it had finished ([#16052](https://github.com/can1357/oh-my-pi/issues/16052), [#18635](https://github.com/can1357/oh-my-pi/pull/18635) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- Fixed `ask` notes added with `n` right after picking an answer landing on the previous question instead of the one shown; a Tern click then Note still notes the answer just clicked, and the Note button names it ([#18317](https://github.com/can1357/oh-my-pi/pull/18317) by [@DonMikone](https://github.com/DonMikone))

## [18.18.4] - 2026-11-09

### Added

- SDK: `PromptOptions.followUps` queues prompts to run after the prompt, in order; if the prompt never reaches the agent they come back with it in `DroppedPrompt.followUps`

### Changed

- The `task` tool no longer advertises a per-call `model` field unless `task.perCallModel` is `on` or the bundled seance is spawnable; a `model` sent anyway is still refused before dispatch ([#18554](https://github.com/can1357/oh-my-pi/pull/18554) by [@xiangnan0811](https://github.com/xiangnan0811))

### Fixed

- `/usage`, session statistics, and `omp stats` now include session title spend from both the default fork title and the tiny title model, and tiny-model titles count toward `--max-cost` ([#18177](https://github.com/can1357/oh-my-pi/issues/18177), [#18491](https://github.com/can1357/oh-my-pi/pull/18491) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- Retries after `--model pi/<role>` (or `@<role>`, `<role>`) now walk that role's `retry.fallbackChains` entry instead of the `default` chain, including on `--continue` ([#18389](https://github.com/can1357/oh-my-pi/issues/18389), [#18534](https://github.com/can1357/oh-my-pi/pull/18534) by [@harshaygadekar](https://github.com/harshaygadekar))
- Fixed a `->` / `=>` list sent to an idle session running its second item before its first; if the first item can't start (Esc, a refused or failed setup), the whole list goes back to the editor ([#10802](https://github.com/can1357/oh-my-pi/issues/10802))
- Fixed auto-compaction repeating every turn when the system prompt and tool schemas alone exceed the compaction budget; it now warns once instead ([#18589](https://github.com/can1357/oh-my-pi/issues/18589)).
- Fixed a blank per-call `model` (`""` or whitespace) failing the gate for task calls, eval `agent()` and eval `workpool()` instead of using the agent's configured model ([#18576](https://github.com/can1357/oh-my-pi/pull/18576) by [@iwangjie](https://github.com/iwangjie))
- `task` tool calls with an empty model string or empty model array now use the agent's normal model routing ([#18554](https://github.com/can1357/oh-my-pi/pull/18554) by [@xiangnan0811](https://github.com/xiangnan0811))
- Fixed `todo append` without a phase failing instead of adding tasks to the active phase, the last phase, or a new `Tasks` phase ([#17265](https://github.com/can1357/oh-my-pi/issues/17265), [#18575](https://github.com/can1357/oh-my-pi/pull/18575) by [@taotao7](https://github.com/taotao7)).
- Learned-only memory guidance no longer tells the model to read a missing `memory_summary.md` ([#18523](https://github.com/can1357/oh-my-pi/pull/18523) by [@nick-maderight](https://github.com/nick-maderight)).
- A `wait` that times out now says how long it waited and how long a back-to-back wait allows, instead of returning a bare still-running snapshot that agents read as an empty result, and the back-to-back reminder tells agents not to start `sleep` jobs to wait longer ([#18612](https://github.com/can1357/oh-my-pi/pull/18612) by [@alphastorm](https://github.com/alphastorm)).
- `auth-gateway stdio` now follows a role's configured fallback chain even when `modelRoles` does not set the role (a chat role without its own chain inherits the `default` chain) ([#18509](https://github.com/can1357/oh-my-pi/pull/18509) by [@enieuwy](https://github.com/enieuwy))
- In the Pseudo shell visualization, a `;`-separated chain no longer draws its statement separators as rows of their own, so `echo a; echo b` reads as two statements ([#18258](https://github.com/can1357/oh-my-pi/issues/18258), [#18497](https://github.com/can1357/oh-my-pi/pull/18497) by [@yuzu-octopus](https://github.com/yuzu-octopus))
- Autoresearch `update_notes` with `append_idea` now creates an `## Ideas` section instead of inserting the bullet before the first heading when notes contain only a similarly named heading such as `## Ideas backlog` or `### Ideas` ([#18505](https://github.com/can1357/oh-my-pi/pull/18505) by [@eggpeat](https://github.com/eggpeat))
- Exclusive tools (`edit`, `write`, `eval`, …) called as Cursor MCP tools now keep their place in the tool batch, so a check sent right after an edit sees the new file and an edit no longer starts before an earlier read finishes ([#18502](https://github.com/can1357/oh-my-pi/pull/18502) by [@eggpeat](https://github.com/eggpeat))
- Quarantined Hindsight memories are now deleted once their 30-day review period ends even when no new memory is quarantined ([#18504](https://github.com/can1357/oh-my-pi/pull/18504) by [@eggpeat](https://github.com/eggpeat))
- The compaction display summary no longer requests reasoning, so thinking models return a summary instead of spending the 512-token cap on reasoning and returning nothing ([#18541](https://github.com/can1357/oh-my-pi/pull/18541) by [@phillipxkang](https://github.com/phillipxkang))
- Retries on the same model now stop after three consecutive generic aborts instead of spending the whole retry budget ([#18535](https://github.com/can1357/oh-my-pi/pull/18535) by [@nick-maderight](https://github.com/nick-maderight))
- `lsp.formatOnWrite` no longer re-indents 2/4-space files at 1 space per level when they contain JSDoc/block comments or one-off odd indents, and no longer converts tab-indented files that open with a JSDoc block to spaces ([#18544](https://github.com/can1357/oh-my-pi/issues/18544))
- Isolated task sandboxes now finish cleanup after a SIGHUP or other signal even when releasing them takes longer than the agent shutdown grace period ([#18519](https://github.com/can1357/oh-my-pi/issues/18519)).

## [18.18.3] - 2026-11-09

### Breaking Changes

- The `ask` tool takes one HTML form (`{ html }`) instead of `questions[]`: the model writes a `<form>` of radios, checkboxes, selects, text inputs and textareas with its recommendation preselected, and receives the submitted form data as JSON. `AskToolDetails` is now `{ answers: { name, question, answer }[]; timedOut? }`; `QuestionResult`, the "Other", "Chat about this", answer-note and answer-image paths of the tool are removed, and `/tree` re-answer reopens the original form (`NavigateTreeResult.reopenAsk` carries `html`).

### Added

- In Tern, right-clicking an `ask` answer offers Note, which annotates that answer without picking it ([#18551](https://github.com/can1357/oh-my-pi/pull/18551) by [@H4vC](https://github.com/H4vC))
- `task.eager` (`preferred`/`always`) now shapes only the main agent's system prompt; subagents fall back to their model's own delegation policy instead of being pushed to spawn further subagents
- `ask` forms can show pictures: `<img src>` from an http(s) URL, a `data:` URI or a local file (relative to the session's working directory), and inline `<svg>` diagrams, drawn in the terminal form and natively in Tern
- `ask` forms give every radio and checkbox group a free-text "Other" answer: its text is the radio's value or is appended to the checkbox group's array (field-by-field fallback, collab guests and ACP elicitation included)
- Extension UI gains optional `ui.formDialog(html, options)`, which renders an HTML `<form>` and resolves to `{ data, timedOut? }` (undefined when cancelled). The interactive TUI renders it as a form dialog, ACP clients with form elicitation get one elicitation with a property per field, and hosts without it (RPC) answer the `ask` tool field by field through `select`/`input`/`editor`.
- Eval cells can run shell commands with `sh`: `sh("git status")` in Python, `` await sh`ls ${dir}` `` or `await sh("make", { cwd })` in JavaScript. Commands run on the embedded bash engine to completion (never auto-backgrounded), return their output, and raise `ShellError` with the exit code on failure.
- `omp zsh` on Windows runs omp's builtin utilities (`ls`, `cat`, `head`, `jq`, …) for commands `PATH` does not have, unless a `command_not_found_handler` handles them ([#18532](https://github.com/can1357/oh-my-pi/pull/18532) by [@H4vC](https://github.com/H4vC)).

### Changed

- Clarified tool and internal-URL descriptions for `history://` concise transcripts, `proc://` job retention and parked-agent lookups, and `read` JSON query text output ([#18553](https://github.com/can1357/oh-my-pi/pull/18553) by [@xiangnan0811](https://github.com/xiangnan0811))
- Models without a delegation rule (Claude, Gemini, …) no longer get pushed to delegate: the "map unknown code via task" rule and the "Task + scout" nudges in search tool descriptions are replaced by a light suggestion to explore unfamiliar subsystems with a scout
- In Tern, clicking an `ask` answer and then Note now annotates the answer highlighted on the question shown instead of the one just clicked ([#18551](https://github.com/can1357/oh-my-pi/pull/18551) by [@H4vC](https://github.com/H4vC))

### Fixed

- Fixed `ask` notes added with `n` right after picking an answer landing on the previous question instead of the one shown; a Tern click then Note still notes the answer just clicked, and the Note button names it ([#18317](https://github.com/can1357/oh-my-pi/pull/18317) by [@DonMikone](https://github.com/DonMikone))
- Fixed `/export` failing on Windows when saving in the current directory, including relative paths such as `sub/../session.html`; the export message now shows the full path of the written file ([#18369](https://github.com/can1357/oh-my-pi/issues/18369), [#18525](https://github.com/can1357/oh-my-pi/pull/18525) by [@minhngoc25a](https://github.com/minhngoc25a)).
- Todo initialization now names empty phases `Tasks`, so subsequent updates can address them ([#18552](https://github.com/can1357/oh-my-pi/pull/18552) by [@xiangnan0811](https://github.com/xiangnan0811))
- `omp zsh` and the bash tool on Windows: background commands without job control ignore Ctrl-C (`INT`, and `QUIT` in zsh) as zsh and bash do, so the console's Ctrl-C leaves them running ([#18532](https://github.com/can1357/oh-my-pi/pull/18532) by [@H4vC](https://github.com/H4vC)).
- `omp zsh` finds the system zsh's function library (`compinit` loads) on Debian, Ubuntu and Arch, and on Windows from an MSYS2, Cygwin or Git for Windows zsh ([#18532](https://github.com/can1357/oh-my-pi/pull/18532) by [@H4vC](https://github.com/H4vC)).
- `omp zsh` on Windows: typed commands no longer end in `^M`, programs are found through `Path`, piped scripts run every line, `cd` takes `C:\…`/`C:/…`, `..` and `~` (keeping `$PWD` as `C:/…`), `>/dev/null` works, the prompt is `%` rather than root's `#`, `$OSTYPE` is `msys`, and no `USERNAME` warning is printed ([#18532](https://github.com/can1357/oh-my-pi/pull/18532) by [@H4vC](https://github.com/H4vC)).
- `omp zsh` on Windows edits lines with ZLE (history, Tab completion, key bindings, `$COLUMNS`); Ctrl-C abandons the line, runs an `INT` trap, or interrupts a `read` that then goes on, instead of ending the shell ([#18532](https://github.com/can1357/oh-my-pi/pull/18532) by [@H4vC](https://github.com/H4vC)).
- `omp zsh` on Windows: Ctrl-C interrupts the foreground program, `jobs`, `fg` and `bg` work (a job brought back with `fg` gets Ctrl-C too), and process substitution reaches Windows programs (`diff <(…) <(…)`, `prog >(…)`) ([#18532](https://github.com/can1357/oh-my-pi/pull/18532) by [@H4vC](https://github.com/H4vC)).
- On Windows, `/dev/null` works in the bash tool (`>/dev/null`, `cat /dev/null`, `[ -c /dev/null ]`) ([#18532](https://github.com/can1357/oh-my-pi/pull/18532) by [@H4vC](https://github.com/H4vC)).
- On Windows, `/dev/tty` opens the console in `omp zsh` and the bash tool (`prog >/dev/tty`), and an MSYS or Cygwin program killed by Ctrl-C reports status 130 instead of 512 ([#18532](https://github.com/can1357/oh-my-pi/pull/18532) by [@H4vC](https://github.com/H4vC)).
- `omp zsh` prints the `[n] pid` line for a background pipeline under job control, as it does for a single command ([#18532](https://github.com/can1357/oh-my-pi/pull/18532) by [@H4vC](https://github.com/H4vC)).
- `omp zsh` starts `compinit` many times faster: single array and association elements are assigned and read without copying the whole parameter, and `autoload -r` no longer re-reads the `.zwc` digests in `$fpath` for every function it resolves ([#18533](https://github.com/can1357/oh-my-pi/pull/18533) by [@H4vC](https://github.com/H4vC)).
- `omp zsh`'s `read -k` and `read -q` read a key from the terminal without waiting for Enter, as zsh does, instead of reading standard input ([#18533](https://github.com/can1357/oh-my-pi/pull/18533) by [@H4vC](https://github.com/H4vC)).
- `omp zsh` completion listings mark file types again (`dir/`, `exe*`), `print -c` lays words out in columns without a terminal, and `${x?msg}` ends a non-interactive shell with status 1 as zsh does ([#18533](https://github.com/can1357/oh-my-pi/pull/18533) by [@H4vC](https://github.com/H4vC)).
- `omp zsh` floats keep full precision in arithmetic (`s=$EPOCHREALTIME; print $(( EPOCHREALTIME - s ))` no longer drifts by up to a second) and still print in their `-F`/`-E` style ([#18533](https://github.com/can1357/oh-my-pi/pull/18533) by [@H4vC](https://github.com/H4vC)).
- `omp zsh`'s `typeset -U path` / `typeset -U fpath` (and `local -U path`) drop repeated entries as zsh does ([#18533](https://github.com/can1357/oh-my-pi/pull/18533) by [@H4vC](https://github.com/H4vC)).
- `omp zsh` and the bash tool: `$!` of a background pipeline is its last program's pid, as in bash and zsh, so `kill $!` signals that program; `omp zsh`'s `[n]` line for a background pipeline lists the pid of each of its processes, as zsh does ([#18547](https://github.com/can1357/oh-my-pi/pull/18547) by [@H4vC](https://github.com/H4vC)).
- `omp zsh` is faster: function calls, loops and arithmetic run 2–3× faster, `compinit` almost 4× faster, and building a large array or association one element at a time (`a+=(x)`, `h[k]=v`) or reading `$a[i]` from a large array no longer slows down with its size ([#18565](https://github.com/can1357/oh-my-pi/pull/18565) by [@H4vC](https://github.com/H4vC)).

## [18.18.2] - 2026-11-08

### Breaking Changes

- `logoutCredential()` now accepts an `AgentSession` instead of a model registry and session ID. Hosts must install a scoped-model refresher with `AgentSession.setScopedModelsRefresher()`; `InteractiveMode` and `InteractiveModeContext` no longer accept `refreshScopedModelsAfterLogin`.
- `SessionStorage.hasAssistantTurn()` is replaced by the optional `scanLines(path, visit)`, which session listings use to recover both a missed assistant record and a first prompt past the 4 KB head; custom storages that implemented `hasAssistantTurn()` must implement `scanLines()` instead.

### Added

- The shell's `ls` builtin supports macOS/BSD `-O`: a long listing gains the file-flags column (`hidden`, `compressed`, `uchg`, `restricted`, …) instead of rejecting the option, so `ls -lO` works and flags are visible again.
- The shell ships `sd` as a builtin, so `sd FIND REPLACE [FILES]…` find-and-replace (regex or `-F` literal, in place or `-p` preview) works without the binary installed.
- Added `omp gc --strip` (or `gc.strip`), which removes provider replay data (thinking signatures, encrypted reasoning, cached native responses, request controls) from sessions idle for `gc.stripAfterDays` (default 30, `--strip-after-days`), including subagent and archived transcripts; stripped sessions still resume on any model.

### Changed

- The `sloppy` edit tool (`*** Find`/`*** Replace`) now rejects only the operations that fail to match and applies the rest, including across files; the result lists each rejected operation against the file as written, and the call fails only when no file changes. Payloads that do not parse still apply nothing.
- A `bash` call that overlaps another one (parallel calls, or a call while one runs in the background) now runs in a copy of the session shell, so it sees the session's variables, functions, options, and working directory from before the other command; what it sets still does not persist.
- The `.`/`c` continue shortcut now interrupts a running turn and continues it, in the main session and in focused subagent views, instead of failing with "Agent is already processing" or doing nothing.
- Updated system prompts with the ⁂ section marker and improved task completion guidance, including proportional verification, efficient file reading, batching independent operations, and stopping after changes are verified.
- Added faster isolated-subagent startup for ovnfs-backed checkouts, while preserving the existing baseline behavior for repositories with nested repositories or submodules.
- Improved extension and plugin management: `/extensions` now lists and toggles extensions from configured extension packages and installed plugins, and marketplace sources resolve relative and bare-name paths consistently with Claude Code.
- Scoped model lists now refresh after logout, model-catalog refreshes, and RPC login or logout, so available models stay synchronized with authentication and provider changes.
- Added source actions to LSP `code_actions`, including actions such as Organize Imports, with application by title or index.
- Browser automation now supports downloads from relay tabs and broader `role/` selectors for implicit landmarks and structural roles.
- Improved skill and session workflows: skills created or installed during a session become immediately discoverable, and user-attributed custom messages that start a turn receive the appropriate prompt setup.
- Validated security findings now display validation status, timestamp, and summary information.
- Dual-mode language servers retain pushed diagnostics alongside pull diagnostics, preserving build and lint errors across edits.
- Improved session navigation and reliability when switches, forks, branches, context resets, or new sessions overlap; requests are processed in order without freezing or misrouting messages.
- Improved eval and interactive execution behavior, including preservation of JavaScript state and output across asynchronous failures, clearer startup and runtime errors, and better reporting when kernels or runtimes terminate.
- Parent-to-subagent messages now appear as IRC cards in live and Agent Hub transcripts.
- Paused agent turns can allow the machine to sleep at safe boundaries and restore sleep prevention when resumed.
- Improved JSON-mode shutdown handling so final tool events and buffered output are preserved.
- Improved task efficiency and responsiveness for isolated subagents, file search, browser guidance on Linux/X11, and long-running or cancellable operations.
- Updated the `tui.mouse` setting documentation to accurately describe wheel-scrolling behavior.
- `mnemopi.dbPath` values beginning with `~` now resolve relative to the home directory.
- Disabling the Codex provider now prevents its configuration from overriding omp settings, and providers can be disabled without applying their other settings.
- `omp gc` now shows a progress bar for each slow step (listing and scanning sessions, scanning transcripts for blob refs, archiving) on interactive terminals.
- `omp gc --strip` and `--compress` start work immediately instead of first reading every session's metadata, and `--strip` processes several sessions at once with a running tally of transcripts stripped.
- `omp gc` without `--apply` now says up front that it is a dry run.

### Fixed

- Fixed `omp --resume` showing `(no messages)` for sessions whose first prompt follows a large memory recall, image-only message, or `/skill:` reply ([#16495](https://github.com/can1357/oh-my-pi/issues/16495))
- In the shell visualization, a running command's inline script, heredoc, or `sh -c`/`ssh` script stays undimmed with the command instead of fading as inactive.
- The shell visualization highlights heredocs and inline scripts behind launchers (`uv run python -`, `timeout 60 python3 -c`, `env … bun -e`, `ssh host 'bash -s' <<EOF`, `ssh host <<EOF`, `docker run … bash -euc`), names a heredoc by its `#!` line or the file it writes (`cat > "$dir/lib.rs"`), and highlights Rust, Go, C-family and Swift heredocs.
- On Windows, commands run by the bash tool, including `nohup` background commands, get a console of their own, so programs that draw directly on the console (xperf and PowerShell progress bars, password prompts) no longer corrupt the TUI ([#18517](https://github.com/can1357/oh-my-pi/pull/18517) by [@H4vC](https://github.com/H4vC)).
- Reading Reddit URLs now works when Reddit blocks its API: posts, comment threads, subreddits, and user pages fall back to a Redlib mirror and then the Arctic Shift archive, and render full nested comment trees.
- Limited xAI `web_search` to two hosted-search turns per request to help prevent unexpected X search costs.
- Fixed extension event delivery so each extension receives events in emission order, even when another extension is slow to process an earlier event.
- `pi.sendUserMessage()` now rejects when a message is dropped before a turn begins, including the cost-cap reason when available.
- Prevented OpenTelemetry settings from omp-managed `.env` files from leaking into child processes or in-process extensions.
- Supervised-service waits now complete only after logs, metadata, and session-owner state have been published.
- Fixed Windows daemon metadata loss when another process temporarily reads `meta.json`.
- Improved image-generation errors to report why each model in a failed fallback chain was unsuccessful.
- Fixed model switching after remote compaction so the destination provider can recover the necessary conversation history instead of receiving only a placeholder summary.
- Remote MCP HTTP and SSE connections now honor `NODE_EXTRA_CA_CERTS` from the agent environment, including certificates loaded after startup.
- Preserved provider prompt-cache reuse across auto-learn captures, skill updates, and other session changes that do not require rebuilding the full system prompt.
- Closing `/btw` history during tool approval now correctly returns focus to the approval prompt.
- URL reads now handle bot-protection challenges more reliably, try alternate user agents, and report blocked or failed results instead of returning a protection page as content.
- Timed-out or cancelled JSON reads now stop their `jq` processing promptly.
- Fixed standalone binaries loading extensions that import top-level `@oh-my-pi/pi-utils` subpaths.
- HUD job status updates now continue to reflect elapsed time instead of freezing until matching output arrives.
- Generic remote compaction now supports `before_provider_request` payload hooks.
- Background completions no longer start hidden turns after an ACP prompt ends or incorrectly leave the session busy.
- Fixed shell behavior for exit status and `EXIT` traps in subshells to match Bash semantics.
- Preserved provider prompt-cache hits when resuming sessions after pruning, rewinding, branching, tree navigation, or other history changes.
- Cursor native edit operations now display accurate edit cards and diffs, including failed edits, instead of misleading separate read/write cards.
- `grep` and `glob` now respect timeout and cancellation when ovnfs status or daemon handshakes stall.
- Fixed `--mode json` shutdowns so tool completion events and the final JSON record are not lost or truncated.
- Commands beginning with `cd /` now execute from the filesystem root as intended.
- Edit auto-repair now accounts for retry costs and stops before exceeding the session cost cap.
- MCP prompt commands now correctly assign positional arguments that follow `key=value` arguments.
- `/shake thinking` now reports and preserves reasoning blocks that the provider continues to replay, avoiding inaccurate context-reduction claims.

Older entries are archived in [packages/coding-agent/CHANGELOG.md@7d29ef5f17fa](https://github.com/can1357/oh-my-pi/blob/7d29ef5f17fae7ec7529f1fd7aa15cc93adb11f9/packages/coding-agent/CHANGELOG.md).
