import { expect, test } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import { resolveOpenAIRequestSetup } from "../src/providers/openai-shared";
import { getProviderDefinition } from "../src/registry/registry";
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

test("does not retry a personal key rejected by the general login against the personal endpoint", async () => {
	const code = "token_plan_person_api_key_not_allowed";
	const probe = recordingFetch(() => jsonResponse(401, { error: { code } }));
	await expect(login("qianfan", "personal-key", probe.fetch)).rejects.toMatchObject({ code });
	expect(probe.urls).toEqual([generalUrl]);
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
