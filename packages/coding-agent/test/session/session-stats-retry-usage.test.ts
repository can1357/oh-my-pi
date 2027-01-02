import { afterEach, describe, expect, it } from "bun:test";
import type { Usage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionStatsTracker } from "@oh-my-pi/pi-coding-agent/session/session-stats";
import { assistantMessage } from "../helpers/agent-session-setup";
import { createTestSession, disposeTestSessions } from "../helpers/t-agent-session-7";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function usage(input: number, cacheRead: number): Usage {
	return { input, output: 0, cacheRead, cacheWrite: 0, totalTokens: input + cacheRead, cost: ZERO_COST };
}

describe("session stats auto-retry usage", () => {
	afterEach(disposeTestSessions);

	it.each([
		["empty", []],
		["thinking-only", [{ type: "thinking" as const, thinking: "considering the request" }]],
	])("counts a retried %s failure once in session and goal totals", async (_kind, content) => {
		let requests = 0;
		const { session, sessionManager } = createTestSession({
			sessionManager: "persisted",
			settings: {
				"retry.enabled": true,
				"retry.baseDelayMs": 0,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
			},
			mock: {
				handler: () => {
					requests++;
					return requests === 1
						? { content, stopReason: "error", errorMessage: "503 Service Unavailable", usage: usage(100, 10) }
						: { content: ["recovered"], usage: usage(200, 20) };
				},
			},
		});
		await session.goalRuntime.createGoal({ objective: "test goal" });

		await session.prompt("hi");
		await session.waitForIdle();

		expect(requests).toBe(2);
		expect(session.getSessionStats()).toMatchObject({
			assistantMessages: 1,
			tokens: { input: 300, cacheRead: 30, total: 330 },
		});
		// Goal budgets charge input and output, not cache reads.
		expect(session.getGoalModeState()?.goal.tokensUsed).toBe(300);

		await sessionManager.flush();
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		const reopened = createTestSession({ sessionManager: await SessionManager.open(file) });
		expect(reopened.session.getSessionStats()).toMatchObject({ assistantMessages: 1, tokens: { total: 330 } });
	});

	it.each(["live", "resumed"])("counts billed errors once in session and goal totals when %s", phase => {
		const sessionManager = SessionManager.inMemory();
		const failure = assistantMessage([], {
			stopReason: "error",
			errorMessage: "Service unavailable",
			usage: { ...usage(100, 10), cost: { ...ZERO_COST, total: 0.25 }, credits: { cost: 3 } },
		});
		sessionManager.appendMessage(failure);
		const { session, agent, modelRegistry } = createTestSession({
			sessionManager,
			messages: phase === "live" ? [failure] : undefined,
		});
		const tracker = new SessionStatsTracker({
			session,
			agent,
			modelRegistry,
			sessionManager,
			model: () => session.model,
		});
		expect(session.getSessionStats()).toMatchObject({
			assistantMessages: phase === "live" ? 1 : 0,
			tokens: { total: 110 },
			cost: 0.25,
			credits: { cost: 3 },
		});
		expect(tracker.getTokenTotals().total).toBe(110);
	});

	it("excludes hidden attempts from earlier reset windows", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
		manager.appendMessage(
			assistantMessage([], {
				stopReason: "error",
				errorMessage: "429",
				retryRecovery: { kind: "auto-retry", status: "superseded", attempt: 1, recovery: "plain", note: "retried" },
				usage: usage(100, 10),
			}),
		);
		manager.appendResetBoundary();
		manager.appendMessage({ role: "user", content: "new", timestamp: 2 });
		manager.appendMessage(assistantMessage("answer", { usage: usage(200, 20), timestamp: 3 }));

		expect(createTestSession({ sessionManager: manager }).session.getSessionStats().tokens).toEqual({
			input: 200,
			output: 0,
			reasoning: 0,
			cacheRead: 20,
			cacheWrite: 0,
			total: 220,
		});
	});
});
