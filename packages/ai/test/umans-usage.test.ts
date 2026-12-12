import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { umansUsageProvider } from "../src/usage/umans";

const RESETS_AT = "2026-08-06T21:52:21.202174+00:00";
const credential = { type: "api_key", apiKey: "sk-test", accountId: "acct-42", email: "dev@example.com" } as const;

function payload(raw = 48, weighted: number | undefined = 96, cap = 200, hardCap: number | null = 400) {
	return {
		plan: { display_name: "Code Pro" },
		limits: {
			requests: { limit: cap, hard_cap: hardCap ?? undefined, window_seconds: 18000 },
			concurrency: { limit: 4 },
		},
		window: { resets_at: RESETS_AT },
		usage: {
			requests_in_window: raw,
			remaining_requests: Math.max(0, cap - raw),
			weighted_in_window: weighted,
			weighted_remaining_requests: weighted === undefined ? undefined : Math.max(0, cap - weighted),
			concurrent_sessions: 1,
		},
	};
}

function fetchUsage(body: unknown, status = 200, baseUrl?: string, record?: (url: string, headers: Headers) => void) {
	const fetch: FetchImpl = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			record?.(String(input), new Headers(init?.headers));
			return Response.json(body, { status });
		},
		{ preconnect: globalThis.fetch.preconnect },
	);
	return umansUsageProvider.fetchUsage({ provider: "umans", credential, baseUrl }, { fetch });
}

describe("umans usage provider", () => {
	it("reports weighted soft cap, raw burst ceiling, rolling reset, concurrency and account metadata", async () => {
		const report = await fetchUsage(payload());
		expect(report?.metadata).toMatchObject({ plan: "Code Pro", accountId: "acct-42", email: "dev@example.com" });
		expect(report?.limits).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "umans:requests:soft",
					status: "ok",
					amount: expect.objectContaining({
						used: 96,
						limit: 200,
						remaining: 104,
						usedFraction: 0.48,
						remainingFraction: 0.52,
						unit: "requests",
					}),
					window: expect.objectContaining({
						resetsAt: Date.parse(RESETS_AT),
						resetLabel: "tick",
						durationMs: 18_000_000,
						label: "rolling 5h",
					}),
				}),
				expect.objectContaining({
					id: "umans:requests:hard",
					status: "ok",
					amount: expect.objectContaining({ used: 48, limit: 400, usedFraction: 0.12 }),
				}),
				expect.objectContaining({
					id: "umans:concurrency",
					amount: expect.objectContaining({ used: 1, limit: 4, unit: "requests" }),
				}),
			]),
		);
	});

	it("uses a single raw request row when weighted fields are absent", async () => {
		const fixture = payload();
		const { weighted_in_window: _used, weighted_remaining_requests: _remaining, ...usage } = fixture.usage;
		const report = await fetchUsage({ ...fixture, usage, window: undefined });
		const requests = report?.limits.filter(l => l.id.startsWith("umans:requests"));
		expect(requests).toHaveLength(1);
		expect(requests?.[0]).toMatchObject({
			id: "umans:requests",
			amount: { used: 48, remaining: 152, usedFraction: 0.24 },
			window: { label: "rolling 5h" },
		});
		expect(requests?.[0]?.window?.resetsAt).toBeUndefined();
	});

	it.each([
		[838, 207, 500, 1000, "ok", "ok", 0.414, 0.838], // #7858: raw requests exceed the soft cap, but weighted headroom remains.
		[1000, 500, 200, 400, "warning", "exhausted", 1, 1],
	] as const)(
		"uses separate caps for raw %s and weighted %s",
		async (raw, weighted, cap, ceiling, soft, hard, softFraction, hardFraction) => {
			const report = await fetchUsage(payload(raw, weighted, cap, ceiling));
			expect(report?.limits.find(l => l.id === "umans:requests:soft")).toMatchObject({
				status: soft,
				amount: { used: weighted, usedFraction: softFraction },
			});
			expect(report?.limits.find(l => l.id === "umans:requests:hard")).toMatchObject({
				status: hard,
				amount: { used: raw, limit: ceiling, usedFraction: hardFraction },
			});
		},
	);

	it.each([
		[400, 200, "exhausted", 1],
		[300, 100, "ok", 0.5],
	] as const)(
		"uses only the weighted cap without a burst ceiling (raw %s, weighted %s)",
		async (raw, weighted, status, usedFraction) => {
			const report = await fetchUsage(payload(raw, weighted, 200, null));
			const requests = report?.limits.filter(l => l.id.startsWith("umans:requests"));
			expect(requests).toHaveLength(1);
			expect(requests?.[0]).toMatchObject({
				id: "umans:requests",
				status,
				amount: { used: weighted, limit: 200, usedFraction },
			});
		},
	);

	it.each([
		[undefined, "https://api.code.umans.ai/v1/usage"],
		["https://custom.umans.example", "https://custom.umans.example/v1/usage"],
		["https://api.code.umans.ai/v1", "https://api.code.umans.ai/v1/usage"],
		["https://gateway.example/team/umans/v1", "https://gateway.example/team/umans/v1/usage"],
	] as const)("authenticates against usage endpoint for %s", async (baseUrl, expected) => {
		const calls: Array<{ url: string; authorization: string | null }> = [];
		await fetchUsage(payload(), 200, baseUrl, (url, headers) =>
			calls.push({ url, authorization: headers.get("authorization") }),
		);
		expect(calls).toEqual([{ url: expected, authorization: "Bearer sk-test" }]);
	});

	it("surfaces priority.low as a provider note", async () => {
		const fixture = payload();
		const report = await fetchUsage({ ...fixture, usage: { ...fixture.usage, priority: { low: true } } });
		expect(report?.notes).toContain("Requests deprioritized after a rate-limit burst.");
	});

	it.each([401, 403])("surfaces HTTP %s as a credential failure", async status => {
		await expect(fetchUsage({}, status)).rejects.toThrow(String(status));
	});

	it("returns no usage on a transient HTTP error", async () => {
		expect(await fetchUsage({}, 500)).toBeNull();
	});

	it("supports only Umans API keys", () => {
		expect(umansUsageProvider.supports?.({ provider: "zai", credential })).toBe(false);
		expect(
			umansUsageProvider.supports?.({ provider: "umans", credential: { type: "oauth", accessToken: "x" } }),
		).toBe(false);
		expect(umansUsageProvider.supports?.({ provider: "umans", credential })).toBe(true);
	});
});
