import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { modelSpec } from "./helpers/tcatalog2";

const ergo = (id = "global.amazon.ergo-1.0") =>
	modelSpec(id, "bedrock-converse-stream", "amazon-bedrock", {
		reasoning: true,
		cost: { input: 1, output: 3, cacheRead: 0.03, cacheWrite: 1.25 },
		contextWindow: 1_048_576,
		maxTokens: 131_072,
		baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	});

describe("Amazon Bedrock Ergo reasoning compat", () => {
	test.each(["global.amazon.ergo-1.0", "us.amazon.ergo-1.0"])("resolves %s as an effort model", id => {
		const model = buildModel(ergo(id));
		expect(model.identity).toMatchObject({ class: "amazon", family: "ergo" });
		expect(model.thinking).toMatchObject({
			mode: "effort",
			defaultLevel: Effort.Medium,
			requiresEffort: true,
		});
		expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]);
		expect(model.compat.supportsReasoningSummary).toBe(true);
	});

	test.each(["global.amazon.ergo-1.0", "us.amazon.ergo-1.0"])(
		"ships %s in the bundled catalog with the same policy",
		id => {
			const model = getBundledModel<"bedrock-converse-stream">("amazon-bedrock", id);
			expect(model.identity).toMatchObject({ class: "amazon", family: "ergo" });
			expect(model.thinking).toMatchObject({
				mode: "effort",
				defaultLevel: Effort.Medium,
				requiresEffort: true,
			});
			expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]);
			expect(model.compat.supportsReasoningSummary).toBe(true);
		},
	);

	test("does not enable reasoning summaries for other Amazon models", () => {
		const model = buildModel({ ...ergo("global.amazon.nova-2-lite-v1:0"), reasoning: false });
		expect(model.identity).toMatchObject({ class: "amazon", family: "nova" });
		expect(model.compat.supportsReasoningSummary).toBe(false);
	});
});
