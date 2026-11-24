import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore, type StoredAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { kimiUsageProvider } from "@oh-my-pi/pi-ai/usage/kimi";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { oauthCredential, seededAuthStore } from "./helpers/uai1";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const MONTHLY_RESET_MS = Date.now() + 20 * DAY_MS;
const WINDOWS = ["5h", "7d", "limit_month_total", "limit_month_code"] as const;
const BOTH_MONTHLY = ["limit_month_total", "limit_month_code"] as const;
const HEALED = { chosen: "access-1", blocked: false } as const;
const STILL_BLOCKED = { chosen: "access-2", blocked: true } as const;
const storages: AuthStorage[] = [];
let tempDir: TempDir | undefined;

beforeEach(() => {
	vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
		const credential = credentials["kimi-code"];
		return credential ? { apiKey: credential.access, newCredentials: credential } : null;
	});
});

afterEach(async () => {
	setSystemTime();
	vi.restoreAllMocks();
	for (const storage of storages.splice(0)) storage.close();
	// SQLite handles must be closed before their directory can be removed.
	await tempDir?.remove();
	tempDir = undefined;
});

function kimiLimit(windowId: string, usedFraction: number, resetsAt?: number): UsageLimit {
	return {
		id: `kimi-code:${windowId}`,
		label: `${windowId} limit`,
		scope: { provider: "kimi-code", shared: true, windowId },
		window: resetsAt === undefined ? { id: windowId, label: windowId } : { id: windowId, label: windowId, resetsAt },
		amount: { usedFraction, remainingFraction: 1 - usedFraction, unit: "percent" },
		status: usedFraction >= 1 ? "exhausted" : usedFraction >= 0.9 ? "warning" : "ok",
	};
}

function kimiReport(limits: UsageLimit[], options?: { fetchedAt?: number; accountId?: string }): UsageReport {
	return {
		provider: "kimi-code",
		fetchedAt: options?.fetchedAt ?? Date.now(),
		limits,
		metadata: { accountId: options?.accountId ?? "account-1" },
	};
}

const healthy = (): UsageReport =>
	kimiReport([
		kimiLimit("5h", 0.1),
		kimiLimit("7d", 0.2),
		kimiLimit("limit_month_total", 0.3),
		kimiLimit("limit_month_code", 0.3),
	]);

/** `healthy()` with its `windowId` row replaced by `limit`. */
function healthyWith(windowId: string, limit: UsageLimit): UsageReport {
	const report = healthy();
	const index = report.limits.findIndex(entry => entry.window?.id === windowId);
	report.limits[index] = limit;
	return report;
}

/** A complete `/usages` answer: a healthy week plus both monthly meters. */
function completePayload(monthlyReset: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		usage: { limit: "100", used: "10", remaining: "90", resetTime: new Date(Date.now() + 5 * DAY_MS).toISOString() },
		limits: [
			{
				window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
				detail: { limit: "100", used: "10", remaining: "90" },
			},
		],
		usages: {
			limit_month_total: { used_ratio: 0.3, reset_time: monthlyReset },
			limit_month_code: { used_ratio: 0.3, reset_time: monthlyReset },
		},
		...extra,
	};
}

interface HarnessOptions {
	/** Account 1's live report; `null` is a failed probe. */
	report?: UsageReport | null;
	/** Account 2's live answer; defaults to a nearly-spent sibling. */
	sibling?: UsageReport;
	/** Scope and deadline of account 1's seeded block; `null` seeds none. */
	blockScope?: string;
	blockedUntilMs?: number | null;
}

/** Two Kimi OAuth accounts on an in-memory store, account 1 blocked unless `blockedUntilMs` is `null`. */
async function openStorage(options?: HarnessOptions) {
	const blocks = new Map<string, number>();
	if (options?.blockedUntilMs !== null) {
		blocks.set(`1:${options?.blockScope ?? ""}`, options?.blockedUntilMs ?? Date.now() + 3 * DAY_MS);
	}
	const usageProvider: UsageProvider = {
		id: "kimi-code",
		async fetchUsage(params) {
			const access = params.credential.type === "oauth" ? params.credential.accessToken : undefined;
			if (access === "access-2") {
				return (
					options?.sibling ?? kimiReport([kimiLimit("5h", 0.95), kimiLimit("7d", 0.9)], { accountId: "account-2" })
				);
			}
			return options?.report === undefined ? null : options.report;
		},
	};
	const storage = new AuthStorage(
		seededAuthStore(
			[1, 2].map((id): StoredAuthCredential => ({
				id,
				provider: "kimi-code",
				credential: oauthCredential(id, { accountId: `account-${id}` }),
				disabledCause: null,
			})),
			{
				getCredentialBlock: (credentialId, _providerKey, scope) => blocks.get(`${credentialId}:${scope}`),
				upsertCredentialBlock: block => {
					blocks.set(`${block.credentialId}:${block.blockScope}`, block.blockedUntilMs);
				},
				deleteCredentialBlock: (credentialId, _providerKey, scope) => {
					blocks.delete(`${credentialId}:${scope}`);
				},
			},
		),
		{
			usageProviderResolver: provider => (provider === "kimi-code" ? usageProvider : undefined),
			configValueResolver: async value => value,
		},
	);
	storages.push(storage);
	await storage.credentials.reload();
	return { storage, blocks };
}

/** One usage pass over both accounts; whether account 1's block survived it. */
async function usagePass(options: HarnessOptions): Promise<boolean> {
	const { storage, blocks } = await openStorage(options);
	await storage.usage.reports();
	return blocks.has(`1:${options?.blockScope ?? ""}`);
}

/** One selection pass; the access token chosen and whether account 1's block survived it. */
async function select(options: HarnessOptions) {
	const { storage, blocks } = await openStorage(options);
	return { chosen: await storage.keys.get("kimi-code", "s"), blocked: blocks.has(`1:${options?.blockScope ?? ""}`) };
}

describe("Kimi usage-block healing", () => {
	it("recovers a stale account-wide block through a usage pass and through a health check, on independent fixtures", async () => {
		expect(await usagePass({ report: healthy() })).toBe(false);

		const healthCheck = await openStorage({ report: healthy() });
		const health = await healthCheck.storage.health.model("kimi-code", { reserveFraction: 0.1 });
		expect(healthCheck.blocks.has("1:")).toBe(false);
		expect(health.accounts.find(account => account.credentialId === 1)?.state).toBe("healthy");
	});

	it("recovers a stale account-wide block during selection from a complete zero-week report", async () => {
		const report = kimiReport([
			kimiLimit("7d", 0),
			kimiLimit("limit_month_total", 0.3),
			kimiLimit("limit_month_code", 0.3),
		]);

		expect(await select({ report })).toEqual(HEALED);
	});

	it("does not keep a healthy subscription blocked when only the one-shot top-up is spent", async () => {
		const payload = completePayload(new Date(MONTHLY_RESET_MS).toISOString(), {
			totalQuota: { limit: "500", used: "500", remaining: "0", window: { duration: 30, timeUnit: "TIME_UNIT_DAY" } },
		});
		const report = await kimiUsageProvider.fetchUsage(
			{ provider: "kimi-code", credential: { type: "oauth", accessToken: "kimi-test-token" } },
			{ fetch: async () => Response.json(payload) },
		);

		expect(await select({ report })).toEqual(HEALED);
	});

	it("rotates a usage-limited session onto a recovered sibling within the pool", async () => {
		const { storage, blocks } = await openStorage({
			report: kimiReport([kimiLimit("5h", 1, Date.now() + 5 * HOUR_MS), kimiLimit("7d", 0.5)]),
			sibling: healthy(),
			blockedUntilMs: null,
		});
		blocks.set("2:", Date.now() + 3 * DAY_MS);
		storage.sessions.pin("kimi-code", "s-rotate", 1);

		const mark = await storage.limits.markReached("kimi-code", "s-rotate", {
			credentialId: 1,
			retryAfterMs: 4 * DAY_MS,
			providerTimed: true,
		});

		expect(mark.switched).toBe(true);
		expect(blocks.has("2:")).toBe(false);
		expect(await storage.keys.get("kimi-code", "s-rotate")).toBe("access-2");
	});

	it("heals a single partial window only when its reset matches the stored deadline", async () => {
		const resetAt = Date.now() + 5 * HOUR_MS;
		const report = kimiReport([kimiLimit("5h", 0.1, resetAt)]);

		expect(await select({ report, blockedUntilMs: resetAt })).toEqual(HEALED);
	});

	it("still selects an unblocked account whose monthly code meter is spent", async () => {
		const report = kimiReport([kimiLimit("5h", 0.1), kimiLimit("7d", 0.2), kimiLimit("limit_month_code", 1)]);

		expect(await select({ report, blockedUntilMs: null })).toEqual(HEALED);
	});

	it.each<[string, UsageLimit[]]>([
		["only the burst window", [kimiLimit("5h", 0.1, Date.now() + 5 * HOUR_MS)]],
		["only the weekly window", [kimiLimit("7d", 0.3, Date.now() + 5 * DAY_MS)]],
		[
			"both monthly meters but no burst window",
			[
				kimiLimit("7d", 0.3),
				kimiLimit("limit_month_total", 0.3, MONTHLY_RESET_MS),
				kimiLimit("limit_month_code", 0.3, MONTHLY_RESET_MS),
			],
		],
		[
			"the weekly window but only one monthly meter",
			[kimiLimit("5h", 0.1), kimiLimit("7d", 0.2), kimiLimit("limit_month_total", 0.3, MONTHLY_RESET_MS)],
		],
	])("keeps the block when the report covers %s", async (_case, limits) => {
		expect(await select({ report: kimiReport(limits) })).toEqual(STILL_BLOCKED);
	});

	it.each(WINDOWS)("keeps the block while the %s window is exhausted", async windowId => {
		const report = healthyWith(windowId, kimiLimit(windowId, 1, Date.now() + 5 * DAY_MS));

		expect(await select({ report })).toEqual(STILL_BLOCKED);
	});

	it.each([
		["an unknown status", { ...kimiLimit("7d", 0.2), status: "unknown" as const }],
		["a non-quantitative amount", { ...kimiLimit("7d", 0), amount: { unit: "percent" as const } }],
	] as const)("does not heal from %s in the weekly window", async (_case, limit) => {
		expect(await select({ report: healthyWith("7d", limit) })).toEqual(STILL_BLOCKED);
	});

	it.each(["auth", "account-policy"])("does not heal an independent %s block", async scope => {
		expect(await select({ report: healthy(), blockScope: scope })).toEqual(STILL_BLOCKED);
	});

	it.each([
		["a stale", () => kimiReport(healthy().limits, { fetchedAt: Date.now() - HOUR_MS })],
		["a failed", () => null],
	] as const)("does not heal from %s report during a health check", async (_case, report) => {
		const { storage, blocks } = await openStorage({ report: report() });
		await storage.health.model("kimi-code", { reserveFraction: 0.1 });

		expect(blocks.has("1:")).toBe(true);
	});

	it("does not heal inside the post-429 window", async () => {
		const { storage, blocks } = await openStorage({ report: healthy() });
		await storage.limits.markReached("kimi-code", "fresh-429", {
			credentialId: 1,
			retryAfterMs: 3 * DAY_MS,
			providerTimed: true,
		});
		await storage.health.model("kimi-code", { reserveFraction: 0.1 });

		expect(blocks.has("1:")).toBe(true);
	});

	// Both monthly meters share one billing reset, so a lone healthy meter
	// cannot vouch for the meter the report omitted, even on a reset match.
	it.each([
		["only the month-total meter", ["limit_month_total"], true, true],
		["only the month-code meter", ["limit_month_code"], true, true],
		["both monthly meters but no weekly window", BOTH_MONTHLY, false, false],
	] as const)("keeps a monthly cooldown when the report has %s", async (_case, monthly, weekly, matchesDeadline) => {
		const report = kimiReport([
			kimiLimit("5h", 0.1),
			...(weekly ? [kimiLimit("7d", 0.2)] : []),
			...monthly.map(windowId => kimiLimit(windowId, 0.3, MONTHLY_RESET_MS)),
		]);

		expect(await usagePass({ report, blockedUntilMs: matchesDeadline ? MONTHLY_RESET_MS : undefined })).toBe(true);
	});

	it("lifts a monthly cooldown when both monthly meters match the stored deadline", async () => {
		const report = kimiReport([
			kimiLimit("5h", 0.1),
			...BOTH_MONTHLY.map(windowId => kimiLimit(windowId, 0.3, MONTHLY_RESET_MS)),
		]);

		expect(await usagePass({ report, blockedUntilMs: MONTHLY_RESET_MS })).toBe(false);
	});
});

describe("Kimi usage-block healing across processes sharing one SQLite store", () => {
	it("a monthly 403 cooldown survives healthy weekly-only reports; a sibling's complete fetch retires the mirror", async () => {
		const dir = (tempDir = await TempDir.create());
		const monthlyReset = new Date(Date.now() + 20 * DAY_MS).toISOString();
		// Account 1 only ever answers its healthy week (monthly-403 shape);
		// account 2 answers a complete report.
		const weeklyOnly = {
			none: { usage: { limit: "100", used: "0", remaining: "100" } },
			withReset: {
				usage: {
					limit: "100",
					used: "0",
					remaining: "100",
					resetTime: new Date(Date.now() + 6 * DAY_MS + HOUR_MS).toISOString(),
				},
			},
		};
		const complete = completePayload(monthlyReset);
		let firstPayload: unknown = weeklyOnly.none;
		const serving = (): UsageProvider => ({
			id: "kimi-code",
			fetchUsage: (params, ctx) =>
				kimiUsageProvider.fetchUsage(params, {
					...ctx,
					fetch: async () => Response.json(params.credential.accountId === "account-2" ? complete : firstPayload),
				}),
		});
		const open = async () => {
			const store = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
			const storage = new AuthStorage(store, {
				usageProviderResolver: p => (p === "kimi-code" ? serving() : undefined),
			});
			storages.push(storage);
			return { store, storage };
		};
		const { store: storeA, storage: storageA } = await open();
		const { storage: storageB } = await open();
		const base = Date.now();
		setSystemTime(new Date(base));
		await storageA.credentials.set(
			"kimi-code",
			[1, 2].map(id => oauthCredential(id, { expires: base + 24 * HOUR_MS, accountId: `account-${id}` })),
		);
		await storageB.credentials.reload();
		const [firstRow, secondRow] = storeA.listAuthCredentials("kimi-code");

		// The monthly termination 403 rotates into a 4-day unscoped block.
		const rotation = await storageA.limits.rotate("kimi-code", undefined, {
			error: new ProviderHttpError(
				`403 {"error":{"type":"access_terminated_error"}} retry-after-ms=${4 * DAY_MS}`,
				403,
			),
			credentialId: firstRow.id,
		});
		expect(rotation.switched).toBe(true);
		const firstBlock = () => storeA.getCredentialBlock(firstRow.id, "kimi-code:oauth", "");
		expect(firstBlock()).toBeDefined();

		// Past the post-429 window, the weekly-only report must not clear the
		// monthly cooldown; 13 minutes on, past the report cache TTL, the
		// reset-time variant is fetched and parsed fresh and must not either.
		setSystemTime(new Date(base + 6 * 60_000));
		await storageA.usage.reports();
		expect(firstBlock()).toBeDefined();
		expect(await storageA.keys.get("kimi-code", "s-monthly-cooldown")).toBe("access-2");
		firstPayload = weeklyOnly.withReset;
		setSystemTime(new Date(base + 13 * 60_000));
		await storageA.usage.reports();
		expect(firstBlock()).toBeDefined();

		// A sibling's complete fetch heals its block; the marking process
		// retires its stale mirror without resurrecting the old deadline.
		setSystemTime(new Date(base + 14 * 60_000));
		await storageA.limits.markReached("kimi-code", undefined, {
			credentialId: secondRow.id,
			retryAfterMs: 3 * DAY_MS,
			providerTimed: true,
		});
		setSystemTime(new Date(base + 21 * 60_000));
		expect(await storageB.keys.get("kimi-code", "s-sibling")).toBe("access-2");
		expect(storeA.getCredentialBlock(secondRow.id, "kimi-code:oauth", "")).toBeUndefined();

		setSystemTime(new Date(base + 22 * 60_000));
		expect(await storageA.keys.get("kimi-code", "s-mirror")).toBe("access-2");
		await storageA.limits.markReached("kimi-code", undefined, { credentialId: secondRow.id, retryAfterMs: 60_000 });
		const revived = storeA.getCredentialBlock(secondRow.id, "kimi-code:oauth", "");
		expect(revived).toBeDefined();
		expect(revived ?? 0).toBeLessThan(base + 24 * 60_000);
	});
});
