import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Settings } from "../../../../src/config/settings";
import { SessionStatusLine } from "../../../../src/modes/interactive/status-line";
import type { AgentViewSession } from "../../../../src/session/agent-session-handle";
import { SessionManager } from "../../../../src/session/session-manager";
import { statusSegs } from "../../../../src/ui/status/status-line";
import { StatusLineTestComponents } from "../../../helpers/status-line";
import { assistantMsg } from "../../../utilities";

const statusLines = new StatusLineTestComponents();

function makeSession(
	prewalkArmed = false,
	{
		cost = 0,
		advisorCost = 0,
		usingSubscription = false,
		advisorUsingSubscription = false,
		contextPercent,
		sessionManager,
	}: {
		cost?: number;
		advisorCost?: number;
		usingSubscription?: boolean;
		advisorUsingSubscription?: boolean;
		contextPercent?: number | null;
		sessionManager?: SessionManager;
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
		sessionManager:
			sessionManager ??
			Object.assign(SessionManager.inMemory(process.cwd()), {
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

function appendPromptUsage(manager: SessionManager, input: number, cacheRead: number, cacheWrite = 0): string {
	const message = assistantMsg("reply");
	const usage = {
		...message.usage,
		input,
		cacheRead,
		cacheWrite,
		totalTokens: input + cacheRead + cacheWrite + message.usage.output,
	};
	return manager.appendMessage({ ...message, usage });
}

function cacheHitLine(session: AgentViewSession): SessionStatusLine {
	const line = statusLines.track(new SessionStatusLine(session));
	line.previewSettings({ preset: "custom", leftSegments: ["cache_hit"], rightSegments: [] });
	return line;
}

function cacheHitText(line: SessionStatusLine): string | undefined {
	return statusSegs(line.settings(), line.facts())[0]
		?.spans.map(span => span.t)
		.join("");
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

	it("shows the viewed agent's cache hit rate without auxiliary or task usage", () => {
		const manager = SessionManager.inMemory();
		const reply = appendPromptUsage(manager, 10, 75, 15);
		const { api, provider, model, stopReason, usage } = assistantMsg("reply");
		manager.appendModelUsage(
			{
				purpose: "auto-thinking",
				api,
				provider,
				model,
				stopReason,
				usage: { ...usage, input: 900, totalTokens: 901 },
			},
			{ sessionId: manager.getSessionId(), parentId: reply },
		);
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "task_1",
			toolName: "task",
			content: [{ type: "text", text: "done" }],
			details: { usage: { ...usage, input: 0, cacheRead: 1_000, totalTokens: 1_001 } },
			isError: false,
			timestamp: Date.now(),
		});
		const main = makeSession(false, { sessionManager: manager });
		const line = cacheHitLine(main);
		expect(cacheHitText(line)).toBe("75.00%");

		const child = SessionManager.inMemory();
		appendPromptUsage(child, 60, 40);
		line.setSession(makeSession(false, { sessionManager: child }), "task_1");
		expect(cacheHitText(line)).toBe("40.00%");
		line.setSession(main);
		expect(cacheHitText(line)).toBe("75.00%");
	});

	it("follows branch navigation and measures only calls after compaction or clear", () => {
		const manager = SessionManager.inMemory();
		const old = appendPromptUsage(manager, 100_000_000, 0);
		const line = cacheHitLine(makeSession(false, { sessionManager: manager }));
		const compacted = manager.appendCompaction("summary", undefined, old, 100_000_000);
		const abandoned = appendPromptUsage(manager, 900, 100);
		manager.branch(compacted);
		appendPromptUsage(manager, 10, 90);
		line.refresh();
		expect(cacheHitText(line)).toBe("90.00%");

		manager.appendResetBoundary();
		line.refresh();
		expect(cacheHitText(line)).toBeUndefined();
		appendPromptUsage(manager, 100, 0);
		line.refresh();
		expect(cacheHitText(line)).toBe("0.00%");
		appendPromptUsage(manager, 0, 100);
		line.refresh();
		expect(cacheHitText(line)).toBe("50.00%");

		manager.branch(abandoned);
		line.refresh();
		expect(cacheHitText(line)).toBe("10.00%");
	});
});
