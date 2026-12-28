import { combine, effect, register, type Setting } from "../config/registry";
import type { Settings } from "../config/settings";
import type { ThemePreferences } from "../ui/theme/service";
import { MOTION_MODES, MOTION_PRESETS } from "../config/motion-presets";
import { MAGIC_KEYWORDS, type MagicKeywordId } from "./magic-keywords";
import { TREE_FILTER_MODES } from "./view-model/overlays/tree-selector";
import { DEFAULT_USAGE_ITEMS, USAGE_ITEMS, type UsageItem } from "./view-model/overlays/usage-row";
import {
	COMPOSER_BAR_ITEMS,
	CONTEXT_LINE_MODE_VALUES,
	CUSTOM_STATUS_LINE_DEFAULTS,
	DEFAULT_COMPOSER_BAR,
	STATUS_LINE_PRESET_VALUES,
	STATUS_LINE_SEGMENT_IDS,
	STATUS_LINE_SEPARATOR_VALUES,
} from "../config/status-line-schema";
import { WORD_COMPLETION_METHODS } from "./view-model/prompt/word-completion";
import { DEFAULT_MAX_FPS, parseMaxFps } from "../config/frame-rate";
import { parseSpinnerInterval } from "../config/spinner-interval";
import { formatKeyHint, formatKeyHints } from "../ui/keys/hints";
import { setTightLayout } from "../ui/styles/terminal-padding";
import { setColorBlindMode, setSymbolPreset, setThemeSlot } from "../ui/theme/service";
import {
	DEFAULT_INLINE_IMAGE_COLUMNS,
	DEFAULT_INLINE_IMAGE_ROWS,
	setInlineImageLimits,
} from "../ui/transcript/messages/image";

const EMPTY_UNKNOWN_RECORD: Record<string, unknown> = {};

// ────────────────────────────────────────────────────────────────────────
// General settings (no UI)
// ────────────────────────────────────────────────────────────────────────
export const cfgSetupVersion = register({ id: "setupVersion", type: "number", default: 0 });

export const cfgAutoResume = register({
	id: "autoResume",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Auto Resume",
		description:
			"Automatically resume the most recent session in the current directory. If its model cannot be restored and model fallback is disabled, interactive startup warns and starts a new session without the saved history",
	},
});

export const cfgGitEnabled = register({
	id: "git.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Git",
		label: "Enable Git Integration",
		description: "Show git branch, status, and PR information in the TUI and watch repository metadata.",
	},
});

/** Whether a cwd outside any repository adopts its single direct-child checkout as the active repo. */
export const cfgGitChildRepoDiscovery = register({
	id: "git.childRepoDiscovery",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Git",
		label: "Discover Child Repository",
		description:
			"Outside a repository, scan direct child directories and adopt a single child checkout for the status line, git/PR lookup, and prompt context.",
	},
});

// ────────────────────────────────────────────────────────────────────────
// Appearance
// ────────────────────────────────────────────────────────────────────────

// Theme
export const cfgThemeDark = register({
	id: "theme.dark",
	prepaint: true,
	type: "string",
	default: "titanium",
	ui: {
		tab: "appearance",
		group: "Theme",
		label: "Dark Theme",
		description: "Theme used when the terminal has a dark background",
		options: "runtime",
	},
});
effect(cfgThemeDark, name => setThemeSlot("dark", name));

export const cfgThemeLight = register({
	id: "theme.light",
	prepaint: true,
	type: "string",
	default: "light",
	ui: {
		tab: "appearance",
		group: "Theme",
		label: "Light Theme",
		description: "Theme used when the terminal has a light background",
		options: "runtime",
	},
});
effect(cfgThemeLight, name => setThemeSlot("light", name));

export const cfgSymbolPreset = register({
	id: "symbolPreset",
	prepaint: true,
	type: "enum",
	values: ["unicode", "nerd", "ascii"] as const,
	default: "unicode",
	ui: {
		tab: "appearance",
		group: "Theme",
		label: "Symbol Preset",
		description: "Glyph set for icons and symbols (Unicode, Nerd Font, or ASCII)",
		options: [
			{ value: "unicode", label: "Unicode", description: "Standard symbols (default)" },
			{
				value: "nerd",
				label: "Nerd Font",
				description: "Requires a Nerd Font, or a Glyph Protocol terminal (icons ship in-band)",
			},
			{ value: "ascii", label: "ASCII", description: "Maximum compatibility" },
		],
	},
});
effect(cfgSymbolPreset, setSymbolPreset);

export const cfgColorBlindMode = register({
	id: "colorBlindMode",
	prepaint: true,
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Theme",
		label: "Color-Blind Mode",
		description: "Use blue instead of green for diff additions",
	},
});
effect(cfgColorBlindMode, setColorBlindMode);

/** The theme preferences `settings` holds, for standalone commands that start the theme themselves. */
export function themePreferences(settings: Settings): ThemePreferences {
	return {
		symbolPreset: cfgSymbolPreset.get(settings),
		colorBlindMode: cfgColorBlindMode.get(settings),
		dark: cfgThemeDark.get(settings),
		light: cfgThemeLight.get(settings),
	};
}

// Composer
export const cfgComposerShape = register({
	id: "composer.shape",
	prepaint: true,
	type: "string",
	default: "band",
	ui: {
		tab: "appearance",
		group: "Composer",
		label: "Composer Shape",
		description: "Visual layout of the input editor and status line",
		options: "runtime",
	},
});

export const cfgComposerTokenRate = register({
	id: "composer.tokenRate",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Composer",
		label: "Generation Rate",
		description:
			"Show a live generation tok/s readout: on the working row next to the session title, or in the native composer bar right after the thinking level, where the last reading stays between turns. Estimated from streamed deltas and corrected by the provider's billed output count as each message completes.",
	},
});

export const cfgComposerProviderIcon = register({
	id: "composer.providerIcon",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Composer",
		label: "Provider Icon",
		description:
			"In the native composer bar, lead the model name with the provider's icon: the one set in the /model hub (`providerIcons` in models.yml), else Tern's logo for it.",
	},
});

export const cfgComposerBar = register({
	id: "composer.bar",
	type: "array",
	default: [...DEFAULT_COMPOSER_BAR],
	items: { values: COMPOSER_BAR_ITEMS, label: "composer bar item" },
	ui: {
		tab: "appearance",
		group: "Composer",
		label: "Composer Bar",
		description:
			"What the native composer bar (Tern's) shows beside the model, effort and Send. The folder, branch and pull request keep their place before the rest and the cost its place after them; the rest show left to right in this order, and when the bar is too narrow, the last ones go first",
		options: [
			{ value: "mode", label: "Mode", description: "Plan, a goal and its budget, a loop and its limit" },
			{ value: "path", label: "Folder", description: "Where the session works; click to move it" },
			{ value: "git", label: "Branch", description: "The branch and what changed" },
			{ value: "pr", label: "Pull request", description: "The branch's pull request" },
			{ value: "cost", label: "Cost", description: "What the session spent" },
			{ value: "usage", label: "Plan usage", description: "Your subscription's limits" },
			{ value: "tree", label: "Session tree", description: "Where you are when off the latest turn" },
			{ value: "cache", label: "Prompt cache", description: "Whether the next message reads from cache" },
			{ value: "cache_hit", label: "Cache hit rate" },
			{ value: "cache_read", label: "Cache reads" },
			{ value: "cache_write", label: "Cache writes" },
			{ value: "token_total", label: "Tokens" },
			{ value: "token_in", label: "Input tokens" },
			{ value: "token_out", label: "Output tokens" },
			{ value: "time_spent", label: "Time spent", description: "How long the agent worked" },
			{ value: "time", label: "Clock" },
			{ value: "status", label: "Extension status", description: "What extensions report, as one item" },
			{ value: "collab", label: "Collab", description: "Who shares the session" },
			{ value: "stream", label: "Stream", description: "Viewers of a streamed session" },
			{ value: "hostname", label: "Host" },
			{ value: "session", label: "Session ID" },
		],
		ordered: true,
	},
});

// Status line
export const cfgStatusLinePreset = register({
	id: "statusLine.preset",
	type: "enum",
	values: STATUS_LINE_PRESET_VALUES,
	default: "default",
	ui: {
		tab: "appearance",
		group: "Status Line",
		label: "Status Line Preset",
		description: "Pre-built status line configurations",
		options: [
			{ value: "default", label: "Default", description: "Model, path, git, context, tokens, cost" },
			{ value: "minimal", label: "Minimal", description: "Path and git only" },
			{ value: "compact", label: "Compact", description: "Model, git, cost, context" },
			{ value: "full", label: "Full", description: "All segments including time" },
			{ value: "nerd", label: "Nerd", description: "Maximum info with Nerd Font icons" },
			{ value: "ascii", label: "ASCII", description: "No special characters" },
			{ value: "custom", label: "Custom", description: "User-defined segments" },
		],
	},
});

export const cfgStatusLineSeparator = register({
	id: "statusLine.separator",
	type: "enum",
	values: STATUS_LINE_SEPARATOR_VALUES,
	default: "powerline-thin",
	ui: {
		tab: "appearance",
		group: "Status Line",
		label: "Status Line Separator",
		description:
			"Style of separators between segments. Plain layouts (bottom bar, rule chip) draw the powerline styles as a dot",
		options: [
			{ value: "powerline", label: "Powerline", description: "Solid arrows (Nerd Font)" },
			{ value: "powerline-thin", label: "Thin chevron", description: "Thin arrows (Nerd Font)" },
			{ value: "slash", label: "Slash", description: "Forward slashes" },
			{ value: "pipe", label: "Pipe", description: "Vertical pipes" },
			{ value: "block", label: "Block", description: "Solid blocks" },
			{ value: "none", label: "None", description: "Space only" },
			{ value: "ascii", label: "ASCII", description: "Greater-than signs" },
		],
	},
});

export const cfgStatusLineContextLine = register({
	id: "statusLine.contextLine",
	type: "enum",
	values: CONTEXT_LINE_MODE_VALUES,
	default: "embedded",
	ui: {
		tab: "appearance",
		group: "Status Line",
		label: "Context-Reactive Line",
		description: "How the line between the left and right segments reflects context usage (box composer only)",
		options: [
			{ value: "off", label: "Off", description: "Solid accent line, no context feedback" },
			{
				value: "percentage",
				label: "Percentage",
				description: "Used portion in accent color, remainder dimmed",
			},
			{
				value: "annotated",
				label: "Annotated",
				description: "Percentage plus ticks at the speculative and auto-compaction boundaries",
			},
			{
				value: "embedded",
				label: "Embedded",
				description: "Annotated line with the context percentage and window embedded in the gauge",
			},
		],
	},
});

export const cfgStatusLineSessionAccent = register({
	id: "statusLine.sessionAccent",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Status Line",
		label: "Session Accent",
		description: "Use the session name color for the editor border and status line gap",
	},
});

export const cfgStatusLineTransparent = register({
	id: "statusLine.transparent",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Status Line",
		label: "Transparent Status Line",
		description:
			"Use the terminal's default background for the status line instead of the theme's `statusLineBg`. Powerline end caps are dropped because they need a contrasting fill to bridge into the surrounding terminal.",
	},
});

export const cfgStatusLineCompactThinkingLevel = register({
	id: "statusLine.compactThinkingLevel",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Status Line",
		label: "Compact Thinking Level",
		description:
			"Show the thinking level as a single icon on the model name instead of a separate ` · <level>` suffix; in Tern's composer, as the model chip's icon instead of a separate chip (click the icon to cycle it).",
	},
});

export const cfgStatusLineShowHookStatus = register({
	id: "statusLine.showHookStatus",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Status Line",
		label: "Show Hook Status",
		description: "Display hook status messages below the status line",
	},
});

export const cfgStatusLineLeftSegments = register({
	id: "statusLine.leftSegments",
	type: "array",
	default: CUSTOM_STATUS_LINE_DEFAULTS.left,
	items: { values: STATUS_LINE_SEGMENT_IDS, label: "status line segment" },
});

export const cfgStatusLineRightSegments = register({
	id: "statusLine.rightSegments",
	type: "array",
	default: CUSTOM_STATUS_LINE_DEFAULTS.right,
	items: { values: STATUS_LINE_SEGMENT_IDS, label: "status line segment" },
});

export const cfgStatusLineSegmentOptions = register({
	id: "statusLine.segmentOptions",
	type: "record",
	default: EMPTY_UNKNOWN_RECORD,
});

// Images and terminal
export const cfgTerminalShowImages = register({
	id: "terminal.showImages",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Images",
		label: "Show Inline Images",
		description: "Render images inline in the terminal",
		condition: "hasImageProtocol",
	},
});

export const cfgImagesEvictionStep = register({
	id: "images.evictionStep",
	type: "number",
	default: 25,
	ui: {
		tab: "appearance",
		group: "Images",
		label: "Image and Audio Eviction Step",
		description:
			"When a conversation holds more images, image bytes or decoded audio than the provider accepts, drop the oldest ones in steps of this percent of the limit. Larger steps drop more at once but rewrite the cached prompt less often; 0 drops exactly what is over, which breaks the prompt cache on every new image or recording past the limit.",
		options: [
			{
				value: "0",
				label: "0%",
				description: "Drop exactly what is over; a cache break per new image or recording",
			},
			{ value: "10", label: "10%", description: "Small steps" },
			{ value: "25", label: "25%", description: "Default" },
			{ value: "50", label: "50%", description: "Large steps; fewest cache breaks" },
		],
	},
});

export const cfgImagesNoAutoResize = register({
	id: "images.noAutoResize",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Images",
		label: "Keep Original Image Size",
		description:
			"Stop resizing large images to 1568px max for model compatibility: attached and @file images keep their original size, which a provider may reject. Images from extension before_agent_start payloads and custom messages stay capped either way. Images that extension context hooks add are not resized, except WebP a model cannot decode, which is re-encoded at full size when on.",
	},
});

export const cfgImagesBlockImages = register({
	id: "images.blockImages",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Images",
		label: "Block Images",
		description: "Prevent images from being sent to LLM providers",
	},
});

/** The width limit for transcript images, in columns. */
export const cfgTuiMaxInlineImageColumns = register({
	id: "tui.maxInlineImageColumns",
	type: "number",
	default: DEFAULT_INLINE_IMAGE_COLUMNS,
	description: `Maximum width in terminal columns for inline images (default ${DEFAULT_INLINE_IMAGE_COLUMNS}). Set to 0 for unlimited (bounded only by terminal width).`,
});

/** The height limit for transcript images, in rows. */
export const cfgTuiMaxInlineImageRows = register({
	id: "tui.maxInlineImageRows",
	type: "number",
	default: DEFAULT_INLINE_IMAGE_ROWS,
	description: `Maximum height in terminal rows for inline images (default ${DEFAULT_INLINE_IMAGE_ROWS}). Set to 0 to use only the viewport-based limit (60% of terminal height).`,
});

effect(combine({ columns: cfgTuiMaxInlineImageColumns, rows: cfgTuiMaxInlineImageRows }), setInlineImageLimits);

export const cfgTuiMaxInlineImages = register({
	id: "tui.maxInlineImages",
	type: "number",
	default: 8,
	description:
		"Maximum number of inline images kept as live terminal graphics (default 8). Older images fall back to a text placeholder via a full redraw once the limit is exceeded. Set to 0 to keep every image (no limit). Terminals using the iTerm2 image protocol always keep every image.",
});

export const cfgTuiResizeScrollback = register({
	id: "tui.resizeScrollback",
	prepaint: true,
	type: "enum",
	values: ["append", "rebuild", "preserve"] as const,
	default: "rebuild",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Resize Scrollback",
		description: "How a settled terminal resize refreshes transcript rows retained in terminal scrollback",
		options: [
			{
				value: "append",
				label: "Append",
				description: "Replay the transcript at the new width below retained history",
			},
			{
				value: "rebuild",
				label: "Rebuild",
				description: "Erase all terminal scrollback, then replay one current-width transcript",
			},
			{
				value: "preserve",
				label: "Preserve",
				description: "Repaint only the viewport and keep history wrapped at its old width",
			},
		],
	},
});

export const cfgTuiScreen = register({
	id: "tui.screen",
	prepaint: true,
	type: "enum",
	values: ["inline", "fullscreen"] as const,
	default: "inline",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Screen",
		get description() {
			const shift = formatKeyHint("shift");
			return `Where the session draws in a plain terminal (Tern draws its own): inline keeps the transcript in terminal scrollback; fullscreen uses the alternate screen with the composer pinned to the bottom and the transcript scrolled in omp (PgUp/PgDn, Ctrl+Home/Ctrl+End, mouse wheel), written to the terminal on exit unless Fullscreen Exit Transcript is off. Drag to select text; double-click selects a word, triple-click a line. ${shift}+drag (Option+drag in iTerm2) bypasses omp selection`;
		},
		options: [
			{
				value: "inline",
				label: "Inline",
				description: "Draw below the shell prompt; settled output goes into terminal scrollback",
			},
			{
				value: "fullscreen",
				label: "Fullscreen",
				description: "Alternate screen, composer pinned to the bottom, transcript scrolled in omp",
			},
		],
	},
});

export const cfgTuiCopyOnSelect = register({
	id: "tui.copyOnSelect",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Fullscreen Copy on Select",
		description: "Copy a fullscreen text selection on release (default true).",
	},
});

export const cfgTuiWheelLines = register({
	id: "tui.wheelLines",
	type: "number",
	default: 0,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Fullscreen Wheel Lines",
		description: "Fullscreen wheel rows per report; zero follows gesture velocity.",
	},
});

export const cfgTuiFullscreenMouse = register({
	id: "tui.fullscreenMouse",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Fullscreen Mouse",
		description:
			"Use the mouse for transcript selection, scrollbar and wheel. Off leaves selection to the terminal; use keyboard scrolling instead.",
	},
});

export const cfgTuiExitTranscript = register({
	id: "tui.exitTranscript",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Fullscreen Exit Transcript",
		description:
			"Write the transcript to the normal screen on exit. Off restores the original screen without appending it.",
	},
});

export const cfgTuiScrollbar = register({
	id: "tui.scrollbar",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Fullscreen Scrollbar",
		description: "Show the fullscreen scrollbar when there is overflow (default true).",
	},
});

export const cfgTerminalShowProgress = register({
	id: "terminal.showProgress",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Native Terminal Progress",
		description:
			"Emit OSC 9;4 indeterminate progress while the agent or context maintenance is running (always on in Tern)",
	},
});

export const cfgTerminalProgramStatus = register({
	id: "terminal.programStatus",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Program Status (OSC 7501)",
		description:
			"Report over OSC 7501 whether the agent is working and on what, waiting on you, done, or failed, and which background jobs run, for terminal tab indicators and agent inboxes",
	},
});

export const cfgTuiTextSizing = register({
	id: "tui.textSizing",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Large Headings (Kitty)",
		description:
			"Render Markdown H1 headings at 2x scale using Kitty's OSC 66 text-sizing protocol. Only takes effect on Kitty terminals; ignored everywhere else. Off by default.",
	},
});

export const cfgTuiColorfulMarkdown = register({
	id: "tui.colorfulMarkdown",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Colorful Markdown",
		description:
			"Color headings by level, bold and italic text, inline code, and table headers from the theme's ANSI palette. Off uses one heading color and plain bold/italic.",
	},
});

export const cfgTuiRenderMermaid = register({
	id: "tui.renderMermaid",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Render Mermaid Diagrams",
		description: "Render Mermaid fenced code blocks as ASCII diagrams",
	},
});

export const cfgTuiCodeFrame = register({
	id: "tui.codeFrame",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Frame Code Blocks",
		description:
			"Draw code blocks between a dashed hairline carrying the language and a bare one, instead of literal ``` rows (indented blocks included). Selecting the code rows copies the same text; selecting the whole block copies the hairlines, not ``` fences. Plain terminal only; the native view ignores it.",
	},
});

export const cfgTuiRenderSvg = register({
	id: "tui.renderSvg",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Render SVG Figures",
		description:
			"Invite the agent to draw diagrams and charts as SVG, rendered inline as images on terminals that show graphics",
	},
});

export const cfgTuiRenderEmbeds = register({
	id: "tui.renderEmbeds",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Render Embedded Images and Pages",
		description:
			"Invite the agent to show pictures with <img> and web pages with <iframe>, loading them (remote addresses included) to draw inline on terminals that show graphics",
	},
});

export const cfgTuiAutoGraph = register({
	id: "tui.autoGraph",
	type: "enum",
	values: ["auto", "smart", "always", "off"] as const,
	default: "auto",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Auto-Graph Tables",
		description:
			"Draw a chart under numeric tables in the agent's answers, in your theme's colors, on terminals that show graphics",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Smart when the judge role resolves to a native TypeSafe jev model, else Always",
			},
			{
				value: "smart",
				label: "Smart",
				description:
					"The judge model refines each chart: kind, columns, row names and grouping, scales, which way is better, and its title",
			},
			{
				value: "always",
				label: "Always",
				description: "Chart every table that reads as numeric, using the built-in best guess",
			},
			{ value: "off", label: "Off", description: "Leave tables as tables" },
		],
	},
});

export const cfgTuiReactions = register({
	id: "tui.reactions",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Agent Reactions",
		description: "Invite the agent to react to your message with an emoji badge on its bubble",
	},
});

export const cfgTuiCodexResetFireworks = register({
	id: "tui.codexResetFireworks",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Codex Reset Fireworks",
		get description() {
			return `Celebrate unscheduled Codex weekly usage resets and newly banked saved resets with a top-third fireworks overlay that remains until ${formatKeyHint("escape")}`;
		},
	},
});

export const cfgTuiTitleState = register({
	id: "tui.titleState",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Terminal Title Run State",
		description:
			"Show the agent run state in the terminal title's separator — an animated spinner while working (a static ':' under WSL and VS Code), '>' when it's your turn, '!' when the agent is waiting on you. Left out in terminals that show the run state themselves over OSC 7501",
	},
});

export const cfgTuiTitlePrefix = register({
	id: "tui.titlePrefix",
	type: "string",
	default: "",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Terminal Title Prefix",
		description:
			"Text put before omp's terminal title (e.g. an emoji per profile, '🔵 π > project'); empty for none. An extension's own title is shown as is",
	},
});

export const cfgTuiTitleSpinner = register({
	id: "tui.titleSpinner",
	type: "enum",
	values: ["braille", "centered", "pulse", "dots", "line"] as const,
	default: "centered",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Terminal Title Spinner",
		description:
			"Glyph set for the working-state spinner in the terminal title — centered braille sweep, classic braille sweep, filling moon, single-dot cycle, or ASCII-safe line",
		options: [
			{
				value: "centered",
				label: "Centered",
				description: "Three-dot ⠙⠸⢰⣠ snake around the full cell, centered on the title (default)",
			},
			{ value: "braille", label: "Braille", description: "Classic ⠋⠙⠹ sweep, sitting high beside the title" },
			{ value: "pulse", label: "Pulse", description: "Moon filling ○◑● then emptying" },
			{ value: "dots", label: "Dots", description: "Single braille dots cycling" },
			{ value: "line", label: "Line", description: "ASCII - \\ | / for fonts without braille coverage" },
		],
	},
});

export const cfgTuiSpinnerInterval = register({
	id: "tui.spinnerInterval",
	type: "number",
	// Unset follows `tui.motion`; any value set (file, flag, env) wins over the preset.
	default: undefined,
	env: "PI_SPINNER_INTERVAL",
	validate: raw => {
		if (raw !== undefined && raw !== null) parseSpinnerInterval(raw);
	},
	normalize: parseSpinnerInterval,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Spinner Interval (ms)",
		description:
			"Milliseconds between frames of every spinner, the terminal title included; 0 shows static glyphs. Unset follows Motion",
		options: [
			{ value: "0", label: "Static", description: "No animation" },
			{ value: "80", label: "80 ms", description: "12.5 frames/s" },
			{ value: "250", label: "250 ms", description: "4 frames/s" },
			{ value: "1000", label: "1 s", description: "1 frame/s" },
		],
	},
});

export const cfgTuiMaxFps = register({
	id: "tui.maxFps",
	type: "number",
	default: DEFAULT_MAX_FPS,
	env: "PI_MAX_FPS",
	validate: raw => {
		if (raw !== undefined && raw !== null) parseMaxFps(raw);
	},
	normalize: parseMaxFps,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Max Frames Per Second",
		description:
			"Ceiling on how often the TUI repaints, streaming text included. Keystroke echo keeps 30 fps, so the pane you type in stays responsive",
		options: [
			{ value: "30", label: "30 fps", description: "Default" },
			{ value: "15", label: "15 fps" },
			{ value: "4", label: "4 fps", description: "Quiet, for many panes" },
			{ value: "1", label: "1 fps", description: "Minimum" },
		],
	},
});

export const cfgTuiShowLinkUrl = register({
	id: "tui.showLinkUrl",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Link URLs",
		description:
			"Show the target URL in parentheses after named markdown links; off only hides it where terminal hyperlinks make the label clickable",
	},
});

export const cfgTuiHyperlinks = register({
	id: "tui.hyperlinks",
	type: "enum",
	values: ["off", "auto", "always"] as const,
	default: "auto",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Terminal Hyperlinks",
		description:
			"Wrap paths and URLs in OSC 8 hyperlinks for terminal-native click-to-open (auto: detect support; off: never; always: unconditional)",
	},
});

export const cfgTuiMouse = register({
	id: "tui.mouse",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Mouse Click-to-Focus",
		get description() {
			const shift = formatKeyHint("shift");
			return `Capture mouse clicks in the main session so live subagent cards and HUD rows focus on click, with a hover highlight on the target, and clicks on extension-owned links reach their extension (the link-hint key picks them without the mouse). Native text selection becomes ${shift}+drag while on, and in inline mode mouse capture stops native wheel scrolling — the terminal reports wheel ticks to omp instead — so scroll with the terminal's keyboard scrollback keys, or turn this off`;
		},
	},
});

/** Whether terminal output removes a cell of horizontal padding on each side. */
export const cfgTuiTight = register({
	id: "tui.tight",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Tight Layout",
		description:
			"Remove the standard one-cell horizontal inset from terminal output; message bubbles and tool frames keep their padding",
	},
});

effect(cfgTuiTight, setTightLayout);

export const cfgDisplayShimmer = register({
	id: "display.shimmer",
	type: "enum",
	values: ["classic", "kitt", "disabled"] as const,
	default: "classic",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Shimmer",
		description: "Animation style for working/loading messages; off under reduced or no Motion",
		options: [
			{ value: "classic", label: "Classic", description: "Soft cosine wave sweeping across the text" },
			{ value: "kitt", label: "KITT Scanner", description: "Knight Rider 1982 red light bouncing left-right" },
			{ value: "disabled", label: "Disabled", description: "No animation; static muted text" },
		],
	},
});

export const cfgTuiMotion = register({
	id: "tui.motion",
	type: "enum",
	values: MOTION_MODES,
	default: "full",
	env: "PI_MOTION",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Motion",
		description:
			"One switch over spinners, shimmer, decorative blink/fade, and the setup and startup splash. Streaming text is unaffected (see Max Frames Per Second). A spinner interval you set still wins",
		options: [
			{ value: "full", label: "Full", description: "Every animation at its own setting (default)" },
			{
				value: "reduced",
				label: "Reduced",
				description: "Spinners at 250 ms, no shimmer, no blink/fade, no setup splash or outro",
			},
			{
				value: "none",
				label: "None",
				description: "Static spinners and title, no shimmer, no blink/fade, no setup splash or outro",
			},
		],
	},
});

/** Effective animation settings: `tui.motion`'s preset under the user's own spinner interval and shimmer. */
export const cfgMotionResolved = combine(
	{ mode: cfgTuiMotion, spinnerInterval: cfgTuiSpinnerInterval, shimmer: cfgDisplayShimmer },
	({ mode, spinnerInterval, shimmer }) => {
		const preset = MOTION_PRESETS[mode];
		return {
			spinnerInterval: spinnerInterval ?? preset.spinnerInterval,
			titleSpinnerInterval: spinnerInterval ?? preset.titleSpinnerInterval,
			shimmer: preset.effects ? shimmer : ("disabled" as const),
			effects: preset.effects,
		};
	},
);

export const cfgDisplayPinnedAgents = register({
	id: "display.pinnedAgents",
	type: "enum",
	values: ["off", "collapsed", "full"] as const,
	default: "collapsed",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Pinned Agents",
		description:
			"Pinned live-agent jump list above the editor (off hides it; collapsed shows a few rows with an expander; full lists all)",
		options: [
			{ value: "off", label: "Off", description: "Hide the pinned jump list" },
			{ value: "collapsed", label: "Collapsed", description: "Show a few rows with an expander" },
			{ value: "full", label: "Full", description: "Always list every live agent" },
		],
	},
});

export const cfgDisplaySubagentLivePreview = register({
	id: "display.subagentLivePreview",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Subagent Live Preview",
		description: "Show each pinned subagent's current (or most recent) tool call beneath its row",
	},
});

export const cfgDisplaySmoothStreaming = register({
	id: "display.smoothStreaming",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Smooth Streaming",
		description:
			"Reveal assistant text and streamed tool input smoothly while chunks arrive (Tern types assistant text out itself)",
	},
});

/** How the transcript shows model-initiated tool calls, in `app.tools.toggleVisibility` cycle order. */
export const TOOL_ACTIVITY_MODES = ["detailed", "concise", "hidden"] as const;

export const cfgDisplayToolActivity = register({
	id: "display.toolActivity",
	type: "enum",
	values: TOOL_ACTIVITY_MODES,
	default: "detailed",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Tool Activity",
		description:
			"How model-initiated tool calls show in the transcript (concise draws one status row per call; the tool-output toggle opens the full card)",
		options: [
			{ value: "detailed", label: "Detailed", description: "Full tool cards with arguments and output previews" },
			{
				value: "concise",
				label: "Concise",
				description: "One row per call: time, status, tool and intent; no arguments or output",
			},
			{ value: "hidden", label: "Hidden", description: "Hide tool calls and results from the transcript" },
		],
	},
});

/** {@link cfgDisplayToolActivity}'s value. */
export type ToolActivityMode = (typeof TOOL_ACTIVITY_MODES)[number];

export const cfgDisplayUsageEnabled = register({
	id: "display.usage.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Usage Lines",
		description: "Show usage under assistant replies; Usage Items picks what they hold",
	},
});

export const cfgDisplayUsageItems = register({
	id: "display.usage.items",
	type: "array",
	default: DEFAULT_USAGE_ITEMS,
	items: { values: USAGE_ITEMS, label: "usage item" },
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Usage Items",
		description:
			"Turn items draw one line under the answer that ends a turn; request items draw a row under each request",
		condition: "usageLinesShown",
		options: [
			{ value: "turn.time", label: "Turn time", description: "Prompt to yield, tool calls included" },
			{ value: "turn.tokens", label: "Turn tokens", description: "Prompt and output tokens of every request" },
			{ value: "turn.cost", label: "Turn cost" },
			{ value: "request.stamp", label: "Request time", description: "When the request finished" },
			{ value: "request.delta", label: "Request delta", description: "Prompt to this request (Δ)" },
			{ value: "request.duration", label: "Request duration", description: "How long this API call took" },
			{ value: "request.input", label: "Request input", description: "Prompt tokens, cache writes included" },
			{ value: "request.output", label: "Request output" },
			{ value: "request.cache", label: "Request cache", description: "Cache-read tokens" },
			{ value: "request.ttft", label: "Request TTFT", description: "Time to first token" },
			{ value: "request.rate", label: "Request speed", description: "Output tokens per second" },
			{ value: "request.cost", label: "Request cost", description: "What this API call cost" },
		],
	},
});

/** The usage facts replies show: {@link cfgDisplayUsageItems}, none while usage lines are off. */
export function usageItems(settings: Settings): ReadonlySet<UsageItem> {
	return new Set(cfgDisplayUsageEnabled.get(settings) ? cfgDisplayUsageItems.get(settings) : []);
}

export const cfgDisplayStepSummaries = register({
	id: "display.stepSummaries",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Step Summaries",
		description:
			"Caption each tool-calling step in plain English above its usage row; a step of reads folded into a read group has no row of its own and stays uncaptioned. Each caption sends a small request to the tiny role's model, which may be another provider unless models.offline is on. The request carries the step's text and its tool calls and results, but not your request or the model's thinking.",
		condition: "requestUsageShown",
	},
});

export const cfgDisplayCacheMissMarker = register({
	id: "display.cacheMissMarker",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Cache Miss Marker",
		description: "Show a divider after an assistant turn whose request lost (missed) the prompt cache",
	},
});

export const cfgDisplayRequestStatusDelaySeconds = register({
	id: "display.requestStatusDelaySeconds",
	type: "number",
	default: 60,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Request Status Delay",
		description:
			"Seconds a reply may show no progress before a line under it explains what its provider request is doing (waiting, retrying, or receiving no data)",
		options: [
			{ value: "20", label: "20 seconds" },
			{ value: "30", label: "30 seconds" },
			{ value: "60", label: "1 minute" },
			{ value: "120", label: "2 minutes" },
			{ value: "300", label: "5 minutes" },
		],
	},
});

export const cfgDisplayShellVisualization = register({
	id: "display.shellVisualization",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Shell Visualization",
		description: "Show bash commands as an interactive execution visualization instead of plain shell commands",
	},
});

export const cfgDisplayAdvisorCollapsedLines = register({
	id: "display.advisorCollapsedLines",
	type: "number",
	default: 0,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Advisor Collapsed Lines",
		description:
			"Maximum note lines a collapsed advisor card shows below its header (0 keeps the full preview; expand with the tool-output toggle)",
		options: [
			{ value: "0", label: "No limit", description: "Default." },
			{ value: "1", label: "1 line" },
			{ value: "2", label: "2 lines" },
			{ value: "3", label: "3 lines" },
			{ value: "5", label: "5 lines" },
		],
	},
});

export const cfgDisplayCollapseCompacted = register({
	id: "display.collapseCompacted",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Collapse Compacted History",
		description: "Collapse earlier history behind the summary divider. Turn off to show previous messages inline.",
	},
});

export const cfgDisplayCompactionHistoryLimit = register({
	id: "display.compactionHistoryLimit",
	type: "number",
	default: 0,
	validate: value => {
		if (value == null) return;
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
			throw new Error("display.compactionHistoryLimit must be a non-negative integer");
		}
	},
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Compaction History Limit",
		description:
			"When Collapse Compacted History is off, show up to N recent compactions. Any positive limit stops at the last /clear, even with fewer compactions. 0 shows all history.",
		options: [
			{ value: "0", label: "No limit", description: "Show full inline history, including messages before /clear." },
			{ value: "1", label: "1 compaction" },
			{ value: "2", label: "2 compactions" },
			{ value: "3", label: "3 compactions" },
			{ value: "5", label: "5 compactions" },
			{ value: "10", label: "10 compactions" },
		],
	},
});

/** Undefined is the collapsed view. A saved inline limit is dormant until that view is turned off. */
export const cfgInlineHistoryLimit = combine(
	{ collapsed: cfgDisplayCollapseCompacted, limit: cfgDisplayCompactionHistoryLimit },
	({ collapsed, limit }) => (collapsed ? undefined : limit),
);

export const cfgShowHardwareCursor = register({
	id: "showHardwareCursor",
	type: "boolean",
	default: true, // will be computed based on platform if undefined
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Show Hardware Cursor",
		description: "Show terminal cursor for IME support",
	},
});

export const cfgTuiImeSafeCursor = register({
	id: "tui.imeSafeCursor",
	prepaint: true,
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "IME-Safe Prompt Layout",
		description:
			"Move the prompt's bottom border to a separate row so macOS IME preedit cannot displace it. Requires Show Hardware Cursor.",
	},
});

// ────────────────────────────────────────────────────────────────────────
// Interaction
// ────────────────────────────────────────────────────────────────────────

// Conversation flow
export const cfgSteeringMode = register({
	id: "steeringMode",
	type: "enum",
	values: ["all", "one-at-a-time"] as const,
	default: "one-at-a-time",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Steering Mode",
		description: "How to process queued messages while agent is working",
	},
});

export const cfgFollowUpMode = register({
	id: "followUpMode",
	type: "enum",
	values: ["all", "one-at-a-time"] as const,
	default: "one-at-a-time",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Follow-Up Mode",
		description: "How to drain follow-up messages after a turn completes",
	},
});

export const cfgInterruptMode = register({
	id: "interruptMode",
	type: "enum",
	values: ["immediate", "wait"] as const,
	default: "immediate",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Interrupt Mode",
		description: "When steering messages interrupt tool execution",
	},
});

export const cfgBtwInject = register({
	id: "btw.inject",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "/btw Steering Inject",
		description:
			"When /btw gets an actionable request, correction, or preference for the main session, offer a drafted steer in <inject> tags to send with a click or Alt+I (app.btw.inject)",
	},
});

export const cfgBtwTernActions = register({
	id: "btw.ternActions",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "/btw and Aside Tern Actions",
		description:
			"In Tern, let /btw and aside answers open new blocks, tabs, sessions and files when you ask. They never launch a command in them, or type into, move or close blocks",
	},
});

export const cfgSteeringTarget = register({
	id: "steeringTarget",
	type: "enum",
	values: ["steer", "aside"] as const,
	default: "steer",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Steering Target",
		description:
			"What Enter does while the agent works: steer sends the message to the agent; aside answers it right away in the agent's voice, from one side conversation per run, and steers the agent only with requests it must act on (press Enter twice quickly to send straight to the agent)",
	},
});

export const cfgTuiVimMode = register({
	id: "tui.vimMode",
	prepaint: true,
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Vim Editing Mode",
		get description() {
			return `Modal prompt editing. ${formatKeyHint("escape")} leaves Insert mode; Normal mode has hjkl, 0, $, ^, w, b, e, gg, G, counts, x/D/C, dd/yy, p and u; operators take motions or text objects (diw, ca(, dap); v/V start a Visual selection that y copies and d deletes`;
		},
	},
});

export const cfgTuiVimModeDisplay = register({
	id: "tui.vimModeDisplay",
	type: "enum",
	values: ["text", "icon", "none"] as const,
	default: "text",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Vim Mode Indicator",
		description: "How the current Vim mode appears in the status line",
		condition: "vimModeEnabled",
		options: [
			{ value: "text", label: "Text", description: "Full mode name — NORMAL, INSERT, VISUAL, V-LINE, REPLACE" },
			{ value: "icon", label: "Icon", description: "Single compact glyph per mode" },
			{
				value: "none",
				label: "Hidden",
				description: "Do not show the mode; a command being typed still shows with Vim Show Command",
			},
		],
	},
});

export const cfgTuiVimShowCommand = register({
	id: "tui.vimShowCommand",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Vim Show Command",
		description:
			"Show the command being typed in the status line, like Vim's showcmd: 15d before its last d. Shows even when the mode indicator is hidden",
		condition: "vimModeEnabled",
	},
});

export const cfgTuiVimYankToClipboard = register({
	id: "tui.vimYankToClipboard",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Vim Yanks Copy to Clipboard",
		description:
			'Every Vim yank also copies to the system clipboard, as in Vim with clipboard=unnamed. Off: only "+y and "*y do',
		condition: "vimModeEnabled",
	},
});

export const cfgTuiVimStartMode = register({
	id: "tui.vimStartMode",
	type: "enum",
	values: ["insert", "normal"] as const,
	default: "insert",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Vim Start Mode",
		description: "Mode each new prompt starts in: at startup, after each message you send, and in dialog text boxes",
		condition: "vimModeEnabled",
		options: [
			{ value: "insert", label: "Insert", description: "Type right away; Escape for Normal mode" },
			{ value: "normal", label: "Normal", description: "Start on Vim commands; i, a, o and the like to type" },
		],
	},
});

export const cfgLoopMode = register({
	id: "loop.mode",
	type: "enum",
	values: ["prompt", "compact", "reset"] as const,
	default: "prompt",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Loop Mode",
		description: "What happens between /loop iterations before re-submitting the prompt",
		options: [
			{
				value: "prompt",
				label: "Prompt",
				description: "Re-submit the prompt as a follow-up message (current behavior)",
			},
			{
				value: "compact",
				label: "Compact",
				description: "Compact the session context, then re-submit the prompt",
			},
			{ value: "reset", label: "Reset", description: "Start a new session, then re-submit the prompt" },
		],
	},
});

export const cfgLoopConditionTimeoutMs = register({
	id: "loop.conditionTimeoutMs",
	type: "number",
	default: 30_000,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Loop Condition Timeout (ms)",
		description:
			"Max wait for a `/loop --while` / `--until` condition command before treating it as broken and stopping the loop. Set to 0 to wait indefinitely",
		options: [
			{ value: "0", label: "Unlimited" },
			{ value: "10000", label: "10 seconds" },
			{ value: "30000", label: "30 seconds" },
			{ value: "120000", label: "2 minutes" },
		],
	},
});

// Input and startup
export const cfgComposerRecallClearedDrafts = register({
	id: "composer.recallClearedDrafts",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Recall Cleared Drafts",
		get description() {
			return `Keep drafts cleared with ${formatKeyHint("ctrl+c")} in local ${formatKeyHints(["up", "down"])} history until exit; disabling affects future clears`;
		},
	},
});

export const cfgDoubleEscapeAction = register({
	id: "doubleEscapeAction",
	type: "enum",
	values: ["rewind", "tree", "none"] as const,
	default: "rewind",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Double-Escape Action",
		get description() {
			return `What pressing ${formatKeyHint("escape")} twice with an empty editor does: open the transcript rewind selector, open the session tree, or nothing`;
		},
	},
});

export const cfgBareExitOnEmptySession = register({
	id: "input.bareExitOnEmptySession",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Bare Exit on Empty Session",
		description:
			"Submitting exactly `exit`, `quit`, or `q` (any case) before the first message quits instead of prompting the model",
	},
});

export const cfgConfirmExit = register({
	id: "input.confirmExit",
	type: "enum",
	values: ["off", "double", "confirm"] as const,
	default: "off",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Exit Confirmation",
		get description() {
			return `What ${formatKeyHint("ctrl+d")} on an empty editor does before quitting: nothing (quit at once), require a second press within a moment, or ask for confirmation`;
		},
	},
});

export const cfgConfirmClear = register({
	id: "input.confirmClear",
	type: "enum",
	values: ["off", "double", "confirm"] as const,
	default: "off",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Clear Confirmation",
		get description() {
			return `What ${formatKeyHint("ctrl+c")} on a non-empty prompt does before clearing it: nothing (clear at once), require a second press within a moment, or ask for confirmation`;
		},
	},
});

export const cfgConfirmInterrupt = register({
	id: "input.confirmInterrupt",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Confirm Stopping a Turn",
		get description() {
			return `${formatKeyHint("escape")} on a running main-agent turn asks before stopping it; the stop control still stops at once`;
		},
	},
});

export const cfgBareSlashCommands = register({
	id: "input.bareSlashCommands",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Bare Slash Commands",
		description:
			"Submitting exactly a command name without the leading `/` (e.g. `model`, `compact`) runs that slash command; once the session has messages, press Enter twice to confirm",
	},
});

/** Submitted texts that can act as the continue shortcut. */
const CONTINUE_SHORTCUTS: readonly string[] = [".", "c"];

export const cfgContinueShortcuts = register({
	id: "input.continueShortcuts",
	type: "array",
	default: CONTINUE_SHORTCUTS,
	items: { values: CONTINUE_SHORTCUTS, label: "continue shortcut" },
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Continue Shortcuts",
		description:
			"Submitting exactly one of these resumes the agent without sending a message, interrupting a running turn; unselected ones are sent as normal messages",
		options: [
			{ value: ".", label: "." },
			{
				value: "c",
				label: "c",
				description: "Sent as a normal reply while a /guided-goal interview asks questions",
			},
		],
	},
});

/**
 * Whether submitting exactly `text` is a configured continue shortcut. While the agent is
 * `answering` questions (a /guided-goal interview) a letter or digit is a plausible reply,
 * so only punctuation shortcuts apply.
 */
export function isContinueShortcut(settings: Settings, text: string, answering: boolean): boolean {
	if (answering && /[\p{L}\p{N}]/u.test(text)) return false;
	return cfgContinueShortcuts.get(settings).includes(text);
}

export const cfgTreeFilterMode = register({
	id: "treeFilterMode",
	type: "enum",
	values: TREE_FILTER_MODES,
	default: "branches",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Session Tree Filter",
		description: "Default filter mode when opening the session tree",
	},
});

export const cfgAutocompleteMaxVisible = register({
	id: "autocompleteMaxVisible",
	prepaint: true,
	type: "number",
	default: 10,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Autocomplete Items",
		description: "Max visible items in autocomplete dropdown (3-20)",
		options: [
			{ value: "3", label: "3 items" },
			{ value: "5", label: "5 items" },
			{ value: "7", label: "7 items" },
			{ value: "10", label: "10 items" },
			{ value: "15", label: "15 items" },
			{ value: "20", label: "20 items" },
		],
	},
});

export const cfgSpellingTypoDetection = register({
	id: "spelling.typoDetection",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Typo Detection (macOS)",
		description: "Mark misspelled prompt words with the active macOS dictionaries",
		condition: "macOS",
	},
});

export const cfgSpellingAutocomplete = register({
	id: "spelling.autocomplete",
	type: "enum",
	values: WORD_COMPLETION_METHODS,
	default: "auto",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Word Autocomplete",
		get description() {
			return `Show predicted word completions as inline hints: ${formatKeyHint("tab")} accepts with a space, ${formatKeyHint("right")} without`;
		},
		options: [
			{ value: "off", label: "Off", description: "No word completion" },
			{
				value: "auto",
				label: "Auto",
				description: "N-gram (nothing to download)",
			},
			{ value: "ngram", label: "N-gram", description: "Learns your vocabulary from prompt history" },
			{
				value: "smollm",
				label: "SmolLM",
				description: "Small on-device language model blended with N-gram (downloads weights on first use)",
			},
			...(process.platform === "darwin"
				? [{ value: "apple" as const, label: "Apple", description: "macOS dictionary completions" }]
				: []),
		],
	},
});

export const cfgComposerPredictions = register({
	id: "composer.predictions",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Composer Predictions",
		get description() {
			return `After a completed turn, ask the active model to predict your next message and show it as ghost text in the empty composer; ${formatKeyHint("tab")} or ${formatKeyHint("right")} inserts it without sending. Extra usage: every completed turn sends one more billed request over the whole conversation (counted in /stats)`;
		},
	},
});

export const cfgComposerPredictionAlternatives = register({
	id: "composer.predictionAlternatives",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Prediction Alternatives",
		get description() {
			return `Ask for up to four distinct predictions instead of one, most likely first. The ghost text shows the first one your draft matches; after inserting one, press ${formatKeyHint("tab")} again to pick another. The same single request returns a few more output tokens`;
		},
		condition: "composerPredictionsEnabled",
	},
});

/** Below this a prediction has no time to arrive before the request is abandoned. */
const PREDICTION_TIMEOUT_MIN_MS = 1_000;

/** Fails the load on a typo or a value `AbortSignal.timeout` would throw on, instead of silently reading the default. */
function validatePredictionTimeoutMs(value: unknown): void {
	if (value === undefined || value === null) return;
	if (
		typeof value !== "number" ||
		!Number.isFinite(value) ||
		value < PREDICTION_TIMEOUT_MIN_MS ||
		value > Number.MAX_SAFE_INTEGER
	) {
		throw new Error(
			`composer.predictionTimeoutMs must be a number of milliseconds from ${PREDICTION_TIMEOUT_MIN_MS} up, got ${JSON.stringify(value)}`,
		);
	}
}

export const cfgComposerPredictionTimeoutMs = register({
	id: "composer.predictionTimeoutMs",
	type: "number",
	default: 15_000,
	validate: validatePredictionTimeoutMs,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Prediction Timeout",
		get description() {
			return "How long to wait for a prediction; one that has not arrived by then is no longer shown. Raise it on slow providers where predictions regularly time out";
		},
		condition: "composerPredictionsEnabled",
		options: [
			{ value: "5000", label: "5 seconds" },
			{ value: "15000", label: "15 seconds" },
			{ value: "30000", label: "30 seconds" },
			{ value: "60000", label: "1 minute" },
		],
	},
});

export const cfgSpellingAutocorrect = register({
	id: "spelling.autocorrect",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Autocorrect (macOS)",
		description: "Apply confident macOS spelling corrections after completed words",
		condition: "macOS",
	},
});

export const cfgEmojiAutocomplete = register({
	id: "emojiAutocomplete",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Emoji Autocomplete",
		description: "Suggest emojis from `:name:` shortcodes and expand text emoticons like `:D` or `:-)`",
	},
});

export const cfgPasteLargeMenuThreshold = register({
	id: "paste.largeMenuThreshold",
	type: "number",
	default: 100,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Large Paste Menu",
		description:
			"When a paste reaches this many lines, offer a menu to wrap it in a code block, wrap it in XML tags, or save it to a file. 0 disables the menu (large pastes still collapse to a chip); pastes over paste.autoFileThreshold lines skip the menu and save to a local:// file.",
		options: [
			{ value: "0", label: "Off" },
			{ value: "100", label: "100 lines" },
			{ value: "250", label: "250 lines" },
			{ value: "500", label: "500 lines" },
			{ value: "1000", label: "1000 lines" },
		],
	},
});

export const cfgPasteAutoFileThreshold = register({
	id: "paste.autoFileThreshold",
	type: "number",
	default: 2000,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Auto-file Large Pastes",
		description:
			"Pastes over this many lines skip the large-paste menu and save straight to a local:// file. 0 disables auto-saving.",
		options: [
			{ value: "0", label: "Never" },
			{ value: "500", label: "500 lines" },
			{ value: "1000", label: "1000 lines" },
			{ value: "2000", label: "2000 lines" },
			{ value: "5000", label: "5000 lines" },
		],
	},
});

export const cfgStartupQuiet = register({
	id: "startup.quiet",
	prepaint: true,
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Quiet Startup",
		description: "Skip welcome screen and startup status messages",
	},
});

export const cfgStartupModelScopeNotice = register({
	id: "startup.modelScopeNotice",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Model Scope Notice",
		description:
			"On startup, list the models Ctrl+P cycles through when --models or enabledModels scopes them. Quiet Startup still suppresses it.",
	},
});

export const cfgStartupShowSplash = register({
	id: "startup.showSplash",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Show Startup Splash",
		description:
			"Show the full animated setup splash on normal interactive startup without rerunning setup. Quiet Startup and reduced or no Motion still suppress it.",
	},
});

export const cfgStartupSetupWizard = register({
	id: "startup.setupWizard",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Setup Wizard",
		description: "Show newly added onboarding steps once per setup version",
	},
});

export const cfgStartupCheckUpdate = register({
	id: "startup.checkUpdate",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Check for Updates",
		description: "Check for omp updates on startup",
	},
});

export const cfgUpdateChannel = register({
	id: "update.channel",
	type: "enum",
	values: ["stable", "canary"] as const,
	default: "stable",
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Update Channel",
		description: "Update channel used by omp update and the startup update check",
		options: [
			{ value: "stable", label: "Stable" },
			{ value: "canary", label: "Canary" },
		],
	},
});

/**
 * Background self-update: a launch that finds a newer release installs it the
 * way `omp update` would, showing progress beside the welcome banner's version;
 * the next launch runs it. Ignored where omp cannot update itself (Tern, Nix, a
 * source checkout). Offered by the setup wizard.
 */
export const cfgUpdateAuto = register({
	id: "update.auto",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Auto Update",
		description: "Install omp updates in the background on startup; the next launch runs the new version",
	},
});

export const cfgMarketplaceAutoUpdate = register({
	id: "marketplace.autoUpdate",
	type: "enum",
	values: ["off", "notify", "auto"] as const,
	default: "notify",
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Marketplace Auto-Update",
		description: "Check for plugin updates on startup",
		options: [
			{ value: "off", label: "Off", description: "Don't check for plugin updates" },
			{ value: "notify", label: "Notify", description: "Check on startup and notify when updates are available" },
			{ value: "auto", label: "Auto", description: "Check on startup and auto-install updates" },
		],
	},
});

export const cfgStartupChangelogMode = register({
	id: "startup.changelogMode",
	type: "enum",
	values: ["summary", "expanded", "hidden"] as const,
	default: "summary",
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Startup Changelog",
		description: "Choose whether update notes start as a summary, full details, or stay hidden",
		options: [
			{
				value: "summary",
				label: "Summary",
				description: "Show release and change counts with a /changelog hint",
			},
			{
				value: "expanded",
				label: "Expanded",
				description: "Show the recent release notes in full",
			},
			{
				value: "hidden",
				label: "Hidden",
				description: "Do not show release notes on startup",
			},
		],
	},
});

export const cfgMagicKeywordsEnabled = register({
	id: "magicKeywords.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Magic Keywords",
		label: "Magic Keywords",
		description: `Enable hidden notices for standalone ${MAGIC_KEYWORDS.map(keyword => keyword.word).join(", ")} keywords`,
	},
});

/** One `magicKeywords.<id>` toggle per registered keyword, keyed by keyword id. */
export const cfgMagicKeyword = Object.fromEntries(
	MAGIC_KEYWORDS.map(keyword => [
		keyword.id,
		register({
			id: `magicKeywords.${keyword.id}`,
			type: "boolean",
			default: true,
			ui: { tab: "interaction", group: "Magic Keywords", label: keyword.label, description: keyword.description },
		}),
	]),
) as Record<MagicKeywordId, Setting<boolean>>;

// Notifications
export const cfgCompletionNotify = register({
	id: "completion.notify",
	type: "enum",
	values: ["on", "off"] as const,
	default: "on",
	ui: {
		tab: "interaction",
		group: "Notifications",
		label: "Completion Notification",
		description: "Notify when the agent finishes a turn or a plan is ready for approval",
	},
});

export const cfgErrorNotify = register({
	id: "error.notify",
	type: "enum",
	values: ["on", "off"] as const,
	default: "off",
	ui: {
		tab: "interaction",
		group: "Notifications",
		label: "Error Notification",
		description: "Notify when the agent stops with an error",
	},
});

export const cfgAskTimeout = register({
	id: "ask.timeout",
	type: "number",
	default: 0,
	ui: {
		tab: "interaction",
		group: "Notifications",
		label: "Ask Timeout",
		description:
			"Submit an ask form's current values (your preselected answers) after this many seconds (0 disables). Also bounds cfg:// approval prompts; an unanswered approval denies the write instead of auto-submitting",
		options: [
			{ value: "0", label: "Disabled" },
			{ value: "15", label: "15 seconds" },
			{ value: "30", label: "30 seconds" },
			{ value: "60", label: "60 seconds" },
			{ value: "120", label: "120 seconds" },
		],
	},
});

/**
 * `ask.timeout` in the milliseconds dialogs consume, or `undefined` for no
 * deadline. Shared by the ask tool and the `cfg://` approval prompt so the
 * setting means the same thing everywhere it is honored.
 */
export function askTimeoutMs(settings: Settings): number | undefined {
	const timeoutSeconds = cfgAskTimeout.get(settings);
	return timeoutSeconds === 0 ? undefined : timeoutSeconds * 1000;
}

export const cfgAskNotify = register({
	id: "ask.notify",
	type: "enum",
	values: ["on", "off"] as const,
	default: "on",
	ui: {
		tab: "interaction",
		group: "Notifications",
		label: "Ask Notification",
		description: "Notify when the ask tool is waiting for input",
	},
});

export const cfgPtyNotify = register({
	id: "pty.notify",
	type: "enum",
	values: ["on", "off"] as const,
	default: "on",
	ui: {
		tab: "interaction",
		group: "Notifications",
		label: "Console Notification",
		description: "Notify when an interactive console (bash `pty`) is waiting on you",
	},
});

export const cfgRecapEnabled = register({
	id: "recap.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Notifications",
		label: "Idle Recap",
		description: "Generate a brief LLM recap of where things stand after the terminal has been idle",
	},
});

export const cfgRecapIdleSeconds = register({
	id: "recap.idleSeconds",
	type: "number",
	default: 240,
	ui: {
		tab: "interaction",
		group: "Notifications",
		label: "Idle Recap Delay",
		description: "Seconds to wait while idle before showing the recap",
		options: [
			{ value: "60", label: "1 minute" },
			{ value: "120", label: "2 minutes" },
			{ value: "240", label: "4 minutes" },
			{ value: "300", label: "5 minutes" },
			{ value: "600", label: "10 minutes" },
		],
	},
});

/** Idle recap policy (`recap.*`). */
export const cfgRecap = combine({ enabled: cfgRecapEnabled, idleSeconds: cfgRecapIdleSeconds });
