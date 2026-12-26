import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Settings } from "../../../../src/config/settings";
import { SessionStatusLine } from "../../../../src/modes/interactive/status-line";
import type { AgentViewSession } from "../../../../src/session/agent-session-handle";
import { SessionManager } from "../../../../src/session/session-manager";
import { statusSegs } from "../../../../src/ui/status/status-line";
import { StatusLineTestComponents } from "../../../helpers/status-line";

const statusLines = new StatusLineTestComponents();

function makeSession(
	prewalkArmed = false,
	{
		cost = 0,
		advisorCost = 0,
		usingSubscription = false,
		advisorUsingSubscription = false,
		contextPercent,
	}: {
		cost?: number;
		advisorCost?: number;
		usingSubscription?: boolean;
		advisorUsingSubscription?: boolean;
		contextPercent?: number | null;
	} = {},
): AgentViewSession {
	const model = { id: "model", name: "Model", provider: "p", api: "x", input: ["text"], contextWindow: 128000 };
	return {
		messages: [],
		model,
		state: { messages: [], model },
		isStreaming: false,
		getContextUsage: () => ({
			tokens: contextPercent === null ? 0 : 42,
			contextWindow: 128000,
			...(contextPercent !== undefined ? { percent: contextPercent } : {}),
		}),
		sessionManager: Object.assign(SessionManager.inMemory(process.cwd()), {
			getUsageStatistics: () => ({
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				premiumRequests: 0,
				cost,
				tokensPerSecond: null,
			}),
		}),
		getPrewalkState: () => (prewalkArmed ? { target: { id: "cheap-model", provider: "openai" } } : undefined),
		getAdvisorStatusOverview: () => ({
			configured: advisorCost > 0,
			advisors: advisorCost > 0 ? [{ name: "test", status: "running" as const }] : [],
		}),
		getAdvisorCost: () => advisorCost,
		isAdvisorUsingSubscription: () => advisorUsingSubscription,
		isFastModeActive: () => false,
		isAutoThinking: () => false,
		autoResolvedThinkingLevel: () => undefined,
		configuredThinkingLevel: () => undefined,
		getAnthropicSlowModeLabel: () => undefined,
		getGoalModeState: () => undefined,
		getAsyncJobSnapshot: () => undefined,
		getPromptCacheStatus: () => undefined,
		compactionSpeculation: undefined,
		modelRegistry: { isUsingSubscription: () => usingSubscription },
		subscribe: () => () => {},
		subscribeRunState: () => () => {},
	} as unknown as AgentViewSession;
}

/** The status line's segments as plain text. */
function statusText(session: AgentViewSession): string {
	const line = statusLines.track(new SessionStatusLine(session));
	return statusSegs(line.settings(), line.facts())
		.map(seg => `${seg.icon ?? ""}${seg.spans.map(span => span.t).join("")}`)
		.join(" | ");
}

beforeAll(async () => {
	await Settings.init({ inMemory: true });
});

afterAll(() => {
	statusLines.dispose();
});

describe("session status line", () => {
	it("shows the Prewalk annotation when prewalk is armed", () => {
		expect(statusText(makeSession(true))).toContain("Prewalk");
		expect(statusText(makeSession(false))).not.toContain("Prewalk");
	});

	it("shows the context window without a percent while usage is unknown", () => {
		expect(statusText(makeSession())).toMatch(/\d%/);
		const unknown = statusText(makeSession(false, { contextPercent: null }));
		expect(unknown).toContain("128K");
		expect(unknown).not.toMatch(/\d%/);
	});

	it("shows capacity before startup finishes, then fills in the real token estimate", () => {
		const line = statusLines.track(new SessionStatusLine(makeSession(), { deferStartupReads: true }));
		expect(line.facts().context).toEqual({ window: 128000, tokens: 0, percent: null });
		line.finishStartup();
		expect(line.facts().context).toEqual({ window: 128000, tokens: 42, percent: (42 / 128000) * 100 });
	});

	it("shows primary and advisor costs separately, omitting an advisor that was never active", () => {
		const text = statusText(makeSession(false, { cost: 2.67, advisorCost: 0.41, usingSubscription: true }));
		expect(text.indexOf("2.67")).toBeGreaterThanOrEqual(0);
		expect(text.indexOf("2.67")).toBeLessThan(text.indexOf("0.41"));
		const solo = statusText(makeSession(false, { cost: 2.67, usingSubscription: true }));
		expect(solo).toContain("2.67");
		expect(solo).not.toContain("0.41");
	});

	it("computes cache_hit from own post-compaction assistant turns only", () => {
		const manager = SessionManager.inMemory(process.cwd());
		const mkUsage = (input: number, cacheRead: number, cacheWrite = 0) => ({
			input,
			output: 10,
			cacheRead,
			cacheWrite,
			totalTokens: input + 10 + cacheRead + cacheWrite,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
		const oldId = manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "old" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: mkUsage(10_000_000, 0),
			stopReason: "stop",
			timestamp: 1,
		});
		manager.appendCompaction("summary", undefined, oldId, 100_000);
		const postId = manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "fresh" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: mkUsage(100, 900),
			stopReason: "stop",
			timestamp: 2,
		});
		manager.appendModelUsage(
			{
				purpose: "auto-thinking",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-haiku-4-5",
				stopReason: "stop",
				usage: mkUsage(5_000, 0),
			},
			{ sessionId: manager.getSessionId(), parentId: postId },
		);

		const session = makeSession();
		(session as unknown as { sessionManager: SessionManager }).sessionManager = manager;
		const line = statusLines.track(new SessionStatusLine(session));
		const rendered = statusSegs(
			{ ...line.settings(), preset: "custom", leftSegments: ["cache_hit"], rightSegments: [] },
			line.facts(),
		)
			.map(seg => seg.spans.map(span => span.t).join(""))
			.join(" ");
		expect(rendered).toBe("90.00%");
	});
});
