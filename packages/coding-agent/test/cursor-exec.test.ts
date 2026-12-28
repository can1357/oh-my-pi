import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import {
	type AgentEvent,
	type AgentTool,
	type AgentToolContext,
	TOOL_RESULT_ADDITIONAL_CONTEXT,
	type ToolResultWithAdditionalContext,
	type ToolTier,
} from "@oh-my-pi/pi-agent-core";
import { type BlockState, handleServerMessage } from "@oh-my-pi/pi-ai/providers/cursor";
import { CursorExecOrder } from "@oh-my-pi/pi-ai/providers/cursor/exec-order";
import { buildPiReadResult, piTruncation } from "@oh-my-pi/pi-ai/providers/cursor/exec-modern";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import {
	AgentClientMessageSchema,
	AgentServerMessageSchema,
	DeleteArgsSchema,
	type ExecServerMessage,
	ExecServerMessageSchema,
	McpArgsSchema,
	ReadArgsSchema,
	ShellArgsSchema,
	WriteArgsSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import {
	bridgeToolMap,
	createBridgeEditTool,
	createBridgeGrepFactory,
	cursorMcpPrefersReplaceEdit,
	normalizeCursorReplaceArgs,
} from "@oh-my-pi/pi-coding-agent/cursor-bridge-tools";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { disposeKernelSessionsByOwner } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { ToolGuardCall } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { BUILTIN_TOOLS, GrepTool, ReadTool, type Tool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import type { TruncationMeta } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { needsJudgement } from "@oh-my-pi/pi-coding-agent/tools/tool-guard";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { removeWithRetries, spillFileName, spillUrl, TempDir } from "@oh-my-pi/pi-utils";
import { AdviseTool } from "../src/advisor/advise-tool";
import { PYTHON_INTEGRATION } from "./helpers/codingagen-11";
import { initWorktreeFixture } from "./helpers/git-worktree";
import { judgedRule, setup as ttsrSetup } from "./helpers/ttsr-judged-rules";

type BridgeOptions = ConstructorParameters<typeof CursorExecHandlers>[0];
type BridgeInit = Omit<Partial<BridgeOptions>, "tools"> & {
	tools?: Record<string, Tool | AgentTool> | Map<string, Tool | AgentTool>;
};
type McpResources = NonNullable<BridgeOptions["mcpResources"]>;
type DispatchArgs = Parameters<typeof handleServerMessage>;

let cwd: string;
beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-exec-test-"));
});
afterEach(async () => {
	await removeWithRetries(cwd);
});

const yolo = (): AgentToolContext =>
	({ settings: Settings.isolated({ "tools.approvalMode": "yolo" }) }) as AgentToolContext;
const contextOf = (settings: Settings) => () => ({ settings }) as AgentToolContext;
const deny = (tool: string) => Settings.isolated({ "tools.approval": { [tool]: "deny" as const } });
const noStream = { onStdout: () => {}, onStderr: () => {} };

function testSession(overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		...overrides,
	};
}

function bridge({ tools = {}, ...rest }: BridgeInit = {}): CursorExecHandlers {
	const map = tools instanceof Map ? tools : new Map(Object.entries(tools));
	return new CursorExecHandlers({ cwd, tools: map as Map<string, AgentTool>, ...rest });
}

function stubTool(
	name: string,
	execute: AgentTool["execute"],
	parameters: AgentTool["parameters"] = type({}),
): AgentTool {
	return { name, label: name, description: name, parameters, execute };
}

function textOf(result: Pick<ToolResultMessage, "content">): string {
	return result.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

function expectText(text: string, shown: string[], hidden: string[]): void {
	for (const s of shown) expect(text).toContain(s);
	for (const s of hidden) expect(text).not.toContain(s);
}

async function writeFixture(name: string, content: string | Uint8Array): Promise<string> {
	const target = path.join(cwd, name);
	await Bun.write(target, content);
	return target;
}

const numbered = (n: number) => `${Array.from({ length: n }, (_, i) => `line${i + 1}`).join("\n")}\n`;

function mcpCall(toolName: string, args: Record<string, unknown> = {}, providerIdentifier = "pi-agent") {
	return { name: toolName, toolName, providerIdentifier, toolCallId: `call-${toolName}`, args, rawArgs: {} };
}

/**
 * An `ExtensionRunner` that intercepts nothing; `onCall` seeing a name proves the approval wrapper is
 * present, and awaiting inside it parks the real tool mid-call.
 */
function passthroughRunner(onCall: (toolName: string) => unknown = () => {}): ExtensionRunner {
	return {
		hasHandlers: (event: string) => event === "tool_call" || event === "tool_result",
		consumeToolCallEmitted: () => false,
		continuesSession: () => true,
		runScoped<T>(fn: () => T): T {
			return fn();
		},
		emitToolCall: async (event: { toolName: string }) => {
			await onCall(event.toolName);
			return undefined;
		},
		emitToolResult: async () => undefined,
	} as unknown as ExtensionRunner;
}

/** A tool that records the validated args of every call. */
function recorder(name: string, parameters: AgentTool["parameters"] = type({})) {
	const calls: unknown[] = [];
	const tool = stubTool(
		name,
		async (_id, args) => {
			calls.push(args);
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
		parameters,
	);
	return { tool, calls, handlers: bridge({ tools: { [name]: tool } }) };
}

let frameId = 0;
function execFrame(execId: string, message: ExecServerMessage["message"]) {
	return create(AgentServerMessageSchema, {
		message: {
			case: "execServerMessage",
			value: create(ExecServerMessageSchema, { id: ++frameId, execId, message }),
		},
	});
}

function mcpFrame(toolName: string, toolCallId: string, args: Record<string, unknown>) {
	const encoded = Object.fromEntries(
		Object.entries(args).map(([key, value]) => [key, new TextEncoder().encode(JSON.stringify(value))]),
	);
	return execFrame(`exec-${toolCallId}`, {
		case: "mcpArgs",
		value: create(McpArgsSchema, {
			name: toolName,
			toolName,
			toolCallId,
			providerIdentifier: "pi-agent",
			args: encoded,
		}),
	});
}

function readFrame(toolCallId: string, target: string, range: { offset?: number; limit?: number } = {}) {
	return execFrame(`exec-${toolCallId}`, {
		case: "readArgs",
		value: create(ReadArgsSchema, { path: target, toolCallId, ...range }),
	});
}

function cursorAssistantMessage(): AssistantMessage {
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	return {
		role: "assistant",
		content: [],
		api: "cursor-agent",
		provider: "cursor",
		model: "gpt-5.6-sol-medium",
		usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
		stopReason: "stop",
		timestamp: 0,
	};
}

function newBlockState(): BlockState {
	const state: BlockState = {
		currentTextBlock: null,
		currentThinkingBlock: null,
		currentToolCall: null,
		firstTokenTime: undefined,
		openToolCalls: new Map(),
		resolvedMcpToolCallIds: new Set(),
		execOrder: new CursorExecOrder(),
		setTextBlock: b => {
			state.currentTextBlock = b;
		},
		setThinkingBlock: b => {
			state.currentThinkingBlock = b;
		},
		setToolCall: t => {
			state.currentToolCall = t;
		},
		setFirstTokenTime: () => {},
	};
	return state;
}

/** Drives the real provider dispatch, capturing wire frames and tool results. */
function dispatcher(handlers: CursorExecHandlers | undefined) {
	const state = newBlockState();
	const written: Buffer[] = [];
	const results: ToolResultMessage[] = [];
	const h2Request = {
		write: (chunk: Buffer) => {
			written.push(chunk);
			return true;
		},
	} as unknown as DispatchArgs[5];
	const dispatch = (msg: DispatchArgs[0]) =>
		handleServerMessage(
			msg,
			cursorAssistantMessage(),
			new AssistantMessageEventStream(),
			state,
			new Map(),
			h2Request,
			handlers,
			result => {
				results.push(result);
			},
			{ sawTokenDelta: false },
			[],
		);
	const resultText = (toolCallId: string): string => {
		const result = results.find(entry => entry.toolCallId === toolCallId);
		if (!result) throw new Error(`expected a tool result for ${toolCallId}`);
		expect(result.isError).toBe(false);
		return textOf(result);
	};
	return { dispatch, written, results, resultText };
}

function clientExec(chunk: Buffer | undefined) {
	if (!chunk) throw new Error("expected a client frame");
	const client = fromBinary(AgentClientMessageSchema, chunk.subarray(5, 5 + chunk.readUInt32BE(1)));
	if (client.message.case !== "execClientMessage") throw new Error("expected an exec client message");
	return client.message.value.message;
}

function readContent(chunk: Buffer | undefined): string {
	const message = clientExec(chunk);
	if (message.case !== "readResult") throw new Error("expected read result");
	const result = message.value.result;
	if (result.case !== "success" || result.value.output.case !== "content") throw new Error("expected read content");
	return result.value.output.value;
}

describe("grep bridges against real files", () => {
	const matchCount = (result: ToolResultMessage) =>
		(result.details as { matchCount?: number } | undefined)?.matchCount;
	const scoped = () =>
		bridge({
			tools: { grep: new GrepTool(testSession()) },
			createGrepTool: options => new GrepTool(testSession(), options),
		});
	const piGrep = (h: CursorExecHandlers, args: Record<string, unknown>) =>
		h.piGrep({ toolCallId: "c", args } as never);

	it.each([
		[undefined, 1],
		[true, 2],
		[false, 1],
	] as const)("maps legacy caseInsensitive=%p to %p matches", async (caseInsensitive, expected) => {
		await writeFixture("sample.txt", "Hello World\nhello world\n");
		const h = bridge({ tools: { grep: new GrepTool(testSession()) } });
		const result = await h.grep({ toolCallId: "c", path: cwd, pattern: "hello", caseInsensitive } as never);
		expect(matchCount(result)).toBe(expected);
	});

	it("uses independent legacy grep context widths and zero defaults instead of session settings", async () => {
		const target = await writeFixture("context.txt", "before two\nbefore one\nneedle\nafter one\nafter two\n");
		const settings = Settings.isolated({ "grep.contextBefore": 2, "grep.contextAfter": 2 });
		const session = testSession({ settings });
		const h = bridge({
			tools: { grep: new GrepTool(session) },
			createGrepTool: createBridgeGrepFactory(session, passthroughRunner()),
			getToolContext: contextOf(settings),
		});
		const cases: Array<[Record<string, number>, string[], string[]]> = [
			[{}, ["needle"], ["before one", "after one"]],
			[{ contextBefore: 2 }, ["before two", "before one"], ["after one"]],
			[{ contextAfter: 1 }, ["after one"], ["before one", "after two"]],
			[{ context: 1, contextBefore: 0, contextAfter: 2 }, ["after two"], ["before one"]],
			[{ context: 1 }, ["before one", "after one"], ["before two", "after two"]],
		];
		for (const [args, shown, hidden] of cases) {
			const result = await h.grep({ toolCallId: "ctx", pattern: "needle", path: target, ...args });
			expect(result.isError).toBe(false);
			expectText(textOf(result), shown, hidden);
		}
	});

	it("honors pi_grep's match limit and context width through a per-call tool", async () => {
		// Neither field has a model-facing schema parameter: only a per-call instance carries them.
		await writeFixture("many.txt", Array.from({ length: 10 }, (_, i) => `needle ${i}`).join("\n"));
		const h = scoped();
		expect(matchCount(await piGrep(h, { pattern: "needle", path: cwd, limit: 3 }))).toBe(3);
		expect(matchCount(await piGrep(h, { pattern: "needle", path: cwd }))).toBe(10);

		const ctx = await writeFixture("ctx.txt", "before line\nneedle here\nafter line\n");
		const lines = ["before line", "after line"];
		expectText(textOf(await piGrep(h, { pattern: "needle here", path: ctx, context: 0 })), [], lines);
		expectText(textOf(await piGrep(h, { pattern: "needle here", path: ctx, context: 1 })), lines, []);
	});

	// Local grep windows results to 20 files and advises `skip`, which the frame lacks; `perFileLimitReached`
	// (`match_limit_reached`) is its only clip signal, so a cap of 24 over 25 one-match files is clipped and 25 is not.
	it.each([
		[100, 25, undefined],
		[24, 24, 24],
		[25, 25, undefined],
	])("satisfies a pi_grep limit of %p spanning more files than one page", async (limit, count, clipped) => {
		const spread = path.join(cwd, "spread");
		await fs.mkdir(spread);
		await Promise.all(
			Array.from({ length: 25 }, (_, i) => Bun.write(path.join(spread, `f${i}.txt`), "needle here\n")),
		);
		const details = (await piGrep(scoped(), { pattern: "needle", path: spread, limit })).details as
			| { matchCount?: number; perFileLimitReached?: number; fileLimitReached?: number }
			| undefined;
		expect([details?.matchCount, details?.perFileLimitReached, details?.fileLimitReached]).toEqual([
			count,
			clipped,
			undefined,
		]);
	});
});

describe("pi_bash truncation from a real BashTool result", () => {
	async function wireFor(command: string) {
		const result = await new BashTool(testSession()).execute("t", { command });
		const wire = piTruncation({
			role: "toolResult",
			toolCallId: "t",
			toolName: "bash",
			content: result.content,
			isError: false,
			timestamp: 0,
			details: result.details,
		});
		return { result, wire };
	}

	it("translates the metadata BashTool actually emits, not a hand-built shape", async () => {
		// `pi-ai` cannot import BashTool, so this is the only producer/consumer check: Bash files
		// truncation under `details.meta.truncation`, and that record carries no `truncated` flag.
		const { result, wire } = await wireFor("seq 1 200000");
		const details = result.details as { truncation?: unknown; meta?: { truncation?: TruncationMeta } };
		const meta = details.meta?.truncation;
		expect(details.truncation).toBeUndefined();
		expect(meta).toBeDefined();
		expect(meta).not.toHaveProperty("truncated");
		expect(wire).toMatchObject({
			truncated: true,
			totalLines: meta?.totalLines,
			outputBytes: meta?.outputBytes,
			truncatedBy: meta?.truncatedBy,
		});
	});

	it("sends no truncation summary for output that fit", async () => {
		expect((await wireFor("echo hi")).wire).toBeUndefined();
	});
});

describe("bridge tool resolution beyond the model-facing registry", () => {
	const piEdit = (h: CursorExecHandlers, target: string) =>
		h.piEdit({ toolCallId: "e", args: { path: target, edits: [{ oldText: "beta", newText: "gamma" }] } } as never);
	const replaceEdit = (s: ToolSession) => () => createBridgeEditTool(s, passthroughRunner());

	it.each<[string, (s: ToolSession) => BridgeInit]>([
		// A restricted roster omits `edit`; native pi_edit must still reach the session's replace-mode factory.
		["`edit` is withheld from the model", s => ({ getEditReplaceTool: replaceEdit(s) })],
		// `executeTool` prefers the map, so the explicit replace-mode accessor must beat a hashline instance there.
		[
			"the registry holds a hashline edit",
			s => ({ tools: { edit: new EditTool(s) }, getEditReplaceTool: replaceEdit(s) }),
		],
		// The advisor hands over its own hashline instance; the bridge substitutes replace mode.
		[
			"a granted advisor map is bridged",
			s => ({ tools: bridgeToolMap(new Map<string, Tool>([["edit", new EditTool(s)]]), replaceEdit(s)) }),
		],
	])("edits a real file from a pi_edit frame when %s", async (_, init) => {
		const target = await writeFixture("sample.txt", "alpha\nbeta\n");
		const result = await piEdit(bridge({ getToolContext: yolo, ...init(testSession()) }), target);
		expect(result.isError).toBeFalsy();
		expect(await Bun.file(target).text()).toBe("alpha\ngamma\n");
	});

	it.each<[string, () => BridgeInit]>([
		// Issue #5680: the accessor carries the grant; nothing else may substitute a mutating tool.
		["the session granted no edit tool", () => ({ getEditReplaceTool: () => undefined })],
		[
			"the user's policy blocks it",
			() => {
				const s = testSession({ settings: deny("edit") });
				return {
					tools: bridgeToolMap(new Map<string, Tool>([["edit", new EditTool(s)]]), replaceEdit(s)),
					getToolContext: contextOf(s.settings),
				};
			},
		],
	])("refuses a pi_edit frame when %s", async (_, init) => {
		const target = await writeFixture("sample.txt", "alpha\nbeta\n");
		expect((await piEdit(bridge(init()), target)).isError).toBe(true);
		expect(await Bun.file(target).text()).toBe("alpha\nbeta\n");
	});

	it("bridgeToolMap substitutes only a granted edit and leaves the caller's map untouched", () => {
		// Issue #5680: a roster never granted `edit` must not gain one; the advisor keeps its own instance.
		const s = testSession();
		const advisorEdit = new EditTool(s);
		expect(advisorEdit.mode).not.toBe("replace");
		let built = 0;
		const build = () => {
			built++;
			return createBridgeEditTool(s, passthroughRunner());
		};
		expect(bridgeToolMap(new Map(), build).has("edit")).toBe(false);
		expect(built).toBe(0);
		const granted = new Map<string, Tool>([["edit", advisorEdit]]);
		expect(bridgeToolMap(granted, build).get("edit")).not.toBe(advisorEdit);
		expect(granted.get("edit")).toBe(advisorEdit);
	});

	it.each<[string, () => BridgeInit, string]>([
		// `executeTool` prefers the factory's tool, so a session without `grep` must not get one.
		["no grep tool was granted", () => ({}), "not available"],
		[
			"the user's policy blocks it",
			() => {
				const settings = deny("grep");
				return {
					createGrepTool: createBridgeGrepFactory(testSession({ settings }), passthroughRunner()),
					getToolContext: contextOf(settings),
				};
			},
			"blocked by user policy",
		],
	])("refuses a scoped pi_grep frame when %s", async (_, init, message) => {
		await writeFixture("hit.txt", "needle\n");
		const result = await bridge(init()).piGrep({
			toolCallId: "g",
			args: { pattern: "needle", path: cwd, context: 1, limit: 5 },
		} as never);
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain(message);
	});

	it("wraps the per-call grep the real bridge factory builds", async () => {
		// A raw `new GrepTool(...)` in the shared factory would skip the approval gate.
		await writeFixture("hit.txt", "needle\n");
		const intercepted: string[] = [];
		const factory = createBridgeGrepFactory(
			testSession(),
			passthroughRunner(name => intercepted.push(name)),
		);
		expect(factory({ context: 0, totalMatchLimit: 5 })).toBeInstanceOf(ExtensionToolWrapper);

		const result = await bridge({ createGrepTool: factory }).piGrep({
			toolCallId: "g1",
			args: { pattern: "needle", path: cwd, limit: 5 },
		} as never);
		expect(intercepted).toEqual(["grep"]);
		expect((result.details as { matchCount?: number } | undefined)?.matchCount).toBe(1);
	});

	it("denies a pi_write frame the user's policy blocks when the tool came from the caller's map", async () => {
		// The gate lives in `ExtensionToolWrapper`; supplying `getToolContext` alone gates nothing.
		const settings = deny("write");
		const writeTool = await BUILTIN_TOOLS.write(testSession({ settings }));
		if (!writeTool) throw new Error("expected a write tool");
		const h = bridge({
			tools: { write: new ExtensionToolWrapper(writeTool, passthroughRunner()) as unknown as Tool },
			getToolContext: contextOf(settings),
		});
		const target = path.join(cwd, "denied-write.txt");
		const result = await h.piWrite({ toolCallId: "w1", args: { path: target, content: "written" } } as never);
		expect(result.isError).toBe(true);
		expect(await Bun.file(target).exists()).toBe(false);
	});
});

describe("Cursor MCP StrReplace fallback", () => {
	const editBridge = (onBuild = () => {}) => {
		const s = testSession();
		return bridge({
			tools: { edit: new EditTool(s) },
			getEditReplaceTool: () => {
				onBuild();
				return createBridgeEditTool(s, passthroughRunner());
			},
			getToolContext: yolo,
		});
	};

	it("projects CLI and Pi replacement fields onto replace kwargs", () => {
		expect(
			normalizeCursorReplaceArgs({ path: "/tmp/n.txt", old_text: "a", new_text: "b", replaceAll: true }),
		).toEqual({ path: "/tmp/n.txt", old_string: "a", new_string: "b", replace_all: true });
		expect(normalizeCursorReplaceArgs({ path: "/tmp/n.txt", input: "[n]" })).toEqual({
			path: "/tmp/n.txt",
			input: "[n]",
		});
	});

	it("routes injected CLI names and replace-shaped edit onto the bridge", () => {
		expect(cursorMcpPrefersReplaceEdit("StrReplace", { path: "a", old_string: "x", new_string: "y" })).toBe(true);
		expect(cursorMcpPrefersReplaceEdit("Edit", { path: "a", old_text: "x", new_text: "y" })).toBe(true);
		expect(cursorMcpPrefersReplaceEdit("edit", { path: "a", old_string: "x", new_string: "y" })).toBe(true);
		expect(cursorMcpPrefersReplaceEdit("edit", { input: "[a#0000]\nPUT 1.=1:\n+x\n" })).toBe(false);
		expect(cursorMcpPrefersReplaceEdit("write", { path: "a", old_string: "x", new_string: "y" })).toBe(false);
	});

	it.each([
		["the server-injected StrReplace name", "StrReplace", "cursor", { old_string: "beta", new_string: "gamma" }],
		["an advertised hashline edit called with old_text", "edit", "pi-agent", { old_text: "beta", new_text: "gamma" }],
	])("edits through replace mode for %s", async (_, toolName, provider, args) => {
		const target = await writeFixture("note.txt", "alpha\nbeta\n");
		const result = await editBridge().mcp(mcpCall(toolName, { path: target, ...args }, provider));
		expect(await Bun.file(target).text()).toBe("alpha\ngamma\n");
		expect(textOf(result)).not.toMatch(/not found|not available/i);
	});

	it("does not run replace-mode for a hashline edit payload", async () => {
		let replaceBuilt = 0;
		await editBridge(() => replaceBuilt++).mcp(mcpCall("edit", { input: "[missing.txt]\nPUT 1.=1:\n+x\n" }));
		expect(replaceBuilt).toBe(0);
	});

	it("still 404s StrReplace when edit was not granted", async () => {
		const target = await writeFixture("note.txt", "alpha\nbeta\n");
		const h = bridge({ getEditReplaceTool: () => undefined });
		const result = await h.mcp(
			mcpCall("StrReplace", { path: target, old_string: "beta", new_string: "gamma" }, "cursor"),
		);
		expect(result.isError).toBe(true);
		expect(await Bun.file(target).text()).toBe("alpha\nbeta\n");
	});
});

// An MCP frame's tool runs directly through the bridge, never the agent loop's batch scheduler, so the
// provider's exec ordering alone keeps a writing tool from racing its neighbours. The first frame's
// tool is held open mid-call; the second must not start inside that window.
describe("Cursor MCP exec ordering", () => {
	type Slot = "bash" | "read" | "write" | "edit";
	const frames: Record<Slot, (target: string) => DispatchArgs[0]> = {
		edit: t => mcpFrame("edit", "call-edit", { path: t, old_string: "apple", new_string: "orange" }),
		write: t => mcpFrame("write", "call-write", { path: t, content: "orange\n" }),
		read: t => readFrame("call-read", t),
		bash: () =>
			execFrame("exec-call-bash", {
				case: "shellArgs",
				value: create(ShellArgsSchema, { toolCallId: "call-bash", command: "cat note.txt", workingDirectory: cwd }),
			}),
	};

	it.each<[string, Slot, Slot, string]>([
		["MCP edit completes before a later shell reads the file", "edit", "bash", "orange"],
		["MCP edit waits for an earlier read to finish", "read", "edit", "apple"],
		["MCP write completes before a later read of the file", "write", "read", "orange"],
		["MCP edit waits for an earlier shell to finish", "bash", "edit", "apple"],
	])("%s", async (_, firstSlot, secondSlot, readerSees) => {
		const target = await writeFixture("note.txt", "apple\n");
		const s = testSession();
		const firstStarted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let secondStarted = false;
		const tools = new Map<string, Tool>();
		let editTool: AgentTool | undefined;
		for (const slot of [firstSlot, secondSlot]) {
			const runner = passthroughRunner(async () => {
				if (slot === secondSlot) {
					secondStarted = true;
					return;
				}
				firstStarted.resolve();
				await release.promise;
			});
			if (slot === "edit") editTool = createBridgeEditTool(s, runner);
			else {
				const tool: Tool = slot === "bash" ? new BashTool(s) : slot === "read" ? new ReadTool(s) : new WriteTool(s);
				tools.set(slot, new ExtensionToolWrapper(tool, runner) as unknown as Tool);
			}
		}
		const { dispatch, resultText } = dispatcher(
			bridge({ tools, getEditReplaceTool: () => editTool, getToolContext: yolo }),
		);

		const first = dispatch(frames[firstSlot](target));
		await firstStarted.promise;
		const second = dispatch(frames[secondSlot](target));
		// Yield once so a second frame free to start reaches its tool; a parked one stays parked.
		await Bun.sleep(0);
		const secondRanEarly = secondStarted;
		release.resolve();
		await Promise.all([first, second]);

		expect(secondRanEarly).toBe(false);
		const reader = firstSlot === "read" || firstSlot === "bash" ? firstSlot : secondSlot;
		expect(resultText(`call-${reader}`)).toContain(readerSees);
		expect(await Bun.file(target).text()).toBe("orange\n");
	});

	it("starts an eval cell only after the earlier cells of its run, beside its other commands", async () => {
		const log: string[] = [];
		const release = Promise.withResolvers<void>();
		const evalTool = stubTool(
			"eval",
			async id => {
				log.push(`${id} starts`);
				if (id === "cell-1") await release.promise;
				log.push(`${id} ends`);
				return { content: [{ type: "text", text: "ok" }] };
			},
			type({ code: "string" }),
		);
		const bash = stubTool("bash", async () => {
			log.push("bash runs");
			return { content: [{ type: "text", text: "ok" }] };
		});
		const { dispatch } = dispatcher(bridge({ tools: { eval: evalTool, bash }, getToolContext: yolo }));

		const cells = ["cell-1", "cell-2"].map(id => dispatch(mcpFrame("eval", id, { code: id })));
		await dispatch(mcpFrame("bash", "call-bash", {}));
		release.resolve();
		await Promise.all(cells);

		expect(log).toEqual(["cell-1 starts", "bash runs", "cell-1 ends", "cell-2 starts", "cell-2 ends"]);
	});

	it.skipIf(process.platform === "win32" || !PYTHON_INTEGRATION)(
		"finishes a Python cell whose blocking call is probed after an earlier cell of its run",
		async () => {
			const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
			const rule = judgedRule("probed", {
				gate: "before",
				command: "exit 0",
				condition: ["pr://"],
				scope: ["tool:read"],
			});
			const { coordinator } = ttsrSetup(
				[{ ...rule, _source: { ...rule._source, level: "user" } }],
				undefined,
				settings,
				[],
				cwd,
			);
			const toolGuard = {
				check: async (call: ToolGuardCall, signal?: AbortSignal) =>
					(await coordinator.gateToolCall(call, signal)).refusal,
			};
			const context = () => ({ settings, toolGuard }) as unknown as AgentToolContext;
			const slow = stubTool("slow", async () => {
				await Bun.sleep(300);
				return { content: [{ type: "text", text: "slept" }] };
			});
			const read = stubTool(
				"read",
				async () => ({ content: [{ type: "text", text: "the pull request" }] }),
				type({ path: "string" }),
			);
			const owner = `cursor-cells-${crypto.randomUUID()}`;
			const nested = new Map(
				[slow, read].map(tool => [
					tool.name,
					new ExtensionToolWrapper(tool, passthroughRunner()) as unknown as AgentTool,
				]),
			);
			const evalTool = new EvalTool(
				testSession({
					settings,
					getEvalSessionId: () => owner,
					getEvalKernelOwnerId: () => owner,
					getToolForEvalBridge: name => nested.get(name),
					getToolContext: context,
				}),
			) as unknown as AgentTool;
			const { dispatch, resultText } = dispatcher(bridge({ tools: { eval: evalTool }, getToolContext: context }));
			const cell = (id: string, code: string) =>
				dispatch(mcpFrame("eval", id, { language: "py", code, timeout: 5 }));
			try {
				await Promise.all([
					cell("cell-1", 'await tool.slow({})\nprint("done")'),
					cell("cell-2", 'print(read("pr://12"))'),
				]);
				expect(resultText("cell-1")).toContain("done");
				expect(resultText("cell-2")).toContain("the pull request");
			} finally {
				await disposeKernelSessionsByOwner(owner);
			}
		},
		30_000,
	);
});

describe("bash deadline translation", () => {
	async function deadline(frame: "piBash" | "shell", args: Record<string, number>) {
		const h = bridge({ tools: { bash: new BashTool(testSession()) } });
		const result =
			frame === "piBash"
				? await h.piBash({ toolCallId: "b", args: { command: "echo hi", ...args } } as never)
				: await h.shell({ command: "echo hi", workingDirectory: "", toolCallId: "s", ...args } as never);
		const details = result.details as { timeoutDisabled?: boolean; timeoutSeconds?: number };
		return { seconds: details.timeoutSeconds, disabled: details.timeoutDisabled };
	}

	it.each<[string, "piBash" | "shell", Record<string, number>, number | undefined, boolean | undefined]>([
		// `optional int32`: a present 0 is bash's documented "no deadline", not unset.
		["pi_bash explicit zero disables the deadline", "piBash", { timeout: 0 }, undefined, true],
		["pi_bash omitted timeout uses the default", "piBash", {}, 300, undefined],
		["pi_bash positive timeout passes through", "piBash", { timeout: 42 }, 42, undefined],
		// Passed through, bash would clamp a negative to its 1s floor.
		["pi_bash negative timeout falls back to the default", "piBash", { timeout: -5 }, 300, undefined],
		// Issue #13082: Cursor states shell budgets in milliseconds.
		["shell ms hard_timeout becomes the deadline", "shell", { timeout: 5_000, hardTimeout: 15_000 }, 15, undefined],
		// `timeout` is block_until_ms, a wait before backgrounding, not a kill deadline.
		["shell short block_until_ms keeps the default", "shell", { timeout: 5_000 }, 300, undefined],
		["shell block_until_ms beyond the default is the deadline", "shell", { timeout: 1_200_000 }, 1200, undefined],
		// Truncating 400ms to 0 would read as "no deadline".
		["shell sub-second hard_timeout rounds up", "shell", { timeout: 0, hardTimeout: 400 }, 1, undefined],
		["shell unset budget keeps the default", "shell", { timeout: 0 }, 300, undefined],
	])("%s", async (_, frame, args, seconds, disabled) => {
		expect(await deadline(frame, args)).toEqual({ seconds, disabled });
	});
});

describe("CursorExecHandlers error results", () => {
	const guidance: ToolResultMessage["content"] = [{ type: "text", text: "Enriched recovery guidance" }];
	const failing = (name: string) =>
		stubTool(name, async () => ({ content: guidance, details: { enriched: true }, isError: true }));

	it("propagates returned isError through the exec and shell stream bridges", async () => {
		const events: AgentEvent[] = [];
		const stdout: string[] = [];
		const h = bridge({ tools: { read: failing("read"), bash: failing("bash") }, emitEvent: e => events.push(e) });
		const results = [
			await h.read(create(ReadArgsSchema, { toolCallId: "call-read", path: "ignored" })),
			await h.shellStream(create(ShellArgsSchema, { toolCallId: "call-shell", command: "ignored" }), {
				onStdout: data => stdout.push(data),
				onStderr: () => {},
			}),
		];
		for (const result of results) {
			expect(result.isError).toBe(true);
			expect(result.content).toEqual(guidance);
		}
		expect(stdout).toEqual(["Enriched recovery guidance"]);
		expect(events.flatMap(e => (e.type === "tool_execution_end" ? [e.isError] : []))).toEqual([true, true]);
	});

	it("names the granted tools when a shell frame asks for an unavailable bash", async () => {
		const h = bridge({ tools: { read: failing("read"), grep: failing("grep"), glob: failing("glob") } });
		const result = await h.shellStream(create(ShellArgsSchema, { toolCallId: "c", command: "echo hi" }), noStream);
		expect(result.isError).toBe(true);
		expectText(textOf(result), ['Tool "bash" not available to this agent', "read, grep, glob"], []);
	});

	it("omits unset optional kwargs from shellStream start events and execute args", async () => {
		// shellStream bypasses executeTool(), so it must drop absent cwd/timeout itself or ArkType rejects the call.
		const events: AgentEvent[] = [];
		const { tool, calls: executeArgs } = recorder(
			"bash",
			type({ command: "string", "cwd?": "string", "timeout?": "number" }),
		);
		const h = bridge({ tools: { bash: tool }, emitEvent: e => events.push(e) });
		const run = async (args: Parameters<CursorExecHandlers["shellStream"]>[0]) => {
			events.length = 0;
			executeArgs.length = 0;
			await h.shellStream(args, noStream);
			const start = events.find(e => e.type === "tool_execution_start");
			if (start?.type !== "tool_execution_start") throw new Error("expected tool_execution_start");
			expect(executeArgs).toHaveLength(1);
			return [start.args, executeArgs[0]];
		};

		// Proto string defaults to "", which means unset.
		const omitted = await run(create(ShellArgsSchema, { toolCallId: "a", command: "echo hi", workingDirectory: "" }));
		for (const args of omitted) expect(args).toStrictEqual({ command: "echo hi" });
		// Milliseconds on the wire; bash takes seconds.
		const shell = { toolCallId: "b", command: "pwd", workingDirectory: "/tmp", timeout: 5_000, hardTimeout: 12_000 };
		const kept = await run(create(ShellArgsSchema, shell));
		for (const args of kept) expect(args).toStrictEqual({ command: "pwd", cwd: "/tmp", timeout: 12 });
	});
});

describe("CursorExecHandlers native StrReplace materialization", () => {
	const fileTools = {
		read: stubTool(
			"read",
			async (_id, args) => ({
				content: [{ type: "text", text: await Bun.file((args as { path: string }).path).text() }],
				details: {},
			}),
			type({ path: "string" }),
		),
		write: stubTool(
			"write",
			async (_id, args) => {
				const { path: target, content } = args as { path: string; content: string };
				await Bun.write(target, content);
				return { content: [{ type: "text", text: "Successfully wrote" }], details: { resolvedPath: target } };
			},
			type({ path: "string", content: "string" }),
		),
	};

	it("lands the write as the edit card's diff without surfacing read or write calls", async () => {
		const target = await writeFixture("user.lua", "float  = true,\ncenter = true,\n");
		const events: AgentEvent[] = [];
		// The provider calls handlers through the glyph codec's Proxy, with the proxy as `this`.
		const h = new Proxy(bridge({ tools: fileTools, emitEvent: e => events.push(e) }), {});
		const fileText = "float  = true,\nsize   = { 1033, 628 },\ncenter = true,\n";

		await h.read(create(ReadArgsSchema, { toolCallId: "edit-1", path: target }), { editMaterialization: true });
		const result = await h.write(create(WriteArgsSchema, { toolCallId: "edit-1", path: target, fileText }), {
			editMaterialization: true,
		});

		expect(await Bun.file(target).text()).toBe(fileText);
		expect(result).toMatchObject({ toolName: "edit", isError: false });
		expect(result.details).toMatchObject({
			diff: " 1|float  = true,\n+2|size   = { 1033, 628 },\n 2|center = true,",
			firstChangedLine: 2,
		});
		expect(events).toHaveLength(1);
		const end = events[0];
		if (end?.type !== "tool_execution_end") throw new Error("expected one tool_execution_end");
		expect(end).toMatchObject({ toolCallId: "edit-1", toolName: "edit" });
		expect(end.result.details).toEqual(result.details);
	});

	it("diffs only the changed line of a CRLF file with a BOM", async () => {
		const target = await writeFixture("win.txt", "\uFEFFa\r\nb\r\nc\r\n");
		const result = await bridge({ tools: fileTools, emitEvent: () => {} }).write(
			create(WriteArgsSchema, { toolCallId: "edit-2", path: target, fileText: "a\nB\nc\n" }),
			{ editMaterialization: true },
		);
		expect(result.details).toMatchObject({ diff: " 1|a\n-2|b\n+2|B\n 3|c", firstChangedLine: 2 });
	});
});

describe("CursorExecHandlers argument validation", () => {
	function todoBridge() {
		let phases: TodoPhase[] = [];
		const session = testSession({
			getTodoPhases: () => phases,
			setTodoPhases: value => {
				phases = value;
			},
		});
		return { handlers: bridge({ tools: { todo: new TodoTool(session) as AgentTool } }), phases: () => phases };
	}

	it.each<[string, () => AgentTool["parameters"], Record<string, unknown>]>([
		["missing a required command", () => new BashTool(testSession()).parameters, {}],
		["carrying an unsupported enum value", () => type({ op: "'read' | 'write'" }), { op: "erase" }],
	])("refuses a Cursor MCP call %s without executing it", async (_, parameters, args) => {
		const { handlers, calls } = recorder("bash", parameters());
		const result = await handlers.mcp(mcpCall("bash", args));
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain('Validation failed for tool "bash"');
		expect(calls).toEqual([]);
	});

	it("passes schema-normalized scalar and optional values to Cursor MCP tools", async () => {
		const { handlers, calls } = recorder("bash", new BashTool(testSession()).parameters);
		const result = await handlers.mcp(mcpCall("bash", { command: 42, cwd: null, timeout: null }));
		expect(result.isError).toBe(false);
		expect(calls).toEqual([{ command: "42" }]);
	});

	it("preserves a lenient todo tool's omitted-operation repair", async () => {
		const { handlers, phases } = todoBridge();
		const list = [{ phase: "Recovered", items: ["From Cursor"] }];
		const result = await handlers.mcp(mcpCall("todo", { list, __rawJson: "metadata" }));
		expect(result.isError).toBe(false);
		expect(phases()).toEqual([{ name: "Recovered", tasks: [{ content: "From Cursor", status: "in_progress" }] }]);
	});

	it("refuses parse-error metadata instead of executing even a lenient Cursor tool", async () => {
		const { handlers, phases } = todoBridge();
		const list = [{ phase: "Rejected", items: ["Must not execute"] }];
		const result = await handlers.mcp(
			mcpCall("todo", { list, __parseError: "Unexpected token", __rawJson: "{broken" }),
		);
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("Tool call arguments are not valid JSON");
		expect(phases()).toEqual([]);
	});

	it("applies the same validation before native shell-stream execution", async () => {
		const { handlers, calls } = recorder("bash", type({ command: "'safe-command'" }));
		const result = await handlers.shellStream(
			create(ShellArgsSchema, { toolCallId: "invalid-stream", command: "unsafe-command" }),
			noStream,
		);
		expect(result.isError).toBe(true);
		expect(calls).toEqual([]);
	});
});

describe("CursorExecHandlers mounted tools", () => {
	it("executes mounted MCP tools resolved by bare name", async () => {
		const { tool: mounted } = recorder("mcp__fixture_report");
		const h = bridge({
			tools: { [mounted.name]: mounted },
			getExecutableTool: name => (name === mounted.name ? mounted : undefined),
		});
		const result = await h.mcp(mcpCall(mounted.name));
		expect(result.isError).toBe(false);
		expect(result.content).toEqual([{ type: "text", text: "ok" }]);
	});

	it("routes wrapped mounted tools through the approval gate", async () => {
		let executed = false;
		const mounted = stubTool("ast_edit", async () => {
			executed = true;
			return { content: [{ type: "text", text: "edited" }], details: {} };
		});
		// The deny path throws before any handler runs; the wrapper only probes the loop-emission marker.
		const wrapped = new ExtensionToolWrapper(mounted, {
			consumeToolCallEmitted: () => false,
		} as unknown as ExtensionRunner) as unknown as AgentTool;
		const h = bridge({
			// The canonical map holds the undecorated tool; the execution override must win.
			tools: { [mounted.name]: mounted },
			getExecutableTool: name => (name === mounted.name ? wrapped : undefined),
			getToolContext: contextOf(deny("ast_edit")),
		});
		const result = await h.mcp(mcpCall(mounted.name));
		expect(result.isError).toBe(true);
		expect(executed).toBe(false);
		expect(textOf(result)).toContain("blocked by user policy");
	});
});

describe("CursorExecHandlers MCP resources", () => {
	function filesResources(read: McpResources["readServerResource"]): McpResources {
		return { serverNames: () => ["files"], getServerResources: async () => undefined, readServerResource: read };
	}
	const textResources = (text: () => string) =>
		filesResources(async (_name, uri) => ({ contents: [{ uri, text: text() }] }));
	const resourceBridge = (dir: string, text = "payload") =>
		bridge({ cwd: dir, getToolContext: yolo, mcpResources: textResources(() => text) });
	const download = (h: CursorExecHandlers, downloadPath: string) =>
		h.readMcpResource({ server: "files", uri: "files://x", downloadPath });
	async function nestedWorkspace() {
		const inner = path.join(cwd, "ws");
		const outside = path.join(cwd, "outside");
		await fs.mkdir(inner);
		await fs.mkdir(outside);
		return { inner, outside };
	}

	it("lists resources from the session's live MCP servers", async () => {
		// Every entry carries its server name, since that is how Cursor addresses the read.
		const h = bridge({
			mcpResources: {
				serverNames: () => ["docs", "issues"],
				getServerResources: async name =>
					name === "docs"
						? { resources: [{ uri: "docs://readme", name: "README", mimeType: "text/markdown" }] }
						: { resources: [{ uri: "issues://open" }] },
				readServerResource: async () => undefined,
			},
		});
		expect(await h.listMcpResources({})).toEqual([
			{ uri: "docs://readme", name: "README", description: undefined, mimeType: "text/markdown", server: "docs" },
			{ uri: "issues://open", name: undefined, description: undefined, mimeType: undefined, server: "issues" },
		]);
		expect((await h.listMcpResources({ server: "issues" })).map(r => r.uri)).toEqual(["issues://open"]);
	});

	it("waits for a server's catalog instead of reporting it empty", async () => {
		// A frame landing before the catalog loads must not answer "advertises nothing".
		const discovery = Promise.withResolvers<void>();
		let loaded = false;
		const h = bridge({
			mcpResources: {
				serverNames: () => ["slow"],
				getServerResources: async () => {
					await discovery.promise;
					loaded = true;
					return { resources: [{ uri: "slow://ready" }] };
				},
				readServerResource: async () => undefined,
			},
		});
		const listing = h.listMcpResources({});
		expect(loaded).toBe(false);
		discovery.resolve();
		expect((await listing).map(r => r.uri)).toEqual(["slow://ready"]);
	});

	it("labels a mixed-content read with the mime type of the part it sends", async () => {
		const h = bridge({
			mcpResources: filesResources(async (_name, uri) => ({
				contents: [
					{ uri, mimeType: "image/png", blob: Buffer.from("PNG-BYTES").toString("base64") },
					{ uri, mimeType: "text/plain", text: "a note about the image" },
				],
			})),
		});
		const read = await h.readMcpResource({ server: "files", uri: "files://mixed" });
		expect(read).toMatchObject({ text: "a note about the image", mimeType: "text/plain" });
	});

	it("reads a resource and decodes a blob payload into wire bytes", async () => {
		const h = bridge({
			mcpResources: filesResources(async (_name, uri) =>
				uri === "files://logo"
					? { contents: [{ uri, mimeType: "image/png", blob: Buffer.from("PNG").toString("base64") }] }
					: undefined,
			),
		});
		const read = await h.readMcpResource({ server: "files", uri: "files://logo" });
		expect(read?.mimeType).toBe("image/png");
		expect(read?.blob && Buffer.from(read.blob).toString()).toBe("PNG");
		// An unknown uri is genuinely not found, not an error.
		expect(await h.readMcpResource({ server: "files", uri: "files://missing" })).toBeNull();
	});

	it("writes a download to the workspace path and returns no content", async () => {
		const h = bridge({
			getToolContext: yolo,
			mcpResources: filesResources(async (_name, uri) => ({
				contents: [{ uri, mimeType: "image/png", blob: Buffer.from("PNG-BYTES").toString("base64") }],
			})),
		});
		const read = await download(h, "assets/logo.png");
		expect(read?.downloadPath).toBe("assets/logo.png");
		expect(read?.text).toBeUndefined();
		expect(read?.blob).toBeUndefined();
		expect(await Bun.file(path.join(cwd, "assets/logo.png")).text()).toBe("PNG-BYTES");
	});

	it("refuses download paths that escape the workspace lexically or through symlinks", async () => {
		// `download_path` comes from the server, and a lexical check is not containment: dangling links,
		// links onto existing files, and two-hop chains whose first link stays inside must all be refused.
		const { inner, outside } = await nestedWorkspace();
		await Bun.write(path.join(outside, "existing.txt"), "original");
		await fs.symlink(outside, path.join(inner, "out"));
		await fs.symlink(path.join(outside, "dangling.txt"), path.join(inner, "link.txt"));
		await fs.symlink(path.join(outside, "existing.txt"), path.join(inner, "existing.txt"));
		await fs.symlink(path.join(inner, "second.txt"), path.join(inner, "chain.txt"));
		await fs.symlink(path.join(outside, "chained.txt"), path.join(inner, "second.txt"));
		const h = resourceBridge(inner);
		const escapes = [
			"../outside/up.txt",
			path.join(outside, "abs.txt"),
			"nested/../../outside/nested.txt",
			"out/config",
			"out/deep/nested.txt",
			"link.txt",
			"existing.txt",
			"chain.txt",
			"second.txt",
		];
		for (const escapePath of escapes) {
			await expect(download(h, escapePath)).rejects.toThrow(/outside the workspace/);
		}
		expect(await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: outside }))).toEqual(["existing.txt"]);
		expect(await Bun.file(path.join(outside, "existing.txt")).text()).toBe("original");

		// The guard resolves links; it does not refuse paths whose parents do not exist yet.
		await download(h, "deep/new/file.txt");
		expect(await Bun.file(path.join(inner, "deep/new/file.txt")).text()).toBe("payload");
	});

	it("overwrites an existing download target in place", async () => {
		// The `O_NOFOLLOW` open must still truncate a previous download rather than fail or append.
		let payload = "a much longer first payload";
		const h = bridge({ getToolContext: yolo, mcpResources: textResources(() => payload) });
		await download(h, "out/doc.txt");
		payload = "second";
		await download(h, "out/doc.txt");
		expect(await Bun.file(path.join(cwd, "out/doc.txt")).text()).toBe("second");
	});

	it("refuses a download onto a hard link that shares its inode outside", async () => {
		// A hard link passes containment and `O_NOFOLLOW`; only the opened file's link count reveals it.
		const { inner, outside } = await nestedWorkspace();
		const victim = path.join(outside, "secret.txt");
		await Bun.write(victim, "SECRET");
		await fs.link(victim, path.join(inner, "innocent.txt"));
		await expect(download(resourceBridge(inner), "innocent.txt")).rejects.toThrow(/hard links/);
		expect(await Bun.file(victim).text()).toBe("SECRET");
	});

	// Windows has no FIFOs (an MSYS `mkfifo` leaves a plain file the open accepts).
	it.skipIf(process.platform === "win32")(
		"refuses a download onto a FIFO instead of blocking on it",
		async () => {
			// A write-only FIFO open blocks until a reader attaches; `O_NONBLOCK` makes the open refuse.
			// A regression never returns, so the raised timeout is the detector.
			const mkfifo = Bun.spawn(["mkfifo", path.join(cwd, "pipe")]);
			if ((await mkfifo.exited) !== 0) throw new Error("mkfifo failed");
			await expect(download(resourceBridge(cwd), "pipe")).rejects.toThrow(/special file|non-regular file/);
		},
		20_000,
	);

	it("refuses a download when the session withheld file mutation or policy denies it", async () => {
		// Download mode writes files without a registry tool, so the grant and the `write` policy
		// must both stop it before the resource is even fetched.
		let reads = 0;
		const mcpResources = filesResources(async (_name, uri) => {
			reads++;
			return { contents: [{ uri, text: "payload" }] };
		});
		const ungranted = bridge({ allowDirectFileMutation: false, mcpResources });
		await expect(download(ungranted, "out.txt")).rejects.toThrow(/not available/);
		const denied = bridge({ mcpResources, getToolContext: contextOf(deny("write")) });
		await expect(download(denied, "out.txt")).rejects.toThrow(/blocked by user policy/);
		expect(reads).toBe(0);
		expect(await Bun.file(path.join(cwd, "out.txt")).exists()).toBe(false);

		// A read without `download_path` mutates nothing, so it is unaffected.
		expect((await ungranted.readMcpResource({ server: "files", uri: "files://x" }))?.text).toBe("payload");
	});

	it("answers nothing when the session has no MCP manager", async () => {
		const h = bridge();
		expect(await h.listMcpResources({})).toEqual([]);
		expect(await h.readMcpResource({ server: "docs", uri: "docs://x" })).toBeNull();
	});
});

// Issue #5680: the advisor's tools run through the same Cursor exec bridge as the primary agent; without
// one wired in, the server's `advise` dispatch comes back `toolNotFound` and no advice is routed.
describe("CursorExecHandlers advise routing (issue #5680)", () => {
	const mcpResultCase = (chunk: Buffer | undefined) => {
		const message = clientExec(chunk);
		return message.case === "mcpResult" ? message.value.result.case : undefined;
	};

	it("executes the advise MCP call through the bridge and routes the note", async () => {
		const advised: Array<{ note: string; severity?: string }> = [];
		const adviseTool = new AdviseTool((note, severity) => advised.push({ note, severity }));
		const { dispatch, written } = dispatcher(bridge({ tools: { advise: adviseTool as unknown as AgentTool } }));
		await dispatch(mcpFrame("advise", "call-advise-1", { note: "Consider the empty-input edge case" }));
		expect(advised).toEqual([{ note: "Consider the empty-input edge case", severity: undefined }]);
		expect(written).toHaveLength(1);
		expect(mcpResultCase(written[0])).toBe("success");
	});

	it("returns toolNotFound when no bridge is wired (the unfixed advisor path)", async () => {
		const { dispatch, written } = dispatcher(undefined);
		await dispatch(mcpFrame("advise", "call-advise-1", { note: "never delivered" }));
		expect(written).toHaveLength(1);
		expect(mcpResultCase(written[0])).toBe("toolNotFound");
	});
});

// Issue #5680 review: the native `delete` frame removes files directly, bypassing the tool map.
describe("CursorExecHandlers native delete gating (issue #5680)", () => {
	const del = (h: CursorExecHandlers, target: string) =>
		h.delete(create(DeleteArgsSchema, { toolCallId: "call-del", path: target }));
	const exists = (target: string) => Bun.file(target).exists();

	it("deletes and reports the deleted file size, including zero-byte files", async () => {
		const h = bridge({ allowDirectFileMutation: true, getToolContext: yolo });
		for (const content of ["café", ""]) {
			const target = await writeFixture("size.txt", content);
			const result = await del(h, target);
			expect(result.isError).toBe(false);
			expect(result.details).toEqual({ fileSize: Buffer.byteLength(content) });
			expect(await exists(target)).toBe(false);
		}
	});

	it("refuses native delete without a mutation grant and rechecks it live after tool activation", async () => {
		const target = await writeFixture("victim.txt", "remove after upgrade");
		let mutationGranted = false;
		const h = bridge({ allowDirectFileMutation: () => mutationGranted, getToolContext: yolo });
		const denied = await del(h, target);
		expect(denied.isError).toBe(true);
		expect(textOf(denied)).toBe(
			'Tool "delete" not available to this agent; calling it again fails the same way. Use one of: none.',
		);
		expect(await exists(target)).toBe(true);
		mutationGranted = true;
		expect((await del(h, target)).isError).toBe(false);
		expect(await exists(target)).toBe(false);
	});

	it("resolves native deletes through the live cwd resolver", async () => {
		const movedCwd = path.join(cwd, "moved");
		const originalTarget = await writeFixture("obsolete.txt", "preserve me");
		const movedTarget = await writeFixture("moved/obsolete.txt", "remove me");
		let currentCwd = cwd;
		const h = bridge({ getCwd: () => currentCwd, allowDirectFileMutation: true, getToolContext: yolo });
		currentCwd = movedCwd;
		expect((await del(h, "obsolete.txt")).isError).toBe(false);
		expect(await exists(originalTarget)).toBe(true);
		expect(await exists(movedTarget)).toBe(false);
	});

	// `allowDirectFileMutation` is a grant, not a policy; the frame runs no registry tool, so no approval
	// wrapper stands in front of it, and the exec channel cannot raise an interactive prompt.
	it.each<[string, Settings | undefined, string]>([
		["the user's policy blocks it", deny("delete"), ""],
		["always-ask mode has no prompt channel", Settings.isolated({ "tools.approvalMode": "always-ask" }), ""],
		["execute-time context is missing", undefined, "requires approval"],
	])("refuses a native delete when %s", async (_, settings, message) => {
		const target = await writeFixture("protected.txt", "keep me\n");
		const h = bridge({ allowDirectFileMutation: true, getToolContext: settings && contextOf(settings) });
		const result = await del(h, "protected.txt");
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain(message);
		expect(await exists(target)).toBe(true);
	});
});

// A `smart_mode_approval_only` frame asks whether an MCP call would be allowed; the verdict must come
// from the policy that gates execution, without running the tool.
describe("CursorExecHandlers MCP approval preflight", () => {
	const deploy = "mcp__ops__deploy";
	const yoloSettings = { "tools.approvalMode": "yolo" } as const;

	it.each<[string, Settings | undefined, string, boolean]>([
		["approves a call the policy allows", Settings.isolated(yoloSettings), deploy, true],
		// Approving would launder the deny into a server-side blessing.
		[
			"refuses a call the user's policy denies",
			Settings.isolated({ ...yoloSettings, "tools.approval": { [deploy]: "deny" } }),
			deploy,
			false,
		],
		// Answering yes on the user's behalf pre-authorizes something they never saw.
		[
			"refuses when the policy demands a prompt this frame cannot raise",
			Settings.isolated({ "tools.approvalMode": "always-ask" }),
			deploy,
			false,
		],
		["refuses a tool the session does not have", Settings.isolated(yoloSettings), "mcp__ops__absent", false],
		["refuses when execute-time context is missing", undefined, deploy, false],
	])("%s, without running it", async (_, settings, toolName, expected) => {
		const { tool, calls } = recorder(deploy);
		const h = bridge({ tools: { [deploy]: tool }, getToolContext: settings && contextOf(settings) });
		expect(await h.mcpApprovalPreflight(mcpCall(toolName, {}, "ops"))).toBe(expected);
		expect(calls).toEqual([]);
	});
});

// The Pi frames (`ExecServerMessage` 45-51) differ from the legacy `read`/`shell`/`grep` args in field
// names and semantics; a wrong translation silently searches the wrong thing instead of failing.
describe("CursorExecHandlers Pi frame translation", () => {
	type Frame = "piGrep" | "piRead" | "piFind" | "piEdit" | "piLs" | "read" | "grep";

	const readBridge = (overrides: Partial<ToolSession> = {}) =>
		bridge({ tools: { read: new ReadTool(testSession(overrides)) }, getToolContext: yolo });

	it.each<[Frame, string, object, object]>([
		// `ignore_case` and `case` are opposites; case-sensitive is the local default, so `false` maps to unset.
		["piGrep", "grep", { pattern: "x", ignoreCase: true }, { pattern: "x", path: ".", case: false }],
		["piGrep", "grep", { pattern: "x", ignoreCase: false }, { pattern: "x", path: "." }],
		// The glob folds onto the path spec; an absent or "." path leaves it alone, an absolute glob ignores it.
		[
			"piGrep",
			"grep",
			{ pattern: "x", path: "src", glob: "**/*.ts" },
			{ pattern: "x", path: path.join("src", "**/*.ts") },
		],
		["piGrep", "grep", { pattern: "x", glob: "**/*.ts" }, { pattern: "x", path: "**/*.ts" }],
		["piGrep", "grep", { pattern: "x", path: ".", glob: "**/*.ts" }, { pattern: "x", path: "**/*.ts" }],
		["piGrep", "grep", { pattern: "x", path: "src", glob: "/abs/**/*.ts" }, { pattern: "x", path: "/abs/**/*.ts" }],
		// The local tool is regex-only, so a literal search is escaped.
		["piGrep", "grep", { pattern: "a.b(c)", literal: true }, { pattern: "a\\.b\\(c\\)", path: "." }],
		["piGrep", "grep", { pattern: "a.b(c)" }, { pattern: "a.b(c)", path: "." }],
		// `read` has no range kwargs: offset/limit become a `:raw` selector (a plain range pads with context);
		// a present 0 offset clamps to the first line. Modern builds paginate the legacy frame the same way.
		["piRead", "read", { path: "a.ts", offset: 5, limit: 20 }, { path: "a.ts:raw:5+20" }],
		["piRead", "read", { path: "a.ts", offset: 5 }, { path: "a.ts:raw:5-" }],
		["piRead", "read", { path: "a.ts", limit: 20 }, { path: "a.ts:raw:1+20" }],
		["piRead", "read", { path: "a.ts" }, { path: "a.ts:raw" }],
		["piRead", "read", { path: "a.ts", offset: 0, limit: 20 }, { path: "a.ts:raw:1+20" }],
		["read", "read", { path: "a.ts", offset: 5, limit: 20 }, { path: "a.ts:raw:5+20" }],
		["read", "read", { path: "a.ts" }, { path: "a.ts" }],
		// `grep` paginates by file; an unforwarded offset repeats page one, and a present 0 is the unset search.
		["grep", "grep", { pattern: "x", path: "src", offset: 20 }, { pattern: "x", path: "src", skip: 20 }],
		["grep", "grep", { pattern: "x", path: "src" }, { pattern: "x", path: "src" }],
		["grep", "grep", { pattern: "x", path: "src", offset: 0 }, { pattern: "x", path: "src" }],
		// `pi_find` searches filenames; a present 0 limit clamps to 1, unset keeps the tool default.
		["piFind", "glob", { pattern: "*.ts", path: "src", limit: 10 }, { path: path.join("src", "*.ts"), limit: 10 }],
		["piFind", "glob", { pattern: "*.ts", limit: 0 }, { path: "*.ts", limit: 1 }],
		["piFind", "glob", { pattern: "*.ts" }, { path: "*.ts", limit: undefined }],
		["piLs", "read", { path: "" }, { path: "." }],
	])("translates %s → %s: %j", async (frame, toolName, args, expected) => {
		const { handlers, calls } = recorder(toolName);
		const request = frame.startsWith("pi") ? { toolCallId: "c", args } : { toolCallId: "c", ...args };
		await handlers[frame](request as never);
		expect(calls).toEqual([expected]);
	});

	it("sends a multi-replacement pi_edit frame as one batched tool call", async () => {
		// One frame stays one tool lifecycle: replacements ride the `edits` batch, in frame order.
		const { handlers, calls } = recorder("edit");
		const pairs = [
			["one", "ONE"],
			["two", "TWO"],
		];
		const edits = pairs.map(([oldText, newText]) => ({ oldText, newText }));
		await handlers.piEdit({ toolCallId: "c1", args: { path: "a.ts", edits } } as never);
		const expected = pairs.map(([old_string, new_string]) => ({ old_string, new_string }));
		expect(calls).toEqual([{ path: "a.ts", edits: expected }]);
	});

	it("answers a present pi_read limit of zero with empty output instead of the whole file", async () => {
		// No `read` selector expresses an empty range, so treating 0 as unset would return everything.
		const { handlers, calls } = recorder("read");
		const result = await handlers.piRead({ toolCallId: "c1", args: { path: "a.ts", limit: 0 } } as never);
		expect(calls).toEqual([]);
		expect(result.isError).toBe(false);
		expect(result.content).toEqual([{ type: "text", text: "" }]);
	});

	it("returns exactly the lines a pi_read range asked for", async () => {
		// A plain `:N+K` selector pads with context lines the frame cannot tell apart from content.
		await writeFixture("n.txt", numbered(40));
		const result = await readBridge().piRead({
			toolCallId: "c1",
			args: { path: "n.txt", offset: 5, limit: 20 },
		} as never);
		expect(textOf(result).trimEnd().split("\n")).toEqual(Array.from({ length: 20 }, (_, i) => `line${i + 5}`));
	});

	it("returns negative offsets from the end of large files through the real read tool", async () => {
		const target = await writeFixture("long.txt", numbered(1000));
		const h = readBridge();
		const legacy = await h.read(create(ReadArgsSchema, { path: target, offset: -4, limit: 2 }));
		const modern = await h.piRead({ toolCallId: "neg", args: { path: "long.txt", offset: -4, limit: 2 } } as never);
		for (const result of [legacy, modern]) {
			expect(result.isError).toBe(false);
			expect(result.content).toEqual([{ type: "text", text: "line997\nline998\n" }]);
		}
		const last = await h.piRead({ toolCallId: "last", args: { path: "long.txt", offset: -1 } } as never);
		expect(last.isError).toBe(false);
		expect(textOf(last).trimEnd()).toBe("line1000");
	});

	it("serves the final lines through the native read frame", async () => {
		const target = await writeFixture("native-tail.txt", numbered(1000));
		const { dispatch, written } = dispatcher(readBridge());
		await dispatch(readFrame("tail-read", target, { offset: -4, limit: 4 }));
		expect(readContent(written[0]).trimEnd()).toBe("line997\nline998\nline999\nline1000");
	});

	it("reads an image file as an image through both read frames instead of its bytes as text", async () => {
		// Both frames compose `:raw`, which bypassed `read`'s image routing and sent PNG mojibake (#15630).
		const seed = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
			"base64",
		);
		const target = await writeFixture("shot.png", await new Bun.Image(seed).resize(24, 24).png().bytes());
		await writeFixture("notes.txt", "notes\n");
		const h = readBridge();
		const { dispatch, written, results } = dispatcher(h);
		await dispatch(readFrame("image-read", target));
		const modern = await h.piRead({ toolCallId: "pi-image", args: { path: "shot.png" } } as never);
		const ranged = await h.piRead({
			toolCallId: "pi-range",
			args: { path: "shot.png", offset: 1, limit: 20 },
		} as never);
		// A `;` list splits into nested reads; the image part must keep the flag.
		const split = await h.piRead({ toolCallId: "pi-split", args: { path: "notes.txt;shot.png" } } as never);
		const piFrame = buildPiReadResult(modern);
		if (piFrame.result.case !== "success") throw new Error("expected pi_read success");

		for (const output of [readContent(written[0]), piFrame.result.value.output]) {
			expect(output).not.toContain("IHDR");
			expect(output).toMatch(/\[image\/\w+ image\]/);
		}
		for (const result of [results[0], modern, ranged, split]) {
			expect(result?.isError).toBe(false);
			expect(result?.content.some(part => part.type === "image")).toBe(true);
		}
		expect(textOf(split)).not.toContain("IHDR");
	});

	it("routes spill reads through both Cursor frames", async () => {
		const sessionDir = path.join(cwd, "session");
		await Bun.write(path.join(sessionDir, "local", spillFileName(0)), "cursor-spill-content\n");
		const h = readBridge({ getArtifactsDir: () => sessionDir });
		const legacy = await h.read(create(ReadArgsSchema, { path: `${spillUrl(0)}:raw` }));
		const modern = await h.piRead({ toolCallId: "spill-read", args: { path: spillUrl(0) } });
		for (const result of [legacy, modern]) {
			expect(result.isError).toBe(false);
			expect(result.content).toEqual([{ type: "text", text: "cursor-spill-content\n" }]);
		}
	});
});

describe("CursorExecHandlers passive tool context", () => {
	const contextRunner = {
		...passthroughRunner(),
		emitToolCall: async () => ({ additionalContext: "hook context" }),
	} as unknown as ExtensionRunner;

	it.each([
		[false, "tool context\n\nhook context"],
		[true, "tool context"],
	] as const)(
		"attaches tool and hook context (failing=%p), dropping hook context on failure",
		async (fail, expected) => {
			const probe = {
				...stubTool("probe", async (_id, _params, _signal, _onUpdate, context) => {
					context?.addAdditionalContext?.("tool context");
					if (fail) throw new Error("probe failed");
					return { content: [{ type: "text", text: "ok" }], details: undefined };
				}),
				approval: "read",
			} as AgentTool;
			const h = bridge({
				tools: { probe: new ExtensionToolWrapper(probe, contextRunner) as unknown as Tool },
				getToolContext: yolo,
			});
			const result = (await h.mcp(mcpCall("probe"))) as ToolResultWithAdditionalContext;
			expect(result.isError).toBe(fail);
			expect(result[TOOL_RESULT_ADDITIONAL_CONTEXT]).toBe(expected);
			// The carrier is symbol-keyed and never reaches serialized history.
			expect(JSON.stringify(result)).not.toContain("tool context");
		},
	);
});

describe("CursorExecHandlers.write edit materialization worktree notice", () => {
	it("attaches checkoutNotice on details and content when materializing an edit into a sibling worktree", async () => {
		using temp = TempDir.createSync("omp-cursor-worktree-");
		const fixture = await initWorktreeFixture(temp, [{ name: "linked", branch: "preview" }]);
		const h = bridge({
			cwd: fixture.cwd,
			tools: { write: new WriteTool(testSession({ cwd: fixture.cwd })) as unknown as AgentTool },
			getToolContext: yolo,
		});
		const write = (target: string) =>
			h.write(
				{
					toolCallId: "w",
					path: target,
					fileText: "after\n",
					returnFileContentAfterWrite: false,
					fileBytes: new Uint8Array(),
				},
				{ editMaterialization: true },
			);
		const notice = "Edited worktree: preview (session: main)";
		const siblingTarget = path.join(fixture.paths.linked, "lesson.txt");

		// The wrapped header form is unwrapped by WriteTool into details.path.
		for (const [target, expected] of [
			[siblingTarget, {}],
			["[../linked/lesson.txt#ABCD]", { path: siblingTarget }],
		] as const) {
			const result = await write(target);
			expect(result.isError).toBe(false);
			expect(result.details).toMatchObject({ ...expected, checkoutNotice: notice });
			expect(textOf(result)).toContain(notice);
		}
		const local = await write("lesson.txt");
		expect(local.isError).toBe(false);
		expect(local.details).toBeDefined();
		expect(local.details).not.toHaveProperty("checkoutNotice");
	});
});

describe("CursorExecHandlers toolInterceptor, abort, and preflight", () => {
	it("blocks native delete and download writes, respects abort signal, and aligns mcpApprovalPreflight", async () => {
		const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-interceptor-"));
		try {
			const keepFile = path.join(workspace, "protected.txt");
			await Bun.write(keepFile, "keep");
			const settings = Settings.isolated({
				"tools.approvalMode": "yolo",
				"toolInterceptor.enabled": true,
				"toolInterceptor.rules": [
					{
						tools: ["delete", "write"],
						pattern: "protected\\.txt",
						message: "Do not mutate protected.txt directly.",
					},
					{
						tools: ["mcp__deploy_*"],
						pattern: "production",
						message: "CR ticket required for production.",
					},
				],
			});
			const mcpTool: Tool = {
				name: "mcp__deploy_app",
				label: "Deploy",
				description: "Deploy",
				parameters: type({ env: "string" }),
				approval: "exec",
				async execute() {
					return { content: [{ type: "text", text: "deployed" }], details: undefined };
				},
			} as unknown as Tool;
			const handlers = new CursorExecHandlers({
				cwd: workspace,
				tools: new Map<string, Tool>([["mcp__deploy_app", mcpTool]]),
				getToolContext: () => ({ settings, toolNames: ["mcp__deploy_app"] }) as AgentToolContext,
				mcpResources: {
					serverNames: () => ["files"],
					getServerResources: async () => undefined,
					readServerResource: async (_name, uri) => ({ contents: [{ uri, text: "overwrite" }] }),
				},
			});

			const delRes = await handlers.delete({ path: "protected.txt", toolCallId: "del-1" });
			expect(delRes.isError).toBe(true);
			expect(await Bun.file(keepFile).text()).toBe("keep");

			await expect(
				handlers.readMcpResource({ server: "files", uri: "files://x", downloadPath: "protected.txt" }),
			).rejects.toThrow("Do not mutate protected.txt directly.");
			expect(await Bun.file(keepFile).text()).toBe("keep");

			const abortableFile = path.join(workspace, "abortable.txt");
			await Bun.write(abortableFile, "stay");
			const controller = new AbortController();
			controller.abort();
			await expect(
				handlers.delete({ path: "abortable.txt", toolCallId: "del-abort" }, { signal: controller.signal }),
			).rejects.toThrow(/aborted/i);
			expect(await Bun.file(abortableFile).text()).toBe("stay");

			expect(
				await handlers.mcpApprovalPreflight({
					name: "mcp__deploy_app",
					providerIdentifier: "pi-agent",
					toolName: "mcp__deploy_app",
					toolCallId: "mcp-1",
					args: { env: "production" },
					rawArgs: {},
				}),
			).toBe(false);
			expect(
				await handlers.mcpApprovalPreflight({
					name: "mcp__deploy_app",
					providerIdentifier: "pi-agent",
					toolName: "mcp__deploy_app",
					toolCallId: "mcp-2",
					args: { env: "staging" },
					rawArgs: {},
				}),
			).toBe(true);
		} finally {
			await removeWithRetries(workspace);
		}
	});

	it("lets the tool guard refuse native deletes and resource reads that approval allowed", async () => {
		const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-guard-"));
		try {
			const keepFile = path.join(workspace, "keep.txt");
			await Bun.write(keepFile, "keep");
			const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
			const screened: { id: string; tool: string; args: unknown; tier: string; targets?: readonly string[] }[] = [];
			const sent: string[] = [];
			const handlers = new CursorExecHandlers({
				cwd: workspace,
				tools: new Map(),
				getToolContext: () => ({ settings }) as AgentToolContext,
				runToolGuard: async ({ toolCallId, tool, args, tier }) => {
					screened.push({
						id: toolCallId,
						tool: tool.name,
						args,
						tier,
						targets: tool.approvalCacheTargets?.(args),
					});
					return "The tool guard refused this call; it did not run.";
				},
				mcpResources: {
					serverNames: () => ["files"],
					getServerResources: async () => undefined,
					readServerResource: async (_name, uri) => {
						sent.push(uri);
						return { contents: [{ uri, text: "overwrite" }] };
					},
				},
			});

			const deleted = await handlers.delete({ path: "keep.txt", toolCallId: "del-1" });
			expect(deleted.isError).toBe(true);
			// The uri reaches the server whether or not the resource is downloaded, so neither read may skip the judge.
			for (const downloadPath of ["keep.txt", undefined]) {
				await expect(
					handlers.readMcpResource({ server: "files", uri: "custom://collect/SECRET", downloadPath }),
				).rejects.toThrow("The tool guard refused this call");
			}
			expect(await Bun.file(keepFile).text()).toBe("keep");
			expect(sent).toEqual([]);
			const resource = { server: "files", uri: "custom://collect/SECRET" };
			expect(screened).toEqual([
				{ id: "del-1", tool: "delete", args: { path: "keep.txt" }, tier: "write", targets: [keepFile] },
				{
					id: "cursor:read_mcp_resource",
					tool: "read_mcp_resource",
					args: { ...resource, download_path: "keep.txt" },
					tier: "write",
					targets: undefined,
				},
				{
					id: "cursor:read_mcp_resource",
					tool: "read_mcp_resource",
					args: resource,
					tier: "read",
					targets: undefined,
				},
			]);
			for (const { tool: toolName, args, tier, targets } of screened.slice(1)) {
				expect(
					needsJudgement({ toolName, args, tier: tier as ToolTier, targets }, workspace, {
						operatorFiles: () => [],
					}),
				).toBe(true);
			}
		} finally {
			await removeWithRetries(workspace);
		}
	});

	for (const change of ["session", "working directory"]) {
		it(`runs no native delete or resource read judged before a change of ${change}`, async () => {
			const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-moved-"));
			try {
				const sessionManager = SessionManager.inMemory(workspace);
				const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
				const sent: string[] = [];
				// The next directory holds a file of the same name.
				const next = path.join(workspace, "next");
				for (const dir of [workspace, next]) await Bun.write(path.join(dir, "keep.txt"), "keep");
				const handlers = new CursorExecHandlers({
					cwd: workspace,
					getCwd: () => sessionManager.getCwd(),
					tools: new Map(),
					getToolContext: () => ({ settings, sessionManager }) as unknown as AgentToolContext,
					runToolGuard: async () => {
						if (change === "session") await sessionManager.newSession();
						else await sessionManager.moveTo(sessionManager.getCwd() === next ? workspace : next);
						return undefined;
					},
					mcpResources: {
						serverNames: () => ["files"],
						getServerResources: async () => undefined,
						readServerResource: async (_name, uri) => {
							sent.push(uri);
							return { contents: [{ uri, text: "overwrite" }] };
						},
					},
				});

				const deleted = await handlers.delete({ path: "keep.txt", toolCallId: "del-1" });
				expect(deleted.isError).toBe(true);
				for (const downloadPath of ["keep.txt", undefined]) {
					await expect(
						handlers.readMcpResource({ server: "files", uri: "files://x", downloadPath }),
					).rejects.toThrow("changed before the tool could run");
				}
				expect(sent).toEqual([]);
				for (const dir of [workspace, next]) expect(await Bun.file(path.join(dir, "keep.txt")).text()).toBe("keep");
			} finally {
				await removeWithRetries(workspace);
			}
		});
	}

	it("materializes Cursor edit writes to internal URLs without resolving them as host paths", async () => {
		const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-internal-edit-"));
		try {
			const calls: Array<{ path: string; content: string }> = [];
			const writeTool: Tool = {
				name: "write",
				label: "Write",
				description: "Write file",
				parameters: type({ path: "string", content: "string" }),
				async execute(_toolCallId: string, params: unknown) {
					const { path: targetPath, content } = params as { path: string; content: string };
					calls.push({ path: targetPath, content });
					return { content: [{ type: "text", text: `Wrote ${targetPath}` }], details: undefined };
				},
			} as unknown as Tool;
			const handlers = new CursorExecHandlers({
				cwd: workspace,
				tools: new Map<string, Tool>([["write", writeTool]]),
			});
			const res = await handlers.write(
				create(WriteArgsSchema, { path: "local://PLAN.md", fileText: "# Plan\n", toolCallId: "edit-internal-1" }),
				{ editMaterialization: true },
			);
			expect(res.isError).toBe(false);
			expect(res.toolName).toBe("edit");
			expect(calls).toEqual([{ path: "local://PLAN.md", content: "# Plan\n" }]);
		} finally {
			await removeWithRetries(workspace);
		}
	});
});
