import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { ModelUsageHealth } from "@oh-my-pi/pi-ai";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import { resolveModelOverride } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	account,
	bundled,
	SONNET,
	turn,
	type FallbackSetup,
	useRetryFallbackHarness,
} from "./helpers/retry-fallback-harness";

const direct = "google/gemini-3.5-flash";
const vertex = "google-vertex/gemini-3.5-flash";
const router = "openrouter/google/gemini-3.5-flash";
const luna = "openai-codex/gpt-6-luna";
const flash = "@flash";
const lite = "@lite";
const exhausted = { throw: "429 usage_limit_reached" };
const defaultRoles = {
	default: flash,
	first: direct,
	second: vertex,
	third: router,
	luna,
	flash: { "@first": 70, "@second": 40 },
};
const warm = {
	state: "warm" as const,
	inferred: false,
	tier: "long" as const,
	touchedAt: Date.now(),
	ttlMs: 3_600_000,
	cachedTokens: 1000,
	nextTokens: 1000,
};
const cold = { ...warm, state: "cold" as const, reason: { kind: "expired" as const, at: Date.now() - 60_000 } };

type PoolSetup = Omit<FallbackSetup, "roles" | "model"> & {
	model?: string;
	roles?: Record<string, string | Record<string, number>>;
};

describe("quota shares on model roles", () => {
	const h = useRetryFallbackHarness();

	function run({ roles, settings, model, ...setup }: PoolSetup = {}) {
		const modelRoles = { ...defaultRoles, default: model ?? flash, ...roles };
		const config = { ...settings, modelRoles };
		const selected = model ?? resolveModelOverride([flash], h.registry, Settings.isolated(config)).model!;
		vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const result = h.fallback({ ...setup, model: selected, roles: {}, settings: config });
		result.sessionManager.appendModelChange(
			`${result.model.provider}/${result.model.id}`,
			model ? "default" : "flash",
		);
		return result;
	}

	function quota(surplus: Record<string, number | undefined>) {
		return vi
			.spyOn(h.authStorage.health, "model")
			.mockImplementation(async (provider, options): Promise<ModelUsageHealth> => ({
				state: "healthy",
				accounts: [
					{ ...account(1, "healthy"), usageSurplus: options.usageSharePct ? surplus[provider] : undefined },
				],
			}));
	}

	it("dispatches the best child while keeping the parent alias selected", async () => {
		const { session, requested, events } = run();
		const health = quota({ google: -0.1, "google-vertex": 0.2 });
		await turn(session);
		expect(requested).toEqual([vertex]);
		expect(session.sessionManager.getLastModelChangeRole()).toBe("flash");
		expect(health).toHaveBeenCalledWith("google", expect.objectContaining({ usageSharePct: 70 }));
		expect(health).toHaveBeenCalledWith("google-vertex", expect.objectContaining({ usageSharePct: 40 }));
		expect(events("model_changed")).toEqual([]);
		expect(events("retry_fallback_applied")).toEqual([]);
	});

	it("keeps the member on warm, unknown, unmeasured, and tied turns; a cold turn rebalances three providers", async () => {
		const { session, requested, events } = run({ roles: { flash: { ...defaultRoles.flash, "@third": 30 } } });
		const surplus: Record<string, number | undefined> = { google: -0.1, "google-vertex": 0.2, openrouter: 0.4 };
		const health = quota(surplus);
		const cache = vi.spyOn(session, "getPromptCacheStatus").mockReturnValue(undefined);
		await turn(session);
		expect(requested).toEqual([router]);
		surplus.google = 0.8;
		surplus.openrouter = -0.2;
		cache.mockReturnValue(warm);
		await turn(session);
		cache.mockReturnValue(undefined);
		await turn(session);
		// The warm and unknown requests check the active provider's cap only.
		expect(health.mock.calls.slice(3).map(([provider]) => provider)).toEqual(["openrouter", "openrouter"]);
		cache.mockReturnValue(cold);
		for (const score of [undefined, 0.1]) {
			for (const provider in surplus) surplus[provider] = score;
			await turn(session);
		}
		surplus.google = 0.8;
		await turn(session);
		expect(requested).toEqual([router, router, router, router, router, direct]);
		expect(session.sessionManager.getLastModelChangeRole()).toBe("flash");
		expect(events("model_changed")).toEqual([]);
	});

	it("a normal direct-model pin takes precedence over cold pool routing", async () => {
		const { session, requested } = run();
		quota({ google: -0.1, "google-vertex": 0.2 });
		await turn(session);
		await session.setModelTemporary(bundled(direct));
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue(cold);
		await turn(session);
		expect(requested).toEqual([vertex, direct]);
		expect(session.model).toMatchObject({ provider: "google", id: "gemini-3.5-flash" });
	});

	it("ignores missing and suppressed members without dropping the selected pool", async () => {
		const { session, requested } = run({
			roles: { missing: "missing/gemini-3.5-flash", flash: { ...defaultRoles.flash, "@missing": 10, "@third": 30 } },
		});
		h.registry.suppressSelector(router, Date.now() + 60_000);
		quota({ google: 0.1, "google-vertex": 0.4, openrouter: 0.9 });
		await turn(session);
		expect(requested).toEqual([vertex]);
		expect(session.sessionManager.getLastModelChangeRole()).toBe("flash");
	});

	it("tries a peer on quota failure without a user-facing model switch or fallback chain", async () => {
		const { session, requested, events } = run({ respond: { [direct]: exhausted } });
		quota({ google: 0.4, "google-vertex": 0.1 });
		await turn(session);
		expect(requested).toEqual([direct, vertex]);
		expect(session.sessionManager.getLastModelChangeRole()).toBe("flash");
		expect(events("model_changed")).toEqual([]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(events("retry_fallback_succeeded")).toEqual([]);
	});

	it("exhausts each member once before the fallback chain even when its cooldown expires", async () => {
		const { session, requested, events } = run({
			chains: [luna],
			respond: { [direct]: exhausted, [vertex]: exhausted },
		});
		vi.spyOn(h.registry, "isSelectorSuppressed").mockReturnValue(false);
		quota({ google: 0.4, "google-vertex": 0.2 });
		await turn(session);
		expect(requested).toEqual([direct, vertex, luna]);
		expect(events("retry_fallback_applied").map(event => event.to)).toEqual([luna]);
		expect(events("model_changed")).toHaveLength(1);
	});

	it("a refusal leaves the pool instead of trying another member", async () => {
		const { session, requested, events } = run({
			chains: [luna],
			respond: {
				[direct]: {
					stopReason: "error",
					stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined this turn." },
					errorMessage: "Refusal (cyber): Classifier declined this turn.",
				},
			},
		});
		quota({ google: 0.4, "google-vertex": 0.1 });
		await turn(session);
		expect(requested).toEqual([direct, luna]);
		expect(events("retry_fallback_applied").map(event => event.to)).toEqual([luna]);
	});

	it("enters a pool through an ordinary fallback and advances only after its members fail", async () => {
		const { session, requested, events } = run({
			model: SONNET,
			chains: [flash, luna],
			respond: { [SONNET]: exhausted, [direct]: exhausted, [vertex]: exhausted },
		});
		quota({ google: 0.4, "google-vertex": 0.2 });
		await turn(session);
		expect(requested).toEqual([SONNET, direct, vertex, luna]);
		expect(events("retry_fallback_applied").map(event => event.to)).toEqual([direct, luna]);
	});

	it("keeps a fallback pool selected across a cold turn, then advances when it depletes", async () => {
		const first = "google/gemini-3.1-flash-lite";
		const other = "google-vertex/gemini-3.1-flash-lite";
		const { session, requested } = run({
			roles: { small: first, alt: other, lite: { "@small": 50, "@alt": 25 } },
			chains: [lite, luna],
			settings: { "retry.usageAwareFallback": true },
		});
		let google = 0.2;
		let spent = false;
		vi.spyOn(h.authStorage.health, "model").mockImplementation(
			async (provider, options): Promise<ModelUsageHealth> => {
				if (options.modelId === "gemini-3.5-flash" || (spent && options.modelId === "gemini-3.1-flash-lite")) {
					return { state: "depleted", accounts: [] };
				}
				return {
					state: "healthy",
					accounts: [{ ...account(1, "healthy"), usageSurplus: provider === "google" ? google : 0.4 }],
				};
			},
		);
		await turn(session);
		expect(session.model).toMatchObject({ provider: "google", id: "gemini-3.1-flash-lite" });
		google = 0.6;
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue(cold);
		await turn(session);
		expect(session.model).toMatchObject({ provider: "google", id: "gemini-3.1-flash-lite" });
		spent = true;
		await turn(session);
		expect(requested).toEqual([other, first, luna]);
		expect(session.model).toMatchObject({ provider: "openai-codex", id: "gpt-6-luna" });
	});

	it("preflight replaces a depleted member but does not rebalance a warm cache", async () => {
		const { session, requested } = run({ settings: { "retry.usageAwareFallback": true } });
		const surplus = { google: 0.7, "google-vertex": 0.3 };
		const health = quota(surplus);
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue(warm);
		await turn(session);
		surplus.google = 0.1;
		await turn(session);
		health.mockImplementation(async (provider): Promise<ModelUsageHealth> => ({
			state: provider === "google" ? "depleted" : "healthy",
			accounts: [],
		}));
		await turn(session);
		expect(requested).toEqual([direct, direct, vertex]);
		expect(session.sessionManager.getLastModelChangeRole()).toBe("flash");
	});

	it("keeps a warm child in credential reserve without probing its peers", async () => {
		const { session, requested } = run({ settings: { "retry.usageAwareFallback": true } });
		let reserved = false;
		const health = vi.spyOn(h.authStorage.health, "model").mockImplementation(async provider => {
			const state = provider === "google" && reserved ? "reserve" : "healthy";
			return {
				state,
				accounts: [
					{
						...account(1, state, { selected: true }),
						usageSurplus: provider === "google" ? (reserved ? -0.4 : 0.7) : 0.3,
					},
				],
			};
		});
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue(warm);
		await turn(session);
		expect(requested).toEqual([direct]);
		health.mockClear();
		reserved = true;
		await turn(session);
		expect(requested).toEqual([direct, direct]);
		expect(health.mock.calls.map(([provider]) => provider)).toEqual(["google"]);
	});

	it("excludes capped credentials only on the grouped request and clears the exclusion after reset", async () => {
		const keys: (string | undefined)[] = [];
		const { session } = run({
			agent: {
				getApiKey: async model => {
					const key = await resolveApiKeyOnce(h.registry.resolver(model, "quota-test"));
					keys.push(key);
					return key;
				},
			},
		});
		let capped = true;
		vi.spyOn(h.authStorage.keys, "getWithCredential").mockImplementation(async (_provider, _id, options) => {
			const id = options?.excludedCredentialIds?.includes(1) ? 2 : 1;
			return { apiKey: `key-${id}`, credentialId: id };
		});
		vi.spyOn(h.authStorage.health, "model").mockImplementation(async (provider): Promise<ModelUsageHealth> => ({
			state: provider === "google" ? "healthy" : "depleted",
			accounts: [
				account(1, capped ? "depleted" : "healthy", { remainingFraction: capped ? 0.3 : 0.9, selected: true }),
				account(2, "healthy"),
			],
		}));
		await turn(session);
		capped = false;
		await turn(session);
		expect(keys).toEqual(["key-2", "key-1"]);
	});

	it("selects a later measured surplus over the first unmeasured child on first use", async () => {
		const { session, requested } = run();
		const health = quota({ "google-vertex": 0.8 });
		await turn(session);
		expect(requested).toEqual([vertex]);
		expect(health.mock.calls.map(([provider]) => provider)).toEqual(["google", "google-vertex"]);
		expect(session.sessionManager.getLastModelChangeRole()).toBe("flash");
	});

	it.each([
		{ observed: warm, spent: false, expected: vertex },
		{ observed: cold, spent: false, expected: direct },
		{ observed: warm, spent: true, expected: luna },
	])("checks caps after tools before using the cache observation: %j", async ({ observed, spent, expected }) => {
		const surplus = { google: -0.1, "google-vertex": 0.2 };
		const schema = type({ value: type("string") });
		const tool: AgentTool<typeof schema, { value: string }> = {
			name: "consume",
			label: "Consume",
			description: "Consume plan quota",
			parameters: schema,
			async execute(_id, params) {
				surplus.google = 0.7;
				surplus["google-vertex"] = -0.3;
				if (spent)
					health.mockImplementation(async provider => ({
						state: provider === "openai-codex" ? "healthy" : "depleted",
						accounts: [],
					}));
				return { content: [{ type: "text", text: params.value }], details: params };
			},
		};
		const { session, requested, events } = run({
			chains: ["@luna"],
			agent: { state: { tools: [tool] } },
			session: { toolRegistry: new Map([[tool.name, tool]]) },
			respond: (_model, { context }) =>
				context.messages.some(message => message.role === "toolResult")
					? { content: ["done"] }
					: { content: [{ type: "toolCall", id: "consume-1", name: tool.name, arguments: { value: "done" } }] },
		});
		const health = quota(surplus);
		const cache = vi.spyOn(session, "getPromptCacheStatus").mockReturnValue(undefined);
		session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant") cache.mockReturnValue(observed);
		});
		await turn(session);
		expect(requested).toEqual([vertex, expected]);
		expect(events("model_changed")).toHaveLength(spent ? 1 : 0);
	});

	it("never routes to a disabled child, even with the greatest surplus", async () => {
		const { session, requested } = run({
			roles: { flash: { ...defaultRoles.flash, "@third": 30 } },
			settings: { disabledProviders: ["google-vertex"] },
		});
		const health = quota({ google: -0.4, "google-vertex": 0.8, openrouter: 0.2 });
		await turn(session);
		expect(requested).toEqual([router]);
		expect(health.mock.calls.map(([provider]) => provider)).not.toContain("google-vertex");
	});

	it("preserves the group when another role is edited and resolves it via default", () => {
		const settings = Settings.isolated({ modelRoles: defaultRoles });
		settings.setModelRole("other", SONNET);
		expect(settings.getModelRoleShares("default")).toEqual(defaultRoles.flash);
		expect(settings.getModelRoleShares("first")).toBeUndefined();
		expect(resolveModelOverride(["@default"], h.registry, settings).model?.id).toBe("gemini-3.5-flash");
	});

	it("rejects a parent whose children serve different models before sending anything", async () => {
		const { session, requested } = run({ roles: { flash: { "@first": 70, "@luna": 40 } } });
		await expect(turn(session)).rejects.toThrow(/same model/);
		expect(requested).toEqual([]);
	});

	it("checks hard caps on warm calls even with optional reserve preflight off", async () => {
		const { session, requested, events } = run({
			chains: ["@luna"],
			settings: { "retry.usageAwareFallback": false },
		});
		const used: Record<string, number> = { google: 69, "google-vertex": 39 };
		vi.spyOn(h.authStorage.health, "model").mockImplementation(async (provider, options) => ({
			state: options.usageSharePct !== undefined && used[provider] >= options.usageSharePct ? "depleted" : "healthy",
			accounts: [],
		}));
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue(warm);
		await turn(session);
		used.google = 70;
		await turn(session);
		used["google-vertex"] = 40;
		await turn(session);
		expect(requested).toEqual([direct, vertex, luna]);
		expect(events("retry_fallback_applied").map(event => event.to)).toEqual([luna]);
		expect(events("auto_retry_start")).toEqual([]);
	});

	it("skips a second spent alias without sending any requests to either group", async () => {
		const { session, requested } = run({
			roles: {
				a: "google/gemini-3.1-flash-lite",
				b: "google-vertex/gemini-3.1-flash-lite",
				lite: { "@a": 50, "@b": 25 },
			},
			chains: [lite, "@luna"],
			settings: { "retry.usageAwareFallback": false },
		});
		vi.spyOn(h.authStorage.health, "model").mockImplementation(async (_provider, options) => ({
			state: options.usageSharePct ? "depleted" : "healthy",
			accounts: [],
		}));
		await turn(session);
		expect(requested).toEqual([luna]);
	});

	it.each([true, false])(
		"stops rather than overspending without an eligible fallback (fallback enabled: %s)",
		async enabled => {
			const { session, requested } = run({
				chains: enabled ? [] : [luna],
				settings: { "retry.modelFallback": enabled },
			});
			vi.spyOn(h.authStorage.health, "model").mockResolvedValue({ state: "depleted", accounts: [] });
			await expect(turn(session)).rejects.toThrow(/no eligible fallback/i);
			expect(requested).toEqual([]);
		},
	);
});
