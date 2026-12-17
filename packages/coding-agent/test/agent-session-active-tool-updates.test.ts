/**
 * Focus rebuilds replay `activeToolExecutionUpdates()` to restore a live task board (#10446).
 * Snapshots stay cached until the overall call ends (a settled async subset of a mixed call, or the
 * terminal frame of an already-returned background call); session transitions clear them all.
 */
import { expect, it } from "bun:test";
import type { AgentEvent } from "@oh-my-pi/pi-agent-core";
import { backgroundJobIds, jobResultOf } from "../src/session/transcript/tool-execution";
import { useSessionHarness } from "./helpers/agent-session-9";

type State = "running" | "completed" | "failed" | "cancelled";
const h = useSessionHarness();

const result = (state: State, jobId = "job-1") => ({
	content: [{ type: "text" as const, text: `Task ${state}` }],
	details: { async: { state, jobId, type: "task" } },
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

it.each(["old", "new"])("records both jobs on a reused call ID when %s finishes first", first => {
	const { session, emit } = setup();
	const start = (id: string) =>
		emit({ type: "tool_execution_end", toolCallId: "shared", toolName: "task", result: result("running", id) });
	const update = (id: string, state: State) =>
		emit({
			type: "tool_execution_update",
			toolCallId: "shared",
			toolName: "task",
			args: {},
			partialResult: result(state, id),
		});
	start("old");
	start("new");
	update("new", "running");
	const second = first === "old" ? "new" : "old";
	update(first, "completed");
	update(second, "completed");
	const recorded = session.sessionManager
		.getEntries()
		.flatMap(entry => backgroundJobIds(jobResultOf(entry)?.result.details));
	expect(recorded).toEqual([first, second]);
	expect(session.activeToolExecutionUpdates().flatMap(event => backgroundJobIds(event.partialResult.details))).toEqual(
		["new"],
	);
});

it.each(["before", "after", "twice", "unrelated"])("journals the last mixed task outcome (%s)", order => {
	const { session, emit } = setup();
	const frame = (state: State, id: string): AgentEvent => ({
		type: "tool_execution_update",
		toolCallId: "task-1",
		toolName: "task",
		args: {},
		partialResult: {
			...result(state),
			details: { async: { state, jobId: id, jobIds: order === "unrelated" ? [id] : ["job-1"] } },
		},
	});
	const recorded = () =>
		session.sessionManager.getEntries().flatMap(entry => {
			const job = jobResultOf(entry);
			return job ? [job.result] : [];
		});
	emit(
		{ type: "tool_execution_start", toolCallId: "task-1", toolName: "task", args: {} },
		taskUpdate("completed"),
		frame("running", "wake"),
	);
	if (order === "twice") emit(frame("cancelled", "wake"), frame("running", "second"));
	const id = order === "twice" ? "second" : "wake";
	if (order === "before") emit(frame("failed", id));
	emit(taskEnd("running"));
	if (order === "unrelated") {
		expect(recorded()).toEqual([{ ...result("completed"), isError: false }]);
		return;
	}
	if (order !== "before") {
		expect(recorded()).toEqual([]);
		emit(frame("failed", id));
	}
	emit(frame("failed", id));
	expect(recorded()).toHaveLength(1);
	expect(recorded()[0]).toMatchObject({ details: { async: { state: "failed", jobId: id } } });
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

it("keeps a wake on its original call and records the last frame only once", () => {
	const { session, emit } = setup();
	const frame = (state: State): AgentEvent => ({
		type: "tool_execution_update",
		toolCallId: "task-1",
		toolName: "task",
		args: {},
		partialResult: { ...result(state), details: { async: { state, jobId: "wake", jobIds: ["job-1"] } } },
	});
	emit(taskEnd("running"), frame("running"), frame("completed"), frame("completed"));
	const recorded = session.sessionManager
		.getEntries()
		.flatMap(entry => backgroundJobIds(jobResultOf(entry)?.result.details));
	expect(recorded).toEqual(["wake", "job-1"]);
});

it("does not settle the next invocation with a terminal frame delivered before it returned", () => {
	const { session, emit } = setup();
	const start: AgentEvent = { type: "tool_execution_start", toolCallId: "task-1", toolName: "task", args: {} };
	emit(
		taskEnd("running"),
		start,
		taskUpdate("completed"),
		{ type: "tool_execution_end", toolCallId: "task-1", toolName: "task", result: result("running", "next") },
		{
			type: "tool_execution_update",
			toolCallId: "task-1",
			toolName: "task",
			args: {},
			partialResult: result("completed", "next"),
		},
	);
	const recorded = session.sessionManager
		.getEntries()
		.flatMap(entry => backgroundJobIds(jobResultOf(entry)?.result.details));
	expect(recorded).toEqual(["job-1", "next"]);
});

it("keeps an early final frame when the previous job repeats its completion on the reused ID", () => {
	const { session, emit } = setup();
	emit(
		taskEnd("running"),
		{ type: "tool_execution_start", toolCallId: "task-1", toolName: "task", args: {} },
		taskUpdate("completed"),
		taskUpdate("completed"),
		{
			type: "tool_execution_update",
			toolCallId: "task-1",
			toolName: "task",
			args: {},
			partialResult: result("completed", "next"),
		},
		{ type: "tool_execution_end", toolCallId: "task-1", toolName: "task", result: result("running", "next") },
	);
	expect(
		session.sessionManager.getEntries().flatMap(entry => backgroundJobIds(jobResultOf(entry)?.result.details)),
	).toEqual(["job-1", "next"]);
});

it("does not replace the current job's progress with an earlier agent's wake", () => {
	const { session, emit } = setup();
	emit(
		taskEnd("running"),
		{ type: "tool_execution_end", toolCallId: "task-1", toolName: "task", result: result("running", "next") },
		{
			type: "tool_execution_update",
			toolCallId: "task-1",
			toolName: "task",
			args: {},
			partialResult: result("running", "next"),
		},
		taskUpdate("completed"),
		{
			type: "tool_execution_update",
			toolCallId: "task-1",
			toolName: "task",
			args: {},
			partialResult: {
				...result("running"),
				details: { async: { state: "running", jobId: "wake", jobIds: ["job-1"] } },
			},
		},
	);
	expect(session.activeToolExecutionUpdates().flatMap(event => backgroundJobIds(event.partialResult.details))).toEqual(
		["next"],
	);
});
