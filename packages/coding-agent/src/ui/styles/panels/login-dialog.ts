/**
 * The sign-in flow: a titled box with the instructions, prompts, answers and
 * progress, and the sign-in link under it. The link rows span the full width
 * with nothing before or after them, so a terminal selection of the link
 * copies only the URL.
 */
import { type Block, defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { inputLine } from "@oh-my-pi/pi-tui/term/painters/prefs";
import { wrap } from "@oh-my-pi/pi-tui/text/width";
import type { LoginPiece } from "../../overlays/panels/login-dialog";
import { boxRows, termOf } from "./common";

const link = (url: string, text: string) => `\x1b]8;;${url}\x07${text}\x1b]8;;\x07`;

defineRolePainter("col", "omp.login", (node, cx): Block => {
	const theme = cx.theme;
	if (cx.width < 6 || cx.height === 0) return EMPTY_BLOCK;
	const inner = cx.width - 4;
	const term = termOf<{ title: string; pieces: readonly LoginPiece[]; caret: boolean }>(node);
	const content: string[] = [];
	const links: string[] = [];
	let sectionStart = 0;
	let promptStart = 0;
	let fieldEnd = 0;
	for (const piece of term.pieces ?? []) {
		switch (piece.kind) {
			case "spacer":
				content.push("");
				sectionStart = content.length;
				break;
			case "url":
				// Grouped methods pass a browser-handoff label, but the rows are already
				// OSC 8 links and the footer carries the "Open sign-in page" action, so the
				// label would only add rows that push the real URL out of a short dialog.
				// Draw the URL itself, exactly as the non-hyperlink path does, so a
				// terminal selection always copies a URL and the block is one size.
				for (const row of wrap(piece.url, cx.width)) {
					links.push(theme.fg("accent", link(piece.url, row)));
				}
				break;
			case "text": {
				for (const row of wrap(
					theme.fg(piece.style, piece.href ? link(piece.href, piece.text) : piece.text),
					inner,
				)) {
					content.push(row);
				}
				break;
			}
			case "field": {
				const raw = piece.field.text();
				const text = piece.field.secret ? "•".repeat([...raw].length) : raw;
				const cursor = piece.field.cursor();
				content.push(term.caret ? `> ${inputLine(text, cursor, inner - 2, "").trimEnd()}` : `> ${text}`);
				promptStart = sectionStart;
				fieldEnd = content.length;
				const error = piece.field.error();
				if (error) content.push(...wrap(theme.fg("error", error), inner));
				break;
			}
		}
	}
	let visible = content;
	let borders = 2;
	const max = cx.height;
	if (max !== undefined && content.length + borders + links.length > max) {
		// Keep the prompt through its input ahead of progress and links. Never display a partial URL.
		const required = fieldEnd ? fieldEnd - promptStart : Math.min(1, content.length);
		borders = Math.min(borders, Math.max(0, max - required));
		if (required + borders + links.length > max) links.length = 0;
		const room = max - borders - links.length;
		const end = fieldEnd ? Math.max(fieldEnd, Math.min(content.length, promptStart + room)) : content.length;
		visible = content.slice(Math.max(0, end - room), end);
	}
	const rows = boxRows(theme, term.title ?? "", visible, cx.width);
	if (borders < 2) rows.shift();
	if (borders === 0) rows.pop();
	rows.push(...links);
	return { rows };
});
