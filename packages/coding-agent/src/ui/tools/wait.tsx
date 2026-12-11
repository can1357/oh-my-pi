/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Wait: background jobs and running agents as the wait call left them.
 *
 * The call is a frameless `Wait` line. The result heads `waiting on 2 of 5
 * jobs  3 done  1 failed` (or `5 jobs settled`, `2 running agents — no
 * jobs`) over one wrapping row of job tiles (running first, then failed,
 * cancelled, done; longest first) and a row per agent outside job control.
 * A wait cut short by a message says so; a wait with nothing to show says
 * why. A click on a command or eval job's tile shows its output under the
 * tiles in a run box (live while the job runs, its result once it settled;
 * the card's open console, `openJob`, lives on its tool call), and closes
 * it again; a task's tile or an agent row opens that agent's chat
 * (`fleet.open=<id>`).
 *
 * Terminal look: `wait` (`src/ui/styles/tools/wait.ts`), from the snapshot
 * on `term.wait`.
 */
import type { TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { jobDisplayLabel } from "../../async/job-label";
import type { AgentActivitySnapshot, CoordinationDetails, JobSnapshot } from "../../tools/details/wait";
import type { FleetView, JobRun } from "../fleet/types";
import { ErrorText } from "./agent-common";
import type { ToolPresenter, ToolResult, ToolView, ToolViewState } from "./contract";
import { resultText } from "./default";
import { type JobTile, JobTiles, type TileClick } from "./jobs/widget";
import { registerToolPresenter } from "./registry";
import { NoteText, RunBox, RunFoot, RunInput, RunOutput, type RunState } from "./run";

/** Tiles a wait card shows before it counts the rest. */
const TILES_SHOWN = 9;
/** Lines of a job's output its console shows before its "N more lines" button. */
const CONSOLE_PREVIEW_LINES = 10;

/** What the transcript threads to a wait card. */
interface WaitContext {
	/** The session's fleet: a job's live run. */
	readonly fleet?: FleetView;
	/** The job whose console shows. */
	readonly openJob?: string;
	/** Show job `id`'s console, or close it when it shows. */
	readonly toggleJob?: (id: string) => void;
}

const RUN_STATE: Record<JobSnapshot["status"], RunState> = {
	running: "running",
	completed: "done",
	failed: "failed",
	cancelled: "cancelled",
};

const STATUS_ORDER: Record<JobSnapshot["status"], number> = { running: 0, failed: 1, cancelled: 2, completed: 3 };

/** What the terminal draws a wait from. */
export type WaitTerm =
	| { readonly kind: "empty"; readonly text: string }
	| { readonly kind: "interrupted" }
	| {
			readonly kind: "jobs";
			readonly jobs: readonly JobSnapshot[];
			readonly agents: readonly AgentActivitySnapshot[];
			readonly meta?: CoordinationDetails["meta"];
	  };

/** Running first, then failed, cancelled, done; longest first within each. */
export function sortJobs(jobs: readonly JobSnapshot[]): JobSnapshot[] {
	return [...jobs].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.durationMs - a.durationMs);
}

/** A job as its tile; `live` while the card's clocks run. */
export function jobTile(job: JobSnapshot, live: boolean): JobTile {
	const label = jobDisplayLabel(job);
	let widget = job.widget;
	// A saved fallback title was clipped from the job intent; an authored title is independent of it.
	if (widget && widget.state !== "live" && job.intent && label !== job.intent) {
		const flat = label.replace(/\s+/g, " ").trim();
		const title =
			flat.length > widget.title.length ? `${flat.slice(0, Math.max(0, widget.title.length - 1))}…` : flat;
		if (title !== widget.title) widget = { ...widget, title };
	}
	return {
		id: job.id,
		type: job.type,
		status: job.status,
		label,
		durationMs: job.durationMs,
		live: live && job.status === "running",
		...(widget ? { widget } : {}),
		...(job.status === "running" && job.completionPercent !== undefined
			? { completionPercent: job.completionPercent }
			: {}),
		...(job.stage ? { stage: job.stage } : {}),
		...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
	};
}

/** `waiting on 2 of 5 jobs`, `5 jobs settled`, `2 running agents — no jobs`. */
export function waitTitle(jobs: readonly JobSnapshot[], agents: readonly unknown[]): string {
	const running = jobs.filter(job => job.status === "running").length;
	const noun = jobs.length === 1 ? "job" : "jobs";
	if (jobs.length === 0) return `${agents.length} running agent${agents.length === 1 ? "" : "s"} — no jobs`;
	if (running === 0) return `${jobs.length} ${noun} settled`;
	return running === jobs.length
		? `waiting on ${jobs.length} ${noun}`
		: `waiting on ${running} of ${jobs.length} ${noun}`;
}

/** What a click on job `job`'s tile does: a task's opens its agent's chat, any other job's toggles its console. */
function tileClick(job: JobSnapshot, context: WaitContext): TileClick | undefined {
	if (job.type === "task") return { act: `fleet.open=${job.agentUrlId ?? job.id}`, title: "Open its chat" };
	const toggle = context.toggleJob;
	if (!toggle) return undefined;
	return {
		act: `job.output=${job.id}`,
		title: context.openJob === job.id ? "Hide its output" : "Show its output",
		take: () => toggle(job.id),
	};
}

/** A job's console: its command, what it printed (following the tail) and a foot with its state and time. */
function JobConsole(props: { readonly job: JobSnapshot; readonly run: JobRun; readonly live: boolean }): JSXNode {
	const { job, run, live } = props;
	const state = !live && run.status === "running" ? "cancelled" : RUN_STATE[run.status];
	const output = run.output.trimEnd();
	return (
		<RunBox nodeKey={`console:${job.id}`} tone={state === "failed" ? "error" : undefined}>
			{job.type === "bash" ? (
				<RunInput source={plainText(job.label)} role="omp.wait.command" lang="bash" wrap />
			) : undefined}
			{output ? (
				<RunOutput output={output} role="omp.wait.output" previewLines={CONSOLE_PREVIEW_LINES} />
			) : (
				<NoteText text={run.status === "running" ? "No output yet" : "(no output)"} />
			)}
			<RunFoot state={state} exitCode={run.exitCode} elapsedMs={run.durationMs} facts={[job.id]} />
		</RunBox>
	);
}

function AgentRow(props: { readonly agent: AgentActivitySnapshot; readonly live: boolean }): JSXNode {
	const agent = props.agent;
	const spans: TspSpan[] = [{ s: "muted", t: plainText(agent.id) }];
	if (agent.activity) spans.push({ s: "toolOutput", t: ` ${plainText(agent.activity)}` });
	if (agent.parentId) spans.push({ s: "dim", t: ` ← ${plainText(agent.parentId)}` });
	const age = Math.max(0, Math.round(agent.ageMs));
	return (
		<row
			key={`agent:${agent.id}`}
			role="omp.wait.agent"
			gap="sm"
			actions={{ click: `fleet.open=${agent.id}` }}
			title="Open its chat"
		>
			<badge text={agent.live ? "agent" : "agent · no turn"} tone={agent.live ? "accent" : "warning"} />
			<text spans={spans} truncate="end" grow={1} />
			{agent.live && props.live ? (
				<elapsed age={age} format="short" />
			) : (
				<elapsed age={age} stopped={age} format="short" />
			)}
		</row>
	);
}

/** Text with escapes and control characters dropped, tabs as spaces. */
function plainText(text: string): string {
	return replaceTabs(sanitizeText(text));
}

function waitHead(...parts: (TspSpan | undefined)[]): TspSpan[] {
	return [{ s: "toolTitle strong", t: "Wait" }, ...parts.filter((part): part is TspSpan => part !== undefined)];
}

function resultView(result: ToolResult<CoordinationDetails>, state: ToolViewState): ToolView {
	const details = result.details;
	const jobs = details?.jobs ?? [];
	const agents = details?.agents ?? [];
	const live = state.isPartial && !state.cancelled;
	const spinning = live;
	if (result.isError) {
		return {
			label: waitHead(),
			tone: "error",
			body: <ErrorText message={resultText(result)} />,
			inline: false,
			term: { look: "wait", spinning, wait: jobsTerm(result) },
		};
	}
	if (details?.interrupted) {
		return {
			label: waitHead({ t: " " }, { s: "muted", t: "interrupted by message" }),
			tone: "info",
			term: { look: "wait", spinning, wait: { kind: "interrupted" } satisfies WaitTerm },
		};
	}
	if (jobs.length === 0 && agents.length === 0) {
		return {
			label: waitHead(),
			tone: "warning",
			body: <text spans={[{ s: "dim", t: plainText(resultText(result) || "No jobs to process") }]} />,
			inline: false,
			term: { look: "wait", spinning, wait: jobsTerm(result) },
		};
	}
	const counts = { completed: 0, failed: 0, cancelled: 0, running: 0 };
	for (const job of jobs) counts[job.status]++;
	const head: TspSpan[] = [{ s: "toolTitle strong", t: waitTitle(jobs, agents) }];
	if (counts.completed > 0) head.push({ s: "success", t: ` ${counts.completed} done` });
	if (counts.failed > 0) head.push({ s: "error", t: ` ${counts.failed} failed` });
	if (counts.cancelled > 0) head.push({ s: "warning", t: ` ${counts.cancelled} cancelled` });
	const sorted = sortJobs(jobs);
	const shown = sorted.slice(0, TILES_SHOWN);
	const rest = sorted.length - TILES_SHOWN;
	const context = (state.renderContext ?? {}) as WaitContext;
	const open = shown.find(job => job.id === context.openJob && job.type !== "task");
	// The console reads the job live while the manager holds it, else as the wait saw it.
	const run: JobRun | undefined =
		open &&
		(context.fleet?.job(open.id) ?? {
			status: open.status,
			output: open.resultText ?? open.errorText ?? "",
			...(open.exitCode === undefined ? {} : { exitCode: open.exitCode }),
			durationMs: open.durationMs,
		});
	const tone: TspTone = counts.failed > 0 ? "warning" : counts.running > 0 || agents.length > 0 ? "info" : "success";
	return {
		label: head,
		tone,
		// The tiles are what a wait shows: clamping the body by lines would cut them.
		preview: "children",
		// While it waits, the host's jobs tray already shows these jobs live: the card starts folded.
		...(live ? { folded: true } : {}),
		inline: false,
		body: [
			shown.length > 0 ? (
				<JobTiles
					nodeKey="tiles"
					tiles={shown.map(job => jobTile(job, live))}
					click={tile => {
						const job = shown.find(candidate => candidate.id === tile.id);
						return job && tileClick(job, context);
					}}
					open={open?.id}
				/>
			) : undefined,
			open && run ? <JobConsole job={open} run={run} live={live} /> : undefined,
			rest > 0 ? (
				<text
					role="omp.wait.more"
					spans={[{ s: "dim", t: `+${rest} more ${rest === 1 ? "job" : "jobs"} · /jobs` }]}
				/>
			) : undefined,
			...agents.map(agent => <AgentRow agent={agent} live={live} />),
		],
		term: { look: "wait", spinning, wait: jobsTerm(result) },
	};
}

/** The snapshot the terminal draws (also for an error, whose rows still list its jobs). */
function jobsTerm(result: ToolResult<CoordinationDetails>): WaitTerm {
	const details = result.details;
	const jobs = details?.jobs ?? [];
	const agents = details?.agents ?? [];
	if (jobs.length === 0 && agents.length === 0)
		return { kind: "empty", text: resultText(result) || "No jobs to process" };
	return { kind: "jobs", jobs, agents, meta: details?.meta };
}

export const waitPresenter: ToolPresenter<Record<string, unknown>, CoordinationDetails> = {
	inline: true,
	merge: true,
	activity: () => ({ label: "Wait", detail: "Background work or peer message" }),
	call: () => ({ label: waitHead(), term: { look: "wait" } }),
	result(result, state) {
		const view = resultView(result, state);
		// Tern's work fold reads the step as what it waited for: the jobs' and agents' names.
		const names = [
			...(result.details?.jobs ?? []).map(jobDisplayLabel),
			...(result.details?.agents ?? []).map(agent => agent.id),
		];
		return names.length > 0 ? { ...view, intent: plainText(names.join(", ")) } : view;
	},
};

registerToolPresenter("wait", waitPresenter);
