/**
 * Terminal look of the swipe deck (`omp.ask.card`, look `omp.swipe-deck`): a box titled `Ask · N of M` (the
 * countdown in parentheses) holding the form's text, what the last card got, the deck, a pip per card, and the
 * keys. The deck is drawn as 3D cards rasterized into characters (`./card-raster`): the top card at rest, its
 * face showing the card's pictures as coloured characters over its question; the next ones askew under it. A
 * decided card flies off its side — rolling, turning away, stamped with its verdict — while the card under it
 * rises into place; an undone card flies back. While the deck waits its cards sway gently. Once every card is
 * decided the top card holds the tally.
 *
 * The box takes at most 70% of the terminal: the form's text gives way to the deck, a card's text to its
 * pictures. Hidden (alt+h) it is one line.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, Hit, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { flattenLine } from "@oh-my-pi/pi-tui/text/sanitize";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { hexToRgb } from "@oh-my-pi/pi-utils/color";
import { type MediaState, pictureRowLimit } from "../../forms/html-form/media";
import type { Decision, SwipeDeckModel, Verdict } from "../../forms/html-form/swipe-model";
import { actionKey, formatKeyHint } from "../../keys/hints";
import { defineAskCardLook, defineAskCardMouse } from "../panels/ask-dialog";
import { boxRows, termOf } from "../panels/common";
import { CardCanvas, type Face, type Pose, type Surface } from "./card-raster";
import { blockLines, hiddenAskRow, styled } from "./html-form";
import {
	type CardLayout,
	cardFace,
	cardRows,
	contentRows,
	contentWidth,
	doneFace,
	faceHeight,
	type FacePalette,
	facePalette,
	stampedFace,
} from "./swipe-faces";

/** Terminal facts of the deck card. */
export type SwipeDeckLook = {
	readonly look: "omp.swipe-deck";
	readonly model: SwipeDeckModel;
	/** Rows of the terminal (the card takes at most 70%). */
	readonly terminalRows: number;
	/** What became of each picture (by `c<section>.<block>` and `k<card>.<block>` key). */
	readonly media?: ReadonlyMap<string, MediaState>;
	/** Copy the host shows while sending the draft skips the deck. */
	readonly skipNotice?: string;
	/** Countdown left (ms), when one runs. */
	readonly remaining?: number;
	/** Restarts the idle countdown on pointer input. */
	readonly onInteract?: () => void;
};

const HEIGHT_RATIO = 0.7;
/** The outer box's top and bottom rows. */
const CHROME_ROWS = 2;
/** Rows of the canvas above the top card (a tilted card's corners) and below it (the cards under it). */
const ABOVE = 1;
const BELOW = 2;
/** The widest a card gets, in cells. */
const MAX_CARD_WIDTH = 52;
/** A card at least this many rows per cell across: card-shaped, not a strip. */
const CARD_RATIO = 0.42;
/** Rows a card's shape leaves the form's text above the deck (its content may still take them). */
const INTRO_ROWS = 4;
/** Cards drawn askew under the top one. */
const STACK_DEPTH = 2;
/** How long a decided card flies off, an undone one flies back, and a card rises from the stack (ms). */
const LEAVE_MS = 420;
const RETURN_MS = 600;
const RISE_MS = 900;

/** Theme colour of each verdict. */
const COLOR: Record<Verdict, string> = { yes: "success", no: "error", skip: "muted" };
/** Glyph of each verdict, as its button shows it. */
const GLYPH: Record<Verdict, string> = { yes: "♥", no: "✕", skip: "↑" };

interface DeckKeyAction {
	readonly label: string;
	readonly act: string;
}

/** The keys deciding the top card (sending once every card is decided) and undoing the last verdict. */
function deckKeyActions(model: SwipeDeckModel): DeckKeyAction[] {
	const top = model.cards[model.current()];
	const keys: DeckKeyAction[] = top
		? [
				{ label: `${formatKeyHint("left")} ${top.no}`, act: "no" },
				{ label: `${formatKeyHint("right")} ${top.yes}`, act: "yes" },
				{ label: `${formatKeyHint("up")} skip`, act: "skip" },
			]
		: [{ label: `${formatKeyHint("enter")} send`, act: "submit" }];
	if (model.current() > 0) keys.push({ label: `${formatKeyHint("backspace")} undo`, act: "undo" });
	return keys;
}

function deckKeys(model: SwipeDeckModel): string[] {
	return deckKeyActions(model).map(entry => entry.label);
}

/**
 * The deck's keys on one line, which the composer under it shows while the deck holds them: deciding the top
 * card (or sending), undo, the composer and hiding.
 */
export function swipeDeckKeyHints(model: SwipeDeckModel): string {
	const hide = actionKey("app.ask.hide");
	const composer = `${actionKey("tui.select.cancel")} composer${hide ? ` · ${hide} hide` : ""}`;
	return [...deckKeys(model), composer].join(" · ");
}

function title(model: SwipeDeckModel, remaining: number | undefined): string {
	const head = `Ask · ${model.progress()}`;
	return remaining === undefined ? head : `${head} (${Math.ceil(remaining / 1000)}s)`;
}

/** `text` centred in `width` cells. */
function center(text: string, width: number): string {
	return `${" ".repeat(Math.max(0, Math.floor((width - visibleWidth(text)) / 2)))}${text}`;
}

/** The form's text around the deck: section titles and context blocks. */
function introLines(cx: PaintContext, look: Partial<SwipeDeckLook>, width: number, pictureRows: number): string[] {
	const theme = cx.theme;
	return (look.model?.form.sections ?? []).flatMap((section, s) => [
		...(section.title.length > 0 ? wrap(theme.style("strong", styled(theme, section.title, "text")), width) : []),
		...section.blocks.flatMap((block, b) =>
			block.kind === "field" ? [] : blockLines(cx, block, width, look.media?.get(`c${s}.${b}`), pictureRows),
		),
	]);
}

/** What the last decided card got, over its question: `♥ Keep  Dark mode by default?`. */
function lastVerdictRow(theme: Theme, model: SwipeDeckModel, width: number): string {
	const verdicts = model.verdicts();
	const last = verdicts.length - 1;
	const verdict = verdicts[last];
	if (verdict === undefined) return "";
	const card = model.cards[last]!;
	const label = verdict === "yes" ? card.yes : verdict === "no" ? card.no : "Skipped";
	const question = theme.fg("dim", flattenLine(model.questions[last]!));
	return truncate(`${theme.fg(COLOR[verdict], `${GLYPH[verdict]} ${label}`)}  ${question}`, width, "…");
}

/** A pip per card in its verdict's colour, the top card `◉`, the rest `○`; `N of M` when they do not fit. */
function pipRow(theme: Theme, model: SwipeDeckModel, width: number): string {
	const verdicts = model.verdicts();
	if (model.cards.length * 2 - 1 > width) return center(theme.fg("muted", model.progress()), width);
	const pips = model.cards.map((_, index) => {
		const verdict = verdicts[index];
		if (verdict) return theme.fg(COLOR[verdict], "●");
		return index === verdicts.length ? theme.fg("accent", "◉") : theme.fg("dim", "○");
	});
	return center(pips.join(" "), width);
}

// ─── Motion ─────────────────────────────────────────────────────────────────

/** When a motion started (the clock at its first paint), and whether it ran its course. */
const kStarted = Symbol("swipe-deck.started");
const kSettled = Symbol("swipe-deck.settled");

/** A decision moving a card: flying it off, or back after an undo. */
interface MovingDecision extends Decision {
	[kStarted]?: number;
	[kSettled]?: true;
}

/** A deck dealing its top card: it rises from the stack the first time the deck shows. */
interface DealingDeck extends SwipeDeckModel {
	[kStarted]?: number;
	[kSettled]?: true;
}

/**
 * Milliseconds `motion` has run, up to `length`; `length` without one, under reduced motion and once it ran its
 * course. Only a running motion reads the smooth (20 Hz) clock; the idle wobble makes do with the spinner's.
 */
function elapsed(cx: PaintContext, motion: MovingDecision | DealingDeck | undefined, length: number): number {
	if (!motion || motion[kSettled] || cx.reduceMotion) return length;
	const now = cx.now(true);
	motion[kStarted] ??= now;
	const ran = Math.max(0, now - motion[kStarted]);
	if (ran < length) return ran;
	motion[kSettled] = true;
	return length;
}

/** Ease out: fast, then settling slowly into place. */
function settle(t: number): number {
	return 1 - (1 - t) ** 3;
}

/**
 * The idle wobble: each sway's reach (degrees; rows for `y`) and period (ms). The periods share no beat, so the
 * motion never visibly repeats, and the reaches are small enough that a resting card's letters keep their rows:
 * the rim, the light on the face and the stack under it move, the text stays put.
 */
const WOBBLE = {
	roll: [1.2, 6300],
	yaw: [4, 4100],
	pitch: [2.5, 5200],
	y: [0.15, 3700],
} as const satisfies Record<string, readonly [reach: number, period: number]>;

/** `pose` swayed by the idle wobble at `now` ms; `phase` sets each card's sway apart. */
function wobble(pose: Pose, now: number, phase: number): Pose {
	const sway = ([reach, period]: readonly [number, number], shift: number) =>
		reach * Math.sin((now / period) * 2 * Math.PI + phase * shift);
	return {
		...pose,
		y: pose.y + sway(WOBBLE.y, 1),
		roll: (pose.roll ?? 0) + sway(WOBBLE.roll, 1.3),
		yaw: (pose.yaw ?? 0) + sway(WOBBLE.yaw, 0.7),
		pitch: (pose.pitch ?? 0) + sway(WOBBLE.pitch, 1.9),
	};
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

/** Where the cards of a canvas `width` wide go, for a card face `card` cells across and rows down. */
interface Stage {
	readonly rest: Pose;
	readonly width: number;
	readonly card: { readonly width: number; readonly height: number };
}

/** The `depth`th card under the top one: lower, smaller, askew (the first one way, the second the other). */
function under(stage: Stage, depth: number): Pose {
	return {
		x: stage.rest.x + depth * 0.5,
		y: stage.rest.y + depth * 0.8,
		roll: depth === 1 ? 5 : -4,
		scale: 1 - 0.035 * depth,
	};
}

/** A card `out` of the way toward its verdict's side: 0 at rest, 1 off the canvas. */
function away(stage: Stage, verdict: Verdict, out: number): Pose {
	const { rest } = stage;
	if (verdict === "skip")
		return { x: rest.x, y: rest.y - out * (stage.card.height + ABOVE + 2), pitch: 50 * out, scale: 1 - 0.15 * out };
	const side = verdict === "yes" ? 1 : -1;
	return {
		x: rest.x + side * out * (stage.width / 2 + stage.card.width),
		y: rest.y - out * 2,
		roll: side * 24 * out,
		yaw: -side * 30 * out,
	};
}

// ─── Paint ──────────────────────────────────────────────────────────────────

/** How the top card, the cards under it and the backs look. */
function surfaces(theme: Theme, focused: boolean): { top: Surface; under: Surface } {
	const rgb = (key: string) => hexToRgb(theme.hex(key));
	const shade = theme.dark ? { r: 0, g: 0, b: 0 } : { r: 255, g: 255, b: 255 };
	const top: Surface = {
		shade,
		face: rgb("dim"),
		rim: rgb(focused ? "accent" : "border"),
		back: rgb("accent"),
		dark: theme.dark,
	};
	return { top, under: { ...top, rim: rgb("border"), face: rgb("dim") } };
}

/** The deck at its current moment: the cards under the top one, the top card, and a card flying off or back. */
function deckRows(
	cx: PaintContext,
	model: SwipeDeckModel,
	stage: Stage,
	layout: CardLayout,
	canvasHeight: number,
): string[] {
	const theme = cx.theme;
	const palette: FacePalette = layout.palette;
	const { top: topSurface, under: underSurface } = surfaces(theme, model.focused());
	const canvas = new CardCanvas(stage.width, canvasHeight);
	const { width, height } = stage.card;
	const index = model.current();
	const leaving: MovingDecision | undefined = model.leaving();
	const undone: MovingDecision | undefined = model.undone();
	const deck: DealingDeck = model;
	// A decision flies its card off while the card under it rises; an undo flies it back; the first card rises
	// as the deck shows. The card rising settles slowly, its letters lining up as it straightens.
	const ran = elapsed(cx, leaving, RISE_MS);
	const leave = leaving ? Math.min(1, ran / LEAVE_MS) : 1;
	const rise = leaving ? ran / RISE_MS : elapsed(cx, deck, RISE_MS) / RISE_MS;
	const back = elapsed(cx, undone, RETURN_MS) / RETURN_MS;
	// The cards on the deck sway while it waits (the clock at the spinner's pace: a slow motion needs no more).
	const now = cx.reduceMotion ? undefined : cx.now();
	const sway = (pose: Pose, phase: number): Pose => (now === undefined ? pose : wobble(pose, now, phase));
	const rest = sway(stage.rest, 0);
	const face = (at: number): Face => {
		const card = model.cards[at];
		if (card) return cardFace(card, at, width, height, layout);
		const keys = [`${formatKeyHint("enter")} send`, `${formatKeyHint("backspace")} undo`];
		return doneFace(model, { width, height }, keys, palette);
	};
	const blank: Face = { width, height, cells: [] };
	// An undone card flies back onto the card that was on top; otherwise the top card is the current one.
	const returning = undone !== undefined && back < 1;
	const top = returning ? index + 1 : index;
	// The cards under the top one, deepest first.
	for (let depth = Math.min(STACK_DEPTH, model.cards.length - top - 1); depth >= 1; depth--)
		canvas.draw(blank, sway(under(stage, depth), depth * 2.1), underSurface);
	canvas.draw(face(top), returning ? rest : between(sway(under(stage, 1), 2.1), rest, settle(rise)), topSurface);
	const flying =
		leaving && leave < 1
			? { decision: leaving, out: leave ** 2 }
			: returning
				? { decision: undone, out: 1 - settle(back) }
				: undefined;
	if (flying) {
		const { card, verdict } = flying.decision;
		const decided = model.cards[card]!;
		const label = verdict === "yes" ? decided.yes : verdict === "no" ? decided.no : "Skip";
		const tint = palette.verdict[verdict];
		const stamped = stampedFace(face(card), verdict, label, tint, theme.symbols.box);
		canvas.draw(stamped, away(stage, verdict, flying.out), { ...topSurface, rim: tint });
	}
	return canvas.rows(theme.depth);
}

function paintSwipeDeck(node: UiNode, cx: PaintContext): Block {
	const look = termOf<SwipeDeckLook>(node);
	const model = look.model;
	if (!model || cx.width < 12) return { rows: [] };
	const theme = cx.theme;
	const terminalRows = look.terminalRows ?? 40;
	const index = model.current();
	const head = title(model, look.remaining);
	if (model.hidden()) {
		const left = model.cards.length - index;
		const summary =
			left === 0 ? "every card decided" : `${model.questions[index]}${left > 1 ? ` (+${left - 1} more)` : ""}`;
		return {
			rows: [hiddenAskRow(cx, head, flattenLine(summary))],
			hits: [{ row: 0, col: 0, width: cx.width, height: 1, node, item: "unhide" }],
		};
	}
	const inner = cx.width - 4;
	// At most HEIGHT_RATIO of the terminal, and no taller than the rows the rest of the dock leaves.
	const limit = Math.max(1, Math.min(Math.floor(terminalRows * HEIGHT_RATIO), cx.height ?? Infinity) - CHROME_ROWS);
	const pictureRows = pictureRowLimit(terminalRows);
	const hoveredAct = cx.hovered(node)?.act;
	const actions = deckKeyActions(model);
	const plainKeys = actions.map(entry => entry.label).join(" · ");
	const keysTruncated = truncate(plainKeys, inner, "…");
	const keysFits = visibleWidth(plainKeys) <= inner;
	const keysPad = Math.max(0, Math.floor((inner - visibleWidth(keysTruncated)) / 2));
	const maxKeysCol = keysFits ? inner : Math.max(0, inner - visibleWidth("…"));
	const keySpans: { readonly col: number; readonly width: number; readonly act: string }[] = [];
	let keyCol = keysPad;
	actions.forEach((entry, i) => {
		if (i > 0) keyCol += 3;
		const w = visibleWidth(entry.label);
		if (keyCol + w <= maxKeysCol) keySpans.push({ col: keyCol, width: w, act: entry.act });
		keyCol += w;
	});
	const hoveredKeyVisible = hoveredAct !== undefined && keySpans.some(span => span.act === hoveredAct);
	const keysRowText = hoveredKeyVisible
		? `${" ".repeat(keysPad)}${truncate(
				actions
					.map(entry =>
						hoveredAct === entry.act
							? theme.bg("selectedBg", theme.fg("accent", entry.label))
							: theme.fg("dim", entry.label),
					)
					.join(theme.fg("dim", " · ")),
				inner,
				"…",
			)}`
		: center(theme.fg("dim", keysTruncated), inner);
	const above = [lastVerdictRow(theme, model, inner)];
	const below = [
		pipRow(theme, model, inner),
		keysRowText,
		...(look.skipNotice
			? wrap(theme.fg("warning", `${theme.symbols.symbol("status.warning")} ${flattenLine(look.skipNotice)}`), inner)
			: []),
	];
	const intro = introLines(cx, look, inner, pictureRows);
	// A card as wide as the box allows, as tall as the tallest card's content needs (every card the same size, so
	// the deck stays put), card-shaped at least while that leaves the form's text a few rows, and within the box.
	const cardWidth = Math.min(inner, Math.max(16, Math.min(MAX_CARD_WIDTH, inner - 6)));
	const tallest = Math.max(1, limit - above.length - below.length - ABOVE - BELOW);
	const layout: CardLayout = {
		media: look.media,
		width: contentWidth(cardWidth),
		pictureRows: Math.max(1, Math.min(pictureRows, contentRows(tallest) - 2)),
		theme,
		palette: facePalette(theme),
	};
	const content = Math.max(3, ...model.cards.map((card, at) => cardRows(card, at, layout)));
	const shaped = Math.min(Math.round(cardWidth * CARD_RATIO), tallest - Math.min(intro.length + 1, INTRO_ROWS));
	const cardHeight = Math.min(tallest, Math.max(shaped, faceHeight(content)));
	const stage: Stage = {
		width: inner,
		card: { width: cardWidth, height: cardHeight },
		rest: { x: Math.floor((inner - cardWidth) / 2) + cardWidth / 2, y: ABOVE + cardHeight / 2 },
	};
	const deck = deckRows(cx, model, stage, layout, ABOVE + cardHeight + BELOW);
	// The form's text takes what the deck leaves, a blank row parting it from the deck.
	const introRoom = limit - above.length - deck.length - below.length;
	const shown =
		intro.length === 0 || introRoom < 2
			? []
			: intro.length < introRoom
				? [...intro, ""]
				: [...intro.slice(0, introRoom - 2), theme.fg("dim", "…"), ""];
	const body = [...shown, ...above, ...deck, ...below];
	const rows = boxRows(theme, head, body, cx.width);
	const hits: Hit[] = [{ row: 0, col: 0, width: cx.width, height: rows.length, node }];
	const keysBoxRow = 1 + shown.length + above.length + deck.length + 1;
	for (const span of keySpans) {
		hits.push({
			row: keysBoxRow,
			col: 2 + span.col,
			width: span.width,
			height: 1,
			node,
			act: span.act,
		});
	}
	return { rows, hits };
}

defineAskCardLook("omp.swipe-deck", paintSwipeDeck);

defineAskCardMouse("omp.swipe-deck", (node, mouse, _at, cx, hit) => {
	const look = termOf<SwipeDeckLook>(node);
	const model = look.model;
	if (!model) return true;
	if (mouse.action === "press" && (mouse.button === "wheel-up" || mouse.button === "wheel-down")) {
		look.onInteract?.();
		return true;
	}
	if (mouse.action === "press" && mouse.button === "left") {
		look.onInteract?.();
		if (hit.item === "unhide") {
			model.hidden.set(false);
			model.claimKeys();
			return true;
		}
		if (hit.act) {
			cx.emit({ type: "action", key: cx.keypath, act: hit.act, mods: mouse.mods });
			return true;
		}
		model.claimKeys();
		return true;
	}
	return true;
});
