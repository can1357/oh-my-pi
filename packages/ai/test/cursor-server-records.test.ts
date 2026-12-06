import { describe, expect, it } from "bun:test";
import * as http2 from "node:http2";
import { type CursorOptions, buildGrpcRequest, streamCursor } from "@oh-my-pi/pi-ai/providers/cursor";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, Message, Model, SimpleStreamOptions, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	type AgentClientMessage,
	AgentClientMessageSchema,
	type AgentServerMessage,
	AgentServerMessageSchema,
	ConversationStateStructureSchema,
	ConversationStepSchema,
	ConversationTurnStructureSchema,
	ExecServerMessageSchema,
	GetBlobArgsSchema,
	type InteractionUpdate,
	InteractionUpdateSchema,
	KvServerMessageSchema,
	McpArgsSchema,
	McpToolCallSchema,
	ReadArgsSchema,
	ReadTodosArgsSchema,
	ReadTodosToolCallSchema,
	SetBlobArgsSchema,
	StepCompletedUpdateSchema,
	TextDeltaUpdateSchema,
	ThinkingDeltaUpdateSchema,
	ToolCallCompletedUpdateSchema,
	ToolCallSchema,
	ToolCallStartedUpdateSchema,
	TurnEndedUpdateSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

type RunRequest = Extract<AgentClientMessage["message"], { case: "runRequest" }>["value"];
type ConversationState = NonNullable<RunRequest["conversationState"]>;

// Records as Cursor's server writes them for one Kimi K3 turn that read a file:
// its reasoning names the server's own model, and the tool record is Cursor's.
const SERVER_MODEL = { cursor: { modelName: "accounts/fireworks/models/kimi-k3" } };
const SPAN = [
	JSON.stringify({
		role: "assistant",
		content: [
			{ type: "reasoning", text: "Read the file.", providerOptions: SERVER_MODEL },
			{ type: "tool-call", toolCallId: "call-read", toolName: "Read", args: { path: "/tmp/num.txt" } },
		],
		id: "1",
	}),
	JSON.stringify({
		role: "tool",
		content: [{ type: "tool-result", toolCallId: "call-read", toolName: "Read", result: "7919\n" }],
		id: "call-read",
	}),
	JSON.stringify({
		role: "assistant",
		content: [
			{ type: "reasoning", text: "7919 is the 1000th prime.", providerOptions: SERVER_MODEL },
			{ type: "text", text: "7919 is prime — the 1000th prime." },
		],
		id: "1",
	}),
];
const SPAN_IDS = SPAN.map(record => blobId(record));
const SERVER_SYSTEM_ID = Uint8Array.of(0xc0, 0xff, 0xee);
const CONNECT = { ":status": 200, "content-type": "application/connect+proto" };

function blobId(record: string): string {
	return new Bun.CryptoHasher("sha256").update(record).digest("hex");
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

function userRecord(requestId: string): string {
	return JSON.stringify({
		role: "user",
		content: [{ type: "text", text: "<user_query>\nIs the number in /tmp/num.txt prime?\n</user_query>" }],
		providerOptions: { cursor: { requestId } },
	});
}

/** A text-only assistant record, optionally preceded by reasoning. */
function assistantRecord(text: string, reasoning?: string): string {
	const content = [...(reasoning ? [{ type: "reasoning", text: reasoning }] : []), { type: "text", text }];
	return JSON.stringify({ role: "assistant", content });
}

function frame(message: AgentServerMessage["message"]): Buffer {
	const data = toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, { message }));
	const framed = Buffer.alloc(5 + data.length);
	framed.writeUInt32BE(data.length, 1);
	framed.set(data, 5);
	return framed;
}

function interaction(message: InteractionUpdate["message"]): Buffer {
	return frame({ case: "interactionUpdate", value: create(InteractionUpdateSchema, { message }) });
}

const thinkingFrame = (text: string) =>
	interaction({ case: "thinkingDelta", value: create(ThinkingDeltaUpdateSchema, { text }) });
const textFrame = (text: string) => interaction({ case: "textDelta", value: create(TextDeltaUpdateSchema, { text }) });
const turnEndedFrame = () => interaction({ case: "turnEnded", value: create(TurnEndedUpdateSchema, {}) });

function kvFrame(
	id: number,
	message: Extract<AgentServerMessage["message"], { case: "kvServerMessage" }>["value"]["message"],
) {
	return frame({ case: "kvServerMessage", value: create(KvServerMessageSchema, { id, message }) });
}

/** One setBlob frame per record, ids counting up from `start`. */
function blobFrames(start: number, records: string[]): Buffer[] {
	return records.map((record, index) =>
		kvFrame(start + index, {
			case: "setBlobArgs",
			value: create(SetBlobArgsSchema, {
				blobId: Buffer.from(blobId(record), "hex"),
				blobData: Buffer.from(record),
			}),
		}),
	);
}

function checkpointFrame(records: string[], serverSystem = false): Buffer {
	const ids = records.map(record => Buffer.from(blobId(record), "hex"));
	return frame({
		case: "conversationCheckpointUpdate",
		value: create(ConversationStateStructureSchema, {
			rootPromptMessagesJson: serverSystem ? [SERVER_SYSTEM_ID, ...ids] : ids,
		}),
	});
}

/** Writes the user record + `records`, checkpoints them, and ends the turn. */
function settle(requestId: string, records: string[], serverSystem = false): Buffer[] {
	const user = userRecord(requestId);
	return [...blobFrames(1, [user, ...records]), checkpointFrame([user, ...records], serverSystem), turnEndedFrame()];
}

/** Cursor's native todo read, a tool its server runs and reports. */
const readTodosCall = create(ToolCallSchema, {
	tool: {
		case: "readTodosToolCall",
		value: create(ReadTodosToolCallSchema, { args: create(ReadTodosArgsSchema, {}) }),
	},
});
const todoStarted = (callId: string) =>
	interaction({
		case: "toolCallStarted",
		value: create(ToolCallStartedUpdateSchema, { callId, toolCall: readTodosCall }),
	});
const todoCompleted = (callId: string) =>
	interaction({
		case: "toolCallCompleted",
		value: create(ToolCallCompletedUpdateSchema, { callId, toolCall: readTodosCall }),
	});

const execReadFrame = () =>
	frame({
		case: "execServerMessage",
		value: create(ExecServerMessageSchema, {
			id: 1,
			execId: "exec-read",
			message: {
				case: "readArgs",
				value: create(ReadArgsSchema, { path: "/tmp/num.txt", toolCallId: "call-read" }),
			},
		}),
	});

function decodeClientMessages(buffer: Buffer): AgentClientMessage[] {
	const messages: AgentClientMessage[] = [];
	let offset = 0;
	while (buffer.length - offset >= 5) {
		const length = buffer.readUInt32BE(offset + 1);
		if (buffer.length - offset < 5 + length) break;
		messages.push(fromBinary(AgentClientMessageSchema, buffer.subarray(offset + 5, offset + 5 + length)));
		offset += 5 + length;
	}
	return messages;
}

type FixtureStream = (
	stream: http2.ServerHttp2Stream,
	headers: http2.IncomingHttpHeaders,
	received: AgentClientMessage[],
) => void;

/** Answers the opening run request once, ending the stream with `frames`. */
function onRun(frames: (requestId: string, run: RunRequest) => Buffer[]): FixtureStream {
	return (stream, headers, received) => {
		const run = received[0]?.message;
		if (received.length !== 1 || run?.case !== "runRequest") return;
		const out = frames(String(headers["x-request-id"]), run.value);
		stream.respond(CONNECT);
		stream.end(Buffer.concat(out));
	};
}

const hasExecReply = (received: AgentClientMessage[]) =>
	received.some(message => message.message.case === "execClientMessage");

/** Serves each Run stream with `handlers[n]`, called again on every client frame. */
async function withCursorServer<T>(handlers: FixtureStream[], run: (baseUrl: string) => Promise<T>): Promise<T> {
	const sessions = new Set<http2.Http2Session>();
	let streamCount = 0;
	const server = http2.createServer();
	server.on("session", session => {
		sessions.add(session);
		session.on("close", () => sessions.delete(session));
	});
	server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
		const handler = handlers[streamCount++];
		let buffered = Buffer.alloc(0);
		stream.on("data", (chunk: Buffer) => {
			buffered = Buffer.concat([buffered, chunk]);
			if (!stream.writableEnded) handler(stream, headers, decodeClientMessages(buffered));
		});
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("expected HTTP/2 fixture server address");
	try {
		return await run(`http://127.0.0.1:${address.port}`);
	} finally {
		for (const session of sessions) session.destroy();
		server.close();
	}
}

function model(id: string, baseUrl = ""): Model<"cursor-agent"> {
	return buildModel({
		id,
		name: id,
		api: "cursor-agent",
		provider: "cursor",
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1,
		maxTokens: 1,
	});
}

const firstUser: Message = { role: "user", content: "Is the number in /tmp/num.txt prime?", timestamp: 1 };
const secondUser: Message = { role: "user", content: "What is it plus 7921?", timestamp: 3 };
// Context a `context` hook appends after the prompt for one request only.
const hookContext: Message = {
	role: "developer",
	content: "Retrieved project memory: num.txt holds 7919.",
	timestamp: 2,
};
const readResult: ToolResultMessage = {
	role: "toolResult",
	toolCallId: "call-read",
	toolName: "read",
	content: [{ type: "text", text: "1|7919" }],
	isError: false,
	timestamp: 2,
};
const answerRead = async () => structuredClone(readResult);

/** Streams one turn against `handlers` (one per Run stream) and returns the assistant message. */
async function streamTurn(
	handlers: FixtureStream[],
	modelId: string,
	options: Omit<CursorOptions, "apiKey" | "sessionId"> = {},
	messages: Message[] = [firstUser],
): Promise<AssistantMessage> {
	return await withCursorServer(handlers, async baseUrl => {
		const response = streamCursor(
			model(modelId, baseUrl),
			{ messages },
			{ ...options, apiKey: "test-token", sessionId: `records-${crypto.randomUUID()}` },
		);
		for await (const _event of response) {
			// drain
		}
		return await response.result();
	});
}

/**
 * Turn 1 on K3: the model reads a file through the exec channel, the server
 * writes its records and checkpoints them behind its own system entry, then
 * ends the turn and the step after the checkpoint, as Cursor does.
 */
const recordTurn: FixtureStream = (stream, headers, received) => {
	if (received.length === 1 && received[0].message.case === "runRequest") {
		stream.respond(CONNECT);
		stream.write(Buffer.concat([thinkingFrame("Read the file."), execReadFrame()]));
		return;
	}
	if (!hasExecReply(received)) return;
	stream.end(
		Buffer.concat([
			thinkingFrame("7919 is the 1000th prime."),
			textFrame("7919 is prime — the 1000th prime."),
			...settle(String(headers["x-request-id"]), SPAN, true),
			interaction({ case: "stepCompleted", value: create(StepCompletedUpdateSchema, {}) }),
		]),
	);
};

async function recordK3Turn(messages: Message[] = [firstUser]) {
	const paired: ToolResultMessage[] = [];
	const assistant = await streamTurn(
		[recordTurn],
		"kimi-k3",
		{
			execHandlers: { read: answerRead },
			onToolResult: result => {
				paired.push(result);
				return result;
			},
		},
		messages,
	);
	expect(paired).toHaveLength(1);
	// The session file stores both; resume reads them back from JSON.
	return structuredClone({ assistant, toolResult: paired[0] });
}

async function buildRequest(target: Model<"cursor-agent">, messages: Message[], options?: CursorOptions) {
	const blobStore = new Map<string, Uint8Array>();
	const { requestBytes } = await buildGrpcRequest(target, { messages }, options, {
		conversationId: `records-${crypto.randomUUID()}`,
		blobStore,
	});
	// Read the root from the bytes sent, so a payload hook's copy is what counts.
	const message = fromBinary(AgentClientMessageSchema, requestBytes).message;
	if (message.case !== "runRequest") throw new Error("expected a run request");
	const ids = (message.value.conversationState?.rootPromptMessagesJson ?? []).map(hex);
	const records = ids.map(id => new TextDecoder().decode(blobStore.get(id)));
	return { ids, records, run: message.value, blobStore };
}

/** The steps of each history turn `buildRequest` sent, decoded from its blob store. */
function turnSteps({ run, blobStore }: { run: RunRequest; blobStore: Map<string, Uint8Array> }) {
	return (run.conversationState?.turns ?? []).map(id => {
		const { turn } = fromBinary(ConversationTurnStructureSchema, blobStore.get(hex(id))!);
		const steps = turn.case === "agentConversationTurn" ? turn.value.steps : [];
		return steps.map(stepId => fromBinary(ConversationStepSchema, blobStore.get(hex(stepId))!));
	});
}

const roles = (records: string[]) => records.slice(2).map(record => JSON.parse(record).role);
const fastParam = (run: RunRequest) => run.requestedModel?.parameters.find(parameter => parameter.id === "fast")?.value;

const k3Payload = {
	type: "cursorHistory" as const,
	wireRoute: expect.any(String),
	digest: expect.any(String),
	records: SPAN,
};

const todoSpan = [
	JSON.stringify({
		role: "assistant",
		content: [{ type: "tool-call", toolCallId: "todo-1", toolName: "ReadTodos", args: {} }],
	}),
	JSON.stringify({
		role: "tool",
		content: [{ type: "tool-result", toolCallId: "todo-1", toolName: "ReadTodos", result: "No todos" }],
	}),
	assistantRecord("done"),
];
const readTodos = onRun(requestId => [
	todoStarted("todo-1"),
	todoCompleted("todo-1"),
	textFrame("done"),
	...settle(requestId, todoSpan),
]);

/** Streams `handler` on Composer, keeping whatever the host's `onToolResult` stores. */
async function storedTurn(
	handler: FixtureStream,
	store: (result: ToolResultMessage) => ToolResultMessage | undefined = result => result,
	options: Omit<CursorOptions, "apiKey" | "sessionId" | "onToolResult"> = {},
) {
	let stored: ToolResultMessage | undefined;
	const assistant = await streamTurn([handler], "composer-2.5", {
		...options,
		onToolResult: result => {
			const replied = store(result);
			stored = replied ?? result;
			return replied;
		},
	});
	if (!stored) throw new Error("expected the host to store the tool result");
	const next = await buildRequest(model("composer-2.5"), [firstUser, assistant, stored, secondUser]);
	return { assistant, stored, ...next };
}

describe("Cursor server records", () => {
	it("keeps the records the server wrote after the run's own user message", async () => {
		const { assistant } = await recordK3Turn();

		expect(assistant.stopReason).toBe("stop");
		expect(assistant.providerPayload).toEqual(k3Payload);
	});

	it("sends a resumed turn back as those records, and the server reads the same bytes", async () => {
		const { assistant, toolResult } = await recordK3Turn();
		let root: string[] = [];
		const fetched: string[] = [];
		const answerFetches: FixtureStream = (stream, _headers, received) => {
			const run = received[0]?.message;
			if (received.length === 1 && run?.case === "runRequest") {
				root = run.value.conversationState?.rootPromptMessagesJson.map(hex) ?? [];
				stream.respond(CONNECT);
				stream.write(
					Buffer.concat(
						SPAN_IDS.map((id, index) =>
							kvFrame(10 + index, {
								case: "getBlobArgs",
								value: create(GetBlobArgsSchema, { blobId: Buffer.from(id, "hex") }),
							}),
						),
					),
				);
				return;
			}
			const results = received.flatMap(message =>
				message.message.case === "kvClientMessage" && message.message.value.message.case === "getBlobResult"
					? [new TextDecoder().decode(message.message.value.message.value.blobData)]
					: [],
			);
			if (results.length < SPAN.length) return;
			fetched.push(...results);
			stream.end(Buffer.concat([textFrame("15840"), turnEndedFrame()]));
		};

		// A new session id: the blob store starts empty, as after a restart.
		const result = await streamTurn([answerFetches], "kimi-k3", {}, [firstUser, assistant, toolResult, secondUser]);

		expect(result.stopReason).toBe("stop");
		// Default system prompt, the user message omp builds, then the server's
		// records; the paired tool result is not rebuilt beside them.
		expect(root).toHaveLength(2 + SPAN.length);
		expect(root.slice(2)).toEqual(SPAN_IDS);
		expect(fetched).toEqual(SPAN);
	});

	it.each([
		["another model", () => ({ target: model("composer-2.5") })],
		["a tool result changed after recording", () => ({ prune: true })],
		["a user message changed after recording", () => ({ editUser: true })],
		["another wire model of the same model", () => ({ options: { wireModelId: "kimi-k3-thinking" } })],
		[
			"the same wire model routed with other parameters",
			() => ({
				target: {
					...model("kimi-k3"),
					cursorModelRoutes: {
						"kimi-k3": { modelId: "kimi-k3", parameters: [{ id: "thinking", value: "true" }] },
					},
				},
			}),
		],
	] as const)("rebuilds the turn for %s", async (_case, variant) => {
		const {
			target = model("kimi-k3"),
			options,
			prune,
			editUser,
		} = variant() as {
			target?: Model<"cursor-agent">;
			options?: CursorOptions;
			prune?: boolean;
			editUser?: boolean;
		};
		const { assistant, toolResult } = await recordK3Turn();
		const user: Message = editUser ? { ...firstUser, content: "Is the number in /tmp/other.txt prime?" } : firstUser;
		const tool: ToolResultMessage = prune
			? { ...toolResult, content: [{ type: "text", text: "[pruned]" }] }
			: toolResult;

		const { ids, records } = await buildRequest(target, [user, assistant, tool, secondUser], options);

		expect(ids.filter(id => SPAN_IDS.includes(id))).toEqual([]);
		expect(roles(records)).toEqual(["assistant", "tool", "assistant"]);
		if (prune) expect(JSON.parse(records[3]).content[0].result).toBe("[pruned]");
	});

	it("rebuilds a turn recorded on the discovered fallback route for the normalized route", async () => {
		const reasoning = assistantRecord("done", "Signed on the discovered route.");
		const routes: { modelId: string | undefined; parameters: string[][] }[] = [];
		const recordRoute = (run: RunRequest) =>
			routes.push({
				modelId: run.requestedModel?.modelId,
				parameters: run.requestedModel?.parameters.map(parameter => [parameter.id, parameter.value]) ?? [],
			});
		const rejectNormalized = onRun((_requestId, run) => {
			recordRoute(run);
			const error = Buffer.from(JSON.stringify({ error: { code: "not_found", message: "model not found" } }));
			const end = Buffer.alloc(5 + error.length);
			end[0] = 2;
			end.writeUInt32BE(error.length, 1);
			end.set(error, 5);
			return [end];
		});
		const answerDiscovered = onRun((requestId, run) => {
			recordRoute(run);
			return [textFrame("done"), ...settle(requestId, [reasoning])];
		});

		const assistant = await streamTurn([rejectNormalized, answerDiscovered], "gpt-5.6-sol", {
			wireModelId: "gpt-5.6-sol-medium",
		});
		expect(routes).toEqual([
			{ modelId: "gpt-5.6-sol", parameters: [["reasoning", "medium"]] },
			{ modelId: "gpt-5.6-sol-medium", parameters: [] },
		]);
		expect(assistant.providerPayload?.type).toBe("cursorHistory");

		const { ids } = await buildRequest(model("gpt-5.6-sol"), [firstUser, assistant, secondUser], {
			wireModelId: "gpt-5.6-sol-medium",
		});
		expect(ids).not.toContain(blobId(reasoning));
	});

	it("sends the user prompt, not context appended after it, as the run's user message", async () => {
		const { records, run } = await buildRequest(model("kimi-k3"), [firstUser, hookContext]);
		const action = run.action?.action;

		expect(action?.case === "userMessageAction" ? action.value.userMessage?.text : undefined).toBe(
			"Is the number in /tmp/num.txt prime?",
		);
		expect(records.some(record => record.includes("Retrieved project memory"))).toBe(true);
	});

	it("replays a turn recorded beside transient context once that context leaves history", async () => {
		const { assistant, toolResult } = await recordK3Turn([firstUser, hookContext]);

		const { ids } = await buildRequest(model("kimi-k3"), [firstUser, assistant, toolResult, secondUser]);

		expect(assistant.providerPayload).toEqual(k3Payload);
		expect(ids.filter(id => SPAN_IDS.includes(id))).toEqual(SPAN_IDS);
	});

	it.each([
		["resumed from a checkpoint", false],
		["whose checkpoint came from a retried request", true],
	])("keeps the records of a turn %s", async (_case, failFirst) => {
		const requestIds: string[] = [];
		const track = (handler: (requestId: string) => Buffer[]) =>
			onRun(requestId => {
				requestIds.push(requestId);
				return handler(requestId);
			});
		const failBeforeProgress = track(() => []);
		// The run that opens the user record stamps it with its own id; the resumed one sends the original.
		const dropAfterUserRecord = track(requestId => {
			const user = userRecord(requestId);
			return [...blobFrames(1, [user]), textFrame("7919 is prime"), checkpointFrame([user], true)];
		});
		const openerIndex = failFirst ? 1 : 0;
		const finishResumed: FixtureStream = (stream, headers, received) => {
			if (received.length === 1 && !failFirst) expect(headers["x-original-request-id"]).toBe(requestIds[0]);
			track(() => [
				...blobFrames(2, SPAN),
				textFrame(" — the 1000th prime."),
				checkpointFrame([userRecord(requestIds[openerIndex]), ...SPAN], true),
				turnEndedFrame(),
			])(stream, headers, received);
		};
		const handlers = failFirst
			? [failBeforeProgress, dropAfterUserRecord, finishResumed]
			: [dropAfterUserRecord, finishResumed];

		const result = await streamTurn(handlers, "kimi-k3", { providerRetryWait: async () => {} });

		expect(new Set(requestIds).size).toBe(handlers.length);
		expect(result.stopReason).toBe("stop");
		expect(result.providerPayload).toEqual(k3Payload);
	});

	it("rebuilds a turn whose answer continued after the last checkpoint", async () => {
		const partial = assistantRecord("first part");
		const continueAfterCheckpoint = onRun(requestId => {
			const user = userRecord(requestId);
			return [
				textFrame("first part"),
				...blobFrames(1, [user, partial]),
				checkpointFrame([user, partial]),
				textFrame("; final answer 7919"),
				turnEndedFrame(),
			];
		});

		const assistant = await streamTurn([continueAfterCheckpoint], "composer-2.5");
		const { records } = await buildRequest(model("composer-2.5"), [firstUser, assistant, secondUser]);

		expect(assistant.stopReason).toBe("stop");
		expect(assistant.providerPayload).toBeUndefined();
		expect(records.some(record => record.includes("first part; final answer 7919"))).toBe(true);
	});

	it("rebuilds a turn whose tool result was sent after the last checkpoint", async () => {
		const callRecord = JSON.stringify({ role: "assistant", content: [JSON.parse(SPAN[0]).content[1]] });
		const checkpointBeforeResult: FixtureStream = (stream, headers, received) => {
			if (received.length === 1) {
				const user = userRecord(String(headers["x-request-id"]));
				stream.respond(CONNECT);
				stream.write(
					Buffer.concat([
						...blobFrames(1, [user, callRecord]),
						execReadFrame(),
						checkpointFrame([user, callRecord]),
					]),
				);
			} else if (hasExecReply(received)) stream.end(turnEndedFrame());
		};

		const assistant = await streamTurn([checkpointBeforeResult], "kimi-k3", { execHandlers: { read: answerRead } });

		expect(assistant.stopReason).toBe("stop");
		expect(assistant.providerPayload).toBeUndefined();
	});

	it("rebuilds a turn with a call the server never completed", async () => {
		const span = [
			JSON.stringify({
				role: "assistant",
				content: [{ type: "tool-call", toolCallId: "todo-open", toolName: "ReadTodos", args: {} }],
			}),
			assistantRecord("done"),
		];
		const leaveCallOpen = onRun(requestId => [
			todoStarted("todo-open"),
			textFrame("done"),
			...settle(requestId, span),
		]);

		const { assistant, records } = await storedTurn(leaveCallOpen);

		expect(assistant.stopReason).toBe("stop");
		expect(assistant.providerPayload).toBeUndefined();
		expect(
			records.some(record => record.includes("The connection to Cursor closed before this call completed.")),
		).toBe(true);
	});

	it("keeps the records of an MCP call its exec reply answered without a completion frame", async () => {
		const args = create(McpArgsSchema, {
			name: "read",
			toolName: "read",
			toolCallId: "call-read",
			args: { path: Buffer.from(JSON.stringify("/tmp/num.txt")) },
		});
		const announceThenExec: FixtureStream = (stream, headers, received) => {
			if (received.length === 1) {
				const toolCall = create(ToolCallSchema, {
					tool: { case: "mcpToolCall", value: create(McpToolCallSchema, { args }) },
				});
				stream.respond(CONNECT);
				stream.write(
					Buffer.concat([
						thinkingFrame("Read the file."),
						interaction({
							case: "toolCallStarted",
							value: create(ToolCallStartedUpdateSchema, { callId: "envelope-mcp", toolCall }),
						}),
						frame({
							case: "execServerMessage",
							value: create(ExecServerMessageSchema, {
								id: 1,
								execId: "exec-mcp",
								message: { case: "mcpArgs", value: args },
							}),
						}),
					]),
				);
				return;
			}
			if (!hasExecReply(received)) return;
			stream.end(
				Buffer.concat([
					thinkingFrame("7919 is the 1000th prime."),
					textFrame("7919 is prime — the 1000th prime."),
					...settle(String(headers["x-request-id"]), SPAN),
				]),
			);
		};

		const assistant = await streamTurn([announceThenExec], "kimi-k3", {
			execHandlers: { mcp: answerRead },
			onToolResult: result => result,
		});

		expect(assistant.stopReason).toBe("stop");
		expect(assistant.providerPayload).toEqual(k3Payload);
	});

	it("digests the result a server-owned tool's host stores once it settles", async () => {
		let stored: ToolResultMessage | undefined;
		const assistant = await streamTurn([readTodos], "composer-2.5", {
			// The native todo path does not await the host's async store; a real
			// delay because nothing observable sits between transport end and capture.
			onToolResult: async result => {
				await Bun.sleep(5);
				stored = result;
				return result;
			},
		});
		if (!stored) throw new Error("expected the host to store the todo result before the turn ended");
		const { ids } = await buildRequest(model("composer-2.5"), [firstUser, assistant, stored, secondUser]);

		expect(ids.slice(2)).toEqual(todoSpan.map(record => blobId(record)));
	});

	it.each([
		[
			"returns a rewritten copy",
			(result: ToolResultMessage) => ({ ...result, content: [{ type: "text" as const, text: "[redacted]" }] }),
		],
		["rewrites in place and returns the same object", (result: ToolResultMessage) => redactInPlace(result)],
		["rewrites in place and returns nothing", (result: ToolResultMessage) => void redactInPlace(result)],
		[
			"rewrites in place and returns a copy sharing the content",
			(result: ToolResultMessage) => ({ ...redactInPlace(result) }),
		],
	])("rebuilds a turn whose tool result the host %s", async (_case, store) => {
		const { assistant, records } = await storedTurn(readTodos, store);

		expect(assistant.providerPayload).toBeUndefined();
		expect(records.some(record => record.includes("[redacted]"))).toBe(true);
		expect(records).not.toContain(todoSpan[1]);
	});

	it("rebuilds a turn whose tool result the host rewrote after its callback returned", async () => {
		let stored: ToolResultMessage | undefined;
		const storedOnce = Promise.withResolvers<void>();
		const checkpointAfterRewrite: FixtureStream = (stream, headers, received) => {
			if (received.length !== 1) return;
			stream.respond(CONNECT);
			stream.write(Buffer.concat([todoStarted("todo-1"), todoCompleted("todo-1"), textFrame("done")]));
			void storedOnce.promise.then(async () => {
				// The callback returned and its result settled; the host redacts later.
				const nextMacrotask = Promise.withResolvers<void>();
				setImmediate(nextMacrotask.resolve);
				await nextMacrotask.promise;
				if (stored) stored.content = [{ type: "text", text: "[redacted later]" }];
				stream.end(Buffer.concat(settle(String(headers["x-request-id"]), todoSpan)));
			});
		};

		const { assistant, records } = await storedTurn(checkpointAfterRewrite, result => {
			stored = result;
			storedOnce.resolve();
			return result;
		});

		expect(assistant.providerPayload).toBeUndefined();
		expect(records.some(record => record.includes("[redacted later]"))).toBe(true);
		expect(records).not.toContain(todoSpan[1]);
	});

	it.each([
		["text", (message: Message) => Object.assign(message, { content: "[redacted question]" })],
		[
			"content blocks",
			(message: Message) => {
				const [block] = typeof message.content === "string" ? [] : message.content;
				if (block?.type === "text") block.text = "[redacted question]";
			},
		],
	])("rebuilds a turn whose opening user message's %s the host edited while it ran", async (form, redact) => {
		const opening: Message = {
			role: "user",
			content: form === "text" ? "private question" : [{ type: "text", text: "private question" }],
			timestamp: 1,
		};
		const reasoning = assistantRecord("done", "Answering the private question.");
		let sentUser = "";
		const editWhileRunning = onRun((requestId, run) => {
			const action = run.action?.action;
			sentUser = action?.case === "userMessageAction" ? (action.value.userMessage?.text ?? "") : "";
			redact(opening);
			return [textFrame("done"), ...settle(requestId, [reasoning])];
		});

		const assistant = await streamTurn([editWhileRunning], "composer-2.5", {}, [opening]);
		const { ids } = await buildRequest(model("composer-2.5"), [opening, assistant, secondUser]);

		expect(sentUser).toBe("private question");
		expect(assistant.providerPayload).toBeUndefined();
		expect(ids).not.toContain(blobId(reasoning));
	});

	/** An `onPayload` hook that sends Composer on its Fast lane, in place or as a copy, optionally editing history. */
	const routeFast =
		(replace: boolean, editHistory?: (state: ConversationState) => void) =>
		(payload: unknown): RunRequest | undefined => {
			const run = replace ? structuredClone(payload as RunRequest) : (payload as RunRequest);
			const fast = run.requestedModel?.parameters.find(parameter => parameter.id === "fast");
			if (!fast || !run.conversationState) throw new Error("expected a Standard-lane request with history");
			fast.value = "true";
			editHistory?.(run.conversationState);
			return replace ? run : undefined;
		};
	const hookModes = [
		["edits the request in place", false],
		["returns a copy", true],
	] as const;

	/** Records a native todo turn on the Standard lane, then builds the next request through `onPayload`. */
	async function sendThroughHook(onPayload: (payload: unknown) => RunRequest | undefined) {
		const { assistant, stored, ids } = await storedTurn(readTodos);
		expect(ids).toContain(blobId(todoSpan[1]));

		const sent = await buildRequest(model("composer-2.5"), [firstUser, assistant, stored, secondUser], { onPayload });
		expect(sent.run.requestedModel?.parameters.map(parameter => [parameter.id, parameter.value])).toEqual([
			["fast", "true"],
		]);
		return sent;
	}

	it.each(hookModes)("binds records to the route a payload hook sent when it %s", async (_mode, replace) => {
		let sentFast: string | undefined;
		const recordRoute: FixtureStream = (stream, headers, received) => {
			const run = received[0]?.message;
			if (received.length === 1 && run?.case === "runRequest") sentFast = fastParam(run.value);
			readTodos(stream, headers, received);
		};

		const { assistant, ids } = await storedTurn(recordRoute, undefined, { onPayload: routeFast(replace) });

		expect(sentFast).toBe("true");
		expect(assistant.providerPayload?.type).toBe("cursorHistory");
		expect(ids).not.toContain(blobId(todoSpan[1]));
	});

	it.each(hookModes)(
		"rebuilds replayed records when a payload hook changes the route and %s",
		async (_mode, replace) => {
			for (const editTurns of [false, true]) {
				const { run, records } = await sendThroughHook(
					routeFast(replace, editTurns ? state => void (state.turns = []) : undefined),
				);

				if (editTurns) expect(run.conversationState?.turns).toEqual([]);
				expect(records).not.toContain(todoSpan[1]);
				expect(roles(records)).toEqual(["assistant", "tool", "assistant"]);
			}
		},
	);

	it.each([
		// Entry 0 of the root is the system prompt, which no rebuild changes.
		["rootPromptMessagesJson", 1],
		["turns", 0],
	] as const)("keeps %s bytes a rerouting payload hook edited in place", async (field, index) => {
		let edited = "";
		const { run } = await sendThroughHook(
			routeFast(false, state => {
				// Point a history entry at another blob id the request already holds.
				state[field][index].set(state.rootPromptMessagesJson.at(-1) ?? new Uint8Array());
				edited = hex(state[field][index]);
			}),
		);

		expect(edited).not.toBe("");
		expect(hex(run.conversationState?.[field][index] ?? new Uint8Array())).toBe(edited);
	});

	it.each([
		["moves to another route", ["false", "true"]],
		["returns to the first route", ["false", "true", "false"]],
	] as const)("rebuilds a turn whose retry a payload hook sent on another route and %s", async (_case, lanes) => {
		let firstRequestId = "";
		const sentLanes: string[] = [];
		// One record per request, each written on that request's lane.
		const written = lanes.map((lane, index) => assistantRecord(`part ${index}`, `Written on the fast=${lane} lane.`));
		const checkpointThenDrop = (index: number) =>
			onRun((requestId, run) => {
				sentLanes.push(fastParam(run) ?? "");
				if (index === 0) firstRequestId = requestId;
				const user = userRecord(firstRequestId);
				return [
					textFrame(`part ${index}`),
					...(index === 0 ? blobFrames(1, [user]) : []),
					...blobFrames(2 + index, [written[index]]),
					checkpointFrame([user, ...written.slice(0, index + 1)]),
					...(index === lanes.length - 1 ? [turnEndedFrame()] : []),
				];
			});
		let requests = 0;
		const assistant = await streamTurn(
			lanes.map((_lane, index) => checkpointThenDrop(index)),
			"composer-2.5",
			{
				providerRetryWait: async () => {},
				onPayload: payload => (lanes[requests++] === "true" ? routeFast(false)(payload) : undefined),
			},
		);
		const next: Model<"cursor-agent"> = {
			...model("composer-2.5"),
			cursorModelRoutes: {
				"composer-2.5": { modelId: "composer-2.5", parameters: [{ id: "fast", value: lanes.at(-1) ?? "false" }] },
			},
		};
		const { records } = await buildRequest(next, [firstUser, assistant, secondUser]);

		expect(sentLanes).toEqual([...lanes]);
		expect(assistant.stopReason).toBe("stop");
		expect(assistant.providerPayload).toBeUndefined();
		expect(records.filter(record => written.includes(record))).toEqual([]);
	});

	describe("with hideThinkingSummary", () => {
		const reasoned = assistantRecord("done", "Plan the answer.");
		const reasonedTurn = onRun(requestId => [
			thinkingFrame("Plan the answer."),
			textFrame("done"),
			...settle(requestId, [reasoned]),
		]);

		/** Streams one turn the way the agent does (`streamSimple`, with its stream healing and watchdog). */
		async function streamHidden(
			handler: FixtureStream,
			modelId: string,
			options: Pick<
				SimpleStreamOptions,
				"cursorOnToolResult" | "streamFirstEventTimeoutMs" | "streamIdleTimeoutMs"
			> = {},
		): Promise<AssistantMessage> {
			const assistant = await withCursorServer([handler], async baseUrl => {
				const response = streamSimple(
					model(modelId, baseUrl),
					{ messages: [firstUser] },
					{
						...options,
						apiKey: "test-token",
						sessionId: `records-${crypto.randomUUID()}`,
						reasoning: Effort.High,
						hideThinkingSummary: true,
					},
				);
				return await response.result();
			});
			return structuredClone(assistant);
		}

		it("keeps Claude thinking blocks empty and replays the server's reasoning record in their place", async () => {
			const assistant = await streamHidden(reasonedTurn, "claude-opus-5-5");
			const next = await buildRequest(model("claude-opus-5-5"), [firstUser, assistant, secondUser]);
			const steps = turnSteps(next).flat();

			expect(assistant.content).toEqual([
				expect.objectContaining({ type: "thinking", thinking: "" }),
				{ type: "text", text: "done" },
			]);
			expect(next.records.slice(2)).toEqual([reasoned]);
			expect(steps.map(step => step.message.case)).toEqual(["assistantMessage"]);
		});

		it("keeps the tool round a hidden thinking block ends when no server record replays the turn", async () => {
			const twoRounds = onRun(() => [
				todoStarted("todo-1"),
				todoCompleted("todo-1"),
				thinkingFrame("Now read them again."),
				todoStarted("todo-2"),
				todoCompleted("todo-2"),
				textFrame("done"),
				turnEndedFrame(),
			]);
			const results: ToolResultMessage[] = [];
			const assistant = await streamHidden(twoRounds, "claude-opus-5-5", {
				cursorOnToolResult: result => {
					results.push(result);
					return result;
				},
			});
			const next = await buildRequest(model("claude-opus-5-5"), [firstUser, assistant, ...results, secondUser]);

			expect(assistant.providerPayload).toBeUndefined();
			expect(roles(next.records)).toEqual(["assistant", "tool", "assistant", "tool", "assistant"]);
		});

		it("keeps Kimi K3 thinking, which its history replays from content", async () => {
			const assistant = await streamHidden(reasonedTurn, "kimi-k3");

			expect(assistant.content.filter(block => block.type === "thinking")).toEqual([
				expect.objectContaining({ thinking: "Plan the answer." }),
			]);
		});

		it("counts hidden thinking as progress for the stream idle watchdog", async () => {
			// Thinking for 3x the idle timeout: hidden deltas must still reach the watchdog. Real time: the watchdog
			// reads the clock across real HTTP/2 I/O, and the test has no event of its own to await.
			const slowThinking: FixtureStream = (stream, headers, received) => {
				if (received.length !== 1 || received[0].message.case !== "runRequest") return;
				stream.respond(CONNECT);
				stream.write(textFrame("Answer: "));
				void (async () => {
					for (let i = 0; i < 15; i++) {
						stream.write(thinkingFrame("Still planning. "));
						await Bun.sleep(30);
					}
					stream.end(Buffer.concat([textFrame("done"), ...settle(String(headers["x-request-id"]), [reasoned])]));
				})();
			};

			const assistant = await streamHidden(slowThinking, "claude-opus-5-5", {
				streamFirstEventTimeoutMs: 150,
				streamIdleTimeoutMs: 150,
			});

			expect(assistant.stopReason).toBe("stop");
			expect(assistant.content.flatMap(block => (block.type === "thinking" ? [block.thinking] : []))).toEqual([""]);
		});
	});
});

function redactInPlace(result: ToolResultMessage): ToolResultMessage {
	if (result.content[0]?.type === "text") result.content[0].text = "[redacted]";
	return result;
}
