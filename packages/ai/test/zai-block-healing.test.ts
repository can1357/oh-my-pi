import { afterEach, describe, expect, it } from "bun:test";
import { AuthStorage, type StoredAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { zaiRankingStrategy } from "@oh-my-pi/pi-ai/usage/zai";
import { seededAuthStore } from "./helpers/uai1";

function creditLimit(windowId: string, fraction: number): UsageLimit {
	return {
		id: `zai:credits:${windowId}`,
		label: `${windowId} credits`,
		scope: { provider: "zai", shared: true, windowId },
		window: { id: windowId, label: windowId, resetsAt: Date.now() + 4 * 24 * 60 * 60_000 },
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

function makeStorage(usage: UsageReport, scope = ""): { storage: AuthStorage; blocks: Map<string, number> } {
	const row: StoredAuthCredential = {
		id: 1,
		provider: "zai",
		credential: {
			type: "oauth",
			access: "zai-access",
			refresh: "zai-refresh",
			expires: Date.now() + 60 * 60_000,
			accountId: "account-1",
		},
		disabledCause: null,
	};
	const blocks = new Map([[scope, Date.now() + 4 * 24 * 60 * 60_000]]);
	const store = seededAuthStore([row], {
		getCredentialBlock: (_id, _providerKey, blockScope) => blocks.get(blockScope),
		upsertCredentialBlock: block => {
			blocks.set(block.blockScope, block.blockedUntilMs);
		},
		deleteCredentialBlock: (_id, _providerKey, blockScope) => {
			blocks.delete(blockScope);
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
