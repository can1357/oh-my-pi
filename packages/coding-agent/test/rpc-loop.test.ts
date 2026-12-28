import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import {
	RpcLoopController,
	type RpcLoopSend,
	type RpcLoopSession,
	type RpcLoopState,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-loop";
import { cfgLoopMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";
import { untilSettled } from "./helpers/rpc-settled";
import { waitFor } from "./helpers/t-coding-agen-34";

/** Text of a user message, whether its content is a string or text blocks. */
function userText(message: { role: string; content?: unknown }): string | undefined {
	if (message.role !== "user") return undefined;
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	return content
		.filter((block): block is { type: "text"; text: string } => block?.type === "text")
		.map(block => block.text)
		.join("");
}

describe("RPC /loop", () => {
	let client: RpcClient | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		if (directory) await removeWithRetries(directory);
		directory = undefined;
	});

	/** Starts the goal fixture as a real RPC child, recording its loop updates and notices. */
	async function start(options: { script: "idle" | "slow-idle" }) {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-loop-"));
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "goal-rpc-agent.ts")],
			cwd: directory,
			env: {
				PI_CODING_AGENT_DIR: directory,
				PI_NO_TITLE: "1",
				GOAL_RPC_CONTINUATION: "0",
				GOAL_RPC_SCRIPT: options.script,
			},
		});
		await client.start();
		const rpc = client;
		const loops: Array<RpcLoopState | null> = [];
		const notices: Array<{ type: string; level: string; message: string; source?: string }> = [];
		rpc.onLoopUpdated(loop => loops.push(loop));
		rpc.onSessionEvent(event => {
			if (event.type === "notice") notices.push(event as (typeof notices)[number]);
		});
		return { rpc, loops, notices };
	}

	/** Resolves once `count` user messages with `text` have started. */
	function userMessagesStarted(rpc: RpcClient, text: string, count: number): Promise<void> {
		const seen = Promise.withResolvers<void>();
		let started = 0;
		const unsubscribe = rpc.onSessionEvent(event => {
			if (event.type === "message_start" && userText(event.message) === text && ++started === count) {
				unsubscribe();
				seen.resolve();
			}
		});
		return withTimeout(seen.promise, 15_000, `${count} "${text}" messages never started`);
	}

	async function userTexts(rpc: RpcClient): Promise<string[]> {
		return (await rpc.getMessages()).map(message => userText(message)).filter(text => text !== undefined);
	}

	async function skillTurns(rpc: RpcClient): Promise<number> {
		return (await rpc.getMessages()).filter(
			message => message.role === "custom" && message.customType === "skill-prompt",
		).length;
	}

	/** Resolves once the loop ended and the session settled after its last turn. */
	async function loopEnded(rpc: RpcClient, action: () => Promise<unknown>): Promise<void> {
		const ended = Promise.withResolvers<void>();
		const unsubscribe = rpc.onLoopUpdated(loop => {
			if (loop === null) ended.resolve();
		});
		try {
			await action();
			await withTimeout(ended.promise, 15_000, "The loop never ended");
			await untilSettled(rpc, "Last turn", async () => {});
		} finally {
			unsubscribe();
		}
	}

	test("a count limit re-sends the prompt that many times, then ends the loop", async () => {
		const { rpc, loops, notices } = await start({ script: "idle" });
		const ended = Promise.withResolvers<void>();
		rpc.onLoopUpdated(loop => {
			if (loop === null) ended.resolve();
		});
		await rpc.prompt("/loop 2 say hi");
		await withTimeout(ended.promise, 15_000, "The loop never ended");
		await untilSettled(rpc, "Last turn", async () => {});

		expect(await userTexts(rpc)).toEqual(["say hi", "say hi", "say hi"]);
		expect(notices).toContainEqual({
			type: "notice",
			level: "info",
			source: "loop",
			message: expect.stringContaining("limit"),
		});
		expect(loops.at(-1)).toBeNull();
		const state = await rpc.getState();
		expect(state.loop).toBeNull();
		expect(state.isSettled).toBe(true);
		const goalTurns = (await rpc.getMessages()).filter(
			message => message.role === "custom" && message.customType === "goal-continuation",
		);
		expect(goalTurns).toEqual([]);
	}, 30_000);

	test("a bare /loop waits for a prompt; abort pauses it; the next prompt resumes it; /loop off ends it", async () => {
		const { rpc } = await start({ script: "slow-idle" });
		await rpc.promptAndWait("/loop");
		expect((await rpc.getState()).loop).toEqual({ state: "waiting" });

		// The first model call stalls, so the loop is running its first turn.
		await rpc.prompt("work");
		await rpc.promptAndWait("/goaltest-await-stall");
		expect((await rpc.getState()).loop).toEqual({ state: "running" });

		await untilSettled(rpc, "Aborted turn", () => rpc.abort());
		expect((await rpc.getState()).loop).toEqual({ state: "paused" });
		expect(await userTexts(rpc)).toEqual(["work"]);

		// The next prompt becomes the loop prompt; let it repeat once, then end the loop.
		const repeated = userMessagesStarted(rpc, "next", 2);
		await rpc.prompt("next");
		await repeated;
		expect((await rpc.getState()).loop?.state).toBe("running");
		await untilSettled(rpc, "Loop off", () => rpc.promptAndWait("/loop off"));
		expect((await rpc.getState()).loop).toBeNull();
		const texts = await userTexts(rpc);
		expect(texts[0]).toBe("work");
		expect(texts.slice(1).every(text => text === "next")).toBe(true);
		await rpc.getState();
		expect(await userTexts(rpc)).toEqual(texts);
	}, 30_000);

	test("a local extension command never becomes the loop prompt; the next prompt that reaches the agent does", async () => {
		const { rpc } = await start({ script: "idle" });
		await rpc.promptAndWait("/loop 1");
		await rpc.promptAndWait("/goaltest-navigate-here");
		expect((await rpc.getState()).loop).toMatchObject({ state: "waiting" });

		const ended = Promise.withResolvers<void>();
		rpc.onLoopUpdated(loop => {
			if (loop === null) ended.resolve();
		});
		await rpc.prompt("task");
		await withTimeout(ended.promise, 15_000, "The loop never ended");
		await untilSettled(rpc, "Last turn", async () => {});
		expect(await userTexts(rpc)).toEqual(["task", "task"]);
	}, 30_000);

	test("an --until condition that succeeds ends the loop before the next iteration", async () => {
		const { rpc, notices } = await start({ script: "idle" });
		const ended = Promise.withResolvers<void>();
		rpc.onLoopUpdated(loop => {
			if (loop === null) ended.resolve();
		});
		await rpc.prompt("/loop --until 'true' go");
		await withTimeout(ended.promise, 15_000, "The loop never ended");
		await untilSettled(rpc, "Last turn", async () => {});

		expect(await userTexts(rpc)).toEqual(["go"]);
		expect(notices.some(notice => notice.source === "loop")).toBe(true);
		expect((await rpc.getState()).loop).toBeNull();
	}, 30_000);

	test("a host session change ends the loop", async () => {
		const { rpc, notices } = await start({ script: "slow-idle" });
		await rpc.prompt("/loop 5 a");
		await rpc.promptAndWait("/goaltest-await-stall");
		await untilSettled(rpc, "New session", () => rpc.newSession());

		expect((await rpc.getState()).loop).toBeNull();
		expect(notices).toContainEqual({
			type: "notice",
			level: "info",
			source: "loop",
			message: expect.stringContaining("session"),
		});
		await untilSettled(rpc, "Prompt b", () => rpc.promptAndWait("b"));
		expect(await userTexts(rpc)).toEqual(["b"]);
	}, 30_000);

	test("/loop 2 /skill:x runs the skill as a skill, then repeats it twice", async () => {
		const { rpc } = await start({ script: "idle" });
		await loopEnded(rpc, () => rpc.prompt("/loop 2 /skill:goaltest"));
		expect(await skillTurns(rpc)).toBe(3);
		const marks = (await rpc.getMessages()).flatMap(message =>
			message.role === "custom" && message.customType === "skill-prompt"
				? [(message.details as { typedRequest?: unknown }).typedRequest]
				: [],
		);
		expect(marks).toEqual([true, true, true]);
		expect(await userTexts(rpc)).toEqual([]);
	}, 30_000);

	test("a skill prompt sent to a waiting loop becomes its loop prompt", async () => {
		const { rpc } = await start({ script: "idle" });
		await rpc.promptAndWait("/loop 1");
		await loopEnded(rpc, () => rpc.prompt("/skill:goaltest"));
		expect(await skillTurns(rpc)).toBe(2);
	}, 30_000);

	test("a command's prompt repeated by the loop still says which of its words the user typed", async () => {
		const { rpc } = await start({ script: "idle" });
		await rpc.promptAndWait("/loop 1");
		await loopEnded(rpc, () => rpc.prompt("/guided-goal tighten tests"));
		const sent = (await rpc.getMessages()).filter(message => message.role === "user");
		expect(sent.map(message => message.typedRequest)).toEqual(["tighten tests", "tighten tests"]);
		expect(userText(sent[1]!)).toBe(userText(sent[0]!)!);
	}, 30_000);

	test("a prompt its preflight refuses leaves the loop waiting for the next one", async () => {
		const { rpc } = await start({ script: "idle" });
		await rpc.promptAndWait("/loop 1");
		await rpc.promptAndWait("/goaltest-drop-key");
		await rpc.prompt("refused").catch(() => {});
		await waitFor(async () => (await rpc.getState()).loop?.state === "waiting");
		await rpc.promptAndWait("/goaltest-restore-key");

		await loopEnded(rpc, () => rpc.prompt("task"));
		const texts = await userTexts(rpc);
		expect(texts.filter(text => text === "task")).toHaveLength(2);
		expect(texts.filter(text => text === "refused").length).toBeLessThan(2);
	}, 30_000);

	test("a queued prompt the host takes back is no longer the loop prompt", async () => {
		const { rpc } = await start({ script: "slow-idle" });
		// An unrelated turn streams, so the next prompt is queued behind it.
		await rpc.prompt("work");
		await rpc.promptAndWait("/goaltest-await-stall");
		await rpc.promptAndWait("/loop 1");
		await rpc.prompt("task", undefined, "followUp");
		await waitFor(async () => (await rpc.getState()).loop?.state === "running");

		await rpc.removeQueuedMessage("task", "followUp");
		expect((await rpc.getState()).loop).toEqual({ state: "waiting", limit: expect.anything() });
		await untilSettled(rpc, "Released turn", () => rpc.promptAndWait("/goaltest-release"));
		expect(await userTexts(rpc)).toEqual(["work"]);
		expect((await rpc.getState()).loop?.state).toBe("waiting");
	}, 30_000);

	test("a /loop with bad arguments is refused locally", async () => {
		const { rpc } = await start({ script: "idle" });
		await rpc.promptAndWait("/loop 0");
		const state = await rpc.getState();
		expect(state.loop).toBeNull();
		expect(await userTexts(rpc)).toEqual([]);
	}, 30_000);
});

/** Mutable state of the fake session a unit-tested loop drives. */
interface FakeLoopState {
	sessionId: string;
	isStreaming: boolean;
	isCompacting: boolean;
	hasAdmittedSubmission: boolean;
	compactions: number;
	/** `waitForIdle` calls: one per readiness check of the controller. */
	idleChecks: number;
	/** Iterations the controller abandoned before sending. */
	drops: number;
}

/** A loop controller over a fake session, and what it sent and reported. */
interface FakeLoop {
	controller: RpcLoopController;
	state: FakeLoopState;
	settings: Settings;
	sent: string[];
	notices: string[];
	/** The default send of `prompt`: it fails while another submission holds the session. */
	send(prompt: string): RpcLoopSend;
	/** Turns the loop on with `args` and lets its first prompt run and yield. */
	begin(args: string, prompt: string): Promise<void>;
}

describe("RpcLoopController", () => {
	const agentEnd = { type: "agent_end", messages: [] } as unknown as AgentSessionEvent;

	/**
	 * Builds a controller over a fake idle session whose busy fields the test flips.
	 *
	 * @param options the loop mode and the session steps a test overrides
	 * @returns the controller, the fake's state and what the loop sent and reported
	 */
	async function fakeLoop(options: {
		mode: "prompt" | "compact" | "reset";
		waitForIdle?: (fake: FakeLoop) => void;
		compact?: (fake: FakeLoop) => void;
		prepare?: (fake: FakeLoop, prompt: string, stale: () => boolean) => Promise<RpcLoopSend | null>;
	}): Promise<FakeLoop> {
		const settings = await Settings.init({ inMemory: true, cwd: os.tmpdir() });
		cfgLoopMode.set(settings, options.mode);
		const state: FakeLoopState = {
			sessionId: "first",
			isStreaming: false,
			isCompacting: false,
			hasAdmittedSubmission: false,
			compactions: 0,
			idleChecks: 0,
			drops: 0,
		};
		const session = {
			settings,
			sessionManager: {
				getSessionId: () => state.sessionId,
				getCwd: () => os.tmpdir(),
				getSessionFile: () => undefined,
			},
			isDisposed: false,
			get isStreaming() {
				return state.isStreaming;
			},
			isRunActive: false,
			get isCompacting() {
				return state.isCompacting;
			},
			get hasAdmittedSubmission() {
				return state.hasAdmittedSubmission;
			},
			queuedMessageCount: 0,
			isSessionTransitioning: false,
			waitForIdle: async () => {
				state.idleChecks++;
				options.waitForIdle?.(fake);
			},
			compact: async () => {
				state.compactions++;
				options.compact?.(fake);
			},
		};
		const controller = new RpcLoopController(session as unknown as RpcLoopSession, {
			onUpdate: () => {},
			onNotice: (_level, message) => fake.notices.push(message),
			onIterationDropped: () => {
				state.drops++;
			},
			prepare: async (prompt, stale) => (options.prepare ? options.prepare(fake, prompt, stale) : fake.send(prompt)),
		});
		const fake: FakeLoop = {
			controller,
			state,
			settings,
			sent: [],
			notices: [],
			send: prompt => () => {
				if (state.isCompacting || state.hasAdmittedSubmission) return Promise.reject(new Error("AgentBusyError"));
				fake.sent.push(prompt);
				return Promise.resolve(true);
			},
			begin: async (args, prompt) => {
				controller.command(args);
				await controller.capture(prompt, async onReachedAgent => {
					onReachedAgent();
					return true;
				});
				controller.observe(agentEnd);
			},
		};
		return fake;
	}

	// The controller re-checks a compaction on a real timer, so these tests wait on its readiness checks.
	test("a compaction that starts while the --until gate runs holds the iteration until it ends", async () => {
		// The second readiness check is the one right after the gate.
		const { controller, state, sent, begin } = await fakeLoop({
			mode: "prompt",
			waitForIdle: fake => {
				if (fake.state.idleChecks === 2) fake.state.isCompacting = true;
			},
		});
		await begin("--until 'exit 1' go", "go");

		await waitFor(() => state.idleChecks >= 4);
		expect(sent).toEqual([]);
		expect(controller.iterationPending).toBe(true);

		state.isCompacting = false;
		await waitFor(() => sent.length === 1);
		expect(sent).toEqual(["go"]);
		expect(controller.state?.state).toBe("running");
	});

	test("a host turn during the --until gate makes the gate run again before the loop counts", async () => {
		const flag = path.join(os.tmpdir(), `omp-loop-gate-${process.pid}-${Date.now()}`);
		const { controller, state, sent, begin } = await fakeLoop({ mode: "prompt" });
		try {
			// The condition runs in bash, where an unquoted Windows path would lose its backslashes.
			await begin(`--until 'sleep 0.3; test -f ${flag.replaceAll("\\", "/")}' go`, "go");
			// A host turn starts while the gate's command runs; the gate says "continue".
			await waitFor(() => state.idleChecks >= 1);
			state.hasAdmittedSubmission = true;
			await waitFor(() => state.idleChecks >= 3);

			// The host turn meets the --until condition and yields.
			await Bun.write(flag, "");
			state.hasAdmittedSubmission = false;
			controller.observe(agentEnd);
			await waitFor(() => controller.state === null);
			expect(sent).toEqual([]);
		} finally {
			await fs.rm(flag, { force: true });
		}
	});

	test("a host prompt admitted during a loop compaction runs first; the counted iteration follows it", async () => {
		const { controller, state, sent, begin } = await fakeLoop({
			mode: "compact",
			compact: fake => {
				fake.state.hasAdmittedSubmission = true;
			},
		});
		await begin("1 go", "go");
		await waitFor(() => state.compactions === 1);
		const checks = state.idleChecks;
		await waitFor(() => state.idleChecks >= checks + 2);
		expect(sent).toEqual([]);

		// The host turn yields; the iteration counted before it is sent, and only once.
		state.hasAdmittedSubmission = false;
		controller.observe(agentEnd);
		await waitFor(() => sent.length === 1);
		controller.observe(agentEnd);
		await waitFor(() => controller.state === null);
		expect(sent).toEqual(["go"]);
		expect(state.compactions).toBe(1);
	});

	test("a host prompt admitted just as the last readiness check returns holds the counted iteration", async () => {
		let armed = false;
		let busy = false;
		const fake = await fakeLoop({
			mode: "prompt",
			prepare: async (fake, prompt) => {
				armed = true;
				return fake.send(prompt);
			},
		});
		// The check after the build reads "idle"; a host prompt is admitted before the loop resumes from it.
		Object.defineProperty(fake.state, "hasAdmittedSubmission", {
			get: () => {
				if (armed && !busy) {
					armed = false;
					queueMicrotask(() => {
						busy = true;
						setTimeout(() => {
							busy = false;
						}, 50);
					});
				}
				return busy;
			},
		});
		await fake.begin("1 go", "go");
		await waitFor(() => fake.sent.length === 1);
		expect(fake.sent).toEqual(["go"]);
		expect(fake.state.drops).toBe(0);
	});

	test("/loop off just as the readiness check before a compaction returns starts no compaction", async () => {
		let armed = true;
		const fake = await fakeLoop({ mode: "compact" });
		// The check right before the compaction reads "idle"; /loop off lands before the loop resumes from it.
		Object.defineProperty(fake.state, "hasAdmittedSubmission", {
			get: () => {
				if (armed && fake.state.idleChecks === 1) {
					armed = false;
					queueMicrotask(() => fake.controller.command("off"));
				}
				return false;
			},
		});
		await fake.begin("3 go", "go");
		await waitFor(() => fake.state.drops === 1);
		expect(fake.state.compactions).toBe(0);
		expect(fake.controller.state).toBeNull();
	});

	test("a reset loop mode refuses /loop over RPC", async () => {
		const { controller } = await fakeLoop({ mode: "reset" });
		expect(controller.command("3 go")).toEqual({ error: expect.stringContaining("reset") });
		expect(controller.state).toBeNull();
	});

	test("a turn that cannot queue the inline prompt refuses /loop before turning it on", async () => {
		const { controller, state } = await fakeLoop({ mode: "prompt" });
		state.isStreaming = true;
		expect(controller.command("3 go")).toEqual({ error: expect.stringContaining("busy") });
		expect(controller.state).toBeNull();
		// Without a prompt nothing is sent, and a queueable prompt waits behind the running turn.
		expect(controller.command("3")).toEqual({ message: "Loop mode enabled.", prompt: undefined });
		expect(controller.command("go", { queued: true })).toEqual({ prompt: "go" });
	});

	test("switching loop.mode to reset while a loop runs ends it before its next iteration", async () => {
		const { controller, settings, sent, notices, begin } = await fakeLoop({ mode: "prompt" });
		await begin("3 go", "go");
		cfgLoopMode.set(settings, "reset");
		await waitFor(() => controller.state === null);
		expect(sent).toEqual([]);
		expect(notices).toEqual([expect.stringContaining("reset")]);
	});

	test("an iteration whose prompt fails before its turn pauses the loop and says why", async () => {
		const { controller, notices, begin } = await fakeLoop({
			mode: "prompt",
			prepare: async () => () => Promise.reject(new Error("No API key for anthropic")),
		});
		await begin("3 go", "go");
		await waitFor(() => controller.state?.state === "paused");
		expect(notices).toEqual([expect.stringContaining("No API key for anthropic")]);
	});

	test.each([
		["/loop off", (controller: RpcLoopController): void => void controller.command("off")],
		[
			"a session change",
			(controller: RpcLoopController, state: { sessionId: string }): void => {
				state.sessionId = "second";
				controller.checkSession();
			},
		],
	] as const)("%s while a skill loop prompt loads stops it before it renders", async (_label, act) => {
		const building = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let rendered = false;
		const { controller, state, sent, begin } = await fakeLoop({
			mode: "prompt",
			prepare: async (fake, prompt, stale) => {
				building.resolve();
				await release.promise;
				// Rendering can write to the transcript, so a left-behind build must stop before it.
				if (stale()) return null;
				rendered = true;
				return fake.send(prompt);
			},
		});
		await begin("go", "/skill:x");
		await withTimeout(building.promise, 5_000, "The skill build never started");
		act(controller, state);
		release.resolve();
		await waitFor(() => state.drops === 1);
		expect(rendered).toBe(false);
		expect(sent).toEqual([]);
		expect(controller.iterationPending).toBe(false);
	});

	test.each([
		["an abort", "paused", (controller: RpcLoopController): void => controller.stopForHostAbort()],
		["a new /loop prompt", "waiting", (controller: RpcLoopController): void => void controller.command("next")],
	] as const)(
		"a skill build that fails after %s leaves the loop it left behind alone",
		async (_label, expected, act) => {
			const building = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { controller, state, sent, notices, begin } = await fakeLoop({
				mode: "prompt",
				prepare: async () => {
					building.resolve();
					await release.promise;
					throw new Error("skill file vanished");
				},
			});
			await begin("go", "/skill:x");
			await withTimeout(building.promise, 5_000, "The skill build never started");
			act(controller);
			release.resolve();
			await waitFor(() => state.drops === 1);
			expect(controller.state?.state).toBe(expected);
			expect(notices).toEqual([]);
			expect(sent).toEqual([]);
		},
	);
});
