import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import type { OAuthCredentials } from "../src/registry/oauth/types";
import type { Model } from "../src/types";
import { type CapturedRequest, captureFetch as captureSseFetch, completionsChunks } from "./helpers/sse-capture";
import { captureFetch, expectBearerProbe, loginWith } from "./helpers/uai9";

const TOKEN_URL = "https://app.fireworks.ai/api/v2/nexus/cli/token";
const EXPIRE_TIME = "2026-12-12T17:36:32Z";
const SKEW_MS = 5 * 60 * 1000;

/** Approves in a fake browser: answers the manual-code race with `code#state` from the authorize URL. */
function signIn(token: Record<string, unknown>) {
	let authUrl = "";
	const { fetch, requests } = captureFetch(() => Response.json(token));
	const login = loginWith("fireworks-nexus", {
		onAuth: info => {
			authUrl = info.url;
		},
		onManualCodeInput: async () => `nexus-code#${new URL(authUrl).searchParams.get("state")}`,
		fetch,
	});
	return { login, requests, authUrl: () => new URL(authUrl) };
}

describe("Fireworks Nexus OAuth flow", () => {
	it("redeems a PKCE code for the machine key and keeps its expiry and account", async () => {
		const { login, requests, authUrl } = signIn({
			api_key: "fw_minted",
			key_id: "key-1",
			parent: "accounts/acme/users/dev",
			expire_time: EXPIRE_TIME,
		});
		const credentials = (await login) as OAuthCredentials;

		const url = authUrl();
		expect(url.origin + url.pathname).toBe("https://app.fireworks.ai/nexus/cli/authorize");
		expect(url.searchParams.get("client")).toBe("nexus-cli");
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
		expect(redirect.hostname).toBe("localhost");
		expect(redirect.pathname).toBe("/callback");

		expect(requests.map(request => [request.url, request.method])).toEqual([[TOKEN_URL, "POST"]]);
		const body = requests[0]?.body as Record<string, string>;
		expect(body).toMatchObject({
			grant_type: "authorization_code",
			code: "nexus-code",
			redirect_uri: redirect.href,
			display_name: "omp",
		});
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.code_verifier));
		expect(url.searchParams.get("code_challenge")).toBe(Buffer.from(digest).toString("base64url"));

		expect(credentials).toMatchObject({
			access: "fw_minted",
			refresh: "",
			expires: Date.parse(EXPIRE_TIME) - SKEW_MS,
			accountId: "accounts/acme/users/dev",
		});
	});

	it("rejects a token response without an expire_time instead of storing a key that never expires", async () => {
		const { login } = signIn({ api_key: "fw_minted", key_id: "key-1", parent: "accounts/acme/users/dev" });
		await expect(login).rejects.toThrow("missing expire_time");
	});

	it("validates a pasted fw_ key against the plan's model list and skips the exchange", async () => {
		const key = "fw_pasted";
		const { fetch, requests } = captureFetch(() => Response.json({ data: [] }));
		const credentials = (await loginWith("fireworks-nexus", {
			onAuth() {},
			onManualCodeInput: async () => key,
			fetch,
		})) as OAuthCredentials;
		expect(credentials.access).toBe(key);
		expectBearerProbe(requests, "https://api.fireworks.ai/v1/serverless/models", key);
	});
});

describe("Fireworks Nexus auto router attribution", () => {
	const autoModel: Model<"openai-completions"> = buildModel({
		id: "auto",
		name: "Nexus Auto",
		api: "openai-completions",
		provider: "fireworks-nexus",
		baseUrl: "https://api.fireworks.ai/inference/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_575,
		maxTokens: 131_072,
	});

	const directModel: Model<"openai-completions"> = buildModel({
		id: "kimi-k3.1-pro",
		requestModelId: "accounts/fireworks/models/kimi-k3p1-pro",
		name: "Kimi K3.1 Pro",
		api: "openai-completions",
		provider: "fireworks-nexus",
		baseUrl: "https://api.fireworks.ai/inference/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 131_072,
	});

	it("records upstreamModel from streamed chunk.model for model-router models like fireworks-nexus/auto", async () => {
		expect(autoModel.compat.modelRouter).toBe(true);
		const captured: CapturedRequest[] = [];
		const chunks = completionsChunks("OK", "deepseek-v4p1-flash-1214-ultrafast");
		const stream = streamOpenAICompletions(
			autoModel,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ apiKey: "fw_test", fetch: captureSseFetch(captured, chunks) },
		);
		const result = await stream.result();
		expect(captured[0]?.body.model).toBe("auto");
		expect(result.upstreamModel).toBe("deepseek-v4.1-flash-1214-ultrafast");
	});

	it("falls back to x-firerouter-served-model response header when chunk.model stays auto", async () => {
		const captured: CapturedRequest[] = [];
		const chunks = completionsChunks("OK", "auto");
		const stream = streamOpenAICompletions(
			autoModel,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{
				apiKey: "fw_test",
				fetch: captureSseFetch(captured, chunks, { "x-firerouter-served-model": "kimi-k3p1-pro-ultrafast" }),
			},
		);
		const result = await stream.result();
		expect(result.upstreamModel).toBe("kimi-k3.1-pro-ultrafast");
	});

	it("sends requestModelId on the wire and leaves upstreamModel unset for non-router models", async () => {
		expect(directModel.compat.modelRouter).toBeUndefined();
		const captured: CapturedRequest[] = [];
		const chunks = completionsChunks("OK", "kimi-k3p1-pro");
		const stream = streamOpenAICompletions(
			directModel,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ apiKey: "fw_test", fetch: captureSseFetch(captured, chunks) },
		);
		const result = await stream.result();
		expect(captured[0]?.body.model).toBe("accounts/fireworks/models/kimi-k3p1-pro");
		expect(result.upstreamModel).toBeUndefined();
	});

	it("scales usage cost by serviceTierCost.priority on Fireworks Nexus priority turns", async () => {
		const priorityModel: Model<"openai-completions"> = buildModel({
			id: "kimi-k3.1-pro",
			requestModelId: "accounts/fireworks/models/kimi-k3p1-pro",
			name: "Kimi K3.1 Pro",
			api: "openai-completions",
			provider: "fireworks-nexus",
			baseUrl: "https://api.fireworks.ai/inference/v1",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 },
			serviceTiers: ["priority"],
			serviceTierCost: { priority: 1.5 },
			contextWindow: 1_048_576,
			maxTokens: 131_072,
		});
		const captured: CapturedRequest[] = [];
		const chunks = [
			JSON.stringify({
				id: "chatcmpl-1",
				object: "chat.completion.chunk",
				created: 0,
				model: "kimi-k3p1-pro",
				service_tier: "priority",
				choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
			}),
			JSON.stringify({
				id: "chatcmpl-1",
				object: "chat.completion.chunk",
				created: 0,
				model: "kimi-k3p1-pro",
				choices: [],
				usage: { prompt_tokens: 1_000_000, completion_tokens: 0, total_tokens: 1_000_000 },
			}),
		];
		const stream = streamOpenAICompletions(
			priorityModel,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ apiKey: "fw_test", serviceTier: "priority", fetch: captureSseFetch(captured, chunks) },
		);
		const result = await stream.result();
		expect(captured[0]?.body.service_tier).toBe("priority");
		expect(result.serviceTier).toBe("priority");
		expect(result.usage.cost.input).toBeCloseTo(3, 6);
		expect(result.usage.cost.total).toBeCloseTo(3, 6);
	});
});
