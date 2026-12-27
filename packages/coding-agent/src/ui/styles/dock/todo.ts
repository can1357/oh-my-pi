/**
 * Terminal look of the todo HUD (`col` `omp.hud.todo`). Expanded draws the
 * stage window: a blank row, a bold accent `TODO`, then each stage block one
 * cell in on a spine. Each block opens with `├─ ` and continues with `│  `;
 * stage titles are bold accent (active) or muted, with a dim ` · done/total`;
 * tasks hang off dim `├─`/`└─` branches as `☐ task` in their status color
 * (done `☑` struck, success; dropped struck, error; in progress or matched,
 * accent; pending, dim), notes counted as a dim italic superscript. An elbow
 * tail `└─────` closes the spine; overall progress paints spine, bend and tail
 * accent in reading order. Wide rows wrap under their own content beside the
 * spine.
 *
 * Collapsed (`todoCollapsedRows`) draws the plan's status instead of its task
 * tree: `TODO · <stage of the selected task>`, the `closed/total` fraction, and
 * that task with its running state. No stage list, no task list.
 *
 * `todoCompactLine` is the folded form the status row docks right on short
 * terminals: `TODO 2/5 · ☐ next task`.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { replaceTabs, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { terminalPaddingX } from "../terminal-padding";
import type { TodoItem, TodoPhase } from "../../../tools/details/todo";
import { formatPhaseDisplayName } from "../../../tools/details/todo";
import { moreStages, nextTodo, type TodoHudModel, type TodoWindow } from "../../dock/todo";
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
		const lines = tasks.items.map(todo => todoLine(theme, todo, view.matched(todo)));
		if (tasks.summary) lines.push(theme.fg("muted", tasks.summary));
		lines.forEach((body, index) => {
			const last = index === lines.length - 1;
			const branch = tree.symbol(last ? "tree.last" : "tree.branch");
			const width = visibleWidth(branch) + 1;
			rows.push({
				lead: `${dim(branch)} `,
				hang: last ? " ".repeat(width) : `${dim(tree.symbol("tree.vertical"))}${" ".repeat(width - 1)}`,
				leadWidth: width,
				body,
				opens: false,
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
		});
	return rows;
}

/** The HUD's rows at `width` (see the module docs). */
export function todoHudRows(theme: Theme, view: TodoWindow, width: number): string[] {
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
	const rows = ["", `${pad}${theme.style("strong", theme.fg("accent", "TODO"))}`];
	content.forEach((row, index) => {
		const color = index < filled ? "accent" : "dim";
		const spine = ` ${theme.fg(color, row.opens ? `${tree.symbol("tree.branch")} ` : `${vertical}  `)}`;
		const spineHang = ` ${theme.fg(color, `${vertical}  `)}`;
		const room = Math.max(1, contentWidth - visibleWidth(spine) - row.leadWidth);
		wrap(row.body, room).forEach((line, at) => {
			rows.push(`${pad}${at === 0 ? spine : spineHang}${at === 0 ? row.lead : row.hang}${line}`);
		});
	});
	const tailFilled = Math.max(0, Math.min(filled - content.length, TAIL));
	const chars = [...tail];
	rows.push(
		`${pad} ${theme.fg("accent", chars.slice(0, tailFilled).join(""))}${theme.fg("dim", chars.slice(tailFilled).join(""))}`,
	);
	return rows;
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

/** Where the collapsed HUD looks: one task and the phase it belongs to. */
export interface TodoFocusSelection {
	readonly task: TodoItem;
	readonly phase: TodoPhase;
	/** Index among the non-empty phases, which is what the stage numeral counts. */
	readonly phaseIndex: number;
	/** Tasks the plan is running; 1 when this task is the only one. */
	readonly running: number;
}

/**
 * The one decision the collapsed HUD draws both of its lines from: which task
 * the plan is on, and therefore which stage to name. The task's own phase
 * supplies the stage, so the header can never disagree with the task below it —
 * `TodoWindow`'s active stage is chosen by a different rule and may point at an
 * earlier phase that still has pending work while a later one is running.
 *
 * Priority: first running task in plan order, then first pending, then last
 * completed, then last abandoned. `view.phases` is already the non-empty
 * phases, so `phaseIndex` is the numeral's index.
 *
 * The todo model normally holds at most one `in_progress` task — the tool
 * normalizes after every mutation and import — so the running count is
 * defensive; it keeps the line honest if a producer ever supplies several.
 */
export function selectTodoFocus(phases: readonly TodoPhase[]): TodoFocusSelection | undefined {
	const flat: { readonly task: TodoItem; readonly phase: TodoPhase; readonly phaseIndex: number }[] = [];
	phases.forEach((phase, phaseIndex) => {
		for (const task of phase.tasks) flat.push({ task, phase, phaseIndex });
	});
	if (flat.length === 0) return undefined;
	const running = flat.filter(entry => entry.task.status === "in_progress").length;
	const chosen =
		flat.find(entry => entry.task.status === "in_progress") ??
		flat.find(entry => entry.task.status === "pending") ??
		[...flat].reverse().find(entry => entry.task.status === "completed") ??
		[...flat].reverse().find(entry => entry.task.status === "abandoned");
	if (!chosen) return undefined;
	return { task: chosen.task, phase: chosen.phase, phaseIndex: chosen.phaseIndex, running };
}

/**
 * The task line the collapsed HUD reports. If a producer ever supplies several
 * running tasks, the first in plan order is named and the rest counted, so the
 * line never implies a single focus. See {@link selectTodoFocus}: the model
 * normally holds one.
 */
export function todoFocus(theme: Theme, view: TodoWindow, focus: TodoFocusSelection): string {
	const more = focus.running > 1 ? theme.fg("dim", ` +${focus.running - 1} running`) : "";
	return `${todoLine(theme, focus.task, view.matched(focus.task))}${more}`;
}

/** The stage name for `focus`: numbered only when the plan has more than one. */
export function todoFocusStage(view: TodoWindow, focus: TodoFocusSelection): string {
	return view.multi ? formatPhaseDisplayName(focus.phase.name, focus.phaseIndex + 1) : focus.phase.name;
}

/**
 * The collapsed HUD: the plan's status, not its task tree. Three content rows
 * under the blank spacer the HUD opens with — the stage the focus task belongs
 * to, the `closed/total` fraction, and that task with its running state.
 * Expanded draws the whole tree through {@link todoHudRows}.
 */
export function todoCollapsedRows(theme: Theme, view: TodoWindow, width: number): string[] {
	const paddingX = terminalPaddingX();
	const pad = " ".repeat(paddingX);
	const contentWidth = Math.max(1, width - 2 * paddingX);
	const focus = selectTodoFocus(view.phases);
	const head = `${theme.style("strong", theme.fg("accent", "TODO"))}${
		focus ? `${theme.fg("dim", " · ")}${theme.fg("muted", todoFocusStage(view, focus))}` : ""
	}`;
	const count = theme.fg("dim", `${view.closed}/${view.total}`);
	const summary = focus ? `${theme.fg("dim", `${view.total} tasks · `)}${todoFocus(theme, view, focus)}` : "";
	const rows = [""];
	for (const line of [head, count, summary]) {
		if (line === "") continue;
		for (const wrapped of wrap(line, contentWidth)) rows.push(`${pad}${wrapped}`);
	}
	return rows;
}

function paintTodoHud(node: UiNode, cx: PaintContext): Block {
	const model = termOf<{ todo: TodoHudModel }>(node).todo;
	const view = model?.window();
	if (!model || !view || model.compact()) return EMPTY_BLOCK;
	const rows = model.expanded() ? todoHudRows(cx.theme, view, cx.width) : todoCollapsedRows(cx.theme, view, cx.width);
	return { rows };
}

defineRolePainter("col", "omp.hud.todo", paintTodoHud);
