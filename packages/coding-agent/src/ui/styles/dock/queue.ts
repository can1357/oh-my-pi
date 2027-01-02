/** Queued-messages band (`col` `omp.queue`): grouped one-line message rows and the edit hint. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { richTextToSpans } from "../../../atoms";
import { keyLabel } from "../../keys/hints";
import { QUEUE_LABEL, type QueuedMessageGroup } from "../../dock/queue";
import { chipInk, termOf } from "../messages/fill";
import { uriLink } from "../tools/file-common";

function paintQueue(node: UiNode, cx: PaintContext): Block {
	const { groups, key, sent } = termOf<{
		groups: readonly QueuedMessageGroup[];
		key: string;
		sent: number;
	}>(node);
	if (!groups || groups.length === 0) return EMPTY_BLOCK;
	const theme = cx.theme;
	const room = Math.max(1, cx.width - 2);
	const line = (color: string, text: string): string => ` ${truncate(theme.fg(color, text), room)}`;
	const rows = [""];
	const displayOptions = { singleLine: true, symbols: (key: string) => theme.symbols.symbol(key) };
	const sections = groups.flatMap(({ kind, messages }) => {
		const taken = kind === "steering" ? sent : 0;
		return [
			{ label: "Sent", messages: messages.slice(0, taken), editable: false },
			{ label: QUEUE_LABEL[kind], messages: messages.slice(taken), editable: true },
		].filter(section => section.messages.length > 0);
	});
	for (const section of sections) {
		rows.push(line("muted", `${section.label}${theme.symbols.symbol("sep.dot")}${section.messages.length}`));
		section.messages.forEach((message, index) => {
			let text = theme.fg("dim", `  ${index + 1}. `);
			for (const span of richTextToSpans(message, displayOptions)) {
				const color = span.fg ?? span.s;
				const styled = color ? chipInk(theme, span.t, color, !span.fg) : theme.fg("dim", span.t);
				text += uriLink(cx, styled, span.href);
			}
			rows.push(` ${truncate(text, room)}`);
		});
	}
	if (sections.some(section => section.editable)) {
		rows.push(line("dim", `  ${theme.symbols.symbol("tree.hook")} ${keyLabel(theme, key ?? "alt+up")} to edit`));
	}
	return { rows };
}

defineRolePainter("col", "omp.queue", paintQueue);
