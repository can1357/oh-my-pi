/**
 * Gateway clients request efforts in their own vocabulary: omp's reasoning-off
 * sends `reasoning_effort: "minimal"` to a generic OpenAI-compatible endpoint,
 * which the gateway may resolve to a Claude model whose ladder starts at `low`.
 * The gateway must serve the nearest supported tier instead of failing.
 */
import { describe, expect, it } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ThinkingBudgets, ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { withOfficialAnthropicEndpoint } from "./helpers";
import { anthropicChunks, type CapturedRequest, captureFetch, completionsChunks } from "./helpers/factory-droid";
import { startGateway } from "./helpers/tai7";

withOfficialAnthropicEndpoint();

const claude = (thinking?: ThinkingConfig) =>
	buildModel({
		id: "claude-haiku-5-5",
		name: "claude-haiku-5-5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		thinking,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	});

/** The one upstream body a request with `effort` produced. */
async function upstreamBody(
	model: Model<Api>,
	route: "/v1/chat/completions" | "/v1/pi/stream",
	effort: string,
	thinkingBudgets?: ThinkingBudgets,
): Promise<Record<string, unknown>> {
	const upstream: CapturedRequest[] = [];
	const chunks = model.api === "anthropic-messages" ? anthropicChunks("ok") : completionsChunks("ok", model.id);
	await using gw = await startGateway({
		keys: { [model.provider]: "test-key" },
		models: [model],
		fetch: captureFetch(upstream, chunks),
	});
	const response = await gw.post(
		route,
		route === "/v1/pi/stream"
			? {
					modelId: model.id,
					context: { messages: [{ role: "user", content: "Hi", timestamp: 1 }] },
					options: { reasoning: effort, thinkingBudgets },
					stream: false,
				}
			: {
					model: `${model.provider}/${model.id}`,
					messages: [{ role: "user", content: "Hi" }],
					reasoning_effort: effort,
					stream: false,
				},
	);
	await response.body?.cancel();
	expect(response.status).toBe(200);
	expect(upstream).toHaveLength(1);
	return upstream[0].body;
}

describe("auth-gateway reasoning effort", () => {
	it.each(["/v1/chat/completions", "/v1/pi/stream"] as const)(
		"serves an effort below the model's ladder at its lowest tier through %s",
		async route => {
			expect((await upstreamBody(claude(), route, "minimal")).output_config).toMatchObject({ effort: "low" });
		},
	);

	it("honors a zero budget on the requested tier after clamping", async () => {
		const body = await upstreamBody(claude(), "/v1/pi/stream", "minimal", { minimal: 0 });
		expect(body.thinking).toEqual({ type: "disabled" });
	});

	it.each([
		{ name: "carries the requested tier's positive budget", budgets: { minimal: 2048 }, expected: 2048 },
		{ name: "keeps the destination tier's positive override", budgets: { minimal: 0, low: 3072 }, expected: 3072 },
		{ name: "keeps the destination tier's zero override", budgets: { minimal: 2048, low: 0 }, expected: 0 },
	])("$name when clamping a budget-based model", async ({ budgets, expected }) => {
		const model = claude({ mode: "budget", efforts: [Effort.Low, Effort.High] });
		const body = await upstreamBody(model, "/v1/pi/stream", "minimal", budgets);
		expect(body.thinking).toMatchObject(
			expected === 0 ? { type: "disabled" } : { type: "enabled", budget_tokens: expected },
		);
	});

	it("keeps the catalog's effort mapping for an effort outside the ladder", async () => {
		// Kimi K3's ladder is low/high/max and the catalog maps `medium` up to
		// `high`; clamping first would downgrade it to `low`.
		const body = await upstreamBody(getBundledModel("fireworks", "kimi-k3"), "/v1/chat/completions", "medium");
		expect(body.reasoning_effort).toBe("high");
	});
});
