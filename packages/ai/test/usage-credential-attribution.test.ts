// #19456: quota reports need the durable row ID for the session that actually consumed quota.
import { afterEach, expect, it, vi } from "bun:test";
import { AuthStorage, type StoredAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { claudeUsageProvider } from "@oh-my-pi/pi-ai/usage/claude";
import { logger } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";
import { oauthCredential, seededAuthStore } from "./helpers/uai1";

function apiKeyRow(id: number, key: string): StoredAuthCredential {
	return { id, provider: "anthropic", credential: { type: "api_key", key }, disabledCause: null };
}

function apiReport(account: string, provider: UsageReport["provider"] = "anthropic"): UsageReport {
	return {
		provider,
		fetchedAt: Date.now(),
		metadata: { accountId: account },
		limits: [
			{
				id: `${provider}:5h:${account}`,
				label: "5 Hour",
				scope: { provider, windowId: "5h", accountId: account },
				window: { id: "5h", label: "5 Hour" },
				amount: { usedFraction: 0.42, unit: "percent" },
				status: "ok",
			},
		],
	};
}

const storages: AuthStorage[] = [];
afterEach(() => {
	for (const storage of storages.splice(0)) storage.close();
});

async function setup(
	rows: StoredAuthCredential[],
	provider: UsageReport["provider"] = "anthropic",
	usesRequestKey = false,
) {
	const probe: UsageProvider = {
		...claudeUsageProvider,
		usesRequestKey,
		supports: () => true,
		async fetchUsage({ credential }) {
			const account =
				credential.type === "api_key"
					? (credential.apiKey?.split(":", 1)[0] ?? "unknown")
					: (credential.accountId ?? "unknown");
			return apiReport(account, provider);
		},
	};
	const storage = new AuthStorage(seededAuthStore(rows), {
		usageProviderResolver: candidate => (candidate === provider ? probe : undefined),
	});
	storages.push(storage);
	await storage.credentials.reload();
	return {
		storage,
		find: async () => ((await storage.usage.reports()) ?? []).filter(report => report.provider === provider),
	};
}

it("tags every API-key report with the row id of the credential that probed it", async () => {
	const { find } = await setup([apiKeyRow(2, "account-two"), apiKeyRow(4, "account-four")]);
	const reports = await find();
	expect(reports).toHaveLength(2);
	expect(
		Object.fromEntries(reports.map(report => [report.metadata?.accountId, report.metadata?.credentialId])),
	).toEqual({ "account-two": 2, "account-four": 4 });
});

it("merges same-account API keys while keeping every contributing credentialId", async () => {
	const { find } = await setup([apiKeyRow(2, "shared:first"), apiKeyRow(4, "shared:second")]);
	const reports = await find();
	expect(reports).toHaveLength(1);
	expect(reports[0]?.metadata?.credentialIds).toEqual([2, 4]);
});

it("tags stored OAuth probes when the provider declares an env bearer but none is set", async () => {
	await withEnv({ XAI_OAUTH_TOKEN: undefined, XAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined }, async () => {
		const rows = [2, 4].map(id => ({
			id,
			provider: "xai-oauth",
			credential: oauthCredential(id, { accountId: `account-${id}` }),
			disabledCause: null,
		}));
		const { find } = await setup(rows, "xai-oauth");
		expect(
			Object.fromEntries((await find()).map(report => [report.metadata?.accountId, report.metadata?.credentialId])),
		).toEqual({ "account-2": 2, "account-4": 4 });
	});
});

it("reports the sticky row the session resolved, and nothing once an env key takes over", async () => {
	await withEnv({ ANTHROPIC_API_KEY: undefined }, async () => {
		const { storage } = await setup([apiKeyRow(2, "account-two")]);
		const session = "status-line-test-session";
		await storage.keys.get("anthropic", session);
		expect(storage.sessions.sticky?.("anthropic", session)?.credentialId).toBe(2);
		process.env.ANTHROPIC_API_KEY = "sk-env-override";
		expect(storage.sessions.sticky?.("anthropic", session)).toBeUndefined();
	});
});

it("attributes a usesRequestKey probe to the stored row the resolved key belongs to", async () => {
	const { find } = await setup([apiKeyRow(2, "account-two")], "anthropic", true);
	expect((await find()).map(report => report.metadata?.credentialId)).toEqual([2]);
});

it("contains a ranking strategy that throws on its provider's report", async () => {
	const { storage } = await setup([
		apiKeyRow(2, "account-two"),
		{ id: 4, provider: "acme-broken", credential: oauthCredential("secret"), disabledCause: null },
	]);
	const fetchUsage = vi.fn(async () => ({ provider: "acme-broken", fetchedAt: Date.now(), limits: [] }));
	const firstLimit = (report: UsageReport) => {
		const [limit] = report.limits;
		if (!limit) throw new Error("no limit for access-secret");
		return limit;
	};
	storage.usage.setProvider("acme-broken", { id: "acme-broken", fetchUsage }, undefined, {
		findWindowLimits: report => ({ primary: firstLimit(report) }),
		scopeLimits: report => [firstLimit(report)],
		healableBlockScopes: report => [{ blockScope: "", limits: [firstLimit(report)] }],
		windowDefaults: { primaryMs: 1, secondaryMs: 1 },
	});
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	try {
		for (let poll = 0; poll < 2; poll++) {
			const reports = (await storage.usage.reports()) ?? [];
			expect(reports.map(report => report.provider).sort()).toEqual(["acme-broken", "anthropic"]);
			expect(storage.usage.reportingModelIds("acme-broken", ["one", "two"], reports)).toEqual([]);
			await storage.usage.invalidate("anthropic");
		}
		// The report the strategy threw on is cached all the same.
		expect(fetchUsage).toHaveBeenCalledTimes(1);
		await storage.usage.invalidate("acme-broken");
		await storage.usage.reports();
		expect(fetchUsage).toHaveBeenCalledTimes(2);
		// One warning for each of the two hooks, however often they throw.
		expect(warn.mock.calls.filter(call => JSON.stringify(call).includes("acme-broken"))).toHaveLength(2);
		expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
	} finally {
		warn.mockRestore();
	}
});

it("skips a usage provider whose support check throws and still reports the others", async () => {
	const broken = (id: number): StoredAuthCredential => ({
		...apiKeyRow(id, `secret-${id}`),
		provider: "acme-broken",
	});
	const { storage, find } = await setup([apiKeyRow(2, "account-two"), broken(4), broken(5)]);
	storage.usage.setProvider("acme-broken", {
		id: "acme-broken",
		supports: ({ credential }) => {
			throw new Error(`unexpected ${credential.apiKey}`);
		},
		fetchUsage: async () => null,
	});
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	try {
		expect(await find()).toHaveLength(1);
		expect(await find()).toHaveLength(1);
		expect(warn.mock.calls.filter(call => JSON.stringify(call).includes("acme-broken"))).toHaveLength(1);
		expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-");
	} finally {
		warn.mockRestore();
	}
});
