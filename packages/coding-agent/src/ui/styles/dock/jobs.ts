/**
 * Terminal look of the job lines (`col` `omp.hud.jobs`): one row per job, one
 * cell in — under a working row a dim tree branch (`├─`, the last row's
 * `└─`), then the running mark in accent (the pending mark, muted, while the
 * job is queued), the name, its dim `▸ tail`, and its clock dim at the right
 * edge — then a dim `+N more`, the tree's last row when there is one. With
 * nothing drawn above, a blank row leads. Every row is cut to the width. A
 * click on a job's row sends `jobs.open=<id>`, on the count `jobs.open`.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { type JobLine, type JobLinesModel, jobLinesLayout } from "../../dock/jobs";
import { termOf } from "../messages/fill";
import { terminalPaddingX } from "../terminal-padding";

/** Narrowest tail worth showing after a name. */
const MIN_TAIL = 8;
/** Cells kept between a row's words and its clock. */
const CLOCK_GAP = 2;

/** One job's row in `width` cells: `lead`, its mark and name, the tail while it fits, the clock docked right. */
function jobRow(theme: Theme, line: JobLine, lead: string, width: number, now: number): string {
	const mark = line.queued
		? theme.fg("muted", theme.symbols.symbol("status.pending"))
		: theme.fg("accent", theme.symbols.symbol("status.running"));
	const clock = theme.fg("dim", formatDuration(Math.max(0, now - line.start)));
	const room = Math.max(0, width - visibleWidth(clock) - CLOCK_GAP);
	let words = truncate(`${lead}${mark} ${line.name}`, room);
	// The tail's arrow and the spaces around it take three cells.
	const tailRoom = room - visibleWidth(words) - 3;
	if (line.tail !== "" && tailRoom >= MIN_TAIL) {
		words += ` ${theme.fg("dim", `${theme.symbols.symbol("nav.expand")} ${truncate(line.tail, tailRoom)}`)}`;
	}
	const gap = width - visibleWidth(words) - visibleWidth(clock);
	return gap >= CLOCK_GAP ? `${words}${" ".repeat(gap)}${clock}` : words;
}

function paintJobs(node: UiNode, cx: PaintContext): Block {
	const model = termOf<{ jobs: JobLinesModel }>(node).jobs;
	const lines = model?.visible() ?? [];
	if (!model || lines.length === 0) return EMPTY_BLOCK;
	const theme = cx.theme;
	const { shown, more } = jobLinesLayout(lines);
	const above = model.above();
	const paddingX = terminalPaddingX();
	// One cell in: the tree stands under the working row's key.
	const pad = " ".repeat(paddingX + 1);
	const content = Math.max(0, cx.width - 2 * paddingX - 1);
	const rowCount = shown.length + (more > 0 ? 1 : 0);
	const lead = (row: number): string =>
		above === "working"
			? `${theme.fg("dim", theme.symbols.symbol(row === rowCount - 1 ? "tree.last" : "tree.branch"))} `
			: "";
	const now = cx.now();
	const rows: string[] = above === "none" ? [""] : [];
	const hits: Hit[] = [];
	for (const [index, line] of shown.entries()) {
		hits.push({ row: rows.length, col: 0, width: cx.width, height: 1, node, act: `jobs.open=${line.id}` });
		rows.push(`${pad}${jobRow(theme, line, lead(index), content, now)}`);
	}
	if (more > 0) {
		hits.push({ row: rows.length, col: 0, width: cx.width, height: 1, node, act: "jobs.open" });
		rows.push(`${pad}${truncate(`${lead(rowCount - 1)}${theme.fg("dim", `+${more} more`)}`, content)}`);
	}
	return { rows, hits };
}

defineRolePainter("col", "omp.hud.jobs", paintJobs);
