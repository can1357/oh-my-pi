import { afterEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ShakeResult } from "@oh-my-pi/pi-coding-agent/session/compaction/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgCompactionIdleMethodOrder } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import * as spotlightAccess from "@oh-my-pi/pi-coding-agent/spotlight/access";
import { SpotlightClient } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	appendTrimmableTurn,
	assistantMessage,
	compactionResult,
	messageTexts,
	useSessionHarness,
	userMessage,
} from "./helpers/agent-session-8";

interface WakeSetup {
	session: AgentSession;
	settings: Settings;
	shake: Mock<AgentSession["shake"]>;
	shaken: ShakeResult;
	/** "compact" and "request" in the order they happened. */
	order: string[];
	/** Text of each model request. */
	requests: string[];
	/** Runs one background job to completion and waits for the run its result wakes. */
	finishJob: () => Promise<void>;
}

/** A run that waited on a background job past cache expiry compacts before the wake resends its context. */
describe("AgentSession cold-resume compaction on a background wake", () => {
	const harness = useSessionHarness();
	let manager: AsyncJobManager | undefined;

	afterEach(async () => {
		manager?.cancelAll();
		await manager?.dispose();
		manager = undefined;
	});

	function setup(lastReplyAgeMs: number): WakeSetup {
		const at = Date.now() - lastReplyAgeMs;
		const sessionManager = SessionManager.inMemory(harness.cwd);
		appendTrimmableTurn(sessionManager, at);
		const jobs = new AsyncJobManager({ onJobComplete: async () => {} });
		manager = jobs;
		const requests: string[] = [];
		const order: string[] = [];
		const { session, settings } = harness.create({
			sessionManager,
			mock: {
				handler: context => {
					order.push("request");
					requests.push(messageTexts(context.messages).join("\n"));
					return { content: ["ok"] };
				},
			},
			settings: {
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["shake"],
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": 300,
				"compaction.spotlightTargetTokens": 200,
			},
			agent: { convertToLlm },
			config: { agentId: "Main", asyncJobManager: jobs },
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		const shaken: ShakeResult = { mode: "elide", toolResultsDropped: 1, blocksDropped: 0, tokensFreed: 100 };
		const shake = vi.spyOn(session, "shake").mockImplementation(async () => {
			order.push("compact");
			return shaken;
		});
		const finishJob = async () => {
			jobs.register("bash", "slow job", async () => "JOB_RESULT", { ownerId: "Main" });
			await jobs.waitForOwnerJobs("Main");
			await jobs.drainDeliveries({ filter: { ownerId: "Main" } });
			await session.waitForRunEnd();
		};
		return { session, settings, shake, shaken, order, requests, finishJob };
	}

	it("compacts once before a job result's request when the cache went cold", async () => {
		const { order, requests, finishJob } = setup(2 * 60 * 60_000);
		await finishJob();
		expect(order).toEqual(["compact", "request"]);
		expect(requests[0]).toContain("JOB_RESULT");
	});

	it("leaves a warm context alone", async () => {
		const { order, finishJob } = setup(1_000);
		await finishJob();
		expect(order).toEqual(["request"]);
	});

	it("compacts before a peer message's request when the cache went cold", async () => {
		const { session, order, requests } = setup(2 * 60 * 60_000);
		await session.deliverIrcMessage({ id: "m1", from: "Peer", to: "Main", body: "PEER_PING", ts: Date.now() });
		await session.waitForIdle();
		await session.waitForRunEnd();
		expect(order).toEqual(["compact", "request"]);
		expect(requests[0]).toContain("PEER_PING");
	});

	describe("a triggerTurn message", () => {
		const notice = { customType: "ci-status", content: "CI_FAILED", display: true };

		/** Sends the notice and returns once its pass is running, held until `release`. */
		async function sendHeld({ session, shake, shaken }: WakeSetup) {
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			shake.mockImplementationOnce(async () => {
				started.resolve();
				await release.promise;
				return shaken;
			});
			const sent = session.sendCustomMessage(notice, { triggerTurn: true });
			await started.promise;
			return { sent, release: release.resolve };
		}

		it("compacts before its request only when the cache went cold", async () => {
			for (const [ageMs, expected] of [
				[2 * 60 * 60_000, ["compact", "request"]],
				[1_000, ["request"]],
			] as const) {
				const { session, order, requests } = setup(ageMs);
				await session.sendCustomMessage(notice, { triggerTurn: true });
				expect(order).toEqual([...expected]);
				expect(requests[0]).toContain("CI_FAILED");
			}
		});

		it("stays in context without a request when the user interrupts the pass", async () => {
			const created = setup(2 * 60 * 60_000);
			const { session, order, requests } = created;
			const { sent, release } = await sendHeld(created);
			const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
			release();
			await aborted;
			await sent;
			expect(order).toEqual([]);

			await session.prompt("what happened?");
			expect(requests).toHaveLength(1);
			expect(requests[0]?.split("CI_FAILED")).toHaveLength(2);
		});

		it("is delivered once after /compact runs during the pass", async () => {
			vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => compactionResult(preparation));
			const created = setup(2 * 60 * 60_000);
			const { session, requests } = created;
			const { sent, release } = await sendHeld(created);
			const compacted = session.compact().catch(() => undefined);
			release();
			await compacted;
			await sent;
			await session.waitForIdle();
			await session.waitForRunEnd();
			expect(requests).toHaveLength(1);
			expect(requests[0]?.split("CI_FAILED")).toHaveLength(2);
		});

		it("does not follow the user into a new session", async () => {
			const created = setup(2 * 60 * 60_000);
			const { session, requests } = created;
			const { sent, release } = await sendHeld(created);
			const switched = session.newSession();
			release();
			await switched;
			await sent;
			await session.prompt("fresh start");
			expect(requests).toHaveLength(1);
			expect(requests[0]).not.toContain("CI_FAILED");
		});
	});

	it("keeps the job result without a request when the user interrupts the pass", async () => {
		const { session, shake, shaken, order, requests, finishJob } = setup(2 * 60 * 60_000);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		shake.mockImplementationOnce(async () => {
			started.resolve();
			await release.promise;
			return shaken;
		});
		const finished = finishJob();
		await started.promise;
		const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
		release.resolve();
		await aborted;
		await finished;
		expect(order).toEqual([]);

		await session.prompt("what happened?");
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("JOB_RESULT");
	});

	it("keeps later job results from restarting a run interrupted during the pass", async () => {
		const { session, shake, shaken, order, finishJob } = setup(2 * 60 * 60_000);
		// A turn that ended on its own, then a cache gone cold again.
		await finishJob();
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue({
			state: "cold",
			reason: { kind: "expired", at: Date.now() - 1_000 },
			inferred: false,
			tier: "long",
			touchedAt: Date.now() - 2 * 60 * 60_000,
			ttlMs: 3_600_000,
			cachedTokens: 1_000,
			nextTokens: 1_000,
		});
		order.length = 0;
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		shake.mockImplementationOnce(async () => {
			started.resolve();
			await release.promise;
			return shaken;
		});
		const interrupted = finishJob();
		await started.promise;
		const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
		release.resolve();
		await aborted;
		await interrupted;
		await finishJob();
		expect(order).toEqual([]);
	});

	it("still delivers the job result when /compact runs during the pass", async () => {
		const { session, shake, shaken, requests, finishJob } = setup(2 * 60 * 60_000);
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => compactionResult(preparation));
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		shake.mockImplementationOnce(async () => {
			started.resolve();
			await release.promise;
			return shaken;
		});
		const finished = finishJob();
		await started.promise;
		// Whether this short history has anything to summarize does not matter: both outcomes reconnect.
		const compacted = session.compact().catch(() => undefined);
		release.resolve();
		await compacted;
		await finished;
		await session.waitForRunEnd();
		expect(requests.join("\n")).toContain("JOB_RESULT");
	});

	it("does not compact after an interrupt that lands while Spotlight access is being probed", async () => {
		const { session, settings, order, finishJob } = setup(2 * 60 * 60_000);
		cfgCompactionIdleMethodOrder.override(settings, ["spotlight", "shake"]);
		harness.modelRegistry.authStorage.keys.setRuntime("stencil", "test-stencil-token");
		vi.spyOn(spotlightAccess, "spotlightSessionAccess").mockReturnValue("unknown");
		const probing = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		vi.spyOn(SpotlightClient.prototype, "probeAccess").mockImplementation(() => {
			probing.resolve();
			return answer.promise;
		});
		try {
			const finished = finishJob();
			await probing.promise;
			const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
			answer.resolve();
			await aborted;
			await finished;
			expect(order).toEqual([]);
		} finally {
			harness.modelRegistry.authStorage.keys.removeRuntime("stencil");
		}
	});
});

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
