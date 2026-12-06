/**
 * Regression: `--resume <id>` must open a cross-project session in its recorded cwd instead of prompting to
 * fork it into the launch directory. When the recorded directory no longer exists (moved/renamed worktree),
 * `--resume <id>` offers to *move* (re-root) the session rather than opening against a missing directory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type Args, parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import * as modelResolverModule from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as pluginHelpers from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { createSessionManager, runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import * as sessionListingModule from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	__resetDirsFromEnvForTests,
	getProjectDir,
	normalizePathForComparison,
	setAgentDir,
	setProjectDir,
} from "@oh-my-pi/pi-utils";

const SESSION_ID = "019e84ed-b4cc-7000-9c87-5afe6df992c1";
const savedEnv = ["PI_CODING_AGENT_DIR", "PI_PROFILE", "OMP_PROFILE"].map(key => [key, process.env[key]] as const);
const stubSettings = { get: () => undefined } as unknown as Settings;

class StartupProcessExitSignal extends Error {
	constructor(readonly code: number) {
		super(`process.exit(${code})`);
		this.name = "StartupProcessExitSignal";
	}
}
const tempRoots: string[] = [];
const samePath = (a: string, b: string) => normalizePathForComparison(a) === normalizePathForComparison(b);

async function tempRoot(prefix: string): Promise<string> {
	const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
}

beforeEach(async () => {
	setAgentDir(path.join(await tempRoot("omp-xproj-agent-dir-"), "agent"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
	clearOmpExtensionCliRoots();
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	__resetDirsFromEnvForTests();
	for (const dir of tempRoots.splice(0)) await fsp.rm(dir, { recursive: true, force: true });
});

function buildArgs(resume: string, sessionDir?: string): Args {
	return {
		resume,
		sessionDir,
		messages: [],
		fileArgs: [],
		unknownFlags: new Map(),
		unrecognizedFlags: [],
		invalidFlagValues: [],
	};
}

/** Mocks a global resume match recorded in `cwd`, writing its session header there unless `write` is false. */
async function mockGlobalMatch(cwd: string, { write = true } = {}): Promise<SessionInfo> {
	const session: SessionInfo = {
		path: path.join(cwd, `${SESSION_ID}.jsonl`),
		id: SESSION_ID,
		cwd,
		title: "in-other-project",
		created: new Date(0),
		modified: new Date(0),
		messageCount: 0,
		size: 0,
		firstMessage: "",
		allMessagesText: "",
	};
	if (write) {
		await Bun.write(
			session.path,
			`${JSON.stringify({ type: "session", id: SESSION_ID, cwd, timestamp: new Date(0).toISOString() })}\n`,
		);
	}
	vi.spyOn(sessionListingModule, "resolveResumableSession").mockResolvedValue({ scope: "global", session });
	return session;
}

/** Makes `fs.promises[method]` reject with EACCES for paths `matches` accepts, at most `times` times. */
function denyProbe(method: "stat" | "access", matches: (target: string) => boolean, times = Number.POSITIVE_INFINITY) {
	const real = fs.promises[method].bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
	const state = { remaining: times };
	vi.spyOn(fs.promises, method).mockImplementation((async (target: fs.PathLike, ...rest: unknown[]) => {
		if (state.remaining > 0 && matches(String(target))) {
			state.remaining -= 1;
			throw Object.assign(new Error("permission denied"), { code: "EACCES" });
		}
		return real(target, ...rest);
	}) as never);
	return state;
}

it("createSessionManager opens a cross-project journal in its recorded cwd without a relocation prompt", async () => {
	const existingProject = await tempRoot("omp-xproj-");
	const session = await mockGlobalMatch(existingProject);
	const result = (await createSessionManager(buildArgs("019e84ed"), "/current/project", stubSettings))!;
	try {
		expect(result.getSessionFile()).toBe(session.path);
		expect(result.getCwd()).toBe(existingProject);
	} finally {
		await result.close();
	}
});

it.each([
	["cannot be probed", "stat", false],
	["denies search permission", "access", true],
] as const)("SessionManager.open keeps the launch cwd when the recorded cwd %s", async (_name, method, exists) => {
	const root = await tempRoot("omp-xproj-denied-");
	const launchProject = path.join(root, "launch");
	const deniedProject = path.join(root, "denied");
	await fsp.mkdir(launchProject);
	if (exists) await fsp.mkdir(deniedProject);
	const session = await mockGlobalMatch(deniedProject);
	denyProbe(method, target => samePath(target, deniedProject));
	const manager = await SessionManager.open(session.path, undefined, undefined, { initialCwd: launchProject });
	try {
		expect(manager.getCwd()).toBe(launchProject);
	} finally {
		await manager.close();
	}
});

describe("runRootCommand — cross-project --resume", () => {
	let root: string;
	let launchProject: string;
	let resumedProject: string;
	let originalProject: string;

	beforeEach(async () => {
		originalProject = getProjectDir();
		root = await tempRoot("omp-xproj-root-");
		launchProject = path.join(root, "launch");
		resumedProject = path.join(root, "resumed");
		await Promise.all([fsp.mkdir(launchProject), fsp.mkdir(resumedProject)]);
		await mockGlobalMatch(resumedProject);
		setProjectDir(launchProject);
	});

	afterEach(() => {
		setProjectDir(originalProject);
	});

	/** Runs `omp [...] --resume 019e84ed --print`, stopping once session options are built. */
	async function resume(settings: Settings, launchArgs: string[] = [], onSession?: (cwd?: string) => void) {
		const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
		const rawArgs = [...launchArgs, "--resume", "019e84ed", "--print"];
		const parsed = parseArgs(rawArgs);
		Object.assign(parsed, { noExtensions: true, noSkills: true, noRules: true, noTools: true, noLsp: true });
		let manager: SessionManager | undefined;
		try {
			await runRootCommand(parsed, rawArgs, {
				discoverAuthStorage: async () => authStorage,
				settings,
				createAgentSession: async options => {
					manager = options!.sessionManager;
					onSession?.(options!.cwd);
					throw new Error("stop after session options");
				},
			});
		} catch (error) {
			if (!(error instanceof Error) || error.message !== "stop after session options") throw error;
		} finally {
			authStorage.close();
			await manager?.close();
		}
		return { parsed, managerCwd: manager?.getCwd() };
	}
	const isolatedSettings = (extra = {}) => Settings.isolated({ "marketplace.autoUpdate": "off", ...extra });

	it("surfaces a recorded-cwd access error instead of falling back to launch", async () => {
		const settings = isolatedSettings();
		denyProbe("access", target => path.basename(String(target)) === "resumed");
		const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
		const rawArgs = ["--cwd", launchProject, "--resume", "019e84ed", "--print"];
		const parsed = parseArgs(rawArgs);
		Object.assign(parsed, { noExtensions: true, noSkills: true, noRules: true, noTools: true, noLsp: true });
		const exitCodes: number[] = [];
		const stderr: string[] = [];
		const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			exitCodes.push(code ?? 0);
			throw new StartupProcessExitSignal(code ?? 0);
		}) as typeof process.exit);
		const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
			stderr.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
			return true;
		}) as typeof process.stderr.write);
		try {
			await expect(
				runRootCommand(parsed, rawArgs, {
					discoverAuthStorage: async () => authStorage,
					settings,
				}),
			).rejects.toBeInstanceOf(StartupProcessExitSignal);
		} finally {
			exit.mockRestore();
			stderrWrite.mockRestore();
			authStorage.close();
		}
		expect(exitCodes).toEqual([1]);
		expect(stderr.join("")).toContain("Could not inspect session");
		expect(getProjectDir()).toBe(launchProject);
	}, 15_000);

	it("switches process, settings, and session cwd to the resumed project on a committed resume", async () => {
		const settings = isolatedSettings();
		const reloadForCwd = vi.spyOn(settings, "reloadForCwd");
		const preloadedCwds: (string | undefined)[] = [];
		vi.spyOn(pluginHelpers, "preloadPluginRoots").mockImplementation(async (_home, cwd) => {
			preloadedCwds.push(cwd);
		});
		let sessionOptionsCwd: string | undefined;
		let preloadedDestinationAtCreation = false;
		const { parsed, managerCwd } = await resume(settings, ["--cwd", launchProject], cwd => {
			sessionOptionsCwd = cwd;
			preloadedDestinationAtCreation = preloadedCwds.includes(resumedProject);
		});
		expect(getProjectDir()).toBe(resumedProject);
		expect(samePath(process.cwd(), resumedProject)).toBe(true);
		expect(reloadForCwd).toHaveBeenCalledWith(resumedProject);
		expect([managerCwd, parsed.cwd, sessionOptionsCwd]).toEqual([resumedProject, resumedProject, resumedProject]);
		expect(preloadedDestinationAtCreation).toBe(true);
	}, 15_000);

	it("rolls the relocation back and keeps the launch cwd when the target cannot be entered", async () => {
		const missingCwd = path.join(root, "gone-worktree");
		const savedPrimary = path.join(root, "saved-primary");
		await fsp.mkdir(savedPrimary, { recursive: true });
		const sessionId = "019e84ed-b4cc-7000-9c87-5afe6df992c1";
		const sessionDir = SessionManager.getDefaultSessionDir(savedPrimary);
		await fsp.mkdir(sessionDir, { recursive: true });
		const sessionPath = path.join(sessionDir, `${sessionId}.jsonl`);
		await Bun.write(
			sessionPath,
			[
				JSON.stringify({
					type: "session",
					id: sessionId,
					cwd: missingCwd,
					timestamp: new Date(0).toISOString(),
					repository: { sessionWorktreeRoot: missingCwd, primaryWorktreeRoot: savedPrimary },
				}),
				JSON.stringify({
					type: "message",
					id: "e1",
					parentId: null,
					timestamp: new Date(0).toISOString(),
					message: { role: "assistant", content: "prior work" },
				}),
				"",
			].join("\n"),
		);
		const info: SessionInfo = {
			path: sessionPath,
			id: sessionId,
			cwd: missingCwd,
			repository: { sessionWorktreeRoot: missingCwd, primaryWorktreeRoot: savedPrimary },
			created: new Date(0),
			modified: new Date(0),
			messageCount: 1,
			size: 0,
			firstMessage: "prior work",
			allMessagesText: "prior work",
		};
		vi.spyOn(sessionListingModule, "resolveResumableSession").mockResolvedValue({ scope: "global", session: info });
		const originalChdir = process.chdir.bind(process);
		vi.spyOn(process, "chdir").mockImplementation(dir => {
			if (samePath(dir, savedPrimary)) throw new Error("operation not permitted");
			originalChdir(dir);
		});

		const { managerCwd } = await resume(isolatedSettings());
		expect(managerCwd).toBe(launchProject);
		expect(getProjectDir()).toBe(launchProject);
		expect((await sessionListingModule.readSessionInfo(sessionPath))?.cwd).toBe(missingCwd);
		const movedEntries = await fsp.readdir(sessionDir);
		expect(movedEntries.filter(entry => entry.endsWith(".jsonl"))).toEqual([`${sessionId}.jsonl`]);
	}, 15_000);

	it("does not duplicate a departed session when the recovered target cannot be entered", async () => {
		const missingCwd = path.join(root, "gone-worktree");
		const savedPrimary = path.join(root, "saved-primary");
		await fsp.mkdir(savedPrimary, { recursive: true });
		const sessionId = "019e84ed-b4cc-7000-9c87-5afe6df992c1";
		const sessionDir = SessionManager.getDefaultSessionDir(savedPrimary);
		await fsp.mkdir(sessionDir, { recursive: true });
		const sessionPath = path.join(sessionDir, `${sessionId}.jsonl`);
		await Bun.write(
			sessionPath,
			[
				JSON.stringify({
					type: "session",
					id: sessionId,
					cwd: missingCwd,
					timestamp: new Date(0).toISOString(),
					repository: { sessionWorktreeRoot: missingCwd, primaryWorktreeRoot: savedPrimary },
				}),
				JSON.stringify({
					type: "custom_message",
					id: "t1",
					parentId: null,
					timestamp: new Date(0).toISOString(),
					customType: "session-transfer",
					content: "moved",
					details: { kind: "departed", to: "other-machine" },
				}),
				"",
			].join("\n"),
		);
		const info: SessionInfo = {
			path: sessionPath,
			id: sessionId,
			cwd: missingCwd,
			repository: { sessionWorktreeRoot: missingCwd, primaryWorktreeRoot: savedPrimary },
			created: new Date(0),
			modified: new Date(0),
			messageCount: 0,
			size: 0,
			firstMessage: "",
			allMessagesText: "",
		};
		vi.spyOn(sessionListingModule, "resolveResumableSession").mockResolvedValue({ scope: "global", session: info });
		const originalChdir = process.chdir.bind(process);
		vi.spyOn(process, "chdir").mockImplementation(dir => {
			if (samePath(dir, savedPrimary)) throw new Error("operation not permitted");
			originalChdir(dir);
		});

		await resume(isolatedSettings());

		const bucket = (await fsp.readdir(sessionDir)).filter(entry => entry.endsWith(".jsonl"));
		const headers = await Promise.all(
			bucket.map(async entry => sessionListingModule.readSessionInfo(path.join(sessionDir, entry))),
		);
		expect(headers.filter(header => header?.id === sessionId)).toHaveLength(1);
		expect(headers.filter(header => header?.parentSessionPath === sessionId)).toHaveLength(1);
		expect(headers).toHaveLength(2);
		expect(await fsp.readdir(SessionManager.getDefaultSessionDir(missingCwd)).catch(() => [])).toHaveLength(0);
	}, 15_000);

	it("restores a relocated session to its original bucket when the chosen target cannot be entered", async () => {
		const missingCwd = path.join(root, "missing-bucket");
		const chosen = path.join(root, "chosen");
		await fsp.mkdir(chosen, { recursive: true });
		const sessionId = "019e84ed-b4cc-7000-9c87-5afe6df992c1";
		const sessionDir = SessionManager.getDefaultSessionDir(missingCwd);
		await fsp.mkdir(sessionDir, { recursive: true });
		const sessionPath = path.join(sessionDir, `${sessionId}.jsonl`);
		await Bun.write(
			sessionPath,
			[
				JSON.stringify({
					type: "session",
					id: sessionId,
					cwd: missingCwd,
					timestamp: new Date(0).toISOString(),
				}),
				JSON.stringify({
					type: "message",
					id: "e1",
					parentId: null,
					timestamp: new Date(0).toISOString(),
					message: { role: "assistant", content: "prior work" },
				}),
				"",
			].join("\n"),
		);
		const info: SessionInfo = {
			path: sessionPath,
			id: sessionId,
			cwd: missingCwd,
			created: new Date(0),
			modified: new Date(0),
			messageCount: 1,
			size: 0,
			firstMessage: "prior work",
			allMessagesText: "prior work",
		};
		vi.spyOn(sessionListingModule, "resolveResumableSession").mockResolvedValue({ scope: "global", session: info });
		const originalChdir = process.chdir.bind(process);
		vi.spyOn(process, "chdir").mockImplementation(dir => {
			if (samePath(dir, chosen)) throw new Error("operation not permitted");
			originalChdir(dir);
		});
		const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
		const parsed = parseArgs(["--resume", "019e84ed"]);
		Object.assign(parsed, { noExtensions: true, noSkills: true, noRules: true, noTools: true, noLsp: true });
		const originalIsTTY = process.stdin.isTTY;
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		const stderr: string[] = [];
		const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
			stderr.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
			return true;
		}) as typeof process.stderr.write);
		try {
			await runRootCommand(parsed, ["--resume", "019e84ed"], {
				discoverAuthStorage: async () => authStorage,
				settings: isolatedSettings(),
				selectDirectory: async () => chosen,
				createAgentSession: async () => {
					throw new Error("stop after session options");
				},
			});
		} catch (error) {
			if (!(error instanceof Error) || error.message !== "stop after session options") throw error;
		} finally {
			Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
			stderrWrite.mockRestore();
			authStorage.close();
		}

		expect((await sessionListingModule.readSessionInfo(sessionPath))?.cwd).toBe(missingCwd);
		expect(
			(await fsp.readdir(SessionManager.getDefaultSessionDir(chosen)).catch(() => [])).filter(e =>
				e.endsWith(".jsonl"),
			),
		).toHaveLength(0);
		expect(stderr.join("")).not.toContain("Recovered session directory");
	}, 15_000);

	it("re-scopes Settings back to the launch project when destination rescope fails", async () => {
		const settings = isolatedSettings();
		vi.spyOn(settings, "reloadForCwd").mockImplementation(async cwd => {
			if (samePath(cwd, resumedProject)) throw new Error("destination config unreadable");
		});
		vi.spyOn(pluginHelpers, "preloadPluginRoots").mockResolvedValue(undefined);
		const { managerCwd } = await resume(settings);
		// Otherwise path-derived values and saves would still target the failed resume target.
		expect(getProjectDir()).toBe(launchProject);
		expect(managerCwd).toBe(launchProject);
		expect(settings.getCwd()).toBe(launchProject);
	});

	it("rolls back the session manager when the resumed cwd is denied", async () => {
		const originalChdir = process.chdir.bind(process);
		vi.spyOn(process, "chdir").mockImplementation(dir => {
			if (samePath(dir, resumedProject)) throw new Error("operation not permitted");
			originalChdir(dir);
		});
		const { managerCwd } = await resume(isolatedSettings());
		expect(getProjectDir()).toBe(launchProject);
		expect(managerCwd).toBe(launchProject);
	});

	it("re-resolves the model scope from the resumed project's enabledModels after the switch", async () => {
		// enabledModels scoped only to the resumed project: the launch scope yields no patterns, so the
		// only resolveModelScope call is the post-switch recompute against the destination settings.
		const resolveModelScope = vi
			.spyOn(modelResolverModule, "resolveModelScope")
			.mockResolvedValue([{ model: { id: "model-resumed" } } as modelResolverModule.ScopedModel]);
		await resume(isolatedSettings({ enabledModels: [{ paths: [resumedProject], models: ["model-resumed"] }] }));
		expect(resolveModelScope).toHaveBeenCalledTimes(1);
		expect(resolveModelScope.mock.calls[0]?.[0]).toEqual(["model-resumed"]);
	}, 15_000);
});

describe("createSessionManager — cross-project --resume relocation (moved worktree)", () => {
	let missingRoot: string;
	let missingProject: string;

	beforeEach(async () => {
		missingRoot = await tempRoot("omp-moved-xproj-");
		missingProject = path.join(missingRoot, "worktree-gone");
	});

	it("returns undefined when fallback directory selection is cancelled", async () => {
		await mockGlobalMatch(missingProject, { write: false });
		const selectDirectory = vi.fn(async () => undefined);
		const result = await createSessionManager(buildArgs("019e84ed"), "/current/project", stubSettings, {
			interactive: true,
			selectDirectory,
		});
		expect(result).toBeUndefined();
		expect(selectDirectory).toHaveBeenCalledTimes(1);
	});

	it("throws the move-specific error when unavailable in non-interactive mode", async () => {
		const originalIsTTY = process.stdin.isTTY;
		Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
		try {
			await mockGlobalMatch(missingProject, { write: false });
			await expect(createSessionManager(buildArgs("019e84ed"), "/current/project", stubSettings)).rejects.toThrow(
				`Session "019e84ed" belongs to a directory that no longer exists (${missingProject}); select an existing directory interactively to resume it.`,
			);
		} finally {
			Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
		}
	});

	it("moves a local explicit-session-dir match whose recorded cwd is gone", async () => {
		const currentProject = path.join(missingRoot, "current-project");
		const chosenProject = path.join(missingRoot, "chosen-project");
		const explicitSessionDir = path.join(missingRoot, "sessions");
		await fsp.mkdir(currentProject, { recursive: true });
		await fsp.mkdir(chosenProject, { recursive: true });
		const moved = SessionManager.create(missingProject, explicitSessionDir);
		moved.appendMessage({ role: "user", content: "before local move", timestamp: 1 });
		await moved.flush();
		await moved.ensureOnDisk();
		const oldFile = moved.getSessionFile()!;
		const session: SessionInfo = {
			path: oldFile,
			id: moved.getSessionId(),
			cwd: missingProject,
			title: "moved-local",
			created: new Date(0),
			modified: new Date(0),
			messageCount: 1,
			size: 0,
			firstMessage: "before local move",
			allMessagesText: "before local move",
		};
		await moved.close();
		expect(fs.existsSync(missingProject)).toBe(false);
		vi.spyOn(sessionListingModule, "resolveResumableSession").mockResolvedValue({ scope: "local", session });

		const selectDirectory = vi.fn(async () => chosenProject);
		const result = (await createSessionManager(
			buildArgs(session.id.slice(0, 8), explicitSessionDir),
			currentProject,
			stubSettings,
			{ interactive: true, selectDirectory },
		))!;
		try {
			expect(result.getSessionFile()).toBe(oldFile);
			expect(result.getCwd()).toBe(path.resolve(chosenProject));
			const header = (await loadEntriesFromFile(oldFile)).find(entry => entry.type === "session");
			expect(header).toMatchObject({ cwd: path.resolve(chosenProject) });
		} finally {
			await result.close();
		}
		expect(selectDirectory).toHaveBeenCalledTimes(1);
	});
});
