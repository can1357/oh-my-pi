/**
 * Tool runs (`display.toolActivity: grouped`): back-to-back tool calls with nothing drawn between
 * them fold into one summary row at the run's first call.
 *
 *   ✓ Ran 4 commands (+2 · gh pr view 1422 … · bun test) (⌃O to expand)
 *   ✓ 5 tool calls (Read ×2 · Grep · Bash ×2) (⌃O to expand)
 */
import type { Accessor } from "@oh-my-pi/pi-tui";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { TspCardStatus, TspSpan } from "@oh-my-pi/pi-wire";
import type { CompactRow } from "../../ui/transcript/tool-block";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";
import { PREVIEW_LIMITS, shortenPath, TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { toolCallSummary } from "../view-model/overlays/agent-activity";

/** One call as its run sees it; a stable handle for the life of its block. */
export interface RunMember {
	/** The call's wire id, when a sibling block (an assistant's read-image gallery) checks if it folded. */
	readonly id?: string;
	readonly tool: string;
	readonly label: string;
	readonly args: Accessor<unknown>;
	readonly status: Accessor<TspCardStatus>;
	/** A file a call changed outside the edit tools: folds with the run but is no call of its own. */
	readonly derived?: boolean;
}

/** A request's usage row, folded with the run of the calls above it. */
export interface UsageMark {
	readonly usage: true;
}

/** What a transcript block is to the runs around it: calls that join one, a usage row, nothing drawn, or an end. */
export type RunItem = readonly RunMember[] | UsageMark | "gap" | "break";

export type ToolRun = readonly RunMember[];

/** Calls whose cards are read on their own (live rows of their own, a question, the plan). */
const STANDALONE_TOOLS: ReadonlySet<string> = new Set(["task", "ask", "todo", "wait"]);

export function joinsToolRun(tool: string): boolean {
	return !STANDALONE_TOOLS.has(tool);
}

export function sameRunItem(a: RunItem, b: RunItem): boolean {
	if (!Array.isArray(a) || !Array.isArray(b)) return a === b;
	return a.length === b.length && a.every((member, index) => member === b[index]);
}

export function sameRuns(
	a: ReadonlyMap<RunMember | UsageMark, ToolRun>,
	b: ReadonlyMap<RunMember | UsageMark, ToolRun>,
): boolean {
	if (a.size !== b.size) return false;
	// Every member of a run maps to the same array: compare each run once.
	const compared = new Set<ToolRun>();
	for (const [key, run] of a) {
		const other = b.get(key);
		if (!other) return false;
		if (compared.has(run)) continue;
		if (!sameRunItem(run, other)) return false;
		compared.add(run);
	}
	return true;
}

/** The runs of a transcript, by member and by the usage rows they fold. */
export function toolRuns(items: readonly RunItem[]): ReadonlyMap<RunMember | UsageMark, ToolRun> {
	const runs = new Map<RunMember | UsageMark, ToolRun>();
	let run: RunMember[] = [];
	for (const item of items) {
		if (item === "break") run = [];
		else if (item === "gap") continue;
		else if ("usage" in item) {
			if (run.length > 0) runs.set(item, run);
		} else
			for (const member of item) {
				run.push(member);
				runs.set(member, run);
			}
	}
	return runs;
}

/**
 * The heads of the runs of `runs` that fold into their summary row (two or more calls, none opened),
 * decided once per run. A run is told apart by its head, the one call that stays the same when
 * {@link sameRuns} keeps a value equal to the last whose arrays differ.
 */
export function foldedHeads(
	runs: ReadonlyMap<RunMember | UsageMark, ToolRun>,
	opened: (member: RunMember) => boolean,
): ReadonlySet<RunMember> {
	const heads = new Set<RunMember>();
	const seen = new Set<ToolRun>();
	for (const run of runs.values()) {
		if (seen.has(run)) continue;
		seen.add(run);
		if (run.length > 1 && !run.some(opened)) heads.add(run[0]!);
	}
	return heads;
}

const isLive = (status: TspCardStatus): boolean => status === "pending" || status === "running";

function runStatus(statuses: readonly TspCardStatus[]): TspCardStatus {
	if (statuses.some(isLive)) return "running";
	if (statuses.includes("error")) return "error";
	return statuses.includes("cancelled") ? "cancelled" : "done";
}

const COUNTED: ReadonlyMap<string, readonly [verb: string, noun: string]> = new Map([
	["bash", ["Ran", "command"]],
	["read", ["Read", "file"]],
	["grep", ["Searched", "pattern"]],
	["edit", ["Edited", "file"]],
	["write", ["Wrote", "file"]],
]);

const counted = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

function headingOf(calls: readonly RunMember[], oneTool: boolean): string {
	if (!oneTool) return counted(calls.length, "tool call");
	const words = COUNTED.get(calls[0]!.tool);
	return words ? `${words[0]} ${counted(calls.length, words[1])}` : counted(calls.length, `${title(calls[0]!)} call`);
}

const TARGET_ARG: ReadonlyMap<string, string> = new Map([
	["bash", "command"],
	["grep", "pattern"],
]);

function target(member: RunMember): string {
	const args = member.args();
	const own = isRecord(args) ? args[TARGET_ARG.get(member.tool) ?? "path"] : undefined;
	const text = typeof own === "string" && own.trim() ? own : toolCallSummary(member.tool, args).summary;
	const line = sanitizeDisplaySingleLine(text.trim().split("\n", 1)[0] ?? "");
	return TARGET_ARG.has(member.tool) ? line : shortenPath(line);
}

/** A call's name in the row; an extension or MCP tool's label loses its control sequences. */
function title(member: RunMember): string {
	const name =
		member.label === member.tool ? member.tool.charAt(0).toUpperCase() + member.tool.slice(1) : member.label;
	return sanitizeDisplaySingleLine(name);
}

function tally(members: readonly RunMember[]): string {
	const counts = new Map<string, number>();
	for (const member of members) counts.set(title(member), (counts.get(title(member)) ?? 0) + 1);
	return [...counts].map(([label, count]) => (count > 1 ? `${label} ×${count}` : label)).join(" · ");
}

function newestTargets(members: readonly RunMember[]): string {
	const named = members
		.slice(-PREVIEW_LIMITS.RUN_TARGETS)
		.map(member => truncate(target(member), TRUNCATE_LENGTHS.RUN_TARGET));
	const older = members.length - named.length;
	return [...(older > 0 ? [`+${older}`] : []), ...named].join(" · ");
}

/** The summary row of a run of two or more calls; `expandKey` is empty when unbound. */
export function runSummary(members: ToolRun, expandKey: string): CompactRow {
	const statuses = members.map(member => member.status());
	const status = runStatus(statuses);
	const failed = statuses.filter(value => value === "error").length;
	const own = members.filter(member => !member.derived);
	const calls = own.length > 0 ? own : members;
	const oneTool = calls.every(member => member.tool === calls[0]!.tool);
	const label: TspSpan[] = [
		{ t: headingOf(calls, oneTool), s: "toolTitle strong" },
		{ t: ` (${oneTool ? newestTargets(calls) : tally(calls)})`, s: "muted" },
	];
	if (members.length > calls.length)
		label.push({ t: ` · ${counted(members.length - calls.length, "file")} changed`, s: "muted" });
	if (failed > 0) label.push({ t: ` · ${failed} failed`, s: "error" });
	if (expandKey) label.push({ t: ` (${expandKey} to expand)`, s: "dim" });
	const live = members.findLast((_, index) => isLive(statuses[index]!));
	const liveTool = live ? sanitizeDisplaySingleLine(live.tool) : "";
	const liveTarget = live ? truncate(target(live), TRUNCATE_LENGTHS.CONTENT) : "";
	return {
		label,
		status,
		...(live ? { rows: [[{ t: `└ ${liveTool}${liveTarget ? ` ${liveTarget}` : ""}`, s: "muted" }]] } : {}),
	};
}
