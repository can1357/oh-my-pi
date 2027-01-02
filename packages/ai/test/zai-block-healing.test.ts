import { afterEach, describe, expect, it } from "bun:test";
import { AuthStorage, type StoredAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { zaiRankingStrategy } from "@oh-my-pi/pi-ai/usage/zai";
import { seededAuthStore } from "./helpers/uai1";

const HOUR = 60 * 60_000;

function creditLimit(windowId: string, fraction: number): UsageLimit {
	return {
		id: `zai:credits:${windowId}`,
		label: `${windowId} credits`,
		scope: { provider: "zai", shared: true, windowId },
		window: {
			id: windowId,
			label: windowId,
			durationMs: (windowId === "1w" ? 168 : 5) * HOUR,
			resetsAt: Date.now() + (windowId === "1w" ? 96 : 4) * HOUR,
		},
		amount: { usedFraction: fraction, unit: "credits" },
		status: fraction >= 1 ? "exhausted" : "ok",
	};
}

function report(weeklyFraction: number, fetchedAt = Date.now()): UsageReport {
	return {
		provider: "zai",
		fetchedAt,
		limits: [creditLimit("5h", 0.032), creditLimit("1w", weeklyFraction)],
		metadata: { accountId: "account-1" },
	};
}

function makeStorage(
	usage: UsageReport,
	scope = "",
	type: "oauth" | "api_key" = "oauth",
	blockMs = 96 * HOUR,
): { storage: AuthStorage; blocks: Map<string, number> } {
	const row: StoredAuthCredential = {
		id: 1,
		provider: "zai",
		credential:
			type === "api_key"
				? { type, key: "zai-key", source: "login" }
				: {
						type,
						access: "zai-access",
						refresh: "zai-refresh",
						expires: Date.now() + 60 * 60_000,
						accountId: "account-1",
					},
		disabledCause: null,
	};
	const blocks = new Map([[scope, Date.now() + blockMs]]);
	const store = seededAuthStore([row], {
		getCredentialBlock: (_id, providerKey, blockScope) =>
			providerKey === `zai:${type}` ? blocks.get(blockScope) : undefined,
		upsertCredentialBlock: block => {
			blocks.set(block.blockScope, block.blockedUntilMs);
		},
		deleteCredentialBlock: (_id, providerKey, blockScope) => {
			if (providerKey === `zai:${type}`) blocks.delete(blockScope);
		},
	});
	const usageProvider: UsageProvider = { id: "zai", fetchUsage: async () => usage };
	const storage = new AuthStorage(store, {
		usageProviderResolver: provider => (provider === "zai" ? usageProvider : undefined),
		rankingStrategyResolver: provider => (provider === "zai" ? zaiRankingStrategy : undefined),
		configValueResolver: async value => value,
	});
	return { storage, blocks };
}

describe("ZAI usage-block healing", () => {
	const storages: AuthStorage[] = [];
	afterEach(() => {
		for (const storage of storages) storage.close();
		storages.length = 0;
	});

	it("recovers a previously unscoped weekly block after a healthy live usage fetch", async () => {
		const { storage, blocks } = makeStorage(report(0.013));
		storages.push(storage);
		await storage.credentials.reload();

		await storage.usage.reports();

		expect(blocks.has("")).toBe(false);
		expect(await storage.keys.get("zai", "recovered", { modelId: "glm-5.3" })).toBe("zai-access");
	});

	const preflight = (storage: AuthStorage) =>
		storage.health.model("zai", { modelId: "glm-5.3", reserveFraction: 0.1 });
	it.each(["", "credits"])("heals an exhausted account during a healthy preflight with scope %j", async scope => {
		const { storage, blocks } = makeStorage(report(0.013), scope);
		storages.push(storage);
		await storage.credentials.reload();
		expect((await preflight(storage)).accounts[0]?.state).toBe("healthy");
		expect(blocks.has(scope)).toBe(false);
		expect(await storage.keys.get("zai", "recovered", { modelId: "glm-5.3" })).toBe("zai-access");
	});

	it.each(["", "credits"])("heals a stored API key from a usage poll and a preflight with scope %j", async scope => {
		const polled = makeStorage(report(0.013), scope, "api_key");
		const preflighted = makeStorage(report(0.013), scope, "api_key");
		storages.push(polled.storage, preflighted.storage);
		await polled.storage.credentials.reload();
		await preflighted.storage.credentials.reload();

		await polled.storage.usage.reports();
		expect(polled.blocks.has(scope)).toBe(false);

		expect((await preflight(preflighted.storage)).accounts[0]?.state).toBe("healthy");
		expect(preflighted.blocks.has(scope)).toBe(false);
	});

	it.each([
		["clears a block that window can explain", 4 * HOUR, false],
		["keeps a block that outlasts it", 96 * HOUR, true],
	] as const)("given only a healthy 5-hour window, %s", async (_case, blockMs, blocked) => {
		for (const type of ["oauth", "api_key"] as const) {
			const monthlyRequests: UsageLimit = {
				...creditLimit("5h", 0.1),
				id: "zai:requests:1mo",
				window: { id: "1mo", label: "Monthly", durationMs: 720 * HOUR },
			};
			const usage = { ...report(0), limits: [creditLimit("5h", 0.5), monthlyRequests] };
			const { storage, blocks } = makeStorage(usage, "credits", type, blockMs);
			storages.push(storage);
			await storage.credentials.reload();
			await storage.usage.reports();
			expect(blocks.has("credits")).toBe(blocked);
		}
	});

	it("keeps a stored API key blocked while its credits are spent", async () => {
		const { storage, blocks } = makeStorage(report(1), "credits", "api_key");
		storages.push(storage);
		await storage.credentials.reload();
		await storage.usage.reports();
		expect(blocks.has("credits")).toBe(true);
		expect((await preflight(storage)).accounts[0]?.state).toBe("depleted");
	});

	const featureReport = (): UsageReport => ({
		...report(0.013),
		limits: [
			{
				...creditLimit("1w", 0.013),
				id: "zai:features:zread:1w",
				scope: { provider: "zai", windowId: "1w", tier: "zread", shared: false },
			},
		],
	});
	it.each([
		["exhausted credits", () => report(1)],
		["irrelevant features", featureReport],
		["stale data", () => report(0.013, Date.now() - 60 * 60_000)],
	] as const)("retains the block when the usage report gives %s", async (_case, usage) => {
		const { storage, blocks } = makeStorage(usage());
		storages.push(storage);
		await storage.credentials.reload();
		await storage.usage.reports();
		expect(blocks.has("")).toBe(true);
		expect((await preflight(storage)).accounts[0]?.state).toBe("depleted");
	});
});
