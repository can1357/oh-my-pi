import { expect, it } from "bun:test";
import * as path from "node:path";
import type { Message } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { useTempAgentDir } from "../helpers/session-dirs-3";
import { makeAssistantMessage } from "./helpers";

const NEWEST_SENTINEL = "NEWEST ARCHIVED TURN SENTINEL";
const userMessage = (text: string): Message => ({ role: "user", content: text, timestamp: 1 });

function compact(messages: Message[], previousPreserveData?: Record<string, unknown>) {
	return snapcompact.compact({
		firstKeptEntryId: "kept-1",
		messagesToSummarize: messages,
		turnPrefixMessages: [],
		tokensBefore: 200_000,
		previousSummary: undefined,
		previousPreserveData,
		fileOps: snapcompact.createFileOps(),
	});
}

const dirs = useTempAgentDir("omp-archive-persist-");

it("re-compacts a resumed session from the archive's full source text", async () => {
	const turns = Array.from({ length: 130 }, (_unused, index) =>
		userMessage(`Turn ${index}: ${"archived history that must survive a resume. ".repeat(110)}`),
	);
	const first = await compact([...turns, userMessage(NEWEST_SENTINEL)]);
	const firstArchive = snapcompact.getPreservedArchive(first.preserveData)!;
	expect(firstArchive.text!.length).toBeGreaterThan(600_000);

	const sessionDir = path.join(dirs.cwd, "sessions");
	const session = SessionManager.create(dirs.cwd, sessionDir);
	const anchor = session.appendMessage(userMessage("hello"));
	session.appendMessage(makeAssistantMessage());
	const compactionId = session.appendCompaction(first.summary, undefined, anchor, first.tokensBefore, {
		preserveData: first.preserveData,
	});
	await session.flush();
	await session.close();

	const resumed = await SessionManager.open(session.getSessionFile()!, sessionDir, undefined, {
		suppressBreadcrumb: true,
	});
	const entry = resumed.getEntry(compactionId);
	if (entry?.type !== "compaction") throw new Error("Expected the reloaded compaction entry");
	const second = await compact([userMessage("A short follow-up turn.")], entry.preserveData);
	await resumed.close();

	const secondArchive = snapcompact.getPreservedArchive(second.preserveData)!;
	const source = snapcompact.archiveSourceText(secondArchive)!;
	expect(source).not.toContain("[Session persistence truncated large content]");
	expect(source).toContain(NEWEST_SENTINEL);
	expect(secondArchive.totalChars).toBeGreaterThanOrEqual(firstArchive.totalChars);
}, 30_000);
