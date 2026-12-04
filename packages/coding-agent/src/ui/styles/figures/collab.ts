/** Collaboration blocks: the collab user bubble (`omp.user.collab`) and the join QR code (`omp.collab.qrcode`). */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { CollabPromptTerm, CollabQrTerm } from "../../transcript/figures/collab";
import { bubbleBlock } from "../messages/user";
import { termOf } from "../messages/fill";

function paintCollabPrompt(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const sender = termOf<CollabPromptTerm>(node).sender ?? "guest";
	const head = ` ${theme.fg("accent", `\x1b[1m«${sender}»\x1b[22m ›`)}`;
	const prompt = node.children().find(child => child.kind === "md");
	const header = { rows: [truncate(head, cx.width)], copyRows: [{ skip: 1 }] };
	return prompt ? stack([header, bubbleBlock(cx, prompt, cx.width)], 0) : header;
}

const QR_OPEN = "\x1b[47m\x1b[30m";
const QR_CLOSE = "\x1b[0m";

function paintQrCode(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const { url = "", rows = [] } = termOf<CollabQrTerm>(node);
	const need = rows.reduce((widest, row) => Math.max(widest, visibleWidth(row)), 0) + 1;
	const reason =
		cx.width < need
			? `terminal width ${cx.width}; need ${need}`
			: cx.height !== undefined && cx.height < rows.length
				? `viewport height ${cx.height}; need ${rows.length}`
				: undefined;
	if (reason === undefined) return { rows: rows.map(row => ` ${QR_OPEN}${row}${QR_CLOSE}`) };
	if (cx.height === 0) return EMPTY_BLOCK;
	const label = theme.fg("accent", "\x1b[4mJoin\x1b[24m");
	const join = cx.hyperlinks ? `\x1b]8;;${url}\x07${label}\x1b]8;;\x07` : label;
	return { rows: [truncate(`${join} ${theme.fg("warning", `QR code hidden: ${reason}.`)}`, cx.width, "")] };
}

defineRolePainter("card", "omp.user.collab", paintCollabPrompt);
defineRolePainter("col", "omp.collab.qrcode", paintQrCode);
