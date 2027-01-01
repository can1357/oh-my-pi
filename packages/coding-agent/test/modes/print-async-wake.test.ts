import { afterEach, describe, expect, test, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	cfgCompactionKeepRecentTokens,
	cfgCompactionMethodOrder,
	cfgCompactionThresholdTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgAsyncPrintWake } from "@oh-my-pi/pi-coding-agent/tools/settings";

function assistant(text: string): AssistantMessage {
	return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } as unknown as AssistantMessage;
}

function sessionWithJobs(
	settings: Settings,
	jobs: number,
	options: {
		initialPending?: number;
		jobsNeverFinish?: boolean;
		jobsStartedByFirstWake?: number;
		settleMs?: number;
		retryBackoff?: "prompt" | "follow-up";
	} = {},
) {
	const events: string[] = [];
	let pending = options.initialPending ?? 0;
	let last: AssistantMessage | undefined;
	let delivered = 0;
	let retrying = false;
	let disposed = false;
	const retryCancelled = Promise.withResolvers<void>();
	const waitForIdle = async () => {
		if (retrying) await retryCancelled.promise;
	};
	const waitForRunEnd = async () => {
		await waitForIdle();
		while (pending > 0 && !disposed) {
			// a job that never finishes on its own: only the deadline can end the wait
			if (options.jobsNeverFinish) await Promise.withResolvers<void>().promise;
			// Real delay on purpose: the oversized-deadline test needs Bun's real setTimeout
			// overflow (an oversized delay fires in ~1 ms) to beat a job that takes longer.
			await Bun.sleep(options.settleMs ?? 0);
			if (disposed) return;
			delivered++;
			pending--;
			if (delivered === 1) pending += options.jobsStartedByFirstWake ?? 0;
			events.push(`wake:${delivered}`);
			last = assistant(`result ${delivered}`);
			if (delivered === 1 && options.retryBackoff === "follow-up") retrying = true;
			await waitForIdle();
		}
	};
	const session = {
		extensionRunner: undefined,
		subscribe: () => () => {},
		settings,
		isDisposed: false,
		sessionManager: {
			buildSessionContext: () => ({ messages: [] }),
			getEntries: () => [],
			getCwd: () => process.cwd(),
			onPersistenceError: () => () => {},
			onPersistenceNotice: () => () => {},
		},
		disableStopTimeTodoReminders: () => {},
		prepareForHeadlessAdvisorDrain: () => events.push("advisor-drain"),
		waitForIdle,
		waitForRunEnd,
		get isRunActive() {
			return !disposed && (pending > 0 || retrying);
		},
		setTextOutput: () => {},
		waitForAdvisorCatchup: async () => {
			events.push("advisor-catchup");
			return true;
		},
		prompt: async (text: string) => {
			events.push(`prompt:${text}`);
			pending = jobs;
			last = assistant("started");
			retrying = options.retryBackoff === "prompt";
		},
		getLastAssistantMessage: () => last,
		dispose: async () => {
			disposed = true;
			retryCancelled.resolve();
			events.push(`dispose(pending=${pending})`);
		},
	};
	return { session: session as unknown as AgentSession, events };
}

function captureOutput() {
	const lines: string[] = [];
	const errors: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation((chunk, callback) => {
		lines.push(String(chunk));
		if (typeof callback === "function") callback(null);
		return true;
	});
	vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
		errors.push(String(chunk));
		return true;
	});
	return { lines, errors };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("print mode async-result wake (#10363, #20971)", () => {
	const messages = ["go"];

	test.each([
		{ label: "initial jobs", count: 2, extra: 0, delay: 0, budget: undefined },
		{ label: "work started by a wake", count: 1, extra: 1, delay: 0, budget: undefined },
		{ label: "deadline beyond the 32-bit timer range", count: 1, extra: 0, delay: 30, budget: 600 * 60 * 60 * 1000 },
	])("drains $label before advisor catch-up and prints the last answer", async ({ count, extra, delay, budget }) => {
		const { lines } = captureOutput();
		const { session, events } = sessionWithJobs(Settings.isolated(), count, {
			jobsStartedByFirstWake: extra,
			settleMs: delay,
		});
		const deadline = budget === undefined ? undefined : Date.now() + budget;
		expect(await runPrintMode(session, { mode: "text", messages, deadline })).toBe(0);
		const wakes = Array.from({ length: count + extra }, (_, index) => `wake:${index + 1}`);
		expect(events).toEqual(["prompt:go", ...wakes, "advisor-drain", "advisor-catchup", "dispose(pending=0)"]);
		expect(lines.join("")).toBe(`result ${count + extra}\n`);
	});

	test("does not wait on jobs when no turn was admitted", async () => {
		captureOutput();
		const { session, events } = sessionWithJobs(Settings.isolated(), 1, { initialPending: 1, jobsNeverFinish: true });
		expect(await runPrintMode(session, { mode: "text", messages: [] })).toBe(0);
		expect(events).toEqual(["advisor-drain", "advisor-catchup", "dispose(pending=1)"]);
	});

	test.each([
		{ label: "job never finishes", budget: 50, pending: 1, options: { jobsNeverFinish: true } },
		{ label: "already expired", budget: -1, pending: 1, options: {} },
		{ label: "resumed retry backoff", budget: 50, pending: 0, options: { retryBackoff: "follow-up" } },
		{ label: "prompt retry backoff", budget: 50, pending: 1, options: { retryBackoff: "prompt" } },
	] as const)(
		"cancels at --max-time ($label) without advisor catch-up or an answer",
		async ({ budget, options, pending }) => {
			const { lines, errors } = captureOutput();
			const { session, events } = sessionWithJobs(Settings.isolated(), 1, options);
			expect(await runPrintMode(session, { mode: "text", messages, deadline: Date.now() + budget })).toBe(1);
			const wakes = pending === 0 ? ["wake:1"] : [];
			expect(events).toEqual(["prompt:go", ...wakes, "advisor-drain", `dispose(pending=${pending})`]);
			expect(lines.join("")).toBe("");
			expect(errors.join("")).toContain("--max-time reached before the run ended");
		},
	);
});

/** A real AgentSession and AsyncJobManager: the first turn starts a background job and answers STARTED. */
describe("print mode async-result wake with a real session", () => {
	const authStorages: AuthStorage[] = [];

	afterEach(() => {
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		AsyncJobManager.resetForTests();
	});

	async function realSession(printWake: boolean, holdsRun?: boolean, settleBeforeAnswer = false, answerTokens = 0) {
		const manager = new AsyncJobManager({});
		AsyncJobManager.setInstance(manager);
		// The job finishes only once print mode waits for the run's end, so only that wait can deliver it.
		const firstRunIdle = Promise.withResolvers<void>();
		const mock = createMockModel({
			handler: async context => {
				const resultDelivered = context.messages.some(message =>
					typeof message.content === "string"
						? message.content.includes("JOB_DONE_42")
						: message.content.some(part => part.type === "text" && part.text.includes("JOB_DONE_42")),
				);
				if (resultDelivered) return { content: ["JOB_DONE_42"] };
				manager.register(
					"bash",
					"echo JOB_DONE_42",
					async () => {
						await firstRunIdle.promise;
						return "JOB_DONE_42";
					},
					{
						id: "print-job",
						ownerId: "Main",
						origin: holdsRun === undefined ? "command" : "shellChild",
						holdsRun,
					},
				);
				if (settleBeforeAnswer) {
					firstRunIdle.resolve();
					await manager.getJob("print-job")!.promise;
				}
				return { content: ["STARTED"], usage: { input: answerTokens, totalTokens: answerTokens } };
			},
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const authStorage = await AuthStorage.create(":memory:");
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "test-key");
		const settings = Settings.isolated();
		if (!printWake) cfgAsyncPrintWake.override(settings, false);
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(authStorage, undefined, { settings: Settings.isolated() }),
			agentId: "Main",
			asyncJobManager: manager,
			printMode: true,
		});
		// Without the wake the job must still be running at dispose: keep its gate shut.
		if (printWake && holdsRun !== false) {
			const waitForRunEnd = session.waitForRunEnd.bind(session);
			vi.spyOn(session, "waitForRunEnd").mockImplementation(async () => {
				firstRunIdle.resolve();
				await waitForRunEnd();
			});
		}
		return { session, mock, manager, finish: firstRunIdle.resolve };
	}

	test.each([
		{ wake: true, holds: true, summaries: 1 },
		{ wake: false, holds: true, summaries: 0 },
		{ wake: true, holds: false, summaries: 0 },
	])("speculates while a job will wake print (wake=$wake, holds=$holds)", async ({ wake, holds, summaries }) => {
		const { lines } = captureOutput();
		const { session, manager, finish } = await realSession(wake, holds, false, 49_000);
		cfgCompactionThresholdTokens.override(session.settings, 50_000);
		cfgCompactionKeepRecentTokens.override(session.settings, 1);
		cfgCompactionMethodOrder.override(session.settings, ["soft"]);
		const compact = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "earlier work",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		let pending = false;
		session.subscribeSpeculationState(() => {
			if (session.compactionSpeculation === "running") {
				pending = !session.agent.hasQueuedMessages() && session.wakeSources?.jobs.includes("print-job") === true;
			}
		});
		try {
			expect(await runPrintMode(session, { mode: "text", messages: ["earlier work ".repeat(500)] })).toBe(0);
			expect(lines.join("")).toBe(wake && holds ? "JOB_DONE_42\n" : "STARTED\n");
			expect(pending).toBe(wake && holds);
			expect(compact).toHaveBeenCalledTimes(summaries);
		} finally {
			finish();
			await manager.dispose();
		}
	});

	test("a passive result racing the final answer cannot start another print turn", async () => {
		const { lines } = captureOutput();
		const { session, manager, mock } = await realSession(true, false, true);
		try {
			expect(await runPrintMode(session, { mode: "text", messages: ["go"] })).toBe(0);
			expect(lines.join("")).toBe("STARTED\n");
			expect(mock.calls).toHaveLength(1);
		} finally {
			await manager.dispose();
		}
	});

	test.each([false, true])("drains only a shell child that holds the run (holdsRun=%s)", async holds => {
		const { lines } = captureOutput();
		const { session, manager, mock, finish } = await realSession(true, holds);
		let aborted = false;
		const off = manager.onJobsChanged(() => {
			const row = manager.getJob("print-job");
			if (row?.abortController.signal.aborted) aborted = true;
		});
		try {
			expect(await runPrintMode(session, { mode: "text", messages: ["go"], deadline: Date.now() + 3000 })).toBe(0);
			expect(lines.join("")).toBe(holds ? "JOB_DONE_42\n" : "STARTED\n");
			expect(mock.calls).toHaveLength(holds ? 2 : 1);
			expect(aborted).toBe(false);
		} finally {
			finish();
			off();
			await manager.dispose();
		}
	});

	test.each([false, true])("delivers job answers only when the wake is enabled (%s)", async wake => {
		const { lines } = captureOutput();
		const { session, mock, manager } = await realSession(wake);
		expect(await runPrintMode(session, { mode: "text", messages: ["go"] })).toBe(0);
		expect(lines.join("")).toBe(wake ? "JOB_DONE_42\n" : "STARTED\n");
		expect(mock.calls).toHaveLength(wake ? 2 : 1);
		if (!wake) expect(manager.getJob("print-job")?.status).toBe("cancelled");
	});
});
