/**
 * `omp.app.live`: the call panel, a box around a two-row energy spectrum, the
 * transcript, the dim context field and, while one shows, its notice; the
 * status and key hints sit on its bottom edge.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { inputLine } from "@oh-my-pi/pi-tui/term/painters/prefs";
import { type Block, defineRolePainter, roleOf } from "@oh-my-pi/pi-tui/term/paint";
import { renderSpans } from "@oh-my-pi/pi-tui/text/highlight";
import { padTo, truncate, truncateStart, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { TspInputProps, TspSpan, TspText, TspTextProps } from "@oh-my-pi/pi-wire";
import type { LiveCardTerm } from "../../../apps/live-visualizer/live-visualizer";
import { type LivePhase, PHASE_COLORS, PHASE_ICONS } from "../../../apps/live-visualizer/model";
import { actionKeyId, keyLabel } from "../../../keys/hints";
import { findNode } from "../../../node-tree";

const BLOCKS = [" ", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const SPECTRUM_ROWS = 2;

/** Spectrum rows `width` cells wide at `frame` for `energy` (0..1). */
function spectrum(frame: number, energy: number, width: number): string[] {
	const steps = BLOCKS.length - 1;
	const rows = Array.from({ length: SPECTRUM_ROWS }, () => "");
	for (let column = 0; column < width; column++) {
		const carrier = 0.5 + 0.5 * Math.sin(frame * 0.43 + column * 0.71);
		const shimmer = 0.5 + 0.5 * Math.sin(frame * 0.19 - column * 1.17);
		const height = Math.round(energy * (0.3 + carrier * 0.5 + shimmer * 0.2) * SPECTRUM_ROWS * steps);
		for (let row = 0; row < SPECTRUM_ROWS; row++) {
			const above = (SPECTRUM_ROWS - row - 1) * steps;
			rows[row] += BLOCKS[Math.max(0, Math.min(steps, height - above))];
		}
	}
	return rows;
}

/** Spans of the card's text child with `role`. */
function spansWithRole(card: UiNode, role: string): readonly TspSpan[] {
	return (findNode(card, child => roleOf(child) === role)?.props() as TspTextProps | undefined)?.spans ?? [];
}

/** The context field after its prompt: the text around the caret, or the dim placeholder (no caret: the field is quiet until used). */
function fieldRow(theme: Theme, props: TspInputProps, width: number): string {
	const text = props.text ?? "";
	const promptSpans = props.prompt ?? "";
	const styledPrompt = typeof promptSpans === "string" ? promptSpans : renderSpans(promptSpans, theme);
	const prompt = truncate(styledPrompt, width, theme.symbols.ellipsis);
	const room = width - visibleWidth(prompt);
	if (text !== "") return `${prompt}${inputLine(text, props.cursor ?? text.length, room, "")}`;
	const placeholder = typeof props.placeholder === "string" ? props.placeholder : "";
	return `${prompt}${theme.fg("dim", truncate(placeholder, Math.max(0, room), theme.symbols.ellipsis))}`;
}

defineRolePainter("card", "omp.app.live", (node, cx): Block => {
	const theme = cx.theme;
	const facts = (node.props() as { term?: LiveCardTerm }).term;
	const phase = (facts?.phase ?? "connecting") as LivePhase;
	const frame = facts?.frame ?? 0;
	const width = Math.max(2, cx.width);
	const round = width >= 4;
	const inner = round ? width - 4 : width - 2;
	const border = (text: string) => theme.fg("border", text);
	const color = phase === "muted" ? "dim" : phase === "error" ? "error" : "success";
	const transcript = truncateStart(
		spansWithRole(node, "omp.app.live.transcript")
			.map(span => span.t)
			.join(""),
		inner,
	);
	const notice = spansWithRole(node, "omp.app.live.notice");
	const field = (findNode(node, child => child.kind === "input")?.props() ?? {}) as TspInputProps;
	const body = [
		...spectrum(frame, facts?.energy ?? 0, inner).map(row => theme.fg(color, row)),
		`${theme.fg("accent", transcript)}${" ".repeat(Math.max(0, inner - visibleWidth(transcript)))}`,
		fieldRow(theme, field, inner),
		...(notice.some(span => span.t !== "")
			? [truncate(renderSpans(notice, theme), inner, theme.symbols.ellipsis)]
			: []),
	];
	const box = round
		? theme.symbols.box
		: { topLeft: "┌", topRight: "┐", bottomLeft: "└", bottomRight: "┘", horizontal: "─", vertical: "│" };
	const right = width > 1;
	const rows = [border(`${box.topLeft}${box.horizontal.repeat(width - 2)}${right ? box.topRight : ""}`)];
	for (const row of body) {
		rows.push(
			round
				? `${border(box.vertical)} ${padTo(row, inner)} ${border(box.vertical)}`
				: `${border(box.vertical)}${padTo(row, inner)}${right ? border(box.vertical) : ""}`,
		);
	}
	const frames = theme.symbols.spinnerFrames;
	const icon = phase === "working" && frames.length > 0 ? frames[frame % frames.length] : PHASE_ICONS[phase];
	const status = `${icon} ${phase}`;
	const edge = width - 2;
	const keys = field.text
		? `${keyLabel(theme, actionKeyId("tui.input.submit", "enter"))} add · ${keyLabel(theme, "escape")} clear`
		: `${keyLabel(theme, "space")} mute · ${keyLabel(theme, "escape")} end`;
	const full = ` ${status} · ${keys} `;
	const short = ` ${status} `;
	const label = edge >= visibleWidth(full) + 1 ? full : edge >= visibleWidth(short) + 1 ? short : "";
	const corner = right ? box.bottomRight : "";
	if (label === "") rows.push(border(`${box.bottomLeft}${box.horizontal.repeat(edge)}${corner}`));
	else {
		const fill = Math.max(0, edge - visibleWidth(label) - 1);
		rows.push(
			`${border(`${box.bottomLeft}${box.horizontal}`)}${theme.fg(PHASE_COLORS[phase], truncate(label, edge - 1))}${border(`${box.horizontal.repeat(fill)}${corner}`)}`,
		);
	}
	return { rows };
});
