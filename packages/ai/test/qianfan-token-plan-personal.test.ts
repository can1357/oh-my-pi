import { expect, test } from "bun:test";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import { resolveOpenAIRequestSetup } from "../src/providers/openai-shared";
import { getProviderDefinition } from "../src/registry/registry";
import { streamSimple } from "../src/stream";
import type { FetchImpl } from "../src/types";
import { chatSse, jsonResponse, recordingFetch } from "./helpers/tai12";
import { userMessage } from "./helpers/uai7";

const personal = "qianfan-token-plan-personal";
const generalUrl = "https://qianfan.baidubce.com/v2/chat/completions";
const personalUrl = "https://qianfan.baidubce.com/v2/tokenplan/personal/chat/completions";
const alias = "qianfan-code-latest";

function login(provider: string, key: string, fetch: FetchImpl) {
	const run = getProviderDefinition(provider)?.login;
	if (!run) throw new Error(`No login for ${provider}`);
	return run({ onPrompt: async () => key, fetch });
}

test.each([
	[personal, alias, "personal-key", personalUrl],
	["qianfan", "deepseek-v3.2", "general-key", generalUrl],
] as const)("uses the matching key and endpoint for %s login and inference", async (provider, id, key, endpoint) => {
	const probe = recordingFetch(() => jsonResponse(200, {}));
	await expect(login(provider, key, probe.fetch)).resolves.toBe(key);
	expect(probe.urls).toEqual([endpoint]);
	expect(new Headers(probe.inits[0]?.headers).get("authorization")).toBe(`Bearer ${key}`);
	expect(JSON.parse(String(probe.inits[0]?.body)).model).toBe(id);

	const turn = recordingFetch(() => chatSse("ready"));
	const result = await streamOpenAICompletions(
		getBundledModel<"openai-completions">(provider, id),
		{ messages: [userMessage("ping")] },
		{ apiKey: key, fetch: turn.fetch, maxHttpAttempts: 1 },
	).result();
	expect(result.content).toContainEqual({ type: "text", text: "ready" });
	expect(turn.urls).toEqual([endpoint]);
	expect(new Headers(turn.inits[0]?.headers).get("authorization")).toBe(`Bearer ${key}`);
	expect(JSON.parse(String(turn.inits[0]?.body)).model).toBe(id);
});

test.each([401, 403])("personal login rejects a credential denied by the subscription endpoint (%i)", async status => {
	const probe = recordingFetch(() => jsonResponse(status, { error: { message: "Subscription key required" } }));
	await expect(login(personal, "general-key", probe.fetch)).rejects.toMatchObject({ status });
	expect(probe.urls).toEqual([personalUrl]);
});

test.each(["glm-5.3", "glm-5.3-flash"])("%s uses Qianfan's mandatory thinking wire format", async id => {
	const model = getBundledModel<"openai-completions">(personal, id);
	expect(model.thinking).toMatchObject({ requiresEffort: true, efforts: [Effort.High] });
	for (const disableReasoning of [false, true]) {
		const turn = recordingFetch(() => chatSse("ready"));
		const result = await streamSimple(
			model,
			{ systemPrompt: ["Be concise."], messages: [userMessage("ping")] },
			{ apiKey: "personal-key", fetch: turn.fetch, reasoning: Effort.High, disableReasoning, maxTokens: 256 },
		).result();

		expect(result.content).toContainEqual({ type: "text", text: "ready" });
		expect(turn.urls).toEqual([personalUrl]);
		const body = JSON.parse(String(turn.inits[0]?.body));
		expect(body).toMatchObject({
			model: id,
			messages: [{ role: "system", content: "Be concise." }, { role: "user" }],
			thinking: { type: "enabled" },
			max_tokens: 256,
		});
		for (const field of ["store", "reasoning_effort", "enable_thinking", "max_completion_tokens"]) {
			expect(body).not.toHaveProperty(field);
		}
	}
});

test("does not substitute the OpenAI API key for a missing personal subscription key", () => {
	const previous = Bun.env.OPENAI_API_KEY;
	Bun.env.OPENAI_API_KEY = "unrelated-openai-key";
	try {
		const model = getBundledModel<"openai-completions">(personal, alias);
		expect(() => resolveOpenAIRequestSetup(model, { messages: [] })).toThrow(`No API key for provider: ${personal}`);
	} finally {
		if (previous === undefined) delete Bun.env.OPENAI_API_KEY;
		else Bun.env.OPENAI_API_KEY = previous;
	}
});
