import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as evalIndex from "@oh-my-pi/pi-coding-agent/eval";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";

/** An EvalTool whose cells auto-background after `thresholdMs`. */
function evalTool(thresholdMs: number, asyncJobManager: AsyncJobManager, maxTimeout = 0): EvalTool {
	return new EvalTool({
		cwd: "/tmp/eval-test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({
			"eval.autoBackground.enabled": true,
			"eval.autoBackground.thresholdMs": thresholdMs,
			"tools.maxTimeout": maxTimeout,
		}),
		asyncJobManager,
	} satisfies ToolSession);
}

const textOf = (result: { content: { type: string; text?: string }[] }) =>
	result.content.map(c => (c.type === "text" ? c.text : "")).join("\n");

function baseResult(overrides: Record<string, unknown> = {}) {
	return {
		output: "",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		artifactId: undefined,
		totalLines: 0,
		totalBytes: 0,
		outputLines: 0,
		outputBytes: 0,
		displayOutputs: [] as unknown[],
		...overrides,
	};
}

/**
 * Mock the JS backend with a cell that streams one chunk immediately and then
 * blocks until the returned `release()` gate opens — so backgrounding is decided
 * by the tool's own threshold/steer race, never by a guessed sleep.
 */
function mockGatedCell(finalOutput: string): { release: () => void } {
	const gate = Promise.withResolvers<void>();
	vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation((async (
		_code: string,
		options: { onChunk?: (chunk: string) => void },
	) => {
		options.onChunk?.("start\n");
		await gate.promise;
		return baseResult({ output: finalOutput });
	}) as never);
	return { release: gate.resolve };
}

function steeringContext(steeringSignal: AbortSignal): AgentToolContext {
	return {
		sessionManager: SessionManager.inMemory(),
		modelRegistry: {
			find: () => undefined,
			getAll: () => [],
			getApiKey: async () => undefined,
		} as unknown as AgentToolContext["modelRegistry"],
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
		toolNames: [],
		toolCall: {
			batchId: "batch-1",
			index: 0,
			total: 1,
			toolCalls: [{ id: "call-steer", name: "eval" }],
			steeringSignal,
		},
	} as AgentToolContext;
}

/**
 * Defends the eval auto-background contract (mirror of bash's): a cell that
 * finishes before the threshold resolves inline with no job leftovers, a cell
 * that outlives the threshold converts into a running async job whose result is
 * delivered later, and a steering interrupt backgrounds the cell immediately so
 * the queued message can inject while the kernel keeps working.
 */
describe("EvalTool auto-background", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps fast cells inline without a job row or delivery", async () => {
		const deliveries: string[] = [];
		const asyncJobManager = new AsyncJobManager({
			onJobComplete: async (_jobId, text) => {
				deliveries.push(text);
			},
		});
		vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation((async () =>
			baseResult({ output: "quick\n" })) as never);

		const result = await evalTool(2_000, asyncJobManager).execute("call-inline", {
			language: "js",
			code: "print('quick')",
		});

		expect(textOf(result)).toContain("quick");
		expect(textOf(result)).not.toContain("[backgrounded as ");
		expect(result.details?.async).toBeUndefined();
		expect(result.details?.cells?.[0]?.status).toBe("complete");
		await asyncJobManager.waitForAll();
		await asyncJobManager.drainDeliveries({ timeoutMs: 1 });
		expect(asyncJobManager.getAllJobs()).toEqual([]);
		expect(deliveries).toEqual([]);
		await asyncJobManager.dispose();
	});

	it("backgrounds a cell that outlives the threshold and delivers its result", async () => {
		const deliveries: Array<{ jobId: string; text: string }> = [];
		const updates: Array<{ text: string; state?: string }> = [];
		const asyncJobManager = new AsyncJobManager({
			onJobComplete: async (jobId, text) => {
				deliveries.push({ jobId, text });
			},
		});
		const cell = mockGatedCell("start\ndone\n");

		// The gated cell cannot finish on its own, so execute() returning proves the threshold path backgrounded it.
		const result = await evalTool(10, asyncJobManager).execute(
			"call-background",
			{ language: "js", code: "print('start'); await work(); print('done')" },
			undefined,
			update => {
				updates.push({ text: textOf({ content: update.content ?? [] }), state: update.details?.async?.state });
			},
		);

		expect(result.details?.async).toMatchObject({ state: "running", type: "eval" });
		const text = textOf(result);
		expect(text).toContain("[backgrounded as ");
		// No `timeout` given, backgrounded after its foreground wait: the deadline is eval's 30 s
		// default active-runtime window, not time left or a kill that already happened (#21227).
		expect(text).toContain("deadline 30s total");
		expect(text).not.toContain("killed at 30s total");
		// The snapshot keeps the running cell (with its streamed tail) for the transcript.
		expect(result.details?.cells?.[0]?.status).toBe("running");

		const jobId = result.details?.async?.jobId;
		if (!jobId) throw new Error("expected an auto-backgrounded job id");
		const runningJob = asyncJobManager.getJob(jobId);
		expect(runningJob?.status).toBe("running");
		const updatesAtBackground = updates.length;
		cell.release();
		await runningJob?.promise;
		await asyncJobManager.drainDeliveries({ timeoutMs: 1 });
		expect(deliveries).toEqual([{ jobId, text: expect.stringContaining("done") }]);
		// The job keeps filling the call's card and settles it with its outcome.
		const jobFrames = updates.slice(updatesAtBackground);
		expect(jobFrames.every(frame => frame.state !== undefined)).toBe(true);
		expect(jobFrames.at(-1)).toEqual({ state: "completed", text: expect.stringContaining("done") });
		await asyncJobManager.dispose();
	});

	it.each([
		{ maxTimeout: 0, deadline: "no deadline" },
		{ maxTimeout: 7, deadline: "deadline 7s total" },
	])(
		"preserves the steer reason and effective deadline for timeout zero with cap $maxTimeout",
		async ({ maxTimeout, deadline }) => {
			const asyncJobManager = new AsyncJobManager({});
			const cell = mockGatedCell("steered\n");
			const steering = new AbortController();
			steering.abort();
			const result = await evalTool(60_000, asyncJobManager, maxTimeout).execute(
				"call-steer",
				{ language: "js", code: "await work()", timeout: 0 },
				undefined,
				undefined,
				steeringContext(steering.signal),
			);

			// The steer backgrounds the cell instead of killing it: the call returns a running job and the cell
			// finishes on its own.
			expect(result.details?.async?.state).toBe("running");
			expect(textOf(result)).toContain(`(incoming message), ${deadline}; result arrives as follow-up; never poll]`);
			const jobId = result.details?.async?.jobId;
			if (!jobId) throw new Error("expected a steer-backgrounded job id");
			const job = asyncJobManager.getJob(jobId);
			expect(job?.status).toBe("running");
			cell.release();
			await job?.promise;
			expect(asyncJobManager.getJob(jobId)?.status).toBe("completed");
			await asyncJobManager.dispose();
		},
	);
});
