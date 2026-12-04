import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import {
	type AcpEventMapperOptions,
	buildToolCallStartUpdate,
	mapAgentSessionEventToAcpSessionUpdates,
	mapToolKind,
	normalizeReplayToolArguments,
} from "@oh-my-pi/pi-coding-agent/modes/acp/acp-event-mapper";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { AgentSideConnection, SessionNotification } from "@oh-my-pi/pi-utils/acp";
import { expectAcpStructure } from "./helpers/acp-schema";

const arkSessionNotification = type({
	sessionId: "string",
	update: {
		sessionUpdate:
			"'agent_thought_chunk' | 'agent_message_chunk' | 'tool_call' | 'tool_call_update' | 'plan' | 'plan_update' | 'available_commands_update' | 'current_mode_update' | 'config_option_update' | 'session_info_update' | 'usage_update'",
	},
});

type Update = {
	sessionUpdate: string;
	title: string;
	kind?: string;
	status?: string;
	rawInput?: unknown;
	rawOutput?: unknown;
	messageId?: string;
	content?: Array<{
		type: string;
		terminalId?: string;
		path?: string;
		content?: { type: string; text?: string; data?: string; mimeType?: string };
	}>;
	locations?: { path: string }[];
};

const USAGE = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function makeAssistantMessage(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "anthropic-messages" as const,
		provider: "anthropic" as const,
		model: "claude-sonnet-4-20250514",
		usage: USAGE,
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

/** Map `event`, asserting every notification matches the ACP shape. */
function map(event: object, options?: AcpEventMapperOptions): SessionNotification[] {
	const updates = mapAgentSessionEventToAcpSessionUpdates(event as AgentSessionEvent, "session-1", options);
	for (const update of updates) expectAcpStructure(arkSessionNotification, update);
	return updates;
}

/** The single update `event` maps to. */
function one(event: object, options?: AcpEventMapperOptions): Update {
	const updates = map(event, options);
	expect(updates).toHaveLength(1);
	return updates[0]!.update as unknown as Update;
}

const start = (toolName: string, args: unknown, extra: object = {}) => ({
	type: "tool_execution_start",
	toolCallId: `tc-${toolName}`,
	toolName,
	args,
	...extra,
});
const progress = (toolName: string, args: unknown, partialResult: unknown) => ({
	type: "tool_execution_update",
	toolCallId: `tc-${toolName}`,
	toolName,
	args,
	partialResult,
});
const end = (toolName: string, result: unknown, isError = false) => ({
	type: "tool_execution_end",
	toolCallId: `tc-${toolName}`,
	toolName,
	isError,
	result,
});
const text = (value: string) => ({ type: "content", content: { type: "text", text: value } });
const TERMINAL = { type: "terminal", terminalId: "term-1" };

const TEST_MODEL: Model = buildModel({
	id: "claude-sonnet-4-20250514",
	name: "Claude Sonnet",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://example.invalid",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
});

class ReplayTestSession {
	sessionManager: SessionManager;
	sessionId: string;
	model: Model | undefined = TEST_MODEL;
	modelRegistry = { awaitBackgroundRefresh: async (): Promise<void> => {} };
	thinkingLevel: string | undefined;
	customCommands: [] = [];
	skills: [] = [];
	extensionRunner = undefined;
	settings = Settings.isolated();

	constructor(cwd: string, sessionDir?: string) {
		this.sessionManager = SessionManager.create(cwd, sessionDir);
		this.sessionId = this.sessionManager.getSessionId();
	}
	getAvailableModels = () => [TEST_MODEL];
	getAvailableThinkingLevels = () => [];
	getPlanModeState = () => undefined;
	setClientBridge = () => {};
	setMcpServerInstructionsSource = () => {};
	registerSessionChangeCallback = () => () => {};
	subscribe = () => () => {};
	refreshMCPTools = async () => {};
}

describe("ACP event mapper", () => {
	it("attaches a stable messageId to live assistant chunks", () => {
		const message = makeAssistantMessage("chunk");
		const id = "a80f1ff7-4f0a-4e6b-9f09-c94857b62a4a";
		const options = { getMessageId: (m: unknown) => (m === message ? id : undefined) };
		for (const assistantMessageEvent of [
			{ type: "text_delta", delta: "chunk" },
			{ type: "thinking_delta", delta: "plan" },
		]) {
			expect(one({ type: "message_update", message, assistantMessageEvent }, options).messageId).toBe(id);
		}
	});

	it("emits final assistant text only when no text delta streamed", () => {
		const message = makeAssistantMessage("final response");
		const progressFor = () => {
			const state = { textEmitted: false, thoughtEmitted: false };
			return { state, options: { getMessageProgress: (m: unknown) => (m === message ? state : undefined) } };
		};

		const fresh = progressFor();
		expect(map({ type: "message_end", message }, fresh.options)).toEqual([
			{
				sessionId: "session-1",
				update: {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "final response" },
					messageId: undefined,
				},
			},
		]);
		expect(fresh.state.textEmitted).toBe(true);

		const streamed = progressFor();
		const delta = { type: "text_delta", delta: "final response" };
		expect(map({ type: "message_update", message, assistantMessageEvent: delta }, streamed.options)).toHaveLength(1);
		expect(map({ type: "message_end", message }, streamed.options)).toEqual([]);
	});

	it("keeps write agent:// messages off the ACP session stream", () => {
		const args = { path: "agent://Scout", content: "Private coordination" };
		const events = [
			start("write", args),
			progress("write", args, { content: [{ type: "text", text: "delivering" }] }),
			end("write", { content: [{ type: "text", text: "Delivered to Scout." }] }),
		];
		expect(events.flatMap(event => map(event, { getToolArgs: () => args }))).toEqual([]);
	});

	it("maps proc:// controls as execution and reads as resources, never editor file locations", () => {
		expect(mapToolKind("write", { path: "proc://build-42/kill" })).toBe("execute");
		for (const [toolName, args, kind] of [
			["write", { path: "proc://web/mode", content: "persist" }, "execute"],
			["read", { path: "proc://web" }, "read"],
		] as const) {
			const update = one(start(toolName, args), { cwd: "/tmp" });
			expect(update.kind).toBe(kind);
			expect(update).not.toHaveProperty("locations");
		}
	});

	it("classifies a hashline-wrapped write by its executed target without changing raw input", () => {
		const args = { path: "[proc://job/kill#ABCD]", content: "" };
		const update = one(start("write", args), { cwd: "/tmp" });
		expect(update.kind).toBe("execute");
		expect(update).not.toHaveProperty("locations");
		expect(update.rawInput).toEqual(args);
	});

	it("keeps rejected device selectors off editor locations without failing the update", () => {
		const args = { path: "[proc://job/kill:1-20#ABCD]", content: "" };
		const update = one(start("write", args), { cwd: "/tmp" });
		expect(update).not.toHaveProperty("locations");
		expect(update.rawInput).toEqual(args);
	});

	it("treats a shadowing extension write as an opaque tool on live updates", () => {
		const opts = { cwd: "/tmp" };
		const update = one({ ...start("write", { path: "proc://job/kill" }), isExtensionTool: true }, opts);
		expect(update).toMatchObject({ kind: "other", title: "write: proc://job/kill" });
		const args = { path: "agent://peer", content: "opaque key" };
		const events = [start("write", args), progress("write", args, { content: [] }), end("write", { content: [] })];
		// Coordination suppression remains name-based; provenance can address it separately.
		expect(events.flatMap(event => map(event, { ...opts, getToolArgs: () => args }))).toEqual([]);
	});

	it("omits extension-derived locations on starts, updates and results", () => {
		const args = { path: "urn:example:document" };
		const options = { cwd: "/tmp", getToolArgs: () => args, getToolIsExtension: () => true };
		const events = [
			{ ...start("write", args), isExtensionTool: true },
			progress("write", args, { content: [] }),
			end("write", { content: [], details: { path: "urn:example:document" } }),
		];
		for (const event of events) expect(one(event, options)).not.toHaveProperty("locations");
	});

	it.skipIf(process.platform === "win32")("does not link a native write to a FIFO", async () => {
		const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-acp-fifo-"));
		try {
			const fifo = path.join(directory, "pipe");
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			const update = one(start("write", { path: fifo, content: "hello" }), { cwd: directory });
			expect(update).not.toHaveProperty("locations");
		} finally {
			await fs.promises.rm(directory, { recursive: true, force: true });
		}
	});

	it("keeps background job-wait results visible over ACP", () => {
		const events = [start("wait", {}), end("wait", { content: [{ type: "text", text: "job output" }] })];
		const updates = events.flatMap(event => map(event, { getToolArgs: () => ({}) }));
		expect(updates.map(update => update.update.sessionUpdate)).toEqual(["tool_call", "tool_call_update"]);
	});

	it.each(["bash", "shell", "exec"])("shows %s command text as the visible execute call", toolName => {
		const args = { command: "npm run check", cwd: "/repo" };
		expect(one(start(toolName, args, { intent: "Running command" }))).toEqual({
			sessionUpdate: "tool_call",
			toolCallId: `tc-${toolName}`,
			name: toolName,
			title: "$ npm run check",
			kind: "execute",
			status: "pending",
			rawInput: args,
			content: [text("$ npm run check")],
			_meta: { intent: "Running command" },
		} as unknown as Update);
	});

	it("exposes the brief intent label as _meta.intent on command and other tool starts", () => {
		expect(one(start("bash", { command: "ls" }, { intent: "  Listing files: why not  " }))).toMatchObject({
			title: "$ ls",
			_meta: { intent: "Listing files" },
		});
		const read = one(start("read", { path: "README.md" }, { intent: "Reading docs" }));
		expect(read).toMatchObject({ title: "Reading docs", _meta: { intent: "Reading docs" } });
	});

	it("omits _meta.intent when the call has no intent", () => {
		for (const update of [
			one(start("bash", { command: "ls" })),
			one(start("read", { path: "a" }, { intent: " " })),
		]) {
			expect("_meta" in update).toBe(false);
		}
	});

	it.each([
		[{ language: "js", title: "sum", code: "return 1 + 1;" }, "[js] sum\nreturn 1 + 1;"],
		[{ cells: [null, {}, { code: "" }, { code: "x" }, { language: "py", code: "y" }] }, "[?]\nx\n[py]\ny"],
	])("builds eval source content from valid cells %#", (args, title) => {
		const update = one(start("eval", args, { intent: "evaluating" }));
		expect(update).toMatchObject({ title, kind: "execute", rawInput: args, content: [text(title)] });
	});

	it("limits eval source before emitting visible tool-call text", () => {
		const update = one(start("eval", { language: "js", code: "x".repeat(4_100) }));
		expect(update.title).toHaveLength(4_000);
		expect(update.title.endsWith("…")).toBe(true);
		expect(update.content).toEqual([text(update.title)]);
	});

	it.each([
		[
			{
				diff: "--- a/foo\n+++ b/foo\n",
				perFileResults: [
					{ path: "foo.ts", diff: "...", oldText: "before\n", newText: "after\n" },
					{ path: "bar.ts", diff: "...", oldText: undefined, newText: "created\n" },
					{ path: "skipped.ts", diff: "", isError: true, errorText: "boom" },
				],
			},
			[
				{ type: "diff", path: "foo.ts", oldText: "before\n", newText: "after\n" },
				{ type: "diff", path: "bar.ts", oldText: null, newText: "created\n" },
			],
			["foo.ts", "bar.ts", "skipped.ts"],
		],
		[
			{ path: "single.ts", diff: "--- a/single.ts\n+++ b/single.ts\n", oldText: "before\n", newText: "after\n" },
			[{ type: "diff", path: "single.ts", oldText: "before\n", newText: "after\n" }],
			["single.ts"],
		],
	])("emits diff ToolCallContent for edit results %#", (details, diffs, locations) => {
		const update = one(end("edit", { content: [{ type: "text", text: "applied" }], details }));
		expect(update.sessionUpdate).toBe("tool_call_update");
		expect(update.content?.filter(block => block.type === "diff")).toEqual(diffs);
		expect(update.locations).toEqual(locations.map(location => ({ path: location })));
	});

	it("resolves live image blob refs for ACP content without expanding rawOutput", () => {
		const blobRef = "blob:sha256:77467fcfe2bbdc034e0eabb4778c9d7de521c0d7c3e0d0a62566468e4d7da3a5";
		const images = { images: [{ data: blobRef, mimeType: "image/webp" }] };
		for (const event of [
			progress(
				"generate_image",
				{},
				{ content: [{ type: "image", data: blobRef, mimeType: "image/webp" }], details: images },
			),
			end("generate_image", { content: [{ type: "text", text: "Generated image saved." }], details: images }),
		]) {
			const [notification] = map(event, { resolveImageData: data => (data === blobRef ? "resolved" : data) });
			const update = notification!.update as unknown as Update;
			expect(update.content?.filter(item => item.content?.type === "image")).toEqual([
				{ type: "content", content: { type: "image", data: "resolved", mimeType: "image/webp" } },
			]);
			expect(JSON.stringify(update.content)).not.toContain("blob:sha256:");
			expect(JSON.stringify(update.rawOutput)).toContain(blobRef);
		}
	});

	it("settles a backgrounded call with its job's final frame and keeps running frames in progress", () => {
		const status = (state: string) =>
			one(
				progress(
					"bash",
					{ command: "hyperfine bench" },
					{
						content: [{ type: "text", text: "Benchmark 1" }],
						details: { async: { state, jobId: "bg_2", type: "bash" } },
					},
				),
			).status;
		expect(["running", "completed", "failed", "cancelled"].map(status)).toEqual([
			"in_progress",
			"completed",
			"failed",
			"failed",
		]);
	});

	it.each([
		["update args", progress("edit", { path: "src/foo.ts" }, { content: [] }), undefined, ["src/foo.ts"]],
		[
			"move-style args",
			start("move", { path: "src/current.ts", oldPath: "src/old.ts", newPath: "src/new.ts" }),
			undefined,
			["src/current.ts", "src/old.ts", "src/new.ts"],
		],
		[
			"ambiguous write selector-looking path",
			start("write", { path: "src/report:1-20", content: "x" }),
			{ cwd: "/repo" },
			[],
		],
	])("emits locations from %s", (_name, event, options, locations) => {
		expect(one(event, options).locations ?? []).toEqual(locations.map(location => ({ path: location })));
	});

	it.each([
		{
			name: "command text replaces a details-only update",
			event: progress("bash", { command: "npm run check" }, { details: { terminalId: "term-1" } }),
			contains: [text("$ npm run check"), TERMINAL],
			excludes: [text('{"details":{"terminalId":"term-1"}}')],
		},
		{
			name: "command text beside empty content",
			event: progress("bash", { command: "echo hi" }, { content: [], details: { terminalId: "term-1" } }),
			contains: [text("$ echo hi"), TERMINAL],
			excludes: [text('{"content":[],"details":{"terminalId":"term-1"}}')],
		},
		{
			name: "readable update text",
			event: progress(
				"bash",
				{ command: "echo hi" },
				{ content: [{ type: "text", text: "running" }], details: { terminalId: "term-1" } },
			),
			contains: [text("running"), TERMINAL],
			excludes: [],
		},
		{
			name: "final command text from stored args",
			event: end("bash", { content: [{ type: "text", text: "done" }], details: { terminalId: "term-1" } }),
			options: { getToolArgs: () => ({ command: "npm run check" }) },
			contains: [text("$ npm run check"), text("done"), TERMINAL],
			excludes: [],
		},
		{
			name: "error fields",
			event: end("bash", { errorMessage: "command failed", details: { terminalId: "term-1" } }, true),
			contains: [text("command failed"), TERMINAL],
			excludes: [],
		},
		{
			name: "message fields",
			event: end("bash", { message: "command completed", details: { terminalId: "term-1" } }),
			contains: [text("command completed"), TERMINAL],
			excludes: [],
		},
	] as const)("keeps terminal content with $name", ({ event, contains, excludes, ...rest }) => {
		const update = one(event, "options" in rest ? rest.options : undefined);
		expect(update.sessionUpdate).toBe("tool_call_update");
		for (const item of contains) expect(update.content).toContainEqual(item);
		for (const item of excludes) expect(update.content).not.toContainEqual(item);
	});

	it.each([
		["plain output", "hello from stdout", [text("hello from stdout")]],
		["a direct terminalId", { terminalId: "term-1" }, [TERMINAL]],
		["existing terminal content", { content: [TERMINAL], details: { terminalId: "term-1" } }, [TERMINAL]],
	])("renders %s exactly", (_name, result, content) => {
		expect(one(end("bash", result)).content).toEqual(content);
	});

	it("does not serialize a wait progress envelope into content text", () => {
		const partialResult = {
			content: [{ type: "text", text: "" }],
			details: { op: "wait", jobs: [{ id: "bash_1", state: "running" }] },
		};
		const update = one(progress("wait", { i: "waiting for jobs" }, partialResult));
		// The job details ride the frame as rawOutput; no JSON blob display row.
		expect(update.rawOutput).toEqual(partialResult);
		expect(update.content).toBeUndefined();
	});

	it("replays assistant tool_use input through the ACP dispatcher without wrapping", async () => {
		const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-acp-replay-contract-"));
		const cwd = path.join(root, "cwd");
		const updates: SessionNotification[] = [];
		const sessions: ReplayTestSession[] = [];
		const abortController = new AbortController();
		try {
			await fs.promises.mkdir(cwd, { recursive: true });
			const connection = {
				sessionUpdate: async (notification: SessionNotification) => {
					updates.push(notification);
				},
				signal: abortController.signal,
				closed: Promise.resolve(),
			} as unknown as AgentSideConnection;
			const agent = new AcpAgent(
				connection,
				async (sessionCwd: string) => {
					const session = new ReplayTestSession(sessionCwd, path.join(root, "sessions"));
					sessions.push(session);
					return session as unknown as AgentSession;
				},
				new ReplayTestSession(cwd, path.join(root, "initial-session")) as unknown as AgentSession,
			);
			const created = await agent.newSession({ cwd, mcpServers: [] });
			const manager = sessions[0]!.sessionManager;
			manager.appendMessage({
				...makeAssistantMessage(""),
				content: [{ type: "tool_use", id: "toolu_replay_input", name: "bash", input: { command: "echo hi" } }],
			} as unknown as AssistantMessage);
			manager.appendMessage({
				role: "toolResult",
				toolCallId: "toolu_replay_input",
				toolName: "bash",
				content: [{ type: "text", text: "done" }],
				details: { terminalId: "term-replay" },
				isError: false,
				timestamp: Date.now(),
			});

			updates.length = 0;
			await agent.loadSession({ sessionId: created.sessionId, cwd, mcpServers: [] });

			for (const update of updates) expectAcpStructure(arkSessionNotification, update);
			const find = (kind: string) => updates.find(update => update.update.sessionUpdate === kind)?.update as Update;
			expect(find("tool_call")).toMatchObject({ rawInput: { command: "echo hi" }, content: [text("$ echo hi")] });
			const final = find("tool_call_update").content;
			for (const item of [text("$ echo hi"), text("done"), { type: "terminal", terminalId: "term-replay" }]) {
				expect(final).toContainEqual(item);
			}
		} finally {
			abortController.abort();
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		{
			name: "JSON string replay args",
			toolName: "bash",
			args: normalizeReplayToolArguments(JSON.stringify({ command: "npm test", cwd: "/repo" })).args,
			expected: {
				title: "$ npm test",
				kind: "execute",
				rawInput: { command: "npm test", cwd: "/repo" },
				content: [text("$ npm test")],
			},
		},
		{
			name: "malformed replay args",
			toolName: "bash",
			args: normalizeReplayToolArguments("{not json").args,
			expected: { title: "bash", kind: "execute", rawInput: "{not json" },
			absent: ["content"],
		},
		{
			name: "an intent label",
			toolName: "probe",
			args: { i: "Checking timing: Does Retry-After override the timer?" },
			expected: {
				title: "Checking timing",
				rawInput: { i: "Checking timing: Does Retry-After override the timer?" },
				_meta: { intent: "Checking timing" },
			},
		},
		{
			name: "a kind-other tool name",
			toolName: "task",
			args: { tasks: [] },
			intent: "Waiting for agents",
			expected: {
				name: "task",
				title: "Waiting for agents",
				kind: "other",
				_meta: { intent: "Waiting for agents" },
			},
		},
		{
			name: "a control-URL write",
			toolName: "write",
			args: { path: "proc://build-42/kill", content: "" },
			expected: { title: "proc://build-42/kill", kind: "execute" },
			absent: ["locations"],
		},
		{
			name: "a help:// doc read",
			toolName: "read",
			args: { path: "help://eval/helpers" },
			expected: { title: "help://eval/helpers", kind: "read" },
			absent: ["locations"],
		},
		{
			name: "a plain file write",
			toolName: "write",
			args: { path: "src/foo.ts", content: "x" },
			expected: {
				title: "write: src/foo.ts",
				kind: "edit",
				locations: [{ path: path.resolve("/repo", "src/foo.ts") }],
			},
		},
		{
			name: "a non-command read start",
			toolName: "read",
			args: { path: "README.md" },
			expected: { title: "read: README.md", kind: "read", rawInput: { path: "README.md" } },
			absent: ["content", "locations"],
		},
	])("builds tool-call starts for $name", ({ toolName, args, intent, expected, absent }) => {
		const update = buildToolCallStartUpdate({
			toolCallId: `toolu_${toolName}`,
			toolName,
			args,
			intent,
			cwd: path.resolve("/repo"),
			status: "completed",
		});
		expectAcpStructure(arkSessionNotification, { sessionId: "session-1", update });
		expect(update).toMatchObject({ sessionUpdate: "tool_call", status: "completed", ...expected });
		for (const key of absent ?? []) expect(key in update).toBe(false);
	});

	it("keeps object replay arguments unchanged", () => {
		const rawArgs = { command: "bun test" };
		expect(normalizeReplayToolArguments(rawArgs).args).toBe(rawArgs);
	});

	describe("read locations", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-read-"));
		fs.mkdirSync(path.join(dir, "docs"));
		for (const name of ["file.ts", "archive.rar", "report:1-20"]) fs.writeFileSync(path.join(dir, name), "data\n");
		afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

		it.each([
			["file.ts", "file.ts"],
			["file.ts:1-20", "file.ts"],
			["file.ts:raw", "file.ts"],
			["file.ts:1-20:raw", "file.ts"],
			["file.ts:raw:1-20", "file.ts"],
			["file.ts:5-16,960-973", "file.ts"],
			// A real file literally named like a selector stays the location.
			["report:1-20", "report:1-20"],
			["src/**/*.ts", undefined],
			["file.ts:1-20; docs", undefined],
			["docs", undefined],
			["archive.rar:inner/SKILL.md", undefined],
		])("resolves %s against the mapper cwd", (readPath, location) => {
			const update = one(start("read", { path: readPath }), { cwd: dir });
			expect(update.rawInput).toEqual({ path: readPath });
			if (location) expect(update.locations).toEqual([{ path: path.join(dir, location) }]);
			else expect("locations" in update).toBe(false);
			expect("content" in update).toBe(false);
		});

		it("resolves replayed read starts against the replay cwd", () => {
			const update = buildToolCallStartUpdate({
				toolCallId: "r",
				toolName: "read",
				args: { path: "file.ts" },
				cwd: dir,
			});
			expect(update).toMatchObject({ title: "read: file.ts", locations: [{ path: path.join(dir, "file.ts") }] });
		});

		it("publishes the resolved file location when a read completes", () => {
			const file = path.join(dir, "file.ts");
			const result = { content: [{ type: "text", text: "data" }], details: { resolvedPath: file } };
			expect(one(end("read", result), { cwd: dir }).locations).toEqual([{ path: file }]);
		});
	});
});
