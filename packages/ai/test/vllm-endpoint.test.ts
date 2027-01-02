import { expect, test } from "bun:test";
import { embed } from "@oh-my-pi/pi-ai/embeddings";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import type { OAuthController } from "@oh-my-pi/pi-ai/oauth/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const defaultUrl = "http://127.0.0.1:8000/v1";
const remoteUrl = "http://gpu-box.internal:8001/v1";
const embeddingModel = buildModel({
	provider: "vllm",
	id: "text-embed",
	name: "text-embed",
	api: "openai-embeddings",
	baseUrl: defaultUrl,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8192,
	contextWindow: 32768,
	reasoning: false,
});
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
	let asked = 0;
	const events: string[] = [];
	const options: OAuthController = {
		onAuth: () => events.push("auth"),
		onPrompt: async prompt => {
			events.push(prompt.secret ? "secret-prompt" : "prompt");
			return answers[asked++] ?? "";
		},
	};
	const credential = await handler(options);
	if (typeof credential !== "string") throw new Error("Expected vLLM API-key credential");
	return { credential, events };
}

test("vLLM login asks for the endpoint and stores it with the key", async () => {
	const { credential, events } = await login([remoteUrl, "vllm-secret"]);
	expect(JSON.parse(credential)).toEqual({ token: "vllm-secret", baseUrl: remoteUrl });
	// onAuth fires before any prompt (RPC rejects prompts until auth is emitted), and the key prompt is secret.
	expect(events).toEqual(["auth", "prompt", "secret-prompt"]);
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

test("vLLM prepareRequest leaves a raw JSON key verbatim", async () => {
	// A non-envelope JSON object is a raw key: preserved as the bearer, never unwrapped.
	const raw = JSON.stringify({ key: "secret" });
	const prepareRequest = getProviderDefinition("vllm")?.prepareRequest;
	const prepareModelDiscovery = getProviderDefinition("vllm")?.prepareModelDiscovery;
	if (!prepareRequest || !prepareModelDiscovery) throw new Error("vLLM preparers are not registered");
	const prepared = prepareRequest(model, { apiKey: raw });
	expect(prepared.options.apiKey).toBe(raw);
	const setup = resolveOpenAIRequestSetup(
		{ ...model, baseUrl: prepared.model.baseUrl },
		{ apiKey: prepared.options.apiKey, messages: [] },
	);
	expect(setup.headers.Authorization).toBe(`Bearer ${raw}`);
	expect(prepareModelDiscovery({ apiKey: raw, baseUrl: defaultUrl }).apiKey).toBe(raw);
});

async function embedWithStoredLogin(apiKey: string | (() => string)) {
	const seen: { url: string; authorization: string | null }[] = [];
	const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
		seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
		return Response.json({
			object: "list",
			data: [{ object: "embedding", index: 0, embedding: [0.1] }],
			model: "text-embed",
			usage: { prompt_tokens: 1, total_tokens: 1 },
		});
	}) as typeof fetch;
	await embed(embeddingModel, { input: "hello", encodingFormat: "float" }, { apiKey, fetch: fetchStub });
	return seen;
}

test("vLLM embeddings send the saved login key to the saved endpoint, not the raw JSON", async () => {
	const seen = await embedWithStoredLogin(JSON.stringify({ token: "key-E", baseUrl: remoteUrl }));
	expect(seen).toEqual([{ url: `${remoteUrl}/embeddings`, authorization: "Bearer key-E" }]);
});

test("vLLM embeddings with a resolver key decode the saved login the same way", async () => {
	const stored = JSON.stringify({ token: "key-E", baseUrl: remoteUrl });
	const seen = await embedWithStoredLogin(() => stored);
	expect(seen).toEqual([{ url: `${remoteUrl}/embeddings`, authorization: "Bearer key-E" }]);
});

test("vLLM keyless embeddings send no Authorization header to the saved endpoint", async () => {
	const seen = await embedWithStoredLogin(JSON.stringify({ token: "vllm-local", baseUrl: remoteUrl }));
	expect(seen).toEqual([{ url: `${remoteUrl}/embeddings`, authorization: null }]);
});
