/**
 * Copilot long-context catalog variants (e.g. `claude-opus-4.7-1m`) are local
 * entries for a tier of the same upstream model: the wire request MUST carry
 * `requestModelId`, never the local variant id, on every Copilot API path.
 */
import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { type OpenAIResponsesOptions, streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Api, Context, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { copilotModel, wireBody } from "./helpers/tai10-copilot";

const apiKey = "ghu_test_copilot_token";
const testContext: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };

function variant<TApi extends Api>(spec: Partial<ModelSpec<TApi>> & { api: TApi }): Model<TApi> {
	return copilotModel({
		id: "claude-opus-4.7-1m",
		requestModelId: "claude-opus-4.7",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		...spec,
	});
}

const gpt1m = { api: "openai-responses", id: "gpt-5.5-1m", requestModelId: "gpt-5.5" } as const;

const responsesBody = (
	model: Model<"openai-responses">,
	options: OpenAIResponsesOptions = {},
	context: Context = testContext,
) => wireBody(fetch => streamOpenAIResponses(model, context, { apiKey, fetch, ...options }));

describe("GitHub Copilot long-context variant wire model id", () => {
	it("sends requestModelId on every Copilot API", async () => {
		const anthropic = await wireBody(fetch =>
			streamAnthropic(variant({ api: "anthropic-messages" }), testContext, { apiKey, fetch }),
		);
		const responses = await responsesBody(variant(gpt1m));
		const completions = await wireBody(fetch =>
			streamOpenAICompletions(
				variant({
					api: "openai-completions",
					id: "gemini-3.1-pro-preview-1m",
					requestModelId: "gemini-3.1-pro-preview",
				}),
				testContext,
				{ apiKey, fetch },
			),
		);
		expect([anthropic?.model, responses?.model, completions?.model]).toEqual([
			"claude-opus-4.7",
			"gpt-5.5",
			"gemini-3.1-pro-preview",
		]);
	});
});

/**
 * GitHub Copilot's Responses endpoint rejects the `detail: "original"` image
 * hint with an HTTP 400: the catalog resolves `supportsImageDetailOriginal` to
 * `false` for Copilot (by provider or host) and unknown hosts, so the request
 * builder degrades it to `"auto"`; known-compatible hosts and opt-ins keep it.
 */
describe("GitHub Copilot Responses image detail clamp (#2822)", () => {
	const image = { type: "image", mimeType: "image/png", data: "ZmFrZQ==", detail: "original" } as const;
	const imageContext: Context = {
		messages: [{ role: "user", content: [{ type: "text", text: "describe this frame" }, image], timestamp: 0 }],
	};

	function imageDetail(node: unknown): string | undefined {
		if (node === null || typeof node !== "object") return undefined;
		const obj = node as Record<string, unknown>;
		if (obj.type === "input_image" && typeof obj.detail === "string") return obj.detail;
		for (const key in obj) {
			const detail = imageDetail(obj[key]);
			if (detail !== undefined) return detail;
		}
		return undefined;
	}

	const custom = { api: "openai-responses", provider: "custom", baseUrl: "http://127.0.0.1:8080/v1" } as const;

	it.each([
		["GitHub Copilot", gpt1m, false, "auto"],
		[
			"non-Copilot hosts",
			{ ...gpt1m, provider: "openai", baseUrl: "https://api.openai.com/v1", headers: {} },
			true,
			"original",
		],
		["the Copilot host under another provider id", { ...gpt1m, provider: "openai" }, false, "auto"],
		["custom hosts", custom, false, "auto"],
		["custom hosts that opt in", { ...custom, compat: { supportsImageDetailOriginal: true } }, true, "original"],
	] as const)("%s: supportsImageDetailOriginal=%p sends %p", async (_name, spec, supported, detail) => {
		const model = variant<"openai-responses">(spec);
		expect(model.compat.supportsImageDetailOriginal).toBe(supported);
		expect(imageDetail(await responsesBody(model, {}, imageContext))).toBe(detail);
	});

	it("clamps original computer screenshots on custom Responses hosts", async () => {
		const model = variant(custom);
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		const context: Context = {
			messages: [
				{
					role: "assistant",
					content: [{ type: "toolCall", id: "call_screenshot", name: "computer", arguments: {} }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
					stopReason: "toolUse",
					timestamp: 0,
				},
				{
					role: "toolResult",
					toolCallId: "call_screenshot",
					toolName: "computer",
					content: [image],
					isError: false,
					timestamp: 0,
				},
			],
		};
		expect(imageDetail(await responsesBody(model, {}, context))).toBe("auto");
	});
});

/**
 * Copilot Responses requests default `reasoning.summary` to `"detailed"` on
 * gpt-6.2-sol, the model it was verified on (`reasoning-summary-default`).
 * Other Copilot models and other hosts keep `"auto"`, and an explicit caller
 * choice always wins.
 */
describe("GitHub Copilot Responses reasoning summary default", () => {
	const summaryOnWire = async (model: Model<"openai-responses">, options: OpenAIResponsesOptions = {}) =>
		((await responsesBody(model, { reasoning: "high", ...options }))?.reasoning as { summary?: unknown } | undefined)
			?.summary;

	const sol = { api: "openai-responses", id: "gpt-6.2-sol", requestModelId: "gpt-6.2-sol" } as const;

	it("sends `detailed` on Sol when the caller names no summary level", async () => {
		expect(await summaryOnWire(variant(sol))).toBe("detailed");
	});

	it("sends `detailed` on Sol's synthesized long-context row, which keeps Sol's wire id", async () => {
		const longSol = variant({ ...sol, id: "gpt-6.2-sol-1m" });
		expect(longSol.requestModelId).toBe("gpt-6.2-sol");
		expect(await summaryOnWire(longSol)).toBe("detailed");
	});

	it("lets an explicit caller level and an explicit omission win over the default", async () => {
		const model = variant(sol);
		expect(await summaryOnWire(model, { reasoningSummary: "concise" })).toBe("concise");
		expect(await summaryOnWire(model, { reasoningSummary: null })).toBeUndefined();
	});

	it("keeps `auto` on unverified Copilot models and on hosts without the rule", async () => {
		expect(await summaryOnWire(variant({ ...gpt1m, id: "gpt-5.5" }))).toBe("auto");
		expect(await summaryOnWire(variant({ ...sol, provider: "openai", baseUrl: "https://api.openai.com/v1" }))).toBe(
			"auto",
		);
	});
});
