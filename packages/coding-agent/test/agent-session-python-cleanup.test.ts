import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as pythonExecutor from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type { PythonResult } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type { PythonKernel as PythonKernelInstance } from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import * as pythonKernel from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	type CreateAgentSessionOptions,
	createAgentSession,
	type ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { EvalRunner } from "@oh-my-pi/pi-coding-agent/session/eval-runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";

const OK_EXECUTION = { status: "ok", cancelled: false, timedOut: false, stdinRequested: false } as const;
const DISPOSING_ERROR = "Python execution is unavailable while session disposal is in progress";

/** Kernel double; `block()` holds executions of one code string until its `gate` settles. */
class FakeKernel {
	readonly id = Snowflake.next();
	readonly pythonPath = "/fake/python";
	readonly executeCalls: string[] = [];
	readonly #death = Promise.withResolvers<void>();
	#blocked?: {
		code: string;
		gate: PromiseWithResolvers<typeof OK_EXECUTION>;
		onStart: () => void;
		abortable: boolean;
	};
	shutdownCalls = 0;
	alive = true;

	/** `started` resolves once `starts` blocked executions are running; aborts reject them unless `abortable` is false. */
	block(code: string, { abortable = true, starts = 1 } = {}) {
		const gate = Promise.withResolvers<typeof OK_EXECUTION>();
		const started = Promise.withResolvers<void>();
		let running = 0;
		const onStart = () => {
			if (++running >= starts) started.resolve();
		};
		this.#blocked = { code, gate, abortable, onStart };
		return { gate, started: started.promise };
	}

	isAlive(): boolean {
		return this.alive;
	}

	whenDead(): Promise<void> {
		return this.#death.promise;
	}

	async execute(code: string, options?: { signal?: AbortSignal }): Promise<typeof OK_EXECUTION> {
		this.executeCalls.push(code);
		const blocked = this.#blocked;
		if (code !== blocked?.code) return OK_EXECUTION;
		blocked.onStart();
		const signal = options?.signal;
		if (!blocked.abortable || !signal) return await blocked.gate.promise;
		const aborted = Promise.withResolvers<never>();
		const onAbort = () => aborted.reject(new DOMException("Aborted", "AbortError"));
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		return await Promise.race([blocked.gate.promise, aborted.promise]);
	}

	async ping(): Promise<boolean> {
		return this.alive;
	}

	async shutdown() {
		this.shutdownCalls += 1;
		this.alive = false;
		this.#death.resolve();
		this.#blocked?.gate.reject(new Error("Kernel shut down during execution"));
		return { confirmed: true };
	}
}

const pythonResult = (output: string, cancelled = false): PythonResult => ({
	output,
	exitCode: cancelled ? undefined : 0,
	cancelled,
	truncated: false,
	totalLines: 1,
	totalBytes: output.length,
	outputLines: 1,
	outputBytes: output.length,
	displayOutputs: [],
	stdinRequested: false,
});

/**
 * Python is available and `PythonKernel.start` yields the supplied kernels in order, repeating the last.
 * Refuse to hand out a shut-down kernel: the executor would replace it on a loop of microtasks
 * that prevents the test timeout from firing.
 */
function mockKernelStart(first: FakeKernel, ...remaining: FakeKernel[]) {
	vi.spyOn(pythonKernel, "checkPythonKernelAvailability").mockResolvedValue({ ok: true });
	let next = first;
	return vi.spyOn(pythonKernel.PythonKernel, "start").mockImplementation(async () => {
		const kernel = next;
		next = remaining.shift() ?? kernel;
		if (!kernel.isAlive()) throw new Error("FakeKernel start: the kernel to serve was already shut down");
		return kernel as unknown as PythonKernelInstance;
	});
}

const throwing = (message: string) => () => {
	throw new Error(message);
};

/** Runs code directly through the executor as kernel owner `owner` of session `sessionId`. */
const executeAs = (owner: string, cwd: string, sessionId: string, code: string) =>
	pythonExecutor.executePython(code, { cwd, sessionId, kernelMode: "session", kernelOwnerId: owner });

/** Spies the executor for paths that must never reach it. */
const spyUnreachedExecutor = () => vi.spyOn(pythonExecutor, "executePython").mockResolvedValue(pythonResult("late"));

/** Makes positive sleeps immediate; the returned check asserts dispose slept toward its 3s Python-drain timeout. */
function skipSleeps(): () => void {
	const realSleep = Bun.sleep.bind(Bun);
	const sleepSpy = vi.spyOn(Bun, "sleep").mockImplementation((duration?: number | Date) => {
		if (typeof duration === "number" && duration > 0) return Promise.resolve();
		return realSleep(duration ?? 0);
	});
	return () =>
		expect(sleepSpy.mock.calls.some(([ms]) => typeof ms === "number" && ms >= 2900 && ms <= 3000)).toBe(true);
}

// Shared in-memory auth and registry: per-session discovery opens <agentDir>/auth.db and rebuilds the model
// cache (~1s each). A separate agentDir per session keeps per-agent SQLite handles off the project dir on Windows.
const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage);

describe("AgentSession python cleanup", () => {
	const tempDirs: TempDir[] = [];
	const sessions: AgentSession[] = [];
	let tempDir: TempDir;
	let cwd: string;
	let originalNullPrompt: string | undefined;

	beforeEach(() => {
		originalNullPrompt = Bun.env.NULL_PROMPT;
		Bun.env.NULL_PROMPT = "true";
		tempDir = TempDir.createSync(`pi-agent-session-python-cleanup-${Snowflake.next()}-`);
		tempDirs.push(tempDir);
		cwd = tempDir.join("project");
		fs.mkdirSync(cwd, { recursive: true });
	});

	afterEach(async () => {
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
		if (originalNullPrompt === undefined) delete Bun.env.NULL_PROMPT;
		else Bun.env.NULL_PROMPT = originalNullPrompt;
		vi.restoreAllMocks();
		AgentStorage.close();
		await pythonExecutor.disposeAllKernelSessions();
		await Bun.sleep(0);
		// Best-effort cleanup: createAgentSession opens AgentStorage inside agentDir that
		// may outlive the test. On Windows the leaked SQLite handles keep the dir locked;
		// swallow EBUSY — the OS temp dir reaper will clean up.
		for (const dir of tempDirs.splice(0)) await dir.remove().catch(() => {});
	});

	afterAll(() => {
		authStorage.close();
	});

	function sessionOptions(overrides: Partial<CreateAgentSessionOptions> = {}): CreateAgentSessionOptions {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model");
		const agentDir = TempDir.createSync("pi-python-cleanup-agentdir-");
		tempDirs.push(agentDir);
		return {
			cwd,
			agentDir: agentDir.path(),
			authStorage,
			modelRegistry,
			sessionManager: SessionManager.inMemory(cwd),
			settings: Settings.isolated({ "python.kernelMode": "session" }),
			model,
			...LEAN_STARTUP,
			skipPythonPreflight: false,
			rules: [],
			workspaceTree: { rootPath: cwd, rendered: ".", truncated: false, totalLines: 1, agentsMdFiles: [] },
			toolNames: ["eval"],
			...overrides,
		};
	}

	/** `switchHookCode` installs a session_switch hook that runs that code in the newly adopted session. */
	async function createSession(
		options: { extensions?: ExtensionFactory[]; persisted?: boolean; switchHookCode?: string } = {},
	): Promise<AgentSession> {
		const { switchHookCode } = options;
		const switchHook: ExtensionFactory = api => {
			api.on("session_switch", async () => {
				await session.executePython(switchHookCode!);
			});
		};
		const { session } = await createAgentSession(
			sessionOptions({
				extensions: switchHookCode ? [switchHook] : options.extensions,
				sessionManager: options.persisted
					? SessionManager.create(cwd, tempDir.join("sessions"))
					: SessionManager.inMemory(cwd),
			}),
		);
		sessions.push(session);
		return session;
	}

	it.each<[string, string, () => Partial<CreateAgentSessionOptions>]>([
		["before", "Extension init failed", () => ({ extensions: [throwing("Extension init failed")] })],
		[
			"after",
			"Agent registry failed",
			() => {
				const agentRegistry = new AgentRegistry();
				vi.spyOn(agentRegistry, "register").mockImplementation(throwing("Agent registry failed"));
				const settings = Settings.isolated({ "python.kernelMode": "session", "memory.backend": "local" });
				return { agentRegistry, settings };
			},
		],
	])(
		"does not dispose unrelated Python owners when createAgentSession fails %s session construction",
		async (_when, message, overrides) => {
			const unrelatedKernel = new FakeKernel();
			const freshKernel = new FakeKernel();
			const startSpy = mockKernelStart(unrelatedKernel, freshKernel);
			const runUnrelated = () =>
				executeAs("other-owner", tempDir.join("unrelated"), "unrelated-session", "print('unrelated')");
			await runUnrelated();

			await expect(createAgentSession(sessionOptions(overrides()))).rejects.toThrow(message);
			expect(startSpy).toHaveBeenCalledTimes(1);
			expect(unrelatedKernel.shutdownCalls).toBe(0);

			await executeAs("fresh-owner", cwd, `cwd:${cwd}`, "print('fresh')");
			expect(startSpy).toHaveBeenCalledTimes(2);
			expect(freshKernel.executeCalls).toEqual(["print('fresh')"]);

			await runUnrelated();
			expect(startSpy).toHaveBeenCalledTimes(2);
			expect(unrelatedKernel.executeCalls).toEqual(["print('unrelated')", "print('unrelated')"]);
		},
	);

	it("waits for active SDK session Python work before releasing a shared retained kernel", async () => {
		const kernel = new FakeKernel();
		const firstCell = "print('first')";
		const { gate, started } = kernel.block(firstCell);
		// Shutdown can reject the gate before the first cell has started waiting on it.
		void gate.promise.catch(() => {});
		const startSpy = mockKernelStart(kernel);
		const firstSession = await createSession();
		const secondSession = await createSession();
		const firstOwner = firstSession.getEvalKernelOwnerId();
		const secondOwner = secondSession.getEvalKernelOwnerId();
		expect(startSpy).toHaveBeenCalledTimes(0);

		let firstOwnerKernelsAtFinish: string[] | undefined;
		const execute = kernel.execute.bind(kernel);
		kernel.execute = async (code, options) => {
			const output = await execute(code, options);
			if (code === firstCell) {
				firstOwnerKernelsAtFinish = pythonExecutor.livePythonKernelsOwnedBy(firstOwner).map(live => live.id);
			}
			return output;
		};
		const firstExecution = firstSession.executePython(firstCell);
		let disposeFirst: Promise<string[] | undefined>;
		try {
			await Promise.race([
				started,
				firstExecution.then(() => {
					throw new Error("First Python cell finished before reaching its gate");
				}),
			]);
			// The second session acquires ownership during execution, after asynchronous setup.
			await secondSession.executePython("print('second')");
			expect(pythonExecutor.livePythonKernelsOwnedBy(firstOwner).map(live => live.id)).toEqual([kernel.id]);
			expect(pythonExecutor.livePythonKernelsOwnedBy(secondOwner).map(live => live.id)).toEqual([kernel.id]);

			const cleanupStarted = Promise.withResolvers<"cleanup">();
			const disposeKernels = EvalRunner.prototype.disposeKernels;
			vi.spyOn(EvalRunner.prototype, "disposeKernels").mockImplementation(function (this: EvalRunner) {
				if (this.getKernelOwnerId() === firstOwner) cleanupStarted.resolve("cleanup");
				return disposeKernels.call(this);
			});

			disposeFirst = firstSession.dispose().then(() => firstOwnerKernelsAtFinish);
			expect(await Promise.race([cleanupStarted.promise, disposeFirst.then(() => "disposed")])).toBe("cleanup");
			// Keep the cell blocked after cleanup starts so a dispose that skips the drain can reach ownership release.
			await Bun.sleep(250);
			expect(firstOwnerKernelsAtFinish).toBeUndefined();
			expect(pythonExecutor.livePythonKernelsOwnedBy(firstOwner).map(live => live.id)).toEqual([kernel.id]);
			expect(kernel.shutdownCalls).toBe(0);
		} finally {
			gate.resolve(OK_EXECUTION);
		}
		const [result, ownerKernelsAtFinish] = await Promise.all([firstExecution, disposeFirst]);
		expect(result).toMatchObject({ cancelled: false, exitCode: 0 });
		expect(ownerKernelsAtFinish).toEqual([kernel.id]);
		expect(pythonExecutor.livePythonKernelsOwnedBy(firstOwner)).toEqual([]);
		expect(pythonExecutor.livePythonKernelsOwnedBy(secondOwner).map(live => live.id)).toEqual([kernel.id]);
		await secondSession.executePython("print('third')");

		expect(startSpy).toHaveBeenCalledTimes(1);
		expect(kernel.shutdownCalls).toBe(0);
		expect(kernel.executeCalls).toEqual(["print('first')", "print('second')", "print('third')"]);
		await secondSession.dispose();
		expect(kernel.shutdownCalls).toBe(1);
	});

	it("aborts tracked eval execution during session dispose after warmup completes", async () => {
		const blockedExecuteStarted = Promise.withResolvers<void>();
		const executeSpy = vi.spyOn(pythonExecutor, "executePython").mockImplementation(async (_code, options) => {
			const signal = options?.signal;
			if (!signal) throw new Error("Expected abort signal");
			blockedExecuteStarted.resolve();
			const { promise, resolve } = Promise.withResolvers<PythonResult>();
			const onAbort = () => resolve(pythonResult("Command aborted", true));
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
			return await promise;
		});
		vi.spyOn(pythonKernel, "checkPythonKernelAvailability").mockResolvedValue({ ok: true });
		const session = await createSession();
		const toolExecution = session
			.getToolByName("eval")!
			.execute("call-id", { language: "py", code: "print('tool')" }, undefined, undefined, undefined);
		await blockedExecuteStarted.promise;
		const expectDisposeTimeout = skipSleeps();

		const [toolResult] = await Promise.all([toolExecution, session.dispose()]);

		expectDisposeTimeout();
		expect(executeSpy).toHaveBeenCalledTimes(1);
		expect(toolResult.details?.isError).toBe(true);
		expect(toolResult.content).toContainEqual(
			expect.objectContaining({ type: "text", text: expect.stringContaining("Command aborted") }),
		);
	});

	it("detaches retained kernel ownership even when dispose times out waiting for Python work", async () => {
		const kernel = new FakeKernel();
		const { gate, started } = kernel.block("print('blocked')", { abortable: false });
		const startSpy = mockKernelStart(kernel);
		const expectDisposeTimeout = skipSleeps();
		const firstSession = await createSession();
		const secondSession = await createSession();

		await secondSession.executePython("print('owner-b warmup')");
		let firstSettled = false;
		const firstExecution = firstSession.executePython("print('blocked')");
		void firstExecution.finally(() => (firstSettled = true));
		await started;
		await firstSession.dispose();

		expectDisposeTimeout();
		expect(firstSettled).toBe(false);
		expect(kernel.shutdownCalls).toBe(0);

		gate.resolve(OK_EXECUTION);
		// The dispose abort was requested while the execution was still running; the executor
		// reports such runs as cancelled even when the kernel races to completion. Detachment is
		// proven below: the kernel survives, is not restarted, and keeps serving the other session.
		await expect(firstExecution).resolves.toMatchObject({ cancelled: true, stdinRequested: false });
		await secondSession.executePython("print('owner-b after detach')");
		expect(startSpy).toHaveBeenCalledTimes(1);
		expect(kernel.executeCalls).toEqual([
			"print('owner-b warmup')",
			"print('blocked')",
			"print('owner-b after detach')",
		]);
		await secondSession.dispose();
		expect(kernel.shutdownCalls).toBe(1);
	}, 10000);

	it.each<[string, (session: AgentSession) => Promise<unknown>]>([
		["direct session Python", session => session.executePython("print('late')")],
		[
			"eval tool",
			session =>
				session
					.getToolByName("eval")!
					.execute("call-id", { language: "py", code: "print('late')" }, undefined, undefined, undefined),
		],
	])("rejects %s starts once dispose begins", async (_label, start) => {
		const executeSpy = spyUnreachedExecutor();
		const session = await createSession();
		const disposeSession = session.dispose();

		await expect(start(session)).rejects.toThrow(DISPOSING_ERROR);
		await disposeSession;
		expect(executeSpy).not.toHaveBeenCalled();
	});

	it.each([
		["yields to the executor", undefined],
		["returns a replacement result", { result: pythonResult("hooked late") }],
	])(
		"rejects session Python after an async user_python hook that %s during dispose",
		async (_label, hookResult) => {
			const executeSpy = spyUnreachedExecutor();
			const hookStarted = Promise.withResolvers<void>();
			const releaseHook = Promise.withResolvers<void>();
			const session = await createSession({
				extensions: [
					api => {
						api.on("user_python", async () => {
							hookStarted.resolve();
							await releaseHook.promise;
							return hookResult;
						});
					},
				],
			});
			const execution = session.executePython("print('late after hook')");
			await hookStarted.promise;
			let disposed = false;
			const disposeSession = session.dispose().then(() => (disposed = true));
			await Bun.sleep(0);
			expect(disposed).toBe(false);

			releaseHook.resolve();
			await expect(execution).rejects.toThrow(DISPOSING_ERROR);
			await disposeSession;
			expect(executeSpy).not.toHaveBeenCalled();
			expect(session.messages.some(message => message.role === "pythonExecution")).toBe(false);
		},
		10000,
	);

	it("aborts every active concurrent Python execution owned by the session during dispose", async () => {
		const kernel = new FakeKernel();
		const { started } = kernel.block("print('blocked')", { starts: 2 });
		mockKernelStart(kernel);
		const session = await createSession();

		// Both blocked executions on the shared kernel session must be tracked so dispose aborts every signal.
		const executions = [session.executePython("print('blocked')"), session.executePython("print('blocked')")];
		await started;
		const expectDisposeTimeout = skipSleeps();
		await session.dispose();

		expectDisposeTimeout();
		expect((await Promise.all(executions)).map(result => result.cancelled)).toEqual([true, true]);
		expect(kernel.executeCalls).toEqual(["print('blocked')", "print('blocked')"]);
		expect(kernel.shutdownCalls).toBe(1);
	});

	it.each([
		["", undefined],
		[", keeping the kernel a session_switch hook starts", "print('hook')"],
	])("shuts down the previous retained kernel when newSession opens a new file%s", async (_label, switchHookCode) => {
		const previousKernel = new FakeKernel();
		const nextKernel = new FakeKernel();
		const startSpy = mockKernelStart(previousKernel, nextKernel);
		const session = await createSession({ persisted: true, switchHookCode });

		await session.executePython("print('previous')");
		expect(await session.newSession()).toBe(true);
		await previousKernel.whenDead();
		await session.executePython("print('next')");

		expect(startSpy).toHaveBeenCalledTimes(2);
		expect(previousKernel.shutdownCalls).toBe(1);
		expect(nextKernel.shutdownCalls).toBe(0);
		expect(nextKernel.executeCalls).toEqual([...(switchHookCode ? [switchHookCode] : []), "print('next')"]);
		await session.dispose();
		expect(nextKernel.shutdownCalls).toBe(1);
	});

	it("releases a kernel started for the target of a switch that rolls back, keeping the restored one", async () => {
		const originalKernel = new FakeKernel();
		const targetKernel = new FakeKernel();
		mockKernelStart(originalKernel, targetKernel);
		const targetManager = SessionManager.create(cwd, tempDir.join("sessions"));
		targetManager.appendMessage({ role: "user", content: "target", timestamp: 1 });
		await targetManager.flush();
		const targetSessionFile = targetManager.getSessionFile()!;
		await targetManager.close();
		const session = await createSession({ persisted: true, switchHookCode: "print('target')" });
		// Fail the first step after the hook while the target is adopted, forcing rollback.
		const replaceMessages = session.agent.replaceMessages.bind(session.agent);
		let failed = false;
		vi.spyOn(session.agent, "replaceMessages").mockImplementation(messages => {
			if (!failed && session.sessionFile === targetSessionFile) {
				failed = true;
				throw new Error("replace failed");
			}
			replaceMessages(messages);
		});

		await session.executePython("print('original')");
		await expect(session.switchSession(targetSessionFile)).rejects.toThrow("replace failed");
		expect(session.sessionFile).not.toBe(targetSessionFile);
		await targetKernel.whenDead();
		await session.executePython("print('after')");

		expect(targetKernel.executeCalls).toEqual(["print('target')"]);
		expect(originalKernel.shutdownCalls).toBe(0);
		expect(originalKernel.executeCalls).toEqual(["print('original')", "print('after')"]);
	});

	it("lets a cell running in the previous session's kernel finish before a fork releases it", async () => {
		const kernel = new FakeKernel();
		const { gate, started } = kernel.block("print('blocked')");
		mockKernelStart(kernel);
		const session = await createSession({ persisted: true });

		session.sessionManager.appendMessage({ role: "user", content: "before fork", timestamp: 1 });
		const execution = session.executePython("print('blocked')");
		await started;
		expect(await session.fork()).toBe(true);
		await Bun.sleep(0);
		expect(kernel.shutdownCalls).toBe(0);

		gate.resolve(OK_EXECUTION);
		expect(await execution).toMatchObject({ cancelled: false, exitCode: 0 });
		await kernel.whenDead();
		expect(kernel.shutdownCalls).toBe(1);
	});

	it("keeps the retained kernel when a transition stays on the same session file", async () => {
		const kernel = new FakeKernel();
		const startSpy = mockKernelStart(kernel);
		const session = await createSession({ persisted: true });

		await session.executePython("x = 1");
		expect(await session.resetSessionContext()).toBeDefined();
		await session.executePython("print(x)");

		expect(startSpy).toHaveBeenCalledTimes(1);
		expect(kernel.shutdownCalls).toBe(0);
		expect(kernel.executeCalls).toEqual(["x = 1", "print(x)"]);
	});
});
