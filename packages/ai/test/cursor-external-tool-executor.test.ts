import { describe, expect, it, vi } from "bun:test";
import * as http2 from "node:http2";
import { AuthGatewaySessionStateStore } from "@oh-my-pi/pi-ai/auth-gateway";
import {
	buildCursorAllowedToolsHeader,
	buildGrpcRequest,
	type CursorOptions,
	streamCursor,
} from "@oh-my-pi/pi-ai/providers/cursor";
import type {
	AssistantMessage,
	Message,
	ProviderSessionState,
	Tool,
	ToolCall,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as proto from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, encodeJsonValue, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

// An auth-gateway runs Cursor for a client that owns every tool and is reached
// only through the pi-native wire, which carries no `kCursorExecResolved`
// marker. These drive the real Run transport against a local HTTP/2 Cursor.

function frame(message: proto.AgentServerMessage["message"]): Buffer {
	const data = toBinary(proto.AgentServerMessageSchema, create(proto.AgentServerMessageSchema, { message }));
	const framed = Buffer.alloc(5 + data.length);
	framed.writeUInt32BE(data.length, 1);
	framed.set(data, 5);
	return framed;
}

function execFrame(id: number, message: proto.ExecServerMessage["message"]): Buffer {
	const value = create(proto.ExecServerMessageSchema, { id, execId: `exec-${id}`, message });
	return frame({ case: "execServerMessage", value });
}

function interactionFrame(message: proto.InteractionUpdate["message"]): Buffer {
	return frame({ case: "interactionUpdate", value: create(proto.InteractionUpdateSchema, { message }) });
}

const blobId = (record: string) => Buffer.from(new Bun.CryptoHasher("sha256").update(record).digest());

function setBlobFrame(id: number, record: string): Buffer {
	const value = create(proto.SetBlobArgsSchema, { blobId: blobId(record), blobData: Buffer.from(record) });
	const message = create(proto.KvServerMessageSchema, { id, message: { case: "setBlobArgs", value } });
	return frame({ case: "kvServerMessage", value: message });
}

function checkpointFrame(records: string[]): Buffer {
	const value = create(proto.ConversationStateStructureSchema, { rootPromptMessagesJson: records.map(blobId) });
	return frame({ case: "conversationCheckpointUpdate", value });
}

const textDelta = (text: string) =>
	interactionFrame({ case: "textDelta", value: create(proto.TextDeltaUpdateSchema, { text }) });

/** The model's closing text and the turn's end, whose output count covers the whole turn. */
function finished(text: string): Buffer {
	const turnEnded = create(proto.TurnEndedUpdateSchema, { outputTokens: 12n });
	return Buffer.concat([textDelta(text), interactionFrame({ case: "turnEnded", value: turnEnded })]);
}

function listed(callCount: number): Buffer {
	const value = create(proto.ToolRequestsListedUpdateSchema, { callCount });
	return interactionFrame({ case: "toolRequestsListed", value });
}

/** `call-read-n`'s MCP arguments; `args` replaces the `{ path }` its exec frame carries. */
function readArgs(n: number, args: proto.McpArgs["args"] = { path: encodeJsonValue(`file${n}.py`) }): proto.McpArgs {
	return create(proto.McpArgsSchema, {
		toolName: "read",
		toolCallId: `call-read-${n}`,
		providerIdentifier: "pi-agent",
		args,
	});
}

const mcpToolCall = (args: proto.McpArgs) =>
	create(proto.ToolCallSchema, { tool: { case: "mcpToolCall", value: create(proto.McpToolCallSchema, { args }) } });

/** Cursor announcing `call-read-n` as the model streams it. */
function readStarted(n: number, args = readArgs(n)): Buffer {
	const value = create(proto.ToolCallStartedUpdateSchema, { callId: `call-read-${n}`, toolCall: mcpToolCall(args) });
	return interactionFrame({ case: "toolCallStarted", value });
}

/** `call-read-n`'s MCP exec frame: Cursor waits on its answer. */
const readExec = (n: number) => execFrame(n + 1, { case: "mcpArgs", value: readArgs(n) });
const readCall = (n: number) => Buffer.concat([readStarted(n), readExec(n)]);

/** `call-read-n` as the client receives it, arguments complete. */
const readToolCall = (n: number): ToolCall => ({
	type: "toolCall",
	id: `call-read-${n}`,
	name: "read",
	arguments: { path: `file${n}.py` },
});

const fileResult = (n: number): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: `call-read-${n}`,
	toolName: "read",
	content: [{ type: "text", text: `file ${n}` }],
	isError: false,
	timestamp: 3 + n,
});

function mcpText({ result }: proto.McpResult): string {
	if (result.case !== "success") return `<${result.case}>`;
	return result.value.content.map(item => (item.content.case === "text" ? item.content.value.text : "")).join("");
}

function decodeClientMessages(buffer: Buffer): proto.AgentClientMessage[] {
	const messages: proto.AgentClientMessage[] = [];
	let offset = 0;
	while (buffer.length - offset >= 5) {
		const length = buffer.readUInt32BE(offset + 1);
		if (buffer.length - offset < 5 + length) break;
		messages.push(fromBinary(proto.AgentClientMessageSchema, buffer.subarray(offset + 5, offset + 5 + length)));
		offset += 5 + length;
	}
	return messages;
}

/** A Run stream whose Cursor side the test writes. */
interface Run {
	headers: http2.IncomingHttpHeaders;
	/** The run request's action: a turn opens on `userMessageAction`, a rebuilt one resumes. */
	action: string | undefined;
	/** Tool names the client's request context offered Cursor; set once the client answered. */
	advertised?: string[];
	/** MCP answers the client wrote on the stream. */
	answers: proto.McpResult[];
	/** The client closed the stream before Cursor ended it. */
	cancelled: boolean;
	closed: Promise<void>;
	/** Writes `frames`, resolving once the client has read them. */
	send(frames: Buffer): Promise<void>;
	/** Resolves once the client has answered `n` MCP calls on the stream. */
	answered(n: number): Promise<void>;
	/** Writes `frames` and ends the stream. */
	end(frames: Buffer): void;
}

interface Cursor {
	baseUrl: string;
	runs: Run[];
	/** The `index`th Run stream, once the client has answered its request-context ask. */
	run(index: number): Promise<Run>;
}

/**
 * Serves a local Cursor whose side of each Run stream the test writes. It opens
 * a stream by asking for the request context. `send` trails its frames with a
 * blob write, which the client acknowledges on the spot, parked or not, after
 * reading them.
 */
async function withCursor<T>(test: (cursor: Cursor) => Promise<T>): Promise<T> {
	const runs: Run[] = [];
	let changed = Promise.withResolvers<void>();
	const until = async (ready: () => boolean) => {
		while (!ready()) await changed.promise;
	};
	const sessions = new Set<http2.Http2Session>();
	const server = http2.createServer();
	server.on("session", session => sessions.add(session));
	server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
		let buffered = Buffer.alloc(0);
		let run: Run | undefined;
		let acknowledged = new Set<number>();
		let writes = 0;
		let ended = false;
		const closed = Promise.withResolvers<void>();
		stream.on("close", () => {
			if (run) run.cancelled = !ended;
			closed.resolve();
		});
		stream.on("data", (chunk: Buffer) => {
			buffered = Buffer.concat([buffered, chunk]);
			const received = decodeClientMessages(buffered);
			if (!run) {
				const request = received.find(message => message.message.case === "runRequest");
				if (request?.message.case !== "runRequest") return;
				const opened: Run = {
					headers,
					action: request.message.value.action?.action.case,
					answers: [],
					cancelled: false,
					closed: closed.promise,
					send: frames => {
						const id = ++writes;
						stream.write(Buffer.concat([frames, setBlobFrame(id, `write ${id}`)]));
						return until(() => acknowledged.has(id));
					},
					answered: n => until(() => opened.answers.length >= n),
					end: frames => {
						ended = true;
						stream.end(frames);
					},
				};
				run = opened;
				runs.push(run);
				stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
				const context = create(proto.RequestContextArgsSchema, {});
				stream.write(execFrame(1, { case: "requestContextArgs", value: context }));
				return;
			}
			const replies = received.flatMap(message =>
				message.message.case === "execClientMessage" ? [message.message.value.message] : [],
			);
			run.answers = replies.flatMap(reply => (reply.case === "mcpResult" ? [reply.value] : []));
			acknowledged = new Set(
				received.flatMap(message => (message.message.case === "kvClientMessage" ? [message.message.value.id] : [])),
			);
			const context = replies.find(reply => reply.case === "requestContextResult");
			if (context?.case === "requestContextResult") {
				const result = context.value.result;
				const tools = result.case === "success" ? (result.value.requestContext?.tools ?? []) : [];
				run.advertised = tools.map(def => def.name);
			}
			changed.resolve();
			changed = Promise.withResolvers();
		});
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("expected HTTP/2 fixture server address");
	const run = async (index: number) => {
		await until(() => runs[index]?.advertised !== undefined);
		return runs[index];
	};
	try {
		return await test({ baseUrl: `http://127.0.0.1:${address.port}`, runs, run });
	} finally {
		for (const session of sessions) session.destroy();
		server.close();
	}
}

const model = (baseUrl = "") =>
	buildModel({
		id: "composer-2.5",
		name: "composer-2.5",
		api: "cursor-agent",
		provider: "cursor",
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1,
		maxTokens: 1,
	});

const tool = (name: string): Tool => ({
	name,
	description: `${name} tool`,
	parameters: { type: "object", properties: { path: { type: "string" } } },
});

const tools = [tool("read"), tool("bash"), tool("edit"), tool("write")];
const user: Message = { role: "user", content: "Fix the bug in calc.py.", timestamp: 1 };

const text = (message: AssistantMessage) =>
	message.content.map(block => (block.type === "text" ? block.text : "")).join("");

const toolCalls = (message: AssistantMessage) =>
	message.content.filter((block): block is ToolCall => block.type === "toolCall");

/**
 * One gateway request, as its client receives the reply over pi-native: plain
 * JSON. A streaming client must see only calls the reply holds, and any
 * argument deltas of a call must add up to its arguments.
 */
async function respond(baseUrl: string, messages: Message[], options: CursorOptions): Promise<AssistantMessage> {
	const response = streamCursor(model(baseUrl), { messages, tools }, options);
	const streamed = new Map<number, string>();
	for await (const event of response) {
		if (event.type === "toolcall_start") streamed.set(event.contentIndex, "");
		if (event.type === "toolcall_delta")
			streamed.set(event.contentIndex, streamed.get(event.contentIndex) + event.delta);
	}
	const message = JSON.parse(JSON.stringify(await response.result())) as AssistantMessage;
	const held = new Map(message.content.flatMap((block, index) => (block.type === "toolCall" ? [[index, block]] : [])));
	for (const [index, json] of streamed) {
		expect(held.has(index)).toBe(true);
		if (json) expect(JSON.parse(json)).toEqual(held.get(index)?.arguments);
	}
	return message;
}

/** One Cursor turn with no session to park in: Cursor calls the client's `read` over MCP and ends once answered. */
function runReadTurn(options: CursorOptions): Promise<{ assistant: AssistantMessage; run: Run }> {
	return withCursor(async cursor => {
		const sessionId = `external-${crypto.randomUUID()}`;
		const reply = respond(cursor.baseUrl, [user], { sessionId, ...options, apiKey: "test-token" });
		const run = await cursor.run(0);
		await run.send(readExec(1));
		await run.answered(1);
		// Cursor's record of the call holds the answer it got.
		const record = JSON.stringify({
			role: "tool",
			content: [
				{ type: "tool-result", toolCallId: "call-read-1", toolName: "read", result: mcpText(run.answers[0]) },
			],
		});
		run.end(Buffer.concat([setBlobFrame(10, record), checkpointFrame([record]), finished("Waiting for the file.")]));
		return { assistant: await reply, run };
	});
}

describe("Cursor runs whose tools an external executor owns", () => {
	it.each<{ mode: string; options: CursorOptions; allowedTools: string | undefined; advertised: string[] }>([
		{
			// The gateway can answer no native exec frame: Cursor's own Shell/Read/
			// StrReplace were told "Tool not available" while the client ran the
			// call anyway, in Cursor's argument shape. Every client tool is an MCP
			// tool instead, under its own name and schema.
			mode: "an external executor",
			options: { externalToolExecutor: true },
			allowedTools: "mcp_tool_call,get_mcp_tools_tool_call",
			advertised: ["read", "bash", "edit", "write"],
		},
		{
			// A local bridge answers native frames, so Cursor keeps only the native
			// tools OMP granted and bridges (plus MCP for the remaining tools), and
			// the bridged ones are not offered twice. Only `bash` is re-included:
			// `resolve`/`reject` run as its commands, so a staged preview can
			// otherwise never be finalized.
			mode: "a local bridge",
			options: {},
			allowedTools:
				"read_tool_call,ls_tool_call,pi_read_tool_call,pi_ls_tool_call,fetch_tool_call,web_fetch_tool_call,shell_tool_call,pi_bash_tool_call,edit_tool_call,delete_tool_call,pi_edit_tool_call,pi_write_tool_call,mcp_tool_call,get_mcp_tools_tool_call",
			advertised: ["edit", "bash"],
		},
	])("limits Cursor's toolset and MCP catalog for a run with $mode", async ({ options, allowedTools, advertised }) => {
		const { run } = await runReadTurn(options);

		expect(run.headers["x-cursor-agent-allowed-tools"]).toBe(allowedTools);
		expect(run.advertised).toEqual(advertised);
	});

	it("scopes direct-mode x-cursor-agent-allowed-tools to granted bridged tools including Pi family, diagnostics, and WebFetch", () => {
		const readOnly = [tool("read"), tool("grep")];
		expect(buildCursorAllowedToolsHeader(readOnly, [], false)).toBe(
			"read_tool_call,ls_tool_call,pi_read_tool_call,pi_ls_tool_call,fetch_tool_call,web_fetch_tool_call,grep_tool_call,pi_grep_tool_call",
		);
		expect(buildCursorAllowedToolsHeader([], [], false)).toBe("");
		expect(buildCursorAllowedToolsHeader(undefined, [], false)).toBeUndefined();
		// Bridged Pi-family `glob` (`pi_find_tool_call`) and `lsp` (`read_lints_tool_call`) stay enabled while
		// unhandled Cursor IDE tools (`glob_tool_call`, `ask_question_tool_call`) stay excluded.
		expect(
			buildCursorAllowedToolsHeader(
				[tool("read"), tool("glob"), tool("lsp"), tool("ask")],
				[create(proto.McpToolDefinitionSchema, { name: "glob", providerIdentifier: "pi-agent", toolName: "glob" })],
				false,
				{ listMcpResources: async () => [] },
			),
		).toBe(
			"read_tool_call,ls_tool_call,pi_read_tool_call,pi_ls_tool_call,fetch_tool_call,web_fetch_tool_call,pi_find_tool_call,read_lints_tool_call,mcp_tool_call,get_mcp_tools_tool_call,list_mcp_resources_tool_call",
		);
	});

	it("hands an MCP call to the client, stops the turn for it, and sends its result on the next request", async () => {
		const { assistant, run } = await runReadTurn({ externalToolExecutor: true });

		// Cursor is told the call was handed off, not that the tool is missing.
		expect(run.answers[0].result.case).toBe("success");
		expect(toolCalls(assistant)).toEqual([readToolCall(1)]);
		// The model wound up after the handoff, but the client still owes the result.
		expect(assistant.stopReason).toBe("toolUse");

		const blobStore = new Map<string, Uint8Array>();
		const { conversationState } = await buildGrpcRequest(
			model(),
			{ messages: [user, assistant, fileResult(1)], tools },
			{ externalToolExecutor: true },
			{ conversationId: `external-${crypto.randomUUID()}`, blobStore },
		);
		const decodedRoot = conversationState.rootPromptMessagesJson.map(id =>
			JSON.parse(new TextDecoder().decode(blobStore.get(Buffer.from(id).toString("hex")))),
		);
		const assistantCallRecord = decodedRoot.find(
			record => record.role === "assistant" && Array.isArray(record.content),
		);
		const toolRecords = decodedRoot.filter(record => record.role === "tool" && Array.isArray(record.content));
		// Rebuilt external-executor history uses CallDynamicTool so the model never
		// sees bare tool names that Cursor hides behind the dynamic namespace.
		expect(assistantCallRecord).toMatchObject({
			role: "assistant",
			content: [
				{
					type: "tool-call",
					toolCallId: "call-read-1",
					toolName: "CallDynamicTool",
					args: { namespace: "pi-agent", toolName: "read", arguments: { path: "file1.py" } },
				},
			],
		});
		// The server's own records answer the call with the handoff text; the
		// model must see what the client's tool returned instead.
		expect(toolRecords).toMatchObject([
			{
				role: "tool",
				content: [
					{ type: "tool-result", toolName: "CallDynamicTool", toolCallId: "call-read-1", result: "file 1" },
				],
			},
		]);
		// History-bearing roots carry compact parameter signatures without duplicating prose descriptions.
		const rulesEntry = decodedRoot.find(
			record => record.role === "user" && typeof record.content === "string" && record.content.startsWith("<rules>"),
		);
		expect(rulesEntry?.content).toContain("CallDynamicTool");
		expect(rulesEntry?.content).toContain("- `read`: `{ path?: string, }`");
		expect(rulesEntry?.content).not.toContain("read tool");
	});

	it("replays non-native pi-agent calls as CallDynamicTool in direct-mode rebuilt history while keeping native tools bare", async () => {
		const directTools: Tool[] = [
			tool("read"),
			{
				name: "glob",
				description: "PROSE_DESCRIPTION_MUST_NOT_BE_INLINED",
				parameters: {
					type: "object",
					properties: { pattern: { type: "string" } },
					required: ["pattern"],
				} as Tool["parameters"],
			},
		];
		const assistantMsg: AssistantMessage = {
			role: "assistant",
			api: "cursor-agent",
			provider: "cursor",
			model: "claude-4.5-sonnet",
			content: [
				{ type: "toolCall", id: "call-native-read", name: "read", arguments: { path: "a.ts" } },
				{ type: "toolCall", id: "call-dynamic-glob", name: "glob", arguments: { pattern: "*.ts" } },
			],
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2,
		};
		const readRes: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-native-read",
			toolName: "read",
			content: [{ type: "text", text: "contents" }],
			isError: false,
			timestamp: 3,
		};
		const globRes: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-dynamic-glob",
			toolName: "glob",
			content: [{ type: "text", text: "a.ts" }],
			isError: false,
			timestamp: 4,
		};
		const blobStore = new Map<string, Uint8Array>();
		const { conversationState } = await buildGrpcRequest(
			model(),
			{
				systemPrompt: ["Direct prompt"],
				messages: [user, assistantMsg, readRes, globRes, { role: "user", content: "next", timestamp: 5 }],
				tools: directTools,
			},
			undefined,
			{ conversationId: `direct-dynamic-${crypto.randomUUID()}`, blobStore },
		);
		const decodedRoot = conversationState.rootPromptMessagesJson.map(id =>
			JSON.parse(new TextDecoder().decode(blobStore.get(Buffer.from(id).toString("hex")))),
		);
		const assistantCallRecord = decodedRoot.find(
			record => record.role === "assistant" && Array.isArray(record.content),
		);
		expect(assistantCallRecord).toMatchObject({
			role: "assistant",
			content: [
				{ type: "tool-call", toolCallId: "call-native-read", toolName: "read", args: { path: "a.ts" } },
				{
					type: "tool-call",
					toolCallId: "call-dynamic-glob",
					toolName: "CallDynamicTool",
					args: { namespace: "pi-agent", toolName: "glob", arguments: { pattern: "*.ts" } },
				},
			],
		});
		const toolRecords = decodedRoot.filter(record => record.role === "tool" && Array.isArray(record.content));
		expect(toolRecords).toMatchObject([
			{
				role: "tool",
				content: [{ type: "tool-result", toolName: "read", toolCallId: "call-native-read", result: "contents" }],
			},
			{
				role: "tool",
				content: [
					{ type: "tool-result", toolName: "CallDynamicTool", toolCallId: "call-dynamic-glob", result: "a.ts" },
				],
			},
		]);
		const rulesEntry = decodedRoot.find(
			record => record.role === "user" && typeof record.content === "string" && record.content.startsWith("<rules>"),
		);
		expect(rulesEntry?.content).toContain("- `glob`: `{ pattern: string, }`");
		expect(rulesEntry?.content).not.toContain("PROSE_DESCRIPTION_MUST_NOT_BE_INLINED");
	});
});

// With a session to park in (the gateway's `providerSessionState`), a run keeps
// the client's calls open across its requests instead of handing them off.

function relayOptions(states: Map<string, ProviderSessionState>, signal?: AbortSignal): CursorOptions {
	return {
		externalToolExecutor: true,
		sessionId: "relay-session",
		providerSessionState: states,
		apiKey: "test-token",
		providerRetryWait: async () => {},
		signal,
	};
}

/** Cursor streaming 5 tokens and one listed `read` call. */
const handOffFrames = [
	interactionFrame({ case: "tokenDelta", value: create(proto.TokenDeltaUpdateSchema, { tokens: 5 }) }),
	readCall(1),
	listed(1),
];

/** One gateway session against a local Cursor; `handOff` is the turn's first request, Cursor writing `handOffFrames`. */
function relay(
	test: (relay: {
		cursor: Cursor;
		request(messages: Message[]): Promise<AssistantMessage>;
		handOff(): Promise<{ first: AssistantMessage; run: Run }>;
	}) => Promise<void>,
	states: Map<string, ProviderSessionState>,
): Promise<void> {
	return withCursor(cursor => {
		const request = (messages: Message[]) => respond(cursor.baseUrl, messages, relayOptions(states));
		const handOff = async () => {
			const reply = request([user]);
			const run = await cursor.run(0);
			await run.send(Buffer.concat(handOffFrames));
			return { first: await reply, run };
		};
		return test({ cursor, request, handOff });
	});
}

/**
 * One request of a relayed turn: once the earlier steps' calls are answered,
 * Cursor writes `send`, then `more` once the client read it. The reply hands
 * off `calls`; Cursor writes `parked` once the run has parked on it.
 */
interface RelayStep {
	send: Buffer[];
	more?: Buffer;
	calls: number[];
	parked?: Buffer;
}

const serverCallStarted = interactionFrame({
	case: "toolCallStarted",
	value: create(proto.ToolCallStartedUpdateSchema, {
		callId: "server-call",
		toolCall: create(proto.ToolCallSchema, {}),
	}),
});

const read2ArgsText = interactionFrame({
	case: "partialToolCall",
	value: create(proto.PartialToolCallUpdateSchema, { callId: "call-read-2", argsTextDelta: '{"path":"fi' }),
});

const read1Completed = interactionFrame({
	case: "toolCallCompleted",
	value: create(proto.ToolCallCompletedUpdateSchema, { callId: "call-read-1", toolCall: mcpToolCall(readArgs(1)) }),
});

describe("Cursor runs relayed across an external executor's requests", () => {
	it.each<{
		behavior: string;
		steps: RelayStep[];
		/** How Cursor finishes once the last calls are answered. */
		end?(run: Run, cursor: Cursor): unknown;
		/** The actions of the Run streams the turn took. */
		actions?: string[];
	}>([
		{
			behavior: "answers the parked call in-band with the next request's result and streams on in the same run",
			steps: [{ send: handOffFrames, calls: [1] }],
		},
		{
			// Cursor running a step's calls one at a time, as it does for Grok: a
			// call it serves itself (listed on its own) comes first, then
			// `call-read-1` with no listing; only once that is answered does it
			// stream `call-read-2` and list the step's two calls.
			behavior: "hands off a call Cursor waits on before listing its step, and counts it toward the listing",
			steps: [
				{ send: [serverCallStarted, listed(1), readCall(1)], calls: [1] },
				{ send: [readCall(2), listed(2)], calls: [2] },
			],
		},
		{
			// Cursor announces the second call and starts on its arguments, then
			// waits on the first before sending the second's exec frame.
			behavior:
				"hands off only the calls whose exec frames it holds when Cursor goes quiet, and keeps the others open",
			steps: [
				{ send: [readCall(1), readStarted(2, readArgs(2, {})), read2ArgsText], calls: [1] },
				{ send: [readExec(2), listed(2)], calls: [2] },
			],
		},
		{
			// The exec frame can come before the call's announcement.
			behavior: "does not hand a call off again when Cursor announces it after the handoff",
			steps: [{ send: [readExec(1), listed(1)], calls: [1] }],
			end: run => run.end(Buffer.concat([readStarted(1), read1Completed, finished("Fixed.")])),
		},
		{
			// Cursor lists the first step only once the run has parked on it; the
			// next lists its two calls before the second one's exec frame.
			behavior: "counts a listing that arrives while the run is parked toward the step it lists",
			steps: [
				{ send: [readCall(1)], calls: [1], parked: listed(1) },
				{
					send: [readStarted(2), readStarted(3, readArgs(3, {})), readExec(2), listed(2)],
					more: readExec(3),
					calls: [2, 3],
				},
			],
		},
		{
			// Cursor checkpoints the turn and the transport drops.
			behavior: "reports a relayed turn's output once across a checkpoint retry",
			steps: [{ send: handOffFrames, calls: [1] }],
			end: async (run, cursor) => {
				run.end(checkpointFrame([]));
				(await cursor.run(1)).end(finished("Fixed."));
			},
			actions: ["userMessageAction", "resumeAction"],
		},
	])("$behavior", async ({ steps, end = run => run.end(finished("Fixed.")), actions = ["userMessageAction"] }) => {
		const states = new Map<string, ProviderSessionState>();
		await relay(async ({ cursor, request }) => {
			const history: Message[] = [user];
			const answered = () => history.filter(message => message.role === "toolResult").length;
			let output = 0;
			const turn = async (act: (run: Run) => unknown) => {
				const reply = request([...history]);
				const run = await cursor.run(0);
				await run.answered(answered());
				await act(run);
				const message = await reply;
				history.push(message);
				output += message.usage.output;
				return { message, run };
			};
			for (const { send, more, calls, parked } of steps) {
				const { message, run } = await turn(async run => {
					await run.send(Buffer.concat(send));
					if (more) await run.send(more);
				});
				expect(message.stopReason).toBe("toolUse");
				expect(toolCalls(message)).toEqual(calls.map(readToolCall));
				// Cursor still waits on the calls: nothing, no handoff text, answered them.
				expect(run.answers).toHaveLength(answered());
				if (parked) await run.send(parked);
				history.push(...calls.map(fileResult));
			}
			const { message: last, run } = await turn(run => end(run, cursor));

			expect(last.stopReason).toBe("stop");
			expect(toolCalls(last)).toEqual([]);
			expect(text(last)).toBe("Fixed.");
			expect(cursor.runs.map(served => served.action)).toEqual(actions);
			expect(run.answers.map(mcpText)).toEqual(steps.flatMap(step => step.calls.map(n => `file ${n}`)));
			// The turn-end count spans the responses; each reports only its share.
			expect(output).toBe(12);
			expect(states.size).toBe(0);
		}, states);
	});

	it("refuses tool-call markup in a step that hands off a call, and does not carry it past the park (issue 8495)", async () => {
		const states = new Map<string, ProviderSessionState>();
		await relay(async ({ cursor, request }) => {
			const handedOff = request([user]);
			const run = await cursor.run(0);
			// The markup leads the step that hands off `call-read-1`.
			run.end(Buffer.concat([textDelta('<|open|>toolscall tool="Shell" index="1"<|sep|>'), ...handOffFrames]));

			const reply = await handedOff;
			expect(reply.stopReason).toBe("error");
			expect(reply.errorMessage).toContain("tool-call markup");
			expect(states.size).toBe(0);
		}, states);
	});

	it.each<{
		cause: string;
		setup(): { states?: Map<string, ProviderSessionState>; giveUp?(): void };
		late?: ToolResultMessage;
	}>([
		{
			cause: "the next request not continuing it",
			setup: () => ({}),
			late: { ...fileResult(1), toolCallId: "call-read-2" },
		},
		{
			cause: "its idle timeout",
			setup: () => {
				vi.useFakeTimers();
				const states = new Map<string, ProviderSessionState>();
				const giveUp = () => {
					vi.advanceTimersByTime(30 * 60_000 - 1);
					expect(states.size).toBe(1);
					vi.advanceTimersByTime(1);
				};
				return { states, giveUp };
			},
		},
		{
			cause: "the gateway evicting its session",
			setup: () => {
				const store = new AuthGatewaySessionStateStore(1);
				const session = (clientKey: string) =>
					store.acquire({ clientKey, model: model(), context: { messages: [user], tools }, account: "key:test" });
				const lease = session("relay-a");
				const giveUp = () => {
					lease.release();
					session("relay-b").release();
				};
				return { states: lease.states, giveUp };
			},
		},
	])(
		"cancels a parked run on $cause, and the late request rebuilds the turn",
		async ({ setup, late = fileResult(1) }) => {
			try {
				const { states = new Map(), giveUp } = setup();
				await relay(async ({ cursor, request, handOff }) => {
					const { first, run } = await handOff();
					expect(run.cancelled).toBe(false);
					if (giveUp) {
						giveUp();
						await run.closed;
					}

					vi.useRealTimers();
					const rebuilt = request([user, first, late]);
					(await cursor.run(1)).end(finished("Rebuilt."));
					expect(text(await rebuilt)).toBe("Rebuilt.");
					await run.closed;
					expect(cursor.runs.map(served => [served.action, served.answers.length, served.cancelled])).toEqual([
						["userMessageAction", 0, true],
						["resumeAction", 0, false],
					]);
					expect(states.size).toBe(0);
				}, states);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("cancels the run when the request it was resumed into is aborted", async () => {
		const states = new Map<string, ProviderSessionState>();
		await relay(async ({ cursor, handOff }) => {
			const { first, run } = await handOff();
			const controller = new AbortController();
			const context = { messages: [user, first, fileResult(1)], tools };
			const response = streamCursor(model(cursor.baseUrl), context, relayOptions(states, controller.signal));
			// Once answered, the model keeps talking.
			void run.answered(1).then(() => run.send(textDelta("Fix")));
			for await (const event of response) {
				if (event.type === "text_delta") controller.abort();
			}
			expect((await response.result()).stopReason).toBe("aborted");
			await run.closed;
			expect(cursor.runs.map(served => [served.answers.length, served.cancelled])).toEqual([[1, true]]);
			expect(states.size).toBe(0);
		}, states);
	});

	it("cancels a parked run and rebuilds when the history prefix or system prompt changes before resume", async () => {
		const states = new Map<string, ProviderSessionState>();
		await relay(async ({ cursor, request, handOff }) => {
			const { first, run } = await handOff();
			expect(run.cancelled).toBe(false);

			// Simulate compaction rewriting the user message before the parked assistant turn
			// while leaving the assistant call and its tool result at the tail.
			const compactedUser: Message = { role: "user", content: "Compacted summary of earlier turns.", timestamp: 1 };
			const rebuilt = request([compactedUser, first, fileResult(1)]);
			(await cursor.run(1)).end(finished("Rebuilt after compaction."));
			expect(text(await rebuilt)).toBe("Rebuilt after compaction.");
			await run.closed;
			expect(cursor.runs.map(served => [served.action, served.answers.length, served.cancelled])).toEqual([
				["userMessageAction", 0, true],
				["resumeAction", 0, false],
			]);
			expect(states.size).toBe(0);
		}, states);
	});
});
