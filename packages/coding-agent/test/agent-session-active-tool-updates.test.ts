/**
 * Focus rebuilds replay `activeToolExecutionUpdates()` to restore a live task board (#10446).
 * Snapshots stay cached until the overall call ends (a settled async subset of a mixed call, or the
 * terminal frame of an already-returned background call); session transitions clear them all.
 */
import { expect, it } from "bun:test";
import type { AgentEvent } from "@oh-my-pi/pi-agent-core";
import { useSessionHarness } from "./helpers/agent-session-9";

type State = "running" | "completed" | "failed";
const h = useSessionHarness();

const result = (state: State) => ({
	content: [{ type: "text" as const, text: `Task ${state}` }],
	details: { async: { state, jobId: "job-1", type: "task" } },
});
const taskUpdate = (state: State, toolCallId = "task-1"): AgentEvent => ({
	type: "tool_execution_update",
	toolCallId,
	toolName: "task",
	args: {},
	partialResult: result(state),
});
const taskEnd = (state: State, toolCallId = "task-1"): AgentEvent => ({
	type: "tool_execution_end",
	toolCallId,
	toolName: "task",
	result: result(state),
});

function setup() {
	const { session } = h.create({ settings: {}, agentId: "Main" });
	const emit = (...events: AgentEvent[]) => {
		for (const event of events) session.agent.emitExternalEvent(event);
	};
	const cachedIds = () => session.activeToolExecutionUpdates().map(event => event.toolCallId);
	return { session, emit, cachedIds };
}

it("retains a settled async subset until its mixed task call ends", () => {
	const { emit, cachedIds } = setup();
	emit(taskUpdate("running"), taskUpdate("completed"));
	expect(cachedIds()).toEqual(["task-1"]);
	emit(taskEnd("completed"));
	expect(cachedIds()).toEqual([]);
});

it("retains a terminal background snapshot after the original task call returned", () => {
	const { emit, cachedIds } = setup();
	emit(taskEnd("running"), taskUpdate("completed"));
	expect(cachedIds()).toEqual(["task-1"]);
});

it("clears snapshots across a new session", async () => {
	const { session, emit, cachedIds } = setup();
	emit(taskUpdate("running", "cached-call"), taskEnd("running", "returned-call"));
	expect(cachedIds()).toHaveLength(1);

	expect(await session.newSession()).toBe(true);
	expect(cachedIds()).toEqual([]);

	emit(taskUpdate("completed", "returned-call"));
	expect(cachedIds()).toEqual(["returned-call"]);
});
