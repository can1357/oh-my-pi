/**
 * Contract: idle compaction never summarizes the conversation while a submitted plan awaits the
 * user's answer in Plan Review; once the review is answered the idle stretch re-arms (#20662).
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { useModeHarness } from "./helpers/tcodingagen19";

const IDLE_TIMEOUT_MS = 60_000;

/** Let the idle stretch's off-stack settling check run and arm its timers. */
const flushSettlingCheck = () => new Promise<void>(resolve => setImmediate(resolve));

describe("idle compaction during Plan Review", () => {
	const h = useModeHarness({
		startTerminal: true,
		session: () => ({
			settings: Settings.isolated({
				"startup.quiet": true,
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["soft"],
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": IDLE_TIMEOUT_MS / 1000,
			}),
		}),
	});
	afterEach(() => vi.useRealTimers());

	it("holds idle compaction while the review awaits an answer and re-arms once it is answered", async () => {
		const { mode, session } = h;
		await mode.init({ suppressWelcomeIntro: true });
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 100_000, contextWindow: 200_000, percent: 50 });
		const compact = vi.spyOn(session, "runIdleCompaction").mockResolvedValue();
		vi.useFakeTimers();

		const choice = mode.showPlanReview("# Plan\n\nReady.", "Plan review", [{ id: "approve", label: "Approve" }]);
		session.agent.emitExternalEvent({ type: "agent_end", messages: [] });
		await flushSettlingCheck();
		vi.advanceTimersByTime(IDLE_TIMEOUT_MS * 2);
		expect(compact).not.toHaveBeenCalled();

		// Dismissing the review answers it: the stretch re-arms with a fresh idle delay.
		mode.showPinnedError("Cancelled by provider");
		await expect(choice).resolves.toBeUndefined();
		await flushSettlingCheck();
		vi.advanceTimersByTime(IDLE_TIMEOUT_MS - 1);
		expect(compact).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(compact).toHaveBeenCalledTimes(1);
	});
});
