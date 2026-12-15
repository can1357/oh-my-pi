import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { stream } from "@oh-my-pi/pi-ai/stream";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { parseCloudflareCredential, serializeCloudflareCredential } from "@oh-my-pi/pi-catalog/wire/cloudflare";
import { CLOUDFLARE_AI_GATEWAY_ANTHROPIC_BASE_URL } from "@oh-my-pi/pi-catalog/wire/cloudflare-ai-gateway";
import { withEnv } from "./helpers";

const GATEWAY = "https://gateway.ai.cloudflare.com/v1/account-id/my-gateway";
const gatewayModel = (id: string): Model =>
	buildModel({
		id,
		name: id,
		api: "anthropic-messages",
		provider: "cloudflare-ai-gateway",
		baseUrl: CLOUDFLARE_AI_GATEWAY_ANTHROPIC_BASE_URL,
		reasoning: false,
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	});
const ANTHROPIC_MODEL = gatewayModel("anthropic/claude-sonnet-4.5");
const GOOGLE_MODEL = gatewayModel("google/gemini-4-neon");
const OPENAI_MODEL = gatewayModel("openai/gpt-5.4");
const WORKERS_MODEL = gatewayModel("workers-ai/@cf/meta/llama-4-scout-17b-16e-instruct");
const CREDENTIAL = serializeCloudflareCredential({
	token: "gateway-token",
	accountId: "account-id",
	gatewayId: "my-gateway",
});
const gateway = () => getProviderDefinition("cloudflare-ai-gateway");

function prepareGatewayRequest(model: Model, apiKey?: string) {
	return gateway()?.prepareRequest?.(gateway()?.prepareModel?.(model) ?? model, { apiKey });
}

/** Runs the provider's login answering prompts in order; returns the prompt messages and result. */
async function login(provider: string, answers: string[]) {
	const messages: string[] = [];
	const result = await getProviderDefinition(provider)?.login?.({
		onAuth: () => {},
		onPrompt: async prompt => {
			messages.push(prompt.message);
			return answers.shift() ?? "";
		},
	});
	return { messages, result: typeof result === "string" ? result : "" };
}

/** Logs in twice through AuthStorage with the same token; returns the one stored credential, parsed. */
async function reloginStored(provider: string, answers: string[]) {
	const store = new SqliteAuthCredentialStore(new Database(":memory:"));
	try {
		const authStorage = new AuthStorage(store);
		const controller = { onAuth: () => {}, onPrompt: async () => answers.shift() ?? "" };
		await authStorage.oauth.login(provider, controller);
		await authStorage.oauth.login(provider, controller);
		const credentials = store.listAuthCredentials(provider);
		expect(credentials).toHaveLength(1);
		const stored = credentials[0]?.credential;
		return parseCloudflareCredential(stored?.type === "api_key" ? stored.key : "");
	} finally {
		store.close();
	}
}

/** Streams through the gateway and returns the first request (answered with a 400). */
async function streamedRequest(model: Model) {
	let request: { url: string; headers: Headers; model: unknown } | undefined;
	await stream(
		model,
		{ messages: [{ role: "user", content: "Say hello", timestamp: 0 }] },
		{
			apiKey: CREDENTIAL,
			maxTokens: 16,
			fetch: Object.assign(
				async (input: string | URL | Request, init?: RequestInit) => {
					request = {
						url: String(input),
						headers: new Headers(init?.headers),
						model: JSON.parse(String(init?.body)).model,
					};
					return Response.json({ error: { message: "captured" } }, { status: 400 });
				},
				{ preconnect: fetch.preconnect },
			),
		},
	).result();
	if (!request) throw new Error("expected a request");
	return request;
}

describe("Cloudflare AI Gateway", () => {
	test("login collects the gateway token, account ID, and gateway ID", async () => {
		const { messages, result } = await login("cloudflare-ai-gateway", ["cf-gateway-token", "account-id", "default"]);
		expect(messages).toEqual([
			"Paste your Cloudflare AI Gateway token/API key",
			"Enter your Cloudflare account ID",
			"Enter your Cloudflare AI Gateway ID",
		]);
		expect(parseCloudflareCredential(result)).toEqual({
			token: "cf-gateway-token",
			accountId: "account-id",
			gatewayId: "default",
		});
	});

	test("stored login metadata materializes the gateway endpoint", () => {
		const prepared = prepareGatewayRequest(ANTHROPIC_MODEL, CREDENTIAL);
		expect(prepared?.model.baseUrl).toBe(`${GATEWAY}/anthropic`);
		expect(prepared?.model.requestModelId).toBe("claude-sonnet-4-5");
		expect(prepared?.options.apiKey).toBe("gateway-token");
	});

	test("uses gateway authorization without leaking it as OpenAI bearer auth", () => {
		const prepared = prepareGatewayRequest(
			{ ...OPENAI_MODEL, headers: { Authorization: "Bearer upstream-token", "X-Api-Key": "upstream-key" } },
			CREDENTIAL,
		);
		expect(prepared?.model).toMatchObject({
			api: "openai-completions",
			baseUrl: `${GATEWAY}/openai`,
			requestModelId: "gpt-5.4",
		});
		expect(prepared?.model.headers).toEqual({ "cf-aig-authorization": "Bearer gateway-token" });
		expect(prepared?.options.apiKey).toBe("N/A");
	});

	test("streams Gemini through the account REST API with the selected gateway", async () => {
		const request = await streamedRequest({
			...GOOGLE_MODEL,
			headers: {
				Authorization: "Bearer upstream-token",
				"CF-AIG-Authorization": "Bearer stale-token",
				"CF-AIG-Gateway-Id": "stale-gateway",
			},
		});
		expect(request.url).toBe("https://api.cloudflare.com/client/v4/accounts/account-id/ai/v1/chat/completions");
		expect(request.model).toBe("google/gemini-4-neon");
		expect(request.headers.get("authorization")).toBe("Bearer gateway-token");
		expect(request.headers.get("cf-aig-gateway-id")).toBe("my-gateway");
		expect(request.headers.has("cf-aig-authorization")).toBe(false);
	});

	test.each([
		[WORKERS_MODEL, `${GATEWAY}/compat/chat/completions`, "workers-ai/@cf/meta/llama-4-scout-17b-16e-instruct"],
		[OPENAI_MODEL, `${GATEWAY}/openai/chat/completions`, "gpt-5.4"],
	])("streams %#: gateway auth only, no upstream bearer", async (model, url, wireModel) => {
		const request = await streamedRequest(model);
		expect(request.url).toBe(url);
		expect(request.headers.get("cf-aig-authorization")).toBe("Bearer gateway-token");
		expect(request.headers.get("authorization")).toBeNull();
		expect(request.model).toBe(wireModel);
	});

	test("re-login through AuthStorage persists and replaces routing metadata for the same gateway token", async () => {
		const answers = [
			"persisted-token",
			"old-account",
			"old-gateway",
			"persisted-token",
			"new-account",
			"new-gateway",
		];
		expect(await reloginStored("cloudflare-ai-gateway", answers)).toEqual({
			token: "persisted-token",
			accountId: "new-account",
			gatewayId: "new-gateway",
		});
	});

	test("materializes environment-only gateway configuration", async () => {
		const env = {
			CLOUDFLARE_AI_GATEWAY_API_KEY: "environment-token",
			CLOUDFLARE_ACCOUNT_ID: "environment-account",
			CLOUDFLARE_GATEWAY_ID: "environment-gateway",
		};
		await withEnv(env, () => {
			const prepared = prepareGatewayRequest(ANTHROPIC_MODEL);
			expect(prepared?.model.baseUrl).toBe(
				"https://gateway.ai.cloudflare.com/v1/environment-account/environment-gateway/anthropic",
			);
			expect(prepared?.options.apiKey).toBe("environment-token");
		});
	});

	test("keeps legacy plain tokens working with an explicit base URL", () => {
		const baseUrl = "https://gateway.ai.cloudflare.com/v1/legacy-account/legacy-gateway/anthropic";
		const prepared = prepareGatewayRequest({ ...ANTHROPIC_MODEL, baseUrl }, "legacy-token");
		expect(prepared?.model.baseUrl).toBe(baseUrl);
		expect(prepared?.model.requestModelId).toBe("claude-sonnet-4-5");
		expect(prepared?.options.apiKey).toBe("legacy-token");
	});

	test("rebuilds the OpenAI-compat route when the source model's fields are replaced", () => {
		const model: Model = { ...WORKERS_MODEL, headers: { "x-test": "old" } };
		const first = gateway()?.prepareModel?.(model);
		expect(first?.api).toBe("openai-completions");
		expect(first?.headers).toEqual({ "x-test": "old" });
		expect(gateway()?.prepareModel?.(model)).toBe(first);

		model.headers = { "x-test": "new" };
		const second = gateway()?.prepareModel?.(model);
		expect(second).not.toBe(first);
		expect(second?.headers).toEqual({ "x-test": "new" });
	});
});

describe("Cloudflare Workers AI login", () => {
	test("collects the trimmed API token and account ID into the shared Cloudflare credential", async () => {
		const { messages, result } = await login("cloudflare-workers-ai", [" cf-api-token ", " account-id "]);
		expect(messages).toEqual(["Paste your Cloudflare API token", "Enter your Cloudflare account ID"]);
		expect(result).toBe(JSON.stringify({ token: "cf-api-token", accountId: "account-id" }));
	});

	test("re-login replaces the account ID for the same token", async () => {
		const answers = ["workers-token", "old-account", "workers-token", "new-account"];
		expect(await reloginStored("cloudflare-workers-ai", answers)).toEqual({
			token: "workers-token",
			accountId: "new-account",
		});
	});
});
