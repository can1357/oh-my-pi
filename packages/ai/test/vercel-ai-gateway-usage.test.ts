import { expect, it } from "bun:test";
import { resolveUsedFraction, type UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import { vercelAiGatewayUsageProvider } from "@oh-my-pi/pi-ai/usage/vercel-ai-gateway";
import { recordingFetch } from "./helpers/tai12";

const credential: UsageFetchParams["credential"] = { type: "api_key", apiKey: "vck_vercel_test_key" };
const auth = { provider: "vercel-ai-gateway", credential };
const canonical = "https://ai-gateway.vercel.sh/v1/credits";
const proxy = "https://gateway.internal/v1/credits";

const tokenPassPayload = {
	balance: "0",
	total_used: "0.25",
	token_pass: {
		granted: "5",
		remaining: "4.75",
		resets_at: "2027-01-28T08:00:00.000Z",
		window: {
			limit: "1",
			used: "0.25",
			started_at: "2026-12-28T17:44:39.346Z",
			resets_at: "2026-12-28T22:44:39.346Z",
		},
	},
};

// A custom host keeps the key on its own origin and still uses the versioned credits route.
it.each([
	[undefined, canonical],
	["   ", canonical],
	["https://gateway.internal/v1/", proxy],
	["https://gateway.internal", proxy],
	["https://gateway.internal/", proxy],
] as const)("fetches the Token Pass windows at the URL for %s", async (baseUrl, expected) => {
	let authorization: string | null | undefined;
	const { fetch, urls } = recordingFetch((_url, init) => {
		authorization = new Headers(init?.headers).get("authorization");
		return Response.json(tokenPassPayload);
	});
	const report = await vercelAiGatewayUsageProvider.fetchUsage({ ...auth, baseUrl }, { fetch });
	expect(urls).toEqual([expected]);
	expect(authorization).toBe("Bearer vck_vercel_test_key");
	expect(report?.limits.map(limit => limit.id)).toEqual([
		"vercel-ai-gateway:token-pass:5h",
		"vercel-ai-gateway:token-pass:monthly",
	]);

	const fiveHour = report!.limits[0];
	expect(fiveHour.label).toBe("Token Pass 5 Hour");
	expect(fiveHour.scope).toEqual({ provider: "vercel-ai-gateway", windowId: "5h", shared: true });
	expect(fiveHour.window).toEqual({
		id: "5h",
		label: "5 Hour",
		durationMs: 5 * 60 * 60 * 1000,
		resetsAt: Date.parse("2026-12-28T22:44:39.346Z"),
	});
	expect(fiveHour.amount.used).toBe(0.25);
	expect(fiveHour.amount.limit).toBe(1);
	expect(fiveHour.amount.unit).toBe("usd");
	expect(resolveUsedFraction(fiveHour)).toBe(0.25);
	expect(fiveHour.status).toBe("ok");

	const monthly = report!.limits[1];
	expect(monthly.label).toBe("Token Pass Monthly");
	expect(monthly.scope.shared).toBe(true);
	expect(monthly.window).toEqual({
		id: "monthly",
		label: "Monthly",
		resetsAt: Date.parse("2027-01-28T08:00:00.000Z"),
	});
	expect(monthly.amount.used).toBe(0.25);
	expect(monthly.amount.limit).toBe(5);
	expect(monthly.amount.remaining).toBe(4.75);
	expect(monthly.amount.unit).toBe("usd");
	expect(resolveUsedFraction(monthly)).toBe(0.05);
	expect(monthly.status).toBe("ok");
});

// Token Pass Plus has no 5-hour window; an idle entry-tier pass has none open yet.
it("reports only the monthly allowance when no 5-hour window is open", async () => {
	const report = await vercelAiGatewayUsageProvider.fetchUsage(auth, {
		fetch: async () =>
			Response.json({
				token_pass: {
					granted: "20",
					remaining: "0",
					resets_at: "2027-01-28T08:00:00.000Z",
					window: null,
				},
			}),
	});
	expect(report?.limits).toHaveLength(1);
	const monthly = report!.limits[0];
	expect(monthly.id).toBe("vercel-ai-gateway:token-pass:monthly");
	expect(monthly.amount.usedFraction).toBe(1);
	expect(monthly.status).toBe("exhausted");
});

it("marks an exhausted 5-hour window and caps its used fraction", async () => {
	const report = await vercelAiGatewayUsageProvider.fetchUsage(auth, {
		fetch: async () =>
			Response.json({
				token_pass: {
					granted: "5",
					remaining: "3.5",
					window: { limit: "1", used: "1.25" },
				},
			}),
	});
	const fiveHour = report!.limits.find(limit => limit.id === "vercel-ai-gateway:token-pass:5h");
	expect(fiveHour?.amount.used).toBe(1.25);
	expect(fiveHour?.amount.usedFraction).toBe(1);
	expect(fiveHour?.status).toBe("exhausted");
});

// An AI Gateway key without Token Pass (or a zero/malformed allowance) has no window to report.
it.each([
	[200, "{}"],
	[200, '{"token_pass":null}'],
	[200, '{"token_pass":{"granted":"0","remaining":"0"}}'],
	[200, '{"token_pass":{"granted":"5","remaining":"-1"}}'],
] as const)("reports no Token Pass windows for an unusable HTTP %d response: %s", async (status, body) => {
	expect(
		await vercelAiGatewayUsageProvider.fetchUsage(auth, {
			fetch: async () => new Response(body, { status }),
		}),
	).toBeNull();
});

// Throwing an auth status is what purges the last-good report for a revoked key.
it.each([401, 403])("throws on a revoked key with HTTP %d", async status => {
	await expect(
		vercelAiGatewayUsageProvider.fetchUsage(auth, {
			fetch: async () => Response.json({ error: "authentication failed" }, { status }),
		}),
	).rejects.toMatchObject({ status });
});

it.each([
	[500, '{"token_pass":{"granted":"5","remaining":"5"}}'],
	[429, '{"error":"slow down"}'],
	[200, "not-json{{{"],
] as const)("returns null without purging the report on HTTP %d", async (status, body) => {
	expect(
		await vercelAiGatewayUsageProvider.fetchUsage(auth, {
			fetch: async () => new Response(body, { status }),
		}),
	).toBeNull();
});

it("does not probe upstream for a credential with no API key", async () => {
	const { fetch, urls } = recordingFetch(() => Response.json(tokenPassPayload));
	const report = await vercelAiGatewayUsageProvider.fetchUsage({ ...auth, credential: { type: "oauth" } }, { fetch });
	expect(report).toBeNull();
	expect(urls).toEqual([]);
});
