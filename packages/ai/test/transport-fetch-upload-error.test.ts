import { afterEach, describe, expect, it } from "bun:test";
import * as net from "node:net";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

let server: net.Server | undefined;

afterEach(() => {
	server?.close();
	server = undefined;
});

function testModel(provider: string, api: Api): Model<Api> {
	return buildModel({
		id: "upload-test",
		name: "upload-test",
		api,
		provider,
		baseUrl: "http://127.0.0.1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1,
		maxTokens: 1,
	});
}

/** Server that answers the first bytes of a request with `reply`, then drops the connection. */
async function droppingServer(reply: string): Promise<string> {
	const listener = net.createServer(socket => {
		socket.on("error", () => {});
		socket.once("data", () => {
			if (reply) socket.write(reply, () => socket.destroy());
			else socket.destroy();
		});
	});
	server = listener;
	const listening = Promise.withResolvers<void>();
	listener.once("error", listening.reject);
	listener.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	return `http://127.0.0.1:${(listener.address() as net.AddressInfo).port}`;
}

describe("transportFetch on a dropped connection", () => {
	it.each([
		["openai", "openai-responses"],
		// First-party Anthropic's own transport hands a plain-http URL to Bun's fetch.
		["anthropic", "anthropic-messages"],
	] as const)("names the elapsed time and body size when %s sends no response", async (provider, api) => {
		const origin = await droppingServer("");
		const fetch = transportFetch(testModel(provider, api), undefined);
		// Two bytes per character on the wire.
		const error = await fetch(`${origin}/v1`, { method: "POST", headers: {}, body: "é".repeat(512 * 1024) }).catch(
			(error: unknown) => error,
		);

		expect((error as Error).message).toMatch(
			/^connection lost after [\w.]+, 1\.0MB request body, no response received \(ECONNRESET\)$/,
		);
	});

	it("keeps Bun's error for a drop after the response headers", async () => {
		const origin = await droppingServer("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\npartial");
		const fetch = transportFetch(testModel("openai", "openai-responses"), undefined);
		const response = await fetch(`${origin}/v1`, { method: "POST", body: "{}" });
		const error = await response.text().catch((error: unknown) => error);

		expect(response.status).toBe(200);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(AIError.ConnectionLostBeforeResponseError);
	});

	it("classifies like the socket close it rewords when a figure looks like an HTTP status", () => {
		const cause = Object.assign(new Error("The socket connection was closed unexpectedly"), { code: "ECONNRESET" });
		const error = new AIError.ConnectionLostBeforeResponseError(cause, {
			bodyBytes: 403 * 1024,
			bodySent: undefined,
			elapsedMs: 429,
		});

		expect(AIError.classify(error)).toBe(AIError.classify(cause));
		expect(AIError.parseRateLimitReason(error.message)).toBe(AIError.parseRateLimitReason(cause.message));
	});
});
