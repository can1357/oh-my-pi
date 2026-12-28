import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { MAX_TIMER_DELAY_MS } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import * as executorModule from "../../src/task/executor";
import type { ToolSession } from "../../src/tools";
import { VibeWaitTool } from "../../src/tools/vibe";
import { VibeSessionRegistry } from "../../src/vibe/runtime";

import { finishedVibeRun, vibeParent } from "../helpers/Ucodingagen20";

const OWNER = "test-owner";
const WORKER = "test-worker";

interface TestTurn {
	jobId: string;
	complete: (text: string) => void;
}

let manager: AsyncJobManager;
let session: ToolSession;

function startTurn(options?: { onDelivery?: (jobId: string, text: string) => void }): TestTurn {
	const completion = Promise.withResolvers<string>();
	if (options?.onDelivery) {
		manager.registerDeliverySink(OWNER, options.onDelivery);
	}
	const jobId = manager.register(
		"task",
		"test vibe turn",
		async ({ signal }) => {
			const aborted = Promise.withResolvers<never>();
			const onAbort = () => aborted.reject(new Error("cancelled"));
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
			try {
				return await Promise.race([completion.promise, aborted.promise]);
			} finally {
				signal.removeEventListener("abort", onAbort);
			}
		},
		{ ownerId: OWNER },
	);
	VibeSessionRegistry.global().registerRecordForTests({ id: WORKER, ownerId: OWNER, jobId });
	return { jobId, complete: completion.resolve };
}

beforeEach(() => {
	manager = new AsyncJobManager({});
	session = vibeParent(manager, { getAgentId: () => OWNER, getSessionId: () => "test-parent-session" });
});

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	await manager.dispose({ timeoutMs: 100 });
	VibeSessionRegistry.resetGlobalForTests();
});

describe("vibe wait completion classification", () => {
	it("reports a true timer expiry as timed out", async () => {
		vi.useFakeTimers();
		startTurn();
		const pending = VibeSessionRegistry.global().wait(session, { timeoutMs: 10 });
		vi.advanceTimersByTime(10);

		const outcome = await pending;

		expect(outcome.timedOut).toBe(true);
		expect(outcome.settled).toEqual([]);
		expect(outcome.stillRunning).toEqual([WORKER]);
	});

	it("returns a settled worker result instead of timing out", async () => {
		const turn = startTurn();
		const pending = VibeSessionRegistry.global().wait(session, { timeoutMs: 1_000 });
		turn.complete("worker result");

		const outcome = await pending;

		expect(outcome.timedOut).toBe(false);
		expect(outcome.settled).toEqual([
			{ id: WORKER, jobId: turn.jobId, status: "completed", resultText: "worker result" },
		]);
		expect(manager.isJobResultConsumed(turn.jobId)).toBe(true);
	});

	it("waits for a running worker when the explicit timeout exceeds the platform timer limit", async () => {
		const turn = startTurn();
		const pending = new VibeWaitTool(session).execute("wait-long", {
			timeout: Math.ceil(MAX_TIMER_DELAY_MS / 1_000) + 1,
		});
		// Fake timers don't reproduce overflow in the platform's real setTimeout.
		await Bun.sleep(25);
		turn.complete("worker result");

		const result = await pending;

		expect(result.details?.wait?.timedOut).toBe(false);
		expect(result.details?.wait?.settled).toEqual([{ id: WORKER, jobId: turn.jobId, status: "completed" }]);
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("worker result") });
	});

	it("returns a just-settled worker's retained result once with no arguments, before host delivery", async () => {
		const receipt = Promise.withResolvers<void>();
		const output = "retained worker output";
		manager.registerDeliverySink(OWNER, () => receipt.promise);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => ({
			...finishedVibeRun(options),
			output,
		}));
		try {
			const spawned = await VibeSessionRegistry.global().spawn(session, { cli: "fast", prompt: "initial work" });
			await manager.getJob(spawned.jobId)?.promise;
			expect(manager.getJob(spawned.jobId)?.status).toBe("completed");
			expect(manager.isJobResultConsumed(spawned.jobId)).toBe(false);

			const tool = new VibeWaitTool(session);
			const result = await tool.execute("wait-retained", {});
			expect(result.details?.wait?.settled).toEqual([{ ...spawned, status: "completed" }]);
			expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(output) });
			expect(manager.isJobResultConsumed(spawned.jobId)).toBe(true);

			const again = await tool.execute("wait-again", {});
			expect(again.noop).toBe(true);
			expect(again.details?.wait?.settled).toEqual([]);
		} finally {
			receipt.resolve();
		}
	});

	it("does not render an abort as an elapsed wait window, even with a long timeout", async () => {
		startTurn();
		const controller = new AbortController();
		controller.abort();

		const result = await new VibeWaitTool(session).execute("wait-call", { timeout: 900 }, controller.signal);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(result.details?.wait?.timedOut).toBe(false);
		expect(text).toContain("Still running");
		expect(text).not.toContain("Wait window elapsed");
		expect(text).not.toContain("re-issue vibe_wait");
	});

	it("restores async self-delivery after an interrupted wait", async () => {
		const deliveries: Array<{ jobId: string; text: string }> = [];
		const turn = startTurn({ onDelivery: (jobId, text) => deliveries.push({ jobId, text }) });
		const controller = new AbortController();
		const pending = VibeSessionRegistry.global().wait(session, {
			timeoutMs: 1_000,
			signal: controller.signal,
		});
		controller.abort();

		const outcome = await pending;
		expect(outcome.timedOut).toBe(false);
		turn.complete("delivered later");
		await manager.getJob(turn.jobId)?.promise;
		await manager.drainDeliveries({ timeoutMs: 1_000 });

		expect(deliveries).toEqual([{ jobId: turn.jobId, text: "delivered later" }]);
	});

	it("returns a cancelled worker settlement without classifying it as timeout", async () => {
		const turn = startTurn();
		const pending = VibeSessionRegistry.global().wait(session, { timeoutMs: 1_000 });
		manager.cancel(turn.jobId, { ownerId: OWNER });

		const outcome = await pending;

		expect(outcome.timedOut).toBe(false);
		expect(outcome.settled[0]).toMatchObject({ id: WORKER, jobId: turn.jobId, status: "cancelled" });
	});

	it("marks an empty poll with no worker in flight as noop, and a poll with a worker in flight as not noop", async () => {
		const empty = await new VibeWaitTool(session).execute("wait-empty", { timeout: 0.01 }, undefined);
		expect(empty.noop).toBe(true);
		expect(empty.useless).toBe(true);

		startTurn();
		const running = await new VibeWaitTool(session).execute("wait-running", { timeout: 0.01 }, undefined);
		expect(running.noop).not.toBe(true);
	});
});
