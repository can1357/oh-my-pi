/**
 * omp Wrapped in the terminal. The presentation (`omp.wrapped`) fills the alternate screen: a segmented
 * progress bar, the current card as a 3D card (`../forms/card-raster`) over the deck still to come, and the
 * keys. A card change flies the old card off with a turn while the next one rises, on the paint clock. A
 * terminal under 60×20 gets the card as plain text. The offer (`omp.wrapped.offer`) is a small framed card.
 */
import { type Block, defineRolePainter, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { FG_DEFAULT, fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import { hexToRgb, rgbToHex } from "@oh-my-pi/pi-utils/color";
import { WRAPPED_TRANSITION_MS, type WrappedCard, type WrappedDeck } from "../../../modes/view-model/overlays/wrapped";
import { keyLabel } from "../../keys/hints";
import { CardCanvas, mixRgb, type Pose, type Surface } from "../forms/card-raster";
import { termOf } from "./common";
import { cleanText, plainCardLines, WRAPPED_STOPS, wrappedFace, wrappedPalette } from "./wrapped-faces";

/** Terminal facts of the presentation. */
export interface WrappedTerm {
	readonly deck: WrappedDeck;
}

/** Terminal facts of the offer. */
export interface WrappedOfferTerm {
	readonly year: number;
	readonly teaser: string;
}

/** Below this size the card draws as plain text. */
const MIN_WIDTH = 60;
const MIN_HEIGHT = 20;
const CARD_MAX_WIDTH = 76;
const CARD_MAX_HEIGHT = 30;
/** Milliseconds per frame of the intro's starfield and scroller. */
const INTRO_FRAME_MS = 60;

/** Ease out: fast, then settling. */
function settle(t: number): number {
	return 1 - (1 - t) ** 3;
}

/** `a` toward `b` by `t`, turns and scale included. */
function between(a: Pose, b: Pose, t: number): Pose {
	const mix = (from = 0, to = 0) => from + (to - from) * t;
	return {
		x: mix(a.x, b.x),
		y: mix(a.y, b.y),
		roll: mix(a.roll, b.roll),
		yaw: mix(a.yaw, b.yaw),
		pitch: mix(a.pitch, b.pitch),
		scale: mix(a.scale ?? 1, b.scale ?? 1),
	};
}

/** The segmented progress bar: one segment per card, the current one filled to `progress`. */
function progressRow(theme: Theme, width: number, count: number, index: number, progress: number): string {
	const inner = Math.max(1, width - 4);
	const seg = Math.floor((inner - (count - 1)) / count);
	const on = (text: string) => theme.fg("text", text);
	const off = (text: string) => theme.fg("dim", text);
	if (seg < 1) {
		const filled = Math.round(inner * ((index + progress) / count));
		return `  ${on("━".repeat(filled))}${off("━".repeat(inner - filled))}`;
	}
	let row = "  ";
	for (let i = 0; i < count; i++) {
		if (i > 0) row += " ";
		const filled = i < index ? seg : i > index ? 0 : Math.round(seg * progress);
		row += on("━".repeat(filled)) + off("━".repeat(seg - filled));
	}
	return row;
}

/** The keys line: hints (or the deck's notice) on the left; star, pause, mute and the card's number on the right. */
function hintsRow(theme: Theme, width: number, deck: WrappedDeck, index: number): string {
	const starred = deck.starred();
	const shown = starred.has(deck.cards[index]!.id);
	const notice = deck.notice();
	const compact = width < 80;
	const state = [
		shown ? "★" : "",
		deck.paused() ? (compact ? "paused" : "❚❚ paused") : "",
		deck.muted() ? (compact ? "muted" : "♪ muted") : "",
		`${index + 1}/${deck.cards.length}`,
	]
		.filter(Boolean)
		.join(compact ? " " : "  ");
	const right = theme.fg(
		"muted",
		notice && visibleWidth(notice) + visibleWidth(state) + 6 > width ? `${index + 1}/${deck.cards.length}` : state,
	);
	const room = Math.max(0, width - 4 - visibleWidth(right) - 2);
	const shownLeft = notice
		? truncate(theme.fg("warning", cleanText(notice)), room, "…")
		: keyHints(theme, room, deck, shown, starred.size);
	const gap = Math.max(1, width - 4 - visibleWidth(shownLeft) - visibleWidth(right));
	return `  ${shownLeft}${" ".repeat(gap)}${right}`;
}

/**
 * The deck's key hints within `room` columns: the full list, else short labels, else short labels without the
 * stepping, pause and mute keys (the sharing and close keys go last). Whole hints only, never one cut through.
 */
function keyHints(theme: Theme, room: number, deck: WrappedDeck, shown: boolean, starredCount: number): string {
	const key = (k: string, what: string) => `${theme.fg("accent", keyLabel(theme, k))} ${theme.fg("dim", what)}`;
	const full = [
		key("left", "back"),
		key("right", "next"),
		key("p", deck.paused() ? "play" : "pause"),
		key("m", deck.muted() ? "unmute" : "mute"),
		key("s", shown ? "unstar" : "star"),
		key("g", starredCount > 0 ? `save ${starredCount} as gif` : "save gif"),
		key("v", "save video"),
		key("escape", "close"),
	];
	const fullRow = full.join(theme.fg("dim", "  ·  "));
	if (visibleWidth(fullRow) <= room) return fullRow;
	const short = [
		`${theme.fg("accent", `${keyLabel(theme, "left")}${keyLabel(theme, "right")}`)} ${theme.fg("dim", "step")}`,
		key("p", deck.paused() ? "play" : "pause"),
		key("m", deck.muted() ? "unmute" : "mute"),
		key("s", shown ? "unstar" : "star"),
		key("g", "gif"),
		key("v", "mp4"),
		key("escape", "close"),
	];
	const sep = theme.fg("dim", " · ");
	for (let drop = 0; drop < short.length; drop++) {
		const remaining = short.slice(drop);
		const row = remaining.join(sep);
		if (visibleWidth(row) <= room) return row;
		const tight = remaining.join(" ");
		if (visibleWidth(tight) <= room) return tight;
	}
	return "";
}

/** The card's surface in its category's colours. */
function cardSurface(card: WrappedCard, theme: Theme): Surface {
	const palette = wrappedPalette(card.category, theme);
	return {
		shade: theme.dark ? { r: 0, g: 0, b: 0 } : { r: 255, g: 255, b: 255 },
		face: palette.fill,
		rim: palette.rim,
		back: hexToRgb(WRAPPED_STOPS[card.category][1]),
		dark: theme.dark,
	};
}

/** The deck on the canvas: the cards still to come stacked under the shown one, and a card change in flight. */
function deckRows(cx: PaintContext, deck: WrappedDeck, canvasHeight: number, now: number): string[] {
	const theme = cx.theme;
	const width = cx.width;
	const cardW = Math.min(width - 6, CARD_MAX_WIDTH);
	const cardH = Math.min(canvasHeight - 2, CARD_MAX_HEIGHT);
	const canvas = new CardCanvas(width, canvasHeight);
	const rest: Pose = { x: width / 2, y: (canvasHeight - 2) / 2 };
	const under = (depth: number): Pose => ({
		x: rest.x + depth * 0.6,
		y: rest.y + depth * 0.7,
		roll: depth === 1 ? 2.5 : -2,
		scale: 1 - 0.03 * depth,
	});
	const away = (out: number): Pose => ({
		x: rest.x - out * (width / 2 + cardW),
		y: rest.y - out * 2,
		roll: -24 * out,
		yaw: 30 * out,
	});
	const index = deck.index();
	const frame = Math.floor(now / INTRO_FRAME_MS);
	const face = (at: number) => {
		const card = deck.cards[at]!;
		return wrappedFace(card, cardW, cardH, wrappedPalette(card.category, theme), cx.reduceMotion ? 0 : frame);
	};
	const blank = { width: cardW, height: cardH, cells: [] };
	const transition = deck.transition();
	const t = transition && !cx.reduceMotion ? Math.min(1, (now - transition.at) / WRAPPED_TRANSITION_MS) : 1;
	const moving = transition && t < 1 ? transition : undefined;
	const stackFrom = moving ? Math.max(moving.from, moving.to) : index;
	for (let depth = 2; depth >= 1; depth--) {
		const at = stackFrom + depth;
		if (at < deck.cards.length) canvas.draw(blank, under(depth), cardSurface(deck.cards[at]!, theme));
	}
	if (!moving) {
		canvas.draw(face(index), rest, cardSurface(deck.cards[index]!, theme));
		return canvas.rows(theme.depth);
	}
	const out = Math.min(1, t / 0.7) ** 2;
	const from = deck.cards[moving.from]!;
	const to = deck.cards[moving.to]!;
	if (moving.dir === 1) {
		canvas.draw(face(moving.to), between(under(1), rest, settle(t)), cardSurface(to, theme));
		canvas.draw(face(moving.from), away(out), cardSurface(from, theme));
	} else {
		canvas.draw(face(moving.from), between(rest, under(1), settle(t)), cardSurface(from, theme));
		canvas.draw(face(moving.to), away(1 - settle(t)), cardSurface(to, theme));
	}
	return canvas.rows(theme.depth);
}

defineRolePainter("col", "omp.wrapped", (node, cx): Block => {
	const deck = termOf<WrappedTerm>(node).deck;
	if (!deck) return { rows: [] };
	const theme = cx.theme;
	const width = cx.width;
	const height = cx.height ?? MIN_HEIGHT;
	const index = deck.index();
	const card = deck.cards[index]!;
	const transition = deck.transition();
	const animating = !cx.reduceMotion && (transition !== undefined || card.visual.kind === "stars");
	const now = cx.now(animating);
	const rows = [progressRow(theme, width, deck.cards.length, index, deck.progress(now)), ""];
	const canvasHeight = height - 3;
	if (width < MIN_WIDTH || height < MIN_HEIGHT) {
		for (const line of plainCardLines(card, Math.max(1, width - 4), theme)) rows.push(`  ${line}`);
		while (rows.length < height - 1) rows.push("");
		rows.length = Math.max(0, height - 1);
	} else {
		rows.push(...deckRows(cx, deck, canvasHeight, now));
	}
	rows.push(hintsRow(theme, width, deck, index));
	const half = Math.floor(width / 2);
	const hits: Hit[] = [
		{ row: 1, col: 0, width: half, height: Math.max(1, height - 2), node, act: "prev" },
		{ row: 1, col: half, width: width - half, height: Math.max(1, height - 2), node, act: "next" },
	];
	return { rows: rows.slice(0, height), hits };
});

/** The offer's frame width at most. */
const OFFER_WIDTH = 64;

defineRolePainter("col", "omp.wrapped.offer", (node, cx): Block => {
	const theme = cx.theme;
	const term = termOf<WrappedOfferTerm>(node);
	const width = Math.min(cx.width, OFFER_WIDTH);
	const lead = " ".repeat(Math.max(0, Math.floor((cx.width - width) / 2)));
	const inner = Math.max(0, width - 4);
	const from = hexToRgb(WRAPPED_STOPS.intro[0]);
	const to = hexToRgb(WRAPPED_STOPS.intro[1]);
	// The frame shades from the intro's pink to its violet, left to right.
	const edge = (text: string, start: number) => {
		let out = "";
		[...text].forEach((ch, i) => {
			const rgb = mixRgb(from, to, width > 1 ? (start + i) / (width - 1) : 0);
			out += `${fgSgr(rgbToHex({ r: Math.round(rgb.r), g: Math.round(rgb.g), b: Math.round(rgb.b) }), theme.depth)}${ch}`;
		});
		return `${out}${FG_DEFAULT}`;
	};
	const box = theme.symbols.box;
	const line = (content: string) => {
		const shown = truncate(content, inner, "");
		const pad = inner - visibleWidth(shown);
		return `${lead}${edge(box.vertical, 0)} ${shown}${" ".repeat(pad)} ${edge(box.vertical, width - 1)}`;
	};
	const title = `✦ Your omp Wrapped ${term.year ?? ""} is ready`;
	const keys = `${theme.fg("accent", keyLabel(theme, "enter"))} ${theme.style("strong", "Play")}   ${theme.fg("accent", keyLabel(theme, "escape"))} ${theme.fg("dim", "Not now")}`;
	const rows = [
		`${lead}${edge(`${box.topLeft}${box.horizontal.repeat(Math.max(0, width - 2))}${box.topRight}`, 0)}`,
		line(theme.style("strong", theme.fg("warning", cleanText(title)))),
		line(theme.fg("muted", cleanText(term.teaser ?? ""))),
		line(""),
		line(keys),
		`${lead}${edge(`${box.bottomLeft}${box.horizontal.repeat(Math.max(0, width - 2))}${box.bottomRight}`, 0)}`,
	];
	return { rows };
});
