import { afterEach, describe, expect, it } from "bun:test";
import * as http2 from "node:http2";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { type CursorOptions, streamCursor } from "@oh-my-pi/pi-ai/providers/cursor";
import type { CursorExecHandlers, Model, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import {
	type AgentServerMessage,
	AgentServerMessageSchema,
	ConversationStateStructureSchema,
	CursorError,
	CustomErrorDetailsSchema,
	ErrorDetailsSchema,
	ExecServerMessageSchema,
	GetBlobArgsSchema,
	HeartbeatUpdateSchema,
	type InteractionUpdate,
	InteractionUpdateSchema,
	KvServerMessageSchema,
	McpArgsSchema,
	McpToolCallSchema,
	ReadArgsSchema,
	StepCompletedUpdateSchema,
	TextDeltaUpdateSchema,
	TokenDeltaUpdateSchema,
	ToolCallCompletedUpdateSchema,
	ToolCallSchema,
	ToolCallStartedUpdateSchema,
	TurnEndedUpdateSchema,
	UpdateTodosArgsSchema,
	UpdateTodosToolCallSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { testModel, toolResultMessage } from "./helpers/uai2";

const CONNECT_END_STREAM_FLAG = 0b00000010;

// The markup cursor-agent sometimes streams as text instead of a tool call (issue 8495).
const TOOL_CALL_MARKUP_TEXT =
	'<|open|>toolscall tool="Shell" index="1"<|sep|><|open|>argument key="command" type="string"<|sep|>git add -A && git commit -m "ci: fix format check and skip native builds on Windows" && git push 2>&1 | tail -2 && sleep 10 && ghargument<|sep|><|close|>call<|sep|><|close|>toolsmessage<|sep|>';

function connectFrame(data: Uint8Array, flags = 0): Buffer {
	const frame = Buffer.alloc(5 + data.length);
	frame[0] = flags;
	frame.writeUInt32BE(data.length, 1);
	frame.set(data, 5);
	return frame;
}

const agentFrame = (message: AgentServerMessage["message"]) =>
	connectFrame(toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, { message })));
const update = (message: InteractionUpdate["message"]) =>
	agentFrame({ case: "interactionUpdate", value: create(InteractionUpdateSchema, { message }) });

const textDelta = (text: string) => update({ case: "textDelta", value: create(TextDeltaUpdateSchema, { text }) });
const turnEnded = () => update({ case: "turnEnded", value: create(TurnEndedUpdateSchema, {}) });
const stepCompleted = () =>
	update({ case: "stepCompleted", value: create(StepCompletedUpdateSchema, { stepId: 0n, stepDurationMs: 1n }) });
/** A frame whose length prefix promises bytes that never arrive: a stream closed mid-checkpoint. */
const truncated = () => connectFrame(Buffer.alloc(4096, 0x1a)).subarray(0, 512);

/** An MCP tool call's start or completion envelope, correlated by `callId`. */
function mcpToolCall(phase: "toolCallStarted" | "toolCallCompleted"): Buffer {
	const toolCall = create(ToolCallSchema, {
		tool: {
			case: "mcpToolCall",
			value: create(McpToolCallSchema, {
				args: create(McpArgsSchema, { name: "read", toolName: "read", toolCallId: "call-step" }),
			}),
		},
	});
	return update(
		phase === "toolCallStarted"
			? { case: phase, value: create(ToolCallStartedUpdateSchema, { callId: "envelope-step", toolCall }) }
			: { case: phase, value: create(ToolCallCompletedUpdateSchema, { callId: "envelope-step", toolCall }) },
	);
}

function connectEnd(code: string, message: string, details?: unknown): Buffer {
	const error = { code, message, ...(details === undefined ? {} : { details }) };
	return connectFrame(Buffer.from(JSON.stringify({ error })), CONNECT_END_STREAM_FLAG);
}

/** Cursor `ErrorDetails` as a binary Connect detail. */
function errorDetails(type: string, error: CursorError, details: Record<string, unknown>, isExpected?: boolean) {
	const value = create(ErrorDetailsSchema, {
		error,
		details: create(CustomErrorDetailsSchema, details),
		...(isExpected === undefined ? {} : { isExpected }),
	});
	return { type, value: Buffer.from(toBinary(ErrorDetailsSchema, value)).toString("base64") };
}

/**
 * A `read` exec request. The provider dispatches each decoded message
 * fire-and-forget, so pairing it with a terminal frame in ONE chunk leaves the
 * handler running while the transport settles.
 */
const execRequest = () =>
	agentFrame({
		case: "execServerMessage",
		value: create(ExecServerMessageSchema, {
			id: 1,
			execId: "exec-final",
			message: { case: "readArgs", value: create(ReadArgsSchema, { path: "/tmp/final", toolCallId: "call-final" }) },
		}),
	});

/** A native `update_todos` call: stamped resolved at start, paired only by its completion frame. */
const todoStart = () =>
	update({
		case: "toolCallStarted",
		value: create(ToolCallStartedUpdateSchema, {
			callId: "todo-envelope",
			toolCall: create(ToolCallSchema, {
				tool: {
					case: "updateTodosToolCall",
					value: create(UpdateTodosToolCallSchema, { args: create(UpdateTodosArgsSchema, { todos: [] }) }),
				},
			}),
		}),
	});

type Respond = (stream: http2.ServerHttp2Stream) => void;
const respondOk = (stream: http2.ServerHttp2Stream, options?: http2.ServerStreamResponseOptions) =>
	stream.respond({ ":status": 200, "content-type": "application/connect+proto" }, options);

/** Responds 200, sends each argument as one write, then ends unless `open`. */
const serve =
	(writes: Buffer[], { open = false } = {}): Respond =>
	stream => {
		respondOk(stream);
		for (const chunk of writes) stream.write(chunk);
		if (!open) stream.end();
	};
const helloTurn = () => Buffer.concat([textDelta("hello"), turnEnded()]);
const afterTurn = (...writes: Buffer[]) => serve([helloTurn(), ...writes]);

let server: http2.Http2Server | undefined;
const sessions = new Set<http2.Http2Session>();

async function startServer(respond: Respond): Promise<Model<"cursor-agent">> {
	server = http2.createServer();
	server.on("session", session => {
		sessions.add(session);
		session.on("close", () => sessions.delete(session));
	});
	server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
		stream.on("data", () => {});
		if (headers[":path"] !== "/agent.v1.AgentService/Run") {
			stream.respond({ ":status": 404 });
			stream.end();
			return;
		}
		respond(stream);
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("expected http2 fixture server to bind a tcp port");
	return testModel("cursor-agent", "cursor", "cursor-terminal-fixture", {
		baseUrl: `http://127.0.0.1:${address.port}`,
		reasoning: false,
		contextWindow: 1,
		maxTokens: 1,
	});
}

function streamFrom(model: Model<"cursor-agent">, options: Partial<CursorOptions> = {}) {
	return streamCursor(
		model,
		{ messages: [{ role: "user", content: "terminal lifecycle", timestamp: 1 }] },
		{
			apiKey: "test-token",
			...options,
		},
	);
}

async function run(respond: Respond, options?: Partial<CursorOptions>) {
	const stream = streamFrom(await startServer(respond), options);
	const eventTypes: string[] = [];
	for await (const event of stream) eventTypes.push(event.type);
	return { eventTypes, result: await stream.result() };
}

/** A `read` exec handler that blocks until `release()`. */
function blockingRead(text = "file body") {
	const started = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const handlers: CursorExecHandlers = {
		async read() {
			started.resolve();
			await released.promise;
			return toolResultMessage("call-final", text);
		},
	};
	return { handlers, started: started.promise, release: () => released.resolve() };
}

afterEach(async () => {
	for (const session of sessions) session.destroy();
	sessions.clear();
	if (!server) return;
	const closing = server;
	server = undefined;
	const closed = Promise.withResolvers<void>();
	closing.close(error => (error ? closed.reject(error) : closed.resolve()));
	await closed.promise;
});

describe("Cursor terminal lifecycle after turnEnded", () => {
	it("emits done only after turnEnded and a clean protocol end", async () => {
		const { eventTypes, result } = await run(afterTurn());
		expect(eventTypes).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
	});

	it("ends the turn with an error, not stored text, when tool-call markup comes back as text (issue 8495)", async () => {
		const { eventTypes, result } = await run(
			serve([
				// Split inside the marker, as the transport delivers it.
				textDelta(TOOL_CALL_MARKUP_TEXT.slice(0, 4)),
				textDelta(TOOL_CALL_MARKUP_TEXT.slice(4)),
				// Text that follows the marker must not be stored once it is refused.
				textDelta(" && sleep 10"),
				stepCompleted(),
				turnEnded(),
			]),
		);
		const storedText = result.content
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join("");
		expect(storedText).not.toContain("<|open|>toolscall");
		expect(storedText).not.toContain("sleep 10");
		expect(eventTypes).not.toContain("done");
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("tool-call markup");
	});

	it("reports the refused marker when the stream ends cleanly after stepCompleted", async () => {
		const { result } = await run(serve([textDelta(TOOL_CALL_MARKUP_TEXT), stepCompleted()]));
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("tool-call markup");
	});

	it.each([
		["in one delta", [textDelta(`Lint passed. ${TOOL_CALL_MARKUP_TEXT}`)]],
		[
			"split across deltas",
			[textDelta(`Lint passed. ${TOOL_CALL_MARKUP_TEXT.slice(0, 4)}`), textDelta(TOOL_CALL_MARKUP_TEXT.slice(4))],
		],
	])("keeps the text before the refused marker when it arrives %s (issue 8495)", async (_, deltas) => {
		const { result } = await run(serve([...deltas, stepCompleted(), turnEnded()]));
		const storedText = result.content
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join("");
		expect(storedText.startsWith("Lint passed. ")).toBe(true);
		expect(storedText).not.toContain("toolscall tool=");
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("tool-call markup");
	});

	it("delivers a reply that only quotes the tool-call marker (issue 8495)", async () => {
		const { result } = await run(
			serve([textDelta("The delimiter is `<|open|>tool"), textDelta("scall`."), turnEnded()]),
		);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toMatchObject([{ type: "text", text: "The delimiter is `<|open|>toolscall`." }]);
	});

	it.each([
		["a clean end after stepCompleted", stepCompleted()],
		["a Connect end-stream error", connectEnd("unavailable", "connect failure")],
	])("reports leaked tool-call markup when the turn is cut by %s (issue 8495)", async (_, tail) => {
		const { result } = await run(serve([textDelta(TOOL_CALL_MARKUP_TEXT.slice(0, 80)), tail]), {
			providerRetryWait: async () => {},
		});
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("tool-call markup");
	});

	it("half-closes its request once the Connect end frame arrives", async () => {
		// Through an HTTP CONNECT proxy the end frame is the last byte until the client half-closes.
		const { eventTypes, result } = await run(
			stream => {
				const endFrame = connectFrame(Buffer.from("{}"), CONNECT_END_STREAM_FLAG);
				serve([helloTurn(), endFrame], { open: true })(stream);
				stream.on("end", () => stream.end());
			},
			{ signal: AbortSignal.timeout(5000) },
		);
		expect(eventTypes.at(-1)).toBe("done");
		expect(result.stopReason).toBe("stop");
	});

	it.each([
		[
			"a Connect end-stream error after turnEnded",
			afterTurn(connectEnd("unavailable", "post-turn connect failure")),
			"Connect error unavailable: post-turn connect failure",
		],
		[
			"a nonzero gRPC trailer after turnEnded",
			(stream: http2.ServerHttp2Stream) => {
				respondOk(stream, { waitForTrailers: true });
				stream.on("wantTrailers", () =>
					stream.sendTrailers({
						"grpc-status": "13",
						"grpc-message": encodeURIComponent("post-turn trailer failure"),
					}),
				);
				stream.write(textDelta("hello"));
				stream.write(turnEnded());
				stream.end();
			},
			"gRPC error 13: post-turn trailer failure",
		],
		["a stream that ends before turnEnded", serve([textDelta("partial")]), "Cursor stream ended before turnEnded"],
		// Cuts after stepCompleted that did not end the turn.
		[
			"a cut after content following stepCompleted",
			serve([Buffer.concat([stepCompleted(), textDelta("still streaming")])]),
			"Cursor stream ended before turnEnded",
		],
		[
			// Another model step may follow a settled tool call.
			"a cut after a tool-call step",
			serve([
				Buffer.concat([
					textDelta("checking"),
					mcpToolCall("toolCallStarted"),
					mcpToolCall("toolCallCompleted"),
					stepCompleted(),
					truncated(),
				]),
			]),
			"Cursor stream ended before turnEnded",
		],
		[
			"a cut with a tool call open",
			serve([
				Buffer.concat([
					mcpToolCall("toolCallStarted"),
					textDelta("while the call runs"),
					stepCompleted(),
					truncated(),
				]),
			]),
			"Cursor stream ended before turnEnded",
		],
	])("surfaces %s as an error, never done", async (_, respond, message) => {
		const { eventTypes, result } = await run(respond);
		expect(eventTypes[0]).toBe("start");
		expect(eventTypes.at(-1)).toBe("error");
		expect(eventTypes).not.toContain("done");
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain(message);
	});

	it.each([
		["a standard detail value", "value", "quota exceeded for request field tools"],
		["an appended debug diagnostic", "debug", "quota exceeded for this account"],
	])("surfaces %s without letting it change recovery classification", async (_, field, text) => {
		const detail = { type: "google.rpc.ErrorInfo", [field]: text };
		const { result } = await run(afterTurn(connectEnd("invalid_argument", "Error", [detail])));
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain(text);
		expect(AIError.is(result.errorId, AIError.Flag.UsageLimit)).toBe(false);
	});

	it.each([true, false])("follows Cursor's ErrorDetails.isRetryable=%p verdict for recovery", async isRetryable => {
		// Live outage shape: bare `unavailable: Error`, verdict only inside the detail's debug JSON.
		const detail = {
			type: "aiserver.v1.ErrorDetails",
			debug: {
				error: "ERROR_OPENAI",
				details: { title: "Unable to reach the model provider", detail: "Trouble connecting.", isRetryable },
				isExpected: false,
			},
		};
		const { result } = await run(afterTurn(connectEnd("unavailable", "Error", [detail])));
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Unable to reach the model provider");
		expect(AIError.is(result.errorId, AIError.Flag.Transient)).toBe(isRetryable);
	});

	it("maps Cursor ErrorDetails into retryable provider status and message", async () => {
		const detail = errorDetails("type.googleapis.com/aiserver.v1.ErrorDetails", CursorError.ERROR_RATE_LIMITED, {
			title: "Capacity reached",
			detail: "Retry this request shortly",
			isRetryable: true,
		});
		const { result } = await run(afterTurn(connectEnd("invalid_argument", "Error", [detail])));
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(429);
		expect(result.errorMessage).toContain("Cursor RATE_LIMITED: Capacity reached: Retry this request shortly");
	});

	it.each([
		// Live shape: answer + stepCompleted, then the stream closes mid trailing checkpoint.
		["a truncated checkpoint", [truncated()]],
		[
			"trailing checkpoint, keepalive and blob frames",
			[
				agentFrame({ case: "conversationCheckpointUpdate", value: create(ConversationStateStructureSchema, {}) }),
				update({ case: "heartbeat", value: create(HeartbeatUpdateSchema, {}) }),
				agentFrame({
					case: "kvServerMessage",
					value: create(KvServerMessageSchema, {
						id: 1,
						message: { case: "getBlobArgs", value: create(GetBlobArgsSchema, { blobId: new Uint8Array(32) }) },
					}),
				}),
				truncated(),
			],
		],
	])("completes a turn whose stream was cut after stepCompleted (%s)", async (_, tail) => {
		const { eventTypes, result } = await run(
			serve([Buffer.concat([textDelta("complete answer"), stepCompleted(), ...tail])]),
		);
		expect(eventTypes.at(-1)).toBe("done");
		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		expect(result.content).toMatchObject([{ type: "text", text: "complete answer" }]);
		expect(result.content).toHaveLength(1);
	});

	// No session/conversation id: the ephemeral path, whose fresh conversation cannot be
	// poisoned by an earlier cut, so Cursor's verdict stands (rotation: cursor-conversation-rotate.test.ts).
	it.each([
		{ isRetryable: false, retriable: false, status: 400, sawTokens: false },
		{ isRetryable: false, retriable: false, status: 400, sawTokens: true },
		{ isRetryable: true, retriable: true, status: 503, sawTokens: false },
		{ isRetryable: undefined, retriable: true, status: 503, sawTokens: false },
	])(
		"keeps Cursor's verdict on an ephemeral PROVIDER_ERROR (isRetryable=$isRetryable, sawTokens=$sawTokens)",
		async ({ isRetryable, retriable, status, sawTokens }) => {
			const detail = errorDetails(
				"aiserver.v1.ErrorDetails",
				CursorError.ERROR_PROVIDER_ERROR,
				{
					title: "Provider Error",
					detail: "We're having trouble connecting to the model provider.",
					...(isRetryable === undefined ? {} : { isRetryable }),
				},
				true,
			);
			const tokens = update({ case: "tokenDelta", value: create(TokenDeltaUpdateSchema, { tokens: 1 }) });
			const { result } = await run(
				serve([
					...(sawTokens ? [tokens] : []),
					stepCompleted(),
					connectEnd("resource_exhausted", "Error", [detail]),
				]),
			);
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("Cursor PROVIDER_ERROR: Provider Error");
			expect(result.errorStatus).toBe(status);
			expect(AIError.retriable(AIError.classifyMessage(result))).toBe(retriable);
		},
	);

	it("pairs and closes a server-owned call the dying stream left open", async () => {
		// A native todo block gets no synthesized placeholder, and a dangling call is stripped
		// from rebuilt transcripts. The stream dies before turnEnded, so this runs the real
		// terminal-error path, not the success-path flush.
		const paired: ToolResultMessage[] = [];
		const { eventTypes, result } = await run(serve([todoStart()]), {
			onToolResult: toolResult => void paired.push(toolResult),
		});
		expect(eventTypes.at(-1)).toBe("error");
		expect(eventTypes).toContain("toolcall_end");
		const call = result.content.find(block => block.type === "toolCall");
		expect(paired).toMatchObject([{ toolCallId: call?.id, isError: true }]);
	});

	it("aborts without emitting done when the signal fires", async () => {
		const controller = new AbortController();
		const hang = serve([helloTurn()], { open: true });
		const stream = streamFrom(await startServer(hang), { signal: controller.signal });
		const eventTypes: string[] = [];
		for await (const event of stream) {
			eventTypes.push(event.type);
			if (event.type === "text_delta") controller.abort();
		}
		expect(eventTypes[0]).toBe("start");
		expect(eventTypes.at(-1)).toBe("error");
		expect(eventTypes).not.toContain("done");
		expect((await stream.result()).stopReason).toBe("aborted");
	});

	// The Agent drains its Cursor result buffer on the terminal event, so an exec handler
	// decoded in the final chunk must settle before done/error, or its result is lost and
	// the call is stripped as dangling. The handler is released only once the server has
	// flushed the whole response and the handler is running — no wall-clock guess.
	it.each([
		{ terminal: "done", tail: turnEnded() },
		{ terminal: "error", tail: connectEnd("unavailable", "mid-exec transport failure") },
	] as const)(
		"waits for an exec handler decoded from the final chunk before $terminal",
		async ({ terminal, tail }) => {
			const responseFinished = Promise.withResolvers<void>();
			const read = blockingRead();
			const paired: string[] = [];
			const model = await startServer(stream => {
				stream.on("finish", () => responseFinished.resolve());
				serve([Buffer.concat([execRequest(), tail])])(stream);
			});
			const stream = streamFrom(model, {
				execHandlers: read.handlers,
				onToolResult: result => {
					paired.push(result.toolCallId);
					return result;
				},
			});

			const gate = (async () => {
				await Promise.all([read.started, responseFinished.promise]);
				// Let the client's `end` handler and queued continuations run first.
				await Bun.sleep(0);
				try {
					expect(stream.resultSettled).toBe(false);
					expect(paired).toEqual([]);
				} finally {
					read.release();
				}
			})();

			const eventTypes: string[] = [];
			for await (const event of stream) {
				if (event.type === terminal) expect(paired).toEqual(["call-final"]);
				eventTypes.push(event.type);
			}
			await gate;
			expect(eventTypes.at(-1)).toBe(terminal);
			if (terminal === "error") {
				expect(eventTypes).not.toContain("done");
				expect((await stream.result()).errorMessage).toContain("mid-exec transport failure");
			}
			expect(paired).toEqual(["call-final"]);
		},
	);

	it("does not hold the abort hostage to a hung exec handler", async () => {
		// Exec handlers have no cancellation contract; once the user aborts, the drain must not wait.
		const controller = new AbortController();
		const read = blockingRead("late result");
		const stream = streamFrom(await startServer(serve([execRequest()], { open: true })), {
			signal: controller.signal,
			execHandlers: read.handlers,
		});
		void read.started.then(() => controller.abort());

		const eventTypes: string[] = [];
		for await (const event of stream) eventTypes.push(event.type);
		const result = await stream.result();
		// Released only after the stream settled: reaching here proves the error did not wait.
		read.release();
		expect(eventTypes.at(-1)).toBe("error");
		expect(eventTypes).not.toContain("done");
		expect(result.stopReason).toBe("aborted");
	});
});
