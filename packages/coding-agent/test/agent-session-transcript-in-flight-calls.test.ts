import { expect, it } from "bun:test";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, stubTool, useSessionHarness } from "./helpers/agent-session-9";

/**
 * A transcript rebuild while the viewed session streams (switching between a subagent and
 * main mid-turn) keeps only the running turn's unanswered tool calls; an abandoned call
 * from an earlier turn must not come back as an active card.
 */
const h = useSessionHarness();

const transcriptToolCallIds = (session: AgentSession, keepInFlightToolCalls: boolean) =>
	session
		.buildTranscriptSessionContext({ keepInFlightToolCalls })
		.messages.flatMap(message =>
			message.role === "assistant"
				? message.content.flatMap(block => (block.type === "toolCall" ? [block.id] : []))
				: [],
		);

function setup() {
	const mock = createMockModel({
		provider: "anthropic",
		responses: [{ content: [{ type: "toolCall", id: "live", name: "probe", arguments: {} }] }, { content: ["done"] }],
	});
	const history: Message[] = [
		{ role: "user", content: [{ type: "text", text: "wait for the job" }], timestamp: 1 },
		assistantMessage(mock, [{ type: "toolCall", id: "abandoned", name: "probe", arguments: {} }]),
	];
	const sessionManager = SessionManager.inMemory(h.dir.path());
	for (const message of history) sessionManager.appendMessage(message);
	const duringRequest: string[][] = [];
	const duringTool: string[][] = [];
	// Rebuilds the transcript while its own call is executing.
	const probe = stubTool("probe", async () => {
		duringTool.push(transcriptToolCallIds(session, true), transcriptToolCallIds(session, false));
		return { content: [{ type: "text", text: "ok" }], details: {} };
	});
	const session: AgentSession = h.create({
		model: mock,
		messages: history,
		systemPrompt: [],
		tools: [probe],
		toolRegistry: new Map([[probe.name, probe]]),
		streamFn: (model, context, options) => {
			duringRequest.push(transcriptToolCallIds(session, true));
			return mock.stream(model, context, options);
		},
		settings: { "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false },
		sessionManager,
	}).session;
	return { session, duringRequest, duringTool };
}

it("keeps the in-flight call and strips an abandoned call from an earlier turn", async () => {
	const { session, duringRequest, duringTool } = setup();
	await session.prompt("continue");
	expect(duringRequest[0]).toEqual([]);
	expect(duringTool).toEqual([["live"], []]);
});

it("strips the abandoned call while a turn started by a custom message awaits its first reply", async () => {
	const { session, duringRequest } = setup();
	await session.promptCustomMessage({ customType: "continue-note", content: "continue", display: true });
	expect(duringRequest[0]).toEqual([]);
});

it("keeps a resumed tail call live while it executes without a new assistant message", async () => {
	const { session, duringTool } = setup();
	// Continuing from an assistant tail (as retry does after stripping a failed tool batch)
	// executes that turn's call without emitting a new message_end.
	await session.agent.continue();
	expect(duringTool[0]).toEqual(["abandoned"]);
});
