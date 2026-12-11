import { expect, test } from "bun:test";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { MODELS_DEV_PROVIDER_DESCRIPTORS, mapModelsDevToModels } from "@oh-my-pi/pi-catalog/provider-models";
import { filterModelsDevCatalogRows } from "@oh-my-pi/pi-catalog/provider-models/models-dev-policies";
import { fixtureModel } from "./helpers/ucatalog1";

const bedrock = "amazon-bedrock";
const model = "anthropic.claude-opus-5";
const unsupported = `jp.${model}`;
const noTools = `${model}-no-tools`;
const supported = [model, `us.${model}`, `eu.${model}`, `au.${model}`, `global.${model}`, `us-gov.${model}`];

function bedrockSpec(id: string, provider = bedrock) {
	return fixtureModel(id, "bedrock-converse-stream", provider, {
		baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	});
}

test("generates AWS-documented profiles and the GovCloud alias, not the invalid Japan profile or tool-less model", () => {
	const row = { name: "Claude Opus 5", tool_call: true, reasoning: true };
	const models = Object.fromEntries(
		[model, `us.${model}`, `eu.${model}`, `au.${model}`, `global.${model}`, unsupported].map(id => [id, row]),
	);
	models[noTools] = { ...row, tool_call: false };
	const mapped = mapModelsDevToModels({ [bedrock]: { models } }, MODELS_DEV_PROVIDER_DESCRIPTORS);
	expect(new Set(filterModelsDevCatalogRows(mapped).map(model => model.id))).toEqual(new Set(supported));
});

test("filters only the unsupported provider/id pair", () => {
	const old = "jp.anthropic.claude-opus-4-8";
	const rows = [bedrockSpec(unsupported), bedrockSpec(old), bedrockSpec(unsupported, "other-provider")];
	expect(filterModelsDevCatalogRows(rows)).toEqual([rows[1], rows[2]]);
});

test.each(supported)("applies documented cache, thinking, and stream settings to %s", id => {
	expect(resolveModelPolicy(bedrockSpec(id)).compat).toMatchObject({
		promptCacheMode: "explicit",
		supportsLongPromptCacheRetention: true,
		promptCacheMinimumTokens: 512,
		promptCacheMaximumCheckpoints: 4,
		supportsForcedToolChoice: true,
		streamIdleTimeoutMs: 900_000,
		streamRevision: "possible",
		supportsSamplingParams: false,
		supportsThinkingBindingControls: true,
	});
});

test.each(["5-5", "4-8"])("gates Opus %s prefix binding on both Bedrock and Anthropic", revision => {
	const claude = `claude-opus-${revision}`;
	for (const spec of [
		bedrockSpec(`global.anthropic.${claude}`),
		fixtureModel(claude, "anthropic-messages", "anthropic"),
	]) {
		expect(resolveModelPolicy(spec).thinking?.prefixBinding === true).toBe(revision === "5-5");
	}
});
