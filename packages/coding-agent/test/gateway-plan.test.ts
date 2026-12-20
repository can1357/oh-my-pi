import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { openaiModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { ModelRegistry, type ProviderDiscoveryState } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as slicedWork from "@oh-my-pi/pi-coding-agent/utils/sliced-work";
import { Snowflake } from "@oh-my-pi/pi-utils";

const GW = "https://gateway.example/v1";
const CATALOG = "https://catalog.stencil.so/models.json.zstd";
const KEY_FIELD = "api" + "Key";
const ENV = [
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"OPENAI_BASE_URL",
	"ANTHROPIC_BASE_URL",
	"FOUNDRY_BASE_URL",
	"CLAUDE_CODE_USE_FOUNDRY",
	"CLAUDE_CODE_CLIENT_CERT",
	"CLAUDE_CODE_CLIENT_KEY",
	"ANTHROPIC_FOUNDRY_API_KEY",
	"ANTHROPIC_OAUTH_TOKEN",
	"NODE_EXTRA_CA_CERTS",
];
const fixture = JSON.parse(
	fs.readFileSync(path.join(import.meta.dir, "fixtures/gateway-models/sample.json"), "utf8"),
) as { data: Array<Record<string, unknown>> };

// Literal expectations for the sample list, transcribed from each entry's `mode` and namespace:
// another namespace (`team-a/`, `preview-b/`, `probe/`), a missing or non-chat mode, an id the
// Responses rule excludes (`gpt-5-search-api`, `gpt-image-*`) and an entry of another provider
// are not offered. Every offered entry keeps the id the gateway listed, under the provider's own
// prefix (`openai/…`) as under `vertex_ai/`.
const SAMPLE_ROSTERS = {
	anthropic: ["anthropic/claude-haiku-4-5", "anthropic/claude-sonnet-4-6", "claude-opus-4-5"],
	google: [
		"gemini-4-carbon",
		"google/gemini-review-sample",
		"vertex_ai/gemini-4-argon",
		"vertex_ai/google/gemma-review-it",
	],
	openai: [
		"gpt-4.1",
		"openai/chat-latest",
		"openai/gpt-4o",
		"openai/gpt-5.3-codex",
		"openai/gpt-audio-mini",
		"openai/gpt-review-sample",
	],
} as const;

describe("gateway list opt-in", () => {
	let dir: string;
	let modelsPath: string;
	let auth: AuthStorage;
	let env: Array<[string, string | undefined]>;
	beforeEach(async () => {
		resetSettingsForTest();
		env = ENV.map(name => [name, Bun.env[name]]);
		for (const name of ENV) delete Bun.env[name];
		dir = path.join(os.tmpdir(), `gateway-plan-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		modelsPath = path.join(dir, "models.json");
		auth = await AuthStorage.create(path.join(dir, "agent.db"), { configValueResolver: resolveConfigValue });
	});
	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		for (const [name, value] of env) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
		auth.close();
	});
	const configure = (providers: Record<string, unknown>) =>
		fs.writeFileSync(modelsPath, JSON.stringify({ providers }));
	const listing = (data: Array<Record<string, unknown>>) => {
		const requests: Array<{ url: string; headers: Headers }> = [];
		const fetch: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url === CATALOG) return Response.json({});
			if (url.startsWith(GW) && new URL(url).pathname.endsWith("/models")) {
				requests.push({ url, headers: new Headers(init?.headers) });
				return Response.json({ object: "list", data });
			}
			return new Response("", { status: 404 });
		};
		return { fetch, requests };
	};
	const offered = (registry: ModelRegistry, provider: string) =>
		registry
			.getAvailableForProviders(new Set([provider]), "chat")
			.map(row => row.id)
			.sort();
	const registry = (fetch: FetchImpl) => new ModelRegistry(auth, modelsPath, { fetch });
	const config = (api?: string) => ({
		baseUrl: GW,
		[KEY_FIELD]: "fixture-file-key",
		gateway: "litellm",
		...(api ? { api } : {}),
	});

	for (const row of [
		{ provider: "anthropic", api: "anthropic-messages", id: "anthropic/claude-sonnet-4-6", window: 1_000_000 },
		{ provider: "openai", api: "openai-responses", id: "openai/gpt-5.3-codex", window: 272_000 },
		{ provider: "google", api: "openai-completions", id: "vertex_ai/gemini-4-argon", window: 1_048_576 },
	] as const) {
		test(`K2 sample list: ${row.provider} roster`, async () => {
			configure({ [row.provider]: config(row.api) });
			const net = listing(fixture.data);
			const models = registry(net.fetch);
			await models.refreshProvider(row.provider, "online");
			expect(offered(models, row.provider)).toEqual([...SAMPLE_ROSTERS[row.provider]].sort());
			// The row is named by the id the gateway listed and sends that id.
			const selected = models.find(row.provider, row.id);
			expect(selected?.api).toBe(row.api);
			expect(selected?.requestModelId ?? selected?.id).toBe(row.id);
			expect(selected?.contextWindow).toBe(row.window);
			expect(net.requests).toHaveLength(1);
		});
	}

	test("K1 and K2: protocol-specific gateway listings have literal rosters and wire ids", async () => {
		for (const row of [
			{
				provider: "anthropic",
				api: "anthropic-messages",
				listed: "anthropic/claude-sonnet-4-5",
				header: "x-api-key",
			},
			{
				provider: "openai",
				api: "openai-responses",
				listed: "openai/gpt-5.3-codex",
				header: "authorization",
			},
			{
				provider: "google",
				api: "openai-completions",
				listed: "vertex_ai/gemini-4-argon",
				header: "authorization",
			},
		] as const) {
			configure({ [row.provider]: config(row.api) });
			const net = listing([
				{
					id: row.listed,
					mode: row.provider === "openai" ? "responses" : "chat",
					max_input_tokens: 123_456,
					context_length: 234_567,
					max_output_tokens: 7_654,
				},
				{ id: "team-a/claude-opus-5-5", mode: "chat" },
			]);
			const models = registry(net.fetch);
			await models.refreshProvider(row.provider, "online");
			// Offered, found and sent under the id the gateway listed.
			expect(offered(models, row.provider)).toEqual([row.listed]);
			const model = models.find(row.provider, row.listed);
			expect(model?.api).toBe(row.api);
			expect(model?.requestModelId ?? model?.id).toBe(row.listed);
			expect(model?.contextWindow).toBe(123_456);
			expect(model?.maxTokens).toBe(7_654);
			expect(net.requests).toHaveLength(1);
			expect(net.requests[0].headers.get(row.header)).toBe(
				row.provider === "anthropic" ? "fixture-file-key" : "Bearer fixture-file-key",
			);
			if (row.provider === "anthropic") expect(net.requests[0].headers.has("anthropic-version")).toBe(false);
		}
	});

	test("K2: max_completion_tokens alone is not a gateway output limit", async () => {
		// The compatible reader takes max_completion_tokens as the output limit; the gateway reader does
		// not. The listed row is its own, so it does not take the catalog's cap for its local id either.
		const bundled = getBundledModel("openai", "gpt-5.3-codex");
		expect(bundled?.maxTokens).toBeGreaterThan(123);
		configure({ openai: config() });
		const net = listing([{ id: "openai/gpt-5.3-codex", mode: "responses", max_completion_tokens: 123 }]);
		const models = registry(net.fetch);
		await models.refreshProvider("openai", "online");
		expect(offered(models, "openai")).toContain("openai/gpt-5.3-codex");
		const row = models.find("openai", "openai/gpt-5.3-codex");
		expect(row?.requestModelId ?? row?.id).toBe("openai/gpt-5.3-codex");
		// With only max_completion_tokens stated, the output cap is unset: neither 123 nor the bundled cap.
		expect(row?.maxTokens ?? undefined).toBeUndefined();
	});

	test("R2 prime: a prefixed declaration keeps its spelling when only a bare id is listed", async () => {
		const id = "gpt-6.2-sol-daybreak";
		const data = [{ id, mode: "chat" }];
		expect(data.some(row => row.id === `openai/${id}`)).toBe(false);
		configure({ openai: { ...config(), models: [{ id: `openai/${id}`, api: "openai-responses" }] } });
		const net = listing(data);
		const models = registry(net.fetch);
		await models.refreshProvider("openai", "online");
		expect(offered(models, "openai")).toContain(`openai/${id}`);
		const declared = models.find("openai", `openai/${id}`);
		expect(declared?.requestModelId ?? declared?.id).toBe(`openai/${id}`);
	});

	test.each([false, true])("R3: Foundry and gateway cache isolation, models.dev success=%s", async catalogUp => {
		configure({ anthropic: config() });
		Bun.env.CLAUDE_CODE_USE_FOUNDRY = "1";
		Bun.env.FOUNDRY_BASE_URL = "https://foundry.example";
		const requests: Array<{ url: string; headers: Headers }> = [];
		const fetch: FetchImpl = async (input, init) => {
			const url = String(input);
			requests.push({ url, headers: new Headers(init?.headers) });
			if (url === CATALOG && catalogUp) {
				return Response.json({
					anthropic: {
						models: {
							"review-modelsdev-extra": {
								id: "review-modelsdev-extra",
								name: "Review models.dev extra",
								reasoning: false,
								tool_call: true,
								modalities: { input: ["text"], output: ["text"] },
								limit: { context: 90_000, output: 5_000 },
								cost: { input: 0, output: 0 },
							},
						},
					},
				});
			}
			// In Foundry mode the provider is not at the gateway: discovery reads its list at the configured
			// address with the versioned Anthropic request (`anthropic-version`), while its requests go to
			// FOUNDRY_BASE_URL. The gateway's own list request carries no `anthropic-version`.
			const base = url.startsWith(GW) && new Headers(init?.headers).has("anthropic-version");
			if (base && new URL(url).pathname.endsWith("/models")) {
				return Response.json({
					data: [
						{ type: "model", id: "review-foundry-only", display_name: "Foundry only" },
						{ type: "model", id: "claude-review-foundry-control", display_name: "Foundry control" },
					],
					has_more: false,
				});
			}
			return new Response("", { status: 503 });
		};
		const first = registry(fetch);
		await first.refreshProvider("anthropic", "online");
		const gatewayList = (from: number) =>
			requests.slice(from).some(request => request.url.startsWith(GW) && !request.headers.has("anthropic-version"));
		expect(requests.some(request => request.url.startsWith(GW) && request.headers.has("anthropic-version"))).toBe(
			true,
		);
		expect(gatewayList(0)).toBe(false);
		// Foundry's requests go to FOUNDRY_BASE_URL, not the listed address: the list adds the provider's own
		// models to the catalog, as at the vendor's own endpoint, and prunes nothing.
		expect(offered(first, "anthropic")).not.toContain("review-foundry-only");
		expect(offered(first, "anthropic")).toContain("claude-review-foundry-control");
		expect(offered(first, "anthropic")).toContain("claude-opus-4-5");
		const beforeGateway = requests.length;
		delete Bun.env.CLAUDE_CODE_USE_FOUNDRY;
		await first.refreshProvider("anthropic", "online", { refreshCommandCredentials: true });
		expect(offered(first, "anthropic")).not.toContain("review-foundry-only");
		expect(offered(first, "anthropic")).toContain("claude-opus-4-5");
		expect(gatewayList(beforeGateway)).toBe(true);
		const restarted = registry(fetch);
		await restarted.refreshProvider("anthropic", "online");
		expect(offered(restarted, "anthropic")).not.toContain("review-foundry-only");
		expect(offered(restarted, "anthropic")).toContain("claude-opus-4-5");
		if (catalogUp) {
			expect(offered(first, "anthropic")).toContain("review-modelsdev-extra");
			expect(offered(restarted, "anthropic")).toContain("review-modelsdev-extra");
		}
		Bun.env.CLAUDE_CODE_USE_FOUNDRY = "1";
		await restarted.refreshProvider("anthropic", "online", { refreshCommandCredentials: true });
		expect(offered(restarted, "anthropic")).toContain("claude-review-foundry-control");
		expect(offered(restarted, "anthropic")).toContain("claude-opus-4-5");
	});

	test("R3b: the gateway's list and the base list at the same address and key keep separate rows", async () => {
		const sentinel = "openai/gpt-review-gateway-only";
		configure({ openai: config() });
		const gateway = listing([{ id: sentinel, mode: "responses" }]);
		const atGateway = registry(gateway.fetch);
		await atGateway.refreshProvider("openai", "online");
		// The positive leg: the gateway's own row offers the sentinel under the id it listed, so the absence
		// below looks for the id that would leak.
		expect(offered(atGateway, "openai")).toContain(sentinel);
		const { gateway: _optIn, ...withoutKey } = config();
		configure({ openai: withoutKey });
		// Restarted without the opt-in while the address answers nothing: the base path has no row of its own yet,
		// so it offers the catalog, never the gateway's list.
		const restarted = registry(async input =>
			String(input) === CATALOG ? Response.json({}) : new Response("", { status: 503 }),
		);
		await restarted.refreshProvider("openai", "online");
		expect(offered(restarted, "openai")).not.toContain(sentinel);
		expect(offered(restarted, "openai")).not.toContain("gpt-review-gateway-only");
		expect(offered(restarted, "openai")).toContain("gpt-5");
	});

	test("R4: an unlisted declaration survives a cached gateway roster and restart", async () => {
		configure({ anthropic: config() });
		const net = listing([{ id: "anthropic/claude-sonnet-4-5", mode: "chat" }]);
		await registry(net.fetch).refreshProvider("anthropic", "online");
		configure({ anthropic: { ...config(), models: [{ id: "kimi-k3.1-pro", api: "anthropic-messages" }] } });
		const restarted = registry(async () => new Response("", { status: 503 }));
		await restarted.refreshProvider("anthropic", "online");
		expect(offered(restarted, "anthropic")).toEqual(["anthropic/claude-sonnet-4-5", "kimi-k3.1-pro"]);
	});

	test("R7: removing opt-in reads the pre-existing base roster, not the gateway roster", async () => {
		const base = { baseUrl: GW, [KEY_FIELD]: "fixture-file-key" };
		configure({ openai: base });
		const old = listing([{ id: "gpt-live-1.1", mode: "realtime" }]);
		await registry(old.fetch).refreshProvider("openai", "online");
		configure({ openai: config() });
		// openai/gpt-5.3-codex is offered on both paths, so a base that writes the gateway's answer into its
		// own row is caught by the restart below, not hidden behind this leg's chat-latest check.
		const gateway = listing([
			{ id: "openai/chat-latest", mode: "chat" },
			{ id: "openai/gpt-5.3-codex", mode: "responses" },
		]);
		const active = registry(gateway.fetch);
		await active.refreshProvider("openai", "online");
		const gatewayOffered = offered(active, "openai");
		expect(gatewayOffered).toContain("openai/gpt-5.3-codex");
		configure({ openai: base });
		const restarted = registry(async () => new Response("", { status: 503 }));
		await restarted.refreshProvider("openai", "online");
		expect(offered(restarted, "openai")).toEqual(["gpt-live-1.1"]);
		expect(gatewayOffered).toEqual(["openai/chat-latest", "openai/gpt-5.3-codex"]);
	});

	test("R7: Anthropic reuses its base row after removing opt-in or enabling same-address Foundry", async () => {
		const base = { baseUrl: GW, [KEY_FIELD]: "fixture-file-key" };
		let down = false;
		const requests: Headers[] = [];
		const fetch: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url === CATALOG) return new Response("", { status: 503 });
			if (!url.startsWith(GW) || !new URL(url).pathname.endsWith("/models"))
				return new Response("", { status: 404 });
			const headers = new Headers(init?.headers);
			requests.push(headers);
			if (down) return new Response("", { status: 503 });
			return headers.has("anthropic-version")
				? Response.json({
						data: [{ type: "model", id: "claude-review-base", display_name: "Base" }],
						has_more: false,
					})
				: Response.json({ data: [{ id: "anthropic/claude-review-gateway", mode: "chat" }] });
		};
		configure({ anthropic: base });
		await registry(fetch).refreshProvider("anthropic", "online");
		expect(requests.some(headers => headers.has("anthropic-version"))).toBe(true);
		configure({ anthropic: config() });
		const gateway = registry(fetch);
		await gateway.refreshProvider("anthropic", "online");
		expect(offered(gateway, "anthropic")).toEqual(["anthropic/claude-review-gateway"]);
		expect(requests.some(headers => !headers.has("anthropic-version"))).toBe(true);
		down = true;
		configure({ anthropic: base });
		const withoutKey = registry(fetch);
		await withoutKey.refreshProvider("anthropic", "online");
		expect(offered(withoutKey, "anthropic")).toEqual(["claude-review-base"]);
		configure({ anthropic: config() });
		Bun.env.CLAUDE_CODE_USE_FOUNDRY = "1";
		Bun.env.FOUNDRY_BASE_URL = GW;
		const withFoundry = registry(fetch);
		await withFoundry.refreshProvider("anthropic", "online");
		expect(offered(withFoundry, "anthropic")).toEqual(["claude-review-base"]);
	});

	test("K5: without opt-in a native Gemini relay still lists its native shape", async () => {
		configure({ google: { baseUrl: GW, [KEY_FIELD]: "fixture-file-key" } });
		const requests: string[] = [];
		const fetch: FetchImpl = async input => {
			const url = String(input);
			if (url === CATALOG) return Response.json({});
			if (url.startsWith(GW) && new URL(url).pathname.endsWith("/models")) {
				requests.push(url);
				return Response.json({
					models: [{ name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] }],
				});
			}
			return new Response("", { status: 404 });
		};
		const models = registry(fetch);
		await models.refreshProvider("google", "online");
		expect(requests).toHaveLength(1);
		expect(offered(models, "google")).toEqual(["gemini-2.5-pro"]);
	});

	test("the gateway list request goes through the provider's own proxy, as its model requests do", async () => {
		Bun.env.PI_PROXY_OPENAI = "http://proxy.example:3128";
		__resetProxyCache();
		try {
			configure({ openai: config() });
			const proxies: Array<string | undefined> = [];
			const fetch: FetchImpl = async (input, init) => {
				const url = String(input);
				if (url === CATALOG) return Response.json({});
				if (url.startsWith(GW)) {
					proxies.push((init as { proxy?: string } | undefined)?.proxy);
					return Response.json({ data: [{ id: "openai/gpt-5", mode: "responses" }] });
				}
				return new Response("", { status: 404 });
			};
			const models = registry(fetch);
			await models.refreshProvider("openai", "online");
			expect(proxies).toEqual(["http://proxy.example:3128"]);
			expect(offered(models, "openai")).toEqual(["openai/gpt-5"]);
		} finally {
			delete Bun.env.PI_PROXY_OPENAI;
			__resetProxyCache();
		}
	});

	test("K8: an incompatible provider API drops only the gateway option and reports the conflict", async () => {
		// The inert opt-in must offer what the same entry offers without the key.
		const entry = { baseUrl: GW, [KEY_FIELD]: "fixture-file-key", api: "openai-completions" };
		configure({ openai: entry });
		const without = registry(listing([{ id: "gpt-5", mode: "chat" }]).fetch);
		await without.refreshProvider("openai", "online");
		const expected = offered(without, "openai");
		expect(expected).toContain("gpt-5");
		configure({ openai: { ...entry, gateway: "litellm" } });
		const models = registry(listing([{ id: "gpt-5", mode: "chat" }]).fetch);
		await models.refreshProvider("openai", "online");
		expect(offered(models, "openai")).toEqual(expected);
		const error = models.getError();
		expect(error).toBeDefined();
		expect(String(error)).toContain("gateway");
		expect(String(error)).toContain("openai");
	});

	// Each entry is valid without the `gateway` key, so the base loads its declared control model:
	// a provider-level `discovery:` needs an `api` (models-config.ts `validateDiscoveryApi`), and
	// declared models without a key need `auth: "none"` (`validateDeclaredModelsRoute`).
	for (const conflict of [
		{ label: "provider", provider: "team-openai", extra: { api: "openai-responses" }, hasKey: true },
		{
			label: "discovery",
			provider: "openai",
			extra: { api: "openai-responses", discovery: { type: "openai-models-list" } },
			hasKey: true,
		},
		{ label: "transport", provider: "openai", extra: { transport: "pi-native" }, hasKey: true },
		{ label: "api", provider: "openai", extra: { api: "openai-completions" }, hasKey: true },
		{ label: "apiKey", provider: "openai", extra: { auth: "none" }, hasKey: false },
	] as const) {
		test(`K8 conflict: ${conflict.label} is reported while the provider survives`, async () => {
			const declared = {
				id: "gpt-review-declared",
				name: "Declared control",
				api: "openai-responses",
				input: ["text"],
				contextWindow: 100_000,
				maxTokens: 8_000,
			};
			const base = {
				baseUrl: GW,
				...conflict.extra,
				...(conflict.hasKey ? { [KEY_FIELD]: "fixture-file-key" } : {}),
				models: [declared],
			};
			configure({ [conflict.provider]: base });
			const original = registry(async () => new Response("", { status: 503 }));
			const expected = original.find(conflict.provider, declared.id);
			expect(expected).toBeDefined();
			configure({ [conflict.provider]: { ...base, gateway: "litellm" } });
			const conflicting = registry(async () => new Response("", { status: 503 }));
			const actual = conflicting.find(conflict.provider, declared.id);
			expect(actual?.name).toBe(expected?.name);
			expect(actual?.baseUrl).toBe(expected?.baseUrl);
			expect(actual?.api).toBe(expected?.api);
			const error = conflicting.getError();
			expect(error).toBeDefined();
			expect(String(error)).toContain("gateway");
			expect(String(error).toLowerCase()).toContain(conflict.label.toLowerCase());
		});
	}

	test("K8 valid control: gateway config is accepted without a conflict report", async () => {
		configure({ openai: config() });
		const models = registry(listing([{ id: "openai/chat-latest", mode: "chat" }]).fetch);
		await models.refreshProvider("openai", "online");
		expect(models.getError()).toBeUndefined();
		expect(offered(models, "openai")).toEqual(["openai/chat-latest"]);
	});

	test("K11: declared models compose with a listed chat spelling", async () => {
		const providers = [
			{
				provider: "anthropic",
				api: "anthropic-messages",
				declarations: [
					["claude-fable-5", "claude-fable-5"],
					["claude-fable-5-1", "claude-fable-5-1"],
					["claude-fable-5-2", "claude-fable-5-2"],
					["claude-opus-4-8", "anthropic/claude-opus-4-8"],
					["claude-opus-5", "anthropic/claude-opus-5"],
					["claude-opus-5-5", "claude-opus-5-5"],
					["team-a/claude-opus-5-5", "team-a/claude-opus-5-5"],
					["claude-sonnet-5", "anthropic/claude-sonnet-5"],
					["claude-sonnet-5-5", "anthropic/claude-sonnet-5-5"],
				],
			},
			{
				provider: "openai",
				api: "openai-responses",
				declarations: [
					["gpt-review-declared", "gpt-review-declared"],
					["gpt-6.3-astra", "openai/gpt-6.3-astra"],
					["gpt-6.2-sol", "gpt-6.2-sol"],
					["gpt-6.1-sol", "gpt-6.1-sol"],
				],
			},
			{
				provider: "google",
				api: "openai-completions",
				declarations: [
					["gemini-4-neon", "gemini-4-neon"],
					["gemini-4-argon", "gemini-4-argon"],
				],
			},
		] as const;
		for (const { provider, api, declarations } of providers) {
			configure({ [provider]: { ...config(api), models: declarations.map(([id]) => ({ id, api })) } });
			// The gateway lists each declaration under its own spelling, plus an embedding that no declaration
			// names and the provider does not offer as chat.
			const net = listing([
				...declarations.map(([, wire]) => ({ id: wire, mode: "chat" })),
				{ id: "gemini-embedding-2", mode: "embedding" },
			]);
			const models = registry(net.fetch);
			await models.refreshProvider(provider, "online");
			for (const [id, wire] of declarations) {
				// The gateway's spelling is its own row, named by the id it listed and sending that id.
				const listed = models.find(provider, wire);
				expect([wire, listed?.api, listed?.kind ?? "chat", listed?.requestModelId ?? listed?.id]).toEqual([
					wire,
					api,
					"chat",
					wire,
				]);
				expect(offered(models, provider)).toContain(wire);
				// The declaration stays offered under its own id and sends that id: no listing is folded onto it.
				const declared = models.find(provider, id);
				expect([id, declared?.api, declared?.requestModelId ?? declared?.id]).toEqual([id, api, id]);
				expect(offered(models, provider)).toContain(id);
			}
			expect(offered(models, provider)).not.toContain("gemini-embedding-2");
		}
	});

	test("K9a: a native Google list without opt-in keeps the scoped bundled native model", async () => {
		configure({ google: { baseUrl: GW, [KEY_FIELD]: "fixture-file-key", api: "openai-completions" } });
		const requests: string[] = [];
		const fetch: FetchImpl = async input => {
			const url = String(input);
			if (url === CATALOG) return Response.json({});
			if (url.startsWith(GW) && new URL(url).pathname.endsWith("/models")) {
				requests.push(url);
				return Response.json({
					models: [{ name: "models/gemini-4-argon", supportedGenerationMethods: ["generateContent"] }],
				});
			}
			return new Response("", { status: 404 });
		};
		const models = registry(fetch);
		await models.refreshProvider("google", "online");
		expect(requests).toHaveLength(1);
		expect(offered(models, "google")).toContain("gemini-3.1-pro-preview");
	});

	test("K9b: scoped Google excludes an unlisted native model after discovery and restart", async () => {
		configure({ google: config("openai-completions") });
		const net = listing([{ id: "vertex_ai/gemini-4-argon", mode: "chat" }]);
		const models = registry(net.fetch);
		await models.refreshProvider("google", "online");
		expect(offered(models, "google")).toEqual(["vertex_ai/gemini-4-argon"]);
		const restarted = registry(async () => new Response("", { status: 503 }));
		await restarted.refreshProvider("google", "online");
		expect(offered(restarted, "google")).toEqual(["vertex_ai/gemini-4-argon"]);
		expect(offered(restarted, "google")).not.toContain("gemini-3.1-pro-preview");
	});

	test("K10: a base cache does not suppress the first gateway list, but a warm gateway cache does", async () => {
		const base = { baseUrl: GW, [KEY_FIELD]: "fixture-file-key" };
		configure({ openai: base });
		const old = listing([{ id: "gpt-5", mode: "chat" }]);
		await registry(old.fetch).refreshProvider("openai", "online");
		expect(old.requests).toHaveLength(1);
		configure({ openai: config() });
		const current = listing([{ id: "openai/chat-latest", mode: "chat" }]);
		const first = registry(current.fetch);
		await first.refreshProvider("openai", "online-if-uncached");
		expect(current.requests).toHaveLength(1);
		expect(offered(first, "openai")).toEqual(["openai/chat-latest"]);
		const restarted = registry(current.fetch);
		await restarted.refreshProvider("openai", "online-if-uncached");
		expect(current.requests).toHaveLength(1);
		expect(offered(restarted, "openai")).toEqual(["openai/chat-latest"]);
	});

	test("R5: the redirected OpenAI adapter still excludes foreign ids, and `chat-latest` without opt-in", async () => {
		// `chat-latest` is admitted only by the gateway list (`gateway-chat-ids`); OpenAI's own id rule
		// leaves it out, as on upstream.
		const net = listing([{ id: "openai/gpt-6.1-sol" }, { id: "kimi-k3.1-pro" }, { id: "chat-latest" }]);
		const fileKey = "fixture-file-key";
		const options = openaiModelManagerOptions({ redirected: true, baseUrl: GW, apiKey: fileKey, fetch: net.fetch });
		const rows = await options.fetchDynamicModels?.();
		// The own-prefix listing is admitted on its local id and kept, and sent, under the id it was listed as.
		expect(rows?.map(row => [row.id, row.requestModelId ?? row.id])).toEqual([
			["openai/gpt-6.1-sol", "openai/gpt-6.1-sol"],
		]);
		expect(net.requests).toHaveLength(1);
	});

	test("R1: Google offers a listed chat model but not embedding, missing or unknown modes", async () => {
		configure({ google: config("openai-completions") });
		const net = listing([
			...fixture.data,
			{ id: "vertex_ai/review-no-mode" },
			{ id: "vertex_ai/review-rerank", mode: "rerank" },
		]);
		const models = registry(net.fetch);
		await models.refreshProvider("google", "online");
		const ids = offered(models, "google");
		expect(ids).toContain("vertex_ai/gemini-4-argon");
		expect(ids).not.toContain("vertex_ai/text-embedding-review");
		expect(ids).not.toContain("vertex_ai/review-no-mode");
		expect(ids).not.toContain("vertex_ai/review-rerank");
		expect(net.requests).toHaveLength(1);
		expect(net.requests[0].headers.get("authorization")).toBe("Bearer fixture-file-key");
	});

	test("R6 and K3: only the exact chat-latest exception is offered, not realtime or a prefix match", async () => {
		configure({ openai: config() });
		const net = listing([
			{ id: "openai/chat-latest", mode: "chat" },
			{ id: "openai/chat-latest-private-review", mode: "chat" },
			{ id: "openai/chat-latest2", mode: "chat" },
			{ id: "openai/chat-latest_proxy", mode: "chat" },
			{ id: "openai/gpt-live-1.1", mode: "realtime" },
		]);
		const models = registry(net.fetch);
		await models.refreshProvider("openai", "online");
		expect(offered(models, "openai")).toEqual(["openai/chat-latest"]);
		const row = models.find("openai", "openai/chat-latest");
		expect(row?.requestModelId ?? row?.id).toBe("openai/chat-latest");
	});

	test("B-gateway: own-prefix listings at a LiteLLM gateway are offered and sent under their listed ids", async () => {
		configure({ openai: config() });
		// Ownership is read on the listed namespace, `openai/`. The two `chat` entries are admitted on their
		// local ids, `chat-latest` by its exact gateway chat id and `gpt-4o-mini` by the catalog and the
		// Responses name rule; `opaque-responses` is a `responses` entry that no catalog row or rule names.
		const listed = ["openai/chat-latest", "openai/gpt-4o-mini", "openai/opaque-responses"];
		const net = listing([
			{ id: "openai/chat-latest", mode: "chat" },
			{ id: "openai/gpt-4o-mini", mode: "chat" },
			{ id: "openai/opaque-responses", mode: "responses" },
		]);
		const models = registry(net.fetch);
		await models.refreshProvider("openai", "online");
		expect(net.requests).toHaveLength(1);
		expect(offered(models, "openai")).toEqual(listed);
		const sent = listed.map(id => {
			const row = models.find("openai", id);
			return [id, row?.api, row?.requestModelId ?? row?.id];
		});
		expect(sent).toEqual(listed.map(id => [id, "openai-responses", id]));
	});

	test("a Google `vertex_ai/` entry without limits keeps its listed id and takes no limits from the catalog", async () => {
		configure({ google: config("openai-completions") });
		const net = listing([{ id: "vertex_ai/gemini-3.5-flash", mode: "chat" }]);
		const models = registry(net.fetch);
		await models.refreshProvider("google", "online");
		const bundled = getBundledModel("google", "gemini-3.5-flash");
		expect(bundled?.contextWindow).toBeGreaterThan(0);
		const row = models.find("google", "vertex_ai/gemini-3.5-flash");
		// The identity control: the listed id is offered and sent as listed.
		expect(offered(models, "google")).toEqual(["vertex_ai/gemini-3.5-flash"]);
		expect(row?.requestModelId ?? row?.id).toBe("vertex_ai/gemini-3.5-flash");
		// The catalog's row for the id without its namespace lends the listed row nothing it did not state.
		expect([row?.contextWindow, row?.maxTokens]).not.toEqual([bundled?.contextWindow, bundled?.maxTokens]);
	});

	test("K6: an unbundled responses alias with no limits remains a complete chat row", async () => {
		configure({ openai: config() });
		const net = listing([{ id: "openai/review-responses-alias", mode: "responses" }]);
		const models = registry(net.fetch);
		await models.refreshProvider("openai", "online");
		expect(offered(models, "openai")).toEqual(["openai/review-responses-alias"]);
		const row = models.find("openai", "openai/review-responses-alias");
		expect(row?.api).toBe("openai-responses");
		expect(row?.requestModelId ?? row?.id).toBe("openai/review-responses-alias");
		expect(row?.input).toEqual(["text"]);
		expect(row?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	});

	test("R8d: a held list under the old key cannot become the roster after a file reload", async () => {
		configure({ openai: config() });
		const sentinel = "openai/gpt-review-old-owner";
		const answer = () => Response.json({ data: [{ id: sentinel, mode: "responses" }] });
		// The positive leg, in a cache of its own: the same answer, with nothing superseding it, lands under the
		// id it listed, so the absence below looks for the id that would leak.
		const control = new ModelRegistry(auth, modelsPath, {
			fetch: async input => (String(input) === CATALOG ? Response.json({}) : answer()),
			cacheDbPath: path.join(dir, "control.db"),
		});
		await control.refreshProvider("openai", "online");
		expect(offered(control, "openai")).toContain(sentinel);
		expect(control.getProviderDiscoveryState("openai")?.models).toContain(sentinel);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const fetch: FetchImpl = async input => {
			const url = String(input);
			if (url === CATALOG) return Response.json({});
			if (url.startsWith(GW) && new URL(url).pathname.endsWith("/models")) {
				started.resolve();
				await release.promise;
				return answer();
			}
			return new Response("", { status: 503 });
		};
		const models = registry(fetch);
		const oldPass = models.refreshProvider("openai", "online");
		await started.promise;
		configure({ openai: { ...config(), [KEY_FIELD]: "fixture-rotated-key" } });
		const currentPass = models.refreshProvider("openai", "offline", { refreshCommandCredentials: true });
		release.resolve();
		await Promise.all([oldPass, currentPass]);
		for (const id of [sentinel, "gpt-review-old-owner"]) {
			expect(offered(models, "openai")).not.toContain(id);
			expect(models.getProviderDiscoveryState("openai")?.models ?? []).not.toContain(id);
		}
	});

	test("R8g: an old gateway result held in landing preparation does not publish after reload", async () => {
		configure({ openai: config() });
		const net = listing([{ id: "openai/gpt-review-landing", mode: "responses" }]);
		const models = registry(net.fetch);
		const preparing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { runSlicedWork } = slicedWork;
		vi.spyOn(slicedWork, "runSlicedWork").mockImplementation(work => {
			preparing.resolve();
			return release.promise.then(() => runSlicedWork(work));
		});
		const pass = models.refreshProvider("openai", "online");
		await preparing.promise;
		expect(net.requests).toHaveLength(1);
		expect(models.getProviderDiscoveryState("openai")?.models).toContain("openai/gpt-review-landing");
		configure({ openai: { ...config(), [KEY_FIELD]: "fixture-rotated-key" } });
		// A file reload with no openai pass of its own: a later openai landing cannot mask the old one.
		const current = models.refreshProvider("anthropic", "offline", { refreshCommandCredentials: true });
		release.resolve();
		await Promise.all([pass, current]);
		expect(offered(models, "openai")).not.toContain("openai/gpt-review-landing");
		expect(models.getProviderDiscoveryState("openai")?.models ?? []).not.toContain("openai/gpt-review-landing");
	});

	for (const gateway of [true, false]) {
		test(`R8h: pre-request owner transition with gateway=${gateway}`, async () => {
			configure({ openai: gateway ? config() : { baseUrl: GW, [KEY_FIELD]: "fixture-file-key" } });
			const requests: string[] = [];
			const fetch: FetchImpl = async input => {
				const url = String(input);
				if (url === CATALOG) return Response.json({});
				if (
					(url.startsWith(GW) || url.startsWith("https://other.example/v1")) &&
					new URL(url).pathname.endsWith("/models")
				) {
					requests.push(url);
					return Response.json({ data: [{ id: "openai/gpt-review-current", mode: "responses" }] });
				}
				return new Response("", { status: 404 });
			};
			const models = registry(fetch);
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const peek = auth.keys.peek.bind(auth.keys);
			let peeked = false;
			// Held as the discovery key resolves, before the pass builds its list request.
			vi.spyOn(auth.keys, "peek").mockImplementation(async (provider, options) => {
				const value = await peek(provider, options);
				if (provider === "openai" && !peeked) {
					peeked = true;
					reached.resolve();
					await release.promise;
				}
				return value;
			});
			const oldPass = models.refreshProvider("openai", "online");
			let currentState: ProviderDiscoveryState | undefined;
			try {
				await reached.promise;
				expect(peeked).toBe(true);
				expect(requests).toHaveLength(0);
				if (gateway) {
					configure({ openai: { ...config(), [KEY_FIELD]: "fixture-rotated-key" } });
					await models.refreshProvider("openai", "online", { refreshCommandCredentials: true });
					expect(requests).toHaveLength(1);
					expect(offered(models, "openai")).toEqual(["openai/gpt-review-current"]);
					currentState = models.getProviderDiscoveryState("openai");
					expect(currentState?.models).toEqual(["openai/gpt-review-current"]);
				} else {
					models.registerProvider("openai", { baseUrl: "https://other.example/v1" });
				}
			} finally {
				release.resolve();
				await oldPass;
			}
			// The superseded pass sends nothing, gateway or not: its list would be the old owner's, sent with the
			// old owner's key. With a gateway, the current pass made the one request; off it, no pass ran yet.
			expect(requests).toHaveLength(gateway ? 1 : 0);
			expect(requests.every(url => !url.startsWith("https://other.example/v1"))).toBe(true);
			if (gateway) {
				expect(offered(models, "openai")).toEqual(["openai/gpt-review-current"]);
				expect(models.getProviderDiscoveryState("openai")).toEqual(currentState);
			}
		});
	}

	test("K16a list half: runtime credentials do not replace the configured gateway list key", async () => {
		configure({ openai: config() });
		auth.keys.setRuntime("openai", "fixture-runtime-key");
		const requests: string[] = [];
		const fetch: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url === CATALOG) return Response.json({});
			if (url.startsWith(GW) && new URL(url).pathname.endsWith("/models")) {
				const key = new Headers(init?.headers).get("authorization") ?? "";
				requests.push(key);
				return Response.json({
					data: [
						{
							id: key === "Bearer fixture-file-key" ? "gpt-fixture-file" : "gpt-fixture-runtime",
							mode: "responses",
						},
					],
				});
			}
			return new Response("", { status: 404 });
		};
		const models = registry(fetch);
		await models.refreshProvider("openai", "online");
		expect(requests).toEqual(["Bearer fixture-file-key"]);
		expect(offered(models, "openai")).toEqual(["gpt-fixture-file"]);
	});

	test("K16c list half: an external config key does not replace the configured gateway list key", async () => {
		configure({ openai: config() });
		const requests: string[] = [];
		const fetch: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url === CATALOG) return Response.json({});
			if (url.startsWith(GW) && new URL(url).pathname.endsWith("/models")) {
				const key = new Headers(init?.headers).get("authorization") ?? "";
				requests.push(key);
				return Response.json({
					data: [
						{
							id: key === "Bearer fixture-file-key" ? "gpt-fixture-file" : "gpt-fixture-config",
							mode: "responses",
						},
					],
				});
			}
			return new Response("", { status: 404 });
		};
		const models = registry(fetch);
		auth.keys.setConfig("openai", "fixture-config-key");
		await models.refreshProvider("openai", "online");
		expect(requests).toEqual(["Bearer fixture-file-key"]);
		expect(offered(models, "openai")).toEqual(["gpt-fixture-file"]);
	});

	test("K16e control: without opt-in runtime credentials reach the redirected list", async () => {
		configure({ openai: { baseUrl: GW, [KEY_FIELD]: "fixture-file-key" } });
		auth.keys.setRuntime("openai", "fixture-runtime-key");
		const net = listing([{ id: "gpt-fixture-runtime", mode: "chat" }]);
		const models = registry(net.fetch);
		await models.refreshProvider("openai", "online");
		expect(net.requests).toHaveLength(1);
		expect(net.requests[0].headers.get("authorization")).toBe("Bearer fixture-runtime-key");
		// A runtime key's list filters nothing: its entry is offered beside the bundled peers it does not name.
		// Red before the runtime-key fix: that list lands as the roster and leaves only `gpt-fixture-runtime`.
		expect(offered(models, "openai")).toEqual(expect.arrayContaining(["gpt-fixture-runtime", "gpt-4o", "gpt-4.1"]));
	});

	test("K4: cold session resume discovers the saved unbundled model once", async () => {
		configure({ openai: config() });
		const net = listing([{ id: "openai/gpt-review-cold-only", mode: "responses" }]);
		const models = registry(net.fetch);
		// The saved selector names the listed row: provider `openai`, id `openai/gpt-review-cold-only`.
		expect(models.find("openai", "openai/gpt-review-cold-only")).toBeUndefined();
		const sessionFile = path.join(dir, "resume.jsonl");
		const timestamp = new Date().toISOString();
		fs.writeFileSync(
			sessionFile,
			`${[
				{ type: "session", version: 3, id: "resume-at-gateway", timestamp, cwd: dir },
				{
					type: "model_change",
					id: "saved",
					parentId: null,
					timestamp,
					model: "openai/openai/gpt-review-cold-only",
					role: "default",
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n")}\n`,
		);
		const sessionManager = await SessionManager.open(sessionFile, path.join(dir, "sessions"));
		try {
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				authStorage: auth,
				modelRegistry: models,
				sessionManager,
				settings: Settings.isolated(),
				hasUI: true,
				allowSessionModelFallback: false,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
			});
			try {
				expect(session.model?.id).toBe("openai/gpt-review-cold-only");
				expect(net.requests).toHaveLength(1);
			} finally {
				await session.dispose();
			}
		} catch (error) {
			await sessionManager.close();
			throw error;
		}
	});
	test("K4 control: a cold saved selector absent from a successful gateway list still fails", async () => {
		configure({ openai: config() });
		const net = listing([{ id: "openai/gpt-review-cold-only", mode: "responses" }]);
		const models = registry(net.fetch);
		const sessionFile = path.join(dir, "resume-missing.jsonl");
		const timestamp = new Date().toISOString();
		fs.writeFileSync(
			sessionFile,
			`${[
				{ type: "session", version: 3, id: "resume-missing", timestamp, cwd: dir },
				{
					type: "model_change",
					id: "saved",
					parentId: null,
					timestamp,
					model: "openai/gpt-review-unlisted",
					role: "default",
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n")}\n`,
		);
		const sessionManager = await SessionManager.open(sessionFile, path.join(dir, "sessions"));
		let name: string | undefined;
		try {
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				authStorage: auth,
				modelRegistry: models,
				sessionManager,
				settings: Settings.isolated(),
				hasUI: true,
				allowSessionModelFallback: false,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
			});
			await session.dispose();
		} catch (error) {
			name = error instanceof Error ? error.name : String(error);
			await sessionManager.close();
		}
		expect(net.requests).toHaveLength(1);
		expect(name).toBe("SessionModelRestoreError");
	});
});
