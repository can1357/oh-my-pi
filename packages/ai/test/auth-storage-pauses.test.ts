import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import {
	AuthStorage,
	type AuthAccountPolicy,
	type OAuthCredential,
	SqliteAuthCredentialStore,
	type UsageProvider,
	type UsageReport,
} from "@oh-my-pi/pi-ai";
import { ConfigurationError, MissingApiKeyError } from "@oh-my-pi/pi-ai/error";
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
});
