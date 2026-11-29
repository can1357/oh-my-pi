import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AgySessionStore } from "../src/session/agy-session-store";
import { ClaudeSessionStore } from "../src/session/claude-session-store";
import { CodexSessionStore } from "../src/session/codex-session-store";
import { persistForeignSession } from "../src/session/foreign-session-import";
import { buildSessionContext } from "../src/session/session-context";
import { SessionManager } from "../src/session/session-manager";
import { FileSessionStorage } from "../src/session/session-storage";

let tempRoot: string;
let claudeRoot: string;
let originalClaudeConfigDir: string | undefined;

beforeEach(async () => {
	tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-foreign-sessions-"));
	claudeRoot = path.join(tempRoot, ".claude");
	originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
	delete process.env.CLAUDE_CONFIG_DIR;
});

afterEach(async () => {
	vi.restoreAllMocks();
	if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
	else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
	await fs.rm(tempRoot, { recursive: true, force: true });
});

async function writeJsonl(filePath: string, records: Record<string, unknown>[]): Promise<string> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await Bun.write(filePath, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
	return filePath;
}

// Claude Code's project-dir encoding: every non-alphanumeric character becomes `-`.
const encodeProjectDir = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");
const claudeSessionPath = (cwd: string, id: string, root = claudeRoot, projects = "projects") =>
	path.join(root, projects, encodeProjectDir(cwd), `${id}.jsonl`);
const claudeUser = (content: unknown, extra: Record<string, unknown> = {}) => ({
	type: "user",
	uuid: "u",
	parentUuid: null,
	timestamp: "2026-01-01T00:00:00.000Z",
	message: { content },
	...extra,
});
const indexEntry = (sessionId: string, project: string, display = ".") => ({
	sessionId,
	timestamp: 1_767_225_600_000,
	display,
	project,
});
const assistantOf = (manager: SessionManager) => {
	const entry = manager.getEntries().find(e => e.type === "message" && e.message.role === "assistant");
	if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("Missing imported assistant");
	return entry.message;
};

async function createClaudeFixture() {
	const cwd = path.join(tempRoot, "project-with-hyphen");
	const id = "11111111-1111-4111-8111-111111111111";
	await writeJsonl(path.join(claudeRoot, "history.jsonl"), [
		indexEntry(id, cwd, "First prompt"),
		{ ...indexEntry(id, cwd, "Second prompt"), timestamp: 1_767_225_603_000 },
	]);
	await writeJsonl(claudeSessionPath(cwd, id), [
		claudeUser("First prompt", { uuid: "claude-user", cwd }),
		{
			type: "assistant",
			uuid: "claude-assistant",
			parentUuid: "claude-user",
			timestamp: "2026-01-01T00:00:01.000Z",
			message: {
				id: "msg_claude",
				model: "claude-sonnet-4-5",
				stop_reason: "tool_use",
				usage: { input_tokens: 10, output_tokens: 5 },
				content: [
					{ type: "thinking", thinking: "Inspect the file", signature: "sig" },
					{ type: "text", text: "I will inspect it." },
					{ type: "tool_use", id: "tool-claude", name: "read", input: { path: "file.ts" } },
				],
			},
		},
		claudeUser(
			[
				{ type: "text", text: "Preserve this before the result." },
				{ type: "tool_result", tool_use_id: "tool-claude", content: "file contents" },
				{ type: "text", text: "Preserve this after the result." },
			],
			{ uuid: "claude-result", parentUuid: "claude-assistant", timestamp: "2026-01-01T00:00:02.000Z" },
		),
		{ type: "custom-title", customTitle: "Imported Claude", timestamp: "2026-01-01T00:00:03.000Z" },
	]);
	const store = new ClaudeSessionStore(claudeRoot);
	const info = (await store.list())[0];
	if (!info) throw new Error("Claude fixture was not listed");
	return { info, store };
}

async function loadClaudeModelHistory(models: string[]): Promise<SessionManager> {
	const file = await writeJsonl(path.join(tempRoot, "claude-model-history.jsonl"), [
		claudeUser("hello"),
		...models.map((model, index) => ({
			type: "assistant",
			uuid: `a${index}`,
			parentUuid: index === 0 ? "u" : `a${index - 1}`,
			timestamp: "2026-01-01T00:00:01.000Z",
			isApiErrorMessage: model === "<synthetic>",
			message: {
				model,
				content: [{ type: "text", text: model === "<synthetic>" ? "API Error: fixture" : "hello" }],
			},
		})),
	]);
	return new ClaudeSessionStore(tempRoot).load({
		source: "claude",
		id: "fixture",
		path: file,
		cwd: tempRoot,
		created: new Date(),
		modified: new Date(),
	});
}

describe("ClaudeSessionStore", () => {
	it("uses current history metadata and converts linked messages in memory", async () => {
		const { info, store } = await createClaudeFixture();
		expect(info).toMatchObject({
			firstMessage: "First prompt",
			messageCount: 2,
			cwd: path.join(tempRoot, "project-with-hyphen"),
		});
		const manager = await store.load(info);
		expect(manager.getSessionFile()).toBeUndefined();
		expect(manager.getSessionName()).toBe("Imported Claude");
		const entries = manager.getEntries();
		const messages = entries.flatMap(entry => (entry.type === "message" ? [entry] : []));
		expect(messages.map(entry => entry.message.role)).toEqual(["user", "assistant", "user", "toolResult", "user"]);
		expect(messages[0]?.timestamp).toBe("2026-01-01T00:00:00.000Z");
		expect(assistantOf(manager).content.find(block => block.type === "toolCall")).toMatchObject({
			id: "tool-claude",
			name: "read",
			arguments: { path: "file.ts" },
		});
		// Text around a tool result survives as separate user turns.
		expect(messages[2]?.message).toMatchObject({
			content: [{ type: "text", text: "Preserve this before the result." }],
		});
		expect(messages[3]?.message).toMatchObject({ toolCallId: "tool-claude" });
		expect(messages[4]?.message).toMatchObject({
			content: [{ type: "text", text: "Preserve this after the result." }],
		});
		expect(entries.some(e => e.type === "model_change" && e.model === "anthropic/claude-sonnet-4-5")).toBe(true);
	});

	it("lists and imports the /rename title sidecar over the transcript's older title", async () => {
		const { info, store } = await createClaudeFixture();
		await Bun.write(
			path.join(path.dirname(info.path), info.id, "custom-title.json"),
			JSON.stringify({ customTitle: "Renamed session" }),
		);
		const listed = (await store.list()).find(item => item.id === info.id)!;
		expect(listed).toMatchObject({ title: "Renamed session", firstMessage: "First prompt" });
		const manager = await store.load(listed);
		expect(manager.getSessionName()).toBe("Renamed session");
		expect(manager.titleSource).toBe("user");
	});

	it("resolves a listed session's cwd from the history index, the transcript, then the encoded directory", async () => {
		const unindexed = path.join(tempRoot, "my-project.dir");
		const late = path.join(tempRoot, "late-project.dir");
		const indexed = path.join(tempRoot, "indexed-project");
		await writeJsonl(path.join(claudeRoot, "history.jsonl"), [indexEntry("indexed", indexed)]);
		// No history entry, and a directory name whose "-" separators are ambiguous.
		await writeJsonl(claudeSessionPath(unindexed, "unindexed"), [
			{ type: "file-history-snapshot", timestamp: "2026-01-01T00:00:00.000Z" },
			claudeUser(".", { cwd: unindexed }),
		]);
		// Discovery is bounded to the transcript prefix before the encoded fallback.
		await writeJsonl(claudeSessionPath(late, "late"), [
			{ type: "file-history-snapshot", snapshot: "x".repeat(128 * 1024) },
			{ type: "user", cwd: late, message: { content: "." } },
		]);
		await writeJsonl(claudeSessionPath(indexed, "indexed"), [
			claudeUser(".", { cwd: path.join(tempRoot, "somewhere-else") }),
		]);

		const cwds = Object.fromEntries(
			(await new ClaudeSessionStore(claudeRoot).list()).map(info => [info.id, info.cwd]),
		);
		const encoded = encodeProjectDir(late);
		// The encoded fallback only round-trips POSIX-absolute names; a Windows drive prefix is returned verbatim.
		expect(cwds).toEqual({
			unindexed,
			late: process.platform === "win32" ? encoded : encoded.replaceAll("-", path.sep),
			indexed,
		});
	});

	it("imports an API error as a failed turn", async () => {
		const cwd = path.join(tempRoot, "overloaded");
		const id = "22222222-2222-4222-8222-222222222222";
		await writeJsonl(path.join(claudeRoot, "history.jsonl"), [indexEntry(id, cwd)]);
		await writeJsonl(claudeSessionPath(cwd, id), [
			claudeUser(".", { cwd }),
			{
				type: "assistant",
				uuid: "a",
				parentUuid: "u",
				timestamp: "2026-01-01T00:00:01.000Z",
				isApiErrorMessage: true,
				apiErrorStatus: 529,
				error: "server_error",
				// Claude Code stamps a completed stop_reason even though nothing was answered.
				message: {
					id: "msg_err",
					model: "claude-sonnet-4-5",
					stop_reason: "stop_sequence",
					content: [{ type: "text", text: "API Error: 529 Overloaded." }],
				},
			},
		]);
		const store = new ClaudeSessionStore(claudeRoot);
		const assistant = assistantOf(await store.load((await store.list())[0]!));
		expect([assistant.stopReason, assistant.errorStatus]).toEqual(["error", 529]);
	});

	it("selects the last real model and ignores synthetic error turns", async () => {
		const mixed = await loadClaudeModelHistory(["claude-sonnet-4-5", "<synthetic>"]);
		expect(mixed.buildSessionContext().models.default).toBe("anthropic/claude-sonnet-4-5");
		const syntheticOnly = await loadClaudeModelHistory(["<synthetic>"]);
		expect(syntheticOnly.buildSessionContext().models.default).toBeUndefined();
		expect(assistantOf(syntheticOnly)).toMatchObject({ model: "<synthetic>", stopReason: "error" });
	});

	it("recognizes legacy history keys and .projects storage", async () => {
		const cwd = path.join(tempRoot, "legacy");
		const id = "22222222-2222-4222-8222-222222222222";
		await writeJsonl(path.join(claudeRoot, "history.jsonl"), [
			{ session_id: id, ts: 1_735_689_600_000, text: "Legacy prompt" },
		]);
		await writeJsonl(claudeSessionPath(cwd, id, claudeRoot, ".projects"), [
			claudeUser("Legacy prompt", { cwd, timestamp: "2025-01-01T00:00:00.000Z" }),
		]);
		const sessions = await new ClaudeSessionStore(claudeRoot).list();
		expect(sessions).toHaveLength(1);
		expect(sessions[0]?.firstMessage).toBe("Legacy prompt");
		expect(sessions[0]?.created.toISOString()).toBe("2025-01-01T00:00:00.000Z");
	});

	it.each(["project-with-hyphen", "my_project.v2"])(
		"defaults to CLAUDE_CONFIG_DIR and maps %s to its registered project path",
		async name => {
			const root = path.join(tempRoot, "relocated-claude");
			const nativeCwd = path.join(tempRoot, name);
			const cwd = process.platform === "win32" ? nativeCwd.replaceAll("\\", "/") : nativeCwd;
			process.env.CLAUDE_CONFIG_DIR = root;
			await Bun.write(path.join(root, ".claude.json"), JSON.stringify({ projects: { [cwd]: {} } }));
			const sessionPath = await writeJsonl(claudeSessionPath(cwd, "relocated", root), [claudeUser("Relocated")]);
			const sessions = await new ClaudeSessionStore().list();
			expect(sessions).toHaveLength(1);
			expect(sessions[0]).toMatchObject({ cwd, path: sessionPath });
		},
	);
});

describe("CodexSessionStore", () => {
	it("lists current indexed sessions without opening rollout files", async () => {
		const root = path.join(tempRoot, ".codex");
		await fs.mkdir(root, { recursive: true });
		const database = new Database(path.join(root, "state_5.sqlite"));
		try {
			database.run(
				"CREATE TABLE threads (id TEXT, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, cwd TEXT, title TEXT, first_user_message TEXT)",
			);
			database.run("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)", [
				"33333333-3333-4333-8333-333333333333",
				"sessions/missing.jsonl",
				1_767_225_600,
				1_767_225_660,
				path.join(tempRoot, "codex-project"),
				"Indexed Codex",
				"Indexed prompt",
			]);
		} finally {
			database.close();
		}
		const sessions = await new CodexSessionStore(root).list();
		expect(sessions).toHaveLength(1);
		expect(sessions[0]).toMatchObject({
			id: "33333333-3333-4333-8333-333333333333",
			title: "Indexed Codex",
			firstMessage: "Indexed prompt",
		});
		expect(sessions[0]?.modified.toISOString()).toBe("2026-01-01T00:01:00.000Z");
	});

	it("lists and converts legacy rollouts with complete tool linkage", async () => {
		const root = path.join(tempRoot, ".codex");
		const id = "44444444-4444-4444-8444-444444444444";
		await writeJsonl(path.join(root, "session_index.jsonl"), [
			{ id, thread_name: "Legacy Codex", updated_at: "2025-01-01T00:00:12.000Z" },
		]);
		const replacementHistory = [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "Retained context" }] },
			{ type: "compaction", encrypted_content: "encrypted-compaction" },
		];
		const records: Array<[string, Record<string, unknown>]> = [
			["session_meta", { id, cwd: path.join(tempRoot, "codex-project") }],
			["turn_context", { model: "gpt-5.3-codex" }],
			["response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Inspect" }] }],
			["response_item", { type: "reasoning", summary: [{ type: "summary_text", text: "Plan" }] }],
			[
				"response_item",
				{ type: "function_call", call_id: "call-codex", name: "read", arguments: '{"path":"file.ts"}' },
			],
			["response_item", { type: "function_call_output", call_id: "call-codex", output: "file contents" }],
			["compacted", { message: "", replacement_history: replacementHistory }],
			["turn_context", { model: "gpt-5.3-codex" }],
			["response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] }],
			["event_msg", { type: "web_search_end", call_id: "call-web", query: "docs", action: { query: "docs" } }],
			["response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done" }] }],
			["event_msg", { type: "thread_name_updated", thread_name: "Imported Codex" }],
		];
		await writeJsonl(
			path.join(root, ".sessions", "2025", "01", "01", `rollout-${id}.jsonl`),
			records.map(([type, payload], second) => ({
				type,
				timestamp: `2025-01-01T00:00:${String(second).padStart(2, "0")}.000Z`,
				payload,
			})),
		);
		const store = new CodexSessionStore(root);
		const info = (await store.list())[0]!;
		const manager = await store.load(info);

		expect(info.title).toBe("Legacy Codex");
		expect(manager.getSessionFile()).toBeUndefined();
		expect(manager.getSessionName()).toBe("Imported Codex");
		const entries = manager.getEntries();
		expect(entries.some(e => e.type === "model_change" && e.model === "openai-codex/gpt-5.3-codex")).toBe(true);
		const compaction = entries.find(entry => entry.type === "compaction");
		if (compaction?.type !== "compaction") throw new Error("Missing imported Codex compaction");
		expect(compaction.firstKeptEntryId).toBe(compaction.id);
		expect(compaction.preserveData).toEqual({
			openaiRemoteCompaction: {
				provider: "openai-codex",
				replacementHistory,
				compactionItem: replacementHistory[1],
			},
		});
		const active = buildSessionContext(entries).messages;
		expect(active.map(message => message.role)).toEqual([
			"compactionSummary",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(active[0]).toMatchObject({
			providerPayload: { type: "openaiResponsesHistory", provider: "openai-codex", items: replacementHistory },
		});
		expect(active[1]).toMatchObject({ role: "user", content: [{ type: "text", text: "Continue" }] });
		const transcript = buildSessionContext(entries, undefined, undefined, { transcript: true }).messages;
		expect(transcript.map(message => message.role)).toEqual([
			"user",
			"assistant",
			"assistant",
			"toolResult",
			"compactionSummary",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(transcript[0]).toMatchObject({ role: "user", content: [{ type: "text", text: "Inspect" }] });
		const messages = entries.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		const callIds = messages.flatMap(message =>
			message.role === "assistant" ? message.content.flatMap(b => (b.type === "toolCall" ? [b.id] : [])) : [],
		);
		const resultIds = messages.flatMap(message => (message.role === "toolResult" ? [message.toolCallId] : []));
		expect(callIds.toSorted()).toEqual(["call-codex", "call-web"]);
		expect(resultIds.toSorted()).toEqual(["call-codex", "call-web"]);
	});
});

describe("AgySessionStore", () => {
	const id = "55555555-5555-4555-8555-555555555555";
	const subagentId = "66666666-6666-4666-8666-666666666666";
	const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

	async function createAgyFixture(): Promise<{ root: string; cwd: string }> {
		const root = path.join(tempRoot, "antigravity-cli");
		const cwd = path.join(tempRoot, "agy-project");
		const logs = path.join(root, "brain", id, ".system_generated", "logs");
		const image = path.join(logs, "media", "step_4_media_0.png");
		const outside = path.join(tempRoot, "outside.png");
		const linked = path.join(logs, "media", "linked.png");
		await fs.mkdir(path.dirname(image), { recursive: true });
		await Bun.write(image, png);
		await Bun.write(outside, png);
		await fs.symlink(outside, linked);
		const database = new Database(path.join(root, "conversation_summaries.db"));
		try {
			database.run(
				"CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER, last_modified_time DATETIME, workspace_uris TEXT, nesting_depth INTEGER)",
			);
			const insert = database.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)");
			const workspace = JSON.stringify([`file://${cwd}`]);
			insert.run(id, "Agy Title", "Agy preview", 9, "2026-01-02 03:04:05.123456+00:00", workspace, 0);
			insert.run(subagentId, "Subagent", "", 1, "2026-01-03 00:00:00+00:00", workspace, 1);
			insert.run(
				"77777777-7777-4777-8777-777777777777",
				"No transcript",
				"",
				1,
				"2026-01-04 00:00:00+00:00",
				workspace,
				0,
			);
		} finally {
			database.close();
		}
		await writeJsonl(path.join(root, "brain", subagentId, ".system_generated", "logs", "transcript_full.jsonl"), [
			{ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-01-03T00:00:00Z", content: "sub" },
		]);
		await writeJsonl(path.join(logs, "transcript_full.jsonl"), [
			{
				step_index: 0,
				type: "USER_INPUT",
				status: "DONE",
				created_at: "2026-01-02T03:00:00Z",
				content:
					"<USER_REQUEST>\nInspect the build\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-01-02T08:30:00+05:30.\n</ADDITIONAL_METADATA>",
			},
			{
				step_index: 1,
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: "2026-01-02T03:00:01Z",
				model: "gemini-4-neon-high",
				input_tokens: 100,
				cache_read_tokens: 40,
				output_tokens: 7,
				thinking: "Check the files",
				tool_calls: [
					{ name: "run_command", args: { CommandLine: "ls", toolSummary: "List files" } },
					{ name: "view_file", args: { AbsolutePath: "/missing" } },
				],
			},
			{
				step_index: 3,
				type: "GENERIC",
				status: "ERROR",
				created_at: "2026-01-02T03:00:03Z",
				content: "Encountered error in step execution: file does not exist",
				error: "file does not exist",
			},
			{
				step_index: 2,
				type: "GENERIC",
				status: "DONE",
				created_at: "2026-01-02T03:00:02Z",
				content: "Command output:\nfile.ts",
			},
			{
				step_index: 4,
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: "2026-01-02T03:00:04Z",
				model: "gemini-4-neon-high",
				tool_calls: [{ name: "browser_screenshot", args: {} }],
			},
			{
				step_index: 5,
				type: "GENERIC",
				status: "DONE",
				created_at: "2026-01-02T03:00:05Z",
				content: "Captured",
				media: [
					{ mime_type: "image/png", uri: `file://${image}` },
					{ mime_type: "image/png", uri: `file://${outside}` },
					{ mime_type: "image/png", uri: `file://${linked}` },
				],
			},
			{
				step_index: 6,
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: "2026-01-02T03:00:06Z",
				model: "gemini-4-neon-high",
				tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 99" } }],
			},
			{
				step_index: 8,
				type: "SYSTEM_MESSAGE",
				status: "DONE",
				created_at: "2026-01-02T03:00:08Z",
				content: "Task task-6 finished",
			},
			{
				step_index: 9,
				type: "CHECKPOINT",
				status: "DONE",
				created_at: "2026-01-02T03:00:09Z",
				input_tokens: 10,
				cache_read_tokens: 90,
				content: "# Resuming from a compaction\nSummary",
			},
			{
				step_index: 10,
				type: "USER_INPUT",
				status: "DONE",
				created_at: "2026-01-02T03:00:10Z",
				content: "<USER_REQUEST>\ncontinue\n</USER_REQUEST>",
			},
			{
				step_index: 11,
				type: "PLANNER_RESPONSE",
				status: "ERROR",
				created_at: "2026-01-02T03:00:11Z",
				model: "claude-opus-5-5",
				error: "stream reading error",
			},
			{
				step_index: 12,
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: "2026-01-02T03:00:12Z",
				model: "claude-opus-5-5",
				tool_calls: [
					{ name: "run_command", args: { CommandLine: "make" } },
					{ name: "view_file", args: { AbsolutePath: "/build.log" } },
				],
			},
			{
				step_index: 14,
				type: "GENERIC",
				status: "DONE",
				created_at: "2026-01-02T03:00:14Z",
				content: "build.log contents",
			},
		]);
		return { root, cwd };
	}

	it("lists top-level conversations that have a transcript", async () => {
		const { root, cwd } = await createAgyFixture();

		const sessions = await new AgySessionStore(root).list();

		expect(sessions).toHaveLength(1);
		expect(sessions[0]).toMatchObject({
			source: "agy",
			id,
			cwd,
			title: "Agy Title",
			firstMessage: "Agy preview",
			messageCount: 9,
		});
		expect(sessions[0]?.modified.toISOString()).toBe("2026-01-02T03:04:05.123Z");
	});

	it("pairs tool results with calls in step order, keeps agy tool names, and splits effort from model ids", async () => {
		const { root } = await createAgyFixture();
		const store = new AgySessionStore(root);
		const info = (await store.list())[0];
		if (!info) throw new Error("agy fixture was not listed");

		const manager = await store.load(info);
		const entries = manager.getEntries();

		expect(manager.getSessionName()).toBe("Agy Title");
		expect(
			entries
				.filter(entry => entry.type === "model_change")
				.map(entry => entry.type === "model_change" && entry.model),
		).toEqual(["antigravity-cli/gemini-4-neon", "antigravity-cli/claude-opus-5-5"]);
		expect(
			entries
				.filter(entry => entry.type === "thinking_level_change")
				.map(entry => entry.type === "thinking_level_change" && entry.thinkingLevel),
		).toEqual(["high", "medium"]);
		const messages = entries.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		expect(messages[0]).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "Inspect the build" }],
			timestamp: Date.parse("2026-01-02T03:00:00Z"),
		});
		expect(messages[1]).toMatchObject({
			role: "assistant",
			provider: "antigravity-cli",
			api: "antigravity-acp",
			model: "gemini-4-neon",
			stopReason: "toolUse",
			usage: { input: 100, cacheRead: 40, output: 7, totalTokens: 147 },
			content: [
				{ type: "thinking", thinking: "Check the files" },
				{
					type: "toolCall",
					id: "agy-1-0",
					name: "run_command",
					arguments: { CommandLine: "ls", toolSummary: "List files" },
				},
				{ type: "toolCall", id: "agy-1-1", name: "view_file", arguments: { AbsolutePath: "/missing" } },
			],
		});
		expect(messages[2]).toMatchObject({
			role: "toolResult",
			toolCallId: "agy-1-0",
			toolName: "run_command",
			isError: false,
			content: [{ type: "text", text: "Command output:\nfile.ts" }],
		});
		expect(messages[3]).toMatchObject({
			role: "toolResult",
			toolCallId: "agy-1-1",
			toolName: "view_file",
			isError: true,
		});
		expect(messages[5]).toMatchObject({
			role: "toolResult",
			toolCallId: "agy-4-0",
			content: [
				{ type: "text", text: "Captured" },
				{ type: "image", mimeType: "image/png", data: Buffer.from(png).toString("base64") },
			],
		});
		expect(messages[7]).toMatchObject({
			role: "user",
			synthetic: true,
			content: [{ type: "text", text: "Task task-6 finished" }],
		});
		expect(messages.find(message => message.role === "assistant" && message.stopReason === "error")).toMatchObject({
			model: "claude-opus-5-5",
			errorMessage: "stream reading error",
		});
		// Step 13 is missing, so step 14 cannot be attributed to either call of step 12.
		expect(
			messages.filter(message => message.role === "toolResult" && message.toolCallId.startsWith("agy-12-")),
		).toEqual([]);
		// A bare model id resumes at that model's default effort, not the previous suffix's.
		expect(buildSessionContext(entries)).toMatchObject({
			thinkingLevel: "medium",
			models: { default: "antigravity-cli/claude-opus-5-5" },
		});

		const compaction = entries.find(entry => entry.type === "compaction");
		if (compaction?.type !== "compaction") throw new Error("Missing imported agy compaction");
		expect(compaction).toMatchObject({ firstKeptEntryId: compaction.id, tokensBefore: 100 });
		// The active context drops the content-less failed turn and strips step 12's unpaired calls,
		// which leaves that turn empty too; the transcript view keeps both.
		const active = buildSessionContext(entries);
		expect(active.messages.map(message => message.role)).toEqual(["compactionSummary", "user"]);
		// The interrupted `sleep 99` call has no result step; history keeps it unpaired like other importers.
		const transcript = buildSessionContext(entries, undefined, undefined, { transcript: true });
		expect(transcript.messages.map(message => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"toolResult",
			"assistant",
			"toolResult",
			"assistant",
			"user",
			"compactionSummary",
			"user",
			"assistant",
			"assistant",
		]);
	});
});

it("persists a foreign session with a fresh OMP identity and source provenance", async () => {
	const { info, store } = await createClaudeFixture();
	const sessionDir = path.join(tempRoot, "omp-sessions");
	const persisted = await persistForeignSession(store, info, { sessionDir, suppressBreadcrumb: true });
	const sessionFile = persisted.getSessionFile()!;
	await persisted.close();
	const reopened = await SessionManager.open(sessionFile, sessionDir, new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	try {
		expect(reopened.getSessionId()).not.toBe(info.id);
		expect(reopened.getSessionName()).toBe("Imported Claude");
		expect(
			reopened.getEntries().find(entry => entry.type === "custom" && entry.customType === "foreign_session_import"),
		).toMatchObject({ data: { source: "claude", sourceId: info.id, sourcePath: info.path, sourceCwd: info.cwd } });
	} finally {
		await reopened.close();
	}
});
