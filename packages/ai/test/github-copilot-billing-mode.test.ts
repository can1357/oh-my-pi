import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { githubCopilotUsageProvider } from "@oh-my-pi/pi-ai/usage/github-copilot";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models/cache-provider-id";
import {
	discoverGitHubCopilotAccount,
	parseGitHubCopilotApiKey,
	resolveCopilotTokenBilling,
} from "@oh-my-pi/pi-catalog/wire/github-copilot";

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
const PROXY = "http://127.0.0.1:24563";

/** `copilot_internal/user` for an account with the given account-level billing flag. */
function quotaBody(tokenBasedBilling: boolean | undefined) {
	return {
		copilot_plan: "individual",
		quota_reset_date: "2026-12-01",
		...(tokenBasedBilling === undefined ? {} : { token_based_billing: tokenBasedBilling }),
		quota_snapshots: {
			premium_interactions: { entitlement: 300, remaining: 100, percent_remaining: 33, unlimited: false },
		},
	};
}

/** A GitHub API stub that counts `copilot_internal/user` calls; `internal` is its status. */
function githubFetch(tokenBasedBilling: boolean | undefined, internal = 200) {
	const calls = { internal: 0, urls: [] as string[], proxy: undefined as Bun.FetchProxyOption | undefined };
	const fetchImpl = Object.assign(
		async (input: string | URL | Request, init?: Parameters<typeof fetch>[1]) => {
			const url = String(input);
			calls.urls.push(url);
			if (!url.endsWith("/copilot_internal/user")) return Response.json({ login: "octocat" });
			calls.internal++;
			calls.proxy = (init as { proxy?: Bun.FetchProxyOption } | undefined)?.proxy;
			return internal === 200
				? Response.json(quotaBody(tokenBasedBilling))
				: new Response("nope", { status: internal });
		},
		{ preconnect: fetch.preconnect },
	);
	return { fetchImpl, calls };
}

/** A store that announces credential rewrites, which the background billing probe makes without blocking a request. */
class WatchedStore extends SqliteAuthCredentialStore {
	readonly rewritten = Promise.withResolvers<void>();

	override tryUpdateAuthCredentialIfMatches(
		...args: Parameters<SqliteAuthCredentialStore["tryUpdateAuthCredentialIfMatches"]>
	) {
		const updated = super.tryUpdateAuthCredentialIfMatches(...args);
		this.rewritten.resolve();
		return updated;
	}
}

async function storeWithLogin(access: string, tokenBasedBilling?: boolean, dbPath = ":memory:"): Promise<WatchedStore> {
	const store = new WatchedStore(new Database(dbPath));
	await store.saveOAuth("github-copilot", {
		access,
		refresh: access,
		expires: Date.now() + YEAR_MS,
		accountId: "octocat",
		...(tokenBasedBilling === undefined ? {} : { tokenBasedBilling }),
	});
	return store;
}

function storageFor(store: SqliteAuthCredentialStore, fetchImpl: typeof fetch): AuthStorage {
	return new AuthStorage(store, {
		usageProviderResolver: provider => (provider === "github-copilot" ? githubCopilotUsageProvider : undefined),
		usageFetch: fetchImpl,
	});
}

/** Runs `fn` against a reloaded storage over `store`, closing both afterwards. */
async function withStorage<T>(
	store: SqliteAuthCredentialStore,
	fetchImpl: typeof fetch,
	fn: (storage: AuthStorage) => Promise<T>,
): Promise<T> {
	const storage = storageFor(store, fetchImpl);
	try {
		await storage.credentials.reload();
		return await fn(storage);
	} finally {
		storage.close();
		store.close();
	}
}

/** The billing mode carried by the request key the auth layer resolves right now. */
async function requestBilling(storage: AuthStorage): Promise<boolean | undefined> {
	return parseGitHubCopilotApiKey((await storage.keys.get("github-copilot", "billing-session")) ?? "")
		.tokenBasedBilling;
}

async function withTempDb(fn: (dbPath: string) => Promise<void>): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-copilot-billing-"));
	try {
		await fn(path.join(dir, "auth.db"));
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

const reopen = (dbPath: string) => new SqliteAuthCredentialStore(new Database(dbPath));

describe("GitHub Copilot billing mode on the stored login", () => {
	it("records the account's billing mode from a quota fetch so request keys carry it", async () => {
		const afterQuotaFetch = async (tokenBasedBilling: boolean | undefined) =>
			withStorage(
				await storeWithLogin(`ghu_quota_${tokenBasedBilling}`),
				githubFetch(tokenBasedBilling).fetchImpl,
				async storage => {
					await storage.usage.reports();
					return requestBilling(storage);
				},
			);
		expect(await afterQuotaFetch(true)).toBe(true);
		expect(await afterQuotaFetch(false)).toBe(false);
		// GitHub omitted the flag: the mode stays unknown, so requests keep the premium estimate.
		expect(await afterQuotaFetch(undefined)).toBeUndefined();
	});

	it("keeps a learned mode across a credential store reload", async () => {
		await withTempDb(async dbPath => {
			await withStorage(
				await storeWithLogin("ghu_reload", undefined, dbPath),
				githubFetch(true).fetchImpl,
				storage => storage.usage.reports(),
			);
			const { fetchImpl, calls } = githubFetch(true);
			await withStorage(reopen(dbPath), fetchImpl, async storage => {
				expect(await requestBilling(storage)).toBe(true);
				// Already known: resolving a request key starts no probe.
				expect(calls.internal).toBe(0);
			});
		});
	});

	it("probes an older login's unknown mode once in the background and persists it", async () => {
		await withTempDb(async dbPath => {
			const store = await storeWithLogin("ghu_lazy_probe", undefined, dbPath);
			const { fetchImpl, calls } = githubFetch(true);
			await withStorage(store, fetchImpl, async storage => {
				// The request that starts the probe is not held for it.
				expect(await requestBilling(storage)).toBeUndefined();
				await store.rewritten.promise;
				expect(await requestBilling(storage)).toBe(true);
				expect(calls.internal).toBe(1);
			});
			await withStorage(reopen(dbPath), githubFetch(true).fetchImpl, async storage => {
				expect(await requestBilling(storage)).toBe(true);
			});
		});
	});

	it("serves requests through a failed probe and does not retry it", async () => {
		const { fetchImpl, calls } = githubFetch(true, 500);
		await withStorage(await storeWithLogin("ghu_probe_fails"), fetchImpl, async storage => {
			expect(await storage.keys.get("github-copilot", "billing-session")).toBeDefined();
			expect(calls.internal).toBe(1);
			expect(await requestBilling(storage)).toBeUndefined();
			expect(calls.internal).toBe(1);
		});
	});

	it("probes an older login's unknown mode through PI_PROXY_GITHUB_COPILOT", async () => {
		const previousProxy = Bun.env.PI_PROXY_GITHUB_COPILOT;
		const previousNoProxy = Bun.env.NO_PROXY;
		Bun.env.PI_PROXY_GITHUB_COPILOT = PROXY;
		// Non-empty NO_PROXY outranks no_proxy; a non-matching host leaves the probe proxied.
		Bun.env.NO_PROXY = "bypass.invalid";
		try {
			__resetProxyCache();
			const { fetchImpl, calls } = githubFetch(true);
			const store = await storeWithLogin("ghu_proxy_probe");
			await withStorage(store, fetchImpl, async storage => {
				await requestBilling(storage);
				await store.rewritten.promise;
			});
			expect(calls.urls).toEqual(["https://api.github.com/copilot_internal/user"]);
			expect(calls.proxy).toBe(PROXY);
		} finally {
			if (previousProxy === undefined) delete Bun.env.PI_PROXY_GITHUB_COPILOT;
			else Bun.env.PI_PROXY_GITHUB_COPILOT = previousProxy;
			if (previousNoProxy === undefined) delete Bun.env.NO_PROXY;
			else Bun.env.NO_PROXY = previousNoProxy;
			__resetProxyCache();
		}
	});

	it("probes a GitHub Enterprise login on its own API host, never on public github.com", async () => {
		const store = new SqliteAuthCredentialStore(new Database(":memory:"));
		await store.saveOAuth("github-copilot", {
			access: "ghu_enterprise",
			refresh: "ghu_enterprise",
			expires: Date.now() + YEAR_MS,
			accountId: "octocat",
			enterpriseUrl: "ghe.example.com",
		});
		const { fetchImpl, calls } = githubFetch(true);
		await withStorage(store, fetchImpl, storage => storage.keys.get("github-copilot", "billing-session"));
		expect(calls.urls).toEqual(["https://api.ghe.example.com/copilot_internal/user"]);
	});

	it("probes a runtime or environment token, which has no stored row, once", async () => {
		const { fetchImpl, calls } = githubFetch(true);
		await withStorage(reopen(":memory:"), fetchImpl, async storage => {
			storage.keys.setRuntime("github-copilot", "ghu_runtime_token");
			expect(await storage.keys.get("github-copilot")).toBe("ghu_runtime_token");
			await storage.keys.get("github-copilot");
			expect(calls.internal).toBe(1);
		});
	});

	it("remembers a bare token's mode from the account probe for this process", async () => {
		const apiKey = parseGitHubCopilotApiKey("ghu_env_token");
		expect(resolveCopilotTokenBilling(apiKey)).toBeUndefined();
		await discoverGitHubCopilotAccount("ghu_env_token", githubFetch(true).fetchImpl);
		expect(resolveCopilotTokenBilling(apiKey)).toBe(true);
	});

	it("keeps the model-discovery cache namespace when the mode is learned", async () => {
		const namespace = async (tokenBasedBilling: boolean | undefined) =>
			withStorage(
				await storeWithLogin("ghu_discovery", tokenBasedBilling),
				githubFetch(undefined).fetchImpl,
				async storage =>
					resolveModelCacheProviderId("github-copilot", { apiKey: await storage.keys.peek("github-copilot") }),
			);
		expect(await namespace(true)).toBe(await namespace(undefined));
	});
});
