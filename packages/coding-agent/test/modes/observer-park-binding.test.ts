/**
 * A finished subagent's observer row leaves the TUI once the agent has ended, and a frame that arrives after that
 * brings no row back; what the row showed stays on the agent's registry record, written when its run ends.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { bindObserverRowsToParks } from "@oh-my-pi/pi-coding-agent/modes/observer-park-binding";
import { hubRowMetrics } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/agent-hub-projection";
import { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { recordRunSummary } from "@oh-my-pi/pi-coding-agent/task/run-record";
import {
	type EventBusLike,
	SessionObserverRegistry,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { agentTask, hubModel } from "@oh-my-pi/pi-coding-agent/ui/overlays/pickers/agent-hub-model";

const artifacts = path.resolve("sessions", "root");

/** Observers subscribed to one bus, and the emitter the task executor's frames go through. */
function observe(): { observers: SessionObserverRegistry; emit: (channel: string, data: unknown) => void } {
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
	const observers = new SessionObserverRegistry();
	observers.subscribeToEventBus(bus, bus);
	const emit = (channel: string, data: unknown): void => {
		for (const listener of listeners.get(channel) ?? []) listener(data);
	};
	return { observers, emit };
}

/** The last progress of a run of `id`, as the task executor reports it. */
function progressOf(id: string, overrides: Partial<AgentProgress> = {}): AgentProgress {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		status: "completed",
		task: `Run ${id} over the whole repository.`,
		assignment: `Run ${id} and report every finding.`,
		description: `Run ${id}`,
		recentTools: [],
		recentOutput: [],
		toolCount: 2,
		requests: 1,
		tokens: 1_000,
		cost: 0,
		durationMs: 1_000,
		...overrides,
	};
}

/** A lifecycle frame of `id`, as the task executor sends it. */
function lifecycleOf(
	id: string,
	status: SubagentLifecyclePayload["status"],
	parentToolCallId?: string,
): SubagentLifecyclePayload {
	return { id, agent: "task", agentSource: "bundled", description: `Run ${id}`, status, index: 0, parentToolCallId };
}

/** A progress frame of `progress.id`, as the task executor sends it. */
function progressFrame(progress: AgentProgress, parentToolCallId?: string): SubagentProgressPayload {
	return {
		index: 0,
		agent: "task",
		agentSource: "bundled",
		task: progress.task,
		parentToolCallId,
		progress: { ...progress },
	};
}

/** A turn of `progress.id` starting, then its progress frame, as the task executor sends them. */
function startTurn(
	emit: (channel: string, data: unknown) => void,
	progress: AgentProgress,
	parentToolCallId?: string,
): void {
	emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycleOf(progress.id, "started", parentToolCallId));
	emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progressFrame(progress, parentToolCallId));
}

/** One run of `progress.id` to its end, as the task executor sends its frames and writes the record. */
function finishRun(
	registry: AgentRegistry,
	emit: (channel: string, data: unknown) => void,
	progress: AgentProgress,
	parentToolCallId?: string,
): void {
	startTurn(emit, progress, parentToolCallId);
	recordRunSummary(registry, registry.get(progress.id)!, progress);
	emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycleOf(progress.id, "completed", parentToolCallId));
}

/** Registers the subagent `id` as the task executor's session does when it spawns it; returns the generation. */
function spawn(registry: AgentRegistry, id: string, sessionFile: string | null): AgentRef {
	return registry.register({
		id,
		displayName: "task",
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		session: null,
		sessionFile,
	});
}

function rowIds(observers: SessionObserverRegistry): string[] {
	return observers.getSessions().map(row => row.id);
}

describe("observer rows of ended agents", () => {
	it("leave when the agent parks or leaves the registry, after the pending UI sync, with their list places", () => {
		// Regression: every finished subagent's row stays in the TUI for the whole session; or a row leaves before
		// the UI sync its run's end scheduled has read it, so the tray never records how the run ended; or a revived
		// agent's row keeps its first run's place in the hub and HUD lists, or a sibling's row loses its place.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		const rowsBeforeRemove: string[][] = [];
		const unbind = bindObserverRowsToParks(registry, observers, () => {
			rowsBeforeRemove.push(rowIds(observers));
		});
		try {
			for (const id of ["Worker", "Helper", "Sibling"]) spawn(registry, id, path.join(artifacts, `${id}.jsonl`));
			finishRun(registry, emit, progressOf("Worker"), "call-1");
			finishRun(registry, emit, progressOf("Helper"), "call-2");
			finishRun(registry, emit, progressOf("Sibling"), "call-1");
			expect(rowIds(observers)).toEqual(["Worker", "Sibling", "Helper"]);

			// A finished agent kept alive keeps its row: the hub's Activity tab reads it.
			registry.setStatus("Worker", "idle");
			expect(observers.getSession("Worker")?.status).toBe("completed");
			expect(rowsBeforeRemove).toEqual([]);

			registry.setStatus("Worker", "parked");
			expect(rowsBeforeRemove).toEqual([["Worker", "Sibling", "Helper"]]);
			// Its sibling of the same call keeps the call's place.
			expect(rowIds(observers)).toEqual(["Sibling", "Helper"]);

			registry.setStatus("Sibling", "parked");
			expect(rowIds(observers)).toEqual(["Helper"]);
			// The call's last row is gone: a revived run's row takes a fresh place, after the rows that stayed.
			registry.setStatus("Worker", "running");
			finishRun(registry, emit, progressOf("Worker"), "call-1");
			expect(rowIds(observers)).toEqual(["Helper", "Worker"]);

			registry.unregister("Helper");
			expect(rowsBeforeRemove.at(-1)).toEqual(["Helper", "Worker"]);
			expect(rowIds(observers)).toEqual(["Worker"]);
		} finally {
			unbind();
			observers.dispose();
		}
	}, 15_000);

	it("leave when an agent with no session file is set aborted, as its worker's exit ends it", () => {
		// Regression: an agent with no session file ends `aborted` when its worker exits, where a normal park sets
		// `parked`, so its row stays in the TUI for the whole session.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		const rowsBeforeRemove: string[][] = [];
		const unbind = bindObserverRowsToParks(registry, observers, () => {
			rowsBeforeRemove.push(rowIds(observers));
		});
		try {
			spawn(registry, "InMemory", null);
			spawn(registry, "Helper", path.join(artifacts, "Helper.jsonl"));
			finishRun(registry, emit, progressOf("InMemory"), "call-1");
			finishRun(registry, emit, progressOf("Helper"), "call-2");
			expect(rowIds(observers)).toEqual(["InMemory", "Helper"]);

			registry.setStatus("InMemory", "aborted");
			expect(rowsBeforeRemove).toEqual([["InMemory", "Helper"]]);
			expect(rowIds(observers)).toEqual(["Helper"]);
		} finally {
			unbind();
			observers.dispose();
		}
	}, 15_000);

	it("stay for an agent killed with a session file, which can still resume", () => {
		// Regression: a kill sets `aborted` too, but an agent killed with a session file can still resume
		// (`isResumable`), so dropping its row loses it from the hub and HUD.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		const rowsBeforeRemove: string[][] = [];
		const unbind = bindObserverRowsToParks(registry, observers, () => {
			rowsBeforeRemove.push(rowIds(observers));
		});
		try {
			spawn(registry, "Killed", path.join(artifacts, "Killed.jsonl"));
			finishRun(registry, emit, progressOf("Killed"), "call-1");

			registry.setStatus("Killed", "aborted", registry.get("Killed"));
			expect(registry.get("Killed")?.status).toBe("aborted");
			expect(rowsBeforeRemove).toEqual([]);
			expect(rowIds(observers)).toEqual(["Killed"]);
		} finally {
			unbind();
			observers.dispose();
		}
	}, 15_000);
});

describe("observer frames after an agent has ended", () => {
	it("bring no row back with a failed frame after the agent parked, which the pending UI sync reads first", () => {
		// Regression: a `failed` frame that reaches the observer after the agent parked (a worker's lost run result)
		// makes the row again, for the rest of the session; or the row leaves before the UI sync has read the failure.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		const statusesBeforeRemove: (string | undefined)[] = [];
		const unbind = bindObserverRowsToParks(registry, observers, () => {
			statusesBeforeRemove.push(observers.getSession("Worker")?.status);
		});
		try {
			spawn(registry, "Worker", path.join(artifacts, "Worker.jsonl"));
			finishRun(registry, emit, progressOf("Worker"));
			registry.setStatus("Worker", "parked");
			expect(rowIds(observers)).toEqual([]);

			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycleOf("Worker", "failed"));
			expect(statusesBeforeRemove).toEqual(["completed", "failed"]);
			expect(rowIds(observers)).toEqual([]);
		} finally {
			unbind();
			observers.dispose();
		}
	}, 15_000);

	it("bring no row back with the last frames of a keepAlive: false run, after the observer's notice of each", () => {
		// Regression: a `keepAlive: false` run unregisters its agent, then sends its last progress frame and its end
		// frame; each makes the row again for the rest of the session; or the row leaves before the observer's
		// listeners hear the end frame, so the UI sync never sees it.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		const heard: string[] = [];
		observers.onChange(kind => {
			heard.push(kind);
		});
		const unbind = bindObserverRowsToParks(registry, observers, () => {
			heard.push(`beforeRemove:${observers.getSession("Helper")?.status}`);
		});
		try {
			spawn(registry, "Helper", null);
			startTurn(emit, progressOf("Helper", { status: "running" }));
			registry.unregister("Helper");
			expect(rowIds(observers)).toEqual([]);

			heard.length = 0;
			emit(
				TASK_SUBAGENT_PROGRESS_CHANNEL,
				progressFrame(progressOf("Helper", { extractedToolData: { yield: [{ large: true }] } })),
			);
			expect(rowIds(observers)).toEqual([]);
			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycleOf("Helper", "completed"));
			expect(rowIds(observers)).toEqual([]);
			// Each frame's notice, then the row's removal: the sync reads the run's end before the row goes.
			expect(heard).toEqual([
				"progress",
				"beforeRemove:completed",
				"lifecycle",
				"lifecycle",
				"beforeRemove:completed",
				"lifecycle",
			]);
		} finally {
			unbind();
			observers.dispose();
		}
	}, 15_000);

	it("keep the row a revived agent's turn makes, its status set before the turn's started frame", () => {
		// Regression: a revived agent's next turn shows no row in the hub, HUD or tray, because the agent's row once
		// left at park.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		const unbind = bindObserverRowsToParks(registry, observers, () => {});
		try {
			spawn(registry, "Worker", path.join(artifacts, "Worker.jsonl"));
			finishRun(registry, emit, progressOf("Worker"));
			registry.setStatus("Worker", "parked");
			expect(rowIds(observers)).toEqual([]);

			// The host's order: `ensureLive` sets the revived agent `idle`, then its follow-up turn sends `started`,
			// then the turn's progress.
			registry.setStatus("Worker", "idle");
			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycleOf("Worker", "started"));
			expect(rowIds(observers)).toEqual(["Worker"]);
			emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progressFrame(progressOf("Worker", { status: "running" })));
			expect(rowIds(observers)).toEqual(["Worker"]);
			expect(observers.getSession("Worker")?.status).toBe("active");
		} finally {
			unbind();
			observers.dispose();
		}
	}, 15_000);
});

describe("an agent's registry record", () => {
	it("keeps its run's one-line description, last output line, model and metrics at run end, each line bounded", () => {
		// Regression: a parked agent's record names no task, outcome, model, role or usage once its row leaves; or it
		// keeps the task text, markdown, or a description or line too long for a card; or a later run's write drops
		// the park's cumulative bill or shows an earlier run's outcome.
		const registry = new AgentRegistry();
		const worker = spawn(registry, "Worker", path.join(artifacts, "Worker.jsonl"));
		const child = spawn(registry, "Worker.Child", null);

		recordRunSummary(
			registry,
			worker,
			progressOf("Worker", {
				description: "Index the repository\nthen report each exported symbol",
				// Newest first, as the executor keeps them: the newest line that says something, as plain text.
				recentOutput: ["```", "## **Indexed** `412` symbols in [src](src/index.ts)", "Reading the sources."],
				modelRole: "smol",
				resolvedModel: "openai/gpt-5-mini",
				resolvedModelIsFallback: true,
				toolCount: 7,
				requests: 3,
				tokens: 12_000,
				contextTokens: 9_000,
				contextWindow: 200_000,
				cost: 0.25,
				durationMs: 4_000,
			}),
		);
		expect(registry.get("Worker")?.history).toMatchObject({
			description: "Index the repository",
			outcome: "Indexed 412 symbols in src",
			modelRole: "smol",
			resolvedModel: "openai/gpt-5-mini",
			resolvedModelIsFallback: true,
			metrics: {
				tokens: 12_000,
				requests: 3,
				tools: 7,
				cost: 0.25,
				durationMs: 4_000,
				contextTokens: 9_000,
				contextWindow: 200_000,
			},
		});

		// The park's cumulative bill, then a second run whose description and last line are longer than a card shows.
		registry.setHistory("Worker", { directCost: 0.4 }, path.join(artifacts, "Worker.jsonl"));
		const label = `Index ${"one more package, ".repeat(40)}`;
		const long = `Found ${"one more issue, ".repeat(40)}`;
		recordRunSummary(
			registry,
			worker,
			progressOf("Worker", { description: `${label}\nthen stop`, recentOutput: [long], toolCount: 9 }),
		);
		const history = registry.get("Worker")?.history;
		expect(history).toMatchObject({ directCost: 0.4, metrics: { tools: 9 } });
		for (const [kept, source] of [
			[history?.description ?? "", label],
			[history?.outcome ?? "", long],
		] as const) {
			expect([...kept]).toHaveLength(200);
			expect(source.startsWith(kept.slice(0, -1))).toBe(true);
		}

		// A run that said nothing leaves no earlier run's last line on the record.
		recordRunSummary(registry, worker, progressOf("Worker", { description: "Index it again", recentOutput: [] }));
		expect(registry.get("Worker")?.history?.outcome).toBeFalsy();

		// A run with no description leaves the record none: it never takes the task text.
		recordRunSummary(registry, child, progressOf("Worker.Child", { description: undefined }));
		expect(registry.get("Worker.Child")?.history?.description).toBeUndefined();
	}, 15_000);

	it("goes only onto the generation its run acquired, never onto a later generation of the same id", () => {
		// Regression: a run whose agent was killed and reopened under the same id before the run ended writes its
		// description, model and usage onto the reopened generation's record.
		const registry = new AgentRegistry();
		const ran = spawn(registry, "Worker", path.join(artifacts, "Worker.jsonl"));
		recordRunSummary(registry, ran, progressOf("Worker", { description: "Index the repository", toolCount: 7 }));
		registry.setStatus("Worker", "aborted", ran);
		const reopened = registry.reopen("Worker", ran);
		expect(reopened?.history?.description).toBe("Index the repository");
		const before = structuredClone(reopened?.history);

		recordRunSummary(
			registry,
			ran,
			progressOf("Worker", { description: "Index it again", modelRole: "slow", toolCount: 9 }),
		);
		expect(registry.get("Worker")).toBe(reopened);
		expect(reopened?.history).toEqual(before);
	}, 15_000);
});

describe("a parked agent with no observer row", () => {
	it("shows its record's task, model and metrics in the hub, and an observed turn's own first", () => {
		// Regression: once a parked agent's row leaves, its Agent Hub row shows no task, model badge, tool count,
		// time, context gauge or cost; or a revived turn's row shows the parked record instead of the turn.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		try {
			spawn(registry, "Worker", path.join(artifacts, "Worker.jsonl"));
			finishRun(
				registry,
				emit,
				progressOf("Worker", {
					description: "Index the repository",
					modelRole: "smol",
					resolvedModel: "anthropic/claude-sonnet-4-5",
					toolCount: 7,
					contextTokens: 9_000,
					contextWindow: 200_000,
					cost: 0.25,
					durationMs: 4_000,
				}),
			);
			registry.setStatus("Worker", "parked");
			const ref = registry.get("Worker")!;

			// The hub reads a parked agent whose row has left with no observed session.
			expect(agentTask(ref, undefined)).toBe("Index the repository");
			expect(hubModel(ref, undefined)).toMatchObject({ text: "claude-sonnet-4-5", fallback: false });
			expect(hubRowMetrics(ref, undefined, new WeakMap())).toMatchObject({
				tools: 7,
				contextTokens: 9_000,
				contextWindow: 200_000,
				cost: 0.25,
				durationMs: 4_000,
			});

			const turn = progressOf("Worker", {
				status: "running",
				description: "Index the repository again",
				modelRole: "slow",
				resolvedModel: "openai/gpt-5",
				toolCount: 1,
				cost: 0.01,
				durationMs: 500,
			});
			startTurn(emit, turn);
			const observed = observers.getSession("Worker");
			expect(agentTask(ref, observed)).toBe("Index the repository again");
			expect(hubModel(ref, observed)).toMatchObject({ text: "gpt-5" });
			expect(hubRowMetrics(ref, observed, new WeakMap())).toMatchObject({ tools: 1, cost: 0.01, durationMs: 500 });
		} finally {
			observers.dispose();
		}
	}, 15_000);
});
