import { describe, expect, spyOn, test } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcHostToolBridge } from "@oh-my-pi/pi-coding-agent/modes/rpc/host-tools";
import {
	dispatchRpcInputFrame,
	type PendingExtensionRequest,
	RpcInputDispatcher,
	type RpcInputFrameDeps,
	RpcPendingExtensionRequests,
	RpcShutdownCoordinator,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import type {
	RpcCommand,
	RpcExtensionUIResponse,
	RpcHostToolCallRequest,
	RpcHostToolCancelRequest,
	RpcResponse,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";

type OutputFrame = RpcResponse | object;
/** Answers one command type with the response's `data` (undefined for none); throwing fails the command. */
type Handler = (command: RpcCommand) => unknown;

const ok = (id: string | undefined, command: string, data?: unknown) =>
	({ id, type: "response", command, success: true, ...(data === undefined ? {} : { data }) }) as RpcResponse;
const failed = (id: string, command: string, error: string) => ({
	id,
	type: "response",
	command,
	success: false,
	error,
});

/** Input-frame deps whose commands are answered by `handlers`; unknown command types fail the test. */
function makeDeps(
	handlers: Partial<Record<RpcCommand["type"], Handler>>,
	pendingExtensionRequests?: Map<string, PendingExtensionRequest>,
) {
	const outputs: OutputFrame[] = [];
	const started: string[] = [];
	const deps: RpcInputFrameDeps = {
		handleCommand: async command => {
			started.push(command.id ?? command.type);
			const handler = handlers[command.type];
			if (!handler) throw new Error(`unexpected command type: ${command.type}`);
			return ok(command.id, command.type, await handler(command));
		},
		output: obj => {
			outputs.push(obj as OutputFrame);
		},
		errorResponse: (id, command, message) => failed(id ?? "", command, message) as RpcResponse,
		pendingExtensionRequests: pendingExtensionRequests ?? new Map<string, PendingExtensionRequest>(),
		onHostToolResult: () => {},
		onHostToolUpdate: () => {},
		onHostUriResult: () => {},
	};
	const ids = () => outputs.map(frame => (frame as RpcResponse).id);
	return { deps, outputs, started, ids, dispatcher: new RpcInputDispatcher({ deps }) };
}

function flushMicrotasks(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

const uiRequest = (id: string, message: string) => ({ type: "extension_ui_request", id, method: "input", message });

function requestExtensionInput(deps: RpcInputFrameDeps, id: string, message: string): Promise<RpcExtensionUIResponse> {
	const response = Promise.withResolvers<RpcExtensionUIResponse>();
	deps.pendingExtensionRequests.set(id, { resolve: response.resolve, reject: error => response.reject(error) });
	deps.output(uiRequest(id, message));
	return response.promise;
}

const bashData = (output: string, cancelled: boolean) => ({
	output,
	exitCode: cancelled ? -1 : 0,
	cancelled,
	truncated: false,
	totalLines: output ? 1 : 0,
	totalBytes: output.length,
	outputLines: output ? 1 : 0,
	outputBytes: output.length,
});
const cancelledBash = bashData("", true);

describe("dispatchRpcInputFrame", () => {
	test("bash is dispatched in the background so abort_bash preempts it (issue #4079 A)", async () => {
		const bash = Promise.withResolvers<unknown>();
		const { deps, outputs } = makeDeps({
			bash: () => bash.promise,
			abort_bash: () => undefined,
		});
		// Bash returns immediately without waiting for handleCommand.
		expect(dispatchRpcInputFrame({ id: "b1", type: "bash", command: "sleep 9999" }, deps)).toBeUndefined();
		await flushMicrotasks();
		expect(outputs).toHaveLength(0);

		// abort_bash runs serially past the pending bash and resolves after handleCommand completes.
		const abortAwait = dispatchRpcInputFrame({ id: "a1", type: "abort_bash" }, deps);
		expect(abortAwait).toBeInstanceOf(Promise);
		await abortAwait;
		expect(outputs).toEqual([ok("a1", "abort_bash")]);
		// As `session.abortBash()` would, the abort cancels the in-flight bash.
		bash.resolve(cancelledBash);
		// The background bash response arrives after abort_bash.
		await flushMicrotasks();
		expect(outputs).toEqual([ok("a1", "abort_bash"), ok("b1", "bash", cancelledBash)]);
	});

	test("bash handler errors surface as an error response on the background frame", async () => {
		const { deps, outputs } = makeDeps({
			bash: () => {
				throw new Error("kaboom");
			},
		});
		expect(dispatchRpcInputFrame({ id: "b2", type: "bash", command: "echo hi" }, deps)).toBeUndefined();
		await flushMicrotasks();
		await flushMicrotasks();
		expect(outputs).toEqual([failed("b2", "bash", "kaboom")]);
	});

	test("background bash task is exposed so EOF cleanup can await its response", async () => {
		const bash = Promise.withResolvers<unknown>();
		const { deps, outputs } = makeDeps({ bash: () => bash.promise });
		let trackedTask: Promise<void> | undefined;
		deps.trackBackgroundTask = task => {
			trackedTask = task;
		};
		expect(dispatchRpcInputFrame({ id: "b3", type: "bash", command: "echo done" }, deps)).toBeUndefined();
		expect(trackedTask).toBeInstanceOf(Promise);
		expect(outputs).toHaveLength(0);
		bash.resolve(bashData("done", false));
		await trackedTask;
		expect(outputs).toEqual([ok("b3", "bash", bashData("done", false))]);
	});
});

describe("RpcInputDispatcher", () => {
	test("control frames resolve extension UI requests while an ordinary command is active", async () => {
		const { deps, outputs, dispatcher } = makeDeps({
			get_state: async () => {
				const response = await requestExtensionInput(deps, "ui-active", "Continue?");
				return { agentInvoked: "value" in response && response.value === "continue" };
			},
		});
		dispatcher.dispatch({ id: "cmd-1", type: "get_state" });
		await flushMicrotasks();
		expect(outputs).toEqual([uiRequest("ui-active", "Continue?")]);
		dispatcher.dispatch({ type: "extension_ui_response", id: "ui-active", value: "continue" });
		await dispatcher.drain();
		expect(outputs).toEqual([uiRequest("ui-active", "Continue?"), ok("cmd-1", "get_state", { agentInvoked: true })]);
	});

	test("malformed frames emit a parse error without ending the input reader", () => {
		const { outputs, dispatcher } = makeDeps({});
		dispatcher.dispatch(null);
		expect(outputs).toEqual([
			expect.objectContaining({
				type: "response",
				command: "parse",
				success: false,
				error: expect.stringContaining("Failed to parse command:"),
			}),
		]);
	});

	test("ordinary commands stay serialized while first command is blocked", async () => {
		const releaseFirst = Promise.withResolvers<void>();
		const { started, ids, dispatcher } = makeDeps({ abort_retry: () => releaseFirst.promise, get_state: () => ({}) });
		dispatcher.dispatch({ id: "first", type: "abort_retry" });
		dispatcher.dispatch({ id: "second", type: "get_state" });
		await flushMicrotasks();
		expect(started).toEqual(["first"]);
		expect(ids()).toEqual([]);
		releaseFirst.resolve();
		await dispatcher.drain();
		expect(started).toEqual(["first", "second"]);
		expect(ids()).toEqual(["first", "second"]);
	});

	// Commands that wait on something outside the queue run beside it, so an abort still gets through.
	test.each<[string, RpcCommand]>([
		[
			"a steer_subagent waiting for the subagent to accept",
			{ id: "slow", type: "steer_subagent", subagentId: "SubagentA", message: "go" },
		],
		["a pending handoff", { id: "slow", type: "handoff" }],
		["a pending predict_word", { id: "slow", type: "predict_word", text: "The weath", cursor: 9 }],
	])("%s does not block a later abort", async (_name, slow) => {
		const release = Promise.withResolvers<void>();
		const { ids, dispatcher } = makeDeps({ [slow.type]: () => release.promise, abort: () => undefined });
		dispatcher.dispatch(slow);
		dispatcher.dispatch({ id: "abort", type: "abort" });
		await flushMicrotasks();
		expect(ids()).toEqual(["abort"]);
		release.resolve();
		await flushMicrotasks();
		expect(ids()).toEqual(["abort", "slow"]);
	});

	test("respond_sandbox_host and respond_sandbox_access overtake a blocked serial command and the commands queued behind it", async () => {
		const releaseSlow = Promise.withResolvers<void>();
		const { ids, dispatcher } = makeDeps({
			compact: () => releaseSlow.promise,
			get_sandbox: () => undefined,
			respond_sandbox_host: () => undefined,
			respond_sandbox_access: () => undefined,
		});

		dispatcher.dispatch({ id: "slow", type: "compact" });
		dispatcher.dispatch({ id: "queued", type: "get_sandbox" });
		dispatcher.dispatch({ id: "answer", type: "respond_sandbox_host", requestId: "r", decision: "deny" });
		dispatcher.dispatch({ id: "access", type: "respond_sandbox_access", requestId: "a", decision: "deny" });
		await flushMicrotasks();
		expect(ids()).toEqual(["answer", "access"]);

		releaseSlow.resolve();
		await dispatcher.drain();
		expect(ids()).toEqual(["answer", "access", "slow", "queued"]);
	});

	test("a prompt waits for an earlier session change without blocking a later abort", async () => {
		const reset = Promise.withResolvers<void>();
		const admission = Promise.withResolvers<void>();
		let currentSession = "old";
		let promptedSession: string | undefined;
		let background: Promise<void> | undefined;
		const { deps, ids, dispatcher } = makeDeps({
			new_session: async () => {
				await reset.promise;
				currentSession = "new";
				return { cancelled: false };
			},
			prompt: async () => {
				promptedSession = currentSession;
				await admission.promise;
			},
			abort: () => undefined,
		});
		deps.trackBackgroundTask = task => {
			background = task;
		};
		try {
			dispatcher.dispatch({ id: "reset", type: "new_session" });
			dispatcher.dispatch({ id: "prompt", type: "prompt", message: "use the new session" });
			dispatcher.dispatch({ id: "abort", type: "abort" });
			await flushMicrotasks();
			expect(promptedSession).toBeUndefined();
			reset.resolve();
			await dispatcher.drain();
			expect(promptedSession).toBe("new");
			expect(ids()).toEqual(["reset", "abort"]);
		} finally {
			reset.resolve();
			admission.resolve();
			await dispatcher.drain();
			await background;
		}
		expect(ids()).toEqual(["reset", "abort", "prompt"]);
	});

	test("serial command rejection emits an error response and does not poison the queue", async () => {
		const { outputs, dispatcher } = makeDeps({
			abort_retry: () => {
				throw new Error("retry controller exploded");
			},
			set_auto_retry: () => undefined,
		});
		dispatcher.dispatch({ id: "bad", type: "abort_retry" });
		dispatcher.dispatch({ id: "next", type: "set_auto_retry", enabled: true });
		await dispatcher.drain();
		expect(outputs).toEqual([
			failed("bad", "abort_retry", "retry controller exploded"),
			ok("next", "set_auto_retry"),
		]);
	});

	test("drain after EOF rejects active and queued host tool requests without emitting new calls", async () => {
		const disconnect = "RPC client disconnected before host tool execution completed";
		const hostToolFrames: Array<RpcHostToolCallRequest | RpcHostToolCancelRequest> = [];
		const bridge = new RpcHostToolBridge(frame => {
			hostToolFrames.push(frame);
		});
		const [tool] = bridge.setTools([
			{
				name: "host_wait",
				description: "Waits for host process",
				parameters: { type: "object", properties: {}, additionalProperties: false },
			},
		]);
		const { started, outputs, dispatcher } = makeDeps({
			get_state: command => tool.execute(`toolu_${command.id}`, {}),
		});
		dispatcher.dispatch({ id: "active", type: "get_state" });
		dispatcher.dispatch({ id: "queued", type: "get_state" });
		await flushMicrotasks();
		expect(started).toEqual(["active"]);
		expect(hostToolFrames).toEqual([
			expect.objectContaining({
				type: "host_tool_call",
				toolCallId: "toolu_active",
				toolName: "host_wait",
				arguments: {},
			}),
		]);
		bridge.close(disconnect);
		await dispatcher.drain();
		expect(started).toEqual(["active", "queued"]);
		expect(hostToolFrames).toHaveLength(1);
		expect(outputs).toEqual([failed("active", "get_state", disconnect), failed("queued", "get_state", disconnect)]);
	});

	test("drain after EOF rejects active and future extension UI requests", async () => {
		const disconnect = "RPC client disconnected before extension UI response completed";
		const pending = new RpcPendingExtensionRequests();
		const { deps, started, outputs, dispatcher } = makeDeps(
			{ get_state: command => requestExtensionInput(deps, `${command.id}-dialog`, `${command.id} dialog`) },
			pending,
		);
		dispatcher.dispatch({ id: "active", type: "get_state" });
		dispatcher.dispatch({ id: "queued", type: "get_state" });
		await flushMicrotasks();
		expect(started).toEqual(["active"]);
		expect(outputs).toEqual([uiRequest("active-dialog", "active dialog")]);
		pending.rejectAll(disconnect);
		await dispatcher.drain();
		expect(started).toEqual(["active", "queued"]);
		expect(outputs).toEqual([
			uiRequest("active-dialog", "active dialog"),
			failed("active", "get_state", disconnect),
			uiRequest("queued-dialog", "queued dialog"),
			failed("queued", "get_state", disconnect),
		]);
	});

	test("a prompt blocked on admission does not hold up abort (RPC queue must keep flowing during vision preprocessing)", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({ responses: [{ content: ["should not run before release"] }] });
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			}),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
		// Gate normalizeModelContextImages so admission spans time, like a slow vision-model description call.
		const normalizeStarted = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalizeSpy = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			normalizeStarted.resolve();
			await releaseNormalize.promise;
			return images;
		});
		try {
			let trackedPromptTask: Promise<void> | undefined;
			const { deps, outputs, dispatcher } = makeDeps({
				// Mirrors the real handler: the response is held until the message is admitted (or settles without it).
				prompt: async command => {
					const admitted = Promise.withResolvers<void>();
					const message = command.type === "prompt" ? command.message : "";
					const settled = session.prompt(message, { onPromptAdmitted: admitted.resolve }).catch(() => {});
					await Promise.race([admitted.promise, settled]);
				},
				abort: () => session.abort({ reason: "user-interrupt" }),
			});
			deps.trackBackgroundTask = task => {
				trackedPromptTask = task;
			};
			dispatcher.dispatch({ id: "p1", type: "prompt", message: "go while normalizing" });
			await normalizeStarted.promise;
			expect(trackedPromptTask).toBeInstanceOf(Promise);
			expect(outputs).toHaveLength(0);

			dispatcher.dispatch({ id: "a1", type: "abort" });
			// Bounded poll: if `prompt` serialized through the same chain, `abort` would never start.
			for (let i = 0; i < 50 && outputs.length === 0; i++) await flushMicrotasks();
			expect(outputs).toEqual([ok("a1", "abort")]);
			releaseNormalize.resolve();
			await trackedPromptTask;
			expect(outputs).toContainEqual(ok("p1", "prompt"));
		} finally {
			normalizeSpy.mockRestore();
			await session.dispose();
			authStorage.close();
		}
	});
});

describe("RpcShutdownCoordinator", () => {
	/** A coordinator whose performShutdown records its call count and how many frames were out when it ran. */
	function coordinatorWith(isShutdownRequested: () => boolean, outputs: OutputFrame[] = []) {
		const state = { calls: 0, outputsAtShutdown: -1 };
		const coordinator = new RpcShutdownCoordinator({
			isShutdownRequested,
			performShutdown: async () => {
				state.calls++;
				state.outputsAtShutdown = outputs.length;
			},
		});
		return { state, coordinator };
	}

	/** A background bash frame blocked on a gate, tracked by the coordinator as `runRpcMode` wires it. */
	function bashHarness(id: string) {
		const gate = Promise.withResolvers<unknown>();
		const { deps, outputs } = makeDeps({ bash: () => gate.promise });
		const shutdown = { requested: false };
		const { state, coordinator } = coordinatorWith(() => shutdown.requested, outputs);
		deps.trackBackgroundTask = task => coordinator.track(task);
		expect(dispatchRpcInputFrame({ id, type: "bash", command: "sleep 9999" }, deps)).toBeUndefined();
		return { gate, outputs, shutdown, state, coordinator };
	}

	test("deferred shutdown drains an in-flight background bash before performShutdown", async () => {
		const { gate, outputs, shutdown, state, coordinator } = bashHarness("s1");
		// An extension calls pi.shutdown() mid-bash; the input loop re-checks after its next serial frame.
		shutdown.requested = true;
		const check = coordinator.checkShutdownRequested();
		// The check stays pending while the bash owes its response: if it could resolve, it would win the race.
		expect(await Promise.race([check.then(() => "shutdown"), flushMicrotasks().then(() => "pending")])).toBe(
			"pending",
		);
		expect(state.calls).toBe(0);
		expect(outputs).toHaveLength(0);
		gate.resolve(cancelledBash);
		await check;
		expect(outputs).toEqual([ok("s1", "bash", cancelledBash)]);
		expect(state).toEqual({ calls: 1, outputsAtShutdown: 1 });
	});

	test("settle hook fires the deferred shutdown when no further client frames arrive", async () => {
		const { gate, outputs, shutdown, state } = bashHarness("s2");
		// The stdin loop is parked with no frames: only track()'s settle hook can trigger the shutdown.
		shutdown.requested = true;
		await flushMicrotasks();
		expect(state.calls).toBe(0);
		gate.resolve(cancelledBash);
		await flushMicrotasks();
		await flushMicrotasks();
		expect(outputs).toEqual([ok("s2", "bash", cancelledBash)]);
		expect(state).toEqual({ calls: 1, outputsAtShutdown: 1 });
	});

	test("concurrent triggers are latched: performShutdown runs exactly once", async () => {
		const { state, coordinator } = coordinatorWith(() => true);
		const gateA = Promise.withResolvers<void>();
		const gateB = Promise.withResolvers<void>();
		coordinator.track(gateA.promise);
		coordinator.track(gateB.promise);
		// Explicit trigger (input loop) races the settle hooks of both tasks.
		const check = coordinator.checkShutdownRequested();
		gateA.resolve();
		gateB.resolve();
		await check;
		await flushMicrotasks();
		await flushMicrotasks();
		expect(state.calls).toBe(1);
		// A later re-check reuses the latched sequence instead of re-running it.
		await coordinator.checkShutdownRequested();
		expect(state.calls).toBe(1);
	});

	test("no-op when shutdown was not requested", async () => {
		const { state, coordinator } = coordinatorWith(() => false);
		await coordinator.checkShutdownRequested();
		// A tracked task settling with the flag false never triggers shutdown.
		const gate = Promise.withResolvers<void>();
		coordinator.track(gate.promise);
		gate.resolve();
		await flushMicrotasks();
		await flushMicrotasks();
		expect(state.calls).toBe(0);
	});

	test("drain() waits for tasks tracked while draining", async () => {
		const { coordinator } = coordinatorWith(() => false);
		const gateA = Promise.withResolvers<void>();
		const gateB = Promise.withResolvers<void>();
		coordinator.track(gateA.promise);
		// When A settles, a new task B enters the set mid-drain.
		void gateA.promise.then(() => coordinator.track(gateB.promise));
		let drained = false;
		const drain = coordinator.drain().then(() => {
			drained = true;
		});
		gateA.resolve();
		await flushMicrotasks();
		expect(drained).toBe(false);
		gateB.resolve();
		await drain;
		expect(drained).toBe(true);
	});
});
