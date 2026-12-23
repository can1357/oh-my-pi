import { describe, expect, test } from "bun:test";
import { type RpcAgentProcess, RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";

interface Request {
	id: string;
	type: string;
	captureId?: string;
	data?: string;
}

async function startClient() {
	const exited = Promise.withResolvers<number>();
	const requests: Request[] = [];
	const encoder = new TextEncoder();
	let output!: ReadableStreamDefaultController<Uint8Array>;
	const emit = (frame: unknown) => output.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
	const proc: RpcAgentProcess = {
		stdin: {
			write(data) {
				requests.push(JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as Request);
				return 0;
			},
		},
		stdout: new ReadableStream<Uint8Array>({
			start(controller) {
				output = controller;
				emit({ type: "ready" });
			},
		}),
		peekStderr: () => "",
		kill: () => exited.resolve(0),
		exited: exited.promise,
	};
	const client = new RpcClient({ spawn: () => proc });
	await client.start();
	const reply = (request: Request, data?: unknown) =>
		emit({ type: "response", id: request.id, command: request.type, success: true, data });
	return { client, requests, emit, reply };
}

// Only scale timers while issuing a request; restore the global before awaiting anything.
function withScaledDeadline<T>(send: () => T): T {
	const original = globalThis.setTimeout;
	globalThis.setTimeout = ((callback: () => void, delay?: number) =>
		original(callback, (delay ?? 0) / 300)) as typeof setTimeout;
	try {
		return send();
	} finally {
		globalThis.setTimeout = original;
	}
}

describe("RpcClient dictation deadlines", () => {
	test.each([
		["cold start", (client: RpcClient) => client.dictationStart("cold-model"), "dictation_start", undefined],
		["slow flush", (client: RpcClient) => client.dictationStop(), "dictation_stop", { text: "completed draft" }],
	])("%s can finish after an ordinary request has timed out", async (_, send, type, data) => {
		const { client, requests, reply } = await startClient();
		using _client = client;
		let settled = false;
		const pending = withScaledDeadline(() => send(client));
		void pending
			.finally(() => {
				settled = true;
			})
			.catch(() => {});
		await expect(withScaledDeadline(() => client.getState())).rejects.toThrow(
			"Timeout waiting for response to get_state",
		);
		expect(settled).toBe(false);
		expect(requests[0].type).toBe(type);
		reply(requests[0], data);
		await expect(pending).resolves.toEqual(data);
	});

	test("client source and PCM frames are sent on the wire", async () => {
		const { client, requests, reply } = await startClient();
		using _client = client;
		const start = client.dictationStartClient("client-cap");
		expect(requests[0]).toMatchObject({ type: "dictation_start_client", captureId: "client-cap" });
		reply(requests[0]);
		await expect(start).resolves.toBeUndefined();
		const audio = client.dictationAudio("client-cap", Uint8Array.from([0, 128, 255, 0]));
		expect(requests[1]).toMatchObject({ type: "dictation_audio", captureId: "client-cap", data: "AID/AA==" });
		reply(requests[1]);
		await expect(audio).resolves.toBeUndefined();
	});

	test("client-source start fails closed against a server without the command", async () => {
		const { client, requests, emit } = await startClient();
		using _client = client;
		const start = client.dictationStartClient("old-server");
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({ type: "dictation_start_client", captureId: "old-server" });
		emit({
			type: "response",
			id: requests[0].id,
			command: "dictation_start_client",
			success: false,
			error: "Unknown command: dictation_start_client",
		});
		await expect(start).rejects.toThrow("Unknown command: dictation_start_client");
		expect(requests.some(request => request.type === "dictation_start")).toBe(false);
	});

	test("start caller deadline rejects explicitly and can be followed by a stop", async () => {
		const { client, requests, reply } = await startClient();
		using _client = client;
		const start = withScaledDeadline(() => client.dictationStart("short-deadline", 6_000));
		await expect(start).rejects.toThrow("Timeout waiting for response to dictation_start");
		expect(requests[0]).toMatchObject({ type: "dictation_start", captureId: "short-deadline" });
		const stop = client.dictationStop();
		expect(requests[1].type).toBe("dictation_stop");
		reply(requests[1], { text: "" });
		await expect(stop).resolves.toEqual({ text: "" });
	});

	test("stop caller timeout rejects without losing the later terminal transcript", async () => {
		const { client, requests, emit, reply } = await startClient();
		using _client = client;
		const terminal = Promise.withResolvers<string>();
		client.onDictation(frame => {
			if (frame.type === "dictation_end") terminal.resolve(frame.text);
		});
		await expect(withScaledDeadline(() => client.dictationStop(6_000))).rejects.toThrow(
			"Timeout waiting for response to dictation_stop",
		);
		emit({ type: "dictation_end", captureId: "slow-flush", text: "completed draft" });
		reply(requests[0], { text: "completed draft" });
		await expect(terminal.promise).resolves.toBe("completed draft");
	});
});
