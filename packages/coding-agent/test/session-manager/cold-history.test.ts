import { afterEach, expect, it } from "bun:test";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { COLLECT_DEADLINE_MS, collected } from "../helpers/gc";
import { makeAssistantMessage } from "./helpers";

const managers: SessionManager[] = [];

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.close();
});

function toolResult(id: string, output: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: output }],
		details: { trace: { history: Array.from({ length: 400 }, (_, seq) => ({ seq, kind: "RunStart" })) } },
		isError: false,
		timestamp: 2,
	};
}

/** A file-backed session whose first tool result falls behind a compaction's kept point; returns that result's entry id. */
function compactedSession(dir: TempDir) {
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	manager.appendMessage({ role: "user", content: "run it", timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	const old = toolResult("old", "x".repeat(20_000));
	const oldId = manager.appendMessage(old);
	const contentRef = new WeakRef(old.content);
	const detailsRef = new WeakRef(detailsOf(manager, oldId));
	convertToLlm([old]);
	const keptId = manager.appendMessage({ role: "user", content: "next", timestamp: 3 });
	manager.appendMessage(makeAssistantMessage());
	manager.appendCompaction("summary", undefined, keptId, 1000);
	return { manager, oldId, contentRef, detailsRef };
}

function detailsOf(manager: SessionManager, id: string): Record<string, unknown> {
	const entry = manager.getEntry(id);
	const details = entry?.type === "message" && entry.message.role === "toolResult" ? entry.message.details : undefined;
	if (!isRecord(details)) throw new Error(`${id} has no tool result details`);
	return details;
}

function messageJson(manager: SessionManager, id: string): string {
	const entry = manager.getEntry(id);
	if (entry?.type !== "message") throw new Error(`${id} is not a message`);
	return JSON.stringify(entry.message);
}

it(
	"releases a compacted-away tool result from memory while it reads and persists unchanged",
	async () => {
		using dir = TempDir.createSync("omp-cold-history-");
		const original = JSON.stringify(toolResult("old", "x".repeat(20_000)));
		const { manager, oldId, contentRef, detailsRef } = compactedSession(dir);

		expect(await collected(contentRef, COLLECT_DEADLINE_MS)).toBe(true);
		expect(await collected(detailsRef, COLLECT_DEADLINE_MS)).toBe(true);
		await manager.rewriteEntries();
		expect(messageJson(manager, oldId)).toBe(original);

		const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
		managers.push(reopened);
		expect(messageJson(reopened, oldId)).toBe(original);
	},
	2 * COLLECT_DEADLINE_MS + 5_000,
);

it("persists an in-place edit of a compacted-away tool result", async () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const { manager, oldId } = compactedSession(dir);

	detailsOf(manager, oldId).note = "edited";
	await manager.rewriteEntries();

	const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
	managers.push(reopened);
	expect(detailsOf(reopened, oldId)).toMatchObject({ note: "edited" });
});
