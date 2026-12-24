import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore, type UsageLimit, type UsageReport } from "@oh-my-pi/pi-ai";
import { cfgUsageRefreshInterval } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAuthStorageSettingsSync } from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import {
	claudeResetStatusesFromReports,
	planClaudeResetRedemptions,
} from "@oh-my-pi/pi-coding-agent/session/claude-auto-reset";
import { planCodexResetRedemptions, resetPlanSettings } from "@oh-my-pi/pi-coding-agent/session/codex-auto-reset";
import {
	cfgClaudeResets,
	cfgClaudeResetsAutoRedeemWeekly,
	cfgCodexResets,
	cfgCodexResetsExpirySalvage,
	resetWindowModes,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { setInteractiveHost } from "@oh-my-pi/pi-utils";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
type Provider = "anthropic" | "openai-codex";
type Account = { used: number; resetsIn: number; expiresIn?: number; shortUsed?: number };

const LIMITS = {
	anthropic: { short: "anthropic:5h", weekly: "anthropic:7d" },
	"openai-codex": { short: "openai-codex:primary", weekly: "openai-codex:secondary" },
};

/** A banked reset that needs no exhausted window, on an account whose weekly window is `used`. */
function report(
	provider: Provider,
	accountId: string,
	{ used, resetsIn, expiresIn, shortUsed = 0.2 }: Account,
): UsageReport {
	const now = Date.now();
	const ids = LIMITS[provider];
	const limit = (
		id: string,
		windowId: string,
		durationMs: number,
		endsIn: number,
		usedFraction: number,
	): UsageLimit => ({
		id,
		label: windowId,
		scope: { provider, windowId, shared: true },
		window: { id: windowId, label: windowId, durationMs, resetsAt: now + endsIn },
		amount: { usedFraction, unit: "percent" },
	});
	const id = `reset-${accountId}`;
	return {
		provider,
		fetchedAt: now,
		limits: [limit(ids.short, "5h", 5 * HOUR, 4 * HOUR, shortUsed), limit(ids.weekly, "7d", 7 * DAY, resetsIn, used)],
		metadata: { accountId, email: `${accountId}@example.com` },
		...(expiresIn === undefined
			? {}
			: {
					resetCredits: {
						availableCount: 1,
						redeemableCount: 1,
						eligible: true,
						nextCreditId: id,
						credits: [
							{
								id,
								program: "cedar_ember",
								remainingCount: 1,
								usable: true,
								requiresLimit: false,
								clears: [ids.short, ids.weekly],
								status: "available",
								expiresAt: new Date(now + expiresIn).toISOString(),
							},
						],
					},
				}),
	};
}

describe("saved reset consent in account ranking", () => {
	const cleanups: Array<() => void> = [];
	beforeEach(() => {
		const previous = setInteractiveHost(true);
		cleanups.push(() => setInteractiveHost(previous));
	});
	afterEach(() => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	});

	async function pool(provider: Provider, accounts: Record<string, Account>, overrides: Record<string, unknown>) {
		const reports = new Map(Object.entries(accounts).map(([id, account]) => [id, report(provider, id, account)]));
		const settings = Settings.isolated(overrides);
		const storage = new AuthStorage(await SqliteAuthCredentialStore.open(":memory:"), {
			usageProviderResolver: id =>
				id === provider
					? { id, fetchUsage: async ({ credential }) => reports.get(credential.accountId ?? "") ?? null }
					: undefined,
		});
		await storage.credentials.set(
			provider,
			[...reports.keys()].map(accountId => ({
				type: "oauth" as const,
				access: `token-${accountId}`,
				refresh: `refresh-${accountId}`,
				expires: Date.now() + 7 * DAY,
				accountId,
				email: `${accountId}@example.com`,
			})),
		);
		const sync = createAuthStorageSettingsSync(settings, storage);
		cleanups.push(
			() => storage.close(),
			() => sync.stop(),
		);
		let sessions = 0;
		const pick = async () => {
			const access = await storage.oauth.access(provider, `session-${sessions++}`);
			return access?.accountId;
		};
		return { settings, storage, sync, reports: [...reports.values()], pick };
	}

	/** What the salvage sweep would spend now, on the same reports and settings the ranking uses. */
	function salvages(
		provider: Provider,
		{ settings, storage, reports }: { settings: Settings; storage: AuthStorage; reports: UsageReport[] },
	) {
		const common = {
			nowMs: Date.now(),
			trigger: "sweep" as const,
			provider,
			modelId: "",
			attemptedKeys: new Set<string>(),
			deferredUntilByKey: new Map<string, number>(),
			lastAttemptAtByAccount: new Map<string, number>(),
		};
		const modes = resetWindowModes(provider, settings);
		const { actions } =
			provider === "anthropic"
				? planClaudeResetRedemptions({
						...common,
						settings: resetPlanSettings(modes, cfgClaudeResets.get(settings)),
						reports,
						statuses: claudeResetStatusesFromReports(storage.oauth.accounts(provider), reports),
					})
				: planCodexResetRedemptions({
						...common,
						settings: resetPlanSettings(modes, cfgCodexResets.get(settings)),
						identity: undefined,
						reports: reports.map((entry, index) => ({
							...entry,
							metadata: { ...entry.metadata, resetCreditCredentialId: index + 1 },
						})),
					});
		return actions.map(({ target, window }) => ({ account: target.accountId, window }));
	}

	it("follows live consent changes: unset and no rank as before, yes uses the expiring reset", async () => {
		const accounts = {
			plain: { used: 0.5, resetsIn: 3 * DAY },
			saved: { used: 0.3, resetsIn: 6 * DAY, expiresIn: 6 * HOUR },
		};
		const { settings, sync, pick } = await pool("anthropic", accounts, {});
		expect(await pick()).toBe("plain");
		for (const [mode, expected] of [
			["yes", "saved"],
			["no", "plain"],
		] as const) {
			cfgClaudeResetsAutoRedeemWeekly.set(settings, mode);
			await Promise.resolve();
			await sync.settled();
			expect(await pick()).toBe(expected);
		}
	});

	it("ranks as before in a host that never checks for expiring resets", async () => {
		const accounts = {
			plain: { used: 0.5, resetsIn: 3 * DAY },
			saved: { used: 0.3, resetsIn: 6 * DAY, expiresIn: 6 * HOUR },
		};
		const consent = { "claudeResets.autoRedeemWeekly": "yes" };
		const interactive = await pool("anthropic", accounts, consent);
		expect(await interactive.pick()).toBe("saved");
		cfgUsageRefreshInterval.set(interactive.settings, "off");
		await Promise.resolve();
		await interactive.sync.settled();
		expect(await interactive.pick()).toBe("plain");

		setInteractiveHost(false);
		expect(await (await pool("anthropic", accounts, consent)).pick()).toBe("plain");
	});

	it("leaves Codex ranking alone when expiring resets are not salvaged", async () => {
		const accounts = {
			plain: { used: 0.5, resetsIn: 3 * DAY },
			saved: { used: 0.3, resetsIn: 6 * DAY, expiresIn: 6 * HOUR },
		};
		const { settings, sync, pick } = await pool("openai-codex", accounts, { "codexResets.autoRedeemWeekly": "yes" });
		expect(await pick()).toBe("saved");
		cfgCodexResetsExpirySalvage.set(settings, false);
		await Promise.resolve();
		await sync.settled();
		expect(await pick()).toBe("plain");
	});

	describe.each([
		["anthropic", "claudeResets"],
		["openai-codex", "codexResets"],
	] as const)("%s", (provider, group) => {
		it("uses the account whose reset the salvage planner spends first", async () => {
			const accounts = {
				plain: { used: 0.5, resetsIn: 3 * DAY },
				later: { used: 0.5, resetsIn: 6 * DAY, expiresIn: 10 * HOUR },
				sooner: { used: 0.5, resetsIn: 6 * DAY, expiresIn: 5 * HOUR },
			};
			const accountPool = await pool(provider, accounts, { [`${group}.autoRedeemWeekly`]: "yes" });
			expect(salvages(provider, accountPool).map(({ account }) => account)).toEqual(["sooner", "later"]);
			expect(await accountPool.pick()).toBe("sooner");
		});

		// The reset expires within the current 5h window, which is the fuller one, so its key decides.
		it.each([
			{ fiveHour: "no", weekly: "yes", spends: [], picked: "plain" },
			{ fiveHour: "unset", weekly: "yes", spends: [{ account: "saved", window: "5h" }], picked: "plain" },
			{ fiveHour: "yes", weekly: "no", spends: [{ account: "saved", window: "5h" }], picked: "saved" },
		] as const)(
			"ranks by the consent of the fullest window: 5h $fiveHour, weekly $weekly",
			async ({ fiveHour, weekly, spends, picked }) => {
				const accounts = {
					plain: { used: 0.5, resetsIn: 3 * DAY },
					saved: { used: 0.4, resetsIn: 6 * DAY, expiresIn: HOUR, shortUsed: 0.6 },
				};
				const accountPool = await pool(provider, accounts, {
					[`${group}.autoRedeem5h`]: fiveHour,
					[`${group}.autoRedeemWeekly`]: weekly,
				});
				expect(salvages(provider, accountPool)).toEqual([...spends]);
				expect(await accountPool.pick()).toBe(picked);
			},
		);

		// The current 5h window ends long before the reset is salvaged, so its usage now decides nothing.
		it.each([
			{ fiveHour: "yes", weekly: "no", spends: [], picked: "plain" },
			{ fiveHour: "yes", weekly: "unset", spends: [{ account: "saved", window: "weekly" }], picked: "plain" },
			{ fiveHour: "no", weekly: "yes", spends: [{ account: "saved", window: "weekly" }], picked: "saved" },
			{ fiveHour: "unset", weekly: "yes", spends: [{ account: "saved", window: "weekly" }], picked: "saved" },
		] as const)(
			"ranks a reset days away by the weekly consent: 5h $fiveHour, weekly $weekly",
			async ({ fiveHour, weekly, spends, picked }) => {
				const accounts = {
					plain: { used: 0.5, resetsIn: 3 * DAY },
					saved: { used: 0.4, resetsIn: 6 * DAY, expiresIn: 2 * DAY, shortUsed: 0.6 },
				};
				const accountPool = await pool(provider, accounts, {
					[`${group}.autoRedeem5h`]: fiveHour,
					[`${group}.autoRedeemWeekly`]: weekly,
				});
				expect(await accountPool.pick()).toBe(picked);

				const nearExpiry = [
					report(provider, "saved", { used: 0.9, resetsIn: 4 * DAY, expiresIn: HOUR, shortUsed: 0.5 }),
				];
				expect(salvages(provider, { ...accountPool, reports: nearExpiry })).toEqual([...spends]);
			},
		);

		// Only the last five minutes salvage here, and the running 5h window may be the fullest by then.
		it.each([
			{ fiveHour: "no", weekly: "yes", picked: "plain" },
			{ fiveHour: "unset", weekly: "yes", picked: "plain" },
			{ fiveHour: "yes", weekly: "yes", picked: "saved" },
		] as const)(
			"needs both keys while the current 5h window can still overtake: 5h $fiveHour, weekly $weekly",
			async ({ fiveHour, weekly, picked }) => {
				const accounts = {
					plain: { used: 0.5, resetsIn: 3 * DAY },
					saved: { used: 0.4, resetsIn: 6 * DAY, expiresIn: HOUR, shortUsed: 0.3 },
				};
				const accountPool = await pool(provider, accounts, {
					[`${group}.autoRedeem5h`]: fiveHour,
					[`${group}.autoRedeemWeekly`]: weekly,
					[`${group}.salvageHorizonHours`]: 0,
				});
				expect(salvages(provider, accountPool)).toEqual([]);
				expect(await accountPool.pick()).toBe(picked);
			},
		);
	});
});
