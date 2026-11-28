# Changelog

## [Unreleased]

### Breaking Changes

- `MarkdownLook.linkUrls` is now required; callers of `setMarkdownLook` must provide it.
- Replaced `TermBackendOptions.tickInterval`, `TermBackend.setReduceMotion()`, and `SPINNER_INTERVAL_MS` with the `spinnerInterval` and `reduceMotion` options and `DEFAULT_SPINNER_INTERVAL_MS`. `spinnerInterval` is also available on `HostOptions`; set it to `0` for still spinners.

### Added

- Added mouse interaction for terminal canvas views, including clicks, pointer movement, and wheel events through `onMouse`.
- Added opt-in fullscreen terminal rendering with a scrollable transcript, pinned dock, draggable scrollbar, character/word/line selection, incremental search, and configurable behavior when exiting.
- Added support for hiding or displaying the URL after named OSC 8 hyperlinks through `MarkdownOptions.linkUrls` and `MarkdownLook.linkUrls`.
- Added bracketed-paste metadata to `TextEdit.paste`, allowing consumers to identify edits produced by terminal paste operations.
- Added `tool.gl` symbols to the Unicode, Nerd Font, and ASCII icon presets.
- Added runtime controls for terminal resize scrollback policy and support for attaching one-shot marks to rows as they enter scrollback.
- Added `Host.requestFrame()` to schedule a terminal frame even when the screen has not changed.
- Added `Host.contentInHistory(node)` to report whether a main node's content has been acknowledged in terminal scrollback.
- Added support for forwarding a picker's caret anchor and query range to native hosts.
- Added `HostOptions.clear` to start rendering with an erased terminal display.

### Changed

- Updated dark and light theme palettes for improved readability and consistency.

### Fixed

- Fixed inline docks, prompt placement, and transcript replay during resizing and other screen updates so content remains correctly positioned.
- Fixed Tern option navigation, surface recovery, malformed response handling, streaming responsiveness, and delayed visual feedback for submitted forms.
- Improved performance when editing large documents and updating or closing views with many reactive values.
- Fixed pane resizing to avoid repeated redraw loops.
- Fixed SIXEL and iTerm2 image rendering, including clipping, scrolling, bottom-row loss, and images spanning streamed history batches.
- Fixed fast Vietnamese Telex input on Windows so characters are not dropped or duplicated.
- Fixed streaming code blocks so they enter terminal scrollback as they move off screen.
- Reduced idle CPU usage on Windows after `/restart`.
- Fixed inverse-video styling at wrapped line endings and prevented Windows input records from appearing as literal composer text.
- Fixed bracketed paste handling in Windows Terminal, including CJK text and line breaks.
- Fixed code fences with `codeIndent: 0` so they align with the code and can be copied as valid Markdown.
- Fixed redraw flashes while streaming in inactive tmux panes.
- Enabled Kitty Unicode placeholder image rendering by default in Rex and improved inline-image behavior inside tmux on terminals with different image-protocol support.
- Updated Catppuccin, Rosé Pine, GitHub Dark, and Celestial themes to use their configured palette text colors for composer and message text.
- Corrected the theme docs: markdown code fences draw plain fence lines, not `boxRound.*` frames ([#20111](https://github.com/can1357/oh-my-pi/issues/20111), [#20399](https://github.com/can1357/oh-my-pi/pull/20399) by [@JamieJ5926](https://github.com/JamieJ5926))

## [19.2.1] - 2026-11-25

### Breaking Changes

- Removed the public `oneLine` export from `@oh-my-pi/pi-tui/term/painters/picker`; use `flattenLine` from `@oh-my-pi/pi-tui/text/sanitize` instead.

### Added

- Added the `change` UI event for annotated images, delivered to the node’s `onChange` handler without an associated item.

### Fixed

- Panes in a background Tern tab no longer log frame-acknowledgment stall warnings.

## [19.2.0] - 2026-11-25

### Added

- Added `@oh-my-pi/pi-tui`, a terminal UI with a unified Tern Surface Protocol node tree, native and terminal rendering, reactive signals, compiler-free JSX, role-based painters and widgets, terminal input and capability support, multiplexer and image handling, resize policies, notifications, Markdown and text utilities, themes, and terminal testing utilities.
- Added checkout event support to TSP connections and hosts.
- Added `label` to editor terminal decoration ranges: replacement text drawn in place of a range on rows where it fits and the caret is outside it.

### Changed

- Hosts now report when the terminal displays the checkout itself through `checkoutShown`.
- Theme files are polled for changes, keeping live reload working when editors replace files during save.
- Terminal animations now skip unchanged frames and share redraws with streaming content; shimmer motion runs at 20 fps.

### Fixed

- Fixed streaming Tern content being unnecessarily redrawn as newly inserted when content above it changes.
- Fixed keyboard events used to open a page from being delivered to the newly opened page as well.
- Fixed detection of LaTeX blocks beginning with `\begin`.
- Fixed Cmd+A selection in terminal-forwarded editors and inputs so typing, deletion, and paste replace the selected text.
- Fixed native overlays losing alignment with their anchored fields when the fields move or share local keys.
- Fixed native menu and tree interactions being delivered to the wrong control or branch, and prevented clicks behind modal sheets from moving focus outside the modal.
- Fixed terminal-row modal sheets allowing interaction with the content behind them, incorrect click and hover targets after scrolling, and mouse settings not being restored after closing fullscreen views.
- Fixed terminal replies leaking into the shell prompt after returning from a native session, including after fatal errors.
- Improved handling of large Tern transcript redraws when resuming sessions or returning from a subagent view.
