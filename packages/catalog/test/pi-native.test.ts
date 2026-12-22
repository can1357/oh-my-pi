import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-utils";
import { buildModel } from "../src/build";
import { fetchPiNativeModels, toPiNativeModelSpec } from "../src/discovery/pi-native";
import { card, modelSpec } from "./helpers/tcatalog2";

describe("pi-native priorityLane", () => {
	it("sends only the lane id and cost, not the wire-id routes", () => {
		const model = buildModel(
			modelSpec("claude-opus-5", "devin-agent", "devin", {
				priorityLane: {
					id: "claude-opus-5-fast",
					routes: { "claude-opus-5": "claude-opus-5-fast" },
					cost: card(10, 60, 1),
				},
			}),
		);
		const spec = toPiNativeModelSpec(model);
		expect(spec.priorityLane).toEqual({
			id: "claude-opus-5-fast",
			cost: expect.objectContaining({ input: 10, output: 60, cacheRead: 1 }),
		});
		expect("routes" in (spec.priorityLane ?? {})).toBe(false);
	});

	it("omits priorityLane for models without one", () => {
		const model = buildModel(modelSpec("claude-opus-5", "devin-agent", "devin"));
		expect(toPiNativeModelSpec(model).priorityLane).toBeUndefined();
	});

	it("advertises priority for a fetched model whose lane is stripped", async () => {
		const fetchImpl: FetchImpl = async () =>
			new Response(
				JSON.stringify({
					models: [
						{
							id: "claude-opus-5",
							name: "claude-opus-5",
							api: "devin-agent",
							provider: "devin",
							input: ["text"],
							cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
							priorityLane: {
								id: "claude-opus-5-fast",
								cost: { input: 10, output: 60, cacheRead: 1, cacheWrite: 0 },
							},
						},
						{
							id: "claude-sonnet-4-6",
							name: "claude-sonnet-4-6",
							api: "devin-agent",
							provider: "devin",
							input: ["text"],
							cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
						},
					],
				}),
				{ status: 200 },
			);
		const models = await fetchPiNativeModels({
			providerId: "devin",
			baseUrl: "https://gateway.example",
			fetch: fetchImpl,
		});
		expect(models?.find(model => model.id === "claude-opus-5")).toMatchObject({ serviceTiers: ["priority"] });
		expect(models?.find(model => model.id === "claude-opus-5")?.priorityLane).toBeUndefined();
		expect(models?.find(model => model.id === "claude-sonnet-4-6")?.serviceTiers).toBeUndefined();
	});
});
