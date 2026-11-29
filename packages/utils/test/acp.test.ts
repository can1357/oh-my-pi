import { describe, expect, it } from "bun:test";
import {
	type Agent,
	AgentSideConnection,
	type AnyMessage,
	type Client,
	ClientSideConnection,
	ndJsonStream,
	RequestError,
	RpcConnection,
	schema,
} from "../src/acp";
import { nestedChain, nestedChainJson } from "../../ai/test/helpers/deep-nesting";

function transportPair() {
	const leftToRight = new TransformStream<Uint8Array, Uint8Array>();
	const rightToLeft = new TransformStream<Uint8Array, Uint8Array>();
	return {
		left: ndJsonStream(leftToRight.writable, rightToLeft.readable),
		right: ndJsonStream(rightToLeft.writable, leftToRight.readable),
	};
}

function rpcPair() {
	const inbound = new TransformStream<AnyMessage, AnyMessage>();
	const outbound = new TransformStream<AnyMessage, AnyMessage>();
	return {
		stream: { writable: outbound.writable, readable: inbound.readable },
		reader: outbound.readable.getReader(),
		writer: inbound.writable.getWriter(),
	};
}

function agent(prompt: Agent["prompt"]): Agent {
	return {
		initialize: ({ protocolVersion }) => ({ protocolVersion }),
		newSession: async () => ({ sessionId: "session-1" }),
		prompt,
		cancel: async () => {},
	};
}

const permission = { sessionId: "session-1", toolCall: { toolCallId: "tool-1" }, options: [] };

describe("ACP JSON-RPC transport", () => {
	it("round-trips requests, notifications, and errors", async () => {
		const pair = transportPair();
		const updates: unknown[] = [];
		const updateReceived = Promise.withResolvers<void>();
		const client: Client = {
			requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
			sessionUpdate: async update => {
				updates.push(update);
				updateReceived.resolve();
			},
		};
		const clientConnection = new ClientSideConnection(() => client, pair.left);
		const agentConnection = new AgentSideConnection(
			connection =>
				agent(async params => {
					if (params.prompt.length === 0) throw RequestError.invalidParams({ field: "prompt" });
					await connection.requestPermission(permission);
					return { stopReason: "end_turn" };
				}),
			pair.right,
		);

		await expect(clientConnection.initialize({ protocolVersion: 1, clientCapabilities: {} })).resolves.toEqual({
			protocolVersion: 1,
		});
		await agentConnection.sessionUpdate({ sessionId: "session-1", update: { sessionUpdate: "plan", entries: [] } });
		await updateReceived.promise;
		expect(updates).toHaveLength(1);
		await expect(
			clientConnection.prompt({
				sessionId: "session-1",
				prompt: [{ type: "text", text: "nested request" }],
			}),
		).resolves.toEqual({ stopReason: "end_turn" });
		await expect(clientConnection.prompt({ sessionId: "session-1", prompt: [] })).rejects.toMatchObject({
			code: -32602,
			data: { field: "prompt" },
		});
	});

	it("correlates out-of-order responses", async () => {
		const { stream, reader, writer } = rpcPair();
		const connection = new RpcConnection(stream, () => undefined);
		const first = connection.request<string>("first");
		const second = connection.request<string>("second");
		const firstMessage = await reader.read();
		const secondMessage = await reader.read();
		if (firstMessage.done || secondMessage.done || !("id" in firstMessage.value) || !("id" in secondMessage.value))
			throw new Error("Expected requests");
		await writer.write({ jsonrpc: "2.0", id: secondMessage.value.id, result: "two" });
		await writer.write({ jsonrpc: "2.0", id: firstMessage.value.id, result: "one" });
		await expect(Promise.all([first, second])).resolves.toEqual(["one", "two"]);
		reader.releaseLock();
		writer.releaseLock();
	});

	it("decodes split and batched NDJSON frames", async () => {
		const bytes = new TransformStream<Uint8Array, Uint8Array>();
		const output = new TransformStream<Uint8Array, Uint8Array>();
		const stream = ndJsonStream(output.writable, bytes.readable);
		const writer = bytes.writable.getWriter();
		const reader = stream.readable.getReader();
		await writer.write(new TextEncoder().encode('{"jsonrpc":"2.0","method":"a","par'));
		await writer.write(new TextEncoder().encode('ams":{}}\n{"jsonrpc":"2.0","method":"b"}\n'));
		expect(await reader.read()).toMatchObject({ value: { method: "a", params: {} } });
		expect(await reader.read()).toMatchObject({ value: { method: "b" } });
		writer.releaseLock();
		reader.releaseLock();
	});

	// A session update carries a tool call's arguments, which are any JSON, as deep as JSON.parse reads.
	it("writes a message nested past JSON.stringify's reach", async () => {
		const output = new TransformStream<Uint8Array, Uint8Array>();
		const stream = ndJsonStream(output.writable, new TransformStream<Uint8Array, Uint8Array>().readable);
		const writer = stream.writable.getWriter();
		const written = new Response(output.readable).text();

		await writer.write({ jsonrpc: "2.0", method: "session/update", params: { rawInput: nestedChain() } });
		await writer.close();

		expect(await written).toBe(
			`{"jsonrpc":"2.0","method":"session/update","params":{"rawInput":${nestedChainJson()}}}\n`,
		);
	});
	it("drains accepted inbound requests before resolving closed on clean EOF", async () => {
		const { stream, reader, writer } = rpcPair();
		const sessionStarted = Promise.withResolvers<void>();
		const releaseSession = Promise.withResolvers<void>();
		const connection = new RpcConnection(stream, async method => {
			if (method === "initialize") return { protocolVersion: 1 };
			if (method === "session/new") {
				sessionStarted.resolve();
				await releaseSession.promise;
				return { sessionId: "session-1" };
			}
			throw RequestError.methodNotFound(method);
		});
		await writer.write({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
		await writer.write({ jsonrpc: "2.0", id: 2, method: "session/new", params: {} });
		await sessionStarted.promise;
		await writer.close();

		expect((await reader.read()).value).toEqual({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } });

		const closedBeforeDrain = await Promise.race([
			connection.closed.then(() => true),
			Bun.sleep(0).then(() => false),
		]);
		expect(closedBeforeDrain).toBe(false);

		releaseSession.resolve();
		expect((await reader.read()).value).toEqual({ jsonrpc: "2.0", id: 2, result: { sessionId: "session-1" } });
		await connection.closed;
		reader.releaseLock();
	});

	it("still fail-fast closes on read errors without waiting for inbound handlers", async () => {
		const { stream, writer } = rpcPair();
		const started = Promise.withResolvers<void>();
		const hold = Promise.withResolvers<void>();
		const connection = new RpcConnection(stream, async () => {
			started.resolve();
			await hold.promise;
			return {};
		});
		await writer.write({ jsonrpc: "2.0", id: 1, method: "slow" });
		await started.promise;
		await writer.abort(new Error("broken pipe"));
		await connection.closed;
		hold.resolve();
	});

	it("matches the SDK error-code fixtures", () => {
		expect([
			RequestError.parseError().toErrorResponse(),
			RequestError.invalidRequest().toErrorResponse(),
			RequestError.methodNotFound("missing").toErrorResponse(),
			RequestError.invalidParams().toErrorResponse(),
			RequestError.internalError().toErrorResponse(),
			RequestError.requestCancelled().toErrorResponse(),
			RequestError.authRequired().toErrorResponse(),
			RequestError.resourceNotFound("file:///missing").toErrorResponse(),
			RequestError.sessionBusy("Agent is already processing.", { reason: "session_busy" }).toErrorResponse(),
		]).toEqual([
			{ code: -32700, message: "Parse error" },
			{ code: -32600, message: "Invalid request" },
			{ code: -32601, message: '"Method not found": missing', data: { method: "missing" } },
			{ code: -32602, message: "Invalid params" },
			{ code: -32603, message: "Internal error" },
			{ code: -32800, message: "Request cancelled" },
			{ code: -32000, message: "Authentication required" },
			{ code: -32002, message: "Resource not found: file:///missing", data: { uri: "file:///missing" } },
			{ code: -32003, message: "Agent is already processing.", data: { reason: "session_busy" } },
		]);
	});

	it("requestCancellable rejects the pending entry, notifies $/cancel_request, and ignores late responses", async () => {
		const { stream, reader, writer } = rpcPair();
		const connection = new RpcConnection(stream, async () => {
			throw RequestError.methodNotFound("unused");
		});

		const { promise, cancel } = connection.requestCancellable<{ outcome: unknown }>("session/request_permission", {
			sessionId: "session-1",
		});

		const requestFrame = await reader.read();
		expect(requestFrame.value).toMatchObject({ jsonrpc: "2.0", method: "session/request_permission" });
		const requestId = (requestFrame.value as { id: number }).id;

		cancel();

		await expect(promise).rejects.toBeInstanceOf(RequestError);
		await expect(promise).rejects.toMatchObject({ code: -32800 });

		const cancelFrame = await reader.read();
		expect(cancelFrame.value).toEqual({
			jsonrpc: "2.0",
			method: "$/cancel_request",
			params: { requestId },
		});

		await writer.write({
			jsonrpc: "2.0",
			id: requestId,
			result: { outcome: { outcome: "selected", optionId: "x" } },
		});
		await Bun.sleep(0);
		expect(connection.signal.aborted).toBe(false);

		cancel();
		await Bun.sleep(0);
		await connection.close();
		reader.releaseLock();
		writer.releaseLock();
	});

	it("requestPermissionWithCancel ends the client's inbound handler via its abort signal", async () => {
		// Cancelling a permission dialog must release the handler so EOF can drain.
		const pair = transportPair();
		const handlerStarted = Promise.withResolvers<void>();
		const handlerEnded = Promise.withResolvers<void>();
		let handlerSignal: AbortSignal | undefined;
		const client: Client = {
			requestPermission(_params, options) {
				handlerSignal = options?.signal;
				handlerStarted.resolve();
				const gate = Promise.withResolvers<void>();
				if (options?.signal?.aborted) gate.resolve();
				else options?.signal?.addEventListener("abort", () => gate.resolve(), { once: true });
				return gate.promise.then(() => {
					handlerEnded.resolve();
					return { outcome: { outcome: "cancelled" as const } };
				});
			},
			sessionUpdate: async () => {},
		};
		new ClientSideConnection(() => client, pair.left);
		const connection = new AgentSideConnection(() => agent(async () => ({ stopReason: "end_turn" })), pair.right);
		const { promise, cancel } = connection.requestPermissionWithCancel(permission);
		await handlerStarted.promise;
		expect(handlerSignal).toBeDefined();

		cancel();
		await handlerEnded.promise;

		await expect(promise).rejects.toBeInstanceOf(RequestError);
		await expect(promise).rejects.toMatchObject({ code: -32800 });
	});

	it("answers a peer $/cancel_request with -32800 on the wire when the dispatcher honors cancellation", async () => {
		// ACP still requires a wire response for cancelled inbound requests.
		const { stream, reader, writer } = rpcPair();
		const handlerAborted = Promise.withResolvers<void>();
		const connection = new RpcConnection(
			stream,
			async (_method: string, _params: unknown, _notification: boolean, signal?: AbortSignal) => {
				signal?.addEventListener("abort", () => handlerAborted.resolve(), { once: true });
				await handlerAborted.promise;
				return {};
			},
			{ honorsInboundCancellation: true },
		);
		await writer.write({ jsonrpc: "2.0", id: 41, method: "session/request_permission" });
		await writer.write({
			jsonrpc: "2.0",
			method: "$/cancel_request",
			params: { requestId: 41 },
		});
		expect((await reader.read()).value).toMatchObject({ id: 41, error: { code: -32800 } });
		await handlerAborted.promise;
		await connection.close();
		writer.releaseLock();
		reader.releaseLock();
	});

	it("keeps an agent request running and answers with its real result after a peer $/cancel_request", async () => {
		// Prompts cancel through session/cancel, not through request cancellation.
		const { stream, reader, writer } = rpcPair();
		const finishPrompt = Promise.withResolvers<void>();
		const promptStarted = Promise.withResolvers<void>();
		new AgentSideConnection(
			() =>
				agent(async () => {
					promptStarted.resolve();
					await finishPrompt.promise;
					return { stopReason: "end_turn" };
				}),
			stream,
		);
		await writer.write({
			jsonrpc: "2.0",
			id: 7,
			method: "session/prompt",
			params: { sessionId: "session-1", prompt: [{ type: "text", text: "hi" }] },
		});
		await promptStarted.promise;
		await writer.write({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 7 } });
		finishPrompt.resolve();
		const response = (await reader.read()).value;
		expect(response).toEqual({ jsonrpc: "2.0", id: 7, result: { stopReason: "end_turn" } });
		writer.releaseLock();
		reader.releaseLock();
	});
});

it.each([
	[schema.zNewSessionResponse, { sessionId: "s" }, { sessionId: 4 }],
	[schema.zPromptResponse, { stopReason: "end_turn" }, { stopReason: "done" }],
	[
		schema.zSessionNotification,
		{ sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
		{ sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text" } } },
	],
] as const)("validates protocol vector %#", (validator, valid, malformed) => {
	expect(validator.safeParse(valid).success).toBe(true);
	expect(validator.safeParse(malformed).success).toBe(false);
});
