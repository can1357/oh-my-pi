import { afterEach, describe, expect, it } from "bun:test";
import { type AuthCredential, AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageFetchParams, UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { defaultRankingStrategy } from "../src/usage/registry";
import { withEnv } from "./helpers";
import { oauthCredential, seededAuthStore } from "./helpers/uai1";

const PROVIDER = "xai-oauth";
const HOUR = 3_600_000;
const stored = oauthCredential("stored", { access: "stored-bearer", refresh: "stored-refresh" });

function limit(meter: string, usedFraction: number, scope: Partial<UsageLimit["scope"]> = {}): UsageLimit {
	return {
		id: `${PROVIDER}:${meter}`,
		label: meter,
		scope: { provider: PROVIDER, ...scope },
		amount: { usedFraction, unit: "percent" },
		status: usedFraction >= 1 ? "exhausted" : "ok",
	};
}

function report(...limits: UsageLimit[]): UsageReport {
	return { provider: PROVIDER, fetchedAt: Date.now(), limits };
}

describe("xAI OAuth usage", () => {
	let storage: AuthStorage | undefined;
	afterEach(() => {
		storage?.close();
		storage = undefined;
	});

	async function open(credentials: AuthCredential[], probe: UsageProvider["fetchUsage"]): Promise<AuthStorage> {
		const rows = credentials.map((credential, i) => ({
			id: i + 1,
			provider: PROVIDER,
			credential,
			disabledCause: null,
		}));
		const usage: UsageProvider = {
			id: PROVIDER,
			supports: ({ credential }) => credential.type === "oauth" && !!credential.accessToken,
			fetchUsage: probe,
		};
		storage = new AuthStorage(seededAuthStore(rows), {
			usageProviderResolver: provider => (provider === PROVIDER ? usage : undefined),
		});
		await storage.credentials.reload();
		return storage;
	}

	it.each([
		{
			label: "only an OAuth environment token",
			env: "env-bearer",
			credentials: [],
			expected: [{ type: "oauth", accessToken: "env-bearer" }],
		},
		{
			label: "stored OAuth outranks environment OAuth",
			env: "env-bearer",
			credentials: [stored],
			expected: [
				{ type: "oauth", accessToken: "stored-bearer", refreshToken: "stored-refresh", expiresAt: stored.expires },
			],
		},
		{
			label: "stored API key does not override environment OAuth",
			env: "env-bearer",
			credentials: [{ type: "api_key", key: "stored-key" }],
			expected: [{ type: "oauth", accessToken: "env-bearer" }],
		},
		{ label: "shared API key is not a SuperGrok bearer", env: undefined, credentials: [], expected: [] },
		{
			label: "stored OAuth is used without an environment bearer",
			env: undefined,
			credentials: [stored],
			expected: [
				{ type: "oauth", accessToken: "stored-bearer", refreshToken: "stored-refresh", expiresAt: stored.expires },
			],
		},
		{
			label: "stored paid API key is ignored without an environment bearer",
			env: undefined,
			credentials: [{ type: "api_key", key: "stored-key" }],
			expected: [],
		},
	] satisfies {
		label: string;
		env: string | undefined;
		credentials: AuthCredential[];
		expected: UsageFetchParams["credential"][];
	}[])("uses the correct SuperGrok bearer when $label", async ({ env, credentials, expected }) => {
		const seen: UsageFetchParams["credential"][] = [];
		const discovered: string[] = [];
		await withEnv({ XAI_OAUTH_TOKEN: env, XAI_API_KEY: env ? undefined : "paid-api-key" }, async () => {
			const auth = await open(credentials, async ({ credential }) => {
				seen.push(credential);
				return report();
			});
			await auth.usage.reports({
				baseUrlResolver(provider) {
					discovered.push(provider);
					return "https://api.example/v1";
				},
				skipUnconfiguredProviders: true,
			});
		});
		expect(seen).toEqual(expected);
		expect(discovered).toEqual(expected.length ? [PROVIDER] : []);
	});

	it("probes an OAuth env bearer installed after reports() starts when a stored API key row exists", async () => {
		const seen: UsageFetchParams[] = [];
		await withEnv({ XAI_OAUTH_TOKEN: undefined, XAI_API_KEY: undefined }, async () => {
			const auth = await open([{ type: "api_key", key: "stored-key" }], async params => {
				seen.push(params);
				return report();
			});
			const pending = auth.usage.reports({
				baseUrlResolver: () => "https://api.example/v1",
				skipUnconfiguredProviders: true,
			});
			// Stored rows yield at pruneDuplicates before the OAuth env is read.
			Bun.env.XAI_OAUTH_TOKEN = "late-bearer";
			await pending;
		});
		expect(seen).toMatchObject([
			{ baseUrl: "https://api.example/v1", credential: { type: "oauth", accessToken: "late-bearer" } },
		]);
	});

	it("ranks accounts by weekly drain rate rather than tied usage fraction", async () => {
		const now = Date.now();
		const weekly = (hoursLeft: number) =>
			report({
				...limit("credits:1w", 0.2, { windowId: "1w", shared: true }),
				window: { id: "1w", label: "Weekly", durationMs: 168 * HOUR, resetsAt: now + hoursLeft * HOUR },
			});
		const relaxed = oauthCredential("relaxed", { accountId: "acct-relaxed" });
		const urgent = oauthCredential("urgent", { accountId: "acct-urgent" });
		const reports = { [relaxed.access]: weekly(96), [urgent.access]: weekly(12) };
		const auth = await open(
			[relaxed, urgent],
			async ({ credential }) => reports[credential.accessToken ?? ""] ?? null,
		);
		const strategy = defaultRankingStrategy(PROVIDER);
		expect(strategy?.findWindowLimits(reports[relaxed.access]).secondary?.id).toBe(`${PROVIDER}:credits:1w`);
		expect(await auth.keys.get(PROVIDER, "test-new-session")).toBe("access-urgent");
	});

	it("scopes routing to weekly credits and falls back to monthly included credits", () => {
		const strategy = defaultRankingStrategy(PROVIDER);
		const weekly = limit("credits:1w", 0.1);
		const mixed = report(weekly, limit("product:grokbuild:1w", 1), limit("on-demand", 1));
		expect(strategy?.scopeLimits?.(mixed)).toEqual([weekly]);
		const monthly = limit("included:1mo", 0.5, { windowId: "1mo" });
		expect(strategy?.findWindowLimits(report(monthly)).secondary).toEqual(monthly);
	});

	it.each([false, true])("uses the billing-period reset only if on-demand quota is spent (%p)", async spent => {
		const now = Date.now();
		const periodEnd = now + 20 * 24 * HOUR;
		const monthly = limit("included:1mo", 1, { windowId: "1mo", shared: true });
		monthly.window = { id: "1mo", label: "Monthly", durationMs: 30 * 24 * HOUR, resetsAt: periodEnd };
		const onDemand = limit("on-demand", spent ? 1 : 0.2, { shared: true });
		onDemand.amount.limit = 50;
		onDemand.amount.used = spent ? 50 : 10;
		const auth = await open([oauthCredential("test")], async () => report(monthly, onDemand));
		await auth.keys.get(PROVIDER, "session");
		const result = await auth.limits.markReached(PROVIDER, "session", { retryAfterMs: 60_000 });
		if (spent) {
			expect(result.reportResetAtMs).toBe(periodEnd);
			expect(result.blockedUntilMs).toBe(periodEnd);
		} else {
			expect(result.reportResetAtMs).toBeUndefined();
			expect(result.blockedUntilMs).toBeLessThan(now + 2 * 60_000);
		}
	});
});
