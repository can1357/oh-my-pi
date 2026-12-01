/**
 * Structured output (`/v1/chat/completions` `response_format`, `/v1/responses`
 * `text.format`) must either reach an upstream that honors it, in that
 * upstream's own shape, or be rejected; serving unconstrained text as a 200
 * breaks callers that parse the reply as JSON (#20815).
 */
import { describe, expect, it } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { withOfficialAnthropicEndpoint } from "./helpers";
import {
	anthropicChunks,
	type CapturedRequest,
	captureFetch,
	completionsChunks,
	responsesChunks,
} from "./helpers/factory-droid";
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

const responses = testModel({
	id: "gpt-5.2",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
});

/** `JSON_SCHEMA` in the Responses `text.format` shape. */
const TEXT_FORMAT = { type: "json_schema", ...JSON_SCHEMA.json_schema };

type Route = "/v1/chat/completions" | "/v1/responses";

function upstreamChunks(model: Model<Api>): string[] {
	if (model.api === "anthropic-messages") return anthropicChunks("ok");
	if (model.api === "openai-responses") return responsesChunks("ok");
	return completionsChunks("ok", model.id);
}

/** Sends `format` on `route` in that route's own field (`response_format` or `text.format`). */
async function send(model: Model<Api>, format: unknown, route: Route = "/v1/chat/completions") {
	const upstream: CapturedRequest[] = [];
	await using gw = await startGateway({
		keys: { [model.provider]: "test-key" },
		models: [model],
		fetch: captureFetch(upstream, upstreamChunks(model)),
	});
	const prompt = "The Eiffel Tower is in which city and country?";
	const request =
		route === "/v1/chat/completions"
			? { messages: [{ role: "user", content: prompt }], response_format: format }
			: { input: prompt, text: { format, verbosity: "low" } };
	const response = await gw.post(route, { model: `${model.provider}/${model.id}`, stream: false, ...request });
	const body = (await response.json()) as { error?: { type?: string; message?: string } };
	return { status: response.status, body, upstream };
}

describe("auth-gateway structured output", () => {
	it.each([JSON_SCHEMA, { type: "json_object" }])("forwards $type to a Chat Completions upstream", async format => {
		const { status, upstream } = await send(completions, format);
		expect(status).toBe(200);
		expect(upstream).toHaveLength(1);
		expect(upstream[0].body.response_format).toEqual(format);
	});

	it("forwards /v1/responses text.format to a Responses upstream verbatim", async () => {
		const { status, upstream } = await send(responses, TEXT_FORMAT, "/v1/responses");
		expect(status).toBe(200);
		expect(upstream).toHaveLength(1);
		expect(upstream[0].body.text).toMatchObject({ format: TEXT_FORMAT });
	});

	it("converts between response_format and text.format across wire shapes", async () => {
		const toResponses = await send(responses, JSON_SCHEMA);
		expect(toResponses.status).toBe(200);
		expect(toResponses.upstream[0].body.text).toMatchObject({ format: TEXT_FORMAT });

		const toCompletions = await send(completions, TEXT_FORMAT, "/v1/responses");
		expect(toCompletions.status).toBe(200);
		expect(toCompletions.upstream[0].body.response_format).toEqual(JSON_SCHEMA);
	});

	it.each<Route>(["/v1/chat/completions", "/v1/responses"])(
		"rejects structured output on %s for an upstream that cannot honor it",
		async route => {
			const { status, body, upstream } = await send(
				claude,
				route === "/v1/responses" ? TEXT_FORMAT : JSON_SCHEMA,
				route,
			);
			expect(status).toBe(400);
			expect(body.error?.type).toBe("invalid_request_error");
			expect(body.error?.message).toContain("structured output");
			expect(upstream).toHaveLength(0);
		},
	);

	it.each<Route>(["/v1/chat/completions", "/v1/responses"])(
		"serves the default text format on %s on any upstream",
		async route => {
			const { status, upstream } = await send(claude, { type: "text" }, route);
			expect(status).toBe(200);
			expect(upstream).toHaveLength(1);
		},
	);
});
