/**
 * `omp.assistant` / `omp.assistant.rewound` columns: the assistant's reply
 * as transcript rows.
 *
 * - Text: Markdown with the standard inset, code fences drawn literally at column 0,
 *   and prose in `assistantMessageText` when the theme sets it. Spoken replies use
 *   plain text with accent and italic styling.
 * - Thinking: italic Markdown in `thinkingText`, set off from what follows
 *   by a blank row. Hidden thinking draws nothing; while it streams, a
 *   pulsing `✻ Thinking` line (with tokens and speed when known) follows
 *   the reply.
 * - Images: drawn one cell in where the terminal draws images, else
 *   `[Image: mime]` in `toolOutput`; after a blank row (tool-result images
 *   share one).
 * - The turn-ending error: `Error: …` wrapped under a hanging indent, capped
 *   at 8 rows with a `… +N more lines` expansion hint while collapsed
 *   (hidden while the same error is pinned and collapsed); the abort label;
 *   or the recovered-retry note, each after a blank row.
 * - The live connection line (`omp.assistant.request`): a spinner frame and
 *   its `term` head, then its details, each span in its theme color, after a
 *   blank row.
 * - The turn's usage footer (`omp.turn.usage`): an accent clock, then its
 *   text dim, right under the reply; the copy action stays native.
 * - Markers draw as dividers; the rewound tag is native-only.
 * - While a block streams, the rows before it and its finished head are
 *   reported stable.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import {
	appendSelection,
	BLANK_LINE_ROW,
	DECORATIVE_ROW,
	offsetSelection,
	offsetSelectionRow,
	selectableSpanRow,
	type SelectionRow,
	selectionRowsOf,
	sliceSelection,
	trimmedEndCol,
	wrapWithSelection,
} from "@oh-my-pi/pi-tui/term/selection";
import { paintImage } from "@oh-my-pi/pi-tui/term/painters/image";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { spinnerFrame } from "@oh-my-pi/pi-tui/term/painters/spinner";
import { routedLinkSchemes } from "@oh-my-pi/pi-tui/term/painters/md";
import {
	type MarkdownLook,
	markdownLook,
	renderMarkdownFrame,
	takeExtensionLinks,
} from "@oh-my-pi/pi-tui/text/markdown/index";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { formatNumber } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { RichTextTermChip } from "../../../atoms";
import { providerDisplayText } from "../../transcript/provider-text";
import { terminalPaddingX } from "../terminal-padding";
import { expandKeyLabel } from "../../keys/hints";
import { hexFg, paddedTextBlock, propsOf, termOf } from "./fill";
import { paintRichTextChips } from "./user";
import { imageLink } from "../tools/file-common";
import type { RequestRow, RequestTerm } from "../../transcript/messages/request-line";

/** Facets of the hidden-thinking pulse. */
const PULSE_FRAMES = ["✻", "✼", "❉", "❊", "✺", "✹", "✸", "✶"] as const;
/** Mean dwell of a pulse frame (ms). */
const PULSE_FRAME_MS = 150;
/** Speed (tok/s) at which the speed badge reaches the full accent. */
const SPEED_MAX = 200;

interface AssistantTerm {
	thinkingDots?: { tokens: number; rate: number };
}

interface ProseTerm {
	source?: string;
	chips?: readonly RichTextTermChip[];
	links?: ReadonlyMap<string, string>;
	deferFigures?: boolean;
}

interface SectionTerm {
	hidden?: boolean;
	spaceAfter?: boolean;
}

interface ErrorTerm {
	preview?: string;
	hidden?: boolean;
}

/** Block of a failed turn's message: `Error: ` + first line, every later row under a 2-cell hang. */
function errorBlock(theme: Theme, message: string, width: number, maxRows: number): Block {
	const lines = replaceTabs(message)
		.split("\n")
		.map(line => line.trim())
		.filter(line => line.length > 0);
	if (lines.length === 0) lines.push("Unknown error");
	const paddingX = terminalPaddingX();
	const pad = " ".repeat(paddingX);
	const wrapWidth = Math.max(1, width - 2 * paddingX - 2);
	const rows: string[] = [];
	const selection: SelectionRow[] = [];
	lines.forEach((line, index) => {
		const wrapped = wrapWithSelection(theme.fg("error", index === 0 ? `Error: ${line}` : line), wrapWidth);
		wrapped.rows.forEach((row, part) => {
			const offset = rows.length === 0 ? paddingX : paddingX + 2;
			if (rows.length === 0) rows.push(`${pad}${row}`);
			// A wrapped continuation keeps the line's color through its hang; a new line's hang is plain.
			else rows.push(`${pad}${part === 0 ? "  " : theme.fg("error", "  ")}${row}`);
			const rowSel = wrapped.selection[part];
			selection.push(rowSel ? offsetSelectionRow(rowSel, 0, offset) : DECORATIVE_ROW);
		});
	});
	if (rows.length <= maxRows) return { rows, selection };
	const hidden = rows.length - maxRows;
	const hint = `${pad}${theme.fg("dim", `  … +${hidden} more line${hidden === 1 ? "" : "s"} (${expandKeyLabel(theme)} to expand)`)}`;
	const keptSelection = sliceSelection(selection, 0, maxRows);
	return {
		rows: [...rows.slice(0, maxRows), hint],
		selection: [...keptSelection, selectableSpanRow(paddingX + 2, trimmedEndCol(hint))],
	};
}

/** Rows of a failed turn's message: `Error: ` + first line, every later row under a 2-cell hang. */
export function errorRows(theme: Theme, message: string, width: number, maxRows: number): string[] {
	return [...errorBlock(theme, message, width, maxRows).rows];
}

interface ReplyFrame {
	readonly rows: readonly string[];
	readonly stable: number;
	readonly hits?: readonly Hit[];
	readonly selection?: readonly SelectionRow[];
}

// The markdown renderer already reuses the settled paragraphs of the open block. Earlier message
// blocks (often the entire thinking trace) are *not* streams: keep their final render with the node.
const kCompleted = Symbol("omp.assistant.completed-markdown");

interface MarkdownNode extends UiNode {
	[kCompleted]?: {
		source: string;
		width: number;
		theme: Theme;
		paddingX: number;
		hyperlinks: boolean;
		textStyle: string | undefined;
		schemes: readonly string[] | undefined;
		look: MarkdownLook;
		frame: ReplyFrame;
	};
}

function markdownRows(child: MarkdownNode, cx: PaintContext, thinking: boolean): ReplyFrame {
	const props = propsOf<{ text: string; stream: boolean }>(child);
	const term = termOf<ProseTerm>(child);
	const { width, theme, hyperlinks } = cx;
	const text = term.source ?? props.text ?? "";
	const source = term.chips?.length ? paintRichTextChips(theme, text, term.chips, hyperlinks) : text;
	const paddingX = terminalPaddingX();
	const textStyle = thinking
		? "thinkingText em"
		: theme.has("assistantMessageText")
			? "assistantMessageText"
			: undefined;
	const schemes = thinking ? undefined : routedLinkSchemes();
	const look = markdownLook();
	const links = thinking ? undefined : term.links;
	// A host link resolver can change its targets in place.
	const cacheable = !props.stream && !links?.size;
	if (cacheable) {
		const last = child[kCompleted];
		if (
			last &&
			last.source === source &&
			last.width === width &&
			last.theme === theme &&
			last.paddingX === paddingX &&
			last.hyperlinks === hyperlinks &&
			last.textStyle === textStyle &&
			last.schemes === schemes &&
			last.look === look
		)
			return last.frame;
	}
	let frame: ReplyFrame = renderMarkdownFrame(source, width, {
		theme,
		paddingX,
		codeIndent: thinking ? undefined : 0,
		textStyle,
		stream: props.stream === true,
		hyperlinks,
		linkTarget: links?.size
			? href => {
					const target = links.get(href);
					return target === undefined || providerDisplayText(target) !== target ? undefined : target;
				}
			: undefined,
		linkSchemes: schemes?.length ? schemes : undefined,
	});
	if (schemes?.length) {
		const hits: Hit[] = [];
		const rows = frame.rows.map((line, row) => {
			const taken = takeExtensionLinks(line);
			for (const link of taken.links)
				hits.push({ row, col: link.start, width: link.end - link.start, height: 1, node: child, item: link.href });
			return taken.row;
		});
		frame = {
			rows,
			stable: frame.stable,
			...(hits.length > 0 ? { hits } : {}),
			...(frame.selection ? { selection: frame.selection } : {}),
		};
	}
	if (cacheable) child[kCompleted] = { source, width, theme, paddingX, hyperlinks, textStyle, schemes, look, frame };
	return frame;
}

function pulseRow(cx: PaintContext, dots: { tokens: number; rate: number }): string {
	const theme = cx.theme;
	const frame = cx.reduceMotion ? 0 : Math.floor(cx.now() / PULSE_FRAME_MS) % PULSE_FRAMES.length;
	let row = `${" ".repeat(terminalPaddingX())}${theme.fg("thinkingText", PULSE_FRAMES[frame]!)}${theme.fg("muted", " Thinking")}`;
	if (dots.rate >= 0.05) {
		const rate = Math.min(SPEED_MAX, dots.rate);
		if (dots.tokens > 0) row += theme.fg("dim", ` · ${formatNumber(dots.tokens)}`);
		const text = ` · ${rate.toFixed(1)} toks/s`;
		// Dim at rest, brightening toward the accent as the stream speeds up (eased so mid speeds already tint).
		row +=
			theme.depth === "truecolor"
				? hexFg(mixHex(theme.hex("dim"), theme.hex("accent"), Math.sqrt(rate / SPEED_MAX)), text)
				: theme.fg("muted", text);
	}
	return row;
}

/** `from` moved `share` of the way to `to` (both `#rrggbb`). */
function mixHex(from: string, to: string, share: number): string {
	const a = Number.parseInt(from.slice(1), 16);
	const b = Number.parseInt(to.slice(1), 16);
	let out = 0;
	for (const shift of [16, 8, 0]) {
		const x = (a >> shift) & 255;
		const y = (b >> shift) & 255;
		out |= Math.round(x + (y - x) * share) << shift;
	}
	return `#${out.toString(16).padStart(6, "0")}`;
}

function imageBlock(cx: PaintContext, image: UiNode): Block {
	const mime = termOf<{ mime: string }>(image).mime ?? propsOf<{ alt: string }>(image).alt ?? "image";
	const label = cx.theme.fg("toolOutput", `[Image: ${mime}]`);
	const paddingX = terminalPaddingX();
	// The placeholder links to the image's file (a blob copy of its bytes).
	if (!cx.images) {
		const row = `${" ".repeat(paddingX)}${imageLink(cx, label, propsOf<{ blob?: string }>(image).blob)}`;
		return { rows: [row], selection: [selectableSpanRow(paddingX, trimmedEndCol(row))] };
	}
	const inner = Object.create(cx, { width: { value: Math.max(1, cx.width - 1), enumerable: true } }) as PaintContext;
	const painted = paintImage(image, inner, label);
	return {
		rows: painted.rows.map(row => ` ${row}`),
		selection: offsetSelection(selectionRowsOf(painted), 0, 1),
	};
}

function paintAssistant(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const rows: string[] = [];
	const selection: SelectionRow[] = [];
	let nextTableId = 0;
	const hits: Hit[] = [];
	let stable = 0;
	let rendered = false;
	let toolImages = false;
	let pulsed = false;
	let afterFigure = false;
	let deferredAt = Number.POSITIVE_INFINITY;
	const dots = termOf<AssistantTerm>(node).thinkingDots;
	const pushBlank = (): void => {
		rows.push("");
		selection.push(BLANK_LINE_ROW);
	};
	const pushBlock = (block: {
		readonly rows: readonly string[];
		readonly selection?: readonly SelectionRow[];
	}): void => {
		if (block.rows.length === 0) return;
		const rowOffset = rows.length;
		rows.push(...block.rows);
		nextTableId = appendSelection(selection, selectionRowsOf(block), rowOffset, 0, nextTableId);
	};
	const pulse = (): void => {
		if (pulsed) return;
		pulsed = true;
		if (!dots) return;
		if (rows.length > 0) pushBlank();
		const row = pulseRow(cx, dots);
		rows.push(row);
		selection.push(selectableSpanRow(terminalPaddingX(), trimmedEndCol(row)));
	};
	const streamed = (frame: ReplyFrame, streaming: boolean): void => {
		if (streaming) stable = rows.length + frame.stable;
		pushBlock(frame);
	};
	for (const child of node.children()) {
		const role = propsOf<{ role: string }>(child).role ?? "";
		const key = child.key() ?? "";
		if (role === "omp.assistant.spoken") {
			const { spans } = propsOf<{ spans: readonly TspSpan[] }>(child);
			pushBlock(paddedTextBlock(styledText(theme, spans), cx.width));
		} else if (role === "omp.figure.chart.pending") {
			// A late chart goes here, not after prose already committed to scrollback.
			deferredAt = Math.min(deferredAt, rows.length);
			afterFigure = rendered;
		} else if (
			role === "omp.embed" ||
			role === "omp.figure.svg" ||
			role === "omp.figure.code" ||
			role === "omp.figure.chart"
		) {
			const figure = cx.paint(child, cx.width);
			if (figure.rows.length > 0) {
				if (rendered) pushBlank();
				pushBlock(figure);
				rendered = true;
				afterFigure = true;
			} else if (role === "omp.figure.chart") {
				afterFigure = rendered;
			}
		} else if (child.kind === "md") {
			const frame = markdownRows(child, cx, false);
			if (afterFigure && frame.rows.length) pushBlank();
			afterFigure = false;
			// The streaming source is replaced by its figure, so its rows cannot retire yet.
			if (termOf<ProseTerm>(child).deferFigures) deferredAt = Math.min(deferredAt, rows.length);
			for (const hit of frame.hits ?? []) hits.push({ ...hit, row: rows.length + hit.row });
			streamed(frame, propsOf<{ stream: boolean }>(child).stream === true);
			rendered ||= frame.rows.length > 0;
		} else if (child.kind === "section" && role.startsWith("omp.thinking")) {
			const term = termOf<SectionTerm>(child);
			if (term.hidden) continue;
			const body = child.children().find(c => c.kind === "md");
			if (body) {
				const frame = markdownRows(body, cx, true);
				streamed(frame, propsOf<{ stream: boolean }>(body).stream === true);
				rendered ||= frame.rows.length > 0;
			}
			if (term.spaceAfter) pushBlank();
		} else if (role === "omp.thinking.extension") {
			// Extension thinking renderers draw under their thinking block.
			const extension = cx.paint(child, cx.width);
			pushBlock(extension);
			rendered ||= extension.rows.length > 0;
		} else if (child.kind === "image" && key.startsWith("i")) {
			if (rendered) pushBlank();
			pushBlock(imageBlock(cx, child));
			rendered = true;
		} else if (child.kind === "image") {
			pulse();
			if (!toolImages) pushBlank();
			toolImages = true;
			pushBlock(imageBlock(cx, child));
		} else if (role === "omp.assistant.abort") {
			pulse();
			const text =
				propsOf<{ spans: readonly { t: string }[] }>(child)
					.spans?.map(span => span.t)
					.join("") ?? "";
			pushBlank();
			pushBlock(paddedTextBlock(theme.fg("error", text), cx.width));
		} else if (role === "omp.assistant.request") {
			pulse();
			const term = termOf<RequestTerm>(child);
			if (!term.head?.length) continue;
			if (rows.length > 0) pushBlank();
			const line = (row: RequestRow): string => row.map(span => theme.fg(span.s ?? "muted", span.t)).join("");
			pushBlock(paddedTextBlock(`${theme.fg("accent", spinnerFrame(cx, "orbit"))} ${line(term.head)}`, cx.width));
			for (const row of term.details ?? []) pushBlock(paddedTextBlock(line(row), cx.width));
		} else if (role === "omp.assistant.recovered") {
			pulse();
			pushBlank();
			pushBlock(paddedTextBlock(theme.fg("dim", termOf<{ note: string }>(child).note ?? ""), cx.width));
		} else if (role === "omp.error") {
			pulse();
			const term = termOf<ErrorTerm>(child);
			if (term.hidden) continue;
			const message = child.children().find(c => propsOf<{ role: string }>(c).role === "omp.error.message");
			const lines = message ? propsOf<{ lines: number }>(message).lines : undefined;
			pushBlank();
			pushBlock(errorBlock(theme, term.preview ?? "", cx.width, lines ?? Number.POSITIVE_INFINITY));
		} else if (role === "omp.turn.usage") {
			pulse();
			const label = child.children().find(c => c.key() === "text");
			const text = label ? propsOf<{ text: string }>(label).text : undefined;
			if (text)
				pushBlock(
					paddedTextBlock(
						`${theme.fg("accent", theme.symbols.symbol("icon.time"))} ${theme.fg("dim", text)}`,
						cx.width,
					),
				);
		} else if (role.startsWith("omp.marker.")) {
			pulse();
			pushBlock(cx.paint(child, cx.width));
		}
	}
	pulse();
	stable = Math.min(stable, deferredAt);
	return {
		rows,
		...(stable > 0 ? { stable } : {}),
		...(hits.length > 0 ? { hits } : {}),
		...(selection.length > 0 ? { selection } : {}),
	};
}

defineRolePainter("col", "omp.assistant", paintAssistant);
defineRolePainter("col", "omp.assistant.rewound", paintAssistant);
