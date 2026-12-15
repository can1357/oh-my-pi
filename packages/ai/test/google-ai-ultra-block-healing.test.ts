import { afterEach, describe, expect, it } from "bun:test";
import { AuthStorage, type AuthStorageOptions, type StoredAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { googleAiUltraRankingStrategy, googleAiUltraUsageProvider } from "@oh-my-pi/pi-ai/usage/google-ai-ultra";
import { seededAuthStore } from "./helpers/uai1";

const PROVIDER = "google-ai-ultra";
const PROVIDER_KEY = `${PROVIDER}:oauth`;
const RESET_ISO = "2027-01-01T08:00:00Z";
const BLOCK_UNTIL_MS = Date.parse(RESET_ISO);

function ultraRow(id: number, email: string): StoredAuthCredential {
	return {
		id,
		provider: PROVIDER,
		credential: {
			type: "oauth",
			access: `ultra-access-${id}`,
			refresh: `ultra-refresh-${id}`,
			expires: Date.now() + 60 * 60_000,
			accountId: `sub-${id}`,
			email,
		},
		disabledCause: null,
	};
}

interface HarnessOptions {
	rows: StoredAuthCredential[];
	initialBlocks: Array<{ credentialId: number; scope: string; untilMs?: number; reconcileAfterMs?: number }>;
	fetchByToken?: Record<string, () => Response>;
	customUsageProvider?: UsageProvider;
}

function makeHarness(options: HarnessOptions) {
	const blocks = new Map<string, number>();
	const reconcileAfter = new Map<string, number>();
	for (const entry of options.initialBlocks) {
		const key = `${entry.credentialId}\0${entry.scope}`;
		blocks.set(key, entry.untilMs ?? BLOCK_UNTIL_MS);
		if (entry.reconcileAfterMs !== undefined) {
			reconcileAfter.set(key, entry.reconcileAfterMs);
		}
	}

	const store = seededAuthStore(options.rows, {
		getCredentialBlock: (credentialId, providerKey, blockScope) =>
			providerKey === PROVIDER_KEY ? blocks.get(`${credentialId}\0${blockScope}`) : undefined,
		getCredentialBlockScopes: (credentialId, providerKey) => {
			const scopes = new Map<string, number>();
			if (providerKey !== PROVIDER_KEY) return scopes;
			const prefix = `${credentialId}\0`;
			for (const [key, until] of blocks) {
				if (key.startsWith(prefix)) scopes.set(key.slice(prefix.length), until);
			}
			return scopes;
		},
		getCredentialBlockReconcileAfter: (credentialId, providerKey, blockScope) =>
			providerKey === PROVIDER_KEY ? reconcileAfter.get(`${credentialId}\0${blockScope}`) : undefined,
		upsertCredentialBlock: block => {
			if (block.providerKey === PROVIDER_KEY) {
				blocks.set(`${block.credentialId}\0${block.blockScope}`, block.blockedUntilMs);
			}
		},
		listCredentialBlocks: credentialIds => {
			const idSet = new Set(credentialIds);
			const listed = [];
			for (const [key, blockedUntilMs] of blocks) {
				const sep = key.indexOf("\0");
				const credentialId = Number(key.slice(0, sep));
				const blockScope = key.slice(sep + 1);
				if (idSet.has(credentialId)) {
					listed.push({ credentialId, providerKey: PROVIDER_KEY, blockScope, blockedUntilMs });
				}
			}
			return listed;
		},
		deleteCredentialBlock: (credentialId, providerKey, blockScope) => {
			if (providerKey === PROVIDER_KEY) {
				blocks.delete(`${credentialId}\0${blockScope}`);
				reconcileAfter.delete(`${credentialId}\0${blockScope}`);
			}
		},
	});

	let fetchCalls = 0;
	const usageFetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			fetchCalls += 1;
			const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
			const auth = headers.get("authorization") ?? "";
			const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
			const responder = options.fetchByToken?.[token];
			if (!responder) throw new Error(`unexpected token ${token}`);
			return responder();
		},
		{ preconnect: fetch.preconnect },
	) as NonNullable<AuthStorageOptions["usageFetch"]>;

	const usageProvider = options.customUsageProvider ?? googleAiUltraUsageProvider;
	const storage = new AuthStorage(store, {
		usageFetch,
		usageProviderResolver: provider => (provider === PROVIDER ? usageProvider : undefined),
		rankingStrategyResolver: provider => (provider === PROVIDER ? googleAiUltraRankingStrategy : undefined),
		configValueResolver: async value => value,
	});

	return {
		storage,
		blocks,
		fetchCalls: () => fetchCalls,
	};
}

describe("Google AI Ultra usage-block healing", () => {
	const storages: AuthStorage[] = [];

	afterEach(() => {
		for (const storage of storages) storage.close();
		storages.length = 0;
	});

	it("heals stale unscoped blocks on recovered accounts while keeping exhausted siblings blocked", async () => {
		const rows = [
			ultraRow(1, "exhausted@example.com"),
			ultraRow(2, "reset@example.com"),
			ultraRow(3, "partial@example.com"),
		];
		const { storage, blocks, fetchCalls } = makeHarness({
			rows,
			initialBlocks: [
				{ credentialId: 1, scope: "" },
				{ credentialId: 2, scope: "" },
				{ credentialId: 3, scope: "" },
			],
			fetchByToken: {
				"ultra-access-1": () => Response.json({ remainingPercentage: 0, resetTime: RESET_ISO }),
				"ultra-access-2": () => Response.json({ remainingPercentage: 100, resetTime: RESET_ISO }),
				"ultra-access-3": () => Response.json({ remainingPercentage: 0.1, resetTime: RESET_ISO }),
			},
		});
		storages.push(storage);
		await storage.credentials.reload();

		// Respects onDemandOnly: background usage polls and selection never trigger probes.
		expect(await storage.usage.reports({ provider: PROVIDER, background: true })).toEqual([]);
		expect(storage.blocks.list([1, 2, 3]).map(block => block.credentialId)).toEqual([1, 2, 3]);
		await storage.keys.get(PROVIDER, "blocked-session", { modelId: "gemini-4-neon" });
		expect(fetchCalls()).toBe(0);

		// On-demand usage refresh heals only accounts with remaining monthly allowance.
		const reports = await storage.usage.reports({ provider: PROVIDER });
		expect(reports).toHaveLength(3);
		expect(fetchCalls()).toBe(3);

		expect(blocks.has("1\0")).toBe(true);
		expect(blocks.has("2\0")).toBe(false);
		expect(blocks.has("3\0")).toBe(false);
		expect(storage.blocks.list([1, 2, 3]).map(block => block.credentialId)).toEqual([1]);

		const selected = await storage.keys.get(PROVIDER, "recovered-session", { modelId: "gemini-4-neon" });
		expect(selected).toBe("ultra-access-2");
		expect(fetchCalls()).toBe(3);
	});

	it("returns a recovered account to selection ahead of a nearly-spent sibling after on-demand refresh", async () => {
		const rows = [ultraRow(1, "recovered@example.com"), ultraRow(2, "nearly-spent@example.com")];
		const { storage, blocks, fetchCalls } = makeHarness({
			rows,
			initialBlocks: [{ credentialId: 1, scope: "" }],
			fetchByToken: {
				"ultra-access-1": () => Response.json({ remainingPercentage: 100, resetTime: RESET_ISO }),
				"ultra-access-2": () => Response.json({ remainingPercentage: 5, resetTime: RESET_ISO }),
			},
		});
		storages.push(storage);
		await storage.credentials.reload();

		// While account 1 is blocked, selection skips it without probing Google.
		expect(await storage.keys.get(PROVIDER, "before-refresh", { modelId: "gemini-4-neon" })).toBe("ultra-access-2");
		expect(fetchCalls()).toBe(0);

		// Once an on-demand refresh proves account 1 recovered, selection immediately prefers it.
		await storage.usage.reports({ provider: PROVIDER });
		expect(blocks.has("1\0")).toBe(false);
		expect(await storage.keys.get(PROVIDER, "after-refresh", { modelId: "gemini-4-neon" })).toBe("ultra-access-1");
		expect(fetchCalls()).toBe(2);
	});

	it("keeps a fresh block whose reconcileAfter window has not elapsed yet", async () => {
		const { storage, blocks } = makeHarness({
			rows: [ultraRow(1, "fresh@example.com")],
			initialBlocks: [{ credentialId: 1, scope: "", reconcileAfterMs: Date.now() + 60_000 }],
			fetchByToken: {
				"ultra-access-1": () => Response.json({ remainingPercentage: 100, resetTime: RESET_ISO }),
			},
		});
		storages.push(storage);
		await storage.credentials.reload();

		await storage.usage.reports({ provider: PROVIDER });

		expect(blocks.has("1\0")).toBe(true);
	});

	it.each(["auth", "oauth-refresh-failure", "account-policy", "oauth-org-policy", "model-policy:gemini-4-argon"])(
		"never heals protected or model-policy block scope %j",
		async protectedScope => {
			const { storage, blocks } = makeHarness({
				rows: [ultraRow(1, "policy@example.com")],
				initialBlocks: [{ credentialId: 1, scope: protectedScope }],
				fetchByToken: {
					"ultra-access-1": () => Response.json({ remainingPercentage: 100, resetTime: RESET_ISO }),
				},
			});
			storages.push(storage);
			await storage.credentials.reload();

			await storage.usage.reports({ provider: PROVIDER });

			expect(blocks.has(`1\0${protectedScope}`)).toBe(true);
		},
	);

	const monthlyLimit = (overrides: Partial<UsageLimit> = {}): UsageLimit => ({
		id: "monthly",
		label: "Monthly allowance",
		scope: { provider: PROVIDER, accountId: "sub-1", windowId: "monthly" },
		window: { id: "monthly", label: "Monthly", resetsAt: BLOCK_UNTIL_MS },
		amount: { used: 0, limit: 100, remaining: 100, usedFraction: 0, remainingFraction: 1, unit: "percent" },
		status: "ok",
		...overrides,
	});

	it.each<[string, () => UsageReport]>([
		[
			"empty limits",
			() => ({ provider: PROVIDER, fetchedAt: Date.now(), limits: [], metadata: { accountId: "sub-1" } }),
		],
		[
			"non-monthly limit",
			() => ({
				provider: PROVIDER,
				fetchedAt: Date.now(),
				limits: [monthlyLimit({ id: "daily" })],
				metadata: { accountId: "sub-1" },
			}),
		],
		[
			"model-scoped limit",
			() => ({
				provider: PROVIDER,
				fetchedAt: Date.now(),
				limits: [monthlyLimit({ scope: { provider: PROVIDER, modelId: "gemini-4-neon", windowId: "monthly" } })],
				metadata: { accountId: "sub-1" },
			}),
		],
		[
			"non-quantitative limit",
			() => ({
				provider: PROVIDER,
				fetchedAt: Date.now(),
				limits: [monthlyLimit({ amount: { unit: "percent" } })],
				metadata: { accountId: "sub-1" },
			}),
		],
		[
			"stale report",
			() => ({
				provider: PROVIDER,
				fetchedAt: Date.now() - 60 * 60_000,
				limits: [monthlyLimit()],
				metadata: { accountId: "sub-1" },
			}),
		],
	])("retains the block when the usage report has %s", async (_label, makeReport) => {
		const { storage, blocks } = makeHarness({
			rows: [ultraRow(1, "malformed@example.com")],
			initialBlocks: [{ credentialId: 1, scope: "" }],
			customUsageProvider: {
				...googleAiUltraUsageProvider,
				fetchUsage: async () => makeReport(),
			},
		});
		storages.push(storage);
		await storage.credentials.reload();

		await storage.usage.reports({ provider: PROVIDER });

		expect(blocks.has("1\0")).toBe(true);
	});
});
