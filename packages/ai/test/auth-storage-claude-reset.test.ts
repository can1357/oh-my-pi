import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
	AuthStorage,
	type ListResetCreditsOptions,
	type ResetCreditTarget,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai/auth-storage";
import { claudeUsageProvider } from "@oh-my-pi/pi-ai/usage/claude";
import { isRecord } from "@oh-my-pi/pi-ai/utils";
import { oauthCredential } from "./helpers/uai1";

interface ResetPost {
	path: string;
	body: Record<string, unknown>;
	bearer: string | null;
}

interface ResetState {
	program: "cedar_ember" | "juniper_tide";
	nextGrant: string;
	usable: boolean;
	remaining: number;
	weeklyUsed: number;
	discoveryStatus?: number;
	genericUsageEnabled?: boolean;
	response: unknown;
	responseStatus: number;
	/** Plain `/usage` leaves the programs unevaluated and every reset probe is rate-limited. */
	resetProbeFailing?: boolean;
	postGate?: Promise<void>;
	postArrived?: () => void;
	usageGate?: Promise<void>;
	usageArrived?: () => void;
}

const LOST_RESPONSE = { responseStatus: 502, response: { error: "upstream response lost" } };
const RESET_RESPONSE = { result: "reset", resets_left: 1, cleared: ["five_hour"] };
const DISCOVERY = "?cedar_ember=1&skip_spend=1";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function fixture(initial?: Partial<ResetState>) {
	const state: ResetState = {
		program: "cedar_ember",
		nextGrant: "saved-reset",
		usable: true,
		remaining: 2,
		weeklyUsed: 40,
		response: RESET_RESPONSE,
		responseStatus: 200,
		...initial,
	};
	const posts: ResetPost[] = [];
	const usageRequests: string[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			const url = new URL(request.url);
			if (request.method === "POST" && url.pathname.endsWith("/reset_rate_limits")) {
				const body: unknown = await request.json();
				if (!isRecord(body)) return new Response("invalid body", { status: 400 });
				posts.push({ path: url.pathname, body, bearer: request.headers.get("authorization") });
				state.postArrived?.();
				await state.postGate;
				return Response.json(state.response, { status: state.responseStatus });
			}
			if (url.pathname === "/api/oauth/usage") {
				usageRequests.push(url.search);
				state.usageArrived?.();
				await state.usageGate;
				// The incident's generic broker usage path is unavailable; live reset discovery still answers.
				if (!url.search && !state.genericUsageEnabled) return new Response("usage throttled", { status: 429 });
				if (state.resetProbeFailing && url.search !== "") {
					return Response.json({ error: "rate_limited" }, { status: 429 });
				}
				if (url.search && state.discoveryStatus) {
					return new Response("discovery throttled", {
						status: state.discoveryStatus,
						headers: { "retry-after": "7" },
					});
				}
				const hour = 3_600_000;
				return Response.json({
					five_hour: { utilization: 100, resets_at: new Date(Date.now() + 2 * hour).toISOString() },
					seven_day: { utilization: state.weeklyUsed, resets_at: new Date(Date.now() + 72 * hour).toISOString() },
					limits: [
						{
							kind: "weekly_scoped",
							percent: 100,
							resets_at: new Date(Date.now() + 72 * hour).toISOString(),
							scope: { model: { display_name: "Fable" } },
						},
					],
					cedar_ember: {
						eligible: state.program === "cedar_ember",
						at_limit: true,
						exhausted: ["five_hour"],
						next_grant_id: state.program === "cedar_ember" && state.usable ? state.nextGrant : null,
						grants:
							state.program === "cedar_ember"
								? [
										{
											id: state.nextGrant,
											label: "Saved session reset",
											resets_total: 2,
											resets_left: state.remaining,
											starts_at: new Date(Date.now() - hour).toISOString(),
											ends_at: new Date(Date.now() + 24 * hour).toISOString(),
											clears: ["five_hour"],
											paused: false,
											usable_now: state.usable,
											use_requires_limit: true,
											percent_used: { five_hour: 100 },
											blocking: [],
										},
									]
								: [],
					},
					juniper_tide: {
						eligible: state.program === "juniper_tide",
						in_experiment: state.program === "juniper_tide",
						available: state.usable && state.remaining > 0,
						arm: state.program === "juniper_tide" ? "reset" : "control",
					},
					...(state.resetProbeFailing ? { cedar_ember: null, juniper_tide: null } : {}),
				});
			}
			return new Response("not found", { status: 404 });
		},
	});
	cleanups.push(() => server.stop(true));
	// A shared store (the auth broker) is told when a provider's usage went stale.
	const staleUsageNotices: (string | undefined)[] = [];
	const store = Object.assign(await SqliteAuthCredentialStore.open(":memory:"), {
		invalidateUsageCache: async (provider?: string) => {
			staleUsageNotices.push(provider);
		},
	});
	// Only Claude usage: other default providers could reach the network via host API-key env vars.
	const storage = new AuthStorage(store, {
		usageProviderResolver: provider => (provider === "anthropic" ? claudeUsageProvider : undefined),
	});
	cleanups.push(() => storage.close());
	await storage.credentials.set(
		"anthropic",
		["org-a", "org-b"].map(orgId =>
			oauthCredential(orgId, {
				access: `token-${orgId}`,
				accountId: "shared-account",
				email: "same@example.com",
				orgId,
			}),
		),
	);
	const account = storage.oauth.accounts("anthropic").find(row => row.orgId === "org-b");
	if (!account) throw new Error("Expected independently stored organization credential");
	const target: ResetCreditTarget = {
		provider: "anthropic",
		credentialId: account.credentialId,
		creditId: "saved-reset",
	};
	const baseUrlResolver = () => server.url.origin;
	return {
		storage,
		store,
		posts,
		state,
		usageRequests,
		staleUsageNotices,
		target,
		baseUrlResolver,
		list: (options?: ListResetCreditsOptions) =>
			storage.resets.list({ provider: "anthropic", baseUrlResolver, ...options }),
		redeem: (overrides?: Partial<ResetCreditTarget>) =>
			storage.resets.redeem({ target: { ...target, ...overrides }, baseUrlResolver }),
	};
}

describe("Claude saved reset account safety", () => {
	it("spends only the selected durable credential when both organizations share an email", async () => {
		const f = await fixture();
		const statuses = await f.list();
		expect(new Set(statuses.map(status => status.credentialId)).size).toBe(2);
		const outcome = await f.redeem();
		expect(outcome.ok).toBe(true);
		expect(f.posts.map(post => [post.path, post.bearer])).toEqual([
			["/api/organizations/org-b/reset_rate_limits", "Bearer token-org-b"],
		]);
		const removed = await f.redeem({ credentialId: -1, email: "same@example.com" });
		expect(removed.code).toBe("no_account");
		expect(f.posts.length).toBe(1);
	});

	it("lists exact account quota evidence without a second generic usage request", async () => {
		const f = await fixture();
		const statuses = await f.list();
		for (const status of statuses) {
			expect(status.report?.metadata).toMatchObject({
				accountId: "shared-account",
				email: "same@example.com",
				orgId: status.orgId,
			});
			expect(status.report?.limits.map(limit => [limit.id, limit.amount?.usedFraction])).toEqual([
				["anthropic:5h", 1],
				["anthropic:7d", 0.4],
				["anthropic:7d:fable", 1],
			]);
			expect(Date.now() - (status.report?.fetchedAt ?? 0)).toBeLessThan(5_000);
		}
		expect(f.usageRequests).toEqual([DISCOVERY, DISCOVERY]);
	});

	it("coalesces live discovery while one caller aborts without cancelling its peer", async () => {
		const f = await fixture();
		const arrived = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		f.state.usageArrived = arrived.resolve;
		f.state.usageGate = release.promise;
		const controller = new AbortController();
		const cancelled = f.list({ sessionId: "first-task", signal: controller.signal }).then(
			() => false,
			() => true,
		);
		await arrived.promise;
		const surviving = f.list({
			sessionId: "second-task",
			signal: AbortSignal.timeout(5_000),
		});
		controller.abort();
		expect(await cancelled).toBe(true);
		release.resolve();
		const statuses = await surviving;
		expect(statuses.map(status => status.report?.metadata?.orgId).sort()).toEqual(["org-a", "org-b"]);
		expect(f.usageRequests).toEqual([DISCOVERY, DISCOVERY]);
	});

	it("returns provider throttle timing without spending or retrying discovery", async () => {
		const f = await fixture();
		f.state.discoveryStatus = 429;
		const statuses = await f.list();
		expect(statuses.map(status => status.retryAfterMs)).toEqual([7_000, 7_000]);
		expect(statuses.every(status => status.error !== undefined)).toBe(true);
		expect(f.usageRequests).toEqual([DISCOVERY, DISCOVERY]);
		expect(f.posts).toEqual([]);
	});

	it("allows fresh usage after a confirmed reset despite an earlier failed usage probe", async () => {
		const f = await fixture();
		await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		expect(f.usageRequests).toContain("");
		const outcome = await f.redeem();
		expect(outcome.ok).toBe(true);
		f.state.genericUsageEnabled = true;
		const reports = await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		expect(reports?.some(report => report.metadata?.orgId === "org-b")).toBe(true);
	});

	it("does not spend a new offer under an old confirmation", async () => {
		const f = await fixture();
		f.state.nextGrant = "new-offer";
		const outcome = await f.redeem();
		expect(outcome.code).toBe("offer_changed");
		expect(f.posts).toEqual([]);
	});

	it("retains the request ID after an indeterminate response so a multi-use grant cannot double-spend", async () => {
		const f = await fixture(LOST_RESPONSE);
		const first = await f.redeem();
		expect(first.ok).toBe(false);
		f.state.responseStatus = 200;
		f.state.response = { result: "cooldown" };
		const waiting = await f.redeem();
		expect(waiting.code).toBe("cooldown");
		f.state.response = RESET_RESPONSE;
		const retry = await f.redeem();
		expect(retry.ok).toBe(true);
		expect(f.posts).toHaveLength(3);
		const requestId = f.posts[0]?.body.request_id;
		expect(typeof requestId).toBe("string");
		expect(f.posts.map(post => post.body.request_id)).toEqual([requestId, requestId, requestId]);
	});

	it("does not spend again when a lost response is reconciled by the grant's lower balance", async () => {
		const f = await fixture(LOST_RESPONSE);
		await f.redeem();
		f.state.remaining = 1;
		const retry = await f.redeem();
		expect(retry.code).toBe("already_redeemed");
		expect(f.posts).toHaveLength(1);
	});

	it("spends a new grant once the lost response's grant has left the live offer", async () => {
		const f = await fixture(LOST_RESPONSE);
		await f.redeem();
		// The lost claim consumed its grant; the account later hit a wall again with a new one.
		f.state.nextGrant = "next-grant";
		f.state.responseStatus = 200;
		f.state.response = RESET_RESPONSE;
		const retry = await f.redeem({ creditId: "next-grant" });
		expect(retry.code).toBe("reset");
		expect(f.posts).toHaveLength(2);
		expect(f.posts[1]?.body.request_id).not.toBe(f.posts[0]?.body.request_id);
	});

	it("does not retry an uncertain Juniper spend without an idempotency key", async () => {
		const f = await fixture({ ...LOST_RESPONSE, program: "juniper_tide" });
		f.target.creditId = "juniper_tide";
		const first = await f.redeem();
		expect(first.ok).toBe(false);
		const retry = await f.redeem();
		expect(retry.code).toBe("reset_unconfirmed");
		expect(f.posts).toHaveLength(1);
		expect(f.posts[0]?.body).toEqual({ program: "juniper_tide" });
	});

	it("coalesces simultaneous manual and automatic attempts into one spend", async () => {
		const f = await fixture();
		const arrived = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		f.state.postArrived = arrived.resolve;
		f.state.postGate = release.promise;
		const first = f.redeem();
		await arrived.promise;
		const second = f.redeem();
		release.resolve();
		const outcomes = await Promise.all([first, second]);
		expect(outcomes.map(outcome => outcome.code)).toEqual(["reset", "reset"]);
		expect(f.posts).toHaveLength(1);
	});

	it.each([
		{
			label: "existing scoped and auth blocks",
			scopes: ["", "tier:fable", "auth", "account-policy"],
			weeklyUsed: 40,
			after: ["account-policy", "auth", "tier:fable"],
		},
		{ label: "legacy global block", scopes: [""], weeklyUsed: 40, after: ["tier:fable"] },
		{ label: "legacy global block with exhausted weekly quota", scopes: [""], weeklyUsed: 100, after: [""] },
	])("reconciles only the restored limit after spending with $label", async ({ scopes, weeklyUsed, after }) => {
		const f = await fixture({ weeklyUsed });
		const blockedUntilMs = Date.now() + 3_600_000;
		const credentialId = f.target.credentialId;
		for (const blockScope of scopes)
			f.storage.blocks.upsert({ credentialId, providerKey: "anthropic:oauth", blockScope, blockedUntilMs });
		expect((await f.redeem()).ok).toBe(true);
		expect(
			f.storage.blocks
				.list([credentialId])
				.map(block => block.blockScope)
				.sort(),
		).toEqual([...after]);
		expect(f.usageRequests).toEqual([DISCOVERY]);
	});

	it("does not carry a spent reset forward when the follow-up reset probe fails", async () => {
		const f = await fixture();
		f.state.genericUsageEnabled = true;
		const savedResetsByOrg = async () => {
			const reports = await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
			return Object.fromEntries(
				(reports ?? []).map(report => [report.metadata?.orgId, report.resetCredits?.availableCount]),
			);
		};
		expect(await savedResetsByOrg()).toEqual({ "org-a": 2, "org-b": 2 });
		const outcome = await f.redeem();
		expect(outcome.ok).toBe(true);

		f.state.resetProbeFailing = true;
		expect(await savedResetsByOrg()).toStrictEqual({ "org-a": 2, "org-b": undefined });
	});

	it("routes to the reset account when the post-reset usage refresh is throttled", async () => {
		const f = await fixture({ genericUsageEnabled: true });
		const keyOptions = { baseUrl: f.baseUrlResolver() };
		await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		expect((await f.redeem()).ok).toBe(true);

		// The usage endpoint throttles the refresh that should observe the reset.
		f.state.genericUsageEnabled = false;
		expect(await f.storage.keys.get("anthropic", "after-reset", keyOptions)).toBe("token-org-b");
		const reports = await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		const resetReport = reports?.find(report => report.metadata?.orgId === "org-b");
		expect(resetReport?.limits.map(limit => limit.id)).toEqual(["anthropic:7d", "anthropic:7d:fable"]);
	});

	it("keeps uncovered limits when a lost reset response is reconciled during a throttled refresh", async () => {
		const f = await fixture({ ...LOST_RESPONSE, genericUsageEnabled: true });
		await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		await f.redeem();
		f.state.remaining = 1;
		expect((await f.redeem()).code).toBe("already_redeemed");

		f.state.genericUsageEnabled = false;
		const reports = await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		const resetReport = reports?.find(report => report.metadata?.orgId === "org-b");
		expect(resetReport?.limits.map(limit => limit.id)).toEqual(["anthropic:7d", "anthropic:7d:fable"]);
		expect(f.staleUsageNotices).toEqual(["anthropic"]);
	});

	it("keeps a report fetched after a lost reset response when the spend is reconciled", async () => {
		const f = await fixture({ ...LOST_RESPONSE, genericUsageEnabled: true });
		await f.redeem();
		// This report postdates the lost spend: its exhausted 5h window is real.
		await f.storage.usage.invalidate("anthropic");
		await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		f.state.remaining = 1;
		expect((await f.redeem()).code).toBe("already_redeemed");

		f.state.genericUsageEnabled = false;
		const reports = await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		const resetReport = reports?.find(report => report.metadata?.orgId === "org-b");
		expect(resetReport?.limits.map(limit => limit.id)).toContain("anthropic:5h");
	});

	it.each([
		{ label: "a cooldown", code: "cooldown", answer: { responseStatus: 200, response: { result: "cooldown" } } },
		{ label: "HTTP 429", code: "rate_limited", answer: { responseStatus: 429, response: { error: "throttled" } } },
	])("keeps a report fetched after a lost spend when a retry is refused with $label", async ({ code, answer }) => {
		const f = await fixture({ ...LOST_RESPONSE, genericUsageEnabled: true });
		await f.redeem();
		// This report postdates the lost spend: its exhausted 5h window is real.
		await f.storage.usage.invalidate("anthropic");
		await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		// The refused retry spent nothing, so the lost spend still precedes the report.
		f.state.responseStatus = answer.responseStatus;
		f.state.response = answer.response;
		expect((await f.redeem()).code).toBe(code);
		f.state.remaining = 1;
		expect((await f.redeem()).code).toBe("already_redeemed");

		f.state.genericUsageEnabled = false;
		const reports = await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		const resetReport = reports?.find(report => report.metadata?.orgId === "org-b");
		expect(resetReport?.limits.map(limit => limit.id)).toContain("anthropic:5h");
	});

	it("drops restored quota when the spend comes in the same millisecond", async () => {
		const f = await fixture({ genericUsageEnabled: true });
		const now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		try {
			await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
			expect((await f.redeem()).ok).toBe(true);
		} finally {
			clock.mockRestore();
		}

		f.state.genericUsageEnabled = false;
		const reports = await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		const resetReport = reports?.find(report => report.metadata?.orgId === "org-b");
		expect(resetReport?.limits.map(limit => limit.id)).toEqual(["anthropic:7d", "anthropic:7d:fable"]);
		expect(resetReport?.resetCredits).toBeUndefined();
	});

	it("drops restored quota from a fetch that straddles a lost spend when it is reconciled", async () => {
		const f = await fixture({ ...LOST_RESPONSE, genericUsageEnabled: true });
		const arrived = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let arrivals = 0;
		f.state.usageArrived = () => {
			if (++arrivals === 2) arrived.resolve();
		};
		f.state.usageGate = release.promise;
		cleanups.push(() => release.resolve());
		let now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		cleanups.push(() => clock.mockRestore());

		// Both usage fetches start before the spend, but their responses remain pending.
		const refresh = f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		await arrived.promise;
		// Reset discovery must pass the gate while the two earlier fetches remain held.
		f.state.usageGate = undefined;
		f.state.usageArrived = undefined;
		expect((await f.redeem()).ok).toBe(false);

		// Parse and cache the old quota after the lost spend request has ended.
		now += 1;
		release.resolve();
		await refresh;
		f.state.remaining = 1;
		expect((await f.redeem()).code).toBe("already_redeemed");

		f.state.genericUsageEnabled = false;
		const reports = await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		const resetReport = reports?.find(report => report.metadata?.orgId === "org-b");
		expect(resetReport?.limits.map(limit => limit.id)).toEqual(["anthropic:7d", "anthropic:7d:fable"]);
		expect(resetReport?.resetCredits).toBeUndefined();
		expect(f.posts).toHaveLength(1);
	});

	it.each([
		{ label: "confirmation", lost: false },
		{ label: "late reconciliation", lost: true },
	])("drops restored quota fetched during a pending spend on $label", async ({ lost }) => {
		const f = await fixture({ genericUsageEnabled: true, ...(lost ? LOST_RESPONSE : {}) });
		const arrived = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		f.state.postArrived = arrived.resolve;
		f.state.postGate = release.promise;
		cleanups.push(() => release.resolve());
		let now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		cleanups.push(() => clock.mockRestore());

		const redemption = f.redeem();
		await arrived.promise;
		// A later fetch can still observe the old quota while the spend is pending.
		now += 1;
		await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		now += 1;
		release.resolve();
		const outcome = await redemption;
		expect(outcome.ok).toBe(!lost);
		if (lost) {
			f.state.remaining = 1;
			expect((await f.redeem()).code).toBe("already_redeemed");
		}

		f.state.genericUsageEnabled = false;
		const reports = await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		const resetReport = reports?.find(report => report.metadata?.orgId === "org-b");
		expect(resetReport?.limits.map(limit => limit.id)).toEqual(["anthropic:7d", "anthropic:7d:fable"]);
		expect(resetReport?.resetCredits).toBeUndefined();
		expect(f.posts).toHaveLength(1);
	});

	it("drops restored quota from a report another usage cache stored after a lost spend", async () => {
		const f = await fixture({ ...LOST_RESPONSE, genericUsageEnabled: true });
		await f.redeem();
		// Another process (or this one before a restart) caches a report after the
		// lost spend. Its fetch has no order that this usage cache can compare.
		const other = new AuthStorage(f.store, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsageProvider : undefined),
		});
		cleanups.push(() => other.close());
		await other.credentials.reload();
		const foreignReports = await other.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		const foreignReport = foreignReports?.find(report => report.metadata?.orgId === "org-b");
		expect(foreignReport?.limits.map(limit => limit.id)).toContain("anthropic:5h");
		f.state.remaining = 1;
		expect((await f.redeem()).code).toBe("already_redeemed");

		f.state.genericUsageEnabled = false;
		const reports = await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		const resetReport = reports?.find(report => report.metadata?.orgId === "org-b");
		expect(resetReport?.limits.map(limit => limit.id)).toEqual(["anthropic:7d", "anthropic:7d:fable"]);
		expect(resetReport?.resetCredits).toBeUndefined();
	});

	it("keeps a report fetched after a lost spend that a failed refresh stored again", async () => {
		const f = await fixture({ ...LOST_RESPONSE, genericUsageEnabled: true });
		await f.redeem();
		await f.storage.usage.invalidate("anthropic");
		await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		// Past the report's 5-minute freshness, a throttled refresh stores the
		// report again as its fallback.
		const staleAt = Date.now() + 5 * 60_000 + 1;
		const clock = spyOn(Date, "now").mockImplementation(() => staleAt);
		cleanups.push(() => clock.mockRestore());
		f.state.genericUsageEnabled = false;
		await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		f.state.remaining = 1;
		expect((await f.redeem()).code).toBe("already_redeemed");

		const reports = await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		const resetReport = reports?.find(report => report.metadata?.orgId === "org-b");
		expect(resetReport?.limits.map(limit => limit.id)).toContain("anthropic:5h");
	});

	it("keeps a report fetched after a lost spend when merged headers replaced no restored row", async () => {
		const f = await fixture({ ...LOST_RESPONSE, genericUsageEnabled: true });
		await f.redeem();
		await f.storage.usage.invalidate("anthropic");
		await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		// Response headers update the report's weekly row only. Their request
		// cannot be ordered against the spend, but the spend restored no row they wrote.
		expect(f.storage.sessions.pin("anthropic", "header-session", f.target.credentialId)).toBe(true);
		const weeklyReset = String(Math.floor(Date.now() / 1000) + 72 * 3600);
		const headers = {
			"anthropic-ratelimit-unified-7d-utilization": "0.4",
			"anthropic-ratelimit-unified-7d-reset": weeklyReset,
			"anthropic-ratelimit-unified-7d-status": "allowed",
		};
		const options = { sessionId: "header-session", baseUrl: f.baseUrlResolver() };
		expect(f.storage.usage.ingestHeaders("anthropic", headers, options)).toBe(true);
		f.state.remaining = 1;
		expect((await f.redeem()).code).toBe("already_redeemed");

		f.state.genericUsageEnabled = false;
		const reports = await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		const resetReport = reports?.find(report => report.metadata?.orgId === "org-b");
		expect(resetReport?.limits.map(limit => limit.id)).toContain("anthropic:5h");
	});

	it("drops restored quota when headers replaced a restored row after a lost spend", async () => {
		const f = await fixture({ ...LOST_RESPONSE, genericUsageEnabled: true });
		await f.redeem();
		await f.storage.usage.invalidate("anthropic");
		await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		// Response headers replace the 5h row the spend restores. The request that
		// returned them cannot be ordered against the spend.
		expect(f.storage.sessions.pin("anthropic", "header-session", f.target.credentialId)).toBe(true);
		const sessionReset = String(Math.floor(Date.now() / 1000) + 2 * 3600);
		const headers = {
			"anthropic-ratelimit-unified-5h-utilization": "1",
			"anthropic-ratelimit-unified-5h-reset": sessionReset,
			"anthropic-ratelimit-unified-5h-status": "rejected",
		};
		const options = { sessionId: "header-session", baseUrl: f.baseUrlResolver() };
		expect(f.storage.usage.ingestHeaders("anthropic", headers, options)).toBe(true);
		f.state.remaining = 1;
		expect((await f.redeem()).code).toBe("already_redeemed");

		f.state.genericUsageEnabled = false;
		const reports = await f.storage.usage.reports({ baseUrlResolver: f.baseUrlResolver });
		const resetReport = reports?.find(report => report.metadata?.orgId === "org-b");
		expect(resetReport?.limits.map(limit => limit.id)).toEqual(["anthropic:7d", "anthropic:7d:fable"]);
		expect(resetReport?.resetCredits).toBeUndefined();
	});
});
