import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type {
	Context,
	FetchImpl,
	Model,
	ModelSpec,
	OpenAICompat,
	ProviderSessionState,
	Tool,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type Body, bodyFetch, capturePayload, chatSse, jsonResponse, responsesSse } from "./helpers/tai12";

type Api = "openai-completions" | "openai-responses";

const testTool: Tool = { name: "echo", description: "Echo input", parameters: type({ text: "string" }) };
const dynamicMapTool: Tool = {
	name: "dynamic_map",
	description: "Dynamic object map",
	parameters: type({ "values?": { "[string]": "string" } }),
};
const looseYieldTool: Tool = {
	name: "yield",
	description: "Submit result",
	strict: false,
	parameters: {
		type: "object",
		additionalProperties: false,
		properties: {
			result: {
				anyOf: [
					{
						type: "object",
						additionalProperties: false,
						properties: { data: { type: "object", additionalProperties: true } },
						required: ["data"],
					},
				],
			},
		},
		required: ["result"],
	},
};

const contextWith = (tools: Tool[] = [testTool]): Context => ({
	messages: [{ role: "user", content: "say hi", timestamp: Date.now() }],
	tools,
});

const bundled = <A extends Api>(provider: string, id: string, api: A) =>
	({ ...getBundledModel(provider, id), api }) as Model<A>;
const withCompat = <A extends Api>(base: Model<A>, compat: ModelSpec<A>["compat"]) =>
	buildModel({ ...base, compat } as ModelSpec<A>);
function responsesModel(id: string, provider: string, baseUrl: string, reasoning = false): Model<"openai-responses"> {
	return buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl,
		reasoning,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
	});
}

const gpt4oMini = bundled("openai", "gpt-4o-mini", "openai-completions");
const gpt5Mini = bundled("openai", "gpt-5-mini", "openai-responses");
const openRouterSonnet = bundled("openrouter", "anthropic/claude-sonnet-4.6", "openai-completions");
const openRouterDeepseek = bundled("openrouter", "deepseek/deepseek-v4-flash-0731", "openai-completions");

/** Per-tool wire `strict` value: Chat Completions nests it under `function`. */
function strictFlags(api: Api, body: Body): unknown[] {
	const tools = (body.tools ?? []) as { strict?: boolean; function?: { strict?: boolean } }[];
	return tools.map(tool => (api === "openai-completions" ? tool.function?.strict : tool.strict));
}

function payloadFor(model: Model<Api>, tools?: Tool[]): Promise<Body> {
	return model.api === "openai-completions"
		? capturePayload(streamOpenAICompletions, model as Model<"openai-completions">, contextWith(tools), {})
		: capturePayload(streamOpenAIResponses, model as Model<"openai-responses">, contextWith(tools), {});
}

function send(
	model: Model<Api>,
	options: { apiKey: string; fetch: FetchImpl; providerSessionState?: Map<string, ProviderSessionState> },
	tools?: Tool[],
) {
	return model.api === "openai-completions"
		? streamOpenAICompletions(model as Model<"openai-completions">, contextWith(tools), options).result()
		: streamOpenAIResponses(model as Model<"openai-responses">, contextWith(tools), options).result();
}

describe("OpenAI tool strict mode", () => {
	const strictDisabled = { supportsStrictMode: false } satisfies OpenAICompat;
	const allStrict = { toolStrictMode: "all_strict" } satisfies OpenAICompat;

	it.each<[string, Model<Api>, Tool[] | undefined, unknown[]]>([
		["completions on OpenAI", gpt4oMini, undefined, [true]],
		["completions on GitHub Copilot", getBundledModel("github-copilot", "gpt-4o") as Model<Api>, undefined, [true]],
		["completions on OpenRouter", openRouterSonnet, undefined, [true]],
		["completions when compat disables strict mode", withCompat(gpt4oMini, strictDisabled), undefined, [undefined]],
		// #4336: author `strict: false` is distinct from omission on some backends and must reach the wire…
		["completions explicit strict:false", gpt4oMini, [looseYieldTool], [false]],
		// …unless the provider rejects the `strict` key entirely.
		[
			"completions explicit strict:false with strict disabled",
			withCompat(gpt4oMini, strictDisabled),
			[looseYieldTool],
			[undefined],
		],
		// all_strict providers reject mixed values, so non-strict-able tools collapse every flag to absent.
		[
			"completions all_strict with a dynamic map",
			withCompat(gpt4oMini, allStrict),
			[testTool, dynamicMapTool],
			[undefined, undefined],
		],
		[
			"completions all_strict with explicit strict:false",
			withCompat(gpt4oMini, allStrict),
			[testTool, looseYieldTool],
			[undefined, undefined],
		],
		["responses on OpenAI", gpt5Mini, undefined, [true]],
		["responses on GitHub Copilot", getBundledModel("github-copilot", "gpt-5.2") as Model<Api>, undefined, [true]],
		["responses explicit strict:false", gpt5Mini, [looseYieldTool], [false]],
		[
			"responses explicit strict:false with strict disabled",
			withCompat(gpt5Mini, strictDisabled),
			[looseYieldTool],
			[undefined],
		],
		// #4527: buildModel-resolved compat keeps explicit false; provider-id-only Azure keeps strict on.
		[
			"responses buildModel-resolved compat",
			responsesModel("deepseek-chat", "deepseek", "https://api.deepseek.com/v1"),
			[looseYieldTool],
			[false],
		],
		// A blank root is refused before the payload is built, so the row gives the model the root its
		// registry resolves at runtime. Compat is still resolved from the provider id alone, and the root
		// names no Azure host.
		[
			"responses on provider-id-only Azure",
			{ ...responsesModel("codex-mini", "azure", "", true), baseUrl: "https://endpoint.example.com/v1" },
			undefined,
			[true],
		],
	])("sends the right strict flags for %s", async (_name, model, tools, expected) => {
		expect(strictFlags(model.api as Api, await payloadFor(model, tools))).toEqual(expected);
	});

	it.each([gpt4oMini, gpt5Mini])("keeps the loose schema of an explicit strict:false tool ($api)", async model => {
		const tool = ((await payloadFor(model, [looseYieldTool])).tools as Body[])[0];
		const parameters = (tool.function as Body | undefined)?.parameters ?? tool.parameters;
		expect(parameters).toMatchObject({
			properties: { result: { anyOf: [{ properties: { data: { additionalProperties: true } } }] } },
		});
	});

	it("omits stream_options usage requests for Cerebras chat completions", async () => {
		expect(
			(await payloadFor(getBundledModel("cerebras", "gpt-oss-120b") as Model<Api>)).stream_options,
		).toBeUndefined();
	});

	it("surfaces captured JSON error bodies when the SDK reports no body", async () => {
		const { fetch } = bodyFetch(() =>
			jsonResponse(422, {
				message: "Tools with mixed values for 'strict' are not allowed.",
				type: "invalid_request_error",
				param: "tools",
				code: "wrong_api_format",
			}),
		);
		const result = await send(gpt4oMini, { apiKey: "test-key", fetch });
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Tools with mixed values for 'strict' are not allowed.");
		expect(result.errorMessage).toContain("param=tools");
		expect(result.errorMessage).toContain("code=wrong_api_format");
	});

	const compiledGrammar = {
		type: "error",
		error: {
			type: "invalid_request_error",
			message:
				"The compiled grammar is too large, which would cause performance issues. Simplify your tool schemas or reduce the number of strict tools.",
		},
		request_id: "req_test",
	};

	// Each row: the first request is rejected; rows without a `failure` substring succeed afterwards,
	// rows with one keep failing. `requests` are sent in one session.
	it.each<[string, Model<Api>, Tool[] | undefined, () => Response, number, string | undefined, unknown[][]]>([
		[
			"retries all_strict tools non-strict after a strict-mode request error",
			withCompat(gpt4oMini, allStrict),
			undefined,
			() =>
				jsonResponse(422, {
					message: "Strict tool schema validation failed.",
					type: "invalid_request_error",
					param: "tools",
					code: "wrong_api_format",
				}),
			1,
			undefined,
			[[true], [undefined]],
		],
		[
			"keeps OpenRouter Anthropic tools non-strict after compiled grammar errors",
			openRouterSonnet,
			undefined,
			() => jsonResponse(400, compiledGrammar),
			2,
			undefined,
			[[true], [undefined], [undefined]],
		],
		[
			"retries non-strict when a gateway rejects structured outputs for the model",
			openRouterSonnet,
			undefined,
			() => jsonResponse(400, { error: { code: "BadRequest", message: "structured_outputs not supported" } }),
			1,
			undefined,
			[[true], [undefined]],
		],
		[
			"recovers from compiled grammar errors on OpenRouter Responses",
			responsesModel("anthropic/claude-sonnet-4", "openrouter", "https://openrouter.ai/api/v1"),
			[testTool, looseYieldTool],
			() => jsonResponse(400, compiledGrammar),
			1,
			undefined,
			[
				[true, false],
				[undefined, undefined],
			],
		],
		[
			"falls back after a descriptive schema error and remembers it",
			openRouterDeepseek,
			undefined,
			() =>
				jsonResponse(400, {
					error: {
						message: "Invalid tool parameters schema : field `anyOf`: missing field `type`",
						type: "invalid_request_error",
					},
				}),
			2,
			undefined,
			[[true], [undefined], [undefined]],
		],
		[
			"falls back after an opaque provider error and remembers it",
			openRouterDeepseek,
			undefined,
			() => jsonResponse(400, { error: { message: "Provider returned error", type: "invalid_request_error" } }),
			2,
			undefined,
			[[true], [undefined], [undefined]],
		],
		[
			"falls back after an opaque OpenRouter Responses error and remembers it",
			responsesModel("deepseek/deepseek-v4-flash-0731", "openrouter", "https://openrouter.ai/api/v1", true),
			undefined,
			() => jsonResponse(400, { error: { message: "Provider returned error", code: 400 } }),
			2,
			undefined,
			[[true], [undefined], [undefined]],
		],
		[
			"keeps OpenRouter Anthropic strict tools for unrelated invalid requests",
			openRouterSonnet,
			undefined,
			() =>
				jsonResponse(400, {
					type: "error",
					error: { type: "invalid_request_error", message: "Some other validation error." },
					request_id: "req_test",
				}),
			1,
			"Some other validation error",
			[[true]],
		],
		[
			"keeps strict OpenRouter tools when an opaque envelope includes an unrelated upstream error",
			openRouterDeepseek,
			undefined,
			() =>
				jsonResponse(400, {
					error: {
						message: "Provider returned error",
						code: 400,
						metadata: { raw: "Input tokens exceed the model context window." },
					},
				}),
			2,
			"Provider returned error",
			[[true], [true]],
		],
	])("%s", async (_name, model, tools, rejection, requests, failure, expectedFlags) => {
		const api = model.api as Api;
		const ok = api === "openai-completions" ? chatSse : responsesSse;
		const { fetch, bodies } = bodyFetch((_body, attempt) =>
			attempt === 1 || failure ? rejection() : ok(attempt === 2 ? "Recovered" : "Later"),
		);
		const providerSessionState = new Map<string, ProviderSessionState>();

		for (const text of ["Recovered", "Later"].slice(0, requests)) {
			const result = await send(model, { apiKey: "test-key", providerSessionState, fetch }, tools);
			if (!failure) {
				expect(result.stopReason).toBe("stop");
				// A recovered fallback must not leak the original 400: agent.ts records errorMessage as a turn error.
				expect(result.errorMessage).toBeUndefined();
				expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text }));
			} else {
				expect(result.stopReason).toBe("error");
				expect(result.errorMessage).toContain(failure);
			}
		}
		expect(bodies.map(body => strictFlags(api, body))).toEqual(expectedFlags);
	});
});
