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

// A field the line drops (`jsonlEvents`) makes the walk rebuild the object from the fields it read. Guard on the
// explicit-stack writer: each getter is read once, so the rebuilt copy holds the answer `JSON.stringify` wrote.
it("writes a getter's first answer into an entry the walk rebuilds", async () => {
	const storage = new MemorySessionStorage();
	const session = SessionManager.create("/work", "/sessions", storage);
	session.appendMessage({ role: "user", content: "count", timestamp: 1 });
	session.appendMessage(makeAssistantMessage());
	let reads = 0;
	session.appendCustomEntry("counter", {
		get a() {
			return ++reads;
		},
		jsonlEvents: [],
	});
	await session.flush();

	const sessionFile = session.getSessionFile();
	if (!sessionFile) throw new Error("Expected a session file");
	const lines = Bun.JSONL.parse(storage.readTextSync(sessionFile)) as Array<Record<string, unknown>>;
	const custom = lines.find(line => line.type === "custom");

	expect(custom?.data).toEqual({ a: 1 });
});
