import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as evalIndex from "@oh-my-pi/pi-coding-agent/eval";
import { resetVmContext } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { resolveJsKernelIdentity } from "@oh-my-pi/pi-coding-agent/eval/js/index";
import { buildAsyncResultBatchMessage } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { EvalToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { TempDir } from "@oh-my-pi/pi-utils";

function evalTool(asyncJobManager: AsyncJobManager, maxTimeout = 0): EvalTool {
	return new EvalTool({
		cwd: "/tmp/eval-test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({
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

const PIXEL = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	detail: "original",
} as const;

function backgroundImageCell(cwd: string, suffix = "") {
	const deliveries: CustomMessage["content"][] = [];
	const manager = new AsyncJobManager({
		onJobComplete(jobId, text, job) {
			const message = buildAsyncResultBatchMessage([{ jobId, result: text, job, durationMs: undefined, epoch: 0 }]);
			if (message) deliveries.push(message.content);
		},
	});
	const gate = Promise.withResolvers<void>();
	const session: ToolSession = {
		cwd,
		hasUI: false,
		settings: Settings.isolated({ "tools.maxTimeout": 0, "launch.enabled": false, "wait.idleTimeout": "none" }),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getEvalSessionId: () => cwd,
		asyncJobManager: manager,
		// Hold settlement, not execution of the real JS cell, until the test picks a consumer.
		trackEvalExecution: execution => Promise.all([execution, gate.promise]).then(([result]) => result),
	};
	let frame: EvalToolDetails | undefined;
	const started = new EvalTool(session).execute(
		"call-steer",
		{
			language: "js",
			title: "Render a pixel",
			code: `print("plot ready"); print(${JSON.stringify(PIXEL)});${suffix}`,
			timeout: 0,
		},
		undefined,
		update => {
			frame = update.details;
		},
		steeringContext(AbortSignal.abort()),
	);
	return {
		manager,
		session,
		started,
		deliveries,
		lastFrame: () => frame,
		release: gate.resolve,
		async [Symbol.asyncDispose]() {
			gate.resolve();
			await manager.dispose();
			await resetVmContext(resolveJsKernelIdentity(session).sessionKey);
		},
	};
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

		const result = await evalTool(asyncJobManager).execute("call-inline", {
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

	it("masks secrets in a job's label and id before either is cut", async () => {
		const secret = "hunterfront-hunterback-pw";
		const asyncJobManager = new AsyncJobManager({ onJobComplete: async () => {} });
		const cell = mockGatedCell("done\n");
		const context: AgentToolContext = {
			...steeringContext(new AbortController().signal),
			toolSecrets: {
				prepareArguments: args => args,
				sanitizeArguments: args => args,
				transformResult: result => result,
				deliverUpdate: (update, _toolName, deliver) => deliver(update),
				sanitizeText: text => text.replaceAll(secret, "MASKED"),
			},
		};
		const labels: string[] = [];
		for (const cellInput of [
			{ title: `${secret} login`, code: "work()" },
			{ code: `${"x".repeat(105)} ${secret}` },
		]) {
			const result = await evalTool(asyncJobManager).execute(
				"call-secret",
				{ language: "js", timeout: 1.05, ...cellInput },
				undefined,
				undefined,
				context,
			);
			const job = asyncJobManager.getJob(result.details!.async!.jobId)!;
			labels.push(`${job.id} ${job.label}`);
		}
		cell.release();
		await asyncJobManager.dispose();

		expect(labels).toHaveLength(2);
		expect(labels.join("\n")).toContain("MASKED login");
		expect(labels.join("\n")).not.toContain("hunter");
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
		const result = await evalTool(asyncJobManager).execute(
			"call-background",
			{ language: "js", code: "print('start'); await work(); print('done')", timeout: 1.05 },
			undefined,
			update => {
				updates.push({ text: textOf({ content: update.content ?? [] }), state: update.details?.async?.state });
			},
		);

		expect(result.details?.async).toMatchObject({ state: "running", type: "eval" });
		const text = textOf(result);
		expect(text).toContain("[backgrounded as ");
		// Promotion preserves the whole cell deadline, not its remaining time.
		expect(text).toContain("deadline 1.05s total");
		expect(text).not.toContain("killed at 1.05s total");
		// The snapshot keeps the running cell (with its streamed tail) for the transcript.
		expect(result.details?.cells?.[0]?.status).toBe("running");

		const jobId = result.details?.async?.jobId;
		if (!jobId) throw new Error("expected an auto-backgrounded job id");
		const runningJob = asyncJobManager.getJob(jobId);
		expect(runningJob?.status).toBe("running");
		expect(runningJob?.foregroundWindowSpent).toBe(true);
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
		{ state: "completed", suffix: "", text: "plot ready" },
		{ state: "failed", suffix: ' throw new Error("plot failed");', text: "plot failed" },
	])("delivers a printed image with the text of a $state background cell", async ({ state, suffix, text }) => {
		using cwd = TempDir.createSync("eval-background-image-");
		await using cell = backgroundImageCell(cwd.path(), suffix);
		expect((await cell.started).details?.async?.state).toBe("running");
		cell.release();
		await cell.manager.waitForAll();
		await cell.manager.drainDeliveries();

		expect(cell.deliveries).toEqual([
			[{ type: "text", text: expect.stringContaining(text) }, expect.objectContaining(PIXEL)],
		]);
		expect(cell.lastFrame()?.async?.state).toBe(state);
		expect(cell.lastFrame()?.images).toBeUndefined();
	});

	it("hands off a printed image to only one wait without pushing it again", async () => {
		using cwd = TempDir.createSync("eval-wait-image-");
		await using cell = backgroundImageCell(cwd.path());
		expect((await cell.started).details?.async?.state).toBe("running");

		const watching = Promise.withResolvers<void>();
		const first = new WaitTool(cell.session).execute("first", {}, undefined, () => watching.resolve());
		await watching.promise;
		const second = new WaitTool(cell.session).execute("second", {}, undefined, () => cell.release());
		const results = await Promise.all([first, second]);
		expect(results.flatMap(result => result.content.filter(block => block.type === "image"))).toEqual([
			expect.objectContaining(PIXEL),
		]);
		expect(results.find(result => result.content.some(block => block.type === "image"))?.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("plot ready"),
		});
		await cell.manager.drainDeliveries();
		expect(cell.deliveries).toEqual([]);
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
			const result = await evalTool(asyncJobManager, maxTimeout).execute(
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
			expect(job?.foregroundWindowSpent).toBeUndefined();
			cell.release();
			await job?.promise;
			expect(asyncJobManager.getJob(jobId)?.status).toBe("completed");
			await asyncJobManager.dispose();
		},
	);
});
