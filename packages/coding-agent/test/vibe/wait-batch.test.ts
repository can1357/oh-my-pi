import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { agentLoop, agentPauseGate, TOOL_INTERRUPT_ABORT_REASON } from "@oh-my-pi/pi-agent-core";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockContent } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	ASYNC_RESULT_MESSAGE_TYPE,
	type AsyncResultEntry,
	buildAsyncResultBatchMessage,
} from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { YieldQueue } from "@oh-my-pi/pi-coding-agent/session/yield-queue";
import * as executor from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VibeSpawnTool, VibeWaitTool } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { createTestRegistry, disposeTestSessions, harnessDir } from "../helpers/t-agent-session-7";
import { finishedVibeRun, vibeParent } from "../helpers/Ucodingagen20";

const WORKER = "batch-worker";
const STEER = "Parent requests an update";
const OUTPUT = "Worker finished the batch task";
const PARENT = "batch-parent";
const START_WORKER = { cli: "fast", name: WORKER, prompt: "Do the work" } as const;

type WaitArgs = {
	sessions?: string[];
	timeout?: number;
};

let jobs: AsyncJobManager;
let journal: SessionManager;
let parent: ToolSession;
let worker: PromiseWithResolvers<void>;

beforeEach(() => {
	const cwd = harnessDir().path();
	// Use the real journal so a spawn must persist its lifecycle before registering the job.
	journal = SessionManager.create(cwd, cwd, new MemorySessionStorage());
	jobs = new AsyncJobManager({});
	parent = vibeParent(jobs, {
		cwd,
		sessionManager: journal,
		getSessionId: () => journal.getSessionId(),
		getSessionFile: () => journal.getSessionFile() ?? null,
		getAgentId: () => PARENT,
	});
	worker = Promise.withResolvers<void>();
	vi.spyOn(executor, "runSubprocess").mockImplementation(async options => {
		await worker.promise;
		return { ...finishedVibeRun(options), output: OUTPUT };
	});
});

afterEach(async () => {
	worker.resolve();
	await jobs.waitForAll();
	await jobs.dispose({ timeoutMs: 100 });
	await journal.close();
	vi.restoreAllMocks();
	VibeSessionRegistry.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	await disposeTestSessions();
});

async function runWait(
	args: WaitArgs,
	{ spawnFirst = false, steer = false, completeWhileWaiting = false, queueCompletion = false } = {},
) {
	const spawn = new VibeSpawnTool(parent);
	const wait = new VibeWaitTool(parent);
	const waitExecution = queueCompletion ? vi.spyOn(wait, "execute") : undefined;
	const calls: MockContent[] = [];
	if (spawnFirst) calls.push({ type: "toolCall", name: spawn.name, arguments: START_WORKER });
	calls.push({ type: "toolCall", name: wait.name, arguments: args });
	const queue: UserMessage[] = [];
	const queued = Promise.withResolvers<void>();
	const controller = new AbortController();
	// Bound the admission barrier if the loop no longer recognizes the completion wake.
	const signal = queueCompletion ? AbortSignal.any([controller.signal, AbortSignal.timeout(2000)]) : controller.signal;
	const completionQueued = Promise.withResolvers<void>();
	const completions = new YieldQueue({
		isStreaming: () => true,
		injectIdle: async () => {
			throw new Error("Expected completions to drain through the active loop");
		},
		scheduleIdleFlush: () => {
			throw new Error("Expected completions to stay in the active loop");
		},
	});
	const kind = ASYNC_RESULT_MESSAGE_TYPE;
	completions.register<AsyncResultEntry>(kind, {
		isStale: entry => jobs.isDeliverySuppressed(entry.jobId) || jobs.isJobResultConsumed(entry.jobId),
		build: entries => buildAsyncResultBatchMessage(entries, jobs),
	});
	const unregisterSink = queueCompletion
		? jobs.registerDeliverySink(PARENT, (jobId, result, job) => {
				const receipt = completions.enqueueWithReceipt<AsyncResultEntry>(kind, {
					jobId,
					result,
					job,
					durationMs: undefined,
					epoch: 0,
				});
				completionQueued.resolve();
				return receipt;
			})
		: undefined;
	let releaseAdmission: (() => void) | undefined;
	const mock = createMockModel({
		responses: [
			async (_context, options) => {
				if (steer) {
					queue.push({ role: "user", content: STEER, timestamp: Date.now(), attribution: "agent" });
					queued.resolve();
					// The provider cannot apply the steer to this reply, so the loop sees it at batch admission.
					const claim = await options?.liveSteering?.claim(controller.signal);
					if (!claim) throw new Error("Mock provider did not receive the queued steer");
					claim.reject();
				}
				if (queueCompletion) {
					await VibeSessionRegistry.global().spawn(parent, START_WORKER);
					worker.resolve();
					await untilAborted(signal, completionQueued.promise);
					// Keep the wait at admission until the loop's background interrupt releases it.
					// Otherwise the wait can consume the queued result before the watcher peeks.
					releaseAdmission = agentPauseGate.hold();
				}
				return { content: calls };
			},
			{ content: ["Done"] },
		],
	});
	const { modelRegistry } = createTestRegistry();
	const stream = agentLoop(
		[{ role: "user", content: "Watch the worker", timestamp: Date.now() }],
		{ systemPrompt: ["Test"], messages: [], tools: [spawn, wait] },
		{
			model: mock.model,
			convertToLlm: messages => convertToLlm(messages, mock.model),
			getToolContext: toolCall => ({
				sessionManager: journal,
				modelRegistry,
				model: mock.model,
				toolCall,
				isIdle: () => false,
				hasQueuedMessages: () => queue.length > 0,
				abort: () => controller.abort(),
			}),
			getSteeringMessages: async () => queue.splice(0),
			waitForSteeringMessages: () => queued.promise,
			hasSteeringMessages: () => queue.length > 0,
			...(queueCompletion && {
				hasBackgroundCompletions: () => completions.hasDeliverable(kind),
				getAsideMessages: async () => {
					releaseAdmission?.();
					return completions.drainLazy();
				},
			}),
		},
		signal,
		mock.stream,
	);
	try {
		let spawned = !spawnFirst;
		let waiting = false;
		for await (const event of stream) {
			if (!completeWhileWaiting) continue;
			if (event.type === "tool_execution_end" && event.toolName === spawn.name) spawned = true;
			if (event.type === "tool_execution_update" && event.toolName === wait.name) waiting = true;
			if (spawned && waiting) worker.resolve();
		}
		const messages = await stream.result();
		const results = messages.filter(message => message.role === "toolResult");
		return {
			spawn: results.find(result => result.toolName === spawn.name),
			wait: results.find(result => result.toolName === wait.name),
			messages,
			modelDeliveries: mock.calls[1]?.context.messages.filter(message => JSON.stringify(message).includes(OUTPUT)),
			waitAbortReason: waitExecution?.mock.calls[0]?.[2]?.reason,
		};
	} finally {
		releaseAdmission?.();
		unregisterSink?.();
		completions.clear();
	}
}

it("watches a named worker spawned earlier in the same tool batch", async () => {
	const { spawn, wait } = await runWait({ sessions: [WORKER], timeout: 0.01 }, { spawnFirst: true });

	expect(spawn).toMatchObject({ isError: false, details: { spawned: { id: WORKER } } });
	expect(wait).toMatchObject({ isError: false, details: { wait: { stillRunning: [WORKER] } } });
});

it("returns the same-batch worker's result from a wait with no arguments", async () => {
	const { spawn, wait } = await runWait({}, { spawnFirst: true, completeWhileWaiting: true });

	expect(spawn).toMatchObject({ isError: false, details: { spawned: { id: WORKER } } });
	expect(wait).toMatchObject({
		isError: false,
		content: [{ type: "text", text: expect.stringContaining(OUTPUT) }],
		details: { wait: { settled: [{ id: WORKER, status: "completed" }] } },
	});
});

it("reports a same-batch worker instead of skipping a wait when a parent steer is queued at admission", async () => {
	const { spawn, wait, messages } = await runWait(
		{ sessions: [WORKER], timeout: 0.01 },
		{ spawnFirst: true, steer: true },
	);

	expect(spawn).toMatchObject({ isError: false, details: { spawned: { id: WORKER } } });
	expect(wait).toMatchObject({
		isError: false,
		content: [{ type: "text", text: expect.stringContaining(`Still running: \`${WORKER}\``) }],
		details: { wait: { stillRunning: [WORKER], timedOut: false } },
	});
	expect(messages.filter(message => message.role === "user" && message.content === STEER)).toHaveLength(1);
});

it("returns a completion queued at admission from a no-args wait without repeating it at the batch boundary", async () => {
	const { wait, messages, modelDeliveries, waitAbortReason } = await runWait({}, { queueCompletion: true });

	expect(waitAbortReason).toBe(TOOL_INTERRUPT_ABORT_REASON);
	expect(wait).toMatchObject({
		isError: false,
		details: { wait: { settled: [{ id: WORKER, status: "completed" }], timedOut: false } },
	});
	expect(modelDeliveries).toMatchObject([
		{
			role: "toolResult",
			toolName: "vibe_wait",
			isError: false,
			content: [{ type: "text", text: expect.stringContaining(OUTPUT) }],
		},
	]);
	expect(
		messages.filter(message => message.role === "custom" && message.customType === ASYNC_RESULT_MESSAGE_TYPE),
	).toHaveLength(0);
});
