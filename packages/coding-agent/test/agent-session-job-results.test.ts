/**
 * A backgrounded call's persisted result is its job's "running" start, so the session records the job's
 * settled frame: transcripts rebuilt from the session show the call's final output and the files it
 * changed. A job that outlives its conversation (`/new`) records nothing in the next one.
 */
import { expect, it } from "bun:test";
import type { AgentEvent } from "@oh-my-pi/pi-agent-core";
import { jobResults } from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();

const frame = {
	content: [{ type: "text", text: "Generated 1 file." }],
	details: {
		async: { state: "completed", jobId: "bash-1", type: "bash" },
		exitCode: 0,
		changes: [
			{
				tool: "write",
				mode: "execute",
				exitCode: 0,
				args: { path: "/repo/notes.txt", content: "hello\n" },
				inner: { resolvedPath: "/repo/notes.txt" },
			},
		],
	},
};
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
	partialResult: frame,
});

function setup() {
	const { session } = h.create({ settings: {}, agentId: "Main" });
	const emit = (...events: AgentEvent[]) => {
		for (const event of events) session.agent.emitExternalEvent(event);
	};
	const recorded = () => [...jobResults(session.sessionManager.getEntries()).values()];
	return { session, emit, recorded };
}

const expected = { toolCallId: "call-1", toolName: "bash", result: { ...frame, isError: false } };

it("records a job's last frame once it settles after its call returned", () => {
	const { emit, recorded } = setup();
	emit(returned("call-1"));
	expect(recorded()).toEqual([]);
	emit(settled("call-1"));
	expect(recorded()).toEqual([expected]);
});

it("records a job's last frame when it settled before its call returned", () => {
	const { emit, recorded } = setup();
	emit(settled("call-1"), returned("call-1"));
	expect(recorded()).toEqual([expected]);
});

it("records nothing for a job of a conversation the session left", async () => {
	const { session, emit, recorded } = setup();
	emit(returned("call-1"));
	expect(await session.newSession()).toBe(true);
	emit(settled("call-1"));
	expect(recorded()).toEqual([]);
});
