/**
 * Terminal look of the todo HUD (`col` `omp.hud.todo`): a blank row, a bold
 * accent `TODO`, then the stage window one cell in on a spine. Each stage
 * block opens with `├─ ` and continues with `│  `; stage titles are bold
 * accent (active) or muted, with a dim ` · done/total`; tasks hang off dim
 * `├─`/`└─` branches as `☐ task` in their status color (done `☑` struck,
 * success; dropped struck, error; in progress or matched, accent; pending,
 * dim), notes counted as a dim italic superscript. An elbow tail `└─────`
 * closes the spine; overall progress paints spine, bend and tail accent in
 * reading order. Wide rows wrap under their own content beside the spine.
 *
 * `todoCompactLine` is the folded form the status row docks right on short
 * terminals: `TODO 2/5 · ☐ next task`.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { replaceTabs, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { terminalPaddingX } from "../terminal-padding";
import type { TodoItem } from "../../../tools/details/todo";
import { moreStages, nextTodo, type TodoHudModel, type TodoWindow } from "../../dock/todo";
import { hoverAccentHighlight, hoverDangerHighlight, hoverHighlight } from "../hover";
import { termOf } from "../messages/fill";

/** Cells of the closing tail (hook plus horizontals). */
const TAIL = 6;
const SUPERSCRIPT = "⁰¹²³⁴⁵⁶⁷⁸⁹";

/** ` ⁺²`: how many notes a task carries. */
function noteMarker(theme: Theme, count: number): string {
	if (count <= 0) return "";
	const digits = [...String(count)].map(digit => SUPERSCRIPT[Number(digit)] ?? digit).join("");
	return theme.style("dim em", ` ⁺${digits}`);
}

/** A task as the HUD lists it: box and text in its status color, then its note marker. */
export function todoLine(theme: Theme, todo: TodoItem, matched: boolean): string {
	const symbols = theme.symbols;
	const unchecked = symbols.symbol("checkbox.unchecked");
	const content = replaceTabs(todo.content);
	const marker = noteMarker(theme, todo.notes?.length ?? 0);
	switch (todo.status) {
		case "completed":
			return `${theme.fg("success", `${symbols.symbol("checkbox.checked")} ${theme.style("strike", content)}`)}${marker}`;
		case "abandoned":
			return `${theme.fg("error", `${unchecked} ${theme.style("strike", content)}`)}${marker}`;
		case "in_progress":
			return `${theme.fg("accent", `${unchecked} ${content}`)}${marker}`;
		default:
			return `${theme.fg(matched ? "accent" : "dim", `${unchecked} ${content}`)}${marker}`;
	}
}

/** One content row of the window: its first line and how its wrapped lines hang. */
interface ContentRow {
	/** Leading connector cells (styled) and their width; continuation lines take `hang` instead. */
	readonly lead: string;
	readonly hang: string;
	readonly leadWidth: number;
	readonly body: string;
	/** Starts a stage block (`├─` on the spine). */
	readonly opens: boolean;
	/** Summary or overflow row that expands/collapses on click. */
	readonly toggleable?: boolean;
}

function windowRows(theme: Theme, view: TodoWindow): ContentRow[] {
	const tree = theme.symbols;
	const dim = (text: string): string => theme.fg("dim", text);
	const rows: ContentRow[] = [];
	for (const stage of view.stages) {
		const progress = dim(` · ${stage.closed}/${stage.phase.tasks.length}`);
		const name = stage.active ? theme.style("strong", theme.fg("accent", stage.name)) : theme.fg("muted", stage.name);
		rows.push({
			lead: "",
			hang: "",
			leadWidth: 0,
			body: `${name}${progress}`,
			opens: true,
		});
		const tasks = stage.tasks;
		if (!tasks) continue;
		const lines: { readonly body: string; readonly toggleable?: boolean }[] = tasks.items.map(todo => ({
			body: todoLine(theme, todo, view.matched(todo)),
		}));
		if (tasks.summary) lines.push({ body: theme.fg("muted", tasks.summary), toggleable: true });
		lines.forEach((entry, index) => {
			const last = index === lines.length - 1;
			const branch = tree.symbol(last ? "tree.last" : "tree.branch");
			const width = visibleWidth(branch) + 1;
			rows.push({
				lead: `${dim(branch)} `,
				hang: last ? " ".repeat(width) : `${dim(tree.symbol("tree.vertical"))}${" ".repeat(width - 1)}`,
				leadWidth: width,
				body: entry.body,
				opens: false,
				...(entry.toggleable ? { toggleable: true } : {}),
			});
		});
	}
	if (view.hiddenStages > 0)
		rows.push({
			lead: "",
			hang: "",
			leadWidth: 0,
			body: theme.fg("muted", moreStages(view.hiddenStages)),
			opens: true,
			toggleable: true,
		});
	return rows;
}

function buildTodoHud(
	theme: Theme,
	view: TodoWindow,
	width: number,
	interactive?: {
		readonly node: UiNode;
		readonly expanded: boolean;
		readonly hoveredItem: string | undefined;
	},
): { readonly rows: string[]; readonly hits: Hit[] } {
	const tree = theme.symbols;
	const vertical = tree.symbol("tree.vertical");
	const content = windowRows(theme, view);
	const tail = `${tree.symbol("tree.hook")}${tree.symbol("tree.horizontal").repeat(Math.max(0, TAIL - 1))}`;
	// Overall progress fills the path: down the spine, round the bend, out along the tail.
	const path = content.length + TAIL;
	let filled = Math.round((view.closed / view.total) * path);
	if (view.closed > 0) filled = Math.max(filled, 1);
	if (view.closed < view.total) filled = Math.min(filled, path - 1);
	const paddingX = terminalPaddingX();
	const pad = " ".repeat(paddingX);
	const contentWidth = Math.max(1, width - 2 * paddingX);
	const headerTitle = theme.style("strong", theme.fg("accent", "TODO"));
	const headerText = interactive?.hoveredItem === "header" ? hoverHighlight(theme, headerTitle) : headerTitle;
	const rows = ["", `${pad}${headerText}`];
	const hits: Hit[] = [];
	if (interactive) {
		const headerWidth = Math.min(4, Math.max(0, width - paddingX));
		if (headerWidth > 0) {
			hits.push({
				row: 1,
				col: paddingX,
				width: headerWidth,
				height: 1,
				node: interactive.node,
				act: "todo.toggle",
				item: "header",
			});
		}
	}
	content.forEach((row, index) => {
		const color = index < filled ? "accent" : "dim";
		const spine = ` ${theme.fg(color, row.opens ? `${tree.symbol("tree.branch")} ` : `${vertical}  `)}`;
		const spineHang = ` ${theme.fg(color, `${vertical}  `)}`;
		const room = Math.max(1, contentWidth - visibleWidth(spine) - row.leadWidth);
		const startRow = rows.length;
		const item = `more:${index}`;
		const hovered = interactive?.hoveredItem === item;
		wrap(row.body, room).forEach((line, at) => {
			const rendered = hovered ? hoverHighlight(theme, line) : line;
			rows.push(`${pad}${at === 0 ? spine : spineHang}${at === 0 ? row.lead : row.hang}${rendered}`);
		});
		if (interactive && row.toggleable) {
			hits.push({
				row: startRow,
				col: paddingX,
				width: Math.min(contentWidth, Math.max(0, width - paddingX)),
				height: rows.length - startRow,
				node: interactive.node,
				act: "todo.toggle",
				item,
			});
		}
	});
	const tailFilled = Math.max(0, Math.min(filled - content.length, TAIL));
	const chars = [...tail];
	let tailRow = `${pad} ${theme.fg("accent", chars.slice(0, tailFilled).join(""))}${theme.fg("dim", chars.slice(tailFilled).join(""))}`;
	if (interactive) {
		const tailRowIndex = rows.length;
		const col = paddingX + 1 + visibleWidth(tail);
		const toggleLabel = interactive.expanded ? "[collapse]" : "[expand]";
		const closeLabel = tree.preset === "ascii" ? "[x]" : "[×]";
		const toggleWidth = visibleWidth(toggleLabel);
		const closeWidth = visibleWidth(closeLabel);
		if (col + 2 + toggleWidth + 1 + closeWidth <= width - paddingX) {
			const toggleCol = col + 2;
			const closeCol = toggleCol + toggleWidth + 1;
			const toggleText =
				interactive.hoveredItem === "tail-toggle"
					? hoverAccentHighlight(theme, toggleLabel)
					: theme.fg("dim", toggleLabel);
			const closeText =
				interactive.hoveredItem === "close" ? hoverDangerHighlight(theme, closeLabel) : theme.fg("dim", closeLabel);
			tailRow += `  ${toggleText} ${closeText}`;
			hits.push(
				{
					row: tailRowIndex,
					col: toggleCol,
					width: toggleWidth,
					height: 1,
					node: interactive.node,
					act: "todo.toggle",
					item: "tail-toggle",
				},
				{
					row: tailRowIndex,
					col: closeCol,
					width: closeWidth,
					height: 1,
					node: interactive.node,
					act: "todo.close",
					item: "close",
				},
			);
		} else if (col + 2 + closeWidth <= width - paddingX) {
			const closeCol = col + 2;
			const closeText =
				interactive.hoveredItem === "close" ? hoverDangerHighlight(theme, closeLabel) : theme.fg("dim", closeLabel);
			tailRow += `  ${closeText}`;
			hits.push({
				row: tailRowIndex,
				col: closeCol,
				width: closeWidth,
				height: 1,
				node: interactive.node,
				act: "todo.close",
				item: "close",
			});
		}
	}
	rows.push(tailRow);
	if (interactive) {
		hits.unshift({
			row: 1,
			col: 0,
			width,
			height: rows.length - 1,
			node: interactive.node,
			item: "panel",
		});
	}
	return { rows, hits };
}

/** The HUD's rows at `width` (see the module docs). */
export function todoHudRows(theme: Theme, view: TodoWindow, width: number): string[] {
	return buildTodoHud(theme, view, width).rows;
}

/** `TODO 2/5 · ☐ next task` (or `☑ done`): the plan folded into the status row. */
export function todoCompactLine(theme: Theme, view: TodoWindow): string {
	const header = `${theme.style("strong", theme.fg("accent", "TODO"))} ${theme.fg("dim", `${view.closed}/${view.total}`)}`;
	const next = nextTodo(view.phases);
	const task = next
		? todoLine(theme, next, view.matched(next))
		: theme.fg("success", `${theme.symbols.symbol("checkbox.checked")} done`);
	return `${header} ${theme.fg("dim", "·")} ${task}`;
}

function paintTodoHud(node: UiNode, cx: PaintContext): Block {
	const model = termOf<{ todo: TodoHudModel }>(node).todo;
	const view = model?.window();
	const folded = model ? model.folded() || (!cx.pointer && model.compact()) : true;
	if (!model || !view || folded) return EMPTY_BLOCK;
	const { rows, hits } = buildTodoHud(
		cx.theme,
		view,
		cx.width,
		cx.pointer ? { node, expanded: model.expanded(), hoveredItem: cx.hovered(node)?.item } : undefined,
	);
	return hits.length > 0 ? { rows, hits } : { rows };
}

defineRolePainter("col", "omp.hud.todo", paintTodoHud);
