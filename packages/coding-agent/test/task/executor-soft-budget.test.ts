import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { ASYNC_JOB_MANAGER_SHUTDOWN_REASON, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import type { RpcSubagentFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { INTERRUPTED_TURN_ERROR } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	attachIrcWakeTurnMonitor,
	buildBudgetNotice,
	type ExecutorOptions,
	resolveSoftRequestBudget,
	runSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import { cfgTaskAgentSoftRequestBudget } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	assistantText,
	executorOptions,
	type FakeSession,
	fakeSession,
	mockCreateAgentSession,
	yieldCall,
	yieldEnd,
} from "../helpers/ucodingagen9";

/**
 * Contracts under test — the soft request budget must degrade gracefully
 * instead of killing scouts into an unreachable state:
 *
 * 1. Crossing 1.5x the budget stops the free-running turn and drives ONE
 *    forced final `yield`, so the run finishes as a normal completion.
 * 2. If the agent still refuses to yield (grace exhausted → hard abort), a
 *    kept-alive agent stays adopted (`idle`), so `irc` can message/resume it
 *    with the same RPC lifecycle/progress frames as the original run.
 * 3. Caller-signal aborts only stop the run: the agent stays resumable via `irc`.
 */

type WakeObserver = (records: CustomMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined;

// A bundled scout exercises the built-in ceiling together with a lower task.softRequestBudget.
const scoutAgent: AgentDefinition = { name: "scout", description: "test", systemPrompt: "test", source: "bundled" };

interface Scout extends FakeSession {
	wakeObserver(): WakeObserver | undefined;
}

/** A scout session whose IRC deliveries wake it into a turn that yields "resumed findings". */
function scoutSession(onPrompt: (fake: FakeSession, index: number) => unknown, onAbort?: () => unknown): Scout {
	let observer: WakeObserver | undefined;
	const fake = fakeSession({ onPrompt, onAbort, extra: { model: { api: "anthropic-messages" } } });
	Object.assign(fake.session, {
		setIrcWakeTurnObserver: (next: WakeObserver | undefined) => {
			observer = next;
		},
		trackIrcReply: () => {},
		deliverIrcMessage: async (msg: IrcMessage) => {
			const finish = observer?.([ircRecord(msg.from, msg.body, msg.id, msg.ts)]);
			const message = yieldCall("tool-irc-yield", { data: { report: "resumed findings" } });
			fake.emit({ type: "agent_start" });
			fake.say(message);
			fake.emit(yieldEnd({ report: "resumed findings" }, { id: "tool-irc-yield" }));
			fake.emit({ type: "agent_end", messages: [message] });
			await finish?.();
			return "woken";
		},
	});
	return Object.assign(fake, { wakeObserver: () => observer });
}

function ircRecord(from: string, body: string, id: string, timestamp = Date.now()): CustomMessage {
	return {
		role: "custom",
		customType: "irc:incoming",
		content: body,
		display: true,
		details: { id, from, message: body },
		attribution: "agent",
		timestamp,
	};
}

/** Emit `count` assistant requests that never yield. */
function burn(fake: FakeSession, count: number, label = "burning request"): void {
	for (let i = 1; i <= count; i++) fake.say(assistantText(`${label} ${i}`));
}

/** Never yields: budget 2 → stop at 3, grace exhausted at 3 + 5 = 8. */
const stubborn = (fake: FakeSession, index: number) => index === 1 && burn(fake, 8);

/** Root and worker session files a persisted-agent scan can restore. */
async function writeWorkerSession(dir: string, id: string) {
	const rootSessionFile = `${dir}/main.jsonl`;
	const workerSessionFile = `${dir}/main/${id}.jsonl`;
	const timestamp = "2026-08-13T17:14:48.000Z";
	await Bun.write(rootSessionFile, "");
	await Bun.write(
		workerSessionFile,
		[
			JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: "/tmp" }),
			JSON.stringify({
				type: "session_init",
				id: "si",
				parentId: null,
				timestamp,
				systemPrompt: "system",
				task: "work",
				tools: ["read"],
			}),
		].join("\n"),
	);
	return { rootSessionFile, workerSessionFile };
}

async function restoredStatus(rootSessionFile: string, id: string) {
	const restored = new AgentRegistry();
	await registerPersistedSubagents(restored, rootSessionFile);
	return restored.get(id)?.status;
}

describe("runSubprocess soft request budget", () => {
	let tempDir: TempDir;

	const resetGlobals = () => {
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		IrcBus.resetGlobalForTests();
	};
	beforeEach(() => {
		resetGlobals();
		tempDir = TempDir.createSync("pi-soft-budget-");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		resetGlobals();
		tempDir[Symbol.dispose]();
	});

	function budgetOptions(id: string, overrides: Partial<ExecutorOptions> = {}): ExecutorOptions {
		return executorOptions({
			agent: scoutAgent,
			task: "inventory the api surface",
			id,
			settings: Settings.isolated({ "task.softRequestBudget": 2 }),
			artifactsDir: tempDir.path(),
			...overrides,
		});
	}

	let spawned: CreateAgentSessionOptions | undefined;

	/**
	 * Mock the spawn, whose session creation registers `id` as running (a revive passes the parked ref it reuses), and
	 * return the run.
	 */
	function runScout(
		id: string,
		fake: FakeSession,
		overrides: Partial<ExecutorOptions> = {},
		sessionFile: string | null = null,
	) {
		mockCreateAgentSession(options => {
			spawned = options;
			if (options.expectedAgentRef === null) {
				AgentRegistry.global().register({
					id,
					displayName: id,
					kind: "sub",
					session: fake.session,
					sessionFile,
					status: "running",
				});
			}
			return fake.session;
		});
		return runSubprocess(budgetOptions(id, overrides));
	}

	const expectAdoptedIdle = (id: string, fake: FakeSession) => {
		expect(AgentRegistry.global().get(id)?.status).toBe("idle");
		expect(AgentLifecycleManager.global().has(id)).toBe(true);
		expect(fake.disposes).toBe(0);
	};

	/** RPC frames for `bus`, plus a latch resolving at the next terminal lifecycle frame. */
	function rpcFrames(bus: EventBus, level: "progress" | "events") {
		const frames: RpcSubagentFrame[] = [];
		let latch: (() => void) | undefined;
		const registry = new RpcSubagentRegistry(bus, frame => {
			frames.push(frame);
			if (frame.type !== "subagent_lifecycle" || frame.payload.status === "started") return;
			latch?.();
			latch = undefined;
		});
		registry.setSubscriptionLevel(level);
		const nextTerminal = (): Promise<void> => {
			const deferred = Promise.withResolvers<void>();
			latch = deferred.resolve;
			return deferred.promise;
		};
		return { frames, registry, nextTerminal };
	}

	it("a budget stop drives one forced final yield and finishes as a normal completion", async () => {
		const id = "BudgetScout";
		let abortsAtReminder: number | undefined;
		const fake = scoutSession((handle, index) => {
			if (index === 1) {
				// Free-running exploration: budget 2 → stop threshold 3.
				for (let i = 1; i <= 3; i++) handle.say(assistantText(`exploring ${i}`, i === 3 ? "aborted" : "stop"));
				return;
			}
			// The forced wrap-up reminder: answer it with a terminal yield.
			abortsAtReminder = handle.aborts;
			handle.say(yieldCall("tool-forced-yield", { data: { report: "partial findings" } }));
			handle.emit(yieldEnd({ report: "partial findings" }, { id: "tool-forced-yield" }));
		});
		const parentSessionFile = `${tempDir.path()}/parent.jsonl`;

		const result = await runScout(id, fake, { sessionFile: parentSessionFile, outputSchema: {} });

		// One abort stops the free-running turn before the reminder; the later one is the post-yield terminate.
		expect(abortsAtReminder).toBe(1);
		expect(fake.prompts).toHaveLength(2);
		expect(fake.prompts[1]?.options).toMatchObject({ synthetic: true, toolChoice: { type: "tool", name: "yield" } });
		expect(fake.sentUserMessages).toContainEqual({
			content: buildBudgetNotice(2, 2),
			options: { deliverAs: "steer", attribution: "agent" },
		});
		expect(spawned?.sessionManager?.getHeader()?.parentSession).toBe(parentSessionFile);
		expect(result).toMatchObject({ aborted: false, exitCode: 0 });
		expect(result.abortReason).toBeUndefined();
		expect(JSON.parse(result.output)).toEqual({ report: "partial findings" });
		expectAdoptedIdle(id, fake);
	});

	it.each([
		[true, "numbered `key`", "Terminal `yield` only"],
		[false, "Terminal `yield` only", "numbered `key`"],
	])("a budget stop prompts a session with workpool items %p to yield %s", async (workPool, expected, absent) => {
		const fake = scoutSession((handle, index) => {
			if (index === 1) {
				for (let i = 1; i <= 3; i++) handle.say(assistantText(`exploring ${i}`, i === 3 ? "aborted" : "stop"));
				return;
			}
			handle.say(yieldCall("tool-forced-yield", { data: { report: "partial findings" } }));
			handle.emit(yieldEnd({ report: "partial findings" }, { id: "tool-forced-yield" }));
		});
		Object.assign(fake.session, { getWorkPoolYieldItems: () => (workPool ? [{ id: "batch#1", index: 1 }] : []) });
		await runScout("BudgetPoolScout", fake, { outputSchema: {} });
		expect(fake.prompts[1]?.options).toMatchObject({ synthetic: true, toolChoice: { type: "tool", name: "yield" } });
		expect(fake.prompts[1]?.text).toContain(expected);
		expect(fake.prompts[1]?.text).not.toContain(absent);
	});

	const keyedEnd = (
		id: string,
		key: number,
		batch: { batchOpen?: true; complete?: true } = {},
	): AgentSessionEvent => ({
		type: "tool_execution_end",
		toolCallId: id,
		toolName: "yield",
		result: {
			content: [{ type: "text", text: "Result submitted." }],
			details: { status: "success", key, data: `item ${key}`, type: ["notes"], ...batch },
		},
		isError: false,
	});
	const twoKeyedYields = {
		role: "assistant",
		content: [
			{ type: "toolCall", id: "first", name: "yield", arguments: { key: 1, data: "item 1" } },
			{ type: "toolCall", id: "second", name: "yield", arguments: { key: 2, data: "item 2" } },
		],
		stopReason: "toolUse",
	};
	const twoItemPool = {
		getWorkPoolYieldItems: () => [
			{ id: "batch#1", index: 1 },
			{ id: "batch#2", index: 2 },
		],
	};

	it.each([
		["the forced last reminder", true],
		["a free-running turn", false],
	])("under %s, a sibling's result landing after the completing yield keeps the run delivered", async (_, forced) => {
		// Key 1 reached the tool last and completed the pool, but key 2's slower `tool_result` hook
		// delivers its non-completing result after it.
		const fake = scoutSession((handle, index) => {
			if (forced && index === 1) {
				for (let i = 1; i <= 3; i++) handle.say(assistantText(`exploring ${i}`, i === 3 ? "aborted" : "stop"));
				return;
			}
			handle.say(twoKeyedYields);
			handle.emit(keyedEnd("first", 1, { complete: true }));
			handle.emit(keyedEnd("second", 2, forced ? { batchOpen: true } : {}));
		});
		Object.assign(fake.session, twoItemPool);

		const result = await runScout("LateSiblingScout", fake, { outputSchema: {} });

		expect(result).toMatchObject({ aborted: false, exitCode: 0 });
		expect(AgentRegistry.global().get("LateSiblingScout")?.lifecycle?.acceptedAt).toBeNumber();
		expect(fake.prompts).toHaveLength(forced ? 2 : 1);
		expect(result.extractedToolData?.yield).toHaveLength(2);
	});

	it("a forced message's earlier keyed yield does not run the budget check while a later yield is pending", async () => {
		const fake = scoutSession((handle, index) => {
			if (index === 1) {
				for (let i = 1; i <= 3; i++) handle.say(assistantText(`exploring ${i}`, i === 3 ? "aborted" : "stop"));
				return;
			}
			// Requests 4-7 sit inside the grace window; the forced message's own request is the 8th,
			// where the hard abort (3 + 5) fires once nothing it carries is still pending.
			burn(handle, 4, "extra request");
			handle.say(twoKeyedYields);
			handle.emit(keyedEnd("first", 1, { batchOpen: true }));
			handle.emit(keyedEnd("second", 2));
		});
		Object.assign(fake.session, twoItemPool);

		const result = await runScout("BatchBudgetScout", fake, { outputSchema: {} });

		expect(result.abortReason).toBeUndefined();
		expect(result.extractedToolData?.yield).toHaveLength(2);
	});

	it("a Cursor exec-resolved keyed yield that ran while its message streamed does not defer the budget forever", async () => {
		const fake = scoutSession((handle, index) => {
			if (index !== 1) return;
			// The yield's end counts a request and its message the 8th, the last the grace window (3 + 5)
			// allows, so no later `message_start` can run the check for it.
			burn(handle, 6);
			// Cursor runs its tools while the message streams: the yield ends before `message_end` names it.
			handle.emit({ type: "message_start", message: { role: "assistant", content: [] } });
			handle.emit({
				type: "tool_execution_start",
				toolCallId: "c1",
				toolName: "yield",
				args: { key: 1, data: "a" },
			});
			handle.emit(yieldEnd("a", { id: "c1", type: ["notes"] }));
			handle.say({
				role: "assistant",
				content: [
					Object.assign(
						{ type: "toolCall" as const, id: "c1", name: "yield", arguments: { key: 1, data: "a" } },
						{ [kCursorExecResolved]: true as const },
					),
				],
				stopReason: "toolUse",
			});
		});

		const result = await runScout("CursorYieldScout", fake, { outputSchema: {} });

		// A budget stop alone reports "budget"; the hard abort of a child that never yielded adds this suffix.
		expect(result.abortReason).toMatch(/did not yield when force-stopped/);
	});

	it("a yield that never reports its end does not defer the budget past the next message", async () => {
		const fake = scoutSession((handle, index) => {
			if (index !== 1) return;
			handle.say({
				role: "assistant",
				content: [{ type: "toolCall", id: "lost", name: "yield", arguments: { key: 1, data: "a" } }],
				stopReason: "toolUse",
			});
			handle.emit({ type: "message_start", message: { role: "assistant", content: [] } });
			burn(handle, 7);
		});

		const result = await runScout("LostYieldScout", fake, { outputSchema: {} });

		expect(result.abortReason).toMatch(/Soft request budget exceeded/);
	});

	it("a budget hard-abort keeps the kept-alive agent adopted and messageable via irc", async () => {
		const id = "StubbornScout";
		const eventBus = new EventBus();
		const rpc = rpcFrames(eventBus, "progress");
		const advised = () =>
			rpc.frames.find(frame => frame.type === "subagent_progress" && frame.payload.progress.advisor === true);
		const fake = scoutSession((handle, index) => {
			if (index !== 1) return;
			// Configuration alone must not show an advisor to remote observers.
			expect(advised()).toBeUndefined();
			// Model discovery can attach the runtime after the monitor subscribes.
			advisorActive.mockReturnValue(true);
			handle.say(assistantText("burning request 1"));
			expect(advised()).toMatchObject({ payload: { progress: { requests: 0 } } });
			// Losing the runtime later must not erase this run's advised history.
			advisorActive.mockReturnValue(false);
			burn(handle, 7);
		});
		const advisorActive = vi.spyOn(fake.session, "isAdvisorActive");

		const result = await runScout(id, fake, {
			eventBus,
			subagentEventBus: eventBus,
			agent: { ...scoutAgent, advisor: true },
		});

		expect(result.aborted).toBe(true);
		expect(result.abortReason).toMatch(/Soft request budget exceeded/);
		expect(result.advisor).toBe(true);
		// Resumable stop, not a terminal kill: the ref stays adopted and live.
		expectAdoptedIdle(id, fake);

		const expectRpcTurn = async (body: string, outcome: "woken" | "revived", advisedTurn: boolean) => {
			rpc.frames.length = 0;
			advisorActive.mockReturnValue(advisedTurn);
			const terminal = rpc.nextTerminal();
			expect((await new IrcBus().send({ from: "Main", to: id, body })).outcome).toBe(outcome);
			await terminal;
			expect(rpc.frames[0]).toMatchObject({ type: "subagent_lifecycle", payload: { id, status: "started" } });
			const firstProgress = rpc.frames.find(frame => frame.type === "subagent_progress");
			expect(firstProgress?.payload.progress.advisor === true).toBe(advisedTurn);
			// The badge must appear before the awakened agent emits its first request.
			if (advisedTurn) expect(firstProgress?.payload.progress.requests).toBe(0);
			expect(rpc.frames.at(-1)).toMatchObject({ type: "subagent_lifecycle", payload: { id, status: "completed" } });
		};

		await expectRpcTurn("resume your inventory", "woken", true);

		await AgentLifecycleManager.global().park(id);
		expect(AgentRegistry.global().get(id)?.status).toBe("parked");
		const parked = await SessionManager.open(`${tempDir.path()}/${id}.jsonl`);
		parked.appendMessage({ role: "user", content: "inventory the api surface", timestamp: Date.now() });
		await parked.flush();
		await parked.close();
		// Parking can rebuild an unadvised session; don't retain the prior turn's marker.
		await expectRpcTurn("resume after parking", "revived", false);
		rpc.registry.dispose();
	});

	it("fails an irc wake when the parked transcript has no message history", async () => {
		const id = "BlankScout";
		const fake = scoutSession(stubborn);

		expect((await runScout(id, fake)).aborted).toBe(true);
		await AgentLifecycleManager.global().park(id);
		expect(AgentRegistry.global().get(id)?.status).toBe("parked");

		const receipt = await new IrcBus().send({ from: "Main", to: id, body: "resume your inventory" });
		expect(receipt.outcome).toBe("failed");
		expect(receipt.error).toContain(`Cannot revive subagent "${id}"`);
		expect(receipt.error).toContain("no message history");
		expect(AgentRegistry.global().get(id)?.session ?? null).toBeNull();
	});

	it("a shutdown racing a budget hard-abort follows the shutdown release path", async () => {
		// Regression: a shutdown landing right after the grace hard-abort must supersede the budget reason,
		// so the subagent is released (disposed + unregistered, restorable as parked), not left adopted.
		const id = "RacedScout";
		const { rootSessionFile, workerSessionFile } = await writeWorkerSession(tempDir.path(), id);
		const controller = new AbortController();
		// abort #1 = budget soft-stop; abort #2 = the hard-abort. Shut down only on #2.
		const fake = scoutSession(stubborn, () => {
			if (fake.aborts >= 2 && !controller.signal.aborted) controller.abort(ASYNC_JOB_MANAGER_SHUTDOWN_REASON);
		});

		const result = await runScout(id, fake, { signal: controller.signal }, workerSessionFile);

		expect(result.aborted).toBe(true);
		expect(AgentRegistry.global().get(id)).toBeUndefined();
		expect(fake.disposes).toBeGreaterThanOrEqual(1);
		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(false);
		expect(await restoredStatus(rootSessionFile, id)).toBe("parked");
	});

	it("manager shutdown restores a running kept-alive agent as parked without a tombstone", async () => {
		const id = "ShutdownScout";
		const { rootSessionFile, workerSessionFile } = await writeWorkerSession(tempDir.path(), id);
		const promptStarted = Promise.withResolvers<void>();
		const promptStopped = Promise.withResolvers<void>();
		const fake = scoutSession(
			async (_handle, index) => {
				if (index !== 1) return;
				promptStarted.resolve();
				await promptStopped.promise;
			},
			() => promptStopped.resolve(),
		);
		const manager = new AsyncJobManager({ maxRunningJobs: 1 });
		AsyncJobManager.setInstance(manager);
		manager.register(
			"task",
			"shutdown regression",
			async ({ signal }) => (await runScout(id, fake, { signal }, workerSessionFile)).output,
			{ ownerId: "Main", agentId: id },
		);

		await promptStarted.promise;
		await manager.dispose({ timeoutMs: 1_000 });
		AsyncJobManager.setInstance(undefined);

		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(false);
		expect(AgentRegistry.global().get(id)).toBeUndefined();
		expect(await restoredStatus(rootSessionFile, id)).toBe("parked");
	});

	it("a foreground run its owner's process exit cuts off is released for restore like a manager shutdown", async () => {
		const id = "ForegroundScout";
		const { rootSessionFile, workerSessionFile } = await writeWorkerSession(tempDir.path(), id);
		const promptStarted = Promise.withResolvers<void>();
		const promptStopped = Promise.withResolvers<void>();
		const fake = scoutSession(
			async (_handle, index) => {
				if (index !== 1) return;
				promptStarted.resolve();
				await promptStopped.promise;
			},
			() => promptStopped.resolve(),
		);
		// The owner's process-exit dispose aborts its turn, and so the task call's signal, with this reason.
		const controller = new AbortController();
		const run = runScout(id, fake, { signal: controller.signal }, workerSessionFile);
		await promptStarted.promise;
		controller.abort(INTERRUPTED_TURN_ERROR);

		expect((await run).aborted).toBe(true);
		expect(await Bun.file(`${workerSessionFile}.tombstone`).exists()).toBe(false);
		expect(AgentRegistry.global().get(id)).toBeUndefined();
		expect(await restoredStatus(rootSessionFile, id)).toBe("parked");
	});

	it("a nested spawn reaches the root RPC surface through the inherited observability bus", async () => {
		const id = "WiringScout";
		// Separate session and observability buses, the way the CLI wires them.
		const treeBus = new EventBus();
		const rpc = rpcFrames(treeBus, "events");
		let inheritedBus: EventBus | undefined;
		const fake = scoutSession((handle, index) => {
			if (index !== 1) return;
			// The depth-2 executor publishes on the bus its spawner handed down.
			inheritedBus?.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: `${id}.Grandkid`,
				agent: "task",
				agentSource: "bundled",
				status: "started",
				parentToolCallId: "call-grandkid",
				index: 2,
			});
			handle.say(assistantText("settling"));
		});
		mockCreateAgentSession(options => {
			inheritedBus = options.subagentEventBus;
			// Session creation registers the spawned agent.
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				session: fake.session,
				status: "running",
			});
			return fake.session;
		});

		const terminal = rpc.nextTerminal();
		await runSubprocess(budgetOptions(id, { eventBus: new EventBus(), subagentEventBus: treeBus }));
		await terminal;

		expect(inheritedBus).toBe(treeBus);
		const lifecycleIds = rpc.frames.flatMap(frame => (frame.type === "subagent_lifecycle" ? [frame.payload.id] : []));
		expect(lifecycleIds).toContain(id);
		expect(lifecycleIds).toContain(`${id}.Grandkid`);
	});

	it("an aliased observability bus does not duplicate lifecycle frames", async () => {
		const id = "AliasScout";
		// An SDK caller wiring the same EventBus into both slots must not see every frame twice.
		const sharedBus = new EventBus();
		const settled: string[] = [];
		const terminal = Promise.withResolvers<void>();
		sharedBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, frame => {
			const payload = frame as { id?: string; status?: string };
			if (payload.id !== id || payload.status === "started") return;
			settled.push(payload.status ?? "");
			terminal.resolve();
		});
		const fake = scoutSession((handle, index) => index === 1 && handle.say(assistantText("settling")));

		await runScout(id, fake, { eventBus: sharedBus, subagentEventBus: sharedBus });
		await terminal.promise;

		expect(settled).toEqual(["completed"]);
	});

	it("a caller-signal abort keeps the kept-alive agent resumable via irc", async () => {
		const id = "CancelledScout";
		const controller = new AbortController();
		const fake = scoutSession((handle, index) => {
			if (index !== 1) return;
			handle.say(assistantText("working"));
			controller.abort();
		});

		expect((await runScout(id, fake, { signal: controller.signal })).aborted).toBe(true);
		expectAdoptedIdle(id, fake);

		expect((await new IrcBus().send({ from: "Main", to: id, body: "resume" })).outcome).toBe("woken");
	});

	it("attachIrcWakeTurnMonitor steers at budget and aborts wake turn at 1.5x budget", async () => {
		const id = "WakeBudgetScout";
		const eventBus = new EventBus();
		const lifecycleFrames: Array<{ status?: string }> = [];
		eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, frame => lifecycleFrames.push(frame as { status?: string }));
		const fake = scoutSession(() => {});
		AgentRegistry.global().register({
			id: "PeerAgent",
			displayName: "PeerAgent",
			kind: "sub",
			session: null,
			status: "idle",
		});
		AgentRegistry.global().register({ id, displayName: id, kind: "sub", session: fake.session, status: "running" });
		attachIrcWakeTurnMonitor(fake.session, {
			id,
			agent: scoutAgent,
			outputSchema: {},
			softRequestBudget: 2,
			softRequestBudgetNotice: true,
			eventBus,
		});
		const finishTurn = fake.wakeObserver()?.([ircRecord("PeerAgent", "wake up and work", "msg-1")]);
		if (!finishTurn) throw new Error("wake turn was not observed");

		fake.say(assistantText("first request"));
		expect(fake.sentUserMessages).toHaveLength(0);
		expect(fake.aborts).toBe(0);

		// Budget reached: steer with the budget notice.
		fake.say(assistantText("second request"));
		await Promise.resolve();
		expect(fake.sentUserMessages).toContainEqual({
			content: buildBudgetNotice(2, 2),
			options: { deliverAs: "steer", attribution: "agent" },
		});
		expect(fake.aborts).toBe(0);

		// Stop threshold (2 * 1.5 = 3) reached: abort the turn.
		fake.say(assistantText("third request"));
		expect(fake.aborts).toBe(1);

		const relay = IrcBus.global().wait("PeerAgent", { from: id }, 1000);
		await finishTurn(undefined);
		expect((await relay)?.body).toMatch(/Soft request budget exceeded \(3 requests; budget 2\)/);
		expect(lifecycleFrames.at(-1)?.status).toBe("aborted");
	});
});

describe("resolveSoftRequestBudget", () => {
	it.each([
		// [agent, configured budget, per-agent entries, resolved]
		["scout", 20, undefined, 20], // a configured budget lowers a bundled ceiling
		["sonic", 200, undefined, 100], // the bundled ceiling caps a higher configured budget
		["task", 20, undefined, 20], // no bundled entry: the configured budget
		["scout", 0, undefined, 0], // 0 stays disabled
		["scout", -5, undefined, 0], // negative budgets normalize to 0
		["scout", 20.9, undefined, 20], // fractional budgets truncate
		["lead", 200, { lead: 400 }, 400], // an agent entry beats the configured budget
		["scout", 200, { scout: 150 }, 150], // an agent entry beats the bundled ceiling
		["scout", 200, { lead: 400 }, 100], // agents without an entry keep bundled ceilings
		["task", 200, { lead: 0 }, 200], // an entry of 0 disables only that agent
		["lead", 200, { lead: 0 }, 0],
		["lead", 0, { lead: 400 }, 400], // an entry applies when the configured budget is disabled
		["task", 0, { lead: 400 }, 0],
	] as Array<[string, number, Record<string, number> | undefined, number]>)(
		"%s with budget %p and entries %j resolves to %p",
		(agent, configured, agentBudgets, expected) => {
			expect(resolveSoftRequestBudget(agent, configured, agentBudgets)).toBe(expected);
		},
	);
});

describe("task.agentSoftRequestBudget", () => {
	it("rejects entries that are not non-negative integer request counts", () => {
		for (const budget of [-1, 1.5, "400", [400]]) {
			expect(() => Settings.isolated({ "task.agentSoftRequestBudget": { lead: budget } })).toThrow(
				"Invalid task.agentSoftRequestBudget.lead",
			);
		}
		expect(() => Settings.isolated({ "task.agentSoftRequestBudget": [400] })).toThrow(
			"Invalid task.agentSoftRequestBudget:",
		);
	});

	it("lets a higher settings layer clear a lower layer's entry with null", async () => {
		using tempDir = TempDir.createSync("pi-agent-budget-");
		const agentDir = path.join(tempDir.path(), "agent");
		const overlay = path.join(tempDir.path(), "overlay.yml");
		await Bun.write(
			path.join(agentDir, "config.yml"),
			JSON.stringify({ task: { agentSoftRequestBudget: { scout: 150, lead: 400 } } }),
		);
		await Bun.write(overlay, JSON.stringify({ task: { agentSoftRequestBudget: { scout: null } } }));

		// Ambient overlays would join the layers under test.
		const previousConfigFiles = process.env.PI_CONFIG_FILES;
		delete process.env.PI_CONFIG_FILES;
		try {
			const settings = await Settings.loadReadOnly({ agentDir, cwd: tempDir.path(), configFiles: [overlay] });
			const agentBudgets = cfgTaskAgentSoftRequestBudget.get(settings);
			expect(resolveSoftRequestBudget("scout", 200, agentBudgets)).toBe(100);
			expect(resolveSoftRequestBudget("lead", 200, agentBudgets)).toBe(400);
		} finally {
			if (previousConfigFiles === undefined) delete process.env.PI_CONFIG_FILES;
			else process.env.PI_CONFIG_FILES = previousConfigFiles;
		}
	});
});
