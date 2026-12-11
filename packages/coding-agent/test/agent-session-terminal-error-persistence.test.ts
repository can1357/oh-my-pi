import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness({ mock: "test-key" });
const failingTool: AgentTool = {
	name: "boom",
	label: "Boom",
	description: "Always fails",
	parameters: type({ value: type("string") }),
	execute: async () => ({ content: [{ type: "text", text: "invalid javascript" }], isError: true }),
};

/** Run one prompt against scripted `responses`; returns the persisted error turns and any retry events. */
async function run(responses: MockResponse[]) {
	const model = createMockModel({ responses });
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.path());
	const { session } = h.create({
		model,
		streamFn: model.stream,
		tools: [failingTool],
		toolRegistry: new Map([[failingTool.name, failingTool]]),
		settings: { "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false, "todo.reminders": false },
		defaultRole: true,
		sessionManager,
	});
	const retryEvents: string[] = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_start" || event.type === "auto_retry_end") retryEvents.push(event.type);
	});
	await session.prompt("go");
	await session.waitForIdle();
	const errorTurns = sessionManager
		.getEntries()
		.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error"
				? [(entry.message as AssistantMessage).errorMessage]
				: [],
		);
	return { errorTurns, retryEvents };
}

it.each([
	// #6249: a non-retriable error on the continuation after a failed tool result used to drop
	// the empty error turn, so the JSONL stopped at the tool result with no record of why.
	{
		label: "an empty error turn ending the run after a failed tool result",
		responses: [
			{
				content: [{ type: "toolCall", id: "call-1", name: "boom", arguments: { value: "x" } }],
				stopReason: "toolUse",
			},
			{ content: [], stopReason: "error", errorMessage: "provider rejected the continuation" },
		],
		error: "provider rejected the continuation",
	},
	{
		label: "an immediate empty error turn, without a phantom retry",
		responses: [{ content: [], stopReason: "error", errorMessage: "hard provider failure" }],
		error: "hard provider failure",
	},
	// Substantive text keeps the turn via the normal path: one persisted copy, not two.
	{
		label: "an error turn that carried real text exactly once",
		responses: [
			{ content: [{ type: "text", text: "partial answer" }], stopReason: "error", errorMessage: "stream cut" },
		],
		error: "stream cut",
	},
] satisfies Array<{ label: string; responses: MockResponse[]; error: string }>)(
	"persists $label",
	async ({ responses, error }) => {
		const { errorTurns, retryEvents } = await run(responses);
		expect(errorTurns).toEqual([error]);
		expect(retryEvents).toEqual([]);
	},
);
