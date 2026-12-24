import { expect, it, spyOn } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// A broken request trace threw in message_end bookkeeping, and the reply was neither saved nor
// delivered: JSON output showed the error turn's message_start with no message_end.
it("saves and delivers a reply whose message_end bookkeeping throws", async () => {
	const authStorage = await AuthStorage.create(":memory:");
	using _authCleanup = { [Symbol.dispose]: () => authStorage.close() };
	authStorage.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	const mock = createMockModel({ responses: [{ content: ["done"] }] });
	const sessionManager = SessionManager.inMemory();
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
			convertToLlm,
		}),
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
		modelRegistry: new ModelRegistry(authStorage, undefined, { settings: Settings.isolated() }),
	});
	await using _sessionCleanup = { [Symbol.asyncDispose]: () => session.dispose() };
	spyOn(session.requests, "finish").mockImplementation(() => {
		throw new TypeError("trace.end is not a function");
	});
	const delivered: AgentSessionEvent[] = [];
	session.subscribe(event => {
		if (event.type === "message_end" && event.message.role === "assistant") delivered.push(event);
	});

	await session.prompt("go");

	expect(delivered).toMatchObject([{ message: { stopReason: "stop", content: [{ type: "text", text: "done" }] } }]);
	const saved = sessionManager
		.getBranch()
		.filter(entry => entry.type === "message" && entry.message.role === "assistant");
	expect(saved).toHaveLength(1);
});
