# Changelog

## [Unreleased]

### Added

- Applications can use `leadingIcon` on editor atoms and Markdown marks to show an icon in place of the first character while keeping the text as a fallback ([#24701](https://github.com/can1357/oh-my-pi/pull/24701) by [@wolfiesch](https://github.com/wolfiesch))

### Fixed

- `TspEvent` now includes the numeric `change` event sent when a native slider is released ([#24939](https://github.com/can1357/oh-my-pi/issues/24939)).

## [19.9.0] - 2026-12-29

### Added

- Added `ModelPresetsState` and the optional `SessionState.modelPresets` field so clients can see a session’s saved model presets and which preset is active ([#23161](https://github.com/can1357/oh-my-pi/pull/23161) by [@mttzzz](https://github.com/mttzzz)).

## [19.8.13] - 2026-12-24

### Added

- Added the `strike` span token to apply strikethrough without changing the text color. Use `del` to apply both strikethrough and the deletion color.

## [19.8.7] - 2026-12-21

### Added

- Added `TspMarkdownProps.links` so applications using Tern’s `links` feature can specify which URL schemes they handle themselves ([#23683](https://github.com/can1357/oh-my-pi/pull/23683) by [@materemias](https://github.com/materemias)).

## [19.8.0] - 2026-12-17

### Breaking Changes

- Removed `DEFAULT_SPOTLIGHT_URL`. The Spotlight endpoint is now derived from `STENCIL_CLOUD_URL`.

## [19.7.1] - 2026-12-17

### Added

- TSP overlays now accept `meta` for muted text after the title and `end` for a child at the end of the title row.
- TSP `editor` and `input` components can now use the `hold` prop to specify which keys to track. The terminal emits a `hold` event when a tracked key hold begins and again when it ends.

## [19.7.0] - 2026-12-15

### Added

- Added TSP `live-audio` support so terminal viewers can host a program’s live voice audio. The feature adds `audio-endpoints`, `live-levels`, and `live-ended` events and `live-offer`, `live-answer`, `live-mute`, and `live-close` queries.
- TSP `change` events now accept a string `value` when a pasted-text chip (`omp.composer.chip` with `kind: "paste"`) is edited.
- TSP `diff` props now accept `stream` to indicate that a diff is still arriving. In automatic layout mode, Tern keeps the diff in a unified view until it is complete.
- TSP `tool` props now accept `expired` for calls that time out without producing output. Tern displays a strikethrough on the tool icon for these calls.

## [19.4.10] - 2026-12-09

### Added

- The collaboration `SessionState` API now exposes `isCompacting` and `isRetrying` so clients can tell when a session is compacting or retrying ([#22275](https://github.com/can1357/oh-my-pi/pull/22275) by [@asuffield](https://github.com/asuffield)).

## [19.4.9] - 2026-12-08

### Added

- Track which programs shell calls and jobs run, in execution order. Command details are available as `omp.tape.cmd` rows within `omp.tape.span` and by program name in `AgentProgress.currentToolCommands` and `AgentProgress.recentTools[].commands`.

## [19.4.8] - 2026-12-07

### Added

- Added `continueShortcuts` to the collaboration `SessionState` API ([#22034](https://github.com/can1357/oh-my-pi/issues/22034)).
- Added `icon` and `meta` to `TspCardProps` so cards can show a named icon in the header and muted text after it.

### Fixed

- Collaboration clients can now restart an incremental transcript read if a transcript rewrite invalidates their cursor ([#21460](https://github.com/can1357/oh-my-pi/pull/21460) by [@sjawhar](https://github.com/sjawhar)).

## [19.4.5] - 2026-12-05

### Added

- `el` node kind (`TspElProps`: plain HTML elements styled by program stylesheets) and the `s` stylesheet verb (`TspStylesheet`)

## [19.4.4] - 2026-12-04

### Added

- Added `chatPart` to every node's common props: the part a block of `main` plays in a transcript (`note`, `notice`, `reply` and the rest of Tern's chat parts) ([#21508](https://github.com/can1357/oh-my-pi/pull/21508) by [@Xytronix](https://github.com/Xytronix))

## [19.4.1] - 2026-12-01

### Added

- Added an `interrupted` flag on `omp.assistant` blocks. It's set when a reply stops early, for example when it's aborted. Hosts can use it to treat the reply as unanswered and keep the earlier work open. An Esc interrupt doesn't show a label.
- Added a `tool` field on `omp.tape.span` rows. It holds the raw name of the tool the span records, such as `read` or `bash`. Spans for tool results and job lifetimes don't include it.

## [19.4.0] - 2026-11-30

### Added

- Added the TSP `actions.swipe` prop. Dragging a node past the threshold toward a side that has an action throws the node off in that direction and sends that action.
- Added `TspPickerMark.blob`, a square picture that a picker mark shows in place of its icon and initials.
- Added the TSP picker option `flow: "up"` for `bar` searches, which lists entries upward from the bar with the first item in the bottom row. Also added the `completion` option: the text appended to the query when the selected item is accepted, shown dimmed after the query in the bar.
- Added `open` and `reveal` on agent rows to unfold a row inline as a thread, and `status` on `md` marks for fleet mention chips.
- Added the Tape timeline. An `omp.tape` column (`start`, `now`, `follow`) holds `omp.tape.lane` columns (`ref`, `name`, `kind`, `status`, `meta`), and each lane holds `omp.tape.span` rows (`t0`, `t1`, `state` of `run`/`ok`/`err`, `label`, `target`).
- Added `hub` on `omp.tray`. For hosts that don't show a tray, an `agents.open` action on the tray opens the agent hub.

## [19.3.0] - 2026-11-28

### Added

- Added the TSP `meter` style `wave`, which uses animated bars to show live voice or audio levels.
- Added the TSP picker’s `bar` search mode, which shows a search field beside the list and renders `scopes` as buttons that emit a `scope` action with the selected value. The picker’s caret `anchor` now accepts a `query` range (`[from, to]`) so users can see and edit the anchored query in the search bar instead of the editor.

## [19.2.1] - 2026-11-25

### Added

- Added the TSP `annotate` image action, including its `change` event for delivering the annotated picture.
- Added shared collab link support for generating, formatting, parsing, and normalizing relay-based collaboration links.

## [19.2.0] - 2026-11-25

### Added

- Added a TSP checkout event to indicate when a pane displays its checkout view.
- Added a waiting state for agent tray cards when an agent is running but waiting on its own agents or jobs.
- Extended the TSP toggle event to support the open state used by menus and selectable controls, including the selected item ID when available.

## [19.1.0] - 2026-11-21

### Added

- Added `toolIntentLabel` for displaying the brief prefix of a structured tool-call intent.
- Added clickable shell-command steps with output selection and visual highlighting of the currently displayed step.
- Added a terminal `features` event for notifying clients when terminal settings change.
- Added collaboration guest support for resuming sessions and delivering queued messages, plus `followUp` prompts.

## [19.0.0] - 2026-11-18

### Added

- Added tray state and interaction properties, including focus, peek, quiet, main status, item references, card status and actions, and event state.
- Added layout transition properties to nodes for coordinating layout animations.
- Added support for folding a dock composer into its compact row.

## [18.22.0] - 2026-11-16

### Added

- Added optional picker icons for tooltips and accessible names, plus an option to control the placement of the search interface.
- Added buttons, menu, and document component kinds, including menu-row action state changes and document text editing, commenting, and uncommenting events.

## [18.18.6] - 2026-11-09

### Added

- `actions.hold` (`TspMenuEntry[]`): what a long press on a touch screen offers, beside `actions.menu`; and `toast`'s `action` / `label` props for a button on the toast

## [18.18.0] - 2026-11-07

### Changed

- `ShellTrace` fields that carry values from the run (argv, assignments, redirect targets, unlocated unit sources, diagnostics) are `ShellTraceBytes`: a string when the bytes are UTF-8, otherwise the raw byte values. `isShellTrace` accepts both forms

## [18.17.0] - 2026-11-06

### Added

- Added shell trace visualization: `ShellTrace` model and TSP `shell` kind for shell runs, node state, and layout.
- Code views gain score-based line shading, labeled collapsible folds with notes, tones, and hover cards, and an overview strip.

## [18.16.0] - 2026-11-02

### Added

- Added the collab envelope helpers `packEnvelope`, `unpackEnvelope` and `rewriteEnvelopePeer`

## [18.14.2] - 2026-10-31

### Added

- Added `nums` to `code` props (`TspCodeProps`): each line's number, so one block can show non-contiguous lines with `…` gap rows where the numbers jump.
- Added the TSP `button` kind (`TspButtonProps`: label, icon, keycaps, `default`/`primary`/`quiet`/`danger` variants, `sm`/`md` sizes, pressed, disabled with a reason, busy) and `tabs` `variant: "segmented"`.

## [18.14.0] - 2026-10-29

### Added

- Added the TSP `json` kind for displaying raw JSON values as interactive, expandable trees in the terminal.
- Added `TspEditorProps.typeahead` support so programs that cannot yet read input can preserve typed text, display it at the caret, and submit it when input becomes available.

## [18.13.3] - 2026-10-28

### Changed

- Updated Bun engine requirement to ≥1.4.4

### Removed

- Removed `TspPalette` definition and `t` verb from the protocol specification

## [18.12.3] - 2026-10-19

### Added

- Added `min`, `max` and dashed reference `marks` to bars/spark `chart` nodes, a `tone` per series column, and the common `hovercard` prop: a node tree Tern floats over the node while the pointer rests on it

## [18.10.2] - 2026-10-12

### Added

- Added `TspPickerMark.icon`: an icon a picker mark draws instead of its initials when the terminal has it (`provider:<id>` names a model provider's logo)

## [18.8.8] - 2026-10-10

### Added

- Added `TspToolProps.command` (the command line Copy command copies), `TspToolProps.preview: "children"` (the collapsed body stays whole while its children clamp) and `TspCodeProps.preview`

## [18.8.0] - 2026-10-07

### Changed

- Updated `TspEditorProps.placeholder` and `TspInputProps.placeholder` to accept `TspText`, enabling styled placeholder text.

## [18.5.1] - 2026-10-03

### Added

- Added support for submitting explicit prompts to live editable composers without simulating keyboard input.

## [18.4.11] - 2026-10-02

### Added

- Added support for agent completion estimates in the wire protocol.

## [18.4.9] - 2026-10-01

### Added

- Added terminal scrolling support through the TSP scroll operation, allowing keyboard scrolling of the terminal scroller when supported.
- Added a terminal focus event for requesting keyboard focus on editors and inputs, or returning focus to the preferences sheet.

## [18.4.6] - 2026-10-01

### Added

- Added the `TspMeterMark` component for marking a position on a meter track with a custom icon and a total value that defines the full span of the track.

## [18.4.4] - 2026-09-29

### Added

- Added the Tern Surface Protocol wire contract (`@oh-my-pi/pi-wire`): message framing constants, the component vocabulary, document ops, frames, the handshake and terminal events that let omp render natively in terminals that speak it

## [18.2.11] - 2026-09-23

### Added

- Added public API contract and authentication schemas for the Skillshare registry.

## [18.2.5] - 2026-09-17

### Added

- Added the `omp stream` wire contract (`@oh-my-pi/pi-wire/stream`) for pane screen updates, viewer snapshots and chat, channel metadata, and `live.omp.sh` stream routes.
- Added authentication support for stencil.so streams, including user identity in welcome messages, channel ownership metadata, and explicit unauthorized and forbidden close codes.

### Changed

- Restricted channel names to the Stencil-compatible alphanumeric-and-underscore format and derived host channels from authentication tokens rather than URL path segments.

## [16.3.0] - 2026-07-02

### Breaking Changes

- Upgraded the collaboration protocol to version 3. Guests using version 2 will now be rejected during the handshake with a protocol-mismatch error.

### Added

- Added support for interactive UI request and response frames, enabling browser guests to respond to prompts initiated by the host.

## [16.1.8] - 2026-06-20

### Breaking Changes

- Bumped `COLLAB_PROTO` to `2`. The `welcome` host frame now carries metadata only (`header`, `state`, `agents`, `entryCount`, optional `readOnly`) — the transcript moves to a new `snapshot-chunk` host frame (`{ entries: SessionEntry[]; final: boolean }`) sent immediately after the welcome. Hosts split large snapshots into multiple chunks; the last chunk carries `final: true`. Old guests speaking proto v1 are rejected with the existing protocol-mismatch error. ([#3144](https://github.com/can1357/oh-my-pi/issues/3144))

## [15.12.4] - 2026-06-13

### Changed

- Changed `WireModel.contextWindow` and `ContextUsage.contextWindow` to `number | null` to allow representing unavailable context-window values

## [15.12.0] - 2026-06-12

### Added

- Added `readOnly` flags to participant and session payload types to indicate when a guest is connected via a read-only (view) link
- Added `writeToken` to `GuestFrame` hello payloads and parsed collaboration links so full-access links can carry and expose a write-capability token
- Added `ROOM_KEY_BYTES` and `WRITE_TOKEN_BYTES` constants for room key and write-token sizing in the wire protocol
- Added `DEFAULT_SHARE_URL` (`https://my.omp.sh/s`), the default share viewer/upload base for `/share` links

## [15.11.8] - 2026-06-12

### Added

- Added shared collab live-session wire contracts for the host CLI and browser guest client.
