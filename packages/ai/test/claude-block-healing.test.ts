import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import {
	type AuthCredential,
	type AuthCredentialStore,
	AuthStorage,
	type StoredAuthCredential,
} from "@oh-my-pi/pi-ai/auth-storage";
import { UsageService } from "@oh-my-pi/pi-ai/auth/usage";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { AUTH_BLOCK_SCOPE, serviceTierBlockScope } from "@oh-my-pi/pi-ai/auth/blocks";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { claudeRankingStrategy, parseClaudeUsagePayload } from "@oh-my-pi/pi-ai/usage/claude";
import { claudeResetClearedBlockScopes } from "@oh-my-pi/pi-ai/usage/claude-reset";

function limit(id: string, windowId: string, usedFraction: number, resetsAt: number, tier?: string): UsageLimit {
	return {
		id: `anthropic:${id}`,
		label: id,
		scope: { provider: "anthropic", ...(tier ? { tier } : { shared: true }), windowId },
		window: { id: windowId, label: windowId, resetsAt },
		amount: { usedFraction, unit: "percent" },
		status: usedFraction >= 1 ? "exhausted" : "ok",
	};
}

const sharedLimit = (id: string, window: string, used: number, reset = Date.now() + 3_600_000) =>
	limit(id, window, used, reset);
const tierLimit = (tier: string, used: number, reset = Date.now() + 86_400_000) =>
	limit(`7d:${tier}`, "7d", used, reset, tier);

function claudeReport(limits: UsageLimit[], fetchedAt = Date.now()): UsageReport {
	return {
		provider: "anthropic",
		fetchedAt,
		limits,
		metadata: { accountId: "account-1" },
	};
}

/**
 * The live `/usage` shape of an account with no running 5-hour window:
 * `five_hour: null` and no `session` row in `limits[]`.
 */
function noSessionPayload(weeklyPercent: number, display_name = "Fable", scopedPercent = 81) {
	// Same reset horizon as the harness sibling, so ranking prefers this account whenever it is unblocked.
	const weeklyReset = new Date(Date.now() + 60 * 60_000).toISOString();
	return {
		five_hour: null as { utilization: number; resets_at: string } | null | undefined,
		seven_day: { utilization: weeklyPercent, resets_at: weeklyReset },
		seven_day_opus: null,
		seven_day_sonnet: null,
		limits: [
			{ kind: "weekly_all", percent: weeklyPercent, resets_at: weeklyReset, scope: null, is_active: false },
			{
				kind: "weekly_scoped",
				percent: scopedPercent,
				resets_at: weeklyReset,
				scope: { model: { id: null, display_name }, surface: null },
				is_active: true,
			},
		],
	};
}

function parsedReport(payload: Record<string, unknown>): UsageReport {
	const report = parseClaudeUsagePayload(payload, { accountId: "account-1" });
	if (!report) throw new Error("payload did not parse");
	return report;
}

/**
 * A sibling that can serve but has nearly nothing left, so credential ranking
 * prefers the blocked-then-healed account whenever the block actually lifts.
 * That makes `getApiKey` a direct read of the healing outcome.
 */
function usage(session?: number, weekly?: number, fable?: number, reset?: number) {
	return [
		...(session === undefined ? [] : [sharedLimit("5h", "5h", session, reset)]),
		...(weekly === undefined ? [] : [sharedLimit("7d", "7d", weekly, reset)]),
		...(fable === undefined ? [] : [tierLimit("fable", fable, reset)]),
	];
}

function nearlySpentSiblingReport() {
	return { ...claudeReport(usage(0.8, 0.97, 0.97)), metadata: { accountId: "account-2" } };
}

function oauthRow(id: number): StoredAuthCredential {
	const credential: AuthCredential = {
		type: "oauth",
		access: `access-${id}`,
		refresh: `refresh-${id}`,
		expires: Date.now() + 60 * 60_000,
		accountId: `account-${id}`,
	};
	return { id, provider: "anthropic", credential, disabledCause: null };
}

interface HealHarness {
	storage: AuthStorage;
	clearedScopes: string[];
	/** Usage requests the selection path spent while the credential was blocked. */
	probeCount: () => number;
	/** Persisted blocks, keyed `credentialId:blockScope`, so a test can add one. */
	blocks: Map<string, number>;
	removeCredential: (credentialId: number) => Promise<void>;
}

type HarnessOptions = {
	reports?: UsageReport[];
	blockedCredentialId?: number;
	blockedUntilMs?: number;
	seedBlock?: boolean;
	restrictTo?: readonly string[];
	onUsage?: (accessToken: string | undefined) => void | Promise<void>;
};

function makeHarness(report: UsageReport, blockScope = "tier:fable", options?: HarnessOptions): HealHarness {
	const rows = options?.reports ? options.reports.map((_, index) => oauthRow(index + 1)) : [oauthRow(1), oauthRow(2)];
	const reportRows = [...rows];
	const cache = new Map<string, { value: string; expiresAtSec: number }>();
	const blocks = new Map<string, number>();
	if (options?.seedBlock !== false) {
		blocks.set(
			`${options?.blockedCredentialId ?? 1}:${blockScope}`,
			options?.blockedUntilMs ?? Date.now() + 3 * 24 * 60 * 60_000,
		);
	}
	const clearedScopes: string[] = [];
	let probes = 0;
	const store: AuthCredentialStore = {
		close() {},
		listAuthCredentials: provider => rows.filter(row => provider === undefined || row.provider === provider),
		updateAuthCredential() {},
		async deleteAuthCredential() {
			return false;
		},
		tryDisableAuthCredentialIfMatches: () => false,
		replaceAuthCredentials: async () => rows,
		upsertAuthCredential: async () => rows,
		async deleteAuthCredentials() {},
		getCredentialBlock: (credentialId: number, _providerKey: string, scope: string) =>
			blocks.get(`${credentialId}:${scope}`),
		upsertCredentialBlock: block => {
			blocks.set(`${block.credentialId}:${block.blockScope}`, block.blockedUntilMs);
		},
		deleteCredentialBlock: (credentialId: number, _providerKey: string, scope: string) => {
			clearedScopes.push(scope);
			blocks.delete(`${credentialId}:${scope}`);
		},
		getCache(key) {
			const entry = cache.get(key);
			return entry && entry.expiresAtSec * 1000 > Date.now() ? entry.value : null;
		},
		setCache(key, value, expiresAtSec) {
			cache.set(key, { value, expiresAtSec });
		},
		cleanExpiredCache() {},
	};
	const usageProvider: UsageProvider = {
		id: "anthropic",
		fetchUsage: async params => {
			const access = params.credential.type === "oauth" ? params.credential.accessToken : undefined;
			if (options?.reports) {
				probes += 1;
				const index = reportRows.findIndex(
					row => row.credential.type === "oauth" && row.credential.access === access,
				);
				const selectedReport = options.reports[index] ?? null;
				if (options.onUsage) await options.onUsage(access);
				return selectedReport;
			}
			if (access === "access-2") return nearlySpentSiblingReport();
			probes += 1;
			return report;
		},
	};
	const storage = new AuthStorage(store, {
		usageProviderResolver: provider => (provider === "anthropic" ? usageProvider : undefined),
		rankingStrategyResolver: provider => (provider === "anthropic" ? claudeRankingStrategy : undefined),
		configValueResolver: async value => value,
	});
	return {
		storage,
		clearedScopes,
		probeCount: () => probes,
		blocks,
		async removeCredential(credentialId) {
			const index = rows.findIndex(row => row.id === credentialId);
			if (index === -1) return;
			rows.splice(index, 1);
			await storage.credentials.reload();
		},
	};
}

const storages: AuthStorage[] = [];
const fable = "claude-fable-5-1";
const opus = "claude-opus-5-5";
const mythos = "claude-mythos-5-2";
const fableScope = "tier:fable";
const healthyReport = () => claudeReport(usage(0.1, 0.2, 0));

function withFast(report: UsageReport, fastMode: boolean): UsageReport {
	return { ...report, metadata: { ...report.metadata, fastMode } };
}

afterEach(() => {
	for (const storage of storages.splice(0)) storage.close();
});

async function fixture(report: UsageReport, scope?: string, options?: HarnessOptions) {
	const h = makeHarness(report, scope, options);
	const { storage } = h;
	storages.push(storage);
	await storage.credentials.reload();
	if (options?.restrictTo) storage.sessions.restrict("anthropic", "session", options.restrictTo);
	return {
		...h,
		key: (modelId = fable, sessionId = "session", extra?: { serviceTier?: "priority" }) =>
			storage.keys.get("anthropic", sessionId, { modelId, ...extra }),
		health: (modelId = fable) => storage.health.model("anthropic", { modelId, reserveFraction: 0.1 }),
	};
}

function fromHeaders(report: UsageReport): UsageReport {
	return { ...report, metadata: { accountId: "account-1", source: "ratelimit-headers" } };
}

describe("claude usage-block healing", () => {
	it("pairs each tier scope with the shared windows that also gate it", () => {
		const report = claudeReport([
			sharedLimit("5h", "5h", 0.2),
			sharedLimit("7d", "7d", 0.3),
			tierLimit("fable", 0.4),
			tierLimit("opus", 0.5),
		]);
		const scopes = claudeRankingStrategy.healableBlockScopes?.(report) ?? [];
		const fable = scopes.find(scope => scope.blockScope === "tier:fable");

		expect(fable).toBeDefined();
		const ids = (fable?.limits ?? []).map(entry => entry.id);
		expect(ids).toContain("anthropic:7d:fable");
		// Shared walls must judge the scope too, else a spent 5h window heals.
		expect(ids).toContain("anthropic:5h");
		expect(ids).toContain("anthropic:7d");
		// Opus/Sonnet requests never take a scoped block, so nothing to heal.
		expect(ids).not.toContain("anthropic:7d:opus");
		expect(scopes.some(scope => scope.blockScope === "tier:opus")).toBe(false);
	});

	for (const targetAlreadyBlocked of [false, true]) {
		it(`does not apply a credential's usage to its healthy neighbor after an earlier removal (target blocked=${targetAlreadyBlocked})`, async () => {
			const h = await fixture(healthyReport(), fableScope, {
				reports: [healthyReport(), claudeReport(usage(1, 1, 1)), healthyReport()],
				blockedCredentialId: 2,
				seedBlock: targetAlreadyBlocked,
				onUsage: async access => {
					if (access === "access-2") await h.removeCredential(1);
				},
			});

			expect(await h.key()).toBe("access-3");
			expect(h.blocks.has(`2:${fableScope}`)).toBe(true);
			expect(h.blocks.has(`3:${fableScope}`)).toBe(false);
		});
	}

	it("blocks the exhausted allowed account, not an earlier account outside the session restriction", async () => {
		const h = await fixture(healthyReport(), fableScope, {
			reports: [healthyReport(), claudeReport(usage(1, 1, 1)), healthyReport()],
			seedBlock: false,
			restrictTo: ["account:account-2", "account:account-3"],
		});

		expect(await h.key()).toBe("access-3");
		expect(h.blocks.has(`1:${fableScope}`)).toBe(false);
		expect(h.blocks.has(`2:${fableScope}`)).toBe(true);
	});

	it("waits for another Fast account when the only confirmed one is blocked during its usage read", async () => {
		const fast = { serviceTier: "priority" } as const;
		const selectionWaits = Promise.withResolvers<void>();
		const h = await fixture(healthyReport(), fableScope, {
			reports: [withFast(healthyReport(), true), healthyReport(), withFast(healthyReport(), true)],
			seedBlock: false,
			onUsage: async access => {
				if (access === "access-1") h.blocks.set(`1:${AUTH_BLOCK_SCOPE}`, Date.now() + 60 * 60_000);
				// Unanswered until selection chooses to wait for this account's Fast entitlement.
				if (access === "access-3") await selectionWaits.promise;
			},
		});
		const known = UsageService.prototype.known;
		const knownSpy = vi.spyOn(UsageService.prototype, "known").mockImplementation(function (
			this: UsageService,
			provider,
			credential,
			options,
		) {
			const report = known.call(this, provider, credential, options);
			if (options?.waitForRefresh) selectionWaits.resolve();
			return report;
		});

		try {
			expect(await h.key(fable, "session", fast)).toBe("access-3");
		} finally {
			selectionWaits.resolve();
			knownSpy.mockRestore();
		}
	});

	it("does not treat a neighbor's Fast refusal as this account's after a removal", async () => {
		const fastScope = serviceTierBlockScope("priority", fable);
		if (fastScope === undefined) throw new Error("expected a Fast block scope");
		const h = await fixture(healthyReport(), fableScope, {
			reports: [withFast(healthyReport(), false), withFast(healthyReport(), true), withFast(healthyReport(), true)],
			seedBlock: false,
			onUsage: async access => {
				if (access === "access-2") await h.removeCredential(1);
			},
		});
		h.blocks.set(`3:${fastScope}`, Date.now() + 60 * 60_000);

		expect(await h.key(fable, "session", { serviceTier: "priority" })).toBe("access-2");
		expect(h.blocks.has(`2:${fastScope}`)).toBe(false);
		expect(h.blocks.has(`3:${fastScope}`)).toBe(true);
	});

	it("keeps a warm session on its account when a blocked account slides into the old slot", async () => {
		const h = await fixture(healthyReport(), fableScope, {
			reports: [
				healthyReport(),
				claudeReport(usage(0.8, 0.2, 0)),
				healthyReport(),
				claudeReport(usage(0.1, 0.2, 0)),
			],
			seedBlock: false,
			onUsage: async access => {
				if (access === "access-2") await h.removeCredential(1);
			},
		});
		h.blocks.set(`3:${AUTH_BLOCK_SCOPE}`, Date.now() + 60 * 60_000);
		expect(h.storage.sessions.pin("anthropic", "session", 2, { restoredAtMs: Date.now() })).toBe(true);

		expect(await h.key(fable, "session", { serviceTier: "priority" })).toBe("access-2");
	});

	it.each([
		["healthy live evidence", healthyReport, true, true],
		["healthy on direct selection", healthyReport, false, true],
		["spent shared 5-hour window", () => claudeReport(usage(1, 0.2, 0)), true, false],
		["missing shared gate", () => claudeReport(usage(undefined, 0.2, 0)), true, false],
		[
			"last-good report older than the 429",
			() => claudeReport(usage(0.1, 0.2, 0), Date.now() - 3_600_000),
			true,
			false,
		],
	] as const)("judges a stale Fable block with %s", async (_, report, probe, healed) => {
		const h = await fixture(report());
		if (probe) await h.health();
		expect(await h.key()).toBe(healed ? "access-1" : "access-2");
		expect(h.clearedScopes).toEqual(healed ? [fableScope] : []);
	});

	const weekly = (reset: number, used = 0) => sharedLimit("7d", "7d", used, reset);
	it.each([
		["exact reset", 0, weekly, true],
		["59 seconds off", 59_000, weekly, true],
		["61 seconds off", 61_000, weekly, false],
		["no reset", 0, (reset: number) => ({ ...weekly(reset), window: { id: "7d", label: "7d" } }), false],
	] as const)("judges an account-wide partial report with %s", async (_, slack, limit, healed) => {
		const reset = Date.now() + 3_600_000;
		const h = await fixture(claudeReport([limit(reset)]), "", { blockedUntilMs: reset + slack });
		expect(await h.key(opus)).toBe(healed ? "access-1" : "access-2");
		expect(h.clearedScopes).toEqual(healed ? [""] : []);
		expect(h.blocks.has("1:")).toBe(!healed);
	});

	it.each([
		["exhausted shared quota", (reset: number) => claudeReport([weekly(reset, 1)])],
		["rate-limit header evidence", (reset: number) => fromHeaders(claudeReport([weekly(reset)]))],
		["exhausted model quota", (reset: number) => claudeReport([weekly(reset), tierLimit("opus", 1)])],
		[
			"only a tier reset matches",
			(reset: number) => claudeReport([weekly(reset + 3_600_000), tierLimit("opus", 0, reset)]),
		],
	] as const)("retains an account-wide block with partial %s", async (_, report) => {
		const reset = Date.now() + 3_600_000;
		const h = await fixture(report(reset), "", { blockedUntilMs: reset });
		await h.health(opus);
		expect(h.clearedScopes).toEqual([]);
		expect(h.blocks.has("1:")).toBe(true);
	});

	describe("Fable block on a weekly-only report", () => {
		const now = Date.parse("2026-11-17T12:00:00Z");
		const reset = now + 3_600_000;
		beforeEach(() => setSystemTime(now));
		afterEach(() => setSystemTime());

		it.each([
			["healthy", 0.4, 0.8, false, true],
			["exhausted tier", 0, 1, false, false],
			["header-only", 0, 0, true, false],
		] as const)("judges %s evidence against the block reset", async (_, shared, tier, headers, healed) => {
			const report = claudeReport([weekly(reset, shared), tierLimit("fable", tier, reset - 1_800_000)]);
			const h = await fixture(headers ? fromHeaders(report) : report, fableScope, { blockedUntilMs: reset });
			if (healed) expect(await h.key()).toBe("access-1");
			else await h.health();
			expect(h.clearedScopes).toEqual(healed ? [fableScope] : []);
			expect(h.blocks.has(`1:${fableScope}`)).toBe(!healed);
		});
	});

	it.each([false, true])("clears each actual usage block with a single probe (tier-block=%s)", async tier => {
		const h = await fixture(healthyReport(), "");
		if (tier) h.blocks.set(`1:${fableScope}`, Date.now() + 3_600_000);
		const health = await h.health();
		expect(h.probeCount()).toBe(1);
		expect(health.accounts.find(account => account.credentialId === 1)?.state).toBe("healthy");
		expect(new Set(h.clearedScopes)).toEqual(new Set(tier ? ["", fableScope] : [""]));
		expect(h.blocks.size).toBe(0);
		expect(await h.key()).toBe("access-1");
	});

	it.each(["auth", "account-policy"])("never probes or clears independent %s blocks", async scope => {
		const h = await fixture(healthyReport(), scope);
		expect(await h.key()).toBe("access-2");
		expect(h.blocks.has(`1:${scope}`)).toBe(true);
		expect(h.probeCount()).toBe(0);
	});

	it.each([
		["spent weekly limit", 1, 0],
		["missing weekly limit", undefined, 0],
		["spent tier", 0, 1],
	] as const)("keeps an account-wide block with %s", async (_, weekly, tier) => {
		const h = await fixture(claudeReport(usage(0, weekly, tier)), "");
		await h.health();
		expect(h.blocks.has("1:")).toBe(true);
		expect(h.clearedScopes).toEqual([]);
	});

	it("keeps a newly written block while live usage may lag the quota rejection", async () => {
		const { storage, blocks } = await fixture(claudeReport(usage(0, 0, 0)), "");
		await storage.limits.markReached("anthropic", "fresh", {
			credentialId: 1,
			modelId: "claude-opus-5-5",
			retryAfterMs: 3_600_000,
			providerTimed: true,
		});
		await storage.health.model("anthropic", { modelId: "claude-opus-5-5", reserveFraction: 0.1 });
		expect(blocks.has("1:")).toBe(true);
	});

	it("adopts external reset deletion before selecting or merging another quota failure", async () => {
		const { storage, blocks } = await fixture(claudeReport(usage(0, 0, 0)));
		await storage.limits.markReached("anthropic", "external", {
			credentialId: 1,
			modelId: "claude-fable-5-1",
			retryAfterMs: 3_600_000,
			providerTimed: true,
		});
		blocks.delete("1:tier:fable");
		expect(await storage.keys.get("anthropic", "external", { modelId: "claude-fable-5-1" })).toBe("access-1");
		await storage.limits.markReached("anthropic", "external", {
			credentialId: 1,
			modelId: "claude-fable-5-1",
			retryAfterMs: 60_000,
			providerTimed: true,
		});
		expect(blocks.get("1:tier:fable")).toBeLessThan(Date.now() + 120_000);
	});

	it("rotates a usage-limited session onto a sibling whose stale block live usage lifts", async () => {
		// Every sibling looked blocked, so rotation reported no switch and the turn
		// waited out the provider's multi-day retry-after, though the next resolve
		// would have served the recovered account.
		const { storage } = await fixture(healthyReport(), "");
		storage.sessions.pin("anthropic", "s-rotate", 2);

		const mark = await storage.limits.markReached("anthropic", "s-rotate", {
			modelId: "claude-sonnet-5-5",
			retryAfterMs: 38 * 60 * 60_000,
			providerTimed: true,
		});

		expect(mark.switched).toBe(true);
		expect(await storage.keys.get("anthropic", "s-rotate", { modelId: "claude-sonnet-5-5" })).toBe("access-1");
	});

	it.each([
		[55, false, true],
		[100, false, false],
		[55, true, false],
	] as const)("judges weekly usage %s when the 5-hour field is omitted=%s", async (used, omit, healed) => {
		const payload = noSessionPayload(used);
		if (omit) delete payload.five_hour;
		const h = await fixture(parsedReport(payload), "");
		expect(await h.key(opus)).toBe(healed ? "access-1" : "access-2");
		expect(h.blocks.has("1:")).toBe(!healed);
	});

	it("clears the account-wide block after a weekly reset with no running session", () => {
		expect(claudeResetClearedBlockScopes(["anthropic:7d"], parsedReport(noSessionPayload(55)))).toContain(undefined);
	});
});

const mythosScope = "tier:mythos";
const policyScope = `model-policy:${mythos}`;

async function rotateMythos(
	h: Pick<HealHarness, "storage" | "blocks"> & {
		key(modelId: string, sessionId: string): Promise<string | undefined>;
	},
	session: string,
	retryAfterMs: number,
) {
	const before429 = Date.now();
	const rotation = await h.storage.limits.rotate("anthropic", session, {
		apiKey: "access-1",
		modelId: mythos,
		error: new ProviderHttpError(
			`429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account's rate limit."}} retry-after-ms=${retryAfterMs}`,
			429,
		),
	});
	const after429 = Date.now();
	expect(rotation.switched).toBe(true);
	expect(await h.key(mythos, session)).toBe("access-2");
	expect(h.blocks.has(`2:${mythosScope}`)).toBe(false);
	const failedUntil = h.blocks.get(`1:${mythosScope}`);
	expect(failedUntil).toBeGreaterThanOrEqual(before429 + retryAfterMs);
	expect(failedUntil).toBeLessThanOrEqual(after429 + retryAfterMs);
}

const fableGauge = (session: number, weekly: number, tier: number, reset: number) =>
	claudeReport(usage(session, weekly, tier, reset));

describe("Claude Mythos rotation with a stale usable sibling", () => {
	it.each([false, true])(
		"serves B after A's 429 without restoring Mythos-denied C/D (active session=%s)",
		async hasSession => {
			const retryAfterMs = 77_000_000;
			const reset = new Date(Date.now() + 3_600_000).toISOString();
			const payload = noSessionPayload(20, "Mythos", 10);
			if (hasSession) {
				payload.five_hour = { utilization: 10, resets_at: reset };
				payload.limits.push({ kind: "session", percent: 10, resets_at: reset, scope: null, is_active: false });
			}
			const recovered = parsedReport(payload);
			const healthy = claudeReport([...usage(0.1, 0.2), tierLimit("mythos", 0)]);
			const h = await fixture(recovered, mythosScope, {
				reports: [healthy, recovered, healthy, healthy],
				blockedCredentialId: 2,
			});
			const denial = new ProviderHttpError(
				`404 {"type":"error","error":{"type":"not_found_error","message":"model: ${mythos}"}}`,
				404,
			);
			for (const id of [3, 4]) {
				await h.storage.limits.rotate("anthropic", "mythos-denial", {
					error: denial,
					apiKey: `access-${id}`,
					modelId: mythos,
				});
			}
			const session = "mythos-request";
			h.storage.sessions.pin("anthropic", session, 1);
			expect(await h.key(mythos, session)).toBe("access-1");
			expect(h.blocks.has(`2:${mythosScope}`)).toBe(true);
			await rotateMythos(h, session, retryAfterMs);
			h.storage.sessions.pin("anthropic", "opus-request", 3);
			expect(await h.key(opus, "opus-request")).toBe("access-3");
			for (const id of [3, 4]) {
				expect(h.blocks.get(`${id}:${policyScope}`)).toBeGreaterThan(Date.now());
				for (const scope of ["auth", "account-policy", ""]) expect(h.blocks.has(`${id}:${scope}`)).toBe(false);
			}
		},
	);

	it("rotates to a sibling whose scoped weekly counter is labelled Fable", async () => {
		const retryAfterMs = 186_987_000;
		const siblingReset = Date.now() + 74 * 3_600_000;
		const failed = fableGauge(0, 0.93, 1, Date.now() + retryAfterMs);
		const sibling = fableGauge(0.1, 0.86, 0.05, siblingReset);
		const h = await fixture(failed, mythosScope, {
			reports: [failed, sibling],
			blockedCredentialId: 2,
			blockedUntilMs: siblingReset,
		});
		expect(h.blocks.has(`2:${mythosScope}`)).toBe(true);
		await rotateMythos(h, "scoped-label", retryAfterMs);
	});

	it("skips the account with an exhausted Fable gauge even when its shared quota is better", async () => {
		const reset = Date.now() + 52 * 3_600_000;
		const failed = fableGauge(0, 0.9, 1, reset);
		const sibling = fableGauge(0.1, 0.95, 0.05, reset);
		const h = await fixture(failed, "", { reports: [failed, sibling], seedBlock: false });
		expect(await h.key(mythos, "capped-scoped")).toBe("access-2");
	});
});
