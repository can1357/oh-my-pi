/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `eval`: notebook cells (Python, JavaScript) run in a kernel. Each cell is
 * one run box: a caption when there are several, the source (reflowed for
 * display), its outputs in print order (text as a following terminal; json,
 * table and Markdown views in place of the text they stand for), the status
 * events helpers emitted (one line per op, `eval-status.ts`), the `agent()`
 * jobs it waits on as agent rows, and a foot with the state and run time.
 *
 * Terminal look: `eval` (`src/ui/styles/tools/eval.ts`), fed by {@link EvalTerm}.
 */

import type { JSXNode } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { splitAroundViews } from "@oh-my-pi/pi-utils/view-split";
import type { TspAgentProps, TspSpan } from "@oh-my-pi/pi-wire";
import { formatTaskId } from "../../task/task-details";
import { formatChangesOmitted } from "../../tools/details/bash";
import {
	type EvalCellResult,
	type EvalLanguage,
	type EvalStatusEvent,
	type EvalToolDetails,
	type EvalView,
	type EvalViewEntry,
	type StatusEventLog,
} from "../../tools/details/eval";
import { isSandboxNoticeLine } from "../../tools/details/sandbox";
import { formatEvalCodeForDisplay } from "../../tools/eval-format";
import { type OutputMeta, stripOutputNotice, stripTrailingNotice } from "../../tools/output-meta-format";
import { contextStats, thinkingToken } from "./agent-common";
import type { ToolHead, ToolPresenter, ToolResult, ToolView, ToolViewState } from "./contract";
import { resultText } from "./default";
import { eventNumber, eventText, type StatusFace, type StatusInk, statusFace } from "./eval-status";
import { fileHref } from "./file-common";
import { registerToolPresenter } from "./registry";
import { sandboxBadge, sandboxNoteNodes } from "./sandbox-meta";
import { RunBox, RunFoot, type RunFootProps, RunInput, RunOutput, type RunState } from "./run";
import { toolCallDetail } from "./task/rows";

interface EvalCellArg {
	readonly language?: string;
	readonly code?: string;
	readonly title?: string;
}

/** Eval call args. */
export interface EvalArgs extends EvalCellArg {
	readonly cells?: readonly EvalCellArg[];
	readonly __partialJson?: string;
}

/** The transcript's viewport context (`state.renderContext`). */
interface EvalRenderContext {
	readonly output?: string;
	readonly expanded?: boolean;
	readonly previewLines?: number;
	readonly timeout?: number;
	readonly frozen?: boolean;
}

/** One cell as the terminal draws it. */
export interface EvalTermCell {
	readonly language: EvalLanguage;
	/** Source reflowed for display. */
	readonly code: string;
	readonly title?: string;
	readonly status?: EvalCellResult["status"];
	readonly durationMs?: number;
	readonly output?: string;
	readonly views?: readonly EvalViewEntry[];
	/** Events other than `agent` snapshots (all of them when there are none). */
	readonly events?: readonly EvalStatusEvent[];
	readonly elided?: number;
	/** `agent()` progress snapshots, drawn as a tree under the cell. */
	readonly agents?: readonly EvalStatusEvent[];
}

/** Terminal-only facts of an eval call (`term`). */
export interface EvalTerm {
	readonly look: "eval";
	readonly phase: "call" | "cells" | "output";
	readonly cells: readonly EvalTermCell[];
	/** The viewport context's expansion (over the block's), results only. */
	readonly cellsExpanded?: boolean;
	/** Collapsed output rows of a cell. */
	readonly previewLines?: number;
	readonly timeout?: number;
	readonly notice?: string;
	/** Changed files the call lists no card for (`details.changesOmitted`). */
	readonly changesOmitted?: number;
	/** A backgrounded job's id. */
	readonly jobId?: string;
	readonly meta?: OutputMeta;
	/** Call-level output (results without per-cell details). */
	readonly output?: string;
	readonly events?: readonly EvalStatusEvent[];
	readonly elided?: number;
}

/** Collapsed output rows of a cell's text output. */
const DEFAULT_PREVIEW_LINES = 10;
/** Status lines a folded cell keeps. */
const RUN_STATUS_TAIL = 8;
/** Lines of a helper's preview an expanded status shows, and folded. */
const STATUS_PREVIEW_LINES = 10;
const STATUS_PREVIEW_FOLDED = 3;
/** Names an expanded status line lists before `+N more`. */
const STATUS_ITEMS = 24;

/** Span style of each status ink: calls read as code in the theme's syntax colors. */
const INK_STYLE: Readonly<Record<StatusInk, string | undefined>> = {
	text: undefined,
	muted: "muted",
	path: "path",
	code: "mono",
	chip: "code",
	string: "mono syntaxString",
	number: "mono syntaxNumber",
	fn: "mono syntaxFunction",
	punct: "mono syntaxPunctuation",
};

function cellLanguage(value: string | undefined): EvalLanguage {
	return value === "js" ? "js" : "python";
}

/** The highlighter's name of a cell language. */
export function highlightLanguage(language: EvalLanguage | undefined): "python" | "javascript" {
	return language === "js" ? "javascript" : "python";
}

/** The call's cells, source reflowed for display. */
function argCells(args: EvalArgs | undefined): EvalTermCell[] {
	if (!args) return [];
	const raw = Array.isArray(args.cells) ? args.cells : typeof args.code === "string" ? [args] : [];
	const out: EvalTermCell[] = [];
	for (const cell of raw) {
		if (!cell || typeof cell !== "object") continue;
		const language = cellLanguage(typeof cell.language === "string" ? cell.language : undefined);
		out.push({
			language,
			code: formatEvalCodeForDisplay(cell.code ?? "", language),
			...(typeof cell.title === "string" ? { title: cell.title } : {}),
		});
	}
	return out;
}

function plain(text: string): string {
	return replaceTabs(sanitizeText(text));
}

/** The spans of a face's target; an absolute path links to its file. */
function targetSpans(face: StatusFace): TspSpan[] {
	return face.target.map(run => {
		const s = INK_STYLE[run.ink];
		const href = run.file === undefined ? undefined : fileHref(run.file);
		return { t: run.t, ...(s ? { s } : {}), ...(href ? { href } : {}) };
	});
}

/** A face's facts, ` · `-joined, each in its tone. */
function factSpans(face: StatusFace): TspSpan[] {
	return face.facts.flatMap((fact, i) => [
		...(i > 0 ? [{ t: " · ", s: "dim" }] : []),
		fact.tone ? { t: fact.t, s: fact.tone } : { t: fact.t },
	]);
}

/** The names an expanded line lists: chips, or paths that link to their files. */
function itemSpans(items: NonNullable<StatusFace["items"]>): TspSpan[] {
	const shown = items.names.slice(0, STATUS_ITEMS);
	const more = items.more + items.names.length - shown.length;
	const spans: TspSpan[] = shown.flatMap((name, i) => {
		const href = items.paths ? fileHref(name) : undefined;
		const span: TspSpan = { t: plain(name), s: items.paths ? "path" : "code", ...(href ? { href } : {}) };
		return i > 0 ? [{ t: "  " }, span] : [span];
	});
	if (more > 0) spans.push({ t: `  +${more} more`, s: "muted" });
	return spans;
}

/**
 * One status event as a line: the op's icon, its verb, what it acted on, the
 * failure, a progress bar and the outcome facts; expanded, the names it
 * listed and the text it returned under it. A `phase()` is a heading row.
 */
function StatusEvent(props: {
	readonly event: EvalStatusEvent;
	readonly expanded: boolean;
	readonly nodeKey: string;
}): JSXNode {
	const face = statusFace(props.event);
	const target = targetSpans(face);
	const facts = factSpans(face);
	const items = props.expanded && face.items && face.items.names.length > 0 ? itemSpans(face.items) : undefined;
	const preview = props.expanded ? face.preview?.text.trimEnd() : undefined;
	const line = (
		<row
			key={items || preview ? "line" : props.nodeKey}
			role={face.heading ? "omp.tool.eval.status.phase" : "omp.tool.eval.status"}
			tone={face.failed ? "error" : undefined}
			gap="sm"
			align="center"
		>
			<icon key="icon" name={face.icon} role="omp.tool.eval.status.icon" />
			<text key="verb" text={face.verb} truncate="end" role="omp.tool.eval.status.verb" />
			{target.length > 0 && <text key="target" spans={target} truncate="end" role="omp.tool.eval.status.target" />}
			{face.error && (
				<text
					key="error"
					spans={[{ t: face.error, s: "error" }]}
					truncate="end"
					role="omp.tool.eval.status.error"
				/>
			)}
			{face.progress !== undefined && (
				<progress key="progress" value={face.progress} role="omp.tool.eval.status.progress" />
			)}
			{facts.length > 0 && <text key="facts" spans={facts} role="omp.tool.eval.status.facts" />}
		</row>
	);
	if (!items && !preview) return line;
	return (
		<col key={props.nodeKey} role="omp.tool.eval.status.event" gap="none">
			{line}
			{items && <text key="items" spans={items} wrap="word" role="omp.tool.eval.status.items" />}
			{preview && (
				<code
					key="preview"
					text={preview
						.split(/\r?\n/)
						.map(row => plain(row.slice(row.lastIndexOf("\r") + 1)))
						.slice(0, STATUS_PREVIEW_LINES)
						.join("\n")}
					role="omp.tool.eval.status.preview"
					path={face.preview?.path}
					wrap={false}
					preview={{ lines: STATUS_PREVIEW_FOLDED }}
				/>
			)}
		</col>
	);
}

/** A cell's status events but its agents: the newest {@link RUN_STATUS_TAIL} folded, under an `N earlier` line. */
function StatusSection(props: { readonly log: StatusEventLog; readonly expanded: boolean }): JSXNode {
	const events = (props.log.statusEvents ?? []).filter(event => event.op !== "agent");
	const elided = props.log.statusEventsElided ?? 0;
	if (events.length === 0 && elided === 0) return undefined;
	const from = props.expanded ? 0 : Math.max(0, events.length - RUN_STATUS_TAIL);
	const hidden = from + elided;
	return (
		<col key="status" role="omp.run.status" gap="none">
			{hidden > 0 && (
				<text key="earlier" spans={[{ t: `${hidden} earlier`, s: "muted" }]} role="omp.run.status.earlier" />
			)}
			{events.slice(from).map((event, i) => (
				<StatusEvent event={event} expanded={props.expanded} nodeKey={`s${hidden + i}`} />
			))}
		</col>
	);
}

/** The agent row of an `agent()` progress snapshot; a frozen cell settles a running one. */
function EvalAgent(props: {
	readonly event: EvalStatusEvent;
	readonly frozen: boolean;
	readonly cancelled: boolean;
}): JSXNode {
	const { event } = props;
	const id = eventText(event, "id") ?? "agent";
	const reported = eventText(event, "status");
	const status: TspAgentProps["status"] =
		reported === "running" || reported === "pending"
			? props.frozen
				? props.cancelled
					? "aborted"
					: "done"
				: reported
			: reported === "failed" || reported === "aborted"
				? reported
				: "done";
	const running = status === "running";
	const tool = running ? eventText(event, "currentTool") : undefined;
	const summary = eventText(event, "description") ?? eventText(event, "taskPreview");
	const stage = running ? eventText(event, "stage") : undefined;
	const durationMs = eventNumber(event, "durationMs");
	const percent = eventNumber(event, "completionPercent");
	const cost = eventNumber(event, "cost");
	return (
		<agent
			key={id}
			name={formatTaskId(id)}
			agent={eventText(event, "agent")}
			task={
				stage
					? summary
						? [{ t: plain(summary) }, { s: "muted", t: ` · ${plain(stage)}` }]
						: plain(stage)
					: summary && plain(summary)
			}
			status={status}
			model={eventText(event, "resolvedModelIdentity") ?? eventText(event, "resolvedModel")}
			thinking={thinkingToken(event.resolvedThinkingLevel)}
			tool={
				tool
					? {
							name: plain(tool),
							intent:
								plain(
									toolCallDetail(
										eventText(event, "currentToolIntent"),
										eventText(event, "currentToolArgs"),
										eventText(event, "currentToolArgsKey"),
									),
								) || undefined,
						}
					: null
			}
			stats={{
				tools: eventNumber(event, "toolCount") || undefined,
				requests: eventNumber(event, "requests") || undefined,
				tokens: eventNumber(event, "tokens") || undefined,
				...contextStats(eventNumber(event, "contextTokens"), eventNumber(event, "contextWindow")),
				done: running && percent !== undefined ? percent / 100 : undefined,
				cost: cost && cost > 0 ? cost : undefined,
				...(durationMs === undefined ? {} : running ? { age: durationMs } : { took: durationMs }),
			}}
		/>
	);
}

/** The agents a cell waits on (`agent()` jobs), one row each in first-seen order. */
function AgentSection(props: {
	readonly log: StatusEventLog;
	readonly frozen: boolean;
	readonly cancelled: boolean;
}): JSXNode {
	const agents = (props.log.statusEvents ?? []).filter(event => event.op === "agent");
	if (agents.length === 0) return undefined;
	return (
		<col key="agents" role="omp.tool.eval.agents" gap="none">
			{agents.map(event => (
				<EvalAgent event={event} frozen={props.frozen} cancelled={props.cancelled} />
			))}
		</col>
	);
}

function TableView(props: { readonly view: Extract<EvalView, { kind: "table" }>; readonly nodeKey: string }): JSXNode {
	return (
		<table
			key={props.nodeKey}
			cols={props.view.columns.map((column, c) => ({
				id: `c${c}`,
				head: column.head,
				align: column.numeric ? "end" : undefined,
			}))}
			rows={props.view.rows.map((cells, r) => {
				const record: Record<string, string> = {};
				cells.forEach((cell, c) => {
					record[`c${c}`] = cell;
				});
				return { id: `r${r}`, cells: record };
			})}
			role="omp.tool.eval.table"
		/>
	);
}

/** A cell's outputs in print order: text as a following terminal, views in place of their text. */
function outputNodes(output: string, views: readonly EvalViewEntry[] | undefined, previewLines: number): JSXNode[] {
	if (output.trim().length === 0) return [];
	return splitAroundViews(output, views).map((part, i) => {
		if (part.kind === "text")
			return (
				<RunOutput
					output={part.text}
					role="omp.tool.eval.output"
					previewLines={previewLines}
					nodeKey={i === 0 ? "output" : `output-${i}`}
				/>
			);
		const view = part.view;
		if (view.kind === "table") return <TableView view={view} nodeKey={`table-${i}`} />;
		if (view.kind === "json") return <json key={`json-${i}`} value={view.value as never} />;
		return <md key={`markdown-${i}`} text={view.text} />;
	});
}

const EVAL_EXIT_NOTICE = /^\[exit code -?\d+\]$/;

/**
 * Eval output with the LLM-facing notices removed from the end, the reverse of the order the tool writes them:
 * truncation, the exit line (only on a failed call), then the sandbox notice (only when the result carries sandbox
 * meta). Otherwise a trailing line is the program's own output.
 */
function stripEvalNotices(raw: string, meta: OutputMeta | undefined, failed: boolean, sandboxed: boolean): string {
	const withoutMeta = stripOutputNotice(raw, meta);
	const withoutExit = failed ? stripTrailingNotice(withoutMeta, line => EVAL_EXIT_NOTICE.test(line)) : withoutMeta;
	return (sandboxed ? stripTrailingNotice(withoutExit, isSandboxNoticeLine) : withoutExit).trimEnd();
}

function cellState(status: EvalCellResult["status"], frozen: boolean, cancelled: boolean): RunState | undefined {
	switch (status) {
		case "pending":
			return undefined;
		case "running":
			return cancelled ? "cancelled" : frozen ? "done" : "running";
		case "complete":
			return "done";
		case "error":
			return "failed";
	}
}

interface CellRun {
	readonly language: EvalLanguage;
	readonly code: string;
	readonly title?: string;
	readonly outputs?: readonly JSXNode[];
	readonly status?: JSXNode;
	readonly agentRows?: JSXNode;
	readonly foot?: RunFootProps;
}

/** One cell as one run box; a failed cell tints its box. */
function CellBox(props: { readonly cell: CellRun; readonly index: number; readonly total: number }): JSXNode {
	const { cell, index, total } = props;
	let caption: JSXNode;
	if (total > 1) {
		const spans: TspSpan[] = [{ t: `${index + 1}/${total}`, s: "muted" }];
		const title = plain(cell.title ?? "").trim();
		if (title) spans.push({ t: ` ${title}`, s: "toolTitle" });
		caption = <text key="caption" spans={spans} role="omp.run.caption" />;
	}
	return (
		<RunBox nodeKey={`cell-${index}`} tone={cell.foot?.state === "failed" ? "error" : undefined}>
			{caption}
			{cell.code.trim().length > 0 && (
				<RunInput
					source={cell.code}
					role="omp.tool.eval.input"
					lang={highlightLanguage(cell.language)}
					wrap={false}
				/>
			)}
			{cell.outputs}
			{cell.status}
			{cell.agentRows}
			{cell.foot && <RunFoot {...cell.foot} />}
		</RunBox>
	);
}

/** The head: a single cell's title (else "Eval"), a badge per language, `background`, the cell count. */
function evalHead(
	title: string | undefined,
	languages: readonly EvalLanguage[],
	count: number,
	details?: EvalToolDetails,
	frozen?: boolean,
): ToolHead {
	const badges: NonNullable<ToolHead["badges"]>[number][] = [...new Set(languages)].map(language => ({
		text: language,
	}));
	if (!frozen && details?.async?.state === "running")
		badges.push({
			text: "background",
			title: `Backgrounded as job ${details.async.jobId}`,
		});
	if (details?.sandbox) badges.push(sandboxBadge(details.sandbox));
	return {
		title: (count > 1 ? "" : plain(title ?? "").trim()) || "Eval",
		...(badges.length > 0 ? { badges } : {}),
		...(count > 1 ? { meta: [`${count} cells`] } : {}),
	};
}

function callView(args: EvalArgs, state: ToolViewState): ToolView {
	const cells = argCells(args);
	const startFoot: RunFootProps | undefined = state.executionStarted
		? {
				state: state.cancelled ? "cancelled" : "running",
				elapsedMs: state.elapsedMs,
			}
		: undefined;
	return {
		head: evalHead(
			cells[0]?.title,
			cells.map(cell => cell.language),
			cells.length,
		),
		body: cells.map((cell, i) => (
			<CellBox
				cell={{ ...cell, ...(i === 0 && startFoot ? { foot: startFoot } : {}) }}
				index={i}
				total={cells.length}
			/>
		)),
		preview: "children",
		term: { look: "eval", phase: "call", cells } satisfies EvalTerm,
	};
}

function resultView(result: ToolResult<EvalToolDetails>, state: ToolViewState, args?: EvalArgs): ToolView {
	const details = result.details;
	const context = state.renderContext as EvalRenderContext | undefined;
	const cancelled = state.cancelled === true;
	const frozen = cancelled || context?.frozen === true;
	const failed = result.isError === true || details?.isError === true;
	const expanded = context?.expanded ?? state.expanded;
	const previewLines = context?.previewLines ?? DEFAULT_PREVIEW_LINES;
	const changesOmitted =
		typeof details?.changesOmitted === "number" && details.changesOmitted > 0 ? details.changesOmitted : undefined;
	const facts = details?.notice ? [details.notice] : [];
	if (changesOmitted) facts.push(formatChangesOmitted(changesOmitted));
	const callFacts = { facts, meta: details?.meta };
	const shared = {
		cellsExpanded: expanded,
		previewLines,
		...(typeof context?.timeout === "number" ? { timeout: context.timeout } : {}),
		...(details?.notice ? { notice: details.notice } : {}),
		...(changesOmitted ? { changesOmitted } : {}),
		...(!frozen && details?.async?.state === "running" ? { jobId: details.async.jobId } : {}),
		...(details?.meta ? { meta: details.meta } : {}),
	};
	const cellResults = details?.cells;
	if (cellResults && cellResults.length > 0) {
		const languages = cellResults.map(cell => cell.language ?? details?.language ?? "python");
		const states = cellResults.map(cell => cellState(cell.status, frozen, cancelled));
		const factsIndex = states.findLastIndex(value => value !== undefined);
		let earlierMs = 0;
		const boxes = cellResults.map((cell, i) => {
			const language = languages[i]!;
			const cellStateValue = states[i];
			const elapsedMs =
				cellStateValue === "running" || cellStateValue === "cancelled"
					? state.elapsedMs === undefined
						? undefined
						: Math.max(0, state.elapsedMs - earlierMs)
					: cell.durationMs;
			earlierMs += cell.durationMs ?? 0;
			return (
				<CellBox
					cell={{
						language,
						code: formatEvalCodeForDisplay(cell.code, language),
						...(cell.title !== undefined ? { title: cell.title } : {}),
						outputs: outputNodes(cell.output, cell.views, previewLines),
						status: <StatusSection log={cell} expanded={expanded} />,
						agentRows: <AgentSection log={cell} frozen={frozen} cancelled={cancelled} />,
						...(cellStateValue
							? {
									foot: {
										state: cellStateValue,
										exitCode: cell.exitCode,
										elapsedMs,
										...(i === factsIndex ? callFacts : {}),
									},
								}
							: {}),
					}}
					index={i}
					total={cellResults.length}
				/>
			);
		});
		const cells: EvalTermCell[] = cellResults.map((cell, i) => {
			const events = cell.statusEvents ?? [];
			const agents = events
				.filter(event => event.op === "agent")
				.map(event =>
					frozen && event.status === "running" ? { ...event, status: cancelled ? "aborted" : "completed" } : event,
				);
			const status = cell.status === "running" && frozen ? (cancelled ? "pending" : "complete") : cell.status;
			return {
				language: languages[i]!,
				code: formatEvalCodeForDisplay(cell.code, languages[i]!),
				...(cell.title !== undefined ? { title: cell.title } : {}),
				status,
				...(cell.durationMs !== undefined ? { durationMs: cell.durationMs } : {}),
				output: cell.output,
				...(cell.views ? { views: cell.views } : {}),
				events: agents.length > 0 ? events.filter(event => event.op !== "agent") : events,
				...(cell.statusEventsElided ? { elided: cell.statusEventsElided } : {}),
				agents,
			};
		});
		return {
			head: evalHead(cellResults[0]!.title, languages, cellResults.length, details, frozen),
			body: [...boxes, ...sandboxNoteNodes(details?.sandbox, failed)],
			preview: "children",
			term: {
				look: "eval",
				phase: "cells",
				cells,
				...shared,
			} satisfies EvalTerm,
		};
	}
	const calls = argCells(args);
	const languages = details?.languages ?? (details?.language ? [details.language] : []);
	const raw = context?.output ?? resultText(result).trimEnd();
	const output = stripEvalNotices(raw, details?.meta, failed, details?.sandbox !== undefined);
	const runState: RunState = cancelled
		? "cancelled"
		: state.isPartial
			? "running"
			: result.isError
				? "failed"
				: "done";
	const last: Omit<CellRun, "language" | "code" | "title"> = {
		outputs: outputNodes(output, undefined, previewLines),
		status: <StatusSection log={details ?? {}} expanded={expanded} />,
		agentRows: <AgentSection log={details ?? {}} frozen={frozen} cancelled={cancelled} />,
		foot: { state: runState, elapsedMs: state.elapsedMs, ...callFacts },
	};
	const runs: CellRun[] =
		calls.length > 0
			? calls.map((cell, i) => (i === calls.length - 1 ? { ...cell, ...last } : cell))
			: [{ language: languages[0] ?? "python", code: "", ...last }];
	return {
		head: evalHead(
			calls[0]?.title,
			calls.length > 0 ? calls.map(cell => cell.language) : languages,
			calls.length,
			details,
			frozen,
		),
		body: [
			...runs.map((run, i) => <CellBox cell={run} index={i} total={runs.length} />),
			...sandboxNoteNodes(details?.sandbox, failed),
		],
		preview: "children",
		term: {
			look: "eval",
			phase: "output",
			cells: calls,
			output,
			events: details?.statusEvents ?? [],
			...(details?.statusEventsElided ? { elided: details.statusEventsElided } : {}),
			...shared,
		} satisfies EvalTerm,
	};
}

export const evalPresenter: ToolPresenter<EvalArgs, EvalToolDetails> = {
	merge: true,
	call: callView,
	result: resultView,
};

registerToolPresenter("eval", evalPresenter);
