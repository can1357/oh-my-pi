import { expect, test } from "bun:test";
import { matchesReplacementCredential } from "@oh-my-pi/pi-ai/auth/sqlite-credential-store";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { withEnv } from "./helpers";
import { captureFetch, expectBearerProbe, loginAttempt, loginWith } from "./helpers/uai9";

const us = "https://api.otari.ai/api/v1";
const eu = "https://eu.api.otari.ai/api/v1";
const custom = "https://otari.example.com/api/v1";
const model = {
	provider: "otari",
	id: "anthropic/claude-haiku-4.5",
	api: "openai-completions",
	reasoning: true,
	baseUrl: us,
} as const;

test.each([
	["US (default)", ["", " tk_test "], undefined, us],
	["EU", ["2", "tk_test"], undefined, eu],
	["custom", ["3", `${custom}/`, "tk_test"], undefined, custom],
	["environment override", ["tk_test"], custom, custom],
] as const)("validates and routes Otari login for %s", async (_label, answers, override, baseUrl) => {
	await withEnv({ OTARI_BASE_URL: override }, async () => {
		const { fetch, requests } = captureFetch(() => Response.json({ data: [] }));
		const prompts: string[] = [];
		const credential = await loginWith("otari", {
			fetch,
			onPrompt: async prompt => {
				prompts.push(prompt.message);
				return answers[prompts.length - 1] ?? "";
			},
		});
		expectBearerProbe(requests, `${baseUrl}/models`, "tk_test");
		if (typeof credential !== "string") throw new Error("Expected Otari API-key credential");
		if (override || baseUrl === us) expect(credential).toBe("tk_test");
		else expect(JSON.parse(credential)).toEqual({ token: "tk_test", baseUrl });
		expect(prompts).toHaveLength(answers.length);
		if (override) {
			expect(prompts).toEqual(["Paste your Otari workspace API key"]);
		} else {
			const setup = resolveOpenAIRequestSetup(model, { apiKey: credential, messages: [] });
			expect(setup.baseUrl).toBe(baseUrl);
			expect(setup.headers.Authorization).toBe("Bearer tk_test");
		}
	});
});

test("Otari login links to the current Keys page and shows the current key prefix", async () => {
	await withEnv({ OTARI_BASE_URL: us }, async () => {
		const { auth, login, prompts } = loginAttempt("otari", "otk_v1_test", () => Response.json({ data: [] }));
		await login();
		expect(auth[0]?.url).toBe("https://app.otari.ai/keys");
		expect(prompts[0]?.placeholder).toBe("otk_v1_...");
	});
});

test("logging the same key in to another region replaces the stored row", () => {
	const existing = { type: "api_key", key: "tk_same" } as const;
	const incoming = { type: "api_key", key: JSON.stringify({ token: "tk_same", baseUrl: eu }) } as const;
	expect(matchesReplacementCredential("otari", existing, null, incoming)).toBe(true);
});
