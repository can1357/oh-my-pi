import { describe, expect, test } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import {
	dedupedNotice,
	MIN_DEDUPE_TOKENS,
	pruneSupersededToolResults,
	readToolSupersedeKey,
	SUPERSEDED_NOTICE,
	type SessionEntry,
	type SessionMessageEntry,
	type SupersedePruneConfig,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AgentContext, AgentLoopConfig, AgentTool } from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage, Message, TextContent, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { createUserMessage } from "./helpers";

const tokenizer = new Tokenizer();
const T0 = Date.UTC(2026, 10, 28, 12, 0, 0);
const STATUS_OUTPUT = "On branch dev\nChanges not staged for commit:\n\tmodified:   src/session/foo.ts\n".repeat(20);
const OTHER_OUTPUT = "On branch dev\nnothing to commit, working tree clean\n".repeat(20);

let idCounter = 0;

function messageEntry(message: AgentMessage, timestamp: number): SessionMessageEntry {
	return {
		type: "message",
		id: `entry-${idCounter++}`,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message,
	};
}

function assistant(content: AssistantMessage["content"], timestamp: number): SessionMessageEntry {
	return messageEntry(
		{
			role: "assistant",
			content,
			timestamp,
			provider: "mock",
			model: "mock",
			api: "mock",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
		},
		timestamp,
	);
}

/** A result as the agent loop records it, divergence tracked. */
function result(call: ToolCall, text: string, timestamp: number): SessionMessageEntry {
	const message: ToolResultMessage = {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError: false,
		argumentsDiverged: false,
		timestamp,
	};
	return messageEntry(message, timestamp);
}

function toolCall(name: string, args: Record<string, unknown>, record: Partial<ToolCall> = {}): ToolCall {
	return { type: "toolCall", id: `call-${idCounter++}`, name, arguments: args, ...record };
}

/** One assistant turn issuing one call, plus its result. */
function turn(
	name: string,
	args: Record<string, unknown>,
	text: string,
	timestamp: number,
	record: Partial<ToolCall> = {},
): SessionMessageEntry[] {
	const call = toolCall(name, args, record);
	return [assistant([call], timestamp), result(call, text, timestamp)];
}

/** The agent loop's record of a call whose top-level `i` it stripped as harness intent. */
const STRIPPED = { intentStripped: true } as const;
/** The agent loop's record of a call whose tool ran with arguments other than the recorded ones. */
const DIVERGED = { argumentsDiverged: true } as const;

function text(entry: SessionEntry): string {
	return (((entry as SessionMessageEntry).message as ToolResultMessage).content[0] as TextContent).text;
}

function prunedAt(entry: SessionEntry): number | undefined {
	return ((entry as SessionMessageEntry).message as ToolResultMessage).prunedAt;
}

function dedupe(entries: SessionEntry[], over: Partial<SupersedePruneConfig> = {}) {
	return pruneSupersededToolResults(entries, tokenizer, {
		dedupeIdentical: true,
		protectedTools: [],
		now: T0 + 10_000,
		...over,
	});
}

const GIT_STATUS = { command: "git status" };

/** A tool returning `output` for every call. */
function agentTool(name: string, parameters: AgentTool["parameters"], output: string): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters,
		async execute() {
			return { content: [{ type: "text", text: output }] };
		},
	};
}

/**
 * Run one prompt through the agent loop with intent tracing; returns `history`
 * plus the new messages as `message_end` emitted them, the copies a session
 * persists, so a flag set on a message after its snapshot does not count.
 */
async function runLoop(
	tools: AgentTool[],
	history: AgentMessage[],
	calls: ToolCall[],
	config: Partial<AgentLoopConfig> = {},
): Promise<AgentMessage[]> {
	const responses: MockResponse[] = [...calls.map(call => ({ content: [call] })), { content: ["done"] }];
	const mock = createMockModel({ responses });
	const context: AgentContext = { systemPrompt: [""], messages: [...history], tools };
	const convertToLlm = (messages: AgentMessage[]) =>
		messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
	const stream = agentLoop(
		[createUserMessage("read the guide")],
		context,
		{ model: mock.model, convertToLlm, intentTracing: true, ...config },
		undefined,
		mock.stream,
	);
	const persisted: AgentMessage[] = [];
	for await (const event of stream) {
		if (event.type === "message_end") persisted.push(structuredClone(event.message));
	}
	return [...history, ...persisted];
}

describe("pruneSupersededToolResults: identical-result dedupe", () => {
	test("blanks the older copy of an identical result from a later turn", () => {
		const [olderCall, older] = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0);
		const [newerCall, newer] = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0 + 1_000);

		const pruned = dedupe([olderCall, older, newerCall, newer]);

		expect(pruned.prunedCount).toBe(1);
		expect(pruned.tokensSaved).toBeGreaterThan(0);
		expect(text(older)).toBe(dedupedNotice("bash"));
		expect(prunedAt(older)).toBeDefined();
		expect(text(newer)).toBe(STATUS_OUTPUT);
		expect(prunedAt(newer)).toBeUndefined();
	});

	test("argument key order and harness intent do not split a call's identity", () => {
		const first = turn("grep", { pattern: "foo", path: "src", i: "look for foo" }, STATUS_OUTPUT, T0, STRIPPED);
		const second = turn("grep", { path: "src", pattern: "foo", i: "again" }, STATUS_OUTPUT, T0 + 1_000, STRIPPED);

		expect(dedupe([...first, ...second]).prunedCount).toBe(1);
		expect(text(first[1])).toBe(dedupedNotice("grep"));
		expect(text(second[1])).toBe(STATUS_OUTPUT);
	});

	test("a schema-owned `i` is a real input: calls differing only in it are never deduped", () => {
		// The loop records no strip for an `i` the tool's schema owns.
		const first = turn("mcp__docs__page", { doc: "guide", i: "intro" }, STATUS_OUTPUT, T0);
		const second = turn("mcp__docs__page", { doc: "guide", i: "setup" }, STATUS_OUTPUT, T0 + 1_000);

		expect(dedupe([...first, ...second]).prunedCount).toBe(0);
		expect(text(first[1])).toBe(STATUS_OUTPUT);
		expect(text(second[1])).toBe(STATUS_OUTPUT);
	});

	test("a schema-owned `i` still dedupes when it repeats", () => {
		const first = turn("mcp__docs__page", { doc: "guide", i: "intro" }, STATUS_OUTPUT, T0);
		const second = turn("mcp__docs__page", { i: "intro", doc: "guide" }, STATUS_OUTPUT, T0 + 1_000);

		expect(dedupe([...first, ...second]).prunedCount).toBe(1);
		expect(text(first[1])).toBe(dedupedNotice("mcp__docs__page"));
	});

	test("an `i` its call does not record as stripped stays in the identity", () => {
		// No record: history from before the marker, or intent tracing off.
		const first = turn("grep", { pattern: "foo", path: "src", i: "look for foo" }, STATUS_OUTPUT, T0);
		const second = turn("grep", { pattern: "foo", path: "src", i: "again" }, STATUS_OUTPUT, T0 + 1_000, STRIPPED);

		expect(dedupe([...first, ...second]).prunedCount).toBe(0);
		expect(text(first[1])).toBe(STATUS_OUTPUT);
	});

	test("a nested `i` is tool data even when the top-level `i` is harness intent", () => {
		const first = turn(
			"grep",
			{ pattern: "foo", path: "src", opts: { i: 1 }, i: "look" },
			STATUS_OUTPUT,
			T0,
			STRIPPED,
		);
		const second = turn(
			"grep",
			{ pattern: "foo", path: "src", opts: { i: 2 }, i: "look" },
			STATUS_OUTPUT,
			T0 + 1_000,
			STRIPPED,
		);

		expect(dedupe([...first, ...second]).prunedCount).toBe(0);
		expect(text(first[1])).toBe(STATUS_OUTPUT);
	});

	test("a call whose arguments do not serialize is never deduped and does not abort the pass", () => {
		const cyclic: Record<string, unknown> = { path: "src" };
		cyclic.self = cyclic;
		// All share one shape bucket: same tool, same output.
		const bigA = turn("lookup", { rowId: 9_007_199_254_740_993n }, STATUS_OUTPUT, T0);
		const bigB = turn("lookup", { rowId: 9_007_199_254_740_993n }, STATUS_OUTPUT, T0 + 1_000);
		const loopA = turn("lookup", cyclic, STATUS_OUTPUT, T0 + 2_000);
		const loopB = turn("lookup", cyclic, STATUS_OUTPUT, T0 + 3_000);
		// The decimal-string spelling history uses for that bigint.
		const strA = turn("lookup", { rowId: "9007199254740993" }, STATUS_OUTPUT, T0 + 4_000);
		const strB = turn("lookup", { rowId: "9007199254740993" }, STATUS_OUTPUT, T0 + 5_000);

		const pruned = dedupe([...bigA, ...bigB, ...loopA, ...loopB, ...strA, ...strB]);

		expect(pruned.prunedCount).toBe(1);
		expect(text(strA[1])).toBe(dedupedNotice("lookup"));
		for (const kept of [bigA, bigB, loopA, loopB, strB]) expect(text(kept[1])).toBe(STATUS_OUTPUT);
	});

	test("calls whose arguments JSON encodes lossily are never deduped, even when they spell alike", () => {
		// Under JSON these collide in groups (`undefined` and symbol keys vanish,
		// NaN and Infinity become null, -0 becomes 0, a hole becomes null), yet a
		// tool receiving the raw values can tell every one apart.
		const holey: number[] = [1];
		holey[2] = 2;
		const lossy: Record<string, unknown>[] = [
			{ path: "src", flag: undefined },
			{ path: "src", [Symbol("tag")]: 1 },
			{ path: "src", limit: Number.NaN },
			{ path: "src", limit: Number.POSITIVE_INFINITY },
			{ path: "src", limit: null },
			{ path: "src", limit: -0, list: holey },
			{ path: "src", at: new Date(T0) },
			{ path: "src", at: new Date(T0).toISOString() },
		];
		const entries: SessionEntry[] = [];
		const lossyResults: SessionEntry[] = [];
		let at = T0;
		for (const args of lossy) {
			const [call, res] = turn("lookup", args, STATUS_OUTPUT, (at += 1_000));
			entries.push(call, res);
			lossyResults.push(res);
		}
		// Plain JSON trees with the same spellings still dedupe.
		const plainA = turn("lookup", { path: "src", limit: 0, list: [1, null, 2] }, STATUS_OUTPUT, (at += 1_000));
		const plainB = turn("lookup", { list: [1, null, 2], limit: 0, path: "src" }, STATUS_OUTPUT, (at += 1_000));
		// The distinct-input pair the lossy encoding would merge: own `undefined` vs absent.
		const absent = turn("lookup", { path: "src" }, STATUS_OUTPUT, (at += 1_000));
		const present = turn("lookup", { path: "src", flag: undefined }, STATUS_OUTPUT, (at += 1_000));

		const pruned = dedupe([...entries, ...plainA, ...plainB, ...absent, ...present]);

		expect(pruned.prunedCount).toBe(1);
		expect(text(plainA[1])).toBe(dedupedNotice("lookup"));
		for (const kept of [...lossyResults, plainB[1], absent[1], present[1]]) expect(text(kept)).toBe(STATUS_OUTPUT);
	});

	test("a schema replaced mid-session never strips `i` from calls its old schema owned", async () => {
		// The MCP server first declares `i` (a page index); a `tools/list_changed`
		// then replaces the same-named tool with a schema that does not.
		const owning = agentTool("mcp__docs__page", type({ doc: "string", i: "string" }), STATUS_OUTPUT);
		const replacement = agentTool("mcp__docs__page", type({ doc: "string" }), STATUS_OUTPUT);
		const page = (id: string, i: string): ToolCall => ({
			type: "toolCall",
			id,
			name: "mcp__docs__page",
			arguments: { doc: "guide", i },
		});

		const before = await runLoop([owning], [], [page("intro", "intro"), page("setup", "setup")]);
		const history = await runLoop([replacement], before, [page("look", "look"), page("again", "again")]);
		const at = Date.now();
		const entries = history.map(message => messageEntry(message, at));
		const resultText = (id: string) =>
			text(entries.find(e => (e.message as ToolResultMessage).toolCallId === id) as SessionEntry);

		const pruned = dedupe(entries, { now: at });

		// Distinct page indexes under the owning schema stay distinct calls.
		expect(resultText("intro")).toBe(STATUS_OUTPUT);
		expect(resultText("setup")).toBe(STATUS_OUTPUT);
		// Under the replacement the loop stripped `i` as intent, so those calls match.
		expect(resultText("look")).toBe(dedupedNotice("mcp__docs__page"));
		expect(resultText("again")).toBe(STATUS_OUTPUT);
		expect(pruned.prunedCount).toBe(1);
	});

	test("calls a beforeToolCall hook edited in place never share an identity", async () => {
		// Both turns send the same model arguments. The hook edits the dispatched
		// arguments in place, not as a returned revision, so the tool runs on a
		// different path each turn while the record keeps the model's one.
		const executed: unknown[] = [];
		const lookup: AgentTool = {
			...agentTool("lookup", type({ path: "string" }), STATUS_OUTPUT),
			async execute(_toolCallId, params) {
				executed.push(structuredClone(params));
				return { content: [{ type: "text", text: STATUS_OUTPUT }] };
			},
		};
		const targets: Record<string, string> = { first: "src/a", second: "src/b" };
		const beforeToolCall: AgentLoopConfig["beforeToolCall"] = ({ toolCall, args }) => {
			args.path = targets[toolCall.id];
			return undefined;
		};
		const call = (id: string): ToolCall => ({ type: "toolCall", id, name: "lookup", arguments: { path: "src" } });

		const history = await runLoop([lookup], [], [call("first"), call("second")], { beforeToolCall });
		const at = Date.now();
		const entries = history.map(message => messageEntry(message, at));
		const recorded = history.flatMap(message =>
			message.role === "assistant" ? message.content.filter(block => block.type === "toolCall") : [],
		);

		expect(executed).toEqual([{ path: "src/a" }, { path: "src/b" }]);
		expect(recorded.map(block => block.arguments)).toEqual([{ path: "src" }, { path: "src" }]);
		expect(dedupe(entries, { now: at }).prunedCount).toBe(0);
		for (const id of ["first", "second"]) {
			const res = entries.find(e => (e.message as ToolResultMessage).toolCallId === id) as SessionEntry;
			expect(text(res)).toBe(STATUS_OUTPUT);
		}
	});

	test("a beforeToolCall hook that leaves the arguments alone keeps dedupe", async () => {
		const lookup = agentTool("lookup", type({ path: "string" }), STATUS_OUTPUT);
		const call = (id: string): ToolCall => ({ type: "toolCall", id, name: "lookup", arguments: { path: "src" } });

		const history = await runLoop([lookup], [], [call("first"), call("second")], {
			beforeToolCall: ({ args }) => (typeof args.path === "string" ? undefined : { block: true }),
		});
		const at = Date.now();
		const entries = history.map(message => messageEntry(message, at));

		expect(dedupe(entries, { now: at }).prunedCount).toBe(1);
	});

	test("calls whose arguments validation normalized keep dedupe, with or without a beforeToolCall hook", async () => {
		// Strict tool schemas (OpenAI Responses) make the model send every optional
		// key as `null`; validation drops them, so the tool never runs with the
		// record verbatim. Equal records under one schema still dispatch equally.
		const bash = agentTool(
			"bash",
			type({ command: "string", "timeout?": "number", "pty?": "boolean" }),
			STATUS_OUTPUT,
		);
		const calls = ["first", "second"].map((id): ToolCall => ({
			type: "toolCall",
			id,
			name: "bash",
			arguments: { command: "git status", timeout: null, pty: null },
		}));
		const hooks: Partial<AgentLoopConfig>[] = [{}, { beforeToolCall: () => undefined }];
		for (const config of hooks) {
			const history = await runLoop([bash], [], structuredClone(calls), config);
			const at = Date.now();
			const entries = history.map(message => messageEntry(message, at));
			const results = entries.filter(e => (e.message as ToolResultMessage).role === "toolResult");

			expect(dedupe(entries, { now: at }).prunedCount).toBe(1);
			expect(results.map(text)).toEqual([dedupedNotice("bash"), STATUS_OUTPUT]);
		}
	});

	describe("argument transforms", () => {
		const bash = agentTool("bash", type({ command: "string", "timeout?": "number" }), STATUS_OUTPUT);
		const calls = (ids = ["first", "second"]): ToolCall[] =>
			ids.map(id => ({
				type: "toolCall",
				id,
				name: "bash",
				arguments: { command: "git status", timeout: 300 },
			}));
		/** The host's timeout clamp, reading its cap per call like a live setting. */
		const clampTo =
			(caps: number[]): AgentLoopConfig["transformToolCallArguments"] =>
			args => {
				const cap = caps.shift() ?? 0;
				return typeof args.timeout === "number" ? { ...args, timeout: Math.min(args.timeout, cap) } : args;
			};
		/** {@link clampTo}, rewriting the validated arguments in place and returning them. */
		const clampInPlace =
			(caps: number[]): AgentLoopConfig["transformToolCallArguments"] =>
			args => {
				const cap = caps.shift() ?? 0;
				if (typeof args.timeout === "number") args.timeout = Math.min(args.timeout, cap);
				return args;
			};

		test("calls a live-state transform rewrote never share an identity", async () => {
			// The cap changes between the two turns, so equal records ran with
			// different timeouts; the record cannot say which.
			const executed: unknown[] = [];
			const tool: AgentTool = {
				...bash,
				async execute(_toolCallId, params) {
					executed.push(structuredClone(params));
					return { content: [{ type: "text", text: STATUS_OUTPUT }] };
				},
			};

			const history = await runLoop([tool], [], calls(), { transformToolCallArguments: clampTo([60, 120]) });
			const at = Date.now();
			const entries = history.map(message => messageEntry(message, at));
			const persisted = (role: string) => history.filter(message => message.role === role);
			const recorded = persisted("assistant").flatMap(message =>
				(message as AssistantMessage).content.filter(block => block.type === "toolCall"),
			);

			expect(executed).toEqual([
				{ command: "git status", timeout: 60 },
				{ command: "git status", timeout: 120 },
			]);
			expect(recorded.map(block => block.arguments)).toEqual([
				{ command: "git status", timeout: 300 },
				{ command: "git status", timeout: 300 },
			]);
			// The transform runs after the call is persisted, so its result says so.
			expect(persisted("toolResult").map(message => (message as ToolResultMessage).argumentsDiverged)).toEqual([
				true,
				true,
			]);
			expect(dedupe(entries, { now: at }).prunedCount).toBe(0);
		});

		test("a transform that changes the arguments disables dedupe even when it was stable", async () => {
			// Nothing at prune time can show the cap held across both calls, so a
			// rewrite that happened to repeat is treated like one that did not.
			const history = await runLoop([bash], [], calls(), { transformToolCallArguments: clampTo([60, 60]) });
			const at = Date.now();

			expect(
				dedupe(
					history.map(message => messageEntry(message, at)),
					{ now: at },
				).prunedCount,
			).toBe(0);
		});

		test("a transform that leaves the arguments alone keeps dedupe", async () => {
			// The cap is above the requested timeout: a fresh but equal object.
			const history = await runLoop([bash], [], calls(), { transformToolCallArguments: clampTo([600, 600]) });
			const at = Date.now();
			const entries = history.map(message => messageEntry(message, at));

			expect(dedupe(entries, { now: at }).prunedCount).toBe(1);
			expect(entries.filter(e => e.message.role === "toolResult").map(text)).toEqual([
				dedupedNotice("bash"),
				STATUS_OUTPUT,
			]);
		});

		test("calls an in-place transform rewrote never share an identity", async () => {
			// The transform returns the object it was given, so no new reference
			// shows the rewrite. With a top-level `i`, intent tracing hands the
			// transform a stripped copy and the record never sees the rewrite.
			for (const extra of [{}, { i: "check status" }]) {
				const executed: unknown[] = [];
				const tool: AgentTool = {
					...bash,
					async execute(_toolCallId, params) {
						executed.push(structuredClone(params));
						return { content: [{ type: "text", text: STATUS_OUTPUT }] };
					},
				};
				const turns = calls().map(call => ({ ...call, arguments: { ...call.arguments, ...extra } }));

				const history = await runLoop([tool], [], turns, { transformToolCallArguments: clampInPlace([60, 120]) });
				const at = Date.now();
				const results = history.filter(message => message.role === "toolResult") as ToolResultMessage[];

				expect(executed).toEqual([
					{ command: "git status", timeout: 60 },
					{ command: "git status", timeout: 120 },
				]);
				expect(results.map(message => message.argumentsDiverged)).toEqual([true, true]);
				expect(
					dedupe(
						history.map(message => messageEntry(message, at)),
						{ now: at },
					).prunedCount,
				).toBe(0);
			}
		});

		test("an in-place transform that writes back equal values keeps dedupe", async () => {
			const history = await runLoop([bash], [], calls(), { transformToolCallArguments: clampInPlace([600, 600]) });
			const at = Date.now();

			expect(
				dedupe(
					history.map(message => messageEntry(message, at)),
					{ now: at },
				).prunedCount,
			).toBe(1);
		});

		test("a resumed session never dedupes results recorded before divergence tracking", async () => {
			// The older session ran under a transform that rewrote each call
			// differently, but predates `argumentsDiverged`: its records show
			// equal calls with equal output and no flag either way.
			const older = await runLoop([bash], [], calls(["old-1", "old-2"]), {
				transformToolCallArguments: clampTo([60, 120]),
			});
			const legacy = older.map(message => {
				if (message.role !== "toolResult") return message;
				const { argumentsDiverged: _untracked, ...record } = message;
				return record;
			});
			const history = await runLoop([bash], legacy, calls(["new-1", "new-2"]));
			const at = Date.now();
			const entries = history.map(message => messageEntry(message, at));
			const resultText = (id: string) =>
				text(entries.find(e => (e.message as ToolResultMessage).toolCallId === id) as SessionEntry);

			expect(dedupe(entries, { now: at }).prunedCount).toBe(1);
			expect(["old-1", "old-2", "new-1", "new-2"].map(resultText)).toEqual([
				STATUS_OUTPUT,
				STATUS_OUTPUT,
				dedupedNotice("bash"),
				STATUS_OUTPUT,
			]);
		});
	});

	test("a call recorded as run with other arguments is neither blanked nor a reference", () => {
		const diverged = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0, DIVERGED);
		const plain = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0 + 1_000);
		const divergedAgain = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0 + 2_000, DIVERGED);

		expect(dedupe([...diverged, ...plain, ...divergedAgain]).prunedCount).toBe(0);
		for (const copy of [diverged, plain, divergedAgain]) expect(text(copy[1])).toBe(STATUS_OUTPUT);
	});

	test("a result recorded as run with transformed arguments is neither blanked nor a reference", () => {
		const transformed = (timestamp: number) => {
			const copy = turn("bash", GIT_STATUS, STATUS_OUTPUT, timestamp);
			((copy[1] as SessionMessageEntry).message as ToolResultMessage).argumentsDiverged = true;
			return copy;
		};
		const first = transformed(T0);
		const plain = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0 + 1_000);
		const last = transformed(T0 + 2_000);

		expect(dedupe([...first, ...plain, ...last]).prunedCount).toBe(0);
		for (const copy of [first, plain, last]) expect(text(copy[1])).toBe(STATUS_OUTPUT);
	});

	test("a result recorded before divergence tracking is neither blanked nor a reference", () => {
		// Without `argumentsDiverged` nothing shows whether an older transform or
		// hook rewrote the call's inputs.
		const untracked = (timestamp: number) => {
			const copy = turn("bash", GIT_STATUS, STATUS_OUTPUT, timestamp);
			delete ((copy[1] as SessionMessageEntry).message as ToolResultMessage).argumentsDiverged;
			return copy;
		};
		const first = untracked(T0);
		const plain = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0 + 1_000);
		const last = untracked(T0 + 2_000);

		expect(dedupe([...first, ...plain, ...last]).prunedCount).toBe(0);
		for (const copy of [first, plain, last]) expect(text(copy[1])).toBe(STATUS_OUTPUT);
	});

	test("different arguments are never deduped, even with identical output", () => {
		const first = turn("bash", { command: "git status" }, STATUS_OUTPUT, T0);
		const second = turn("bash", { command: "git status --long" }, STATUS_OUTPUT, T0 + 1_000);

		expect(dedupe([...first, ...second]).prunedCount).toBe(0);
		expect(text(first[1])).toBe(STATUS_OUTPUT);
	});

	test("different tools with the same arguments are never deduped", () => {
		const first = turn("find", { pattern: "*.ts" }, STATUS_OUTPUT, T0);
		const second = turn("grep", { pattern: "*.ts" }, STATUS_OUTPUT, T0 + 1_000);

		expect(dedupe([...first, ...second]).prunedCount).toBe(0);
	});

	test("the same call with a changed result keeps both", () => {
		const first = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0);
		const second = turn("bash", GIT_STATUS, OTHER_OUTPUT, T0 + 1_000);

		expect(dedupe([...first, ...second]).prunedCount).toBe(0);
		expect(text(first[1])).toBe(STATUS_OUTPUT);
		expect(text(second[1])).toBe(OTHER_OUTPUT);
	});

	test("a same-length changed result keeps both", () => {
		const changed = STATUS_OUTPUT.replace("foo.ts", "bar.ts");
		expect(changed.length).toBe(STATUS_OUTPUT.length);
		const first = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0);
		const second = turn("bash", GIT_STATUS, changed, T0 + 1_000);

		expect(dedupe([...first, ...second]).prunedCount).toBe(0);
		expect(text(first[1])).toBe(STATUS_OUTPUT);
	});

	test("an older copy matching a non-adjacent newer copy is blanked; a changed middle copy is kept", () => {
		const first = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0);
		const middle = turn("bash", GIT_STATUS, OTHER_OUTPUT, T0 + 1_000);
		const last = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0 + 2_000);

		expect(dedupe([...first, ...middle, ...last]).prunedCount).toBe(1);
		expect(text(first[1])).toBe(dedupedNotice("bash"));
		expect(text(middle[1])).toBe(OTHER_OUTPUT);
		expect(text(last[1])).toBe(STATUS_OUTPUT);
	});

	test("results below the token floor are left alone", () => {
		const small = "nothing to commit, working tree clean";
		expect(
			tokenizer.countMessage((turn("bash", GIT_STATUS, small, T0)[1] as SessionMessageEntry).message),
		).toBeLessThan(MIN_DEDUPE_TOKENS);
		const first = turn("bash", GIT_STATUS, small, T0);
		const second = turn("bash", GIT_STATUS, small, T0 + 1_000);

		expect(dedupe([...first, ...second]).prunedCount).toBe(0);
		expect(text(first[1])).toBe(small);
	});

	test("protected tools are never blanked", () => {
		const first = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0);
		const second = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0 + 1_000);

		expect(dedupe([...first, ...second], { protectedTools: ["bash"] }).prunedCount).toBe(0);
		expect(text(first[1])).toBe(STATUS_OUTPUT);
	});

	test("spill recovery reads are never blanked", () => {
		const args = { path: "local://3.log:1-200" };
		const first = turn("read", args, STATUS_OUTPUT, T0);
		const second = turn("read", args, STATUS_OUTPUT, T0 + 1_000);

		expect(dedupe([...first, ...second]).prunedCount).toBe(0);
		expect(text(first[1])).toBe(STATUS_OUTPUT);
	});

	test("never mutates entries before the compaction boundary", () => {
		const first = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0); // before boundary
		const second = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0 + 1_000); // boundary at its call
		const third = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0 + 2_000);
		const entries = [...first, ...second, ...third];

		// Cold cache: the idle flush would rewrite the whole sent region.
		const pruned = dedupe(entries, { keepBoundaryId: second[0].id, now: T0 + 2_000 + 31 * 60_000 });

		expect(pruned.prunedCount).toBe(1);
		expect(text(first[1])).toBe(STATUS_OUTPUT);
		expect(prunedAt(first[1])).toBeUndefined();
		expect(text(second[1])).toBe(dedupedNotice("bash"));
		expect(text(third[1])).toBe(STATUS_OUTPUT);
	});

	test("parallel duplicates within one turn are left alone", () => {
		const callA = toolCall("bash", GIT_STATUS);
		const callB = toolCall("bash", GIT_STATUS);
		const entries: SessionEntry[] = [
			assistant([callA, callB], T0),
			result(callA, STATUS_OUTPUT, T0),
			result(callB, STATUS_OUTPUT, T0),
		];

		expect(dedupe(entries).prunedCount).toBe(0);
		expect(text(entries[1])).toBe(STATUS_OUTPUT);
		expect(text(entries[2])).toBe(STATUS_OUTPUT);
	});

	test("three or more copies: every copy but the newest is blanked", () => {
		const copies = [0, 1, 2, 3].map(k => turn("bash", GIT_STATUS, STATUS_OUTPUT, T0 + k * 1_000));

		expect(dedupe(copies.flat()).prunedCount).toBe(3);
		for (const copy of copies.slice(0, 3)) expect(text(copy[1])).toBe(dedupedNotice("bash"));
		expect(text(copies[3][1])).toBe(STATUS_OUTPUT);
	});

	test("a superseded read gets only the supersede notice; already-pruned notices are never deduped", () => {
		const args = { path: "src/foo.ts" };
		const first = turn("read", args, STATUS_OUTPUT, T0);
		const second = turn("read", args, STATUS_OUTPUT, T0 + 1_000);
		const config = { supersedeKey: readToolSupersedeKey };

		expect(dedupe([...first, ...second], config).prunedCount).toBe(1);
		expect(text(first[1])).toBe(SUPERSEDED_NOTICE);
		expect(text(second[1])).toBe(STATUS_OUTPUT);

		// A later pass over the same history: the notice is not a result, so it
		// neither gets deduped nor vouches for anything.
		const third = turn("read", args, STATUS_OUTPUT, T0 + 2_000);
		expect(dedupe([...first, ...second, ...third], { now: T0 + 3_000 }).prunedCount).toBe(1);
		expect(text(first[1])).toBe(SUPERSEDED_NOTICE);
		expect(text(second[1])).toBe(dedupedNotice("read"));
		expect(text(third[1])).toBe(STATUS_OUTPUT);
	});

	test("error results are neither blanked nor references", () => {
		const first = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0);
		const second = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0 + 1_000);
		((second[1] as SessionMessageEntry).message as ToolResultMessage).isError = true;

		expect(dedupe([...first, ...second]).prunedCount).toBe(0);
		expect(text(first[1])).toBe(STATUS_OUTPUT);
	});

	test("disabled, identical results stay", () => {
		const first = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0);
		const second = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0 + 1_000);

		expect(dedupe([...first, ...second], { dedupeIdentical: false }).prunedCount).toBe(0);
	});

	test("undo restores every blanked copy", () => {
		const first = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0);
		const second = turn("bash", GIT_STATUS, STATUS_OUTPUT, T0 + 1_000);

		const pruned = dedupe([...first, ...second]);
		expect(text(first[1])).toBe(dedupedNotice("bash"));
		pruned.undo();
		expect(text(first[1])).toBe(STATUS_OUTPUT);
		expect(prunedAt(first[1])).toBeUndefined();
	});
});
