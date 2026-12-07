/**
 * A backgrounded call's persisted result is its job's "running" placeholder, so the session records the
 * files the job changed from its settled frame; transcripts rebuilt from the session draw them after the
 * call. A job that outlives its conversation (`/new`) records nothing in the next one.
 */
import { expect, it } from "bun:test";
import type { AgentEvent } from "@oh-my-pi/pi-agent-core";
import { jobFileChanges } from "@oh-my-pi/pi-coding-agent/session/transcript/file-change-calls";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();

const changes = [
	{
		tool: "write",
		mode: "execute",
		exitCode: 0,
		args: { path: "/repo/notes.txt", content: "hello\n" },
		inner: { resolvedPath: "/repo/notes.txt" },
	},
];
const returned = (toolCallId: string): AgentEvent => ({
	type: "tool_execution_end",
	toolCallId,
	toolName: "bash",
	result: { content: [], details: { async: { state: "running", jobId: "bash-1", type: "bash" } } },
});
const settled = (toolCallId: string): AgentEvent => ({
	type: "tool_execution_update",
	toolCallId,
	toolName: "bash",
	args: {},
	partialResult: {
		content: [{ type: "text", text: "done" }],
		details: { async: { state: "completed", jobId: "bash-1", type: "bash" }, exitCode: 0, changes },
	},
});

function setup() {
	const { session } = h.create({ settings: {}, agentId: "Main" });
	const emit = (...events: AgentEvent[]) => {
		for (const event of events) session.agent.emitExternalEvent(event);
	};
	const recorded = () => [...jobFileChanges(session.sessionManager.getEntries()).values()];
	return { session, emit, recorded };
}

it("records what a job changed once it settles after its call returned", () => {
	const { emit, recorded } = setup();
	emit(returned("call-1"));
	expect(recorded()).toEqual([]);
	emit(settled("call-1"));
	expect(recorded()).toEqual([{ toolCallId: "call-1", toolName: "bash", changes }]);
});

it("records what a job changed when it settled before its call returned", () => {
	const { emit, recorded } = setup();
	emit(settled("call-1"), returned("call-1"));
	expect(recorded()).toEqual([{ toolCallId: "call-1", toolName: "bash", changes }]);
});

it("records nothing for a job of a conversation the session left", async () => {
	const { session, emit, recorded } = setup();
	emit(returned("call-1"));
	expect(await session.newSession()).toBe(true);
	emit(settled("call-1"));
	expect(recorded()).toEqual([]);
});
