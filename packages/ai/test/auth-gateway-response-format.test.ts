/**
 * `/v1/chat/completions` `response_format` must either reach a Chat Completions
 * upstream or be rejected; serving unconstrained text as a 200 breaks callers
 * that parse the reply as JSON (#20815).
 */
import { describe, expect, it } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { withOfficialAnthropicEndpoint } from "./helpers";
import { anthropicChunks, type CapturedRequest, captureFetch, completionsChunks } from "./helpers/factory-droid";
import { startGateway } from "./helpers/tai7";
import { testModel } from "./helpers/uai7";

withOfficialAnthropicEndpoint();

const completions = testModel({
	id: "gpt-4o-mini",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
});

const claude = testModel({
	id: "claude-sonnet-4-5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
});

const JSON_SCHEMA = {
	type: "json_schema",
	json_schema: {
		name: "place",
		strict: true,
		schema: {
			type: "object",
			properties: { city: { type: "string" }, country: { type: "string" } },
			required: ["city", "country"],
		},
	},
};

async function send(model: Model<Api>, responseFormat: unknown) {
	const upstream: CapturedRequest[] = [];
	const chunks = model.api === "anthropic-messages" ? anthropicChunks("ok") : completionsChunks("ok", model.id);
	await using gw = await startGateway({
		keys: { [model.provider]: "test-key" },
		models: [model],
		fetch: captureFetch(upstream, chunks),
	});
	const response = await gw.post("/v1/chat/completions", {
		model: `${model.provider}/${model.id}`,
		messages: [{ role: "user", content: "The Eiffel Tower is in which city and country?" }],
		response_format: responseFormat,
		stream: false,
	});
	const body = (await response.json()) as { error?: { type?: string; message?: string } };
	return { status: response.status, body, upstream };
}

describe("auth-gateway openai-chat response_format", () => {
	it.each([JSON_SCHEMA, { type: "json_object" }])("forwards $type to a Chat Completions upstream", async format => {
		const { status, upstream } = await send(completions, format);
		expect(status).toBe(200);
		expect(upstream).toHaveLength(1);
		expect(upstream[0].body.response_format).toEqual(format);
	});

	it("rejects structured output for an upstream that cannot honor it", async () => {
		const { status, body, upstream } = await send(claude, JSON_SCHEMA);
		expect(status).toBe(400);
		expect(body.error?.type).toBe("invalid_request_error");
		expect(body.error?.message).toContain("response_format");
		expect(upstream).toHaveLength(0);
	});

	it("serves the default text format on any upstream", async () => {
		const { status, upstream } = await send(claude, { type: "text" });
		expect(status).toBe(200);
		expect(upstream).toHaveLength(1);
	});
});
