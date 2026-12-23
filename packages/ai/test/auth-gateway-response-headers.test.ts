import { describe, expect, it } from "bun:test";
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

	it.each([
		[429, "120"],
		[503, null],
	])("a %i the provider stream throws with a wait answers Retry-After %p", async (status, expected) => {
		await using gw = await startMockGateway({
			provider: "openrouter",
			id: "mock/header-model",
			handler: () => {
				throw new ProviderHttpError("slow down", status, { headers: new Headers({ "retry-after": "120" }) });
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
