import { describe, expect, it } from "bun:test";
import { hashAuthGatewayToken } from "@oh-my-pi/pi-ai/auth-gateway";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { startGateway, startMockGateway } from "./helpers/tai7";

const chat = (extra: object = {}) => ({
	model: "mock/header-model",
	messages: [{ role: "user", content: "hi" }],
	...extra,
});
const boot = () => startMockGateway({ provider: "openrouter", id: "mock/header-model" });

describe("auth-gateway diagnostic response headers", () => {
	it("non-streaming responses carry cost, model id, request id, and duration", async () => {
		await using gw = await boot();
		gw.mock.push({
			content: ["hello"],
			usage: { input: 10, output: 5, totalTokens: 15, cost: { input: 0.001, output: 0.0002, total: 0.0012 } },
		});
		const res = await gw.post("/v1/chat/completions", chat({ stream: false }));
		expect(res.status).toBe(200);
		expect(res.headers.get("x-litellm-response-cost")).toBe("0.0012");
		expect(res.headers.get("x-litellm-model-id")).toBe("mock/header-model");
		const duration = res.headers.get("x-litellm-response-duration-ms");
		expect(Number(duration)).toBeGreaterThanOrEqual(0);
		expect(res.headers.get("openai-processing-ms")).toBe(duration);
		const requestId = res.headers.get("x-request-id");
		expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
		expect(res.headers.get("request-id")).toBe(requestId);
	});

	it("streaming responses carry the model and request ids but no cost (unknown at header time)", async () => {
		await using gw = await boot();
		gw.mock.push({ content: ["hello"] });
		const res = await gw.post("/v1/chat/completions", chat({ stream: true }));
		expect(res.status).toBe(200);
		expect(res.headers.get("x-litellm-model-id")).toBe("mock/header-model");
		expect(res.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
		expect(res.headers.get("x-litellm-response-cost")).toBeNull();
		await res.text();
	});

	it.each([
		["the provider's wait in whole seconds", { "retry-after-ms": "90500" }, "91"],
		["no Retry-After when the provider gave no wait", { "x-should-retry": "false" }, null],
	])("a rate-limited turn carries %s", async (_case, headers, expected) => {
		await using gw = await startGateway({
			keys: { openai: "test-key" },
			models: [getBundledModel("openai", "gpt-4o-mini")],
			upstream: () => Response.json({ error: { message: "Rate limit reached" } }, { status: 429, headers }),
		});
		const res = await gw.post("/v1/chat/completions", chat({ model: "gpt-4o-mini", stream: false }));
		expect(res.status).toBe(429);
		expect(res.headers.get("retry-after")).toBe(expected);
	});

	it("answers an exhausted pool with the wait of the first account the caller may use to free up", async () => {
		const waitMs: Record<string, number> = { "access-a": 3_600_000, "access-b": 10_800_000 };
		const bound = (id: string) => ({
			name: `only-${id}`,
			tokenSha256: hashAuthGatewayToken(`token-${id}`),
			accounts: { openrouter: [`account:acc-${id}`] },
		});
		await using gw = await startMockGateway(
			{
				provider: "openrouter",
				id: "mock/header-model",
				handler: (_context, options) => {
					const wait = waitMs[String(options?.apiKey)];
					throw new ProviderHttpError(`usage limit reached retry-after-ms=${wait}`, 429);
				},
			},
			{ keys: {}, clients: [bound("a"), bound("b")] },
		);
		await gw.storage.credentials.set(
			"openrouter",
			["a", "b"].map(id => ({
				type: "oauth" as const,
				access: `access-${id}`,
				refresh: `refresh-${id}`,
				expires: Date.now() + 3_600_000,
				accountId: `acc-${id}`,
			})),
		);
		const retryAfter = async (token?: string) => {
			const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
			const res = await gw.post("/v1/chat/completions", chat({ stream: false }), headers);
			expect(res.status).toBe(429);
			return Number(res.headers.get("retry-after"));
		};
		expect(await retryAfter("token-a")).toBe(3600);
		// Account b refuses last, but a frees two hours sooner.
		const pool = await retryAfter();
		expect(pool).toBeGreaterThan(3500);
		expect(pool).toBeLessThanOrEqual(3600);
		expect(await retryAfter("token-b")).toBe(10800);
		expect(gw.mock.calls.map(call => call.options?.apiKey)).toEqual(["access-a", "access-b", "access-b"]);
	});

	const wait = new Headers({ "retry-after": "120" });
	it.each([
		["a 429", new ProviderHttpError("slow down", 429, { headers: wait }), 429, "120"],
		["a 503", new ProviderHttpError("slow down", 503, { headers: wait }), 503, null],
		[
			"a 429 beside request text naming another wait",
			{ status: 429, headers: wait, request: { prompt: "try again in 6h" } },
			429,
			"120",
		],
	])("%s thrown by the provider stream answers with its own wait", async (_case, error, status, expected) => {
		await using gw = await startMockGateway({
			provider: "openrouter",
			id: "mock/header-model",
			handler: () => {
				throw error;
			},
		});
		const res = await gw.post("/v1/chat/completions", chat({ stream: false }));
		expect(res.status).toBe(status);
		expect(res.headers.get("retry-after")).toBe(expected);
	});

	it("marks client-declared tools for execution outside the gateway", async () => {
		await using gw = await boot();
		gw.mock.push({ content: ["ok"] });
		const tools = [{ type: "function", function: { name: "send_message", parameters: { type: "object" } } }];
		expect((await gw.post("/v1/chat/completions", chat({ tools, stream: false }))).status).toBe(200);
		expect(gw.mock.calls[0]?.options?.cursorExternalToolExecutor).toBe(true);
	});
});
