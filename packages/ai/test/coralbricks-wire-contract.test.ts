import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { buildParams, type OpenAIResponsesOptions } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, Model, ProviderSessionState, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { coralbricksModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { sse, textEvents, toolEvents, type ResponsesWireEvent } from "./fixtures/openai-responses-server";
import { assistantMessage } from "./helpers/tai4";

const baseUrl = "https://inference.coralbricks.ai/v1";
const meteredModels = getBundledModels("coralbricks") as readonly Model<"openai-responses">[];
const subscriptionModels = getBundledModels("coralbricks-subscription") as readonly Model<"openai-responses">[];

function model(
	id: string,
	provider: "coralbricks" | "coralbricks-subscription" = "coralbricks",
): Model<"openai-responses"> {
	const found = (provider === "coralbricks" ? meteredModels : subscriptionModels).find(
		candidate => candidate.id === id,
	);
	if (!found) throw new Error(`Missing bundled ${provider} model ${id}`);
	return found;
}

function userContext(content = "What is 2+2? Answer with just the number."): Context {
	return { messages: [{ role: "user", content, timestamp: 0 }] };
}

function buildRequest(
	target: Model<"openai-responses">,
	options?: OpenAIResponsesOptions,
	context: Context = userContext(),
) {
	return buildParams(target, context, options, undefined).params;
}

function withUsage(events: ResponsesWireEvent[], usage: Record<string, unknown>): ResponsesWireEvent[] {
	return events.map(event => {
		if (event.type !== "response.completed" || typeof event.response !== "object" || event.response === null) {
			return event;
		}
		return { ...event, response: { ...(event.response as Record<string, unknown>), usage } };
	});
}

function coralUsage(input: number, cached: number, cacheWrite: number, output: number): Record<string, unknown> {
	return {
		input_tokens: input,
		output_tokens: output,
		total_tokens: input + output,
		input_tokens_details: {
			cached_tokens: cached,
			cache_write_tokens: cacheWrite,
			engine_cache_write_tokens: input - cached,
			billable_cache_write_tokens: input - cached,
		},
		output_tokens_details: { reasoning_tokens: 0 },
	};
}

async function scriptedResponses(
	target: Model<"openai-responses">,
	events: ResponsesWireEvent[],
	options: SimpleStreamOptions = {},
	context: Context = userContext(),
) {
	let request: { url: string; headers: Headers; payload: Record<string, unknown> } | undefined;
	const result = await streamSimple(target, context, {
		apiKey: "test-key",
		...options,
		fetch: async (input, init) => {
			request = {
				url: String(input),
				headers: new Headers(init?.headers),
				payload: JSON.parse(String(init?.body)) as Record<string, unknown>,
			};
			return sse(events);
		},
	}).result();
	if (!request) throw new Error("Expected a CoralBricks Responses request");
	return { ...request, result };
}

describe("CoralBricks Responses wire contract", () => {
	it("sends the Responses request fields", async () => {
		const request = await scriptedResponses(
			model("deepseek-v4.1-flash"),
			textEvents("4", "resp_text"),
			{ maxTokens: 1024, sessionId: "session-a", reasoning: Effort.High },
			{ systemPrompt: ["Be terse."], messages: userContext().messages },
		);

		expect(request.url).toBe(`${baseUrl}/responses`);
		expect(request.headers.get("authorization")).toBe("Bearer test-key");
		expect(request.payload).toMatchObject({
			model: "deepseek-v4.1-flash",
			stream: true,
			store: false,
			max_output_tokens: 1024,
			instructions: "Be terse.",
			prompt_cache_key: "session-a",
			include: ["reasoning.encrypted_content"],
		});
		expect(request.payload.reasoning).toEqual({ effort: "high", summary: "auto" });
		expect(JSON.stringify(request.payload.input)).not.toContain('"role":"developer"');
		expect(request.result.stopReason).toBe("stop");
		expect(request.result.content).toMatchObject([
			{
				type: "text",
				text: "4",
			},
		]);
	});

	it.each([
		["deepseek-v4.1-flash", Effort.High, "high"],
		["deepseek-v4.1-flash", Effort.Max, "max"],
		["deepseek-v4.1-flash-value", Effort.High, "high"],
		["qwen4-35b-a3b-value", Effort.Max, "max"],
		["amazon-ergo-1.0", Effort.High, "high"],
	] as const)("maps %s reasoning %s to the exact reasoning payload %s", (id, effort, wireEffort) => {
		const target = model(id, id.endsWith("-value") ? "coralbricks-subscription" : "coralbricks");
		const params = buildRequest(target, { reasoning: effort });
		expect(params.reasoning).toEqual({ effort: wireEffort, summary: "auto" });
	});

	it.each([
		["deepseek-v4.1-flash", "coralbricks"],
		["deepseek-v4.1-flash-value", "coralbricks-subscription"],
		["qwen4-35b-a3b-value", "coralbricks-subscription"],
		["amazon-ergo-1.0", "coralbricks"],
	] as const)("sends reasoning.effort none when disabling reasoning on %s", (id, provider) => {
		const params = buildRequest(model(id, provider), { disableReasoning: true });
		expect(params.reasoning).toEqual({ effort: "none" });
	});

	it("omits the reasoning payload when no effort is requested", () => {
		const params = buildRequest(model("deepseek-v4.1-flash"));
		expect(params.reasoning).toBeUndefined();
	});

	it("uses discovery metadata to encode thinking effort and off for models without KDL entries", async () => {
		const options = coralbricksModelManagerOptions({
			apiKey: "cb-test-key",
			fetch: async () =>
				Response.json({
					data: [false, true].map(mandatory => ({
						id: mandatory ? "coral-future-mandatory" : "coral-future-optional",
						supports_reasoning: true,
						context_length: 32768,
						reasoning: {
							supported_efforts: ["low", "high", "max"],
							default_effort: mandatory ? "max" : "none",
							mandatory,
							disable: mandatory ? null : { reasoning_effort: "none" },
						},
					})),
				}),
		});
		const discovered = (await options.fetchDynamicModels?.())?.map(spec => buildModel(spec));
		const optional = discovered?.find(entry => entry.id === "coral-future-optional");
		const mandatory = discovered?.find(entry => entry.id === "coral-future-mandatory");
		if (!optional || !mandatory) throw new Error("Expected both discovered CoralBricks models");
		for (const [target, requestOptions, reasoning] of [
			[optional, { reasoning: Effort.High }, { effort: "high", summary: "auto" }],
			[optional, { disableReasoning: true }, { effort: "none" }],
			[optional, {}, undefined],
			[mandatory, { disableReasoning: true }, { effort: "low" }],
		] as const) {
			expect(buildRequest(target, requestOptions).reasoning).toEqual(reasoning);
		}
	});

	it("replays signed reasoning items in history", () => {
		const target = model("deepseek-v4.1-flash");
		const reasoningItem = {
			type: "reasoning",
			id: "rs_1",
			summary: [{ type: "summary_text", text: "plan" }],
			encrypted_content: "crs1.test",
		};
		const firstTurn = assistantMessage(
			target,
			[
				{ type: "thinking", thinking: "plan", thinkingSignature: JSON.stringify(reasoningItem) },
				{ type: "text", text: "4" },
			],
			{ stopReason: "stop" },
		);
		const history: Context = {
			systemPrompt: ["Be terse."],
			messages: [userContext("What is 2+2?").messages[0]!, firstTurn, userContext("Now add 1.").messages[0]!],
		};
		const params = buildRequest(target, { sessionId: "session-a", reasoning: Effort.High }, history);
		const input = JSON.stringify(params.input);
		expect(input).toContain("crs1.test");
		expect(input).toContain("What is 2+2?");
		expect(input).toContain("Now add 1.");
	});

	it("keeps the second streaming turn stateless and replays full history", async () => {
		const target = model("deepseek-v4.1-flash");
		const providerSessionState = new Map<string, ProviderSessionState>();
		const sent: Record<string, unknown>[] = [];
		const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
			sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return sse(textEvents(sent.length === 1 ? "4" : "5", `resp_turn_${sent.length}`));
		};
		const options: SimpleStreamOptions = {
			apiKey: "test-key",
			sessionId: "session-a",
			providerSessionState,
			reasoning: Effort.High,
			fetch,
		};
		const systemPrompt = ["Be terse."];
		const firstUser: Context["messages"][number] = { role: "user", content: "What is 2+2?", timestamp: 0 };
		const first = await streamSimple(target, { systemPrompt, messages: [firstUser] }, options).result();
		expect(first.stopReason).toBe("stop");
		const secondUser: Context["messages"][number] = { role: "user", content: "Now add 1.", timestamp: 2 };
		const second = await streamSimple(
			target,
			{ systemPrompt, messages: [firstUser, first, secondUser] },
			options,
		).result();
		expect(second.stopReason).toBe("stop");

		expect(sent).toHaveLength(2);
		for (const payload of sent) {
			expect(payload.store).toBe(false);
			expect(payload).not.toHaveProperty("previous_response_id");
			expect(payload.instructions).toBe("Be terse.");
			expect(payload.prompt_cache_key).toBe("session-a");
		}
		const input = sent[1]?.input as Array<Record<string, unknown>>;
		expect(input).toContainEqual(
			expect.objectContaining({
				role: "user",
				content: expect.arrayContaining([expect.objectContaining({ text: "What is 2+2?" })]),
			}),
		);
		expect(input).toContainEqual(
			expect.objectContaining({
				type: "message",
				role: "assistant",
				content: expect.arrayContaining([expect.objectContaining({ text: "4" })]),
			}),
		);
		expect(input).toContainEqual(
			expect.objectContaining({
				role: "user",
				content: expect.arrayContaining([expect.objectContaining({ text: "Now add 1." })]),
			}),
		);
		expect(input.some(item => item.type === "reasoning")).toBe(false);
	});

	it("parses streamed text and function-call output", async () => {
		const text = await scriptedResponses(model("deepseek-v4.1-flash"), textEvents("4", "resp_text"));
		expect(text.result.content).toMatchObject([{ type: "text", text: "4" }]);

		const tool = await scriptedResponses(
			model("deepseek-v4.1-flash"),
			toolEvents("add", '{"a":2,"b":2}', "fc_1", "call_1"),
		);
		expect(tool.result.stopReason).toBe("toolUse");
		expect(tool.result.content).toMatchObject([
			{
				type: "toolCall",
				name: "add",
				arguments: { a: 2, b: 2 },
			},
		]);
		expect(tool.result.content[0]).toMatchObject({ id: expect.any(String) });
	});

	it("encodes tools as Responses functions", () => {
		const context: Context = {
			...userContext("What is 2+2? Use the add tool."),
			tools: [
				{
					name: "add",
					description: "Add two integers",
					parameters: type({ a: "number", b: "number" }),
				},
			],
		};
		const params = buildRequest(model("deepseek-v4.1-flash"), { toolChoice: "auto" }, context);
		expect(params.tools).toMatchObject([
			{
				type: "function",
				name: "add",
				description: "Add two integers",
				parameters: {
					type: "object",
					properties: { a: { type: "number" }, b: { type: "number" } },
					required: ["a", "b"],
					additionalProperties: false,
				},
			},
		]);
		expect(params.tool_choice).toBe("auto");
	});

	it.each([
		["deepseek-v4.1-flash", "coralbricks"],
		["deepseek-v4.1-flash-value", "coralbricks-subscription"],
	] as const)("does not synthesize reasoning replay for tool-call history on %s", (id, provider) => {
		const target = model(id, provider);
		expect(target.compat.requiresReasoningContentForAllAssistantTurns).toBe(false);
		expect(target.compat.requiresReasoningContentForToolCalls).toBe(false);
		const context: Context = {
			systemPrompt: ["Be terse."],
			messages: [
				{ role: "user", content: "Use the add tool to add 2 and 2.", timestamp: 0 },
				assistantMessage(target, [{ type: "toolCall", id: "call_1", name: "add", arguments: { a: 2, b: 2 } }], {
					stopReason: "toolUse",
				}),
				{
					role: "toolResult",
					toolCallId: "call_1",
					toolName: "add",
					content: [{ type: "text", text: "4" }],
					isError: false,
					timestamp: 2,
				},
			],
			tools: [{ name: "add", description: "Add two integers", parameters: type({ a: "number", b: "number" }) }],
		};
		const params = buildRequest(target, { reasoning: Effort.High }, context);
		expect(params.input).not.toContainEqual(expect.objectContaining({ type: "reasoning" }));
		expect(params.input).toContainEqual(
			expect.objectContaining({ type: "function_call", call_id: "call_1", name: "add" }),
		);
		expect(params.input).toContainEqual(
			expect.objectContaining({ type: "function_call_output", call_id: "call_1", output: "4" }),
		);
	});

	it("sends prompt_cache_key only when caching is enabled", () => {
		const target = model("deepseek-v4.1-flash");
		const first = buildRequest(target, { sessionId: "session-a" });
		const same = buildRequest(target, { sessionId: "session-a" });
		const other = buildRequest(target, { sessionId: "session-b" });
		expect(first.prompt_cache_key).toBe("session-a");
		expect(same.prompt_cache_key).toBe(first.prompt_cache_key);
		expect(other.prompt_cache_key).not.toBe(first.prompt_cache_key);
		expect(buildRequest(target, { promptCacheKey: "explicit-key" }).prompt_cache_key).toBe("explicit-key");
		expect(buildRequest(target, { sessionId: "session-a", cacheRetention: "none" }).prompt_cache_key).toBeUndefined();
		expect(first.prompt_cache_retention).toBeUndefined();
		expect(first.prompt_cache_options).toBeUndefined();
	});

	it("buckets cached reads and novel input", async () => {
		const target: Model<"openai-responses"> = {
			...model("deepseek-v4.1-flash"),
			cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 4 },
		};

		const cold = await scriptedResponses(target, withUsage(textEvents("ok", "resp_cold"), coralUsage(1814, 0, 0, 2)));
		expect(cold.result.usage).toMatchObject({
			input: 1814,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1816,
		});
		expect(cold.result.usage.cost.input).toBeCloseTo(0.001814, 9);
		expect(cold.result.usage.cost.cacheRead).toBe(0);
		expect(cold.result.usage.cost.cacheWrite).toBe(0);
		expect(cold.result.usage.cost.total).toBeCloseTo(0.001818, 9);

		const warm = await scriptedResponses(
			target,
			withUsage(textEvents("ok", "resp_warm"), coralUsage(1814, 1792, 0, 2)),
		);
		expect(warm.result.usage).toMatchObject({
			input: 22,
			output: 2,
			cacheRead: 1792,
			cacheWrite: 0,
			totalTokens: 1816,
		});
		expect(warm.result.usage.cost.input).toBeCloseTo(0.000022, 9);
		expect(warm.result.usage.cost.cacheRead).toBeCloseTo(0.000896, 9);
		expect(warm.result.usage.cost.cacheWrite).toBe(0);
		expect(warm.result.usage.cost.total).toBeCloseTo(0.000922, 9);
	});

	it("bills legacy cache_write_tokens as cache writes", async () => {
		const bundled = model("deepseek-v4.1-flash-fast");
		const legacy: Model<"openai-responses"> = {
			...bundled,
			cost: { input: 0.01, output: 1.2, cacheRead: 0, cacheWrite: 0.08 },
		};
		const warm = await scriptedResponses(
			legacy,
			withUsage(textEvents("ok", "resp_legacy"), coralUsage(1814, 1792, 22, 2)),
		);
		expect(warm.result.usage).toMatchObject({
			input: 0,
			output: 2,
			cacheRead: 1792,
			cacheWrite: 22,
			totalTokens: 1816,
		});
		expect(warm.result.usage.cost.input).toBe(0);
		expect(warm.result.usage.cost.cacheWrite).toBeCloseTo(0.00000176, 9);
		expect(warm.result.usage.cost.output).toBeCloseTo(0.0000024, 9);
	});

	it("buckets subscription cache usage with no cache writes", async () => {
		const target = model("deepseek-v4.1-flash-value", "coralbricks-subscription");
		const warm = await scriptedResponses(
			target,
			withUsage(textEvents("ok", "resp_sub"), coralUsage(1814, 1792, 0, 2)),
		);
		expect(warm.result.usage).toMatchObject({
			input: 22,
			output: 2,
			cacheRead: 1792,
			cacheWrite: 0,
			totalTokens: 1816,
		});
	});
});
