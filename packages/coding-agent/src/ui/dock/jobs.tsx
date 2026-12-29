/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The job lines (`jobs` slot): the main session's live background jobs (a
 * bash or eval call that went on in the background; a job that runs an agent
 * is that agent's), one line each under the working row — its name, its
 * newest output line (a live widget's figure or stage instead), and how long
 * it has run. At most {@link JOB_LINES_SHOWN} lines show, then a `+N more`
 * count ({@link jobLinesLayout}).
 *
 * - Natively (role `omp.hud.jobs`): an `omp.hud.job` row per job — an empty
 *   `omp.hud.job.hook` while a working row stands above (the host draws the
 *   tree's branch in it), an empty state dot (`omp.hud.job.dot`, or
 *   `omp.hud.job.dot.queued`; the host draws it), the name, the dim tail, an
 *   elapsed clock — then the `omp.hud.job.more` count, the tree's last row.
 * - In a text terminal (`src/ui/styles/dock/jobs.ts`): the same rows one cell
 *   in as a tree (`├─`, `└─`), the clock docked right.
 *
 * A click on a line sends `jobs.open=<id>`, on the count `jobs.open`: the jobs
 * sheet, on that job. Its context menu opens the same detail or cancels that job.
 *
 * A named service that would end with omp ({@link serviceLines}, native hosts only) is a line
 * too, after the jobs when not all fit: Tern keeps a tab awake while it has such rows. The
 * jobs sheet does not list services, so its line has no actions.
 *
 * A minimized interactive console (Tern only, {@link minimizedConsoles}) is a line
 * too, before the jobs and never counted: a terminal icon in the dot's column, its
 * command, its state and its clock. A click shows the console again
 * (`console.show=<id>`); its context menu shows it or force-kills the program.
 */
import { type Accessor, actionRef, type JSXNode, signal, untrack } from "@oh-my-pi/pi-tui";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { type AsyncJob, holdsOwnerRun } from "../../async/job-manager";
import type { UnitSnapshot } from "../../daemon/daemon-types";
import { jobDisplayLabel } from "../../async/job-label";
import type { JobWidgetView } from "../../tools/details/job-widget";
import { previewLine, shortenEmbeddedPaths, TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { replaceTabs } from "../../utils/text-width";
import "../styles/dock";
import { type ConsoleLine, minimizedConsoles } from "../../tools/minimized-consoles";
import { jobWidgetGlance } from "../tools/jobs/widget";
import { trayKey } from "./tray";

export { type ConsoleLine, minimizedConsoles };

/** Lines shown before the rest are counted. */
export const JOB_LINES_SHOWN = 2;

/** One live background job or service as its line shows it. */
export interface JobLine {
	readonly id: string;
	/** What it is for: the intent of the call that started it, else its label. */
	readonly name: string;
	/** What it runs, whole: its label (a bash job's command line), which the name's tooltip shows. */
	readonly label: string;
	/** Its newest output line, or a live widget's figure or stage; empty before it prints anything. */
	readonly tail: string;
	/** Epoch ms its clock counts from. */
	readonly start: number;
	/** It waits for a slot instead of running. */
	readonly queued: boolean;
	/** The turn stays open for its result; an observed job's result is only noted. */
	readonly holds: boolean;
	/** It is a named service of the daemon, not a job of the session. */
	readonly service: boolean;
}

/** What a job line reads from a job. */
export type JobLineSource = Pick<
	AsyncJob,
	"id" | "label" | "intent" | "startTime" | "queued" | "holdsRun" | "request" | "progressText"
>;

/** What stands right above the lines: a working row they hang off, another status row, or nothing. */
export type JobLinesAbove = "working" | "other" | "none";

const NO_LINES: readonly JobLine[] = [];
const NO_CONSOLES: readonly ConsoleLine[] = [];

/** What the job lines show; the controller feeds it from the main session's jobs. */
export class JobLinesModel {
	/** Every live job, oldest first, then the services. */
	readonly lines = signal<readonly JobLine[]>([]);
	/** The main session is the one in view: its jobs hang under its own working row, not another agent's. */
	readonly inView = signal(true);
	/**
	 * The host can draw the lines: a text terminal always, a native host while it lists the `jobs`
	 * feature (one that predates them, or has such a window attached, would draw unstyled rows).
	 */
	readonly hosted = signal(true);
	/** The lines to draw: none while another agent's chat is in view or the host cannot draw them (reactive). */
	readonly visible: Accessor<readonly JobLine[]> = () => (this.inView() && this.hosted() ? this.lines() : NO_LINES);
	/** The minimized consoles to draw, gated as {@link visible} (reactive). */
	readonly visibleConsoles: Accessor<readonly ConsoleLine[]> = () =>
		this.inView() && this.hosted() ? this.#consoles() : NO_CONSOLES;
	/** What the status slot draws right above the lines now (reactive). */
	readonly above: Accessor<JobLinesAbove>;
	readonly #consoles: Accessor<readonly ConsoleLine[]>;
	/** A click on a line (its job's id) or on the count (none). */
	onOpen: ((id?: string) => void) | undefined;
	/** Cancel the job whose row opened the context menu. */
	onCancel: ((id: string) => void) | undefined;

	constructor(
		above: Accessor<JobLinesAbove> = () => "none",
		consoles: Accessor<readonly ConsoleLine[]> = minimizedConsoles,
	) {
		this.above = above;
		this.#consoles = consoles;
	}

	/** Whether any line shows (reactive). */
	occupied(): boolean {
		return this.visible().length > 0 || this.visibleConsoles().length > 0;
	}
}

/** One line of job text, sanitised and cut for a row. */
function rowText(value: string, width: number): string {
	return previewLine(shortenEmbeddedPaths(replaceTabs(sanitizeText(value))), width);
}

/** The last non-blank line of `text` as a terminal would leave it: what follows its last carriage return. */
function lastLine(text: string): string {
	let end = text.length;
	while (end > 0) {
		const start = text.lastIndexOf("\n", end - 1) + 1;
		const row = text.slice(start, end).trimEnd();
		if (row !== "") return row.slice(row.lastIndexOf("\r") + 1);
		end = start - 1;
	}
	return "";
}

/** What the job says it is doing now: a live widget's figure, else its stage, else its newest output line. */
function jobTail(job: JobLineSource, view: JobWidgetView | undefined): string {
	if (job.queued) return "queued";
	const glance = view && jobWidgetGlance(view);
	if (glance) return rowText(glance.label ? `${glance.label} ${glance.text}` : glance.text, TRUNCATE_LENGTHS.LINE);
	return rowText(view?.stage || lastLine(job.progressText ?? ""), TRUNCATE_LENGTHS.LINE);
}

/** The lines of `jobs` (live ones the caller picked), oldest first; `widget` reads a job's live widget. */
export function jobLines<J extends JobLineSource>(
	jobs: readonly J[],
	widget: (job: J) => JobWidgetView | undefined,
): JobLine[] {
	return jobs
		.map(job => ({
			id: job.id,
			name: rowText(jobDisplayLabel(job), TRUNCATE_LENGTHS.TITLE),
			label: replaceTabs(sanitizeText(job.label)),
			tail: jobTail(job, widget(job)),
			start: job.startTime,
			queued: job.queued === true,
			holds: holdsOwnerRun(job),
			service: false,
		}))
		.sort((a, b) => a.start - b.start);
}

/** The lines of `services` (live ones the caller picked), oldest first. */
export function serviceLines(services: readonly UnitSnapshot[]): JobLine[] {
	return services
		.map(unit => ({
			id: unit.id,
			name: rowText(unit.key, TRUNCATE_LENGTHS.TITLE),
			label: unit.key,
			tail: "service",
			start: unit.startedAt,
			queued: false,
			holds: false,
			service: true,
		}))
		.sort((a, b) => a.start - b.start);
}

/** Whether two line lists show the same, compared field by field. */
export function sameJobLines(a: readonly JobLine[], b: readonly JobLine[]): boolean {
	if (a.length !== b.length) return false;
	return a.every((line, index) => {
		const other = b[index]!;
		return (
			line.id === other.id &&
			line.name === other.name &&
			line.label === other.label &&
			line.tail === other.tail &&
			line.start === other.start &&
			line.queued === other.queued &&
			line.holds === other.holds &&
			line.service === other.service
		);
	});
}

/**
 * Which lines show and how many are only counted. Over {@link JOB_LINES_SHOWN}
 * the jobs the turn waits on win, then other jobs, then services, the newest
 * first; what shows keeps its order.
 */
export function jobLinesLayout(lines: readonly JobLine[]): {
	readonly shown: readonly JobLine[];
	readonly more: number;
} {
	if (lines.length <= JOB_LINES_SHOWN) return { shown: lines, more: 0 };
	const kept = new Set(
		lines
			.toSorted(
				(a, b) => Number(b.holds) - Number(a.holds) || Number(a.service) - Number(b.service) || b.start - a.start,
			)
			.slice(0, JOB_LINES_SHOWN),
	);
	return { shown: lines.filter(line => kept.has(line)), more: lines.length - kept.size };
}

/** See the module docs. */
export function JobLines(props: { readonly model: JobLinesModel; readonly now?: () => number }): JSXNode {
	const model = props.model;
	const clock = props.now ?? Date.now;
	const onAction = (act: string, value: string | undefined): void => {
		const { name, ref } = actionRef(act, value);
		if (name === "jobs.open") model.onOpen?.(ref || undefined);
		else if (name === "jobs.cancel" && ref) model.onCancel?.(ref);
		else if (name === "console.show" || name === "console.kill") {
			const entry = model.visibleConsoles().find(c => c.id === ref);
			if (name === "console.show") entry?.show();
			else entry?.kill();
		}
	};
	return () => {
		const lines = model.visible();
		const consoles = model.visibleConsoles();
		if (lines.length === 0 && consoles.length === 0) return undefined;
		const { shown, more } = jobLinesLayout(lines);
		const hangs = model.above() === "working";
		const now = untrack(clock);
		return (
			<col role="omp.hud.jobs" term={{ jobs: model }} onAction={(act, event) => onAction(act, event.value)}>
				{consoles.map(entry => (
					<ConsoleJobLine entry={entry} hangs={hangs} age={Math.max(0, now - entry.start)} />
				))}
				{shown.map(line => (
					<row
						key={trayKey(line.id)}
						role="omp.hud.job"
						propRef={line.id}
						status={line.queued ? "queued" : "running"}
						gap="xs"
						align="center"
						aria={[line.name, line.tail].filter(Boolean).join(", ")}
						actions={
							line.service
								? undefined
								: {
										click: `jobs.open=${line.id}`,
										menu: [
											{ id: `jobs.open=${line.id}`, label: "Show job details" },
											{ id: `jobs.cancel=${line.id}`, label: "Cancel job", danger: true },
										],
									}
						}
					>
						{/* The host draws both: the tree's branch to this line, and the job's state dot. */}
						{hangs && <text key="hook" role="omp.hud.job.hook" spans={[]} />}
						<text key="dot" role={line.queued ? "omp.hud.job.dot.queued" : "omp.hud.job.dot"} spans={[]} />
						<text
							key="name"
							role="omp.hud.job.name"
							text={line.name}
							title={line.label}
							wrap="none"
							truncate="end"
							shrink={1}
						/>
						<text
							key="tail"
							role="omp.hud.job.tail"
							spans={line.tail === "" ? [] : [{ t: line.tail, s: "dim" }]}
							wrap="none"
							truncate="end"
							grow={1}
							shrink={1}
						/>
						<elapsed key="time" role="omp.hud.job.time" age={Math.max(0, now - line.start)} format="short" />
					</row>
				))}
				{more > 0 && (
					<row key="more" role="omp.hud.job.more" gap="xs" align="center" actions={{ click: "jobs.open" }}>
						{hangs && <text key="hook" role="omp.hud.job.hook" spans={[]} />}
						<text spans={[{ t: `+${more} more`, s: "dim" }]} wrap="none" />
					</row>
				)}
			</col>
		);
	};
}

/** A minimized console's line: a job line with a terminal icon for its dot and the console's state for its tail. */
function ConsoleJobLine(props: {
	readonly entry: ConsoleLine;
	readonly hangs: boolean;
	readonly age: number;
}): JSXNode {
	const { entry, hangs } = props;
	const name = rowText(entry.command, TRUNCATE_LENGTHS.TITLE);
	return (
		<row
			key={`console:${entry.id}`}
			role="omp.hud.job"
			status="running"
			gap="xs"
			align="center"
			aria={`${name}, console`}
			actions={{
				click: `console.show=${entry.id}`,
				menu: [
					{ id: `console.show=${entry.id}`, label: "Show console" },
					{ id: `console.kill=${entry.id}`, label: "Force kill", danger: true },
					// Force kill stays last: no Copy after it.
					{ id: "copy", hidden: true },
				],
			}}
		>
			{hangs && <text key="hook" role="omp.hud.job.hook" spans={[]} />}
			<icon key="icon" role="omp.hud.job.icon" name="bash" />
			<text
				key="name"
				role="omp.hud.job.name"
				text={name}
				title={replaceTabs(sanitizeText(entry.command))}
				wrap="none"
				truncate="end"
				shrink={1}
			/>
			<text
				key="tail"
				role="omp.hud.job.tail"
				spans={() => [{ t: entry.state().text, s: "dim" }]}
				wrap="none"
				truncate="end"
				grow={1}
				shrink={1}
			/>
			<elapsed key="time" role="omp.hud.job.time" age={props.age} format="short" />
		</row>
	);
}
