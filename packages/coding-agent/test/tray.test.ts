import { afterEach, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AsyncJob } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import {
	buildTape,
	buildTrayItems,
	runsInlineAgent,
	TrayFeed,
	type TrayHost,
	type TrayInput,
	type TrayMain,
	type TrayMainEvent,
	TrayMainActivity,
	TrayMemory,
	trayAgentDetail,
} from "@oh-my-pi/pi-coding-agent/modes/tray";
import type { AgentRecordLike } from "@oh-my-pi/pi-coding-agent/registry/agent-hub-types";
import {
	type ObservableSession,
	SessionObserverRegistry,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { JobWidgetView } from "@oh-my-pi/pi-coding-agent/tools/details/job-widget";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import type { TspTapeCommand } from "@oh-my-pi/pi-wire";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { type TapeView, Tray, type TrayAgentItem, type TrayItem, TrayModel, trayDoingText } from "../src/ui/dock";
import { COLLECT_DEADLINE_MS, collected } from "./helpers/gc";

function progress(id: string, overrides: Partial<AgentProgress> = {}): AgentProgress {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		status: "running",
		task: id,
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 1_000,
		...overrides,
	};
}

function observed(
	id: string,
	status: ObservableSession["status"],
	overrides: Partial<AgentProgress> = {},
): ObservableSession {
	return {
		id,
		kind: "subagent",
		label: id,
		description: `${id} work`,
		status,
		lastUpdate: 50_000,
		progress: progress(id, overrides),
		progressAt: 40_000,
	};
}

/** A registry ref spawned at `createdAt` (its place in the tray), last active then too. */
function ref(id: string, status: AgentRecordLike["status"], createdAt = 0): AgentRecordLike {
	return {
		id,
		displayName: id,
		kind: "sub",
		parentId: "Main",
		status,
		session: null,
		sessionFile: null,
		createdAt,
		lastActivity: createdAt,
	};
}

function job(id: string, overrides: Partial<AsyncJob> = {}): AsyncJob {
	return {
		id,
		type: "bash",
		status: "running",
		startTime: 1_000,
		label: id,
		abortController: new AbortController(),
		promise: Promise.resolve(),
		...overrides,
	};
}

/** The job that ran agent `id`, settled as `status`. */
function taskJob(id: string, status: AsyncJob["status"], overrides: Partial<AsyncJob> = {}): AsyncJob {
	return job(id, { type: "task", agentId: id, status, ...overrides });
}

const WIDGET: JobWidgetView = {
	title: "loadtest",
	headline: { text: "186 tok/s" },
	blocks: [{ kind: "stat", items: [{ label: "p99", text: "212 ms" }] }],
	state: "live",
	updatedAt: 1,
};

interface Fixture {
	sessions: ObservableSession[];
	refs: AgentRecordLike[];
	jobs: AsyncJob[];
	/** Jobs that run agents, by agent id. */
	agentJobs: Map<string, AsyncJob>;
	consumed: Set<string>;
	showAgents: boolean;
	/** Agents focusing cannot open (no session, no transcript). */
	unopenable: Set<string>;
	/** Running jobs that draw a widget. */
	widgets: Set<string>;
	/** Agents being opened for viewing. */
	reviving: Set<string>;
	main: TrayMain;
}

function fixture(): Fixture {
	return {
		sessions: [],
		refs: [],
		jobs: [],
		agentJobs: new Map(),
		consumed: new Set(),
		showAgents: true,
		unopenable: new Set(),
		widgets: new Set(),
		reviving: new Set(),
		main: "working",
	};
}

function input(f: Fixture, now = 60_000): TrayInput {
	return {
		sessions: f.sessions,
		refs: f.refs,
		unread: () => 0,
		agentJob: id => f.agentJobs.get(id),
		jobs: f.jobs,
		consumed: id => f.consumed.has(id),
		widget: candidate => (f.widgets.has(candidate.id) ? WIDGET : undefined),
		showAgents: f.showAgents,
		canOpen: candidate => !f.unopenable.has(candidate.id),
		reviving: id => f.reviving.has(id),
		now,
	};
}

const build = (f: Fixture, memory = new TrayMemory()) => buildTrayItems(input(f), memory);

function cards(f: Fixture, memory = new TrayMemory()): string[] {
	return build(f, memory).items.map(item => `${item.item}:${item.ref}:${item.status}`);
}

/** Agent `id`'s job settled as `status`, its result not yet consumed. */
function settle(f: Fixture, id: string, status: AsyncJob["status"]): void {
	f.agentJobs.set(id, taskJob(id, status));
}

/** A described native node. */
interface NativeNode {
	readonly k: string;
	readonly key?: string;
	readonly p?: Readonly<Record<string, unknown>>;
	readonly c?: readonly NativeNode[];
}

function children(node: NativeNode | undefined): NativeNode[] {
	return [...(node?.c ?? [])];
}

function prop(node: NativeNode | undefined, key: string): unknown {
	return node?.p?.[key];
}

const role = (node: NativeNode | undefined): unknown => prop(node, "role");

const env = staticEnvironment(loadThemeSync("dark"));

/** The tray node the dock describes for `model` now. */
function describeTray(model: TrayModel): NativeNode {
	return createRoot(dispose => {
		try {
			const [root] = resolveChildren(Tray({ model, now: () => 60_000 }))();
			if (!root) throw new Error("built nothing");
			return describeTree(root, env) as NativeNode;
		} finally {
			dispose();
		}
	});
}

describe("tray items", () => {
	it("gives cards to live agents and to settled ones until their job's result is consumed, and folds the rest into the done card", () => {
		const f = fixture();
		f.sessions.push(
			observed("Queued", "active", { status: "pending" }),
			observed("Running", "active"),
			observed("Unread", "completed"),
			observed("Delivered", "completed"),
			observed("Inline", "failed"),
		);
		f.refs.push(
			ref("Queued", "running"),
			ref("Running", "running"),
			ref("Unread", "idle", 3),
			ref("Delivered", "idle", 2),
			ref("Inline", "idle", 1),
			// A message woke it: running in the registry, unknown to the observer.
			ref("Woken", "running"),
		);
		settle(f, "Unread", "completed");
		settle(f, "Delivered", "completed");
		f.consumed.add("Delivered");

		const items = build(f).items;
		expect(items.map(item => `${item.item}:${item.ref}:${item.status}`)).toEqual([
			"agent:Queued:queued",
			"agent:Running:running",
			"agent:Woken:running",
			"agent:Unread:done",
			"done:done:done",
		]);
		// Agents stand in spawn order; the done card lists its agents newest first.
		expect(items.at(-1)).toMatchObject({ count: 2, names: "Delivered, Inline" });
	});

	it("keeps every card in its place: agents in spawn order, then jobs by start, the done card last", () => {
		const f = fixture();
		const memory = new TrayMemory();
		f.sessions.push(
			observed("Late", "active", { currentTool: "read", currentToolStartMs: 41_000 }),
			observed("Early", "active", { currentTool: "read", currentToolStartMs: 40_000 }),
		);
		f.refs.push(ref("Late", "running", 200), ref("Early", "running", 100), ref("Old", "idle", 50));
		f.jobs.push(job("bg_1", { startTime: 10 }));
		expect(cards(f, memory)).toEqual([
			"agent:Early:running",
			"agent:Late:running",
			"job:bg_1:running",
			"done:done:done",
		]);

		// The earlier agent acts later, and its registry entry moves on: it stays where it is.
		f.sessions[1] = observed("Early", "active", { currentTool: "grep", currentToolStartMs: 90_000 });
		f.refs[1] = { ...ref("Early", "running", 100), lastActivity: 90_000 };
		expect(cards(f, memory)).toEqual([
			"agent:Early:running",
			"agent:Late:running",
			"job:bg_1:running",
			"done:done:done",
		]);

		// A new agent appends after the agents, before the jobs.
		f.refs.push(ref("New", "running", 300));
		expect(cards(f, memory)).toEqual([
			"agent:Early:running",
			"agent:Late:running",
			"agent:New:running",
			"job:bg_1:running",
			"done:done:done",
		]);
	});

	it("orders cards by urgency (failed, live, done), each group in spawn order, so a change of state moves a card once", () => {
		const f = fixture();
		const memory = new TrayMemory();
		f.sessions.push(observed("A", "active"), observed("B", "failed"), observed("C", "active"));
		f.refs.push(ref("A", "running", 1), ref("B", "idle", 2), ref("C", "running", 3));
		settle(f, "B", "failed");
		f.jobs.push(
			job("bg_1", { startTime: 10, status: "failed", endTime: 20, errorText: "boom" }),
			job("bg_2", { startTime: 30 }),
		);
		expect(cards(f, memory)).toEqual([
			"agent:B:failed",
			"job:bg_1:failed",
			"agent:A:running",
			"agent:C:running",
			"job:bg_2:running",
		]);

		// A finishes, its result not yet delivered: it joins the done ones, after what is under way.
		f.sessions[0] = observed("A", "completed");
		f.refs[0] = ref("A", "idle", 1);
		settle(f, "A", "completed");
		expect(cards(f, memory)).toEqual([
			"agent:B:failed",
			"job:bg_1:failed",
			"agent:C:running",
			"job:bg_2:running",
			"agent:A:done",
		]);
	});

	it("reads an agent being revived to be viewed as still finished, and its dot as it ended", () => {
		const f = fixture();
		const memory = new TrayMemory();
		f.refs.push(ref("Seen", "aborted", 1), ref("Kept", "idle", 2));
		expect(build(f, memory)).toMatchObject({
			quiet: true,
			items: [
				{ ref: "Kept", status: "done" },
				{ ref: "Seen", status: "stopped" },
			],
		});
		// Opened to view: reopened `parked`, then `running` while it revives, its last activity bumped.
		f.reviving.add("Seen");
		f.refs[0] = { ...ref("Seen", "running", 1), lastActivity: 99_000 };
		expect(build(f, memory)).toMatchObject({
			quiet: true,
			items: [
				{ ref: "Kept", status: "done" },
				{ ref: "Seen", status: "stopped" },
			],
		});
		// Revived and idle: unchanged still.
		f.reviving.delete("Seen");
		f.refs[0] = { ...ref("Seen", "idle", 1), lastActivity: 99_000 };
		expect(build(f, memory).items.map(item => `${item.ref}:${item.status}`)).toEqual(["Kept:done", "Seen:stopped"]);
	});

	it("keeps agents and jobs disjoint: a job that runs an agent is that agent's card, never a job card", () => {
		const f = fixture();
		f.sessions.push(observed("Scout", "active"));
		f.refs.push(ref("Scout", "running"));
		f.jobs.push(
			job("Scout", { type: "task", agentId: "Scout", startTime: 500 }),
			job("bg_2", { startTime: 900 }),
			job("bg_1", { startTime: 100 }),
		);
		expect(cards(f)).toEqual(["agent:Scout:running", "job:bg_1:running", "job:bg_2:running"]);
	});

	it("keeps a settled job's card until its result is consumed, and never shows a cancelled one", () => {
		const f = fixture();
		f.jobs.push(
			job("bg_1", { status: "completed", endTime: 2_000, resultText: "ok" }),
			job("bg_2", { status: "failed", endTime: 2_000, errorText: "boom" }),
			job("bg_3", { status: "cancelled", endTime: 2_000 }),
		);
		expect(cards(f)).toEqual(["job:bg_2:failed", "job:bg_1:done"]);
		f.consumed.add("bg_1");
		expect(cards(f)).toEqual(["job:bg_2:failed"]);
	});

	it("keeps every card while nothing is live, calling the tray quiet unless something runs or failed", () => {
		const f = fixture();
		const memory = new TrayMemory();
		const quiet = (): boolean => build(f, memory).quiet;
		f.refs.push(ref("Old", "idle"));
		// Only finished work: quiet, and the finished agent has its own card.
		expect(cards(f, memory)).toEqual(["agent:Old:done"]);
		expect(quiet()).toBe(true);
		// Beside a running job it is not, and the finished agent folds into the done card.
		f.jobs.push(job("bg_1"));
		expect(quiet()).toBe(false);
		expect(cards(f, memory)).toEqual(["job:bg_1:running", "done:done:done"]);

		// A settled agent whose result still waits keeps its card once the job is done and delivered.
		f.sessions.push({ ...observed("Scout", "completed"), lastUpdate: 90_000 });
		f.refs.push(ref("Scout", "idle", 5));
		settle(f, "Scout", "completed");
		f.jobs[0] = job("bg_1", { status: "completed", endTime: 95_000, resultText: "ok" });
		f.consumed.add("bg_1");
		expect(cards(f, memory)).toEqual(["agent:Old:done", "agent:Scout:done"]);
		expect(quiet()).toBe(true);

		// A failure alone is worth the room.
		f.jobs.push(job("bg_2", { status: "failed", endTime: 96_000, errorText: "boom" }));
		expect(quiet()).toBe(false);
		expect(cards(f, memory)).toEqual(["job:bg_2:failed", "agent:Scout:done", "done:done:done"]);
		memory.dismissed.add("job:bg_2");
		expect(quiet()).toBe(true);
	});

	it("gives each finished agent its own settled card in a quiet tray, from the observer or from saved history", () => {
		const f = fixture();
		// Finished in this run, its result delivered: the observer knows its run and its last words.
		f.sessions.push({
			...observed("Fresh", "completed", {
				durationMs: 30_000,
				toolCount: 6,
				contextTokens: 22_000,
				contextWindow: 100_000,
				cost: 0.12,
				recentOutput: ["**Checker:** `✓ wrapper passes` (exit 0)"],
			}),
		});
		f.refs.push({ ...ref("Fresh", "idle", 30), sessionFile: "/tmp/Fresh.jsonl" });
		settle(f, "Fresh", "completed");
		f.consumed.add("Fresh");
		// Failed, its result delivered: red, yet the tray stays quiet.
		f.sessions.push(observed("Broke", "failed"));
		f.refs.push({ ...ref("Broke", "idle", 20), sessionFile: "/tmp/Broke.jsonl" });
		f.agentJobs.set("Broke", taskJob("Broke", "failed", { errorText: "boom\nstack" }));
		f.consumed.add("Broke");
		// Restored from disk: no observer session, only the registry's saved history.
		f.refs.push({
			...ref("Restored", "parked", 10),
			sessionFile: "/tmp/Restored.jsonl",
			activity: "```\n- **`NOTES.md`:** it now records the run\n```",
			history: { agent: "m2", metrics: { tokens: 0, requests: 0, tools: 4, cost: 0, durationMs: 95_000 } },
		});

		expect(build(f).quiet).toBe(true);
		expect(cards(f)).toEqual(["agent:Broke:failed", "agent:Restored:done", "agent:Fresh:done"]);
		const [broke, restored, fresh] = build(f).items;
		expect(fresh).toMatchObject({
			acted: 30,
			text: "Checker: ✓ wrapper passes (exit 0)",
			tools: 6,
			duration: 30_000,
			stats: "22% · $0.120",
			openable: true,
			// Its task says more than its outcome line.
			look: true,
		});
		expect(broke).toMatchObject({ text: "boom" });
		// Saved history: duration and tools; no tokens, context or cost known, so none is shown.
		expect(restored).toMatchObject({
			acted: 10,
			type: "m2",
			text: "NOTES.md: it now records the run",
			tools: 4,
			duration: 95_000,
			stats: "",
			aria: "Restored, m2, done, NOTES.md: it now records the run, 4 tools",
			// No task, no calls recorded: a closer look would repeat the card.
			look: false,
		});
		const model = new TrayModel();
		model.items.set([restored as TrayAgentItem]);
		const card = children(describeTray(model))[0];
		expect(children(children(card)[0]).map(role)).toEqual([
			"omp.tray.dot",
			"omp.tray.name",
			"omp.tray.time",
			"omp.tray.tools",
		]);
		expect(children(children(card)[0])[2]!.p).toMatchObject({ age: 95_000, stopped: 95_000 });
	});

	it("shows the newest 48 finished agents as cards in a quiet tray, the done card standing for the earlier ones", () => {
		const f = fixture();
		for (let i = 0; i < 60; i++) f.refs.push(ref(`Agent${i}`, "idle", i));
		const { items, quiet } = build(f);
		expect(quiet).toBe(true);
		expect(items).toHaveLength(49);
		// In spawn order, the done card last.
		expect(items.slice(0, 2).map(item => item.ref)).toEqual(["Agent12", "Agent13"]);
		expect(items.at(-2)?.ref).toBe("Agent59");
		const done = items.at(-1)!;
		expect(done).toMatchObject({ item: "done", name: "12 more done", count: 12 });
		expect(done.item === "done" && done.entries.map(entry => entry.id)).toEqual(
			Array.from({ length: 12 }, (_, i) => `Agent${11 - i}`),
		);
	});

	it("takes plain text from an agent's words: inline markup stripped, markup-only lines skipped", () => {
		const f = fixture();
		f.jobs.push(job("bg_1"));
		const said = (activity: string): string => {
			f.refs.splice(0, f.refs.length, { ...ref("Done", "idle"), activity });
			const done = build(f).items.at(-1);
			return done?.item === "done" ? done.entries[0]!.line : "";
		};
		expect(said("**Checker:** `✓ wrapper passes` (exit 0)…")).toBe("Checker: ✓ wrapper passes (exit 0)…");
		expect(said("- **`NOTES.md`:** it now records…")).toBe("NOTES.md: it now records…");
		expect(said("```ts\nconst job_manager_api = 1;\n```")).toBe("const job_manager_api = 1;");
		expect(said("---\n> ## [Results](https://x.test) are _in_")).toBe("Results are in");
	});

	it("titles an agent's card with its id, keeping its type for the closer look and the aria", () => {
		const f = fixture();
		f.sessions.push(
			observed("ScanAuth", "active", { agent: "m2", toolCount: 6, contextTokens: 22_000, contextWindow: 100_000 }),
		);
		// The registry's display name for a task subagent is its agent type.
		f.refs.push({ ...ref("ScanAuth", "running"), displayName: "m2" }, { ...ref("Old", "idle"), displayName: "m2" });
		const [card, done] = build(f).items;
		expect(card).toMatchObject({
			name: "ScanAuth",
			type: "m2",
			tools: 6,
			stats: "22%",
			aria: "ScanAuth, m2, running, Thinking, 6 tools",
		});
		expect(done).toMatchObject({ names: "Old" });
		expect(done?.item === "done" && done.entries[0]?.name).toBe("Old");
	});

	it("shows a running agent's latest call: the one it runs, else writes, else its last, with what that changed", () => {
		const f = fixture();
		f.refs.push(ref("Scout", "running"));
		const last = {
			tool: "edit",
			args: "src/norm.py, ~/lib/test_norm.py",
			argsKey: "path",
			intent: "Fixing the norm",
			added: 42,
			removed: 12,
			endMs: 30_000,
		};
		const writing = {
			kind: "call",
			tool: "write",
			args: "tests/test_norm.py",
			argsKey: "path",
			intent: "Writing the norm test: Cover the zero vector",
		} as const;
		const doing = (overrides: Partial<AgentProgress>): string => {
			f.sessions.splice(0, 1, observed("Scout", "active", { recentTools: [last], ...overrides }));
			const card = build(f).items[0];
			return card?.item === "agent" ? trayDoingText(card) : "";
		};
		// File names only, never the intent; an edit's diff counts at the end.
		expect(doing({})).toBe("Edit norm.py, test_norm.py +42 −12");
		// Reasoning and prose between calls leave the last call shown.
		expect(doing({ streaming: { kind: "thinking" } })).toBe("Edit norm.py, test_norm.py +42 −12");
		expect(doing({ streaming: { kind: "text" }, recentOutput: ["Next, the norm test"] })).toBe(
			"Edit norm.py, test_norm.py +42 −12",
		);
		expect(doing({ recentTools: [{ ...last, removed: 0 }] })).toBe("Edit norm.py, test_norm.py +42");
		expect(doing({ recentTools: [{ ...last, added: undefined, removed: undefined, isError: true }] })).toBe(
			"Edit norm.py, test_norm.py failed",
		);
		expect(doing({ streaming: writing })).toBe("Write test_norm.py");
		expect(doing({ currentTool: "ast_grep", currentToolArgs: "fn $A($$$)", currentToolArgsKey: "pattern" })).toBe(
			"Ast grep fn $A($$$)",
		);
		// A call that runs outranks what streams beside it; a command keeps its paths.
		expect(
			doing({
				currentTool: "bash",
				currentToolArgs: "bun test test/norm.test.ts",
				currentToolArgsKey: "command",
				streaming: writing,
			}),
		).toBe("Bash bun test test/norm.test.ts");
		expect(doing({ recentTools: [], streaming: { kind: "thinking" } })).toBe("Thinking");
		// The closer look has the room for intents; it ends with the call being written.
		expect(
			trayAgentDetail(observed("Scout", "active", { recentTools: [last], streaming: writing }), 60_000).tail,
		).toEqual([
			{ tool: "edit", text: "Fixing the norm", state: "ok", age: undefined },
			{
				tool: "write",
				text: "Writing the norm test",
				state: "run",
				age: undefined,
			},
		]);
	});

	it("marks a running agent inside a wait as waiting, never one at work, between calls or revived", () => {
		const f = fixture();
		f.sessions.push(
			observed("Waiter", "active", { currentTool: "wait" }),
			observed("Worker", "active", { currentTool: "bash" }),
			observed("Between", "active"),
			// Its registry says it runs again; its observer snapshot is the last run's.
			observed("Revived", "completed", { currentTool: "wait" }),
		);
		f.refs.push(
			ref("Waiter", "running"),
			ref("Worker", "running", 1),
			ref("Between", "running", 2),
			ref("Revived", "running", 3),
		);
		const faces = build(f).items.map(item => [
			item.ref,
			item.status,
			item.item === "agent" && item.waiting ? true : undefined,
		]);
		expect(faces).toEqual([
			["Waiter", "running", true],
			["Worker", "running", undefined],
			["Between", "running", undefined],
			["Revived", "running", undefined],
		]);
	});

	it("names the model a settled agent ran on, and a running one's current model, after a switch", () => {
		const f = fixture();
		const switched = {
			model: { id: "gpt-5.5", thinking: true },
			thinkingLevel: "low",
		} as unknown as AgentRecordLike["session"];
		const ran = { resolvedModel: "anthropic/claude-opus-4-5", resolvedThinkingLevel: ThinkingLevel.High };
		f.sessions.push(observed("Running", "active", ran), observed("Settled", "completed", ran));
		f.refs.push(
			{ ...ref("Running", "running"), session: switched },
			{ ...ref("Settled", "idle"), session: switched },
		);
		settle(f, "Settled", "completed");
		const models = () => build(f).items.map(item => (item.item === "agent" ? item.model : ""));
		// A job's undelivered result keeps the settled card beside the running one.
		expect(models()).toEqual(["gpt-5.5 · low", "claude-opus-4-5 · high"]);
		// Nothing runs: the settled agent's own card in a quiet tray.
		f.sessions.splice(0, 1);
		f.refs.splice(0, 1);
		f.agentJobs.clear();
		f.jobs.push(job("bg_1", { status: "completed", endTime: 2_000 }));
		expect(models().filter(Boolean)).toEqual(["claude-opus-4-5 · high"]);
	});

	it("hides agent cards and the done card under display.pinnedAgents off, keeping the jobs", () => {
		const f = fixture();
		f.sessions.push(observed("Running", "active"));
		f.refs.push(ref("Running", "running"), ref("Old", "idle"));
		f.jobs.push(job("bg_1"));
		f.showAgents = false;
		expect(cards(f)).toEqual(["job:bg_1:running"]);
	});

	it("moves `acted` only when a later call starts or the agent settles", () => {
		const f = fixture();
		const memory = new TrayMemory();
		const acted = (now: number): number | undefined => {
			const item = buildTrayItems(input(f, now), memory).items.find(candidate => candidate.ref === "Scout");
			return item?.item === "agent" ? item.acted : undefined;
		};
		f.sessions.push(observed("Scout", "active", { currentTool: "read", currentToolStartMs: 41_000 }));
		f.refs.push(ref("Scout", "running"));
		expect(acted(60_000)).toBe(41_000);

		// Progress that starts no call (more tokens, a newer frame) leaves it.
		f.sessions[0] = {
			...observed("Scout", "active", { currentTool: "read", currentToolStartMs: 41_000, tokens: 9_000 }),
			lastUpdate: 70_000,
			progressAt: 70_000,
		};
		expect(acted(70_000)).toBe(41_000);

		f.sessions[0] = observed("Scout", "active", { currentTool: "grep", currentToolStartMs: 45_000 });
		expect(acted(80_000)).toBe(45_000);

		// It settles: `acted` is the moment it did; its job's result still waits, so it keeps its card
		// (a running job keeps the tray up).
		f.jobs.push(job("bg_1"));
		f.sessions[0] = { ...observed("Scout", "completed"), lastUpdate: 90_000 };
		f.refs[0] = ref("Scout", "idle");
		settle(f, "Scout", "completed");
		expect(acted(95_000)).toBe(90_000);
		expect(acted(99_000)).toBe(90_000);
	});

	describe("an ended agent's run data", () => {
		const ID = "Indexer";

		const started: SubagentLifecyclePayload = {
			id: ID,
			agent: "task",
			agentSource: "bundled",
			description: "Index the repo",
			status: "started",
			index: 0,
		};

		/** The agent's span labels on the Tape once the tray saw it settle: its calls, then its result. */
		const recorded = ["Bash bun run index", "Done: Index the repo", "Read index.ts"];

		const cardFaces = (items: readonly TrayItem[]): string[] =>
			items.map(item => `${item.item}:${item.ref}:${item.status}`);

		/** The agent's span labels on `tape`. */
		const labels = (tape: TapeView | undefined): string[] | undefined =>
			tape?.lanes
				.find(lane => lane.ref === ID)
				?.spans.map(span => span.label)
				.toSorted();

		/**
		 * Emits a running frame whose yield data holds a large payload, as the executor reports a run
		 * mid-flight; returns a weak reference to that payload. Kept out of the test body so no strong
		 * local outlives the frame.
		 */
		function emitRunningFrame(bus: EventBus): WeakRef<object> {
			const now = Date.now();
			const payload = { rows: Array.from({ length: 50_000 }, (_, i) => `row ${i}`) };
			const frame: SubagentProgressPayload = {
				index: 0,
				agent: "task",
				agentSource: "bundled",
				task: ID,
				progress: progress(ID, {
					durationMs: 3_000,
					recentTools: [{ tool: "read", args: "src/index.ts", argsKey: "path", endMs: now - 2_000 }],
					currentTool: "bash",
					currentToolArgs: "bun run index",
					currentToolArgsKey: "command",
					currentToolStartMs: now - 1_000,
					extractedToolData: { yield: [payload] },
				}),
			};
			bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, frame);
			return new WeakRef(payload);
		}

		/**
		 * Agent `ID` mid-run in a real observer registry, its frame carrying a large yield payload (a running
		 * job keeps the tray up). `input()` is the tray's input over the registry's rows now, and `reads()` how
		 * many times it was read (each build reads it once); `read()` builds the tray from it with one memory,
		 * giving its cards and the agent's labels on the Tape for them; `end()` ends the run as the executor
		 * reports it, its job's result not yet delivered.
		 */
		function running() {
			const f = fixture();
			const memory = new TrayMemory();
			const bus = new EventBus();
			const observers = new SessionObserverRegistry();
			observers.subscribeToEventBus(bus, bus);
			f.refs.push(ref(ID, "running"));
			f.jobs.push(job("bg_1"));
			bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, started);
			const yielded = emitRunningFrame(bus);
			let reads = 0;
			const now = (): TrayInput => {
				reads++;
				return { ...input(f, Date.now()), sessions: observers.getSessions() };
			};
			return {
				f,
				observers,
				yielded,
				input: now,
				reads: () => reads,
				read: () => {
					const tray = now();
					const { items } = buildTrayItems(tray, memory);
					return { cards: cardFaces(items), tape: labels(buildTape(tray, memory, items)) };
				},
				end: (): void => {
					bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { ...started, status: "completed" });
					f.refs[0] = ref(ID, "idle");
					settle(f, ID, "completed");
				},
			};
		}

		it("lets go of the frame it read mid-run once a session switch drops the agent's row, keeping its Tape", async () => {
			const run = running();
			try {
				expect(run.read().cards).toEqual([`agent:${ID}:running`, "job:bg_1:running"]);
				run.end();
				// A session switch resets the observer registry, as the mode's `resetObserverRegistry` does; the
				// tray's memory stays, and the agent goes to the done card.
				run.observers.resetSessions();
				expect(run.read().cards).toEqual(["job:bg_1:running", "done:done:done"]);
				expect(await collected(run.yielded, COLLECT_DEADLINE_MS)).toBe(true);
				// Read after the collection, so the tray's memory stayed reachable through it: the done card's Tape
				// still shows the calls the tray saw.
				expect(run.read().tape).toEqual(["Bash bun run index", "Read index.ts"]);
			} finally {
				run.observers.dispose();
			}
		}, 30_000);

		it("lets go of the frame it read mid-run while pinned agents are off, keeping its card and Tape for when they are on", async () => {
			const run = running();
			try {
				expect(run.read().cards).toEqual([`agent:${ID}:running`, "job:bg_1:running"]);
				run.end();
				run.f.showAgents = false;
				expect(run.read().cards).toEqual(["job:bg_1:running"]);
				expect(await collected(run.yielded, COLLECT_DEADLINE_MS)).toBe(true);
				// Pinned agents on again, read after the collection so the tray's memory stayed reachable through
				// it: the settled card is back, its Tape whole.
				run.f.showAgents = true;
				expect(run.read()).toEqual({ cards: ["job:bg_1:running", `agent:${ID}:done`], tape: recorded });
			} finally {
				run.observers.dispose();
			}
		}, 30_000);

		it("lets go of the frame it read mid-run once a session switch comes while it is hidden, keeping its card and Tape", async () => {
			const run = running();
			const tray = feedTray({ ...host(run.f), input: run.input });
			try {
				tray.feed.refresh();
				expect(cardFaces(tray.feed.items)).toEqual([`agent:${ID}:running`, "job:bg_1:running"]);
				// Hidden, then a session switch resets the observer registry mid-run; the run's end makes a new
				// row without its frames, and nothing builds the tray meanwhile.
				tray.feed.release();
				run.observers.resetSessions();
				run.end();
				expect(await collected(run.yielded, COLLECT_DEADLINE_MS)).toBe(true);
				// Shown again: the settled card, its Tape whole.
				tray.feed.refresh();
				expect(cardFaces(tray.feed.items)).toEqual(["job:bg_1:running", `agent:${ID}:done`]);
				tray.act("fleet.tape", "on");
				expect(labels(tray.model.tape.peek())).toEqual(recorded);
			} finally {
				run.observers.dispose();
			}
		}, 30_000);

		it("lets go of the frame it read mid-run once it is hidden with the agent's closer look open, keeping its card and Tape", async () => {
			// The closer look's timer runs on the fake clock, so it comes due before the run ends, as it can in use.
			vi.useFakeTimers();
			const run = running();
			const tray = feedTray({ ...host(run.f), input: run.input });
			try {
				tray.feed.refresh();
				tray.act("tray.peek", ID);
				// The running call shows no elapsed time yet: the closer look's timer rebuilds it once the call is 5 s old.
				expect(tray.model.peekDetail.peek()?.tail.at(-1)).toMatchObject({
					tool: "bash",
					state: "run",
					age: undefined,
				});
				tray.feed.release();
				// Past that moment, then the run ends, nothing building the tray.
				vi.advanceTimersByTime(5_000);
				vi.useRealTimers();
				run.end();
				expect(await collected(run.yielded, COLLECT_DEADLINE_MS)).toBe(true);
				// Shown again: the settled card, its closer look with no running call, its Tape whole.
				tray.feed.refresh();
				expect(cardFaces(tray.feed.items)).toEqual(["job:bg_1:running", `agent:${ID}:done`]);
				expect(tray.model.peekDetail.peek()?.tail.map(event => [event.tool, event.state])).toEqual([
					["read", "ok"],
				]);
				tray.act("fleet.tape", "on");
				expect(labels(tray.model.tape.peek())).toEqual(recorded);
			} finally {
				vi.useRealTimers();
				run.observers.dispose();
			}
		}, 30_000);

		it("stops rebuilding its open Tape once it is hidden, and opens it again, ticking, once shown", () => {
			// The Tape ticks on the fake clock, so each tick's rebuild (one read of the tray's input) is counted.
			vi.useFakeTimers();
			const run = running();
			const spies = host(run.f);
			const tray = feedTray({ ...spies, input: run.input });
			try {
				tray.feed.refresh();
				tray.act("fleet.tape", "on");
				// Open, it rebuilds once a second.
				const opened = run.reads();
				vi.advanceTimersByTime(1_000);
				expect(run.reads()).toBe(opened + 1);
				// Hidden: the mode releases it, and nothing rebuilds it.
				tray.feed.release();
				const hidden = run.reads();
				vi.advanceTimersByTime(3_000);
				expect(run.reads()).toBe(hidden);
				// Shown again, `/hub` rebuilds the tray and opens the Tape: its sheet mounts again, and its live edge
				// moves with each tick.
				tray.feed.refresh();
				tray.act("fleet.tape", "on");
				expect(spies.showTape.mock.calls).toEqual([[true], [false], [true]]);
				const reopened = tray.model.tape.peek()?.now ?? Number.NaN;
				vi.advanceTimersByTime(1_000);
				expect(tray.model.tape.peek()?.now).toBe(reopened + 1_000);
				expect(labels(tray.model.tape.peek())).toEqual(["Bash bun run index", "Read index.ts"]);
			} finally {
				// The Tape's tick is a fake timer: stop it before the real timers return.
				tray.feed.dispose();
				vi.useRealTimers();
				run.observers.dispose();
			}
		}, 30_000);
	});
});

/** A tray fed from `host`: its feed, model, actions as the dock sends them, and its described node (refreshed). */
function feedTray(host: TrayHost) {
	const model = new TrayModel();
	const feed = new TrayFeed(host, model);
	feeds.push(feed);
	return {
		feed,
		model,
		act: (act: string, ref: string) => model.onAction?.(act, ref),
		describe: (): NativeNode => {
			feed.refresh();
			return describeTray(model);
		},
	};
}

const feeds: TrayFeed[] = [];
afterEach(() => {
	for (const feed of feeds.splice(0)) feed.dispose();
});

/** A host over `f` whose actions are spies. */
function host(f: Fixture, main = () => f.main) {
	return {
		input: () => input(f),
		main,
		focusAgent: vi.fn(),
		showAgentHub: vi.fn(),
		showJobsSheet: vi.fn(),
		sheetJobs: () => new Set(f.jobs.map(job => job.id)),
		steer: vi.fn(),
		stopTurn: vi.fn(),
		killAgent: vi.fn(),
		retryAgent: vi.fn(),
		retryJob: vi.fn(),
		cancelJob: vi.fn(),
		openThread: vi.fn((_ref: string) => {}),
		canOpenThread: vi.fn((_ref: string) => false),
		showTape: vi.fn(),
	} satisfies TrayHost;
}

describe("TrayFeed", () => {
	function setup(f: Fixture) {
		const spies = host(f);
		return { host: spies, tray: feedTray(spies) };
	}

	function seeded(): Fixture {
		const f = fixture();
		f.sessions.push(
			observed("Scout", "active", { currentTool: "read", currentToolStartMs: 41_000 }),
			observed("Review", "completed"),
		);
		f.refs.push(ref("Scout", "running"), ref("Review", "idle"), ref("Old", "idle"));
		settle(f, "Review", "completed");
		f.jobs.push(
			job("bg_1", { progressText: "one\ntwo" }),
			job("bg_2", { status: "completed", endTime: 3_000, resultText: "one\ntwo\nok" }),
		);
		return f;
	}

	const refs = (root: NativeNode): unknown[] =>
		children(root)
			.filter(node => role(node) === "omp.tray.card")
			.map(node => prop(node, "ref"));

	it("keeps the cards nothing happened to and redraws those whose facts were replaced", () => {
		const f = seeded();
		const { tray } = setup(f);
		tray.feed.refresh();
		const before = new Map(tray.model.items.peek().map(item => [item.ref, item]));

		// Nothing changed: the same list.
		const items = tray.model.items.peek();
		tray.feed.refresh();
		expect(tray.model.items.peek()).toBe(items);

		// A new progress frame for Scout; the registry replaces Old's history in place.
		f.sessions[0] = observed("Scout", "active", { currentTool: "read", currentToolStartMs: 41_000, toolCount: 3 });
		f.refs[2]!.history = {
			resolvedModel: "anthropic/claude-haiku-4-5",
			metrics: { tokens: 10, requests: 1, tools: 2, cost: 0, durationMs: 0 },
		};
		tray.feed.refresh();
		const after = new Map(tray.model.items.peek().map(item => [item.ref, item]));
		expect(after.get("Review")).toBe(before.get("Review"));
		expect(after.get("bg_1")).toBe(before.get("bg_1"));
		expect(after.get("Scout")).toMatchObject({ tools: 3 });
		const done = after.get("done");
		expect(done?.item === "done" && done.entries.find(entry => entry.id === "Old")?.meta).toBe(
			"claude-haiku-4-5 · 2 tools",
		);
	});

	it("routes each event: open, stop, dismiss, the jobs sheet and the hub; the done card opens nothing", () => {
		const { host, tray } = setup(seeded());
		tray.describe();

		tray.act("tray.peek", "Scout");
		expect(tray.describe().p).toMatchObject({ peek: "Scout" });
		tray.act("tray.open", "Scout");
		expect(host.focusAgent).toHaveBeenCalledWith("Scout");
		// Opening clears the closer look.
		expect(prop(tray.describe(), "peek")).toBeUndefined();
		tray.act("tray.open", "bg_1");
		// The sheet opens on that job.
		expect(host.showJobsSheet).toHaveBeenCalledWith("bg_1");
		tray.act("tray.peek", "done");
		tray.act("tray.open", "done");
		// The closer look stays: the done card is opened row by row.
		expect(tray.describe().p).toMatchObject({ peek: "done" });
		tray.act("tray.peek", "");

		tray.act("tray.stop", "Scout");
		expect(host.stopTurn).toHaveBeenCalledWith("Scout");
		tray.act("tray.stop", "bg_1");
		expect(host.cancelJob).toHaveBeenCalledWith("bg_1");
		// A settled item has nothing to stop.
		tray.act("tray.stop", "bg_2");
		expect(host.cancelJob).toHaveBeenCalledTimes(1);

		// Dismissing a settled agent folds it into the done card; a settled job's card goes.
		expect(refs(tray.describe())).toEqual(["Scout", "bg_1", "Review", "bg_2", "done"]);
		tray.act("tray.dismiss", "Review");
		tray.act("tray.dismiss", "bg_2");
		// A live card cannot be dismissed.
		tray.act("tray.dismiss", "bg_1");
		const after = tray.describe();
		expect(refs(after)).toEqual(["Scout", "bg_1", "done"]);
		expect(JSON.stringify(children(after).find(node => prop(node, "ref") === "done"))).toContain('"2 done"');

		// A dismissed job has no card but the sheet still lists it: its mention opens the sheet on it.
		expect([...tray.feed.openableMentions(["bg_2"], () => false)]).toEqual(["bg_2"]);
		tray.act("fleet.open", "bg_2");
		expect(host.showJobsSheet).toHaveBeenLastCalledWith("bg_2");

		// A host that shows no tray (Tern's phone) opens the hub through it.
		tray.act("agents.open", "");
		expect(host.showAgentHub).toHaveBeenCalledTimes(1);
		tray.act("jobs.open", "");
		expect(host.showJobsSheet).toHaveBeenCalledTimes(3);
	});

	it("opens a mentioned agent's chat; a mentioned job or agent with no chat unfolds its thread", () => {
		const f = seeded();
		f.refs.push({ ...ref("Advisor", "idle", 1), kind: "advisor" });
		f.unopenable.add("Advisor");
		const { host, tray } = setup(f);
		tray.describe();

		tray.act("tray.peek", "Scout");
		tray.act("fleet.open", "Scout");
		expect(host.focusAgent.mock.calls).toEqual([["Scout"]]);
		expect(host.openThread).not.toHaveBeenCalled();
		expect(prop(tray.describe(), "peek")).toBeUndefined();

		tray.act("fleet.open", "bg_1");
		tray.act("fleet.open", "Advisor");
		expect(host.canOpenThread.mock.calls.map(call => call[0])).toEqual(["bg_1", "Advisor"]);
		expect(host.openThread).not.toHaveBeenCalled();
		expect(host.focusAgent).toHaveBeenCalledTimes(1);

		// An agent with no chat to open unfolds at its card in the transcript, when there is one.
		host.canOpenThread.mockImplementation(ref => ref === "Advisor");
		tray.act("fleet.open", "Advisor");
		expect(host.openThread.mock.calls).toEqual([["Advisor"]]);
		expect([...tray.feed.openableMentions(["Advisor"], ref => ref === "Advisor")]).toEqual(["Advisor"]);
		expect([...tray.feed.openableMentions(["Advisor"], () => false)]).toEqual([]);
	});

	it("drops the closer look when its card goes, and ignores a peek at no card", () => {
		const f = seeded();
		const { tray } = setup(f);
		tray.describe();
		tray.act("tray.peek", "nobody");
		expect(children(tray.describe()).some(node => role(node) === "omp.tray.peek")).toBe(false);

		tray.act("tray.peek", "bg_2");
		const look = children(tray.describe()).at(-1);
		expect(look?.p).toMatchObject({ role: "omp.tray.peek", ref: "bg_2" });
		expect(JSON.stringify(look)).toContain('"tray.dismiss=bg_2"');

		f.consumed.add("bg_2");
		const root = tray.describe();
		expect(children(root).some(node => role(node) === "omp.tray.peek")).toBe(false);
		expect(prop(root, "peek")).toBeUndefined();
	});

	it("captions the status row while the tray shows cards, and stays silent without them", () => {
		const f = fixture();
		f.jobs.push(job("bg_1"), job("bg_2", { status: "failed", endTime: 2_000, errorText: "boom" }));
		const { tray } = setup(f);
		tray.feed.refresh();
		expect(tray.model.focusTray()).toBe(true);
		expect(tray.describe().p).toMatchObject({ focus: 1 });
		expect(tray.feed.caption()).toBe("1 job in the background");
		// A failure alone is still worth the row.
		f.jobs.splice(0, 1);
		tray.feed.refresh();
		expect(tray.feed.caption()).toBe("1 job finished");
		// Only finished work: the tray is quiet, and a caption over it would announce nothing.
		f.jobs[0] = job("bg_2", { status: "completed", endTime: 2_000, resultText: "ok" });
		expect(tray.describe().p).toMatchObject({ role: "omp.tray", quiet: true, main: "working" });
		expect(tray.feed.caption()).toBeUndefined();
		f.jobs.splice(0, 1);
		tray.feed.refresh();
		expect(tray.feed.caption()).toBeUndefined();
		expect(tray.model.focusTray()).toBe(false);
	});

	it("looks closer at, opens and dismisses a finished agent's own card in a quiet tray", () => {
		const f = fixture();
		// Finished in this run, with calls to list.
		f.sessions.push(
			observed("Openable", "completed", { recentTools: [{ tool: "read", args: "a.ts", endMs: 1_000 }] }),
		);
		f.refs.push(
			{ ...ref("Openable", "idle", 2), sessionFile: "/tmp/Openable.jsonl" },
			{ ...ref("Advisor", "idle", 1), kind: "advisor" },
		);
		f.unopenable.add("Advisor");
		const { host, tray } = setup(f);
		expect(refs(tray.describe())).toEqual(["Advisor", "Openable"]);

		tray.act("tray.peek", "Openable");
		const look = children(tray.describe()).at(-1)!;
		expect(look.p).toMatchObject({ role: "omp.tray.peek", ref: "Openable" });
		expect(
			children(children(look)[0])
				.filter(node => node.k === "button")
				.map(node => prop(node, "actions")),
		).toEqual([{ click: "tray.open=Openable" }, { click: "tray.dismiss=Openable" }, { click: "tray.peek=" }]);
		tray.act("tray.open", "Openable");
		expect(host.focusAgent).toHaveBeenCalledWith("Openable");

		// One nothing can open, with nothing more to show than its card: no closer look, no Open.
		tray.act("tray.peek", "Openable");
		const advisor = children(tray.describe()).find(node => prop(node, "ref") === "Advisor")!;
		expect(advisor.p).toMatchObject({ look: false });
		tray.act("tray.peek", "Advisor");
		// The open closer look stays where it was.
		expect(tray.describe().p).toMatchObject({ peek: "Openable" });
		tray.act("tray.open", "Advisor");
		expect(host.focusAgent).toHaveBeenCalledTimes(1);

		// Dismissed without a closer look ever opened on it: its card goes, the done card keeps it reachable.
		tray.act("tray.peek", "");
		tray.act("tray.dismiss", "Advisor");
		const after = tray.describe();
		expect(refs(after)).toEqual(["Openable", "done"]);
		expect(JSON.stringify(children(after).find(node => prop(node, "ref") === "done"))).toContain('"1 more done"');
	});

	it("marks the cards whose closer look would add nothing, and ignores a look at them", () => {
		const f = fixture();
		// A running agent with its task and a call to list: a closer look worth having.
		f.sessions.push(observed("Scout", "active", { currentTool: "read", currentToolArgs: "a.ts" }));
		f.refs.push(
			{ ...ref("Scout", "running"), sessionFile: "/tmp/Scout.jsonl" },
			// Woken by a message: running in the registry, nothing recorded to list.
			{ ...ref("Woken", "running"), sessionFile: "/tmp/Woken.jsonl" },
			{ ...ref("Old", "idle"), sessionFile: "/tmp/Old.jsonl" },
		);
		f.jobs.push(
			job("bg_1"),
			job("bg_2", { progressText: "one\ntwo" }),
			job("bg_3", { progressText: "one\ntwo\nthree" }),
		);
		f.widgets.add("bg_1");
		const { host, tray } = setup(f);
		const looks = Object.fromEntries(children(tray.describe()).map(card => [prop(card, "ref"), prop(card, "look")]));
		expect(looks).toEqual({
			Scout: undefined,
			Woken: false,
			done: undefined,
			bg_1: undefined,
			bg_2: false,
			bg_3: undefined,
		});
		tray.act("tray.peek", "bg_2");
		expect(children(tray.describe()).some(node => role(node) === "omp.tray.peek")).toBe(false);
		// Its menu works without a closer look.
		tray.act("tray.stop", "bg_2");
		expect(host.cancelJob).toHaveBeenCalledWith("bg_2");
		tray.act("tray.stop", "Woken");
		expect(host.stopTurn).toHaveBeenCalledWith("Woken");
		tray.act("tray.peek", "Scout");
		expect(tray.describe().p).toMatchObject({ peek: "Scout" });
	});

	it("lists the done card's agents in its closer look, newest first, capped, each opening its transcript", () => {
		const f = fixture();
		// Something live, so the tray shows.
		f.jobs.push(job("bg_1"));
		for (let i = 0; i < 53; i++) f.refs.push(ref(`Old${i}`, "idle", i));
		// Finished in this run: the observer knows how it went and what it last said.
		// Its session was switched to another model after the run; the list names the one it ran on.
		const switched = { model: { id: "gpt-5.5", thinking: true }, thinkingLevel: "low" };
		f.refs.push({
			...ref("Fresh", "idle", 100),
			sessionFile: "/tmp/fresh.jsonl",
			session: switched as unknown as AgentRecordLike["session"],
		});
		f.sessions.push(
			observed("Fresh", "failed", {
				durationMs: 252_000,
				toolCount: 38,
				cost: 0.12,
				recentOutput: ["", "Tests fail in auth"],
				resolvedModel: "anthropic/claude-opus-4-5",
				resolvedThinkingLevel: ThinkingLevel.High,
			}),
		);
		// Restored from disk: its persisted history and summary.
		f.refs.push({
			...ref("Restored", "aborted", 99),
			sessionFile: "/tmp/restored.jsonl",
			activity: "Fixed the lexer\nand more",
			history: { metrics: { tokens: 0, requests: 0, tools: 4, cost: 0, durationMs: 0 } },
		});
		f.unopenable.add("Old52");
		const { host, tray } = setup(f);
		tray.describe();
		tray.act("tray.peek", "done");
		const look = children(tray.describe()).at(-1)!;
		expect(look.p).toMatchObject({ role: "omp.tray.peek", ref: "done" });
		// Only the close button: the rows open agents, nothing opens the done card.
		const head = children(look)[0]!;
		expect(
			children(head)
				.filter(node => node.k === "button")
				.map(node => prop(node, "actions")),
		).toEqual([{ click: "tray.peek=" }]);

		const list = children(look)[1]!;
		expect(list.p).toMatchObject({ role: "omp.tray.done" });
		const rows = children(list);
		expect(rows).toHaveLength(51);
		expect(rows.slice(0, 3).map(row => prop(row, "ref"))).toEqual(["Fresh", "Restored", "Old52"]);
		expect(rows.at(-1)!.p).toMatchObject({ role: "omp.tray.done.more", text: "+5 earlier" });

		const [fresh, restored, old] = rows;
		expect(fresh!.p).toMatchObject({
			role: "omp.tray.done.item",
			status: "failed",
			actions: { click: "tray.open=Fresh" },
			aria: "Fresh, failed, claude-opus-4-5 · high · 4m12s · 38 tools · $0.120, Tests fail in auth",
		});
		expect(children(fresh).map(node => [role(node), prop(node, "text") ?? prop(node, "spans")])).toEqual([
			["omp.tray.dot", [{ t: "▲", s: "error" }]],
			["omp.tray.name", "Fresh"],
			["omp.tray.meta", [{ t: "claude-opus-4-5 · high · 4m12s · 38 tools · $0.120", s: "dim" }]],
			["omp.tray.line", "Tests fail in auth"],
		]);
		// Unknown numbers are left out rather than printed as zeros.
		expect(children(restored).map(role)).toEqual(["omp.tray.dot", "omp.tray.name", "omp.tray.meta", "omp.tray.line"]);
		expect(JSON.stringify(children(restored)[2]!.p)).toContain('"4 tools"');
		expect(children(restored)[0]!.p).toMatchObject({ spans: [{ t: "■", s: "muted" }] });
		// A row nothing can open sends no click.
		expect(prop(old, "actions")).toBeUndefined();

		tray.act("tray.open", "Old52");
		expect(host.focusAgent).not.toHaveBeenCalled();
		tray.act("tray.open", "Restored");
		expect(host.focusAgent).toHaveBeenCalledWith("Restored");
		expect(prop(tray.describe(), "peek")).toBeUndefined();
	});

	it("says what the main agent is doing on the tray node while it has cards, and nothing without", () => {
		const f = fixture();
		const { tray } = setup(f);
		expect(tray.describe().p).toEqual({ role: "omp.tray", hub: true, hidden: true });
		f.main = "waiting";
		expect(tray.feed.syncMain()).toBe(false);

		f.jobs.push(job("bg_1"));
		expect(tray.describe().p).toMatchObject({ role: "omp.tray", main: "waiting" });
		f.main = "idle";
		expect(tray.feed.syncMain()).toBe(true);
		expect(tray.describe().p).toMatchObject({ main: "idle" });
		expect(tray.feed.syncMain()).toBe(false);
	});
});

describe("fleet", () => {
	function fleetHost(f: Fixture, now: () => number = () => 60_000) {
		const spies = { ...host(f), input: () => input(f, now()) };
		return { host: spies, tray: feedTray(spies) };
	}

	function card(root: NativeNode, ref: string): NativeNode {
		return children(root).find(node => role(node) === "omp.tray.card" && node.p?.ref === ref)!;
	}

	function clicks(node: NativeNode): unknown[] {
		const acts = children(node).find(child => role(child) === "omp.tray.acts");
		return children(acts).map(button => [
			button.p?.text,
			(button.p?.actions as { click?: string } | undefined)?.click,
		]);
	}

	it("puts a failure first, saying why, with Retry and Log; a running agent's acts stay in its menu", () => {
		const f = fixture();
		f.sessions.push(observed("Dialogs", "active"), observed("Charts", "failed"));
		f.refs.push(ref("Dialogs", "running", 1), ref("Charts", "idle", 2));
		f.agentJobs.set(
			"Charts",
			job("Charts", {
				type: "task",
				agentId: "Charts",
				status: "failed",
				errorText: "error[E0425] cpu.rs:652\n-->",
			}),
		);
		expect(cards(f)).toEqual(["agent:Charts:failed", "agent:Dialogs:running"]);

		const { tray } = fleetHost(f);
		const root = tray.describe();
		const charts = card(root, "Charts");
		expect(children(charts).find(node => role(node) === "omp.tray.why")?.p?.text).toBe("error[E0425] cpu.rs:652");
		expect(clicks(charts)).toEqual([
			["Retry", "tray.retry=Charts"],
			["Log", "tray.thread=Charts"],
		]);
		const dialogs = card(root, "Dialogs");
		expect(clicks(dialogs)).toEqual([]);
		expect(dialogs.p?.actions).toEqual({
			menu: [
				{ id: "agent.steer=Dialogs", label: "Steer…", danger: false },
				{ id: "tray.stop=Dialogs", label: "Stop turn", danger: false },
				{ id: "tray.kill=Dialogs", label: "Kill", danger: true },
			],
		});
	});

	it("routes retry, stop, kill and thread by item and state", () => {
		const f = fixture();
		f.sessions.push(observed("Live", "active"), observed("Broke", "failed"), observed("Fine", "completed"));
		f.refs.push(ref("Live", "running", 1), ref("Broke", "idle", 2), ref("Fine", "idle", 3));
		f.agentJobs.set("Broke", job("Broke", { type: "task", agentId: "Broke", status: "failed", errorText: "boom" }));
		f.agentJobs.set("Fine", job("Fine", { type: "task", agentId: "Fine", status: "completed" }));
		f.jobs.push(
			job("bg_1", { status: "failed", endTime: 2_000, errorText: "exit 1" }),
			job("bg_2", { progressText: "one\ntwo\nthree" }),
		);
		const { host, tray } = fleetHost(f);
		const root = tray.describe();
		expect(clicks(card(root, "Fine"))).toEqual([["Result", "tray.thread=Fine"]]);
		expect(clicks(card(root, "bg_1"))).toEqual([
			["Re-run", "tray.retry=bg_1"],
			["Output", "tray.thread=bg_1"],
		]);
		expect(clicks(card(root, "bg_2"))).toEqual([["Output", "tray.thread=bg_2"]]);

		tray.act("tray.retry", "Broke");
		tray.act("tray.retry", "bg_1");
		// Only a failure is retried.
		tray.act("tray.retry", "Live");
		tray.act("tray.retry", "bg_2");
		expect(host.retryAgent.mock.calls).toEqual([["Broke", "boom"]]);
		expect(host.retryJob.mock.calls).toEqual([["bg_1"]]);

		// Stop ends the turn; Kill destroys the agent; a job's Kill cancels it while it runs.
		tray.act("tray.stop", "Live");
		tray.act("tray.kill", "Live");
		tray.act("tray.kill", "bg_2");
		tray.act("tray.kill", "bg_1");
		expect(host.stopTurn.mock.calls).toEqual([["Live"]]);
		expect(host.killAgent.mock.calls).toEqual([["Live"]]);
		expect(host.cancelJob.mock.calls).toEqual([["bg_2"]]);
		// Steer addresses an agent under way.
		tray.act("agent.steer", "Live");
		tray.act("agent.steer", "Broke");
		expect(host.steer.mock.calls).toEqual([["Live"]]);

		// The thread unfolds where the host can; else the closer look, else the jobs sheet.
		host.canOpenThread.mockImplementation(ref => ref === "Live");
		tray.act("tray.thread", "Live");
		expect(tray.describe().p?.peek).toBeUndefined();
		tray.act("tray.thread", "bg_2");
		expect(tray.describe().p?.peek).toBe("bg_2");
		// A ref the sheet does not list, or an agent with no card and no chat, opens nothing.
		tray.act("tray.thread", "bg_9");
		f.refs.push(ref("Gone", "idle", 4));
		tray.act("tray.thread", "Gone");
		expect(host.showJobsSheet).not.toHaveBeenCalled();
		expect(host.openThread.mock.calls.map(call => call[0])).toEqual(["Live"]);
		expect(host.canOpenThread.mock.calls.map(call => call[0])).toEqual(["Live", "bg_2", "bg_9", "Gone"]);
		// A mention is a chip exactly where its click goes somewhere.
		const mentions = ["Live", "Broke", "Fine", "bg_1", "bg_2", "bg_9", "Gone", "done", ""];
		const routed = () =>
			host.focusAgent.mock.calls.length + host.openThread.mock.calls.length + host.showJobsSheet.mock.calls.length;
		const clicked = mentions.filter(mention => {
			tray.act("tray.peek", "");
			const before = routed();
			tray.act("fleet.open", mention);
			return routed() > before || tray.describe().p?.peek !== undefined;
		});
		// `Gone` now sits in the done card, whose entry opens its chat.
		expect(clicked).toEqual(["Live", "Broke", "Fine", "bg_1", "bg_2", "Gone"]);
		expect([...tray.feed.openableMentions(mentions, ref => ref === "Live")]).toEqual(clicked);
	});

	it("records the Tape: each call from start to end, the result, and a job's life", () => {
		const f = fixture();
		let now = 10_000;
		const { host, tray } = fleetHost(f, () => now);
		// Scout's frames as they arrive at `at`, its run started at 10 s.
		const step = (at: number, session: ObservableSession): void => {
			now = at;
			f.sessions[0] = {
				...session,
				lastUpdate: at,
				progressAt: at,
				progress: { ...session.progress!, durationMs: at - 10_000 },
			};
			tray.feed.refresh();
		};
		f.refs.push(ref("Scout", "running", 1));
		f.jobs.push(job("bg_1", { startTime: 12_000, process: { command: "cargo build", cwd: "/", pids: () => [] } }));
		step(
			10_000,
			observed("Scout", "active", {
				currentTool: "read",
				currentToolArgs: "src/a.ts",
				currentToolArgsKey: "path",
				currentToolStartMs: 11_000,
			}),
		);
		step(
			20_000,
			observed("Scout", "active", {
				currentTool: "edit",
				currentToolArgs: "src/a.ts",
				currentToolArgsKey: "path",
				currentToolStartMs: 16_000,
				recentTools: [{ tool: "read", args: "src/a.ts", argsKey: "path", endMs: 15_000 }],
			}),
		);
		step(
			30_000,
			observed("Scout", "active", {
				currentTool: "bash",
				currentToolArgs: "rm -rf build",
				currentToolArgsKey: "command",
				currentToolStartMs: 24_000,
				recentTools: [
					// A call that ended between two frames, never seen running.
					{ tool: "edit", args: "src/a.ts", argsKey: "path", endMs: 22_000, isError: true },
					{ tool: "read", args: "src/a.ts", argsKey: "path", endMs: 15_000 },
				],
			}),
		);

		tray.act("fleet.tape", "on");
		expect(host.showTape).toHaveBeenLastCalledWith(true);
		const open = tray.model.tape.peek()!;
		expect(open).toMatchObject({ now: 30_000 });
		expect(open.lanes.map(lane => [lane.kind, lane.ref, lane.status])).toEqual([
			["agent", "Scout", "running"],
			["job", "bg_1", "running"],
		]);
		expect(open.lanes[0]!.spans).toEqual([
			{
				t0: 11_000,
				t1: 15_000,
				state: "ok",
				label: "Read a.ts",
				target: { kind: "file", value: "src/a.ts" },
				tool: "read",
				commands: undefined,
			},
			{
				t0: 16_000,
				t1: 22_000,
				state: "err",
				label: "Edit a.ts",
				target: { kind: "file", value: "src/a.ts" },
				tool: "edit",
				commands: undefined,
			},
			{
				t0: 24_000,
				t1: undefined,
				state: "run",
				label: "Bash rm -rf build",
				target: undefined,
				tool: "bash",
				commands: undefined,
			},
		]);
		expect(open.lanes[1]!.spans).toEqual([
			{
				t0: 12_000,
				t1: undefined,
				state: "run",
				label: "cargo build",
				target: undefined,
				tool: undefined,
				commands: undefined,
			},
		]);

		// Done: the call ends, and the result closes the lane.
		step(
			40_000,
			observed("Scout", "completed", {
				status: "completed",
				recentTools: [
					{ tool: "bash", args: "rm -rf build", argsKey: "command", endMs: 36_000 },
					{ tool: "edit", args: "src/a.ts", argsKey: "path", endMs: 22_000, isError: true },
				],
				recentOutput: ["Cleaned the build"],
			}),
		);
		f.refs[0] = ref("Scout", "idle", 1);
		f.agentJobs.set("Scout", job("Scout", { type: "task", agentId: "Scout", status: "completed" }));
		now = 41_000;
		tray.feed.refresh();
		const later = tray.model.tape.peek()!;
		expect(later.now).toBe(41_000);
		// Done, it moves after what still runs.
		expect(later.lanes.map(lane => lane.ref)).toEqual(["bg_1", "Scout"]);
		expect(later.lanes[1]!.spans.slice(2)).toEqual([
			{
				t0: 24_000,
				t1: 36_000,
				state: "ok",
				label: "Bash rm -rf build",
				target: undefined,
				tool: "bash",
				commands: undefined,
			},
			{
				t0: 36_000,
				t1: 40_000,
				state: "ok",
				label: "Done: Cleaned the build",
				target: undefined,
				tool: undefined,
				commands: undefined,
			},
		]);

		tray.act("fleet.tape", "off");
		expect(host.showTape).toHaveBeenLastCalledWith(false);
		expect(tray.model.tape.peek()).toBeUndefined();
	});

	it("breaks a shell call on the Tape into the programs it ran, live and once it ends, and names it by them", () => {
		const f = fixture();
		let now = 10_000;
		const { tray } = fleetHost(f, () => now);
		f.refs.push(ref("Scout", "running", 1));
		const args = "rg -n foo a; rg -n bar b; rg baz c | head -3; python3 sum.py";
		const rg = (t0: number, runs?: number): TspTapeCommand => ({
			t0,
			t1: t0 + 100,
			state: "ok",
			name: "rg",
			label: "rg -n foo a",
			...(runs ? { runs } : {}),
		});
		const ran = [
			rg(11_000),
			rg(11_200, 2),
			{ t0: 11_400, t1: 11_500, state: "ok", name: "head", label: "head -3" },
		] satisfies TspTapeCommand[];
		const frame = (at: number, session: ObservableSession): TapeView => {
			now = at;
			f.sessions[0] = { ...session, lastUpdate: at, progressAt: at };
			tray.feed.refresh();
			return tray.model.tape.peek()!;
		};
		tray.act("fleet.tape", "on");

		// Running: the programs it started so far, the last one open.
		const python = { t0: 11_500, state: "run", name: "python3", label: "python3 sum.py" } satisfies TspTapeCommand;
		const running = frame(
			20_000,
			observed("Scout", "active", {
				currentTool: "bash",
				currentToolArgs: args,
				currentToolArgsKey: "command",
				currentToolStartMs: 10_900,
				currentToolCommands: [...ran, python],
			}),
		);
		expect(running.lanes[0]!.spans).toEqual([
			{
				t0: 10_900,
				t1: undefined,
				state: "run",
				// Consecutive runs of one program are counted together.
				label: "Bash rg ×3 · head · python3",
				target: undefined,
				tool: "bash",
				commands: [...ran, python],
			},
		]);

		// Ended: the breakdown the result's trace gives.
		const done = [...ran, { ...python, t1: 19_000, state: "err" }] satisfies TspTapeCommand[];
		const ended = frame(
			30_000,
			observed("Scout", "active", {
				recentTools: [{ tool: "bash", args, argsKey: "command", isError: true, commands: done, endMs: 19_100 }],
			}),
		);
		expect(ended.lanes[0]!.spans).toEqual([
			{
				t0: 10_900,
				t1: 19_100,
				state: "err",
				label: "Bash rg ×3 · head · python3",
				target: undefined,
				tool: "bash",
				commands: done,
			},
		]);
	});
});

describe("TrayMainActivity", () => {
	const start = (toolCallId: string, toolName: string): TrayMainEvent => ({
		type: "tool_execution_start",
		toolCallId,
		toolName,
	});
	const end = (toolCallId: string): TrayMainEvent => ({ type: "tool_execution_end", toolCallId });
	const none = (): boolean => false;
	/** The state after each event; `agent_end` reports the run closed. */
	const states = (main: TrayMainActivity, events: TrayMainEvent[]) =>
		events.map(event => {
			main.handle(event, event.type !== "agent_end", none);
			return main.state(none);
		});

	it("stays waiting after a wait returns until another call starts or the turn ends", () => {
		const main = new TrayMainActivity(false);
		expect(main.state(none)).toBe("idle");
		expect(
			states(main, [
				{ type: "agent_start" },
				start("call-1", "wait"),
				// The model thinks and streams text between calls.
				end("call-1"),
				start("call-2", "bash"),
				end("call-2"),
				start("call-3", "wait"),
				end("call-3"),
				{ type: "agent_end" },
				{ type: "agent_start" },
			]),
		).toEqual(["working", "waiting", "waiting", "working", "working", "waiting", "waiting", "idle", "working"]);
	});

	it("stays working when a wait ends beside another call; idles on a yield, keeps its state through a pause it continues", () => {
		const main = new TrayMainActivity(true);
		expect(
			states(main, [
				start("call-1", "wait"),
				start("call-2", "bash"),
				end("call-1"),
				end("call-2"),
				start("call-3", "wait"),
				end("call-3"),
				{ type: "agent_pause", yielded: false },
				{ type: "agent_start" },
				{ type: "agent_pause", yielded: true },
				{ type: "agent_start" },
			]),
		).toEqual([
			"waiting",
			"working",
			"working",
			"working",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
			"idle",
			"working",
		]);
	});

	it("keeps wait, return, wait as one unbroken waiting, with no frame asked of the tray", () => {
		const f = fixture();
		f.jobs.push(job("bg_1"));
		const main = new TrayMainActivity(true);
		const tray = feedTray(host(f, () => main.state(none)));
		main.handle(start("call-1", "wait"), true, none);
		expect(tray.describe().p).toMatchObject({ main: "waiting" });
		for (const event of [end("call-1"), start("call-2", "wait"), end("call-2"), start("call-3", "vibe_wait")]) {
			main.handle(event, true, none);
			expect(tray.feed.syncMain()).toBe(false);
		}
		expect(tray.describe().p).toMatchObject({ main: "waiting" });
	});

	it("counts a task call as waiting only while it runs an agent inline", () => {
		const main = new TrayMainActivity(true);
		const sessions: ObservableSession[] = [];
		const inline = (id: string): boolean => runsInlineAgent(sessions, id);
		main.handle(start("call-1", "task"), true, inline);
		expect(main.state(inline)).toBe("working");
		// A background spawn of the same call blocks nothing.
		sessions.push({ ...observed("Bg", "active"), parentToolCallId: "call-1", detached: true });
		expect(main.state(inline)).toBe("working");
		sessions.push({ ...observed("Inline", "active"), parentToolCallId: "call-1", detached: false });
		expect(main.state(inline)).toBe("waiting");
		// It returns while running its agent inline: still waiting until something else starts.
		main.handle(end("call-1"), true, inline);
		expect(main.state(inline)).toBe("waiting");
	});
});
