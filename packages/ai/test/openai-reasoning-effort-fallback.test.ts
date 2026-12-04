import { describe, expect, it } from "bun:test";
import { streamAzureOpenAIResponses } from "@oh-my-pi/pi-ai/providers/azure-openai-responses";
import { type OpenAICompletionsOptions, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { type OpenAIResponsesOptions, streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { AssistantMessage, Context, FetchImpl, Model, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { type Body, bodyFetch, chatSse, jsonResponse, responsesSse } from "./helpers/tai12";

const testContext: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
const effortCompat = {
	thinkingFormat: "openai",
	supportsReasoningParams: true,
	supportsReasoningEffort: true,
} as const;
const LADDER = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];

function model<A extends "openai-completions" | "openai-responses" | "azure-openai-responses">(
	api: A,
	id: string,
	provider: string,
	baseUrl: string,
	extra: Partial<ModelSpec<A>> = {},
): Model<A> {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
		...extra,
	} as ModelSpec<A>);
}

const effortExtra = (efforts: Effort[]) => ({ compat: effortCompat, thinking: { mode: "effort" as const, efforts } });
const completionsModel = model(
	"openai-completions",
	"fallback-reasoner",
	"custom",
	"https://proxy.example.test/v1",
	effortExtra(LADDER),
);
// First-party OpenAI 5.6: disabled reasoning goes out as wire `none` instead of the lowest effort.
const noneEffortModel = model(
	"openai-completions",
	"gpt-5.6-none-effort-test",
	"openai",
	"https://api.openai.com/v1",
	effortExtra([Effort.Low, Effort.Medium, Effort.High]),
);
const astraModel = model("openai-completions", "gpt-6-astra", "azure", "https://resource.openai.azure.com/openai/v1");
const responsesModel = model(
	"openai-responses",
	"fallback-responses-reasoner",
	"custom-responses",
	"https://responses.example.test/v1",
	effortExtra(LADDER),
);
const maxLadderModel = model(
	"openai-responses",
	"max-ladder-responses-reasoner",
	"custom-responses",
	"https://responses.example.test/v1",
	effortExtra([...LADDER, Effort.Max]),
);
const azureModel = model(
	"azure-openai-responses",
	"gpt-5.2-test",
	"azure",
	"https://azure.example.test/openai/v1",
	effortExtra(LADDER),
);
/** Local Qwen 3.8 whose auto-compat routes effort onto the template kwarg. */
const qwen = (provider: string, baseUrl: string) => model("openai-completions", "qwen3.8-27b", provider, baseUrl);

function chat(
	m: Model<"openai-completions">,
	fetch: FetchImpl,
	options: OpenAICompletionsOptions = {},
	context = testContext,
) {
	return streamOpenAICompletions(m, context, { apiKey: "test-key", fetch, ...options }).result();
}
function responses(m: Model<"openai-responses">, fetch: FetchImpl, options: OpenAIResponsesOptions = {}) {
	return streamOpenAIResponses(m, testContext, { apiKey: "test-key", fetch, ...options }).result();
}
const responsesEffort = (body: Body) => (body.reasoning as { effort?: string } | undefined)?.effort;

const rejection = (message: string, extra: Record<string, unknown> = {}) =>
	jsonResponse(400, { error: { message, type: "invalid_request_error", ...extra } });
const invalidValue = (param: string, value: string) =>
	rejection(`invalid reasoning value: '${value}' (must be "high", "medium", "low", "max", or "none")`, { param });
// cliproxy-style: field never named, rejected value before the verdict.
const unsupportedLevel = (value: string) =>
	rejection(`level "${value}" not supported, valid levels: low, medium, high, xhigh, max`);
// GitHub Copilot-style: field never named, allowed list phrased as `Supported values are: …`.
const copilotUnsupported = (value: string) =>
	rejection(
		`Unsupported value: '${value}' is not supported with the 'gpt-6-astra' model. Supported values are: 'low', 'medium', 'high', 'xhigh', and 'max'.`,
		{ type: "invalid_request_body" },
	);
const kwargRejection = () =>
	rejection("chat_template_kwargs.ReasoningEffort is not supported", {
		code: "unknown_parameter",
		param: "chat_template_kwargs.ReasoningEffort",
	});

type Send = (fetch: FetchImpl) => Promise<AssistantMessage>;

describe("OpenAI reasoning effort fallback retry", () => {
	it.each<[string, "chat" | "responses", Send, () => Response, (string | undefined)[]]>([
		[
			"Chat Completions xhigh as provider max",
			"chat",
			fetch => chat(completionsModel, fetch, { reasoning: "xhigh" }),
			() => invalidValue("reasoning_effort", "xhigh"),
			["xhigh", "max"],
		],
		[
			"CamelCase ReasoningEffort rejections with the nearest supported tier",
			"chat",
			fetch => chat(completionsModel, fetch, { reasoning: "xhigh" }),
			() => rejection("field ReasoningEffort invalid, should be one of: low, medium, high, xhigh, none"),
			["xhigh", "high"],
		],
		[
			"pipe-delimited reasoning.effort errors with the nearest supported tier",
			"responses",
			fetch => responses(maxLadderModel, fetch, { reasoning: "max" }),
			() =>
				rejection(
					'reasoning.effort: Invalid option: expected one of "xhigh"|"high"|"medium"|"low"|"minimal"|"none"',
					{
						param: "reasoning.effort",
					},
				),
			["max", "xhigh"],
		],
		[
			"medium as high when high is the closest upper tier",
			"responses",
			fetch => responses(responsesModel, fetch, { reasoning: "medium" }),
			() =>
				rejection('reasoning.effort: Invalid option: expected one of "high"|"low"|"minimal"|"none"', {
					param: "reasoning.effort",
				}),
			["medium", "high"],
		],
		[
			"Azure Responses xhigh as provider max",
			"responses",
			fetch =>
				streamAzureOpenAIResponses(azureModel, testContext, {
					apiKey: "test-key",
					fetch,
					azureBaseUrl: "https://azure.example.test/openai/v1",
					azureApiVersion: "v1",
					reasoning: "xhigh",
				}).result(),
			() => invalidValue("reasoning.effort", "xhigh"),
			["xhigh", "max"],
		],
		[
			"a rejected reasoning-off request at the lowest level the gateway allows",
			"responses",
			fetch => responses(maxLadderModel, fetch, { reasoning: "high", forceReasoningOff: true }),
			() => unsupportedLevel("none"),
			["none", "low"],
		],
		[
			"a Copilot Supported-values rejection of reasoning-off at the lowest allowed level",
			"responses",
			fetch => responses(maxLadderModel, fetch, { reasoning: "high", forceReasoningOff: true }),
			() => copilotUnsupported("none"),
			["none", "low"],
		],
		[
			"a fieldless levels-list rejection for a real effort tier",
			"responses",
			fetch => responses(maxLadderModel, fetch, { reasoning: "xhigh" }),
			() => unsupportedLevel("xhigh"),
			["xhigh", "max"],
		],
	])("retries %s", async (_name, kind, send, reject, efforts) => {
		const { fetch, bodies } = bodyFetch((_body, attempt) =>
			attempt === 1 ? reject() : kind === "chat" ? chatSse() : responsesSse(),
		);
		expect((await send(fetch)).stopReason).toBe("stop");
		expect(bodies.map(kind === "chat" ? body => body.reasoning_effort : responsesEffort)).toEqual(efforts);
	});

	it.each<[string, Send, () => Response]>([
		[
			"the error param names another none-valued field",
			fetch => responses(maxLadderModel, fetch, { reasoning: "high", forceReasoningOff: true }),
			() =>
				rejection("Unsupported value: 'none' is not supported. Supported values are: 'auto', 'required'.", {
					param: "tool_choice",
				}),
		],
		[
			"a Supported-values rejection is aimed at another field",
			fetch => responses(maxLadderModel, fetch, { reasoning: "high" }),
			() =>
				rejection("Unsupported value: 'high' for text verbosity. Supported values are: 'low', 'medium'.", {
					type: "invalid_request_body",
				}),
		],
		[
			"an unrelated reasoning parameter is rejected",
			fetch => responses(responsesModel, fetch, { reasoning: "xhigh", reasoningSummary: "auto" }),
			() => rejection("invalid reasoning.summary value: 'verbose'", { param: "reasoning.summary" }),
		],
	])("does not retry when %s", async (_name, send, reject) => {
		const { fetch, bodies } = bodyFetch(reject);
		const result = await send(fetch);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(400);
		expect(bodies).toHaveLength(1);
	});

	it("stores the successful Responses fallback params on the stateful chain", async () => {
		const { fetch } = bodyFetch((_body, attempt) =>
			attempt === 1 ? invalidValue("reasoning.effort", "xhigh") : responsesSse(),
		);
		const providerSessionState = new Map<string, ProviderSessionState>();

		await responses(responsesModel, fetch, {
			reasoning: "xhigh",
			statefulResponses: true,
			sessionId: "reasoning-fallback-session",
			providerSessionState,
		});

		const state = [...providerSessionState.values()][0] as unknown as {
			chains: Map<string, { lastParams?: { reasoning?: { effort?: string } } }>;
		};
		expect([...state.chains.values()][0]?.lastParams?.reasoning?.effort).toBe("max");
	});

	it("does not apply a cached enabled-effort fallback to tool-suppressed Azure Astra requests", async () => {
		const { fetch, bodies } = bodyFetch((_body, attempt) =>
			attempt === 1 ? invalidValue("reasoning_effort", "max") : chatSse(),
		);
		const options = { reasoning: "max", providerSessionState: new Map<string, ProviderSessionState>() } as const;
		const tools = [{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } }];

		await chat(astraModel, fetch, options);
		expect((await chat(astraModel, fetch, options, { ...testContext, tools })).stopReason).toBe("stop");

		expect(bodies.map(body => body.reasoning_effort)).toEqual(["max", "high", "none"]);
		expect(bodies[2]?.tools).toHaveLength(1);
	});

	it("does not leak an explicit-disable fallback into later normal turns", async () => {
		const { fetch, bodies } = bodyFetch(body =>
			responsesEffort(body) === "none" ? copilotUnsupported("none") : responsesSse(),
		);
		const providerSessionState = new Map<string, ProviderSessionState>();

		await responses(maxLadderModel, fetch, { reasoning: "high", forceReasoningOff: true, providerSessionState });
		expect((await responses(maxLadderModel, fetch, { reasoning: "high", providerSessionState })).stopReason).toBe(
			"stop",
		);

		expect(bodies.map(responsesEffort)).toEqual(["none", "low", "high"]);
	});

	it("retries a disabled-with-effort none rejection at lowest without poisoning later turns", async () => {
		const { fetch, bodies } = bodyFetch(body =>
			body.reasoning_effort === "none"
				? rejection("Unsupported value: 'none' is not supported. Supported values are: 'low', 'medium', 'high'.", {
						type: "invalid_request_body",
					})
				: chatSse(),
		);
		const providerSessionState = new Map<string, ProviderSessionState>();

		const disabled = await chat(noneEffortModel, fetch, {
			reasoning: "high",
			disableReasoning: true,
			providerSessionState,
		});
		const enabled = await chat(noneEffortModel, fetch, { reasoning: "high", providerSessionState });

		expect([disabled.stopReason, enabled.stopReason]).toEqual(["stop", "stop"]);
		// Explicit disable retries at the lowest tier (not a field delete); nothing cached strips the enabled turn.
		expect(bodies.map(body => body.reasoning_effort)).toEqual(["none", "low", "high"]);
	});

	it("strips a rejected chat_template_kwargs.reasoning_effort, keeps the top-level twin, and remembers it", async () => {
		const { fetch, bodies } = bodyFetch((_body, attempt) => (attempt === 1 ? kwargRejection() : chatSse()));
		const options = { reasoning: "medium", providerSessionState: new Map<string, ProviderSessionState>() } as const;
		const m = qwen("llama.cpp", "http://127.0.0.1:8080/v1");

		expect((await chat(m, fetch, options)).stopReason).toBe("stop");
		// Remembered per session: the next request pre-strips without a 400.
		expect((await chat(m, fetch, options)).stopReason).toBe("stop");

		expect(bodies.map(body => [body.reasoning_effort, body.chat_template_kwargs])).toEqual([
			["medium", { preserve_thinking: true, reasoning_effort: "medium" }],
			["medium", { preserve_thinking: true }],
			["medium", { preserve_thinking: true }],
		]);
	});

	it("hoists the effort onto the top-level field when the kwargs-only dialect is rejected", async () => {
		const { fetch, bodies } = bodyFetch((_body, attempt) => (attempt === 1 ? kwargRejection() : chatSse()));

		expect((await chat(qwen("vllm", "http://127.0.0.1:8000/v1"), fetch, { reasoning: "medium" })).stopReason).toBe(
			"stop",
		);

		expect(bodies.map(body => [body.reasoning_effort, body.chat_template_kwargs])).toEqual([
			[undefined, { preserve_thinking: true, thinking: true, enable_thinking: true, reasoning_effort: "medium" }],
			["medium", { preserve_thinking: true, thinking: true, enable_thinking: true }],
		]);
	});

	it("remaps a rejected kwargs effort value in both spellings when the error lists allowed levels", async () => {
		const { fetch, bodies } = bodyFetch((_body, attempt) =>
			attempt === 1
				? rejection(
						"chat_template_kwargs.reasoning_effort: 'xhigh' is not supported, valid levels: low, medium, high",
						{
							param: "chat_template_kwargs.reasoning_effort",
						},
					)
				: chatSse(),
		);

		await chat(qwen("llama.cpp", "http://127.0.0.1:8080/v1"), fetch, { reasoning: "xhigh" });

		expect(bodies.map(body => body.reasoning_effort)).toEqual(["xhigh", "high"]);
		// The kwargs twin must not keep the stale rejected value.
		expect(bodies[1]?.chat_template_kwargs).toEqual({ preserve_thinking: true, reasoning_effort: "high" });
	});

	// A vLLM/SGLang-class backend that forwards unknown top-level fields into the
	// template call renders `chat_template_kwargs.reasoning_effort` twice and
	// answers a deterministic 500. The request is structurally valid, so the
	// spelling must be recovered rather than replayed through the transient budget.
	const templateRenderRejection = () =>
		jsonResponse(500, {
			error: {
				message:
					"Internal server error: apply_chat_template error: transformers.tokenization_utils_base.PreTrainedTokenizerBase.apply_chat_template() got multiple values for keyword argument 'reasoning_effort'",
				type: "server_error",
			},
		});

	it("recovers a 5xx chat-template render failure of the effort kwarg by stripping it", async () => {
		const { fetch, bodies } = bodyFetch((_body, attempt) => (attempt === 1 ? templateRenderRejection() : chatSse()));
		const options = {
			reasoning: "high",
			maxHttpAttempts: 1,
			providerSessionState: new Map<string, ProviderSessionState>(),
		} as const;
		const m = qwen("vllm", "http://127.0.0.1:8000/v1");

		expect((await chat(m, fetch, options)).stopReason).toBe("stop");
		// Remembered per session: later turns pre-strip without paying the 500.
		expect((await chat(m, fetch, options)).stopReason).toBe("stop");

		// The transport resends the rejected payload up to its own attempt budget before
		// the fallback sees the terminal error; the strip then applies to every retry and
		// to subsequent turns through the remembered fallback.
		expect(bodies[0]).toEqual({
			model: "qwen3.8-27b",
			messages: [{ role: "user", content: "hello" }],
			stream: true,
			stream_options: { include_usage: true },
			chat_template_kwargs: {
				preserve_thinking: true,
				thinking: true,
				enable_thinking: true,
				reasoning_effort: "high",
			},
		});
		const recovered = bodies.filter(
			body => (body.chat_template_kwargs as { reasoning_effort?: string } | undefined)?.reasoning_effort === undefined,
		);
		expect(recovered.length).toBeGreaterThan(0);
		for (const body of recovered) {
			expect(body.reasoning_effort).toBe("high");
			expect(body.chat_template_kwargs).toEqual({ preserve_thinking: true, thinking: true, enable_thinking: true });
		}
		expect(recovered.at(-1)?.messages).toEqual([{ role: "user", content: "hello" }]);
	});

	it("does not strip an unrelated 5xx, which stays on the transient retry path", async () => {
		const { fetch, bodies } = bodyFetch(() =>
			jsonResponse(500, { error: { message: "upstream overloaded", type: "server_error" } }),
		);
		const options = { reasoning: "high", maxHttpAttempts: 1 } as const;

		expect((await chat(qwen("vllm", "http://127.0.0.1:8000/v1"), fetch, options)).stopReason).toBe("error");
		expect(bodies).toHaveLength(1);
		expect(bodies[0]?.chat_template_kwargs).toEqual({
			preserve_thinking: true,
			thinking: true,
			enable_thinking: true,
			reasoning_effort: "high",
		});
	});
});
