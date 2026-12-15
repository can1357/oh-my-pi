import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SessionStatusLine } from "@oh-my-pi/pi-coding-agent/modes/interactive/status-line";
import { quotaFromReports } from "@oh-my-pi/pi-coding-agent/modes/interactive/status-quota";
import { statusLineHost } from "@oh-my-pi/pi-coding-agent/modes/status-line-host";
import type { StatusQuota } from "@oh-my-pi/pi-coding-agent/ui/status/facts";
import { effectiveStatusSettings, segmentView } from "@oh-my-pi/pi-coding-agent/ui/status/segments";
import {
	disposeStatusLines,
	flushStatus,
	lineText,
	segmentText,
	statusFacts,
	statusLine,
	statusSession,
} from "./helpers/session-status-line";

const HOUR = 3_600_000;

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterAll(() => {
	resetSettingsForTest();
});

afterEach(() => {
	disposeStatusLines();
	vi.useRealTimers();
});

/** The `usage` segment text for quota facts, or null while hidden. */
function quotaText(quota?: StatusQuota): string | null {
	return segmentText("usage", statusFacts(quota ? { quota } : {}));
}

interface ScopeOptions {
	provider?: string;
	modelId?: string;
	activeIdentity?: { accountId?: string; orgId?: string };
	/** Durable row id the session router is pinned to (API-key account path). */
	stickyCredentialId?: number;
}

/** The `usage` segment for the session's reports, scoped to the active provider, model and account. */
function usageText(reports: object[], options: ScopeOptions = {}): string {
	const identity =
		options.activeIdentity ??
		(options.stickyCredentialId !== undefined ? { credentialId: options.stickyCredentialId } : undefined);
	// Fixtures that omit the provider stand for the active one's reports.
	const scoped = reports.map(report => ({
		provider: options.provider ?? "test-provider",
		...report,
	}));
	const quota = quotaFromReports(
		scoped,
		{ provider: options.provider, modelId: options.modelId, identity },
		statusLineHost,
		Date.now(),
	);
	const model = options.modelId ? { id: options.modelId, provider: options.provider, thinking: false } : undefined;
	return segmentText("usage", statusFacts({ quota, model })) ?? "";
}

function lim(windowId: string, usedFraction: number, scope: object = {}, rest: object = {}) {
	return { ...rest, scope: { windowId, ...scope }, amount: { usedFraction } };
}

/** A block-derived account report: `gemini-4-neon` refused for `blockedForMs`, else free. */
function retryAfterReport(accountId: string, blockedForMs?: number) {
	const blocked = blockedForMs !== undefined;
	return {
		metadata: { accountId },
		limits: [
			{
				id: "retry-after:gemini-4-neon",
				label: "gemini-4-neon",
				scope: { accountId, modelId: "gemini-4-neon" },
				window: {
					id: "retry-after",
					label: "Retry-after",
					...(blocked ? { resetsAt: Date.now() + blockedForMs } : {}),
				},
				amount: { usedFraction: blocked ? 1 : 0, unit: "unknown" },
				status: blocked ? "exhausted" : "ok",
			},
		],
	};
}

/** A Claude account report: a usage-billed seat (`spendOnly`) or a Max subscription with an Extra Usage wallet. */
function claudeReport(accountId: string, kind: "seat" | "max", used: number, cap?: number, orgId?: string) {
	const extra = {
		id: "anthropic:extra",
		label: "Claude Extra Usage",
		scope: { provider: "anthropic", windowId: "extra" },
		amount: cap === undefined ? { used, unit: "usd" } : { used, limit: cap, usedFraction: used / cap, unit: "usd" },
	};
	const shared = { provider: "anthropic", shared: true };
	return {
		provider: "anthropic",
		metadata: {
			accountId,
			...(orgId ? { orgId } : {}),
			...(kind === "seat"
				? { subscriptionPlan: "Enterprise", spendOnly: true }
				: { subscriptionPlan: "Max 5x", spendOnly: false }),
		},
		limits: kind === "seat" ? [extra] : [lim("5h", 0.02, shared), lim("7d", 0.21, shared), extra],
	};
}

const spark = { tier: "spark", modelId: "GPT-5.3-Codex-Spark" };
const codexSparkReports = [
	{
		provider: "openai-codex",
		limits: [lim("5h", 0, spark), lim("7d", 0.08), lim("7d", 0, spark)],
	},
];

// Regression for #19456: with two stored opencode-go API-key credentials,
// the segment must show the account the session router serves from (the
// sticky credential row), not the first stored row's numbers.
function opencodeGoReport(credentialId: number, weekly: number, monthly: number) {
	const scope = { provider: "opencode-go" };
	return {
		provider: "opencode-go",
		metadata: { credentialId },
		limits: [
			lim("7d", weekly, scope, {
				credentialId,
				window: { resetsAt: Date.now() + 150 * HOUR },
			}),
			lim("monthly", monthly, scope, {
				credentialId,
				window: { resetsAt: Date.now() + 500 * HOUR },
			}),
		],
	};
}

describe("usage status-line segment", () => {
	it("renders untiered five-hour and seven-day limits with their reset times", () => {
		const content = quotaText({
			fiveHour: { percent: 24, resetMinutes: 30 },
			sevenDay: { percent: 8, resetHours: 141 },
		});
		for (const part of ["5h", "24%", "30m", "7d", "8%", "5d 21h"]) expect(content).toContain(part);
		expect(quotaText({ fiveHour: { percent: 80 } })).not.toContain("7d");
	});

	it("hides only the saved-reset badge when showResetCredits is off", () => {
		const resetCredits = {
			bankedCount: 2,
			redeemableCount: 2,
			expiryHours: 293,
		};
		const quota: StatusQuota = {
			sevenDay: { percent: 98, resetHours: 80 },
			resetCredits,
		};
		const hidden = {
			preset: "custom" as const,
			segmentOptions: { usage: { showResetCredits: false } },
		};
		expect(segmentText("usage", statusFacts({ quota }))).toContain("✦ 2 exp 12d 5h");
		const content = segmentText("usage", statusFacts({ quota }), hidden);
		expect(content).toContain("7d 98% (3d 8h)");
		expect(content).not.toContain("✦");
		expect(content).not.toContain("exp");
		expect(segmentText("usage", statusFacts({ quota: { resetCredits } }), hidden)).toBeNull();
	});

	it("hides null usage and usage without visible windows", () => {
		expect(quotaText()).toBeNull();
		expect(quotaText({})).toBeNull();
	});

	it("sanitizes tier labels before rendering", () => {
		const content = quotaText({
			tier: "\u001b[31mbad\t tier\nvalue\u001b[0m",
			fiveHour: { percent: 50 },
		});
		expect(content).toContain("bad tier value");
		expect(content).not.toMatch(/[\u001b\t\n]/);
	});

	it("renders monthly Cursor usage floored like the dashboard when 5h/7d windows are absent", () => {
		const content = quotaText({ monthly: { percent: 1.88, resetHours: 743 } });
		// Match Cursor web dashboard flooring (1.88 → 1%), not Math.round → 2%.
		for (const part of ["mo", "1%", "30d 23h"]) expect(content).toContain(part);
		for (const part of ["2%", "5h", "7d"]) expect(content).not.toContain(part);
	});

	it("colors an account's spend allowance by the share used", () => {
		const allowanceStyle = (used: number) =>
			segmentView(
				"usage",
				statusFacts({ quota: { allowance: { percent: (used / 400) * 100, used, limit: 400 } } }),
				effectiveStatusSettings({ preset: "custom" }),
			)?.spans.find(span => span.t === `$${used}/$400`)?.s;
		expect(allowanceStyle(369)).toBe("error");
		expect(allowanceStyle(120)).toBe("muted");
	});

	it("uses a distinct error color at the eighty-percent threshold", () => {
		const percentStyle = (percent: number) =>
			segmentView(
				"usage",
				statusFacts({ quota: { fiveHour: { percent } } }),
				effectiveStatusSettings({ preset: "custom" }),
			)?.spans.find(span => span.t === `${percent}%`)?.s;
		expect(percentStyle(80)).toBe("error");
		expect(percentStyle(24)).toBeDefined();
		expect(percentStyle(24)).not.toBe("error");
	});

	it.each<{
		name: string;
		reports: object[];
		options?: ScopeOptions;
		has: string[];
		lacks?: string[];
	}>([
		{
			name: "selects the untiered scope for a model without its own windows",
			reports: codexSparkReports,
			options: { provider: "openai-codex", modelId: "gpt-5.6-sol" },
			has: ["7d", "8%"],
			lacks: ["spark", "5h"],
		},
		{
			name: "selects the model's own tier scope coherently",
			reports: codexSparkReports,
			options: { provider: "openai-codex", modelId: "gpt-5.3-codex-spark" },
			has: ["spark", "5h", "7d"],
			lacks: ["8%"],
		},
		{
			name: "labels untiered windows with the report's plan tier (Z.AI planType)",
			reports: [
				{
					provider: "zai",
					metadata: { planType: "pro" },
					limits: [lim("5h", 0.21, { provider: "zai" }), lim("7d", 0.05, { provider: "zai" })],
				},
			],
			options: { provider: "zai" },
			has: ["pro", "5h", "21%", "7d", "5%"],
		},
		{
			name: "labels Claude windows with the subscription plan carried only in metadata",
			reports: [
				{
					provider: "anthropic",
					metadata: { subscriptionPlan: "Max 20x" },
					limits: [lim("5h", 0.32, { provider: "anthropic" }), lim("7d", 0.68, { provider: "anthropic" })],
				},
			],
			options: { provider: "anthropic" },
			has: ["Max 20x", "5h", "32%", "7d", "68%"],
		},
		{
			name: "keeps windows within the preferred untiered scope",
			reports: [
				{
					limits: [lim("5h", 0.5, { tier: "stale" }), lim("5h", 0.24), lim("7d", 0.08, { tier: "prolite" })],
				},
			],
			has: ["5h", "24%"],
			lacks: ["prolite", "stale", "7d", "8%"],
		},
		{
			name: "scopes fetched usage reports to the active provider and account",
			reports: [
				{ provider: "anthropic", limits: [lim("5h", 0.99), lim("7d", 0.98)] },
				{
					provider: "openai-codex",
					metadata: { accountId: "other-account" },
					limits: [lim("5h", 0.66, { tier: "other" })],
				},
				{
					provider: "openai-codex",
					metadata: { accountId: "active-account" },
					limits: [lim("5h", 0.24, { tier: "prolite" }), lim("7d", 0.08, { tier: "prolite" })],
				},
			],
			options: {
				provider: "openai-codex",
				activeIdentity: { accountId: "active-account" },
			},
			has: ["prolite", "24%", "8%"],
			lacks: ["99%", "98%", "66%", "other"],
		},
		{
			name: "keeps active-provider rate-limit header reports with account metadata",
			reports: [
				{
					provider: "anthropic",
					metadata: { source: "ratelimit-headers", accountId: "other-account" },
					limits: [lim("5h", 0.66)],
				},
				{
					provider: "anthropic",
					metadata: {
						source: "ratelimit-headers",
						accountId: "active-account",
					},
					limits: [lim("5h", 0.24), lim("7d", 0.08)],
				},
			],
			options: {
				provider: "anthropic",
				activeIdentity: { accountId: "active-account" },
			},
			has: ["5h", "24%", "7d", "8%"],
			lacks: ["66%"],
		},
		{
			name: "prefers Cursor personal dashboard rails over legacy monthly request limits",
			reports: [
				{
					provider: "cursor",
					limits: [
						lim("monthly", 0.9, {}, { id: "cursor:requests:gpt-4" }),
						lim("monthly", 0.0185, {}, { id: "cursor:usd:individual-auto" }),
					],
				},
			],
			options: { provider: "cursor" },
			has: ["mo", "1%"],
			lacks: ["90%"],
		},
		{
			name: "renders all three OpenCode Go windows including monthly",
			reports: [
				{
					provider: "opencode-go",
					limits: [
						lim("5h", 0.12, {}, { id: "rolling-5h" }),
						lim("7d", 0.08, {}, { id: "weekly" }),
						lim("monthly", 0.42),
					],
				},
			],
			options: { provider: "opencode-go" },
			has: ["5h", "12%", "7d", "8%", "mo", "42%"],
		},
		{
			name: "renders an alibaba-token-plan monthly-only quota without a reported span",
			reports: [
				{
					provider: "alibaba-token-plan",
					limits: [lim("monthly", 0.0104, {}, { window: { id: "monthly", resetsAt: Date.now() + 335 * HOUR } })],
				},
			],
			options: { provider: "alibaba-token-plan" },
			has: ["mo", "1%", "13d 23h"],
		},
		{
			name: "shows only the pooled Ultra allowance regardless of the active model",
			reports: [
				{
					limits: [
						{
							...lim("monthly", 0.051, {}, { window: { resetsAt: Date.now() + 10 * HOUR } }),
							modelUsages: [{ modelId: "neon", usedPercentage: 100 }],
						},
					],
				},
			],
			options: { provider: "google-ai-ultra", modelId: "neon" },
			has: ["5.1% used"],
			lacks: ["neon", "100%", "10h"],
		},
		{
			name: "does not render monthly usage for providers outside the single-bucket gate",
			reports: [
				{
					provider: "github-copilot",
					limits: [lim("monthly", 0.42, {}, { id: "copilot:premium" })],
				},
			],
			options: { provider: "github-copilot" },
			has: [],
			lacks: ["mo", "42%"],
		},
		{
			// Kimi-shaped rows: the burst window reports duration instead of a canonical id,
			// and rows written before canonicalization keep the old id.
			name: "maps non-canonical window ids onto subscription windows by reported span",
			reports: [
				{
					limits: [
						lim("300time_unit_minute", 0.24, {}, { window: { durationMs: 5 * HOUR } }),
						lim("weekly", 0.08, {}, { window: { durationMs: 168 * HOUR } }),
					],
				},
			],
			has: ["5h", "24%", "7d", "8%"],
		},
		{
			name: "ignores non-canonical windows without a reported span",
			reports: [
				{
					limits: [
						lim("default", 0.24, {}, { window: {} }),
						lim("monthly", 0.5, {}, { window: { durationMs: 720 * HOUR } }),
					],
				},
			],
			has: [],
			lacks: ["24%", "50%"],
		},
		{
			name: "prefers canonical window ids over a conflicting reported span",
			reports: [
				{
					limits: [lim("5h", 0.24, {}, { window: { durationMs: 168 * HOUR } })],
				},
			],
			has: ["5h", "24%"],
			lacks: ["7d"],
		},
		{
			name: "shows the sticky API-key credential's windows, not another account's (#19456)",
			reports: [opencodeGoReport(2, 0, 1), opencodeGoReport(4, 0.04, 0.68)],
			options: { provider: "opencode-go", stickyCredentialId: 4 },
			has: ["7d", "4%", "mo", "68%"],
			lacks: ["100%"],
		},
		{
			name: "renders no usage rather than another account's when the sticky row has no report",
			reports: [opencodeGoReport(2, 0, 1)],
			options: { provider: "opencode-go", stickyCredentialId: 4 },
			has: [],
			lacks: ["100%", "7d", "mo"],
		},
		{
			name: "keeps Extra Usage out of a subscription's windows, its own wallet and a sibling seat's alike",
			reports: [claudeReport("max", "max", 90, 100), claudeReport("seat", "seat", 347.25, 400)],
			options: { provider: "anthropic", activeIdentity: { accountId: "max" } },
			has: ["Max 5x", "5h", "2%", "7d", "21%"],
			lacks: ["$"],
		},
		{
			name: "shows a usage-billed seat's Extra Usage as its quota, not the sibling subscription's windows",
			reports: [claudeReport("max", "max", 0, 100), claudeReport("seat", "seat", 347.25, 400)],
			options: { provider: "anthropic", activeIdentity: { accountId: "seat" } },
			has: ["Enterprise", "$347/$400"],
			lacks: ["Max 5x", "5h", "7d"],
		},
		{
			name: "hides a lone seat's spend while no account is attributed, as after an API-key fallback",
			reports: [claudeReport("seat", "seat", 347.25, 400)],
			options: { provider: "anthropic" },
			has: [],
			lacks: ["$", "Enterprise"],
		},
		{
			name: "keeps a Team member's spend off another member's windows on an org-only identity",
			reports: [
				claudeReport("member-a", "max", 0, 100, "org"),
				claudeReport("member-b", "seat", 347.25, 400, "org"),
			],
			options: { provider: "anthropic", activeIdentity: { orgId: "org" } },
			has: ["5h"],
			lacks: ["$", "Enterprise"],
		},
		{
			name: "shows nothing for a seat whose spend has no cap",
			reports: [claudeReport("seat", "seat", 12.5)],
			options: { provider: "anthropic", activeIdentity: { accountId: "seat" } },
			has: [],
			lacks: ["Enterprise", "$"],
		},
		{
			name: "counts every pool account a retry-after refusal stopped, not just the active one",
			reports: [retryAfterReport("a", 10 * HOUR), retryAfterReport("b")],
			options: { modelId: "gemini-4-neon", activeIdentity: { accountId: "b" } },
			has: ["limited", "1/2", "(10h)"],
		},
		{
			name: "ignores retry-after refusals of another model",
			reports: [retryAfterReport("a", 10 * HOUR), retryAfterReport("b")],
			options: { modelId: "gemini-4-argon" },
			has: [],
			lacks: ["limited", "1/2"],
		},
	])("$name", ({ reports, options, has, lacks = [] }) => {
		const content = usageText(reports, options);
		for (const part of has) expect(content).toContain(part);
		for (const part of lacks) expect(content).not.toContain(part);
	});

	describe("cached usage invalidation", () => {
		/** A live usage-only line over a session whose model and identity the test mutates. */
		function liveLine(
			model: { id: string; provider: string },
			reports: object[],
			identity: (provider: string) => unknown,
			messages: object[] = [],
		) {
			vi.useFakeTimers();
			return statusLine(
				statusSession({
					state: { messages, model },
					model,
					fetchUsageReports: async () => reports,
					modelRegistry: {
						isUsingSubscription: () => false,
						authStorage: { oauth: { identity } },
					},
				}),
				{
					preset: "custom",
					leftSegments: [],
					rightSegments: ["usage"],
					sessionAccent: false,
				},
			);
		}

		async function settle(line: SessionStatusLine): Promise<string> {
			vi.advanceTimersByTime(2_000);
			await flushStatus();
			return lineText(line);
		}

		/** Repaint after a session change: the stale quota is gone before the refetch lands. */
		async function repaint(line: SessionStatusLine): Promise<string> {
			line.refresh();
			lineText(line);
			await flushStatus();
			return lineText(line);
		}

		it("when the active provider changes", async () => {
			const model = {
				id: "model",
				contextWindow: 1000,
				provider: "openai-codex",
				input: ["text"],
			};
			const reports = [
				{ provider: "anthropic", limits: [lim("5h", 0.24)] },
				{
					provider: "openai-codex",
					metadata: { accountId: "active-account" },
					limits: [lim("5h", 0.8, { tier: "prolite" })],
				},
			];
			const line = liveLine(model, reports, provider =>
				provider === model.provider && provider === "openai-codex" ? { accountId: "active-account" } : undefined,
			);
			lineText(line);
			expect(await settle(line)).toContain("80%");
			model.provider = "anthropic";
			expect(await repaint(line)).not.toContain("80%");
			expect(await settle(line)).toContain("24%");
		});

		it("right after a failed turn, without waiting out the TTL", async () => {
			const model = {
				id: "gemini-4-neon",
				contextWindow: 1000,
				provider: "gemini",
				input: ["text"],
			};
			const reports: object[] = [];
			const messages: object[] = [];
			const line = liveLine(model, reports, () => undefined, messages);
			lineText(line);
			expect(await settle(line)).not.toContain("limited");
			reports.push(
				{ provider: "gemini", ...retryAfterReport("a", 10 * HOUR) },
				{ provider: "gemini", ...retryAfterReport("b", 9 * HOUR) },
			);
			messages.push({
				role: "assistant",
				stopReason: "error",
				timestamp: Date.now(),
				content: [],
			});
			await repaint(line);
			const content = await settle(line);
			for (const part of ["limited", "2/2", "(9h)"]) expect(content).toContain(part);
		});

		it("when the active model changes within a provider", async () => {
			const model = {
				id: "gpt-5.6-sol",
				contextWindow: 1000,
				provider: "openai-codex",
				input: ["text"],
			};
			const reports = [
				{
					provider: "openai-codex",
					metadata: { accountId: "active-account" },
					limits: [lim("7d", 0.08), lim("5h", 0.42, spark), lim("7d", 0.11, spark)],
				},
			];
			const line = liveLine(model, reports, provider =>
				provider === "openai-codex" ? { accountId: "active-account" } : undefined,
			);
			lineText(line);
			const sol = await settle(line);
			expect(sol).not.toContain("spark");
			expect(sol).not.toContain("5h");
			expect(sol).toContain("8%");
			model.id = "gpt-5.3-codex-spark";
			expect(await repaint(line)).not.toContain("8%");
			const sparkContent = await settle(line);
			for (const part of ["spark", "5h", "42%"]) expect(sparkContent).toContain(part);
		});
	});
});

describe("cost segment after a fork", () => {
	const usage = (cost: number) => ({ ...statusFacts().usage, cost });
	const forkBaseline = { own: 4, subagents: 1 };
	it.each([
		["right after the fork", 4, 1, "$0.00 [$5.00]"],
		["after more spend", 4.5, 1.5, "$0.50 (+0.50) [$5.00]"],
	])("counts from zero above what it held %s", (_, cost, subagentTreeCost, text) => {
		expect(segmentText("cost", statusFacts({ usage: usage(cost), subagentTreeCost, forkBaseline }))).toBe(text);
	});
});
