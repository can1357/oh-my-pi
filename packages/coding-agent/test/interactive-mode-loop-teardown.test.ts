import { describe, expect, it, vi } from "bun:test";
import * as loopCondition from "@oh-my-pi/pi-coding-agent/modes/loop-condition";
import type { LoopConditionVerdict } from "@oh-my-pi/pi-coding-agent/modes/loop-condition";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { postmortem } from "@oh-my-pi/pi-utils";
import { useModeHarness } from "./helpers/tcodingagen19";

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 3; i++) await Promise.resolve();
}

// Regression: an in-flight `/loop` continue-condition (or its deferred auto-submit timer) must not
// outlive `/exit`: a slow condition such as `sleep 30` resolving mid-teardown used to invoke the
// pending input callback against a session that was already disposing.
describe("InteractiveMode shutdown during a loop condition gate", () => {
	const h = useModeHarness({ sessionManager: dir => SessionManager.inMemory(dir) });

	it("aborts the in-flight condition and cancels auto-submit before disposing the session", async () => {
		const { mode, session } = h;
		vi.spyOn(postmortem, "quit").mockResolvedValue(undefined);
		for (const flag of ["isCompacting", "isStreaming", "hasPostPromptWork"]) {
			Object.defineProperty(session, flag, { configurable: true, get: () => false });
		}
		vi.useFakeTimers();
		const pending = Promise.withResolvers<LoopConditionVerdict>();
		let captured: AbortSignal | undefined;
		vi.spyOn(loopCondition, "evaluateLoopCondition").mockImplementation(async (_condition, options) => {
			captured = options.signal;
			return await pending.promise;
		});
		mode.loopCondition = { command: "sleep 30", until: false };
		mode.loopModeEnabled = true;
		mode.loopPrompt = "keep going";
		const resolved: SubmittedUserInput[] = [];
		const pendingInput = mode.getUserInput();
		void pendingInput.then(input => resolved.push(input));

		vi.advanceTimersByTime(800);
		await flushMicrotasks();
		expect(captured?.aborted).toBe(false);

		await mode.shutdown();
		expect(captured?.aborted).toBe(true);

		// A late verdict arriving after teardown must not resurrect the iteration.
		pending.resolve({ kind: "continue" });
		await flushMicrotasks();
		expect(resolved).toHaveLength(0);

		mode.cancelPendingSubmission();
		mode.onInputCallback?.({ text: "", cancelled: true, started: false });
		await pendingInput;
		vi.useRealTimers();
	});
});
