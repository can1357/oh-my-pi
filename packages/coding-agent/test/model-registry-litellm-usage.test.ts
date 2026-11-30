import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { useRegistryFixture } from "./helpers/t-model-3";

const AMBIENT_ENV = ["LITELLM_API_KEY", "LITELLM_BASE_URL"] as const;
const gatewayAlias = (host: string, apiKey: string, discoveryType = "litellm") => ({
	api: "openai-completions",
	baseUrl: `https://${host}/v1`,
	apiKey,
	discovery: { type: discoveryType },
});

describe("ModelRegistry LiteLLM usage registration", () => {
	let probes: string[] = [];
	// Every gateway answers its user record with a spend derived from the bearer.
	const usageFetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			const bearer = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
			// Built-in providers keyed by the host's own dotenv files (e.g. `~/.env`) probe too;
			// only the models.yml gateways under test live on `.example` hosts.
			if (url.host.endsWith(".example")) probes.push(`${bearer} ${url.host}${url.pathname}`);
			if (url.pathname !== "/v2/user/info") return new Response(null, { status: 404 });
			return Response.json({ user_id: bearer, spend: bearer.length, max_budget: 100 });
		},
		{ preconnect: fetch.preconnect },
	);
	const openAuth = async (store: SqliteAuthCredentialStore) => {
		const storage = new AuthStorage(store, { usageFetch });
		await storage.credentials.reload();
		return storage;
	};
	const fx = useRegistryFixture("@omp-litellm-usage-", () =>
		openAuth(new SqliteAuthCredentialStore(new Database(":memory:"))),
	);
	const ambient = new Map<string, string | undefined>();
	let mtime = 1_700_000_000;

	beforeEach(() => {
		probes = [];
		for (const key of AMBIENT_ENV) {
			ambient.set(key, Bun.env[key]);
			delete Bun.env[key];
		}
	});
	afterEach(() => {
		for (const [key, value] of ambient) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	});

	function writeModels(providers: Record<string, unknown>): void {
		fs.writeFileSync(fx.dir.join("models.yml"), JSON.stringify({ providers }));
		mtime += 60;
		fs.utimesSync(fx.dir.join("models.yml"), mtime, mtime);
	}
	const createRegistry = (storage = fx.auth, settings = Settings.isolated()) =>
		new ModelRegistry(storage, fx.dir.join("models.yml"), { settings, cacheDbPath: fx.dir.join("models.db") });

	async function budgets(registry: ModelRegistry, storage = fx.auth): Promise<string[]> {
		const reports = await storage.usage.reports({ baseUrlResolver: id => registry.getProviderBaseUrl(id) });
		return (reports ?? []).map(report => `${report.provider} ${report.limits[0]?.amount.used}`).sort();
	}

	test("probes each LiteLLM alias with its models.yml key and endpoint, skipping disabled and non-LiteLLM providers", async () => {
		writeModels({
			"gateway-a": gatewayAlias("a.example", "key-a"),
			"gateway-off": gatewayAlias("off.example", "key-off"),
			"models-list": gatewayAlias("c.example", "key-c", "openai-models-list"),
		});
		const registry = createRegistry(fx.auth, Settings.isolated({ disabledProviders: ["gateway-off"] }));

		expect(await budgets(registry)).toEqual(["gateway-a 5"]);
		expect(probes).toEqual(["key-a a.example/v2/user/info"]);
	});

	test("a models.yml reload re-keys, adds, and removes alias usage", async () => {
		writeModels({ "gateway-a": gatewayAlias("a.example", "key-a") });
		const registry = createRegistry();
		expect(await budgets(registry)).toEqual(["gateway-a 5"]);

		writeModels({ "gateway-b": gatewayAlias("b.example", "key-b-rotated") });
		await registry.refresh("offline");
		expect(fx.auth.usage.providerFor("gateway-a")).toBeUndefined();
		probes.length = 0;
		expect(await budgets(registry)).toEqual(["gateway-b 13"]);
		expect(probes).toEqual(["key-b-rotated b.example/v2/user/info"]);
	});

	test("probes with the key inference would send, not a stale stored key", async () => {
		writeModels({ "gateway-a": gatewayAlias("a.example", "key-a") });
		await fx.auth.credentials.set("gateway-a", { type: "api_key", key: "stale-stored" });
		const registry = createRegistry();
		expect(await budgets(registry)).toEqual(["gateway-a 5"]);

		// A runtime --api-key outranks the models.yml key, for usage as for inference.
		fx.auth.keys.setRuntime("gateway-a", "runtime-key");
		await fx.auth.usage.invalidate("gateway-a");
		expect(await budgets(registry)).toEqual(["gateway-a 11"]);
		expect(probes).toEqual(["key-a a.example/v2/user/info", "runtime-key a.example/v2/user/info"]);
	});

	test("a new process reuses the persisted report instead of re-probing the gateway", async () => {
		writeModels({ "gateway-a": gatewayAlias("a.example", "key-a") });
		for (let launch = 0; launch < 2; launch++) {
			const storage = await openAuth(await SqliteAuthCredentialStore.open(fx.dir.join("agent.db")));
			try {
				expect(await budgets(createRegistry(storage), storage)).toEqual(["gateway-a 5"]);
				expect(probes).toEqual(["key-a a.example/v2/user/info"]);
			} finally {
				storage.close();
			}
		}
	});
});
