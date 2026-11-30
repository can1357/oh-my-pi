import { describe, expect, it } from "bun:test";
import {
	type EventBusLike,
	SessionObserverRegistry,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { COLLECT_DEADLINE_MS, collected } from "../helpers/gc";

const ID = "0-Indexer";
const DESCRIPTION = "Index the repository";
const MODEL = "anthropic/claude-sonnet-4-5";
const TASK = `Index every source file.\n${"context line\n".repeat(4096)}`;
const ASSIGNMENT = `Report each exported symbol.\n${"constraint line\n".repeat(4096)}`;
const RECENT_TOOLS: AgentProgress["recentTools"] = [{ tool: "read", args: "src/index.ts", endMs: 1_000 }];
const RECENT_OUTPUT = ["Indexed 4096 files."];

/** An event bus with every listener per channel, so the registry's two subscriptions both receive each frame. */
function createBus(): { bus: EventBusLike; emit: (channel: string, data: unknown) => void } {
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	const bus: EventBusLike = {
		on(channel, listener) {
			let channelListeners = listeners.get(channel);
			if (!channelListeners) {
				channelListeners = new Set();
				listeners.set(channel, channelListeners);
			}
			channelListeners.add(listener);
			return () => channelListeners.delete(listener);
		},
	};
	const emit = (channel: string, data: unknown): void => {
		for (const listener of listeners.get(channel) ?? []) listener(data);
	};
	return { bus, emit };
}

function lifecycle(status: SubagentLifecyclePayload["status"]): SubagentLifecyclePayload {
	return { id: ID, agent: "task", agentSource: "bundled", description: DESCRIPTION, status, index: 0 };
}

/** A progress frame of the subagent as the task executor sends it, with `progress` over its fields. */
function progressFrame(progress: Partial<AgentProgress>): SubagentProgressPayload {
	return {
		index: 0,
		agent: "task",
		agentSource: "bundled",
		task: TASK,
		assignment: ASSIGNMENT,
		progress: {
			index: 0,
			id: ID,
			agent: "task",
			agentSource: "bundled",
			status: "running",
			task: TASK,
			assignment: ASSIGNMENT,
			description: DESCRIPTION,
			recentTools: [],
			recentOutput: [],
			toolCount: 0,
			requests: 0,
			tokens: 0,
			cost: 0,
			durationMs: 0,
			...progress,
		},
	};
}

/**
 * Runs one subagent from start to completion through `emit`: a progress frame
 * whose `extractedToolData.yield` holds a large result and whose current tool
 * call has arguments, as the task executor sends it. Returns only a weak
 * reference to that result.
 */
function runSubagentToCompletion(emit: (channel: string, data: unknown) => void): WeakRef<object> {
	const yielded = {
		summary: "indexed ".repeat(128 * 1024),
		files: Array.from({ length: 4096 }, (_, line) => ({ path: `src/file-${line}.ts`, symbols: line })),
	};
	emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("started"));
	emit(
		TASK_SUBAGENT_PROGRESS_CHANNEL,
		progressFrame({
			status: "completed",
			currentToolArgs: "src/index.ts",
			recentTools: RECENT_TOOLS,
			recentOutput: RECENT_OUTPUT,
			toolCount: 7,
			requests: 3,
			tokens: 12_000,
			contextTokens: 9_000,
			contextWindow: 200_000,
			cost: 0.25,
			durationMs: 4_000,
			resolvedModel: MODEL,
			extractedToolData: { yield: [yielded] },
		}),
	);
	emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("completed"));
	return new WeakRef(yielded);
}

describe("SessionObserverRegistry after a subagent completes", () => {
	it("releases a finished run's yield data and keeps what the hub, tray and viewer read", async () => {
		// Regression: the registry kept every finished subagent's last progress frame, so each `yield` payload and
		// nested task result stayed in memory until the session switched, and every further subagent run added more.
		// The finished agent's hub row, Activity tab, tray card and transcript viewer stats must still show its task,
		// model, context gauge, recent tools, last output line, tool count, time and cost.
		const registry = new SessionObserverRegistry();
		const { bus, emit } = createBus();
		registry.subscribeToEventBus(bus, bus);
		try {
			const yielded = runSubagentToCompletion(emit);

			expect(await collected(yielded, COLLECT_DEADLINE_MS)).toBe(true);
			// The release is not a dropped row: the finished agent stays listed with what its readers show.
			const entry = registry.getSession(ID);
			expect(entry).toMatchObject({ status: "completed", label: DESCRIPTION, description: DESCRIPTION });
			expect(entry?.progress).toMatchObject({
				task: TASK,
				assignment: ASSIGNMENT,
				resolvedModel: MODEL,
				contextTokens: 9_000,
				contextWindow: 200_000,
				recentTools: RECENT_TOOLS,
				recentOutput: RECENT_OUTPUT,
				toolCount: 7,
				durationMs: 4_000,
				cost: 0.25,
			});
			expect(entry?.progress).not.toHaveProperty("extractedToolData");
			expect(entry?.progress).not.toHaveProperty("currentToolArgs");
		} finally {
			registry.dispose();
		}
	}, 30_000);

	it("stores a late frame of the finished run without its run data, and the next turn's frames whole", () => {
		// Regression: a progress frame that arrives after the run ended brings the run's yield data back into the
		// row for the rest of the session; or the agent's next turn loses its live yield and nested task data.
		const registry = new SessionObserverRegistry();
		const { bus, emit } = createBus();
		registry.subscribeToEventBus(bus, bus);
		try {
			runSubagentToCompletion(emit);

			emit(
				TASK_SUBAGENT_PROGRESS_CHANNEL,
				progressFrame({
					status: "completed",
					toolCount: 8,
					currentToolArgs: "src/late.ts",
					extractedToolData: { yield: [{ late: true }] },
				}),
			);
			const late = registry.getSession(ID)?.progress;
			expect(late?.toolCount).toBe(8);
			expect(late).not.toHaveProperty("extractedToolData");
			expect(late).not.toHaveProperty("currentToolArgs");

			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("started"));
			const nextTurn = { yield: [{ turn: 2 }] };
			emit(
				TASK_SUBAGENT_PROGRESS_CHANNEL,
				progressFrame({ currentToolArgs: "src/next.ts", extractedToolData: nextTurn }),
			);
			const running = registry.getSession(ID)?.progress;
			expect(running?.extractedToolData).toBe(nextTurn);
			expect(running?.currentToolArgs).toBe("src/next.ts");
		} finally {
			registry.dispose();
		}
	}, 15_000);

	it("makes the row of a settled frame for an agent it holds no row for without the run's data", () => {
		// Regression: a progress frame that arrives after its run ended, for an agent with no row (a late flush or
		// heartbeat on an observer that joined, or was reset, after the run started), makes a row that keeps the
		// run's yield data and current tool arguments for the rest of the session.
		const registry = new SessionObserverRegistry();
		const { bus, emit } = createBus();
		registry.subscribeToEventBus(bus, bus);
		try {
			emit(
				TASK_SUBAGENT_PROGRESS_CHANNEL,
				progressFrame({
					status: "completed",
					toolCount: 7,
					currentToolArgs: "src/late.ts",
					extractedToolData: { yield: [{ late: true }] },
				}),
			);
			const entry = registry.getSession(ID);
			expect(entry?.status).toBe("completed");
			expect(entry?.progress?.toolCount).toBe(7);
			expect(entry?.progress).not.toHaveProperty("extractedToolData");
			expect(entry?.progress).not.toHaveProperty("currentToolArgs");
		} finally {
			registry.dispose();
		}
	}, 15_000);
});
