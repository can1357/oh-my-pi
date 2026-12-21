import { afterEach, describe, expect, it } from "bun:test";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createAuthGatewayRouter, serveAuthGatewayStdio } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";

/** Serves `lines` through `route`; the parsed output lines. */
async function serve(lines: string[], route: (req: Request) => Promise<Response>): Promise<unknown[]> {
	const output: unknown[] = [];
	await serveAuthGatewayStdio({
		input: new Response(`${lines.join("\n")}\n`).body!,
		write: line => output.push(JSON.parse(line)),
		route,
		version: "test",
	});
	return output;
}

/** Serves chat requests for `models` through a gateway router; the parsed output lines. */
async function serveChat(models: Record<string, Model<Api>>, keys: Record<string, string>): Promise<unknown[]> {
	registerMockApi();
	const storage = await AuthStorage.create(":memory:");
	for (const provider in keys) storage.keys.setRuntime(provider, keys[provider]);
	const router = createAuthGatewayRouter({ storage, resolveModel: id => models[id] });
	try {
		const requests = Object.keys(models).map((model, id) =>
			JSON.stringify({
				id,
				path: "/v1/chat/completions",
				body: { model, messages: [{ role: "user", content: "hi" }] },
			}),
		);
		return await serve(requests, req => router.route(req, "test"));
	} finally {
		router.close();
		storage.close();
	}
}

afterEach(() => {
	clearCustomApis();
});

describe("auth-gateway stdio transport", () => {
	it.each(["zstd", "gzip"])(
		"takes %s Spotlight bytes in a base64 frame and rejects malformed base64",
		async encoding => {
			const json = Buffer.from(JSON.stringify({ items: ["🔭星".repeat(190_000)] }));
			const bytes = encoding === "zstd" ? await Bun.zstdCompress(json) : Bun.gzipSync(json);
			const frame = { id: 1, path: "/v1/spotlight", encoding: `${encoding}+base64` };
			const output = await serve(
				[JSON.stringify({ ...frame, body: bytes.toBase64() }), JSON.stringify({ ...frame, id: 2, body: "%%%" })],
				async req => {
					expect(req.headers.get("content-encoding")).toBe(encoding);
					expect(req.headers.get("content-type")).toBe("application/json");
					expect(Buffer.compare(await req.bytes(), bytes)).toBe(0);
					return Response.json({ ranked: true });
				},
			);
			expect(output).toContainEqual({ id: 1, status: 200, body: { ranked: true } });
			expect(output).toContainEqual({ id: 2, status: 400, body: { error: expect.any(Object) } });
		},
	);

	it("answers a chat request line through the gateway routes", async () => {
		const mock = createMockModel({
			provider: "openrouter",
			id: "mock/stdio-model",
			responses: [{ content: ["hello"] }],
		});
		const output = await serveChat({ "mock/stdio-model": mock }, { openrouter: "test-key" });
		expect(output).toMatchObject([
			{ ready: true, version: "test" },
			{
				id: 0,
				status: 200,
				body: { object: "chat.completion", choices: [{ message: { role: "assistant", content: "hello" } }] },
			},
		]);
	});

	it("serves Apple chat without a stored credential while rejecting credential-required providers", async () => {
		const apple = createMockModel({ provider: "apple", id: "on-device", responses: [{ content: ["ok"] }] });
		// Unregistered provider: no env-var fallback, so a host `~/.env` key cannot satisfy it.
		const required = createMockModel({ provider: "keyed-test", id: "missing-key" });
		const output = await serveChat({ "apple/on-device": apple, "keyed-test/missing-key": required }, {});
		expect(output).toContainEqual(
			expect.objectContaining({
				id: 0,
				status: 200,
				body: expect.objectContaining({
					choices: [expect.objectContaining({ message: expect.objectContaining({ content: "ok" }) })],
				}),
			}),
		);
		expect(output).toContainEqual(
			expect.objectContaining({
				id: 1,
				status: 401,
				body: { error: expect.objectContaining({ type: "authentication_error" }) },
			}),
		);
	});

	it("answers in completion order by id, rejects malformed lines and waits for requests in flight", async () => {
		const fastAnswered = Promise.withResolvers<void>();
		const route = async (req: Request): Promise<Response> => {
			if (new URL(req.url).pathname === "/slow") {
				await fastAnswered.promise;
				return Response.json({ echoed: await req.json() });
			}
			queueMicrotask(() => fastAnswered.resolve());
			return new Response(new Uint8Array([0xff, 0x00, 0x7f]), { headers: { "content-type": "audio/mpeg" } });
		};
		const output = await serve(
			[
				JSON.stringify({ id: 1, path: "/slow", body: { n: 1 } }),
				"{not json",
				JSON.stringify({ id: 2, path: "relative" }),
				JSON.stringify({ id: 3, path: "/fast" }),
			],
			route,
		);
		const invalid = { error: expect.objectContaining({ type: "invalid_request_error" }) };
		expect(output.slice(1)).toEqual([
			{ id: null, status: 400, body: invalid },
			{ id: 2, status: 400, body: invalid },
			{ id: 3, status: 200, body: "/wB/", encoding: "base64" },
			{ id: 1, status: 200, body: { echoed: { n: 1 } } },
		]);
	});
});
