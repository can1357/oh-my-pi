/**
 * Frame-ordering contract of the observer registry the HUD, Agent Hub and tree
 * cost read: lifecycle and progress frames for one agent may arrive in any
 * order (progress is coalesced on a timer and heartbeats every 5 s, so a
 * flush can land after the terminal lifecycle frame), and none of those
 * orderings may leave a settled agent counted as active.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import {
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task";
import { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

describe("SessionObserverRegistry frame ordering", () => {
	let bus: EventBus;
	let registry: SessionObserverRegistry;

	beforeEach(() => {
		bus = new EventBus();
		registry = new SessionObserverRegistry();
		registry.subscribeToEventBus(bus, bus);
	});

	afterEach(() => {
		setSystemTime();
		registry.dispose();
	});

	const base = (id: string) => ({ index: 0, agent: "task", agentSource: "bundled" as const, id });
	const lifecycle = (id: string, status: SubagentLifecyclePayload["status"]) =>
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { ...base(id), description: `${id} work`, status });
	const progress = (id: string, status: AgentProgress["status"]) =>
		bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
			...base(id),
			task: `${id} work`,
			progress: {
				...base(id),
				status,
				task: `${id} work`,
				recentTools: [],
				recentOutput: [],
				toolCount: 3,
				requests: 2,
				tokens: 100,
				cost: 0.25,
				durationMs: 10,
			},
		});
	const status = (id: string) => registry.getSession(id)?.status;

	it("tracks an agent whose progress arrives before its started frame, then settles it", () => {
		progress("Early", "running");
		expect(status("Early")).toBe("active");
		lifecycle("Early", "started");
		lifecycle("Early", "completed");
		expect(status("Early")).toBe("completed");
		expect(registry.getActiveSubagentCount()).toBe(0);
	});

	it("never revives a settled agent from a straggler running progress frame", () => {
		lifecycle("Straggler", "started");
		progress("Straggler", "running");
		progress("Straggler", "completed");
		setSystemTime(1000);
		lifecycle("Straggler", "completed");
		// A running snapshot that lost the race to the terminal frame.
		setSystemTime(2000);
		progress("Straggler", "running");

		const session = registry.getSession("Straggler");
		expect(session?.status).toBe("completed");
		expect(session?.progress?.status).toBe("completed");
		expect(session?.lastUpdate).toBe(1000);
		expect(registry.getActiveSubagentCount()).toBe(0);
	});

	it("keeps a terminal snapshot's final totals without reopening the agent", () => {
		lifecycle("Totals", "started");
		lifecycle("Totals", "failed");
		progress("Totals", "failed");
		expect(registry.getSession("Totals")?.progress).toMatchObject({ status: "failed", toolCount: 3 });
		expect(status("Totals")).toBe("failed");
	});

	it("creates an agent first seen through a settled snapshot as settled, not active", () => {
		// An observer that joined after the agent started (collab guest, session reset).
		progress("LateJoin", "completed");
		expect(status("LateJoin")).toBe("completed");
		expect(registry.getActiveSubagentCount()).toBe(0);
	});

	it("reopens a settled agent only through its next turn's started frame", () => {
		lifecycle("KeptAlive", "started");
		lifecycle("KeptAlive", "completed");
		progress("KeptAlive", "running");
		expect(status("KeptAlive")).toBe("completed");

		// Follow-up / IRC wake turn.
		lifecycle("KeptAlive", "started");
		progress("KeptAlive", "running");
		expect(status("KeptAlive")).toBe("active");
		expect(registry.getActiveSubagentCount()).toBe(1);
	});
});
