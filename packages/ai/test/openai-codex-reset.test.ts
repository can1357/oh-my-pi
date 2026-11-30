/**
 * Wire-contract regressions for OpenAI Codex "saved rate limit reset" redemption, reverse-engineered
 * from the Codex desktop app (so we never need to spend a real credit to verify it):
 *
 *   GET  /wham/rate-limit-reset-credits
 *   POST /wham/rate-limit-reset-credits/consume  { credit_id, redeem_request_id, account_id? }
 */
import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import {
	consumeCodexResetCredit,
	listCodexResetCredits,
	pickSoonestExpiringCredit,
} from "@oh-my-pi/pi-ai/usage/openai-codex-reset";

interface Captured {
	url: string;
	method: string;
	headers: Record<string, string>;
	body?: unknown;
}

function recordingFetch(status: number, payload: unknown): { fetch: FetchImpl; calls: Captured[] } {
	const calls: Captured[] = [];
	const fetch: FetchImpl = async (url, init) => {
		calls.push({
			url: String(url),
			method: init?.method ?? "GET",
			headers: (init?.headers as Record<string, string>) ?? {},
			body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
		});
		return Response.json(payload, { status });
	};
	return { fetch, calls };
}

describe("listCodexResetCredits", () => {
	it("lists credits and surfaces available_count from the dedicated route", async () => {
		const credit = { id: "RateLimitResetCredit_abc", status: "available", title: "One free rate limit reset" };
		const { fetch, calls } = recordingFetch(200, { credits: [credit], available_count: 1 });
		const list = await listCodexResetCredits({ accessToken: "tok", accountId: "acct-1", fetch });
		expect(list).toMatchObject({ availableCount: 1, credits: [{ id: credit.id, title: credit.title }] });
		expect(calls[0]).toMatchObject({
			method: "GET",
			url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
			headers: { Authorization: "Bearer tok", "ChatGPT-Account-Id": "acct-1" },
		});
	});

	it("falls back to counting available credits when available_count is absent", async () => {
		const { fetch } = recordingFetch(200, {
			credits: [
				{ id: "c1", status: "available" },
				{ id: "c2", status: "redeemed" },
			],
		});
		expect((await listCodexResetCredits({ accessToken: "tok", fetch }))?.availableCount).toBe(1);
	});

	it("returns null on non-2xx", async () => {
		const { fetch } = recordingFetch(401, { detail: "Unauthorized" });
		expect(await listCodexResetCredits({ accessToken: "tok", fetch })).toBeNull();
	});
});

describe("consumeCodexResetCredit", () => {
	it("POSTs credit_id + redeem_request_id and reports ok on code=reset", async () => {
		const { fetch, calls } = recordingFetch(200, { code: "reset" });
		const result = await consumeCodexResetCredit({
			creditId: "RateLimitResetCredit_abc",
			accessToken: "tok",
			accountId: "acct-1",
			redeemRequestId: "req-123",
			fetch,
		});
		expect(result).toMatchObject({ ok: true, code: "reset" });
		expect(calls[0]).toMatchObject({
			method: "POST",
			url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume",
			headers: { "Content-Type": "application/json" },
			body: { credit_id: "RateLimitResetCredit_abc", redeem_request_id: "req-123", account_id: "acct-1" },
		});
	});

	it("generates a redeem_request_id when none is supplied", async () => {
		const { fetch, calls } = recordingFetch(200, { code: "reset" });
		await consumeCodexResetCredit({ creditId: "c1", accessToken: "tok", fetch });
		expect(calls[0]?.body).toMatchObject({ redeem_request_id: expect.stringMatching(/.+/) });
	});

	it.each([
		["a business outcome like already_redeemed", 200, { code: "already_redeemed" }, "already_redeemed"],
		["an unexpected failure (synthesized http_<status>)", 500, {}, "http_500"],
	])("reports not-ok for %s", async (_label, status, payload, code) => {
		const { fetch } = recordingFetch(status, payload);
		expect(await consumeCodexResetCredit({ creditId: "c1", accessToken: "tok", fetch })).toMatchObject({
			ok: false,
			code,
		});
	});
});

describe("pickSoonestExpiringCredit", () => {
	const credit = (id: string, status?: string, expiresAt?: string) => ({ id, status, expiresAt });
	it("spends the soonest available credit first, never a non-available one", () => {
		const live = (id: string, expiresAt: string) => credit(id, "available", expiresAt);
		const dated = [live("late", "2026-08-12"), live("soon", "2026-07-31"), live("mid", "2026-08-11")];
		expect(pickSoonestExpiringCredit(dated)?.id).toBe("soon");
		const mixed = [credit("spent", "redeemed", "2026-07-31"), live("live", "2026-08-12")];
		expect(pickSoonestExpiringCredit(mixed)?.id).toBe("live");
	});

	it("ranks dated credits before undated ones and treats missing status as available", () => {
		expect(pickSoonestExpiringCredit([{ id: "undated" }, { id: "dated", expiresAt: "2026-08-12" }])?.id).toBe(
			"dated",
		);
		expect(pickSoonestExpiringCredit([{ id: "undated" }])?.id).toBe("undated");
	});

	it("falls back to the first credit when none are available (backend surfaces the outcome)", () => {
		expect(pickSoonestExpiringCredit([credit("first", "redeemed"), credit("second", "redeemed")])?.id).toBe("first");
		expect(pickSoonestExpiringCredit([])).toBeUndefined();
	});
});
