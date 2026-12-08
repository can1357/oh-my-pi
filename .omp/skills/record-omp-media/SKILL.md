---
name: record-omp-media
description: Record real omp TUI captures (animated MP4 loops + static WebP) for the omp marketing site. Use when adding or refreshing a feature demo on the landing page — capturing a slash command, tool flow, subagent run, debugger session, web_search, conflict/codemod, advisor, or collab — i.e. anything that becomes a `<TerminalShot>` in site/src/components. Covers the VHS theme, fixture+tape authoring, vhs_runner invocation, ffmpeg trim/transcode to MP4+poster, wiring into the React components, and the media + safety gotchas.
---

# Recording omp TUI media

Every capture on the marketing site is a **real omp session** recorded with VHS,
transcoded to an autoplay-loop MP4 plus a matching WebP poster, and rendered
through `<TerminalShot>`. No mockups, no hand-drawn terminals.

Pipeline: **fixture → tape → vhs_runner (GIF) → clip.sh (MP4 + poster) → upload to the CDN → wire into a component**.

## 1. Theme (do this first)

VHS defaults to Dracula gray, which clashes with the site. Use the site-matched
theme so captures blend into the dark sections:

```sh
cp .omp/skills/record-omp-media/assets/omp-theme.txt /tmp/omp-theme.txt
```

The file is one line: `Set Theme {…}`. It MUST stay single-line — vhs_runner's
tape normalizer moves any line starting with `Set ` to the top of the tape, and a
multi-line `Set Theme {` block gets split across other preamble lines, corrupting
the JSON. Its `background` (`#100E18`) matches `--bg-elev`, so `<TerminalShot>`'s
chrome bar seam disappears.

## 2. Fixture + tape

Build a throwaway fixture under `/tmp/omp-<name>/` with whatever files the demo
needs (and `.omp/rules/*.md` for a TTSR demo). Then write `/tmp/tapes/<name>.tape`:

```tape
<contents of /tmp/omp-theme.txt — the single Set Theme line>

Hide
Type "cd /tmp/omp-<name>"
Enter
Sleep 200ms
Show

Type "omp"
Enter
Sleep 14s          # let the welcome card settle

Type "<directive prompt>"
Enter
Sleep <N>s         # model-latency budget, see table
Screenshot capture.png

Ctrl+C
Sleep 500ms
```

Wrap the `cd` in `Hide`/`Show` so the welcome card is the GIF's first frame.
`Screenshot capture.png` writes the static checkpoint PNG; `--gif` (step 3) also
emits the full `session.gif`.

Settle times tuned to Opus-class latency:

| flow | sleep after prompt |
|---|---|
| ask / single command | 40s |
| ttsr · advisor (one turn) | 60–100s |
| eval / conflict / web_search | 70–90s |
| lsp rename / codemod | 80–90s |
| dap (lldb-dap) | 150s |
| subagents (irc, 2 workers) | 130s |

VHS has a hard 5-minute timeout. If the log says "Tape execution timed out after
5 minutes" but a `checkpoint_capture.png` still landed, the session finished and
only post-processing was killed — the GIF is usable. If only `session.gif` exists
(no PNG), pull the final frame with `ffmpeg -sseof -1 -i session.gif -frames:v 1 -update 1 out.png`.

## 3. Run VHS

```sh
python3 ~/.agent/skills/tui-debug/scripts/vhs_runner.py /tmp/tapes/<name>.tape \
  -o /tmp/omp-shots/<name> --width 1920 --height <H> --gif
```

`<H>`: 1200–1500 for short flows, 1800–2200 for talky ones (subagents, dap). Too
short clips the bottom; too tall wastes pixels. Output: `checkpoint_capture.png`
and `session.gif`. The runner auto-detects the existing `Set Theme` line and skips
its Dracula default. Long captures auto-background past 60s — poll the job, don't
re-run.

## 4. Transcode to MP4 + poster

GIFs are 1–27MB; transcode to h.264 (≈10–20% the size) and speed up 2.0–3.2× since
most of the action is in the first ~30s and the rest is idle. Use the bundled
script — it transcodes the GIF and extracts the poster from the **trimmed MP4's
final frame** (never the source GIF), so the poster always matches the clip's
last frame and can't reintroduce content you trimmed out (e.g. a trailing secret):

```sh
cd site   # so CLIP_OUT's default (clips → site/clips) resolves
bash ../.omp/skills/record-omp-media/scripts/clip.sh \
  /tmp/omp-shots/<name>/session.gif <name> <ss> <dur> <speed> [crop_top] [crop_bottom] [scale_w]
```

- `<ss>`: skip welcome+typing (often 14–18s; for a flow whose payoff is a slow
  tool call, start ~1s before the result lands, not at the keystroke).
- `<dur>`: source window to keep (30–90s).
- `<speed>`: 2.0–2.4 normal, up to 3.2 for long talky turns.
- `crop_top`/`crop_bottom` default `0`/`20`; raise to drop a welcome banner that
  did not scroll off, or trailing cursor noise.
- Poster = the clip's last frame. To control it, end the clip on the frame you
  want (tune `<dur>`), or replace `<name>-poster.webp` with a hand-cropped
  checkpoint PNG afterward.

Static-only captures (talky flows that do not benefit from motion) skip the MP4:
just crop the checkpoint PNG to `site/clips/<name>-poster.webp` and use it as a
plain `<TerminalShot kind="image">`.

## 5. Upload to the CDN

Clips are **never committed** — the repo is public and its history must stay
free of media bytes. `site/clips/` is gitignored; it is only the upload source.
Sanity-check the outputs with `file site/clips/<name>.*` (real `ISO Media` /
`RIFF … WebP`), then push them to the `stencil-cdn` R2 bucket (served at
`https://cdn.stencil.so`):

```sh
cd site && bun run clips:upload
```

That runs `rclone copy clips stencil-cdn:stencil-cdn/omp/clips --checksum`
(mp4 + webp only) with `Cache-Control: public, max-age=3600`. Names are stable,
so a re-recording overwrites `<name>.mp4` in place; expect up to an hour of
stale cache. It needs the `stencil-cdn` rclone remote (the R2 publish token).

## 6. Wire into a component

Reference the CDN URLs directly — never a `/clips/` path on omp.sh (that path
only 301-redirects old links to the CDN via `site/public/_redirects`).
`site/src/components/Transmissions.tsx` builds both from its `CLIPS_URL`
constant (`https://cdn.stencil.so/omp/clips`), so a new capture there is one
`channels` entry whose `id` is the clip's `<name>`:

```tsx
{ id: "<name>", label: "<short label>", caption: "<screenreader description>", icon: "<IconName>" },
```

Any other component takes the same `${CLIPS_URL}/<name>.mp4` /
`${CLIPS_URL}/<name>-poster.webp` pair — export and reuse the constant, don't hardcode a
second base. After wiring: `cd site && bun run lint && bun run build`, then
dev-server spot-check that the video autoplays and poster/video share aspect
ratio (the upload must have landed first).

Mirror the same entry into the repo root `README.md` (and `README.zh-CN.md`) if
the feature gets a numbered section there (image ->
`https://cdn.stencil.so/omp/clips/<name>-poster.webp`, watch link ->
`https://cdn.stencil.so/omp/clips/<name>.mp4`).

## Gotchas

- **Fixtures are consumed by their own captures.** The conflict tape resolves the
  conflict; the codemod tape applies the migration. Re-running against a used
  `/tmp/omp-<name>/` makes the agent report "already done" — a dead capture.
  Recreate the fixture before every re-run.
- **`@` in a typed prompt triggers the mention autocomplete** and steals Enter.
  Never type `@theirs`/`@ours` in the prompt; say "use the at-theirs shorthand"
  or "use shorthand for the content". `@` inside the agent's *output* is fine.
- **`debug` is gated.** For a DAP capture, flip `~/.omp/agent/config.yml`
  `debug.enabled: false → true` before the run and restore after. DAP also needs a
  language adapter installed: `lldb-dap` (C/Rust, ships with Xcode CLT), `dlv`
  (Go), `debugpy` (Python). Node needs `vscode-js-debug` which is often absent —
  prefer a native binary fixture.
- **Advisor needs `immuneTurns: 0` for a visible interrupt.** Config ships
  `advisor.enabled: true` with a model on the `advisor` role. With
  `immuneTurns > 0`, early concern/blocker notes route as quiet asides. Flip to
  `0` for the capture; settings load at process start so restore the backup the
  moment the run lands (VHS can time out before a trailing restore command).
- **`/collab status` leaks the WRITE link.** The host status line prints the
  full write-capable link (longer token than the read-only one — anyone with it
  can prompt the agent). Tape `/collab view` and STOP before `/collab status`;
  omit `/collab status` from the tape entirely. GIF `-ss`/`-t` trimming is
  unreliable for excluding a trailing frame, so don't rely on it for safety.
- **Config edits + long captures.** Back up the config, edit, run, and restore
  from the backup explicitly. Do not put the restore only at the tail of a single
  bash command — the VHS timeout can kill the command before it runs.
- **Always restore `~/.omp/agent/config.yml`** from its backup after any temporary
  flip, and verify with `grep`.
