import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type AuthCredential, AuthStorage, type StoredAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai/usage";
import * as claudeUsage from "@oh-my-pi/pi-ai/usage/claude";
import { type SeededAuthStore, seededAuthStore } from "./helpers/uai1";

function oauthRow(id: number, email: string, provider = "anthropic"): StoredAuthCredential {
	const credential: AuthCredential = {
		type: "oauth",
		access: `oat-${id}`,
		refresh: `refresh-${id}`,
		expires: Date.now() + 3_600_000,
		accountId: `account-${id}`,
		email,
	};
	return { id, provider, credential, disabledCause: null };
}

function baseReport(email: string): UsageReport {
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		limits: [
			{
				id: "anthropic:5h",
				label: "Claude 5 Hour",
				scope: { provider: "anthropic", windowId: "5h", shared: true },
				window: { id: "5h", label: "5 Hour" },
				amount: { used: 10, limit: 100, usedFraction: 0.1, unit: "percent" },
				status: "ok",
			},
			{
				id: "anthropic:7d",
				label: "Claude 7 Day",
				scope: { provider: "anthropic", windowId: "7d", shared: true },
				window: { id: "7d", label: "7 Day" },
				amount: { used: 20, limit: 100, usedFraction: 0.2, unit: "percent" },
				status: "ok",
			},
		],
		metadata: { email, accountId: email },
	};
}

function withFable(
	report: UsageReport,
	usedFraction: number,
	options: { resetsAt?: number; status?: UsageLimit["status"] } = {},
): UsageReport {
	return {
		...report,
		limits: [
			...report.limits,
			{
				id: "anthropic:7d:fable",
				label: "Claude 7 Day (Fable)",
				scope: { provider: "anthropic", windowId: "7d", tier: "fable" },
				window: {
					id: "7d",
					label: "7 Day",
					...(options.resetsAt === undefined ? {} : { resetsAt: options.resetsAt }),
				},
				amount: { used: usedFraction * 100, limit: 100, usedFraction, unit: "percent" },
				status: options.status ?? (usedFraction >= 1 ? "exhausted" : "ok"),
			},
		],
	};
}

function withSharedUsage(report: UsageReport, windowId: "5h" | "7d", usedFraction: number): UsageReport {
	return {
		...report,
		limits: report.limits.map(limit =>
			limit.scope.shared === true && limit.scope.windowId === windowId
				? {
						...limit,
						amount: { used: usedFraction * 100, limit: 100, usedFraction, unit: "percent" },
						status: usedFraction >= 1 ? "exhausted" : "ok",
					}
				: limit,
		),
	};
}

describe("AuthStorage Claude Fable tier fallback", () => {
	let store: SeededAuthStore;
	let storage: AuthStorage;

	beforeEach(async () => {
		store = seededAuthStore([
			oauthRow(1, "a@example.com"),
			oauthRow(2, "b@example.com"),
			oauthRow(3, "c@example.com"),
		]);
		storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
		});
		await storage.credentials.reload();
	});

	afterEach(() => {
		storage.close();
		vi.restoreAllMocks();
	});

	const model = { modelId: "claude-fable-5" };
	const session = "session-3";
	const accounts = ["a@example.com", "b@example.com", "c@example.com"];
	const hour = 3_600_000;

	function mockReports(...reports: UsageReport[]): Record<string, UsageReport> {
		const byAccess = Object.fromEntries(reports.map((report, i) => [`oat-${i + 1}`, report]));
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async ({ credential }) => {
			return byAccess[credential.accessToken ?? ""] ?? null;
		});
		return byAccess;
	}

	type Meter = [used: number, resetOffset?: number, status?: UsageLimit["status"]];
	const full: Meter = [1, hour];
	const healthy: Meter = [0.4, hour];
	const scenarios: { name: string; meters: (Meter | undefined)[]; selected: number }[] = [
		{ name: "no tier rows", meters: [], selected: 1 },
		{ name: "full tier with a future reset", meters: [full, healthy, healthy], selected: 2 },
		{ name: "full tier without a reset", meters: [[1], full, full], selected: 1 },
		{ name: "full tier with an elapsed reset", meters: [[1, -1], full, full], selected: 1 },
		{ name: "near cap with a future reset", meters: [[0.97, hour], full, full], selected: 1 },
		{
			name: "explicit exhaustion with a future reset",
			meters: [[0.97, hour, "exhausted"], healthy, healthy],
			selected: 2,
		},
		{ name: "unconfirmed exhaustion as a ranking hint", meters: [[1], [1], [0.5]], selected: 3 },
	];

	it.each(scenarios)("routes Fable with $name", async ({ meters, selected }) => {
		const now = Date.now();
		mockReports(
			...accounts.map((email, i) => {
				const base = baseReport(email);
				const meter = meters[i];
				if (!meter) return base;
				const [used, offset, status] = meter;
				return withFable(base, used, { resetsAt: offset === undefined ? undefined : now + offset, status });
			}),
		);
		expect(await storage.keys.get("anthropic", session, model)).toBe(`oat-${selected}`);
	});

	it("rotates after a live Fable 429 when sibling Fable tier rows are unconfirmed", async () => {
		mockReports(
			withFable(baseReport("a@example.com"), 1.0),
			withFable(baseReport("b@example.com"), 1.0),
			withFable(baseReport("c@example.com"), 1.0),
		);

		const firstKey = await storage.keys.get("anthropic", session, model);
		expect(firstKey).toBe("oat-1");

		const result = await storage.limits.markReached("anthropic", session, model);
		expect(result.switched).toBe(true);

		const retryKey = await storage.keys.get("anthropic", session, model);
		expect(retryKey).not.toBe(firstKey);
		expect(["oat-2", "oat-3"]).toContain(retryKey as string);
	});

	it("keeps an organization denial blocked across model tiers and healthy usage reports", async () => {
		const now = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(now);
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async params => {
			const access = params.credential.type === "oauth" ? params.credential.accessToken : undefined;
			const email = access === "oat-1" ? "a@example.com" : access === "oat-2" ? "b@example.com" : "c@example.com";
			return withFable(baseReport(email), 0.2);
		});
		const deniedKey = await storage.keys.get("anthropic", session, model);
		expect(deniedKey).toBe("oat-1");
		await storage.limits.rotate("anthropic", session, {
			apiKey: deniedKey,
			modelId: "claude-fable-5",
			error: new ProviderHttpError("OAuth authentication is currently not allowed for this organization.", 403, {
				code: "oauth_not_allowed_for_organization",
			}),
		});

		expect(await storage.keys.get("anthropic", session, { modelId: "claude-sonnet-4-5" })).toBe("oat-2");
		vi.spyOn(Date, "now").mockReturnValue(now + 6 * 60_000);
		store.cache.clear();
		expect(await storage.keys.get("anthropic", session, model)).toBe("oat-2");
	});

	it("aborts a local usage lookup before marking the credential blocked", async () => {
		let blockUsage = false;
		const usageStarted = Promise.withResolvers<void>();
		const releaseUsage = Promise.withResolvers<UsageReport>();
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async () => {
			if (!blockUsage) return baseReport("a@example.com");
			usageStarted.resolve();
			return releaseUsage.promise;
		});

		const firstKey = await storage.keys.get("anthropic", session, model);
		store.cache.clear();
		blockUsage = true;
		const controller = new AbortController();
		const marking = storage.limits.markReached("anthropic", session, {
			modelId: "claude-fable-5",
			signal: controller.signal,
		});
		await usageStarted.promise;
		controller.abort();
		let rejection: unknown;
		const rejectedQuickly = await Promise.race([
			marking.then(
				() => false,
				error => {
					rejection = error;
					return true;
				},
			),
			Bun.sleep(50).then(() => false),
		]);
		releaseUsage.resolve(baseReport("a@example.com"));
		await marking.catch(() => {});

		expect(rejectedQuickly).toBe(true);
		expect(String(rejection)).toContain("usage fetch aborted");
		expect(await storage.keys.get("anthropic", session, model)).toBe(firstKey);
	});

	it("does not mark a credential when aborted during target resolution", async () => {
		storage.close();
		const provider = "no-usage-provider";
		store = seededAuthStore([oauthRow(1, "a@example.com", provider)]);
		storage = new AuthStorage(store);
		await storage.credentials.reload();
		const firstKey = await storage.keys.get(provider, "session-3");
		const controller = new AbortController();

		const marking = storage.limits.markReached(provider, "session-3", {
			signal: controller.signal,
		});
		controller.abort();

		await expect(marking).rejects.toThrow();
		expect(await storage.keys.get(provider, "session-3")).toBe(firstKey);
	});

	it("extends a live Fable rate-limit block to the confirmed Fable reset", async () => {
		const startNow = Date.now();
		let now = startNow;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const fableReset = startNow + 10 * 60_000;
		const reportsByAccess = mockReports(
			withFable(baseReport("a@example.com"), 1.0, { resetsAt: fableReset }),
			withFable(baseReport("b@example.com"), 0.2, { resetsAt: fableReset }),
			withFable(baseReport("c@example.com"), 0.2, { resetsAt: fableReset }),
		);

		const firstKey = await storage.keys.get("anthropic", session);
		expect(firstKey).toBe("oat-1");

		const result = await storage.limits.markReached("anthropic", session, {
			modelId: "claude-fable-5",
			retryAfterMs: 1_000,
		});
		expect(result.switched).toBe(true);

		reportsByAccess["oat-1"] = withFable(baseReport("a@example.com"), 0.2, { resetsAt: fableReset });
		store.cache.clear();
		now = startNow + 60_001;

		const retryKey = await storage.keys.get("anthropic", session, model);
		expect(retryKey).toBe("oat-2");
	});

	it("still blocks OAuth credentials with exhausted shared Anthropic limits", async () => {
		mockReports(
			withSharedUsage(withFable(baseReport("a@example.com"), 0.1), "7d", 1.0),
			withSharedUsage(withFable(baseReport("b@example.com"), 0.1), "7d", 1.0),
			withFable(baseReport("c@example.com"), 1.0),
		);

		const key = await storage.keys.get("anthropic", session, model);

		expect(key).toBe("oat-3");
	});

	it("moves only Fable requests off an account whose Fable row is inside its per-limit reserve", async () => {
		storage.close();
		store = seededAuthStore([oauthRow(1, "a@example.com"), oauthRow(2, "b@example.com")]);
		storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
			accountPolicies: [
				{
					provider: "anthropic",
					account: { email: "a@example.com" },
					priority: 10,
					reservePct: 2,
					reservePctByLimit: { "anthropic:7d:fable": 30 },
				},
				{ provider: "anthropic", account: { email: "b@example.com" }, priority: 5 },
			],
		});
		await storage.credentials.reload();
		const resetsAt = Date.now() + 3 * 24 * 3_600_000;
		const reportsByAccess: Record<string, UsageReport> = {
			"oat-1": withFable(baseReport("a@example.com"), 0.75, { resetsAt }),
			"oat-2": withFable(baseReport("b@example.com"), 0.5, { resetsAt }),
		};
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async params => {
			const access = params.credential.type === "oauth" ? params.credential.accessToken : undefined;
			return access ? (reportsByAccess[access] ?? null) : null;
		});

		// The Fable row does not meter Opus, so the higher-priority account serves it under its 2% reserve.
		expect(await storage.keys.get("anthropic", "session-1", { modelId: "claude-opus-4-8" })).toBe("oat-1");
		// 25% Fable left is inside the 30% Fable reserve: the warm pin moves to the sibling.
		expect(await storage.keys.get("anthropic", "session-1", { modelId: "claude-fable-5" })).toBe("oat-2");
	});
});
