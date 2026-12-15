/**
 * Regression test for issue #10023: a snapcompact archive of a small slice can cost MORE tokens than its text.
 * A result whose projected local context (recomputed from the live messages, not the provider-only
 * `preparation.tokensBefore`) is not smaller than before MUST be rejected before it is persisted.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { rejectionOf } from "./helpers/rejection";
import {
	archiveResult,
	assistant,
	compactions,
	endTurn,
	frames,
	latestArchive,
	pinnedModel,
	stubSummary,
	useSnapcompactSessions,
} from "./helpers/t-agent-session-6";

const HAIKU45 = pinnedModel("anthropic", "claude-haiku-4-5");
const HAIKU = pinnedModel("anthropic", "claude-haiku-5-5", 100_000);
const NO_REDUCTION = "snapcompact would not reduce context";
const SNAPCOMPACT_ONLY = {
	"compaction.methodOrder": ["snapcompact"],
	"compaction.autoContinue": false,
	"compaction.asyncEnabled": false,
	// Force nearly everything into the summarized region so the archive dominates the projection.
	"compaction.keepRecentTokens": 1,
};

const harness = useSnapcompactSessions();
const mockStream = () => createMockModel({ responses: [{ content: ["Done"] }] }).stream;

function user(text: string, timestamp = Date.now()): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp };
}

/** A short conversation: the archive's frame overhead must dwarf it, so the guard fires on real growth. */
function shortSession(): AgentSession {
	const sessionManager = SessionManager.inMemory();
	const seed: Message[] = [
		user("first question"),
		assistant(HAIKU45, "first answer", 20, 10),
		user("second question"),
		assistant(HAIKU45, "second answer", 20, 10),
		user("third question"),
	];
	for (const message of seed) sessionManager.appendMessage(message);
	const session = harness.create(HAIKU45, SNAPCOMPACT_ONLY, {
		sessionManager,
		messages: seed,
		streamFn: mockStream(),
	});
	// Three frames, far more than the handful of summarized tokens. The result's provider-only
	// tokensBefore (100k) is large to prove the guard does NOT key on it (imported sessions report 0).
	vi.spyOn(snapcompact, "compact").mockResolvedValue(archiveResult(sessionManager.getBranch().at(-1)!.id, 3));
	return session;
}

/** A 100k-window session with a 40% soft-compaction trigger; under testEnv byteEstimate 4 chars = 1 token. */
function haikuSession(seed: Message[] = []): AgentSession {
	const sessionManager = SessionManager.inMemory();
	for (const message of seed) sessionManager.appendMessage(message);
	const settings = {
		"compaction.methodOrder": ["soft"],
		"compaction.thresholdPercent": 40,
		"compaction.thresholdTokens": -1,
		"compaction.keepRecentTokens": 20_000,
		"compaction.reserveTokens": 16_384,
		"compaction.autoContinue": false,
		"compaction.asyncEnabled": false,
	};
	return harness.create(HAIKU, settings, { sessionManager, messages: seed });
}

describe("AgentSession snapcompact no-reduction guard", () => {
	it("rejects a snapcompact result whose frame overhead exceeds the archived text, manually or automatically", async () => {
		const session = shortSession();
		await expect(session.compact(undefined, { mode: "snapcompact" })).rejects.toThrow(NO_REDUCTION);
		expect(snapcompact.compact).toHaveBeenCalledTimes(1);
		expect(compactions(session)).toHaveLength(0);

		// Automatic: a large pending prompt triggers pre-prompt compaction, which rejects the same result.
		const errors: (string | undefined)[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end" && event.action === "snapcompact") errors.push(event.errorMessage);
		});
		await session.prompt("pending ".repeat(190_000));
		expect(errors.some(error => error?.includes("would not reduce context"))).toBe(true);
		expect(compactions(session)).toHaveLength(0);
	});

	it("rejects non-shrinking soft auto-compactions instead of committing tokensAfter >= tokensBefore", async () => {
		const session = haikuSession([
			user("abcd".repeat(28_000), 1),
			{ ...assistant(HAIKU, "abcd".repeat(28_000), 28_000, 28_000), timestamp: 2 },
			user("abcd".repeat(10_000), 3),
		]);
		// A bloated 70,000-token summary: the kept tail (capped under 0.8 × the 40k trigger) keeps only the
		// 6,000-token trigger turn, so post-compaction (76,000) exceeds pre-compaction (72,000).
		stubSummary("abcd".repeat(70_000));
		const ends: { result?: unknown; errorMessage?: string }[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") ends.push(event);
		});
		await endTurn(session, { ...assistant(HAIKU, "abcd".repeat(6_000), 66_000, 6_000), timestamp: 4 });

		expect(ends[0].result).toBeUndefined();
		expect(ends[0].errorMessage).toContain("would not reduce context");
		expect(compactions(session)).toHaveLength(0);
	});

	it("compacts a 100k-window session at its configured 40% trigger and lands the result in the recovery band", async () => {
		const session = haikuSession();
		const summarize = stubSummary("concise summary of earlier turns");
		// Turns grow 18k -> 36k -> 54k against the 40k trigger: only turn 3 compacts, and the capped kept
		// tail lands the result under 0.8 × 40k instead of compacting again at once.
		for (const [idx, total] of [18_000, 36_000, 54_000].entries()) {
			expect(summarize).not.toHaveBeenCalled();
			const reply = { ...assistant(HAIKU, "abc".repeat(4_000), total - 9_000, 9_000), timestamp: idx * 2 + 2 };
			session.agent.emitExternalEvent({ type: "message_end", message: user("abc".repeat(4_000), idx * 2 + 1) });
			session.agent.emitExternalEvent({ type: "message_end", message: reply });
			session.agent.emitExternalEvent({ type: "agent_end", messages: [reply] });
			await session.waitForIdle();
		}

		expect(summarize).toHaveBeenCalledTimes(1);
		const [entry, ...rest] = compactions(session);
		expect(rest).toHaveLength(0);
		expect(entry.tokensAfter!).toBeLessThan(entry.tokensBefore);
		expect(entry.tokensAfter!).toBeLessThanOrEqual(Math.floor(40_000 * 0.8));
	});
});

describe("AgentSession snapcompact no-reduction guard on a resumed session that already holds an archive", () => {
	const PREVIOUS_FRAMES = 10;
	// Large enough that persistence moves it to the blob store, as it does real frames.
	const persistedFrame = {
		...frames(1)[0],
		data: Buffer.alloc(2_048, 1).toString("base64"),
		font: "8x13",
		variant: "bw",
	};
	const originalAgentDir = getAgentDir();
	let tempDir: TempDir | undefined;

	afterEach(async () => {
		setAgentDir(originalAgentDir);
		// The model registry opened `<agentDir>/models.db`; Windows cannot delete an open database.
		closeModelCache();
		await tempDir?.remove();
	});

	/**
	 * A resumed session whose live context opens with a 10-frame archive (frames as blob references until
	 * read), then a few short turns that a new `frames`-frame archive replaces. `withoutSource` stores the
	 * archive as written before `Archive.text`: frames and text edges, not the source text a new archive
	 * re-renders from. `thresholdTokens` sets the automatic compaction trigger.
	 */
	async function archivedSession(
		frameCount: number,
		{ withoutSource = false, thresholdTokens }: { withoutSource?: boolean; thresholdTokens?: number } = {},
	): Promise<AgentSession> {
		tempDir = TempDir.createSync("pi-snapcompact-resumed-archive-");
		setAgentDir(path.join(tempDir.path(), "agent"));
		const sessionDir = path.join(tempDir.path(), "sessions");
		const writer = SessionManager.create(tempDir.path(), sessionDir);
		writer.appendMessage(user("first question", 1));
		writer.appendMessage({ ...assistant(HAIKU45, "first answer", 20, 10), timestamp: 2 });
		const keptId = writer.appendMessage(user("second question", 3));
		const previousId = writer.appendCompaction("archived onto frames", "archived", keptId, 100_000, {
			method: "snapcompact",
			preserveData: {
				snapcompact: {
					frames: Array.from({ length: PREVIOUS_FRAMES }, () => persistedFrame),
					totalChars: 40,
					truncatedChars: 0,
					...(withoutSource
						? { textHead: "first question", textTail: "first answer" }
						: { text: "first question first answer" }),
				},
			},
		});
		writer.appendMessage({ ...assistant(HAIKU45, "second answer", 20, 10), timestamp: 4 });
		const lastId = writer.appendMessage(user("third question", 5));
		await writer.flush();
		const sessionFile = writer.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await writer.close();
		const sessionManager = await SessionManager.open(sessionFile, sessionDir, undefined, {
			suppressBreadcrumb: true,
		});
		const resumed = sessionManager.getEntry(previousId);
		const resumedFrame =
			resumed?.type === "compaction" ? snapcompact.getPreservedArchive(resumed.preserveData)?.frames[0] : undefined;
		if (!resumedFrame?.data.startsWith("blob:sha256:")) throw new Error("Expected resumed frames as blob references");

		vi.spyOn(snapcompact, "compact").mockResolvedValue(archiveResult(lastId, frameCount));
		const settings = {
			...SNAPCOMPACT_ONLY,
			...(thresholdTokens === undefined ? {} : { "compaction.thresholdTokens": thresholdTokens }),
		};
		const session = harness.create(HAIKU45, settings, { sessionManager, streamFn: mockStream() });
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		return session;
	}

	/** Frames of the archive committed after the seeded one, if any. */
	function newArchiveFrames(session: AgentSession): number | undefined {
		return compactions(session).length > 1 ? latestArchive(session)?.frames.length : undefined;
	}

	it("commits a manual /compact snapcompact whose archive is smaller than the one it replaces", async () => {
		const session = await archivedSession(6);
		await session.compact(undefined, { mode: "snapcompact" });
		expect(newArchiveFrames(session)).toBe(6);
	});

	it.each([
		{ label: "it outgrows the archive it replaces", frameCount: PREVIOUS_FRAMES + 2, withoutSource: false },
		{ label: "the replaced archive has no source text to re-render", frameCount: 6, withoutSource: true },
	])("rejects a manual /compact snapcompact when $label", async ({ frameCount, withoutSource }) => {
		const session = await archivedSession(frameCount, { withoutSource });
		expect(String(await rejectionOf(session.compact(undefined, { mode: "snapcompact" })))).toContain(NO_REDUCTION);
		expect(newArchiveFrames(session)).toBeUndefined();
	});

	it("does not count unrenderable frames as replaced when a turn crosses the compaction threshold", async () => {
		const session = await archivedSession(6, { withoutSource: true, thresholdTokens: 1_000 });
		await session.prompt("fourth question");
		expect(snapcompact.compact).toHaveBeenCalled();
		expect(newArchiveFrames(session)).toBeUndefined();
	});
});
