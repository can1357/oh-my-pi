import { expect, it } from "bun:test";
import * as http2 from "node:http2";
import { streamCursor } from "@oh-my-pi/pi-ai/providers/cursor";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import {
	AgentClientMessageSchema,
	type AgentRunRequest,
	type AgentServerMessage,
	AgentServerMessageSchema,
	ConversationStateStructureSchema,
	ConversationTokenDetailsSchema,
	ExecServerMessageSchema,
	type InteractionUpdate,
	InteractionUpdateSchema,
	ReadArgsSchema,
	TextDeltaUpdateSchema,
	TurnEndedUpdateSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { testModel, toolResultMessage } from "./helpers/uai2";

function frameConnectMessage(data: Uint8Array): Buffer {
	const frame = Buffer.alloc(5 + data.length);
	frame.writeUInt32BE(data.length, 1);
	frame.set(data, 5);
	return frame;
}

const serverFrame = (init: Partial<AgentServerMessage>) =>
	frameConnectMessage(toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, init)));
const interactionFrame = (message: InteractionUpdate["message"]) =>
	serverFrame({ message: { case: "interactionUpdate", value: create(InteractionUpdateSchema, { message }) } });
const textDeltaFrame = (text: string) =>
	interactionFrame({ case: "textDelta", value: create(TextDeltaUpdateSchema, { text }) });
const turnEndedFrame = () => interactionFrame({ case: "turnEnded", value: create(TurnEndedUpdateSchema, {}) });

// Server-owned blob ids for the partial turn: nothing `context.messages` could rebuild.
const checkpointRootPrompt = [Uint8Array.of(0xc0, 0xff, 0xee, 1)];
const checkpointTurns = [Uint8Array.of(0xc0, 0xff, 0xee, 2), Uint8Array.of(0xc0, 0xff, 0xee, 3)];

function checkpointFrame(): Buffer {
	return serverFrame({
		message: {
			case: "conversationCheckpointUpdate",
			value: create(ConversationStateStructureSchema, {
				rootPromptMessagesJson: checkpointRootPrompt,
				turns: checkpointTurns,
				tokenDetails: create(ConversationTokenDetailsSchema, { usedTokens: 42 }),
			}),
		},
	});
}

function decodeRunRequest(chunk: Buffer): AgentRunRequest | undefined {
	const length = chunk.readUInt32BE(1);
	const message = fromBinary(AgentClientMessageSchema, chunk.subarray(5, 5 + length));
	return message.message.case === "runRequest" ? message.message.value : undefined;
}

function makeModel(baseUrl: string): Model<"cursor-agent"> {
	return testModel("cursor-agent", "cursor", "cursor-checkpoint-retry-fixture", {
		baseUrl,
		reasoning: false,
		contextWindow: 1,
		maxTokens: 1,
	});
}

const context: Context = { messages: [{ role: "user", content: "retry", timestamp: 1 }] };

/** HTTP/2 fixture server; `run` receives a cursor model pointed at it, and the server is torn down after. */
async function withServer<T>(
	onStream: (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => void,
	run: (model: Model<"cursor-agent">) => Promise<T>,
): Promise<T> {
	const sessions = new Set<http2.Http2Session>();
	const server = http2.createServer();
	server.on("session", session => {
		sessions.add(session);
		session.on("close", () => sessions.delete(session));
	});
	server.on("stream", onStream);
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("expected HTTP/2 fixture server address");
	try {
		return await run(makeModel(`http://127.0.0.1:${address.port}`));
	} finally {
		for (const session of sessions) session.destroy();
		server.close();
	}
}

it("resumes from the latest replay-safe checkpoint after an incomplete stream", async () => {
	const requestIds: string[] = [];
	const originalRequestIds: string[] = [];
	const runRequests: (AgentRunRequest | undefined)[] = [];
	const delays: number[] = [];
	let startEvents = 0;
	const result = await withServer(
		(providerStream, headers) => {
			requestIds.push(String(headers["x-request-id"] ?? ""));
			originalRequestIds.push(String(headers["x-original-request-id"] ?? ""));
			const first = requestIds.length === 1;
			providerStream.once("data", (chunk: Buffer) => {
				runRequests.push(decodeRunRequest(chunk));
				providerStream.respond({ ":status": 200, "content-type": "application/connect+proto" });
				providerStream.end(
					Buffer.concat(
						first ? [textDeltaFrame("before"), checkpointFrame()] : [textDeltaFrame(" after"), turnEndedFrame()],
					),
				);
			});
		},
		async model => {
			const response = streamCursor(model, context, {
				apiKey: "test-token",
				providerRetryWait: async delayMs => {
					delays.push(delayMs);
				},
			});
			for await (const event of response) if (event.type === "start") startEvents++;
			return response.result();
		},
	);

	expect(requestIds).toHaveLength(2);
	expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "before after" })]);
	expect(runRequests.map(request => request?.action?.action.case)).toEqual(["userMessageAction", "resumeAction"]);
	// The first request rebuilds history from `context`, which never matches
	// the checkpoint; the resume sends the checkpoint's partial turn verbatim.
	expect(runRequests[0]?.conversationState?.turns).not.toEqual(checkpointTurns);
	expect(runRequests[1]?.conversationState?.turns).toEqual(checkpointTurns);
	expect(runRequests[1]?.conversationState?.rootPromptMessagesJson).toEqual(checkpointRootPrompt);
	expect(delays).toEqual([500]);
	expect(startEvents).toBe(1);
	expect(originalRequestIds).toEqual(["", requestIds[0]]);
});

function execReadFrame(): Buffer {
	return serverFrame({
		message: {
			case: "execServerMessage",
			value: create(ExecServerMessageSchema, {
				id: 1,
				execId: "exec-stale",
				message: {
					case: "readArgs",
					value: create(ReadArgsSchema, { path: "/tmp/stale", toolCallId: "call-stale" }),
				},
			}),
		},
	});
}

function decodeClientCases(buffer: Buffer): string[] {
	const cases: string[] = [];
	let offset = 0;
	while (buffer.length - offset >= 5) {
		const length = buffer.readUInt32BE(offset + 1);
		if (buffer.length - offset < 5 + length) break;
		const message = fromBinary(AgentClientMessageSchema, buffer.subarray(offset + 5, offset + 5 + length));
		cases.push(message.message.case ?? "");
		offset += 5 + length;
	}
	return cases;
}

/**
 * Attempt one: exec → checkpoint with the call still pending → drop without an
 * end frame. `dropAfterResult` waits for the client's exec result before the
 * drop; otherwise the drop lands while the handler is still running.
 * Any later attempt re-issues the same exec, as Cursor does on resume.
 */
async function runStaleCheckpointScenario(dropAfterResult: boolean) {
	let requestCount = 0;
	let handlerRuns = 0;
	const dropped = Promise.withResolvers<void>();
	const result = await withServer(
		providerStream => {
			const attempt = ++requestCount;
			let received = Buffer.alloc(0);
			let responded = false;
			providerStream.on("data", (chunk: Buffer) => {
				received = Buffer.concat([received, chunk]);
				const cases = decodeClientCases(received);
				if (!responded && cases.includes("runRequest")) {
					responded = true;
					providerStream.respond({ ":status": 200, "content-type": "application/connect+proto" });
					if (attempt > 1) {
						providerStream.end(Buffer.concat([execReadFrame(), turnEndedFrame()]));
						return;
					}
					providerStream.write(Buffer.concat([execReadFrame(), checkpointFrame()]));
					if (!dropAfterResult) providerStream.end(() => dropped.resolve());
					return;
				}
				if (attempt === 1 && dropAfterResult && cases.includes("execClientMessage") && !providerStream.closed) {
					providerStream.end(() => dropped.resolve());
				}
			});
		},
		async model => {
			const response = streamCursor(model, context, {
				apiKey: "test-token",
				providerRetryWait: async () => {},
				execHandlers: {
					async read() {
						handlerRuns++;
						if (!dropAfterResult && handlerRuns === 1) {
							await dropped.promise;
							// Real-socket gap: the client exposes no signal for "drop observed". Too short only
							// degrades this into the result-before-drop case, which must pass as well.
							await Bun.sleep(50);
						}
						return toolResultMessage("call-stale", "file body");
					},
				},
			});
			for await (const _event of response) {
				// drain to completion
			}
			return response.result();
		},
	);
	return { requestCount, handlerRuns, result };
}

it.each([
	["predates the client's exec result", true],
	["arrives while the exec handler is still running at the drop", false],
])("does not resume from a checkpoint that %s", async (_label, dropAfterResult) => {
	const { requestCount, handlerRuns, result } = await runStaleCheckpointScenario(dropAfterResult);
	expect(handlerRuns).toBe(1);
	expect(requestCount).toBe(1);
	expect(result.stopReason).toBe("error");
});

it("keeps the tool-call markup refusal when the retry resumes the turn (issue 8495)", async () => {
	let requestCount = 0;
	await withServer(
		providerStream => {
			requestCount++;
			let handled = false;
			providerStream.on("data", () => {
				if (handled) return;
				handled = true;
				providerStream.respond({ ":status": 200, "content-type": "application/connect+proto" });
				if (requestCount === 1) {
					// The markup, a fresh checkpoint, then a cut before turnEnded.
					providerStream.end(
						Buffer.concat([textDeltaFrame('<|open|>toolscall tool="Shell" index="1"<|sep|>'), checkpointFrame()]),
					);
					return;
				}
				providerStream.end(Buffer.concat([textDeltaFrame(" after"), turnEndedFrame()]));
			});
		},
		async model => {
			const response = streamCursor(model, context, {
				apiKey: "test-token",
				providerRetryWait: async () => {},
			});
			const eventTypes: string[] = [];
			for await (const event of response) eventTypes.push(event.type);
			const result = await response.result();
			const storedText = result.content.map(block => (block.type === "text" ? block.text : "")).join("");

			expect(requestCount).toBe(2);
			expect(eventTypes).not.toContain("done");
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("tool-call markup");
			expect(storedText).not.toContain(" after");
		},
	);
});
