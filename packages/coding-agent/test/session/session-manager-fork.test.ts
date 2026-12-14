import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Usage } from "@oh-my-pi/pi-ai";
import { isSyntheticToolResultMessage } from "@oh-my-pi/pi-agent-core";
import {
	collectPendingToolCalls,
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	describePendingToolCalls,
	SESSION_EXIT_CUSTOM_TYPE,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import {
	CURRENT_SESSION_VERSION,
	type SessionEntry,
	type SessionHeader,
	type SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { readSessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isTaskToolDetails, type TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { getTerminalId } from "@oh-my-pi/pi-coding-agent/utils/ttyid";
import { getAgentDir, getTerminalSessionsDir, removeWithRetries, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

type Json = Record<string, unknown>;
const timestamp = new Date().toISOString();
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const smallUsage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: zeroCost };

const claude = { api: "anthropic-messages", provider: "anthropic", model: "claude" };
const message = (id: string, parentId: string | null, body: Json) => ({
	type: "message",
	id,
	parentId,
	timestamp,
	message: body,
});
const custom = (id: string, parentId: string, customType: string, data: unknown) => ({
	type: "custom",
	id,
	parentId,
	timestamp,
	customType,
	data,
});
const user = (content: string) => ({ role: "user", content, timestamp: 1 });
const assistant = (content: Json[], stopReason = "toolUse", usage: Json = smallUsage) => ({
	role: "assistant",
	content,
	...claude,
	stopReason,
	timestamp: 2,
	usage,
});
const toolCall = (id: string, name = "bash", args: Json = { command: "sleep 40" }) => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});
const toolResult = (toolCallId: string, toolName: string, text: string, details?: Json) => ({
	role: "toolResult",
	toolCallId,
	toolName,
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 3,
	details,
});

/** Write a session `<root>/sessions/<name>` whose header is `id` and cwd is `<root>/project`. */
async function writeSource(root: string, id: string, entries: readonly Json[], name = "source.jsonl") {
	const cwd = path.join(root, "project");
	// A missing cwd makes the opened session fall back. Its forks then go to the agent dir's session store.
	await fs.mkdir(cwd, { recursive: true });
	const sessionDir = path.join(root, "sessions");
	const sourceFile = path.join(sessionDir, name);
	const header = { type: "session", version: CURRENT_SESSION_VERSION, id, timestamp, cwd };
	await Bun.write(sourceFile, `${[header, ...entries].map(line => JSON.stringify(line)).join("\n")}\n`);
	return { root, cwd, sessionDir, sourceFile };
}

async function fork(
	source: { root: string; cwd: string; sourceFile: string },
	dirName: string,
	options: { copyArtifacts?: boolean; resetInheritedCost?: boolean; repairInterruptedTail?: boolean } = {},
	sourceFile = source.sourceFile,
) {
	const manager = await SessionManager.forkFrom(sourceFile, source.cwd, path.join(source.root, dirName), undefined, {
		trigger: "fork",
		suppressBreadcrumb: true,
		...options,
	});
	const file = manager.getSessionFile();
	if (!file) throw new Error("expected forked session file");
	return { manager, file, artifactsDir: file.slice(0, -".jsonl".length) };
}

/** Load a session file's transcript entries, dropping the non-entry session header. */
async function loadHistory(file: string): Promise<SessionEntry[]> {
	const entries = await loadEntriesFromFile(file);
	return entries.filter((entry): entry is SessionEntry => entry.type !== "session");
}

async function headerOf(file: string | undefined): Promise<SessionHeader | undefined> {
	if (!file) throw new Error("expected a session file");
	const [header] = await loadEntriesFromFile(file);
	return header?.type === "session" ? header : undefined;
}

function findToolResult(entries: SessionEntry[], toolCallId: string) {
	const entry = entries.find(
		(e): e is SessionMessageEntry =>
			e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === toolCallId,
	);
	if (entry?.message.role !== "toolResult") throw new Error(`expected a tool result for ${toolCallId}`);
	return entry.message;
}

const hasText = (content: ReadonlyArray<{ type: string; text?: string }>, text: string) =>
	content.some(block => block.type === "text" && typeof block.text === "string" && block.text.includes(text));
const hasSyntheticResult = (entries: SessionEntry[]) =>
	entries.some(entry => entry.type === "message" && isSyntheticToolResultMessage(entry.message));

describe("SessionManager.forkFrom", () => {
	it("suppresses terminal breadcrumbs while preserving source history under a new parented session", async () => {
		using tempDir = TempDir.createSync("omp-session-fork-");
		const previousAgentDir = getAgentDir();
		const previousTermSessionId = process.env.TERM_SESSION_ID;
		setAgentDir(path.join(tempDir.path(), "agent"));
		process.env.TERM_SESSION_ID = "omp-fork-test";
		try {
			const source = await writeSource(tempDir.path(), "source-session", [
				message("message-1", null, user("hello")),
			]);
			const sourceText = await Bun.file(source.sourceFile).text();
			const terminalId = getTerminalId();
			expect(terminalId).toBeString();
			const breadcrumbFile = path.join(getTerminalSessionsDir(), terminalId ?? "missing");
			await removeWithRetries(breadcrumbFile);

			const { file } = await fork(source, "sessions");
			await Bun.sleep(10); // breadcrumb writes are fire-and-forget; give one a chance to land

			expect(await Bun.file(source.sourceFile).text()).toBe(sourceText);
			expect(await Bun.file(breadcrumbFile).exists()).toBe(false);
			expect(file).not.toBe(source.sourceFile);
			const header = await headerOf(file);
			expect(header?.id).not.toBe("source-session");
			expect(header?.parentSession).toBe("source-session");
			expect(header?.cwd).toBe(source.cwd);
			expect(await loadHistory(file)).toMatchObject([{ message: { role: "user", content: "hello" } }]);
		} finally {
			if (previousTermSessionId === undefined) delete process.env.TERM_SESSION_ID;
			else process.env.TERM_SESSION_ID = previousTermSessionId;
			setAgentDir(previousAgentDir);
		}
	});

	it("copies source artifacts recursively unless the caller opts out", async () => {
		using tempDir = TempDir.createSync("omp-session-fork-artifacts-");
		const source = await writeSource(tempDir.path(), "source-with-artifacts", []);
		const sourceArtifactsDir = source.sourceFile.slice(0, -".jsonl".length);
		await Bun.write(path.join(sourceArtifactsDir, "1.read.log"), "tool output");
		await Bun.write(path.join(sourceArtifactsDir, "nested", "result.txt"), "nested output");

		const copied = await fork(source, "copied");
		expect(await Bun.file(path.join(copied.artifactsDir, "1.read.log")).text()).toBe("tool output");
		expect(await Bun.file(path.join(copied.artifactsDir, "nested", "result.txt")).text()).toBe("nested output");
		expect(await Bun.file(path.join(sourceArtifactsDir, "1.read.log")).text()).toBe("tool output");

		const skipped = await fork(source, "skipped", { copyArtifacts: false });
		expect(await Bun.file(path.join(skipped.artifactsDir, "1.read.log")).exists()).toBe(false);
	});

	it("does not treat an extensionless source's parent directory as artifacts", async () => {
		using tempDir = TempDir.createSync("omp-session-fork-extensionless-");
		const source = await writeSource(tempDir.path(), "extensionless-source", [], "source");
		const unrelatedFile = path.join(source.sessionDir, "unrelated.txt");
		await Bun.write(unrelatedFile, "must not be copied");

		const { artifactsDir } = await fork(source, "forks");

		expect(await Bun.file(path.join(artifactsDir, "unrelated.txt")).exists()).toBe(false);
		expect(await Bun.file(unrelatedFile).text()).toBe("must not be copied");
	});

	it("zeroes inherited cost while preserving token counts only when reset is requested", async () => {
		using tempDir = TempDir.createSync("omp-session-fork-cost-");
		const spend = { premiumRequests: 1, credits: { cost: 4, committedCost: 4, acuCost: 1 } };
		const usageOf = (input: number, totalTokens: number) => ({
			input,
			output: 3,
			cacheRead: 1,
			cacheWrite: 2,
			totalTokens,
			...spend,
			cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
		});
		const assistantUsage = { ...usageOf(100, 165), premiumRequests: 2, cost: { ...zeroCost, output: 6, total: 6 } };
		const taskUsage = usageOf(40, 53);
		const nestedUsage = usageOf(5, 11);
		const grandchildUsage = usageOf(8, 16);
		const inflightUsage = usageOf(6, 12);
		const inflightGrandchildUsage = usageOf(9, 18);
		const progressGrandchildUsage = usageOf(7, 14);
		/** The billing-bearing fields of a task snapshot; nested snapshots hang off its result or progress row. */
		const snapshot = (
			usage: Usage,
			nested: { result?: Json; inflight?: Json; progress?: Json },
			resultUsage = usage,
		) => ({
			usage,
			results: [
				{
					usage: resultUsage,
					tokens: resultUsage.totalTokens,
					...(nested.result && { extractedToolData: { task: [nested.result] } }),
				},
			],
			progress: [
				{
					cost: 10,
					tokens: resultUsage.totalTokens,
					inflightTaskDetails: nested.inflight,
					...(nested.progress && { extractedToolData: { task: [nested.progress] } }),
				},
			],
		});
		const taskDetails = snapshot(
			taskUsage,
			{
				result: snapshot(grandchildUsage, {}),
				inflight: snapshot(inflightUsage, { result: snapshot(inflightGrandchildUsage, {}) }),
				progress: snapshot(progressGrandchildUsage, {}),
			},
			nestedUsage,
		);
		const call = toolCall("task-call-1", "task", { task: "inspect" });
		const source = await writeSource(tempDir.path(), "cost-source", [
			message("assistant-1", null, assistant([call], "toolUse", assistantUsage)),
			message("task-result-1", "assistant-1", toolResult("task-call-1", "task", "completed worker", taskDetails)),
		]);
		const sourceText = await Bun.file(source.sourceFile).text();
		const sourceManager = await SessionManager.open(source.sourceFile, source.sessionDir, undefined, {
			suppressBreadcrumb: true,
		});

		const preserved = await fork(source, "keep");
		expect(await loadHistory(preserved.file)).toEqual(await loadHistory(source.sourceFile));
		expect(preserved.manager.getUsageStatistics().cost).toBe(16);

		const reset = await fork(source, "reset", { resetInheritedCost: true });
		const [assistantEntry, resultEntry] = await loadHistory(reset.file);
		if (assistantEntry?.type !== "message" || assistantEntry.message.role !== "assistant") {
			throw new Error("expected assistant message");
		}
		if (resultEntry?.type !== "message" || resultEntry.message.role !== "toolResult") {
			throw new Error("expected task tool result");
		}
		// Token counts are context, not spend — compaction anchors depend on them.
		const expectUsageReset = (actual: Usage | undefined, expected: Usage) => {
			expect(actual).toEqual({ ...expected, cost: zeroCost, credits: undefined, premiumRequests: undefined });
		};
		const expectSnapshotReset = (details: TaskToolDetails | undefined, usage: Usage, resultUsage = usage) => {
			expectUsageReset(details?.usage, usage);
			expectUsageReset(details?.results[0]?.usage, resultUsage);
			expect(details?.progress?.[0]).toMatchObject({ cost: 0, tokens: resultUsage.totalTokens });
		};
		const nestedTask = (extracted: Record<string, unknown[]> | undefined): TaskToolDetails => {
			const nested = extracted?.task?.[0];
			if (!isTaskToolDetails(nested)) throw new Error("expected nested task details");
			return nested;
		};
		expectUsageReset(assistantEntry.message.usage, assistantUsage);
		const details = resultEntry.message.details;
		if (!isTaskToolDetails(details)) throw new Error("expected task tool details");
		expectSnapshotReset(details, taskUsage, nestedUsage);
		expectSnapshotReset(nestedTask(details.results[0]?.extractedToolData), grandchildUsage);
		const inflight = details.progress?.[0]?.inflightTaskDetails;
		expectSnapshotReset(inflight, inflightUsage);
		expectSnapshotReset(nestedTask(inflight?.results[0]?.extractedToolData), inflightGrandchildUsage);
		expectSnapshotReset(nestedTask(details.progress?.[0]?.extractedToolData), progressGrandchildUsage);

		expect(sourceManager.getEntries()[0]).toMatchObject({ message: { usage: assistantUsage } });
		expect(await Bun.file(source.sourceFile).text()).toBe(sourceText);
		await sourceManager.close();
	});

	it("records what created each fork where the session listing reads it", async () => {
		using tempDir = TempDir.createSync("omp-session-fork-trigger-");
		const source = await writeSource(tempDir.path(), "trigger-source", [
			message("u1", null, user("hi")),
			message("a1", "u1", assistant([{ type: "text", text: "ok" }], "stop")),
		]);

		const tan = await SessionManager.forkFrom(
			source.sourceFile,
			source.cwd,
			path.join(source.root, "tan"),
			undefined,
			{
				trigger: "tan",
				suppressBreadcrumb: true,
			},
		);
		const tanFile = tan.getSessionFile()!;
		await tan.appendMessage({ role: "user", content: "keep", timestamp: 3 });
		const whole = (await tan.fork())?.newSessionFile;
		const rewound = tan.createBranchedSession("u1", { trigger: "rewind" });
		await tan.flush();

		expect((await readSessionInfo(source.sourceFile))?.forkTrigger).toBeUndefined();
		expect((await readSessionInfo(tanFile))?.forkTrigger).toBe("tan");
		expect((await readSessionInfo(whole!))?.forkTrigger).toBe("fork");
		expect((await readSessionInfo(rewound!))?.forkTrigger).toBe("rewind");
		await tan.close();
	});

	it("nests a rewind under the session it went back into, not the rewound copy it was made from", async () => {
		using tempDir = TempDir.createSync("omp-session-fork-branch-of-");
		const source = await writeSource(tempDir.path(), "branch-source", [
			message("u1", null, user("refactor")),
			message("a1", "u1", assistant([{ type: "text", text: "ok" }], "stop")),
			message("u2", "a1", user("add tests")),
		]);
		const manager = await SessionManager.open(source.sourceFile, source.sessionDir, undefined, {
			suppressBreadcrumb: true,
		});
		const headerNow = (): SessionHeader => manager.getHeader()!;
		const base = headerNow().id;

		// Back to after the first reply: a branch of the source.
		manager.createBranchedSession("a1", { trigger: "rewind" });
		const first = headerNow().id;
		expect(headerNow()).toMatchObject({ forkedAt: "a1", branchOf: base });
		const u3 = manager.appendMessage({ role: "user", content: "property tests", timestamp: 3 });

		// From that copy, back to the same point again: still a branch of the source, a sibling of `first`.
		manager.createBranchedSession("a1", { trigger: "edit" });
		expect(headerNow()).toMatchObject({ branchOf: base });

		// From `first`'s own turn: a branch of `first`.
		await manager.close();
		const reopened = await SessionManager.open(
			(await fs.readdir(source.sessionDir))
				.map(name => path.join(source.sessionDir, name))
				// The session's file, not its artifacts directory (readdir order differs by platform).
				.find(file => file.endsWith(`_${first}.jsonl`))!,
			source.sessionDir,
			undefined,
			{ suppressBreadcrumb: true },
		);
		reopened.createBranchedSession(u3, { trigger: "retry" });
		expect(reopened.getHeader()).toMatchObject({ forkedAt: u3, branchOf: first });
		// Back to the very start from there: the source's branch again.
		await reopened.newSession({ parentSession: reopened.getSessionFile(), forkTrigger: "rewind" });
		expect(reopened.getHeader()).toMatchObject({ forkedAt: null, branchOf: base });
		await reopened.close();
	});

	// Indexed storage (the SQL and Redis backends) reads only asynchronously; an in-memory backend stands in.
	const indexedStorage = async (): Promise<IndexedSessionStorage> => {
		const files = new Map<string, string>();
		const backend: SessionStorageBackend = {
			init: () => Promise.resolve(),
			loadIndex: () => Promise.resolve([]),
			readFull: file => Promise.resolve(files.get(file) ?? null),
			readSlices: (file, prefixBytes, suffixBytes) => {
				const bytes = Buffer.from(files.get(file) ?? "");
				return Promise.resolve([
					bytes.subarray(0, prefixBytes).toString(),
					suffixBytes > 0 ? bytes.subarray(-suffixBytes).toString() : "",
				]);
			},
			writeFull: (file, content) => Promise.resolve(void files.set(file, content)),
			append: (file, line) => Promise.resolve(void files.set(file, (files.get(file) ?? "") + line)),
			updateSessionTitle: () => Promise.resolve(),
			truncate: file => Promise.resolve(void files.set(file, "")),
			remove: paths => Promise.resolve(paths.forEach(file => files.delete(file))),
			move: (src, dst) => Promise.resolve(void (files.set(dst, files.get(src) ?? ""), files.delete(src))),
		};
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		return storage;
	};

	it.each([
		{ name: "file", storage: async () => new FileSessionStorage(), renameFirst: false },
		{ name: "indexed", storage: indexedStorage, renameFirst: false },
		// A session resumed by path keeps writing a file of another name (`current.jsonl`).
		{ name: "file, ancestor under another name", storage: async () => new FileSessionStorage(), renameFirst: true },
	])(
		"branches a rewind off an ancestor several edits up, reading each ancestor's header ($name storage)",
		async ({ storage, renameFirst }) => {
			using tempDir = TempDir.createSync("omp-session-fork-ancestor-");
			const manager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"), await storage());
			manager.appendMessage({ role: "user", content: "start", timestamp: 0 });
			// Three continue-then-edit cycles: each edit branches off the session before it.
			const branches: { id: string; turn: string; file: string }[] = [];
			for (let cycle = 0; cycle < 3; cycle++) {
				const turn = manager.appendMessage({ role: "user", content: `turn ${cycle}`, timestamp: cycle + 1 });
				const previous = manager.getHeader()!.id;
				manager.createBranchedSession(turn, { trigger: "edit", origin: await manager.resolveBranchOrigin(turn) });
				expect(manager.getHeader()).toMatchObject({ forkedAt: turn, branchOf: previous });
				branches.push({ id: manager.getHeader()!.id, turn, file: manager.getSessionFile()! });
			}
			await manager.flush();
			if (renameFirst)
				await fs.rename(branches[0]!.file, path.join(path.dirname(branches[0]!.file), "current.jsonl"));
			// Back to the second cycle's turn, written in the first edit's own session: past two copied prefixes.
			const origin = await manager.resolveBranchOrigin(branches[1]!.turn);
			manager.createBranchedSession(branches[1]!.turn, { trigger: "rewind", origin });
			expect(manager.getHeader()).toMatchObject({ forkedAt: branches[1]!.turn, branchOf: branches[0]!.id });
			await manager.close();
		},
	);

	it("marks the copied prefix of a reset fork and keeps it in sessions derived from it", async () => {
		using tempDir = TempDir.createSync("omp-session-fork-inherited-");
		const paidUsage = { ...smallUsage, cost: { ...zeroCost, input: 1, output: 1, total: 2 } };
		const source = await writeSource(tempDir.path(), "inherited-source", [
			message("u1", null, user("hi")),
			message("a1", "u1", assistant([{ type: "text", text: "ok" }], "stop", paidUsage)),
		]);

		const plain = await fork(source, "plain");
		expect((await headerOf(plain.file))?.inheritedThroughEntryId).toBeUndefined();
		const reset = await fork(source, "reset", { resetInheritedCost: true });
		expect((await headerOf(reset.file))?.inheritedThroughEntryId).toBe("a1");
		// A plain copy of the reset fork still owes those calls to the original parent.
		const copy = await fork(source, "copy", {}, reset.file);
		expect((await headerOf(copy.file))?.inheritedThroughEntryId).toBe("a1");
		// A branch that ends before the marker keeps the inherited prefix ending at its last kept entry.
		expect(
			(await headerOf(reset.manager.createBranchedSession("u1", { trigger: "rewind" })))?.inheritedThroughEntryId,
		).toBe("u1");
		await Promise.all([plain.manager.close(), reset.manager.close(), copy.manager.close()]);
	});

	it("records what a user fork already spent as its baseline: the whole copy, or a branch's kept entries", async () => {
		using tempDir = TempDir.createSync("omp-session-fork-baseline-");
		const paid = (total: number) => ({ ...smallUsage, cost: { ...zeroCost, total } });
		const source = await writeSource(tempDir.path(), "baseline-source", [
			message("u1", null, user("one")),
			message("a1", "u1", assistant([{ type: "text", text: "a" }], "stop", paid(1))),
			message("u2", "a1", user("two")),
			message("a2", "u2", assistant([{ type: "text", text: "b" }], "stop", paid(2))),
		]);
		const whole = await fork(source, "whole");
		await whole.manager.fork({ cost: 0.5 });
		expect(whole.manager.getForkBaseline()).toEqual({ own: 3, subagents: 0.5 });
		expect((await headerOf(whole.manager.getSessionFile()))?.forkBaseline).toEqual({ own: 3, subagents: 0.5 });

		const branch = await fork(source, "branch");
		branch.manager.createBranchedSession("a1", { trigger: "rewind", subagentTree: { cost: 0 } });
		expect(branch.manager.getForkBaseline()).toEqual({ own: 1, subagents: 0 });
		// A fork of what spent nothing records none, so a free session's cost segment stays hidden.
		const free = await fork(source, "free");
		free.manager.createBranchedSession("u1", { trigger: "rewind", subagentTree: { cost: 0 } });
		expect(free.manager.getForkBaseline()).toBeUndefined();
		// Forks the user did not make (a plain copy) record none.
		const plain = await fork(source, "plain");
		expect(plain.manager.getForkBaseline()).toBeUndefined();
		await Promise.all([whole.manager.close(), branch.manager.close(), free.manager.close(), plain.manager.close()]);
	});

	it("turns a pre-marker /tan clone's fork boundary into the header marker of sessions derived from it", async () => {
		using tempDir = TempDir.createSync("omp-session-fork-legacy-tan-");
		// Written before `inheritedThroughEntryId`: the copied `u1`/`a1`, the boundary, then the clone's own turn.
		const source = await writeSource(
			tempDir.path(),
			"legacy-tan",
			[
				message("u1", null, user("hi")),
				message("a1", "u1", assistant([{ type: "text", text: "ok" }], "stop")),
				custom("b1", "a1", "tan-fork-boundary", "legacy-tan"),
				message("u2", "b1", user("hi")),
			],
			"legacy-tan.jsonl",
		);
		const open = () =>
			SessionManager.open(source.sourceFile, source.sessionDir, undefined, { suppressBreadcrumb: true });

		const copy = await fork(source, "copy");
		expect((await headerOf(copy.file))?.inheritedThroughEntryId).toBe("a1");
		// A branch ending before the boundary drops it; the header marker must carry the prefix instead.
		const branched = await open();
		const branchedFile = branched.createBranchedSession("u1", { trigger: "rewind" });
		expect(path.dirname(branchedFile!)).toBe(source.sessionDir);
		expect((await headerOf(branchedFile))?.inheritedThroughEntryId).toBe("u1");
		const forked = await open();
		const forkedFile = (await forked.fork())?.newSessionFile;
		expect(path.dirname(forkedFile!)).toBe(source.sessionDir);
		expect((await headerOf(forkedFile))?.inheritedThroughEntryId).toBe("a1");
		await Promise.all([copy.manager.close(), branched.close(), forked.close()]);
	});

	it.each([
		{ name: "buffered file", createStorage: () => new FileSessionStorage(), padding: "" },
		{ name: "streamed file", createStorage: () => new FileSessionStorage(), padding: "x".repeat(8 * 1024 * 1024) },
		{ name: "memory", createStorage: () => new MemorySessionStorage(), padding: "" },
	])(
		"keeps independently loaded $name entries unchanged when the fork migrates and branches",
		async ({ createStorage, padding }) => {
			using tempDir = TempDir.createSync("omp-session-fork-ownership-");
			const cwd = tempDir.path();
			const sourceFile = path.join(cwd, "sessions", "source.jsonl");
			const storage = createStorage();
			const hook = { role: "hookMessage", customType: "legacy", content: padding || "legacy output", display: true };
			const sourceText = `${[
				{ type: "session", version: 2, id: "legacy-source", timestamp, cwd },
				message("user", null, user("source")),
				message("hook", "user", { ...hook, timestamp: 2 }),
			]
				.map(entry => JSON.stringify(entry))
				.join("\n")}\n`;
			await storage.writeText(sourceFile, sourceText);
			const loadedBeforeFork = await loadEntriesFromFile(sourceFile, storage);

			const forked = await SessionManager.forkFrom(sourceFile, cwd, path.join(cwd, "forks"), storage, {
				trigger: "fork",
				suppressBreadcrumb: true,
				copyArtifacts: false,
			});
			expect(forked.getEntries().find(entry => entry.id === "hook")).toMatchObject({
				type: "message",
				message: { role: "custom", customType: "legacy" },
			});
			forked.branch("user");
			forked.appendMessage({ role: "user", content: "fork-only continuation", timestamp: 3 });
			expect(forked.buildSessionContext().messages).toMatchObject([
				{ role: "user", content: "source" },
				{ role: "user", content: "fork-only continuation" },
			]);
			await forked.close();

			expect(loadedBeforeFork[0]).toMatchObject({ type: "session", version: 2 });
			expect(loadedBeforeFork[2]).toMatchObject({ type: "message", message: { role: "hookMessage" } });
			expect(loadedBeforeFork).toEqual(await loadEntriesFromFile(sourceFile, storage));
			expect(await storage.readText(sourceFile)).toBe(sourceText);
		},
	);

	// The parent may still be executing the forked tail's calls, so repair pairs them with an unknown outcome.
	it.each([
		{
			name: "a mid-turn tool call",
			toolCallId: "toolu_live",
			entries: [message("m1", null, assistant([toolCall("toolu_live")]))],
		},
		{
			name: "a length-stopped call that has a start marker",
			toolCallId: "toolu_truncated",
			entries: [
				message("m1", null, assistant([toolCall("toolu_truncated", "write", { path: "partial.txt" })], "length")),
				custom("m2", "m1", TOOL_EXECUTION_START_CUSTOM_TYPE, {
					toolCallId: "toolu_truncated",
					toolName: "write",
					startedAt: timestamp,
				}),
			],
		},
		{
			name: "only the active branch when siblings hold assistants and results",
			toolCallId: "toolu_active",
			entries: [
				message("active-assistant", null, assistant([toolCall("toolu_active")])),
				message(
					"sibling-result",
					"active-assistant",
					toolResult("toolu_active", "bash", "completed on abandoned branch"),
				),
				message("sibling-assistant", null, assistant([toolCall("toolu_sibling", "read", { path: "old.txt" })])),
				message("active-leaf", "active-assistant", user("continue on this branch")),
			],
		},
	])("repairs $name with an unknown-outcome result only when requested", async ({ toolCallId, entries }) => {
		using tempDir = TempDir.createSync("omp-session-fork-repair-");
		const source = await writeSource(tempDir.path(), "live-parent", entries);
		const untouched = (await fork(source, "untouched")).manager.getBranch();
		expect(collectPendingToolCalls(untouched).map(call => call.toolCallId)).toEqual([toolCallId]);
		const { manager, file } = await fork(source, "repaired", { repairInterruptedTail: true });
		const branch = manager.getBranch();
		expect(collectPendingToolCalls(branch)).toEqual([]);
		const result = findToolResult(branch, toolCallId);
		expect(result.isError).toBe(true);
		expect(result).not.toHaveProperty("details");
		expect(hasText(result.content, "may still be running this tool")).toBe(true);
		expect(hasSyntheticResult(await loadHistory(file))).toBe(false);
	});

	it("leaves an exited source's interrupted tail to resume recovery", async () => {
		using tempDir = TempDir.createSync("omp-session-fork-exited-");
		const source = await writeSource(tempDir.path(), "crashed-parent", [
			message("m1", null, assistant([toolCall("toolu_crashed", "bash", { command: "make" })])),
			custom("m2", "m1", SESSION_EXIT_CUSTOM_TYPE, {
				reason: "uncaughtException",
				kind: "fatal",
				recordedAt: timestamp,
			}),
		]);

		const branch = (await fork(source, "fork", { repairInterruptedTail: true })).manager.getBranch();

		expect(collectPendingToolCalls(branch).map(call => call.toolCallId)).toEqual(["toolu_crashed"]);
		expect(describePendingToolCalls(branch)).toContain("toolu_crashed");
		expect(createInterruptedTurnAbortMessage(branch)?.stopReason).toBe("aborted");
		const [result] = createInterruptedToolResults(branch);
		expect(result?.toolCallId).toBe("toolu_crashed");
		expect(hasText(result?.content ?? [], "Previous OMP process exited")).toBe(true);
	});

	it("pairs a length-stopped call without a start marker with the truncation guard", async () => {
		using tempDir = TempDir.createSync("omp-session-fork-length-repair-");
		const call = toolCall("toolu_truncated", "write", { path: "partial.txt", content: "incomplete payload" });
		const source = await writeSource(tempDir.path(), "length-limited-parent", [
			message("m1", null, assistant([call], "length")),
		]);

		const branch = (await fork(source, "fork", { repairInterruptedTail: true })).manager.getBranch();

		expect(collectPendingToolCalls(branch)).toEqual([]);
		const result = findToolResult(branch, "toolu_truncated");
		expect(isSyntheticToolResultMessage(result)).toBe(true);
		expect(result.details).toMatchObject({ source: "assistant_stop_length", executed: false });
		expect(hasText(result.content, "truncated and unsafe to run")).toBe(true);
	});

	it("leaves an already-terminal tail with a completed tool call untouched when repair is requested", async () => {
		using tempDir = TempDir.createSync("omp-session-fork-terminal-");
		const source = await writeSource(tempDir.path(), "settled-parent", [
			message("m1", null, assistant([toolCall("toolu_done", "bash", { command: "echo hi" })])),
			message("m2", "m1", toolResult("toolu_done", "bash", "hi")),
		]);

		const history = await loadHistory((await fork(source, "fork", { repairInterruptedTail: true })).file);

		expect(history.filter(entry => entry.type === "message")).toHaveLength(2);
		expect(collectPendingToolCalls(history)).toEqual([]);
		expect(hasSyntheticResult(history)).toBe(false);
	});
});

describe("fork copies of saved history", () => {
	// A trailing space survives only a byte copy: serializing the entries again drops it.
	const history = [
		message("u1", null, user("first")),
		message("a1", "u1", assistant([toolCall("call-1")])),
		message("r1", "a1", toolResult("call-1", "bash", "done")),
		message("a2", "r1", assistant([{ type: "text", text: "ok" }], "stop")),
	];

	async function writeSpacedSource(root: string, entries: readonly Json[]) {
		const source = await writeSource(root, "spaced-parent", entries);
		const header = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "spaced-parent",
			timestamp,
			cwd: source.cwd,
		};
		const body = entries.map(entry => `${JSON.stringify(entry)} \n`).join("");
		await Bun.write(source.sourceFile, `${JSON.stringify(header)}\n${body}`);
		return { ...source, body };
	}

	/** A session file's bytes after its title slot and header lines. */
	async function entryBytes(file: string): Promise<string> {
		const text = await Bun.file(file).text();
		const lines = text.split("\n");
		const headerAt = lines.findIndex(line => line.includes('"type":"session"'));
		return lines.slice(headerAt + 1).join("\n");
	}

	it("keeps the source's entry lines byte for byte and appends after them", async () => {
		using tempDir = TempDir.createSync("omp-session-fork-verbatim-");
		const source = await writeSpacedSource(tempDir.path(), history);
		const { manager, file } = await fork(source, "copied");
		expect(await entryBytes(file)).toBe(source.body);
		manager.appendCustomEntry("after-fork", { n: 1 });
		await manager.flush();
		await manager.close();
		const reopened = await loadHistory(file);
		expect(reopened.map(entry => entry.id).slice(0, history.length)).toEqual(["u1", "a1", "r1", "a2"]);
		expect(reopened.at(-1)).toMatchObject({ type: "custom", customType: "after-fork", parentId: "a2" });
	});

	it("copies an open session's saved lines on an in-session fork", async () => {
		using tempDir = TempDir.createSync("omp-session-fork-verbatim-live-");
		const source = await writeSpacedSource(tempDir.path(), history);
		const manager = await SessionManager.open(source.sourceFile, source.sessionDir);
		const forked = await manager.fork();
		if (!forked) throw new Error("expected a fork");
		expect(await entryBytes(forked.newSessionFile)).toBe(source.body);
		expect((await headerOf(forked.newSessionFile))?.parentSession).toBe("spaced-parent");
		await manager.close();
	});

	it("serializes the repaired tail after the copied lines", async () => {
		using tempDir = TempDir.createSync("omp-session-fork-verbatim-tail-");
		const pending = [message("u1", null, user("run it")), message("a1", "u1", assistant([toolCall("call-live")]))];
		const source = await writeSpacedSource(tempDir.path(), pending);
		const { file } = await fork(source, "repaired", { repairInterruptedTail: true });
		const bytes = await entryBytes(file);
		expect(bytes.startsWith(source.body)).toBe(true);
		const tail = bytes.slice(source.body.length).split("\n").filter(Boolean);
		expect(tail.length).toBeGreaterThan(0);
		const branch = await loadHistory(file);
		expect(findToolResult(branch, "call-live").isError).toBe(true);
		expect(collectPendingToolCalls(branch)).toEqual([]);
	});
});
