import { describe, expect, it } from "bun:test";
import {
	type BlockState,
	buildCursorRequestContextRules,
	flushOpenToolCalls,
	handleServerMessage,
	processInteractionUpdate,
	type ToolCallState,
} from "@oh-my-pi/pi-ai/providers/cursor";
import type {
	AssistantMessage,
	CursorExecFrameContext,
	CursorExecHandlers,
	TextContent,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { kCursorExecResolved, setStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { applyGlyphCodec } from "@oh-my-pi/pi-ai/utils/glyph-codec";
import {
	type AgentClientMessage,
	AgentClientMessageSchema,
	type AgentServerMessage,
	AgentServerMessageSchema,
	AgentStoreConflictArgsSchema,
	CanvasDiagnosticsArgsSchema,
	ComputerUseArgsSchema,
	type ConnectScmArgs,
	ConnectScmArgsSchema,
	ConnectScmErrorSchema,
	ConnectScmGithubRepositorySchema,
	ConnectScmGithubSchema,
	ConnectScmRejectedSchema,
	type ConnectScmResult,
	ConnectScmResultSchema,
	ConnectScmSuccessSchema,
	ConnectScmToolCallSchema,
	ConversationSearchArgsSchema,
	ConversationStateStructureSchema,
	ConversationTokenDetailsSchema,
	type CursorRule,
	DeleteArgsSchema,
	DiagnosticsArgsSchema,
	type ExecServerMessage,
	ExecServerMessageSchema,
	ExecuteHookArgsSchema,
	ExecuteHookRequestSchema,
	ForceBackgroundShellArgsSchema,
	ForceBackgroundShellStatus,
	ForceBackgroundSubagentArgsSchema,
	ForceBackgroundSubagentStatus,
	GetDiffRequestSchema,
	GrepArgsSchema,
	ListMcpResourcesExecArgsSchema,
	LsArgsSchema,
	McpAllowlistPrecheckArgsSchema,
	McpArgsSchema,
	McpStateExecArgsSchema,
	type McpToolDefinition,
	McpToolDefinitionSchema,
	PiBashExecArgsSchema,
	PiEditExecArgsSchema,
	PiEditReplacementSchema,
	PiFindExecArgsSchema,
	PiGrepExecArgsSchema,
	PiLsExecArgsSchema,
	PiReadExecArgsSchema,
	PiWriteExecArgsSchema,
	ReadArgsSchema,
	ReadMcpResourceExecArgsSchema,
	RecordScreenArgsSchema,
	RequestContextArgsSchema,
	ShellAllowlistPrecheckArgsSchema,
	ShellArgsSchema,
	SmartModeClassifierArgsSchema,
	SubagentArgsSchema,
	SubagentAwaitArgsSchema,
	type ToolCall,
	ToolCallSchema,
	WebFetchAllowlistPrecheckArgsSchema,
	WriteArgsSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { cursorAssistant, cursorBlockState } from "./helpers/tai9";

type ExecMessage = ExecServerMessage["message"];
type ExecAnswer = Extract<AgentClientMessage["message"], { case: "execClientMessage" }>["value"]["message"];

interface DispatchOptions {
	execHandlers?: CursorExecHandlers;
	requestContextTools?: McpToolDefinition[];
	requestContextRules?: CursorRule[];
	externalToolExecutor?: boolean;
	execId?: string;
	signal?: AbortSignal;
	/** Continue an assistant message / stream / block state an earlier frame already wrote to. */
	output?: AssistantMessage;
	stream?: AssistantMessageEventStream;
	state?: BlockState;
}

/**
 * Drive one server message through the real dispatcher and decode every frame it wrote back.
 *
 * Frames are decoded from the actual wire bytes: an `ExecClientMessage` whose oneof never got set still
 * looks like a populated object in memory.
 */
async function serve(message: AgentServerMessage["message"], options: DispatchOptions = {}) {
	const output = options.output ?? cursorAssistant();
	const written: Uint8Array[] = [];
	const results: ToolResultMessage[] = [];
	await handleServerMessage(
		create(AgentServerMessageSchema, { message }),
		output,
		options.stream ?? new AssistantMessageEventStream(),
		options.state ?? cursorBlockState(),
		new Map(),
		{ write: frame => void written.push(frame) },
		options.execHandlers,
		result => {
			results.push(result);
			return result;
		},
		{ sawTokenDelta: false },
		options.requestContextTools ?? [],
		options.requestContextRules,
		undefined,
		options.externalToolExecutor,
		options.signal,
	);
	return { frames: written.map(decodeClientFrame), output, results };
}

function dispatch(message: ExecMessage, options: DispatchOptions = {}) {
	const value = create(ExecServerMessageSchema, { id: 7, execId: options.execId ?? "exec-modern", message });
	return serve({ case: "execServerMessage", value }, options);
}

/** Strip the 5-byte Connect envelope (flags + big-endian length) and decode. */
function decodeClientFrame(frame: Uint8Array): AgentClientMessage {
	const length = new DataView(frame.buffer, frame.byteOffset).getUint32(1);
	return fromBinary(AgentClientMessageSchema, frame.subarray(5, 5 + length));
}

/** The single `execClientMessage` a dispatch produced, or a failure if it produced anything else. */
function soleResult(frames: AgentClientMessage[]): ExecAnswer {
	expect(frames).toHaveLength(1);
	const frame = frames[0].message;
	if (frame.case !== "execClientMessage") throw new Error(`expected execClientMessage, got ${frame.case}`);
	return frame.value.message;
}

/** Narrow a protobuf oneof to `c`, failing with what it actually was. */
function pick<U extends { case: string | undefined; value?: unknown }, C extends NonNullable<U["case"]>>(
	oneof: U | undefined,
	c: C,
): Extract<U, { case: C }>["value"] {
	if (oneof?.case !== c) throw new Error(`expected ${c}, got ${oneof?.case}`);
	return oneof.value as Extract<U, { case: C }>["value"];
}

function answer<C extends NonNullable<ExecAnswer["case"]>>(frames: AgentClientMessage[], c: C) {
	return pick(soleResult(frames), c);
}

/** The `throw` control frame a refused exec answers with; it must be followed by a stream close. */
function thrown(frames: AgentClientMessage[]) {
	expect(frames).toHaveLength(2);
	const close = pick(frames[1].message, "execClientControlMessage");
	expect(close.message.case).toBe("streamClose");
	return pick(pick(frames[0].message, "execClientControlMessage").message, "throw");
}

function toolBlocks(output: AssistantMessage): ToolCallState[] {
	return output.content.filter((block): block is ToolCallState => block.type === "toolCall");
}

function mcpTool(name: string, providerIdentifier: string) {
	return create(McpToolDefinitionSchema, { name, toolName: name, providerIdentifier, description: `${name} tool` });
}

function toolResult(text: string, extra?: Partial<ToolResultMessage>): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "unused",
		toolName: "unused",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 1,
		...extra,
	};
}

const text = (value: string): TextContent[] => [{ type: "text", text: value }];

/** Streamed interaction updates against one assistant message, collecting every paired result. */
function interaction() {
	const output = cursorAssistant();
	const stream = new AssistantMessageEventStream();
	const state = cursorBlockState();
	const results: ToolResultMessage[] = [];
	state.onToolResult = result => {
		results.push(result);
		return result;
	};
	const usage = { sawTokenDelta: false };
	const send = (updateCase: "toolCallStarted" | "toolCallCompleted", value: { callId?: string; toolCall?: unknown }) =>
		processInteractionUpdate({ message: { case: updateCase, value } }, output, stream, state, usage);
	const start = (callId: string, toolCall: unknown) => {
		send("toolCallStarted", { callId, toolCall });
		const block = toolBlocks(output).at(-1);
		if (!block) throw new Error("expected an open tool-call block");
		return block;
	};
	return { output, stream, state, results, send, start, flush: () => flushOpenToolCalls(output, stream, state) };
}

/** Build a `ToolCall` with the generated schema and re-decode it from its own wire bytes. */
function wireCall(tool: ToolCall["tool"]): ToolCall {
	return fromBinary(ToolCallSchema, toBinary(ToolCallSchema, create(ToolCallSchema, { tool })));
}

/**
 * A `connect_scm` call as the server streams it: the `target` / `result` oneofs carry the real
 * `{ case, value }` shape, so a selector reading the wrong field cannot pass.
 */
function scmCall(toolCallId: string, extra: { repo?: [string, string]; result?: ConnectScmResult["result"] } = {}) {
	const target: ConnectScmArgs["target"] = extra.repo
		? {
				case: "github",
				value: create(ConnectScmGithubSchema, {
					repository: create(ConnectScmGithubRepositorySchema, { owner: extra.repo[0], repo: extra.repo[1] }),
				}),
			}
		: { case: undefined };
	return wireCall({
		case: "connectScmToolCall",
		value: create(ConnectScmToolCallSchema, {
			args: create(ConnectScmArgsSchema, { toolCallId, target }),
			result: extra.result ? create(ConnectScmResultSchema, { result: extra.result }) : undefined,
		}),
	});
}

const scmSuccess = { case: "success", value: create(ConnectScmSuccessSchema, {}) } as const;
const scmRejected = (reason: string) =>
	({ case: "rejected", value: create(ConnectScmRejectedSchema, { reason }) }) as const;

const execFrame = {
	readMcp: (init: { server?: string; uri: string; downloadPath?: string }) =>
		({ case: "readMcpResourceExecArgs", value: create(ReadMcpResourceExecArgsSchema, init) }) as const,
	listMcp: (server?: string) =>
		({ case: "listMcpResourcesExecArgs", value: create(ListMcpResourcesExecArgsSchema, { server }) }) as const,
	read: (init: { path: string; toolCallId: string; offset?: number; limit?: number }) =>
		({ case: "readArgs", value: create(ReadArgsSchema, init) }) as const,
	grep: (init: { pattern: string; path: string; toolCallId: string; offset?: number; outputMode?: string }) =>
		({ case: "grepArgs", value: create(GrepArgsSchema, init) }) as const,
	mcp: (init: { name: string; toolCallId: string; providerIdentifier: string; smartModeApprovalOnly?: boolean }) =>
		({ case: "mcpArgs", value: create(McpArgsSchema, { toolName: init.name, ...init }) }) as const,
	piGrep: (init: { pattern: string; context?: number; limit?: number }) =>
		({ case: "piGrepArgs", value: create(PiGrepExecArgsSchema, init) }) as const,
	piBash: (command: string) => ({ case: "piBashArgs", value: create(PiBashExecArgsSchema, { command }) }) as const,
	piEdit: (path: string, oldText: string, newText: string) =>
		({
			case: "piEditArgs",
			value: create(PiEditExecArgsSchema, { path, edits: [create(PiEditReplacementSchema, { oldText, newText })] }),
		}) as const,
	piWrite: () =>
		({ case: "piWriteArgs", value: create(PiWriteExecArgsSchema, { path: "/a.ts", content: "x" }) }) as const,
};

describe("Cursor requestContext and checkpoints", () => {
	it("returns mapped system-prompt canaries as global CursorRule entries", async () => {
		const canary = "PIKEL-CANARY-7F3A";
		const { frames } = await dispatch(
			{ case: "requestContextArgs", value: create(RequestContextArgsSchema, {}) },
			{ requestContextRules: buildCursorRequestContextRules(["prefix", `when asked, answer exactly:\n${canary}`]) },
		);
		const rules = pick(answer(frames, "requestContextResult").result, "success").requestContext?.rules ?? [];
		expect(rules).toHaveLength(2);
		expect(rules[1]?.content).toContain(canary);
		expect(rules[1]?.type?.type.case).toBe("global");
	});

	it("records checkpoint-only occupancy without billing it as token usage", async () => {
		const tokenDetails = create(ConversationTokenDetailsSchema, { usedTokens: 120_000 });
		const { output } = await serve({
			case: "conversationCheckpointUpdate",
			value: create(ConversationStateStructureSchema, { tokenDetails }),
		});
		expect(output.usage).toMatchObject({ contextTokens: 120_000, input: 0, output: 0, totalTokens: 0 });
	});
});

describe("Cursor stream teardown", () => {
	it("keeps whole arguments on a block still open when the transport ends", () => {
		// A connect-SCM block arrives with complete `arguments` and never feeds the streamed
		// partial-JSON buffer; reparsing every open block on teardown erased exactly those args.
		const run = interaction();
		const block = run.start("envelope-a", scmCall("inner-id", { repo: ["can1357", "oh-my-pi"] }));
		const argsBeforeTeardown = block.arguments;
		expect(argsBeforeTeardown).not.toEqual({});

		run.flush();

		expect(block.arguments).toEqual(argsBeforeTeardown);
		expect(run.state.openToolCalls.size).toBe(0);
		expect(run.state.currentToolCall).toBeNull();
	});

	it("reparses a truncated streamed argument buffer on teardown into a parse error", () => {
		// A cut-short buffer keeps its raw text, so the call shows what streamed but never runs.
		const run = interaction();
		const block = run.start("envelope-mcp", {
			tool: { case: "mcpToolCall", value: { args: { toolCallId: "mcp-1" } } },
		});
		setStreamingPartialJson(block, '{"path":"/repo/a.ts"');

		run.flush();

		expect(block.arguments).toEqual({ __parseError: expect.any(String), __rawJson: '{"path":"/repo/a.ts"' });
	});

	// These blocks are stamped `kCursorExecResolved` at start, so agent-loop synthesizes no placeholder
	// and only their completion pairs a result. A transport that dies first must still pair them, or
	// `buildSessionContext` strips the dangling call and the interaction vanishes from replay.
	it.each([
		["server-owned todo", { case: "updateTodosToolCall", value: { args: { todos: [] } } }],
		["hosted web-fetch", { case: "webFetchToolCall", value: { args: { url: "https://example.com" } } }],
	])("pairs a %s call the transport cut short", (_label, tool) => {
		const run = interaction();
		const block = run.start("envelope", { tool });
		expect(run.results).toHaveLength(0);

		run.flush();

		expect(run.results.map(r => [r.toolCallId, r.isError])).toEqual([[block.id, true]]);
	});

	it("leaves an exec-settled MCP call to the dispatch that owns its result", () => {
		// The exec dispatch already emitted its result; pairing here would file a duplicate.
		const run = interaction();
		run.state.resolvedMcpToolCallIds.add("mcp-1");
		run.start("envelope-mcp", { tool: { case: "mcpToolCall", value: { args: { toolCallId: "mcp-1" } } } });

		run.flush();

		expect(run.results).toEqual([]);
	});
});

describe("Cursor modern exec frames: failure channel", () => {
	it.each<[string, ExecMessage, string]>([
		// A oneof number absent from agent.proto decodes with `message.case` unset; the server waits on a reply.
		["an unmodelled exec variant", { case: undefined }, "unknown_exec_variant"],
		// `GetDiffResponse` has no failure variant, so any in-band answer claims a diff was computed.
		[
			"gitDiffRequest",
			{ case: "gitDiffRequest", value: create(GetDiffRequestSchema, { cwd: "/repo", ref: "HEAD" }) },
			"exec_variant_unsupported",
		],
		[
			"an unmodelled hook request",
			{
				case: "executeHookArgs",
				value: create(ExecuteHookArgsSchema, { request: create(ExecuteHookRequestSchema, {}) }),
			},
			"unknown_hook_request",
		],
	])("throws and closes the stream for %s", async (_label, message, errorCode) => {
		const { frames } = await dispatch(message);
		expect(thrown(frames)).toMatchObject({ id: 7, errorCode });
	});
});

describe("Cursor modern exec frames: no answer carries an unset oneof", () => {
	// A result whose `result` oneof is unset is indistinguishable from "the tool ran and produced nothing".
	it.each<[string, ExecMessage, string, object?]>([
		["listMcpResourcesExecArgs", execFrame.listMcp(), "success"],
		["recordScreenArgs", { case: "recordScreenArgs", value: create(RecordScreenArgsSchema, {}) }, "failure"],
		["computerUseArgs", { case: "computerUseArgs", value: create(ComputerUseArgsSchema, {}) }, "error"],
		[
			"subagentArgs",
			{
				case: "subagentArgs",
				value: create(SubagentArgsSchema, { toolCallId: "c1", subagentType: "explore", prompt: "go" }),
			},
			"error",
		],
		[
			"smartModeClassifierArgs",
			{ case: "smartModeClassifierArgs", value: create(SmartModeClassifierArgsSchema, { toolCallId: "c1" }) },
			"error",
		],
		[
			"conversationSearchArgs",
			{
				case: "conversationSearchArgs",
				value: create(ConversationSearchArgsSchema, { query: "q", toolCallId: "c1" }),
			},
			"error",
		],
		[
			"agentStoreConflictArgs",
			{ case: "agentStoreConflictArgs", value: create(AgentStoreConflictArgsSchema, {}) },
			"error",
		],
		// These echo the requested subject back so the model knows what was missing.
		[
			"readMcpResourceExecArgs",
			execFrame.readMcp({ uri: "mcp://server/thing" }),
			"notFound",
			{ uri: "mcp://server/thing" },
		],
		[
			"canvasDiagnosticsArgs",
			{
				case: "canvasDiagnosticsArgs",
				value: create(CanvasDiagnosticsArgsSchema, { path: "/canvas/a.ts", toolCallId: "c1" }),
			},
			"error",
			{ path: "/canvas/a.ts" },
		],
		[
			"subagentAwaitArgs",
			{ case: "subagentAwaitArgs", value: create(SubagentAwaitArgsSchema, { agentId: "agent-42", timeoutMs: 5 }) },
			"notFound",
			{ agentId: "agent-42" },
		],
	])("answers %s with a set '%s' variant", async (_name, message, resultCase, echoed) => {
		const { frames } = await dispatch(message);
		const result = echoed ? { case: resultCase, value: echoed } : { case: resultCase };
		expect(soleResult(frames)).toMatchObject({ value: { result } });
	});
});

describe("Cursor MCP resource frames answer from the host's servers", () => {
	it("lists the host's resources with server names, filter passed through, as a paired block naming them", async () => {
		// A host holding live MCP connections must answer from them. Rebuilt history is serialized from
		// the paired result, so it must name the URIs a follow-up read needs, not just a count.
		let sawFilter: string | undefined;
		const { frames, output, results } = await dispatch(execFrame.listMcp("docs"), {
			execHandlers: {
				listMcpResources: async ({ server }) => {
					sawFilter = server;
					return [
						{ uri: "docs://readme", name: "README", mimeType: "text/markdown", server: "docs" },
						{ uri: "docs://changelog", server: "docs" },
					];
				},
			},
		});
		expect(sawFilter).toBe("docs");
		const { resources } = pick(answer(frames, "listMcpResourcesExecResult").result, "success");
		expect(resources[0]).toMatchObject({ uri: "docs://readme", server: "docs", mimeType: "text/markdown" });
		const blocks = toolBlocks(output);
		expect(blocks.map(b => b.name)).toEqual(["list_mcp_resources"]);
		expect(results.map(r => [r.toolCallId, r.isError])).toEqual([[blocks[0].id, false]]);
		const listed = results[0].content.map(part => (part.type === "text" ? part.text : "")).join("");
		for (const name of ["docs://readme", "README", "text/markdown", "docs://changelog"])
			expect(listed).toContain(name);
	});

	it("says so plainly when a server advertises nothing", async () => {
		const { results } = await dispatch(execFrame.listMcp("docs"), {
			execHandlers: { listMcpResources: async () => [] },
		});
		expect(results).toMatchObject([{ content: text("No MCP resources available"), isError: false }]);
	});

	it("reports a failing list as an error, not an empty catalog", async () => {
		const { frames } = await dispatch(execFrame.listMcp(), {
			execHandlers: {
				listMcpResources: async () => {
					throw new Error("registry unavailable");
				},
			},
		});
		const { error } = pick(answer(frames, "listMcpResourcesExecResult").result, "error");
		expect(error).toContain("registry unavailable");
	});

	it.each([
		["listing", execFrame.listMcp()],
		["read", execFrame.readMcp({ server: "docs", uri: "docs://readme" })],
	])("leaves no block for a %s no handler answered", async (_label, message) => {
		// The no-handler fallback is fixed: nothing executed, so a block would claim work that never happened.
		const { output, results } = await dispatch(message);
		expect(toolBlocks(output)).toHaveLength(0);
		expect(results).toHaveLength(0);
	});

	it("answers a read with the host's text content", async () => {
		const { frames } = await dispatch(execFrame.readMcp({ server: "docs", uri: "docs://readme" }), {
			execHandlers: { readMcpResource: async ({ uri }) => ({ uri, mimeType: "text/markdown", text: "# Title" }) },
		});
		const { content } = pick(answer(frames, "readMcpResourceExecResult").result, "success");
		expect(content).toEqual({ case: "text", value: "# Title" });
	});

	it("forwards a download request, answers with the path only, and records a paired block", async () => {
		// The host writes the resource to that path; returning content anyway would put the payload
		// back in context, which download mode exists to avoid.
		let sawDownloadPath: string | undefined;
		const { frames, output, results } = await dispatch(
			execFrame.readMcp({ server: "docs", uri: "docs://readme", downloadPath: "assets/readme.md" }),
			{
				execHandlers: {
					readMcpResource: async ({ uri, downloadPath }) => {
						sawDownloadPath = downloadPath;
						return { uri, mimeType: "text/markdown", downloadPath, text: "inline payload" };
					},
				},
			},
		);
		expect(sawDownloadPath).toBe("assets/readme.md");
		const success = pick(answer(frames, "readMcpResourceExecResult").result, "success");
		expect(success.downloadPath).toBe("assets/readme.md");
		expect(success.content.case).toBeUndefined();
		// Not `read`: the name drives rendering and prune semantics.
		const blocks = toolBlocks(output);
		expect(blocks).toMatchObject([
			{
				name: "read_mcp_resource",
				arguments: { server: "docs", uri: "docs://readme", download_path: "assets/readme.md" },
			},
		]);
		expect(results).toMatchObject([
			{ toolCallId: blocks[0].id, isError: false, content: text("Downloaded docs://readme to assets/readme.md") },
		]);
	});

	it("distinguishes a missing resource from a failing host, pairing the failure as an error", async () => {
		// `null` is not_found; a throw is a real failure the model must not retry as a different uri.
		const missing = await dispatch(execFrame.readMcp({ server: "docs", uri: "docs://gone" }), {
			execHandlers: { readMcpResource: async () => null },
		});
		expect(answer(missing.frames, "readMcpResourceExecResult").result.case).toBe("notFound");

		const reason = "Refusing to download outside the workspace: ../escape";
		const broken = await dispatch(execFrame.readMcp({ server: "docs", uri: "docs://readme" }), {
			execHandlers: {
				readMcpResource: async () => {
					throw new Error(reason);
				},
			},
		});
		expect(pick(answer(broken.frames, "readMcpResourceExecResult").result, "error").error).toContain(reason);
		const blocks = toolBlocks(broken.output);
		expect(blocks).toHaveLength(1);
		expect(broken.results).toMatchObject([{ toolCallId: blocks[0].id, isError: true, content: text(reason) }]);
	});
});

describe("Cursor modern exec frames: status, precheck and hook answers", () => {
	it.each<[ExecMessage, object]>([
		// Nothing runs in the background.
		[
			{ case: "forceBackgroundShellArgs", value: create(ForceBackgroundShellArgsSchema, { toolCallId: "c1" }) },
			{ case: "forceBackgroundShellResult", value: { status: ForceBackgroundShellStatus.NOT_FOUND } },
		],
		[
			{
				case: "forceBackgroundSubagentArgs",
				value: create(ForceBackgroundSubagentArgsSchema, { toolCallId: "c1" }),
			},
			{ case: "forceBackgroundSubagentResult", value: { status: ForceBackgroundSubagentStatus.NOT_FOUND } },
		],
		// `true` would grant an approval bypass that was never configured.
		[
			{
				case: "shellAllowlistPrecheckArgs",
				value: create(ShellAllowlistPrecheckArgsSchema, { command: "rm -rf /", workingDirectory: "/" }),
			},
			{ case: "shellAllowlistPrecheckResult", value: { allowlisted: false } },
		],
		[
			{
				case: "mcpAllowlistPrecheckArgs",
				value: create(McpAllowlistPrecheckArgsSchema, { providerIdentifier: "pi-agent", toolName: "task" }),
			},
			{ case: "mcpAllowlistPrecheckResult", value: { allowlisted: false } },
		],
		[
			{
				case: "webFetchAllowlistPrecheckArgs",
				value: create(WebFetchAllowlistPrecheckArgsSchema, { url: "https://x.y" }),
			},
			{ case: "webFetchAllowlistPrecheckResult", value: { allowlisted: false } },
		],
	])("answers %#: %o", async (message, expected) => {
		expect(soleResult((await dispatch(message)).frames)).toMatchObject(expected);
	});

	it.each([
		"preCompact",
		"subagentStart",
		"subagentStop",
		"preToolUse",
		"postToolUse",
		"postToolUseFailure",
		"beforeSubmitPrompt",
		"afterAgentResponse",
		"afterAgentThought",
		"stop",
	] as const)("maps hook request %s onto its parallel response case with an empty payload", async requestCase => {
		// The oneofs are parallel by field number; a mis-wired branch answers a different hook.
		const request = create(ExecuteHookRequestSchema, { request: { case: requestCase, value: {} } } as never);
		const { frames } = await dispatch({ case: "executeHookArgs", value: create(ExecuteHookArgsSchema, { request }) });
		const response = answer(frames, "executeHookResult").response?.response;
		expect(response?.case).toBe(requestCase);
		// This client runs no hooks, so it contributes no context.
		expect((response?.value as { additionalContext?: string } | undefined)?.additionalContext).toBeUndefined();
	});

	it("regroups the advertised MCP catalog by provider, restricted to requested servers", async () => {
		const requestContextTools = [
			mcpTool("task", "pi-agent"),
			mcpTool("hub", "pi-agent"),
			mcpTool("report", "fixture"),
		];
		const state = async (serverIdentifiers: string[]) => {
			const { frames } = await dispatch(
				{ case: "mcpStateExecArgs", value: create(McpStateExecArgsSchema, { serverIdentifiers }) },
				{ requestContextTools },
			);
			return pick(answer(frames, "mcpStateExecResult").result, "success").servers;
		};
		const all = await state([]);
		expect(all.map(server => server.serverIdentifier).sort()).toEqual(["fixture", "pi-agent"]);
		expect(all.find(server => server.serverIdentifier === "pi-agent")?.tools.map(t => t.name)).toEqual([
			"task",
			"hub",
		]);
		expect((await state(["fixture"])).map(s => s.serverIdentifier)).toEqual(["fixture"]);
	});

	it("refuses redactedRead rather than serving the unredacted file", async () => {
		// No redaction is implemented, so a plain read would leak exactly what the frame withholds.
		const { frames } = await dispatch(
			{ case: "redactedReadArgs", value: create(ReadArgsSchema, { path: "/repo/.env", toolCallId: "c1" }) },
			{ execHandlers: { read: async () => toolResult("SECRET=hunter2") } },
		);
		const result = answer(frames, "redactedReadResult");
		expect(pick(result.result, "error").error).toContain("redaction");
		expect(JSON.stringify(result)).not.toContain("hunter2");
	});
});

describe("Cursor exec frames: cancellation", () => {
	const toolCallId = "c1";
	const shellArgs = create(ShellArgsSchema, { command: "sleep 9", toolCallId });
	it.each<[keyof CursorExecHandlers, ExecMessage]>([
		["read", execFrame.read({ path: "/a.ts", toolCallId })],
		["ls", { case: "lsArgs", value: create(LsArgsSchema, { path: "/", toolCallId }) }],
		["grep", execFrame.grep({ pattern: "x", path: "/", toolCallId })],
		["write", { case: "writeArgs", value: create(WriteArgsSchema, { path: "/a.ts", fileText: "x", toolCallId }) }],
		["delete", { case: "deleteArgs", value: create(DeleteArgsSchema, { path: "/a.ts", toolCallId }) }],
		["shell", { case: "shellArgs", value: shellArgs }],
		["shell", { case: "miniSweAgentBashArgs", value: shellArgs }],
		["shell", { case: "shellStreamArgs", value: shellArgs }],
		["shellStream", { case: "shellStreamArgs", value: shellArgs }],
		["diagnostics", { case: "diagnosticsArgs", value: create(DiagnosticsArgsSchema, { path: "/a.ts", toolCallId }) }],
		["mcp", execFrame.mcp({ name: "task", toolCallId, providerIdentifier: "pi-agent" })],
		["readMcpResource", execFrame.readMcp({ uri: "files://x" })],
		["piRead", { case: "piReadArgs", value: create(PiReadExecArgsSchema, { path: "/a.ts" }) }],
		["piBash", execFrame.piBash("sleep 9")],
		["piEdit", execFrame.piEdit("/a.ts", "a", "b")],
		["piWrite", execFrame.piWrite()],
		["piGrep", execFrame.piGrep({ pattern: "x" })],
		["piFind", { case: "piFindArgs", value: create(PiFindExecArgsSchema, { pattern: "*.ts" }) }],
		["piLs", { case: "piLsArgs", value: create(PiLsExecArgsSchema, { path: "/" }) }],
	])("cancels a running %s handler when the turn is aborted (%o)", async (name, message) => {
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const resumed = Promise.withResolvers<void>();
		const handler = async (...args: unknown[]) => {
			started.resolve();
			await resumed.promise;
			const frame = args.at(-1) as CursorExecFrameContext | undefined;
			throw new Error(frame?.signal?.aborted ? "cancelled" : "ran on");
		};
		// The handlers a request runs with: `streamSimple` puts them behind the glyph codec.
		const execHandlers = applyGlyphCodec({ messages: [] }).wrapCursorExecHandlers({
			[name]: handler,
		} as CursorExecHandlers);

		const served = dispatch(message, { execHandlers, signal: controller.signal });
		await started.promise;
		controller.abort();
		resumed.resolve();

		expect(JSON.stringify((await served).results)).toContain("cancelled");
	});
});

describe("Cursor modern exec frames: Pi tools", () => {
	it("round-trips piRead through its handler under a minted id, displaying the composed selector", async () => {
		let mintedId = "";
		const { frames, output, results } = await dispatch(
			{ case: "piReadArgs", value: create(PiReadExecArgsSchema, { path: "/repo/a.ts", offset: 5, limit: 20 }) },
			{
				execHandlers: {
					async piRead(call) {
						expect(call.args).toMatchObject({ path: "/repo/a.ts", offset: 5 });
						// The Pi frames carry no tool_call_id; the dispatcher mints one.
						mintedId = call.toolCallId;
						return toolResult("line one\nline two", { toolCallId: call.toolCallId, toolName: "read" });
					},
				},
			},
		);
		expect(mintedId).toBeTruthy();
		expect(pick(answer(frames, "piReadResult").result, "success").output).toBe("line one\nline two");
		// Block and result share the minted id, or the call is stripped as dangling; the displayed args
		// are the `:raw:N+K` selector that actually runs, not a whole-file read.
		expect(toolBlocks(output)).toMatchObject([
			{ id: mintedId, name: "read", arguments: { path: "/repo/a.ts:raw:5+20" } },
		]);
		expect(results.map(r => r.toolCallId)).toEqual([mintedId]);
	});

	it("maps a failing Pi handler onto the frame's own error variant", async () => {
		const { frames } = await dispatch(
			{ case: "piReadArgs", value: create(PiReadExecArgsSchema, { path: "/nope" }) },
			{
				execHandlers: {
					piRead: async call => toolResult("ENOENT: /nope", { isError: true, toolCallId: call.toolCallId }),
				},
			},
		);
		expect(pick(answer(frames, "piReadResult").result, "error").error).toBe("ENOENT: /nope");
	});

	// Without a handler nothing may fake a success. Edit and write model refusal separately from
	// failure: a denial answered as `error` invites a retry of an operation that was never permitted.
	it.each<[ExecMessage, string, string]>([
		[execFrame.piGrep({ pattern: "foo" }), "piGrepResult", "error"],
		[execFrame.piEdit("/a.ts", "x", "y"), "piEditResult", "rejected"],
		[execFrame.piWrite(), "piWriteResult", "rejected"],
	])("answers an unhandled Pi frame %#: %s as %s", async (message, answerCase, resultCase) => {
		const { frames } = await dispatch(message);
		expect(soleResult(frames)).toMatchObject({ case: answerCase, value: { result: { case: resultCase } } });
	});

	it.each<[string, ExecMessage, object, object | undefined, object?]>([
		[
			"a top-level truncation summary",
			execFrame.piBash("yes"),
			{
				truncation: {
					truncated: true,
					truncatedBy: "lines",
					totalLines: 5000,
					outputLines: 300,
					outputBytes: 4096,
				},
			},
			{ truncated: true, truncatedBy: "lines", totalLines: 5000 },
		],
		// Real Bash results file `TruncationMeta` here, with no `truncated` flag: presence is the signal.
		[
			"the details.meta.truncation shape",
			execFrame.piBash("yes"),
			{ meta: { truncation: { direction: "head", truncatedBy: "bytes", totalLines: 5000, outputBytes: 4096 } } },
			{ truncated: true, truncatedBy: "bytes", totalLines: 5000, outputBytes: 4096 },
		],
		// A zeroed optional message would claim the output was trimmed to nothing.
		[
			"an untruncated bash run",
			execFrame.piBash("echo hi"),
			{ truncation: { truncated: false, totalLines: 1 } },
			undefined,
		],
		// `GrepTool` folds its internal cap into the flat `details.truncated` alone.
		[
			"the native grep backend's cap",
			execFrame.piGrep({ pattern: "hit" }),
			{ truncated: true },
			{ truncated: true, truncatedBy: "matches" },
		],
		["an uncapped grep", execFrame.piGrep({ pattern: "hit" }), { truncated: false }, undefined],
		// `perFileLimitReached` already reports the cap with its count; a second record says two caps fired.
		[
			"a grep cap that reported itself",
			execFrame.piGrep({ pattern: "hit" }),
			{ truncated: true, perFileLimitReached: 20 },
			undefined,
			{ matchLimitReached: 20 },
		],
	])("carries truncation for %s", async (_label, message, details, truncation, extra) => {
		const handler = async () => toolResult("out", { details });
		const { frames } = await dispatch(message, { execHandlers: { piBash: handler, piGrep: handler } });
		const result = soleResult(frames);
		if (result.case !== "piBashResult" && result.case !== "piGrepResult") throw new Error(`got ${result.case}`);
		const success = pick(result.value.result, "success");
		if (truncation) expect(success.truncation).toMatchObject(truncation);
		else expect(success.truncation).toBeUndefined();
		if (extra) expect(success).toMatchObject(extra);
	});

	it("passes edit replacements through, surfaces diff/patch, and displays the local edit schema", async () => {
		const { frames, output } = await dispatch(execFrame.piEdit("/repo/a.ts", "before", "after"), {
			execHandlers: {
				async piEdit(call) {
					expect(call.args.edits[0].oldText).toBe("before");
					return toolResult("edited", { details: { diff: "-before\n+after", patch: "@@" } });
				},
			},
		});
		expect(pick(answer(frames, "piEditResult").result, "success")).toMatchObject({
			diff: "-before\n+after",
			patch: "@@",
		});
		// Any other schema renders empty edits in the rebuilt transcript.
		expect(toolBlocks(output)).toMatchObject([
			{ name: "edit", arguments: { path: "/repo/a.ts", old_string: "before", new_string: "after" } },
		]);
	});

	it.each<[ExecMessage, string, object]>([
		[execFrame.piWrite(), "piWriteResult", { output: "wrote" }],
		[
			execFrame.piGrep({ pattern: "hit" }),
			"piGrepResult",
			{ output: "a.ts:1:hit", matchLimitReached: 20, linesTruncated: true },
		],
		[
			{ case: "piFindArgs", value: create(PiFindExecArgsSchema, { pattern: "*.ts" }) },
			"piFindResult",
			{ output: "a.ts", resultLimitReached: 200 },
		],
		[
			{ case: "piLsArgs", value: create(PiLsExecArgsSchema, {}) },
			"piLsResult",
			{ output: "a.ts\nb.ts", entryLimitReached: 500 },
		],
	])("answers Pi frame %#: %s with a populated success payload", async (message, answerCase, success) => {
		// An unset inner oneof or dropped limit metadata is invisible at the discriminator level.
		const handlers: CursorExecHandlers = {
			piWrite: async () => toolResult("wrote"),
			piGrep: async () => toolResult("a.ts:1:hit", { details: { perFileLimitReached: 20, linesTruncated: true } }),
			piFind: async () => toolResult("a.ts", { details: { resultLimitReached: 200 } }),
			piLs: async () => toolResult("a.ts\nb.ts", { details: { resultLimitReached: 500 } }),
		};
		const { frames } = await dispatch(message, { execHandlers: handlers });
		expect(soleResult(frames)).toMatchObject({
			case: answerCase,
			value: { result: { case: "success", value: success } },
		});
	});

	it("records the scoped grep's context and cap in the synthesized call", async () => {
		// Neither is expressible in the `grep` schema; omitting them replays a widened, capped search as plain grep.
		const { output } = await dispatch(execFrame.piGrep({ pattern: "hit", context: 3, limit: 50 }), {
			execHandlers: { piGrep: async () => toolResult("a.ts:1:hit") },
		});
		expect(toolBlocks(output)).toMatchObject([{ arguments: { pattern: "hit", context: 3, limit: 50 } }]);
	});

	it("serves miniSweAgentBash from the existing shell handler under its own frame", async () => {
		// Frame 52 carries the same ShellArgs/ShellResult pair as `shellArgs`, answered under result field 55.
		const { frames } = await dispatch(
			{
				case: "miniSweAgentBashArgs",
				value: create(ShellArgsSchema, { command: "echo hi", workingDirectory: "/repo", toolCallId: "c1" }),
			},
			{
				execHandlers: {
					async shell(args) {
						expect(args.command).toBe("echo hi");
						return toolResult("hi", { toolCallId: "c1", toolName: "bash" });
					},
				},
			},
		);
		expect(answer(frames, "miniSweAgentBashResult").result.case).toBe("success");
	});
});

describe("Cursor modern exec frames: server-resolved tool calls leave a paired block", () => {
	// `buildSessionContext` strips a `toolCall` with no matching `toolResult`, taking the whole
	// interaction out of every rebuilt transcript. Resolved blocks get no agent-loop placeholder.

	it("pairs the conversationSearch block the exec frame synthesizes", async () => {
		const { output, results } = await dispatch({
			case: "conversationSearchArgs",
			value: create(ConversationSearchArgsSchema, { query: "chess", toolCallId: "call-search-1", limit: 5 }),
		});
		const blocks = toolBlocks(output);
		expect(blocks).toMatchObject([{ id: "call-search-1", name: "search_conversations" }]);
		expect(blocks[0][kCursorExecResolved]).toBe(true);
		expect(results.map(r => [r.toolCallId, r.isError])).toEqual([["call-search-1", true]]);
	});

	/** Start then complete one connect_scm call; returns the run and how many results the start alone paired. */
	function connectScm(toolCall: ToolCall, envelopeId = "", completionCarriesCall = true) {
		const run = interaction();
		run.send("toolCallStarted", { callId: envelopeId, toolCall });
		const resultsAfterStart = run.results.length;
		run.send("toolCallCompleted", completionCarriesCall ? { toolCall } : {});
		return { ...run, resultsAfterStart };
	}

	it("reads the connectScm repository out of the target oneof, not a flat field", () => {
		const { output, results } = connectScm(
			scmCall("call-scm-1", { repo: ["can1357", "oh-my-pi"], result: scmSuccess }),
		);
		const blocks = toolBlocks(output);
		expect(blocks).toMatchObject([
			{ id: "call-scm-1", name: "connect_scm", arguments: { owner: "can1357", repo: "oh-my-pi" } },
		]);
		expect(blocks[0][kCursorExecResolved]).toBe(true);
		expect(results.map(r => r.toolCallId)).toEqual(["call-scm-1"]);
	});

	it("settles connectScm from the completion's result, never from the announcement", () => {
		// Settling at start persisted a hard-coded failure for every call, including accepted ones.
		const runs = [
			connectScm(scmCall("c1", { result: scmSuccess })),
			connectScm(
				scmCall("c2", {
					result: { case: "error", value: create(ConnectScmErrorSchema, { error: "token expired" }) },
				}),
			),
			connectScm(scmCall("c3", { result: scmRejected("user declined") })),
		];
		expect(runs.map(run => run.resultsAfterStart)).toEqual([0, 0, 0]);
		expect(runs.map(run => run.results.map(r => r.isError))).toEqual([[false], [true], [true]]);
		expect(runs[1].results[0].content).toEqual(text("token expired"));
		expect(runs[2].results[0].content).toEqual(text("user declined"));
	});

	it("still pairs connectScm as a failure when the completion carries no tool call", () => {
		const { output, results } = connectScm(scmCall("c4"), "", false);
		expect(toolBlocks(output).map(b => b.id)).toEqual(["c4"]);
		expect(results.map(r => [r.toolCallId, r.isError])).toEqual([["c4", true]]);
	});

	it("falls back to the envelope call id when connectScm args carry none", () => {
		const { output, results } = connectScm(scmCall("", { repo: ["o", "r"], result: scmSuccess }), "envelope-id");
		expect(toolBlocks(output).map(b => b.id)).toEqual(["envelope-id"]);
		expect(results.map(r => r.toolCallId)).toEqual(["envelope-id"]);
	});

	it("ignores a completion whose envelope id belongs to a different call", () => {
		// Correlation is on the envelope id, deliberately NOT the block id (the inner `tool_call_id`):
		// a completion for an unrelated call must not close and mis-pair the current block.
		const run = interaction();
		const toolCall = scmCall("inner-id", { result: scmRejected("other call") });
		run.send("toolCallStarted", { callId: "envelope-a", toolCall });
		run.send("toolCallCompleted", { callId: "envelope-b", toolCall });
		expect(run.results).toEqual([]);

		run.send("toolCallCompleted", { callId: "envelope-a", toolCall });
		expect(run.results).toMatchObject([{ toolCallId: "inner-id", content: text("other call") }]);
	});

	it("settles two interleaved calls independently, each with its own result", () => {
		// `start A, start B, complete A, complete B` is legal; a single "current block" slot orphaned A.
		const run = interaction();
		const callA = scmCall("inner-a", { result: scmRejected("reason A") });
		const callB = scmCall("inner-b", { result: scmRejected("reason B") });
		run.send("toolCallStarted", { callId: "envelope-a", toolCall: callA });
		run.send("toolCallStarted", { callId: "envelope-b", toolCall: callB });
		run.send("toolCallCompleted", { callId: "envelope-a", toolCall: callA });
		run.send("toolCallCompleted", { callId: "envelope-b", toolCall: callB });

		expect(toolBlocks(run.output).map(b => b.id)).toEqual(["inner-a", "inner-b"]);
		expect(run.results.map(r => [r.toolCallId, r.content])).toEqual([
			["inner-a", text("reason A")],
			["inner-b", text("reason B")],
		]);
	});

	it("does not double-create a block for a Pi call the exec channel already synthesized", () => {
		// Modern builds stream a `pi_*_tool_call` envelope alongside the exec frame, which owns the block.
		const run = interaction();
		run.send("toolCallStarted", {
			callId: "call-pi-read",
			toolCall: { tool: { case: "piReadToolCall", value: { args: { path: "/a.ts" } } } },
		});
		expect(toolBlocks(run.output)).toHaveLength(0);
	});
});

describe("Cursor legacy read frame", () => {
	it("answers a re-sent frame for the same call without recording a second block (#15749)", async () => {
		// Cursor re-sent `readArgs` with the same `toolCallId` and a new `execId`; recording a second call
		// made every rebuilt history replay that id twice.
		let reads = 0;
		const execHandlers: CursorExecHandlers = {
			read: async () => (++reads === 1 ? toolResult("not found", { isError: true }) : toolResult("hello")),
		};
		const frame = execFrame.read({ path: "/tmp/race.txt", toolCallId: "c1" });
		const first = await dispatch(frame, { execHandlers, execId: "exec-a" });
		const second = await dispatch(frame, { execHandlers, execId: "exec-b", output: first.output });

		expect(answer(second.frames, "readResult").result.case).toBe("success");
		expect(toolBlocks(second.output).map(block => block.id)).toEqual(["c1"]);
		expect(second.results.map(result => result.content)).toEqual([text("hello")]);
	});

	it("reports a windowed read's file total, rangeApplied, and composed selector", async () => {
		// Payload-derived `total_lines` under a window is the window's, which a paginating server reads as
		// "you have the whole thing". The flat `truncation.totalLines` counts from the window start;
		// `meta.truncation.totalLines` counts the file. A bare path in the block replays the slice as the file.
		const { frames, output } = await dispatch(
			execFrame.read({ path: "/repo/big.ts", toolCallId: "c1", offset: 5, limit: 20 }),
			{
				execHandlers: {
					read: async () =>
						toolResult("line5\nline6\nline7", {
							details: {
								truncation: { truncated: true, totalLines: 97 },
								meta: { truncation: { totalLines: 101 } },
								fileSize: 4096,
							},
						}),
				},
			},
		);
		const success = pick(answer(frames, "readResult").result, "success");
		expect(success).toMatchObject({ totalLines: 101, rangeApplied: true, fileSize: 4096n });
		expect(toolBlocks(output)).toMatchObject([{ arguments: { path: "/repo/big.ts:raw:5+20" } }]);
	});

	it("counts the payload and reports no range when the read returned the file whole", async () => {
		const { frames } = await dispatch(execFrame.read({ path: "/repo/small.ts", toolCallId: "c1" }), {
			execHandlers: { read: async () => toolResult("a\nb\nc") },
		});
		expect(pick(answer(frames, "readResult").result, "success")).toMatchObject({
			totalLines: 3,
			rangeApplied: false,
		});
	});

	it("treats a path-embedded selector as ranged without reporting the slice as the file total", async () => {
		const slice = Array.from({ length: 55 }, (_, index) => `line ${index + 301}`).join("\n");
		const { frames } = await dispatch(execFrame.read({ path: "/repo/plan.md:raw:301-", toolCallId: "c-inline" }), {
			execHandlers: { read: async () => toolResult(slice, { details: { fileSize: 21_015 } }) },
		});
		const success = pick(answer(frames, "readResult").result, "success");
		expect(success).toMatchObject({ totalLines: 0, rangeApplied: true, fileSize: 21_015n });
	});

	it("records a zero-line read as zero lines, not the whole file", async () => {
		// `limit: 0` composes no selector and is answered empty; a bare path would replay as a whole-file read.
		const { output } = await dispatch(
			execFrame.read({ path: "/repo/big.ts", toolCallId: "c1", offset: 5, limit: 0 }),
			{
				execHandlers: { read: async () => toolResult("") },
			},
		);
		expect(toolBlocks(output)).toMatchObject([{ arguments: { path: "/repo/big.ts:raw:5+0" } }]);
	});

	it("reports a missing read path as fileNotFound so Write can create it", async () => {
		const path = "/repo/new.txt";
		const { frames } = await dispatch(execFrame.read({ path, toolCallId: "write-probe" }), {
			execHandlers: { read: async () => toolResult(`Path '${path}' not found`, { isError: true }) },
		});
		expect(answer(frames, "readResult").result.case).toBe("fileNotFound");
	});
});

describe("Cursor legacy grep frame", () => {
	const grepText = "# project/\n## calc.ts#31B3\n 2:  before\n*3:  return a + b;\n## greet.py#5EB7\n*4:    return msg";
	const grepDetails = {
		files: ["project/calc.ts", "project/greet.py"],
		fileMatches: [
			{ path: "project/calc.ts", count: 1 },
			{ path: "project/greet.py", count: 1 },
		],
	};

	async function grepUnion(frame: ExecMessage, output: string, details: object, key: string) {
		const run = await dispatch(frame, { execHandlers: { grep: async () => toolResult(output, { details }) } });
		return { union: pick(answer(run.frames, "grepResult").result, "success").workspaceResults[key]?.result, run };
	}

	it("echoes the frame's offset as offsetApplied and carries the executed page into the call", async () => {
		const paged = await grepUnion(
			execFrame.grep({ pattern: "needle", path: "src", toolCallId: "c1", offset: 20 }),
			"*1:needle",
			{ files: ["a.ts"] },
			"src",
		);
		expect(pick(paged.union, "content").offsetApplied).toBe(20);
		// A reloaded transcript replays the block; an unskipped search misdescribes what was searched.
		expect(toolBlocks(paged.run.output)).toMatchObject([{ arguments: { pattern: "needle", path: "src", skip: 20 } }]);

		const first = await grepUnion(
			execFrame.grep({ pattern: "needle", path: "src", toolCallId: "c2" }),
			"*1:needle",
			{ files: ["a.ts"] },
			"src",
		);
		// Absent, not 0: no offset was requested, so none was applied.
		expect(pick(first.union, "content").offsetApplied).toBeUndefined();
	});

	it("returns match lines and context under their grouped file paths", async () => {
		const { union } = await grepUnion(
			execFrame.grep({ pattern: "return", path: "project", toolCallId: "g" }),
			grepText,
			grepDetails,
			"project",
		);
		const content = pick(union, "content");
		expect(content.totalMatchedLines).toBe(2);
		expect(
			content.matches.map(m => [m.file, m.matches.map(line => [line.lineNumber, line.isContextLine, line.content])]),
		).toEqual([
			[
				"project/calc.ts",
				[
					[2, true, "  before"],
					[3, false, "  return a + b;"],
				],
			],
			["project/greet.py", [[4, false, "    return msg"]]],
		]);
	});

	it("locates single-file matches beneath a hashline header", async () => {
		const { union } = await grepUnion(
			execFrame.grep({ pattern: "return", path: "src/calc.ts", toolCallId: "g" }),
			"[src/calc.ts#31B3]\n*42:  return a + b;",
			{ files: ["src/calc.ts"], fileMatches: [{ path: "src/calc.ts", count: 1 }] },
			"src/calc.ts",
		);
		expect(pick(union, "content").matches.map(({ file, matches }) => [file, matches[0]?.lineNumber])).toEqual([
			["src/calc.ts", 42],
		]);
	});

	it("reports only files and counts recorded by the local grep result", async () => {
		const grep = (outputMode: string) =>
			grepUnion(
				execFrame.grep({ pattern: "return", path: "project", toolCallId: "g", outputMode }),
				grepText,
				grepDetails,
				"project",
			);
		const counts = pick((await grep("count")).union, "count").counts;
		expect(counts.map(({ file, count }) => [file, count])).toEqual([
			["project/calc.ts", 1],
			["project/greet.py", 1],
		]);
		expect(pick((await grep("files_with_matches")).union, "files").files).toEqual(grepDetails.files);
	});
});

describe("Cursor native exec results from local tools", () => {
	it("preserves the bash exit code and deleted file size on the wire", async () => {
		const shell = await dispatch(
			{
				case: "shellArgs",
				value: create(ShellArgsSchema, { command: "exit 3", workingDirectory: "/repo", toolCallId: "shell-3" }),
			},
			{ execHandlers: { shell: async () => toolResult("exit 3", { isError: true, details: { exitCode: 3 } }) } },
		);
		expect(pick(answer(shell.frames, "shellResult").result, "failure").exitCode).toBe(3);

		const deleted = await dispatch(
			{ case: "deleteArgs", value: create(DeleteArgsSchema, { path: "/repo/calc.ts", toolCallId: "delete-file" }) },
			{ execHandlers: { delete: async () => toolResult("Deleted calc.ts", { details: { fileSize: 123 } }) } },
		);
		expect(pick(answer(deleted.frames, "deleteResult").result, "success").fileSize).toBe(123n);
	});
});

describe("Cursor MCP frame: approval-only probes", () => {
	// The probe resolves a permission decision BEFORE the real call: running the tool fires a side
	// effect the user was not asked about. A missing preflight or a pending prompt (false) must not
	// approve on the user's behalf; a definite allow must, or a permitted call loses the fast path.
	it.each([
		["no preflight handler", undefined, "rejected"],
		["a preflight that allows", true, "approved"],
		["a preflight that declines", false, "rejected"],
	] as const)("answers a probe with %s without running the tool", async (_label, verdict, resultCase) => {
		let invocations = 0;
		const execHandlers: CursorExecHandlers = {
			async mcp() {
				invocations += 1;
				return toolResult("ran");
			},
		};
		if (verdict !== undefined) execHandlers.mcpApprovalPreflight = async () => verdict;
		const { frames, output, results } = await dispatch(
			execFrame.mcp({ name: "deploy", toolCallId: "c1", providerIdentifier: "ops", smartModeApprovalOnly: true }),
			{ execHandlers },
		);
		expect(invocations).toBe(0);
		expect(answer(frames, "mcpResult").result.case).toBe(resultCase);
		expect(toolBlocks(output)).toHaveLength(0);
		expect(results).toHaveLength(0);
	});

	it("still runs an ordinary MCP frame", async () => {
		let invocations = 0;
		const { frames } = await dispatch(
			execFrame.mcp({ name: "deploy", toolCallId: "c2", providerIdentifier: "ops" }),
			{
				execHandlers: {
					async mcp() {
						invocations += 1;
						return toolResult("ran");
					},
				},
			},
		);
		expect(invocations).toBe(1);
		expect(answer(frames, "mcpResult").result.case).toBe("success");
	});
});

describe("Cursor MCP frame: external executor handoff", () => {
	const handoff = { name: "send_message", toolCallId: "call-external-1", providerIdentifier: "external-client" };

	it("acknowledges a client-owned tool without claiming it is missing", async () => {
		const { frames, results } = await dispatch(execFrame.mcp(handoff), { externalToolExecutor: true });
		const content = pick(pick(answer(frames, "mcpResult").result, "success").content[0]?.content, "text");
		expect(content.text).toContain("handed off to the external client");
		expect(content.text).toContain("Do not retry");
		expect(results).toEqual([]);
	});

	it("emits one client-owned tool call across the streamed handoff sequence", async () => {
		const run = interaction();
		const toolCall = wireCall({
			case: "mcpToolCall",
			value: { args: create(McpArgsSchema, { toolName: handoff.name, ...handoff }) },
		});
		run.send("toolCallStarted", { callId: "handoff-envelope", toolCall });
		const { frames } = await dispatch(execFrame.mcp(handoff), {
			externalToolExecutor: true,
			output: run.output,
			stream: run.stream,
			state: run.state,
		});
		run.send("toolCallCompleted", { callId: "handoff-envelope", toolCall });

		expect(toolBlocks(run.output)).toHaveLength(1);
		expect(run.stream.queue.map(event => event.type)).toEqual(["toolcall_start", "toolcall_end"]);
		expect(answer(frames, "mcpResult").result.case).toBe("success");
	});

	it("answers toolNotFound with no handler, or with a handler that returns no result", async () => {
		// The no-handler path stays available to the outer agent loop.
		const local = await dispatch(execFrame.mcp(handoff));
		expect(answer(local.frames, "mcpResult").result.case).toBe("toolNotFound");

		const execHandlers: CursorExecHandlers = {};
		Reflect.set(execHandlers, "mcp", async () => undefined);
		const empty = await dispatch(execFrame.mcp(handoff), { execHandlers, externalToolExecutor: true });
		expect(answer(empty.frames, "mcpResult").result.case).toBe("toolNotFound");
	});
});
