import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import { renderDemotedThinking } from "@oh-my-pi/pi-ai/dialect";
import {
	applyOpenRouterRoutingVariant,
	convertMessages,
	type OpenAICompletionsOptions,
	parseChunkUsage,
	streamOpenAICompletions,
} from "@oh-my-pi/pi-ai/providers/openai-completions";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, AssistantMessage, Context, Model, ModelSpec, OpenAICompat, Tool } from "@oh-my-pi/pi-ai/types";
import { parseReasoningDetailsSignature } from "@oh-my-pi/pi-ai/utils/reasoning-source";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel, getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ResolvedOpenAICompat } from "@oh-my-pi/pi-catalog/types";
import { serializeAlibabaTokenPlanCredential } from "@oh-my-pi/pi-catalog/wire/alibaba-token-plan";
import { isMistralVibeAttributionEnabled, mistralVibeClientHeaders } from "@oh-my-pi/pi-catalog/wire/mistral";
import { minimaxTokenPlanOpenAIModel } from "./helpers";
import {
	assistantMessage,
	capturePayload,
	chunk,
	completionsModel,
	deltaChunk,
	deltaStream,
	expectFields,
	fromGpt4oMini,
	genericCompat,
	gpt4oMiniSpec,
	recordingFetch,
	runStream,
	toolResult,
	userContext,
	type WirePayload,
} from "./helpers/tai8";

const gpt4o = fromGpt4oMini({});
const user = (content: string) => ({ role: "user", content, timestamp: 0 }) as const;
const toolCallDelta = (id: string, name: string, args: string, index = 0) => ({
	tool_calls: [{ index, id, type: "function", function: { name, arguments: args } }],
});
const run = async (model: Model<"openai-completions">, frames: unknown[], options?: OpenAICompletionsOptions) =>
	(await runStream(model, userContext(), [frames], options)).result;
const lastContent = (payload: WirePayload) => payload.messages.at(-1)?.content;
const lastTextPart = (content: unknown): unknown =>
	Array.isArray(content) ? (content as Array<{ type?: string }>).findLast(part => part.type === "text") : undefined;

const zaiGlm52 = completionsModel({
	id: "glm-5.2",
	provider: "zhipu-coding-plan",
	baseUrl: "https://open.bigmodel.cn/api/paas/v4",
	reasoning: true,
	compat: { thinkingFormat: "zai", reasoningContentField: "reasoning_content", supportsDeveloperRole: false },
});
const alibabaQwen38Flash = getBundledModel<"openai-completions">("alibaba-token-plan", "qwen3.8-flash");
const alibabaTokenPlanApiKey = serializeAlibabaTokenPlanCredential("sk-sp-test", "session_id=test");
const mistralSmallLatest = getBundledModel<"openai-completions">("mistral", "mistral-small-latest");
const kimiZai = fromGpt4oMini({
	provider: "moonshot",
	baseUrl: "https://api.moonshot.ai/v1",
	id: "kimi-k2.6",
	reasoning: true,
});

describe("openai-completions compatibility", () => {
	it("omits sampling params for OpenAI reasoning models", async () => {
		const model = fromGpt4oMini({ id: "gpt-5.6-luna", provider: "github-copilot" });
		expect(model.compat.supportsSamplingParams).toBe(false);
		expect((await capturePayload(model, undefined, { temperature: 0 })).temperature).toBeUndefined();
	});

	// Adjacent text blocks keep their byte sequence; the demoted-thinking separator is
	// only inserted for blocks carrying the kDemotedThinking marker.
	it.each<[string, AssistantMessage["content"], Partial<ResolvedOpenAICompat>, string]>([
		[
			"joins plain text blocks verbatim",
			[
				{ type: "text", text: "hello" },
				{ type: "text", text: " world" },
			],
			{},
			"hello world",
		],
		// Regression: thinking+text replay used to `.unshift` onto string content (TypeError).
		[
			"prepends thinking text when requiresThinkingAsText is set",
			[
				{ type: "thinking", thinking: "chain of thought" },
				{ type: "text", text: "final answer" },
			],
			{ requiresThinkingAsText: true },
			`${renderDemotedThinking(gpt4o.id, "chain of thought")} final answer`,
		],
		[
			"emits thinking-only content as a string when requiresThinkingAsText is set",
			[{ type: "thinking", thinking: "only thoughts" }],
			{ requiresThinkingAsText: true },
			renderDemotedThinking(gpt4o.id, "only thoughts"),
		],
	])("serializes assistant content as a plain string: %s", (_name, content, compat, expected) => {
		const messages = convertMessages(
			gpt4o,
			{ messages: [assistantMessage(content)] },
			{ ...genericCompat, ...compat },
		);
		expect(messages.find(message => message.role === "assistant")?.content).toBe(expected);
	});

	describe("system prompts", () => {
		const leading = (
			model: Model<"openai-completions">,
			compat?: Partial<ResolvedOpenAICompat>,
			systemPrompt = ["stable", "policy"],
		): unknown[] =>
			convertMessages(model, { systemPrompt, messages: [user("hello")] }, { ...model.compat, ...compat }).slice(
				0,
				systemPrompt.length + 1,
			);
		const separate = (role: string) => [
			{ role, content: "stable" },
			{ role, content: "policy" },
			{ role: "user", content: "hello" },
		];
		const coalesced = (role: string) => [
			{ role, content: "stable\n\npolicy" },
			{ role: "user", content: "hello" },
		];
		const reasoning = fromGpt4oMini({ reasoning: true });
		const custom = fromGpt4oMini({ provider: "custom", baseUrl: "https://example.invalid/v1" });
		const minimax = fromGpt4oMini({ provider: "minimax-code", baseUrl: "https://api.minimax.io/v1" });

		it.each<[string, Model<"openai-completions">, Partial<ResolvedOpenAICompat> | undefined, unknown[]]>([
			["keeps separate system messages", gpt4o, undefined, separate("system")],
			["uses developer messages for reasoning models", reasoning, undefined, separate("developer")],
			[
				"falls back to system without developer support",
				reasoning,
				{ supportsDeveloperRole: false },
				separate("system"),
			],
			[
				"coalesces when multi-system is disabled",
				gpt4o,
				{ supportsMultipleSystemMessages: false },
				coalesced("system"),
			],
			[
				"coalesces developer messages when multi-system is disabled",
				reasoning,
				{ supportsMultipleSystemMessages: false },
				coalesced("developer"),
			],
			[
				"honors an explicit multi-system override on an unknown host",
				custom,
				{ supportsMultipleSystemMessages: true },
				separate("system"),
			],
			// MiniMax error 2013.
			["coalesces on auto-detected MiniMax", minimax, undefined, coalesced("system")],
			// The Qwen 3.5+ chat template 500s on more than one leading system block.
			[
				"coalesces on the bundled Fireworks Qwen",
				getBundledModel<"openai-completions">("fireworks", "qwen3.7-plus"),
				undefined,
				coalesced("system"),
			],
		])("%s", (_name, model, compat, expected) => {
			expect(leading(model, compat).slice(0, expected.length)).toEqual(expected);
		});

		it("auto-detects single-system on unknown and MiniMax hosts", () => {
			expect(custom.compat.supportsMultipleSystemMessages).toBe(false);
			expect(minimax.compat.supportsMultipleSystemMessages).toBe(false);
		});

		// Moonshot's Kimi template rejects `developer` with `400 tokenization failed`; it is an
		// OpenAI extension, so non-OpenAI/Azure hosts default to `system`.
		it.each([
			["openai", "https://api.openai.com/v1", true],
			["azure", "https://example.openai.azure.com/openai", true],
			["moonshot", "https://api.moonshot.ai/v1", false],
			["openrouter", "https://openrouter.ai/api/v1", false],
			["groq", "https://api.groq.com/openai/v1", false],
			["github-copilot", "https://api.githubcopilot.com", false],
		])("defaults supportsDeveloperRole on %s to %p", (provider, baseUrl, expected) => {
			expect(fromGpt4oMini({ provider, baseUrl, reasoning: true }).compat.supportsDeveloperRole).toBe(expected);
		});

		it("emits system role for reasoning models on Moonshot", () => {
			const kimi = fromGpt4oMini({
				provider: "moonshot",
				baseUrl: "https://api.moonshot.ai/v1",
				id: "kimi-k2.5",
				reasoning: true,
			});
			expect(leading(kimi, undefined, ["sys"])).toEqual([
				{ role: "system", content: "sys" },
				{ role: "user", content: "hello" },
			]);
		});
	});

	it("reads usage from choice usage fallback", async () => {
		const result = await run(gpt4o, [
			chunk({
				choices: [
					{
						index: 0,
						delta: { content: "Hello" },
						usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 2 } },
					},
				],
			}),
			deltaChunk({}, "stop"),
		]);
		expect(result.usage).toMatchObject({ input: 10, output: 3, cacheRead: 2, totalTokens: 15 });
	});

	it("freezes DeepSeek response pricing across a UTC tariff transition", async () => {
		const model = getBundledModel("deepseek", "deepseek-v4-flash") as Model<"openai-completions">;
		const peakStart = Date.parse("2026-09-10T03:59:59Z");
		const offPeakStart = Date.parse("2026-09-10T04:00:00Z");
		let now = peakStart;
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		const release = Promise.withResolvers<void>();
		const encoder = new TextEncoder();
		const first = chunk({
			choices: [{ index: 0, delta: { content: "Hello" } }],
			usage: { prompt_tokens: 1_000_000, completion_tokens: 100_000 },
		});
		const final = chunk({
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 1_000_000, completion_tokens: 200_000 },
		});
		const fetchMock = recordingFetch(
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start: controller => controller.enqueue(encoder.encode(`data: ${JSON.stringify(first)}\n\n`)),
						async pull(controller) {
							await release.promise;
							controller.enqueue(encoder.encode(`data: ${JSON.stringify(final)}\n\ndata: [DONE]\n\n`));
							controller.close();
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
			[first, final],
		);
		try {
			const stream = streamOpenAICompletions(model, userContext(), { apiKey: "test-key", fetch: fetchMock });
			let initialCost: number | undefined;
			for await (const event of stream) {
				if (event.type === "text_delta") {
					initialCost = event.partial.usage.cost.total;
					now = offPeakStart;
					release.resolve();
				}
			}
			const peak = await stream.result();
			expect(initialCost).toBeCloseTo(0.42, 12);
			expect(peak.timestamp).toBe(peakStart);
			expect(peak.usage.cost.total).toBeCloseTo(0.54, 12);
			const offPeak = await streamOpenAICompletions(model, userContext(), {
				apiKey: "test-key",
				fetch: fetchMock,
			}).result();
			expect(offPeak.timestamp).toBe(offPeakStart);
			expect(offPeak.usage.cost.total).toBeCloseTo(0.27, 12);
		} finally {
			release.resolve();
			clock.mockRestore();
		}
	});

	it("preserves opaque tool-call IDs when replaying a custom Chat Completions turn", async () => {
		const model = completionsModel({
			id: "gateway-model",
			provider: "custom-gateway",
			baseUrl: "https://gateway.example/v1",
		});
		const id = "call_abc||gateway_state||opaque";
		const assistant = await run(model, [deltaChunk(toolCallDelta(id, "read", "{}")), deltaChunk({}, "tool_calls")]);
		expect(assistant.content[0]).toMatchObject({ type: "toolCall", id });

		const payload = await capturePayload(model, {
			messages: [user("Read"), assistant, toolResult(id, "done", { toolName: "read" })],
		});
		expect(payload.messages.slice(1)).toMatchObject([{ tool_calls: [{ id }] }, { role: "tool", tool_call_id: id }]);
	});

	it("keeps unindexed batched tool-call arguments isolated", async () => {
		const result = await run(gpt4o, [
			deltaChunk({
				tool_calls: [
					{ function: { name: "bash", arguments: '{"command":"echo hello"}' } },
					{ function: { name: "bash", arguments: '{"command":"echo goodbye"}' } },
				],
			}),
			deltaChunk({}, "tool_calls"),
		]);
		expect(result.content.map(block => block.type === "toolCall" && block.arguments)).toEqual([
			{ command: "echo hello" },
			{ command: "echo goodbye" },
		]);
	});

	it("routes unindexed batched tool-call continuation chunks back by array offset", async () => {
		const result = await run(gpt4o, [
			deltaChunk({
				tool_calls: [
					{ function: { name: "bash", arguments: '{"command":"echo hello"' } },
					{ function: { name: "bash", arguments: '{"command":"echo goodbye"' } },
				],
			}),
			deltaChunk({ tool_calls: [{ function: { arguments: "}" } }, { function: { arguments: "}" } }] }),
			deltaChunk({}, "tool_calls"),
		]);
		expect(result.content.map(block => block.type === "toolCall" && block.arguments)).toEqual([
			{ command: "echo hello" },
			{ command: "echo goodbye" },
		]);
	});

	it.each([
		[
			"root zero falls through to nested details",
			{ cached_tokens: 0, prompt_tokens_details: { cached_tokens: 49 } },
			49,
		],
		["missing root uses prompt cache hit tokens", { prompt_cache_hit_tokens: 41 }, 41],
		["standard nested details", { prompt_tokens_details: { cached_tokens: 37 } }, 37],
		[
			"all candidates zero",
			{ cached_tokens: 0, prompt_cache_hit_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } },
			0,
		],
		[
			"multiple non-zero fields keep priority order",
			{ cached_tokens: 11, prompt_cache_hit_tokens: 13, prompt_tokens_details: { cached_tokens: 17 } },
			11,
		],
	])("parses cached tokens: %s", (_name, fields, cacheRead) => {
		const usage = parseChunkUsage({ prompt_tokens: 100, completion_tokens: 3, ...fields }, gpt4o, undefined);
		expect(usage.cacheRead).toBe(cacheRead);
		expect(usage.input).toBe(100 - cacheRead);
	});

	it("sends Alibaba Qwen 3.8 Flash reasoning effort on the wire", async () => {
		expect(getSupportedEfforts(alibabaQwen38Flash)).toEqual([Effort.Minimal, Effort.Low, Effort.Medium, Effort.High]);
		const reasoning = clampThinkingLevelForModel(alibabaQwen38Flash, Effort.Minimal);
		expect(reasoning).toBe(Effort.Minimal);
		const payload = await capturePayload(alibabaQwen38Flash, undefined, {
			apiKey: alibabaTokenPlanApiKey,
			reasoning,
		});
		expectFields(payload, { enable_thinking: true, reasoning_effort: "minimal", thinking_budget: undefined });
	});

	it("replays Alibaba Qwen 3.8 Flash reasoning history", async () => {
		const model = alibabaQwen38Flash;
		const prior = assistantMessage(
			[
				{ type: "thinking", thinking: "Keep this decision.", thinkingSignature: "reasoning_content" },
				{ type: "text", text: "Indexed path." },
			],
			{ provider: model.provider, model: model.id },
		);
		const payload = await capturePayload(
			model,
			{ messages: [user("Choose."), prior, user("Continue.")] },
			{ apiKey: alibabaTokenPlanApiKey },
		);
		expect(payload.messages[1]).toMatchObject({ reasoning_content: "Keep this decision.", content: "Indexed path." });
	});

	describe("Z.AI dialect", () => {
		const withRead = userContext("hello", {
			tools: [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }],
		});

		it("sends reasoning_effort:max for the real Z.AI max tier and enables tool streaming", async () => {
			const payload = await capturePayload(zaiGlm52, withRead, { reasoning: "max", maxTokens: 65_536 });
			expectFields(payload, {
				thinking: { type: "enabled", clear_thinking: false },
				reasoning_effort: "max",
				tool_stream: true,
				max_tokens: 65_536,
			});
		});

		it("gives Zhipu GLM-5.4 the GLM-5.2 dialect: tool streaming and the full output cap", async () => {
			const glm54 = completionsModel({
				id: "glm-5.4",
				provider: "zhipu-coding-plan",
				baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
				reasoning: true,
				maxTokens: 131_072,
			});
			const payload = await capturePayload(glm54, withRead, { reasoning: "max", maxTokens: 200_000 });
			expectFields(payload, {
				thinking: { type: "enabled", clear_thinking: false },
				reasoning_effort: "max",
				tool_stream: true,
				max_tokens: 131_072,
			});
		});

		it("keeps Z.AI tool streaming disabled for native Kimi reasoning models", async () => {
			expect(kimiZai.compat).toMatchObject({ thinkingFormat: "zai", supportsReasoningEffort: true });
			const payload = await capturePayload(kimiZai, withRead, {
				reasoning: "high",
				toolChoice: { type: "tool", name: "read" },
			});
			expect(payload.tool_stream).toBeUndefined();
		});

		it("bakes the honest [high, max] Z.AI GLM-5.2 ladder with no effortMap", () => {
			expect(zaiGlm52.thinking?.efforts).toEqual([Effort.High, Effort.Max]);
			expect(zaiGlm52.thinking?.effortMap).toBeUndefined();
		});

		describe("preserved thinking (thinking.clear_thinking: false)", () => {
			// docs.z.ai/guides/capabilities/thinking-mode, "Preserved thinking": before GLM-5.4 the standard API
			// endpoint clears earlier reasoning unless the request sets `thinking.clear_thinking: false`.
			const zaiThinking = async (
				spec: Partial<ModelSpec<"openai-completions">> &
					Pick<ModelSpec<"openai-completions">, "id" | "provider" | "baseUrl">,
				options: OpenAICompletionsOptions,
			) => {
				const model = completionsModel({
					reasoning: true,
					compat: { thinkingFormat: "zai", reasoningContentField: "reasoning_content" },
					...spec,
				});
				return (await capturePayload(model, withRead, options)).thinking;
			};
			const zaiHost = { provider: "zai", baseUrl: "https://api.z.ai/api/paas/v4" };

			it("is sent to GLM 4.7 on the standard Z.AI endpoint", async () => {
				const thinking = await zaiThinking({ ...zaiHost, id: "glm-4.7" }, { reasoning: "high" });
				expect(thinking).toEqual({ type: "enabled", clear_thinking: false });
			});

			it("is sent for a local alias whose wire model is GLM 4.7", async () => {
				const thinking = await zaiThinking(
					{ ...zaiHost, id: "review-alias", requestModelId: "glm-4.7" },
					{ reasoning: "high" },
				);
				expect(thinking).toEqual({ type: "enabled", clear_thinking: false });
			});

			it("is sent to Zhipu's bundled coding endpoint model", async () => {
				const model = getBundledModel<"openai-completions">("zhipu-coding-plan", "glm-5.3");
				expect(model.compat.thinkingFormat).toBe("zai");
				const payload = await capturePayload(model, withRead, { reasoning: "high" });
				expect(payload.thinking).toEqual({ type: "enabled", clear_thinking: false });
			});

			it("is left out when thinking is disabled on a Z.AI host", async () => {
				const thinking = await zaiThinking({ ...zaiHost, id: "glm-4.7" }, { disableReasoning: true });
				expect(thinking).toEqual({ type: "disabled" });
			});

			it("is left out for a GLM 4.7 on a host that is neither Z.AI nor Zhipu", async () => {
				const thinking = await zaiThinking(
					{ provider: "custom", baseUrl: "https://gateway.example.com/v1", id: "glm-4.7" },
					{ reasoning: "high" },
				);
				expect(thinking).toEqual({ type: "enabled" });
			});

			it("is left out for a model that is not GLM on a Z.AI host", async () => {
				const thinking = await zaiThinking({ ...zaiHost, id: "qwen-4.8" }, { reasoning: "high" });
				expect(thinking).toEqual({ type: "enabled" });
			});

			it("is left out for GLM models before 4.7", async () => {
				const thinking = await zaiThinking({ ...zaiHost, id: "glm-4.6" }, { reasoning: "high" });
				expect(thinking).toEqual({ type: "enabled" });
			});
		});
	});

	it("treats finish_reason end as stop", async () => {
		const result = await run(gpt4o, [deltaChunk({ content: "done" }), deltaChunk({}, "end")]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "done" }]);
	});

	it("surfaces empty Ollama length completions as context-window errors", async () => {
		const model = fromGpt4oMini({ provider: "ollama", id: "local-12b", baseUrl: "http://ollama.invalid/v1" });
		const result = await run(model, [
			chunk({
				choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: "length" }],
				usage: { prompt_tokens: 8191, completion_tokens: 1, total_tokens: 8192 },
			}),
		]);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(
			"Model returned no content: prompt filled the context window; raise Ollama num_ctx or shorten the prompt.",
		);
		expect(result.content).toEqual([]);
		expect(result.usage).toMatchObject({ input: 8191, output: 1 });
	});

	it("preserves empty non-Ollama length completions for recovery", async () => {
		const model = fromGpt4oMini({ provider: "custom", baseUrl: "https://gateway.example/v1" });
		const result = await run(model, [deltaChunk({ role: "assistant", content: "" }, "length")]);
		expect(result.stopReason).toBe("length");
		expect(result.errorMessage).toBeUndefined();
		expect(result.content).toEqual([]);
	});

	it("injects compat.extraBody into OpenAI payload", async () => {
		const model = fromGpt4oMini({ compat: { extraBody: { gateway: "m1-01", controller: "mlx" } } });
		expect(await capturePayload(model)).toMatchObject({ gateway: "m1-01", controller: "mlx" });
	});

	it("preserves the streamed reasoning field name when replay requires reasoning content", async () => {
		const result = await run(gpt4o, [deltaChunk({ reasoning_text: "inspect" }), deltaChunk({}, "stop")]);
		expect(result.content).toContainEqual({
			type: "thinking",
			thinking: "inspect",
			thinkingSignature: "reasoning_text",
			summary: false,
			duration: expect.any(Number),
		});

		const messages = convertMessages(
			gpt4o,
			{ messages: [result] },
			{ ...gpt4o.compat, requiresReasoningContentForToolCalls: true },
		);
		const assistant = messages.find(message => message.role === "assistant");
		expect(assistant).toHaveProperty("reasoning_text", "inspect");
		expect(assistant).not.toHaveProperty("reasoning_content");
	});

	it("maps MiMo unsupported reasoning efforts to opencode-go accepted wire values", async () => {
		const spec = {
			id: "mimo-v2.5-pro",
			provider: "opencode-go",
			baseUrl: "https://opencode.ai/zen/go/v1",
			reasoning: true,
		};
		const model = completionsModel(spec);
		const routed = completionsModel({
			...spec,
			requestModelId: "mimo-v2.5-pro",
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.Medium, Effort.High],
				effortRouting: {
					off: "mimo-v2.5-pro",
					[Effort.Low]: "mimo-v2.5-pro-thinking",
					[Effort.Medium]: "mimo-v2.5-pro-thinking",
					[Effort.High]: "mimo-v2.5-pro-thinking",
				},
			},
			compat: { reasoningEffortMap: { minimal: "low", xhigh: "high" } },
		});
		for (const [reasoning, effort] of [
			["minimal", "low"],
			["xhigh", "high"],
		] as const) {
			expect((await capturePayload(model, undefined, { reasoning })).reasoning_effort).toBe(effort);
			expectFields(await capturePayload(routed, undefined, { reasoning }), {
				model: "mimo-v2.5-pro-thinking",
				reasoning_effort: effort,
			});
		}
	});

	it("uses the configured xhigh effort for custom OpenAI-compatible models", async () => {
		const model = completionsModel({
			id: "gpt-5.1",
			provider: "custom",
			baseUrl: "https://proxy.example.com/v1",
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] },
		});
		expect(getSupportedEfforts(model)).toContain(Effort.XHigh);
		const { result, fetch } = await runStream(model, userContext(), [deltaStream([{ content: "ok" }])], {
			reasoning: "xhigh",
		});
		expect(result.stopReason).toBe("stop");
		expect(fetch.bodies[0]?.reasoning_effort).toBe("xhigh");
	});
});

// GLM/Qwen hosts stream the DeepSeek dual-key `{"content":null,"reasoning_content":"…"}`;
// the reasoning becomes thinking and the null content is not coerced into empty text.
it("emits a thinking block for reasoning_content deltas paired with content:null", async () => {
	const model = fromGpt4oMini({ provider: "yunwu", baseUrl: "https://yunwu.ai/v1", id: "glm-5.2", reasoning: true });
	const result = await run(
		model,
		[
			deltaChunk({ content: null, reasoning_content: "分析" }),
			deltaChunk({ content: null, reasoning_content: "步骤" }),
			deltaChunk({ content: "2", reasoning_content: null }),
			deltaChunk({}, "stop"),
		],
		{ reasoning: "high" },
	);
	expect(result.content).toEqual([
		{
			type: "thinking",
			thinking: "分析步骤",
			thinkingSignature: "reasoning_content",
			summary: false,
			duration: expect.any(Number),
		},
		{ type: "text", text: "2" },
	]);
});

it.each(["minimax-code", "minimax-code-cn"] as const)(
	"omits unsupported MiniMax Token Plan thinking fields for %s",
	async provider => {
		const model = minimaxTokenPlanOpenAIModel(provider, "MiniMax-M2.5");
		const payload = await capturePayload(model, userContext("hello", { systemPrompt: ["stable", "policy"] }), {
			reasoning: "high",
		});
		expectFields(payload, {
			model: "MiniMax-M2.5",
			messages: [
				{ role: "system", content: "stable\n\npolicy" },
				{ role: "user", content: "hello" },
			],
			thinking: undefined,
			reasoning: undefined,
			reasoning_effort: undefined,
		});
	},
);

describe("kimi model detection via detectCompat", () => {
	const opencodeGo = (id: string, spec?: Partial<ModelSpec<"openai-completions">>) =>
		fromGpt4oMini({
			provider: "opencode-go",
			baseUrl: "https://opencode.ai/zen/go/v1",
			id,
			reasoning: true,
			...spec,
		});
	const moonshot = (id: string, reasoning = true) =>
		fromGpt4oMini({ provider: "moonshot", baseUrl: "https://api.moonshot.ai/v1", id, reasoning });
	const openrouter = (id: string, baseUrl = "https://openrouter.ai/api/v1") =>
		fromGpt4oMini({ provider: "openrouter", baseUrl, id, reasoning: true });
	const readTool: Tool = { name: "read", description: "Read", parameters: { type: "object", properties: {} } };
	const thinking = (text: string, signature: string) =>
		({ type: "thinking", thinking: text, thinkingSignature: signature }) as const;
	const readCall = { type: "toolCall", id: "call_abc", name: "read", arguments: { path: "README.md" } } as const;
	/** History ending in a `read` tool-call turn (authored by `model` unless `identity` overrides) and its result. */
	const toolReplay = (
		model: Model<"openai-completions">,
		content: AssistantMessage["content"],
		identity?: Partial<AssistantMessage>,
	) =>
		userContext("Summarize", {
			tools: [readTool],
			messages: [
				user("Summarize"),
				assistantMessage([...content, readCall], { provider: model.provider, model: model.id, ...identity }),
				toolResult("call_abc", "# Hello", { toolName: "read" }),
			],
		});
	const wireAssistant = (messages: unknown[]) =>
		messages.find(message => (message as { role: string }).role === "assistant") as Record<string, unknown>;
	const noReasoning = { reasoning_content: undefined, reasoning: undefined, reasoning_text: undefined };

	// The z.ai binary `thinking` field is Kimi's native Moonshot surface. Proxies speak
	// OpenAI `reasoning_effort`; defaulting them to zai regressed #827 and #1199 and would
	// mis-shape 14+ gateways. OpenRouter keeps its own object over the generic id match.
	it.each<
		[
			string,
			Model<"openai-completions">,
			ResolvedOpenAICompat["thinkingFormat"],
			ResolvedOpenAICompat["thinkingKeep"],
		]
	>([
		["Moonshot K2.5", moonshot("kimi-k2.5"), "zai", undefined],
		["Moonshot K2.6", moonshot("kimi-k2.6"), "zai", "all"],
		["OpenCode K2.6", opencodeGo("kimi-k2.6"), "openai", undefined],
		[
			"Kilo",
			fromGpt4oMini({
				provider: "kilo",
				baseUrl: "https://api.kilo.ai/api/gateway",
				id: "moonshotai/kimi-k2.6",
				reasoning: true,
			}),
			"openai",
			undefined,
		],
		["OpenRouter", openrouter("moonshotai/kimi-k2.6"), "openrouter", undefined],
	])("detects the %s Kimi thinking dialect", (_name, model, format, keep) => {
		expect(model.compat.thinkingFormat).toBe(format);
		expect(model.compat.thinkingKeep).toBe(keep);
	});

	it("sends OpenRouter Anthropic adaptive reasoning efforts 1:1 on the wire", async () => {
		const model = openrouter("anthropic/claude-fable-5");
		for (const effort of ["high", "xhigh", "max"] as const) {
			expect((await capturePayload(model, undefined, { reasoning: effort })).reasoning).toEqual({ effort });
		}
	});

	// #1071: OpenCode-Go/Zen handle reasoning server-side and reject client `reasoning_content`
	// ("Extra inputs are not permitted"), while other Kimi quirks still apply.
	it("does not inject or replay reasoning_content for kimi on opencode-go without thinking", () => {
		const model = opencodeGo("kimi-k2.5");
		expect(model.compat).toMatchObject({
			requiresReasoningContentForToolCalls: false,
			requiresAssistantContentForToolCalls: true,
		});
		for (const content of [
			[{ type: "text", text: "Let me research." }],
			[{ type: "text", text: "." }, thinking("plan", "reasoning")],
		] as const) {
			const turn = assistantMessage([...content, readCall], { provider: model.provider, model: model.id });
			expectFields(wireAssistant(convertMessages(model, { messages: [turn] }, model.compat)), noReasoning);
		}
	});

	const kimi26 = opencodeGo("kimi-k2.6");
	const refuselessKimi = getBundledModel<"openai-completions">("refuseless", "kimi-k3.1-pro-abliterated");
	it.each<{
		name: string;
		model: Model<"openai-completions">;
		content: AssistantMessage["content"];
		options: OpenAICompletionsOptions;
		assistant: Record<string, unknown>;
		payload?: Record<string, unknown>;
		identity?: Partial<AssistantMessage>;
	}>([
		// #1484: thinking-on requests reactivate the requirement; the streamed `reasoning` key
		// is coerced onto `reasoning_content` and never sent beside it (strict schema).
		{
			name: "kimi with thinking on",
			model: kimi26,
			content: [thinking("Need to read.", "reasoning")],
			options: { reasoning: "high" },
			assistant: { reasoning_content: "Need to read.", reasoning: undefined },
		},
		{
			name: "Kimi replaying another API's readable summaries without the encrypted item or duplicate prose",
			model: refuselessKimi,
			content: [
				{ type: "thinking", thinking: "Check the docs.", summary: true },
				{ type: "text", text: "Reading now." },
				{ type: "thinking", thinking: "Look in README.", summary: true, thinkingSignature: '{"id":"rs_prev"}' },
			],
			identity: { api: "openai-codex-responses", provider: "openai-codex", model: "gpt-6.3-astra" },
			options: { reasoning: "high" },
			assistant: {
				reasoning_content: "Check the docs.\nLook in README.",
				content: "Reading now.",
				reasoning_details: undefined,
			},
		},
		{
			name: "Kimi replaying another completions model's reasoning in its own field",
			model: refuselessKimi,
			content: [thinking("Check README.", "reasoning")],
			identity: { provider: "refuseless", model: "deepseek-v4.1-flash" },
			options: { reasoning: "high" },
			assistant: { reasoning_content: "Check README.", reasoning: undefined, content: "." },
		},
		{
			name: "Kimi retaining the tool-call placeholder when only opaque state survives",
			model: refuselessKimi,
			content: [thinking("", '{"id":"rs_prev","encrypted_content":"opaque"}')],
			identity: { api: "openai-codex-responses", provider: "openai-codex", model: "gpt-6.3-astra" },
			options: { reasoning: "high" },
			assistant: { reasoning_content: ".", reasoning_details: undefined },
		},
		{
			name: "kimi demoting cross-api reasoning",
			model: kimi26,
			content: [thinking("Cross-api.", "sig_from_anthropic")],
			identity: { api: "anthropic-messages", provider: "zai", model: "claude-compatible" },
			options: { reasoning: "high" },
			assistant: {
				content: renderDemotedThinking(kimi26.id, "Cross-api."),
				reasoning_content: "",
				reasoning: undefined,
				reasoning_text: undefined,
			},
		},
		// #1071 guard: thinking off keeps the override off.
		{
			name: "kimi with thinking off",
			model: kimi26,
			content: [{ type: "text", text: "Let me check." }],
			options: {},
			assistant: noReasoning,
		},
		// #1485: forced tool choice strips thinking from the body, so the override backs off too.
		{
			name: "kimi on a forced-tool turn",
			model: kimi26,
			content: [thinking("Plan first.", "reasoning_content")],
			options: { reasoning: "high", toolChoice: { type: "tool", name: "read" } },
			assistant: noReasoning,
			payload: { reasoning_effort: undefined },
		},
		// Unsupported forced tool_choice downgrades to auto instead of suppressing thinking.
		{
			name: "kimi without forced tool_choice support",
			model: opencodeGo("kimi-k2.7-code", { compat: { supportsForcedToolChoice: false } }),
			content: [thinking("Plan first.", "reasoning_content")],
			options: { reasoning: "high", toolChoice: { type: "tool", name: "read" } },
			assistant: { reasoning_content: "Plan first." },
			payload: { reasoning_effort: "high", tool_choice: "auto" },
		},
		// The Zen gateway invariant covers every opencode-go model (#1484 follow-up).
		...["deepseek-v4-flash", "glm-5.1", "qwen3.7-max", "mimo-v2-pro"].map(id => ({
			name: `${id} with thinking on`,
			model: opencodeGo(id),
			content: [thinking("Plan.", "reasoning")],
			options: { reasoning: "high" } as OpenAICompletionsOptions,
			assistant: { reasoning_content: "Plan.", reasoning: undefined },
		})),
		{
			name: "glm-5.1 with thinking off",
			model: opencodeGo("glm-5.1"),
			content: [thinking("Plan.", "reasoning")],
			options: {},
			assistant: noReasoning,
		},
	])("replays tool calls for $name", async ({ model, content, options, assistant, payload, identity }) => {
		const body = await capturePayload(model, toolReplay(model, content, identity), options);
		expectFields(wireAssistant(body.messages), assistant);
		if (payload) expectFields(body, payload);
	});

	// #7315: DeepSeek thinking on OpenCode gateways rejects a forced function; the descriptor
	// marks it unsupported, the selector downgrades, and the redundant "auto" is dropped so
	// reasoning survives (#1207). A custom id on the OpenCode URL is classified by baseUrl.
	it.each([
		["opencode-zen", "https://opencode.ai/zen/v1", "deepseek-v4-flash", undefined],
		["my-opencode", "https://opencode.ai/zen/v1", "deepseek-v4-flash", undefined],
		[
			"nvidia",
			"https://integrate.api.nvidia.com/v1",
			"deepseek-ai/deepseek-v4-flash",
			{ type: "function", function: { name: "read" } },
		],
	])("scopes the DeepSeek forced tool_choice downgrade (%s)", async (provider, baseUrl, id, toolChoice) => {
		const model = completionsModel({ id, provider, baseUrl, reasoning: true });
		expect(model.compat.supportsForcedToolChoice).toBe(toolChoice !== undefined);
		const payload = await capturePayload(model, userContext("do it", { tools: [readTool] }), {
			reasoning: "high",
			toolChoice: { type: "tool", name: "read" },
		});
		expect(payload.tool_choice).toEqual(toolChoice);
		expect(payload.tools?.map(tool => tool.function.name)).toEqual(["read"]);
	});

	it.each([
		["kimi-k2.5 with thinking", moonshot("kimi-k2.5"), expect.stringMatching(/.+/)],
		// Thinking-disabled forced tool calls still need the placeholder on direct Moonshot.
		["kimi-k2.6 without reasoning", moonshot("kimi-k2.6", false), "."],
	])("injects a reasoning_content placeholder on Moonshot for %s", (_name, model, expected) => {
		expect(model.compat).toMatchObject({ thinkingFormat: "zai", requiresReasoningContentForToolCalls: true });
		const turn = assistantMessage([{ type: "text", text: "Let me research." }, readCall], {
			provider: model.provider,
			model: model.id,
		});
		expect(wireAssistant(convertMessages(model, { messages: [turn] }, model.compat)).reasoning_content).toEqual(
			expected,
		);
	});

	it("does not flag non-kimi opencode-go models", () => {
		expect(opencodeGo("some-other-model", { reasoning: false }).compat).toMatchObject({
			requiresReasoningContentForToolCalls: false,
			requiresAssistantContentForToolCalls: false,
		});
	});

	// `requiresAssistantContentForToolCalls` keys directly off the provider-agnostic id match.
	it.each([moonshot("kimi-k2.5"), moonshot("kimi-k1.5"), moonshot("kimi-k2-5"), openrouter("moonshotai/kimi-k2-5")])(
		"matches kimi model id %#",
		model => {
			expect(model.compat.requiresReasoningContentForToolCalls).toBe(true);
			if (model.provider === "moonshot") expect(model.compat.requiresAssistantContentForToolCalls).toBe(true);
		},
	);

	// Moonshot K2.6 `thinking.keep: "all"` preserves historical reasoning across tool calls.
	// It is K2.6-only (older models reject unknown fields) and Moonshot-host-only; forced
	// tool turns disable thinking entirely, and `keep` must not resurrect there.
	it.each<[string, Model<"openai-completions">, OpenAICompletionsOptions, unknown, boolean?]>([
		[
			"a non-Moonshot host with a kimi-k2.6 id",
			openrouter("kimi-k2.6", "https://example.com/v1"),
			{ reasoning: "high" },
			undefined,
		],
		["kimi-k2.5", moonshot("kimi-k2.5"), { reasoning: "high" }, { type: "enabled" }],
		["OpenRouter-hosted K2.6", openrouter("moonshotai/kimi-k2.6"), { reasoning: "high" }, undefined],
		[
			"a forced-tool turn",
			moonshot("kimi-k2.6"),
			{ reasoning: "high", toolChoice: { type: "tool", name: "read" } },
			{ type: "disabled" },
		],
		[
			"a Fireworks router id",
			fromGpt4oMini({
				provider: "fireworks",
				baseUrl: "https://api.fireworks.ai/inference/v1",
				id: "accounts/fireworks/routers/kimi-k2.6",
				reasoning: true,
			}),
			{ reasoning: "high" },
			undefined,
		],
	])("sends Moonshot thinking %# for %s", async (_name, model, options, expected) => {
		const payload = await capturePayload(model, userContext("go", { tools: [readTool] }), options);
		expect(payload.thinking).toEqual(expected);
	});

	it("sends thinking.keep='all' alongside the replayed reasoning on Moonshot K2.6", async () => {
		const model = moonshot("kimi-k2.6");
		const payload = await capturePayload(model, toolReplay(model, [thinking("Read first.", "reasoning_content")]), {
			reasoning: "high",
		});
		expectFields(payload, { thinking: { type: "enabled", keep: "all" }, stream: true });
		expect(wireAssistant(payload.messages).reasoning_content).toBe("Read first.");
	});
});

describe("NVIDIA NIM DeepSeek special-token stripping", () => {
	const nvidia = (id: string) =>
		fromGpt4oMini({ provider: "nvidia", baseUrl: "https://integrate.api.nvidia.com/v1", id, reasoning: true });
	const deepseek = nvidia("deepseek-ai/deepseek-v4-flash");

	it.each([
		["strips leaked DSML markers", deepseek, ["Sure.<｜DSML｜tool_calls｜>I'll help."], "Sure.I'll help."],
		["holds back a token split across chunks", deepseek, ["Hello <｜tool_calls", "_begin｜>world"], "Hello world"],
		// At end of stream a partial may be real text, so it is emitted verbatim.
		["flushes a dangling partial open delimiter", deepseek, ["trailing <｜"], "trailing <｜"],
		[
			"leaves non-deepseek nvidia models alone",
			nvidia("meta/llama-3.3-70b-instruct"),
			["keep <｜as-is｜> please"],
			"keep <｜as-is｜> please",
		],
	])("%s", async (_name, model, contents, expected) => {
		const result = await run(model, [...contents.map(content => deltaChunk({ content })), deltaChunk({}, "stop")]);
		expect(result.content).toEqual([{ type: "text", text: expected }]);
	});

	// Leaked chat-template markers on DeepSeek providers, including partials split across chunks.
	it.each([
		[["去改前端交互描述：", "<｜Assistant｜>\n\n", "让我找到对应位置并修改。"]],
		[["去改前端交互描述：<｜Ass", "istant｜>\n\n让我找到对应位置并修改。"]],
	])("strips DeepSeek chat-template markers from %j", async contents => {
		const model = getBundledModel<"openai-completions">("deepseek", "deepseek-v4-flash");
		const result = await run(model, [...contents.map(content => deltaChunk({ content })), deltaChunk({}, "stop")]);
		expect(result.content).toEqual([{ type: "text", text: "去改前端交互描述：让我找到对应位置并修改。" }]);
	});
});

describe("OpenRouter routing variants", () => {
	it.each([
		["anthropic/claude-haiku-latest", undefined, "anthropic/claude-haiku-latest"],
		["anthropic/claude-haiku-latest", "", "anthropic/claude-haiku-latest"],
		["anthropic/claude-haiku-latest", "nitro", "anthropic/claude-haiku-latest:nitro"],
		// An explicit variant (user-typed or baked into the catalog id) wins.
		["anthropic/claude-haiku-latest:nitro", "exacto", "anthropic/claude-haiku-latest:nitro"],
		["deepseek/deepseek-v3.1-terminus:exacto", "nitro", "deepseek/deepseek-v3.1-terminus:exacto"],
		["opaque-id", "nitro", "opaque-id:nitro"],
	])("applyOpenRouterRoutingVariant(%p, %p) = %p", (id, variant, expected) => {
		expect(applyOpenRouterRoutingVariant(id, variant)).toBe(expected);
	});

	const sonnet = getBundledModel<"openai-completions">("openrouter", "anthropic/claude-sonnet-4.6");
	it.each([
		["appends the variant on OpenRouter", sonnet, `${sonnet.id}:nitro`],
		[
			"keeps an explicit id variant",
			buildModel({
				...sonnet,
				id: `${sonnet.id}:online`,
				compat: sonnet.compatConfig,
			} as ModelSpec<"openai-completions">),
			`${sonnet.id}:online`,
		],
		["ignores non-OpenRouter providers", gpt4o, gpt4o.id],
	])("%s", async (_name, model, expected) => {
		expect((await capturePayload(model, undefined, { openrouterVariant: "nitro" })).model).toBe(expected);
	});
});

describe("anthropic cache control for OpenAI-compatible chat completions", () => {
	// Not LiteLLM: its KDL rule opts Claude into Anthropic markers.
	const claudeProxy = (compat?: OpenAICompat) =>
		fromGpt4oMini({ provider: "custom-proxy", baseUrl: "https://proxy.example/v1", id: "claude-opus-4-8", compat });
	const sonnet = getBundledModel<"openai-completions">("openrouter", "anthropic/claude-sonnet-4.6");

	it.each([
		["compat requests Anthropic markers", claudeProxy({ cacheControlFormat: "anthropic" })],
		["OpenRouter Anthropic detection", sonnet],
	])("injects cache_control when %s", async (_name, model) => {
		const part = lastTextPart(lastContent(await capturePayload(model, userContext("cache me"))));
		expect(part).toEqual({ type: "text", text: "cache me", cache_control: { type: "ephemeral" } });
	});

	it("anchors Anthropic cache_control on the trailing tool result during a tool loop", async () => {
		const call = assistantMessage([{ type: "toolCall", id: "call_read", name: "read", arguments: {} }], {
			provider: sonnet.provider,
			model: sonnet.id,
		});
		const payload = await capturePayload(sonnet, {
			messages: [user("cache me"), call, toolResult("call_read", "Read image", { toolName: "read" })],
		});
		const [first, assistant, tool] = payload.messages;
		// Empty tool-call content stays a string: a cache_control'd empty text part is rejected.
		expect(assistant?.content).toBe("");
		expect((lastTextPart(first?.content) as { cache_control?: unknown } | undefined)?.cache_control).toBeUndefined();
		expect(tool).toMatchObject({
			role: "tool",
			content: [{ type: "text", text: "Read image", cache_control: { type: "ephemeral" } }],
		});
	});

	it("does not infer Anthropic cache_control for custom Claude ids without compat", async () => {
		expect(lastContent(await capturePayload(claudeProxy(), userContext("cache me")))).toBe("cache me");
	});
});

describe("Moonshot Flavored JSON Schema tool normalization", () => {
	const probeTools: Tool[] = [
		{
			name: "github",
			description: "gh",
			parameters: {
				type: "object",
				properties: { op: { anyOf: [{ const: "pr_checkout" }, { const: "pr_create" }], description: "op" } },
				required: ["op"],
				additionalProperties: false,
			},
		},
		{
			name: "find",
			description: "find",
			parameters: {
				type: "object",
				properties: { paths: { type: "array", minItems: 1, items: { type: "string" } } },
				required: ["paths"],
				additionalProperties: false,
			},
		},
		{
			name: "task",
			description: "task",
			parameters: {
				type: "object",
				properties: { tasks: { type: "array", items: { type: "object", properties: { outputSchema: true } } } },
			},
		},
	];

	// The const-union → enum collapse is a universal wire optimization; `minItems` and the
	// boolean `true` schema prove MFJS gating.
	it.each<
		[string, Model<"openai-completions">, ResolvedOpenAICompat["toolSchemaFlavor"], number | undefined, unknown]
	>([
		[
			"rewrites to MFJS on native Moonshot",
			fromGpt4oMini({ provider: "moonshot", baseUrl: "https://api.moonshot.ai/v1", id: "kimi-k2.5" }),
			"moonshot-mfjs",
			undefined,
			{},
		],
		[
			"leaves raw JSON Schema on other hosts",
			fromGpt4oMini({ provider: "custom", baseUrl: "https://api.example.com/v1", id: "local-model" }),
			undefined,
			1,
			true,
		],
	])("%s", async (_name, model, flavor, minItems, outputSchema) => {
		expect(model.compat.toolSchemaFlavor).toBe(flavor);
		const payload = await capturePayload(model, userContext("go", { tools: probeTools }));
		const props = (name: string) =>
			payload.tools?.find(tool => tool.function.name === name)?.function.parameters?.properties as Record<
				string,
				Record<string, unknown>
			>;
		expect(props("github").op).toEqual({ type: "string", enum: ["pr_checkout", "pr_create"], description: "op" });
		expect(props("find").paths?.minItems).toBe(minItems);
		expect(props("task").tasks).toHaveProperty(["items", "properties", "outputSchema"], outputSchema);
	});
});

const toolProps = (payload: WirePayload, name: string) => {
	const params = payload.tools?.find(tool => tool.function.name === name)?.function.parameters;
	if (!params) throw new Error(`tool ${name} not in payload`);
	return { params, properties: params.properties as Record<string, Record<string, unknown> | boolean> };
};

// MCP tools (e.g. Grafana's update_dashboard) declare JSON Schema type arrays; Copilot's
// Gemini backend answers them with a blank 400.
describe("GitHub Copilot Gemini tool schemas (issue #20198)", () => {
	const mcpTool: Tool = {
		name: "mcp__grafana_update_dashboard",
		description: "update a dashboard",
		parameters: {
			type: "object",
			properties: {
				value: { type: ["string", "number", "integer", "boolean", "object", "array", "null"] },
				folder: { type: ["string", "null"] },
			},
		},
	};
	const wireProperties = async (id: string) =>
		toolProps(
			await capturePayload(
				fromGpt4oMini({
					provider: "github-copilot",
					baseUrl: "https://api.enterprise.githubcopilot.com",
					id,
					name: id,
				}),
				userContext("go", { tools: [mcpTool] }),
			),
			mcpTool.name,
		).properties;

	it("scalarizes type arrays for Gemini models", async () => {
		const properties = await wireProperties("gemini-4-hydrogen");
		expect(JSON.stringify(properties)).not.toContain('"type":[');
		expect(properties.folder).toEqual({ type: "string", nullable: true });
		expect(properties.value).toMatchObject({ nullable: true, anyOf: expect.arrayContaining([{ type: "integer" }]) });
	});

	it("keeps standard JSON Schema for non-Gemini Copilot models", async () => {
		expect((await wireProperties("gpt-5.5")).folder).toEqual({ type: ["string", "null"] });
	});
});

describe("grammar tool-schema normalization (issue #5914)", () => {
	const primitiveUnion = { anyOf: ["string", "number", "boolean", "object", "array", "null"].map(type => ({ type })) };
	// An open field (`{}`) becomes a bare boolean `true` after empty-schema normalization
	// (#1179); the `task` tool ships exactly this via `outputSchema`.
	const openFieldTool: Tool = {
		name: "task",
		description: "spawn",
		parameters: {
			type: "object",
			properties: {
				outputSchema: {},
				nested: { type: "object", properties: { value: { type: "string" } }, additionalProperties: false },
				env: { type: "object", additionalProperties: { type: "object", properties: { metadata: {} } } },
			},
			additionalProperties: false,
		},
	};
	const local = fromGpt4oMini({ provider: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1", id: "qwen3-coder" });
	const remote = fromGpt4oMini({ provider: "custom", baseUrl: "https://api.example.com/v1", id: "remote-model" });

	// Bare booleans (also inside schema-valued additionalProperties) widen to a union the
	// GBNF converter compiles; closed objects keep `additionalProperties: false`.
	it("widens bare boolean subschemas on grammar hosts and keeps additionalProperties:false", async () => {
		const { params, properties } = toolProps(
			await capturePayload(local, userContext("go", { tools: [openFieldTool] })),
			"task",
		);
		expect(properties.outputSchema).toEqual(primitiveUnion);
		expect(params.additionalProperties).toBe(false);
		expect(properties.nested).toMatchObject({ additionalProperties: false });
		expect(properties.env).toMatchObject({ additionalProperties: { properties: { metadata: primitiveUnion } } });
	});

	it("leaves the wire schema untouched on non-grammar hosts", async () => {
		expect(remote.compat.toolSchemaFlavor).toBeUndefined();
		const { properties } = toolProps(
			await capturePayload(remote, userContext("go", { tools: [openFieldTool] })),
			"task",
		);
		expect(properties.outputSchema).toBe(true);
	});
});

describe("mistral prompt_cache_key regression (#15079)", () => {
	it("sends the session-stable prompt_cache_key unless cache retention is disabled", async () => {
		expect(mistralSmallLatest.compat.supportsPromptCacheKey).toBe(true);
		const sessionId = "regression-session-15079";
		expect((await capturePayload(mistralSmallLatest, undefined, { sessionId })).prompt_cache_key).toBe(sessionId);
		expect(
			await capturePayload(mistralSmallLatest, undefined, { sessionId, cacheRetention: "none" }),
		).not.toHaveProperty("prompt_cache_key");
	});
});

describe("mistral Vibe billing attribution, x-affinity, and modern tool compat", () => {
	let prevMistralApiBilling: string | undefined;
	let prevOpenAiBaseUrl: string | undefined;
	beforeEach(() => {
		prevMistralApiBilling = process.env.PI_MISTRAL_API_BILLING;
		prevOpenAiBaseUrl = process.env.OPENAI_BASE_URL;
		delete process.env.PI_MISTRAL_API_BILLING;
		delete process.env.OPENAI_BASE_URL;
	});
	afterEach(() => {
		if (prevMistralApiBilling === undefined) delete process.env.PI_MISTRAL_API_BILLING;
		else process.env.PI_MISTRAL_API_BILLING = prevMistralApiBilling;
		if (prevOpenAiBaseUrl === undefined) delete process.env.OPENAI_BASE_URL;
		else process.env.OPENAI_BASE_URL = prevOpenAiBaseUrl;
	});

	const captureWire = async (
		model: Model<"openai-completions">,
		options?: OpenAICompletionsOptions,
	): Promise<{ headers: Record<string, string>; body: WirePayload }> => {
		const { fetch: fetchMock } = await runStream(
			model,
			userContext("ping"),
			[[deltaChunk({ content: "ok" }, "stop")]],
			{ apiKey: "test-vibe-key", ...options },
		);
		expect(fetchMock.headers.length).toBeGreaterThan(0);
		expect(fetchMock.bodies.length).toBeGreaterThan(0);
		return {
			headers: Object.fromEntries(fetchMock.headers[0]!.entries()),
			body: fetchMock.bodies[0]!,
		};
	};

	it("sends Vibe CLI User-Agent, x-affinity, and telemetry metadata on api.mistral.ai requests", async () => {
		const sessionId = "vibe-session-1207";
		const model = getBundledModel<"openai-completions">("mistral", "mistral-large-4");
		const { headers, body } = await captureWire(model, {
			sessionId,
			parentSessionId: "parent-session-42",
		});

		expect(headers["user-agent"]).toBe("mistral-client-python/Mistral-Vibe/3.2.1");
		expect(headers["x-affinity"]).toBe(sessionId);
		expect(headers["x-session-id"]).toBeUndefined();
		expect(body.prompt_cache_key).toBe(sessionId);
		expect(body.metadata).toMatchObject({
			agent_entrypoint: "cli",
			client_name: "vibe_cli",
			call_type: "main_call",
			call_source: "vibe_code",
			session_id: sessionId,
			parent_session_id: "parent-session-42",
			message_id: expect.any(String),
		});
	});

	it("suppresses x-affinity, prompt_cache_key, and session correlation when cacheRetention is none", async () => {
		const sessionId = "no-cache-session-99";
		const model = getBundledModel<"openai-completions">("mistral", "mistral-large-4");
		const { headers, body } = await captureWire(model, {
			sessionId,
			parentSessionId: "parent-should-not-leak",
			cacheRetention: "none",
		});

		expect(headers["user-agent"]).toBe("mistral-client-python/Mistral-Vibe/3.2.1");
		expect(headers["x-affinity"]).toBeUndefined();
		expect(headers["x-session-id"]).toBeUndefined();
		expect(body).not.toHaveProperty("prompt_cache_key");
		expect(body.metadata).toMatchObject({
			call_source: "vibe_code",
			client_name: "vibe_cli",
		});
		expect((body.metadata as Record<string, string>).session_id).not.toBe(sessionId);
		expect(body.metadata).not.toHaveProperty("parent_session_id");
	});

	it("suppresses Vibe attribution when PI_MISTRAL_API_BILLING is truthy or targeting non-official hosts", async () => {
		const prev = process.env.PI_MISTRAL_API_BILLING;
		const model = getBundledModel<"openai-completions">("mistral", "mistral-large-4");
		try {
			process.env.PI_MISTRAL_API_BILLING = "1";
			const optedOut = await captureWire(model, { sessionId: "api-only-session" });
			expect(optedOut.body).not.toHaveProperty("metadata");
			expect(optedOut.headers["user-agent"]).not.toBe("mistral-client-python/Mistral-Vibe/3.2.1");
			// Cache affinity still works when opting into API billing.
			expect(optedOut.headers["x-affinity"]).toBe("api-only-session");
			expect(optedOut.body.prompt_cache_key).toBe("api-only-session");

			process.env.PI_MISTRAL_API_BILLING = "0";
			const enabled = await captureWire(model, { sessionId: "vibe-enabled-session" });
			expect(enabled.body.metadata).toMatchObject({ call_source: "vibe_code" });
		} finally {
			if (prev === undefined) delete process.env.PI_MISTRAL_API_BILLING;
			else process.env.PI_MISTRAL_API_BILLING = prev;
		}

		for (const baseUrl of [
			"http://127.0.0.1:4000/v1",
			"http://api.mistral.ai/v1",
			"https://api.mistral.ai.evil.com/v1",
		]) {
			const nonOfficial = completionsModel({ id: "mistral-large-4", provider: "mistral", baseUrl });
			const res = await captureWire(nonOfficial, { sessionId: "proxy-session" });
			expect(res.body).not.toHaveProperty("metadata");
			expect(res.headers["user-agent"]).not.toBe("mistral-client-python/Mistral-Vibe/3.2.1");
			expect(res.headers["x-affinity"]).toBeUndefined();
			expect(res.headers["x-session-id"]).toBe("proxy-session");
		}

		const regional = completionsModel({
			id: "mistral-large-4",
			provider: "mistral",
			baseUrl: "https://eu.api.mistral.ai/v1",
		});
		const regionalRes = await captureWire(regional, { sessionId: "eu-session" });
		expect(regionalRes.body.metadata).toMatchObject({ call_source: "vibe_code", session_id: "eu-session" });
		expect(regionalRes.headers["user-agent"]).toBe("mistral-client-python/Mistral-Vibe/3.2.1");
		expect(regionalRes.headers["x-affinity"]).toBe("eu-session");
		expect(regionalRes.headers["x-session-id"]).toBeUndefined();
	});

	it("gates Mistral Vibe headers and x-affinity on the resolved baseUrl when model.baseUrl is omitted at request setup", () => {
		const omittedUrlModel = {
			id: "mistral-large-4",
			api: "openai-completions" as const,
			provider: "mistral" as const,
			reasoning: true,
		};
		const fallbackSetup = resolveOpenAIRequestSetup(omittedUrlModel, {
			apiKey: "test-vibe-key",
			messages: [],
			defaultBaseUrl: "https://api.openai.com/v1",
			sessionId: "omitted-url-session",
			promptCacheSessionId: "omitted-url-session",
			prependHeaders: resolvedBaseUrl =>
				isMistralVibeAttributionEnabled(omittedUrlModel, resolvedBaseUrl) ? mistralVibeClientHeaders() : undefined,
		});
		expect(fallbackSetup.baseUrl).toBe("https://api.openai.com/v1");
		expect(fallbackSetup.headers["User-Agent"]).not.toBe("mistral-client-python/Mistral-Vibe/3.2.1");
		expect(fallbackSetup.headers["x-affinity"]).toBeUndefined();
		expect(fallbackSetup.headers["x-session-id"]).toBe("omitted-url-session");

		process.env.OPENAI_BASE_URL = "https://api.mistral.ai/v1";
		const envSetup = resolveOpenAIRequestSetup(omittedUrlModel, {
			apiKey: "test-vibe-key",
			messages: [],
			defaultBaseUrl: "https://api.openai.com/v1",
			sessionId: "env-mistral-session",
			promptCacheSessionId: "env-mistral-session",
			prependHeaders: resolvedBaseUrl =>
				isMistralVibeAttributionEnabled(omittedUrlModel, resolvedBaseUrl) ? mistralVibeClientHeaders() : undefined,
		});
		expect(envSetup.baseUrl).toBe("https://api.mistral.ai/v1");
		expect(envSetup.headers["User-Agent"]).toBe("mistral-client-python/Mistral-Vibe/3.2.1");
		expect(envSetup.headers["x-affinity"]).toBe("env-mistral-session");
		expect(envSetup.headers["x-session-id"]).toBeUndefined();
	});

	it("merges caller extraBody.metadata (including non-string values) over Vibe defaults and lets caller headers override case-insensitively", async () => {
		const model = buildModel({
			...getBundledModel<"openai-completions">("mistral", "mistral-large-4"),
			compat: {
				extraBody: {
					metadata: { team: "platform", call_type: "custom_call", debug: true, nested: { retries: 2 } },
				},
			},
		});
		const { headers, body } = await captureWire(model, {
			sessionId: "merge-session",
			headers: { "User-Agent": "CustomClient/1.0", "x-affinity": "custom-affinity" },
		});
		expect(headers["user-agent"]).toBe("CustomClient/1.0");
		expect(headers["x-affinity"]).toBe("custom-affinity");
		expect(body.metadata).toMatchObject({
			call_source: "vibe_code",
			call_type: "custom_call",
			team: "platform",
			debug: true,
			nested: { retries: 2 },
			session_id: "merge-session",
		});

		const lower = await captureWire(model, {
			sessionId: "merge-session-lower",
			headers: { "user-agent": "LowerClient/2.0", "X-Affinity": "upper-affinity" },
		});
		expect(lower.headers["user-agent"]).toBe("LowerClient/2.0");
		expect(lower.headers["x-affinity"]).toBe("upper-affinity");
	});

	it("preserves native parallel tool_call IDs and avoids synthetic post-tool assistant turns on modern Vibe models", () => {
		const model = getBundledModel<"openai-completions">("mistral", "deepseek-v4-1-flash-1017");
		expect(model.compat.requiresMistralToolIds).toBe(false);
		expect(model.compat.requiresAssistantAfterToolResult).toBe(false);
		expect(model.compat.reasoningDisableMode).toBe("none-effort");
		expect(model.compat.promptCacheSessionHeader).toBeUndefined();
		const id1 = "chatcmpl-tool-bd870be848d3e2b4";
		const id2 = "call_openai_long_id_1234567890abcd";
		const wire = convertMessages(
			model,
			{
				messages: [
					user("run two reads"),
					{
						...assistantMessage([
							{ type: "toolCall", id: id1, name: "read", arguments: { path: "a.txt" } },
							{ type: "toolCall", id: id2, name: "read", arguments: { path: "b.txt" } },
						]),
						provider: "mistral",
						model: model.id,
					},
					toolResult(id1, "A", { toolName: "read" }),
					toolResult(id2, "B", { toolName: "read" }),
					user("summarize both"),
				],
			},
			model.compat,
		);
		const asst = wire.find(m => m.role === "assistant");
		const toolCalls = asst && "tool_calls" in asst && Array.isArray(asst.tool_calls) ? asst.tool_calls : [];
		expect(toolCalls.map(tc => tc.id)).toEqual([id1, id2]);
		const toolIds = wire
			.filter((m): m is Extract<(typeof wire)[number], { role: "tool" }> => m.role === "tool")
			.map(m => m.tool_call_id);
		expect(toolIds).toEqual([id1, id2]);
		// User message follows tool results directly with no synthetic assistant bridge.
		expect(wire.map(m => m.role)).toEqual(["user", "assistant", "tool", "tool", "user"]);
	});

	it("applies live-verified effort ladders and none-effort disable mode across Mistral aliases", async () => {
		for (const id of [
			"mistral-medium-latest",
			"mistral-medium-2604",
			"mistral-small-latest",
			"magistral-medium-latest",
		]) {
			const model = getBundledModel<"openai-completions">("mistral", id);
			expect(getSupportedEfforts(model)).toEqual([Effort.High]);
			expect(model.compat.reasoningDisableMode).toBe("none-effort");
			const offPayload = await capturePayload(model, undefined, { disableReasoning: true });
			expect(offPayload.reasoning_effort).toBe("none");
			const highPayload = await capturePayload(model, undefined, { reasoning: Effort.High });
			expect(highPayload.reasoning_effort).toBe("high");
		}

		const largeLatest = getBundledModel<"openai-completions">("mistral", "mistral-large-latest");
		expect(getSupportedEfforts(largeLatest)).toEqual([Effort.Low, Effort.Medium, Effort.High]);

		const deepseek = getBundledModel<"openai-completions">("mistral", "deepseek-v4-1-flash-1017");
		expect(getSupportedEfforts(deepseek)).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect((await capturePayload(deepseek, undefined, { disableReasoning: true })).reasoning_effort).toBe("none");

		const glmAlias = buildModel({
			id: "glm-5-latest",
			name: "GLM 5 Latest",
			api: "openai-completions",
			provider: "mistral",
			baseUrl: "https://api.mistral.ai/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1048576,
			maxTokens: 131072,
		});
		expect(getSupportedEfforts(glmAlias)).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(glmAlias.thinking?.requiresEffort).toBe(true);
	});
});

// docs.mistral.ai: GLM 5.3 and Flash take low/high/max; Large 4 takes low/medium/high.
describe("Mistral reasoning_effort ladders (#19265)", () => {
	it.each([
		["zai-glm-5-3", [Effort.Low, Effort.High, Effort.Max]],
		["zai-glm-5-3-flash", [Effort.Low, Effort.High, Effort.Max]],
		["mistral-large-4", [Effort.Low, Effort.Medium, Effort.High]],
		["mistral-large-4-0", [Effort.Low, Effort.Medium, Effort.High]],
	] as const)("offers %s only documented efforts and sends them on the wire", async (id, efforts) => {
		const model = getBundledModel<"openai-completions">("mistral", id);
		expect(getSupportedEfforts(model)).toEqual([...efforts]);
		const send = async (requested: Effort) =>
			(await capturePayload(model, undefined, { reasoning: clampThinkingLevelForModel(model, requested) }))
				.reasoning_effort;
		for (const effort of efforts) expect(await send(effort)).toBe(effort);
		// An undocumented effort is clamped to a documented value, never sent as-is.
		for (const requested of [Effort.Minimal, Effort.Medium, Effort.XHigh, Effort.Max]) {
			if (!(efforts as readonly Effort[]).includes(requested))
				expect(efforts as readonly unknown[]).toContain(await send(requested));
		}
	});
});

// Mistral Medium 3.5 streams `delta.content` as typed parts; appending verbatim gave `[object Object]`.
it.each([
	[[[{ type: "text", text: "Hello" }], [{ type: "text", text: ", world" }]], "Hello, world"],
	[
		[
			"plain ",
			[
				{ type: "text", text: "and " },
				{ type: "text", text: "typed" },
			],
		],
		"plain and typed",
	],
])("normalizes Mistral typed content parts %j", async (contents, expected) => {
	const model = getBundledModel<"openai-completions">("mistral", "mistral-medium-2604");
	const result = await run(model, [...contents.map(content => deltaChunk({ content })), deltaChunk({}, "stop")]);
	expect(result.content).toEqual([{ type: "text", text: expected }]);
});

// Qwen 3.6 takes `default` (thinking) or `none`; Qwen 3.8 takes low/medium/high.
it("sends each Groq Qwen only an effort value Groq accepts", async () => {
	const qwen36 = getBundledModel<"openai-completions">("groq", "qwen/qwen3.6-27b");
	expectFields(await capturePayload(qwen36, undefined, { reasoning: "high" }), {
		reasoning_effort: "default",
		enable_thinking: undefined,
	});
	const qwen38 = getBundledModel<"openai-completions">("groq", "qwen/qwen3.8-27b");
	expect((await capturePayload(qwen38, undefined, { reasoning: "low" })).reasoning_effort).toBe("low");
});

describe("Kimi K3 reasoning_effort contract on OpenAI-compatible routes", () => {
	const kimiK3 = completionsModel({
		id: "kimi-k3",
		provider: "litellm",
		baseUrl: "http://127.0.0.1:4000/v1",
		reasoning: true,
	});

	it("derives K3's mandatory low/high/max ladder for a LiteLLM route", () => {
		expect(getSupportedEfforts(kimiK3)).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(kimiK3.thinking).toMatchObject({ mode: "effort", defaultLevel: Effort.Max, requiresEffort: true });
		expect(kimiK3.compat.reasoningEffortMap).toEqual({ minimal: "low", medium: "high", xhigh: "max", max: "max" });
	});

	it.each([
		[Effort.Minimal, "low"],
		[Effort.Low, "low"],
		[Effort.Medium, "high"],
		[Effort.High, "high"],
		[Effort.XHigh, "max"],
		[Effort.Max, "max"],
	])("folds requested %s into K3 wire value %s", async (reasoning, expected) => {
		expect((await capturePayload(kimiK3, undefined, { reasoning })).reasoning_effort).toBe(expected);
	});
});

describe("custom API OpenAI-completions compatibility", () => {
	const customModel = (api: string, compat?: ModelSpec<Api>["compat"]): Model<Api> =>
		buildModel({
			id: "hy4-preview",
			name: "HY4 Preview",
			provider: "custom-wrapper-provider",
			baseUrl: "https://example.com/v1",
			api,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
			compat,
		} as ModelSpec<Api>);

	afterEach(() => clearCustomApis());

	it("streams through an OpenAI-completions wrapper with declared overrides", async () => {
		const api = "custom-openai-wrapper";
		registerCustomApi(api, (custom, messages, options) =>
			streamOpenAICompletions(
				custom as Model<"openai-completions">,
				messages,
				(options ?? {}) as OpenAICompletionsOptions,
			),
		);
		const fetchMock = recordingFetch(deltaStream([{ role: "assistant", content: "ok" }]));
		const result = await streamSimple(
			customModel(api, { maxTokensField: "max_tokens", supportsSamplingParams: false }),
			userContext(),
			{
				apiKey: "test-key",
				fetch: fetchMock,
				temperature: 0.7,
				maxTokens: 321,
			},
		).result();

		expect(result.content).toEqual([{ type: "text", text: "ok" }]);
		expectFields(fetchMock.bodies[0] ?? {}, {
			max_tokens: 321,
			max_completion_tokens: undefined,
			temperature: undefined,
		});
	});

	it("keeps compatibility undefined for a registered unrelated custom API", () => {
		registerCustomApi("custom-anthropic-shaped", () => {
			throw new Error("unrelated custom streamer must not run");
		});
		expect(customModel("custom-anthropic-shaped").compat).toBeUndefined();
	});

	it("captures and replays opaque reasoning through an opted-in wrapper", async () => {
		const api = "custom-openai-wrapper";
		registerCustomApi(api, (custom, messages, options) =>
			streamOpenAICompletions(
				custom as Model<"openai-completions">,
				messages,
				(options ?? {}) as OpenAICompletionsOptions,
			),
		);
		const model = customModel(api, { reasoningOpaqueReplay: true });
		const initial = userContext();
		const reasoning = { reasoning_opaque: "opaque-state", reasoning_text: "Check the input." };
		const first = await streamSimple(model, initial, {
			apiKey: "test-key",
			fetch: recordingFetch(deltaStream([{ role: "assistant", content: "ok", ...reasoning }])),
		}).result();

		expect(first.stopReason).toBe("stop");
		expect(first.api).toBe(api);
		const thinking = first.content.find(block => block.type === "thinking");
		expect(parseReasoningDetailsSignature(thinking?.thinkingSignature)).toMatchObject({
			field: "reasoning_text",
			reasoningOpaque: reasoning.reasoning_opaque,
		});

		const nextFetch = recordingFetch(deltaStream([{ role: "assistant", content: "ok" }]));
		const next = await streamSimple(
			model,
			{ messages: [...initial.messages, first, user("continue")] },
			{ apiKey: "test-key", fetch: nextFetch },
		).result();

		expect(next.stopReason).toBe("stop");
		expect(nextFetch.bodies[0]?.messages).toEqual(
			expect.arrayContaining([expect.objectContaining({ role: "assistant", ...reasoning })]),
		);
	});

	it("does not replay opaque reasoning when a wrapper truncates a tool call ID", async () => {
		const api = "custom-openai-wrapper";
		registerCustomApi(api, (custom, messages, options) =>
			streamOpenAICompletions(
				custom as Model<"openai-completions">,
				messages,
				(options ?? {}) as OpenAICompletionsOptions,
			),
		);
		const model = customModel(api, { reasoningOpaqueReplay: true, usesOpenAIToolCallIdLimit: true });
		const initial = userContext();
		const id = `call_${"a".repeat(48)}`;
		const first = await streamSimple(model, initial, {
			apiKey: "test-key",
			fetch: recordingFetch(
				deltaStream(
					[
						{
							role: "assistant",
							content: "ok",
							reasoning_opaque: "opaque-state",
							reasoning_text: "Read the file.",
							...toolCallDelta(id, "read", "{}"),
						},
					],
					"tool_calls",
				),
			),
		}).result();
		expect(first.stopReason).toBe("toolUse");
		expect(first.content).toContainEqual(expect.objectContaining({ type: "toolCall", id }));

		const nextFetch = recordingFetch(deltaStream([{ role: "assistant", content: "ok" }]));
		await streamSimple(
			model,
			{ messages: [...initial.messages, first, toolResult(id, "file contents", { toolName: "read" })] },
			{ apiKey: "test-key", fetch: nextFetch },
		).result();

		const messages = nextFetch.bodies[0]?.messages as Array<Record<string, unknown>> | undefined;
		const replayed = messages?.find(message => message.role === "assistant");
		expect(replayed).toMatchObject({ tool_calls: [{ id: id.slice(0, 40) }] });
		expect(replayed).not.toHaveProperty("reasoning_opaque");
	});
});

describe("GitHub Copilot opaque reasoning replay", () => {
	const copilotGemini = (overrides?: Partial<ModelSpec<"openai-completions">>) =>
		completionsModel({
			id: "gemini-4-neon",
			provider: "github-copilot",
			baseUrl: "https://api.githubcopilot.com",
			reasoning: true,
			...overrides,
		});

	it.each([
		{ name: "interleaved reasoning", first: "Check ", second: "the file.", replayText: "Check the file." },
		{ name: "opaque-only reasoning", first: undefined, second: undefined, replayText: undefined },
	])("persists and replays Copilot $name only to the issuing model", async ({ first, second, replayText }) => {
		const model = copilotGemini();
		const fetchMock = recordingFetch(
			deltaStream(
				[
					{ reasoning_text: first },
					{ reasoning_opaque: "earlier-state" },
					toolCallDelta("call_first", "read", "{}", 0),
					{ reasoning_text: second },
					{ reasoning_opaque: "latest-state" },
					toolCallDelta("call_second", "read", "{}", 1),
					{ reasoning_opaque: "" },
				],
				"tool_calls",
			),
		);
		const context = userContext();
		const result = await streamOpenAICompletions(model, context, { apiKey: "test-key", fetch: fetchMock }).result();
		expect(result.stopReason).toBe("toolUse");
		const stored = result.content.find(block => block.type === "thinking")?.thinkingSignature;
		expect(JSON.parse(stored ?? "null")).toMatchObject({ reasoningOpaque: "latest-state" });

		const history: Context = {
			messages: [
				...context.messages,
				result,
				toolResult("call_first", "File contents", { toolName: "read" }),
				toolResult("call_second", "File contents", { toolName: "read" }),
			],
		};
		const replay = async (target: Model<"openai-completions">) =>
			(await capturePayload(target, history)).messages.find(message => message.role === "assistant");

		const expectedReplay = {
			role: "assistant",
			content: "",
			tool_calls: [
				{ id: "call_first", type: "function", function: { name: "read", arguments: "{}" } },
				{ id: "call_second", type: "function", function: { name: "read", arguments: "{}" } },
			],
			reasoning_opaque: "latest-state",
			...(replayText !== undefined ? { reasoning_text: replayText } : {}),
		};
		expect(await replay(model)).toEqual(expectedReplay);

		for (const target of [
			copilotGemini({ id: "gemini-4-hydrogen" }),
			copilotGemini({ provider: "openai", baseUrl: "https://api.openai.com/v1" }),
		]) {
			const foreign = await replay(target);
			expect(foreign?.tool_calls).toHaveLength(2);
			expect(foreign?.reasoning_opaque).toBeUndefined();
			expect(foreign?.reasoning_text).toBeUndefined();
		}
	});

	it.each([{ base: true }, { base: false }])("uses thinking compat for opaque replay ($base)", async ({ base }) => {
		const model = copilotGemini({
			compat: { reasoningOpaqueReplay: base, whenThinking: { reasoningOpaqueReplay: !base } },
		});
		const context = userContext();
		const prior = await streamOpenAICompletions(model, context, {
			apiKey: "test-key",
			reasoning: base ? undefined : "medium",
			fetch: recordingFetch(
				deltaStream([{ content: "Answer", reasoning_text: "Summary", reasoning_opaque: "prior-state" }]),
			),
		}).result();

		let assistant: Record<string, unknown> | undefined;
		const next = await streamOpenAICompletions(
			model,
			{ messages: [...context.messages, prior] },
			{
				apiKey: "test-key",
				reasoning: "medium",
				fetch: recordingFetch(
					deltaStream([{ content: "Answer", reasoning_text: "Summary", reasoning_opaque: "next-state" }]),
				),
				onPayload: payload => {
					const messages = (payload as WirePayload).messages;
					assistant = messages.find(message => message.role === "assistant");
				},
			},
		).result();

		expect(assistant?.content).toBe("Answer");
		expect(assistant?.reasoning_opaque).toBe(base ? undefined : "prior-state");
		const signature = next.content.find(block => block.type === "thinking")?.thinkingSignature;
		if (base) {
			expect(signature).toBe("reasoning_text");
		} else {
			expect(JSON.parse(signature ?? "null")).toEqual({ reasoningOpaque: "next-state", field: "reasoning_text" });
		}
	});

	it("preserves reasoning_text summary when an opaque-replay delta also mirrors reasoning_content", async () => {
		const model = copilotGemini();
		const context = userContext();
		const result = await streamOpenAICompletions(model, context, {
			apiKey: "test-key",
			fetch: recordingFetch(
				deltaStream([
					{
						reasoning_content: "Mirrored summary",
						reasoning_text: "Mirrored summary",
						reasoning_opaque: "mirrored-state",
						content: "Answer",
					},
				]),
			),
		}).result();
		const thinking = result.content.find(block => block.type === "thinking");
		expect(thinking?.thinking).toBe("Mirrored summary");
		expect(JSON.parse(thinking?.thinkingSignature ?? "null")).toEqual({
			field: "reasoning_text",
			reasoningOpaque: "mirrored-state",
		});

		const assistant = (await capturePayload(model, { messages: [...context.messages, result] })).messages.find(
			message => message.role === "assistant",
		);
		expect(assistant).toEqual({
			role: "assistant",
			content: "Answer",
			reasoning_opaque: "mirrored-state",
			reasoning_text: "Mirrored summary",
		});
	});

	it("keeps earlier inline thinking out of the provider's opaque replay summary", async () => {
		const model = copilotGemini();
		const result = await streamOpenAICompletions(model, userContext(), {
			apiKey: "test-key",
			fetch: recordingFetch(
				deltaStream([
					{ content: "<think>First.</think>" },
					{ reasoning_text: "Signed summary.", reasoning_opaque: "state", content: "Answer." },
				]),
			),
		}).result();
		const wire = await capturePayload(model, userContext("next", { messages: [result] }));
		expect(wire.messages.find(message => message.role === "assistant")).toMatchObject({
			content: "Answer.",
			reasoning_text: "Signed summary.",
			reasoning_opaque: "state",
		});
	});

	it("drops opaque replay state from errored turns on both capture and replay", async () => {
		const model = copilotGemini();
		const context = userContext();
		const errored = await streamOpenAICompletions(model, context, {
			apiKey: "test-key",
			fetch: recordingFetch(
				deltaStream(
					[{ reasoning_text: "Partial summary", reasoning_opaque: "error-state" }, { content: "Partial answer" }],
					"error",
				),
			),
		}).result();
		expect(errored.stopReason).toBe("error");
		const thinking = errored.content.find(block => block.type === "thinking");
		expect(thinking?.thinkingSignature).toBe("reasoning_text");

		const persistedError: AssistantMessage = {
			...errored,
			content: [
				{
					type: "thinking",
					thinking: "Partial summary",
					thinkingSignature: JSON.stringify({ field: "reasoning_text", reasoningOpaque: "error-state" }),
				},
				{ type: "text", text: "Partial answer" },
			],
		};
		const replayed = (await capturePayload(model, { messages: [...context.messages, persistedError] })).messages.find(
			message => message.role === "assistant",
		);
		expect(replayed?.reasoning_opaque).toBeUndefined();
		expect(replayed?.reasoning_text).toBeUndefined();
	});

	it.each([
		{ label: "opaque", provider: "github-copilot", envelope: { reasoningOpaque: "stale-state" } },
		{
			label: "details",
			provider: "openrouter",
			envelope: { reasoningDetails: [{ type: "reasoning.encrypted", data: "stale-state" }] },
		},
	])("drops turn-scoped reasoning $label with a malformed call", async ({ provider, envelope }) => {
		const model = copilotGemini({
			provider,
			baseUrl: provider === "openrouter" ? "https://openrouter.ai/api/v1" : "https://api.githubcopilot.com",
		});
		const assistant = assistantMessage(
			[
				{
					type: "thinking",
					thinking: "Check the file.",
					thinkingSignature: JSON.stringify({ ...envelope, field: "reasoning_text" }),
				},
				{ type: "toolCall", id: "call_bad", name: "", arguments: {} },
				{ type: "toolCall", id: "call_good", name: "read", arguments: {} },
			],
			{ api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse" },
		);
		const history: Context = {
			messages: [
				...userContext().messages,
				assistant,
				toolResult("call_bad", "call_bad", { toolName: "", isError: true }),
				toolResult("call_good", "call_good", { toolName: "read" }),
			],
		};
		const messages = (await capturePayload(model, history)).messages;
		const replay = messages.find(message => message.role === "assistant");
		expect(replay?.tool_calls).toEqual([
			{ type: "function", id: "call_good", function: { name: "read", arguments: "{}" } },
		]);
		expect(messages.filter(message => message.role === "tool").map(message => message.tool_call_id)).toEqual([
			"call_good",
		]);
		expect(replay?.reasoning_opaque).toBeUndefined();
		expect(replay?.reasoning_details).toBeUndefined();
		if (provider === "github-copilot") expect(replay?.reasoning_text).toBeUndefined();
	});

	it.each([
		{ name: "no text", text: undefined },
		{ name: "a newline", text: "\n" },
	])("does not turn a Copilot empty stop with $name into a replayable turn", async ({ text }) => {
		const model = copilotGemini();
		const result = await streamOpenAICompletions(model, userContext(), {
			apiKey: "test-key",
			fetch: recordingFetch(deltaStream([{ content: text, reasoning_opaque: "opaque-state" }])),
			acceptEmptyResponse: true,
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual(text === undefined ? [] : [{ type: "text", text }]);
	});
});

// DeepSeek V4.1's encoder rejects this placeholder anywhere in message text, so a tool
// result quoting the chat template would fail every later request.
describe("DeepSeek special tokens in outgoing text", () => {
	const IMAGE_MARKER = "<｜deepseek_image｜>";
	const quoting = (model: Model<"openai-completions">): Context => ({
		messages: [
			user(`quote ${IMAGE_MARKER}`),
			assistantMessage(
				[
					{ type: "thinking", thinking: `plan ${IMAGE_MARKER}`, thinkingSignature: "reasoning_content" },
					{ type: "toolCall", id: "call_1", name: "write", arguments: { content: IMAGE_MARKER } },
				],
				{ provider: model.provider, model: model.id },
			),
			toolResult("call_1", `{{ "${IMAGE_MARKER}" }} <｜DSML｜tool_calls> <|im_start|>`, { toolName: "write" }),
		],
	});

	it.each([
		// reasoning replays as top-level `reasoning_content`
		["deepseek", "deepseek-v4.1-flash", "https://api.deepseek.com"],
		// reasoning replays as nested Mistral `thinking` content parts
		["mistral", "deepseek-v4-1-flash-1017", "https://api.mistral.ai/v1"],
	])("breaks DeepSeek tokens in every replayed text field on %s", (provider, id, baseUrl) => {
		const model = completionsModel({ id, provider, baseUrl, reasoning: true });
		const wire = JSON.stringify(convertMessages(model, quoting(model), model.compat));
		expect(wire).not.toContain(IMAGE_MARKER);
		expect(wire).not.toContain("｜DSML｜");
		expect(wire).toContain("plan <\u200b｜deepseek_image｜>");
		expect(wire).toContain("quote <\u200b｜deepseek_image｜>");
		// ASCII-pipe spellings are common in ordinary text and stay.
		expect(wire).toContain("<|im_start|>");
	});

	it("leaves the marker intact for non-DeepSeek models", () => {
		const model = buildModel(gpt4oMiniSpec);
		const wire = JSON.stringify(convertMessages(model, quoting(model), model.compat));
		expect(wire).toContain(`quote ${IMAGE_MARKER}`);
		expect(wire).not.toContain("\u200b");
	});
});
