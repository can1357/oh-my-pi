/**
 * Structured output asked for on `/v1/chat/completions` (`response_format`,
 * #20815) or `/v1/responses` (`text.format`, #24499) must either reach the
 * upstream in its own wire shape or be rejected; serving unconstrained text as
 * a 200 breaks callers that parse the reply as JSON.
 */
import { describe, expect, it } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { createCodexModel, withOfficialAnthropicEndpoint } from "./helpers";
import {
	anthropicChunks,
	type CapturedRequest,
	captureFetch,
	completionsChunks,
	responsesChunks,
} from "./helpers/sse-capture";
import { createCodexTestToken } from "./helpers/tai5";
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

const responses = testModel({
	id: "gpt-5-mini",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
});

const azure = testModel({
	id: "gpt-5-mini",
	api: "azure-openai-responses",
	provider: "azure",
	baseUrl: "https://example.openai.azure.com/openai/v1",
});

const codex = createCodexModel("gpt-6-astra", { preferWebsockets: false });

const PLACE = {
	name: "place",
	strict: true,
	schema: {
		type: "object",
		properties: { city: { type: "string" }, country: { type: "string" } },
		required: ["city", "country"],
	},
};

/** The same structured output in both OpenAI wire shapes. */
const CHAT_SCHEMA = { type: "json_schema", json_schema: PLACE };
const RESPONSES_SCHEMA = { type: "json_schema", ...PLACE };
const JSON_OBJECT = { type: "json_object" };

const PROMPT = "The Eiffel Tower is in which city and country? Answer in JSON.";

function upstreamChunks(model: Model<Api>): string[] {
	if (model.api === "anthropic-messages") return anthropicChunks("ok");
	if (model.api === "openai-completions") return completionsChunks("ok", model.id);
	return responsesChunks("ok");
}

async function post(model: Model<Api>, route: string, fields: Record<string, unknown>) {
	const upstream: CapturedRequest[] = [];
	await using gw = await startGateway({
		keys: { [model.provider]: model.api === "openai-codex-responses" ? createCodexTestToken() : "test-key" },
		models: [model],
		fetch: captureFetch(upstream, upstreamChunks(model)),
	});
	const response = await gw.post(route, { model: `${model.provider}/${model.id}`, stream: false, ...fields });
	const body = (await response.json()) as { error?: { type?: string; message?: string } };
	return { status: response.status, body, upstream };
}

const sendChat = (model: Model<Api>, responseFormat: unknown) =>
	post(model, "/v1/chat/completions", {
		messages: [{ role: "user", content: PROMPT }],
		response_format: responseFormat,
	});

const sendResponses = (model: Model<Api>, text: unknown) => post(model, "/v1/responses", { input: PROMPT, text });

describe("auth-gateway openai-chat response_format", () => {
	it.each([CHAT_SCHEMA, JSON_OBJECT])("forwards $type to a Chat Completions upstream", async format => {
		const { status, upstream } = await sendChat(completions, format);
		expect(status).toBe(200);
		expect(upstream).toHaveLength(1);
		expect(upstream[0].body.response_format).toEqual(format);
	});

	it("reaches a Responses upstream as text.format", async () => {
		const { status, upstream } = await sendChat(responses, CHAT_SCHEMA);
		expect(status).toBe(200);
		expect(upstream).toHaveLength(1);
		expect(upstream[0].body.text).toMatchObject({ format: RESPONSES_SCHEMA });
		expect(upstream[0].body).not.toHaveProperty("response_format");
	});

	it("rejects structured output for an upstream that cannot honor it", async () => {
		const { status, body, upstream } = await sendChat(claude, CHAT_SCHEMA);
		expect(status).toBe(400);
		expect(body.error?.type).toBe("invalid_request_error");
		expect(body.error?.message).toContain("response_format");
		expect(upstream).toHaveLength(0);
	});

	it("serves the default text format on any upstream", async () => {
		const { status, upstream } = await sendChat(claude, { type: "text" });
		expect(status).toBe(200);
		expect(upstream).toHaveLength(1);
	});
});

describe("auth-gateway openai-responses text.format", () => {
	it.each<[Model<Api>, Record<string, unknown>]>([
		[responses, RESPONSES_SCHEMA],
		[responses, JSON_OBJECT],
		[azure, RESPONSES_SCHEMA],
		[codex, RESPONSES_SCHEMA],
	])("reaches $api in the client's shape", async (model, format) => {
		const { status, upstream } = await sendResponses(model, { format });
		expect(status).toBe(200);
		expect(upstream).toHaveLength(1);
		expect(upstream[0].body.text).toMatchObject({ format });
	});

	it("reaches a Chat Completions upstream as response_format", async () => {
		const { status, upstream } = await sendResponses(completions, { format: RESPONSES_SCHEMA });
		expect(status).toBe(200);
		expect(upstream).toHaveLength(1);
		expect(upstream[0].body.response_format).toEqual(CHAT_SCHEMA);
		expect(upstream[0].body).not.toHaveProperty("text");
	});

	it("rejects structured output for an upstream that cannot honor it", async () => {
		const { status, body, upstream } = await sendResponses(claude, { format: RESPONSES_SCHEMA });
		expect(status).toBe(400);
		expect(body.error?.type).toBe("invalid_request_error");
		expect(body.error?.message).toContain("text.format");
		expect(upstream).toHaveLength(0);
	});

	it.each([[null], [{ format: null }], [{ format: { type: "text" } }]])(
		"serves %j without structured output on any upstream",
		async text => {
			const { status, upstream } = await sendResponses(claude, text);
			expect(status).toBe(200);
			expect(upstream).toHaveLength(1);
		},
	);
});
