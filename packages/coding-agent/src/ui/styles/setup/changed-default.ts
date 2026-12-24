/**
 * Terminal look of the changed-default question (`omp.setup.changed-default`): why to try it, then
 * one bordered card per value, the picked one in the accent color. The cards stand side by side and
 * stack when the screen is narrow. Short of rows, the note goes first, then the reason, then the
 * cards shrink to a line each. The wizard frame shows the title and keys.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { boxRows } from "@oh-my-pi/pi-tui/term/painters/card";
import { padTo, spaces, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { TspTone } from "@oh-my-pi/pi-wire";
import { clip, sceneChildRows, type SceneTerm } from "./scenes";
import { termOf } from "./wizard";

/** Terminal facts of one card. */
export interface ChoiceCardTerm {
	/** Which value it is: the new default, or the old one. */
	readonly tag: string;
	readonly value: string;
	/** What omp does under it. */
	readonly detail: string;
}

/** Widest the pair of cards grows: longer lines read worse. */
const MAX_WIDTH = 96;
/** Narrowest width that still fits two cards side by side. */
const PAIR_MIN_WIDTH = 64;
const GAP = 2;
/** Lines the detail up with the digit, after the pointer. */
const DETAIL_INDENT = 2;

interface Card extends ChoiceCardTerm {
	readonly node: UiNode;
	readonly picked: boolean;
	/** `❯ 1 `: the pointer (blank when not picked) and the digit that picks it. */
	readonly lead: string;
}

function cardsOf(node: UiNode, cx: PaintContext): Card[] {
	const cards =
		node
			.children()
			.find(child => child.key() === "cards")
			?.children() ?? [];
	const pointer = cx.theme.symbols.symbol("nav.cursor");
	return cards.map((card, index) => {
		const { tone } = card.props() as { readonly tone?: TspTone };
		const picked = tone === "accent";
		const mark = picked ? cx.theme.fg("accent", pointer) : spaces(visibleWidth(pointer));
		return {
			...termOf<ChoiceCardTerm>(card)!,
			node: card,
			picked,
			lead: `${mark} ${cx.theme.fg("dim", String(index + 1))} `,
		};
	});
}

/** The rows inside a card's border. */
function faceRows(card: Card, width: number, cx: PaintContext): string[] {
	const { theme } = cx;
	const value = theme.style("strong", card.picked ? theme.fg("accent", card.value) : card.value);
	const indent = spaces(DETAIL_INDENT);
	const detail = wrap(card.detail, Math.max(1, width - indent.length));
	return [`${card.lead}${value}`, ...detail.map(row => `${indent}${theme.fg("muted", row)}`)];
}

function boxed(card: Card, rows: readonly string[], width: number, cx: PaintContext): string[] {
	const tag = cx.theme.fg(card.picked ? "accent" : "muted", card.tag);
	return boxRows(cx.theme, rows, width, tag, card.picked ? "accent" : "dim");
}

function hit(card: Card, row: number, col: number, width: number, height: number): Hit {
	return { row, col, width, height, node: card.node, act: "pick" };
}

function pairBlock(cards: readonly Card[], width: number, cx: PaintContext): Block {
	const each = Math.floor((width - GAP * (cards.length - 1)) / cards.length);
	const faces = cards.map(card => faceRows(card, each - 4, cx));
	const height = Math.max(...faces.map(face => face.length));
	const boxes = cards.map((card, index) => {
		const face = faces[index]!;
		return boxed(card, [...face, ...Array<string>(height - face.length).fill("")], each, cx);
	});
	return {
		rows: boxes[0]!.map((_, row) => boxes.map(box => padTo(box[row]!, each)).join(spaces(GAP))),
		hits: cards.map((card, index) => hit(card, 0, index * (each + GAP), each, height + 2)),
	};
}

function stackBlock(cards: readonly Card[], width: number, cx: PaintContext): Block {
	const rows: string[] = [];
	const hits: Hit[] = [];
	for (const card of cards) {
		const box = boxed(card, faceRows(card, width - 4, cx), width, cx);
		hits.push(hit(card, rows.length, 0, width, box.length));
		rows.push(...box);
	}
	return { rows, hits };
}

function lineBlock(cards: readonly Card[], width: number, cx: PaintContext): Block {
	return {
		rows: cards.map(card => `${card.lead}${card.value}  ${cx.theme.fg("muted", card.tag)}`),
		hits: cards.map((card, row) => hit(card, row, 0, width, 1)),
	};
}

defineRolePainter("col", "omp.setup.changed-default", (node, cx): Block => {
	const max = termOf<SceneTerm>(node)?.maxLines ?? Number.POSITIVE_INFINITY;
	const width = Math.min(cx.width, MAX_WIDTH);
	const cards = cardsOf(node, cx);
	let block = width >= PAIR_MIN_WIDTH ? pairBlock(cards, width, cx) : stackBlock(cards, width, cx);
	if (block.rows.length > max) block = lineBlock(cards, width, cx);
	const why = node.children().find(child => child.key() === "why");
	const reason = why ? [...sceneChildRows(why, { ...cx, width }), ""] : [];
	const lead = reason.length + block.rows.length <= max ? reason : [];
	const note = cx.theme.fg("dim", "You can change this any time in /settings.");
	return {
		rows: clip([...lead, ...block.rows, "", note], node),
		hits: block.hits?.map(each => ({ ...each, row: each.row + lead.length })),
	};
});
