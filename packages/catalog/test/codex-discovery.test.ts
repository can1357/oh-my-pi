import { Database } from "bun:sqlite";
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { shouldSendServiceTier } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { fetchCodexModels } from "@oh-my-pi/pi-catalog/discovery/codex";
import { Effort, type StandardEffort } from "@oh-my-pi/pi-catalog/effort";
import { readModelCache, writeModelCache, writeModelCacheAsync } from "@oh-my-pi/pi-catalog/model-cache";
import { createModelManager, resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getSupportedEfforts, getSupportedStandardEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type OpenAICodexAccount, openaiCodexModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/special";
import { type Model, modelKind, type ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { getCodexClientVersion } from "@oh-my-pi/pi-catalog/wire/codex-version";
import { resolveProviderModelReference } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { card, modelSpec, withTempDir } from "./helpers/tcatalog2";

type CodexSpec = ModelSpec<"openai-codex-responses">;
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const TIMEOUT_MESSAGE = "model discovery timed out after 15000ms";

function stubFetch(
	handler: (input: string | URL | Request, init?: RequestInit) => Response | Promise<Response>,
): typeof fetch {
	return Object.assign(async (input: string | URL | Request, init?: RequestInit) => handler(input, init), {
		preconnect() {},
	});
}

/** Answers each request by the `chatgpt-account-id` header the discovery flow sends per account. */
const perAccount = (respond: (accountId: string | null) => Response) =>
	stubFetch((_input, init) => respond(new Headers(init?.headers).get("chatgpt-account-id")));

const requestUrl = (input: string | URL | Request) =>
	typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

const codexSpec = (id: string, overrides: Partial<CodexSpec> = {}) =>
	modelSpec(id, "openai-codex-responses", "openai-codex", {
		baseUrl: "https://chatgpt.com/backend-api",
		contextWindow: 272_000,
		maxTokens: 128_000,
		...overrides,
	});

/** Fetches `/models` once with the given rows and indexes the discovered specs by id. */
async function discover(models: object[]): Promise<Map<string, CodexSpec>> {
	const result = await fetchCodexModels({
		accessToken: "test-token",
		fetchFn: stubFetch(() => Response.json({ models })),
	});
	return new Map((result?.models ?? []).map(model => [model.id, model]));
}

/** Runs online Codex discovery through the model manager against a throwaway cache. */
function resolveCodex(
	fetchFn: typeof fetch,
	{
		accounts = [{ accessToken: "test-token" }],
		staticModels,
	}: { accounts?: OpenAICodexAccount[]; staticModels?: CodexSpec[] } = {},
) {
	return withTempDir(dir =>
		resolveProviderModels(
			{
				...openaiCodexModelManagerOptions({ resolveAccounts: async () => accounts, fetch: fetchFn }),
				...(staticModels ? { staticModels } : {}),
				cacheDbPath: path.join(dir, "models.db"),
			},
			"online",
		),
	);
}

const twoAccounts = (a: string, b: string): OpenAICodexAccount[] => [
	{ accessToken: `token-${a}`, accountId: a },
	{ accessToken: `token-${b}`, accountId: b },
];

describe("Codex model discovery", () => {
	it("normalizes optional maximum context windows separately from the default window", async () => {
		const byId = await discover([
			{ slug: "gpt-6-astra", context_window: 272_000, max_context_window: 872_000 },
			{ slug: "gpt-5.5", context_window: 272_000 },
			{ slug: "invalid-maximum", context_window: 64_000, max_context_window: -1 },
		]);
		expect(byId.get("gpt-6-astra")).toMatchObject({ contextWindow: 272_000, maxContextWindow: 872_000 });
		expect(byId.get("gpt-5.5")).not.toHaveProperty("maxContextWindow");
		expect(byId.get("invalid-maximum")).not.toHaveProperty("maxContextWindow");
	});

	it("sends the client version, returns the etag, and marks models for provider-native V2 compaction", async () => {
		let capturedHeaders: Headers | undefined;
		const result = await fetchCodexModels({
			accessToken: "test-token",
			baseUrl: "https://codex.example/backend-api",
			clientVersion: "0.99.0",
			fetchFn: stubFetch((_input, init) => {
				capturedHeaders = new Headers(init?.headers);
				return Response.json(
					{ models: [{ slug: "gpt-5.5", supported_in_api: true }] },
					{ headers: { etag: "models-v1" } },
				);
			}),
		});
		expect(capturedHeaders?.get("version")).toBe("0.99.0");
		expect(result?.etag).toBe("models-v1");
		expect(result?.models).toHaveLength(1);
		expect(result?.models[0]).toMatchObject({
			id: "gpt-5.5",
			provider: "openai-codex",
			api: "openai-codex-responses",
			remoteCompaction: { enabled: true, api: "openai-codex-responses", v2StreamingEnabled: true },
		});
	});

	it("carries use_responses_lite and prefer_websockets onto the model spec", async () => {
		const byId = await discover([
			{ slug: "gpt-5.6-terra", prefer_websockets: true, use_responses_lite: true },
			{ slug: "gpt-5.5" },
		]);
		expect(byId.get("gpt-5.6-terra")).toMatchObject({ preferWebsockets: true, useResponsesLite: true });
		expect(byId.get("gpt-5.5")?.useResponsesLite).toBeUndefined();
	});

	it("does not advertise video from input_modalities, since the Codex transport cannot send it", async () => {
		const byId = await discover([{ slug: "gpt-5.5", input_modalities: ["text", "image", "audio", "video"] }]);
		expect(byId.get("gpt-5.5")?.input).toEqual(["text", "image", "audio"]);
	});

	it("gates Ultrafast on the discovered service_tiers list", async () => {
		const tier = (id: string) => ({ id, name: id, description: "" });
		const byId = await discover([
			{ slug: "gpt-6.1-sol", service_tiers: [tier("priority"), tier("ultrafast")] },
			{ slug: "gpt-6-sol", service_tiers: [tier("priority")] },
			{ slug: "gpt-5.5" },
		]);
		const ultrafast = Object.fromEntries(
			[...byId.values()].map(spec => [spec.id, shouldSendServiceTier("ultrafast", buildModel(spec))]),
		);
		expect(ultrafast).toEqual({ "gpt-6.1-sol": true, "gpt-6-sol": false, "gpt-5.5": false });
	});

	it("floors GPT-5.6 luna/sol/terra at the 1M window when omitted or stale (#5705) and honors larger reports", async () => {
		const byId = await discover([
			{ slug: "gpt-5.6-sol" },
			{ slug: "gpt-5.6-luna", context_window: 272_000 },
			{ slug: "gpt-5.6-terra", context_window: 1_050_000 },
			{ slug: "gpt-5.5", context_window: 272_000 },
		]);
		const windows = Object.fromEntries([...byId.values()].map(spec => [spec.id, spec.contextWindow]));
		expect(windows).toEqual({
			"gpt-5.6-sol": 1_000_000,
			"gpt-5.6-luna": 1_000_000,
			"gpt-5.6-terra": 1_050_000,
			"gpt-5.5": 272_000,
		});
	});

	it("keeps persistent separate from automatic depths on Codex Astra and its worker route", async () => {
		const id = "gpt-6.3-astra";
		const depths: StandardEffort[] = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
		const bundled = getBundledModel("openai-codex", id);
		const worker = `${id}-wm`;
		const rows = await discover([{ slug: worker }]);
		for (const model of [bundled, buildModel(rows.get(worker)!), buildModel(rows.get(id)!)]) {
			expect(getSupportedEfforts(model)).toEqual([...depths, Effort.Persistent]);
			expect(getSupportedStandardEfforts(model)).toEqual(depths);
			expect(model.thinking?.effortMap?.persistent).toBe("disabled");
		}
	});

	it("respects live persistent availability without replacing the ordinary Codex ladder", async () => {
		const { models } = await resolveCodex(
			stubFetch(() =>
				Response.json({
					models: [
						{ slug: "gpt-6.3-astra", default_reasoning_level: "high", supported_reasoning_levels: ["high"] },
						{ slug: "gpt-6.2-sol", supported_reasoning_levels: ["low", "persistent"] },
						{ slug: "gpt-6.2-astra", supported_reasoning_levels: [{ effort: "persistent" }] },
					],
				}),
			),
		);
		const byId = new Map(models.map(model => [model.id, model]));
		const limited = byId.get("gpt-6.3-astra")!;
		expect(getSupportedEfforts(limited)).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]);
		expect(limited.thinking?.effortMap?.persistent).toBeUndefined();
		for (const id of ["gpt-6.2-sol", "gpt-6.2-astra"]) {
			const model = byId.get(id)!;
			expect(getSupportedEfforts(model)).toContain(Effort.Persistent);
			expect(model.thinking?.effortMap?.persistent).toBe("disabled");
		}
	});

	it("keeps only valid positive u32 timing fields from Codex persistent turn budgets", async () => {
		const entry = (slug: string, budget: number, refresh: number) => ({
			slug,
			model_messages: {
				persistent_turn_budget: { budget_seconds: budget, refresh_interval_seconds: refresh, template: "ignored" },
			},
		});
		const rows = await discover([
			entry("gpt-6.3-astra-wm", 7200, 900),
			entry("no-refresh", 3600, 0),
			entry("fraction", 1.5, 1),
			entry("overflow", 0x1_0000_0000, 60),
		]);
		expect(rows.get("gpt-6.3-astra")?.persistentTurnBudget).toEqual({
			budgetSeconds: 7200,
			refreshIntervalSeconds: 900,
		});
		expect(rows.get("no-refresh")?.persistentTurnBudget).toEqual({ budgetSeconds: 3600 });
		expect(rows.get("fraction")?.persistentTurnBudget).toBeUndefined();
		expect(rows.get("overflow")?.persistentTurnBudget).toBeUndefined();
	});

	it("normalizes Codex Daybreak aliases to GPT-5.6 capabilities and pricing", async () => {
		const levels = {
			default_reasoning_level: "high",
			supported_reasoning_levels: ["minimal", "low", "medium", "high", "xhigh"],
		};
		const byId = await discover([
			{ slug: "gpt-daybreak-blue-latest", ...levels },
			{ slug: "gpt-daybreak-red-latest", context_window: 400_000, ...levels },
		]);
		const blue = byId.get("gpt-daybreak-blue-latest")!;
		const red = byId.get("gpt-daybreak-red-latest")!;
		expect(blue.contextWindow).toBe(372_000);
		expect(getSupportedEfforts(buildModel(blue))).toEqual([
			Effort.Low,
			Effort.Medium,
			Effort.High,
			Effort.XHigh,
			Effort.Max,
		]);
		// Standard API pricing is rule-owned (`providers/openai-codex.kdl` cost-patch).
		expect(buildModel(blue).cost).toEqual({ input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 });
		expect(red.contextWindow).toBe(400_000);
		expect(buildModel(red).cost).toEqual({ input: 12.5, output: 75, cacheRead: 1.25, cacheWrite: 15.625 });
	});

	it("applies GPT-6 family pricing and windows to discovered plain and worker routes", async () => {
		// GPT-6 plain rows are bundled, so their `-wm` listing alone also yields the plain route.
		const slugs = [
			...["gpt-6-astra", "gpt-6-sol", "gpt-6-luna"].map(plain => `${plain}-wm`),
			...["gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"].flatMap(plain => [
				plain,
				`${plain}-wm`,
			]),
		];
		const byId = await discover(slugs.map(slug => ({ slug, context_window: 272_000 })));
		const routes = new Set(slugs.flatMap(slug => [slug, slug.replace(/-wm$/, "")]));
		expect([...byId.keys()].sort()).toEqual([...routes].sort());
		const fastFlex = { flex: 0.5, priority: 2.5 };
		const expected: Record<string, [Model["cost"], Model["serviceTierCost"]]> = {
			"gpt-6-astra": [card(10, 50, 1), { ...fastFlex, ultrafast: 8 }],
			"gpt-6.2-astra": [card(8, 40, 0.4), { flex: 0.5, priority: 2, ultrafast: 6 }],
			"gpt-6.2-sol": [card(2, 10, 0.1), { flex: 0.5, priority: 2, ultrafast: 6 }],
			"gpt-6.3-astra": [card(8, 40, 0.4), { flex: 0.5, priority: 2 }],
			"gpt-6.1-sol": [card(2, 10, 0.1), { ...fastFlex, ultrafast: 8 }],
			"gpt-6.1-terra": [card(1, 5, 0.05), fastFlex],
			"gpt-6-sol": [card(2, 10, 0.2), fastFlex],
			"gpt-6-luna": [card(0.1, 0.5, 0.01), fastFlex],
		};
		for (const spec of byId.values()) {
			// Discovery has no rates; the generated KDL policy supplies them at build time.
			expect(spec.cost).toEqual(ZERO_COST);
			const built = buildModel(spec);
			const [cost, serviceTierCost] = expected[spec.id.replace(/-wm$/, "")];
			expect(built.cost, spec.id).toEqual(cost);
			expect(built.serviceTierCost, spec.id).toEqual(serviceTierCost);
		}
		// Codex credits have no long-context tier: catalog composition keeps the standard window.
		expect(buildModel(byId.get("gpt-6-astra-wm")!)).toMatchObject({ contextWindow: 272_000, maxTokens: 128_000 });
	});

	it("defaults Codex GPT-6.1 Sol to the 500K window while Astra stays at 272K (#15421)", async () => {
		// Discovery may still report the pre-2026-10-11 272K default.
		const byId = await discover(
			["gpt-6.1-sol", "gpt-6.1-sol-wm", "gpt-6-astra"].map(slug => ({
				slug,
				context_window: 272_000,
				max_context_window: 872_000,
			})),
		);
		const windows = Object.fromEntries([...byId.values()].map(spec => [spec.id, buildModel(spec).contextWindow]));
		expect(windows).toMatchObject({ "gpt-6.1-sol": 500_000, "gpt-6.1-sol-wm": 500_000, "gpt-6-astra": 272_000 });
	});

	it("registers a plain route when the backend advertises only a bundled model's worker `-wm` slug", async () => {
		const byId = await discover([{ slug: "gpt-5.6-luna-wm" }, { slug: "gpt-9.9-mystery-wm" }]);
		// No bundled `gpt-9.9-mystery`, so no phantom plain route is made up.
		expect([...byId.keys()].sort()).toEqual(["gpt-5.6-luna", "gpt-5.6-luna-wm", "gpt-9.9-mystery-wm"]);
		// The worker variant shares the plain SKU's base metadata, so the 1M floor applies to both.
		expect(byId.get("gpt-5.6-luna")).toMatchObject({ provider: "openai-codex", contextWindow: 1_000_000 });
		expect(byId.get("gpt-5.6-luna-wm")?.contextWindow).toBe(1_000_000);
	});

	it("keeps account-listed API-unsupported models while pruning hidden and absent models", async () => {
		const result = await resolveCodex(
			stubFetch(() =>
				Response.json({
					models: [
						{ slug: "gpt-5.3-codex-spark", visibility: "list", supported_in_api: false, context_window: 128_000 },
						{ slug: "hidden-model", visibility: "hidden", supported_in_api: true },
						{ slug: "hide-model", visibility: "hide", supported_in_api: true },
					],
				}),
			),
			{
				staticModels: [
					codexSpec("unsupported-static"),
					codexSpec("gpt-5.3-codex-spark", { contextWindow: 128_000 }),
				],
			},
		);
		expect(result.models.map(model => model.id)).toEqual(["gpt-5.3-codex-spark"]);
		expect(result.models[0]).toMatchObject({ contextWindow: 128_000, maxTokens: 128_000 });
	});

	it("names discovered rows with the bundled spelling over Codex's slug-style display_name", async () => {
		const result = await resolveCodex(
			stubFetch(() =>
				Response.json({
					models: [
						{ slug: "gpt-6.1-sol", display_name: "GPT-6.1-Sol" },
						// Not in the Codex static catalog; OpenAI ships the same id (#20167).
						{ slug: "gpt-6.2-sol", display_name: "GPT-6.2-Sol" },
						{ slug: "gpt-6.2-nova", display_name: "GPT-6.2-Nova" },
					],
				}),
			),
			{ staticModels: [codexSpec("gpt-6.1-sol", { name: "GPT-6.1 Sol" })] },
		);
		expect(Object.fromEntries(result.models.map(model => [model.id, model.name]))).toMatchObject({
			"gpt-6.1-sol": "GPT-6.1 Sol",
			"gpt-6.2-sol": "GPT-6.2 Sol",
			// Without a bundled row anywhere there is no other name to keep consistent with.
			"gpt-6.2-nova": "GPT-6.2-Nova",
		});
	});

	it("unions models across every configured Codex OAuth account (#6265)", async () => {
		const catalogs: Record<string, string[]> = {
			"account-1": ["gpt-5.6-terra", "gpt-5.6-luna"],
			"account-2": ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"],
		};
		const result = await resolveCodex(
			perAccount(id => Response.json({ models: (catalogs[id ?? ""] ?? []).map(slug => ({ slug })) })),
			{ accounts: twoAccounts("account-1", "account-2") },
		);
		const chatIds = result.models.filter(model => modelKind(model) === "chat").map(model => model.id);
		expect(chatIds.sort()).toEqual(["gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra"]);
	});

	it("keeps per-account Codex cyber entitlements on shared and exclusive models", async () => {
		const result = await resolveCodex(
			perAccount(id => {
				const a = id === "account-a";
				const models: object[] = [
					{
						slug: "gpt-6-sol",
						available_access_programs: { cyber: a ? ["standard", "daybreak_blue"] : ["standard"] },
					},
				];
				if (a)
					models.push({
						slug: "gpt-daybreak-blue-latest",
						available_access_programs: { cyber: ["daybreak_blue"] },
					});
				return Response.json({ models });
			}),
			{ accounts: twoAccounts("account-a", "account-b") },
		);
		const access = (id: string) => result.models.find(model => model.id === id)?.accountAccess;
		expect(access("gpt-6-sol")).toEqual({
			"account-a": { cyberPrograms: ["standard", "daybreak_blue"] },
			"account-b": { cyberPrograms: ["standard"] },
		});
		expect(access("gpt-daybreak-blue-latest")).toEqual({ "account-a": { cyberPrograms: ["daybreak_blue"] } });
	});

	it("unions service tiers across accounts and keeps each account's own list", async () => {
		const tiers = (...ids: string[]) => ids.map(id => ({ id, name: id, description: id }));
		// The Plus account is listed first: its tier list must not shadow the Pro account's.
		const result = await resolveCodex(
			perAccount(id =>
				Response.json({
					models: [
						{
							slug: "gpt-6-sol",
							service_tiers: id === "account-pro" ? tiers("priority", "ultrafast") : tiers("priority"),
						},
					],
				}),
			),
			{ accounts: twoAccounts("account-plus", "account-pro") },
		);
		const sol = result.models.find(model => model.id === "gpt-6-sol");
		expect(sol?.serviceTiers).toEqual(["priority", "ultrafast"]);
		expect(sol?.accountAccess).toEqual({
			"account-plus": { serviceTiers: ["priority"] },
			"account-pro": { serviceTiers: ["priority", "ultrafast"] },
		});
	});

	it.each([
		["any account catalog fetch fails (#6265)", twoAccounts("account-1", "account-2")],
		["every account credential is rejected", [{ accessToken: "token-1", accountId: "forbidden" }]],
	])("keeps bundled Codex models when %s", async (_label, accounts) => {
		const result = await resolveCodex(
			perAccount(id => {
				if (id === "account-1")
					return Response.json({ models: [{ slug: "partial-account-model", supported_in_api: true }] });
				return id === "forbidden"
					? new Response("forbidden", { status: 403 })
					: new Response("nope", { status: 500 });
			}),
			{ accounts, staticModels: [codexSpec("gpt-5.6-terra", { contextWindow: 372_000 })] },
		);
		expect(result.models.map(model => model.id)).toEqual(["gpt-5.6-terra"]);
	});

	it("skips an account whose credential the backend rejects and unions the rest", async () => {
		const result = await resolveCodex(
			perAccount(id =>
				id === "revoked"
					? Response.json(
							{ error: { message: "Encountered invalidated oauth token", code: "token_revoked" } },
							{ status: 401 },
						)
					: Response.json({
							models: [
								{
									slug: "gpt-6-astra",
									supported_reasoning_levels: [{ effort: "low" }, { effort: "max" }, { effort: "ultra" }],
								},
							],
						}),
			),
			{ accounts: twoAccounts("revoked", "live"), staticModels: [codexSpec("gpt-5.6-terra")] },
		);
		expect(result.models.map(model => model.id)).toEqual(["gpt-6-astra"]);
	});

	it("lists Codex Terra from a healthy account when other accounts return 402", async () => {
		const result = await resolveCodex(
			perAccount(id =>
				id === "entitled"
					? Response.json({
							models: [{ slug: "gpt-6.1-terra", visibility: "list", minimal_client_version: "0.153.0" }],
						})
					: new Response("payment required", { status: 402 }),
			),
			{
				accounts: [
					...twoAccounts("limited-1", "entitled"),
					{ accessToken: "token-limited-2", accountId: "limited-2" },
				],
			},
		);
		expect(result.models.find(model => model.id === "gpt-6.1-terra")?.accountAccess).toEqual({ entitled: {} });
	});

	it("ignores pre-V2 Codex discovery cache rows", async () => {
		await withTempDir(async dir => {
			const dbPath = path.join(dir, "models.db");
			const cached = codexSpec("gpt-5.5", { baseUrl: "https://chatgpt.com/backend-api/codex" });
			const remoteCompaction = { enabled: true, api: "openai-codex-responses" as const, v2StreamingEnabled: true };
			writeModelCache(
				"openai-codex",
				Date.now(),
				[buildModel(cached)],
				true,
				"merge-v3:authoritative:merge-v3:empty",
				dbPath,
			);
			const db = new Database(dbPath);
			db.run("UPDATE model_cache SET version = 7 WHERE provider_id = ?", ["openai-codex"]);
			db.close();

			let fetched = false;
			const result = await resolveProviderModels<"openai-codex-responses">({
				providerId: "openai-codex",
				staticModels: [],
				dynamicModelsAuthoritative: true,
				cacheDbPath: dbPath,
				fetchDynamicModels: async () => {
					fetched = true;
					return [{ ...cached, remoteCompaction }];
				},
			});
			expect(fetched).toBe(true);
			expect(result.models.find(model => model.id === "gpt-5.5")?.remoteCompaction).toEqual(remoteCompaction);
		});
	});

	it("does not silently promote legacy v2 Codex cache rows to the current schema", async () => {
		await withTempDir(async dir => {
			const dbPath = path.join(dir, "models.db");
			// A v2 row as written by very old installs; resurrecting it would keep pre-V2 compaction metadata alive.
			const seed = new Database(dbPath, { create: true });
			seed.run(`CREATE TABLE model_cache (
				provider_id TEXT PRIMARY KEY, version INTEGER NOT NULL, updated_at INTEGER NOT NULL,
				authoritative INTEGER NOT NULL DEFAULT 0, static_fingerprint TEXT NOT NULL DEFAULT '', models TEXT NOT NULL)`);
			seed.run(
				"INSERT INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, models) VALUES (?, 2, ?, 1, '', '[]')",
				["openai-codex", Date.now()],
			);
			seed.close();

			let fetched = false;
			await resolveProviderModels<"openai-codex-responses">({
				providerId: "openai-codex",
				staticModels: [],
				dynamicModelsAuthoritative: true,
				cacheDbPath: dbPath,
				fetchDynamicModels: async () => {
					fetched = true;
					return [];
				},
			});
			expect(fetched).toBe(true);
			const inspect = new Database(dbPath, { readonly: true });
			const row = inspect
				.query<{ version: number }, [string]>("SELECT version FROM model_cache WHERE provider_id = ?")
				.get("openai-codex");
			inspect.close();
			expect(row?.version).not.toBe(2);
		});
	});

	it("keeps the plain route through authoritative discovery that advertises only the `-wm` slug", async () => {
		// No artificial static input: the bundled Codex catalog licenses the plain-route synthesis.
		const result = await resolveCodex(stubFetch(() => Response.json({ models: [{ slug: "gpt-5.6-luna-wm" }] })));
		const ids = result.models.map(model => model.id);
		expect(ids).toContain("gpt-5.6-luna");
		expect(ids).toContain("gpt-5.6-luna-wm");
		// The configured plain id binds by exact id, not through the `-wm` fuzzy match.
		expect(resolveProviderModelReference("openai-codex", "gpt-5.6-luna", result.models)).toMatchObject({
			id: "gpt-5.6-luna",
			provider: "openai-codex",
		});
		expect(resolveProviderModelReference("openai-codex", "gpt-5.6-luna-wm", result.models)?.id).toBe(
			"gpt-5.6-luna-wm",
		);
	});

	it.each([
		// The official backend never falls back to the Web roster at `/models`.
		["https://chatgpt.com/backend-api", 504, null, ["codex/models"]],
		["https://codex.example/backend-api", 404, ["gpt-6.2-sol"], ["codex/models", "models"]],
	])("probes /codex/models then /models only on custom bases (%s)", async (baseUrl, status, ids, paths) => {
		const requestedUrls: string[] = [];
		const result = await fetchCodexModels({
			accessToken: "test-token",
			baseUrl: baseUrl.includes("chatgpt.com") ? undefined : baseUrl,
			clientVersion: "0.170.0",
			fetchFn: stubFetch(input => {
				const url = requestUrl(input);
				requestedUrls.push(url);
				if (url.includes("/codex/models")) return new Response("unavailable", { status });
				return Response.json({ models: [{ slug: "gpt-6.2-sol" }] });
			}),
		});
		expect(result?.models.map(model => model.id) ?? null).toEqual(ids);
		expect(requestedUrls).toEqual(paths.map(p => `${baseUrl}/${p}?client_version=0.170.0`));
	});

	it("stops probing candidate paths immediately when the discovery signal is aborted", async () => {
		const controller = new AbortController();
		const requestedUrls: string[] = [];
		const result = await fetchCodexModels({
			accessToken: "test-token",
			baseUrl: "https://codex.example/backend-api",
			clientVersion: "0.170.0",
			signal: controller.signal,
			fetchFn: stubFetch(input => {
				requestedUrls.push(requestUrl(input));
				controller.abort(new Error("timed out"));
				throw new DOMException("Aborted", "AbortError");
			}),
		});
		expect(result).toBeNull();
		expect(requestedUrls).toEqual(["https://codex.example/backend-api/codex/models?client_version=0.170.0"]);
	});

	it("does not overwrite models.db when discovery aborts before a slow fetch settles", async () => {
		await withTempDir(async dir => {
			const dbPath = path.join(dir, "models.db");
			const controller = new AbortController();
			const staleGood = codexSpec("gpt-6.2-sol", { contextWindow: 500_000 });
			writeModelCache(
				"openai-codex",
				Date.now() - 3 * 60 * 60 * 1000,
				[buildModel(staleGood)],
				true,
				"merge-v5:19.1.1:authoritative:empty",
				dbPath,
			);
			const lateResponse = Promise.withResolvers<void>();
			const base = {
				providerId: "openai-codex",
				staticModels: [],
				dynamicModelsAuthoritative: true,
				cacheDbPath: dbPath,
			};
			const refresh = resolveProviderModels<"openai-codex-responses">(
				{
					...base,
					fetchDynamicModels: async signal => {
						expect(signal).toBe(controller.signal);
						await lateResponse.promise;
						return [{ ...staleGood, id: "gpt-6.2-sol-wm" }];
					},
				},
				"online",
				undefined,
				controller.signal,
			);
			controller.abort(new Error(TIMEOUT_MESSAGE));
			lateResponse.resolve();
			await expect(refresh).rejects.toThrow(TIMEOUT_MESSAGE);

			const offline = await resolveProviderModels<"openai-codex-responses">(base, "offline");
			expect(offline.models.map(model => model.id)).toEqual(["gpt-6.2-sol"]);
		});
	});

	it("cancels the in-flight Codex model request when the refresh signal aborts", async () => {
		await withTempDir(async dir => {
			const controller = new AbortController();
			const timeout = new Error(TIMEOUT_MESSAGE);
			const requested = Promise.withResolvers<void>();
			let requestCancelled = false;
			const fetchFn = stubFetch((_input, init) => {
				requested.resolve();
				const signal = init?.signal;
				if (!signal) throw new Error("Codex model request carried no abort signal");
				const response = Promise.withResolvers<Response>();
				signal.addEventListener("abort", () => {
					requestCancelled = true;
					response.reject(signal.reason);
				});
				return response.promise;
			});
			const manager = createModelManager({
				...openaiCodexModelManagerOptions({
					resolveAccounts: async () => [{ accessToken: "test-token" }],
					fetch: fetchFn,
				}),
				cacheDbPath: path.join(dir, "models.db"),
			});
			const refresh = manager.refresh("online", controller.signal);
			await requested.promise;
			controller.abort(timeout);
			expect(requestCancelled).toBe(true);
			await expect(refresh).rejects.toBe(timeout);
		});
	});

	it("refetches instead of serving a Web roster cached under the unversioned official namespace", async () => {
		await withTempDir(async dir => {
			const cacheDbPath = path.join(dir, "models.db");
			const requestedUrls: string[] = [];
			const options = (slug: string) =>
				openaiCodexModelManagerOptions({
					resolveAccounts: async () => [{ accessToken: "test-token" }],
					fetch: stubFetch(input => {
						requestedUrls.push(requestUrl(input));
						return Response.json({ models: [{ slug, supported_in_api: true }] });
					}),
				});
			// Earlier builds fell back to `/models` and cached its Web roster here as authoritative.
			await resolveProviderModels(
				{ ...options("gpt-6.2-sol-wm"), cacheProviderId: `openai-codex:${getCodexClientVersion()}`, cacheDbPath },
				"online",
			);
			requestedUrls.length = 0;
			const result = await resolveProviderModels({ ...options("gpt-6.2-sol"), cacheDbPath }, "online-if-uncached");
			expect(requestedUrls).toHaveLength(1);
			const ids = result.models.map(model => model.id);
			expect(ids).toContain("gpt-6.2-sol");
			expect(ids).not.toContain("gpt-6.2-sol-wm");
		});
	});

	describe("refresh aborted while its cache write waits behind another connection's write lock", () => {
		const seededAt = Date.now() - 3 * 60 * 60 * 1000;

		/** Aborts a refresh once its cache write is queued behind a held `BEGIN IMMEDIATE`, then reads the row back after the lock clears. */
		function abortRefreshBehindWriteLock(respond: () => Response) {
			return withTempDir(async dir => {
				const cacheDbPath = path.join(dir, "models.db");
				const options = {
					...openaiCodexModelManagerOptions({
						resolveAccounts: async () => [{ accessToken: "test-token" }],
						fetch: stubFetch(respond),
					}),
					cacheDbPath,
				};
				const cacheProviderId = options.cacheProviderId ?? options.providerId;
				const cachedSol = codexSpec("gpt-6.2-sol", { input: ["text", "image"], contextWindow: 500_000 });
				writeModelCache(cacheProviderId, seededAt, [buildModel(cachedSol)], true, "seed", cacheDbPath);
				const blocker = new Database(cacheDbPath);
				const realRun = Database.prototype.run;
				const writerBlocked = Promise.withResolvers<void>();
				const runSpy = vi.spyOn(Database.prototype, "run").mockImplementation(function (
					this: Database,
					...args: Parameters<typeof realRun>
				) {
					try {
						return realRun.apply(this, args);
					} catch (error) {
						// Only the shared writer takes the lock without waiting, and only for queued rows.
						if (this !== blocker && args[0] === "BEGIN IMMEDIATE") writerBlocked.resolve();
						throw error;
					}
				});
				try {
					blocker.run("BEGIN IMMEDIATE");
					const controller = new AbortController();
					const timeout = new Error(TIMEOUT_MESSAGE);
					let settled = false;
					let refreshError: unknown;
					void resolveProviderModels(options, "online", undefined, controller.signal).then(
						() => {
							settled = true;
						},
						(error: unknown) => {
							settled = true;
							refreshError = error;
						},
					);
					// The refresh's row is queued once the writer finds the lock held.
					await writerBlocked.promise;
					expect(settled).toBe(false);

					controller.abort(timeout);
					const turned = Promise.withResolvers<void>();
					setImmediate(turned.resolve);
					await turned.promise;
					// The refresh gives up without waiting out the lock.
					expect(settled).toBe(true);
					expect(refreshError).toBe(timeout);

					blocker.run("COMMIT");
					// The writer lands rows oldest first, so a row the aborted refresh left queued lands first.
					expect(await writeModelCacheAsync("lock-flush", 1_000, [], true, "flush", cacheDbPath)).toBe("written");
				} finally {
					runSpy.mockRestore();
					if (blocker.inTransaction) blocker.run("ROLLBACK");
					blocker.close();
				}
				return readModelCache<"openai-codex-responses">(
					cacheProviderId,
					24 * 60 * 60 * 1000,
					Date.now,
					cacheDbPath,
				);
			});
		}

		it("keeps the cached roster when discovery returned a different one", async () => {
			const cached = await abortRefreshBehindWriteLock(() =>
				Response.json({ models: [{ slug: "gpt-6.2-astra", supported_in_api: true }] }),
			);
			expect(cached?.models.map(model => model.id)).toEqual(["gpt-6.2-sol"]);
		});

		it("keeps the cached row's freshness and authority when discovery failed", async () => {
			const cached = await abortRefreshBehindWriteLock(() => new Response("gateway timeout", { status: 504 }));
			expect(cached).toMatchObject({ updatedAt: seededAt, authoritative: true });
		});
	});
});
