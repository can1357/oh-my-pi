import { describe, expect, it, spyOn } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

const SESSION_DIR = "/sessions/status-proj";
const line = (obj: unknown) => `${JSON.stringify(obj)}\n`;
const header = (id: string, title?: string) =>
	line({ type: "session", version: 3, id, cwd: "/proj", title, timestamp: new Date().toISOString() });

let nextEntryId = 0;
const msg = (message: unknown) =>
	line({ type: "message", id: `e${++nextEntryId}`, parentId: null, timestamp: new Date().toISOString(), message });
const user = (text: string) => msg({ role: "user", content: text });
const assistant = (stopReason: string, content: unknown[]) =>
	msg({ role: "assistant", provider: "anthropic", model: "m", stopReason, content });
const textBlock = (text: string) => ({ type: "text", text });
const toolCallBlock = { type: "toolCall", id: "t1", name: "read", arguments: {} };
const imageBlock = { type: "image", data: "a".repeat(8_000), mimeType: "image/png" };
const bigImage = `data:image/png;base64,${"a".repeat(5000)}`;
const recall = line({ type: "custom", customType: "memory_recall", data: "r".repeat(8_000) });

/** Fresh in-memory store with one session file per id (header prepended unless the body starts with one). */
function seed(files: Record<string, string>): MemorySessionStorage {
	const storage = new MemorySessionStorage();
	for (const id in files) {
		const body = files[id];
		storage.writeTextSync(
			`${SESSION_DIR}/${id}.jsonl`,
			body.startsWith('{"type":"session"') ? body : header(id) + body,
		);
	}
	return storage;
}

const list = (storage: MemorySessionStorage) => SessionManager.list("/proj", SESSION_DIR, storage);

describe("SessionManager.list session status (tail derivation)", () => {
	it("classifies each terminal-entry shape from the session tail", async () => {
		const toolTurn = user("go") + assistant("toolUse", [toolCallBlock]);
		const storage = seed({
			complete: user("hi") + assistant("stop", [textBlock("all done")]),
			"interrupted-tooluse": toolTurn,
			"interrupted-toolresult":
				toolTurn + msg({ role: "toolResult", toolCallId: "t1", toolName: "read", content: [textBlock("ok")] }),
			aborted: user("go") + assistant("aborted", [{ type: "thinking", thinking: "x" }]),
			error: user("go") + assistant("error", []),
			pending: user("still waiting for a reply"),
			// `stop` with an unanswered tool call: the loop was cut off before running it.
			"stop-with-pending-tool": user("go") + assistant("stop", [toolCallBlock]),
			// The final message exceeds the 32 KiB tail window, so only an unparseable fragment is
			// captured: report 'unknown', never a wrong status.
			"huge-complete": toolTurn + assistant("stop", [textBlock("x".repeat(40_000))]),
		});

		expect(Object.fromEntries((await list(storage)).map(s => [s.id, s.status]))).toEqual({
			complete: "complete",
			"interrupted-tooluse": "interrupted",
			"interrupted-toolresult": "interrupted",
			aborted: "aborted",
			error: "error",
			pending: "pending",
			"stop-with-pending-tool": "interrupted",
			"huge-complete": "unknown",
		});
	});

	it("elides untitled 0-turn stubs from the picker but keeps sessions with a title, prompt, or late reply", async () => {
		const gapAssistant = assistant("stop", [textBlock("b".repeat(40_000))]);
		const storage = seed({
			"header-only": "",
			"titled-empty": header("titled-empty", "Named stub"),
			"named-user-only": user("typed prompt"),
			"unanswered-after-recall": recall + user("still waiting"),
			// First assistant turn starts past the prefix window.
			"late-assistant": user(bigImage) + assistant("stop", [textBlock("answered")]),
			"mid-assistant-pending": user(bigImage) + assistant("stop", [textBlock("answered")]) + user("follow-up"),
			// Only assistant record fits in neither window.
			"middle-gap-assistant": msg({ role: "user", content: [imageBlock] }) + gapAssistant,
			// Same gap record, serialized with valid JSON whitespace.
			"gap-whitespace":
				line({ role: "user", content: [imageBlock] }) +
				gapAssistant.replace('"type":', '"type" :').replace('"role":', '"role" :'),
		});

		const picker = await SessionManager.listForPicker("/proj", SESSION_DIR, storage);
		expect((await picker.complete).map(s => s.id).sort()).toEqual([
			"gap-whitespace",
			"late-assistant",
			"mid-assistant-pending",
			"middle-gap-assistant",
			"named-user-only",
			"titled-empty",
			"unanswered-after-recall",
		]);
		expect((await list(storage)).map(s => s.id)).toContain("header-only");
	});
});

describe("SessionManager.list first prompt past the prefix window", () => {
	it("previews and searches the first prompt with text, wherever the windows missed it", async () => {
		const skill = line({
			type: "custom_message",
			customType: "skill-prompt",
			content: "/skill:docs",
			display: false,
		});
		const storage = seed({
			"after-recall": recall + user("Find the deployment runbook"),
			"after-skill-reply":
				skill + assistant("stop", [textBlock("done")]) + recall + user("Now update the changelog"),
			"after-image-only": msg({ role: "user", content: [imageBlock] }) + user("Explain this diagram"),
			"huge-prompt": user("p".repeat(200_000)),
			"true-gap":
				recall + user("the first prompt") + line({ type: "custom", data: "x".repeat(40_000) }) + user("later"),
		});
		const scans = spyOn(storage, "scanLines");
		const byId = new Map((await list(storage)).map(s => [s.id, s]));
		// If the tail holds the entire transcript there is no gap to read again.
		expect(scans.mock.calls.map(([file]) => file).sort()).toEqual([
			`${SESSION_DIR}/huge-prompt.jsonl`,
			`${SESSION_DIR}/true-gap.jsonl`,
		]);
		expect(byId.get("true-gap")?.firstMessage).toBe("the first prompt");
		expect(byId.get("after-recall")?.firstMessage).toBe("Find the deployment runbook");
		expect(byId.get("after-recall")?.allMessagesText).toBe("Find the deployment runbook");
		expect(byId.get("after-skill-reply")?.firstMessage).toBe("Now update the changelog");
		// The recovered prompt leads the search text, ahead of the reply the prefix held.
		expect(byId.get("after-skill-reply")?.allMessagesText).toBe("Now update the changelog done");
		expect(byId.get("after-image-only")?.firstMessage).toBe("Explain this diagram");
		expect(byId.get("huge-prompt")?.firstMessage).toBe("p".repeat(4096));
	});
});
