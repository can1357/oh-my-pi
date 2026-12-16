import { describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import {
	AuthStorage,
	type AuthAccountPolicy,
	type OAuthCredential,
	SqliteAuthCredentialStore,
	type UsageProvider,
	type UsageReport,
	nextUsageResetAtMs,
} from "@oh-my-pi/pi-ai";
import { evaluateAccountPause } from "@oh-my-pi/pi-ai/auth-storage";
import { ConfigurationError, MissingApiKeyError } from "@oh-my-pi/pi-ai/error";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import { TempDir } from "@oh-my-pi/pi-utils";

function oauth(email: string, access: string, accountId = email): OAuthCredential {
	return {
		type: "oauth",
		access,
		refresh: `refresh-${accountId}`,
		expires: Date.now() + 3_600_000,
		email,
		accountId,
	};
}

function makeReport(
	email: string,
	usedFraction: number,
	options: { resetsAt?: number; status?: "ok" | "exhausted"; spendOnly?: boolean } = {},
): UsageReport {
	const resetsAt = options.resetsAt ?? Date.now() + 2 * 3_600_000;
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		metadata: {
			email,
			accountId: email,
			...(options.spendOnly ? { spendOnly: true } : {}),
		},
		limits: [
			{
				id: "anthropic:7d",
				label: "Claude 7 Day",
				scope: { provider: "anthropic", shared: true, windowId: "7d", accountId: email },
				window: { id: "7d", label: "7 Day", durationMs: 7 * 86_400_000, resetsAt },
				amount: { unit: "percent", usedFraction },
				status: options.status ?? (usedFraction >= 1 ? "exhausted" : "ok"),
			},
		],
	};
}

function mockUsageProvider(reportsByEmail: Record<string, UsageReport>): UsageProvider {
	return {
		id: "anthropic",
		supports: () => true,
		fetchUsage: async params => {
			const email = params.credential.email;
			return email ? (reportsByEmail[email] ?? null) : null;
		},
	};
}

describe("AuthStorage account pauses and hard policy conditions", () => {
	it("skips a paused OAuth account without disabling its credential row and propagates across connections", async () => {
		using dir = TempDir.createSync("omp-auth-pauses-");
		const dbPath = dir.join("agent.db");
		const writer = await AuthStorage.create(dbPath);
		const reader = await AuthStorage.create(dbPath);
		try {
			await writer.credentials.set("anthropic", [
				oauth("account-a@example.com", "token-a", "acct-a"),
				oauth("account-b@example.com", "token-b", "acct-b"),
			]);
			await reader.credentials.reload();

			const entries = writer.credentials.snapshot().credentials;
			const rowA = entries.find(
				e => e.credential.type === "oauth" && e.credential.email === "account-a@example.com",
			)!;
			expect(rowA).toBeDefined();

			// Pin reader session to account-a before pausing it from another connection.
			expect(reader.sessions.pin("anthropic", "sess-1", rowA.id)).toBe(true);
			expect(await reader.keys.get("anthropic", "sess-1")).toBe("token-a");

			// Pause account-a from writer; reader detects the SQLite change via auth_change_revision.
			writer.pauses.set({
				credentialId: rowA.id,
				startsAtMs: 0,
				untilMs: null,
				reason: "paused for maintenance",
			});

			// The credential stays active in the store (not tombstoned) so usage probes and refresh keep working.
			expect(await writer.credentials.listDisabled("anthropic")).toHaveLength(0);
			expect(writer.credentials.list("anthropic")).toHaveLength(2);

			// Reader immediately routes away from the paused account, even though sess-1 was explicitly pinned to it.
			expect(await reader.keys.get("anthropic", "sess-1")).toBe("token-b");

			// Resuming restores account-a without re-login (sess-1 stays warm on account-b; a session pinned to account-a uses it immediately).
			expect(writer.pauses.clear(rowA.id)).toBe(true);
			expect(reader.sessions.pin("anthropic", "sess-2", rowA.id)).toBe(true);
			expect(await reader.keys.get("anthropic", "sess-2")).toBe("token-a");
		} finally {
			writer.close();
			reader.close();
		}
	});

	it("honors scheduled startsAtMs and auto-resuming untilMs without a background timer", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			await auth.credentials.set("anthropic", [oauth("account-a@example.com", "token-a", "acct-a")]);
			const row = auth.credentials.snapshot().credentials[0]!;

			// Scheduled in the future: still eligible now.
			auth.pauses.set({
				credentialId: row.id,
				startsAtMs: Date.now() + 60_000,
				untilMs: null,
				reason: "scheduled pause",
			});
			expect(await auth.keys.get("anthropic", "sess-future")).toBe("token-a");

			// Already expired untilMs: auto-resumed immediately.
			auth.pauses.set({
				credentialId: row.id,
				startsAtMs: 0,
				untilMs: Date.now() - 1_000,
				reason: "expired pause",
			});
			expect(await auth.keys.get("anthropic", "sess-expired")).toBe("token-a");
			expect(auth.pauses.cleanExpired(Date.now())).toBe(1);
			expect(auth.pauses.get(row.id)).toBeUndefined();
		} finally {
			auth.close();
		}
	});

	it("fails closed with MissingApiKeyError when every account in the pool is paused", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			await auth.credentials.set("anthropic", [oauth("account-a@example.com", "token-a", "acct-a")]);
			const row = auth.credentials.snapshot().credentials[0]!;
			const untilMs = Date.now() + 3_600_000;
			auth.pauses.set({
				credentialId: row.id,
				startsAtMs: 0,
				untilMs,
				reason: "waiting for weekly reset",
			});

			await expect(auth.keys.get("anthropic", "sess-closed")).rejects.toThrow(MissingApiKeyError);
			await expect(auth.keys.get("anthropic", "sess-closed")).rejects.toThrow(
				/All anthropic accounts are paused: account-a@example\.com \(waiting for weekly reset, resumes at /,
			);
		} finally {
			auth.close();
		}
	});

	it("hard-skips accounts when allowExtraUsage is false and included quota is exhausted, even on last-resort", async () => {
		const policies: AuthAccountPolicy[] = [
			{
				provider: "anthropic",
				account: { email: "account-a@example.com" },
				allowExtraUsage: false,
			},
		];
		const auth = await AuthStorage.create(":memory:", { accountPolicies: policies });
		try {
			const credA = oauth("account-a@example.com", "token-a", "account-a@example.com");
			const credB = oauth("account-b@example.com", "token-b", "account-b@example.com");
			await auth.credentials.set("anthropic", [credA, credB]);

			const reports: Record<string, UsageReport> = {
				"account-a@example.com": makeReport("account-a@example.com", 1.0, { status: "exhausted" }),
				"account-b@example.com": makeReport("account-b@example.com", 0.25, { status: "ok" }),
			};
			auth.usage.setProvider("anthropic", mockUsageProvider(reports));
			await auth.usage.reports({ provider: "anthropic" });

			// With a healthy sibling, routes to account-b.
			expect(await auth.keys.get("anthropic", "sess-1", { modelId: "claude-sonnet-4-5" })).toBe("token-b");

			// With only account-a in the pool and 100% included quota used, fails closed instead of spilling into extra usage.
			await auth.credentials.set("anthropic", [credA]);
			await auth.usage.reports({ provider: "anthropic" });
			await expect(auth.keys.get("anthropic", "sess-2", { modelId: "claude-sonnet-4-5" })).rejects.toThrow(
				/All anthropic accounts are paused: account-a@example\.com \(included quota exhausted \(allowExtraUsage is false\)/,
			);
		} finally {
			auth.close();
		}
	});

	it("hard-skips accounts below hardReservePct even on a lone account, while soft reservePct falls through", async () => {
		const hardAuth = await AuthStorage.create(":memory:", {
			accountPolicies: [
				{
					provider: "anthropic",
					account: { email: "account-a@example.com" },
					hardReservePct: 20,
				},
			],
		});
		const softAuth = await AuthStorage.create(":memory:", {
			accountPolicies: [
				{
					provider: "anthropic",
					account: { email: "account-a@example.com" },
					reservePct: 20,
				},
			],
		});
		try {
			const cred = oauth("account-a@example.com", "token-a", "account-a@example.com");
			const reportAt15PctLeft = makeReport("account-a@example.com", 0.85, { status: "ok" });

			await hardAuth.credentials.set("anthropic", [cred]);
			hardAuth.usage.setProvider("anthropic", mockUsageProvider({ "account-a@example.com": reportAt15PctLeft }));
			await hardAuth.usage.reports({ provider: "anthropic" });

			await softAuth.credentials.set("anthropic", [cred]);
			softAuth.usage.setProvider("anthropic", mockUsageProvider({ "account-a@example.com": reportAt15PctLeft }));
			await softAuth.usage.reports({ provider: "anthropic" });

			// Hard reserve refuses the lone account at 15% remaining.
			await expect(hardAuth.keys.get("anthropic", "sess-hard", { modelId: "claude-sonnet-4-5" })).rejects.toThrow(
				/hardReservePct \(20%\)/,
			);
			// Soft reserve still allows the lone account as last resort.
			expect(await softAuth.keys.get("anthropic", "sess-soft", { modelId: "claude-sonnet-4-5" })).toBe("token-a");
		} finally {
			hardAuth.close();
			softAuth.close();
		}
	});

	it("validates hardReservePct and allowExtraUsage configuration", async () => {
		expect(
			() =>
				new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
					accountPolicies: [{ provider: "anthropic", account: { email: "a@example.com" }, hardReservePct: 120 }],
				}),
		).toThrow(ConfigurationError);

		expect(
			() =>
				new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
					accountPolicies: [
						{
							provider: "anthropic",
							account: { email: "a@example.com" },
							hardReservePct: 30,
							reclaimAbovePct: 25,
						},
					],
				}),
		).toThrow(ConfigurationError);

		const auth = await AuthStorage.create(":memory:", {
			accountPolicies: [
				{
					provider: "custom-no-usage",
					account: { email: "a@example.com" },
					allowExtraUsage: false,
				},
			],
		});
		try {
			await auth.credentials.set("custom-no-usage", [oauth("a@example.com", "tok")]);
			await expect(auth.keys.get("custom-no-usage", "sess-1")).rejects.toThrow(
				/allowExtraUsage requires a usage provider for custom-no-usage/,
			);
		} finally {
			auth.close();
		}
	});

	it("pauses via belowRemainingPct only when remaining quota drops to or below the threshold and auto-resumes on reset", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			const cred = oauth("account-a@example.com", "token-a", "account-a@example.com");
			await auth.credentials.set("anthropic", [cred]);
			const row = auth.credentials.snapshot().credentials[0]!;
			auth.pauses.set({
				credentialId: row.id,
				startsAtMs: 0,
				untilMs: null,
				belowRemainingPct: 25,
				reason: "keep 25% buffer",
			});

			// Above threshold (40% remaining): eligible.
			const reports: Record<string, UsageReport> = {
				"account-a@example.com": makeReport("account-a@example.com", 0.6, { status: "ok" }),
			};
			auth.usage.setProvider("anthropic", mockUsageProvider(reports));
			await auth.usage.reports({ provider: "anthropic" });
			expect(await auth.keys.get("anthropic", "sess-above", { modelId: "claude-sonnet-4-5" })).toBe("token-a");

			// At/below threshold (20% remaining <= 25%): fails closed instead of routing.
			reports["account-a@example.com"] = makeReport("account-a@example.com", 0.8, { status: "ok" });
			await auth.usage.invalidate("anthropic");
			await auth.usage.reports({ provider: "anthropic" });
			await expect(auth.keys.get("anthropic", "sess-below", { modelId: "claude-sonnet-4-5" })).rejects.toThrow(
				/keep 25% buffer \(remaining 20\.0% <= 25%\)/,
			);

			// After reset (100% remaining): automatically eligible again without clearing the guard.
			reports["account-a@example.com"] = makeReport("account-a@example.com", 0, { status: "ok" });
			await auth.usage.invalidate("anthropic");
			await auth.usage.reports({ provider: "anthropic" });
			expect(await auth.keys.get("anthropic", "sess-reset", { modelId: "claude-sonnet-4-5" })).toBe("token-a");
		} finally {
			auth.close();
		}
	});

	it("skips paused API key credentials during API key selection", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			await auth.credentials.set("openai", [
				{ type: "api_key", key: "key-1" },
				{ type: "api_key", key: "key-2" },
			]);
			const row1 = auth.credentials
				.snapshot()
				.credentials.find(e => e.credential.type === "api_key" && e.credential.key === "key-1")!;
			auth.pauses.set({
				credentialId: row1.id,
				startsAtMs: 0,
				untilMs: null,
				reason: "paused key",
			});
			expect(await auth.keys.get("openai", "sess-1")).toBe("key-2");
		} finally {
			auth.close();
		}
	});

	it("honors belowRemainingPct threshold pauses on API key providers (single and multi-key)", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			await auth.credentials.set("synthetic", [{ type: "api_key", key: "syn-key-1" }]);
			const row1 = auth.credentials.snapshot().credentials[0]!;
			auth.pauses.set({
				credentialId: row1.id,
				startsAtMs: 0,
				untilMs: null,
				belowRemainingPct: 20,
				reason: "protect synthetic quota",
			});

			const usedByKey: Record<string, number> = { "syn-key-1": 0.5, "syn-key-2": 0.1 };
			auth.usage.setProvider("synthetic", {
				id: "synthetic",
				supports: () => true,
				fetchUsage: async params => {
					const key = params.credential.apiKey;
					if (!key || usedByKey[key] === undefined) return null;
					return {
						provider: "synthetic",
						fetchedAt: Date.now(),
						limits: [
							{
								id: "synthetic:5h",
								label: "5h",
								scope: { provider: "synthetic", shared: true, windowId: "5h" },
								window: { id: "5h", label: "5h", durationMs: 5 * 3_600_000, resetsAt: Date.now() + 3_600_000 },
								amount: { unit: "percent", usedFraction: usedByKey[key]! },
								status: usedByKey[key]! >= 1 ? "exhausted" : "ok",
							},
						],
					};
				},
			});

			// 50% remaining > 20% threshold: single key still serves.
			await auth.usage.reports({ provider: "synthetic" });
			expect(await auth.keys.get("synthetic", "sess-single-ok")).toBe("syn-key-1");

			// 10% remaining <= 20% threshold: single key is paused -> returns undefined.
			usedByKey["syn-key-1"] = 0.9;
			await auth.usage.invalidate("synthetic");
			await auth.usage.reports({ provider: "synthetic" });
			expect(await auth.keys.get("synthetic", "sess-single-paused")).toBeUndefined();

			// Multi-key pool: routes to the unpaused sibling key instead of falling back to the paused key.
			await auth.credentials.set("synthetic", [
				{ type: "api_key", key: "syn-key-1" },
				{ type: "api_key", key: "syn-key-2" },
			]);
			const updatedRow1 = auth.credentials
				.snapshot()
				.credentials.find(e => e.credential.type === "api_key" && e.credential.key === "syn-key-1")!;
			auth.pauses.set({
				credentialId: updatedRow1.id,
				startsAtMs: 0,
				untilMs: null,
				belowRemainingPct: 20,
				reason: "protect synthetic quota",
			});
			await auth.usage.invalidate("synthetic");
			await auth.usage.reports({ provider: "synthetic" });
			expect(await auth.keys.get("synthetic", "sess-multi")).toBe("syn-key-2");
		} finally {
			auth.close();
		}
	});

	it("falls back to unpaused API keys when all OAuth accounts are paused, and throws only when no fallback exists", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			await auth.credentials.set("anthropic", [
				oauth("account-a@example.com", "oauth-token-a", "acct-a"),
				{ type: "api_key", key: "sk-ant-fallback-key" },
			]);
			const oauthRow = auth.credentials.snapshot().credentials.find(e => e.credential.type === "oauth")!;
			auth.pauses.set({
				credentialId: oauthRow.id,
				startsAtMs: 0,
				untilMs: null,
				reason: "paused oauth",
			});

			// Unpaused stored API key still serves via KeyCascade fallback.
			expect(await auth.keys.get("anthropic", "sess-fallback")).toBe("sk-ant-fallback-key");

			// Pause the stored API key as well (and ensure no env key) -> surfaces the OAuth pause error.
			const apiKeyRow = auth.credentials.snapshot().credentials.find(e => e.credential.type === "api_key")!;
			auth.pauses.set({
				credentialId: apiKeyRow.id,
				startsAtMs: 0,
				untilMs: null,
				reason: "paused api key",
			});
			const prevEnv = process.env.ANTHROPIC_API_KEY;
			delete process.env.ANTHROPIC_API_KEY;
			try {
				await expect(auth.keys.get("anthropic", "sess-none")).rejects.toThrow(/All anthropic accounts are paused/);
			} finally {
				if (prevEnv !== undefined) process.env.ANTHROPIC_API_KEY = prevEnv;
			}
		} finally {
			auth.close();
		}
	});

	it("does not report all accounts paused when a non-paused sibling failed for another reason", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			const pausedAccount = oauth("account-a@example.com", "token-a", "acct-a");
			// Account B is unpaused, expired, and has an empty refresh token so preflight fails for non-pause reasons.
			const deadAccount: OAuthCredential = {
				type: "oauth",
				access: "expired-token-b",
				refresh: "",
				expires: Date.now() - 60_000,
				email: "account-b@example.com",
				accountId: "acct-b",
			};
			await auth.credentials.set("anthropic", [pausedAccount, deadAccount]);
			const rowA = auth.credentials
				.snapshot()
				.credentials.find(e => e.credential.type === "oauth" && e.credential.email === "account-a@example.com")!;
			auth.pauses.set({
				credentialId: rowA.id,
				startsAtMs: 0,
				untilMs: null,
				reason: "paused A only",
			});
			const prevEnv = process.env.ANTHROPIC_API_KEY;
			delete process.env.ANTHROPIC_API_KEY;
			try {
				let caught: unknown;
				try {
					const resolved = await auth.keys.get("anthropic", "sess-partial");
					expect(resolved).toBeUndefined();
				} catch (error) {
					caught = error;
				}
				if (caught !== undefined) {
					expect(String(caught)).not.toContain("All anthropic accounts are paused");
				}
			} finally {
				if (prevEnv !== undefined) process.env.ANTHROPIC_API_KEY = prevEnv;
			}
		} finally {
			auth.close();
		}
	});

	it("preserves target-only oauth.accessById for management operations on paused and allowExtraUsage=false accounts", async () => {
		const policies: AuthAccountPolicy[] = [
			{
				provider: "anthropic",
				account: { email: "account-a@example.com" },
				allowExtraUsage: false,
			},
		];
		const auth = await AuthStorage.create(":memory:", { accountPolicies: policies });
		try {
			await auth.credentials.set("anthropic", [oauth("account-a@example.com", "token-a", "account-a@example.com")]);
			const rowA = auth.credentials.snapshot().credentials[0]!;
			auth.usage.setProvider(
				"anthropic",
				mockUsageProvider({
					"account-a@example.com": makeReport("account-a@example.com", 1, { status: "exhausted" }),
				}),
			);
			await auth.usage.reports({ provider: "anthropic" });

			// Normal routing rejects exhausted allowExtraUsage: false account.
			const prevEnv = process.env.ANTHROPIC_API_KEY;
			delete process.env.ANTHROPIC_API_KEY;
			try {
				await expect(auth.keys.get("anthropic", "sess-routed", { modelId: "claude-sonnet-4-5" })).rejects.toThrow(
					/allowExtraUsage is false/,
				);
			} finally {
				if (prevEnv !== undefined) process.env.ANTHROPIC_API_KEY = prevEnv;
			}

			// Target-only management access still succeeds so reset-credit listing/redemption can recover the account.
			const byIdExhausted = await auth.oauth.accessById("anthropic", rowA.id);
			expect(byIdExhausted?.ok).toBe(true);
			if (byIdExhausted?.ok) expect(byIdExhausted.accessToken).toBe("token-a");

			// Also succeeds while manually paused.
			auth.pauses.set({
				credentialId: rowA.id,
				startsAtMs: 0,
				untilMs: null,
				reason: "manual pause",
			});
			const byIdPaused = await auth.oauth.accessById("anthropic", rowA.id);
			expect(byIdPaused?.ok).toBe(true);
			if (byIdPaused?.ok) expect(byIdPaused.accessToken).toBe("token-a");
		} finally {
			auth.close();
		}
	});

	it("nextUsageResetAtMs picks the earliest future window when unexhausted and the exhausted window when exhausted", () => {
		const nowMs = Date.now();
		const fiveHourReset = nowMs + 2 * 3_600_000;
		const sevenDayReset = nowMs + 4 * 86_400_000;
		const multiWindowOk = [
			{
				id: "anthropic:5h",
				label: "5h",
				scope: { provider: "anthropic", shared: true, windowId: "5h" },
				window: { id: "5h", label: "5h", durationMs: 5 * 3_600_000, resetsAt: fiveHourReset },
				amount: { unit: "percent" as const, usedFraction: 0.7 },
				status: "ok" as const,
			},
			{
				id: "anthropic:7d",
				label: "7d",
				scope: { provider: "anthropic", shared: true, windowId: "7d" },
				window: { id: "7d", label: "7d", durationMs: 7 * 86_400_000, resetsAt: sevenDayReset },
				amount: { unit: "percent" as const, usedFraction: 0.4 },
				status: "ok" as const,
			},
		];
		expect(nextUsageResetAtMs(multiWindowOk, nowMs)).toBe(fiveHourReset);

		const multiWindowWeeklyExhausted = [
			multiWindowOk[0]!,
			{
				...multiWindowOk[1]!,
				amount: { unit: "percent" as const, usedFraction: 1 },
				status: "exhausted" as const,
			},
		];
		expect(nextUsageResetAtMs(multiWindowWeeklyExhausted, nowMs)).toBe(sevenDayReset);

		// Credit-funded Codex accounts label a spent 100% allowance `warning` because
		// paid credits still allow overage. Auto-resume and no-extra-usage must still
		// target the spent weekly window reset rather than an earlier unspent 5h reset.
		const multiWindowCreditOverage = [
			{
				id: "openai-codex:primary",
				label: "5h",
				scope: { provider: "openai-codex", shared: true, windowId: "5h" },
				window: { id: "5h", label: "5h", durationMs: 5 * 3_600_000, resetsAt: fiveHourReset },
				amount: { unit: "percent" as const, usedFraction: 0.2 },
				status: "ok" as const,
			},
			{
				id: "openai-codex:secondary",
				label: "7d",
				scope: { provider: "openai-codex", shared: true, windowId: "7d" },
				window: { id: "7d", label: "7d", durationMs: 7 * 86_400_000, resetsAt: sevenDayReset },
				amount: { unit: "percent" as const, usedFraction: 1 },
				status: "warning" as const,
			},
		];
		expect(nextUsageResetAtMs(multiWindowCreditOverage, nowMs)).toBe(sevenDayReset);
		const creditVerdict = evaluateAccountPause({
			policy: { provider: "openai-codex", account: { email: "codex@example.com" }, allowExtraUsage: false },
			usage: {
				provider: "openai-codex",
				fetchedAt: nowMs,
				limits: multiWindowCreditOverage,
				metadata: { email: "codex@example.com" },
			},
			rankingContext: {},
			nowMs,
		});
		expect(creditVerdict?.kind).toBe("no-extra-usage");
		expect(creditVerdict?.untilMs).toBe(sevenDayReset);

		// Non-renewing grant expirations (resetLabel: "expires", e.g. Kiro bonus/add-on grants)
		// must be excluded so --until reset targets the replenishing monthly reset, not a 30d grant expiry.
		const monthlyReset = nowMs + 86_400_000;
		const grantExpiry = nowMs + 30 * 86_400_000;
		const kiroWithSpentGrant = [
			{
				id: "kiro:credits",
				label: "Kiro Pro credits",
				scope: { provider: "kiro", shared: true, windowId: "monthly" },
				window: { id: "monthly", label: "Monthly", durationMs: 30 * 86_400_000, resetsAt: monthlyReset },
				amount: { used: 100, limit: 100, remaining: 0, usedFraction: 1, unit: "credits" as const },
				status: "exhausted" as const,
			},
			{
				id: "kiro:bonus:0",
				label: "Bonus credits",
				scope: { provider: "kiro", shared: true, windowId: "bonus-0" },
				window: { id: "bonus-0", label: "Bonus", resetLabel: "expires", resetsAt: grantExpiry },
				amount: { used: 50, limit: 50, remaining: 0, usedFraction: 1, unit: "credits" as const },
				status: "exhausted" as const,
			},
		];
		expect(nextUsageResetAtMs(kiroWithSpentGrant, nowMs)).toBe(monthlyReset);

		// Even when unspent, an earlier grant expiration must not win over the replenishing monthly reset.
		const earlierGrantExpiry = nowMs + 3_600_000;
		const kiroUnspentWithExpiringGrant = [
			{
				...kiroWithSpentGrant[0]!,
				amount: { used: 20, limit: 100, remaining: 80, usedFraction: 0.2, unit: "credits" as const },
				status: "ok" as const,
			},
			{
				...kiroWithSpentGrant[1]!,
				window: { id: "bonus-0", label: "Bonus", resetLabel: "expires", resetsAt: earlierGrantExpiry },
				amount: { used: 10, limit: 50, remaining: 40, usedFraction: 0.2, unit: "credits" as const },
				status: "ok" as const,
			},
		];
		expect(nextUsageResetAtMs(kiroUnspentWithExpiringGrant, nowMs)).toBe(monthlyReset);
	});

	it("excludes paused accounts from CredentialHealth.model() so usageAwareFallback sees reserve/depleted state", async () => {
		const prevApiKey = process.env.ANTHROPIC_API_KEY;
		const prevOAuthToken = process.env.ANTHROPIC_OAUTH_TOKEN;
		delete process.env.ANTHROPIC_API_KEY;
		delete process.env.ANTHROPIC_OAUTH_TOKEN;
		const auth = await AuthStorage.create(":memory:");
		try {
			const credA = oauth("account-a@example.com", "token-a", "account-a@example.com");
			const credB = oauth("account-b@example.com", "token-b", "account-b@example.com");
			await auth.credentials.set("anthropic", [credA, credB]);
			const rows = auth.credentials.snapshot().credentials;
			const rowA = rows.find(e => e.credential.type === "oauth" && e.credential.email === "account-a@example.com")!;
			const rowB = rows.find(e => e.credential.type === "oauth" && e.credential.email === "account-b@example.com")!;

			// Account A is healthy (80% remaining), Account B is inside the 20% reserve (10% remaining).
			const reports: Record<string, UsageReport> = {
				"account-a@example.com": makeReport("account-a@example.com", 0.2, { status: "ok" }),
				"account-b@example.com": makeReport("account-b@example.com", 0.9, { status: "ok" }),
			};
			auth.usage.setProvider("anthropic", mockUsageProvider(reports));
			await auth.usage.reports({ provider: "anthropic" });

			// Unpaused: healthy account A makes the model healthy.
			const beforePause = await auth.health.model("anthropic", {
				modelId: "claude-sonnet-4-5",
				reserveFraction: 0.2,
			});
			expect(beforePause.state).toBe("healthy");

			// Pausing healthy account A leaves only account B (in reserve) -> model health is "reserve".
			auth.pauses.set({
				credentialId: rowA.id,
				startsAtMs: 0,
				untilMs: null,
				reason: "paused healthy account",
			});
			const afterPauseA = await auth.health.model("anthropic", {
				modelId: "claude-sonnet-4-5",
				reserveFraction: 0.2,
			});
			expect(afterPauseA.state).toBe("reserve");
			expect(afterPauseA.accounts.map(a => a.credentialId)).toEqual([rowB.id]);

			// Pausing account B as well leaves no eligible account -> "depleted".
			auth.pauses.set({
				credentialId: rowB.id,
				startsAtMs: 0,
				untilMs: null,
				reason: "paused reserve account",
			});
			const afterPauseAll = await auth.health.model("anthropic", {
				modelId: "claude-sonnet-4-5",
				reserveFraction: 0.2,
			});
			expect(afterPauseAll.state).toBe("depleted");

			// Threshold pause (--below 30) on account A at 20% remaining marks A depleted, leaving B in reserve.
			auth.pauses.clear(rowB.id);
			auth.pauses.set({
				credentialId: rowA.id,
				startsAtMs: 0,
				untilMs: null,
				belowRemainingPct: 30,
				reason: "keep 30% buffer",
			});
			reports["account-a@example.com"] = makeReport("account-a@example.com", 0.8, { status: "ok" });
			await auth.usage.invalidate("anthropic");
			await auth.usage.reports({ provider: "anthropic" });
			const afterThreshold = await auth.health.model("anthropic", {
				modelId: "claude-sonnet-4-5",
				reserveFraction: 0.2,
			});
			expect(afterThreshold.state).toBe("reserve");
			expect(afterThreshold.accounts.find(a => a.credentialId === rowA.id)?.state).toBe("depleted");
		} finally {
			auth.close();
			if (prevApiKey !== undefined) process.env.ANTHROPIC_API_KEY = prevApiKey;
			else delete process.env.ANTHROPIC_API_KEY;
			if (prevOAuthToken !== undefined) process.env.ANTHROPIC_OAUTH_TOKEN = prevOAuthToken;
			else delete process.env.ANTHROPIC_OAUTH_TOKEN;
		}
	});

	it("accounts for API-key and env fallbacks in CredentialHealth.model() when every OAuth account is paused", async () => {
		const prevApiKey = process.env.ANTHROPIC_API_KEY;
		const prevOAuthToken = process.env.ANTHROPIC_OAUTH_TOKEN;
		delete process.env.ANTHROPIC_API_KEY;
		delete process.env.ANTHROPIC_OAUTH_TOKEN;
		const auth = await AuthStorage.create(":memory:");
		try {
			const credA = oauth("account-a@example.com", "token-a", "account-a@example.com");
			await auth.credentials.set("anthropic", [
				credA,
				{ type: "api_key", key: "sk-ant-login-key", source: "login" },
			]);
			const rows = auth.credentials.snapshot().credentials;
			const oauthRow = rows.find(e => e.credential.type === "oauth")!;
			const loginKeyRow = rows.find(e => e.credential.type === "api_key")!;

			const reports: Record<string, UsageReport> = {
				"account-a@example.com": makeReport("account-a@example.com", 0.2, { status: "ok" }),
			};
			auth.usage.setProvider("anthropic", mockUsageProvider(reports));
			await auth.usage.reports({ provider: "anthropic" });

			// Pause the only OAuth account: unrestricted sessions fall back to the login API key
			// (health is "unknown", not "depleted"), while restricted sessions remain "depleted".
			auth.pauses.set({
				credentialId: oauthRow.id,
				startsAtMs: 0,
				untilMs: null,
				reason: "paused oauth",
			});
			const unrestricted = await auth.health.model("anthropic", {
				modelId: "claude-sonnet-4-5",
				reserveFraction: 0.2,
			});
			expect(unrestricted.state).toBe("unknown");

			auth.sessions.restrict("anthropic", "restricted-session", ["account:account-a@example.com"]);
			const restricted = await auth.health.model("anthropic", {
				modelId: "claude-sonnet-4-5",
				sessionId: "restricted-session",
				reserveFraction: 0.2,
			});
			expect(restricted.state).toBe("depleted");

			// Pausing the login API key too leaves no fallback -> "depleted".
			auth.pauses.set({
				credentialId: loginKeyRow.id,
				startsAtMs: 0,
				untilMs: null,
				reason: "paused login api key",
			});
			const allPaused = await auth.health.model("anthropic", {
				modelId: "claude-sonnet-4-5",
				reserveFraction: 0.2,
			});
			expect(allPaused.state).toBe("depleted");

			// An env fallback unblocks unrestricted sessions, but still keeps restricted sessions depleted.
			process.env.ANTHROPIC_API_KEY = "sk-ant-env-fallback";
			const withEnv = await auth.health.model("anthropic", {
				modelId: "claude-sonnet-4-5",
				reserveFraction: 0.2,
			});
			expect(withEnv.state).toBe("unknown");
			const restrictedWithEnv = await auth.health.model("anthropic", {
				modelId: "claude-sonnet-4-5",
				sessionId: "restricted-session",
				reserveFraction: 0.2,
			});
			expect(restrictedWithEnv.state).toBe("depleted");

			// Unpausing OAuth when its quota is exhausted (not paused) still reports "depleted"
			// because KeyCascade stays in the OAuth stratum rather than falling back to API keys.
			delete process.env.ANTHROPIC_API_KEY;
			auth.pauses.clear(oauthRow.id);
			auth.pauses.clear(loginKeyRow.id);
			reports["account-a@example.com"] = makeReport("account-a@example.com", 1, { status: "exhausted" });
			await auth.usage.invalidate("anthropic");
			await auth.usage.reports({ provider: "anthropic" });
			const unpausedExhausted = await auth.health.model("anthropic", {
				modelId: "claude-sonnet-4-5",
				reserveFraction: 0.2,
			});
			expect(unpausedExhausted.state).toBe("depleted");
		} finally {
			auth.close();
			if (prevApiKey !== undefined) process.env.ANTHROPIC_API_KEY = prevApiKey;
			else delete process.env.ANTHROPIC_API_KEY;
			if (prevOAuthToken !== undefined) process.env.ANTHROPIC_OAUTH_TOKEN = prevOAuthToken;
			else delete process.env.ANTHROPIC_OAUTH_TOKEN;
		}
	});

	it("still refreshes expired OAuth tokens and polls usage for paused accounts while keeping them out of routing", async () => {
		const source = "auth-storage-pauses-sweep-test";
		const provider = "unit-oauth-pause-sweep";
		const auth = await AuthStorage.create(":memory:");
		const refreshToken = vi.fn(async (cred: OAuthCredential) => ({
			...cred,
			access: `refreshed-${cred.accountId}`,
			refresh: `refreshed-grant-${cred.accountId}`,
			expires: Date.now() + 3_600_000,
		}));
		registerOAuthProvider({
			id: provider,
			name: provider,
			sourceId: source,
			login: async () => oauth("account-a@example.com", "stale-a", "acct-a"),
			refreshToken,
			getApiKey: credential => credential.access,
		});
		try {
			const expiredA: OAuthCredential = {
				...oauth("account-a@example.com", "stale-a", "acct-a"),
				expires: Date.now() - 60_000,
			};
			const activeB = oauth("account-b@example.com", "token-b", "acct-b");
			await auth.credentials.set(provider, [expiredA, activeB]);
			const rows = auth.credentials.snapshot().credentials;
			const rowA = rows.find(e => e.credential.type === "oauth" && e.credential.email === "account-a@example.com")!;

			auth.pauses.set({
				credentialId: rowA.id,
				startsAtMs: 0,
				untilMs: null,
				reason: "paused during sweep",
			});

			const polledTokens: string[] = [];
			auth.usage.setProvider(provider, {
				id: provider,
				supports: () => true,
				async fetchUsage(params) {
					if (params.credential.type !== "oauth") return null;
					polledTokens.push(params.credential.accessToken ?? "");
					const email = params.credential.email ?? "";
					return {
						...makeReport(email, 0.25, { status: "ok" }),
						provider,
					};
				},
			});

			// Routing skips paused account-a without touching its expired token.
			expect(await auth.keys.get(provider, "sess-before-sweep")).toBe("token-b");
			expect(refreshToken).not.toHaveBeenCalled();

			// Usage polling includes the paused active row, refreshes its expired token, and persists it.
			const reports = await auth.usage.reports({ provider });
			expect(reports?.map(r => r.metadata?.email).sort()).toEqual([
				"account-a@example.com",
				"account-b@example.com",
			]);
			expect(refreshToken).toHaveBeenCalledTimes(1);
			expect(polledTokens).toContain("refreshed-acct-a");
			expect(polledTokens).toContain("token-b");
			const updatedA = auth.credentials.snapshot().credentials.find(e => e.id === rowA.id);
			expect(updatedA?.credential.type === "oauth" ? updatedA.credential.access : undefined).toBe(
				"refreshed-acct-a",
			);

			// Account-a stays out of routing while paused, then immediately serves the refreshed token on resume.
			expect(await auth.keys.get(provider, "sess-after-sweep")).toBe("token-b");
			expect(auth.pauses.clear(rowA.id)).toBe(true);
			expect(auth.sessions.pin(provider, "sess-resumed", rowA.id)).toBe(true);
			expect(await auth.keys.get(provider, "sess-resumed")).toBe("refreshed-acct-a");
			expect(refreshToken).toHaveBeenCalledTimes(1);
		} finally {
			auth.close();
			unregisterOAuthProviders(source);
		}
	});
});
