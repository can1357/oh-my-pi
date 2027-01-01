import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";

const snowflake = seedModels("snowflake");
const row = (id: string) => snowflake.find(model => model.id === id)!;

// Live Cortex probes: Opus 4.7+/Sonnet 5 accept xhigh and max; Opus 4.6 and Sonnet 4.6 reject xhigh;
// GPT-5.x before 5.2 documents minimal..high; GPT-5.2 and 5.4 keep the OpenAI lineage ladder. The
// Responses docs stop at high, and no GPT-5.6+ row could be tested above it.
test.each([
	["claude-opus-5-5", [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]],
	["claude-sonnet-5-5", [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]],
	["claude-haiku-5-5", [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]],
	["claude-sonnet-5", [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]],
	["claude-opus-4-6", [Effort.Low, Effort.Medium, Effort.High, Effort.Max]],
	["claude-sonnet-4-6", [Effort.Low, Effort.Medium, Effort.High]],
	["openai-gpt-5.1", [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High]],
	["openai-gpt-5.6-luna", [Effort.Low, Effort.Medium, Effort.High]],
	["openai-gpt-6.2-sol", [Effort.Low, Effort.Medium, Effort.High]],
])("%s resolves the effort ladder Cortex accepts", (id, efforts) => {
	expect(buildModel(row(id)).thinking?.efforts).toEqual(efforts);
});

test("a GPT-5.2+ row keeps the OpenAI lineage ladder instead of the pre-5.2 restatement", () => {
	expect(buildModel(row("openai-gpt-5.2")).thinking?.efforts).toEqual([
		Effort.Low,
		Effort.Medium,
		Effort.High,
		Effort.XHigh,
	]);
});

// Live 2026-12-30: `/messages` answers 400 to `web_search_20250305`, so a grounded search must not
// start there; `/responses` refuses GPT-5.4, which takes tools and `none` on chat.
test("Claude rows offer no hosted search and GPT-5.4 stays on chat with reasoning off as none", () => {
	const claude = snowflake.filter(model => model.api === "anthropic-messages").map(model => buildModel(model));
	expect(claude.length).toBeGreaterThan(0);
	for (const model of claude) expect(model.webSearch, model.id).toBeUndefined();

	const gpt54 = buildModel(
		seedModels<"openai-completions">("snowflake").find(model => model.id === "openai-gpt-5.4")!,
	);
	expect(gpt54.api).toBe("openai-completions");
	expect(gpt54.compat.reasoningDisableMode).toBe("none-effort");
	expect(gpt54.cost.longContext).toMatchObject({ inputThreshold: 272000, input: 5, output: 22.5 });
});

// Snowflake's Responses endpoint rejects `configuration_update` items, accepts only function
// tools, and prices long context at 2x input and 1.5x output above an unpublished threshold.
test("every Responses row stays off configuration updates and hosted tools and carries the long-context tier", () => {
	const responses = seedModels<"openai-responses">("snowflake")
		.filter(model => model.api === "openai-responses")
		.map(model => buildModel(model));
	expect(responses.length).toBeGreaterThan(0);
	for (const model of responses) {
		expect(model.compat.supportsConfigurationUpdate, model.id).toBe(false);
		expect(model.hostedImage, model.id).not.toBe(true);
		expect(model.imageModel, model.id).toBeFalsy();
		expect(model.webSearch, model.id).toBeUndefined();
		const tier = model.cost.longContext;
		expect(tier, model.id).toBeDefined();
		expect(tier?.inputThreshold, model.id).toBe(272000);
		expect(tier?.input, model.id).toBeCloseTo(model.cost.input * 2);
		expect(tier?.output, model.id).toBeCloseTo(model.cost.output * 1.5);
	}
});
