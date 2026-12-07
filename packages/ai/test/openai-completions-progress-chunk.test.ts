import { describe, expect, it } from "bun:test";
import {
	isOpenAICompletionsProgressChunk,
	streamOpenAICompletions,
} from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { deltaChunk, fromGpt4oMini, gpt4oMini, userContext } from "./helpers/tai8";

const responsesBase = getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">;
const responsesModel = (spec: Partial<ModelSpec<"openai-responses">>) =>
	buildModel({ ...responsesBase, compat: responsesBase.compatConfig, ...spec } as ModelSpec<"openai-responses">);
const zaiUrl = "https://api.z.ai/api/coding/paas/v4";

describe("resolveOpenAICompat stream idle timeout", () => {
	it.each<[string, Partial<ModelSpec<"openai-completions">>, number | undefined]>([
		["custom Z.AI GLM 5.1", { id: "glm-5.1", provider: "openai", baseUrl: zaiUrl }, 600_000],
		["namespaced custom Z.AI GLM 5.2", { id: "zai-org/GLM-5.2", provider: "openai", baseUrl: zaiUrl }, 600_000],
		[
			"DeepSeek V4 on the official API",
			{ id: "deepseek-v4-pro", provider: "deepseek", baseUrl: "https://api.deepseek.com", reasoning: true },
			300_000,
		],
		[
			"DeepSeek V4 via an aliased provider id",
			{ id: "deepseek-v4-pro", provider: "openai", baseUrl: "https://api.deepseek.com/v1", reasoning: true },
			300_000,
		],
		[
			"non-reasoning DeepSeek",
			{ id: "deepseek-chat", provider: "deepseek", baseUrl: "https://api.deepseek.com", reasoning: false },
			undefined,
		],
		[
			"DeepSeek V4 on a third-party proxy",
			{ id: "deepseek-v4-pro", provider: "aimlapi", baseUrl: "https://api.aimlapi.com/v1", reasoning: true },
			undefined,
		],
		["ordinary OpenAI-compatible model", {}, undefined],
		[
			"Xiaomi MiMo Pro (issue #1770)",
			{ id: "mimo-v2.5-pro", provider: "xiaomi", baseUrl: "https://api.xiaomimimo.com/v1" },
			300_000,
		],
		[
			"Alibaba Coding Plan (issue #1770)",
			{
				id: "qwen3.7-plus",
				provider: "alibaba-coding-plan",
				baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1",
			},
			600_000,
		],
	])("%s", (_name, spec, expected) => {
		expect(fromGpt4oMini(spec).compat.streamIdleTimeoutMs).toBe(expected);
	});

	it("widens Kimi K2.6 reasoning streams across OpenAI-compatible hosts", () => {
		const bundled = getBundledModel<"openai-completions">("fireworks", "kimi-k2.6");
		const router = buildModel({
			...bundled,
			id: "accounts/fireworks/routers/kimi-k2p6-turbo",
			compat: bundled.compatConfig,
		} as ModelSpec<"openai-completions">);
		expect(bundled.compat.streamIdleTimeoutMs).toBe(300_000);
		expect(router.compat.streamIdleTimeoutMs).toBe(300_000);
	});

	it("widens local and loopback idle watchdogs and disables first-event deadlines for local servers", () => {
		for (const provider of ["llama.cpp", "lm-studio", "vllm", "ollama"]) {
			const local = { id: "qwen3-local", provider, baseUrl: "http://localhost:8080/v1" };
			for (const model of [fromGpt4oMini(local), responsesModel(local)]) {
				expect(model.compat.streamIdleTimeoutMs).toBe(300_000);
				expect(model.compat.streamFirstEventTimeoutMs).toBe(0);
			}
		}
		// A custom-named engine deployment (models.yml `type:`) keeps the engine's unbounded first event.
		const typed = {
			id: "qwen3-local",
			provider: "gpu-box",
			providerType: "vllm",
			baseUrl: "http://10.0.0.5:8000/v1",
		};
		for (const model of [fromGpt4oMini(typed), responsesModel(typed)]) {
			expect(model.compat.streamFirstEventTimeoutMs).toBe(0);
		}
	});

	it("keeps the default first-event deadline on a loopback URL, as on a remote one", () => {
		const loopback = { id: "local-model", provider: "custom-local", baseUrl: "http://127.0.0.1:8080/v1" };
		for (const model of [fromGpt4oMini(loopback), responsesModel(loopback)]) {
			expect(model.compat.streamIdleTimeoutMs).toBe(300_000);
			expect(model.compat.streamFirstEventTimeoutMs).toBeUndefined();
		}
		const remote = { id: "remote-model", provider: "custom-remote", baseUrl: "https://llm.example.com/v1" };
		for (const model of [fromGpt4oMini(remote), responsesModel(remote)]) {
			expect(model.compat.streamFirstEventTimeoutMs).toBeUndefined();
		}
		// models.yml still decides, including 0 to wait without a deadline.
		const unbounded = { ...loopback, compat: { streamFirstEventTimeoutMs: 0 } };
		expect(fromGpt4oMini(unbounded).compat.streamFirstEventTimeoutMs).toBe(0);
		expect(responsesModel(unbounded).compat.streamFirstEventTimeoutMs).toBe(0);
	});
});

/**
 * `isOpenAICompletionsProgressChunk` decides whether a chunk resets the idle watchdog.
 * A false positive silently disables the watchdog (the z.ai/GLM-via-OpenRouter hang
 * where a subagent stalled for hours); a false negative only delays it.
 */
describe("isOpenAICompletionsProgressChunk", () => {
	const delta = (value: Record<string, unknown>) => ({ choices: [{ delta: value }] });

	it.each([
		null,
		undefined,
		"hi",
		42,
		{},
		{ choices: [] },
		delta({ role: "assistant" }),
		delta({ content: "" }),
		delta({ content: [] }),
		delta({ tool_calls: [] }),
		delta({ reasoning: "" }),
		delta({ reasoning_content: "" }),
		delta({ reasoning_text: "" }),
	])("rejects no-op chunk %j", chunk => {
		expect(isOpenAICompletionsProgressChunk(chunk)).toBe(false);
	});

	it.each([
		{ usage: { prompt_tokens: 12, completion_tokens: 4 } },
		{ choices: [{ usage: { prompt_tokens: 12 } }] },
		{ choices: [{ finish_reason: "stop" }] },
		{ choices: [{ finish_reason: "tool_calls" }] },
		delta({ content: "Hello" }),
		delta({ content: [{ type: "text", text: "Hi" }] }),
		delta({ tool_calls: [{ id: "call_1", function: { name: "search", arguments: "{}" } }] }),
		delta({ reasoning: "thinking..." }),
		delta({ reasoning_content: "thinking..." }),
		delta({ reasoning_text: "thinking..." }),
		delta({ refusal: "I can't help with that." }),
	])("accepts progress chunk %j", chunk => {
		expect(isOpenAICompletionsProgressChunk(chunk)).toBe(true);
	});
});

describe("provider integration", () => {
	it("times out a completions stream whose keepalives never make progress", async () => {
		const encoder = new TextEncoder();
		const fetchImpl: FetchImpl = async (_input, init) => {
			let timer: Timer | undefined;
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					const send = (value: Record<string, unknown>) =>
						controller.enqueue(encoder.encode(`data: ${JSON.stringify(deltaChunk(value))}\n\n`));
					send({ content: "Hello" });
					timer = setInterval(() => send({ role: "assistant" }), 2);
					init?.signal?.addEventListener(
						"abort",
						() => {
							clearInterval(timer);
							controller.error(new Error("request aborted"));
						},
						{ once: true },
					);
				},
				cancel: () => clearInterval(timer),
			});
			return new Response(body, { headers: { "content-type": "text/event-stream" } });
		};

		const result = await streamOpenAICompletions(gpt4oMini, userContext(), {
			apiKey: "test-key",
			fetch: fetchImpl,
			streamFirstEventTimeoutMs: 1_000,
			streamIdleTimeoutMs: 20,
		}).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("OpenAI completions stream stalled while waiting for the next event");
		expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
	});
});
