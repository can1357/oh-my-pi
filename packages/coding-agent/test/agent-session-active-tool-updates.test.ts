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

it.each(["before", "after", "twice", "unrelated", "revived"])("journals the last mixed task outcome (%s)", order => {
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
	if (order === "revived") {
		emit({
			type: "tool_execution_end",
			toolCallId: "task-1",
			toolName: "task",
			result: {
				...result("running"),
				details: { async: { state: "running", jobId: "job-1", jobIds: ["job-1", "wake"] } },
			},
		});
		emit(taskUpdate("completed"));
	} else emit(taskEnd("running"));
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

it.each(["before start", "during", "after"])(
	"keeps foreground progress when an old job ends %s the replacement",
	order => {
		const { session, emit, cachedIds } = setup();
		const call = { toolCallId: "reuse", toolName: "bash" };
		const output = { content: [{ type: "text" as const, text: "foreground" }], details: {} };
		const complete: AgentEvent = {
			type: "tool_execution_update",
			...call,
			args: {},
			partialResult: result("completed"),
		};
		emit({ type: "tool_execution_end", ...call, result: result("running") });
		if (order === "before start") emit(complete);
		emit(
			{ type: "tool_execution_start", ...call, args: {} },
			{ type: "tool_execution_update", ...call, args: {}, partialResult: output },
		);
		if (order !== "after") emit(complete, complete);
		expect(session.activeToolExecutionUpdates().map(e => e.partialResult)).toEqual([output]);
		emit({ type: "tool_execution_end", ...call, result: output });
		if (order === "after") emit(complete);
		emit(complete);
		expect(cachedIds()).toEqual([]);
		expect(
			session.sessionManager.getEntries().flatMap(e => backgroundJobIds(jobResultOf(e)?.result.details)),
		).toEqual(["job-1"]);
	},
);

it.each(["early", "late", "returned", "reset"])(
	"records each revived task outcome only in its owning session (%s)",
	async order => {
		const { session, emit } = setup();
		emit({ type: "tool_execution_start", toolCallId: "task-1", toolName: "task", args: {} });
		if (order === "early") emit(taskUpdate("completed"));
		emit(taskEnd(order === "returned" ? "completed" : "running"));
		if (order === "reset") expect(await session.newSession()).toBe(true);
		if (order === "late" || order === "reset") emit(taskUpdate("completed"));
		const observed: string[] = [];
		session.subscribe(event => {
			if (event.type === "tool_execution_update" && event.partialResult.details.async.state !== "running")
				observed.push(event.partialResult.details.async.jobId);
		});
		for (const jobId of ["wake-1", "wake-2"]) {
			const update = (state: State): AgentEvent => ({
				type: "tool_execution_update",
				toolName: "task",
				toolCallId: "task-1",
				args: {},
				partialResult: { ...result(state), details: { async: { state, jobId, jobIds: ["job-1"], type: "task" } } },
			});
			emit(update("running"), update("running"), taskUpdate("completed"), update("failed"), update("failed"));
		}
		const jobs = session.sessionManager.getEntries().flatMap(entry => {
			const job = jobResultOf(entry);
			return job ? [backgroundJobIds(job.result.details)[0]] : [];
		});
		expect(jobs).toEqual(
			order === "reset" ? [] : order === "returned" ? ["wake-1", "wake-2"] : ["job-1", "wake-1", "wake-2"],
		);
		if (order !== "reset") expect(observed).toEqual(["wake-1", "wake-2"]);
	},
);

it.each(["wake", "job-1"])("records wake %s that starts after the completed result was built", wake => {
	const { session, emit } = setup();
	const frame = (state: State): Extract<AgentEvent, { type: "tool_execution_update" }> => ({
		type: "tool_execution_update",
		toolCallId: "task-1",
		toolName: "task",
		args: {},
		partialResult: {
			...result(state),
			details: {
				async: { state, jobId: wake, ...(wake === "job-1" ? { wakeRevision: 1 } : { jobIds: ["job-1"] }) },
			},
		},
	});
	emit({ type: "tool_execution_start", toolCallId: "task-1", toolName: "task", args: {} });
	emit(taskUpdate("completed"), frame("running"), taskEnd("completed"));
	expect(session.activeToolExecutionUpdates()).toEqual([frame("running")]);
	emit(frame("failed"), frame("failed"));
	expect(session.activeToolExecutionUpdates()).toEqual([frame("failed")]);
	expect(
		session.sessionManager.getEntries().flatMap(entry => {
			const job = jobResultOf(entry);
			return job ? [backgroundJobIds(job.result.details)[0]] : [];
		}),
	).toEqual([wake]);
});

it.each(["running", "completed"] as const)(
	"does not mask inline results with ordinary progress before a %s return",
	state => {
		const { session, emit } = setup();
		emit(
			{ type: "tool_execution_start", toolCallId: "task-1", toolName: "task", args: {} },
			taskUpdate("running"),
			taskEnd(state),
		);
		expect(session.activeToolExecutionUpdates()).toEqual([]);
		expect(session.sessionManager.getEntries().some(entry => jobResultOf(entry))).toBe(false);
	},
);

it.each(["older", "equal", "newer", "unrelated"])("compares wake updates to the returned batch (%s)", order => {
	const { session, emit } = setup();
	const call = { toolCallId: "task-1", toolName: "task", args: {} };
	const pending: AgentEvent = {
		...call,
		type: "tool_execution_update",
		partialResult: {
			...result("running"),
			details: {
				async: {
					state: "running",
					jobId: "wake",
					jobIds: order === "unrelated" ? ["other"] : ["job-1", "job-2"],
					wakeRevision: order === "older" ? 1 : order === "equal" ? 2 : 3,
				},
			},
		},
	};
	emit({ ...call, type: "tool_execution_start" }, pending, {
		...call,
		type: "tool_execution_end",
		result: {
			...result("running"),
			details: {
				async: { state: "running", jobId: "job-1", jobIds: ["job-1", "job-2"], wakeRevision: 2 },
				results: [{ id: "Scout" }],
			},
		},
	});
	expect(session.activeToolExecutionUpdates()).toEqual(order === "newer" ? [pending] : []);
});

it("keeps a wake failure that arrived while an extension held the completed return", () => {
	const { session, emit } = setup();
	const frame = (state: State, wakeRevision: number): AgentEvent => ({
		type: "tool_execution_update",
		toolName: "task",
		toolCallId: "task-1",
		args: {},
		partialResult: { ...result(state), details: { async: { state, jobId: "job-1", wakeRevision } } },
	});
	emit(
		{ type: "tool_execution_start", toolCallId: "task-1", toolName: "task", args: {} },
		taskUpdate("completed"),
		frame("running", 1),
		frame("failed", 2),
		taskEnd("completed"),
		frame("failed", 2),
	);
	const jobs = session.sessionManager.getEntries().flatMap(entry => jobResultOf(entry) ?? []);
	expect(jobs).toHaveLength(1);
	expect(jobs[0].result.content).toEqual(result("failed").content);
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
