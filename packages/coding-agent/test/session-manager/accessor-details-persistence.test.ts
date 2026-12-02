import { expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { makeAssistantMessage } from "./helpers";

// Firecrawl `SearchData` carries a non-enumerable `data` getter that throws; JSON.stringify never reads it and neither may persistence.
it("persists tool result details with a throwing hidden getter, and every later entry", async () => {
	const details = { web: [{ url: "https://example.com", title: "Example" }] };
	Object.defineProperty(details, "data", {
		get() {
			throw new Error("SearchData has no '.data'");
		},
	});
	const storage = new MemorySessionStorage();
	const session = SessionManager.create("/work", "/sessions", storage);
	session.appendMessage({ role: "user", content: "search", timestamp: 1 });
	session.appendMessage(makeAssistantMessage());
	session.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "firecrawl_search",
		content: [{ type: "text", text: "results" }],
		details,
		isError: false,
		timestamp: 2,
	});
	session.appendMessage({ role: "user", content: "after the search", timestamp: 3 });
	await session.flush();

	const messages = storage
		.readTextSync(session.getSessionFile()!)
		.trim()
		.split("\n")
		.map(line => JSON.parse(line))
		.filter(line => line.type === "message")
		.map(line => line.message);
	expect(messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult", "user"]);
	expect(messages[2].details).toEqual({ web: [{ url: "https://example.com", title: "Example" }] });
});
