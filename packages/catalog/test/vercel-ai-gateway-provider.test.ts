import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { vercelAiGatewayModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { jsonFetch, listFetch } from "./helpers/ucatalog2";

describe("Vercel AI Gateway provider", () => {
	test("discovers public models after an expired stored bearer is rejected", async () => {
		const { fetch, calls } = jsonFetch((_url, init) =>
			new Headers(init?.headers).has("Authorization")
				? new Response("invalid key", { status: 401 })
				: { data: [{ id: "google/gemini-4-neon", tags: ["tool-use"] }] },
		);
		const models = await vercelAiGatewayModelManagerOptions({ apiKey: "revoked", fetch }).fetchDynamicModels?.();
		expect(models?.map(model => model.id)).toEqual(["google/gemini-4-neon"]);
		expect(calls.map(call => call.authorization)).toEqual(["Bearer revoked", null]);
	});

	test("caps Muse Spark contributor output allowance to 131072 while preserving context window", async () => {
		// Vercel reports 1M for both context_window and max_tokens on the Muse Spark contributor SKUs,
		// which 400s Anthropic messages requests once prompt + max_tokens exceeds the shared window (#10705).
		// The cap is a limits-patch rule in the vercel-ai-gateway KDL, applied by buildModel, so the
		// built model is the contract a request is sent with.
		const oneMillionRow = (id: string) => ({
			id,
			tags: ["tool-use", "reasoning", "vision"],
			context_window: 1_048_576,
			max_tokens: 1_048_576,
			pricing: { input: 0.0000001, output: 0.0000002 },
		});
		const { fetch } = listFetch([
			oneMillionRow("meta/muse-spark-1.2-contributor"),
			oneMillionRow("meta/muse-spark-1.3-contributor"),
			{
				id: "anthropic/claude-sonnet-4-5-20250929",
				tags: ["tool-use", "reasoning"],
				context_window: 200_000,
				max_tokens: 8192,
				pricing: { input: 0.000003, output: 0.000015 },
			},
		]);
		const specs = await vercelAiGatewayModelManagerOptions({ fetch }).fetchDynamicModels?.();
		const built = new Map((specs ?? []).map(spec => [spec.id, buildModel(spec)]));

		for (const id of ["meta/muse-spark-1.2-contributor", "meta/muse-spark-1.3-contributor"]) {
			expect(built.get(id)).toMatchObject({ contextWindow: 1_048_576, maxTokens: 131_072 });
		}
		expect(built.get("anthropic/claude-sonnet-4-5-20250929")).toMatchObject({
			contextWindow: 200_000,
			maxTokens: 8192,
		});
	});
});
