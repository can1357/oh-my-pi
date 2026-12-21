import { expect, test } from "bun:test";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { withEnv } from "./helpers";

const gateway = "https://gateway.sakana.test";
const legacy = "https://fugu.sakana.test/v1";
const openai = "https://api.openai.com/v1";

test.each([
	["sakana", `${gateway}/`, legacy, `${gateway}/v1`],
	["sakana", undefined, legacy, legacy],
	["openai", gateway, undefined, openai],
] as const)("routes %s with SAKANA_BASE_URL=%s and FUGU_BASE_URL=%s", async (provider, base, alias, expected) => {
	const [id, baseUrl] = provider === "sakana" ? ["fugu", "https://api.sakana.ai/v1"] : ["gpt-5.5", openai];
	const model = { provider, id, baseUrl, api: "openai-completions", reasoning: false } as const;
	await withEnv({ SAKANA_BASE_URL: base, FUGU_BASE_URL: alias }, () => {
		expect(resolveOpenAIRequestSetup(model, { apiKey: "key", messages: [] }).baseUrl).toBe(expected);
	});
});
