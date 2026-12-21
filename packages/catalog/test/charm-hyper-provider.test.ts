import { afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { normalizeCharmHyperBaseUrl } from "@oh-my-pi/pi-catalog/wire/charm-hyper";
import { isCatalogDescriptor, resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { charmHyperModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";

function row(
	id: string,
	context: number,
	output: number,
	vision: boolean,
	rates: number[],
	[efforts, defaultEffort]: [string[]?, string?] = [],
) {
	const [input, out, cache_hit] = rates;
	return {
		id,
		display_name: id.toUpperCase(),
		context_window: context,
		max_output_tokens: output,
		capabilities: { vision },
		...(efforts && {
			reasoning: { effort_levels: efforts.map(value => ({ value })), default_effort_level: defaultEffort },
		}),
		pricing: { input, output: out, cache_create: 0, cache_hit },
	};
}

/** Shapes mirror live `https://hyper.charm.land/v1/models` rows. */
const HYPER_ROWS = [
	// Advertises the thinking-off tier alongside a full ladder.
	row(
		"qwen3.8-flash",
		1_000_000,
		128_000,
		true,
		[0.15, 0.47, 0.016],
		[["none", "minimal", "low", "medium", "high"], "medium"],
	),
	// Reasons, but exposes no off tier — the ladder starts at `high`.
	row("deepseek-v4-flash", 1_000_000, 384_000, false, [0.2, 0.4, 0.04], [["high", "xhigh"], "high"]),
	// No `reasoning` block: served non-thinking.
	row("kimi-k2.5", 262_144, 26_214, false, [0.5584, 2.935, 0.2792]),
	// Blockless but verified to reason; misreports its output cap.
	row("glm-5.1", 202_750, 3276, false, [1.326, 4.22, 0.663]),
	// Family `m2` carries a class-wide ladder a family selector must not apply to this blockless row.
	row("minimax-m2.7", 262_100, 6553, false, [0.404, 1.496, 0.202]),
	// Arrives with the leaked 512K/512K pricing-tier boundary.
	row("minimax-m3", 512_000, 512_000, true, [0.32664, 1.30656, 0.0642392]),
];

function hyperModelsFetch() {
	const calls: string[] = [];
	const authorizations: (string | null)[] = [];
	const fetch: FetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
		calls.push(String(input));
		authorizations.push(new Headers(init?.headers).get("authorization"));
		return Response.json({ object: "list", data: HYPER_ROWS });
	};
	return { calls, authorizations, fetch };
}

async function discover(baseUrl?: string) {
	const { calls, authorizations, fetch } = hyperModelsFetch();
	const options = charmHyperModelManagerOptions({ apiKey: "sk-hyper-test", fetch, baseUrl });
	const specs = (await options.fetchDynamicModels?.()) ?? [];
	const models = specs.map(spec => buildModel(spec as ModelSpec<"openai-completions">));
	return { calls, authorizations, model: (id: string) => models.find(model => model.id === id) };
}

const originalPrimaryKey = Bun.env.CHARM_HYPER_API_KEY;
const originalFallbackKey = Bun.env.HYPER_API_KEY;

afterEach(() => {
	if (originalPrimaryKey === undefined) delete Bun.env.CHARM_HYPER_API_KEY;
	else Bun.env.CHARM_HYPER_API_KEY = originalPrimaryKey;
	if (originalFallbackKey === undefined) delete Bun.env.HYPER_API_KEY;
	else Bun.env.HYPER_API_KEY = originalFallbackKey;
	vi.restoreAllMocks();
});

describe("Charm Hyper discovery", () => {
	let model: (id: string) => Model<"openai-completions"> | undefined;
	let calls: string[];
	beforeAll(async () => {
		({ model, calls } = await discover());
	});

	test("maps the gateway row's limits, modalities and per-million tariff", () => {
		expect(calls).toEqual(["https://hyper.charm.land/v1/models"]);
		expect(model("qwen3.8-flash")).toMatchObject({
			name: "QWEN3.8-FLASH",
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			input: ["text", "image"],
			// Per-million USD passes through unscaled; a zero cache-write rate is a real price.
			cost: { input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0 },
		});
		expect(model("deepseek-v4-flash")?.input).toEqual(["text"]);
	});

	test("keeps `none` as the off switch instead of collapsing it into the lowest rung", () => {
		// `none` suppresses reasoning while `minimal` still thinks, so `none`
		// drives the disable mode and every advertised rung stays selectable.
		const withOff = model("qwen3.8-flash");
		expect(withOff?.thinking).toMatchObject({
			mode: "effort",
			efforts: ["minimal", "low", "medium", "high"],
			defaultLevel: "medium",
		});
		expect(withOff?.compat.reasoningDisableMode).toBe("none-effort");
		// A model that never advertises `none` must not send it to disable thinking.
		const withoutOff = model("deepseek-v4-flash");
		expect(withoutOff?.thinking).toMatchObject({ efforts: ["high", "xhigh"], defaultLevel: "high" });
		expect(withoutOff?.compat.reasoningDisableMode).not.toBe("none-effort");
	});

	test("never fabricates an effort ladder for a row the gateway leaves blockless", () => {
		// The gateway accepts unadvertised efforts and ignores them, so any
		// synthesized rung (including one from minimax's `m2` family ladder) is a silent no-op.
		for (const id of ["kimi-k2.5", "glm-5.1", "minimax-m2.7"]) {
			expect(model(id)?.thinking, id).toBeUndefined();
			expect(model(id)?.reasoning, id).toBe(false);
		}
	});

	test("corrects output caps and limits the gateway misreports", () => {
		// Each correction adopts a same-window peer's published value.
		expect(model("glm-5.1")?.maxTokens).toBe(20_275);
		expect(model("minimax-m2.7")?.maxTokens).toBe(26_214);
		// The lowercase id must hit the case-sensitive `classes/minimax.kdl` selector.
		expect(model("minimax-m3")).toMatchObject({ contextWindow: 1_000_000, maxTokens: 128_000 });
	});
});

describe("Charm Hyper endpoint and auth", () => {
	test("normalizes a host-only base URL onto the /v1 surface", async () => {
		const { calls, authorizations } = await discover("https://gateway.example.com/");
		expect(calls).toEqual(["https://gateway.example.com/v1/models"]);
		expect(authorizations).toEqual(["Bearer sk-hyper-test"]);
	});

	test("treats a blank configured base URL as absent across every consumer", async () => {
		// Model manager, usage probe and cache resolver must agree on the endpoint.
		expect((await discover("   ")).calls).toEqual(["https://hyper.charm.land/v1/models"]);
		expect(normalizeCharmHyperBaseUrl("   ")).toBe("https://hyper.charm.land/v1");
		expect(resolveModelCacheProviderId("charm-hyper", { baseUrl: "   " })).toBe(
			resolveModelCacheProviderId("charm-hyper", {}),
		);
	});

	test("stays out of catalog generation and reads the fallback env key", () => {
		// Enrolling would freeze one live snapshot into models.json on every regen.
		const descriptor = PROVIDER_DESCRIPTORS.find(item => item.providerId === "charm-hyper");
		if (!descriptor) throw new Error("charm-hyper descriptor missing");
		expect(isCatalogDescriptor(descriptor)).toBe(false);

		delete Bun.env.CHARM_HYPER_API_KEY;
		Bun.env.HYPER_API_KEY = "fallback-key";
		expect(getEnvApiKey("charm-hyper")).toBe("fallback-key");
		Bun.env.CHARM_HYPER_API_KEY = "primary-key";
		expect(getEnvApiKey("charm-hyper")).toBe("primary-key");
	});

	test("validates a pasted key against the credits endpoint, strips a Bearer prefix, and rejects refusals", async () => {
		expect(getOAuthProviders().find(item => item.id === "charm-hyper")?.name).toBe("Charm Hyper");
		const login = getProviderDefinition("charm-hyper")?.login;
		if (!login) throw new Error("charm-hyper login missing");

		const probed: string[] = [];
		const probeFetch: FetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
			probed.push(`${new Headers(init?.headers).get("authorization")} ${String(input)}`);
			return Response.json({ balance: 100 });
		};
		const onAuth = vi.fn();
		await expect(
			login({ onAuth, onPrompt: async () => "  Bearer sk-hyper-test  ", fetch: probeFetch }),
		).resolves.toBe("sk-hyper-test");
		expect(onAuth).toHaveBeenCalledWith({
			url: "https://hyper.charm.land/",
			instructions: "Create or copy an API key from the Charm Hyper dashboard",
		});
		// `/v1/models` is public, so probing it would accept any string as a key.
		expect(probed).toEqual(["Bearer sk-hyper-test https://hyper.charm.land/v1/credits"]);

		const unauthorizedFetch: FetchImpl = async () =>
			Response.json({ error: "authentication failed" }, { status: 401 });
		await expect(
			login({ onAuth: vi.fn(), onPrompt: async () => "sk-hyper-bogus", fetch: unauthorizedFetch }),
		).rejects.toThrow();
	});

	test("scopes the model cache to the configured endpoint, never the credential", () => {
		// The registry resolves the namespace from the raw configured value (keyless);
		// the manager from a `/v1`-suffixed one (keyed). They must agree.
		const canonical = resolveModelCacheProviderId("charm-hyper", {});
		const viaManager = charmHyperModelManagerOptions({
			baseUrl: "https://proxy.example",
			apiKey: "sk-hyper-test",
		}).cacheProviderId;
		expect(viaManager).toBe(resolveModelCacheProviderId("charm-hyper", { baseUrl: "https://proxy.example" }));
		expect(viaManager).toBe(resolveModelCacheProviderId("charm-hyper", { baseUrl: "https://proxy.example/v1/" }));
		// A self-hosted proxy publishes its own roster, so it must not read the canonical cache.
		expect(viaManager).not.toBe(canonical);
		expect(charmHyperModelManagerOptions().cacheProviderId).toBe(canonical);

		const base = { baseUrl: "https://hyper.charm.land/v1" } as const;
		const withKey = resolveModelCacheProviderId("charm-hyper", { ...base, apiKey: "sk-hyper-a" });
		expect(withKey).toBe(resolveModelCacheProviderId("charm-hyper", { ...base, apiKey: "sk-hyper-b" }));
		expect(withKey).toBe(resolveModelCacheProviderId("charm-hyper", base));
	});
});
