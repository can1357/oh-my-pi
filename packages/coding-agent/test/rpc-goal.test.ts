import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { RpcGoalController, type RpcGoalSession } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-goal";
import {
	RpcSessionSettleWatcher,
	watchedScheduledTurnProbe,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-settle";
import type { RpcSessionState } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isSessionSettled, type SessionSettleState } from "@oh-my-pi/pi-coding-agent/session/session-settle";
import type { GoalModeState } from "@oh-my-pi/pi-coding-agent/goals/state";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";
import { untilSettled } from "./helpers/rpc-settled";
import { settleFlags } from "./helpers/settle-session";

function nextMacrotask(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/**
 * The rejection of a request to the RPC child. Settled before `expect` sees it:
 * `expect(pending).rejects` against a live child-process request can stall until the
 * request times out (observed with Bun 1.4.2 on Windows).
 */
async function rejectionOf(request: Promise<unknown>): Promise<unknown> {
	return await request.then(
		() => new Error("expected the request to fail"),
		(error: unknown) => error,
	);
}

function goalState(objective: string, status: "active" | "paused" = "active", id = "g1"): GoalModeState {
	return {
		enabled: status === "active",
		mode: "active",
		goal: { id, objective, status, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 0, updatedAt: 0 },
	};
}

const toolsOf = (state: RpcSessionState) => state.dumpTools?.map(tool => tool.name) ?? [];

/** The text of every user message in the transcript, in order. */
async function userTexts(rpc: RpcClient): Promise<string[]> {
	const texts: string[] = [];
	for (const message of await rpc.getMessages()) {
		if (message.role !== "user") continue;
		const { content } = message;
		texts.push(
			typeof content === "string"
				? content
				: content.map(block => (block.type === "text" ? block.text : "")).join(""),
		);
	}
	return texts;
}

describe("RPC goal command", () => {
	let client: RpcClient | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		if (directory) await removeWithRetries(directory);
		directory = undefined;
	});

	async function start(options: {
		continuation: boolean;
		script?: "complete" | "idle" | "slow" | "slow-idle" | "job-wake";
		plan?: boolean;
		persist?: boolean;
		restrict?: boolean;
		memory?: "mnemopi";
		headless?: boolean;
	}): Promise<RpcClient> {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-goal-"));
		const flag = (on?: boolean) => (on ? "1" : "0");
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "goal-rpc-agent.ts")],
			cwd: directory,
			env: {
				PI_CODING_AGENT_DIR: directory,
				PI_NO_TITLE: "1",
				GOAL_RPC_CONTINUATION: flag(options.continuation),
				GOAL_RPC_SCRIPT: options.script ?? "complete",
				GOAL_RPC_PLAN: flag(options.plan),
				GOAL_RPC_PERSIST: flag(options.persist),
				GOAL_RPC_RESTRICT: flag(options.restrict),
				GOAL_RPC_MEMORY: options.memory ?? "",
				GOAL_RPC_HEADLESS: flag(options.headless),
			},
		});
		await client.start();
		return client;
	}

	/** Resolves once an event matching `match` arrives; dispose to unsubscribe. */
	function nextEvent(rpc: RpcClient, match: (event: { type: string; message?: { role?: string } }) => boolean) {
		const seen = Promise.withResolvers<void>();
		const unsubscribe = rpc.onEvent(event => {
			if (match(event as { type: string; message?: { role?: string } })) seen.resolve();
		});
		return { promise: seen.promise, [Symbol.dispose]: unsubscribe };
	}

	async function continuationCount(rpc: RpcClient): Promise<number> {
		const messages = await rpc.getMessages();
		return messages.filter(message => message.role === "custom" && message.customType === "goal-continuation").length;
	}

	/** Records every prompt_result by id; `statusOf` resolves once that prompt's result has arrived. */
	function watchPromptResults(rpc: RpcClient) {
		const results = new Map<string, string>();
		const waiters = new Map<string, PromiseWithResolvers<string>>();
		const unsubscribe = rpc.onPromptResult(result => {
			if (!result.id) return;
			results.set(result.id, result.status);
			waiters.get(result.id)?.resolve(result.status);
		});
		const statusOf = (id: string): Promise<string> => {
			const status = results.get(id);
			if (status !== undefined) return Promise.resolve(status);
			let waiter = waiters.get(id);
			if (!waiter) {
				waiter = Promise.withResolvers<string>();
				waiters.set(id, waiter);
			}
			return withTimeout(waiter.promise, 10_000, `Prompt ${id} was never reported`);
		};
		return { results, statusOf, [Symbol.dispose]: unsubscribe };
	}

	async function branchAt(rpc: RpcClient, text: string): Promise<void> {
		const entry = (await rpc.getBranchMessages()).find(message => message.text === text);
		if (!entry) throw new Error(`No branch message "${text}"`);
		expect((await rpc.branch(entry.entryId)).cancelled).toBe(false);
	}

	test("get is a read without a model call; create activates the goal tool without prompting", async () => {
		const rpc = await start({ continuation: false });
		expect(await rpc.goal("get")).toEqual({ goal: null, state: null });
		expect((await rpc.getState()).goal).toBeNull();

		const created = await rpc.goal("create", { objective: "  ship it  ", tokenBudget: 5000 });
		expect(created.goal).toMatchObject({ objective: "ship it", status: "active", tokenBudget: 5000 });
		expect(created.state).toMatchObject({ enabled: true, mode: "active" });

		const state = await rpc.getState();
		expect(state.goal?.goal.objective).toBe("ship it");
		expect(toolsOf(state)).toContain("goal");
		// Continuation is off: no model turn happened.
		expect(state).toMatchObject({ messageCount: 0, isStreaming: false });
	}, 30_000);

	test.each([
		["plan mode", { plan: true }, "Exit plan mode before starting a goal.", undefined],
		["a --no-tools session", { restrict: true }, "Goal mode is unavailable in a --no-tools session.", ["read"]],
	])(
		"%s refuses create and keeps its tools",
		async (_name, options, message, tools) => {
			const rpc = await start({ continuation: true, ...options });
			expect(await rejectionOf(rpc.goal("create", { objective: "refused" }))).toMatchObject({
				command: "goal",
				message,
			});
			const state = await rpc.getState();
			expect(state.goal).toBeNull();
			expect(state.messageCount).toBe(0);
			if (tools) expect(toolsOf(state)).toEqual(tools);
		},
		30_000,
	);

	test("continuation stops after a turn with no progress and the goal stays active", async () => {
		const rpc = await start({ continuation: true, script: "idle" });
		await untilSettled(rpc, "No-progress continuation", () => rpc.goal("create", { objective: "loop forever" }));
		const state = await rpc.getState();
		expect(state.goal?.goal.status).toBe("active");
		expect(state.isSettled).toBe(true);
		expect(await continuationCount(rpc)).toBe(1);
	}, 30_000);

	test("create refuses a second goal, a paused goal, and invalid input; pause/resume/drop restore tools", async () => {
		const rpc = await start({ continuation: false });
		const refused = { command: "goal" };
		expect(await rejectionOf(rpc.goal("create", { objective: "   " }))).toMatchObject(refused);
		expect(await rejectionOf(rpc.goal("create", { objective: "x", tokenBudget: 0 }))).toMatchObject(refused);
		expect(await rejectionOf(rpc.goal("resume"))).toMatchObject(refused);

		const toolsBefore = toolsOf(await rpc.getState());
		expect(toolsBefore).not.toContain("goal");
		await rpc.goal("create", { objective: "first" });
		expect(await rejectionOf(rpc.goal("create", { objective: "second" }))).toMatchObject(refused);

		expect((await rpc.goal("pause")).goal?.status).toBe("paused");
		expect(toolsOf(await rpc.getState())).toEqual(toolsBefore);
		expect(await rejectionOf(rpc.goal("create", { objective: "second" }))).toMatchObject(refused);

		expect((await rpc.goal("resume")).goal).toMatchObject({ objective: "first", status: "active" });
		expect(toolsOf(await rpc.getState())).toContain("goal");

		expect((await rpc.goal("drop")).goal).toBeNull();
		expect(toolsOf(await rpc.getState())).toEqual(toolsBefore);
		expect((await rpc.goal("create", { objective: "again" })).goal?.status).toBe("active");
	}, 30_000);

	test("with rpc continuation opted in, create drives turns until the agent completes the goal", async () => {
		const rpc = await start({ continuation: true });
		const updates: string[] = [];
		const unsubscribe = rpc.onSessionEvent(event => {
			if (event.type === "goal_updated") updates.push(event.state?.goal.status ?? "none");
		});
		try {
			await untilSettled(rpc, "Goal continuation", () => rpc.goal("create", { objective: "finish the task" }));
		} finally {
			unsubscribe();
		}
		expect(updates).toContain("complete");
		const state = await rpc.getState();
		expect(state.goal).toBeNull();
		expect(state.isSettled).toBe(true);
		expect(toolsOf(state)).not.toContain("goal");
		// One continuation after create, and a second after that turn yielded unfinished.
		expect(await continuationCount(rpc)).toBe(2);
		// The goal tool, not a text prompt, completed it.
		const messages = await rpc.getMessages();
		expect(
			messages.some(
				message =>
					message.role === "toolResult" &&
					message.toolName === "goal" &&
					JSON.stringify(message.content).includes("complete"),
			),
		).toBe(true);
	}, 30_000);

	test("host abort of a continuation turn pauses the goal and starts no further goal turn", async () => {
		const rpc = await start({ continuation: true, script: "slow" });
		let agentStarts = 0;
		using started = nextEvent(rpc, event => event.type === "agent_start" && ++agentStarts > 0);
		await rpc.goal("create", { objective: "long task" });
		await withTimeout(started.promise, 10_000, "Continuation turn never started");
		await rpc.abort();
		// A continuation escaping the abort is admitted one macrotask after the aborted run's agent_end;
		// this later round-trip would observe it as busy.
		const state = await rpc.getState();
		expect(agentStarts).toBe(1);
		expect(state.goal?.goal.status).toBe("paused");
		expect(state).toMatchObject({ isStreaming: false, isSettled: true });
	}, 30_000);

	test.each([
		{
			label: "an RPC new_session",
			refuse: async (rpc: RpcClient) => {
				expect(await rejectionOf(rpc.newSession())).toMatchObject({
					message: expect.stringContaining("vibe mode is active"),
				});
			},
		},
		{
			// The command's error goes to the extension error channel, not to the prompt; the fixture also writes it
			// to a file, so the test sees that the extension reached ctx.newSession() and was refused.
			label: "an extension's new session",
			refuse: async (rpc: RpcClient) => {
				await rpc.promptAndWait("/goaltest-new-session");
				// A missing file fails the read, so no existence check comes first.
				const refusal = await Bun.file(path.join(directory!, "goaltest-new-session-error.txt")).text();
				expect(refusal).toContain("vibe mode is active");
			},
		},
	])(
		"$label refused mid-continuation keeps the running turn counted as a continuation",
		async ({ refuse }) => {
			const rpc = await start({ continuation: true, script: "slow-idle" });
			using started = nextEvent(rpc, event => event.type === "agent_start");
			await rpc.goal("create", { objective: "long task" });
			await withTimeout(started.promise, 10_000, "Continuation turn never started");
			const sessionBefore = (await rpc.getState()).sessionId;
			// Vibe mode refuses a new session before anything is torn down, so the turn runs on.
			await rpc.promptAndWait("/goaltest-vibe");
			await refuse(rpc);
			expect((await rpc.getState()).sessionId).toBe(sessionBefore);
			await untilSettled(rpc, "Released continuation turn", () => rpc.promptAndWait("/goaltest-release"));
			// That turn made no progress, so the loop stops after it, as it does without the failed change.
			expect(await continuationCount(rpc)).toBe(1);
		},
		30_000,
	);

	/** Starts a goal whose first continuation turn stalls in its model call; returns the session id before any change. */
	async function stallContinuationTurn(rpc: RpcClient): Promise<string> {
		using started = nextEvent(rpc, event => event.type === "agent_start");
		await rpc.goal("create", { objective: "long task" });
		await withTimeout(started.promise, 10_000, "Continuation turn never started");
		// The script stalls the first model call of the process: make sure this turn is the one that makes it.
		await rpc.promptAndWait("/goaltest-await-stall");
		return (await rpc.getState()).sessionId;
	}

	test("a switch_session that fails after it closed the stopped continuation turn stops counting that turn", async () => {
		const rpc = await start({ continuation: true, script: "slow-idle", persist: true, memory: "mnemopi" });
		const sessionBefore = await stallContinuationTurn(rpc);
		// Another saved session. Switching to it stops the turn, cancels the session's background jobs, which closes
		// the turn's run without an agent_end, and then fails: with a memory backend, the switch rebuilds the system
		// prompt, and the fixture's prompt fails for this file.
		const target = path.join(directory!, "goaltest-prompt-fails.jsonl");
		const header = { type: "session", version: 3, id: crypto.randomUUID(), timestamp: new Date().toISOString() };
		await Bun.write(target, `${JSON.stringify({ ...header, cwd: await fs.realpath(directory!) })}\n`);
		await untilSettled(rpc, "Failed switch", async () => {
			expect(await rejectionOf(rpc.switchSession({ sessionPath: target }))).toMatchObject({
				message: expect.stringContaining("goaltest: the system prompt rebuild failed"),
			});
		});
		expect((await rpc.getState()).sessionId).toBe(sessionBefore);
		// The stopped turn never ends, so the goal goes on with one more continuation turn, which makes no progress.
		expect(await continuationCount(rpc)).toBe(2);
		// A turn nobody prompted is not a goal turn, so it starts the loop again, as after any no-progress stop.
		// Counting the stopped turn as still pending would take this turn for it and stop the loop instead.
		await untilSettled(rpc, "Unprompted turn", () => rpc.promptAndWait("/goaltest-wake"));
		expect(await continuationCount(rpc)).toBe(3);
	}, 30_000);

	test("a late-failing switch_session stops counting the stopped turn even when its hook starts another", async () => {
		const rpc = await start({ continuation: true, script: "slow-idle", persist: true, memory: "mnemopi" });
		const sessionBefore = await stallContinuationTurn(rpc);
		// The switch's session_switch hook starts a turn of its own (a triggerTurn message), after the switch closed
		// the stopped turn's run and before its prompt rebuild fails. That turn's model call stalls through the rollback.
		await rpc.promptAndWait("/goaltest-hook-turn");
		const target = path.join(directory!, "goaltest-prompt-fails.jsonl");
		const header = { type: "session", version: 3, id: crypto.randomUUID(), timestamp: new Date().toISOString() };
		await Bun.write(target, `${JSON.stringify({ ...header, cwd: await fs.realpath(directory!) })}\n`);
		expect(await rejectionOf(rpc.switchSession({ sessionPath: target }))).toMatchObject({
			message: expect.stringContaining("goaltest: the system prompt rebuild failed"),
		});
		expect(await rpc.getState()).toMatchObject({ sessionId: sessionBefore, isStreaming: true });
		await untilSettled(rpc, "Hook turn", () => rpc.promptAndWait("/goaltest-release-hook"));
		// The hook's turn is not a goal turn, so the goal goes on after it with one more continuation turn. Counting
		// the stopped turn as still pending would take the hook's turn for it and stop the loop instead.
		expect(await continuationCount(rpc)).toBe(2);
	}, 30_000);

	test("control: a switch_session whose load fails before it closes the stopped turn's run counts that turn off once", async () => {
		// A file with no session header fails as soon as it is read, before the switch cancels the session's
		// background jobs. The stopped turn's agent_end still comes then, so the count is the same with or without
		// the change's reset.
		const rpc = await start({ continuation: true, script: "slow-idle", persist: true });
		const sessionBefore = await stallContinuationTurn(rpc);
		const broken = path.join(directory!, "not-a-session.jsonl");
		await Bun.write(broken, "not a session\n");
		await untilSettled(rpc, "Failed switch", async () => {
			expect(await rejectionOf(rpc.switchSession({ sessionPath: broken }))).toMatchObject({
				message: expect.stringContaining("the session header is missing or malformed"),
			});
		});
		expect((await rpc.getState()).sessionId).toBe(sessionBefore);
		// The stopped turn's agent_end counts it as a continuation turn without progress, so the loop stops.
		expect(await continuationCount(rpc)).toBe(1);
		await untilSettled(rpc, "Unprompted turn", () => rpc.promptAndWait("/goaltest-wake"));
		expect(await continuationCount(rpc)).toBe(2);
	}, 30_000);

	test("a new session leaves the previous session's goal, goal tool and continuation behind", async () => {
		const rpc = await start({ continuation: true, script: "idle" });
		const toolsBefore = toolsOf(await rpc.getState());
		await untilSettled(rpc, "First session", () => rpc.goal("create", { objective: "belongs to the first session" }));
		expect((await rpc.newSession()).cancelled).toBe(false);
		const state = await rpc.getState();
		expect(state.goal).toBeNull();
		expect(toolsOf(state)).toEqual(toolsBefore);
		// A turn in the new session must not pick up the old objective's continuation.
		await rpc.promptAndWait("hello in the second session");
		expect((await rpc.getState()).isSettled).toBe(true);
		expect(await continuationCount(rpc)).toBe(0);
		expect((await rpc.goal("create", { objective: "second session goal" })).goal?.status).toBe("active");
	}, 30_000);

	test("an extension command that starts a new session leaves the goal behind; navigation within the session keeps it", async () => {
		const rpc = await start({ continuation: false });
		await rpc.goal("create", { objective: "survives in-session navigation" });
		await rpc.promptAndWait("/goaltest-navigate-here");
		const kept = await rpc.getState();
		expect(kept.goal?.goal).toMatchObject({ objective: "survives in-session navigation", status: "active" });
		expect(toolsOf(kept)).toContain("goal");

		await rpc.promptAndWait("/goaltest-new-session");
		const fresh = await rpc.getState();
		expect(fresh.goal).toBeNull();
		expect(toolsOf(fresh)).not.toContain("goal");
	}, 30_000);

	test("branching within the process keeps an active goal active", async () => {
		const rpc = await start({ continuation: false, script: "idle", persist: true });
		await rpc.promptAndWait("first");
		await rpc.goal("create", { objective: "survives a branch" });
		await rpc.promptAndWait("second");
		await rpc.promptAndWait("third");
		await branchAt(rpc, "third");

		const state = await rpc.getState();
		expect(state.goal).toMatchObject({ enabled: true, goal: { objective: "survives a branch", status: "active" } });
		expect(toolsOf(state)).toContain("goal");
		// The branch journaled no pause.
		const { entries } = await rpc.getEntries();
		expect(entries.flatMap(entry => (entry.type === "mode_change" ? [entry.mode] : []))).toEqual(["goal"]);
	}, 30_000);

	test("with rpc continuation opted in, the goal continues in the branch", async () => {
		const rpc = await start({ continuation: true, script: "idle", persist: true });
		await untilSettled(rpc, "First prompt", () => rpc.promptAndWait("first"));
		// Each goal turn makes no progress, so one continuation follows create and each host prompt.
		await untilSettled(rpc, "Goal create", () => rpc.goal("create", { objective: "continues in the branch" }));
		await untilSettled(rpc, "Second prompt", () => rpc.promptAndWait("second"));
		// The branch keeps "first" and the create's continuation, and drops "second" and its continuation.
		await untilSettled(rpc, "Branch", () => branchAt(rpc, "second"));
		const state = await rpc.getState();
		expect(state.goal?.goal.status).toBe("active");
		expect(state.isSettled).toBe(true);
		expect(await continuationCount(rpc)).toBe(2);
	}, 30_000);

	test("an extension session change aborts the detached run's prompt; the command's own result is unaffected", async () => {
		const rpc = await start({ continuation: false, script: "slow" });
		using prompts = watchPromptResults(rpc);
		// A run aborted before its model call starts would leave the script's stall to the new session's run.
		using stalled = nextEvent(rpc, event => event.type === "message_end" && event.message?.role === "user");
		const first = await rpc.prompt("first, stalls");
		await withTimeout(stalled.promise, 10_000, "First run's model call never started");
		// The command then starts a run of its own in the new session.
		await rpc.promptAndWait("/goaltest-new-session hello from the new session");
		// The detached run never yields; its prompt must still be closed, as aborted.
		expect(await prompts.statusOf(first)).toBe("aborted");
		expect((await rpc.getState()).isSettled).toBe(true);
		expect([...prompts.results.values()].filter(status => status !== "aborted")).toEqual(["completed"]);
	}, 30_000);

	test("an extension navigation during a live run leaves that run's prompt to complete normally", async () => {
		const rpc = await start({ continuation: false, script: "slow" });
		using prompts = watchPromptResults(rpc);
		using started = nextEvent(rpc, event => event.type === "agent_start");
		const first = await rpc.prompt("first, stalls");
		await withTimeout(started.promise, 10_000, "First run never started");
		// Navigation does not stop the run, so it must not close the run's prompt.
		await rpc.promptAndWait("/goaltest-navigate-here");
		expect(prompts.results.has(first)).toBe(false);
		await rpc.promptAndWait("/goaltest-release");
		expect(await prompts.statusOf(first)).toBe("completed");
	}, 30_000);

	test("an extension navigation while the continuation run waits on a background job admits no second continuation turn", async () => {
		const rpc = await start({ continuation: true, script: "idle" });
		await rpc.promptAndWait("/goaltest-hold-job");
		{
			// The continuation turn's model loop ends, but the job keeps its run open: the wire reports the pause as an
			// agent_end that awaits async work, and nothing streams.
			using paused = nextEvent(rpc, event => "awaitingAsyncWork" in event && event.awaitingAsyncWork === true);
			await rpc.goal("create", { objective: "long task" });
			await withTimeout(paused.promise, 10_000, "Continuation run never paused on the job");
		}
		expect((await rpc.getState()).isStreaming).toBe(false);
		// Navigation within the session resumes the goal, but the run that holds the continuation turn is still open.
		await rpc.promptAndWait("/goaltest-navigate-here");
		await untilSettled(rpc, "Job-held continuation run", () => rpc.promptAndWait("/goaltest-release-job"));
		// That turn made no progress, so the loop stops after it, as it does without the navigation.
		expect(await continuationCount(rpc)).toBe(1);
		// A turn nobody prompted re-arms the loop, and one more continuation turn follows.
		await untilSettled(rpc, "Unprompted turn", () => rpc.promptAndWait("/goaltest-wake"));
		expect(await continuationCount(rpc)).toBe(2);
	}, 30_000);

	test("a continuation turn that worked, then only acknowledged its background job, keeps the goal going", async () => {
		const rpc = await start({ continuation: true, script: "job-wake" });
		await rpc.promptAndWait("/goaltest-hold-job");
		{
			using paused = nextEvent(rpc, event => "awaitingAsyncWork" in event && event.awaitingAsyncWork === true);
			await rpc.goal("create", { objective: "finish the task" });
			await withTimeout(paused.promise, 10_000, "Continuation run never paused on the job");
		}
		// The job's result wakes the run for one more model loop, and that loop makes no tool call.
		await untilSettled(rpc, "Job-held continuation run", () => rpc.promptAndWait("/goaltest-release-job"));
		// The turn's work before the job still counts as progress: a second continuation ran and completed the goal.
		expect(await continuationCount(rpc)).toBe(2);
		expect((await rpc.getState()).goal).toBeNull();
	}, 30_000);

	test("an extension reload detaches the live run and closes its prompt as aborted", async () => {
		const rpc = await start({ continuation: false, script: "slow", persist: true });
		using prompts = watchPromptResults(rpc);
		using started = nextEvent(rpc, event => event.type === "agent_start");
		const first = await rpc.prompt("first, stalls");
		await withTimeout(started.promise, 10_000, "First run never started");
		await rpc.promptAndWait("/goaltest-reload");
		expect(await prompts.statusOf(first)).toBe("aborted");
		expect((await rpc.getState()).isSettled).toBe(true);
	}, 30_000);

	test("prompt_result reports the session unsettled when a goal continuation follows the prompt", async () => {
		const rpc = await start({ continuation: true, script: "idle" });
		const results: boolean[] = [];
		const unsubscribe = rpc.onPromptResult(result => {
			if (result.id) results.push(result.sessionSettled);
		});
		try {
			// The first continuation makes no progress, so the loop stops and the session settles.
			await untilSettled(rpc, "Initial continuation", () => rpc.goal("create", { objective: "keep going" }));
			const events = await rpc.promptAndWait("host input re-arms the goal");
			expect(events.some(event => event.type === "agent_end")).toBe(true);
		} finally {
			unsubscribe();
		}
		// The host prompt re-armed continuation; a goal turn follows it.
		expect(results).toEqual([false]);
	}, 30_000);

	test("/goal and /guided-goal are listed over RPC", async () => {
		const rpc = await start({ continuation: false });
		const names = (await rpc.getAvailableCommands()).map(command => command.name);
		expect(names).toContain("goal");
		expect(names).toContain("guided-goal");
	}, 30_000);

	test("/goal <objective> runs the objective as the first turn; subcommands manage the goal", async () => {
		const rpc = await start({ continuation: false, script: "idle" });
		const toolsBefore = toolsOf(await rpc.getState());
		await untilSettled(rpc, "/goal first turn", () => rpc.prompt("/goal ship it"));
		let state = await rpc.getState();
		expect(state.goal?.goal).toMatchObject({ objective: "ship it", status: "active" });
		expect(toolsOf(state)).toContain("goal");
		expect(await userTexts(rpc)).toEqual(["ship it"]);
		expect(await continuationCount(rpc)).toBe(0);

		// Budget changes apply to the active goal; an invalid budget leaves it as it is.
		await rpc.prompt("/goal budget 5000");
		expect((await rpc.getState()).goal?.goal.tokenBudget).toBe(5000);
		await rpc.prompt("/goal budget off");
		expect((await rpc.getState()).goal?.goal.tokenBudget).toBeUndefined();
		await rpc.prompt("/goal budget 0");
		expect((await rpc.getState()).goal?.goal.tokenBudget).toBeUndefined();
		await rpc.prompt("/goal budget 12k");
		expect((await rpc.getState()).goal?.goal.tokenBudget).toBeUndefined();

		// `set` replaces the active goal and runs the new objective once.
		await untilSettled(rpc, "/goal set", () => rpc.prompt("/goal set new thing"));
		expect((await rpc.getState()).goal?.goal).toMatchObject({ objective: "new thing", status: "active" });
		expect(await userTexts(rpc)).toEqual(["ship it", "new thing"]);

		// A paused goal gives back its tool and refuses a new objective until resumed.
		await rpc.prompt("/goal pause");
		state = await rpc.getState();
		expect(state.goal?.goal.status).toBe("paused");
		expect(toolsOf(state)).toEqual(toolsBefore);
		await rpc.prompt("/goal other");
		expect((await rpc.getState()).goal?.goal).toMatchObject({ objective: "new thing", status: "paused" });
		expect(await userTexts(rpc)).toEqual(["ship it", "new thing"]);

		await rpc.prompt("/goal resume");
		expect((await rpc.getState()).goal?.goal.status).toBe("active");
		await rpc.prompt("/goal drop");
		state = await rpc.getState();
		expect(state.goal).toBeNull();
		expect(toolsOf(state)).toEqual(toolsBefore);
	}, 30_000);

	test("with rpc continuation opted in, /goal <objective> runs one prompt turn, then continues until complete", async () => {
		const rpc = await start({ continuation: true });
		await untilSettled(rpc, "/goal to completion", () => rpc.prompt("/goal finish the task"));
		expect((await rpc.getState()).goal).toBeNull();
		expect(await userTexts(rpc)).toEqual(["finish the task"]);
		expect(await continuationCount(rpc)).toBe(1);
	}, 30_000);

	test("/guided-goal sends the interview kickoff and exposes the goal tool without creating a goal", async () => {
		const rpc = await start({ continuation: false, script: "idle" });
		await untilSettled(rpc, "/guided-goal kickoff", () => rpc.prompt("/guided-goal tighten tests"));
		const state = await rpc.getState();
		expect(state.goal).toBeNull();
		expect(toolsOf(state)).toContain("goal");
		const [kickoff] = await userTexts(rpc);
		expect(kickoff).toContain("<rough-goal>");
		expect(kickoff).toContain("tighten tests");

		// The tool belongs to the interview's session.
		await rpc.newSession();
		expect(toolsOf(await rpc.getState())).not.toContain("goal");
	}, 30_000);

	test("a goal set by hand after /guided-goal gives back the interview's tool when dropped", async () => {
		const rpc = await start({ continuation: false, script: "idle" });
		const toolsBefore = toolsOf(await rpc.getState());
		await untilSettled(rpc, "/guided-goal kickoff", () => rpc.prompt("/guided-goal tighten tests"));
		await untilSettled(rpc, "/goal first turn", () => rpc.prompt("/goal tighten tests"));
		expect(toolsOf(await rpc.getState())).toContain("goal");
		await rpc.prompt("/goal drop");
		const state = await rpc.getState();
		expect(state.goal).toBeNull();
		expect(toolsOf(state)).toEqual(toolsBefore);
	}, 30_000);

	test("a busy session refuses /goal and /guided-goal without a streamingBehavior, and queues them with one", async () => {
		const rpc = await start({ continuation: false, script: "slow" });
		using stalled = nextEvent(rpc, event => event.type === "message_end" && event.message?.role === "user");
		await rpc.prompt("first, stalls");
		await withTimeout(stalled.promise, 10_000, "First run's model call never started");

		// Refused before any goal change: no goal, no goal tool.
		await rpc.prompt("/goal ship it");
		await rpc.prompt("/guided-goal ship it");
		let state = await rpc.getState();
		expect(state.goal).toBeNull();
		expect(toolsOf(state)).not.toContain("goal");

		// Queued behind the running turn, the objective runs once as the next turn.
		await rpc.prompt("/goal ship it", undefined, "followUp");
		expect((await rpc.getState()).goal?.goal).toMatchObject({ objective: "ship it", status: "active" });
		await untilSettled(rpc, "Queued goal turn", () => rpc.promptAndWait("/goaltest-release"));
		state = await rpc.getState();
		expect(state.goal?.goal.objective).toBe("ship it");
		expect(await userTexts(rpc)).toEqual(["first, stalls", "ship it"]);
	}, 30_000);

	test("a queued /goal is removed by the invocation the client sent", async () => {
		const rpc = await start({ continuation: false, script: "slow" });
		using stalled = nextEvent(rpc, event => event.type === "message_end" && event.message?.role === "user");
		await rpc.prompt("first, stalls");
		await withTimeout(stalled.promise, 10_000, "First run's model call never started");
		await rpc.prompt("/goal ship it", undefined, "followUp");
		expect((await rpc.removeQueuedMessage("/goal ship it", "followUp")).removed).toBe(true);
		await untilSettled(rpc, "Stalled turn", () => rpc.promptAndWait("/goaltest-release"));
		expect(await userTexts(rpc)).toEqual(["first, stalls"]);
	}, 30_000);

	test("plan mode refuses /goal and /guided-goal", async () => {
		const rpc = await start({ continuation: false, plan: true });
		await rpc.prompt("/goal ship it");
		await rpc.prompt("/guided-goal ship it");
		const state = await rpc.getState();
		expect(state.goal).toBeNull();
		expect(state.messageCount).toBe(0);
		expect(toolsOf(state)).not.toContain("goal");
	}, 30_000);

	test("/plan switches plan mode over RPC and refuses while a goal is set", async () => {
		const rpc = await start({ continuation: false });
		expect((await rpc.getAvailableCommands()).map(command => command.name)).toContain("plan");

		// A local command answers its prompt once it ran; `on` and `off` set the mode and the state reports it.
		for (const [command, planning] of [
			["/plan on", true],
			["/plan on", true],
			["/plan off", false],
		] as const) {
			await rpc.prompt(command);
			expect((await rpc.getState()).planModeEnabled).toBe(planning);
		}

		// A goal blocks entering plan mode, as plan mode blocks a goal.
		await rpc.goal("create", { objective: "ship it" });
		await rpc.prompt("/plan on");
		expect((await rpc.getState()).planModeEnabled).toBe(false);

		// Plan mode stays with its session: a new session starts outside it.
		await rpc.goal("drop");
		await rpc.prompt("/plan on");
		expect((await rpc.getState()).planModeEnabled).toBe(true);
		await rpc.newSession();
		expect((await rpc.getState()).planModeEnabled).toBe(false);
	}, 30_000);

	test("forking the whole session starts the fork outside plan mode", async () => {
		const rpc = await start({ continuation: false, persist: true });
		await rpc.prompt("/plan on");
		expect((await rpc.getState()).planModeEnabled).toBe(true);
		expect((await rpc.fork()).cancelled).toBe(false);
		expect((await rpc.getState()).planModeEnabled).toBe(false);
	}, 30_000);

	test("/plan is refused for a --no-ui host, which cannot show a plan approval", async () => {
		const rpc = await start({ continuation: false, headless: true });
		await rpc.prompt("/plan on");
		expect((await rpc.getState()).planModeEnabled).toBe(false);
	}, 30_000);
});

describe("RpcGoalController continuation gate", () => {
	const agentEnd = { type: "agent_end", messages: [] } as unknown as AgentSessionEvent;
	const hostInput = { type: "message_start", message: { role: "user", content: [] } } as unknown as AgentSessionEvent;
	const C = "goal-continuation";

	/**
	 * A session with an active goal; `admit` answers each continuation (default: record and accept),
	 * `blocked` is the controller's continuation gate (an active loop).
	 */
	function fakeSession(admit?: (customType: string) => Promise<boolean>, blocked?: () => boolean) {
		let state: GoalModeState | undefined = goalState("o");
		const admitted: string[] = [];
		let idle = Promise.withResolvers<void>();
		idle.resolve();
		const journal: string[] = [];
		let tools = ["read"];
		let journaledGoal: false | "goal" | "goal_paused" = false;
		let resumed = Promise.withResolvers<void>();
		resumed.resolve();
		let threadResumes = 0;
		const preservedActive: boolean[] = [];
		const transcript = { id: "t1" };
		// AgentSession's settle waits resolve once their flag clears, at once when it already has.
		const settle = settleFlags();
		const session = {
			settings: Settings.isolated({ "goal.continuationModes": ["rpc"] }),
			// Provider-facing id pinned by the host: must not be used to detect a session change.
			sessionId: "pinned-provider-id",
			sessionManager: {
				getSessionId: () => transcript.id,
				buildSessionContext: () =>
					journaledGoal
						? {
								mode: journaledGoal,
								modeData: {
									goal: goalState("journaled", journaledGoal === "goal" ? "active" : "paused", "j1").goal,
								},
							}
						: { mode: "none" },
				appendModeChange: (mode: string) => journal.push(`${transcript.id}:mode:${mode}`),
				appendCustomEntry: (type: string) => journal.push(`${transcript.id}:${type}`),
			},
			get isDisposed(): boolean {
				return settle.isDisposed;
			},
			set isDisposed(value: boolean) {
				settle.isDisposed = value;
			},
			get isSessionTransitioning(): boolean {
				return settle.get("isSessionTransitioning");
			},
			set isSessionTransitioning(value: boolean) {
				settle.set("isSessionTransitioning", value);
			},
			get isStreaming(): boolean {
				return settle.get("isStreaming");
			},
			set isStreaming(value: boolean) {
				settle.set("isStreaming", value);
			},
			get hasAdmittedSubmission(): boolean {
				return settle.get("hasAdmittedSubmission");
			},
			set hasAdmittedSubmission(value: boolean) {
				settle.set("hasAdmittedSubmission", value);
			},
			get queuedMessageCount(): number {
				return settle.queuedMessageCount;
			},
			set queuedMessageCount(value: number) {
				settle.queuedMessageCount = value;
			},
			get isRunActive(): boolean {
				return settle.get("isRunActive");
			},
			set isRunActive(value: boolean) {
				settle.set("isRunActive", value);
			},
			getPlanModeState: () => undefined,
			getGoalModeState: () => state,
			setGoalModeState: (next: GoalModeState | undefined) => {
				state = next;
			},
			getEnabledToolNames: () => [...tools],
			setActiveToolsByName: async (names: string[]) => {
				tools = [...names];
			},
			getTodoPhases: () => [],
			goalRuntime: {
				buildContinuationPrompt: () => "continue",
				clearAccounting: () => {},
				onThreadResumed: async (options?: { preserveActiveGoal?: boolean }) => {
					threadResumes++;
					preservedActive.push(options?.preserveActiveGoal === true);
					await resumed.promise;
					return state;
				},
				// Like GoalRuntime, these install the new state in the session themselves.
				createGoal: async ({ objective }: { objective: string }) => {
					state = goalState(objective, "active", "g2");
					return state;
				},
				resumeGoal: async () => {
					state = goalState(state!.goal.objective);
					return state;
				},
				pauseGoal: async () => {
					if (state) state = goalState(state.goal.objective, "paused");
				},
				dropGoal: async () => {
					if (!state) return undefined;
					const dropped = { ...state.goal, status: "dropped" as const };
					// Mirror the runtime's goal_updated(dropped): observe() queues #exit, which handle("drop") awaits.
					controller.observe({
						type: "goal_updated",
						goal: dropped,
						state: { ...state, enabled: false, goal: dropped },
					} as unknown as AgentSessionEvent);
					state = undefined;
					return dropped;
				},
			},
			promptCustomMessage: async ({ customType }: { customType: string }) => {
				if (admit) return admit(customType);
				admitted.push(customType);
				return true;
			},
			waitForIdle: () => idle.promise,
			waitForAdmittedSubmissions: () => settle.whenCleared("hasAdmittedSubmission"),
			waitForStreamEnd: () => settle.whenCleared("isStreaming"),
			waitForRunEnd: () => settle.whenCleared("isRunActive"),
			waitForSessionTransition: () => settle.whenCleared("isSessionTransitioning"),
			waitForQueueDrain: () => settle.whenQueueDrained(),
		};
		let dropped = 0;
		const controller = new RpcGoalController(session as unknown as RpcGoalSession, () => dropped++, blocked);
		return {
			session,
			controller,
			admitted,
			journal,
			transcript,
			goalState: () => state,
			tools: () => tools,
			threadResumes: () => threadResumes,
			/** `preserveActiveGoal` of each `onThreadResumed` call, in order. */
			preservedActive,
			/** The transcript journals a goal: paused unless `mode` is "goal". */
			journalGoal: (mode: "goal" | "goal_paused" = "goal_paused") => {
				journaledGoal = mode;
			},
			holdResume: () => {
				resumed = Promise.withResolvers<void>();
			},
			releaseResume: () => resumed.resolve(),
			dropped: () => dropped,
			/** Hold waitForIdle until {@link release}. */
			hold: () => {
				idle = Promise.withResolvers<void>();
			},
			release: () => idle.resolve(),
			/** Observes each event, then lets queued continuation work run. */
			async yields(...events: AgentSessionEvent[]) {
				for (const event of events) controller.observe(event);
				await nextMacrotask();
			},
			/** Marks the goal completed and lets the controller's exit run. */
			async complete() {
				session.setGoalModeState(state && { ...state, enabled: false, mode: "exiting", reason: "completed" });
				controller.observe(agentEnd);
				await controller.settled();
			},
		};
	}

	test("a tool enabled during goal mode stays available after pause, resume and drop", async () => {
		// The RPC client's get_state -> dumpTools path needs the native shellBuiltins export, so this reads
		// the in-process controller's live tool roster directly.
		const { session, controller, tools } = fakeSession();
		session.setGoalModeState(undefined);
		const has = (name: string) => tools().includes(name);
		await controller.handle({ op: "create", objective: "keep the late tool" });
		expect([has("goal"), has("goaltest_late_tool")]).toEqual([true, false]);
		// A deferred extension enables its tool only after goal entry.
		await session.setActiveToolsByName([...session.getEnabledToolNames(), "goaltest_late_tool"]);
		for (const [op, goalTool] of [
			["pause", false],
			["resume", true],
			["drop", false],
		] as const) {
			await controller.handle({ op });
			expect([has("goal"), has("goaltest_late_tool")]).toEqual([goalTool, true]);
		}
	});

	test("an active loop holds goal continuation until it ends", async () => {
		let loopActive = true;
		const { controller, admitted, yields } = fakeSession(undefined, () => loopActive);
		await yields(agentEnd);
		expect(controller.continuationPending).toBe(false);
		expect(admitted).toEqual([]);

		// The loop ends after its last yield; no other yield follows.
		loopActive = false;
		controller.continuationUnblocked();
		await yields();
		expect(admitted).toEqual([C]);
	});

	test("/goal set voids a continuation still waiting from the replaced goal's turn", async () => {
		const { session, controller, admitted, hold, release } = fakeSession();
		hold();
		controller.observe(agentEnd);
		expect(controller.continuationPending).toBe(true);
		// The runtime's goal_updated handlers can let the waiting continuation run mid-replace.
		Object.assign(session.goalRuntime, {
			replaceGoal: async ({ objective }: { objective: string }) => {
				release();
				await nextMacrotask();
				const state = goalState(objective, "active", "g3");
				session.setGoalModeState(state);
				return state;
			},
		});
		expect(await controller.runCommand("set new objective", { queued: false })).toEqual({
			prompt: "new objective",
		});
		await nextMacrotask();
		expect(admitted).toEqual([]);
		expect(controller.continuationPending).toBe(false);
	});

	test("a turn that ends while /goal sets up the goal schedules no continuation ahead of the first turn", async () => {
		const { session, controller, admitted } = fakeSession();
		session.setGoalModeState(undefined);
		// As in the runtime, the new goal is active as soon as it is created; the tool change is held.
		const toolChange = Promise.withResolvers<void>();
		Object.assign(session.goalRuntime, {
			createGoal: async ({ objective }: { objective: string }) => {
				const state = goalState(objective, "active", "g2");
				session.setGoalModeState(state);
				return state;
			},
		});
		Object.assign(session, { setActiveToolsByName: () => toolChange.promise });
		let release: (() => void) | undefined;
		const result = controller.runCommand("ship it", {
			queued: true,
			onFirstTurnReserved: next => {
				release = next;
			},
		});
		await nextMacrotask();
		// The running turn ends mid-setup.
		controller.observe(agentEnd);
		toolChange.resolve();
		expect(await result).toEqual({ prompt: "ship it" });
		await nextMacrotask();
		expect(admitted).toEqual([]);
		expect(controller.continuationPending).toBe(false);

		// Admission of the first turn lifts the hold without starting a turn; that turn's end continues the goal.
		release?.();
		await nextMacrotask();
		expect(admitted).toEqual([]);
		controller.observe(agentEnd);
		await nextMacrotask();
		expect(admitted).toEqual([C]);
	});

	test("a released first-turn hold leaves later goal commands free to continue", async () => {
		const { session, controller, admitted } = fakeSession();
		session.setGoalModeState(undefined);
		let release: (() => void) | undefined;
		await controller.runCommand("ship it", {
			queued: false,
			onFirstTurnReserved: next => {
				release = next;
			},
		});
		// The first turn's prompt failed before admission: the host releases the hold, and nothing runs.
		release?.();
		release?.();
		await nextMacrotask();
		expect(admitted).toEqual([]);
		await controller.handle({ op: "pause" });
		await controller.handle({ op: "resume" });
		await nextMacrotask();
		expect(admitted).toEqual([C]);
	});

	test("a goal still exiting refuses /goal <objective>, /goal set and /guided-goal without changing anything", async () => {
		const { session, controller } = fakeSession();
		// The goal completed during the running turn; its exit runs at that turn's agent_end.
		const exiting: GoalModeState = {
			enabled: false,
			mode: "exiting",
			goal: { ...goalState("old").goal, status: "complete" },
		};
		session.setGoalModeState(exiting);
		Object.assign(session.goalRuntime, {
			createGoal: () => {
				throw new Error("createGoal must not run");
			},
		});
		const tools = session.getEnabledToolNames();
		for (const start of [
			() => controller.runCommand("new", { queued: true }),
			() => controller.runCommand("set new", { queued: true }),
			() => controller.startGuided("new", { queued: true }),
		]) {
			await expect(start()).rejects.toThrow("The previous goal is still finishing");
		}
		expect(session.getGoalModeState()).toBe(exiting);
		expect(session.getEnabledToolNames()).toEqual(tools);
		// Reading the goal is still allowed.
		expect((await controller.runCommand("show")).message).toContain("old");
	});

	test("a host abort during /goal setup keeps the goal paused and continuation stopped", async () => {
		const { session, controller, admitted } = fakeSession();
		session.setGoalModeState(undefined);
		const toolChange = Promise.withResolvers<void>();
		Object.assign(session, { setActiveToolsByName: () => toolChange.promise });
		const result = controller.runCommand("ship it", { queued: false });
		await nextMacrotask();
		// Mid-setup the host aborts, and the runtime pauses the goal.
		controller.stopForHostAbort();
		await session.goalRuntime.pauseGoal();
		const paused = session.getGoalModeState();
		toolChange.resolve();
		await result;
		expect(session.getGoalModeState()).toBe(paused);
		expect(paused?.goal.status).toBe("paused");

		// A later turn end starts nothing.
		controller.observe(agentEnd);
		await nextMacrotask();
		expect(admitted).toEqual([]);
		expect(controller.continuationPending).toBe(false);
	});

	test("goal setup keeps usage that lands while it awaits", async () => {
		const { session, controller } = fakeSession();
		session.setGoalModeState(undefined);
		const toolChange = Promise.withResolvers<void>();
		Object.assign(session, { setActiveToolsByName: () => toolChange.promise });
		const result = controller.runCommand("ship it", { queued: false });
		await nextMacrotask();
		const updated = { ...session.getGoalModeState()!, goal: { ...session.getGoalModeState()!.goal, tokensUsed: 42 } };
		session.setGoalModeState(updated);
		toolChange.resolve();
		await result;
		expect(session.getGoalModeState()).toBe(updated);
	});

	/** Hold the next tool change until the returned resolver runs; later changes apply at once. */
	function holdNextToolChange(session: { setActiveToolsByName: (names: string[]) => Promise<void> }): () => void {
		const apply = session.setActiveToolsByName;
		const gate = Promise.withResolvers<void>();
		let held = false;
		Object.assign(session, {
			setActiveToolsByName: async (names: string[]) => {
				if (!held) {
					held = true;
					await gate.promise;
				}
				await apply(names);
			},
		});
		return gate.resolve;
	}

	test("a branch landing while /goal enables the tool takes back the tool when the branch has no goal", async () => {
		const { session, controller, transcript, tools } = fakeSession();
		session.setGoalModeState(undefined);
		const releaseToolChange = holdNextToolChange(session);
		const result = controller.runCommand("ship it", { queued: false });
		await nextMacrotask();
		await controller.beginSessionChange();
		transcript.id = "t2";
		await controller.endSessionChange();
		releaseToolChange();
		await expect(result).rejects.toThrow("The session changed");
		expect(session.getGoalModeState()).toBeUndefined();
		expect(tools()).toEqual(["read"]);
	});

	test("a branch landing while /goal enables the tool leaves the tool to the branch's own goal", async () => {
		const { session, controller, transcript, tools, journalGoal } = fakeSession();
		session.setGoalModeState(undefined);
		const releaseToolChange = holdNextToolChange(session);
		const result = controller.runCommand("ship it", { queued: false });
		await nextMacrotask();
		await controller.beginSessionChange();
		transcript.id = "t2";
		journalGoal("goal");
		await controller.endSessionChange();
		releaseToolChange();
		await expect(result).rejects.toThrow("The session changed");
		expect(session.getGoalModeState()?.goal.objective).toBe("journaled");
		expect(tools()).toContain("goal");
		// Goal mode still owns the tool: ending the branch's goal gives it back.
		await controller.handle({ op: "drop" });
		expect(tools()).toEqual(["read"]);
	});

	test("a branch landing while /goal pause reaches the extensions keeps the branch's goal tool and continuation", async () => {
		const { session, controller, transcript, tools, admitted, journalGoal } = fakeSession();
		session.setGoalModeState(undefined);
		await controller.runCommand("ship it", { queued: false });
		expect(tools()).toContain("goal");
		// pauseGoal saves the paused state, then awaits its goal_updated handlers.
		const handlers = Promise.withResolvers<void>();
		Object.assign(session.goalRuntime, {
			pauseGoal: async () => {
				session.setGoalModeState(goalState("ship it", "paused"));
				await handlers.promise;
			},
		});
		const result = controller.runCommand("pause", { queued: false });
		await nextMacrotask();
		await controller.beginSessionChange();
		transcript.id = "t2";
		journalGoal("goal");
		await controller.endSessionChange();
		await nextMacrotask();
		expect(admitted).toEqual([C]);
		handlers.resolve();
		expect((await result).message).toBe("Goal paused.");
		expect(tools()).toContain("goal");
		expect(session.getGoalModeState()?.goal.objective).toBe("journaled");
	});

	test("a branch waits for the /goal pause exit, so its restored goal still owns the goal tool", async () => {
		const { session, controller, transcript, tools, journalGoal } = fakeSession();
		session.setGoalModeState(undefined);
		await controller.runCommand("ship it", { queued: false });
		// The pause exit waits behind an outstanding tool change.
		const releaseToolChange = holdNextToolChange(session);
		const pausing = controller.runCommand("pause", { queued: false });
		await nextMacrotask();
		let changeStarted = false;
		const change = controller.beginSessionChange().then(() => {
			changeStarted = true;
		});
		await nextMacrotask();
		expect(changeStarted).toBe(false);
		releaseToolChange();
		await change;
		expect((await pausing).message).toBe("Goal paused.");
		transcript.id = "t2";
		journalGoal("goal");
		await controller.endSessionChange();
		expect(tools()).toContain("goal");
		// Goal mode owns the re-enabled tool: dropping the branch's goal gives it back.
		await controller.handle({ op: "drop" });
		expect(tools()).toEqual(["read"]);
	});

	test("a structured drop landing while /goal enables the tool takes the tool back", async () => {
		const { session, controller, tools } = fakeSession();
		session.setGoalModeState(undefined);
		const releaseToolChange = holdNextToolChange(session);
		const result = controller.runCommand("ship it", { queued: false });
		await nextMacrotask();
		await controller.handle({ op: "drop" });
		releaseToolChange();
		await expect(result).rejects.toThrow("The goal was dropped");
		expect(session.getGoalModeState()).toBeUndefined();
		expect(tools()).toEqual(["read"]);
	});

	test("/goal set returns no objective once the session changed during the replacement", async () => {
		const { session, controller, transcript } = fakeSession();
		Object.assign(session.goalRuntime, {
			replaceGoal: async () => {
				// A branch lands while the replacement's goal_updated handlers run, after its last check.
				transcript.id = "t2";
				return session.getGoalModeState();
			},
		});
		await expect(controller.runCommand("set new", { queued: false })).rejects.toThrow("The session changed");
	});

	test("a branch landing while /goal creates the goal never touches the tools", async () => {
		const { session, controller, transcript, tools } = fakeSession();
		session.setGoalModeState(undefined);
		// createGoal installs the state, then awaits its goal_updated handlers.
		const handlers = Promise.withResolvers<void>();
		Object.assign(session.goalRuntime, {
			createGoal: async ({ objective }: { objective: string }) => {
				const state = goalState(objective, "active", "g2");
				session.setGoalModeState(state);
				await handlers.promise;
				return state;
			},
		});
		const result = controller.runCommand("ship it", { queued: false });
		await nextMacrotask();
		await controller.beginSessionChange();
		transcript.id = "t2";
		await controller.endSessionChange();
		// From here on, any tool change comes from the stale setup.
		const toolChanges: string[][] = [];
		Object.assign(session, {
			setActiveToolsByName: async (names: string[]) => {
				toolChanges.push(names);
			},
		});
		handlers.resolve();
		await expect(result).rejects.toThrow("The session changed");
		expect(toolChanges).toEqual([]);
		expect(tools()).toEqual(["read"]);
		expect(session.getGoalModeState()).toBeUndefined();
	});

	test("an abort while /goal waits for the previous goal's exit creates no goal", async () => {
		const { session, controller, tools } = fakeSession();
		session.setGoalModeState(undefined);
		await controller.runCommand("first", { queued: false });
		expect(tools()).toContain("goal");
		// Dropping the first goal queues its exit, which is held while it gives back the tool.
		const releaseToolChange = holdNextToolChange(session);
		const dropping = controller.handle({ op: "drop" });
		await nextMacrotask();
		const result = controller.runCommand("second", { queued: false });
		await nextMacrotask();
		controller.stopForHostAbort();
		releaseToolChange();
		await dropping;
		await expect(result).rejects.toThrow("The goal command was aborted.");
		expect(session.getGoalModeState()).toBeUndefined();
		expect(tools()).toEqual(["read"]);
	});

	test("a branch or abort landing while /guided-goal enables the tool takes the tool back", async () => {
		for (const [supersede, error] of [
			[
				async (f: { controller: RpcGoalController; transcript: { id: string } }) => {
					await f.controller.beginSessionChange();
					f.transcript.id = "t2";
					await f.controller.endSessionChange();
				},
				"The session changed",
			],
			[
				async (f: { controller: RpcGoalController; transcript: { id: string } }) => f.controller.stopForHostAbort(),
				"aborted",
			],
		] as const) {
			const f = fakeSession();
			f.session.setGoalModeState(undefined);
			const releaseToolChange = holdNextToolChange(f.session);
			const kickoff = f.controller.startGuided("tighten tests", { queued: false });
			await nextMacrotask();
			await supersede(f);
			releaseToolChange();
			await expect(kickoff).rejects.toThrow(error);
			expect(f.tools()).toEqual(["read"]);
		}
	});

	test("/goal budget leaves continuation alone once the session changed during its update", async () => {
		const { session, controller, transcript, admitted } = fakeSession();
		// Continuation is stopped in the transcript the branch lands in.
		controller.stopForHostAbort();
		Object.assign(session.goalRuntime, {
			onBudgetMutated: async () => {
				// A branch lands while goal_updated handlers run; no budget-limit steer is due.
				transcript.id = "t2";
				return session.getGoalModeState();
			},
		});
		expect((await controller.runCommand("budget 500")).message).toBe("Goal budget set to 500.");
		await nextMacrotask();
		expect(admitted).toEqual([]);
		expect(controller.continuationPending).toBe(false);
	});

	test("a /goal set hold from the old transcript does not block the goal a branch restores", async () => {
		const { session, controller, transcript, admitted, journalGoal } = fakeSession();
		const flush = Promise.withResolvers<void>();
		Object.assign(session.goalRuntime, {
			replaceGoal: async ({ assertCurrent }: { assertCurrent: () => void }) => {
				// The usage flush awaits a goal_updated handler.
				await flush.promise;
				assertCurrent();
				throw new Error("replaceGoal must not write after a branch");
			},
		});
		let release: (() => void) | undefined;
		const result = controller.runCommand("set new", {
			queued: false,
			onFirstTurnReserved: next => {
				release = next;
			},
		});
		await nextMacrotask();
		await controller.beginSessionChange();
		transcript.id = "t2";
		journalGoal("goal");
		await controller.endSessionChange();
		await nextMacrotask();
		expect(admitted).toEqual([C]);
		flush.resolve();
		await expect(result).rejects.toThrow("The session changed");
		release?.();
	});

	test("a continuation decided before the session closes is never admitted after it", async () => {
		const { session, controller, admitted, yields } = fakeSession();
		controller.observe(agentEnd);
		expect(controller.continuationPending).toBe(true);
		session.isDisposed = true;
		await nextMacrotask();
		expect(admitted).toEqual([]);
		expect(controller.continuationPending).toBe(false);

		// A host abort closes the gate before the aborted run's agent_end arrives.
		session.isDisposed = false;
		controller.stopForHostAbort();
		await yields(agentEnd);
		expect(admitted).toEqual([]);

		// Host input re-arms it; the next yield continues exactly once.
		await yields(hostInput, agentEnd, agentEnd);
		expect(admitted).toEqual([C]);
	});

	/** The messages of a turn that ran one tool. */
	const toolTurn = [
		{ role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a" } }] },
		{ role: "toolResult", toolName: "read", content: [{ type: "text", text: "x" }], isError: false },
	].map(message => ({ type: "message_end", message }) as unknown as AgentSessionEvent);

	test("a continuation turn that only repeats the previous one's tool activity stops continuation", async () => {
		const { admitted, yields } = fakeSession();
		await yields(agentEnd);
		await yields(...toolTurn, agentEnd);
		expect(admitted).toEqual([C, C]);
		await yields(...toolTurn, agentEnd);
		expect(admitted).toEqual([C, C]);
	});

	test("a host abort of a continuation turn that ran a tool admits no further continuation", async () => {
		const { controller, admitted, yields } = fakeSession();
		// A yield admits continuation #1; the host aborts that turn after it ran a tool (new activity).
		await yields(agentEnd);
		expect(admitted).toEqual([C]);
		controller.stopForHostAbort();
		await yields(...toolTurn, agentEnd);
		expect(controller.continuationPending).toBe(false);
		expect(admitted).toEqual([C]);
	});

	test("a turn that was not a continuation re-arms after a no-progress stop, but never after a host abort", async () => {
		const { controller, admitted, yields } = fakeSession();
		// Continuation #1 makes no progress, so continuation stops.
		await yields(agentEnd);
		await yields(agentEnd);
		expect(admitted).toEqual([C]);
		expect(controller.continuationPending).toBe(false);
		// A turn nobody prompted (a delivery or job wake) ends: as in the TUI, the goal continues.
		await yields(agentEnd);
		expect(admitted).toEqual([C, C]);
		// After a host abort, such a turn does not re-arm; only host input does.
		controller.stopForHostAbort();
		await yields(agentEnd, agentEnd);
		expect(admitted).toEqual([C, C]);
		await yields(hostInput, agentEnd);
		expect(admitted).toEqual([C, C, C]);
	});

	test("a rejected continuation does not claim the next run as its own", async () => {
		let calls = 0;
		const { yields } = fakeSession(async () => {
			if (++calls === 1) throw new Error("Agent is busy");
			return true;
		});
		await yields(agentEnd);
		await nextMacrotask();
		expect(calls).toBe(1);
		// Another source's run ends without tool activity: not a continuation turn, so not "no progress".
		await yields(agentEnd);
		expect(calls).toBe(2);
	});

	test("a continuation that finds the session busy or is refused releases settlement", async () => {
		let accept = true;
		const admitted: string[] = [];
		const { session, controller, dropped, yields } = fakeSession(async customType => {
			admitted.push(customType);
			return accept;
		});
		// Another turn was admitted while the continuation waited, or the session is mid-transition:
		// dropped, settle re-checked.
		for (const [field, count] of [
			["hasAdmittedSubmission", 1],
			["isSessionTransitioning", 2],
		] as const) {
			session[field] = true;
			await yields(agentEnd);
			session[field] = false;
			expect(admitted).toEqual([]);
			expect(dropped()).toBe(count);
		}
		// Admitted but the session refuses to start it: no run follows, so settlement is released.
		accept = false;
		await yields(agentEnd);
		await nextMacrotask();
		expect(admitted).toEqual([C]);
		expect(dropped()).toBe(3);
		expect(controller.continuationPending).toBe(false);
	});

	test("a change that stays in the same session holds, then resumes the goal without settling in between", async () => {
		const { controller, admitted, hold, release, dropped, yields } = fakeSession();
		hold();
		controller.observe(agentEnd);
		await controller.beginSessionChange();
		// The change may be cancelled and the goal resumed: still reported as pending.
		expect(controller.continuationPending).toBe(true);
		release();
		await nextMacrotask();
		// A run that yields during the change (for example while a before-switch hook waits) is held too.
		await yields(agentEnd);
		expect(admitted).toEqual([]);
		const droppedDuringChange = dropped();
		// Same session afterwards (cancelled, or navigation within it): the goal resumes exactly once.
		await controller.endSessionChange();
		await nextMacrotask();
		expect(admitted).toEqual([C]);
		expect(controller.continuationPending).toBe(false);
		// Settlement is re-checked only once the change has ended.
		expect(dropped()).toBeGreaterThan(droppedDuringChange);
	});

	test("a transcript switch is detected even when the host pins the provider session id", async () => {
		const { controller, admitted, transcript, goalState } = fakeSession();
		await controller.beginSessionChange();
		transcript.id = "t2";
		await controller.endSessionChange();
		await nextMacrotask();
		// The old goal is left behind, and nothing continues it in the new transcript.
		expect(goalState()).toBeUndefined();
		expect(admitted).toEqual([]);
	});

	test("a goal completed while a switch is pending is journaled in its own session", async () => {
		const { session, controller, transcript, journal, goalState } = fakeSession();
		await controller.beginSessionChange();
		// The goal tool completes the goal while a before-switch hook is pending; the records are journaled
		// synchronously at that yield, before the switch commits (ahead of any queued exit work).
		const current = goalState();
		session.setGoalModeState(current && { ...current, enabled: false, mode: "exiting", reason: "completed" });
		controller.observe(agentEnd);
		transcript.id = "t2";
		await controller.settled();
		await controller.endSessionChange();
		expect(journal).toEqual(["t1:mode:none", "t1:goal-completed"]);
	});

	test("a goal created while a session change is in progress is held, not reported settled", async () => {
		const { session, controller, admitted } = fakeSession();
		session.setGoalModeState(undefined);
		await controller.beginSessionChange();
		// With no goal turn to hold, the change does not withhold settlement.
		expect(controller.continuationPending).toBe(false);
		await controller.handle({ op: "create", objective: "during the change" });
		expect(controller.continuationPending).toBe(true);
		await nextMacrotask();
		expect(admitted).toEqual([]);
		await controller.endSessionChange();
		await nextMacrotask();
		expect(admitted).toEqual([C]);
	});

	test("a pending goal turn reported during a change is always closed by session_settled", async () => {
		const frames: string[] = [];
		const { session, controller, transcript } = fakeSession();
		session.setGoalModeState(undefined);
		// The same probe rpc-mode wires: every "pending" answer marks the watcher active.
		const ref: { watcher?: RpcSessionSettleWatcher } = {};
		const probe = watchedScheduledTurnProbe(
			() => controller.continuationPending,
			() => ref.watcher,
		);
		const watcher = new RpcSessionSettleWatcher(
			session as unknown as ConstructorParameters<typeof RpcSessionSettleWatcher>[0],
			frame => frames.push(frame.type),
			probe,
		);
		ref.watcher = watcher;
		await controller.beginSessionChange();
		await controller.handle({ op: "create", objective: "held during the change" });
		expect(isSessionSettled(session as unknown as SessionSettleState, probe)).toBe(false);
		// The change switches away, so the held turn is abandoned and nothing will run.
		transcript.id = "t2";
		await controller.endSessionChange();
		await watcher.check();
		expect(isSessionSettled(session as unknown as SessionSettleState, probe)).toBe(true);
		expect(frames).toEqual(["session_settled"]);
	});

	test("a change that overlaps a running reconcile reconciles after it, never alongside it", async () => {
		const f = fakeSession();
		f.session.setGoalModeState(undefined);
		f.journalGoal();
		// Change A switches t1 -> t2; its reconcile stalls inside onThreadResumed.
		f.holdResume();
		await f.controller.beginSessionChange();
		f.transcript.id = "t2";
		const endA = f.controller.endSessionChange();
		await nextMacrotask();
		expect(f.threadResumes()).toBe(1);
		// Change B begins and ends in the same transcript while A is still running: queued behind A.
		await f.controller.beginSessionChange();
		const endB = f.controller.endSessionChange();
		await nextMacrotask();
		expect(f.threadResumes()).toBe(1);
		f.releaseResume();
		await endA;
		await endB;
		await f.controller.settled();
		for (let i = 0; i < 5; i++) await nextMacrotask();
		expect(f.threadResumes()).toBe(2);
		// The pre-goal tool set was captured without the goal tool, and exactly it comes back on completion.
		expect(f.tools()).toEqual(["read", "goal"]);
		await f.complete();
		expect(f.tools()).toEqual(["read"]);
	});

	test("settled() waits for a reattach queued behind a running one", async () => {
		const f = fakeSession();
		f.session.setGoalModeState(undefined);
		f.journalGoal();
		f.holdResume();
		// An extension change's reconcile is running (stalled in onThreadResumed).
		await f.controller.beginSessionChange();
		f.transcript.id = "t2";
		const endExtension = f.controller.endSessionChange();
		await nextMacrotask();
		// A host command's change ends meanwhile: its reattach is queued, not awaited.
		await f.controller.beginSessionChange();
		f.transcript.id = "t3";
		await f.controller.endSessionChange();
		let settled = false;
		const done = f.controller.settled().then(() => {
			settled = true;
		});
		await nextMacrotask();
		expect(settled).toBe(false);
		f.releaseResume();
		await endExtension;
		await done;
		expect(f.threadResumes()).toBe(2);
	});

	test("the startup reattach lets the runtime pause an active goal; an in-process change preserves it", async () => {
		const f = fakeSession();
		f.journalGoal();
		await f.controller.reconcile();
		await f.controller.beginSessionChange();
		f.transcript.id = "t2";
		await f.controller.endSessionChange();
		await f.controller.settled();
		expect(f.preservedActive).toEqual([false, true]);
	});

	test("a change that detached a continuation turn does not count the next turn as a continuation", async () => {
		const { controller, admitted, yields } = fakeSession();
		await yields(agentEnd);
		expect(admitted).toEqual([C]);
		// A reload reopens the same transcript and detaches that turn: its agent_end never comes.
		await controller.beginSessionChange();
		await controller.endSessionChange({ detachedRun: true });
		await nextMacrotask();
		// The goal resumes with continuation #2, which makes no progress, so continuation stops.
		expect(admitted).toEqual([C, C]);
		await yields(agentEnd);
		expect(admitted).toHaveLength(2);
		// A turn nobody prompted is not a continuation (#1 was detached), so as after any no-progress stop the
		// goal continues.
		await yields(agentEnd);
		expect(admitted).toEqual([C, C, C]);
	});
});
