# Theming Reference

This document describes how theming works in the coding-agent today: schema, loading, runtime behavior, and failure modes.

## What the theme system controls

The theme system drives:

- foreground/background color tokens used across the UI (`theme.fg(key, text)`, `theme.bg(key, text)`, `theme.style(tokens, text)`)
- markdown styling (`@oh-my-pi/pi-tui/text/markdown`, styled from the active theme)
- symbol preset + symbol overrides (`unicode`, `nerd`, `ascii`) via `theme.symbols`
- syntax highlighting colors used by native highlighter (`@oh-my-pi/pi-natives`)
- status line segment colors
- agent name colors in the agent hub, agent tree and Task tool rows

Implementation:

- `packages/tui/src/theme/` (`@oh-my-pi/pi-tui/theme/*`): the theme file format (`schema.ts`), loading (`loader.ts`), resolution at a color depth (`theme.ts`, `ResolvedTheme`), symbols (`symbols.ts`), the active-theme signal and `ThemeController` (`runtime.ts`).
- `packages/coding-agent/src/ui/theme/service.ts`: the app's theme service. It owns the one `ThemeController` and wires it to settings, the terminal and the theme picker.

## Theme JSON shape

Custom theme files are JSON objects validated by `validateThemeJson()` in `packages/tui/src/theme/schema.ts`, next to the `ThemeJson` type and the token lists (`FOREGROUND_KEYS`, `BACKGROUND_KEYS`, `isForegroundKey()`). Embedded built-in themes bypass runtime validation.

Top-level fields:

- `name` (required)
- `colors` (required; all tokens required except the optional ones listed below)
- `vars` (optional; reusable color variables)
- `export` (optional; HTML export colors)
- `symbols` (optional)
   - `preset` (optional: `unicode | nerd | ascii`)
   - `overrides` (optional: key/value overrides for `SymbolKey`)

Color values accept:

- hex string (`"#RRGGBB"`)
- numeric 256-color index (use `0..255`; runtime schema accepts numbers without enforcing this range)
- variable reference string (resolved through `vars`)
- empty string (`""`) meaning terminal default (`\x1b[39m` fg, `\x1b[49m` bg)

## Required and optional color tokens

All tokens below are required in `colors` except `syntaxConstant` (falls back to `syntaxNumber`), `thinkingMax` (falls back to `thinkingXhigh`), `btwMode` (falls back to `accent`), `assistantMessageText` (unset/empty keeps the terminal default foreground), `mdExtensionLink` (unset derives a muted `mdLink`) and `subagent1`–`subagent6` (unset lets omp pick agent colors from the theme).

### Core text and borders (11)

`accent`, `border`, `borderAccent`, `borderMuted`, `success`, `error`, `warning`, `muted`, `dim`, `text`, `thinkingText`

### Background blocks (7)

`selectedBg`, `userMessageBg`, `customMessageBg`, `toolPendingBg`, `toolSuccessBg`, `toolErrorBg`, `statusLineBg`

### Message/tool text (5 required, 1 optional)

`userMessageText`, `customMessageText`, `customMessageLabel`, `toolTitle`, `toolOutput`, optional `assistantMessageText`

`assistantMessageText` colors the assistant reply's plain paragraph prose (markdown sub-elements keep their own `md*` tokens). It is the token that governs assistant prose — `text` does not: `text` is applied at explicit `theme.fg("text", …)` callsites (editor/dialog surfaces), never to assistant message bodies. When `assistantMessageText` is omitted or set to `""`, prose renders in the terminal default foreground exactly as before the token existed. An explicitly installed prose color transform (live-command output) still wins over the token.

### Markdown (10 required, 1 optional)

`mdHeading`, `mdLink`, `mdLinkUrl`, `mdCode`, `mdCodeBlock`, `mdCodeBlockBorder`, `mdQuote`, `mdQuoteBorder`, `mdHr`, `mdListBullet`, optional `mdExtensionLink`

`mdExtensionLink` colors the label of a link whose scheme an extension registered (for example a link that expands text in place). Such a link opens nothing in the browser, so its color sets it apart from `mdLink`, which colors links that open a URL. When it is omitted, omp blends `mdLink` with `text` (45% link, 55% text). A `""` in either token blends as the theme's `terminal.foreground` and a palette index 0–15 as its `terminal.ansi` slot. A theme that declares neither gets approximations: a stock palette for indices 0–15 and a guessed default foreground for `""`. Set the token explicitly when the guess looks wrong. `tui.colorfulMarkdown` does not change either link color.

With the `tui.colorfulMarkdown` setting on (the default), headings, `**strong**`, `*emphasis*`, inline code and table headers take their colors from the theme's `terminal.ansi` palette instead of `mdHeading`/`mdCode` and plain bold/italic: H1 magenta, H2 yellow, H3–H6 blue, strong/emphasis magenta, inline code green, table headers yellow. All hues come from one palette so they stay distinct. Turning the setting off restores `mdHeading` for every level, `mdCode`, and uncolored bold/italic.

### Tool diff + syntax highlighting (12 required, 1 optional)

`toolDiffAdded`, `toolDiffRemoved`, `toolDiffContext`,
`syntaxComment`, `syntaxKeyword`, `syntaxFunction`, `syntaxVariable`, `syntaxString`, `syntaxNumber`, `syntaxType`, `syntaxOperator`, `syntaxPunctuation`, optional `syntaxConstant`

Set `syntaxConstant` to distinguish named constants such as `True` from numeric literals such as `8'd1`. If omitted, it inherits `syntaxNumber`, including `""` for the terminal default.

### Mode/thinking borders (8 required, 2 optional)

`thinkingOff`, `thinkingMinimal`, `thinkingLow`, `thinkingMedium`, `thinkingHigh`, `thinkingXhigh`, optional `thinkingMax`, `bashMode`, `pythonMode`, optional `btwMode`

### Status line segment colors (13)

`statusLineSep`, `statusLineModel`, `statusLinePath`, `statusLineGitClean`, `statusLineGitDirty`, `statusLineContext`, `statusLineSpend`, `statusLineStaged`, `statusLineDirty`, `statusLineUntracked`, `statusLineOutput`, `statusLineCost`, `statusLineSubagents`

### Agent name colors (6 optional)

`subagent1`, `subagent2`, `subagent3`, `subagent4`, `subagent5`, `subagent6`

The main agent's name takes `accent`. Subagents take a color in the order they arrive in the session: the first gets the first subagent color, the seventh reuses it, and an agent keeps its color for the rest of the session. A declared `subagentN` is used as written. Slots the theme leaves unset are filled, in order, with colors that are at least 3:1 against every surface names are drawn on (`terminal.background`, else `statusLineBg`, and the Task card tints `toolPendingBg`, `toolSuccessBg`, `toolErrorBg`) and at least 0.10 apart in OKLab from `accent`, `error` and each other: first the theme's own `terminal.ansi` hues (blue, green, yellow, magenta, cyan, then their bright slots; red is left to errors), then hues derived from `accent` the way the session color is (each also offered one and two lightness steps further from the background), then a fixed fallback set.

## Optional tokens

### `export` section (optional)

Used for HTML export theming helpers:

- `export.pageBg`
- `export.cardBg`
- `export.infoBg`

If omitted, export code derives defaults from resolved theme colors.

### `terminal` section (optional)

Describes the terminal the theme was made for, for hosts that paint the terminal themselves (Tern); omp never sets the terminal's colors. `terminal.ansi` (exactly 16 entries, ANSI 0–15) is also the palette colorful Markdown paints from; a theme without it falls back to the terminal's own ANSI colors. Agent name colors draw on `terminal.ansi` first and check contrast against `terminal.background`.

### `symbols` section (optional)

- `symbols.preset` sets a theme-level default symbol set.
- `symbols.overrides` can override individual `SymbolKey` values. Overrides of `key.*` keys apply to key hints too: `key.esc` sets the glyph the Esc hint draws.
- `symbols.spinnerFrames` overrides the loading spinner frames. Accepts either a flat `string[]` (applied to both spinner types) or an object `{ "status"?: string[], "activity"?: string[] }` to override each type independently. Any type not specified falls back to the symbol preset's default frames. `status` drives the ~12.5fps spinner used by loaders and tool-execution indicators; `activity` drives the ~30fps spinner used by markdown progress bars and similar high-frequency UI.

Runtime precedence:

1. settings `symbolPreset` override (if set)
2. theme JSON `symbols.preset`
3. fallback `"unicode"`

In interactive mode, a successful Glyph Protocol handshake upgrades a Unicode preset whose setting provenance is `default` to Nerd Font icons without changing the saved setting. An explicitly configured preset, including `unicode`, is not upgraded. A live Tern native surface forces the Nerd preset process-locally and restores the user's preset when it closes.

Invalid override keys are ignored and logged (`logger.debug`).

#### Box-drawing borders

All outlined chrome — tool-result frames, overlays, the editor, the welcome banner — draws with the `boxRound.*` tokens: rounded corners (`╭╮╰╯`) plus tee/cross junctions (`├┤┬┴┼`, which have no rounded Unicode form, so they are sourced from the `boxSharp.*` tokens). Markdown tables are the sole exception and keep the fully sharp `boxSharp.*` set (`┌┐└┘`).

Markdown code fences are not framed by default: they render as their literal fence rows (` ```lang ` and ` ``` `) colored with `mdCodeBlockBorder`, with the body between them (indented two spaces in thinking blocks, flush left in assistant replies). No `boxRound.*` or `boxSharp.*` token affects them. With the `tui.codeFrame` setting on (off by default), the fence rows are replaced by a dashed hairline carrying the language above the code (`╌╌ ts ╌╌╌╌╌╌╌╌╌`) and a bare one below it, colored with `mdCodeBlockBorder`; the hairline glyph is `╌` (`-` under the ascii symbol preset) and is not a themeable token. Indented (four-space) code blocks, which the renderer draws with the same rows, are framed too. Hairlines are at most 80 cells wide, like a thematic break. The frame adds no characters to the code rows and no side rails, so selecting them in the terminal copies the same text as without the setting (source tabs are expanded to spaces either way); selecting the whole block copies the hairlines in place of the ` ``` ` fence rows. The setting applies to the plain terminal renderer only: Tern's native view is sent the Markdown without the host's Markdown look, so it does not frame code blocks.

Override behavior follows from that split:

- `boxRound.{topLeft,topRight,bottomLeft,bottomRight,horizontal,vertical}` restyle every border's corners and edges.
- `boxSharp.{cross,teeDown,teeUp,teeRight,teeLeft}` restyle dividers/junctions everywhere (rounded frames and tables alike).
- `boxSharp.{topLeft,topRight,bottomLeft,bottomRight}` now affect markdown table corners only.

## Built-in vs custom theme sources

Theme lookup order (`loadThemeJson`):

1. built-in embedded themes (`dark.json`, `light.json`, and every palette in `defaults.json`)
2. custom theme file: `<customThemesDir>/<name>.json`

Custom themes directory comes from `getCustomThemesDir()`:

- default: `~/.omp/agent/themes`
- default-profile override: `PI_CODING_AGENT_DIR` (`$PI_CODING_AGENT_DIR/themes`)
- named profile: `~/.omp/profiles/<name>/agent/themes` (under the configured root); named profiles derive their own agent directory

`listThemes()` (`@oh-my-pi/pi-tui/theme/loader`) returns merged built-in + custom names, sorted, with built-ins taking precedence on name collision. `getAvailableThemesWithPaths()` in the theme service adds each custom theme's file path.

## Loading, validation, and resolution

For custom theme files:

1. read JSON
2. parse JSON
3. validate with `validateThemeJson()` (required fields and string/number types; spinner frame arrays must be non-empty)
4. resolve `vars` references recursively (`resolveColorValue()`)
5. convert resolved values to SGR escapes at the terminal's color depth

Validation behavior:

- missing required color tokens: explicit grouped error message
- bad token types: runtime schema errors; string color values and variable references are checked during resolution/conversion
- unknown theme file: `Theme not found: <name>`

When the configured theme fails to load at startup or after a settings or terminal change, omp uses the built-in `dark` theme and the interactive UI shows a warning naming the theme and the error.

Var reference behavior:

- supports nested references
- throws on missing variable reference
- throws on circular references

## Terminal color mode behavior

The color depth (`ColorDepth`: `truecolor`, `256` or `16`) comes from the terminal's capabilities (`depthOf()` in `packages/tui/src/theme/color.ts`). The theme service follows the terminal driver's capabilities (probed, refined as replies arrive). Before a driver runs, and in CLI commands, it uses the capabilities the environment implies (`capabilitiesFromEnv()`: terminal identity, `COLORTERM`, `WT_SESSION`, `TERM`).

Conversion behavior:

- hex at truecolor/256 -> `Bun.color(..., "ansi-16m" | "ansi-256")`
- hex at 16 colors -> the nearest ANSI color by hue family and lightness
- numeric -> `38;5` / `48;5` SGR (nearest ANSI color at 16 colors)
- `""` -> default fg/bg reset

## Runtime switching behavior

The active theme is a reactive signal: `currentTheme()` from `@oh-my-pi/pi-tui/theme/runtime`. It always holds a theme (the built-in `dark` until the service starts). Code that runs once, such as CLI output and command reports, reads `currentTheme()` when it formats. Components and painters read it while they render, so they repaint on every switch. Don't keep a theme instance across switches. Extension renderer callbacks may also use the theme argument they receive.

```ts
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { bold } from "@oh-my-pi/pi-tui/theme/theme";

const renderStatus = () => {
	const theme = currentTheme();
	return `${theme.symbols.symbol("status.success")} ${bold(theme.fg("accent", "Ready"))}`;
};
```

Theme API at a glance (`Theme` in `@oh-my-pi/pi-tui/theme/contract`, implemented by `ResolvedTheme`):

| Need | Call |
|---|---|
| color text | `theme.fg("accent", text)`, `theme.bg("selectedBg", text)` |
| span tokens (colors, tones, attributes, semantics) | `theme.style("accent strong", text)` |
| bold/italic/underline/strikethrough/inverse/faint | `bold(text)` … from `@oh-my-pi/pi-tui/theme/theme` |
| a glyph | `theme.symbols.symbol("status.success")`, `"tree.branch"`, `"sep.dot"`, `"icon.pin"`, … |
| a named or slash-command icon | `theme.symbols.icon("model")` |
| box glyphs | `theme.symbols.box` (rounded), `theme.symbols.sharp` |
| spinners | `theme.symbols.spinnerFrames`, `theme.symbols.activityFrames` |
| symbol preset | `theme.symbols.preset` |
| light or dark | `theme.dark` |
| a color as hex / raw SGR | `theme.hex(key)`, `theme.fgSgr(key)` |
| thinking-level color | `theme.fg(thinkingColor(level), text)` (`thinkingColor` from `@oh-my-pi/pi-tui/theme/schema`) |

### Starting the service (`initTheme`)

The startup composer starts the theme service synchronously before the first paint, using the theme preferences cached from the last run. `main.ts` then starts it for real with the settings:

- `symbolPreset`
- `colorBlindMode`
- `theme.dark`
- `theme.light`

`initTheme()` loads synchronously, in auto mode. CLI commands call `initTheme()` without arguments and get the preferences the settings already pushed into the service.

Settings drive the service through `effect(...)` registrations in `packages/coding-agent/src/modes/settings.ts`: `setThemeSlot("dark" | "light", name)`, `setSymbolPreset(preset)`, `setColorBlindMode(enabled)`. Values that arrive before `initTheme()` are kept and applied when it runs.

In auto mode the terminal's appearance picks the slot. The service follows the terminal driver (`followTerminal(driver)`): its `dark` capability comes from the OSC 11 background reply, or from `COLORFGBG` before that reply arrives or when it never does. Without either, the terminal is assumed dark. When the background is reported outside a driver, `setTerminalAppearance("dark" | "light")` applies it.

Current defaults (definitions in `packages/coding-agent/src/modes/settings.ts`):

- `theme.dark = "titanium"`
- `theme.light = "light"`
- `symbolPreset = "unicode"`
- `colorBlindMode = false`

### Explicit switching (`setTheme`)

- loads selected theme and leaves auto mode (`enableAutoTheme()` returns to it)
- publishes it as `currentTheme()`
- notifies `onThemeChange` listeners

On failure:

- falls back to built-in `dark`
- returns `{ success: false, error }`

### Preview switching (`previewTheme`)

- publishes the previewed theme as `currentTheme()`
- does **not** change the remembered theme, the mode or persisted settings
- returns success/error without fallback replacement

`endThemePreview()` re-applies the remembered theme. The settings theme picker uses both for its live preview.

### Change notifications (`onThemeChange`)

Listeners get `{ cause, ephemeral }` for every published theme. `cause` is one of `switch`, `preview`, `settings`, `terminal` or `file`. Previews and terminal appearance or depth changes are `ephemeral`: the live UI repaints and history already written stays. Every other switch also redraws history, so scrolled-back output uses the same palette.

## Watchers and live reload

When the watcher is enabled (`initTheme({ watch: true })`, interactive startup):

- watches `<customThemesDir>/<currentTheme>.json` only when that file exists
- built-ins are effectively not watched; built-in theme lookup also takes precedence over same-name custom files
- matching file changes schedule a debounced reload; reload errors or temporary file absence keep the last successfully loaded theme
- the watcher does not perform a delete/rename fallback; it waits for a future successful reload or explicit theme switch

`stopThemeWatcher()` stops watching at shutdown.

Auto mode also reevaluates the dark/light slot whenever the terminal's appearance changes.

## Color-blind mode behavior

`colorBlindMode` changes only one token at runtime:

- `toolDiffAdded` is HSV-adjusted (green shifted toward blue)
- adjustment is applied only when resolved value is a hex string

Other tokens are unchanged. Agent name colors derived from `accent` steer clear of the theme's hues, `toolDiffAdded` among them, so the shifted token can move one of those derived colors.

## Where theme settings are persisted

Theme-related settings are persisted by `Settings` to global config YAML:

- path: `<agentDir>/config.yml`
- default agent dir: `~/.omp/agent`
- effective default file: `~/.omp/agent/config.yml`

Persisted keys:

- `theme.dark`
- `theme.light`
- `symbolPreset`
- `colorBlindMode`

Legacy migration exists: a flat custom `theme: "name"` is migrated to nested `theme.dark` or `theme.light` based on luminance detection. Flat `"dark"`/`"light"` values are removed so current defaults apply.

## Creating a custom theme (practical)

1. Create file in custom themes dir, e.g. `~/.omp/agent/themes/my-theme.json`.
2. Include `name`, optional `vars`, and **all required** `colors` tokens.
3. Optionally include `symbols` and `export`.
4. Select the theme in Settings (`Appearance -> Dark Theme` or `Appearance -> Light Theme`) depending on which auto slot you want.

Minimal skeleton:

```json
{
	"name": "my-theme",
	"vars": {
		"accent": "#7aa2f7",
		"muted": 244
	},
	"colors": {
		"accent": "accent",
		"border": "#4c566a",
		"borderAccent": "accent",
		"borderMuted": "muted",
		"success": "#9ece6a",
		"error": "#f7768e",
		"warning": "#e0af68",
		"muted": "muted",
		"dim": 240,
		"text": "",
		"thinkingText": "muted",

		"selectedBg": "#2a2f45",
		"userMessageBg": "#1f2335",
		"userMessageText": "",
		"customMessageBg": "#24283b",
		"customMessageText": "",
		"customMessageLabel": "accent",
		"toolPendingBg": "#1f2335",
		"toolSuccessBg": "#1f2d2a",
		"toolErrorBg": "#2d1f2a",
		"toolTitle": "",
		"toolOutput": "muted",

		"mdHeading": "accent",
		"mdLink": "accent",
		"mdLinkUrl": "muted",
		"mdCode": "#c0caf5",
		"mdCodeBlock": "#c0caf5",
		"mdCodeBlockBorder": "muted",
		"mdQuote": "muted",
		"mdQuoteBorder": "muted",
		"mdHr": "muted",
		"mdListBullet": "accent",

		"toolDiffAdded": "#9ece6a",
		"toolDiffRemoved": "#f7768e",
		"toolDiffContext": "muted",

		"syntaxComment": "#565f89",
		"syntaxKeyword": "#bb9af7",
		"syntaxFunction": "#7aa2f7",
		"syntaxVariable": "#c0caf5",
		"syntaxString": "#9ece6a",
		"syntaxNumber": "#ff9e64",
		"syntaxType": "#2ac3de",
		"syntaxOperator": "#89ddff",
		"syntaxPunctuation": "#9aa5ce",

		"thinkingOff": 240,
		"thinkingMinimal": 244,
		"thinkingLow": "#7aa2f7",
		"thinkingMedium": "#2ac3de",
		"thinkingHigh": "#bb9af7",
		"thinkingXhigh": "#f7768e",
		"thinkingMax": "#ff007c",

		"bashMode": "#2ac3de",
		"pythonMode": "#bb9af7",
		"btwMode": "#7aa2f7",

		"statusLineBg": "#16161e",
		"statusLineSep": 240,
		"statusLineModel": "#bb9af7",
		"statusLinePath": "#7aa2f7",
		"statusLineGitClean": "#9ece6a",
		"statusLineGitDirty": "#e0af68",
		"statusLineContext": "#2ac3de",
		"statusLineSpend": "#7dcfff",
		"statusLineStaged": "#9ece6a",
		"statusLineDirty": "#e0af68",
		"statusLineUntracked": "#f7768e",
		"statusLineOutput": "#c0caf5",
		"statusLineCost": "#ff9e64",
		"statusLineSubagents": "#bb9af7"
	}
}
```

## Testing custom themes

Use this workflow:

1. Start interactive mode (watcher enabled from startup).
2. Open settings and preview theme values (live `previewTheme`).
3. For custom theme files, edit the JSON while running and confirm auto-reload on save.
4. Exercise critical surfaces:
   - markdown rendering
   - tool blocks (pending/success/error)
   - diff rendering (added/removed/context)
   - status line readability
   - thinking level border changes
   - bash/python mode border colors
5. Validate both symbol presets if your theme depends on glyph width/appearance.

## Real constraints and caveats

- See [Required and optional color tokens](#required-and-optional-color-tokens) for the exceptions and their defaults.
- `export` and `symbols` are optional.
- `$schema` in theme JSON is informational; custom-theme runtime validation is `validateThemeJson()` in `packages/tui/src/theme/schema.ts`.
- `setTheme` failure falls back to `dark`; `previewTheme` failure does not replace current theme.
- File watcher reload errors or temporary missing files keep the current loaded theme until a successful reload or explicit theme switch.
