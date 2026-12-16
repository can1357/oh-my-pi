/**
 * `omp gallery` — render every built-in tool presenter across its lifecycle
 * (streaming arguments, in progress, success, failure), plus composer shapes and
 * status-line segments, for visual QA without provoking each state live.
 */
import { Settings } from "../config/settings";
import "../ui/styles/tools";
import "../ui/tools";
import { printRows } from "../ui/print-rows";
import { toolPresenter, toolPresenterNames } from "../ui/tools/registry";
import { fileChangeCalls } from "../session/transcript/file-change-calls";
import { fileChangeToolCall, ToolBlock, ToolCall } from "../ui/transcript/tool-block";
import {
	type GalleryFixture,
	type GalleryPreviewEntry,
	type GalleryResult,
	galleryFixtures,
	getComposerGalleryEntries,
	getComposerGalleryInventory,
	getSegmentGalleryEntries,
	getSegmentGalleryInventory,
} from "./gallery-fixtures";
import { GALLERY_NOW } from "./gallery-fixtures/status-facts";
import { captureGalleryScreenshots } from "./gallery-screenshot";

import { cfgColorBlindMode, cfgSymbolPreset, cfgThemeDark, cfgThemeLight } from "../modes/settings";
import { initTheme } from "../ui/theme/service";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { bold } from "@oh-my-pi/pi-tui/theme/theme";

/** Lifecycle states the gallery renders, in display order. */
export const GALLERY_STATES = ["streaming", "progress", "success", "error"] as const;
export type GalleryState = (typeof GALLERY_STATES)[number];

/** User-facing labels printed above each rendered lifecycle state. */
export const GALLERY_STATE_LABELS: Record<GalleryState, string> = {
	streaming: "streaming args",
	progress: "in progress",
	success: "done",
	error: "failed",
};

/** Each state is addressable by its internal name and by its displayed label. */
const GALLERY_STATE_ALIASES: Record<string, GalleryState> = Object.fromEntries(
	GALLERY_STATES.flatMap(state => [
		[state, state],
		[GALLERY_STATE_LABELS[state], state],
	]),
);

/** Accepted `--state` tokens, including legacy lifecycle names and displayed labels. */
export const GALLERY_STATE_TOKENS = Object.keys(GALLERY_STATE_ALIASES);

/** Gallery surfaces in stable product order. */
export const GALLERY_SURFACES = ["tool", "composer", "segment"] as const;
export type GallerySurface = (typeof GALLERY_SURFACES)[number];
export const GALLERY_SURFACE_TOKENS = [...GALLERY_SURFACES, "all"] as const;

/** Expand user-provided surface tokens while preserving product order. */
export function parseGallerySurfaces(surfaces: readonly string[] | undefined): GallerySurface[] | undefined {
	if (!surfaces || surfaces.length === 0) return undefined;
	const requested = new Set<string>();
	for (const raw of surfaces) {
		const token = raw.trim().toLowerCase();
		if (token !== "all" && !GALLERY_SURFACES.includes(token as GallerySurface)) {
			throw new Error(`Invalid --surface '${raw}'. Valid values: ${GALLERY_SURFACE_TOKENS.join(", ")}`);
		}
		requested.add(token);
	}
	return GALLERY_SURFACES.filter(surface => requested.has("all") || requested.has(surface));
}

/** Normalize user-provided `--state` tokens to the internal gallery lifecycle states. */
export function parseGalleryStates(states: readonly string[] | undefined): GalleryState[] | undefined {
	if (!states || states.length === 0) return undefined;
	const parsed = new Set<GalleryState>();
	for (const raw of states) {
		const state = GALLERY_STATE_ALIASES[raw.trim().toLowerCase()];
		if (!state) throw new Error(`Invalid --state '${raw}'. Valid values: ${GALLERY_STATE_TOKENS.join(", ")}`);
		parsed.add(state);
	}
	return [...parsed];
}

export interface GalleryCommandArgs {
	/** Render width in columns (defaults to terminal width, clamped). */
	width?: number;
	surfaces?: GallerySurface[];
	tool?: string;
	composer?: string;
	segment?: string;
	states?: GalleryState[];
	expanded?: boolean;
	/** Strip ANSI styling from the output (useful when redirecting to a file). */
	plain?: boolean;
	/** Capture the rendered gallery as PNG screenshot(s) via VHS instead of printing ANSI. */
	screenshot?: boolean;
	/** Screenshot output path (single image) or base path (suffixed when split across images). */
	out?: string;
	/** Font family for screenshots (must be installed; Nerd Font recommended for icon glyphs). */
	font?: string;
	/** Font size in points for screenshots. */
	fontSize?: number;
}

/** One rendered gallery entry, as ANSI lines: a leading blank, the section rule, then each variant. */
export interface GallerySection {
	heading: string;
	lines: string[];
}

const GENERIC_ERROR: GalleryResult = {
	content: [{ type: "text", text: "Error: operation failed" }],
	isError: true,
};

/** The curated fixture for a tool, or a generic one for registry tools lacking sample data. */
export function resolveFixture(name: string): GalleryFixture {
	return (
		galleryFixtures[name] ??
		({
			args: { note: `sample ${name} call` },
			result: { content: [{ type: "text", text: `${name} completed` }] },
		} satisfies GalleryFixture)
	);
}

/** Render a fresh tool call driven to `state`, painted once as the transcript's tool block. */
export async function renderGalleryState(
	name: string,
	fixture: GalleryFixture,
	state: GalleryState,
	width: number,
	expanded = false,
): Promise<readonly string[]> {
	if (fixture.renderState) return await fixture.renderState(state, width, expanded);
	const toolName = fixture.renderer ?? name;
	const call = new ToolCall({
		id: `gallery-${name}`,
		name: toolName,
		label: fixture.label ?? name,
		args: state === "streaming" ? (fixture.streamingArgs ?? fixture.args) : fixture.args,
		presenter: toolPresenter(toolName),
		now: () => GALLERY_NOW,
	});
	call.setExpanded(expanded);
	call.setShowImages(false);
	if (fixture.editMode) call.setRenderContext({ editMode: fixture.editMode });
	if (state !== "streaming") {
		call.setArgsComplete();
		call.setExecutionStarted();
	}
	if (state === "success") call.updateResult(fixture.result, false);
	else if (state === "error") call.updateResult(fixture.errorResult ?? GENERIC_ERROR, false);
	// The files a settled bash or eval call changed follow it as edit and write cards.
	const result = state === "success" ? fixture.result : state === "error" ? fixture.errorResult : undefined;
	const changes = fileChangeCalls(call.id, toolName, result?.details).map(change => {
		const card = fileChangeToolCall(change, GALLERY_NOW);
		card.setExpanded(expanded);
		return card;
	});
	return printRows(() => [ToolBlock({ call }), ...changes.map(card => ToolBlock({ call: card }))], width, {
		now: GALLERY_NOW,
	});
}

/** Every tool the gallery knows: registered presenters plus curated fixtures. */
function galleryToolNames(): string[] {
	return Array.from(new Set([...toolPresenterNames(), ...Object.keys(galleryFixtures)])).sort();
}

/** Tools as preview entries: one variant per requested lifecycle state. */
function toolGalleryEntries(states: readonly GalleryState[]): GalleryPreviewEntry[] {
	return galleryToolNames().map(name => {
		const fixture = resolveFixture(name);
		return {
			id: name,
			heading: fixture.label && fixture.label !== name ? `${name} — ${fixture.label}` : name,
			variants: states.map(state => ({
				label: GALLERY_STATE_LABELS[state],
				render: (width: number, expanded: boolean) => renderGalleryState(name, fixture, state, width, expanded),
			})),
		};
	});
}

/** Per-surface registry: known ids (for validation) and renderable entries. */
const SURFACE_SOURCES: Record<
	GallerySurface,
	{ inventory(): readonly string[]; entries(states: readonly GalleryState[]): readonly GalleryPreviewEntry[] }
> = {
	tool: { inventory: galleryToolNames, entries: toolGalleryEntries },
	composer: { inventory: getComposerGalleryInventory, entries: getComposerGalleryEntries },
	segment: { inventory: getSegmentGalleryInventory, entries: getSegmentGalleryEntries },
};

function resolveWidth(requested: number | undefined): number {
	return Math.max(40, Math.min(200, requested ?? process.stdout.columns ?? 100));
}

/** Explicit `--surface` values plus every surface implied by an entry filter; all when neither is given. */
function resolveSurfaces(args: GalleryCommandArgs): GallerySurface[] {
	const filtered = GALLERY_SURFACES.filter(surface => args[surface]);
	if (!args.surfaces?.length && filtered.length === 0) return [...GALLERY_SURFACES];
	const selected = new Set<GallerySurface>([...(args.surfaces ?? []), ...filtered]);
	return GALLERY_SURFACES.filter(surface => selected.has(surface));
}

/**
 * Shared block layout (leading blank, section rule, then a blank + dim label +
 * body per variant) so the stdout and screenshot paths stay identical.
 */
async function renderSection(entry: GalleryPreviewEntry, width: number, expanded: boolean): Promise<GallerySection> {
	const theme = currentTheme();
	const prefix = `── ${entry.heading} `;
	const lines = ["", theme.fg("accent", bold(`${prefix}${"─".repeat(Math.max(0, width - prefix.length))}`))];
	for (const variant of entry.variants) {
		lines.push("", theme.fg("dim", `  · ${variant.label}`));
		try {
			lines.push(...(await variant.render(width, expanded)));
		} catch (err) {
			lines.push(theme.fg("error", `  render failed: ${String(err)}`));
		}
	}
	return { heading: entry.heading, lines };
}

/** Build requested sections in the fixed tool → composer → segment order. */
export async function renderGallerySurfaceSections(
	args: GalleryCommandArgs,
	width = resolveWidth(args.width),
): Promise<GallerySection[]> {
	const expanded = args.expanded ?? false;
	const states = args.states && args.states.length > 0 ? args.states : GALLERY_STATES;
	const sections: GallerySection[] = [];
	for (const surface of resolveSurfaces(args)) {
		const id = args[surface];
		for (const entry of SURFACE_SOURCES[surface].entries(states)) {
			if (!id || entry.id === id) sections.push(await renderSection(entry, width, expanded));
		}
	}
	return sections;
}

/** Render the gallery to stdout, or with `screenshot` capture it as PNG(s) via VHS. */
export async function runGalleryCommand(args: GalleryCommandArgs): Promise<void> {
	const settingsInstance = await Settings.init();
	// Screenshots must carry exact theme RGB regardless of how the invoking
	// terminal advertises its color support, so force truecolor before the theme
	// (and therefore every SGR escape it emits) is built.
	if (args.screenshot) process.env.COLORTERM = "truecolor";
	initTheme({
		symbolPreset: cfgSymbolPreset.get(settingsInstance),
		colorBlindMode: cfgColorBlindMode.get(settingsInstance),
		dark: cfgThemeDark.get(settingsInstance),
		light: cfgThemeLight.get(settingsInstance),
	});

	const width = resolveWidth(args.width);
	for (const surface of resolveSurfaces(args)) {
		const id = args[surface];
		if (!id) continue;
		const known = SURFACE_SOURCES[surface].inventory();
		if (!known.includes(id)) {
			process.stdout.write(`Unknown ${surface} '${id}'. Known ${surface}s: ${known.join(", ")}\n`);
			return;
		}
	}

	const sections = await renderGallerySurfaceSections(args, width);
	if (args.screenshot) {
		const paths = await captureGalleryScreenshots(sections, {
			width,
			font: args.font,
			fontSize: args.fontSize,
			out: args.out,
		});
		process.stdout.write(`${paths.join("\n")}\n`);
		return;
	}
	const lines = [...sections.flatMap(section => section.lines), ""];
	process.stdout.write(`${lines.map(line => (args.plain ? Bun.stripANSI(line) : line)).join("\n")}\n`);
}
