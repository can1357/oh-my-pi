/**
 * Terminal looks of the dock's status rows.
 *
 * - `row` `omp.working`: a blank row, then the inset interrupt key
 *   (muted, or the accent's dim hue) and the label shimmering — or, for a
 *   maintenance run, a spinner frame (accent; warning for a retry) and the
 *   muted line. A trailer docks right when two cells stay free.
 * - `row` `omp.hint.retry`: a blank row, then `F5` (dim) ` to retry`
 *   (muted) where the working row's interrupt key stood.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { shimmerTiers } from "@oh-my-pi/pi-tui/term/painters/shimmer";
import { spinnerIndex } from "@oh-my-pi/pi-tui/term/painters/spinner";
import { type ShimmerMode, type ShimmerTiers, shimmerText } from "@oh-my-pi/pi-tui/text/shimmer";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { keyHintPlatform } from "@oh-my-pi/pi-tui/theme/keys";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { terminalPaddingX } from "../terminal-padding";
import { keyLabel } from "../../keys/hints";
import { hoverDangerHighlight } from "../hover";
import { termOf } from "../messages/fill";

/** What the working row's terminal look reads (`term` of the `omp.working` row). */
export type WorkingTerm = {
	readonly look: "working" | "maintenance";
	/** The interrupt key: the working row's glyph. */
	readonly key: string | undefined;
	/** The maintenance spinner's color. */
	readonly tone: "accent" | "warning";
	/** The line at wall time `now`, keys formatted by `keyLabel`. */
	readonly message: (now: number, keyLabel: (key: string) => string) => string;
	/** The message is re-read every frame (a function label). */
	readonly live: boolean;
	/** The message counts down (a retry). */
	readonly countdown?: boolean;
	/** The label shimmers (working look only). */
	readonly shimmer?: ShimmerMode;
	readonly accent?: { readonly main: string; readonly dim: string };
	/** Drawn as given (the producer styles it). */
	readonly trailer?: () => string | undefined;
};

/** Entries a paint memo holds before it starts over. */
const MEMO_MAX = 64;
/** Truecolor foreground openers by hex: a shimmer styles every run of every frame in the accent. */
const hexOpeners = new Map<string, string>();

function hexFg(hex: string, text: string): string {
	let open = hexOpeners.get(hex);
	if (open === undefined) {
		const value = Number.parseInt(hex.replace("#", ""), 16);
		open = `\x1b[38;2;${(value >> 16) & 255};${(value >> 8) & 255};${value & 255}m`;
		if (hexOpeners.size >= MEMO_MAX) hexOpeners.clear();
		hexOpeners.set(hex, open);
	}
	return `${open}${text}\x1b[39m`;
}

/** The working look's last lead and what it was styled from; the row repaints it every frame. */
let lastLead:
	| {
			readonly theme: Theme;
			readonly key: string | undefined;
			readonly dim: string | undefined;
			readonly platform: string;
			readonly lead: string;
	  }
	| undefined;

/** The working look's lead: the interrupt key, in the accent's dim hue or muted. */
function workingLead(theme: Theme, key: string | undefined, dim: string | undefined): string {
	const platform = keyHintPlatform();
	const memo = lastLead;
	if (memo?.theme === theme && memo.key === key && memo.dim === dim && memo.platform === platform) return memo.lead;
	const glyph = key === undefined ? "" : ` ${keyLabel(theme, key)}`;
	const lead = dim === undefined ? theme.fg("muted", glyph) : hexFg(dim, glyph);
	lastLead = { theme, key, dim, platform, lead };
	return lead;
}

/** Shimmer tiers: dim, then the accent (or muted / accent bold by default). */
function tiers(theme: Theme, accent: WorkingTerm["accent"]): ShimmerTiers {
	if (!accent) return shimmerTiers(theme);
	return {
		low: text => theme.fg("dim", text),
		mid: text => hexFg(accent.main, text),
		high: text => theme.style("strong", hexFg(accent.main, text)),
	};
}

/** A row's cut: whether it fits uncut, and its cells once cut. */
type Fit = { readonly fits: boolean; readonly width: number };

/**
 * Fits of recently painted rows, by everything but their shimmer: the row repaints every frame
 * with the same text, and a shimmer tier only changes SGR, never a grapheme or its cells.
 */
const fits = new Map<string, Fit>();
/** Cells of recently docked trailers. */
const trailerWidths = new Map<string, number>();

/** `row` (whose cut and cells `key` determines) cut to `width`, with its cells. */
function cut(key: string, row: string, width: number): { readonly body: string; readonly width: number } {
	const fit = fits.get(key);
	if (fit) return { body: fit.fits ? row : truncate(row, width), width: fit.width };
	const body = truncate(row, width);
	if (fits.size >= MEMO_MAX) fits.clear();
	const measured = visibleWidth(body);
	fits.set(key, { fits: body === row, width: measured });
	return { body, width: measured };
}

function trailerWidth(trailer: string): number {
	let width = trailerWidths.get(trailer);
	if (width === undefined) {
		if (trailerWidths.size >= MEMO_MAX) trailerWidths.clear();
		width = visibleWidth(trailer);
		trailerWidths.set(trailer, width);
	}
	return width;
}

/** `body` (`bodyWidth` cells) with `trailer` docked at the right edge when two cells stay free. */
function docked(body: string, bodyWidth: number, trailer: string | undefined, width: number): string {
	if (!trailer) return body;
	const gap = width - bodyWidth - trailerWidth(trailer);
	return gap >= 2 ? `${body}${" ".repeat(gap)}${trailer}` : body;
}

/** Label of the right-docked stop control in the working row. */
const STOP_LABEL = "[stop]";
const STOP_WIDTH = STOP_LABEL.length;

/** `body` (`bodyWidth` cells) with optional `trailer` and optional `[stop]` control docked right when room permits. */
function dockedWithStop(
	body: string,
	bodyWidth: number,
	trailer: string | undefined,
	stopControl: string | undefined,
	width: number,
): { readonly row: string; readonly stopCol: number | undefined } {
	if (stopControl) {
		const right = trailer ? `${trailer}  ${stopControl}` : stopControl;
		const rightWidth = trailer ? trailerWidth(trailer) + 2 + STOP_WIDTH : STOP_WIDTH;
		const gap = width - bodyWidth - rightWidth;
		if (gap >= 2) {
			return { row: `${body}${" ".repeat(gap)}${right}`, stopCol: width - STOP_WIDTH };
		}
	}
	return { row: docked(body, bodyWidth, trailer, width), stopCol: undefined };
}

function paintWorking(node: UiNode, cx: PaintContext): Block {
	const term = termOf<WorkingTerm>(node) as WorkingTerm;
	const theme = cx.theme;
	const label = (key: string): string => keyLabel(theme, key);
	const animated =
		term.look === "maintenance" ? cx.spinnerInterval > 0 || term.countdown === true : term.shimmer !== undefined;
	// Reading the clock repaints the row every frame; a still row reads it only for a live label.
	const now = animated || term.live || term.countdown ? cx.now(term.shimmer !== undefined && !cx.reduceMotion) : 0;
	const message = term.message(now, label);
	const pad = " ".repeat(terminalPaddingX());
	const pointer = cx.pointer;
	const hover = pointer && term.key !== undefined ? cx.hovered(node) : undefined;
	const hits: Hit[] = [];
	let lead: string;
	let text: string;
	if (term.look === "maintenance") {
		const frames = theme.symbols.spinnerFrames;
		const frame = frames.length === 0 ? "" : frames[spinnerIndex(cx, frames.length)]!;
		lead = theme.fg(term.tone, frame);
		const cancelSuffix = pointer && term.key !== undefined ? `(${label(term.key)} to cancel)` : "";
		if (cancelSuffix && message.endsWith(cancelSuffix)) {
			const prefix = message.slice(0, message.length - cancelSuffix.length);
			const cancelHovered = hover?.act === "interrupt" && hover.item === "cancel";
			const cancelText = cancelHovered ? hoverDangerHighlight(theme, cancelSuffix) : theme.fg("muted", cancelSuffix);
			text = `${theme.fg("muted", prefix)}${cancelText}`;
			const cancelCol = pad.length + visibleWidth(lead) + 1 + visibleWidth(prefix);
			const cancelWidth = visibleWidth(cancelSuffix);
			if (cancelCol < cx.width && cancelWidth > 0) {
				hits.push({
					row: 1,
					col: cancelCol,
					width: Math.min(cancelWidth, cx.width - cancelCol),
					height: 1,
					node,
					act: "interrupt",
					item: "cancel",
				});
			}
		} else {
			text = theme.fg("muted", message);
		}
		const row = cut(`${cx.width}\0${pad}\0${lead}\0${message}`, `${pad}${lead} ${text}`, cx.width);
		const finalRow = docked(row.body, row.width, term.trailer?.(), cx.width);
		return hits.length > 0 ? { rows: ["", finalRow], hits } : { rows: ["", finalRow] };
	}

	const keyHovered = pointer && hover?.act === "interrupt" && hover.item === "key";
	if (pointer && term.key !== undefined) {
		const keyText = label(term.key);
		lead = keyHovered ? ` ${hoverDangerHighlight(theme, keyText)}` : workingLead(theme, term.key, term.accent?.dim);
		const keyCol = pad.length + 1;
		const keyWidth = visibleWidth(keyText);
		if (keyCol < cx.width && keyWidth > 0) {
			hits.push({
				row: 1,
				col: keyCol,
				width: Math.min(keyWidth, cx.width - keyCol),
				height: 1,
				node,
				act: "interrupt",
				item: "key",
			});
		}
	} else {
		lead = workingLead(theme, term.key, term.accent?.dim);
	}
	const looks = tiers(theme, term.accent);
	text = term.shimmer && !cx.reduceMotion ? shimmerText(message, now, term.shimmer, looks) : looks.mid(message);
	const row = cut(
		`${cx.width}\0${pad}\0${term.key ?? ""}\0${keyHintPlatform()}\0${theme.symbols.preset}\0${message}`,
		`${pad}${lead} ${text}`,
		cx.width,
	);
	const stopHovered = pointer && hover?.act === "interrupt" && hover.item === "stop";
	const stopControl =
		pointer && term.key !== undefined
			? stopHovered
				? hoverDangerHighlight(theme, STOP_LABEL)
				: theme.fg("dim", STOP_LABEL)
			: undefined;
	const { row: finalRow, stopCol } = dockedWithStop(row.body, row.width, term.trailer?.(), stopControl, cx.width);
	if (stopCol !== undefined) {
		hits.push({
			row: 1,
			col: stopCol,
			width: STOP_WIDTH,
			height: 1,
			node,
			act: "interrupt",
			item: "stop",
		});
	}
	return hits.length > 0 ? { rows: ["", finalRow], hits } : { rows: ["", finalRow] };
}

function paintRetryHint(node: UiNode, cx: PaintContext): Block {
	const key = termOf<{ key: string }>(node).key ?? "f5";
	const theme = cx.theme;
	const pad = " ".repeat(terminalPaddingX() + 1);
	return {
		rows: ["", truncate(`${pad}${theme.fg("dim", keyLabel(theme, key))}${theme.fg("muted", " to retry")}`, cx.width)],
	};
}

defineRolePainter("row", "omp.working", paintWorking);
defineRolePainter("row", "omp.hint.retry", paintRetryHint);
