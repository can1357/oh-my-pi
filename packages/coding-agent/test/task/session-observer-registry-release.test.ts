import { afterEach, describe, expect, it, vi } from "bun:test";
import { activityRowsFromProgress } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/agent-activity";
import type { AgentRecordLike } from "@oh-my-pi/pi-coding-agent/registry/agent-hub-types";
import {
	type EventBusLike,
	type ObservableSession,
	SessionObserverRegistry,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { renderSubagentUserPrompt } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentProgress, TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { agentTask } from "@oh-my-pi/pi-coding-agent/ui/overlays/pickers/agent-hub-model";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { fakeSession, spawnWith, yieldingSession } from "../helpers/ucodingagen9";

const ID = "0-Indexer";

/** Observers on a bus that hands every frame to each subscription; returns the emitter. */
function observe(): { observers: SessionObserverRegistry; emit: (channel: string, data: unknown) => void } {
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	const bus: EventBusLike = {
		on(channel, listener) {
			const set = listeners.get(channel) ?? new Set();
			listeners.set(channel, set);
			set.add(listener);
			return () => set.delete(listener);
		},
	};
	const observers = new SessionObserverRegistry();
	observers.subscribeToEventBus(bus, bus);
	return { observers, emit: (channel, data) => listeners.get(channel)?.forEach(listener => listener(data)) };
}

const lifecycle = (status: string) => ({ id: ID, agent: "task", agentSource: "bundled", status, index: 0 });
/** A progress frame carrying a yield payload and current tool arguments, the run data an ended row drops. */
const progress = (status: AgentProgress["status"], toolCount: number) => ({
	index: 0,
	agent: "task",
	agentSource: "bundled",
	progress: {
		index: 0,
		id: ID,
		agent: "task",
		agentSource: "bundled",
		status,
		task: "Index",
		recentTools: [],
		recentOutput: ["Indexed."],
		toolCount,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
		currentToolArgs: "src/index.ts",
		extractedToolData: { yield: [{ large: true }] },
	},
});

/** What a parked agent's row shows as its task: in the Agent Hub, and on its activity lifecycle line. */
function shownTask(row: ObservableSession | undefined): { hub?: string; activity?: string } {
	const ref: AgentRecordLike = {
		id: row?.id ?? "",
		displayName: row?.id ?? "",
		kind: "sub",
		status: "parked",
		session: null,
		sessionFile: null,
		createdAt: 0,
		lastActivity: 0,
	};
	const progress = row?.progress;
	const lifecycleLine = progress && activityRowsFromProgress(progress).find(line => line.kind === "lifecycle");
	return { hub: agentTask(ref, row), activity: lifecycleLine?.summary };
}

/** The path of every string in `value` that holds `text`. */
function pathsHolding(value: unknown, text: string, at = ""): string[] {
	if (typeof value === "string") return value.includes(text) ? [at] : [];
	if (value === null || typeof value !== "object") return [];
	return Object.entries(value).flatMap(([key, child]) => pathsHolding(child, text, at ? `${at}.${key}` : key));
}

describe("SessionObserverRegistry rows of ended runs", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("drop each run's yield data and tool arguments once it ends, but keep a running turn's", () => {
		const { observers, emit } = observe();
		const kept = () => observers.getSession(ID)?.progress;
		try {
			// A settled frame for an agent with no row yet (a late flush) makes the row without the run's data.
			emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progress("completed", 1));
			expect(kept()).toMatchObject({ toolCount: 1, recentOutput: ["Indexed."] });
			expect(kept()).not.toHaveProperty("extractedToolData");

			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("started"));
			emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progress("running", 2));
			expect(kept()?.extractedToolData).toBeDefined();
			expect(kept()?.currentToolArgs).toBe("src/index.ts");

			// The run's end frame, then a late frame of the ended run.
			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("completed"));
			expect(kept()).not.toHaveProperty("extractedToolData");
			emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progress("completed", 3));
			expect(kept()?.toolCount).toBe(3);
			expect(kept()).not.toHaveProperty("extractedToolData");
			expect(kept()).not.toHaveProperty("currentToolArgs");
		} finally {
			observers.dispose();
		}
	});

	it("keep one copy of a templated spawn's prompt, the assignment, which the hub and the activity line show", async () => {
		// A 16 KiB assignment, sent wrapped in the subagent prompt template as the task tool sends it.
		const assignment = `Audit the parser for retained buffers.\n${"a".repeat(16 * 1024)}`;
		const task = renderSubagentUserPrompt(assignment);
		const id = "0-Auditor";
		const bus = new EventBus();
		const observers = new SessionObserverRegistry();
		observers.subscribeToEventBus(bus, bus);
		try {
			const { result } = await spawnWith({ id, task, assignment, eventBus: bus }, yieldingSession());
			expect(result.exitCode).toBe(0);
			const row = observers.getSession(id);
			expect(row?.status).toBe("completed");

			const shown = shownTask(row);
			// Each shown text is named by the copy it is, so a failure reads "rendered prompt", not 16 KiB.
			const [hub, activity] = [shown.hub, shown.activity].map(text =>
				text === assignment ? "assignment" : text === task ? "rendered prompt" : text,
			);
			expect({ copies: pathsHolding(row?.progress, assignment), hub, activity }).toEqual({
				copies: ["assignment"],
				hub: "assignment",
				activity: "assignment",
			});
		} finally {
			observers.dispose();
		}
	}, 15_000);

	it("drop the nested task's in-flight details of a run aborted inside its `task` call", async () => {
		const id = "0-Delegator";
		const bus = new EventBus();
		const observers = new SessionObserverRegistry();
		observers.subscribeToEventBus(bus, bus);
		const controller = new AbortController();
		// The live snapshot the nested `task` call reports through its updates while its own subagents run.
		const nested: TaskToolDetails = { projectAgentsDir: null, results: [], totalDurationMs: 0 };
		let shownWhileRunning: TaskToolDetails | undefined;
		const fake = fakeSession({
			onPrompt: session => {
				session.emit({ type: "tool_execution_start", toolCallId: "nested-task", toolName: "task", args: {} });
				session.emit({
					type: "tool_execution_update",
					toolCallId: "nested-task",
					toolName: "task",
					partialResult: { details: nested },
				});
				shownWhileRunning = observers.getSession(id)?.progress?.inflightTaskDetails;
				// The caller cancels while the nested call still runs: that call never ends.
				controller.abort();
			},
		});
		try {
			const { result } = await spawnWith({ id, keepAlive: false, signal: controller.signal, eventBus: bus }, fake);
			const row = observers.getSession(id);
			expect({
				aborted: result.aborted,
				status: row?.status,
				shownWhileRunning: shownWhileRunning === nested,
				keptOnEndedRow: row?.progress !== undefined && "inflightTaskDetails" in row.progress,
			}).toEqual({ aborted: true, status: "aborted", shownWhileRunning: true, keptOnEndedRow: false });
		} finally {
			observers.dispose();
		}
	}, 15_000);

	it("keep the prompt of a turn without an assignment, which the hub and the activity line show", () => {
		// A wake or follow-up turn carries its message as `task` alone: the row's only copy.
		const { observers, emit } = observe();
		try {
			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("started"));
			emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progress("running", 1));
			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("completed"));
			const row = observers.getSession(ID);
			expect({ task: row?.progress?.task, ...shownTask(row) }).toEqual({
				task: "Index",
				hub: "Index",
				activity: "Index",
			});
		} finally {
			observers.dispose();
		}
	}, 5_000);
});
