import { expect, test } from "bun:test";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import type { OAuthController } from "@oh-my-pi/pi-ai/oauth/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const defaultUrl = "http://127.0.0.1:8000/v1";
const remoteUrl = "http://gpu-box.internal:8001/v1";
const model = buildModel({
	provider: "vllm",
	id: "gpt-oss-20b",
	name: "gpt-oss-20b",
	api: "openai-completions",
	baseUrl: defaultUrl,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8192,
	contextWindow: 32768,
	reasoning: false,
});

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
	const prepareRequest = getProviderDefinition("vllm")?.prepareRequest;
	if (!prepareRequest) throw new Error("vLLM request preparer is not registered");
	const prepared = prepareRequest(model, { apiKey: credential });
	const setup = resolveOpenAIRequestSetup(
		{ ...model, baseUrl: prepared.model.baseUrl },
		{ apiKey: prepared.options.apiKey, messages: [] },
	);
	expect(setup.baseUrl).toBe(remoteUrl);
	expect(setup.headers.Authorization).toBe("Bearer vllm-secret");
});

test("vLLM login with an empty endpoint and key stores no endpoint and the no-auth marker", async () => {
	const { credential } = await login(["", ""]);
	expect(JSON.parse(credential)).toEqual({ token: "vllm-local" });
});

test("vLLM empty key sends no bearer and keeps the configured endpoint", async () => {
	const { credential } = await login(["", ""]);
	const prepareRequest = getProviderDefinition("vllm")?.prepareRequest;
	if (!prepareRequest) throw new Error("vLLM request preparer is not registered");
	const prepared = prepareRequest({ ...model, baseUrl: remoteUrl }, { apiKey: credential });
	const setup = resolveOpenAIRequestSetup(
		{ ...model, baseUrl: prepared.model.baseUrl },
		{ apiKey: prepared.options.apiKey, messages: [] },
	);
	expect(setup.baseUrl).toBe(remoteUrl);
	expect(setup.headers.Authorization).toBeUndefined();
});
