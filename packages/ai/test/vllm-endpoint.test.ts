import { expect, test } from "bun:test";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import type { OAuthController } from "@oh-my-pi/pi-ai/oauth/types";

const defaultUrl = "http://127.0.0.1:8000/v1";
const remoteUrl = "http://gpu-box.internal:8001/v1";
const model = {
	provider: "vllm",
	id: "gpt-oss-20b",
	api: "openai-completions",
	reasoning: false,
	baseUrl: defaultUrl,
} as const;

async function login(answers: string[]) {
	const handler = getProviderDefinition("vllm")?.login;
	if (!handler) throw new Error("vLLM login is not registered");
	const prompts: string[] = [];
	const options: OAuthController = {
		onPrompt: async prompt => {
			prompts.push(prompt.message);
			return answers[prompts.length - 1] ?? "";
		},
	};
	const credential = await handler(options);
	if (typeof credential !== "string") throw new Error("Expected vLLM API-key credential");
	return { credential, prompts };
}

test("vLLM login asks for the endpoint and stores it with the key", async () => {
	const { credential, prompts } = await login([remoteUrl, "vllm-secret"]);
	expect(prompts.some(message => message.toLowerCase().includes("endpoint") || message.includes("base URL"))).toBe(
		true,
	);
	expect(JSON.parse(credential)).toEqual({ token: "vllm-secret", baseUrl: remoteUrl });
});

test("vLLM request setup honours the stored endpoint", async () => {
	const { credential } = await login([remoteUrl, "vllm-secret"]);
	const setup = resolveOpenAIRequestSetup(model, { apiKey: credential, messages: [] });
	expect(setup.baseUrl).toBe(remoteUrl);
	expect(setup.headers.Authorization).toBe("Bearer vllm-secret");
});

test("vLLM login with an empty endpoint and key falls back to the local defaults", async () => {
	const { credential } = await login(["", ""]);
	expect(JSON.parse(credential)).toEqual({ token: "vllm-local", baseUrl: defaultUrl });
});
