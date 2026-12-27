/**
 * Fleet fixtures for Tern's goldens: the shared scenario (a stencil session's
 * agents and jobs) driven through omp's real emitters — the tray feed and its
 * Tape recorder, the dock's `Tray` and `Tape` — and its native backend, into
 * a fake Tern whose received messages are written as `fleet-*.jsonl` session
 * logs (`{ t, dir, verb, body }` per line, as `crates/tern/goldens/fixtures`).
 *
 *   bun scripts/fleet-fixture.ts [out-dir]   (default /tmp/fleet/fixtures)
 *
 * The scenario runs twelve minutes in ten-second steps, so every card and lane
 * is what the feed recorded from the agents' progress frames and jobs.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createSurface, type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import { NativeBackend } from "@oh-my-pi/pi-tui/native/backend";
import { TspConnection } from "@oh-my-pi/pi-tui/native/connection";
import type { TspFrame, TspTapeCommand, TspTrayStatus } from "@oh-my-pi/pi-wire";
import { FakeTern, ManualClock } from "../../tui/test/native/fake-tern";
import type { AsyncJob } from "../src/async/job-manager";
import { fleetMentions } from "../src/modes/fleet-threads";
import { TrayFeed, type TrayHost, type TrayInput, trayAgentDetail } from "../src/modes/tray";
import type { AgentRecordLike } from "../src/registry/agent-hub-types";
import type { ObservableSession } from "../src/task/session-observer-registry";
import type { AgentProgress } from "../src/task/task-details";
import { Composer } from "../src/ui/composer/composer";
import {
	isActive,
	JobLines,
	JobLinesModel,
	jobLines,
	StatusHud,
	StatusHudModel,
	Tape,
	Tray,
	TrayModel,
} from "../src/ui/dock";
import { FleetReceipt, FleetSent } from "../src/ui/fleet/thread";
import type { AgentThread, FleetView } from "../src/ui/fleet/types";
import { sheetView } from "../src/ui/overlays/sheet";
import { taskPresenter } from "../src/ui/tools/task";
import { AsyncResult } from "../src/ui/transcript/messages/async-cards";
import { toolNodeProps } from "../src/ui/transcript/tool-block";

/** The scenario's clock: minute 0, and now (minute 12). */
const T0 = 1_790_700_000_000;
const MIN = 60_000;
const NOW = T0 + 12 * MIN;
const STEP = 10_000;

/** One call an agent makes, from minute `from` to minute `to` (open past now). */
interface Call {
	readonly tool: string;
	readonly args: string;
	readonly argsKey?: string;
	readonly intent?: string;
	readonly from: number;
	readonly to: number;
	readonly isError?: boolean;
	readonly added?: number;
	readonly removed?: number;
	/** The programs a bash call runs. */
	readonly commands?: readonly Command[];
}

/** One program a bash call runs, from minute `from` to minute `to` (running past now). */
interface Command {
	readonly name: string;
	readonly label: string;
	readonly from: number;
	readonly to: number;
	readonly runs?: number;
	readonly isError?: boolean;
}

/** One agent of the scenario. */
interface Agent {
	readonly id: string;
	readonly task: string;
	readonly start: number;
	/** Minute it settled, with how; running past now otherwise. */
	readonly end?: { readonly at: number; readonly status: "completed" | "failed"; readonly error?: string };
	readonly calls: readonly Call[];
	readonly context: number;
	readonly cost: number;
	/** Its own completion estimate, in percent. */
	readonly done?: number;
	readonly output?: string;
}

const AGENTS: readonly Agent[] = [
	{
		id: "UxSettings",
		task: "Add the Files & Editor settings page and unify external_editor across viewers",
		start: 0.4,
		end: { at: 11.8, status: "completed" },
		context: 0.42,
		cost: 0.58,
		output: "Added Files & Editor settings page; 14/14 prefs tests pass.",
		calls: [
			{ tool: "read", args: "crates/tern/src/settings.rs", argsKey: "path", from: 0.5, to: 0.7 },
			{
				tool: "edit",
				args: "crates/tern/src/settings.rs",
				argsKey: "path",
				from: 1,
				to: 2.5,
				added: 24,
				removed: 4,
			},
			{
				tool: "edit",
				args: "crates/tern/src/view/prefs/files.rs",
				argsKey: "path",
				from: 3,
				to: 7,
				added: 92,
				removed: 0,
			},
			{
				tool: "edit",
				args: "crates/tern/styles/prefs.css",
				argsKey: "path",
				from: 7.5,
				to: 9,
				added: 26,
				removed: 23,
			},
			{
				tool: "bash",
				args: "cargo build -p stencil-tern 2>&1 | tail -3 && cargo test -p stencil-tern prefs",
				argsKey: "command",
				from: 9.5,
				to: 11.5,
				commands: [
					{ name: "cargo", label: "cargo build -p stencil-tern 2>&1", from: 9.52, to: 10.6 },
					{ name: "tail", label: "tail -3", from: 9.52, to: 10.6 },
					{ name: "cargo", label: "cargo test -p stencil-tern prefs", from: 10.6, to: 11.48 },
				],
			},
		],
	},
	{
		id: "UxCharts",
		task: "Fix the CPU chart's scale in the stats view",
		start: 1.5,
		end: { at: 5.5, status: "failed", error: "error[E0425] cpu.rs:652" },
		context: 0.31,
		cost: 0.22,
		calls: [
			{
				tool: "edit",
				args: "crates/tern/src/view/charts/cpu.rs",
				argsKey: "path",
				from: 2,
				to: 4,
				added: 38,
				removed: 19,
			},
			{
				tool: "bash",
				args: "rg -n 'fn scale' crates/tern/src/view/charts; cargo check -p stencil-tern",
				argsKey: "command",
				from: 4.2,
				to: 5.4,
				isError: true,
				commands: [
					{ name: "rg", label: "rg -n 'fn scale' crates/tern/src/view/charts", from: 4.21, to: 4.22 },
					{ name: "cargo", label: "cargo check -p stencil-tern", from: 4.22, to: 5.39, isError: true },
				],
			},
		],
	},
	{
		id: "UxPhone",
		task: "Align the phone bottom sheet's concentric inset and run its tests",
		start: 2.5,
		context: 0.19,
		cost: 0.34,
		done: 61,
		calls: [
			{ tool: "read", args: "crates/tern/src/view/phone.rs", argsKey: "path", from: 3, to: 3.4 },
			{
				tool: "edit",
				args: "crates/tern/src/view/phone.rs",
				argsKey: "path",
				from: 4,
				to: 7,
				added: 31,
				removed: 12,
			},
			{
				tool: "bash",
				args: "cargo build -p stencil-tern && cargo test -p stencil-tern phone",
				argsKey: "command",
				from: 8,
				to: 99,
				commands: [
					{ name: "cargo", label: "cargo build -p stencil-tern", from: 8.02, to: 9.6 },
					{ name: "cargo", label: "cargo test -p stencil-tern phone", from: 9.6, to: 99 },
				],
			},
		],
	},
	{
		id: "UxMenus",
		task: "Give git menus visible row actions and render their goldens",
		start: 6.9,
		context: 0.61,
		cost: 0.29,
		calls: [
			{
				tool: "edit",
				args: "crates/tern/src/view/git/menus.rs",
				argsKey: "path",
				from: 7.2,
				to: 9.5,
				added: 54,
				removed: 9,
			},
			{
				tool: "bash",
				args: "cargo run -p stencil-tern --bin goldens -- menus",
				argsKey: "command",
				from: 9.8,
				to: 99,
			},
		],
	},
	{
		id: "UxDialogs",
		task: "Apply the modal audit's alert geometry and form margins",
		start: 8.8,
		context: 0.24,
		cost: 0.41,
		calls: [
			{ tool: "read", args: "crates/kit/src/components/dialog.rs", argsKey: "path", from: 9, to: 9.3 },
			{
				tool: "bash",
				args: `for f in crates/tern/styles/*.css; do rg -c 'border-radius' "$f"; done; python3 - <<'PY'`,
				argsKey: "command",
				from: 9.32,
				to: 9.47,
				commands: [
					{ name: "rg", label: `rg -c 'border-radius' "$f"`, from: 9.33, to: 9.37, runs: 14 },
					{ name: "python3", label: "python3 - <<'PY'", from: 9.37, to: 9.46 },
				],
			},
			{
				tool: "edit",
				args: "crates/tern/styles/dialog.css",
				argsKey: "path",
				from: 9.5,
				to: 11,
				added: 44,
				removed: 12,
			},
			{ tool: "edit", args: "crates/tern/styles/prefs.css", argsKey: "path", from: 11.2, to: 99 },
		],
	},
];

/** One background job of the scenario. */
interface Job {
	readonly id: string;
	readonly label: string;
	readonly command: string;
	readonly start: number;
	readonly end?: { readonly at: number; readonly error: string };
	readonly output: string;
}

const JOBS: readonly Job[] = [
	{
		id: "bg_4",
		label: "CI · pr 2817",
		command: "gh pr checks 2817 --watch",
		start: 3,
		end: { at: 9, error: "[windows-x64] FAIL view::dialog::tests::sheet_width_snap" },
		output: "lint ✓\nunit ✓\nwindows-x64 ✕ sheet_width_snap",
	},
	{
		id: "bg_2",
		label: "verb-bench",
		command: "cargo bench -p stencil-verb --bench verb",
		start: 7.7,
		output: "pass 2: 1,092 req/s · p99 191 ms\npass 3: 1,104 req/s · p99 187 ms",
	},
	{
		id: "bg_7",
		label: "cargo build --release",
		command: "cargo build --release",
		start: 10.1,
		output: "Compiling stencil-kit\nCompiling stencil-tern (418/562)",
	},
];

const at = (minute: number): number => Math.round(T0 + minute * MIN);

/** The programs `call` has started by `now`, as its progress frames carry them. */
function commandsAt(call: Call, now: number): TspTapeCommand[] | undefined {
	return call.commands
		?.filter(command => at(command.from) <= now)
		.map(command => {
			const done = command.to < 99 && at(command.to) <= now;
			return {
				t0: at(command.from),
				...(done ? { t1: at(command.to) } : {}),
				state: !done ? "run" : command.isError ? "err" : "ok",
				name: command.name,
				label: command.label,
				...(command.runs ? { runs: command.runs } : {}),
			};
		});
}

/** Agent `agent`'s observer session at time `now`, its calls so far and the one it is in. */
function sessionAt(agent: Agent, now: number): ObservableSession {
	const ended = agent.end && at(agent.end.at) <= now ? agent.end : undefined;
	const done = agent.calls.filter(call => at(call.to) <= now && call.to < 99);
	const current = ended
		? undefined
		: agent.calls.find(call => at(call.from) <= now && (call.to >= 99 || at(call.to) > now));
	const start = at(agent.start);
	const progress: AgentProgress = {
		index: 0,
		id: agent.id,
		agent: "task",
		agentSource: "bundled",
		status: ended ? ended.status : "running",
		task: agent.task,
		description: agent.task,
		...(current
			? {
					currentTool: current.tool,
					currentToolArgs: current.args,
					currentToolArgsKey: current.argsKey,
					currentToolStartMs: at(current.from),
					currentToolCommands: commandsAt(current, now),
				}
			: {}),
		recentTools: done
			.toReversed()
			.slice(0, 5)
			.map(call => ({
				tool: call.tool,
				args: call.args,
				argsKey: call.argsKey,
				isError: call.isError,
				added: call.added,
				removed: call.removed,
				commands: commandsAt(call, now),
				endMs: at(call.to),
			})),
		recentOutput: ended && agent.output ? [agent.output] : [],
		toolCount: done.length + (current ? 1 : 0),
		requests: done.length + 1,
		tokens: 40_000,
		contextTokens: Math.round(agent.context * 200_000),
		contextWindow: 200_000,
		cost: agent.cost,
		durationMs: (ended ? at(ended.at) : now) - start,
		resolvedModel: "anthropic/claude-sonnet-5-5",
		...(agent.done !== undefined ? { completionPercent: agent.done } : {}),
		...(ended?.status === "failed" ? { retryFailure: { attempt: 1, errorMessage: ended.error! } } : {}),
	};
	return {
		id: agent.id,
		kind: "subagent",
		label: agent.id,
		agent: "task",
		description: agent.task,
		status: ended ? (ended.status === "completed" ? "completed" : "failed") : "active",
		detached: true,
		lastUpdate: ended ? at(ended.at) : now,
		progress,
		progressAt: now,
	};
}

function refOf(agent: Agent, now: number): AgentRecordLike {
	const ended = agent.end && at(agent.end.at) <= now;
	return {
		id: agent.id,
		displayName: "task",
		kind: "sub",
		parentId: "Main",
		status: ended ? "idle" : "running",
		session: null,
		sessionFile: `/tmp/fleet/${agent.id}.jsonl`,
		createdAt: at(agent.start),
		lastActivity: now,
	};
}

function jobAt(job: Job, now: number): AsyncJob {
	const ended = job.end && at(job.end.at) <= now ? job.end : undefined;
	return {
		id: job.id,
		generation: 1,
		type: "bash",
		status: ended ? "failed" : "running",
		startTime: at(job.start),
		...(ended ? { endTime: at(ended.at), errorText: ended.error } : {}),
		label: job.label,
		abortController: new AbortController(),
		promise: Promise.resolve(),
		progressText: job.output,
		ownerId: "Main",
		process: { command: job.command, cwd: "/work/stencil", pids: () => [] },
	};
}

/** The task job running agent `agent`, settled with it; its result not yet delivered. */
function agentJobAt(agent: Agent, now: number): AsyncJob {
	const ended = agent.end && at(agent.end.at) <= now ? agent.end : undefined;
	return {
		id: agent.id,
		generation: 1,
		type: "task",
		status: ended ? ended.status : "running",
		startTime: at(agent.start),
		...(ended ? { endTime: at(ended.at) } : {}),
		...(ended?.status === "failed" ? { errorText: ended.error } : {}),
		label: agent.id,
		agentId: agent.id,
		abortController: new AbortController(),
		promise: Promise.resolve(),
	};
}

/** The tray's input at time `now`. */
function inputAt(now: number): TrayInput {
	const live = AGENTS.filter(agent => at(agent.start) <= now);
	const jobs = JOBS.filter(job => at(job.start) <= now).map(job => jobAt(job, now));
	return {
		sessions: live.map(agent => sessionAt(agent, now)),
		refs: live.map(agent => refOf(agent, now)),
		unread: () => 0,
		agentJob: id => {
			const agent = live.find(candidate => candidate.id === id);
			return agent && agentJobAt(agent, now);
		},
		jobs,
		consumed: () => false,
		showAgents: true,
		canOpen: () => true,
		canSwitchModel: () => true,
		reviving: () => false,
		now,
	};
}

/** A fixture session: the tray (and its Tape when open) over the dock, played to now. */
interface Fixture {
	readonly model: TrayModel;
	readonly feed: TrayFeed;
	/** Extra main-region content, from the played tray. */
	readonly main: (model: TrayModel) => JSXNode;
	/** Dock content before the tray (a composer). */
	readonly dock?: () => JSXNode;
}

function scenario(main: (model: TrayModel) => JSXNode = () => undefined, dock?: () => JSXNode): Fixture {
	const model = new TrayModel();
	let now = T0;
	const host: TrayHost = {
		input: () => inputAt(now),
		main: () => "waiting",
		focusAgent: () => {},
		showAgentHub: () => {},
		showJobsSheet: () => {},
		steer: () => {},
		switchModel: () => {},
		stopTurn: () => {},
		killAgent: () => {},
		retryAgent: () => {},
		retryJob: () => {},
		cancelJob: () => {},
		openThread: () => {},
		canOpenThread: () => false,
		sheetJobs: () => new Set(),
		showTape: () => {},
	};
	const feed = new TrayFeed(host, model);
	for (now = T0; now <= NOW; now += STEP) feed.refresh();
	now = NOW;
	feed.refresh();
	return { model, feed, main, ...(dock ? { dock } : {}) };
}

/**
 * The fleet as transcript views read it, from the played tray: item states, mention chips, and the
 * threads of the agents in `open` (their closer-look tail and their output).
 */
function fleetView(model: TrayModel, open: ReadonlySet<string>): FleetView {
	const known = new Map<string, { kind: "agent" | "job"; status: TspTrayStatus }>();
	for (const item of model.items.peek()) {
		if (item.item === "agent") known.set(item.ref, { kind: "agent", status: item.status });
	}
	for (const job of model.jobs.peek()) known.set(job.ref, { kind: "job", status: job.status });
	return {
		status: id => known.get(id)?.status,
		mentions: (text, taken) => fleetMentions(text, known, taken),
		openMention: () => {},
		job: () => undefined,
		receipted: () => false,
		thread: (id): AgentThread | undefined => {
			if (!open.has(id)) return undefined;
			const item = model.items.peek().find(candidate => candidate.ref === id);
			const agent = AGENTS.find(candidate => candidate.id === id);
			if (item?.item !== "agent" || !agent) return undefined;
			return {
				reveal: 1,
				tail: trayAgentDetail(sessionAt(agent, NOW), NOW).tail,
				out: agent.output ? [agent.output] : [],
				stoppable: isActive(item.status),
			};
		},
	};
}

/** The task call that spawned the scenario's agents, drawn by the task presenter with `open` unfolded. */
function taskCard(model: TrayModel, open: ReadonlySet<string>): JSXNode {
	const args = {
		agent: "task",
		tasks: AGENTS.map(agent => ({ id: agent.id, description: agent.task, assignment: agent.task })),
	};
	const present = taskPresenter.result;
	if (!present) throw new Error("the task presenter draws no result");
	const view = present(
		{
			content: [{ type: "text", text: "" }],
			details: {
				projectAgentsDir: null,
				results: [],
				totalDurationMs: NOW - T0,
				progress: AGENTS.map(agent => sessionAt(agent, NOW).progress!),
				async: { state: "running", jobId: "task-ux", type: "task" },
			},
		},
		{
			expanded: false,
			isPartial: true,
			argsComplete: true,
			executionStarted: true,
			elapsedMs: NOW - T0,
			renderContext: { fleet: fleetView(model, open), nowMs: NOW },
		},
		args as never,
	);
	const props = toolNodeProps({
		id: "call-task",
		name: "task",
		label: "Task",
		view,
		status: "running",
		expanded: true,
		hasBody: true,
		elapsedMs: NOW - T0,
		running: true,
		args,
	});
	return jsx("tool", { ...props, children: view?.body });
}

/** What the main agent says of the fleet, its references drawn as live chips. */
const MENTION =
	"agent://UxPhone is running its phone tests at 61% and agent://UxCharts hit a compile error in cpu.rs. agent://UxDialogs is editing dialog.css, agent://UxMenus is rendering goldens at 61%, and agent://UxSettings just finished. proc://bg_4 failed on Windows while proc://bg_2 and proc://bg_7 keep running.";

function assistant(model: TrayModel, text: string): JSXNode {
	const shown = fleetView(model, new Set()).mentions(text);
	return jsx("col", {
		key: "assistant",
		role: "omp.assistant",
		children: jsx("md", shown ? { ...shown } : { text }),
	});
}

/**
 * The activity line while main waits on its jobs, and under it the job lines: the scenario's
 * running jobs and one more, so two lines show and the third is counted. `idle` ends the turn: the
 * working row leaves and the lines stand alone.
 */
function waitingDock(): { readonly dock: () => JSXNode; readonly idle: () => void } {
	const status = new StatusHudModel();
	status.row.set({
		kind: "working",
		spec: { label: "Wait for the build and the lint", startedAt: NOW - 38_000, interruptKey: "escape" },
	});
	const running = JOBS.filter(job => !job.end).map(job => jobAt(job, NOW));
	const lint: AsyncJob = {
		...jobAt({ id: "bg_9", label: "Lint the stylesheets", command: "just lint", start: 9.6, output: "" }, NOW),
		queued: true,
	};
	const jobs = new JobLinesModel(() => (status.current()?.kind === "working" ? "working" : "none"));
	jobs.lines.set(jobLines([...running, lint], () => undefined));
	return {
		dock: () => [
			jsx(StatusHud, { key: "status", model: status, now: () => NOW }),
			jsx(JobLines, { key: "jobs", model: jobs, now: () => NOW }),
		],
		idle: () => status.row.set(undefined),
	};
}

/** One logged message, as Tern's fixtures record them. */
interface Line {
	readonly t: number;
	readonly dir: "out" | "in";
	readonly verb: string;
	readonly params?: Record<string, string>;
	readonly body: unknown;
}

/**
 * Render `fixture` through the native backend into a fake Tern; `steps` run after the first frame
 * (acts on the feed), each followed by its frame. Returns the session log.
 */
async function record(fixture: Fixture, steps: readonly (() => void)[] = []): Promise<Line[]> {
	const tern = new FakeTern({ cols: 120 });
	const clock = new ManualClock();
	const pending = TspConnection.connect(tern, { clock });
	tern.pump();
	const connection = await pending;
	if (!connection) throw new Error("fake Tern did not answer hello");
	const { model, feed } = fixture;
	const surface = createSurface(() => ({
		main: fixture.main(model),
		dock: [fixture.dock?.(), jsx(Tray, { key: "tray", model, now: () => NOW })],
		layer: () =>
			model.tape()
				? sheetView(
						true,
						{ role: "omp.overlay.tape", size: "full", modal: true },
						jsx(Tape, { view: model.tape, onAction: (act: string, value: string) => feed.act(act, value) }),
					)
				: undefined,
	}));
	const backend = new NativeBackend({ surface, id: "s:1", role: "omp.session", title: "omp" });
	const settle = (): void => {
		for (let i = 0; i < 20; i++) {
			clock.advance(0);
			tern.pump();
		}
	};
	backend.start(connection);
	settle();
	for (const step of steps) {
		step();
		settle();
	}
	const lines: Line[] = [];
	for (const message of tern.received) {
		if (message.verb === "q") continue;
		const body: unknown = JSON.parse(message.body);
		lines.push({ t: NOW, dir: "out", verb: message.verb, body });
		if (message.verb === "f") {
			const frame = body as TspFrame;
			lines.push({ t: NOW, dir: "in", verb: "e", params: {}, body: { ev: "ack", sf: frame.sf, s: frame.s } });
		}
	}
	backend.dispose();
	connection.close();
	surface.dispose();
	feed.dispose();
	if (tern.errors.length > 0) throw new Error(`fake Tern rejected frames: ${tern.errors.join("; ")}`);
	return lines;
}

/** `lines` and one more frame: the keyboard in the tray (⌘.), its first card ringed. */
function focusTray(lines: readonly Line[]): Line[] {
	const last = lines.findLast(line => line.verb === "f")?.body as TspFrame | undefined;
	if (!last) throw new Error("no frame to focus the tray after");
	const s = last.s + 1;
	return [
		...lines,
		{ t: NOW, dir: "out", verb: "f", body: { sf: last.sf, s, ops: [["set", "dock/0", { focus: 1 }]] } },
		{ t: NOW, dir: "in", verb: "e", params: {}, body: { ev: "ack", sf: last.sf, s } },
	];
}

/** The theme message omp's sessions open with (Tern colors the document by it), from `omp-tray.jsonl` in `dir`. */
function themeLine(dir: string): Line | undefined {
	const source = path.join(dir, "omp-tray.jsonl");
	if (!fs.existsSync(source)) return undefined;
	for (const raw of fs.readFileSync(source, "utf8").split("\n")) {
		if (!raw.trim()) continue;
		const line = JSON.parse(raw) as Line;
		if (line.verb === "t") return { ...line, t: NOW };
	}
	return undefined;
}

function write(dir: string, name: string, lines: readonly Line[]): string {
	const theme = themeLine(dir);
	const out = theme
		? [lines[0]!, { ...theme, body: { ...(theme.body as object), sf: "s:1" } }, ...lines.slice(1)]
		: lines;
	const file = path.join(dir, `${name}.jsonl`);
	fs.writeFileSync(file, `${out.map(line => JSON.stringify(line)).join("\n")}\n`);
	return file;
}

async function main(): Promise<void> {
	const dir = process.argv[2] ?? "/tmp/fleet/fixtures";
	fs.mkdirSync(dir, { recursive: true });
	const written: string[] = [];
	written.push(write(dir, "fleet-glance", focusTray(await record(scenario()))));
	const tape = scenario();
	written.push(write(dir, "fleet-tape", await record(tape, [() => tape.feed.act("fleet.tape", "on")])));
	written.push(
		write(
			dir,
			"fleet-thread-omp",
			await record(scenario(model => taskCard(model, new Set(["UxPhone", "UxDialogs"])))),
		),
	);
	written.push(write(dir, "fleet-mention", await record(scenario(model => assistant(model, MENTION)))));
	written.push(
		write(
			dir,
			"fleet-receipt",
			await record(
				scenario(() => [
					jsx(FleetReceipt, {
						details: {
							ref: "UxCharts",
							kind: "agent",
							name: "UxCharts",
							status: "failed",
							added: 38,
							removed: 19,
							durationMs: 4 * MIN,
							cost: 0.22,
							summary: "error[E0425] cpu.rs:652",
						},
					}),
					jsx(FleetReceipt, {
						details: {
							ref: "UxSettings",
							kind: "agent",
							name: "UxSettings",
							status: "done",
							added: 184,
							removed: 41,
							durationMs: 11 * MIN + 24_000,
							cost: 0.58,
							summary: "Added Files & Editor settings page; 14/14 prefs tests pass.",
						},
					}),
					// Two commands finishing together: one delivery, its receipts one list.
					jsx(AsyncResult, {
						message: {
							customType: "async-result",
							content: "",
							details: {
								jobs: [
									{
										jobId: "bg_2",
										type: "bash",
										status: "completed",
										label: "cargo nextest run -p stencil-surface stylesheets_parse",
										intent: "Does the stylesheet parse test pass with the new rules?",
										durationMs: 2 * MIN + 55_000,
									},
									{
										jobId: "bg_4",
										type: "bash",
										status: "failed",
										label: "just check-windows",
										intent: "Windows clippy",
										exitCode: 101,
										durationMs: 6 * MIN + 12_000,
										meta: { artifactError: "write" },
									},
								],
							},
						},
						expanded: false,
						visible: true,
					}),
				]),
			),
		),
	);
	const composer = new Composer();
	composer.setAddressee(id =>
		id === "UxDialogs" ? { status: "running", doing: "running · Edit prefs.css" } : undefined,
	);
	// As the live composer: the leading mention is a chip.
	composer.setRichText([
		{ type: "mention", url: "agent://UxDialogs", category: "chat", label: "UxDialogs", agent: "UxDialogs" },
		" tighten the footer gap to 8px",
	]);
	written.push(
		write(
			dir,
			"fleet-composer",
			await record(
				scenario(
					() =>
						jsx(FleetSent, {
							details: { ref: "UxDialogs", text: "use the 260px alert width from the audit" },
						}),
					() => composer.node,
				),
			),
		),
	);
	const waiting = waitingDock();
	written.push(write(dir, "fleet-jobs", await record(scenario(undefined, waiting.dock), [waiting.idle])));
	for (const file of written) console.log(file);
}

await main();
