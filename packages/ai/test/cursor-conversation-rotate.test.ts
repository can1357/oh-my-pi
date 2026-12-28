import { toolResult as replayedToolResult } from "./helpers/tai8";
import { assistant as replayedAssistant } from "./helpers/tai7";
import { testModel } from "./helpers/uai2";
import { afterEach, describe, expect, it } from "bun:test";
import * as http2 from "node:http2";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamCursor } from "@oh-my-pi/pi-ai/providers/cursor";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, Model, StreamOptions } from "@oh-my-pi/pi-ai/types";
import {
	AgentClientMessageSchema,
	AgentServerMessageSchema,
	ConversationStateStructureSchema,
	CursorError,
	CustomErrorDetailsSchema,
	ErrorDetailsSchema,
	InteractionUpdateSchema,
	TextDeltaUpdateSchema,
	TurnEndedUpdateSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

// #8345: a server-side per-conversation rejection (bare resource_exhausted,
// zero tokens) poisons the wire conversationId; the next attempt must rotate
// to a fresh id and succeed, instead of failing forever until /fork.

let server: http2.Http2Server | undefined;
const sessions = new Set<http2.Http2Session>();

function frameConnectMessage(data: Uint8Array, flags = 0): Buffer {
	const frame = Buffer.alloc(5 + data.length);
	frame[0] = flags;
	frame.writeUInt32BE(data.length, 1);
	frame.set(data, 5);
	return frame;
}

function textDeltaFrame(text: string): Buffer {
	const message = create(AgentServerMessageSchema, {
		message: {
			case: "interactionUpdate",
			value: create(InteractionUpdateSchema, {
				message: { case: "textDelta", value: create(TextDeltaUpdateSchema, { text }) },
			}),
		},
	});
	return frameConnectMessage(toBinary(AgentServerMessageSchema, message));
}

function turnEndedFrame(): Buffer {
	const message = create(AgentServerMessageSchema, {
		message: {
			case: "interactionUpdate",
			value: create(InteractionUpdateSchema, {
				message: { case: "turnEnded", value: create(TurnEndedUpdateSchema, {}) },
			}),
		},
	});
	return frameConnectMessage(toBinary(AgentServerMessageSchema, message));
}

/**
 * Mid-turn checkpoint echoing the request's prompt with `callId` still pending,
 * followed by the zero-token Cursor PROVIDER_ERROR end-stream seen live (#15830).
 */
function checkpointThenProviderErrorFrames(rootPromptMessagesJson: Uint8Array[], callId: string): Buffer {
	const checkpoint = create(AgentServerMessageSchema, {
		message: {
			case: "conversationCheckpointUpdate",
			value: create(ConversationStateStructureSchema, { rootPromptMessagesJson, pendingToolCalls: [callId] }),
		},
	});
	const details = create(ErrorDetailsSchema, {
		error: CursorError.ERROR_PROVIDER_ERROR,
		details: create(CustomErrorDetailsSchema, {
			title: "Provider Error",
			detail:
				"We're having trouble connecting to the model provider. This might be temporary - please try again in a moment.",
			isRetryable: false,
		}),
		isExpected: true,
	});
	const endStream = Buffer.from(
		JSON.stringify({
			error: {
				code: "resource_exhausted",
				message: "Error",
				details: [
					{
						type: "aiserver.v1.ErrorDetails",
						value: Buffer.from(toBinary(ErrorDetailsSchema, details)).toString("base64"),
					},
				],
			},
		}),
		"utf8",
	);
	return Buffer.concat([
		frameConnectMessage(toBinary(AgentServerMessageSchema, checkpoint)),
		frameConnectMessage(endStream, 0b00000010),
	]);
}

/** Decode the wire conversationId from the first client frame of a request. */
type WireRequest = {
	conversationId?: string;
	action?: string;
	pendingToolCalls: number;
	rootPromptMessagesJson: Uint8Array[];
};

function decodeRunRequest(chunk: Buffer): WireRequest | undefined {
	const msg = fromBinary(AgentClientMessageSchema, chunk.subarray(5));
	if (msg.message.case !== "runRequest") return undefined;
	const req = msg.message.value;
	return {
		conversationId: req.conversationId,
		action: req.action?.action.case,
		pendingToolCalls: req.conversationState?.pendingToolCalls?.length ?? 0,
		rootPromptMessagesJson: req.conversationState?.rootPromptMessagesJson ?? [],
	};
}

/** /retry after restart: trailing tool results, no active user message. */
function resumeContext(): Context {
	return {
		messages: [
			{ role: "user", content: "Use the read tool.", timestamp: 1 },
			replayedAssistant([{ type: "toolCall", id: "call-read", name: "read", arguments: { path: "package.json" } }], {
				api: "cursor-agent",
				provider: "cursor",
				model: "cursor-rotation-fixture",
				stopReason: "toolUse",
				timestamp: 2,
			}),
			replayedToolResult("call-read", "package contents", {
				toolName: "read",
				timestamp: 3,
			}),
		],
	};
}

/** First request ends with a bare resource_exhausted; later ones turn normally. */
/** Scripted fixture: each entry is a clean turn, rejection, or turn followed by a rejecting trailer. */
async function startScriptedServer(
	seen: WireRequest[],
	script: Array<"reject" | "ok" | "turnEndedReject" | "checkpointProviderError" | "cut">,
): Promise<string> {
	server = http2.createServer();
	server.on("session", session => {
		sessions.add(session);
		session.on("close", () => sessions.delete(session));
	});
	let requestCount = 0;
	server.on("stream", (stream: http2.ServerHttp2Stream) => {
		stream.on("data", (chunk: Buffer) => {
			const decoded = decodeRunRequest(chunk);
			if (decoded !== undefined) seen.push(decoded);
			requestCount++;
			const decision = script[Math.min(requestCount - 1, script.length - 1)] ?? "reject";
			const rejects = decision === "reject" || decision === "turnEndedReject";
			stream.respond({ ":status": 200, "content-type": "application/connect+proto" }, { waitForTrailers: rejects });
			if (rejects)
				stream.once("wantTrailers", () => {
					stream.sendTrailers({ "grpc-status": "8", "grpc-message": "resource_exhausted" });
				});
			if (decision === "checkpointProviderError") {
				stream.write(checkpointThenProviderErrorFrames(decoded?.rootPromptMessagesJson ?? [], "call-read"));
			} else if (decision === "cut" || decision === "ok") {
				stream.write(textDeltaFrame(decision === "cut" ? "partial" : "recovered"));
			}
			if (decision === "ok" || decision === "turnEndedReject") stream.write(turnEndedFrame());
			stream.end();
		});
	});

	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("expected the fixture server to bind a tcp port");
	return `http://127.0.0.1:${address.port}`;
}

async function stopServer(): Promise<void> {
	for (const session of sessions) session.destroy();
	sessions.clear();
	if (!server) return;
	const closing = server;
	server = undefined;
	const closed = Promise.withResolvers<void>();
	closing.close(error => (error ? closed.reject(error) : closed.resolve()));
	await closed.promise;
}

function makeModel(baseUrl: string): Model<"cursor-agent"> {
	return testModel("cursor-agent", "cursor", "cursor-rotation-fixture", {
		name: "Cursor rotation fixture",
		baseUrl,
		reasoning: false,
		contextWindow: 1,
		maxTokens: 1,
	});
}

const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 1 }] };

/** Drain a stream and return its terminal event (done / error). */
async function runToEnd(
	baseUrl: string,
	sessionId: string,
	ctx: Context = context,
	onPayload?: StreamOptions["onPayload"],
): Promise<{ type: "done" | "error"; message?: string; errorId?: number; errorStatus?: number }> {
	const stream = streamCursor(makeModel(baseUrl), ctx, { apiKey: "test-token", sessionId, onPayload });
	let terminal: { type: "done" | "error"; message?: string; errorId?: number; errorStatus?: number } = {
		type: "done",
	};
	for await (const event of stream) {
		if (event.type === "error") {
			terminal = {
				type: "error",
				message: event.error.errorMessage,
				errorId: event.error.errorId,
				errorStatus: event.error.errorStatus,
			};
		}
	}
	await stream.result().catch(() => {});
	return terminal;
}

afterEach(async () => {
	await stopServer();
});

describe("Cursor conversationId rotation (issue #8345)", () => {
	it.each(["reject", "turnEndedReject"] as const)(
		"keeps the rotated id when the next request ends in %s",
		async decision => {
			const seen: WireRequest[] = [];
			const baseUrl = await startScriptedServer(seen, ["reject", decision, "reject"]);
			const session = `sess-sticky-${decision}`;
			const first = await runToEnd(baseUrl, session);
			expect(first.type).toBe("error");
			expect(first.message).toMatch(/resource.?exhausted/i);
			for (let i = 0; i < 2; i++) expect((await runToEnd(baseUrl, session)).type).toBe("error");
			expect(seen).toHaveLength(3);
			const [initial, rotated, next] = seen.map(request => request.conversationId);
			expect(initial).toBe(session);
			expect(rotated).not.toBe(initial);
			expect(next).toBe(rotated);
		},
	);

	it("rotated retry resumes the same completed history on the fresh id", async () => {
		// The retry must not replay the last user message: that drops every tool
		// call and result after it, and the model restarts work it already did.
		// It resumes over the identical rebuilt history, without the cached
		// checkpoint (whose pending calls would re-poison the new id).
		const seen: WireRequest[] = [];
		const baseUrl = await startScriptedServer(seen, ["reject", "ok"]);
		const replayed: string[][] = [];
		const capture = (payload: unknown) => {
			const run = payload as { conversationState?: { rootPromptMessagesJson: Uint8Array[] } };
			replayed.push(
				(run.conversationState?.rootPromptMessagesJson ?? []).map(id => Buffer.from(id).toString("hex")),
			);
			return undefined;
		};
		const run = () => runToEnd(baseUrl, "sess-resume", resumeContext(), capture);
		expect((await run()).type).toBe("error");
		expect((await run()).type).toBe("done");

		expect(seen).toHaveLength(2);
		expect(seen[1]?.conversationId).not.toBe(seen[0]?.conversationId);
		expect(seen.map(request => request.action)).toEqual(["resumeAction", "resumeAction"]);
		expect(seen[1]?.pendingToolCalls).toBe(0);
		expect(replayed[1]).toEqual(replayed[0]);
	});

	it("re-rotates when the rotated conversation is poisoned later", async () => {
		const seen: WireRequest[] = [];
		const baseUrl = await startScriptedServer(seen, ["reject", "ok", "reject", "ok"]);

		const first = await runToEnd(baseUrl, "sess-rerotate");
		expect(first.type).toBe("error");
		const second = await runToEnd(baseUrl, "sess-rerotate");
		expect(second.type).toBe("done");
		const third = await runToEnd(baseUrl, "sess-rerotate");
		expect(third.type).toBe("error");
		const fourth = await runToEnd(baseUrl, "sess-rerotate");
		expect(fourth.type).toBe("done");

		expect(seen).toHaveLength(4);
		expect(seen[0]?.conversationId).toBe("sess-rerotate");
		expect(seen[1]?.conversationId).not.toBe(seen[0]?.conversationId);
		expect(seen[2]?.conversationId).toBe(seen[1]?.conversationId);
		expect(seen[3]?.conversationId).not.toBe(seen[1]?.conversationId);
		expect(seen[3]?.conversationId).not.toBe(seen[0]?.conversationId);
	});

	it("rotates after a zero-token PROVIDER_ERROR on a conversation cut mid-turn (#15830)", async () => {
		// The cut turn leaves a checkpoint with a pending call; the continuation
		// over the placeholder result must not resume that state on the same id.
		const seen: WireRequest[] = [];
		const baseUrl = await startScriptedServer(seen, ["checkpointProviderError", "ok"]);

		const first = await runToEnd(baseUrl, "sess-provider-error");
		expect(first.type).toBe("error");
		expect(first.message).toContain("PROVIDER_ERROR");
		expect((await runToEnd(baseUrl, "sess-provider-error", resumeContext())).type).toBe("done");

		expect(seen).toHaveLength(2);
		expect(seen[0]?.conversationId).toBe("sess-provider-error");
		expect(seen[1]?.conversationId).not.toBe("sess-provider-error");
		expect(seen[1]?.action).toBe("resumeAction");
		expect(seen[1]?.pendingToolCalls).toBe(0);
	});

	it("keeps the rotated retry alive after a cut turn hits the zero-token rejection", async () => {
		// The live chain: a cut turn ends with `Cursor stream ended before
		// turnEnded`, the automatic retry resumes the poisoned id and draws the
		// zero-token PROVIDER_ERROR, and rotation must lead to another attempt
		// instead of ending the turn.
		const seen: WireRequest[] = [];
		const baseUrl = await startScriptedServer(seen, ["cut", "checkpointProviderError", "ok"]);

		const first = await runToEnd(baseUrl, "sess-cut-rotate", resumeContext());
		expect(first.type).toBe("error");
		expect(first.message).toContain("Cursor stream ended before turnEnded");

		const second = await runToEnd(baseUrl, "sess-cut-rotate", resumeContext());
		expect(second.type).toBe("error");
		expect(second.message).toContain("PROVIDER_ERROR");
		expect(second.errorStatus).toBe(400);
		expect(AIError.retriable(second.errorId)).toBe(true);

		expect((await runToEnd(baseUrl, "sess-cut-rotate", resumeContext())).type).toBe("done");
		expect(seen).toHaveLength(3);
		expect(seen[0]?.conversationId).toBe("sess-cut-rotate");
		expect(seen[1]?.conversationId).toBe("sess-cut-rotate");
		expect(seen[2]?.conversationId).not.toBe("sess-cut-rotate");
	});

	it("keeps Cursor's verdict when the session id is minted for this one call", async () => {
		// `streamSimple` mints a session id when the caller passes none, so a
		// caller's retry would open yet another conversation, never the rotated one.
		const seen: WireRequest[] = [];
		const baseUrl = await startScriptedServer(seen, ["checkpointProviderError"]);

		const result = await streamSimple(makeModel(baseUrl), resumeContext(), { apiKey: "test-token" }).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(400);
		expect(AIError.retriable(result.errorId)).toBe(false);
		expect(seen).toHaveLength(1);
	});
});
