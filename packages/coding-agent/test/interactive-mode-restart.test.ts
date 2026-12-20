import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type Args, parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import * as supervisor from "@oh-my-pi/pi-coding-agent/cli/restart-supervisor";
import { applyStartupCwd } from "@oh-my-pi/pi-coding-agent/cli/startup-cwd";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager, runInteractiveInputLoop } from "@oh-my-pi/pi-coding-agent/main";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgSettingsAutoRestartOnUpdate } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as workerClient from "@oh-my-pi/pi-coding-agent/subprocess/worker-client";
import * as natives from "@oh-my-pi/pi-natives";
import { getProjectDir, postmortem, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal } from "./helpers/mode-terminal";
import {
	createTestSession,
	disposeTestSessions,
	onDispose,
	type TestSessionOptions,
} from "./helpers/t-agent-session-7";

describe("InteractiveMode restart", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let sessionManager: SessionManager;
	let session: AgentSession | undefined;
	const originalArgv = process.argv;
	let originalProjectDir: string;
	let relaunch: string[] = [];

	beforeEach(async () => {
		initTheme();
		resetSettingsForTest();
		tempDir = TempDir.createSync("omp-restart-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		originalProjectDir = getProjectDir();
		sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "persona sessions"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		process.argv = originalArgv;
		await session?.dispose();
		session = undefined;
		await disposeTestSessions();
		await sessionManager.close();
		authStorage.close();
		setProjectDir(originalProjectDir);
		tempDir.removeSync();
		resetSettingsForTest();
	});

	/** Persist `sessionManager`'s journal and return its file and id. */
	async function persist(): Promise<{ file: string; id: string }> {
		await sessionManager.ensureOnDisk();
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("expected persisted journal");
		return { file, id: sessionManager.getSessionId() };
	}

	/** Restart with `argv` and parse the replacement command's arguments after its launcher. */
	async function restart(argv: string[], beforeRestart?: (mode: InteractiveMode) => Promise<void>) {
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("expected bundled model");
		// The agent holds the journal's history, as a resumed session does: /move announces only moves of non-empty sessions.
		const messages = sessionManager.buildSessionContext().messages;
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [], messages } }),
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry,
		});
		const mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		process.argv = [originalArgv[0], originalArgv[1], ...argv];
		await beforeRestart?.(mode);
		// Stop only at the process replacement boundary; teardown and argv production run for real.
		const exec = vi.spyOn(natives, "execReplace").mockImplementation(() => undefined as never);
		const spawn = vi.spyOn(Bun, "spawn").mockReturnValue({ exited: Promise.resolve(0) } as never);
		vi.spyOn(postmortem, "cleanup").mockResolvedValue();
		vi.spyOn(postmortem, "drainStdout").mockResolvedValue();
		vi.spyOn(postmortem, "quit").mockResolvedValue();
		await mode.restart();
		const command = process.platform === "win32" ? spawn.mock.calls[0]?.[0] : exec.mock.calls[0]?.[1];
		if (!Array.isArray(command)) throw new Error("expected replacement command");
		relaunch = command;
		return parseArgs(command.slice(workerClient.resolveRestartCmd().length));
	}

	/** Open what the restarted process would resume and check it is the journal `file`/`id` with `messages`. */
	async function expectResumes(parsed: Args, { file, id }: { file: string; id: string }, messages: AgentMessage[]) {
		const resumed = await createSessionManager(parsed, tempDir.path(), Settings.isolated());
		if (!resumed) throw new Error("expected resumed journal");
		try {
			expect(resumed.getSessionFile()).toBe(path.resolve(file));
			expect(resumed.getSessionId()).toBe(id);
			expect(resumed.buildSessionContext().messages).toEqual(messages);
		} finally {
			await resumed.close();
		}
	}

	async function openMode(manager: SessionManager, responses?: TestSessionOptions["responses"]) {
		const { session } = createTestSession({ responses, sessionManager: manager });
		const terminal = createModeTerminal();
		const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, terminal.frame);
		onDispose(async () => {
			mode.stop();
			await mode.shell.stop();
			terminal.dispose();
		});
		await mode.init({ suppressWelcomeIntro: true });
		return { session, mode, terminal };
	}

	async function autoRestartFixture(responses?: TestSessionOptions["responses"]) {
		const launcher = tempDir.join("omp");
		await Bun.write(launcher, "original");
		await fs.chmod(launcher, 0o755);
		vi.spyOn(workerClient, "resolveRestartCmd").mockReturnValue([launcher]);
		process.argv = originalArgv.slice(0, 2);
		const handoff = vi.spyOn(supervisor, "requestSupervisedRestart").mockReturnValue(Promise.resolve());
		vi.spyOn(postmortem, "cleanup").mockResolvedValue();
		vi.spyOn(postmortem, "drainStdout").mockResolvedValue();
		vi.spyOn(postmortem, "quit").mockResolvedValue();
		const { session, mode, terminal } = await openMode(sessionManager, responses);
		cfgSettingsAutoRestartOnUpdate.set(session.settings, true);
		const monitor = mode.createAutoRestartMonitor();
		if (!monitor) throw new Error("Expected a monitor for the allocated journal");
		onDispose(() => monitor.stop());
		await monitor.prime();
		const update = async () => {
			await Bun.write(launcher, "replacement");
			await monitor.poll();
			await monitor.poll();
		};
		return { session, mode, monitor, launcher, handoff, terminal, update };
	}

	it("finishes a scheduled turn before restarting with the same journal and unsent draft", async () => {
		const admitted = Promise.withResolvers<void>();
		const load = Promise.withResolvers<void>();
		const streaming = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		const { session, mode, monitor, launcher, handoff, terminal, update } = await autoRestartFixture([
			async () => {
				streaming.resolve();
				await answer.promise;
				return { content: ["scheduled answer"] };
			},
		]);
		onDispose(() => {
			load.resolve();
			answer.resolve();
		});
		const journal = await persist();
		const loop = runInteractiveInputLoop(mode, monitor);
		session.setDeferredExtensionLoader(() => {
			admitted.resolve();
			return load.promise;
		});
		session.scheduledPrompts.add("scheduled request", Date.now() - 1);
		session.scheduledPrompts.start();
		await admitted.promise;
		await update();
		expect(session.hasAdmittedSubmission).toBe(true);
		expect(monitor.updatePending).toBe(false);
		expect(handoff).not.toHaveBeenCalled();

		load.resolve();
		await streaming.promise;
		terminal.type("unsent draft");
		await terminal.waitFor(rows => rows.some(row => row.includes("unsent draft")));
		await monitor.poll();
		expect(session.isStreaming).toBe(true);
		expect(monitor.updatePending).toBe(false);
		expect(handoff).not.toHaveBeenCalled();

		answer.resolve();
		await session.waitForAdmittedSubmissions();
		await session.waitForRunEnd();
		await monitor.poll();
		await loop;
		expect(handoff).toHaveBeenCalledTimes(1);
		const [cmd] = handoff.mock.calls[0];
		expect(cmd.slice(0, 3)).toEqual([launcher, "--restore", path.resolve(journal.file)]);
		const resumed = await createSessionManager(parseArgs(cmd.slice(1)), tempDir.path(), Settings.isolated());
		if (!resumed) throw new Error("Expected the replacement to reopen the journal");
		onDispose(() => resumed.close());
		expect(resumed.getSessionId()).toBe(journal.id);
		expect(resumed.buildSessionContext().messages).toContainEqual(
			expect.objectContaining({
				role: "assistant",
				content: [expect.objectContaining({ text: "scheduled answer" })],
			}),
		);
		const replacement = await openMode(resumed);
		expect(replacement.mode.composer.text()).toBe("unsent draft");
		await replacement.terminal.waitFor(rows => rows.some(row => row.includes("unsent draft")));
	});

	it("keeps an update through lazy persistence and waiter installation, then honors opt-out", async () => {
		const { session, mode, monitor, handoff, update } = await autoRestartFixture();
		await update();
		expect(sessionManager.isSessionOnDisk()).toBe(false);
		expect(monitor.updatePending).toBe(false);
		await persist();
		await monitor.poll();
		expect((await mode.getUserInput(monitor)).cancelled).toBe(true);
		cfgSettingsAutoRestartOnUpdate.set(session.settings, false);
		await mode.restart(monitor);
		expect(handoff).not.toHaveBeenCalled();
		expect(session.isDisposed).toBe(false);
		expect(monitor.updatePending).toBe(false);
	});

	it("keeps the session running if the confirmed launcher disappears", async () => {
		const { session, mode, monitor, launcher, handoff, update } = await autoRestartFixture();
		await persist();
		await update();
		expect(monitor.updatePending).toBe(true);
		await fs.unlink(launcher);
		await mode.restart(monitor);
		expect(handoff).not.toHaveBeenCalled();
		expect(session.isDisposed).toBe(false);
		expect(monitor.updatePending).toBe(false);
	});

	it("resumes an explicitly opened persona journal without rediscovering its ID", async () => {
		sessionManager.appendMessage({ role: "user", content: "initial request", timestamp: 1 });
		sessionManager.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			api: "anthropic-messages",
			content: [{ type: "text", text: "saved answer" }],
			stopReason: "stop",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			timestamp: 2,
		});
		const journal = await persist();
		const transcript = sessionManager.buildSessionContext().messages;
		await sessionManager.close();
		sessionManager = await SessionManager.open(journal.file);
		const parsed = await restart([
			"--session",
			journal.file,
			"--model",
			"anthropic/claude-sonnet-4-5",
			"--append-system-prompt",
			"persona prompt",
			"--skills",
			"/office/skills",
			"-e",
			"/office/extension.ts",
			"--model",
			"openai-codex/gpt-6.1-sol:high",
			"initial request",
		]);
		expect(parsed.model).toBe("openai-codex/gpt-6.1-sol:high");
		expect(parsed.messages).toEqual([]);
		await expectResumes(parsed, journal, transcript);
	});

	it("resumes a journal created in a flag-looking relative directory", async () => {
		using dir = TempDir.createSync(path.join(process.cwd(), "-omp-restart-"));
		const relativeDir = path.basename(dir.path());
		await sessionManager.close();
		sessionManager = SessionManager.create(tempDir.path(), relativeDir);
		sessionManager.appendMessage({ role: "user", content: "saved request", timestamp: 1 });
		const journal = await persist();
		const parsed = await restart(["--model", "anthropic/claude-sonnet-4-5", `--session-dir=${relativeDir}`]);
		await expectResumes(parsed, journal, [{ role: "user", content: "saved request", timestamp: 1 }]);
	});

	it("does not resume a journal that has never materialized", async () => {
		const file = sessionManager.getSessionFile();
		const parsed = await restart(["--model", "anthropic/claude-sonnet-4-5", "initial request"]);
		expect(parsed.resume).toBeUndefined();
		expect(parsed.messages).toEqual([]);
		expect(sessionManager.isSessionOnDisk()).toBe(false);
		if (!file) throw new Error("expected allocated journal path");
		expect(await Bun.file(file).exists()).toBe(false);
	});

	it("replaces a relative --cwd with the resolved directory and preserves home launches across restart", async () => {
		const homeDir = path.join(tempDir.path(), "home");
		await fs.mkdir(path.join(homeDir, "tmp"), { recursive: true });
		vi.spyOn(os, "homedir").mockReturnValue(homeDir);

		setProjectDir(tempDir.path());
		const launchArgv = ["--cwd", "home", "--model", "anthropic/claude-sonnet-4-5"];
		await applyStartupCwd(parseArgs(launchArgv));
		await sessionManager.close();
		sessionManager = SessionManager.create(getProjectDir(), path.join(tempDir.path(), "home-sessions"));

		const parsed = await restart(launchArgv);
		expect(relaunch.filter(arg => arg === "--cwd" || arg.startsWith("--cwd="))).toEqual(["--cwd"]);
		expect(relaunch[relaunch.indexOf("--cwd") + 1]).toBe(homeDir);
		await applyStartupCwd(parsed);
		expect(parsed.cwd).toBe(homeDir);
		expect(getProjectDir()).toBe(homeDir);
	});

	it.skipIf(process.platform === "win32")(
		"updates --cwd after /move so restart neither fails on a removed startup directory nor jumps back",
		async () => {
			const dirA = path.join(tempDir.path(), "dir-a");
			const dirB = path.join(tempDir.path(), "dir-b");
			const agentDir = path.join(tempDir.path(), "agent");
			await fs.mkdir(dirA, { recursive: true });
			await fs.mkdir(dirB, { recursive: true });

			setProjectDir(tempDir.path());
			const launchArgv = [`--cwd=${dirA}`, "--model", "anthropic/claude-sonnet-4-5"];
			await applyStartupCwd(parseArgs(launchArgv));
			await sessionManager.close();
			sessionManager = SessionManager.create(dirA, SessionManager.getDefaultSessionDir(dirA, agentDir));
			sessionManager.appendMessage({ role: "user", content: "moved session", timestamp: 1 });
			await sessionManager.ensureOnDisk();

			const parsed = await restart(launchArgv, async mode => {
				await fs.rm(dirA, { recursive: true });
				await mode.handleMoveCommand(dirB);
			});

			expect(relaunch).not.toContain(`--cwd=${dirA}`);
			expect(relaunch).not.toContain(dirA);
			expect(relaunch[relaunch.indexOf("--cwd") + 1]).toBe(dirB);
			await applyStartupCwd(parsed);
			expect(parsed.cwd).toBe(dirB);
			expect(getProjectDir()).toBe(dirB);
			const resumed = await createSessionManager(parsed, getProjectDir(), Settings.isolated());
			if (!resumed) throw new Error("expected resumed journal");
			try {
				expect(resumed.getCwd()).toBe(dirB);
				expect(resumed.buildSessionContext().messages).toMatchObject([
					{ role: "user", content: "moved session", timestamp: 1 },
					{ role: "custom", customType: "session-move", details: { fromCwd: dirA, cwd: dirB } },
				]);
			} finally {
				await resumed.close();
			}
		},
	);
});
