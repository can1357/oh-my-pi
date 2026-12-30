/**
 * The auto-compaction row must reach the screen before the session goes on: maintenance resumes
 * right after `auto_compaction_start` with synchronous work (a shake plan) that holds the
 * renderer's frame timer, so a row left to that timer shows only once the work is done.
 */
import { describe, expect, it, vi } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, useSessionHarness, userMessage } from "../../helpers/agent-session-8";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";

describe("auto-compaction row", () => {
	const harness = useSessionHarness();

	it("is painted before cold-resume maintenance starts shaking", async () => {
		const twoHoursAgo = Date.now() - 2 * 60 * 60_000;
		const sessionManager = SessionManager.inMemory(harness.cwd);
		sessionManager.appendMessage({ ...userMessage("old task"), timestamp: twoHoursAgo });
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-1",
			toolName: "bash",
			content: [{ type: "text", text: "old noisy log line ".repeat(600) }],
			isError: false,
			timestamp: twoHoursAgo + 1_000,
		});
		sessionManager.appendMessage(assistantMessage("done with old task", { timestamp: twoHoursAgo + 2_000 }));
		const { session } = harness.create({
			sessionManager,
			settings: {
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["shake"],
				"compaction.idleThresholdTokens": 500,
				"compaction.idleTimeoutSeconds": 300,
				"compaction.spotlightTargetTokens": 200,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		session.agent.getApiKey = () => "test-key";
		session.agent.streamFn = () => {
			throw new Error("stop-before-network");
		};

		const order: string[] = [];
		const ctx = createInteractiveModeContext({ session });
		vi.spyOn(ctx, "showWorking").mockImplementation(kind => {
			order.push(`show ${kind}`);
		});
		const host = { presentNow: () => order.push("present") };
		Object.defineProperty(ctx.shell, "host", { get: () => host });
		vi.spyOn(session, "shake").mockImplementation(async mode => {
			order.push("shake");
			return { mode, toolResultsDropped: 1, blocksDropped: 0, tokensFreed: 400 };
		});
		new EventController(ctx).subscribeToAgent();

		await session.prompt("cold followup").catch((error: unknown) => {
			if (!(error instanceof Error) || !error.message.includes("stop-before-network")) throw error;
		});

		expect(order.slice(0, 3)).toEqual(["show compaction", "present", "shake"]);
	});
});
