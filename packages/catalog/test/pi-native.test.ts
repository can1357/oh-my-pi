import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-utils";
import { buildModel } from "../src/build";
import { fetchPiNativeModels, toPiNativeModelSpec } from "../src/discovery/pi-native";
import { card, modelSpec } from "./helpers/tcatalog2";

describe("pi-native priorityLane", () => {
	it("projects a priorityLane into serviceTiers without sending priorityLane on the wire", async () => {
		const laned = buildModel(
			modelSpec("claude-opus-5", "devin-agent", "devin", {
				priorityLane: {
					id: "claude-opus-5-fast",
					routes: { "claude-opus-5": "claude-opus-5-fast" },
					cost: card(10, 60, 1),
				},
			}),
		);
		const alreadyListed = buildModel(
			modelSpec("gpt-6.2-sol", "devin-agent", "devin", {
				serviceTiers: ["priority"],
				priorityLane: {
					id: "gpt-6.2-sol-fast",
					routes: { "gpt-6.2-sol": "gpt-6.2-sol-fast" },
					cost: card(4, 16, 0.4),
				},
			}),
		);
		const plain = buildModel(modelSpec("claude-sonnet-4-6", "devin-agent", "devin"));

		const lanedWire = toPiNativeModelSpec(laned);
		const alreadyListedWire = toPiNativeModelSpec(alreadyListed);
		const plainWire = toPiNativeModelSpec(plain);
		expect(lanedWire.serviceTiers).toEqual(["priority"]);
		expect("priorityLane" in lanedWire).toBe(false);
		expect(alreadyListedWire.serviceTiers).toEqual(["priority"]);
		expect(plainWire.serviceTiers).toBeUndefined();

		const fetchImpl: FetchImpl = async () =>
			new Response(JSON.stringify({ models: [lanedWire, plainWire] }), { status: 200 });
		const models = await fetchPiNativeModels({
			providerId: "devin",
			baseUrl: "https://gateway.example",
			fetch: fetchImpl,
		});
		const fetchedLaned = models?.find(model => model.id === "claude-opus-5");
		expect(fetchedLaned).toMatchObject({
			serviceTiers: ["priority"],
			baseUrl: "https://gateway.example",
		});
		expect(fetchedLaned?.priorityLane).toBeUndefined();
		expect(models?.find(model => model.id === "claude-sonnet-4-6")?.serviceTiers).toBeUndefined();
	});
});
