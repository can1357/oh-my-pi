/**
 * `ask`: the form as it streams in, in a pending frame; answered questions in an outcome-tinted frame, or the
 * fallback text; nothing while the call waits (the ask panel holds the form).
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { flattenLine } from "@oh-my-pi/pi-tui/text/sanitize";
import { truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { FormField, HtmlForm } from "../../../tools/html-form/parse";
import type { AskTerm, AskTermAnswer } from "../../tools/ask";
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

/** The draft form's rows `width` cells wide, parted as the ask panel parts them; pictures stay stand-ins. */
function draftLines(cx: PaintContext, form: HtmlForm, width: number): string[] {
	const theme = cx.theme;
	const lines: string[] = [];
	// What the next row hangs under: a legend keeps the next block tight, a short caption the next field.
	let keep: "title" | "caption" | undefined;
	const part = (tight: boolean): void => {
		if (lines.length > 0 && !tight) lines.push("");
	};
	for (const section of form.sections) {
		keep = undefined;
		if (section.title.length > 0) {
			part(false);
			lines.push(...wrap(theme.style("strong", styled(theme, section.title, "text")), width));
			keep = "title";
		}
		for (const block of section.blocks) {
			if (block.kind === "field") {
				part(keep !== undefined);
				keep = undefined;
				lines.push(...draftFieldLines(theme, block.field, width));
				continue;
			}
			const rows = blockLines(cx, block, width, undefined, 0);
			part(keep === "title");
			lines.push(...rows);
			keep = block.kind === "text" && rows.length <= CAPTION_MAX_ROWS ? "caption" : undefined;
		}
	}
	for (const card of form.cards) {
		part(false);
		for (const block of card.blocks) lines.push(...blockLines(cx, block, width, undefined, 0));
		lines.push(`${theme.fg("error", `← ${card.no}`)}   ${theme.fg("success", `${card.yes} →`)}`);
	}
	return lines;
}

function paintAsk(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as Partial<AskTerm> | undefined;
	const theme = cx.theme;
	if (term?.draft) {
		const lines = draftLines(cx, term.draft, frameInner(cx.width));
		return {
			rows: frameRows(theme, cx.width, {
				head: statusLine(theme, { glyph: statusGlyph(node, cx), title: "Ask" }),
				// The transcript's expand state: a live call stays unfolded natively while its body streams.
				sections: [{ lines: props.term?.expanded === true ? lines : capLines(theme, lines, PREVIEW_WINDOW_ROWS) }],
				border: "borderMuted",
				bg: outcomeBg("pending"),
			}),
		};
	}
	if (term?.fallback !== undefined) {
		const head = statusLine(theme, { glyph: statusIcon(cx, "warning"), title: "Ask" });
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
			head: statusLine(theme, { glyph, title: "Ask" }),
			sections: content.length > 0 ? [{ lines: content }] : [],
			border: "borderMuted",
			bg: outcomeBg(term.timedOut ? "warning" : "success"),
		}),
	};
}

defineToolLook("ask", { paint: paintAsk, margin: true, animated: true });
