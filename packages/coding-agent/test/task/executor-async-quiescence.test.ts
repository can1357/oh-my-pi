/**
 * Quiescence barrier fresh-yield contract (PR #6119 review): a terminal
 * `yield` recorded while an owner background job can still wake the run parks
 * the run instead of terminating it, and an async-result of a job that holds the
 * run, delivered after that yield, supersedes it — the run only completes on a
 * yield that postdates every such result. A passive (observe-only) job's result is
 * only noted. A model that never refreshes a superseded yield must fail the run
 * rather than surface the stale payload as a clean success.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type ExecutorOptions, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { formatTaskResultSummary } from "@oh-my-pi/pi-coding-agent/task/result-summary";
import {
	assistantStop,
	childSessionDefaults,
	executorOptions,
	mockCreateAgentSession,
	sessionEvents,
	yieldEnd,
} from "../helpers/Ucodingagen10";

interface AsyncQuiescenceHarness {
	session: AgentSession;
	prompts: string[];
	abortCalls: () => number;
	runEndWaits: () => number;
	emitTerminalYield: (data: unknown) => void;
	emitAssistant: (text: string, totalTokens?: number) => void;
	finishJob: () => void;
	/** The model cancels the job: it settles without a delivery and the run ends. */
	cancelJob: () => void;
	/** Owners `handOffBashJobs` handed the running jobs to, in call order. */
	handOffs: string[];
}

interface AsyncSessionOptions {
	/** Observable work may remain after the session's wake barrier closes. */
	observeOnly?: boolean;
	abort?: () => Promise<void>;
	dispose?: () => Promise<void>;
	/** The run is held open by this live child agent instead of a background job. */
	childAgent?: string;
	/**
	 * The delivered result names its job: passive (observe-only) when true, holding the run when false. A passive
	 * job never holds the run, so pair `true` with `childAgent`: the result lands while the child agent finishes.
	 */
	passive?: boolean;
	/** A job still running when the run is held open: passive (`holdsRun: false`) or holding the run. */
	runningJob?: { holdsRun: boolean };
}

/**
 * Mock session with the run-lifecycle surface the barrier drives:
 * `isRunActive` / `wakeSources` / `getAsyncJobSnapshot` / `waitForRunEnd`.
 * The run stays open while the job runs; the job "finishes" during the first
 * wait for the run end, which injects the async-result follow-up (custom
 * message_start) and a plain assistant reaction WITHOUT a fresh yield —
 * exactly the review's stale-yield scenario.
 */
function createAsyncSession(
	onPrompt: (params: { text: string; promptIndex: number; harness: AsyncQuiescenceHarness }) => void,
	options: AsyncSessionOptions = {},
): AsyncQuiescenceHarness {
	const { emit, subscribe } = sessionEvents();
	const state = { messages: [] as AssistantMessage[] };
	const prompts: string[] = [];
	let abortCount = 0;
	let runEndWaitCount = 0;
	let pendingAsync = options.observeOnly !== true;
	let runningJobs: Array<{ id: string; label?: string; holdsRun?: boolean }> = options.runningJob
		? [{ id: "job-1", label: "background build", holdsRun: options.runningJob.holdsRun }]
		: options.childAgent
			? []
			: [{ id: "job-1", label: "background build" }];
	let toolCallSeq = 0;

	const emitTerminalYield = (data: unknown) => emit(yieldEnd(data, `yield-${++toolCallSeq}`));

	const finishJob = () => {
		pendingAsync = false;
		runningJobs = [];
		// Owner job completed: the session injects the async-result follow-up
		// turn. The model reacts with text only — no fresh yield.
		emit({
			type: "message_start",
			message: {
				role: "custom",
				customType: "async-result",
				content: "<system-notice>Background job job-1 has completed.\nexit 1: build FAILED</system-notice>",
				display: true,
				attribution: "agent",
				...(options.passive === undefined
					? {}
					: { details: { jobs: [{ jobId: "job-1", ...(options.passive ? { holdsRun: false } : {}) }] } }),
				timestamp: Date.now(),
			},
		} as AgentSessionEvent);
		const reaction = assistantStop("The background build failed after I yielded.");
		state.messages.push(reaction);
		emit({ type: "message_end", message: reaction } as AgentSessionEvent);
	};
	const emitAssistant = (text: string, totalTokens = 0) => {
		const message = assistantStop(text, totalTokens);
		state.messages.push(message);
		emit({ type: "message_end", message } as AgentSessionEvent);
	};
	const cancelJob = () => {
		pendingAsync = false;
		runningJobs = [];
	};
	const handOffs: string[] = [];

	const harness: AsyncQuiescenceHarness = {
		session: undefined as unknown as AgentSession,
		prompts,
		abortCalls: () => abortCount,
		runEndWaits: () => runEndWaitCount,
		emitTerminalYield,
		emitAssistant,
		finishJob,
		cancelJob,
		handOffs,
	};

	const defaults = childSessionDefaults();
	const session = {
		...defaults,
		state,
		subscribe,
		prompt: async (text: string) => {
			prompts.push(text);
			onPrompt({ text, promptIndex: prompts.length, harness });
			return true;
		},
		getLastAssistantMessage: () => state.messages[state.messages.length - 1],
		get isRunActive() {
			return pendingAsync;
		},
		hasQueuedSteering: () => false,
		get wakeSources() {
			if (!pendingAsync) return undefined;
			const agents = options.childAgent ? [options.childAgent] : [];
			return {
				jobs: runningJobs.filter(job => job.holdsRun !== false).map(job => job.id),
				agents,
				queued: false,
			};
		},
		getAsyncJobSnapshot: () => ({ running: runningJobs, recent: [] }),
		handOffBashJobs: (ownerId: string) => {
			handOffs.push(ownerId);
			const jobs = runningJobs.map(job => ({ id: job.id, label: job.label ?? "" }));
			cancelJob();
			return jobs;
		},
		waitForRunEnd: async () => {
			runEndWaitCount += 1;
			if (!pendingAsync) return;
			// A child agent that finishes without messaging back ends the run as is.
			if (options.childAgent) {
				if (options.passive) harness.finishJob();
				pendingAsync = false;
			} else harness.finishJob();
		},
		abort: async () => {
			abortCount += 1;
			await options.abort?.();
		},
		dispose: async () => {
			await defaults.dispose();
			await options.dispose?.();
		},
	};
	harness.session = session as unknown as AgentSession;
	return harness;
}

function runChild(harness: AsyncQuiescenceHarness, id: string, overrides?: Partial<ExecutorOptions>) {
	mockCreateAgentSession(harness.session);
	return runSubprocess(executorOptions(id, { outputSchema: {}, ...overrides }));
}

describe("runSubprocess async quiescence fresh-yield contract", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		AsyncJobManager.resetForTests();
	});

	it("parks a pending yield, injects the result, and completes on the fresh yield", async () => {
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) {
				// Terminal yield while the background job is still running.
				h.emitTerminalYield({ report: "STALE: build passing (job still running)" });
				return;
			}
			if (promptIndex === 2) {
				// Async-pending notice: the model stands by. The job then
				// finishes while the barrier waits for the run to end.
				return;
			}
			// Reminder ladder after the async-result invalidated the yield:
			// submit the fresh yield that accounts for the job outcome.
			h.emitTerminalYield({ report: "FRESH: build failed, see job-1" });
		});

		const result = await runChild(harness, "quiescence-fresh-yield");

		// Run did not terminate on the parked yield: the barrier noticed, the
		// run ended once the job delivered, and the ladder demanded exactly one
		// more prompt.
		expect(harness.prompts).toHaveLength(3);
		expect(harness.runEndWaits()).toBe(1);
		// The parked yield stopped the turn without killing the run.
		expect(harness.abortCalls()).toBeGreaterThanOrEqual(1);
		// The fresh yield — not the stale one — is the result of record.
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("FRESH: build failed");
		expect(result.output).not.toContain("STALE");
	});

	it("waits for a pending owner job before spending a yield reminder", async () => {
		const harness = createAsyncSession(({ harness: h }) => {
			if (h.runEndWaits() === 0) {
				h.emitAssistant("Waiting for job-1.");
				return;
			}
			h.emitTerminalYield({ report: "Build failed; job-1 delivered its result." });
		});

		const result = await runChild(harness, "quiescence-wait-before-yield");

		expect(harness.runEndWaits()).toBe(1);
		expect(harness.prompts).toHaveLength(2);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("Build failed; job-1 delivered its result.");
	});

	it("still supersedes a yield with the result of a job that holds the run", async () => {
		const harness = createAsyncSession(
			({ promptIndex, harness: h }) => {
				if (promptIndex === 1) h.emitTerminalYield({ report: "STALE: build passing (job still running)" });
				if (promptIndex > 2) h.emitTerminalYield({ report: "FRESH: build failed, see job-1" });
			},
			{ passive: false },
		);

		const result = await runChild(harness, "quiescence-holding-result");

		expect(harness.prompts).toHaveLength(3);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("FRESH: build failed");
		expect(result.output).not.toContain("STALE");
	});

	it("keeps a yield when the only result delivered is a passive job's", async () => {
		const harness = createAsyncSession(
			({ promptIndex, harness: h }) => {
				if (promptIndex === 1) h.emitTerminalYield({ report: "FIRST: build started" });
			},
			{ childAgent: "peer", passive: true },
		);

		const result = await runChild(harness, "quiescence-passive-result");

		// The result landed while the run ended, after the yield, but never held the run: no reminder demands a
		// fresh yield.
		expect(harness.runEndWaits()).toBe(1);
		expect(harness.prompts).toHaveLength(1);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("FIRST: build started");
	});

	it("fails the run when the model never refreshes the superseded yield", async () => {
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) {
				h.emitTerminalYield({ report: "STALE: build passing (job still running)" });
			}
			// Notice and every reminder: the model never yields again.
		});

		const result = await runChild(harness, "quiescence-stale-refusal");

		// task + notice + full reminder ladder (3).
		expect(harness.prompts).toHaveLength(5);
		// Stale payload must not read as success; it ships only as failed-run
		// salvage with an explicit reason.
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("refreshed yield");
		expect(result.output).toContain("STALE: build passing");
	});

	it.each([
		["a passive job", false, 1],
		["a job that holds the run", true, 2],
	])("sends the async-pending notice only for jobs that hold the run: %s", async (_name, holdsRun, promptCount) => {
		const harness = createAsyncSession(
			({ promptIndex, harness: h }) => {
				if (promptIndex === 1) h.emitTerminalYield({ report: "REPORT: child reviewed" });
			},
			{ childAgent: "Child", runningJob: { holdsRun } },
		);
		await runChild(harness, `async-pending-notice-${holdsRun}`);

		// The child agent keeps the run open either way; only the holding job is worth a notice.
		expect(harness.prompts).toHaveLength(promptCount);
		expect(harness.prompts.slice(1).every(text => text.includes("job-1"))).toBe(true);
	});

	it("holds a yield until a live child agent that can wake the run is done", async () => {
		const harness = createAsyncSession(
			({ promptIndex, harness: h }) => {
				if (promptIndex === 1) h.emitTerminalYield({ report: "REPORT: child reviewed" });
			},
			{ childAgent: "Child" },
		);

		const result = await runChild(harness, "quiescence-child-agent");

		// The yield parked behind the barrier, which waited for the run to end
		// instead of completing while the child could still wake it. No job is
		// running, so no async-pending notice was sent.
		expect(harness.abortCalls()).toBeGreaterThanOrEqual(1);
		expect(harness.runEndWaits()).toBe(1);
		expect(harness.prompts).toHaveLength(1);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("REPORT: child reviewed");
	});

	it("hands a still-running job to the parent and returns the yield without waiting", async () => {
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) h.emitTerminalYield({ report: "REPORT: build started" });
		});

		const result = await runChild(harness, "pending-jobs-handoff", { parentAgentId: "Main" });

		expect(harness.handOffs).toEqual(["Main"]);
		expect(harness.runEndWaits()).toBe(0);
		expect(harness.prompts).toHaveLength(1);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("REPORT: build started");
		expect(result.handedOffJobs).toEqual([{ id: "job-1", label: "background build" }]);
		expect(formatTaskResultSummary(result, { totalDurationMs: 0 })).toMatch(
			/<handed-off-jobs>[\s\S]*job-1[\s\S]*<\/handed-off-jobs>/,
		);
	});

	it("transfers the only observe-only job even after the session run ended", async () => {
		const harness = createAsyncSession(({ harness: h }) => h.emitTerminalYield({ report: "started" }), {
			observeOnly: true,
		});
		const result = await runChild(harness, "passive-handoff", { parentAgentId: "Main" });
		expect(result.exitCode).toBe(0);
		expect(result.handedOffJobs?.map(job => job.id)).toEqual(["job-1"]);
		expect(harness.runEndWaits()).toBe(0);
	});

	it("denies a block-mode yield with a nonholding job until the worker cancels it", async () => {
		const harness = createAsyncSession(
			({ harness: h, promptIndex }) => {
				if (promptIndex === 1) h.emitTerminalYield({ report: "started" });
				else h.cancelJob();
			},
			{ observeOnly: true },
		);
		const result = await runChild(harness, "passive-block", {
			parentAgentId: "Main",
			settings: Settings.isolated({ "task.pendingJobs": "block" }),
		});
		expect(harness.prompts).toHaveLength(2);
		expect(harness.prompts[1]).toContain("job-1");
		expect(result.exitCode).toBe(0);
		expect(result.handedOffJobs).toBeUndefined();
	});

	it("hands jobs off when a message-result run ends its turn", async () => {
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) h.emitAssistant("Report: tests are running in job-1.");
		});

		const result = await runChild(harness, "pending-jobs-handoff-message", {
			parentAgentId: "Main",
			outputSchema: undefined,
		});

		expect(harness.handOffs).toEqual(["Main"]);
		expect(harness.runEndWaits()).toBe(0);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("Report: tests are running in job-1.");
		expect(result.handedOffJobs?.map(job => job.id)).toEqual(["job-1"]);
	});

	it("keeps waiting on the job when an isolated run cannot hand it off", async () => {
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) h.emitTerminalYield({ report: "STALE" });
			else h.emitTerminalYield({ report: "FRESH" });
		});

		const result = await runChild(harness, "pending-jobs-isolated", {
			parentAgentId: "Main",
			worktree: "/tmp/pending-jobs-isolated",
		});

		expect(harness.handOffs).toEqual([]);
		expect(harness.runEndWaits()).toBe(1);
		expect(result.handedOffJobs).toBeUndefined();
	});

	it("reminds a blocked run on every turn end until its jobs settle", async () => {
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) h.emitTerminalYield({ report: "REPORT: done" });
			// Second prompt (first reminder): the model stands by and ends its turn.
			if (promptIndex === 3) h.cancelJob();
		});

		const result = await runChild(harness, "pending-jobs-block", {
			parentAgentId: "Main",
			settings: Settings.isolated({ "task.pendingJobs": "block" }),
		});

		expect(harness.prompts).toHaveLength(3);
		expect(harness.prompts[1]).toContain("job-1");
		expect(harness.prompts[2]).toContain("job-1");
		expect(harness.handOffs).toEqual([]);
		expect(harness.runEndWaits()).toBe(0);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("REPORT: done");
		expect(result.handedOffJobs).toBeUndefined();
	});

	it("terminates immediately on yield when nothing can wake the run", async () => {
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) {
				h.finishJob();
				h.emitTerminalYield({ report: "done" });
			}
		});

		const result = await runChild(harness, "quiescence-no-async");

		expect(harness.prompts).toHaveLength(1);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("done");
	});

	it("does not wait on a second idle barrier after a terminal yield", async () => {
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) {
				h.finishJob();
				h.emitTerminalYield({ report: "done" });
			}
		});
		const idleStarted = Promise.withResolvers<void>();
		const releaseIdle = Promise.withResolvers<void>();
		let idleCalls = 0;
		harness.session.waitForIdle = async () => {
			idleCalls += 1;
			idleStarted.resolve();
			await releaseIdle.promise;
		};

		const run = runChild(harness, "quiescence-no-second-idle");
		const outcome = await Promise.race([
			run.then(() => "completed" as const),
			idleStarted.promise.then(() => "blocked" as const),
		]);
		releaseIdle.resolve();
		const result = await run;

		expect(outcome).toBe("completed");
		expect(idleCalls).toBe(0);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("done");
	});

	it("preserves a successful yield across deferred cleanup and waits for every late resource", async () => {
		const abortStarted = Promise.withResolvers<void>();
		const abortGate = Promise.withResolvers<void>();
		const disposeGate = Promise.withResolvers<void>();
		const lateJobGate = Promise.withResolvers<void>();
		const manager = new AsyncJobManager({});
		const cleanupGraceMs = 0;
		let lateJobId: string | undefined;
		let deferredCleanup: Promise<void> | undefined;
		const harness = createAsyncSession(
			({ promptIndex, harness: h }) => {
				if (promptIndex !== 1) return;
				h.finishJob();
				h.emitAssistant("captured before cleanup", 7);
				h.emitTerminalYield({ report: "yielded output" });
			},
			{
				abort: async () => {
					abortStarted.resolve();
					await abortGate.promise;
				},
				dispose: async () => {
					lateJobId = manager.register(
						"task",
						"shutdown-time job",
						async () => {
							await lateJobGate.promise;
							return "late result";
						},
						{ ownerId: "cleanup-timeout" },
					);
					await disposeGate.promise;
				},
			},
		);

		const run = runChild(harness, "cleanup-timeout", {
			asyncJobManager: manager,
			keepAlive: false,
			cleanupGraceMs,
			onCleanupDeferred: completion => {
				deferredCleanup = completion;
			},
		});
		await abortStarted.promise;
		// abortStarted synchronizes with the in-flight cleanup; a zero grace
		// exercises the deadline/deferred-ownership transition without sleeping.

		const result = await run;
		// The run yielded successfully; a teardown that drains past the cleanup
		// deadline is handed off asynchronously and MUST NOT overwrite the
		// successful outcome with an aborted status (issue #9670).
		expect(result.exitCode).toBe(0);
		expect(result.aborted).toBe(false);
		expect(result.abortReason).toBeUndefined();
		expect(result.output).toContain("yielded output");
		expect(result.usage?.totalTokens).toBe(7);
		expect(lateJobId).toBeDefined();
		expect(deferredCleanup).toBeDefined();

		let cleanupSettled = false;
		const cleanupOutcome = deferredCleanup?.then(
			() => {
				cleanupSettled = true;
			},
			() => {
				cleanupSettled = true;
			},
		);
		abortGate.resolve();
		disposeGate.reject(new Error("dispose failed"));
		for (let attempt = 0; attempt < 10 && manager.getJob(lateJobId ?? "")?.status === "running"; attempt += 1) {
			await Promise.resolve();
		}
		expect(cleanupSettled).toBe(false);
		expect(manager.getJob(lateJobId ?? "")?.status).toBe("cancelled");

		lateJobGate.resolve();
		await cleanupOutcome;
		expect(cleanupSettled).toBe(true);
	}, 15_000);

	it("hands a still-running job to the parent when a wake turn yields during waitForRunEnd", async () => {
		const waitEntered = Promise.withResolvers<void>();
		const runEnded = Promise.withResolvers<void>();
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) h.emitAssistant("Waiting for the first job.");
		});
		const originalHandOff = harness.session.handOffBashJobs!.bind(harness.session);
		harness.session.handOffBashJobs = (ownerId: string) => {
			const jobs = originalHandOff(ownerId);
			runEnded.resolve();
			return jobs;
		};
		harness.session.waitForRunEnd = async () => {
			waitEntered.resolve();
			await runEnded.promise;
		};

		const run = runChild(harness, "wake-yield-handoff", { parentAgentId: "Main" });
		await waitEntered.promise;
		harness.emitTerminalYield({ report: "REPORT: done after wake" });

		const outcome = await Promise.race([
			run.then(result => ({ settled: true as const, result })),
			Bun.sleep(200).then(() => ({ settled: false as const })),
		]);
		if (!outcome.settled) {
			harness.cancelJob();
			runEnded.resolve();
			await run;
		}

		expect(outcome.settled).toBe(true);
		if (!outcome.settled) return;
		expect(harness.handOffs).toEqual(["Main"]);
		expect(outcome.result.exitCode).toBe(0);
		expect(outcome.result.output).toContain("REPORT: done after wake");
		expect(outcome.result.handedOffJobs).toEqual([{ id: "job-1", label: "background build" }]);
	});

	it("sends the async-pending notice when a wake turn yields during waitForRunEnd without handoff", async () => {
		const waitEntered = Promise.withResolvers<void>();
		const runEnded = Promise.withResolvers<void>();
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) h.emitAssistant("Waiting for the first job.");
			else {
				h.cancelJob();
				runEnded.resolve();
			}
		});
		harness.session.waitForRunEnd = async () => {
			waitEntered.resolve();
			await runEnded.promise;
		};

		const run = runChild(harness, "wake-yield-notice");
		await waitEntered.promise;
		harness.emitTerminalYield({ report: "REPORT: yielded before notice" });

		const outcome = await Promise.race([
			run.then(result => ({ settled: true as const, result })),
			Bun.sleep(200).then(() => ({ settled: false as const })),
		]);
		if (!outcome.settled) {
			harness.cancelJob();
			runEnded.resolve();
			await run;
		}

		expect(outcome.settled).toBe(true);
		if (!outcome.settled) return;
		expect(harness.prompts).toHaveLength(2);
		expect(harness.prompts[1]).toContain("job-1");
		expect(outcome.result.exitCode).toBe(0);
		expect(outcome.result.output).toContain("REPORT: yielded before notice");
	});

	it("hands a new bash job off when a wake turn re-yields after an earlier parked yield", async () => {
		const { emit, subscribe } = sessionEvents();
		const waitEntered = Promise.withResolvers<void>();
		const runEnded = Promise.withResolvers<void>();
		let pendingAsync = true;
		let runningJobs: Array<{ id: string; label?: string }> = [];
		let childRunning = true;
		const handOffs: string[] = [];
		const state = { messages: [] as AssistantMessage[] };
		let toolCallSeq = 0;

		const session = {
			...childSessionDefaults(),
			state,
			subscribe,
			prompt: async () => {
				emit(yieldEnd({ report: "FIRST: waiting on child" }, `yield-${++toolCallSeq}`));
				return true;
			},
			getLastAssistantMessage: () => state.messages[state.messages.length - 1],
			get isRunActive() {
				return pendingAsync;
			},
			hasQueuedSteering: () => false,
			get wakeSources() {
				if (!pendingAsync) return undefined;
				return {
					jobs: runningJobs.map(job => job.id),
					agents: childRunning ? ["Child"] : [],
					queued: false,
				};
			},
			getAsyncJobSnapshot: () => ({ running: runningJobs, recent: [] }),
			handOffBashJobs: (ownerId: string) => {
				handOffs.push(ownerId);
				const jobs = runningJobs.map(job => ({ id: job.id, label: job.label ?? "" }));
				runningJobs = [];
				if (!childRunning) {
					pendingAsync = false;
					runEnded.resolve();
				}
				return jobs;
			},
			waitForRunEnd: async () => {
				waitEntered.resolve();
				await runEnded.promise;
			},
			abort: async () => {},
			dispose: async () => {},
		} as unknown as AgentSession;

		mockCreateAgentSession(session);
		const run = runSubprocess(
			executorOptions("parked-yield-rewake-handoff", { outputSchema: {}, parentAgentId: "Main" }),
		);
		await waitEntered.promise;

		childRunning = false;
		runningJobs = [{ id: "job-2", label: "late bash" }];
		emit({
			type: "message_start",
			message: {
				role: "custom",
				customType: "async-result",
				content: "<system-notice>Child completed.</system-notice>",
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			},
		} as AgentSessionEvent);
		emit(yieldEnd({ report: "SECOND: bash job started" }, `yield-${++toolCallSeq}`));

		const outcome = await Promise.race([
			run.then(result => ({ settled: true as const, result })),
			Bun.sleep(200).then(() => ({ settled: false as const })),
		]);
		if (!outcome.settled) {
			pendingAsync = false;
			runningJobs = [];
			runEnded.resolve();
			await run;
		}

		expect(outcome.settled).toBe(true);
		if (!outcome.settled) return;
		expect(handOffs).toContain("Main");
		expect(outcome.result.exitCode).toBe(0);
		expect(outcome.result.output).toContain("SECOND: bash job started");
		expect(outcome.result.handedOffJobs).toEqual([{ id: "job-2", label: "late bash" }]);
	});

	it("demands the forced final yield when a wake turn hits the budget stop during waitForRunEnd", async () => {
		const waitEntered = Promise.withResolvers<void>();
		const runEnded = Promise.withResolvers<void>();
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) h.emitAssistant("Waiting for the first job.");
			else h.emitTerminalYield({ report: "REPORT: forced by budget" });
		});
		const originalHandOff = harness.session.handOffBashJobs!.bind(harness.session);
		harness.session.handOffBashJobs = (ownerId: string) => {
			const jobs = originalHandOff(ownerId);
			runEnded.resolve();
			return jobs;
		};
		harness.session.waitForRunEnd = async () => {
			waitEntered.resolve();
			await runEnded.promise;
		};

		const run = runChild(harness, "wake-budget-stop", {
			parentAgentId: "Main",
			settings: Settings.isolated({ "task.softRequestBudget": 1 }),
		});
		await waitEntered.promise;
		harness.emitAssistant("Wake turn keeps working past the budget.");

		const outcome = await Promise.race([
			run.then(result => ({ settled: true as const, result })),
			Bun.sleep(200).then(() => ({ settled: false as const })),
		]);
		if (!outcome.settled) {
			harness.cancelJob();
			runEnded.resolve();
			await run;
		}

		expect(outcome.settled).toBe(true);
		if (!outcome.settled) return;
		expect(harness.abortCalls()).toBeGreaterThan(0);
		expect(harness.prompts).toHaveLength(2);
		expect(harness.handOffs).toEqual(["Main"]);
		expect(outcome.result.output).toContain("REPORT: forced by budget");
		expect(outcome.result.handedOffJobs).toEqual([{ id: "job-1", label: "background build" }]);
	});
});
