import { expect, test } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { chatSse, recordingFetch } from "./helpers/tai12";
import { userMessage } from "./helpers/uai7";

const standard = "https://api.xiaomimimo.com/v1";
const regional = (region: string) => `https://token-plan-${region}.xiaomimimo.com/v1`;
const proxy = "https://proxy.example.com/xiaomimimo.com/v1";
const defaultCases = [
	["xiaomi", "tp-test", standard, regional("sgp")],
	["xiaomi-token-plan-cn", "ttp-test", standard, regional("cn")],
	["xiaomi", "sk-test", standard, standard],
	["xiaomi", "tp-test", proxy, proxy],
] as const;

// These routes must survive model-cache and auth options all the way to fetch.
test.each(defaultCases)(
	"streams to the correct host for provider %s, key %s and base %s",
	async (provider, apiKey, baseUrl, expected) => {
		const bundled = getBundledModel<"openai-completions">("xiaomi", "mimo-v2.6-pro");
		const { fetch, urls } = recordingFetch(() => chatSse("ready"));
		const result = await streamOpenAICompletions(
			{ ...bundled, provider, baseUrl },
			{ messages: [userMessage("ping")] },
			{ apiKey, fetch, maxHttpAttempts: 1 },
		).result();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toContainEqual({ type: "text", text: "ready" });
		expect(urls).toEqual([`${expected}/chat/completions`]);
	},
);

const overrides = [
	"https://xiaomimimo.com.proxy.example/v1",
	regional("eu"),
	"https://token-plan-cn.xiaomimimo.com/custom/v2",
	regional("ams"),
];
test.each([
	...overrides.map(base => ["xiaomi", "mimo-v2.6-pro", base, base] as const),
	...["sgp", "ams", "cn"].map(
		region => [`xiaomi-token-plan-${region}`, "mimo-v2.6-pro", standard, regional(region)] as const,
	),
	["openai", "gpt-5.5", "https://api.openai.com/v1", "https://api.openai.com/v1"],
] as const)("respects regional policy and deliberate overrides for %s/%s at %s", (provider, id, baseUrl, expected) => {
	const setup = resolveOpenAIRequestSetup(
		{ provider, id, baseUrl, api: "openai-completions", reasoning: true },
		{ apiKey: "tp-test", messages: [] },
	);
	expect(setup.baseUrl).toBe(expected);
});
