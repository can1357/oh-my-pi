/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The background jobs sheet: one tab per job, with facts, command and
 * output, and a live widget for the selected job. A tab can stop its running
 * job without switching to it; the sheet asks first. A subagent's jobs are
 * listed but only its own session stops them.
 *
 * Until the user picks a source or a command step, the output follows where
 * the command writes now: `just e2e > e2e.log 2>&1` shows `e2e.log` while
 * the run's own output stays quiet.
 *
 * The sheet reads the session through {@link JobsPanelSource} whenever
 * `refresh` changes (the host ticks it while the sheet is open). A selected
 * job the session evicts stays listed until the selection moves.
 *
 * The terminal draws the list and the selected job's facts as plain rows
 * (look `omp.jobs.sheet`, `src/ui/styles/pickers/jobs.ts`).
 */
import { type Accessor, batch, computed, type JSXNode, type KeyEvent, signal, untrack } from "@oh-my-pi/pi-tui";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { ShellVisualization } from "@oh-my-pi/pi-natives";
import type {
	ShellTrace,
	ShellVizLayer,
	ShellVizPreferences,
	ShellVizPresentation,
	TspKvProps,
	TspMenuProps,
	TspTabsProps,
	TspTone,
} from "@oh-my-pi/pi-wire";
import type { JobWidgetView } from "../../../tools/details/job-widget";
import {
	FLOW_WINDOW_MS,
	liveSource,
	type OutputSource,
	outputSources,
	type ShellStream,
} from "../../../tools/shell-steps";
import { defaultShellVizPreferences, readShellPresentation } from "../../../tools/shell-viz";
import { sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";
import { buildJobTree, type JobTreeAgent, type JobTreeRow } from "../../../modes/view-model/overlays/job-tree";
import {
	type JobsSheetTerm,
	type JobsTermDetail,
	type JobsTermRow,
	type StopAnswer,
	type StopQuestion,
	stopAnswerKey,
	stopQuestion,
} from "../../styles/pickers/jobs";
import { shortenEmbeddedPaths } from "../../../utils/render-utils";
import { JobWidget } from "../../tools/jobs/widget";
import { stableKey } from "./format";
import type { SheetAttributes } from "../sheet";
import { listKeyId } from "../../../config/keybindings/matchers";
import { ActionButton, QuietButton } from "../panels/common";
import { kbdOf } from "../../keys/hints";
import { countRunningWork, type RunningWork } from "../../../modes/view-model/overlays/running-subagent-badge";

/** One async job as the session snapshots it. */
export interface JobsPanelJob {
	readonly id: string;
	/** Which run this is: a later job can take the id of one that is gone. */
	readonly generation: number;
	readonly type: string;
	readonly status: "running" | "completed" | "failed" | "cancelled";
	readonly label: string;
	/** What the job is for, in the model's words. */
	readonly intent?: string;
	/** One line on what a command does and when it ends. */
	readonly caption?: string;
	readonly startTime: number;
	readonly endTime?: number;
	/** Registry id of the agent that owns the job. */
	readonly ownerId?: string;
	/** Registry id of the subagent a task job runs. */
	readonly agentId?: string;
}

/** Running and recently settled jobs of an agent and its subagents. */
export interface JobsPanelSnapshot {
	readonly running: readonly JobsPanelJob[];
	readonly recent: readonly JobsPanelJob[];
	/** The agent the sheet is for: its jobs sit at the top level. */
	readonly rootId?: string;
	/** Subagents owning listed jobs, with the ancestors linking them to the root. */
	readonly agents?: readonly JobTreeAgent[];
}

/** What the sheet shows about the selected job beyond its row. */
export interface JobsPanelDetail {
	readonly command?: string;
	readonly cwd?: string;
	readonly pids: readonly number[];
	readonly exitCode?: number;
	/** Output tail while running; the final text once settled. */
	readonly output?: string;
	/** Milliseconds since the UNIX epoch the command last wrote `output`. */
	readonly outputModified?: number;
	/** Artifact holding the full output when `output` is cut. */
	readonly artifactId?: string;
	readonly widget?: JobWidgetView;
	/** The command's shell trace: the command is drawn as its steps, the running one marked. */
	readonly trace?: ShellTrace;
	/** Where the command writes besides its own output (pipes, redirected files), oldest first. */
	readonly streams?: readonly ShellStream[];
}

/** The session behind the sheet. */
export interface JobsPanelSource {
	load(): JobsPanelSnapshot;
	/** The job's detail; undefined once the job is gone. */
	inspect(id: string): JobsPanelDetail | undefined;
	/** Cancel a running job; omitted by a read-only sheet. */
	cancel?(id: string): void;
	close(): void;
}

export interface JobsPanelProps {
	readonly source: JobsPanelSource;
	/** The job selected at open (when listed). */
	readonly selected?: string;
	/** Read the session again whenever this changes. */
	readonly refresh?: Accessor<unknown>;
	/** Wall clock (ms); default `Date.now`. */
	readonly now?: () => number;
	/** Width of the terminal rows the sheet draws; undefined in a native window, which draws its own question. */
	readonly columns?: Accessor<number | undefined>;
}

const STATUS_LABEL: Record<JobsPanelJob["status"], string> = {
	running: "Running",
	completed: "Done",
	failed: "Failed",
	cancelled: "Cancelled",
};

const STATUS_TONE: Record<JobsPanelJob["status"], TspTone> = {
	running: "pending",
	completed: "success",
	failed: "error",
	cancelled: "muted",
};

const TYPE_ICON: Record<string, string> = { bash: "bash", task: "agent" };

const SOURCE_ACT = "source:";
const TABS_KEY = "tabs";
const STEP_ACT = "select:";

/** How long the job ran (running: so far). */
function jobAge(job: JobsPanelJob, now: number): number {
	return Math.max(0, (job.status === "running" ? now : (job.endTime ?? now)) - job.startTime);
}

function jobTitle(job: JobsPanelJob): string {
	return job.intent ?? job.label;
}

/** The job's title on one line, its home paths shortened. */
function displayTitle(job: JobsPanelJob): string {
	return shortenEmbeddedPaths(sanitizeDisplaySingleLine(jobTitle(job)));
}

/** What the output pane shows: the source the user pinned, else the one the command writes now. */
interface ShownOutput {
	readonly source: OutputSource;
	/** The source's newest text; undefined for binary data. */
	readonly text: string | undefined;
	readonly sources: readonly OutputSource[];
	readonly pinned: boolean;
	/** Execution nodes the command highlights as writing the shown source. */
	readonly focus: readonly string[];
}

/** Pin of the output pane: a source picked from the menu, or a step of the command. */
type OutputPin = { readonly source: string } | { readonly step: string };

function shownOutput(sources: readonly OutputSource[], pin: OutputPin | undefined, now: number): ShownOutput {
	const shown = (source: OutputSource, pinned: boolean, focus = source.node ? [source.node] : []): ShownOutput => ({
		source,
		text: source.tail(),
		sources,
		pinned,
		focus,
	});
	if (pin && "source" in pin) {
		const source = sources.find(entry => entry.id === pin.source);
		if (source) return shown(source, true);
	}
	if (pin && "step" in pin) {
		const stream = sources.find(entry => entry.node === pin.step);
		return shown(stream ?? sources[0]!, true, [pin.step]);
	}
	return shown(liveSource(sources, now), false);
}

/** The tree in display order and the jobs that can be selected. */
interface JobsView {
	readonly rows: readonly JobTreeRow<JobsPanelJob>[];
	readonly jobs: readonly JobsPanelJob[];
	readonly running: RunningWork;
}

/** Background jobs opens in a large centered sheet, named for assistive technology. */
export const JOBS_SHEET: SheetAttributes = {
	role: "omp.overlay.jobs",
	size: "lg",
	anchor: "center",
	aria: "Background jobs",
};

/** The jobs sheet. */
export function JobsPanel(props: JobsPanelProps): JSXNode {
	const { source } = props;
	const now = props.now ?? Date.now;
	const selectedId = signal<string | undefined>(props.selected);
	/** The selected job as last listed: kept while the session no longer lists it. */
	let held: JobsPanelJob | undefined;
	const pin = signal<OutputPin | undefined>(undefined);
	const preferences = signal<ShellVizPreferences>(defaultShellVizPreferences());
	/** The job whose stop waits for an answer, as listed when asked: a later run under its id is another job. */
	const asked = signal<JobsPanelJob | undefined>(undefined);
	/** The question's highlighted answer, which {@link stopAnswerKey} picks. */
	const answer = signal<StopAnswer>("keep");

	const snapshot = computed(() => {
		props.refresh?.();
		return { jobs: source.load(), now: now() };
	});

	const view = computed((): JobsView => {
		const { jobs } = snapshot();
		const selected = selectedId();
		const listed = [...jobs.running, ...jobs.recent];
		const current = listed.find(job => job.id === selected);
		if (current) held = current;
		else if (held && held.id === selected) listed.push(held);
		const running = countRunningWork(
			[],
			listed.filter(job => job.status === "running"),
		);
		const rows = buildJobTree(listed, jobs.agents ?? [], jobs.rootId);
		const selectable: JobsPanelJob[] = [];
		for (const row of rows) if (row.kind === "job") selectable.push(row.job);
		return { rows, jobs: selectable, running };
	});

	// Open on the requested job when listed, else the first.
	untrack(() => {
		const { jobs } = view();
		if (!jobs.some(job => job.id === selectedId())) selectedId.set(jobs[0]?.id);
	});

	const selectedJob = computed(() => {
		const id = selectedId();
		return view().jobs.find(job => job.id === id);
	});

	const detail = computed(() => {
		snapshot();
		const job = selectedJob();
		return job ? source.inspect(job.id) : undefined;
	});

	const select = (id: string | undefined): void => {
		asked.set(undefined);
		if (id === undefined || id === selectedId()) return;
		if (!view().jobs.some(job => job.id === id)) return;
		held = undefined;
		pin.set(undefined);
		selectedId.set(id);
	};

	const move = (delta: number): void => {
		const { jobs } = view();
		const at = jobs.findIndex(job => job.id === selectedId());
		const next = jobs[Math.max(0, Math.min(jobs.length - 1, at + delta))];
		select(next?.id);
	};

	/** Job `id` when the sheet can stop it: it runs and belongs to the sheet's agent, not to a subagent. */
	const stoppable = (id: string | undefined): JobsPanelJob | undefined => {
		if (!source.cancel) return undefined;
		const { running, rootId } = snapshot().jobs;
		return running.find(job => job.id === id && (!rootId || job.ownerId === rootId));
	};

	const question = (id: string): StopQuestion | undefined =>
		stopQuestion(askedTitle(id), props.columns?.() ?? Number.POSITIVE_INFINITY, answer());

	/** Whether the question about job `id` can be shown: a native window has buttons, terminal rows need the room and the keys. */
	const askable = (id: string): boolean => props.columns?.() === undefined || question(id) !== undefined;

	/** Id of the {@link asked} job while that run can still be stopped and the question shows which one it is. */
	const asking = computed(() => {
		const job = asked();
		return job && stoppable(job.id)?.generation === job.generation && askable(job.id) ? job.id : undefined;
	});

	const askStop = (id: string | undefined): void => {
		batch(() => {
			answer.set("keep");
			asked.set(stoppable(id));
		});
	};

	const stop = (): void => {
		const job = asking() === undefined ? undefined : asked();
		asked.set(undefined);
		if (!job) return;
		// The snapshot can be a refresh old and cancelling goes by id: only the run asked about may be stopped.
		const live = untrack(() => source.load()).running.find(entry => entry.id === job.id);
		if (!live || live.generation === job.generation) source.cancel?.(job.id);
	};

	/** Pick the highlighted answer. */
	const pickAnswer = (): void => {
		if (answer() === "stop") stop();
		else asked.set(undefined);
	};

	const askedTitle = (id: string): string => {
		const job = view().jobs.find(entry => entry.id === id);
		return (job && displayTitle(job)) || id;
	};

	const onAction = (act: string, event: { readonly key: string; readonly value?: unknown }): void => {
		// The step view's controls arrive as `shell-viz` actions carrying the control's action.
		if (act === "shell-viz" && typeof event.value === "string") act = event.value;
		if (act === "close-tab" && typeof event.value === "string") askStop(event.value);
		else if (act === "stop-confirm") stop();
		else if (act === "stop-cancel") asked.set(undefined);
		else if (act === "follow") pin.set(undefined);
		else if (act.startsWith(SOURCE_ACT)) pin.set({ source: act.slice(SOURCE_ACT.length) });
		else if (act.startsWith(STEP_ACT)) pin.set({ step: act.slice(STEP_ACT.length) });
		else preferences.set(changePreferences(preferences(), act));
	};

	const onKey = (key: KeyEvent): boolean => {
		switch (listKeyId(key)) {
			case "escape":
				if (asking() !== undefined) asked.set(undefined);
				else source.close();
				return true;
			// While the question is open the arrows go to its answer on that side.
			case "left":
			case "up":
				if (asking() !== undefined) answer.set("keep");
				else move(-1);
				return true;
			case "right":
			case "down":
				if (asking() !== undefined) answer.set("stop");
				else move(1);
				return true;
			case "x":
				if (asking() !== undefined && stopAnswerKey() === "x") pickAnswer();
				else askStop(selectedId());
				return true;
			case "enter":
				if (asking() === undefined) return false;
				pickAnswer();
				return true;
		}
		return false;
	};

	const term = computed((): JobsSheetTerm => {
		const { now: at } = snapshot();
		const { rows, jobs, running } = view();
		const selected = selectedJob();
		const stopping = asking();
		const termRows = rows.map((entry): JobsTermRow => {
			if (entry.kind === "agent")
				return { kind: "agent", place: entry, label: sanitizeDisplaySingleLine(entry.agent.id) };
			const { job } = entry;
			return {
				kind: "job",
				place: entry,
				status: job.status,
				type: job.type,
				age: formatDuration(jobAge(job, at)),
				label: job.agentId !== undefined && job.intent ? `${job.agentId}: ${displayTitle(job)}` : displayTitle(job),
			};
		});
		return {
			role: "omp.jobs.sheet",
			running,
			rows: termRows,
			selected: selected ? jobs.indexOf(selected) : -1,
			stoppable:
				selected !== undefined && stoppable(selected.id) !== undefined && question(selected.id) !== undefined,
			confirm: stopping === undefined ? undefined : question(stopping),
			detail: selected ? termDetail(selected, detail(), shown()) : undefined,
		};
	});

	const items = computed(() => {
		const { jobs, now } = snapshot();
		return view().jobs.map(job => jobTab(job, now, jobs.rootId, stoppable(job.id) !== undefined));
	});

	const shown = computed((): ShownOutput | undefined => {
		const job = selectedJob();
		if (!job) return undefined;
		const info = detail();
		const own = { text: info?.output ?? "", modified: info?.outputModified, open: job.status === "running" };
		return shownOutput(outputSources(own, info?.streams ?? []), pin(), snapshot().now);
	});

	return (
		<col
			term={term}
			onKey={onKey}
			onAction={onAction}
			onSelect={(item, event) => {
				if (event.key.endsWith(`/${TABS_KEY}`)) select(item);
			}}
		>
			{() =>
				view().jobs.length === 0 ? (
					<col key="empty" role="omp.jobs.empty" align="center">
						<icon name="jobs" />
						<text role="omp.jobs.empty.title" text="No background jobs" />
						<text
							role="omp.jobs.empty.note"
							text="Commands and subagent tasks started in the background show up here while they run."
							wrap="word"
						/>
					</col>
				) : (
					<row key="bar" role="omp.jobs.bar" align="center">
						<icon role="omp.jobs.prefix" name="jobs" title="Background jobs" />
						<tabs key={TABS_KEY} role="omp.jobs.tabs" aria="Jobs" active={() => selectedId()} items={items} />
					</row>
				)
			}
			{() => {
				const id = asking();
				if (id === undefined) return null;
				return (
					<col key={`confirm-${stableKey(id)}`} role="omp.jobs.detail" reveal="nearest">
						<StopConfirm title={askedTitle(id)} answer={answer()} />
					</col>
				);
			}}
			{() => {
				const job = selectedJob();
				const output = shown();
				if (!job || !output) return null;
				return (
					<JobDetail job={job} detail={detail()} now={snapshot().now} shown={output} preferences={preferences()} />
				);
			}}
		</col>
	);
}

/** The question before a running job is stopped, as `omp ps` asks before a kill. {@link stopAnswerKey} picks the highlighted answer. */
function StopConfirm(props: { readonly title: string; readonly answer: StopAnswer }): JSXNode {
	const stopping = props.answer === "stop";
	const key = stopAnswerKey();
	const pick = key === undefined ? undefined : kbdOf(key);
	return (
		<row key="question" role="omp.app.confirm" tone="error" gap="sm" align="center">
			<text spans={[{ s: "strong", t: `Stop “${props.title}”?` }]} truncate="end" grow={1} shrink={1} />
			<ActionButton
				id="stop-cancel"
				label="Keep running"
				tone={stopping ? undefined : "accent"}
				keys={stopping ? undefined : pick}
			/>
			<ActionButton
				id="stop-confirm"
				label="Stop"
				tone={stopping ? "accent" : "error"}
				keys={stopping ? pick : undefined}
			/>
		</row>
	);
}

function jobTab(
	job: JobsPanelJob,
	now: number,
	rootId: string | undefined,
	cancellable: boolean,
): TspTabsProps["items"][number] {
	const age = formatDuration(jobAge(job, now));
	const title = displayTitle(job);
	const label = job.ownerId && job.ownerId !== rootId ? `${sanitizeDisplaySingleLine(job.ownerId)}: ${title}` : title;
	const state = STATUS_LABEL[job.status];
	return {
		id: job.id,
		icon: TYPE_ICON[job.type] ?? "jobs",
		label,
		badge: age,
		tone: STATUS_TONE[job.status],
		aria: `${label}, ${state}, ${age}`,
		title: [label, job.caption && shortenEmbeddedPaths(job.caption), `${state} · ${job.type} · ${job.id}`]
			.filter(Boolean)
			.join("\n"),
		close: cancellable ? `Stop job: ${title}` : undefined,
	};
}

/** Facts of the selected job as a `kv` row. */
function jobFacts(job: JobsPanelJob, detail: JobsPanelDetail | undefined): TspKvProps["items"] {
	const items: TspKvProps["items"][number][] = [];
	if (job.agentId !== undefined) items.push({ k: "Agent", v: [{ t: job.agentId, s: "mono" }] });
	if (detail?.cwd) items.push({ k: "Directory", v: [{ t: detail.cwd, s: "path" }] });
	if (detail && detail.pids.length > 0) items.push({ k: "PIDs", v: [{ t: detail.pids.join(", "), s: "num" }] });
	if (detail?.exitCode !== undefined)
		items.push({
			k: "Exit code",
			v: [{ t: String(detail.exitCode), s: detail.exitCode === 0 ? "success" : "error" }],
		});
	if (detail?.artifactId) items.push({ k: "Full output", v: [{ t: `local://${detail.artifactId}.log`, s: "mono" }] });
	return items;
}

/** A trace snapshot's restored visualization, once read (null: the engine rejected it). */
const kVisualization = Symbol("jobs.visualization");

interface VisualizedTrace extends ShellTrace {
	[kVisualization]?: ShellVisualization | null;
}

/** The command as its shell steps (a traced run); undefined without a trace or when the engine rejects it. */
function stepPresentation(
	trace: ShellTrace | undefined,
	preferences: ShellVizPreferences,
): ShellVizPresentation | undefined {
	if (!trace) return undefined;
	const held = trace as VisualizedTrace;
	let visualization = held[kVisualization];
	if (visualization === undefined) {
		try {
			visualization = new ShellVisualization(JSON.stringify(trace));
		} catch {
			visualization = null;
		}
		held[kVisualization] = visualization;
	}
	return visualization ? readShellPresentation(visualization, preferences, trace) : undefined;
}

const SHELL_LAYERS: readonly ShellVizLayer[] = ["color", "inline", "idioms", "effects", "unwrap"];

/** `preferences` after a step view control (`view:raw`, `layer:color`, `split`); unchanged for anything else. */
function changePreferences(preferences: ShellVizPreferences, act: string): ShellVizPreferences {
	if (act === "view:raw" || act === "view:pseudo") return { ...preferences, view: act.slice(5) as "raw" | "pseudo" };
	if (act === "split") return { ...preferences, split: !preferences.split };
	const layer = SHELL_LAYERS.find(name => act === `layer:${name}`);
	if (layer) return { ...preferences, layers: { ...preferences.layers, [layer]: !preferences.layers[layer] } };
	return preferences;
}

function JobDetail(props: {
	job: JobsPanelJob;
	detail: JobsPanelDetail | undefined;
	now: number;
	shown: ShownOutput;
	preferences: ShellVizPreferences;
}): JSXNode {
	const { job, detail, shown } = props;
	const running = job.status === "running";
	const command = detail?.command ?? (job.type === "task" ? undefined : job.label);
	const facts = jobFacts(job, detail);
	const presentation = stepPresentation(detail?.trace, props.preferences);
	return (
		<col key={stableKey(job.id)} role="omp.jobs.detail">
			{facts.length > 0 && <kv role="omp.jobs.facts" layout="inline" items={facts} />}
			{job.type === "task" && (
				<col key="about" role="omp.jobs.about" gap="xs">
					<text role="omp.jobs.title" text={displayTitle(job)} title={displayTitle(job)} wrap="word" />
					{job.caption && (
						<text
							role="omp.jobs.caption"
							spans={[{ t: job.caption, s: "muted" }]}
							title={job.caption}
							wrap="word"
						/>
					)}
				</col>
			)}
			<col key="run" role="omp.jobs.run">
				{presentation ? (
					<shell
						key="command"
						role="omp.jobs.command"
						presentation={presentation}
						lang="bash"
						steps
						focus={shown.focus}
					/>
				) : (
					command !== undefined && <code key="command" role="omp.jobs.command" text={command} lang="bash" wrap />
				)}
				<JobOutput shown={shown} running={running} now={props.now} />
			</col>
			{detail?.widget && (
				<col key="widget" role="omp.jobs.widget">
					<JobWidget view={detail.widget} />
				</col>
			)}
		</col>
	);
}

function JobOutput(props: { shown: ShownOutput; running: boolean; now: number }): JSXNode {
	const { shown, running } = props;
	const { source } = shown;
	const flowing = source.modified !== undefined && props.now - source.modified < FLOW_WINDOW_MS;
	const menu: TspMenuProps | undefined =
		shown.sources.length > 1
			? {
					text: source.label,
					trigger: "quiet",
					align: "start",
					items: shown.sources.map(entry => ({
						id: `${SOURCE_ACT}${entry.id}`,
						label: entry.label,
						...(entry.detail ? { detail: entry.detail } : {}),
						radio: "source",
						checked: entry.id === source.id,
					})),
				}
			: undefined;
	const note =
		shown.text === undefined
			? "Binary data"
			: shown.text === ""
				? source.open
					? "No output yet"
					: "No output"
				: undefined;
	return (
		<col key="out" role="omp.jobs.out" gap="sm">
			<row key="source" role="omp.jobs.source" gap="sm" align="center">
				{menu ? (
					<menu key="sources" title="Output source" {...menu} />
				) : (
					<text role="omp.jobs.label" text={source.label} />
				)}
				{source.detail && (
					<text
						key="stream"
						role="omp.jobs.stream"
						spans={[{ t: source.detail, s: "mono" }]}
						wrap="none"
						truncate="end"
					/>
				)}
				<spacer grow={1} />
				{shown.pinned ? (
					<QuietButton label="Follow live" act="follow" title="Show what the command writes now">
						<row
							key="follow"
							role="omp.btn"
							gap="xs"
							align="center"
							title="Show what the command writes now"
							actions={{ click: "follow" }}
						>
							<text text="Follow live" />
						</row>
					</QuietButton>
				) : (
					running && (
						<text
							key="follow"
							role="omp.jobs.follow"
							text="Following"
							title="Shows what the command writes now; click a step of the command to show its output"
							wrap="none"
							tone={flowing ? "pending" : undefined}
						/>
					)
				)}
			</row>
			{note !== undefined ? (
				<text key="empty" role="omp.jobs.nooutput" text={note} />
			) : (
				<ansi
					key={`text-${stableKey(source.id)}`}
					role="omp.jobs.output"
					text={shown.text ?? ""}
					follow={source.open}
					max={{ h: "16lines" }}
				/>
			)}
		</col>
	);
}

/** The selected job's terminal facts. */
function termDetail(
	job: JobsPanelJob,
	detail: JobsPanelDetail | undefined,
	shown: ShownOutput | undefined,
): JobsTermDetail {
	const facts: string[] = [];
	if (detail?.cwd) facts.push(`cwd ${detail.cwd}`);
	if (detail && detail.pids.length > 0) facts.push(`pid ${detail.pids.join(", ")}`);
	if (detail?.exitCode !== undefined) facts.push(`exit ${detail.exitCode}`);
	if (detail?.artifactId) facts.push(`local://${detail.artifactId}.log`);
	const command = detail?.command ?? (job.type === "task" ? undefined : job.label);
	return {
		caption: job.type === "task" ? job.caption : undefined,
		command,
		facts: facts.join(" · "),
		widget: detail?.widget,
		output: shown?.text,
	};
}
