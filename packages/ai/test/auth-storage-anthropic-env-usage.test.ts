import { describe, expect, it, vi } from "bun:test";
import { usageCacheIdentity } from "@oh-my-pi/pi-ai/auth/usage-cache";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { UsageReport } from "@oh-my-pi/pi-ai/usage";
import { claudeUsageProvider } from "@oh-my-pi/pi-ai/usage/claude";
import { withEnv } from "./helpers";
import { anthropicSonnet, sayHiContext, textEvents } from "./helpers/tai10-anthropic";
import { captureFetch } from "./helpers/sse-capture";

async function probeEnvUsage(apiKey: string) {
	const result: { authorizations: (string | null)[]; reports: UsageReport[] | null } = {
		authorizations: [],
		reports: null,
	};
	await withEnv({ ANTHROPIC_API_KEY: apiKey, ANTHROPIC_OAUTH_TOKEN: undefined }, async () => {
		const storage = await AuthStorage.create(":memory:", {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsageProvider : undefined),
			usageFetch: Object.assign(
				async (input: string | URL | Request, init?: RequestInit) => {
					result.authorizations.push(new Headers(init?.headers).get("authorization"));
					if (new URL(String(input)).pathname !== "/api/oauth/usage") {
						return new Response(null, { status: 404 });
					}
					return Response.json({
						five_hour: { utilization: 38, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
					});
				},
				{ preconnect: fetch.preconnect },
			),
		});
		try {
			result.reports = await storage.usage.reports();
		} finally {
			storage.close();
		}
	});
	return result;
}

describe("Anthropic environment usage", () => {
	it("shows the signing setup-token's quota from message headers when the usage endpoint denies access", async () => {
		const token = "sk-ant-oat-setup";
		await withEnv({ ANTHROPIC_OAUTH_TOKEN: token, ANTHROPIC_API_KEY: undefined }, async () => {
			const storage = await AuthStorage.create(":memory:", {
				usageFetch: Object.assign(async () => new Response(null, { status: 403 }), {
					preconnect: fetch.preconnect,
				}),
			});
			try {
				const reports = () => storage.usage.reports({ provider: "anthropic" });
				expect(await reports()).toEqual([]);
				const reset = Math.floor(Date.now() / 1000) + 3600;
				const result = await streamAnthropic(anthropicSonnet, sayHiContext, {
					fetch: captureFetch(
						[],
						textEvents("ok").map(event => JSON.stringify(event)),
						{
							"anthropic-ratelimit-unified-5h-utilization": "0.32",
							"anthropic-ratelimit-unified-5h-reset": String(reset),
							"anthropic-ratelimit-unified-7d-utilization": "0.61",
						},
					),
					async onResponse(response) {
						expect(JSON.stringify(response)).not.toContain(token);
						const ingest = () => storage.usage.ingestHeaders("anthropic", response.headers, response);
						// A late response must not be credited to a newly selected token.
						await withEnv({ ANTHROPIC_OAUTH_TOKEN: "sk-ant-oat-other" }, () => {
							expect(ingest()).toBe(false);
						});
						ingest();
					},
				}).result();
				expect(result.stopReason).toBe("stop");
				const snapshot = await reports();
				expect(snapshot?.[0]?.limits.map(limit => [limit.id, limit.amount.usedFraction])).toEqual([
					["anthropic:5h", 0.32],
					["anthropic:7d", 0.61],
				]);
				expect(snapshot?.[0]?.limits[0].window?.resetsAt).toBe(reset * 1000);
				expect(JSON.stringify(snapshot)).not.toContain(token);
				await withEnv({ ANTHROPIC_OAUTH_TOKEN: "sk-ant-oat-other" }, async () => {
					expect(await reports()).toEqual([]);
				});
			} finally {
				storage.close();
			}
		});
	});

	it("expires setup-token windows independently even when only weekly headers keep arriving", async () => {
		const apiKey = "sk-ant-oat-weekly";
		await withEnv({ ANTHROPIC_OAUTH_TOKEN: apiKey, ANTHROPIC_API_KEY: undefined }, async () => {
			const storage = await AuthStorage.create(":memory:", {
				usageFetch: Object.assign(async () => new Response(null, { status: 403 }), {
					preconnect: fetch.preconnect,
				}),
			});
			const start = Math.floor(Date.now() / 1000);
			const clock = vi.spyOn(Date, "now").mockReturnValue(start * 1000);
			try {
				const envUsageIdentity = usageCacheIdentity({ type: "api_key", apiKey });
				const ingest = (weekly: string, extra: Record<string, string> = {}) =>
					storage.usage.ingestHeaders(
						"anthropic",
						{
							"anthropic-ratelimit-unified-7d-utilization": weekly,
							"anthropic-ratelimit-unified-7d-reset": String(start + 600),
							...extra,
						},
						{ envUsageIdentity },
					);
				const reports = () => storage.usage.reports({ provider: "anthropic" });
				const windows = async () =>
					(await reports())?.[0]?.limits.map(limit => [limit.id, limit.amount.usedFraction]);
				ingest("0.42", {
					"anthropic-ratelimit-unified-5h-utilization": "0.21",
					"anthropic-ratelimit-unified-5h-reset": String(start + 122),
				});
				clock.mockReturnValue((start + 61) * 1000);
				ingest("0.48");
				expect(await windows()).toEqual([
					["anthropic:5h", 0.21],
					["anthropic:7d", 0.48],
				]);

				clock.mockReturnValue((start + 122) * 1000);
				expect(await windows()).toEqual([["anthropic:7d", 0.48]]);

				clock.mockReturnValue((start + 123) * 1000);
				ingest("0.63");
				expect(await windows()).toEqual([["anthropic:7d", 0.63]]);

				// No new message arrives at the next reset. A cache read alone must drop the last window.
				clock.mockReturnValue((start + 600) * 1000);
				expect(await reports()).toEqual([]);
			} finally {
				clock.mockRestore();
				storage.close();
			}
		});
	});

	it("reports Claude subscription quota for an OAuth bearer in ANTHROPIC_API_KEY", async () => {
		const { authorizations, reports } = await probeEnvUsage("sk-ant-oat-test");
		expect(authorizations).toContain("Bearer sk-ant-oat-test");
		expect(authorizations.every(value => value === "Bearer sk-ant-oat-test")).toBe(true);
		expect(
			reports?.find(report => report.provider === "anthropic")?.limits.find(limit => limit.id === "anthropic:5h")
				?.amount.usedFraction,
		).toBe(0.38);
	});

	it("does not send an ordinary Anthropic API key to the subscription quota endpoint", async () => {
		const { authorizations, reports } = await probeEnvUsage("sk-ant-api-test");
		expect(authorizations).toEqual([]);
		expect(reports?.some(report => report.provider === "anthropic")).toBe(false);
	});
});
