import { afterEach, describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, compactionResult, useSessionHarness, userMessage } from "./helpers/agent-session-8";

/**
 * A running async job owned by this agent re-wakes the loop when it delivers, so a settle observed meanwhile is a
 * scheduling pause: `runIdleCompaction()` must defer until that job completes and its delivery drains. Jobs owned by
 * other agents never wake this loop and must not defer it.
 */
describe("AgentSession idle compaction async-job deferral", () => {
	const harness = useSessionHarness();
	let manager: AsyncJobManager;
	let gate: PromiseWithResolvers<string>;

	afterEach(async () => {
		gate.resolve("done");
		manager.cancelAll();
		await manager.dispose();
	});

	/** A context-full session (keepRecentTokens 1, so the first turn is summarizable) plus one gated job. */
	function setup(jobOwner: string) {
		const sessionManager = SessionManager.inMemory(harness.cwd);
		const usage = { ...assistantMessage().usage, input: 60_000, totalTokens: 60_100 };
		for (const turn of ["first", "second"]) {
			sessionManager.appendMessage(userMessage(`${turn} user turn`));
			sessionManager.appendMessage(assistantMessage(`${turn} assistant turn `.repeat(200), { usage }));
		}
		manager = new AsyncJobManager({ onJobComplete: async () => {} });
		gate = Promise.withResolvers<string>();
		manager.register("bash", "gated job", async () => await gate.promise, { ownerId: jobOwner });
		const compactSpy = vi
			.spyOn(compactionModule, "compact")
			.mockImplementation(async preparation => compactionResult(preparation));
		const { session } = harness.create({
			sessionManager,
			settings: {
				"compaction.methodOrder": ["soft"],
				"compaction.idleMethodOrder": ["soft"],
				"compaction.enabled": true,
				"compaction.autoContinue": true,
				"compaction.keepRecentTokens": 1,
			},
			config: { agentId: "Main", asyncJobManager: manager },
		});
		const idleCompaction = async () => {
			await session.runIdleCompaction();
			await session.waitForIdle();
		};
		return { session, compactSpy, idleCompaction };
	}

	it("does not defer for a running job owned by a different agent", async () => {
		const { compactSpy, idleCompaction } = setup("OtherAgent");
		await idleCompaction();
		expect(compactSpy).toHaveBeenCalledTimes(1);
	});

	it("defers while an owned job runs and lifts once it completes and its delivery drains", async () => {
		const { session, compactSpy, idleCompaction } = setup("Main");
		await idleCompaction();
		expect(compactSpy).not.toHaveBeenCalled();

		// Settle fully: the owner job, its queued result, and the run the async-result follow-up starts.
		gate.resolve("done");
		await manager.waitForOwnerJobs("Main");
		await manager.drainDeliveries({ filter: { ownerId: "Main" } });
		await session.waitForRunEnd();

		await idleCompaction();
		expect(compactSpy).toHaveBeenCalledTimes(1);
	});
});
