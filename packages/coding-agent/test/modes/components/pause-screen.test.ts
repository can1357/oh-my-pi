import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	type AgentEvent,
	type AgentTool,
	type AgentToolContext,
	agentLoop,
	agentPauseGate,
} from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockContent, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
// Through the registry, as production loads it: importing builtin-control first enters the
// builtin-control → vibe → agent-session → builtin-registry cycle before control's commands exist.
import { lookupBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { TuiSlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { VibeWaitTool } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import type { TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { Settings } from "../../../src/config/settings";
import { attachTerminal, createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { vibeParent } from "../../helpers/Ucodingagen20";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

/** `/pause` running over a fixture context whose session is `session`; the screen on a terminal. */
interface PauseRun {
	readonly ctx: InteractiveModeContext;
	readonly term: TestTerminal;
	readonly done: Promise<void>;
	readonly statuses: string[];
	screen(): string;
}

function startPause(session: object = idleSession()): PauseRun {
	const statuses: string[] = [];
	const ctx = createInteractiveModeContext({
		showStatus: (message: string) => {
			statuses.push(message);
		},
	});
	// The session itself, not merged into the fixture's: the test moves its state while the screen polls.
	Object.defineProperty(ctx, "session", { value: session, configurable: true });
	const pause = lookupBuiltinSlashCommand("pause");
	if (!pause?.handleTui) throw new Error("expected /pause TUI handler");
	const runtime = { draftDetached: true, ctx } as unknown as TuiSlashCommandRuntime;
	const done = Promise.resolve(pause.handleTui({ name: "pause", args: "", text: "/pause" }, runtime)).then(() => {});
	const term = attachTerminal(ctx, { columns: 80, rows: 30 });
	return {
		ctx,
		term,
		done,
		statuses,
		screen() {
			term.render();
			return (term.fullscreen() ?? term.rows()).map(row => Bun.stripANSI(row)).join("\n");
		},
	};
}

/** Register a running subagent whose session is `session` (null: pre-live). */
function registerSubagent(id: string, session: object | null): void {
	AgentRegistry.global().register({
		id: `Main/${id}`,
		displayName: id,
		kind: "sub",
		parentId: "Main",
		status: "running",
		session: session as AgentSession | null,
	});
}

/** Run `/pause` over `session`, hand `run` the screen, then resume (Enter) and tear down. */
async function withPause(session: object, run: (pause: PauseRun) => void | Promise<void>): Promise<void> {
	const pause = startPause(session);
	try {
		await run(pause);
	} finally {
		pause.term.press("enter");
		await pause.done;
		pause.term.dispose();
	}
}

const noAdvisors = () => ({ configured: false, advisors: [] });

function idleSession(): object {
	return {
		isStreaming: false,
		agent: { isPaused: false },
		getAdvisorStatusOverview: () => ({ configured: false, advisors: [] }),
		getAsyncJobTree: () => null,
	};
}

/** Project actual loop events and checkpoints onto the small session surface `/pause` reads. */
function loopSession(mock: MockModel) {
	const controller = new AbortController();
	const parked = Promise.withResolvers<void>();
	const pendingToolCalls = new Set<string>();
	let isPaused = false;
	let isStreaming = false;
	const session = {
		agent: {
			get isPaused() {
				return isPaused && agentPauseGate.paused;
			},
			state: { pendingToolCalls },
		},
		runStartedAt: Date.now(),
		get isStreaming() {
			return isStreaming;
		},
		getAdvisorStatusOverview: noAdvisors,
	};
	return {
		session,
		controller,
		parked: parked.promise,
		async run(tools: AgentTool[], onEvent?: (event: AgentEvent) => void) {
			isStreaming = true;
			try {
				const stream = agentLoop(
					[{ role: "user", content: "Run the scripted turn", timestamp: Date.now() }],
					{ systemPrompt: ["Test"], messages: [], tools },
					{
						model: mock.model,
						convertToLlm: messages => messages as Message[],
						getToolContext: toolCall => ({ toolCall }) as AgentToolContext,
						onPauseChange(paused) {
							isPaused = paused;
							if (paused) parked.resolve();
						},
					},
					controller.signal,
					mock.stream,
				);
				for await (const event of stream) {
					if (event.type === "tool_execution_start") pendingToolCalls.add(event.toolCallId);
					if (event.type === "tool_execution_end") pendingToolCalls.delete(event.toolCallId);
					onEvent?.(event);
				}
			} finally {
				isStreaming = false;
			}
		},
	};
}

beforeAll(async () => {
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	vi.useRealTimers();
	AgentRegistry.resetGlobalForTests();
	VibeSessionRegistry.resetGlobalForTests();
	if (agentPauseGate.paused) agentPauseGate.resume();
});

describe("pause screen", () => {
	it("stops waiting on parked or quota-yielded advisor work", async () => {
		vi.useFakeTimers();
		AgentRegistry.resetGlobalForTests();
		const rootAgent = { isPaused: false };
		const subagentAgent = { isPaused: false };
		const advisorStatus = { name: "Review", status: "running", yielded: false, backlog: 1, isPaused: false };
		registerSubagent("worker", {
			isStreaming: true,
			runStartedAt: 1,
			agent: subagentAgent,
			getAdvisorStatusOverview: noAdvisors,
		});
		registerSubagent("stale-worker", {
			isStreaming: false,
			agent: { isPaused: false },
			getAdvisorStatusOverview: noAdvisors,
		});
		const session = {
			isStreaming: true,
			agent: rootAgent,
			getAdvisorStatusOverview: () => ({ configured: true, advisors: [advisorStatus] }),
			getAsyncJobTree: () => null,
		};
		await withPause(session, run => {
			const after = (change: () => void) => {
				change();
				vi.advanceTimersByTime(1_000);
				return run.screen();
			};
			const active = run.screen();
			expect(active).toContain("Pausing — waiting for work to settle");
			expect(active).toContain("Unsettled turns: 3");
			expect(active).toContain("Unfinished jobs: 0");

			const liveWorkerOnly = after(() => {
				rootAgent.isPaused = true;
				advisorStatus.yielded = true;
			});
			expect(liveWorkerOnly).toContain("Pausing — waiting for work to settle");
			expect(liveWorkerOnly).toContain("Unsettled turns: 1");

			const quotaHalted = after(() => (subagentAgent.isPaused = true));
			expect(quotaHalted).toContain("Paused — ready to suspend");
			expect(quotaHalted).not.toContain("Unsettled turns:");
			expect(quotaHalted).not.toContain("Unfinished jobs:");

			const eligible = after(() => (advisorStatus.yielded = false));
			expect(eligible).toContain("Pausing — waiting for work to settle");
			expect(eligible).toContain("Unsettled turns: 1");

			const parked = after(() => (advisorStatus.isPaused = true));
			expect(parked).toContain("Paused — ready to suspend");
			expect(parked).not.toContain("Unsettled turns:");
		});
	});

	it("keeps waiting on a parked subagent's advisor and on task jobs whose subagent is not live", async () => {
		vi.useFakeTimers();
		AgentRegistry.resetGlobalForTests();
		const childAdvisor = { name: "Review", status: "running", yielded: false, backlog: 1, isPaused: false };
		registerSubagent("parked", {
			isStreaming: true,
			runStartedAt: 1,
			agent: { isPaused: true },
			getAdvisorStatusOverview: () => ({ configured: true, advisors: [childAdvisor] }),
		});
		registerSubagent("starting", null);
		const taskJob = (agentId: string) => ({ type: "task", agentId });
		const running = [taskJob("Main/parked"), taskJob("Main/starting"), { type: "bash", agentId: undefined }];
		const session = { ...idleSession(), getAsyncJobTree: () => ({ running }) };
		await withPause(session, run => {
			// Parked child's advisor still reviewing → 1 turn; the parked child's task job is
			// represented by its live ref, the pre-live child's task job and the bash job are not.
			const active = run.screen();
			expect(active).toContain("Unsettled turns: 1");
			expect(active).toContain("Unfinished jobs: 2");

			childAdvisor.isPaused = true;
			running.splice(1);
			vi.advanceTimersByTime(1_000);
			expect(run.screen()).toContain("Paused — ready to suspend");
		});
	});

	it.each(["the worker pauses", "the parallel tool finishes"])(
		"becomes ready with vibe_wait still running after %s",
		async pendingWork => {
			vi.useFakeTimers();
			const manager = new AsyncJobManager({});
			const workerId = "Main/worker";
			const workerEntered = Promise.withResolvers<void>();
			const releaseWorker = Promise.withResolvers<void>();
			const parallelEntered = Promise.withResolvers<void>();
			const releaseParallel = Promise.withResolvers<void>();
			const parallelDone = Promise.withResolvers<void>();
			const waitEntered = Promise.withResolvers<void>();
			const parallelTool: AgentTool = {
				name: "parallel_check",
				label: "Parallel check",
				description: "Run an independent check",
				parameters: type({}),
				async execute() {
					parallelEntered.resolve();
					await releaseParallel.promise;
					return { content: [{ type: "text", text: "checked" }], details: {} };
				},
			};
			const workerMock = createMockModel({
				responses: [
					async () => {
						workerEntered.resolve();
						await releaseWorker.promise;
						return { content: [{ type: "toolCall", name: parallelTool.name, arguments: {} }] };
					},
					{ content: ["done"] },
				],
			});
			const worker = loopSession(workerMock);
			registerSubagent("worker", worker.session);
			const jobId = manager.register(
				"task",
				"worker turn",
				async () => {
					await worker.run([parallelTool]);
					return "worker done";
				},
				{ ownerId: "Main", agentId: workerId },
			);
			VibeSessionRegistry.global().registerRecordForTests({ id: workerId, ownerId: "Main", jobId });

			const calls: MockContent[] = [
				{ type: "toolCall", name: "vibe_wait", arguments: { sessions: [workerId], timeout: 60 } },
			];
			const hasParallelTool = pendingWork === "the parallel tool finishes";
			if (hasParallelTool) calls.push({ type: "toolCall", name: parallelTool.name, arguments: {} });
			const rootMock = createMockModel({ responses: [{ content: calls }, { content: ["done"] }] });
			const root = loopSession(rootMock);
			const session = Object.assign(root.session, {
				getAsyncJobTree: () => ({ running: manager.getRunningJobs() }),
			}) as unknown as AgentSession;
			const wait = new VibeWaitTool(
				vibeParent(manager, {
					getAgentId: () => "Main",
					getSessionId: () => "test-parent-session",
					getAgentSession: () => session,
				}),
			);
			const turn = root.run([wait as unknown as AgentTool, parallelTool], event => {
				if (event.type === "tool_execution_update" && event.toolName === wait.name) waitEntered.resolve();
				if (event.type === "tool_execution_end" && event.toolName === parallelTool.name) parallelDone.resolve();
			});
			try {
				await workerEntered.promise;
				await waitEntered.promise;
				if (hasParallelTool) await parallelEntered.promise;
				await withPause(session, async run => {
					const screenAfterPoll = () => {
						vi.advanceTimersByTime(1_000);
						return run.screen();
					};
					expect(run.screen()).toContain("Unsettled turns: 2");
					releaseWorker.resolve();
					await worker.parked;
					if (hasParallelTool) {
						expect(screenAfterPoll()).toContain("Unsettled turns: 1");
						releaseParallel.resolve();
						await parallelDone.promise;
					}
					expect(screenAfterPoll()).toContain("Paused — ready to suspend");
					expect(session.isStreaming).toBe(true);
					expect(manager.getJob(jobId)?.status).toBe("running");
				});
				releaseParallel.resolve();
				await turn;
				expect(rootMock.calls[1]?.context.messages).toContainEqual(
					expect.objectContaining({
						role: "toolResult",
						toolName: "vibe_wait",
						content: [expect.objectContaining({ text: expect.stringContaining("worker done") })],
					}),
				);
			} finally {
				root.controller.abort();
				worker.controller.abort();
				releaseWorker.resolve();
				releaseParallel.resolve();
				await turn;
				await manager.dispose({ timeoutMs: 100 });
			}
		},
	);

	// Ctrl+C resumes too, never abort-and-stay-paused.
	it.each(["escape", "ctrl+c"])("engages the gate for the screen's lifetime and releases it on %s", async key => {
		expect(agentPauseGate.paused).toBe(false);
		const run = startPause();
		try {
			expect(agentPauseGate.paused).toBe(true);
			expect(run.screen()).toContain("Paused");
			run.term.press(key);
			await run.done;
		} finally {
			run.term.dispose();
		}
		expect(agentPauseGate.paused).toBe(false);
		expect(run.statuses.some(message => message.includes("Resumed after"))).toBe(true);
	});

	it("is a no-op when the gate is already engaged elsewhere", async () => {
		agentPauseGate.pause();
		const run = startPause();
		try {
			await run.done; // must resolve immediately, not park
			expect(run.ctx.shell.overlays.open()).toBe(false);
			expect(agentPauseGate.paused).toBe(true); // foreign pause not stolen
		} finally {
			run.term.dispose();
		}
	});
});
