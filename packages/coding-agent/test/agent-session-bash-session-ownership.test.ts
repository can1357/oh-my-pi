import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as bashExecutor from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { cfgShellPath } from "@oh-my-pi/pi-coding-agent/exec/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import {
	type BashSpawnContext,
	type BashSpawnHook,
	createBashTool,
} from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-coding-agent-shim";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { LeftoverProcessTracker } from "@oh-my-pi/pi-coding-agent/session/leftover-processes";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { $which, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const bashResult = {
	output: "old-output",
	exitCode: 0,
	cancelled: false,
	truncated: false,
	totalLines: 1,
	totalBytes: 10,
	outputLines: 1,
	outputBytes: 10,
};
const isWindows = process.platform === "win32";
const shell = isWindows ? (Bun.env.ComSpec ?? "cmd.exe") : "/bin/sh";

/** Minimal ExtensionRunner; `user_bash` handlers exist only when `emitUserBash` is supplied. */
function fakeRunner(overrides: Record<string, unknown> = {}): ExtensionRunner {
	return {
		hasHandlers: vi.fn((eventType: string) => eventType === "user_bash" && "emitUserBash" in overrides),
		emit: vi.fn().mockResolvedValue(undefined),
		emitBeforeAgentStart: vi.fn().mockResolvedValue(undefined),
		...overrides,
	} as unknown as ExtensionRunner;
}

const findBashEntry = (entries: SessionEntry[], command: string) =>
	entries.find(
		entry => entry.type === "message" && entry.message.role === "bashExecution" && entry.message.command === command,
	);

describe("AgentSession bash session ownership", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let additionalManagers: SessionManager[];
	const sessionsDir = () => path.join(tempDir.path(), "sessions");

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-bash-session-owner-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		additionalManagers = [];
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		await Promise.all(additionalManagers.map(manager => manager.close()));
		authStorage.close();
		tempDir.removeSync();
		resetSettingsForTest();
	});

	function createSession(
		sessionManager: SessionManager = SessionManager.inMemory(tempDir.path()),
		extensionRunner?: ExtensionRunner,
		responseContent: () => MockResponse["content"] | Promise<MockResponse["content"]> = () => ["Done"],
		settings?: Record<string, unknown>,
	): AgentSession {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const mock = createMockModel({ handler: async () => ({ content: await responseContent() }) });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, ...settings }),
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			extensionRunner,
		});
		return session;
	}

	/** Session whose user shell is a plain `sh` with a registered legacy bash tool carrying `spawnHook`. */
	function createUserShellSession(spawnHook: BashSpawnHook, runnerOverrides: Record<string, unknown> = {}) {
		// BashRunner delegates execution to the global Settings-backed executor, so
		// keep the extension-env contract independent of the developer's shell rc.
		cfgShellPath.set(Settings.instance, shell);
		const shellConfig = {
			shell,
			args: isWindows ? ["/c"] : ["-c"],
			env: { PATH: Bun.env.PATH ?? "", HOME: tempDir.path(), SHELL: shell },
			prefix: undefined,
		};
		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue(shellConfig);
		const definition = createBashTool(tempDir.path(), { spawnHook });
		const getRegisteredTool = vi.fn((name: string) => (name === "bash" ? { definition } : undefined));
		createSession(undefined, fakeRunner({ getRegisteredTool, ...runnerOverrides }));
		return shellConfig;
	}

	/** Runner whose user_bash hook holds every command until `completion` resolves with a replacement result. */
	function createGatedBashRunner() {
		const completion = Promise.withResolvers<{ result: typeof bashResult }>();
		return { completion, extensionRunner: fakeRunner({ emitUserBash: vi.fn(() => completion.promise) }) };
	}

	/** Creates a persisted session with one completed turn and returns its file. */
	async function createSeededSession(extensionRunner?: ExtensionRunner): Promise<string> {
		createSession(SessionManager.create(tempDir.path(), sessionsDir()), extensionRunner);
		await session.prompt("seed prompt");
		await session.waitForIdle();
		if (!session.sessionFile) throw new Error("Expected persisted session file");
		return session.sessionFile;
	}

	/** A persisted manager a session can switch to; the mock reply's model id is not registered. */
	async function createSwitchableManager(): Promise<SessionManager> {
		const manager = SessionManager.create(tempDir.path(), sessionsDir());
		manager.appendModelChange("anthropic/claude-sonnet-4-5");
		manager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
		manager.appendMessage(createAssistantMessage("seed reply"));
		await manager.ensureOnDisk();
		return manager;
	}

	async function openSession(sessionFile: string): Promise<SessionManager> {
		const manager = await SessionManager.open(sessionFile, sessionsDir(), undefined, {
			initialCwd: tempDir.path(),
			suppressBreadcrumb: true,
		});
		additionalManagers.push(manager);
		return manager;
	}

	const hasBashMessage = (command: string) =>
		session.messages.some(message => message.role === "bashExecution" && message.command === command);

	/** Runs `command` through a mocked executor that saves `raw` as minimized output after `transition`. */
	async function runMinimizedAcross(command: string, raw: string, transition: () => Promise<unknown>) {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		let artifactId: string | undefined;
		vi.spyOn(bashExecutor, "executeBash").mockImplementation(async (_command, options) => {
			started.resolve();
			await finish.promise;
			artifactId = await options?.onMinimizedSave?.(raw, { filter: "test", inputBytes: raw.length, outputBytes: 9 });
			return { ...bashResult, output: artifactId ? `[raw output: local://${artifactId}.log]` : "no artifact" };
		});
		const running = session.executeBash(command);
		await started.promise;
		await transition();
		finish.resolve();
		await running;
		return artifactId;
	}

	it("does not flush a pending bash result into a replacement session", async () => {
		createSession();
		let streaming = true;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		const oldSessionId = session.sessionId;
		session.recordBashResult("old-session-command", bashResult);
		expect(session.hasPendingBashMessages).toBe(true);

		streaming = false;
		await session.newSession();
		expect(session.sessionId).not.toBe(oldSessionId);
		expect(session.hasPendingBashMessages).toBe(false);
		await session.prompt("new-session-prompt");
		await session.waitForIdle();

		expect(session.messages.some(message => message.role === "bashExecution")).toBe(false);
	});

	it("applies hook-injected env to user-shell commands, even when process.env mirrors a value", async () => {
		// Regression (secretsd session-token incident): an extension may mirror a variable
		// into process.env and also inject it via its spawnHook. Diffing against process.env
		// made it look unchanged and dropped it from the child shell's real (filtered) env.
		const previousMirror = process.env.OMP_USER_SHELL_MIRROR;
		process.env.OMP_USER_SHELL_MIRROR = "mirrored-value";
		try {
			const spawnHook = vi.fn<BashSpawnHook>(spawn => ({
				...spawn,
				env: { ...spawn.env, OMP_USER_SHELL_ENV: "extension-value", OMP_USER_SHELL_MIRROR: "mirrored-value" },
			}));
			createUserShellSession(spawnHook);
			const command = 'printf "%s|%s" "$OMP_USER_SHELL_ENV" "$OMP_USER_SHELL_MIRROR"';

			const result = await session.executeBash(command, undefined, { useUserShell: true });

			expect(result.output).toBe("extension-value|mirrored-value");
			expect(spawnHook).toHaveBeenCalledWith(expect.objectContaining({ command, cwd: tempDir.path() }));
		} finally {
			if (previousMirror === undefined) delete process.env.OMP_USER_SHELL_MIRROR;
			else process.env.OMP_USER_SHELL_MIRROR = previousMirror;
		}
	});

	it("does not poison the cached shell env when a hook mutates its context in place", async () => {
		// Regression: `getShellConfig().env` is a cached, shared object. Handing it to an
		// in-place-mutating hook writes the injected variable into the cache, so on the next
		// call it looks unchanged against the poisoned baseline and is silently dropped.
		const cachedShellConfig = createUserShellSession(context => {
			context.env.OMP_INJECTED_TOKEN = "injected-value";
			return context;
		});
		const executeBashSpy = vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashResult);

		await session.executeBash("true", undefined, { useUserShell: true });
		await session.executeBash("true", undefined, { useUserShell: true });

		const forwarded = {
			OMP_INJECTED_TOKEN: "injected-value",
			PI_SESSION_ID: session.sessionManager.getSessionId(),
			PI_SESSION_FILE: session.sessionManager.getSessionFile() ?? "",
		};
		expect(executeBashSpy.mock.calls.map(call => call[1]?.env)).toEqual([forwarded, forwarded]);
		expect(cachedShellConfig.env).not.toHaveProperty("OMP_INJECTED_TOKEN");
	});

	it("does not run the shell environment hook when a user_bash handler replaces the result", async () => {
		const spawnHook = vi.fn<BashSpawnHook>(() => {
			throw new Error("shell env hook must not run when user_bash supplies a replacement result");
		});
		createUserShellSession(spawnHook, { emitUserBash: vi.fn().mockResolvedValue({ result: bashResult }) });

		const result = await session.executeBash("replaced-command", undefined, { useUserShell: true });

		expect(result).toEqual(bashResult);
		expect(spawnHook).not.toHaveBeenCalled();
	});

	it.each([
		["a foreground command", false],
		["a command aborted after its session was replaced", true],
	])("finishes killing %s before session disposal returns", async (_label, replaceFirst) => {
		if (isWindows) return;
		createSession();
		const startedIn = session.sessionId;
		const pidFile = path.join(tempDir.path(), "child.pid");
		// Path-qualified: a bare `perl` runs the embedded shell's in-process builtin, whose `$$`
		// is the test runner itself (the `finally` below would SIGKILL it).
		const perl = $which("perl");
		if (!perl) throw new Error("external perl is required for the TERM-ignoring child");
		const running = session.executeBash(
			`trap '' TERM HUP INT; '${perl}' -e 'open my $f, ">", $ARGV[0] or die $!; print $f $$; close $f; sleep 60' '${pidFile}'`,
		);
		let pid = 0;
		try {
			for (let i = 0; i < 500 && !pid; i++) {
				if (fs.existsSync(pidFile)) pid = Number(fs.readFileSync(pidFile, "utf8"));
				if (!pid) await Bun.sleep(10);
			}
			expect(pid).toBeGreaterThan(0);
			if (replaceFirst) {
				await session.newSession();
				expect(session.sessionId).not.toBe(startedIn);
			}
			session.abortBash();
			expect((await running).cancelled).toBe(true);
			await session.dispose();
			let probeError: unknown;
			try {
				process.kill(pid, 0);
			} catch (error) {
				probeError = error;
			}
			expect(probeError).toMatchObject({ code: "ESRCH" });
		} finally {
			if (pid) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			}
		}
	});

	it("keeps a queued bash result on the branch discarded by an empty stop", async () => {
		const sessionManager = SessionManager.inMemory(tempDir.path());
		let returnEmptyStop = true;
		createSession(sessionManager, undefined, () => (returnEmptyStop ? [] : ["Done"]));
		let streaming = false;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		let discardedAssistantTimestamp: number | undefined;
		const unsubscribe = session.agent.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant" && returnEmptyStop) {
				streaming = true;
				discardedAssistantTimestamp = event.message.timestamp;
				session.recordBashResult("discarded-turn-command", bashResult);
			} else if (event.type === "agent_end") {
				streaming = false;
			}
		});

		const started = await session.sendCustomMessage(
			{ customType: "ownership-test", content: "Run an accepted empty turn", display: false, attribution: "agent" },
			{ deliverAs: "nextTurn", triggerTurn: true, acceptTerminalEmptyStop: true },
		);
		unsubscribe();
		expect(started).toBe(true);
		expect(session.hasPendingBashMessages).toBe(true);
		const discardedAssistantEntry = sessionManager
			.getEntries()
			.find(
				entry =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.timestamp === discardedAssistantTimestamp,
			);
		if (!discardedAssistantEntry) throw new Error("Expected discarded assistant entry");

		returnEmptyStop = false;
		await session.prompt("flush queued bash result");
		await session.waitForIdle();

		expect(findBashEntry(sessionManager.getEntries(), "discarded-turn-command")?.parentId).toBe(
			discardedAssistantEntry.id,
		);
		expect(findBashEntry(sessionManager.getBranch(), "discarded-turn-command")).toBeUndefined();
	});

	it("releases the bash owner when session transition preparation fails", async () => {
		const { completion, extensionRunner } = createGatedBashRunner();
		await createSeededSession(extensionRunner);
		const oldSessionId = session.sessionId;
		const bashPromise = session.executeBash("old-session-command");
		vi.spyOn(session.sessionManager, "flush").mockRejectedValueOnce(new Error("synthetic flush failure"));

		await expect(session.newSession()).rejects.toThrow("synthetic flush failure");
		expect(session.sessionId).toBe(oldSessionId);
		completion.resolve({ result: bashResult });

		expect(await bashPromise).toEqual(bashResult);
		expect(hasBashMessage("old-session-command")).toBe(true);
	});

	it.each(["new", "switch", "branch"] as const)(
		"records a late bash result in its original session after %s",
		async transition => {
			const { completion, extensionRunner } = createGatedBashRunner();
			const oldSessionFile = await createSeededSession(extensionRunner);
			const oldSessionId = session.sessionId;
			const bashPromise = session.executeBash("old-session-command");

			if (transition === "new") {
				await session.newSession();
			} else if (transition === "switch") {
				const targetManager = await createSwitchableManager();
				const targetFile = targetManager.getSessionFile()!;
				await targetManager.close();
				await session.switchSession(targetFile);
			} else {
				const userEntry = session.sessionManager
					.getEntries()
					.find(entry => entry.type === "message" && entry.message.role === "user");
				await session.branch(userEntry!.id);
			}

			expect(session.sessionId).not.toBe(oldSessionId);
			completion.resolve({ result: bashResult });
			await bashPromise;
			expect(hasBashMessage("old-session-command")).toBe(false);

			const oldSession = await openSession(oldSessionFile);
			const oldMessages = oldSession.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
			expect(oldMessages.slice(-3)).toMatchObject([
				{ role: "user" },
				{ role: "assistant" },
				{ role: "bashExecution", command: "old-session-command", output: "old-output" },
			]);
		},
	);

	it.each([false, true])("starts a fresh shell when it returns to a session it left (pending=%p)", async pending => {
		// When pending, the first command waits in its hook until the session has changed, then runs.
		const hook = Promise.withResolvers<undefined>();
		const manager = await createSwitchableManager();
		const oldSessionFile = manager.getSessionFile()!;
		createSession(
			manager,
			pending
				? fakeRunner({ emitUserBash: vi.fn().mockReturnValueOnce(hook.promise).mockResolvedValue(undefined) })
				: undefined,
		);
		const oldSessionId = session.sessionId;
		const first = session.executeBash("PI_LEFT_SESSION_MARK=kept");
		if (!pending) await first;

		await session.newSession();
		hook.resolve(undefined);
		await first;
		await session.switchSession(oldSessionFile);

		expect(session.sessionId).toBe(oldSessionId);
		expect((await session.executeBash('printf "[%s]" "$PI_LEFT_SESSION_MARK"')).output).toBe("[]");
	});

	it("cancels a user command aborted while its user_bash hook is pending", async () => {
		const hookStarted = Promise.withResolvers<void>();
		const hook = Promise.withResolvers<undefined>();
		createSession(
			undefined,
			fakeRunner({
				emitUserBash: vi.fn(() => {
					hookStarted.resolve();
					return hook.promise;
				}),
			}),
		);
		const marker = path.join(tempDir.path(), "hook-abort-marker");
		const running = session.executeBash(`printf ran > "${marker}"`);
		await hookStarted.promise;

		const runningDuringHook = session.isBashRunning;
		session.abortBash();
		hook.resolve(undefined);
		const result = await running;

		expect({ cancelled: result.cancelled, ran: fs.existsSync(marker), runningDuringHook }).toEqual({
			cancelled: true,
			ran: false,
			runningDuringHook: true,
		});
		expect(session.isBashRunning).toBe(false);
	});

	it("stores minimized bash output with the originating session", async () => {
		const oldSessionFile = await createSeededSession();

		const artifactId = await runMinimizedAcross("large old-session command", "full old-session output", () =>
			session.newSession(),
		);

		const oldSession = await openSession(oldSessionFile);
		const artifactPath = await oldSession.getArtifactPath(artifactId!);
		expect(await Bun.file(artifactPath!).text()).toBe("full old-session output");
		expect(await session.sessionManager.getArtifactPath(artifactId!)).toBeNull();
		expect(findBashEntry(oldSession.getBranch(), "large old-session command")).toMatchObject({
			message: { output: expect.stringContaining(`local://${artifactId}.log`) },
		});
	});

	it("keeps a truncated bash result and its full log in the session that started it", async () => {
		const hook = Promise.withResolvers<undefined>();
		const oldSessionFile = await createSeededSession(fakeRunner({ emitUserBash: () => hook.promise }));
		const original = "head\n".repeat(5_000) + "missing middle\n" + "tail\n".repeat(7_000);
		await Bun.write(path.join(tempDir.path(), "output.txt"), original);
		const command = "cat output.txt";
		const running = session.executeBash(command);
		expect(await session.fork()).toBe(true);
		hook.resolve(undefined);
		const result = await running;

		expect(result).toMatchObject({ exitCode: 0, truncated: true });
		const { artifactId } = result;
		if (!artifactId) throw new Error("Truncated bash result has no artifact ID");
		expect(result.output).not.toContain("missing middle");
		const oldSession = await openSession(oldSessionFile);
		const artifactPath = await oldSession.getArtifactPath(artifactId);
		expect(await Bun.file(artifactPath!).text()).toBe(original);
		expect(await session.sessionManager.getArtifactPath(artifactId)).toBeNull();
		expect(findBashEntry(oldSession.getBranch(), command)).toMatchObject({
			message: { meta: { truncation: { artifactId } } },
		});
	});

	/** Starts a command that has spilled and keeps writing until `finish` runs. */
	async function startSpillingCommand() {
		const head = "head\n".repeat(12_000);
		await Bun.write(path.join(tempDir.path(), "output.txt"), head);
		const spilling = Promise.withResolvers<void>();
		let streamed = 0;
		const running = session.executeBash(
			"cat output.txt; while [ ! -e release ]; do sleep 0.02; done; printf tail",
			chunk => {
				streamed += chunk.length;
				if (streamed >= head.length) spilling.resolve();
			},
		);
		await spilling.promise;
		return {
			full: `${head}tail`,
			async finish(): Promise<string> {
				await Bun.write(path.join(tempDir.path(), "release"), "");
				const { artifactId } = await running;
				if (!artifactId) throw new Error("Truncated bash result has no artifact ID");
				return artifactId;
			},
		};
	}

	it.each([
		["fork", () => session.fork()],
		[
			"rewind",
			async () => {
				const seed = session.sessionManager
					.getEntries()
					.find(entry => entry.type === "message" && entry.message.role === "user");
				return !(await session.branch(seed!.id)).cancelled;
			},
		],
	])("keeps the spill of a command a %s interrupts out of the new session", async (_label, transition) => {
		const oldSessionFile = await createSeededSession();
		const command = await startSpillingCommand();
		expect(await transition()).toBe(true);
		const artifactId = await command.finish();
		await session.sessionManager.flush();

		const oldSession = await openSession(oldSessionFile);
		expect(await Bun.file((await oldSession.getArtifactPath(artifactId))!).text()).toBe(command.full);
		expect(await session.sessionManager.getArtifactPath(artifactId)).toBeNull();
	});

	it("keeps a fork's copied spill ids for spills that commands started mid-fork claim", async () => {
		await createSeededSession();
		const earlier = "earlier\n".repeat(8_000);
		const later = "later\n".repeat(10_000);
		await Bun.write(path.join(tempDir.path(), "earlier.txt"), earlier);
		await Bun.write(path.join(tempDir.path(), "later.txt"), later);
		const { artifactId: earlierId } = await session.executeBash("cat earlier.txt");
		if (!earlierId) throw new Error("Truncated bash result has no artifact ID");

		// Session-end reaping runs after the fork adopts the new session and before it copies the spills.
		let laterRun: Promise<bashExecutor.BashResult> | undefined;
		vi.spyOn(LeftoverProcessTracker.prototype, "reap").mockImplementation(async () => {
			const spilling = Promise.withResolvers<void>();
			let streamed = 0;
			laterRun = session.executeBash("cat later.txt", chunk => {
				streamed += chunk.length;
				if (streamed >= later.length) spilling.resolve();
			});
			await spilling.promise;
		});
		expect(await session.fork()).toBe(true);
		const { artifactId: laterId } = await laterRun!;
		if (!laterId) throw new Error("Truncated bash result has no artifact ID");

		expect(laterId).not.toBe(earlierId);
		expect(await Bun.file((await session.sessionManager.getArtifactPath(earlierId))!).text()).toBe(earlier);
		expect(await Bun.file((await session.sessionManager.getArtifactPath(laterId))!).text()).toBe(later);
	});

	it("lets a branch hook run a command that spills", async () => {
		await Bun.write(path.join(tempDir.path(), "output.txt"), "row\n".repeat(20_000));
		let hookArtifactId: string | undefined;
		const emit = vi.fn(async (event: { type: string }) => {
			if (event.type === "session_branch") hookArtifactId = (await session.executeBash("cat output.txt")).artifactId;
		});
		await createSeededSession(fakeRunner({ emit }));
		const seed = session.sessionManager
			.getEntries()
			.find(entry => entry.type === "message" && entry.message.role === "user");

		expect((await session.branch(seed!.id)).cancelled).toBe(false);
		if (!hookArtifactId) throw new Error("Truncated bash result has no artifact ID");
		expect(await session.sessionManager.getArtifactPath(hookArtifactId)).not.toBeNull();
	});

	it("keeps a fork's copied spill ids for minimized output saved mid-fork", async () => {
		await createSeededSession();
		const earlier = "earlier\n".repeat(8_000);
		await Bun.write(path.join(tempDir.path(), "earlier.txt"), earlier);
		const { artifactId: earlierId } = await session.executeBash("cat earlier.txt");
		if (!earlierId) throw new Error("Truncated bash result has no artifact ID");

		const raw = "minimized original";
		let minimizedRun: Promise<bashExecutor.BashResult> | undefined;
		// Session-end reaping runs after the fork adopts the new session and before it copies the spills.
		vi.spyOn(LeftoverProcessTracker.prototype, "reap").mockImplementation(async () => {
			vi.spyOn(bashExecutor, "executeBash").mockImplementationOnce(async (_command, options) => {
				const artifactId = await options?.onMinimizedSave?.(raw, {
					filter: "test",
					inputBytes: raw.length,
					outputBytes: 9,
				});
				return { ...bashResult, output: `[raw output: local://${artifactId}.log]` };
			});
			minimizedRun = session.executeBash("minimized-command");
		});
		expect(await session.fork()).toBe(true);
		const minimizedId = (await minimizedRun!).output.match(/local:\/\/(\d+)\.log/)?.[1];
		if (!minimizedId) throw new Error("Minimized output was not saved");

		expect(minimizedId).not.toBe(earlierId);
		expect(await Bun.file((await session.sessionManager.getArtifactPath(earlierId))!).text()).toBe(earlier);
		expect(await Bun.file((await session.sessionManager.getArtifactPath(minimizedId))!).text()).toBe(raw);
	});

	it("reports a spill it could not open instead of dropping the output silently", async () => {
		await createSeededSession();
		vi.spyOn(session.sessionManager, "allocateArtifactPath").mockRejectedValue(new Error("EACCES"));
		await Bun.write(path.join(tempDir.path(), "output.txt"), "row\n".repeat(20_000));
		const command = "cat output.txt";
		const result = await session.executeBash(command);

		expect(result).toMatchObject({ truncated: true, artifactError: "open" });
		expect(result.artifactId).toBeUndefined();
		expect(findBashEntry(session.sessionManager.getBranch(), command)).toMatchObject({
			message: { meta: { artifactError: "open" } },
		});
	});

	it("does not recreate a dropped session for a late bash result or artifact", async () => {
		const oldSessionFile = await createSeededSession();
		const oldArtifactsDir = oldSessionFile.slice(0, -6);
		const expectDropped = () => {
			expect(fs.existsSync(oldSessionFile)).toBe(false);
			expect(fs.existsSync(oldArtifactsDir)).toBe(false);
		};

		await runMinimizedAcross("dropped-session-command", "discarded raw output", async () => {
			await session.newSession({ drop: true });
			expectDropped();
		});

		expectDropped();
		expect(hasBashMessage("dropped-session-command")).toBe(false);
	});

	it("keeps a late bash result on the branch where it started", async () => {
		const { completion, extensionRunner } = createGatedBashRunner();
		createSession(SessionManager.create(tempDir.path(), sessionsDir()), extensionRunner);
		for (const text of ["first prompt", "second prompt"]) {
			await session.prompt(text);
			await session.waitForIdle();
		}
		const firstUserEntry = session.sessionManager
			.getEntries()
			.find(entry => entry.type === "message" && entry.message.role === "user");
		if (!firstUserEntry) throw new Error("Expected first user entry");
		const originalLeafId = session.sessionManager.getLeafId();

		const bashPromise = session.executeBash("old-branch-command");
		await session.navigateTree(firstUserEntry.id);
		expect(session.sessionManager.getLeafId()).toBe(firstUserEntry.parentId);
		completion.resolve({ result: bashResult });
		await bashPromise;

		expect(findBashEntry(session.sessionManager.getEntries(), "old-branch-command")?.parentId).toBe(originalLeafId);
		expect(session.sessionManager.getLeafId()).toBe(firstUserEntry.parentId);
		expect(hasBashMessage("old-branch-command")).toBe(false);
	});
	it("keeps visible answers to a notification that permits silence", async () => {
		createSession();
		await session.sendCustomMessage(
			{ customType: "notice", content: "Check status", display: false, attribution: "agent" },
			{ triggerTurn: true, acceptTerminalEmptyStop: true },
		);
		await session.waitForIdle();
		expect(session.agent.state.messages.at(-1)?.role).toBe("assistant");
	});

	for (const [mixed, delivery] of [
		[false, "followUp"],
		[false, "nextTurn"],
		[true, "nextTurn"],
	] as const) {
		it(`respects notification permission in a queued ${delivery} (mixed: ${mixed})`, async () => {
			const gate = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			let calls = 0;
			createSession(undefined, undefined, async () => {
				calls++;
				if (calls === 1) {
					entered.resolve();
					await gate.promise;
					return ["Human task done"];
				}
				if (calls === 2) return [{ type: "thinking" as const, thinking: "noted", thinkingSignature: "sig" }];
				return ["Recovered"];
			});
			const run = session.prompt("Start human work");
			await entered.promise;
			const wake = { customType: "notice", content: "Update", display: false, attribution: "agent" as const };
			try {
				if (mixed) await session.sendCustomMessage(wake, { deliverAs: "nextTurn", triggerTurn: true });
				await session.sendCustomMessage(wake, {
					deliverAs: delivery,
					triggerTurn: true,
					acceptTerminalEmptyStop: true,
				});
			} finally {
				gate.resolve();
			}
			await run;
			await session.waitForIdle();
			expect(calls).toBe(mixed ? 3 : 2);
			expect(
				session.sessionManager
					.getBranch()
					.some(entry => entry.type === "custom" && entry.customType === "accepted-terminal-empty-stop"),
			).toBe(!mixed);
		});
	}

	it("settles a triggerTurn wake silently on a signed thinking-only stop", async () => {
		const sessionManager = SessionManager.inMemory(tempDir.path());
		createSession(
			sessionManager,
			undefined,
			() => [{ type: "thinking", thinking: "nothing actionable", thinkingSignature: "sig" }],
			{ "features.unexpectedStopDetection": "mechanical" },
		);

		const started = await session.sendCustomMessage(
			{ customType: "ownership-test", content: "Informational notification", display: false, attribution: "agent" },
			{ triggerTurn: true, acceptTerminalEmptyStop: true },
		);
		expect(started).toBe(true);
		await session.waitForIdle();

		const entries = sessionManager.getEntries();
		// No unexpected-stop retry: no developer reminder, no continuation turn.
		expect(entries.find(entry => entry.type === "message" && entry.message.role === "developer")).toBeUndefined();
		// The accepted settle discards the assistant turn and prunes the wake message.
		const branch = sessionManager.getBranch();
		expect(branch.find(entry => entry.type === "message" && entry.message.role === "assistant")).toBeUndefined();
		expect(branch.find(entry => entry.type === "custom_message")).toBeUndefined();
	});

	it("still retries a signed thinking-only stop without the accepted flag", async () => {
		const sessionManager = SessionManager.inMemory(tempDir.path());
		let call = 0;
		createSession(
			sessionManager,
			undefined,
			() => {
				call++;
				return call === 1
					? [{ type: "thinking", thinking: "only thinking", thinkingSignature: "sig" }]
					: ["Recovered reply"];
			},
			{ "features.unexpectedStopDetection": "mechanical" },
		);

		const started = await session.sendCustomMessage(
			{ customType: "ownership-test", content: "Informational notification", display: false, attribution: "agent" },
			{ triggerTurn: true },
		);
		expect(started).toBe(true);
		await session.waitForIdle();

		const entries = sessionManager.getEntries();
		// The retry nudge lands in live context (developer role), and the follow-up turn recovers.
		expect(session.agent.state.messages.some(message => message.role === "developer")).toBe(true);
		const assistantTexts = entries.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant"
				? entry.message.content.filter(c => c.type === "text").map(c => (c.type === "text" ? c.text : ""))
				: [],
		);
		expect(assistantTexts.join("\n")).toContain("Recovered reply");
	});

	it("revokes the accepted silent settle when a user steer is consumed mid-run", async () => {
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const gate = Promise.withResolvers<void>();
		let call = 0;
		createSession(
			sessionManager,
			undefined,
			() => {
				call++;
				if (call === 1) {
					return gate.promise.then(() => [
						{ type: "thinking", thinking: "pondering the notification", thinkingSignature: "sig" },
					]);
				}
				if (call === 2) return [{ type: "thinking", thinking: "human request", thinkingSignature: "sig" }];
				return ["Ack: answered the steer"];
			},
			{ "features.unexpectedStopDetection": "mechanical" },
		);

		const wake = session.sendCustomMessage(
			{ customType: "ownership-test", content: "Notification wake", display: false, attribution: "agent" },
			{ triggerTurn: true, acceptTerminalEmptyStop: true },
		);
		// Steer while the wake turn is streaming: publishing the human message must
		// revoke the accepted silent settle before the run's stop is handled.
		for (let i = 0; i < 100 && !session.isStreaming; i++) await Bun.sleep(20);
		expect(session.isStreaming).toBe(true);
		await session.steer("Answer me directly");
		gate.resolve();
		await wake;
		await session.waitForIdle();

		const entries = sessionManager.getEntries();
		// The steer is not swallowed: no accepted-terminal-empty-stop settle ran, the wake
		// authorization was revoked when the steer was consumed...
		expect(
			entries.some(
				entry =>
					entry.type === "custom" &&
					(entry as { customType?: string }).customType === "accepted-terminal-empty-stop",
			),
		).toBe(false);
		// ...and the human steer got a visible reply.
		const steerEntry = entries.find(
			entry => entry.type === "message" && entry.message.role === "user" && entry.message.steering === true,
		);
		expect(steerEntry).toBeDefined();
		const assistantTexts = entries.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant"
				? entry.message.content.filter(c => c.type === "text").map(c => (c.type === "text" ? c.text : ""))
				: [],
		);
		expect(assistantTexts.join("\n")).toContain("Ack: answered the steer");
	});
});

describe("legacy spawnHook shellEnv adapter", () => {
	it.each([
		[
			"a spread copy",
			(context: BashSpawnContext) => ({ ...context, env: { ...context.env, EXTRA: "1", CHANGED: "new" } }),
		],
		[
			"an in-place mutation",
			(context: BashSpawnContext) => {
				Object.assign(context.env, { EXTRA: "1", CHANGED: "new" });
				return context;
			},
		],
	])("forwards only the variables a hook returning %s added or changed", (_label, spawnHook) => {
		const definition = createBashTool(process.cwd(), { spawnHook });
		const env = { KEPT: "kept", CHANGED: "old" };
		expect(definition.shellEnv?.({ command: "true", cwd: process.cwd(), env })).toEqual({
			EXTRA: "1",
			CHANGED: "new",
		});
	});
});
