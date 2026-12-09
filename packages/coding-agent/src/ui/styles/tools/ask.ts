/**
 * `ask`: the form as it streams in, in a pending frame (its `<svg>` pictures drawn as they grow); answered
 * questions in an outcome-tinted frame, or the fallback text; nothing while the call waits (the ask panel holds
 * the form).
 */
import { type Accessor, signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { CellSize } from "@oh-my-pi/pi-tui/driver/images/fit";
import { releaseBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { type Block, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { paintPicture } from "@oh-my-pi/pi-tui/term/painters/image";
import { flattenLine } from "@oh-my-pi/pi-tui/text/sanitize";
import { truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { FormBlock, FormField, HtmlForm } from "../../../tools/html-form/parse";
import { MAX_PICTURE_ROWS, standaloneSvg } from "../../forms/html-form/media";
import { ASK_CANCELLED_LABEL, type AskTerm, type AskTermAnswer, formatAsyncAskDispatched } from "../../tools/ask";
import { type FigureRaster, rasterizeFigure, rasterLabel, trackFigureWork } from "../../transcript/figures/svg";
import { blockLines, CAPTION_MAX_ROWS, styled } from "../forms/html-form";
import {
	capLines,
	capMoreLines,
	frameInner,
	frameRows,
	hangingWrap,
	outcomeBg,
	PREVIEW_WINDOW_ROWS,
	statusGlyph,
	statusIcon,
	statusLine,
} from "./frame";
import { defineToolLook, isExpanded, toolProps } from "./look";

/** Answer and note rows shown collapsed / expanded. */
const COLLAPSED_ROWS = 3;
const EXPANDED_ROWS = 10;

function answerRows(theme: Theme, answer: AskTermAnswer, width: number, expanded: boolean): string[] {
	const limit = expanded ? EXPANDED_ROWS : COLLAPSED_ROWS;
	const rows = hangingWrap(" ", " ", theme.fg("text", answer.question), width);
	if (answer.shown === "") rows.push(`   ${theme.fg("dim", "(no answer)")}`);
	else {
		const prefix = ` ${theme.fg("success", theme.symbols.symbol("status.success"))} `;
		const indent = "   ";
		const lines = answer.shown
			.split("\n")
			.flatMap((line, index) =>
				hangingWrap(index === 0 ? prefix : indent, indent, theme.fg("toolOutput", line), width),
			);
		rows.push(...capMoreLines(theme, lines, limit, indent));
	}
	const notes: string[] = [];
	for (const note of answer.notes) notes.push(...hangingWrap("   ", "   ", theme.style("muted em", note), width));
	rows.push(...capMoreLines(theme, notes, limit, "   "));
	return rows;
}

/** A draft field's rows: its label over its options (preselected ones marked), or its answer well. */
function draftFieldLines(theme: Theme, field: FormField, width: number): string[] {
	const rows: string[] = [];
	if (field.label.length > 0) {
		let label = styled(theme, field.label, "text");
		if (field.required) label += theme.fg("error", " *");
		rows.push(...wrap(label, width));
	}
	if (field.kind === "text") {
		const value = field.type === "password" ? "•".repeat([...field.value].length) : flattenLine(field.value);
		const shown = value ? theme.fg("muted", value) : theme.fg("dim", field.placeholder || "type your answer");
		rows.push(truncate(`  ${shown}`, width, "…"));
		return rows;
	}
	const glyph = (on: boolean): string =>
		theme.fg(on ? "success" : "dim", field.multi ? (on ? "☑" : "☐") : on ? "◉" : "○");
	for (const option of field.options) {
		const flat = option.label.map(span => ({ ...span, text: span.text.replaceAll("\n", " ") }));
		const color = option.disabled ? "dim" : option.checked ? "muted" : "text";
		wrap(styled(theme, flat, color), Math.max(1, width - 4)).forEach((part, i) => {
			rows.push(`${i === 0 ? `  ${glyph(option.checked)} ` : "    "}${part}`);
		});
	}
	if (field.other) rows.push(`  ${glyph(false)} ${theme.fg("text", "Other: ")}${theme.fg("dim", "type your own")}`);
	return rows;
}

/** Least time between two draws of a growing `<svg>`: each draw sends the terminal a new picture. */
const REDRAW_MS = 250;

/** One draw of a draft `<svg>`. */
interface SvgDraw {
	readonly markup: string;
	readonly cell: CellSize;
	readonly theme: Theme;
}

/**
 * The raster of one draft `<svg>` as it grows: one draw at a time, the newest markup next, at most every
 * {@link REDRAW_MS}. A prefix that does not draw keeps the last raster; a superseded raster's blob is released.
 */
class DraftRaster {
	readonly #raster = signal<FigureRaster | undefined>(undefined);
	#wanted: SvgDraw;
	#drawn: SvgDraw | undefined;
	#drawnAt = 0;
	#drawing = false;

	constructor(first: SvgDraw) {
		this.#wanted = first;
		void trackFigureWork(this.#draw());
	}

	/** The last raster drawn (reactive). */
	get raster(): Accessor<FigureRaster | undefined> {
		return this.#raster;
	}

	/** Draw `next` once the running draw lands, unless it repeats the newest draw asked for. */
	want(next: SvgDraw): void {
		const wanted = this.#wanted;
		if (
			next.markup === wanted.markup &&
			next.theme === wanted.theme &&
			next.cell.w === wanted.cell.w &&
			next.cell.h === wanted.cell.h
		)
			return;
		this.#wanted = next;
		if (!this.#drawing) void trackFigureWork(this.#draw());
	}

	async #draw(): Promise<void> {
		this.#drawing = true;
		try {
			while (this.#wanted !== this.#drawn) {
				const wait = this.#drawnAt + REDRAW_MS - Date.now();
				if (wait > 0) await Bun.sleep(wait);
				const draw = this.#wanted;
				this.#drawn = draw;
				this.#drawnAt = Date.now();
				try {
					const raster = await rasterizeFigure(
						standaloneSvg(draw.markup, draw.theme),
						draw.cell,
						MAX_PICTURE_ROWS,
					);
					const old = this.#raster.peek();
					this.#raster.set(raster);
					if (old && old.blob !== raster.blob) releaseBlob(old.blob);
				} catch {
					// A prefix that does not draw yet keeps the last raster.
				}
			}
		} finally {
			this.#drawing = false;
		}
	}
}

const kRasters = Symbol("omp.ask.draftRasters");

/** A streaming ask's tool node, holding its `<svg>` rasters by content key (`c<section>.<block>`, `k<card>.<block>`). */
interface RasterHolder {
	[kRasters]?: Map<string, DraftRaster>;
}

/** The draft form's rows `width` cells wide, as the ask panel parts them, and where each drawn picture's rows run. */
interface DraftRows {
	readonly lines: string[];
	readonly pictures: { readonly start: number; readonly end: number }[];
}

/**
 * The draft form's rows `width` cells wide, parted as the ask panel parts them. Its `<svg>` pictures draw from
 * `rasters` (none where the terminal draws no images); other pictures stay stand-ins.
 */
function draftRows(
	cx: PaintContext,
	form: HtmlForm,
	width: number,
	rasters: Map<string, DraftRaster> | undefined,
): DraftRows {
	const theme = cx.theme;
	const lines: string[] = [];
	const pictures: { start: number; end: number }[] = [];
	const cell = cx.images?.cell();
	const contentLines = (key: string, block: FormBlock): string[] => {
		if (block.kind !== "svg" || !rasters || !cell) return blockLines(cx, block, width, undefined, 0);
		const draw = { markup: block.markup, cell, theme };
		let slot = rasters.get(key);
		if (slot) slot.want(draw);
		else rasters.set(key, (slot = new DraftRaster(draw)));
		const raster = slot.raster();
		if (!raster) return blockLines(cx, block, width, undefined, 0);
		const rows = paintPicture(raster, { ...cx, width }, theme.fg("muted", rasterLabel("svg", raster))).rows;
		// Where the picture lands: `lines` grows by these rows next.
		pictures.push({ start: lines.length, end: lines.length + rows.length });
		return [...rows];
	};
	// What the next row hangs under: a legend keeps the next block tight, a short caption the next field.
	let keep: "title" | "caption" | undefined;
	const part = (tight: boolean): void => {
		if (lines.length > 0 && !tight) lines.push("");
	};
	form.sections.forEach((section, s) => {
		keep = undefined;
		if (section.title.length > 0) {
			part(false);
			lines.push(...wrap(theme.style("strong", styled(theme, section.title, "text")), width));
			keep = "title";
		}
		section.blocks.forEach((block, b) => {
			if (block.kind === "field") {
				part(keep !== undefined);
				keep = undefined;
				lines.push(...draftFieldLines(theme, block.field, width));
				return;
			}
			part(keep === "title");
			const rows = contentLines(`c${s}.${b}`, block);
			lines.push(...rows);
			keep = block.kind === "text" && rows.length <= CAPTION_MAX_ROWS ? "caption" : undefined;
		});
	});
	form.cards.forEach((card, k) => {
		part(false);
		card.blocks.forEach((block, b) => {
			lines.push(...contentLines(`k${k}.${b}`, block));
		});
		lines.push(`${theme.fg("error", `← ${card.no}`)}   ${theme.fg("success", `${card.yes} →`)}`);
	});
	return { lines, pictures };
}

/** The tail of a collapsed draft: {@link PREVIEW_WINDOW_ROWS} rows, more where the cut would tear a picture. */
function draftTail(theme: Theme, { lines, pictures }: DraftRows): string[] {
	// SIXEL and iTerm2 anchor a picture on its first row: a picture cut below its top would not draw.
	const cut = lines.length - (PREVIEW_WINDOW_ROWS - 1);
	const torn = pictures.find(picture => picture.start < cut && cut < picture.end);
	return capLines(theme, lines, torn ? lines.length - torn.start + 1 : PREVIEW_WINDOW_ROWS);
}

function paintAsk(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as Partial<AskTerm> | undefined;
	const theme = cx.theme;
	const askTitle = term?.title || "Ask";
	if (term?.draft) {
		const holder: UiNode & RasterHolder = node;
		const rasters = cx.images && props.term?.showImages !== false ? (holder[kRasters] ??= new Map()) : undefined;
		const draft = draftRows(cx, term.draft, frameInner(cx.width), rasters);
		return {
			rows: frameRows(theme, cx.width, {
				head: statusLine(theme, { glyph: statusGlyph(node, cx), title: askTitle }),
				// The transcript's expand state: a live call stays unfolded natively while its body streams.
				sections: [{ lines: props.term?.expanded === true ? draft.lines : draftTail(theme, draft) }],
				border: "borderMuted",
				bg: outcomeBg("pending"),
			}),
		};
	}
	if (term?.asyncJobId) {
		const head = statusLine(theme, {
			glyph: theme.fg("accent", theme.symbols.symbol("tool.ask")),
			title: askTitle,
			description: formatAsyncAskDispatched(term.asyncJobId),
		});
		return { rows: wrap(head, cx.width) };
	}
	if (term?.cancelled) {
		const head = statusLine(theme, {
			glyph: theme.fg("muted", theme.symbols.symbol("tool.ask")),
			title: askTitle,
			titleColor: "muted",
			description: ASK_CANCELLED_LABEL,
		});
		return { rows: wrap(head, cx.width) };
	}
	if (term?.fallback !== undefined) {
		const head = statusLine(theme, { glyph: statusIcon(cx, "warning"), title: askTitle });
		const text = term.fallback ? `${head}\n${theme.fg("dim", term.fallback)}` : head;
		return { rows: wrap(text, cx.width) };
	}
	if (!term?.answers) return EMPTY_BLOCK;
	const width = cx.width;
	const inner = frameInner(width);
	const expanded = isExpanded(props);
	const content = term.answers.flatMap(answer => answerRows(theme, answer, inner, expanded));
	if (term.timedOut)
		content.push(...hangingWrap(" ", " ", theme.fg("dim", "auto-selected after timeout — not a user choice"), inner));
	const glyph = term.timedOut ? statusIcon(cx, "warning") : theme.fg("accent", theme.symbols.symbol("tool.ask"));
	return {
		rows: frameRows(theme, width, {
			head: statusLine(theme, { glyph, title: askTitle }),
			sections: content.length > 0 ? [{ lines: content }] : [],
			border: "borderMuted",
			bg: outcomeBg(term.timedOut ? "warning" : "success"),
		}),
	};
}

defineToolLook("ask", { paint: paintAsk, margin: true, animated: true });
