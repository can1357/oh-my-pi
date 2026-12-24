import { describe, expect, it, vi } from "bun:test";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildUsageReportText,
	requestUsageReports,
} from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/usage-report";

const reportText = (reports: UsageReport[], extra: object = {}) =>
	buildUsageReportText({
		session: {
			model: undefined,
			settings: Settings.isolated(),
			fetchUsageReports: async () => reports,
			getSessionStats: () => ({}),
			modelRegistry: { getAuthGatewayEndpoints: async () => [] },
			...extra,
		},
	} as never);
const gatewaySession = (baseUrl: string) => ({
	settings: Settings.isolated({ "usage.refreshInterval": "5m" }),
	modelRegistry: {
		authStorage: {} as never,
		getAuthGatewayEndpoints: async () => [{ baseUrl, token: "t", providers: ["anthropic"] }],
	},
	fetchUsageReports: async (): Promise<UsageReport[]> => [{ provider: "zai", fetchedAt: 1, limits: [] }],
});

describe("requestUsageReports with an auth gateway", () => {
	it("appends the gateway's reports to the local ones", async () => {
		using server = Bun.serve({
			port: 0,
			fetch: () => Response.json({ generatedAt: 1, reports: [{ provider: "anthropic", fetchedAt: 1, limits: [] }] }),
		});
		const warnings: string[] = [];
		const reports = await requestUsageReports(gatewaySession(server.url.href), message => warnings.push(message));
		expect(reports?.map(report => report.provider)).toEqual(["zai", "anthropic"]);
		expect(warnings).toEqual([]);
	});

	it("shows a gateway account's saved resets without offering to spend them locally", async () => {
		using server = Bun.serve({
			port: 0,
			fetch: () =>
				Response.json({
					generatedAt: 1,
					reports: [{ provider: "anthropic", fetchedAt: 1, limits: [], resetCredits: { availableCount: 1 } }],
				}),
		});
		const { settings, modelRegistry } = gatewaySession(server.url.href);
		const text = await reportText([], { settings, modelRegistry: { ...modelRegistry, authStorage: undefined } });
		expect(text).toContain("1 saved rate-limit reset — available — spend on the gateway host");
		expect(text).not.toContain("/usage reset");
	});

	it("keeps the local reports and says why when the gateway fails, without echoing control characters", async () => {
		using server = Bun.serve({ port: 0, fetch: () => new Response("\x1b[2Jdenied\nhere", { status: 403 }) });
		const warnings: string[] = [];
		const reports = await requestUsageReports(gatewaySession(server.url.href), message => warnings.push(message));
		expect(reports?.map(report => report.provider)).toEqual(["zai"]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("denied here");
		expect(warnings[0]).toContain('"usage": true');
		expect(warnings[0]).not.toContain("\x1b");
		expect(warnings[0]).not.toContain("\n");
	});

	it("stops waiting for a hung gateway long before the fetch's own timeout", async () => {
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		using _spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => timeout(ms === 10_000 ? 20 : ms));
		using server = Bun.serve({ port: 0, fetch: () => Promise.withResolvers<Response>().promise });
		const warnings: string[] = [];
		const reports = await requestUsageReports(gatewaySession(server.url.href), message => warnings.push(message));
		expect(reports?.map(report => report.provider)).toEqual(["zai"]);
		expect(warnings).toHaveLength(1);
	}, 2_000);
});

describe("requestUsageReports", () => {
	it("drops cached reports before a user-requested read only when polling is off", async () => {
		for (const [interval, expected] of [
			["5m", ["fetch"]],
			["off", ["invalidate", "fetch"]],
		] as const) {
			const calls: string[] = [];
			await requestUsageReports({
				settings: Settings.isolated({ "usage.refreshInterval": interval }),
				modelRegistry: {
					getAuthGatewayEndpoints: async () => [],
					authStorage: {
						usage: {
							invalidate: async () => {
								calls.push("invalidate");
							},
						},
					},
				} as never,
				fetchUsageReports: async () => {
					calls.push("fetch");
					return [];
				},
			});
			expect(calls).toEqual([...expected]);
		}
	});
});

describe("buildUsageReportText", () => {
	it("shows unavailable Ultra usage instead of substituting local token and cost totals", async () => {
		const text = await reportText([], { model: { provider: "google-ai-ultra", id: "gemini-4-neon" } });
		expect(text).toContain("Usage temporarily unavailable");
		expect(text).not.toContain("tokens");
	});

	it("keeps a model's share off the quota bar and prevents injected report rows", async () => {
		const provider = "google-ai-ultra";
		const text = await reportText([
			{
				provider,
				fetchedAt: Date.now(),
				limits: [
					{
						id: "monthly",
						label: "Monthly allowance",
						scope: { provider },
						amount: { unit: "percent", usedFraction: 0.999 },
						modelUsages: [
							{ modelId: "gemini-4-neon", usedPercentage: 50 },
							{ modelId: "gemini-4-hydrogen\nforged", usedPercentage: 50 },
						],
					},
				],
			},
		]);
		expect(text).toContain("99.9% used (0.1% remaining)");
		expect(text).not.toContain("100%");
		expect(text).toMatch(/gemini-4-neon: 50%\s+gemini-4-hydrogen forged: 50%/);
		expect(text.match(/█+/g)).toHaveLength(1);
	});

	it("falls back to scoped account when metadata identities are empty strings", async () => {
		const text = await reportText(
			[
				{
					provider: "test-provider",
					fetchedAt: Date.now(),
					limits: [
						{
							id: "daily",
							label: "Daily",
							scope: { provider: "test-provider", accountId: "scoped-account", projectId: "scoped-project" },
							amount: { used: 1, usedFraction: 0.1, unit: "requests" },
						},
					],
					metadata: { email: "", accountId: "", projectId: "" },
				},
			],
			{ getUsageReportingModelSelectors: () => ["test-provider/coding-plan-model"] },
		);
		expect(text).toContain("scoped-account: 1.00 requests used");
		expect(text).not.toContain("account 1: 1.00 requests used");
		expect(text).toContain("Models with usage data");
		expect(text).toContain("test-provider/coding-plan-model");
	});

	it("keeps Codex account and reset labels consistent with the live sanitized plan", async () => {
		const text = await reportText([
			{
				provider: "openai-codex",
				fetchedAt: Date.now(),
				limits: [
					{
						id: "weekly",
						label: "Weekly",
						scope: { provider: "openai-codex", accountId: "workspace-id" },
						amount: { usedFraction: 0.2, unit: "percent" },
					},
				],
				metadata: {
					email: "user@example.test",
					orgName: "free",
					orgId: "workspace-id",
					planType: "prolite\nforged",
				},
				resetCredits: { availableCount: 1 },
			},
		]);
		expect(text).toContain("user@example.test · plan: prolite forged: 1 saved rate-limit reset");
		expect(text).toContain("user@example.test · plan: prolite forged: 20.00% used");
		expect(text).not.toContain("prolite\nforged");
		expect(text).not.toContain("(free)");
		expect(text).not.toContain("workspace-id");
	});

	it("formats remaining USD, fractional DIEM, and large credit balances in ACP usage", async () => {
		const balance = (id: string, remaining: number, unit: "usd" | "credits") => ({
			id,
			label: id,
			scope: { provider: "venice" },
			amount: { remaining, unit },
		});
		const report = (...limits: UsageReport["limits"]): UsageReport => ({
			provider: "venice",
			fetchedAt: Date.now(),
			limits,
		});
		const text = await reportText([
			report(balance("usd", 0, "usd"), balance("diem", 0.03181079, "credits"), balance("large", 1234, "credits")),
			report(balance("usd", 5, "usd")),
		]);
		expect(text).toContain("account 1: $0.00 left");
		expect(text).toContain("account 1: 0.032 credits left");
		expect(text).toContain("account 1: 1.2K credits left");
		expect(text).toContain("account 2: $5.00 left");
		expect(text).not.toContain("unknown used");
	});
});
