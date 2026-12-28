import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { writeJsonl } from "../helpers/session-dirs-3";

function writeAssistantSession(dir: string, message: object): Promise<string> {
	const timestamp = new Date().toISOString();
	return writeJsonl(path.join(dir, "session.jsonl"), [
		{ type: "session", version: 3, id: "usage", timestamp, cwd: dir },
		{
			type: "message",
			id: "a1",
			parentId: null,
			timestamp,
			message: { role: "assistant", timestamp: 1, ...message },
		},
	]);
}

function firstUsage(session: SessionManager): AssistantMessage["usage"] | undefined {
	const [message] = session.buildSessionContext().messages;
	return message?.role === "assistant" ? message.usage : undefined;
}

const loaders: [string, (file: string, dir: string) => Promise<SessionManager>][] = [
	["open", (file, dir) => SessionManager.open(file, dir)],
	["forkFrom", (file, dir) => SessionManager.forkFrom(file, dir, path.join(dir, "forks"))],
];

// Context usage and the request builder parse the model id of past turns.
it.each(loaders)("%s loads an assistant message persisted without a model as unknown", async (_name, load) => {
	using tempDir = TempDir.createSync("pi-missing-model-");
	const usage = {
		input: 1,
		output: 2,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 3,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const file = await writeAssistantSession(tempDir.path(), { content: [{ type: "text", text: "hi" }], usage });
	const session = await load(file, tempDir.path());
	expect(session.buildSessionContext().messages).toMatchObject([{ model: "unknown", usage }]);
});

describe("assistant messages persisted without usage", () => {
	it.each(loaders)("%s loads them as zero usage instead of crashing the transcript", async (_name, load) => {
		using tempDir = TempDir.createSync("pi-missing-usage-");
		const file = await writeAssistantSession(tempDir.path(), { content: [{ type: "text", text: "hi" }] });
		const session = await load(file, tempDir.path());
		expect(firstUsage(session)?.cacheRead).toBe(0);
		expect(session.getUsageStatistics().cost).toBe(0);
	});

	it("records them as zero usage when appended live", () => {
		const session = SessionManager.inMemory();
		session.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "hi" }],
			timestamp: 1,
		} as unknown as AssistantMessage);
		expect(firstUsage(session)?.totalTokens).toBe(0);
		expect(session.getUsageStatistics().cost).toBe(0);
	});

	it("loads partial token usage without inventing a charge", async () => {
		using tempDir = TempDir.createSync("pi-partial-usage-");
		const file = await writeAssistantSession(tempDir.path(), {
			content: [{ type: "text", text: "hi" }],
			model: "qq",
			provider: "qq",
			usage: { input: 1, output: 2 },
			stopReason: "stop",
		});
		const session = await SessionManager.open(file, tempDir.path());
		expect(firstUsage(session)?.totalTokens).toBe(3);
		expect(session.getUsageStatistics()).toMatchObject({ input: 1, output: 2, cost: 0 });
	});
});
