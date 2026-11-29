import { describe, expect, it } from "bun:test";
import {
	type AnthropicClientOptionsArgs,
	type AnthropicOptions,
	buildAnthropicClientOptions,
	streamAnthropic,
} from "@oh-my-pi/pi-ai/providers/anthropic";
import type { Context, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildAnthropicUrl } from "@oh-my-pi/pi-ai/utils/anthropic-auth";
import { COPILOT_API_HEADERS } from "@oh-my-pi/pi-catalog/wire/github-copilot";
import { captureFetch, copilotModel } from "./helpers/tai10-copilot";

const TOKEN = "ghu_test_token_12345";
const ENTERPRISE_KEY = JSON.stringify({ token: TOKEN, enterpriseUrl: "ghe.example.com" });

function anthropicModel(spec: Partial<ModelSpec<"anthropic-messages">> = {}): Model<"anthropic-messages"> {
	return copilotModel({ id: "claude-sonnet-4", api: "anthropic-messages", reasoning: true, ...spec });
}

const testContext: Context = {
	messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
};

function clientOptions(overrides: Partial<AnthropicClientOptionsArgs> = {}) {
	return buildAnthropicClientOptions({
		model: anthropicModel(),
		apiKey: "ghu_test",
		extraBetas: [],
		stream: true,
		dynamicHeaders: {},
		...overrides,
	});
}

/** Every value stored under the lowercase `name`, matching keys case-insensitively. */
function headerValues(headers: Record<string, string>, name: string): string[] {
	const values: string[] = [];
	for (const key in headers) if (key.toLowerCase() === name) values.push(headers[key]);
	return values;
}

/** Sends one request that the server rejects with 401 and returns what went on the wire. */
async function sendRejected(model: Model<"anthropic-messages">, options: AnthropicOptions) {
	const { fetch, requests } = captureFetch();
	expect((await streamAnthropic(model, testContext, { ...options, fetch }).result()).stopReason).toBe("error");
	return requests[0]!;
}

describe("Anthropic Copilot auth config", () => {
	it("authenticates Copilot with a bearer header, Copilot betas, and JSON headers", () => {
		const options = clientOptions({
			apiKey: TOKEN,
			extraBetas: ["interleaved-thinking-2025-05-14"],
			dynamicHeaders: { "X-Initiator": "user", "Openai-Intent": "conversation-agent" },
		});

		expect(options.apiKey).toBeNull();
		expect(options.isOAuthToken).toBe(false);
		expect(options.defaultHeaders.Authorization).toBe(`Bearer ${TOKEN}`);
		expect(options.defaultHeaders["anthropic-beta"]).toContain("interleaved-thinking-2025-05-14");
		expect(options.defaultHeaders["anthropic-beta"]).not.toContain("fine-grained-tool-streaming");
		// Bun does not default Content-Type for string bodies with a plain headers object.
		expect(options.defaultHeaders["Content-Type"]).toBe("application/json");
		expect(options.defaultHeaders["anthropic-version"]).toBe("2023-06-01");
	});

	it("unwraps structured Copilot credentials before setting Authorization", () => {
		const options = clientOptions({ apiKey: ENTERPRISE_KEY });
		expect(options.apiKey).toBeNull();
		expect(options.defaultHeaders.Authorization).toBe(`Bearer ${TOKEN}`);
	});

	it.each([
		["OpenCode Go", { id: "qwen3.7-max", provider: "opencode-go", baseUrl: "https://opencode.ai/zen/go" }],
		["OpenCode Zen", { id: "claude-haiku-4-5", provider: "opencode-zen", baseUrl: "https://opencode.ai/zen/v1" }],
	])("sends %s requests with X-Api-Key and no bearer", async (_name, spec) => {
		const { headers } = await sendRejected(anthropicModel({ ...spec, headers: undefined }), { apiKey: "sk-test" });
		expect(headers.get("X-Api-Key")).toBe("sk-test");
		expect(headers.get("Authorization")).toBeNull();
	});

	it("normalizes a trailing /v1 in Anthropic base URLs", () => {
		const model = anthropicModel({ provider: "custom-proxy", baseUrl: "http://127.0.0.1:8317/v1" });
		expect(clientOptions({ model, apiKey: "test-key" }).baseURL).toBe("http://127.0.0.1:8317");
		expect(buildAnthropicUrl({ apiKey: "test-key", baseUrl: "http://127.0.0.1:8317/v1", isOAuth: false })).toBe(
			"http://127.0.0.1:8317/v1/messages?beta=true",
		);
	});

	it.each([
		[
			"authorization",
			{ model: anthropicModel({ headers: { ...COPILOT_API_HEADERS, authorization: "Bearer override" } }) },
			"Bearer override",
		],
		[
			"x-client-session-id",
			{ headers: { "x-client-session-id": "caller-session" }, sessionId: "session-123" },
			"caller-session",
		],
	] as const)("merges a caller-supplied %s case-insensitively without duplicating it", (name, overrides, expected) => {
		// A miscased duplicate survives Object.assign and Headers joins both values on the wire.
		expect(headerValues(clientOptions(overrides).defaultHeaders, name)).toEqual([expected]);
	});

	it("forwards initiatorOverride to Copilot message requests", async () => {
		const { headers } = await sendRejected(anthropicModel(), {
			apiKey: "ghu_test_copilot_token",
			initiatorOverride: "agent",
		});
		expect(headers.get("X-Initiator")).toBe("agent");
	});

	it("sends the conversation id as X-Client-Session-Id on Copilot message requests", async () => {
		const { headers } = await sendRejected(anthropicModel(), {
			apiKey: "ghu_test_copilot_token",
			sessionId: "session-123",
		});
		expect(headers.get("X-Client-Session-Id")).toBe("session-123");
		// The host's own header must not displace the generic gateway fallback.
		expect(headers.get("x-session-id")).toBe("session-123");
	});

	it("sends no X-Client-Session-Id on Copilot requests without a conversation id", async () => {
		const { headers } = await sendRejected(anthropicModel(), { apiKey: "ghu_test_copilot_token" });
		expect(headers.get("X-Client-Session-Id")).toBeNull();
	});

	it("sends a compat-declared additive session header on any Anthropic host", async () => {
		const model = anthropicModel({
			provider: "custom-anthropic-proxy",
			baseUrl: "https://proxy.example.com",
			headers: undefined,
			compat: { additiveSessionHeader: "x-client-session-id" },
		});
		const { headers } = await sendRejected(model, { apiKey: "sk-test", sessionId: "conversation" });
		expect(headers.get("X-Client-Session-Id")).toBe("conversation");
		expect(headers.get("x-session-id")).toBe("conversation");
	});

	it("keeps the CLI identity on Enterprise message requests", async () => {
		const { url, headers } = await sendRejected(anthropicModel(), { apiKey: ENTERPRISE_KEY });
		expect(url).toBe("https://copilot-api.ghe.example.com/v1/messages");
		expect(headers.get("Copilot-Integration-Id")).toBe("copilot-developer-cli");
	});
});
