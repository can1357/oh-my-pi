import { describe, expect, it } from "bun:test";
import type { Usage } from "@oh-my-pi/pi-catalog/types";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { resolveSessionLeafId } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "../utilities";

const usage = (fields: Partial<Usage> & { total?: number }): Usage => {
	const { total = 0, ...rest } = fields;
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	return { ...zero, totalTokens: 0, cost: { ...zero, total }, ...rest };
};

const modelUsage = {
	purpose: "auto-thinking",
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-haiku-4-5",
	stopReason: "stop",
	usage: usage({ input: 11, output: 2, cacheRead: 3, totalTokens: 16, total: 0.00153 }),
} as const;

const appendUsage = (session: SessionManager, parentId: string | null) =>
	session.appendModelUsage(modelUsage, { sessionId: session.getSessionId(), parentId });

const replicated = { type: "model_usage", timestamp: "2026-10-13T10:00:00.000Z", ...modelUsage } as const;
const ingestUsage = (session: SessionManager, parentId: string, activeLeafId: string) =>
	session.ingestReplicatedEntry({ ...replicated, id: "replicated-usage", parentId, activeLeafId });

/** Session with `owner` → `successor`; late usage attaches to `owner` while `successor` is active. */
const withSuccessor = (session = SessionManager.inMemory()) => {
	const owner = session.appendMessage({ role: "user", content: "owner", timestamp: 1 });
	const successor = session.appendMessage({ role: "user", content: "successor", timestamp: 2 });
	return { session, owner, successor };
};

const appendAssistant = (session: SessionManager, u: Usage) =>
	session.appendMessage({ ...assistantMsg("hi"), usage: u });

describe("SessionManager usage statistics", () => {
	it("records usage as the leaf of its current owner, off-branch when late; forks land on late usage", () => {
		const session = SessionManager.inMemory();
		const owner = session.appendMessage(userMsg("owner"));
		const ownUsage = appendUsage(session, owner)!;
		expect(session.getLeafId()).toBe(ownUsage);
		expect(resolveSessionLeafId(session.getEntries())).toBe(ownUsage);
		const stats = session.getUsageStatistics();
		expect(stats).toMatchObject({ input: 11, output: 2, cacheRead: 3, totalTokens: 16, cost: 0.00153 });

		// Late usage attaches to `owner` while `successor` stays active.
		const successor = session.appendMessage(userMsg("successor"));
		const usageId = appendUsage(session, owner)!;
		expect(session.getLeafId()).toBe(successor);
		expect(session.getBranch().some(entry => entry.id === usageId)).toBe(false);
		expect(session.getBranch(usageId).at(-1)).toMatchObject({ type: "model_usage", parentId: owner });
		expect(session.getEntry(usageId)).toMatchObject({ activeLeafId: successor });
		expect(resolveSessionLeafId(session.getEntries())).toBe(successor);
		const replayed = buildSessionContext(session.getEntries()).messages;
		expect(replayed).toMatchObject([{ content: "owner" }, { content: "successor" }]);

		// A later session-exit entry wins over the late usage marker.
		const exitId = session.appendCustomEntry("session_exit", { reason: "dispose" });
		expect(resolveSessionLeafId(session.getEntries())).toBe(exitId);
		expect(buildSessionContext(session.getEntries()).messages.at(-1)).toMatchObject({ content: "successor" });

		// Forking from the usage entry lands on that entry, not its captured leaf.
		session.createBranchedSession(usageId);
		expect(session.getBranch().map(entry => entry.id)).toEqual([owner, usageId]);
		const next = session.appendMessage({ role: "user", content: "next", timestamp: 3 });
		expect(session.getEntry(next)?.parentId).toBe(usageId);
	});

	it("restores the captured active leaf after late usage: explicit null when cleared, warm view when replicated", () => {
		const { session, owner, successor } = withSuccessor();
		session.resetLeaf();
		const usageId = appendUsage(session, owner);

		expect(session.getEntry(usageId!)).toMatchObject({ type: "model_usage", activeLeafId: null });
		expect(session.getLeafId()).toBeNull();
		expect(buildSessionContext(session.getEntries()).messages).toEqual([]);
		expect(resolveSessionLeafId(session.getEntries())).toBeNull();

		// Warm the branch view on `owner`, then replicate late usage that restores `successor`.
		session.branch(owner);
		session.getBranch();
		ingestUsage(session, owner, successor);

		expect(session.getLeafId()).toBe(successor);
		expect(session.getBranch().map(entry => entry.id)).toEqual([owner, successor]);
	});

	it("replays a dangling late-usage leaf to the newest real entry", async () => {
		using tempDir = TempDir.createSync("omp-dangling-usage-leaf-");
		const { session, owner, successor } = withSuccessor(SessionManager.create(tempDir.path(), tempDir.path()));
		ingestUsage(session, owner, "removed-entry");
		const entries = session.getEntries();
		expect(resolveSessionLeafId(entries)).toBe(successor);
		expect(buildSessionContext(entries).messages.at(-1)).toMatchObject({ content: "successor" });
		expect(buildSessionContext(entries, "missing-entry").messages.at(-1)).toMatchObject({ content: "successor" });
		expect(session.buildSessionContext().messages.at(-1)).toMatchObject({ content: "successor" });
		await session.ensureOnDisk();
		const sessionFile = session.getSessionFile()!;
		await session.close();

		const reopened = await SessionManager.open(sessionFile, undefined, undefined, {
			initialCwd: tempDir.path(),
			suppressBreadcrumb: true,
		});
		expect(reopened.getLeafId()).toBe(successor);
		const next = reopened.appendMessage({ role: "user", content: "next", timestamp: 3 });
		expect(reopened.getEntry(next)?.parentId).toBe(successor);
		await reopened.close();
	});

	it.each([
		[1, 2, 3],
		[0.33, 3, 3.33],
		[undefined, undefined, 0],
	])("aggregates assistant and task-result usage (premium %p + %p)", (ownPremium, taskPremium, premium) => {
		const session = SessionManager.inMemory();
		appendAssistant(session, usage({ input: 10, output: 5, premiumRequests: ownPremium, total: 0.38 }));
		session.appendMessage({
			role: "toolResult",
			toolCallId: "task_1",
			toolName: "task",
			content: [{ type: "text", text: "task output" }],
			details: { usage: usage({ input: 2, output: 3, premiumRequests: taskPremium, total: 0.12 }) },
			isError: false,
			timestamp: 3,
		});

		const stats = session.getUsageStatistics();
		expect(stats).toMatchObject({ input: 12, output: 8 });
		expect(stats.premiumRequests).toBeCloseTo(premium, 8);
		expect(stats.cost).toBeCloseTo(0.5);
		expect(stats.subagentCost).toBeCloseTo(0.12);
	});

	it("sums full billed cost (cache reads included) and keeps orchestration out of ordinary input", () => {
		// Cache-read cost is real billed spend: the aggregate sums each turn's `cost.total`, not input+output+cacheWrite.
		const session = SessionManager.inMemory();
		const cost = { input: 1, output: 2, cacheRead: 5, cacheWrite: 1, total: 9 };
		appendAssistant(session, usage({ input: 1, output: 2, cacheRead: 100, cacheWrite: 10, totalTokens: 113, cost }));
		const orchestration = { input: 5_629 };
		appendAssistant(session, usage({ cacheRead: 200, totalTokens: 5_829, orchestration, total: 5.629 }));

		const stats = session.getUsageStatistics();
		expect(stats).toMatchObject({ input: 1, cacheRead: 300, totalTokens: 5_942, orchestrationInput: 5_629 });
		expect(stats.cost).toBeCloseTo(14.629, 8);
	});

	it("isolates own assistant cache counters from auxiliary model_usage and subagent task rollups", () => {
		const session = SessionManager.inMemory();
		const turn1 = appendAssistant(
			session,
			usage({ input: 200, output: 10, cacheRead: 750, cacheWrite: 50, totalTokens: 1_010, total: 0.1 }),
		);
		// Auxiliary judge/classifier call with 0% cache hit
		session.appendModelUsage(
			{
				...modelUsage,
				usage: usage({ input: 500, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 510, total: 0.01 }),
			},
			{ sessionId: session.getSessionId(), parentId: turn1 },
		);
		// Completed subagent task result with 0% cache hit
		session.appendMessage({
			role: "toolResult",
			toolCallId: "task_cache_1",
			toolName: "task",
			content: [{ type: "text", text: "done" }],
			details: {
				usage: usage({ input: 500, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 520, total: 0.05 }),
			},
			isError: false,
			timestamp: 4,
		});

		// Total accounting stays intact for billing and /usage.
		expect(session.getUsageStatistics()).toMatchObject({ input: 1_200, cacheRead: 750, cacheWrite: 50 });
		// Assistant-only cache counters stay at 750 / (750 + 50 + 200) = 75.00%.
		expect(session.getAssistantCacheStatistics()).toEqual({ input: 200, cacheRead: 750, cacheWrite: 50 });
	});

	it("scopes assistant cache counters to the active branch after compaction and reset boundaries", () => {
		const session = SessionManager.inMemory();
		const first = appendAssistant(
			session,
			usage({ input: 100_000_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 100_000_100 }),
		);
		session.appendCompaction("compacted", undefined, first, 100_000);
		expect(session.getAssistantCacheStatistics()).toEqual({ input: 0, cacheRead: 0, cacheWrite: 0 });

		const postCompaction = appendAssistant(
			session,
			usage({ input: 100, output: 10, cacheRead: 900, cacheWrite: 0, totalTokens: 1_010 }),
		);
		expect(session.getAssistantCacheStatistics()).toEqual({ input: 100, cacheRead: 900, cacheWrite: 0 });

		// Branching back to pre-compaction entry switches the active-branch counters cleanly.
		session.branch(first);
		expect(session.getAssistantCacheStatistics()).toEqual({ input: 100_000_000, cacheRead: 0, cacheWrite: 0 });

		// Returning to the post-compaction leaf and adding a reset boundary clears the window again.
		session.branch(postCompaction);
		session.appendResetBoundary();
		expect(session.getAssistantCacheStatistics()).toEqual({ input: 0, cacheRead: 0, cacheWrite: 0 });
		appendAssistant(session, usage({ input: 50, output: 5, cacheRead: 450, cacheWrite: 0, totalTokens: 505 }));
		expect(session.getAssistantCacheStatistics()).toEqual({ input: 50, cacheRead: 450, cacheWrite: 0 });
	});
});
