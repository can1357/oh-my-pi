import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { matchesUsageAccount } from "@oh-my-pi/pi-ai/auth/usage-report";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageFetchParams, UsageLimit, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { devinUsageProvider } from "@oh-my-pi/pi-ai/usage/devin";
import {
	BillingStrategy,
	DevinPlanInfoSchema,
	GetUserStatusRequestSchema,
	GetUserStatusResponseSchema,
	type Metadata,
	PlanInfoSchema,
	PlanStatusSchema,
	TeamsTier,
	TimestampSchema,
	UserStatusSchema,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, fromBinary, type InferMessage, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

const USER_STATUS_URL = "https://server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus";
const PLAN_START_MS = 1_767_225_600_000;
const PLAN_END_MS = 1_769_904_000_000;
const DAILY_RESET_SECONDS = 1_767_312_000n;
const WEEKLY_RESET_SECONDS = 1_767_830_400n;

function timestampFromMs(timestamp: number) {
	return create(TimestampSchema, {
		seconds: BigInt(Math.floor(timestamp / 1_000)),
		nanos: (timestamp % 1_000) * 1_000_000,
	});
}
/** Mirrors the provider's `Metadata.os` mapping so the assertion holds on every host. */
const EXPECTED_OS = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";

type Plan = Partial<InferMessage<typeof PlanInfoSchema>> & { orgId?: string; accountDisplayName?: string };
type Status = Partial<InferMessage<typeof UserStatusSchema> & InferMessage<typeof PlanStatusSchema>>;

function userStatusPayload(
	{ orgId, accountDisplayName, ...plan }: Plan,
	{ email, userId, teamId, ...status }: Status,
): Uint8Array {
	return toBinary(
		GetUserStatusResponseSchema,
		create(GetUserStatusResponseSchema, {
			planInfo: create(PlanInfoSchema, {
				...plan,
				isDevin: true,
				devinInfo: create(DevinPlanInfoSchema, { orgId, accountDisplayName }),
			}),
			userStatus: create(UserStatusSchema, {
				email,
				userId,
				teamId,
				teamsTier: plan.teamsTier,
				planStatus: create(PlanStatusSchema, {
					planStart: timestampFromMs(PLAN_START_MS),
					planEnd: timestampFromMs(PLAN_END_MS),
					...status,
				}),
			}),
		}),
	);
}

interface Capture {
	url?: string;
	headers?: Headers;
	metadata?: Metadata;
}

function mockFetch(payload: Uint8Array, capture: Capture, init?: { gzip?: boolean; status?: number }): FetchImpl {
	return (input, requestInit) => {
		capture.url = String(input);
		capture.headers = new Headers(requestInit?.headers);
		const body = requestInit?.body as Uint8Array;
		capture.metadata = fromBinary(GetUserStatusRequestSchema, new Uint8Array(body)).metadata;
		const status = init?.status ?? 200;
		const bytes = init?.gzip ? new Uint8Array(gzipSync(payload)) : payload;
		return Promise.resolve(
			new Response(status === 200 ? bytes : "denied", {
				status,
				headers: { "content-type": "application/proto" },
			}),
		);
	};
}

function params(token: string, type: "oauth" | "api_key" = "oauth"): UsageFetchParams {
	return {
		provider: "devin",
		credential: type === "oauth" ? { type, accessToken: token } : { type, apiKey: token },
		accountKey: "devin-account",
	};
}

function limitById(report: UsageReport, id: string): UsageLimit {
	const limit = report.limits.find(entry => entry.id === id);
	if (!limit) throw new Error(`missing limit ${id}: ${report.limits.map(entry => entry.id).join(", ")}`);
	return limit;
}

describe("Devin account usage", () => {
	test("sends the native CLI identity and maps credits, quota windows and account metadata", async () => {
		const payload = userStatusPayload(
			{
				planName: "Devin Teams",
				teamsTier: TeamsTier.DEVIN_TEAMS,
				billingStrategy: BillingStrategy.QUOTA,
				monthlyPromptCredits: 500,
				monthlyFlowCredits: 1000,
				monthlyFlexCreditPurchaseAmount: 200,
				orgId: "org-42",
				accountDisplayName: "Acme Robotics",
			},
			{
				email: "will@example.com",
				userId: "user-7",
				teamId: "team-9",
				usedPromptCredits: 125,
				availablePromptCredits: 375,
				usedFlowCredits: 250,
				availableFlowCredits: 800,
				usedFlexCredits: 50,
				availableFlexCredits: 150,
				dailyQuotaRemainingPercent: 40,
				dailyQuotaResetAtUnix: DAILY_RESET_SECONDS,
				weeklyQuotaRemainingPercent: 75,
				weeklyQuotaResetAtUnix: WEEKLY_RESET_SECONDS,
				overageBalanceMicros: 2_500_000n,
			},
		);
		const capture: Capture = {};

		const report = await devinUsageProvider.fetchUsage(params("header.payload.signature"), {
			fetch: mockFetch(payload, capture),
		});

		expect(capture.url).toBe(USER_STATUS_URL);
		expect(capture.headers?.get("content-type")).toBe("application/proto");
		expect(capture.headers?.get("connect-protocol-version")).toBe("1");
		expect(capture.metadata).toMatchObject({
			apiKey: "devin-session-token$header.payload.signature",
			ideName: "devin-cli",
			ideType: "chisel",
			extensionName: "chisel",
			ideVersion: "3000.12.57",
			extensionVersion: "3000.12.57",
			locale: "en",
			os: EXPECTED_OS,
		});

		if (!report) throw new Error("expected a usage report");
		const prompt = limitById(report, "devin:credits:prompt");
		expect(prompt.amount).toEqual({
			used: 125,
			remaining: 375,
			limit: 500,
			usedFraction: 0.25,
			remainingFraction: 0.75,
			unit: "unknown",
		});
		expect(prompt.window).toEqual({
			id: "monthly",
			label: "Plan Period",
			durationMs: PLAN_END_MS - PLAN_START_MS,
			resetsAt: PLAN_END_MS,
		});
		expect(prompt.scope).toEqual({
			provider: "devin",
			accountId: "user-7",
			orgId: "org-42",
			tier: "Devin Teams",
			windowId: "monthly",
		});
		expect(prompt.status).toBe("ok");
		expect(limitById(report, "devin:credits:flow").amount.usedFraction).toBe(0.25);
		expect(limitById(report, "devin:credits:flex").amount.usedFraction).toBe(0.25);

		const daily = limitById(report, "devin:quota:daily");
		expect(daily.amount).toEqual({
			used: 60,
			limit: 100,
			remaining: 40,
			usedFraction: 0.6,
			remainingFraction: 0.4,
			unit: "percent",
		});
		expect(daily.window?.resetsAt).toBe(Number(DAILY_RESET_SECONDS) * 1000);
		expect(daily.window?.durationMs).toBe(24 * 60 * 60 * 1000);
		const weekly = limitById(report, "devin:quota:weekly");
		expect(weekly.amount.usedFraction).toBe(0.25);
		expect(weekly.scope.windowId).toBe("7d");
		expect(weekly.window?.durationMs).toBe(7 * 24 * 60 * 60 * 1000);
		expect(weekly.window?.resetsAt).toBe(Number(WEEKLY_RESET_SECONDS) * 1000);

		expect(report.metadata).toEqual({
			source: "seat-management",
			email: "will@example.com",
			accountId: "user-7",
			orgId: "org-42",
			orgName: "Acme Robotics",
			planType: "Devin Teams",
			sweFree: true,
			planEnd: PLAN_END_MS,
			overageBalanceUsd: 2.5,
		});
		expect(report.notes).toEqual(["Overage balance: $2.50"]);
	});

	test("encodes the credential by its shape, whichever way it is stored", async () => {
		// OMP's Devin login stores the bare session token as an API key; legacy
		// Windsurf keys can be stored as either kind and are rejected when prefixed.
		const payload = userStatusPayload({ planName: "Devin Pro" }, { userId: "user-1" });
		const sent = async (token: string, type: "oauth" | "api_key") => {
			const capture: Capture = {};
			const report = await devinUsageProvider.fetchUsage(params(token, type), {
				fetch: mockFetch(payload, capture),
			});
			expect(report?.metadata?.accountId).toBe("user-1");
			return capture.metadata?.apiKey;
		};
		expect(await sent("header.payload.signature", "api_key")).toBe("devin-session-token$header.payload.signature");
		expect(await sent("sk-ws-01-legacy", "api_key")).toBe("sk-ws-01-legacy");
		expect(await sent("sk-ws-01-legacy", "oauth")).toBe("sk-ws-01-legacy");
	});

	test("decodes a gzip-encoded response body and keeps an already-prefixed session token", async () => {
		const payload = userStatusPayload(
			{ planName: "Devin Pro", monthlyPromptCredits: 400 },
			{ userId: "user-1", usedPromptCredits: 400, availablePromptCredits: 0 },
		);
		const capture: Capture = {};

		const report = await devinUsageProvider.fetchUsage(params("devin-session-token$already", "api_key"), {
			fetch: mockFetch(payload, capture, { gzip: true }),
		});

		expect(capture.metadata?.apiKey).toBe("devin-session-token$already");
		if (!report) throw new Error("expected a usage report");
		expect(limitById(report, "devin:credits:prompt").status).toBe("exhausted");
	});

	test("omits percent windows for credit-billed plans and falls back to the tier label", async () => {
		const payload = userStatusPayload(
			{
				teamsTier: TeamsTier.DEVIN_PRO,
				billingStrategy: BillingStrategy.CREDITS,
				monthlyPromptCredits: 500,
			},
			{ userId: "user-3", usedPromptCredits: 10, availablePromptCredits: 490 },
		);

		const report = await devinUsageProvider.fetchUsage(params("raw-token"), {
			fetch: mockFetch(payload, {}),
		});

		if (!report) throw new Error("expected a usage report");
		expect(report.limits.map(limit => limit.id)).toEqual(["devin:credits:prompt"]);
		expect(report.metadata?.planType).toBe("Devin Pro");
		expect(report.notes).toBeUndefined();
	});

	test("hides a quota window the plan marks hidden", async () => {
		const payload = userStatusPayload(
			{ billingStrategy: BillingStrategy.QUOTA, hideDailyQuota: true },
			{
				userId: "user-4",
				dailyQuotaRemainingPercent: 90,
				dailyQuotaResetAtUnix: DAILY_RESET_SECONDS,
				weeklyQuotaRemainingPercent: 50,
				weeklyQuotaResetAtUnix: WEEKLY_RESET_SECONDS,
			},
		);

		const report = await devinUsageProvider.fetchUsage(params("raw-token"), {
			fetch: mockFetch(payload, {}),
		});

		if (!report) throw new Error("expected a usage report");
		expect(report.limits.map(limit => limit.id)).toEqual(["devin:quota:weekly"]);
	});

	test("returns null when the seat-management call is rejected", async () => {
		const warnings: string[] = [];
		const report = await devinUsageProvider.fetchUsage(params("raw-token"), {
			fetch: mockFetch(userStatusPayload({}, {}), {}, { status: 401 }),
			logger: {
				debug: () => {},
				warn: message => {
					warnings.push(message);
				},
			},
		});

		expect(report).toBeNull();
		expect(warnings).toEqual(["Devin user status fetch failed"]);
	});

	test("maps ACU consumption and limit for ACU-billed enterprise plans while preserving teamId org attribution", async () => {
		// Real enterprise GetUserStatus responses omit devinInfo on the top-level planInfo,
		// populating it only on userStatus.planStatus.planInfo while reporting -1 prompt credits.
		const payload = toBinary(
			GetUserStatusResponseSchema,
			create(GetUserStatusResponseSchema, {
				planInfo: create(PlanInfoSchema, {
					teamsTier: TeamsTier.DEVIN_ENTERPRISE,
					planName: "Cognition Platform (Enterprise)",
					monthlyPromptCredits: -1,
					isDevin: true,
					billingStrategy: BillingStrategy.ACU,
				}),
				userStatus: create(UserStatusSchema, {
					email: "eng@acme.com",
					userId: "user-ent-1",
					teamId: "devin-team$account-fallback",
					teamsTier: TeamsTier.DEVIN_ENTERPRISE,
					planStatus: create(PlanStatusSchema, {
						planInfo: create(PlanInfoSchema, {
							teamsTier: TeamsTier.DEVIN_ENTERPRISE,
							planName: "Cognition Platform (Enterprise)",
							monthlyPromptCredits: -1,
							isDevin: true,
							billingStrategy: BillingStrategy.ACU,
							devinInfo: create(DevinPlanInfoSchema, {
								orgId: "org-ent-42",
								accountDisplayName: "Acme Corp",
							}),
						}),
						planStart: timestampFromMs(PLAN_START_MS),
						planEnd: timestampFromMs(PLAN_END_MS),
						availablePromptCredits: -1,
						acuConsumed: 456.3322495,
						acuLimit: 6667,
						primaryAcuLimit: 6667,
					}),
				}),
			}),
		);

		const report = await devinUsageProvider.fetchUsage(params("header.payload.signature"), {
			fetch: mockFetch(payload, {}),
		});

		if (!report) throw new Error("expected a usage report");
		expect(report.limits.map(limit => limit.id)).toEqual(["devin:acu"]);
		const acu = limitById(report, "devin:acu");
		expect(acu.label).toBe("ACU");
		expect(acu.amount.used).toBeCloseTo(456.3322495, 6);
		expect(acu.amount.limit).toBe(6667);
		expect(acu.amount.remaining).toBeCloseTo(6667 - 456.3322495, 6);
		expect(acu.amount.usedFraction).toBeCloseTo(456.3322495 / 6667, 6);
		expect(acu.amount.remainingFraction).toBeCloseTo(1 - 456.3322495 / 6667, 6);
		expect(acu.amount.unit).toBe("credits");
		expect(acu.status).toBe("ok");
		expect(acu.window).toEqual({
			id: "monthly",
			label: "Plan Period",
			durationMs: PLAN_END_MS - PLAN_START_MS,
			resetsAt: PLAN_END_MS,
		});
		expect(acu.scope).toEqual({
			provider: "devin",
			accountId: "user-ent-1",
			orgId: "devin-team$account-fallback",
			tier: "Cognition Platform (Enterprise)",
			windowId: "monthly",
		});
		expect(report.metadata).toEqual({
			source: "seat-management",
			email: "eng@acme.com",
			accountId: "user-ent-1",
			orgId: "devin-team$account-fallback",
			orgName: "Acme Corp",
			planType: "Cognition Platform (Enterprise)",
			planEnd: PLAN_END_MS,
		});
		// Existing OAuth logins saved under userStatus.teamId must stay attributable.
		expect(
			matchesUsageAccount(report, {
				provider: "devin",
				email: "eng@acme.com",
				accountId: "user-ent-1",
				orgId: "devin-team$account-fallback",
			}),
		).toBe(true);
	});

	test("falls back to primaryAcuLimit, caps over-limit ACU, and respects overage funding", async () => {
		const primaryOnly = await devinUsageProvider.fetchUsage(params("raw-token"), {
			fetch: mockFetch(
				userStatusPayload(
					{ planName: "Devin Enterprise", billingStrategy: BillingStrategy.ACU },
					{ userId: "user-primary", acuConsumed: 0, acuLimit: 0, primaryAcuLimit: 1000 },
				),
				{},
			),
		});
		if (!primaryOnly) throw new Error("expected primaryAcuLimit report");
		expect(limitById(primaryOnly, "devin:acu").amount).toEqual({
			used: 0,
			limit: 1000,
			remaining: 1000,
			usedFraction: 0,
			remainingFraction: 1,
			unit: "credits",
		});

		const exhausted = await devinUsageProvider.fetchUsage(params("raw-token"), {
			fetch: mockFetch(
				userStatusPayload(
					{ planName: "Devin Enterprise", billingStrategy: BillingStrategy.ACU },
					{ userId: "user-spent", acuConsumed: 700, acuLimit: 500 },
				),
				{},
			),
		});
		if (!exhausted) throw new Error("expected exhausted ACU report");
		const exhaustedLimit = limitById(exhausted, "devin:acu");
		expect(exhaustedLimit.amount.remaining).toBe(0);
		expect(exhaustedLimit.amount.usedFraction).toBe(1);
		expect(exhaustedLimit.status).toBe("exhausted");

		const funded = await devinUsageProvider.fetchUsage(params("raw-token"), {
			fetch: mockFetch(
				userStatusPayload(
					{ planName: "Devin Enterprise", billingStrategy: BillingStrategy.ACU },
					{ userId: "user-funded", acuConsumed: 500, acuLimit: 500, overageBalanceMicros: 5_000_000n },
				),
				{},
			),
		});
		if (!funded) throw new Error("expected funded ACU report");
		expect(limitById(funded, "devin:acu").status).toBe("warning");

		const uncapped = await devinUsageProvider.fetchUsage(params("raw-token"), {
			fetch: mockFetch(
				userStatusPayload(
					{ planName: "Devin Enterprise", billingStrategy: BillingStrategy.ACU },
					{ userId: "user-uncapped", acuConsumed: 42.5, acuLimit: 0, primaryAcuLimit: 0 },
				),
				{},
			),
		});
		if (!uncapped) throw new Error("expected uncapped ACU report");
		const uncappedLimit = limitById(uncapped, "devin:acu");
		expect(uncappedLimit.amount).toEqual({ used: 42.5, unit: "credits" });
		expect(uncappedLimit.status).toBe("unknown");
	});

	test("reports dollar spend limits for enterprise accounts with plan-period USD caps", async () => {
		const report = await devinUsageProvider.fetchUsage(params("raw-token"), {
			fetch: mockFetch(
				userStatusPayload(
					{ planName: "Devin Enterprise", billingStrategy: BillingStrategy.ACU },
					{
						userId: "user-usd",
						dollarsConsumed: 1250.5,
						dollarsLimit: 5000,
						primaryDollarsLimit: 5000,
					},
				),
				{},
			),
		});
		if (!report) throw new Error("expected dollar spend report");
		expect(report.limits.map(limit => limit.id)).toEqual(["devin:dollars"]);
		const dollars = limitById(report, "devin:dollars");
		expect(dollars.label).toBe("Spend");
		expect(dollars.window).toEqual({
			id: "monthly",
			label: "Plan Period",
			durationMs: PLAN_END_MS - PLAN_START_MS,
			resetsAt: PLAN_END_MS,
		});
		expect(dollars.amount).toEqual({
			used: 1250.5,
			limit: 5000,
			remaining: 3749.5,
			usedFraction: 1250.5 / 5000,
			remainingFraction: 3749.5 / 5000,
			unit: "usd",
		});
		expect(dollars.status).toBe("ok");

		const primaryOnly = await devinUsageProvider.fetchUsage(params("raw-token"), {
			fetch: mockFetch(
				userStatusPayload(
					{ planName: "Devin Enterprise", billingStrategy: BillingStrategy.ACU },
					{ userId: "user-usd-primary", dollarsConsumed: 0, dollarsLimit: 0, primaryDollarsLimit: 2500 },
				),
				{},
			),
		});
		if (!primaryOnly) throw new Error("expected primaryDollarsLimit report");
		expect(limitById(primaryOnly, "devin:dollars").amount).toEqual({
			used: 0,
			limit: 2500,
			remaining: 2500,
			usedFraction: 0,
			remainingFraction: 1,
			unit: "usd",
		});

		const exhausted = await devinUsageProvider.fetchUsage(params("raw-token"), {
			fetch: mockFetch(
				userStatusPayload(
					{ planName: "Devin Enterprise", billingStrategy: BillingStrategy.ACU },
					{ userId: "user-usd-spent", dollarsConsumed: 6000, dollarsLimit: 5000 },
				),
				{},
			),
		});
		if (!exhausted) throw new Error("expected exhausted dollar report");
		const exhaustedLimit = limitById(exhausted, "devin:dollars");
		expect(exhaustedLimit.amount.remaining).toBe(0);
		expect(exhaustedLimit.amount.usedFraction).toBe(1);
		expect(exhaustedLimit.status).toBe("exhausted");

		const funded = await devinUsageProvider.fetchUsage(params("raw-token"), {
			fetch: mockFetch(
				userStatusPayload(
					{ planName: "Devin Enterprise", billingStrategy: BillingStrategy.ACU },
					{
						userId: "user-usd-funded",
						dollarsConsumed: 5000,
						dollarsLimit: 5000,
						overageBalanceMicros: 5_000_000n,
					},
				),
				{},
			),
		});
		if (!funded) throw new Error("expected funded dollar report");
		expect(limitById(funded, "devin:dollars").status).toBe("warning");

		const uncapped = await devinUsageProvider.fetchUsage(params("raw-token"), {
			fetch: mockFetch(
				userStatusPayload(
					{ planName: "Devin Enterprise", billingStrategy: BillingStrategy.ACU },
					{ userId: "user-usd-uncapped", dollarsConsumed: 42.5, dollarsLimit: 0, primaryDollarsLimit: 0 },
				),
				{},
			),
		});
		if (!uncapped) throw new Error("expected uncapped dollar report");
		const uncappedLimit = limitById(uncapped, "devin:dollars");
		expect(uncappedLimit.amount).toEqual({ used: 42.5, unit: "usd" });
		expect(uncappedLimit.status).toBe("unknown");

		const both = await devinUsageProvider.fetchUsage(params("raw-token"), {
			fetch: mockFetch(
				userStatusPayload(
					{ planName: "Devin Enterprise", billingStrategy: BillingStrategy.ACU },
					{
						userId: "user-both",
						acuConsumed: 100,
						acuLimit: 500,
						dollarsConsumed: 200,
						dollarsLimit: 1000,
					},
				),
				{},
			),
		});
		if (!both) throw new Error("expected combined ACU + dollar report");
		expect(both.limits.map(limit => limit.id)).toEqual(["devin:acu", "devin:dollars"]);
	});

	test("supports only devin credentials that carry a session token", () => {
		expect(devinUsageProvider.supports?.(params("raw-token"))).toBe(true);
		expect(devinUsageProvider.supports?.(params("raw-token", "api_key"))).toBe(true);
		expect(devinUsageProvider.supports?.(params(""))).toBe(false);
		expect(devinUsageProvider.supports?.({ ...params("raw-token"), provider: "cursor" })).toBe(false);
	});
});

/** Far-future reset so the quota windows stay current whatever the run date. */
const FUTURE_RESET_SECONDS = 4_102_444_800n;

/**
 * Stores one Devin login per token, all under one email, and answers each login's
 * GetUserStatus with its weekly quota left (percent), on-demand balance (micros),
 * optional plan tier, and a plan-period prompt-credit bucket already spent.
 */
async function devinLogins(logins: Record<string, [number, bigint, TeamsTier?]>) {
	const store = await SqliteAuthCredentialStore.open(":memory:");
	const tokens = Object.keys(logins);
	await new AuthStorage(store).credentials.set(
		"devin",
		tokens.map(token => ({ type: "oauth" as const, access: token, refresh: token, expires: 4_102_444_800_000 })),
	);
	const usageFetch = Object.assign(
		async (_input: string | URL | Request, init?: RequestInit) => {
			const request = fromBinary(GetUserStatusRequestSchema, new Uint8Array(init?.body as Uint8Array));
			const [weeklyQuotaRemainingPercent, overageBalanceMicros, teamsTier] =
				logins[tokens.find(token => request.metadata?.apiKey.includes(token)) ?? ""];
			const payload = userStatusPayload(
				{ teamsTier, billingStrategy: BillingStrategy.QUOTA, hideDailyQuota: true, monthlyPromptCredits: 500 },
				{
					email: "will@example.com",
					userId: "user-1",
					usedPromptCredits: 500,
					weeklyQuotaRemainingPercent,
					weeklyQuotaResetAtUnix: FUTURE_RESET_SECONDS,
					overageBalanceMicros,
				},
			);
			return new Response(payload, { headers: { "content-type": "application/proto" } });
		},
		{ preconnect: fetch.preconnect },
	);
	return { store, usageFetch };
}

describe("Devin login ranking", () => {
	test("serves sessions from the login with quota left, moving one pinned on a spent login", async () => {
		const { store, usageFetch } = await devinLogins({ "spent-token": [0, 150_000_000n], "quota-token": [82, 0n] });
		try {
			// Without ranking, sessions take the logins in turn; pin one on the spent login.
			const unranked = new AuthStorage(store, { usageFetch, rankingStrategyResolver: () => undefined });
			await unranked.reload();
			let pinned: string | undefined;
			for (let i = 0; i < 4 && pinned === undefined; i += 1) {
				if ((await unranked.keys.get("devin", `pinned-${i}`))?.includes("spent-token")) pinned = `pinned-${i}`;
			}
			if (pinned === undefined) throw new Error("expected a session on the spent login");

			const storage = new AuthStorage(store, { usageFetch });
			await storage.reload();
			expect(await storage.keys.get("devin", pinned)).toContain("quota-token");
			expect(await storage.keys.get("devin", "fresh")).toContain("quota-token");
		} finally {
			store.close();
		}
	});

	test("falls back to the login its on-demand balance funds once every quota is spent", async () => {
		const { store, usageFetch } = await devinLogins({ "empty-token": [0, 0n], "funded-token": [0, 150_000_000n] });
		try {
			const storage = new AuthStorage(store, { usageFetch });
			await storage.reload();
			expect(await storage.keys.get("devin", "session")).toContain("funded-token");
		} finally {
			store.close();
		}
	});
});

describe("Devin free SWE models", () => {
	async function spentHealth(teamsTier: TeamsTier, modelId: string) {
		const { store, usageFetch } = await devinLogins({ "spent-token": [0, -5_000_000n, teamsTier] });
		try {
			const storage = new AuthStorage(store, { usageFetch });
			await storage.reload();
			return (await storage.health.model("devin", { modelId, reserveFraction: 0 })).state;
		} finally {
			store.close();
		}
	}

	test("serves SWE-2.1 on a Max plan whose weekly quota is spent, while paid models stay depleted", async () => {
		const { store, usageFetch } = await devinLogins({ "spent-token": [0, -5_000_000n, TeamsTier.DEVIN_MAX] });
		try {
			const storage = new AuthStorage(store, { usageFetch });
			await storage.reload();
			const health = async (modelId: string) =>
				(await storage.health.model("devin", { modelId, reserveFraction: 0 })).state;
			expect(await health("swe-2-1")).not.toBe("depleted");
			expect(await health("swe-2-flash")).not.toBe("depleted");
			expect(await health("swe-2-1-ultrafast")).toBe("depleted");
			expect(await health("gpt-6-3-astra")).toBe("depleted");
		} finally {
			store.close();
		}
	});

	test.each([
		["trial", TeamsTier.DEVIN_TRIAL],
		["unknown", TeamsTier.UNSPECIFIED],
	])("keeps SWE-2.1 metered on a %s plan", async (_label, tier) => {
		expect(await spentHealth(tier, "swe-2-1")).toBe("depleted");
	});

	test("prefers a login that serves SWE-2.1 for free over one that would spend quota on it", async () => {
		const { store, usageFetch } = await devinLogins({
			"trial-token": [80, 0n, TeamsTier.DEVIN_TRIAL],
			"max-token": [0, 0n, TeamsTier.DEVIN_MAX],
		});
		try {
			const storage = new AuthStorage(store, { usageFetch });
			await storage.reload();
			expect(await storage.keys.get("devin", "free", { modelId: "swe-2-1" })).toContain("max-token");
			expect(await storage.keys.get("devin", "paid", { modelId: "gpt-6-3-astra" })).toContain("trial-token");
		} finally {
			store.close();
		}
	});
});
