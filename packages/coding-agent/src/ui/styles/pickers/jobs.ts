/**
 * The jobs sheet in the terminal (`term.role = "omp.jobs.sheet"`): a box
 * titled with the running count around the job tree (`>` marks the selected
 * job), then the selected job's caption or command, its facts on one line,
 * its widget and the tail of the output it shows.
 */
import { type Block, defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { replaceTabs, truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import { jobTreeGuide, type JobTreePlace } from "../../../modes/view-model/overlays/job-tree";
import type { JobWidgetView } from "../../../tools/details/job-widget";
import { jobWidgetRows } from "../tools/jobs/widget";
import { boxRows, termOf } from "../panels/common";

/** A job or subagent heading in the job tree. */
export type JobsTermRow = {
	readonly place: JobTreePlace;
	readonly label: string;
} & (
	| { readonly kind: "agent" }
	| { readonly kind: "job"; readonly status: string; readonly type: string; readonly age: string }
);

/** The selected job's facts. */
export interface JobsTermDetail {
	/** A task's caption (shown instead of a command). */
	readonly caption?: string;
	readonly command?: string;
	/** `cwd … · pid … · exit … · local://….log`. */
	readonly facts: string;
	readonly widget?: JobWidgetView;
	/** The shown output's text. */
	readonly output?: string;
}

/** The sheet's term facts. */
export type JobsSheetTerm = {
	readonly role: "omp.jobs.sheet";
	/** Terminal rows sit at the bottom of the screen, as other terminal sheets do (Tern centers its sheet). */
	readonly anchor: "bottom";
	readonly running: number;
	readonly rows: readonly JobsTermRow[];
	/** Index of the selected job, not counting headings (-1: none). */
	readonly selected: number;
	readonly detail?: JobsTermDetail;
};

/** Command lines shown before the count of the rest. */
const COMMAND_LINES = 12;
/** Output lines shown from its end. */
const OUTPUT_TAIL_LINES = 8;
/** Detail rows are indented under the list. */
const DETAIL_INDENT = "   ";
/** The widget never draws wider. */
const WIDGET_MAX_WIDTH = 80;

defineRolePainter("col", "omp.jobs.sheet", (node, cx): Block => {
	if (cx.width < 6) return EMPTY_BLOCK;
	const term = termOf<JobsSheetTerm>(node);
	const width = cx.width - 4;
	const theme = cx.theme;
	const title = `Background jobs · ${term.running ?? 0} running`;
	const rows: string[] = [];
	const entries = term.rows ?? [];
	if (entries.length === 0) {
		rows.push("No background jobs");
		return { rows: boxRows(theme, title, rows, cx.width) };
	}
	let jobIndex = 0;
	for (const entry of entries) {
		const guide = jobTreeGuide(entry.place, theme.symbols);
		if (entry.kind === "agent") {
			rows.push(truncate(`  ${guide}${entry.label}`, width));
			continue;
		}
		const marker = jobIndex++ === term.selected ? "> " : "  ";
		rows.push(truncate(`${marker}${guide}${entry.status}  ${entry.type} ${entry.age}  ${entry.label}`, width));
	}
	const detail = term.detail;
	if (!detail) return { rows: boxRows(theme, title, rows, cx.width) };
	const inner = Math.max(1, width - DETAIL_INDENT.length);
	const indent = (line: string): string => truncate(`${DETAIL_INDENT}${line}`, width);
	if (detail.caption) for (const line of wrap(detail.caption, inner)) rows.push(indent(theme.fg("muted", line)));
	else if (detail.command !== undefined) {
		const lines = replaceTabs(detail.command).split("\n");
		for (const line of lines.slice(0, COMMAND_LINES)) rows.push(indent(line));
		if (lines.length > COMMAND_LINES) rows.push(indent(`… ${lines.length - COMMAND_LINES} more command lines`));
	}
	if (detail.facts) rows.push(indent(detail.facts));
	if (detail.widget)
		for (const line of jobWidgetRows(theme, detail.widget, Math.min(inner, WIDGET_MAX_WIDTH)))
			rows.push(indent(line));
	const output = (detail.output ?? "").replace(/\n+$/, "");
	if (output) for (const line of output.split("\n").slice(-OUTPUT_TAIL_LINES)) rows.push(indent(replaceTabs(line)));
	return { rows: boxRows(theme, title, rows, cx.width) };
});
