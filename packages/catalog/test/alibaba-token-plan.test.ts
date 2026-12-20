import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	ALIBABA_TOKEN_PLAN_BASE_URL,
	alibabaTokenPlanModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { serializeAlibabaTokenPlanCredential } from "@oh-my-pi/pi-catalog/wire/alibaba-token-plan";
import { discoverById, listFetch } from "./helpers/ucatalog2";

// [id, contextWindow, maxTokens] for every chat model the plan serves.
const CHAT_LIMITS = [
	["qwen3.6-plus", 1_000_000, 65_536],
	["qwen3.8-max", 1_000_000, 131_072],
	["qwen3.8-flash", 1_000_000, 131_072],
	["qwen4-max", 1_000_000, 262_144],
	["qwen4-max-preview", 1_000_000, 393_216],
	["qwen4.0-max-preview", 1_000_000, 393_216],
	["deepseek-v4-flash", 1_000_000, 384_000],
	["deepseek-v4-flash-0731", 1_000_000, 384_000],
	["deepseek-v4.1-flash", 1_000_000, 393_216],
	["deepseek-v4.1-flash-1017", 1_000_000, 393_216],
	["deepseek-v4-pro-0813", 1_000_000, 384_000],
	["deepseek-v3.2", 131_072, 65_536],
	["glm-5.1", 202_752, 128_000],
	["glm-5", 202_752, 16_384],
	["glm-5.3", 1_048_576, 131_072],
	["glm-5.4", 1_048_576, 131_072],
	["kimi-k2.7-code", 262_144, 262_144],
	["kimi-k2.6", 262_144, 262_144],
	["kimi-k2.5", 262_144, 98_304],
	["MiniMax-M2.5", 196_608, 32_768],
	// Server metadata must not replace curated metadata.
	["qwen3.7-plus", 1_000_000, 64_000],
	["future-chat-model", null, null],
] as const;
const NON_CHAT = ["fun-asr", "qwen-image-2.0-pro", "qwen-audio-3.0-tts-plus", "happyhorse-1.1-t2v", "wan2.7-image"];
const QWEN_THINKING = {
	supportsReasoningEffort: true,
	whenThinking: { thinkingFormat: "openai", extraBody: { enable_thinking: true } },
};
const QWEN_EFFORTS = { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.XHigh], defaultLevel: Effort.XHigh };

// Qwen4 Max documents low/high/xhigh with a `high` default.
const QWEN4_EFFORTS = { mode: "effort", efforts: [Effort.Low, Effort.High, Effort.XHigh], defaultLevel: Effort.High };

const discover = (data: readonly unknown[], apiKey = serializeAlibabaTokenPlanCredential("sk-sp-test", "")) => {
	const stub = listFetch(data);
	const options = alibabaTokenPlanModelManagerOptions({ apiKey, fetch: stub.fetch });
	return { ...stub, options, models: discoverById(options) };
};

describe("QwenCloud Token Plan provider", () => {
	test("bundles curated capabilities before dynamic discovery", () => {
		expect(getBundledModel<"openai-completions">("alibaba-token-plan", "qwen3.8-max-preview")).toMatchObject({
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 983_616,
			maxTokens: 131_072,
		});
	});

	test("discovers subscribed chat models from the native models endpoint", async () => {
		const run = discover(
			[
				{ id: "qwen3.7-plus", name: "server name", context_length: 262_144, max_completion_tokens: 16_384 },
				...CHAT_LIMITS.filter(([id]) => id !== "qwen3.7-plus").map(([id]) => ({ id, owned_by: "qwencloud" })),
				...NON_CHAT.map(id => ({ id })),
				{ id: "text-embedding-v4" },
			],
			`  ${serializeAlibabaTokenPlanCredential("sk-sp-test", "session_id=test")}  `,
		);
		const models = await run.models;

		expect(run.calls).toMatchObject([
			{ url: `${ALIBABA_TOKEN_PLAN_BASE_URL}/models`, authorization: "Bearer sk-sp-test" },
		]);
		expect([...models.keys()].sort()).toEqual(CHAT_LIMITS.map(([id]) => id).sort());
		for (const [id, contextWindow, maxTokens] of CHAT_LIMITS) {
			expect(models.get(id)).toMatchObject({ contextWindow, maxTokens });
		}
		for (const id of ["deepseek-v4-flash", "deepseek-v4-flash-0731", "deepseek-v4-pro-0813"]) {
			expect(models.get(id)).toMatchObject({
				reasoning: true,
				thinking: { mode: "effort", efforts: ["high", "max"] },
			});
		}
		expect(models.get("qwen3.7-plus")).toMatchObject({ provider: "alibaba-token-plan", name: "Qwen3.7 Plus" });
		expect(models.get("qwen3.8-max")).toMatchObject({
			reasoning: true,
			input: ["text", "image"],
			thinking: QWEN_EFFORTS,
			compat: QWEN_THINKING,
		});
		const built = {
			reasoning: true,
			input: ["text", "image"],
			compat: { ...QWEN_THINKING, replayReasoningContent: true },
		};
		expect(buildModel(models.get("qwen3.8-flash")!)).toMatchObject(built);
		for (const id of ["qwen4-max-preview", "qwen4.0-max-preview"]) {
			expect(buildModel(models.get(id)!)).toMatchObject({ ...built, thinking: QWEN_EFFORTS });
		}
		expect(buildModel(models.get("qwen4-max")!)).toMatchObject({ ...built, thinking: QWEN4_EFFORTS });
		expect(run.options.dynamicModelsAuthoritative).toBe(true);
	});

	test("declares image input for DeepSeek V4.1 Flash from ID-only discovery (#20773)", async () => {
		const models = await discover([{ id: "deepseek-v4.1-flash" }, { id: "deepseek-v4.1-flash-1017" }]).models;
		for (const model of models.values()) expect(buildModel(model).input).toEqual(["text", "image"]);
		expect(models.size).toBe(2);
	});

	test("pins documented limits for dated DeepSeek V4.1 Flash snapshots from ID-only discovery", async () => {
		// Dated snapshots share the revision line's documented 1M/384K deployment
		// contract, so the family/revision pin covers them the day they appear —
		// including snapshot ids the exact-id runtime table has never seen
		// (`-9999` standing in for the next one).
		const ids = ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1017", "deepseek-v4.1-flash-1214", "deepseek-v4.1-flash-9999"];
		const models = await discover(ids.map(id => ({ id }))).models;
		for (const id of ids) {
			expect(buildModel(models.get(id)!)).toMatchObject({ contextWindow: 1_000_000, maxTokens: 393_216 });
		}
		// The V4.0 generation is outside the revision filter: its dated snapshots
		// the exact-id table never saw stay null rather than inheriting V4.1 values.
		const legacy = await discover([{ id: "deepseek-v4-flash-9999" }]).models;
		expect(buildModel(legacy.get("deepseek-v4-flash-9999")!)).toMatchObject({ contextWindow: null, maxTokens: null });
	});

	test("routes discovery to the credential's region when it is China (Beijing)", async () => {
		const beijing = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
		const run = discover([{ id: "qwen3.7-plus" }], serializeAlibabaTokenPlanCredential("sk-sp-beijing", "", beijing));
		expect((await run.models).get("qwen3.7-plus")?.baseUrl).toBe(beijing);
		expect(run.calls[0]?.url).toBe(`${beijing}/models`);
	});

	test("rejects malformed compound credentials before model discovery", async () => {
		const run = discover([], '  {"token":"sk-sp-test","cookie":"session=secret"');
		expect(run.options.fetchDynamicModels).toBeUndefined();
		await run.models;
		expect(run.calls).toEqual([]);
	});
});
