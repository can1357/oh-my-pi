import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

describe("SessionManager.appendCustomEntry", () => {
	it("chains custom entries in the tree but keeps them out of the LLM context", () => {
		const session = SessionManager.inMemory();
		const msgId = session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		const customId = session.appendCustomEntry("my_hook", { foo: "bar" });
		const items = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] }];
		const payload = { type: "openaiResponsesHistory" as const, provider: "openai", items };
		const msg2Id = session.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "hi" }],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5-mini",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			providerPayload: payload,
			timestamp: 2,
		});

		expect(session.getEntry(customId)).toMatchObject({
			customType: "my_hook",
			data: { foo: "bar" },
			parentId: msgId,
		});
		expect(session.getBranch().map(e => e.id)).toEqual([msgId, customId, msg2Id]);
		const { messages } = session.buildSessionContext();
		expect(messages.map(m => m.role)).toEqual(["user", "assistant"]);
		expect(messages[1]).toMatchObject({ providerPayload: payload });
	});
});
