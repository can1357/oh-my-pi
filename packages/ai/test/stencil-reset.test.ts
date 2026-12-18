import { afterEach, describe, expect, it } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { matchesUsageAccount } from "@oh-my-pi/pi-ai/auth/usage-report";
import { parseStencilResetCredits, stencilUsageProvider } from "@oh-my-pi/pi-ai/usage/stencil";
import { consumeStencilResetCredit, listStencilResetCredits } from "@oh-my-pi/pi-ai/usage/stencil-reset";
import { isRecord } from "@oh-my-pi/pi-ai/utils";
import { oauthCredential } from "./helpers/uai1";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const CREDIT = {
	id: "rrc_aaaaaaaaaaaaaaaaaaaaaaaa",
	grantedAt: 1_765_900_000,
	expiresAt: 1_768_500_000,
	clears: ["5h", "7d"],
};

describe("parseStencilResetCredits", () => {
	it("reads zero counts and is absent without a resets block", () => {
		expect(parseStencilResetCredits({ windows: {} })).toBeUndefined();
		expect(
			parseStencilResetCredits({
				resets: { available: 0, redeemable: 0, credits: [] },
			}),
		).toEqual({
			availableCount: 0,
			redeemableCount: 0,
			credits: [],
		});
	});

	it("reads available, redeemable credits with ISO times and normalized clears", () => {
		const parsed = parseStencilResetCredits({
			resets: {
				available: 2,
				redeemable: 2,
				nextCreditId: CREDIT.id,
				credits: [CREDIT, { ...CREDIT, id: "rrc_b", expiresAt: null }],
			},
		});
		expect(parsed).toEqual({
			availableCount: 2,
			redeemableCount: 2,
			nextCreditId: CREDIT.id,
			credits: [
				{
					id: CREDIT.id,
					status: "available",
					usable: true,
					clears: ["stencil:5h", "stencil:7d"],
					grantedAt: "2025-12-16T15:46:40.000Z",
					expiresAt: "2026-01-15T18:00:00.000Z",
				},
				{
					id: "rrc_b",
					status: "available",
					usable: true,
					clears: ["stencil:5h", "stencil:7d"],
					grantedAt: "2025-12-16T15:46:40.000Z",
				},
			],
		});
	});

	it("explains why banked resets cannot be spent and ignores malformed entries", () => {
		const parsed = parseStencilResetCredits({
			resets: {
				available: 1,
				redeemable: 0,
				nextCreditId: CREDIT.id,
				reason: "nothing_to_reset",
				credits: [CREDIT, null, { id: 5 }, { grantedAt: 1 }, "rrc_x"],
			},
		});
		expect(parsed?.reason).toBe("nothing to reset: the 5-hour and weekly windows have no usage");
		expect(parsed?.credits.map(credit => [credit.id, credit.usable])).toEqual([[CREDIT.id, false]]);
	});
});

interface ConsumePost {
	path: string;
	body: unknown;
	creditId?: unknown;
	redeemRequestId?: unknown;
	headers: Headers;
}

function fakeCloud(state: {
	resets: unknown;
	consume: { status: number; body: unknown; headers?: Record<string, string> } | "drop";
}) {
	const posts: ConsumePost[] = [];
	let usageGets = 0;
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			if (req.method === "GET" && url.pathname === "/v1/usage") {
				usageGets++;
				return Response.json(
					{
						workspaceId: "wrk_1",
						plan: { status: "active", name: "omp pass Pro" },
						windows: {
							rolling5h: {
								usedFraction: 1,
								resetsAt: 1_900_000_000,
								state: "exhausted",
							},
						},
						resets: state.resets,
					},
					{ headers: { etag: '"e1"' } },
				);
			}
			if (req.method === "POST" && url.pathname === "/v1/usage/resets/consume") {
				const body: unknown = await req.json();
				posts.push({
					path: url.pathname,
					body,
					creditId: isRecord(body) ? body.creditId : undefined,
					redeemRequestId: isRecord(body) ? body.redeemRequestId : undefined,
					headers: req.headers,
				});
				const consume = state.consume;
				if (consume === "drop") return new Response(null, { status: 503 });
				return Response.json(consume.body, {
					status: consume.status,
					headers: consume.headers,
				});
			}
			return new Response("not found", { status: 404 });
		},
	});
	cleanups.push(() => server.stop(true));
	return { origin: server.url.origin, posts, usageGets: () => usageGets };
}

describe("Stencil reset wire", () => {
	it("posts the credit and request id to the configured origin and maps the cleared windows", async () => {
		const cloud = fakeCloud({
			resets: null,
			consume: {
				status: 200,
				body: {
					code: "reset",
					creditId: CREDIT.id,
					cleared: ["5h", "7d"],
					windows: {},
				},
			},
		});
		const result = await consumeStencilResetCredit({
			accessToken: "omp-token",
			baseUrl: `${cloud.origin}/v1`,
			fetch,
			creditId: CREDIT.id,
			redeemRequestId: "req_12345678",
		});
		expect(result).toEqual({
			ok: true,
			code: "reset",
			status: 200,
			cleared: ["stencil:5h", "stencil:7d"],
		});
		expect(cloud.posts[0].body).toEqual({
			creditId: CREDIT.id,
			redeemRequestId: "req_12345678",
		});
		expect(cloud.posts[0].headers.get("authorization")).toBe("Bearer omp-token");
		expect(cloud.posts[0].headers.get("content-type")).toBe("application/json");
	});

	it("passes business codes through and reads error codes and Retry-After from refusals", async () => {
		const state: Parameters<typeof fakeCloud>[0] = {
			resets: null,
			consume: { status: 200, body: { code: "plan_inactive" } },
		};
		const cloud = fakeCloud(state);
		const consume = () =>
			consumeStencilResetCredit({
				accessToken: "t",
				baseUrl: cloud.origin,
				fetch,
				creditId: "c",
				redeemRequestId: "r_123456",
			});
		expect(await consume()).toEqual({
			ok: false,
			code: "plan_inactive",
			status: 200,
		});
		state.consume = {
			status: 403,
			body: { error: { code: "reset_requires_login", message: "login" } },
		};
		expect(await consume()).toEqual({
			ok: false,
			code: "reset_requires_login",
			status: 403,
		});
		state.consume = {
			status: 503,
			body: { error: { code: "billing_unavailable" } },
			headers: { "retry-after": "2" },
		};
		expect(await consume()).toEqual({
			ok: false,
			code: "billing_unavailable",
			status: 503,
			retryAfterMs: 2000,
		});
		state.consume = { status: 502, body: "upstream" };
		expect(await consume()).toEqual({
			ok: false,
			code: "http_502",
			status: 502,
		});
		state.consume = { status: 200, body: { nope: true } };
		expect((await consume()).code).toBe("malformed_response");
	});

	it("lists credits from /v1/usage with the usage report and fails soft on HTTP errors", async () => {
		const cloud = fakeCloud({
			resets: {
				available: 1,
				redeemable: 1,
				nextCreditId: CREDIT.id,
				credits: [CREDIT],
			},
			consume: "drop",
		});
		const list = await listStencilResetCredits({
			accessToken: "t",
			baseUrl: cloud.origin,
			fetch,
		});
		expect(list?.nextCreditId).toBe(CREDIT.id);
		expect(list?.report?.limits.map(limit => limit.id)).toEqual(["stencil:5h"]);
		expect(
			await listStencilResetCredits({
				accessToken: "t",
				baseUrl: `${cloud.origin}/missing`,
				fetch: async () => new Response("", { status: 500 }),
			}),
		).toBeNull();
	});
});

async function storageFor(origin: string) {
	const staleUsageNotices: (string | undefined)[] = [];
	const store = Object.assign(await SqliteAuthCredentialStore.open(":memory:"), {
		invalidateUsageCache: async (provider?: string) => {
			staleUsageNotices.push(provider);
		},
	});
	const storage = new AuthStorage(store, {
		usageProviderResolver: provider => (provider === "stencil" ? stencilUsageProvider : undefined),
	});
	cleanups.push(() => storage.close());
	await storage.credentials.set("stencil", [
		oauthCredential("pass", { access: "omp-access", accountId: "member", email: "me@example.com" }),
	]);
	const account = storage.oauth.accounts("stencil")[0];
	if (!account) throw new Error("Expected stored stencil credential");
	const baseUrlResolver = () => origin;
	return {
		storage,
		staleUsageNotices,
		list: () => storage.resets.list({ provider: "stencil", baseUrlResolver }),
		redeem: (creditId?: string) =>
			storage.resets.redeem({
				target: {
					provider: "stencil",
					credentialId: account.credentialId,
					...(creditId && { creditId }),
				},
				baseUrlResolver,
			}),
	};
}

describe("ResetCredits for the omp pass", () => {
	it("lists banked resets and spends the next credit, then marks usage stale", async () => {
		const cloud = fakeCloud({
			resets: {
				available: 2,
				redeemable: 2,
				nextCreditId: CREDIT.id,
				credits: [CREDIT],
			},
			consume: {
				status: 200,
				body: { code: "reset", creditId: CREDIT.id, cleared: ["5h", "7d"] },
			},
		});
		const f = await storageFor(cloud.origin);
		const [status] = await f.list();
		expect(status).toMatchObject({
			provider: "stencil",
			availableCount: 2,
			redeemableCount: 2,
			nextCreditId: CREDIT.id,
		});
		expect(status.error).toBeUndefined();
		expect(status.report && matchesUsageAccount(status.report, status)).toBe(true);
		expect(status.report?.metadata?.workspaceId).toBe("wrk_1");
		const outcome = await f.redeem();
		expect(outcome).toMatchObject({
			ok: true,
			code: "reset",
			creditId: CREDIT.id,
			cleared: ["stencil:5h", "stencil:7d"],
		});
		expect(cloud.posts.map(post => post.creditId)).toEqual([CREDIT.id]);
		expect(cloud.posts[0].headers.get("authorization")).toBe("Bearer omp-access");
		expect(f.staleUsageNotices).toContain("stencil");
	});

	it("reuses the request id after an unanswered attempt and drops it once Cloud answers", async () => {
		const state: Parameters<typeof fakeCloud>[0] = {
			resets: {
				available: 1,
				redeemable: 1,
				nextCreditId: CREDIT.id,
				credits: [CREDIT],
			},
			consume: "drop",
		};
		const cloud = fakeCloud(state);
		const f = await storageFor(cloud.origin);
		expect((await f.redeem()).code).toBe("http_503");
		state.consume = {
			status: 200,
			body: { code: "reset", creditId: CREDIT.id, cleared: ["5h", "7d"] },
		};
		expect((await f.redeem()).ok).toBe(true);
		state.consume = {
			status: 200,
			body: { code: "already_redeemed", creditId: CREDIT.id },
		};
		expect((await f.redeem(CREDIT.id)).code).toBe("already_redeemed");
		const ids = cloud.posts.map(post => post.redeemRequestId);
		expect(ids[0]).toBe(ids[1]);
		expect(ids[2]).not.toBe(ids[1]);
		// The retry reused the pending credit without listing again.
		expect(cloud.usageGets()).toBe(1);
	});

	it("spends nothing when no reset is redeemable", async () => {
		const cloud = fakeCloud({
			resets: {
				available: 1,
				redeemable: 0,
				nextCreditId: CREDIT.id,
				reason: "nothing_to_reset",
				credits: [CREDIT],
			},
			consume: { status: 200, body: { code: "reset" } },
		});
		const f = await storageFor(cloud.origin);
		expect(await f.redeem()).toMatchObject({ ok: false, code: "ineligible" });
		const empty = fakeCloud({
			resets: { available: 0, redeemable: 0, credits: [] },
			consume: "drop",
		});
		expect((await (await storageFor(empty.origin)).redeem()).code).toBe("no_credit");
		expect(cloud.posts).toEqual([]);
	});
});
