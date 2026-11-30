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
	const movePrompt = vi.fn(async () => "declined" as const);
	const result = (await createSessionManager(buildArgs("019e84ed"), "/current/project", stubSettings, movePrompt))!;
	try {
		expect(result.getSessionFile()).toBe(session.path);
		expect(result.getCwd()).toBe(existingProject);
	} finally {
		await result.close();
	}
	expect(movePrompt).not.toHaveBeenCalled();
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

	/** Runs `omp [...] <selector> --print`, stopping once session options are built. */
	async function launch(
		settings: Settings,
		selector: string[],
		launchArgs: string[] = [],
		onSession?: (cwd?: string) => void,
	) {
		const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
		const rawArgs = [...launchArgs, ...selector, "--print"];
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
		return { parsed, managerCwd: manager?.getCwd(), managerFile: manager?.getSessionFile() };
	}
	/** Runs `omp [...] --resume 019e84ed --print`. */
	const resume = (settings: Settings, launchArgs: string[] = [], onSession?: (cwd?: string) => void) =>
		launch(settings, ["--resume", "019e84ed"], launchArgs, onSession);
	const isolatedSettings = (extra = {}) => Settings.isolated({ "marketplace.autoUpdate": "off", ...extra });

	it("uses the destination cwd after access returns during resume", async () => {
		const settings = isolatedSettings();
		const reloadForCwd = vi.spyOn(settings, "reloadForCwd");
		const preloadedCwds: (string | undefined)[] = [];
		vi.spyOn(pluginHelpers, "preloadPluginRoots").mockImplementation(async (_home, cwd) => {
			preloadedCwds.push(cwd);
		});
		const denied = denyProbe("access", target => path.basename(target) === "resumed", 2);
		let sessionOptionsCwd: string | undefined;
		let preloadedDestinationAtCreation = false;
		const { parsed, managerCwd } = await resume(settings, ["--cwd", launchProject], cwd => {
			sessionOptionsCwd = cwd;
			// The destination preload is awaited during the switch, so it precedes session creation.
			preloadedDestinationAtCreation = preloadedCwds.includes(resumedProject);
		});
		expect(denied.remaining).toBe(0);
		expect(getProjectDir()).toBe(resumedProject);
		// process.cwd() reports the physical path (/private/var/... on macOS); compare canonicalized.
		expect(samePath(process.cwd(), resumedProject)).toBe(true);
		expect(reloadForCwd).toHaveBeenCalledWith(resumedProject);
		expect([managerCwd, parsed.cwd, sessionOptionsCwd]).toEqual([resumedProject, resumedProject, resumedProject]);
		expect(preloadedDestinationAtCreation).toBe(true);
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

	/** Stores `entries` under a fresh id in the resumed project, then launches `--session-id <id>` from the launch project. */
	async function launchStoredSessionId(entries: object[]) {
		// Drops the lookup mock `beforeEach` installed: the real exact-id lookup must find the stored session.
		vi.restoreAllMocks();
		// Its own id: session ownership leases are keyed by id and shared across test processes.
		const sessionId = crypto.randomUUID();
		const stamp = new Date(0).toISOString();
		const storedFile = path.join(
			SessionManager.getDefaultSessionDir(resumedProject),
			`1970-01-01T00-00-00-000Z_${sessionId}.jsonl`,
		);
		const header = { type: "session", version: 3, id: sessionId, cwd: resumedProject, timestamp: stamp };
		await Bun.write(storedFile, `${[header, ...entries].map(line => JSON.stringify(line)).join("\n")}\n`);
		const settings = isolatedSettings();
		const reloadForCwd = vi.spyOn(settings, "reloadForCwd");
		const preloadedCwds: (string | undefined)[] = [];
		vi.spyOn(pluginHelpers, "preloadPluginRoots").mockImplementation(async (_home, cwd) => {
			preloadedCwds.push(cwd);
		});
		let sessionOptionsCwd: string | undefined;
		const { parsed, managerFile } = await launch(settings, ["--session-id", sessionId], [], cwd => {
			sessionOptionsCwd = cwd;
		});
		return { parsed, sessionId, storedFile, managerFile, reloadForCwd, preloadedCwds, sessionOptionsCwd };
	}

	it("--session-id switches startup to the project of the stored session it resumes", async () => {
		const stamp = new Date(0).toISOString();
		const { parsed, sessionId, storedFile, managerFile, reloadForCwd, preloadedCwds, sessionOptionsCwd } =
			await launchStoredSessionId([
				{
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: stamp,
					message: { role: "user", content: "hi", timestamp: 0 },
				},
			]);

		expect(managerFile, "the stored session was resumed").toBe(storedFile);
		expect(parsed.resume, "the launch resumes it").toBe(sessionId);
		expect(getProjectDir(), "startup moved to the session's project").toBe(resumedProject);
		expect(reloadForCwd).toHaveBeenCalledWith(resumedProject);
		expect(preloadedCwds, "plugins were discovered for the session's project").toContain(resumedProject);
		expect(sessionOptionsCwd, "the session runs in its project").toBe(resumedProject);
	}, 15_000);

	it("--session-id switches startup to the project of a stored session with no turn yet", async () => {
		// A first launch there created the session, then failed before its first prompt.
		const { parsed, storedFile, managerFile, sessionOptionsCwd } = await launchStoredSessionId([]);

		expect(managerFile, "the stored session was opened").toBe(storedFile);
		// Not a resume: no `--resume` gate moves startup, so the `--session-id` one must.
		expect(parsed.resume, "the launch starts fresh").toBeUndefined();
		expect(getProjectDir(), "startup moved to the session's project").toBe(resumedProject);
		expect(sessionOptionsCwd, "the session runs in its project").toBe(resumedProject);
	}, 15_000);
});

describe("createSessionManager — cross-project --resume relocation (moved worktree)", () => {
	let missingRoot: string;
	let missingProject: string;

	beforeEach(async () => {
		missingRoot = await tempRoot("omp-moved-xproj-");
		missingProject = path.join(missingRoot, "worktree-gone");
	});

	it("offers move (not fork) and returns undefined when the user declines", async () => {
		await mockGlobalMatch(missingProject, { write: false });
		expect(
			await createSessionManager(
				buildArgs("019e84ed"),
				"/current/project",
				stubSettings,
				async () => "declined" as const,
			),
		).toBeUndefined();
	});

	it("throws the move-specific error when unavailable in non-interactive mode", async () => {
		const originalIsTTY = process.stdin.isTTY;
		Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
		try {
			await mockGlobalMatch(missingProject, { write: false });
			await expect(createSessionManager(buildArgs("019e84ed"), "/current/project", stubSettings)).rejects.toThrow(
				`Session "019e84ed" belongs to a directory that no longer exists (${missingProject}); run interactively to move it into the current project.`,
			);
		} finally {
			Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
		}
	});

	it("moves a local explicit-session-dir match whose recorded cwd is gone", async () => {
		const currentProject = path.join(missingRoot, "current-project");
		const explicitSessionDir = path.join(missingRoot, "sessions");
		await fsp.mkdir(currentProject, { recursive: true });
		const moved = SessionManager.create(missingProject, explicitSessionDir);
		moved.appendMessage({ role: "user", content: "before local move", timestamp: 1 });
		await moved.flush();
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

		const movePrompt = vi.fn(async () => "accepted" as const);
		const result = (await createSessionManager(
			buildArgs(session.id.slice(0, 8), explicitSessionDir),
			currentProject,
			stubSettings,
			movePrompt,
		))!;
		try {
			expect(result.getSessionFile()).toBe(oldFile);
			expect(result.getCwd()).toBe(path.resolve(currentProject));
			const header = (await loadEntriesFromFile(oldFile)).find(entry => entry.type === "session");
			expect(header).toMatchObject({ cwd: path.resolve(currentProject) });
		} finally {
			await result.close();
		}
		expect(movePrompt).toHaveBeenCalledTimes(1);
	});
});
