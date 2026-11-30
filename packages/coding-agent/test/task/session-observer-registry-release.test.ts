import { describe, expect, it } from "bun:test";
import {
	type EventBusLike,
	SessionObserverRegistry,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";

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

describe("SessionObserverRegistry rows of ended runs", () => {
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
});
