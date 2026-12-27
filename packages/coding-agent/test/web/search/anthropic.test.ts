import { afterEach, describe, expect, it, vi } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { buildDiscoveredModel, buildModel } from "@oh-my-pi/pi-catalog/build";
import { COPILOT_API_HEADERS } from "@oh-my-pi/pi-catalog/wire/github-copilot";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { webSearchCustomTool } from "@oh-my-pi/pi-coding-agent/web/search";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { searchAnthropic } from "@oh-my-pi/pi-coding-agent/web/search/providers/anthropic";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { rejectionOf } from "../../helpers/rejection";

const SELECTED_BASE_URL = "https://anthropic-grounding.example.test/v1";
const OFFICIAL_BASE_URL = "https://api.anthropic.com";
const ANTHROPIC_KEY = "selected-anthropic-key";
const CONSOLE_KEY = "sk-ant-api03-console-key";
/** The key a Copilot OAuth login resolves to: a JSON envelope, not a bare token. */
const COPILOT_OAUTH_TOKEN = "tid=copilot-oauth-token";
const COPILOT_OAUTH_KEY = JSON.stringify({
	token: COPILOT_OAUTH_TOKEN,
	enterpriseUrl: "ghe.example.test",
	apiEndpoint: "https://copilot-api.ghe.example.test",
});

const storages: Array<{ close(): void }> = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const storage of storages.splice(0)) storage.close();
});

interface FixtureOptions {
	id?: string;
	provider?: string;
	key?: string;
	baseUrl?: string;
	headers?: Record<string, string>;
	isOAuth?: boolean;
	/** Declared backend of a discovered (custom) provider. */
	backend?: string;
}

/** An `anthropic-messages` model with its credential stored under its provider. */
function fixture({
	id = "claude-haiku-4-5",
	provider = "anthropic",
	key = ANTHROPIC_KEY,
	baseUrl = SELECTED_BASE_URL,
	headers,
	isOAuth,
	backend,
}: FixtureOptions = {}) {
	const authStorage = createInMemoryAuthStorage();
	storages.push(authStorage);
	authStorage.keys.setRuntime(provider, key);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	const spec = {
		id,
		name: `Selected ${id}`,
		api: "anthropic-messages" as const,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 16_384,
		headers,
		isOAuth,
	};
	const model = backend ? buildDiscoveredModel(spec, backend) : buildModel(spec);
	return { authStorage, modelRegistry, model };
}

const copilot = (headers?: Record<string, string>, key = COPILOT_OAUTH_KEY) =>
	fixture({
		id: "claude-sonnet-4.5",
		provider: "github-copilot",
		key,
		baseUrl: "https://api.individual.githubcopilot.com",
		headers,
	});

/** A custom `anthropic-messages` provider, which defaults to Claude Code (OAuth) shaping for any key. */
const customProvider = (headers?: Record<string, string>) =>
	fixture({ provider: "custom-claude", key: CONSOLE_KEY, baseUrl: OFFICIAL_BASE_URL, headers, isOAuth: true });

/** Search through `fx`, answering `response`; returns what the request carried. */
async function request(
	fx: Pick<SearchParams, "authStorage" | "modelRegistry" | "model">,
	extra: Partial<SearchParams> = {},
) {
	const seen: { url?: string; headers?: Headers; body?: Record<string, unknown> } = {};
	const fetch: FetchImpl = async (input, init) => {
		seen.url = String(input);
		seen.headers = new Headers(init?.headers);
		const raw = init?.body;
		seen.body = JSON.parse(raw instanceof Uint8Array ? new TextDecoder().decode(raw) : String(raw));
		return Response.json({
			id: "msg_test",
			model: "claude-haiku-4-5",
			content: [],
			usage: { input_tokens: 1, output_tokens: 2 },
		});
	};
	await searchAnthropic({ query: "q", systemPrompt: "Use web search.", ...fx, fetch, ...extra });
	return seen;
}

/** Run a search whose Messages response is `body` (over a minimal id/usage envelope). */
function respond(body: Record<string, unknown>, id = "claude-haiku-4-5") {
	return searchAnthropic({
		query: "q",
		systemPrompt: "Use web search.",
		...fixture({ id }),
		fetch: async () => Response.json({ id: "msg_test", usage: { input_tokens: 1, output_tokens: 2 }, ...body }),
	});
}

describe("Anthropic search session headers", () => {
	it("keeps the OAuth fingerprint without cache markers when caching is disabled", async () => {
		const fx = fixture({ key: "sk-ant-oat-fake-oauth-token" });
		const { body } = await request(fx, { cacheRetention: "none" });
		expect(JSON.stringify(body?.system)).toContain("x-anthropic-billing-header:");
		expect(JSON.stringify(body)).not.toContain('"cache_control":');
	});

	it("forwards session settings from webSearchCustomTool.execute so providers.cacheRetention=none drops cache_control", async () => {
		await Settings.init({ inMemory: true });
		const fx = fixture({ key: "sk-ant-oat-fake-oauth-token", baseUrl: OFFICIAL_BASE_URL });
		const captured: Array<{ retention: string; body: Record<string, unknown> }> = [];
		let activeRetention = "short";
		const prevEnv = process.env.PI_CACHE_RETENTION;
		process.env.PI_CACHE_RETENTION = "short";
		const origFetch = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.includes("/messages")) {
				const raw = init?.body;
				const body = JSON.parse(
					raw instanceof Uint8Array ? new TextDecoder().decode(raw) : String(raw ?? "{}"),
				) as Record<string, unknown>;
				captured.push({
					retention: activeRetention,
					body,
				});
			}
			return Response.json({
				id: "msg_tool_test",
				model: "claude-haiku-4-5",
				content: [
					{
						type: "web_search_tool_result",
						tool_use_id: "srvtoolu_1",
						content: [{ type: "web_search_result", title: "Cache", url: "https://example.com", page_age: null }],
					},
					{ type: "text", text: "ok" },
				],
				usage: { input_tokens: 1, output_tokens: 2 },
			});
		}) as typeof globalThis.fetch;
		const results: Array<{ retention: string; text: string }> = [];
		const runWith = async (retention: "short" | "none") => {
			activeRetention = retention;
			const settings = Settings.isolated({
				"providers.cacheRetention": retention,
				"modelRoles.web": `${fx.model.provider}/${fx.model.id}`,
			});
			const ctx = {
				model: fx.model,
				modelRegistry: fx.modelRegistry,
				settings,
				sessionManager: { getSessionId: () => "sdk-session-test" },
			} as unknown as CustomToolContext;
			const res = await webSearchCustomTool.execute("tc-1", { query: "cache test" }, undefined, ctx);
			const text = res.content.map(c => (c.type === "text" ? c.text : "")).join("");
			results.push({ retention, text });
		};
		try {
			await runWith("short");
			await runWith("none");
		} finally {
			globalThis.fetch = origFetch;
			if (prevEnv === undefined) delete process.env.PI_CACHE_RETENTION;
			else process.env.PI_CACHE_RETENTION = prevEnv;
		}
		for (const r of results) {
			expect(r.text).not.toStartWith("Error:");
		}
		const shortReq = captured.find(c => c.retention === "short")?.body;
		const noneReq = captured.find(c => c.retention === "none")?.body;
		expect(shortReq).toBeDefined();
		expect(noneReq).toBeDefined();
		expect(JSON.stringify(shortReq?.system)).toContain("x-anthropic-billing-header:");
		expect(JSON.stringify(shortReq)).toContain('"cache_control":');
		expect(JSON.stringify(noneReq?.system)).toContain("x-anthropic-billing-header:");
		expect(JSON.stringify(noneReq)).not.toContain('"cache_control":');
	});
	// Copilot's `/v1/messages` proxy answers with a `msg_blocked` placeholder
	// unless the Copilot CLI's session header is present (#20678).
	it("reaches GitHub Copilot-hosted Claude like streaming Messages does", async () => {
		const { url, headers } = await request(copilot(), { sessionId: "session-20678" });
		expect(url).toBe("https://copilot-api.ghe.example.test/v1/messages");
		expect(headers?.get("authorization")).toBe(`Bearer ${COPILOT_OAUTH_TOKEN}`);
		expect(headers?.get("x-client-session-id")).toBe("session-20678");
		expect(headers?.get("x-initiator")).toBe("agent");
		expect(headers?.get("copilot-integration-id")).toBe("copilot-developer-cli");
		// Copilot's proxy takes no Anthropic betas or Claude Code app headers.
		expect(headers?.get("anthropic-beta")).toBeNull();
		expect(headers?.get("x-app")).toBeNull();
	});

	it("keeps the resolved Copilot integration id over the catalog's", async () => {
		// Bundled Copilot models carry `copilot-developer-cli`; chat resolves `copilot-chat` for a
		// personal login, and search must send the same.
		const fx = copilot({ ...COPILOT_API_HEADERS }, JSON.stringify({ token: COPILOT_OAUTH_TOKEN }));
		expect((await request(fx)).headers?.get("copilot-integration-id")).toBe("copilot-chat");
	});

	it("keeps a configured X-Client-Session-Id over the session id", async () => {
		const fx = copilot({ "x-client-session-id": "configured-session" });
		expect((await request(fx, { sessionId: "session-20678" })).headers?.get("x-client-session-id")).toBe(
			"configured-session",
		);
	});

	it("sends Copilot's session header for a custom provider declaring the github-copilot backend", async () => {
		// The provider id is not `github-copilot`, so search takes the generic endpoint branch;
		// the declared backend still decides the host's session header.
		const fx = fixture({
			id: "claude-sonnet-4.5",
			provider: "copilot-gateway",
			key: "gateway-token",
			baseUrl: "https://copilot-gateway.example.test",
			backend: "github-copilot",
		});
		expect((await request(fx, { sessionId: "session-20678" })).headers?.get("x-client-session-id")).toBe(
			"session-20678",
		);
	});
});

describe("Anthropic search request body", () => {
	it("uses the selected model transport, custom-endpoint bearer credentials, and attribution", async () => {
		const { url, headers, body } = await request(fixture({ id: "claude-selected-grounding" }), {
			sessionId: "session-2295",
		});
		expect(url).toBe(`${SELECTED_BASE_URL}/messages?beta=true`);
		expect(headers?.get("authorization")).toBe(`Bearer ${ANTHROPIC_KEY}`);
		expect(body?.model).toBe("claude-selected-grounding");
		expect(body?.metadata).toEqual({ user_id: "session-2295" });
	});

	it("builds a Claude-Code-shaped metadata.user_id for OAuth auth", async () => {
		const accountUuid = "abcd1234-abcd-1234-abcd-1234abcd1234";
		const fx = fixture({ key: "sk-ant-oat-fake-oauth-token" });
		vi.spyOn(fx.authStorage.oauth, "identity").mockReturnValue({ accountId: accountUuid });
		const { body } = await request(fx, { sessionId: "session-2295" });
		const userId = JSON.parse((body!.metadata as { user_id: string }).user_id);
		expect(userId).toMatchObject({ session_id: "session-2295", account_uuid: accountUuid });
		expect(userId.device_id).toMatch(/^[0-9a-f]{64}$/);
	});

	it.each([
		{
			query: 'site:github.com/asmvik/yabai/blob/master/src/window.c "window_create"',
			set: "allowed_domains",
			unset: "blocked_domains",
			domains: ["github.com"],
		},
		{
			query: "rust async runtime -site:reddit.com",
			set: "blocked_domains",
			unset: "allowed_domains",
			domains: ["reddit.com"],
		},
	])("maps site directives to $set and keeps the query text intact", async ({ query, set, unset, domains }) => {
		const { body } = await request(fixture(), { query });
		const tool = (body!.tools as Record<string, unknown>[])[0];
		expect(tool?.[set]).toEqual(domains);
		expect(tool).not.toHaveProperty(unset);
		expect((body!.messages as { content: string }[])[0]?.content).toBe(query);
	});

	it.each([
		{ id: "claude-opus-5", temperature: 0.1, sent: undefined },
		{ id: "claude-haiku-5-5", temperature: 0, sent: undefined },
		{ id: "claude-haiku-4-5", temperature: 0.1, sent: 0.1 },
	])("sends temperature $sent for $id only when the model supports sampling", async ({ id, temperature, sent }) => {
		const { body } = await request(fixture({ id }), { temperature });
		expect(body?.model).toBe(id);
		expect(body?.temperature).toBe(sent);
	});

	it("sends API version 2026-10-21 without temperature when opted in on the official API", async () => {
		const previous = Bun.env.PI_ANTHROPIC_API_VERSION;
		Bun.env.PI_ANTHROPIC_API_VERSION = "2026-10-21";
		try {
			const { headers, body } = await request(fixture({ baseUrl: OFFICIAL_BASE_URL }), { temperature: 0.1 });
			expect(headers?.get("anthropic-version")).toBe("2026-10-21");
			expect(body).not.toHaveProperty("temperature");
		} finally {
			if (previous === undefined) delete Bun.env.PI_ANTHROPIC_API_VERSION;
			else Bun.env.PI_ANTHROPIC_API_VERSION = previous;
		}
	});

	it("shapes a custom provider's API key as Claude Code when the model is marked OAuth", async () => {
		const { headers, body } = await request(customProvider(), { sessionId: "session-custom" });
		expect(headers?.get("authorization")).toBe(`Bearer ${CONSOLE_KEY}`);
		expect(headers?.get("x-api-key")).toBeNull();
		expect(headers?.get("user-agent")).toStartWith("claude-cli/");
		expect(JSON.parse((body!.metadata as { user_id: string }).user_id).session_id).toBe("session-custom");
	});

	it("merges configured headers case-insensitively under the enforced credential", async () => {
		const { headers } = await request(customProvider({ authorization: "Bearer configured", "X-Tenant": "tenant-a" }));
		expect(headers?.get("authorization")).toBe(`Bearer ${CONSOLE_KEY}`);
		expect(headers?.get("x-tenant")).toBe("tenant-a");
	});

	it.each([
		{ id: "claude-opus-5-5", baseUrl: OFFICIAL_BASE_URL, expected: true },
		{ id: "claude-haiku-5-5", baseUrl: OFFICIAL_BASE_URL, expected: false },
		{ id: "claude-opus-5-5", baseUrl: SELECTED_BASE_URL, expected: false },
	])("asks for server-side refusal fallback for $id at $baseUrl: $expected", async ({ id, baseUrl, expected }) => {
		const { headers, body } = await request(fixture({ id, baseUrl }));
		expect(body?.fallbacks).toBe(expected ? "default" : undefined);
		expect(headers?.get("anthropic-beta")?.includes("server-side-fallback-2026-07-01") ?? false).toBe(expected);
	});
});

describe("Anthropic search answer", () => {
	const searchCall = { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "q" } };

	it("keeps cited fragments in one paragraph and breaks only where text resumes after a search", async () => {
		const citation = { type: "web_search_result_location", url: "https://pi.dev", title: "Pi", cited_text: "MCP" };
		const response = await respond({
			model: "claude-haiku-4-5",
			content: [
				{ type: "text", text: "Let me look that up." },
				searchCall,
				{ type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] },
				{ type: "text", text: "" },
				{ type: "text", text: "His objection was that " },
				{ type: "text", text: "MCP floods the context window", citations: [citation] },
				{ type: "text", text: ". There is also a " },
				{ type: "text", text: "model router", citations: [citation] },
				{ type: "text", text: "." },
			],
		});
		expect(response.answer).toBe(
			"Let me look that up.\n\nHis objection was that MCP floods the context window. There is also a model router.",
		);
	});

	it("reports a classifier refusal instead of an empty answer", async () => {
		const error = await rejectionOf(
			respond(
				{
					model: "claude-opus-5-5",
					content: [],
					stop_reason: "refusal",
					stop_details: { type: "refusal", category: "cyber", explanation: "Blocked under the Usage Policy." },
				},
				"claude-opus-5-5",
			),
		);
		expect(error).toHaveProperty(
			"message",
			"claude-opus-5-5 declined the query (cyber safety classifier): Blocked under the Usage Policy.",
		);
	});

	it("keeps searched results but replaces the partial answer of a mid-output refusal with the refusal", async () => {
		const citation = { type: "web_search_result_location", url: "https://example.com", title: "T", cited_text: "x" };
		const response = await respond(
			{
				model: "claude-opus-4-8",
				content: [
					searchCall,
					{
						type: "web_search_tool_result",
						tool_use_id: "srvtoolu_1",
						content: [{ type: "web_search_result", title: "T", url: "https://example.com", page_age: null }],
					},
					{ type: "text", text: "Partial cited answer", citations: [citation] },
				],
				stop_reason: "refusal",
				stop_details: { type: "refusal", category: "cyber", explanation: "Blocked." },
				// Top-level counts cover the serving attempt only; the declined one is in `iterations`.
				usage: {
					input_tokens: 634,
					output_tokens: 2395,
					iterations: [
						{ type: "message", model: "claude-opus-5-5", input_tokens: 634, output_tokens: 0 },
						{ type: "message", model: null, input_tokens: 632, output_tokens: 166 },
						{ type: "fallback_message", model: "claude-opus-4-8", input_tokens: 2, output_tokens: 2229 },
					],
				},
			},
			"claude-opus-5-5",
		);
		expect(response.answer).toStartWith("claude-opus-4-8 declined the query (cyber safety classifier): Blocked.");
		expect(response.answer).not.toContain("Partial cited answer");
		expect(response.citations).toBeUndefined();
		expect(response.sources.map(source => source.url)).toEqual(["https://example.com"]);
		expect(response.usage).toMatchObject({ inputTokens: 1268, outputTokens: 2395 });
	});

	it("reports search tool error codes instead of failing to iterate them", async () => {
		const error = await rejectionOf(
			respond({
				model: "claude-haiku-4-5",
				content: [
					searchCall,
					{
						type: "web_search_tool_result",
						tool_use_id: "srvtoolu_1",
						content: { type: "web_search_tool_result_error", error_code: "too_many_requests" },
					},
					{ type: "text", text: "The search failed." },
				],
				stop_reason: "end_turn",
			}),
		);
		expect(error).toHaveProperty("message", "Anthropic web search failed: too_many_requests.");
	});
});
