/** Queued-messages band (`col` `omp.queue`): grouped one-line message rows with click-to-edit, send-now, delete and edit hint. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { richTextToSpans } from "../../../atoms";
import { keyLabel } from "../../keys/hints";
import { QUEUE_LABEL, type QueuedItemActions, type QueuedMessageGroup } from "../../dock/queue";
import { hoverAccentHighlight, hoverDangerHighlight, hoverHighlight } from "../hover";
import { chipInk, termOf } from "../messages/fill";
import { uriLink } from "../tools/file-common";

const SEND_LABEL = "[send]";

function paintQueue(node: UiNode, cx: PaintContext): Block {
	const { groups, key, itemIds, itemActions } = termOf<{
		groups: readonly QueuedMessageGroup[];
		key: string;
		itemIds?: Readonly<Record<QueuedMessageGroup["kind"], readonly string[]>>;
		itemActions?: Readonly<Record<QueuedMessageGroup["kind"], readonly QueuedItemActions[] | undefined>>;
	}>(node);
	if (!groups || groups.length === 0) return EMPTY_BLOCK;
	const theme = cx.theme;
	const room = Math.max(1, cx.width - 2);
	const line = (color: string, text: string): string => ` ${truncate(theme.fg(color, text), room)}`;
	const rows = [""];
	const hits: Hit[] = [];
	const pointer = cx.pointer;
	const hover = pointer ? cx.hovered(node) : undefined;
	const closeLabel = theme.symbols.preset === "ascii" ? "[x]" : "[×]";
	const sendWidth = visibleWidth(SEND_LABEL);
	const closeWidth = visibleWidth(closeLabel);
	const displayOptions = { singleLine: true, symbols: (key: string) => theme.symbols.symbol(key) };
	for (const group of groups) {
		rows.push(line("muted", `${QUEUE_LABEL[group.kind]}${theme.symbols.symbol("sep.dot")}${group.messages.length}`));
		const lockedCount = group.lockedCount ?? 0;
		group.messages.forEach((message, index) => {
			let text = theme.fg("dim", `  ${index + 1}. `);
			for (const span of richTextToSpans(message, displayOptions)) {
				const color = span.fg ?? span.s;
				const styled = color ? chipInk(theme, span.t, color, !span.fg) : theme.fg("dim", span.t);
				text += uriLink(cx, styled, span.href);
			}
			const rowIndex = rows.length;
			const locked = index < lockedCount;
			const itemId = itemIds?.[group.kind]?.[index] ?? "";
			const actions = itemActions?.[group.kind]?.[index];
			const canEdit = !locked && itemId !== "" && (actions?.edit ?? true);
			const canSend = !locked && itemId !== "" && (actions?.send ?? true);
			const canDelete = !locked && itemId !== "" && (actions?.delete ?? true);
			if (!pointer || (!canEdit && !canSend && !canDelete)) {
				rows.push(` ${truncate(text, room)}`);
				return;
			}
			const target = `${group.kind}:${itemId}`;
			const editAct = `queue.edit=${target}`;
			const sendAct = `queue.send=${target}`;
			const deleteAct = `queue.delete=${target}`;
			const bothWidth = sendWidth + 1 + closeWidth;
			// Keep at least 8 cells for the message text before docking right-side controls.
			const showBoth = canSend && canDelete && room >= bothWidth + 10;
			const showSendOnly = !showBoth && canSend && room >= sendWidth + 10;
			const showCloseOnly = !showBoth && !showSendOnly && canDelete && room >= closeWidth + 10;
			const controlsWidth = showBoth ? bothWidth : showSendOnly ? sendWidth : showCloseOnly ? closeWidth : 0;
			const textBudget = controlsWidth > 0 ? Math.max(1, room - controlsWidth - 2) : room;
			const cutText = truncate(text, textBudget);
			const textWidth = visibleWidth(cutText);
			const styledText = canEdit && hover?.act === editAct ? hoverHighlight(theme, cutText) : cutText;
			if (canEdit && textWidth > 0) {
				hits.push({
					row: rowIndex,
					col: 1,
					width: textWidth,
					height: 1,
					node,
					act: editAct,
					item: `edit:${target}`,
				});
			}
			if (showBoth) {
				const gap = Math.max(2, room - textWidth - bothWidth);
				const sendCol = 1 + textWidth + gap;
				const closeCol = sendCol + sendWidth + 1;
				const sendText =
					hover?.act === sendAct ? hoverAccentHighlight(theme, SEND_LABEL) : theme.fg("dim", SEND_LABEL);
				const closeText =
					hover?.act === deleteAct ? hoverDangerHighlight(theme, closeLabel) : theme.fg("dim", closeLabel);
				rows.push(` ${styledText}${" ".repeat(gap)}${sendText} ${closeText}`);
				hits.push(
					{
						row: rowIndex,
						col: sendCol,
						width: sendWidth,
						height: 1,
						node,
						act: sendAct,
						item: `send:${target}`,
					},
					{
						row: rowIndex,
						col: closeCol,
						width: closeWidth,
						height: 1,
						node,
						act: deleteAct,
						item: `delete:${target}`,
					},
				);
			} else if (showSendOnly) {
				const gap = Math.max(2, room - textWidth - sendWidth);
				const sendCol = 1 + textWidth + gap;
				const sendText =
					hover?.act === sendAct ? hoverAccentHighlight(theme, SEND_LABEL) : theme.fg("dim", SEND_LABEL);
				rows.push(` ${styledText}${" ".repeat(gap)}${sendText}`);
				hits.push({
					row: rowIndex,
					col: sendCol,
					width: sendWidth,
					height: 1,
					node,
					act: sendAct,
					item: `send:${target}`,
				});
			} else if (showCloseOnly) {
				const gap = Math.max(2, room - textWidth - closeWidth);
				const closeCol = 1 + textWidth + gap;
				const closeText =
					hover?.act === deleteAct ? hoverDangerHighlight(theme, closeLabel) : theme.fg("dim", closeLabel);
				rows.push(` ${styledText}${" ".repeat(gap)}${closeText}`);
				hits.push({
					row: rowIndex,
					col: closeCol,
					width: closeWidth,
					height: 1,
					node,
					act: deleteAct,
					item: `delete:${target}`,
				});
			} else {
				rows.push(` ${styledText}`);
			}
		});
	}
	const footerRow = rows.length;
	const footerRaw = truncate(
		theme.fg("dim", `  ${theme.symbols.symbol("tree.hook")} ${keyLabel(theme, key ?? "alt+up")} to edit`),
		room,
	);
	const footerWidth = visibleWidth(footerRaw);
	const footerText = pointer && hover?.item === "footer-edit" ? hoverHighlight(theme, footerRaw) : footerRaw;
	rows.push(` ${footerText}`);
	if (!pointer) return { rows };
	if (footerWidth > 0) {
		hits.push({
			row: footerRow,
			col: 1,
			width: footerWidth,
			height: 1,
			node,
			act: "queue.edit",
			item: "footer-edit",
		});
	}
	return {
		rows,
		hits: [{ row: 1, col: 0, width: cx.width, height: rows.length - 1, node, item: "panel" }, ...hits],
	};
}

defineRolePainter("col", "omp.queue", paintQueue);
