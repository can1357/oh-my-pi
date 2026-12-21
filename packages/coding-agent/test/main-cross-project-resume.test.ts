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
import { createSessionManager, runRootCommand, SessionResolutionError } from "@oh-my-pi/pi-coding-agent/main";
import * as rpcInputModule from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-input";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { SessionContinuation, SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import * as sessionListingModule from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as dirsModule from "@oh-my-pi/pi-utils/dirs";
import {
	__resetDirsFromEnvForTests,
	getProjectDir,
	normalizePathForComparison,
	setAgentDir,
	setProjectDir,
} from "@oh-my-pi/pi-utils";

const SESSION_ID = "019e84ed-b4cc-7000-9c87-5afe6df992c1";
// `runRootCommand` sets PI_NO_TITLE for protocol modes.
const savedEnv = ["PI_CODING_AGENT_DIR", "PI_PROFILE", "OMP_PROFILE", "PI_NO_TITLE"].map(
	key => [key, process.env[key]] as const,
);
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

function buildArgs(resume: string, sessionDir?: string, cwd?: string): Args {
	return {
		resume,
		sessionDir,
		cwd,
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

const PIN_CASES = [
	["stays in an explicit --session-dir", "explicit"],
	["stays in an explicit --session-dir under the sessions root", "explicit-under-root"],
	["leaves the recorded project's directory for --cwd's session directory", "opened"],
	// A session another machine took over opens as a copy filed in the recorded project's own session directory.
	["leaves the recorded project's session directory for --cwd's", "copied"],
	// An SDK host with its own agent dir files sessions in `<its root>/<bucket>`: the pinned project's bucket goes beside it.
	["leaves a created session's bucket under another sessions root for --cwd's", "created-custom-root"],
	// A plain `--session-dir` launch (or SDK `create(cwd, customDir)`) designates its folder without opening a file in it.
	["stays in the --session-dir it was created with", "created-explicit"],
	// A transcript restored from a backup folder named like a project bucket: that folder is no sessions root.
	["leaves a bucket-named folder it was opened from for --cwd's session directory", "opened-from-backup"],
] as const;

async function openForPinTest(
	source: (typeof PIN_CASES)[number][1],
	root: string,
	recordedProject: string,
): Promise<{ manager: SessionManager; expectedDir: string | undefined; expectedRoot?: string }> {
	if (source === "created-custom-root") {
		const customRoot = path.join(root, "agent-sessions");
		const bucket = path.join(customRoot, path.basename(SessionManager.getDefaultSessionDir(recordedProject)));
		return {
			manager: SessionManager.create(recordedProject, bucket),
			expectedDir: undefined,
			expectedRoot: customRoot,
		};
	}
	if (source === "created-explicit") {
		const sessionDir = path.join(root, "sessions");
		return { manager: SessionManager.create(recordedProject, sessionDir), expectedDir: sessionDir };
	}
	const session = await mockGlobalMatch(recordedProject);
	if (source === "copied") {
		return {
			manager: await SessionManager.forkFrom(session.path, recordedProject),
			expectedDir: undefined,
		};
	}
	if (source === "opened")
		return {
			manager: await SessionManager.open(session.path),
			expectedDir: undefined,
		};
	if (source === "opened-from-backup") {
		const backup = path.join(root, "backup", path.basename(SessionManager.getDefaultSessionDir(recordedProject)));
		await fsp.mkdir(backup, { recursive: true });
		const file = path.join(backup, path.basename(session.path));
		await fsp.rename(session.path, file);
		return { manager: await SessionManager.open(file), expectedDir: undefined };
	}
	const sessionDir =
		source === "explicit"
			? path.join(root, "sessions")
			: path.join(dirsModule.getSessionsDir(), `review-${path.basename(root)}`);
	await fsp.mkdir(sessionDir, { recursive: true });
	const file = path.join(sessionDir, path.basename(session.path));
	await fsp.rename(session.path, file);
	return {
		manager: await SessionManager.open(file, sessionDir),
		expectedDir: sessionDir,
	};
}

describe.each(PIN_CASES)("after the --cwd pin a session that %s", (_name, source) => {
	async function pinned() {
		const root = await tempRoot("omp-xproj-pin-fork-");
		const recordedProject = path.join(root, "recorded");
		const pinnedProject = path.join(root, "pinned");
		await Promise.all([fsp.mkdir(recordedProject), fsp.mkdir(pinnedProject)]);
		const opened = await openForPinTest(source, root, recordedProject);
		// The pin `runRootCommand` applies when the open landed outside an explicit --cwd.
		opened.manager.setCwdWithoutRelocation(pinnedProject);
		const expectedDir =
			opened.expectedDir ??
			(opened.expectedRoot
				? path.join(opened.expectedRoot, path.basename(SessionManager.getDefaultSessionDir(pinnedProject)))
				: SessionManager.getDefaultSessionDir(pinnedProject));
		// A folder outside the default sessions root must be listed as session storage, so file-change journaling
		// leaves the transcripts in it alone.
		const storageDir = opened.expectedDir !== undefined || opened.expectedRoot !== undefined;
		return { manager: opened.manager, expectedDir, storageDir };
	}

	it("files a fork where the pin's rules put it", async () => {
		const { manager, expectedDir, storageDir } = await pinned();
		try {
			const forked = await manager.fork();
			if (!forked) throw new Error("expected a forked session file");
			expect(path.dirname(forked.newSessionFile)).toBe(expectedDir);
			if (storageDir) expect(manager.getSessionStorageDirs()).toContain(expectedDir);
		} finally {
			await manager.close();
		}
	});

	it("files /new where the pin's rules put it", async () => {
		const { manager, expectedDir, storageDir } = await pinned();
		try {
			await manager.newSession();
			const file = manager.getSessionFile();
			if (!file) throw new Error("expected a session file path");
			expect(path.dirname(file)).toBe(expectedDir);
			if (storageDir) expect(manager.getSessionStorageDirs()).toContain(expectedDir);
		} finally {
			await manager.close();
		}
	});
});

it("files /new in --cwd's session directory after a pinned session switches to one recorded there", async () => {
	const root = await tempRoot("omp-xproj-pin-switch-");
	const recordedProject = path.join(root, "recorded");
	const pinnedProject = path.join(root, "pinned");
	await Promise.all([fsp.mkdir(recordedProject), fsp.mkdir(pinnedProject)]);
	const { manager } = await openForPinTest("opened", root, recordedProject);
	try {
		manager.setCwdWithoutRelocation(pinnedProject);
		const target = path.join(root, "target.jsonl");
		await Bun.write(
			target,
			`${JSON.stringify({ type: "session", id: "target", cwd: pinnedProject, timestamp: new Date(0).toISOString() })}\n`,
		);
		await manager.setSessionFile(target);
		await manager.newSession();
		expect(path.dirname(manager.getSessionFile() ?? "")).toBe(SessionManager.getDefaultSessionDir(pinnedProject));
	} finally {
		await manager.close();
	}
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"files /new in --cwd's bucket after a pinned session switches to one whose directory cannot be entered",
	async () => {
		const root = await tempRoot("omp-xproj-pin-blocked-");
		const recordedProject = path.join(root, "recorded");
		const pinnedProject = path.join(root, "pinned");
		const blockedProject = path.join(root, "blocked");
		await Promise.all([fsp.mkdir(recordedProject), fsp.mkdir(pinnedProject), fsp.mkdir(blockedProject)]);
		const { manager, expectedRoot } = await openForPinTest("created-custom-root", root, recordedProject);
		if (!expectedRoot) throw new Error("expected a custom sessions root");
		await fsp.chmod(blockedProject, 0o000);
		try {
			manager.setCwdWithoutRelocation(pinnedProject);
			const target = path.join(root, "target.jsonl");
			await Bun.write(
				target,
				`${JSON.stringify({ type: "session", id: "target", cwd: blockedProject, timestamp: new Date(0).toISOString() })}\n`,
			);
			await manager.setSessionFile(target);
			await manager.newSession();
			expect(path.dirname(manager.getSessionFile() ?? "")).toBe(
				path.join(expectedRoot, path.basename(SessionManager.getDefaultSessionDir(pinnedProject))),
			);
		} finally {
			await fsp.chmod(blockedProject, 0o700);
			await manager.close();
		}
	},
);

it.each([
	["keeps a pinned session's custom sessions root", "created-custom-root"],
	["takes no sessions root from a bucket-named backup folder", "opened-from-backup"],
] as const)("on /move to another project, %s", async (_name, source) => {
	const root = await tempRoot("omp-xproj-pin-move-");
	const recordedProject = path.join(root, "recorded");
	const pinnedProject = path.join(root, "pinned");
	const movedProject = path.join(root, "moved");
	await Promise.all([fsp.mkdir(recordedProject), fsp.mkdir(pinnedProject), fsp.mkdir(movedProject)]);
	const { manager, expectedRoot } = await openForPinTest(source, root, recordedProject);
	try {
		manager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
		manager.setCwdWithoutRelocation(pinnedProject);
		await manager.moveTo(movedProject);
		expect(manager.getSessionDir()).toBe(
			expectedRoot
				? path.join(expectedRoot, path.basename(SessionManager.getDefaultSessionDir(movedProject)))
				: SessionManager.getDefaultSessionDir(movedProject),
		);
	} finally {
		await manager.close();
	}
});

describe("runRootCommand — cross-project --resume", () => {
	let root: string;
	let launchProject: string;
	let resumedProject: string;
	let resumedSession: SessionInfo;
	let originalProject: string;

	beforeEach(async () => {
		originalProject = getProjectDir();
		root = await tempRoot("omp-xproj-root-");
		launchProject = path.join(root, "launch");
		resumedProject = path.join(root, "resumed");
		await Promise.all([fsp.mkdir(launchProject), fsp.mkdir(resumedProject)]);
		resumedSession = await mockGlobalMatch(resumedProject);
		setProjectDir(launchProject);
	});

	afterEach(() => {
		setProjectDir(originalProject);
	});

	/** Runs `omp [...] --resume 019e84ed --print` (or `select.args`), stopping once session options are built. */
	async function resume(
		settings: Settings,
		launchArgs: string[] = [],
		onSession?: (cwd?: string) => void,
		select: { args: string[]; selectSession?: () => Promise<SessionInfo | null> } = {
			args: ["--resume", "019e84ed"],
		},
	) {
		const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
		const rawArgs = [...launchArgs, ...select.args, "--print"];
		const parsed = parseArgs(rawArgs);
		Object.assign(parsed, { noExtensions: true, noSkills: true, noRules: true, noTools: true, noLsp: true });
		let manager: SessionManager | undefined;
		try {
			await runRootCommand(parsed, rawArgs, {
				discoverAuthStorage: async () => authStorage,
				settings,
				selectSession: select.selectSession,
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
		return { parsed, managerCwd: manager?.getCwd(), managerSessionDir: manager?.getSessionDir() };
	}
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
		const { parsed, managerCwd } = await resume(settings, [], cwd => {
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

	it.each([
		["the open", 1, true, []],
		["the switch", 3, false, []],
		// The protocol's stdout carries frames only: the notice goes to stderr.
		["the open in --mode rpc", 1, true, ["--mode", "rpc"]],
	] as const)(
		"stays in an explicit --cwd when access to the recorded directory returns before %s",
		async (_name, denials, openedInRecorded, modeArgs) => {
			vi.spyOn(pluginHelpers, "preloadPluginRoots").mockResolvedValue(undefined);
			// RPC startup claims the process's one stdin stream, which a test process can do only once.
			vi.spyOn(rpcInputModule, "claimRpcInput").mockImplementation(() => new ReadableStream<Uint8Array>());
			const streams = [vi.spyOn(process.stdout, "write"), vi.spyOn(process.stderr, "write")];
			const denied = denyProbe("access", target => path.basename(target) === "resumed", denials);
			const { parsed, managerCwd } = await resume(isolatedSettings(), [...modeArgs, "--cwd", launchProject]);
			expect(denied.remaining).toBe(0);
			expect(getProjectDir()).toBe(launchProject);
			expect([managerCwd, parsed.cwd]).toEqual([launchProject, launchProject]);
			const [stdoutMentions, stderrMentions] = streams.map(spy =>
				spy.mock.calls.map(([chunk]) => String(chunk)).filter(text => text.includes(resumedProject)),
			);
			// Only an open that landed in the recorded directory has something to tell the user.
			const protocolMode = modeArgs.length > 0;
			const notices = protocolMode ? stderrMentions : stdoutMentions;
			if (openedInRecorded) {
				expect(notices).toHaveLength(1);
				expect(notices[0]).toContain(launchProject);
			} else {
				expect(notices).toEqual([]);
			}
			if (protocolMode) expect(stdoutMentions).toEqual([]);
		},
		15_000,
	);

	it.skipIf(process.platform === "win32")(
		"keeps the --cwd path when it names the recorded directory under another spelling",
		async () => {
			vi.spyOn(pluginHelpers, "preloadPluginRoots").mockResolvedValue(undefined);
			// A bind mount: one device and inode under two paths that canonical paths keep apart.
			const mount = path.join(root, "mount");
			await fsp.symlink(resumedProject, mount);
			vi.spyOn(dirsModule, "normalizePathForComparison").mockImplementation(target => path.resolve(target));
			const stdout = vi.spyOn(process.stdout, "write");
			const { parsed, managerCwd } = await resume(isolatedSettings(), ["--cwd", mount]);
			expect(getProjectDir()).toBe(mount);
			expect([managerCwd, parsed.cwd]).toEqual([mount, mount]);
			expect(
				stdout.mock.calls.map(([chunk]) => String(chunk)).filter(text => text.includes(resumedProject)),
			).toEqual([]);
		},
		15_000,
	);

	it("opens the session picked at startup in the explicit --session-dir", async () => {
		const sessionDir = path.join(root, "sessions");
		vi.spyOn(SessionManager, "listForPicker").mockResolvedValue({
			sessions: [resumedSession],
			complete: Promise.resolve([resumedSession]),
		});
		const { managerSessionDir } = await resume(isolatedSettings(), ["--session-dir", sessionDir], undefined, {
			args: ["--resume"],
			selectSession: async () => resumedSession,
		});
		expect(managerSessionDir).toBe(sessionDir);
	});

	it("still switches to the project of a session picked past an explicit --cwd", async () => {
		vi.spyOn(SessionManager, "listForPicker").mockResolvedValue({
			sessions: [resumedSession],
			complete: Promise.resolve([resumedSession]),
		});
		vi.spyOn(pluginHelpers, "preloadPluginRoots").mockResolvedValue(undefined);
		const { parsed, managerCwd } = await resume(isolatedSettings(), ["--cwd", launchProject], undefined, {
			args: ["--resume"],
			selectSession: async () => resumedSession,
		});
		expect(getProjectDir()).toBe(resumedProject);
		expect([managerCwd, parsed.cwd]).toEqual([resumedProject, resumedProject]);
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

describe("a --session-dir session switched to a session whose directory cannot be entered", () => {
	it.each(["fork", "new"] as const)("files %s in the --session-dir", async action => {
		const root = await tempRoot("omp-xproj-switch-");
		const launchProject = path.join(root, "launch");
		const deniedProject = path.join(root, "denied");
		const sessionDir = path.join(root, "sessions");
		await Promise.all([fsp.mkdir(launchProject), fsp.mkdir(deniedProject)]);
		const session = await mockGlobalMatch(deniedProject);
		const manager = SessionManager.create(launchProject, sessionDir);
		try {
			denyProbe("access", target => samePath(target, deniedProject));
			await manager.setSessionFile(session.path);
			if (action === "fork") {
				const forked = await manager.fork();
				if (!forked) throw new Error("expected a forked session file");
				expect(path.dirname(forked.newSessionFile)).toBe(sessionDir);
			} else {
				await manager.newSession();
				expect(path.dirname(manager.getSessionFile() ?? "")).toBe(sessionDir);
			}
		} finally {
			await manager.close();
		}
	});
});

describe("createSessionManager — --resume beside an explicit --cwd", () => {
	let root: string;
	let recordedProject: string;
	let otherProject: string;

	beforeEach(async () => {
		root = await tempRoot("omp-resume-cwd-");
		recordedProject = path.join(root, "recorded");
		otherProject = path.join(root, "other");
		await Promise.all([fsp.mkdir(recordedProject), fsp.mkdir(otherProject)]);
	});

	it.each(["id", "path"] as const)(
		"refuses a session recorded in another existing directory, named by %s, before opening it",
		async kind => {
			const session = await mockGlobalMatch(recordedProject);
			const open = vi.spyOn(SessionManager, "open");
			const arg = kind === "id" ? "019e84ed" : session.path;
			const caught = await createSessionManager(
				buildArgs(arg, undefined, otherProject),
				otherProject,
				stubSettings,
			).catch((err: unknown) => err);
			if (!(caught instanceof SessionResolutionError))
				throw new Error(`expected SessionResolutionError, got ${caught}`);
			expect(caught.message).toContain(recordedProject);
			expect(caught.message).toContain(otherProject);
			expect(caught.hint).toContain(`--fork ${arg}`);
			expect(open).not.toHaveBeenCalled();
		},
	);

	it.skipIf(process.platform === "win32")(
		"resumes when --cwd names the recorded directory through a symlink",
		async () => {
			const link = path.join(root, "link");
			await fsp.symlink(recordedProject, link);
			const session = await mockGlobalMatch(recordedProject);
			const result = await createSessionManager(buildArgs("019e84ed", undefined, link), link, stubSettings);
			if (!result) throw new Error("expected the resumed session");
			try {
				expect(result.getSessionFile()).toBe(session.path);
			} finally {
				await result.close();
			}
		},
	);

	it("resumes when the recorded directory exists but cannot be entered", async () => {
		const session = await mockGlobalMatch(recordedProject);
		denyProbe("access", target => samePath(target, recordedProject));
		const result = await createSessionManager(
			buildArgs("019e84ed", undefined, otherProject),
			otherProject,
			stubSettings,
		);
		if (!result) throw new Error("expected the resumed session");
		try {
			expect(result.getSessionFile()).toBe(session.path);
		} finally {
			await result.close();
		}
	});

	it.each(["path", "id"] as const)(
		"names the continuation that holds the newest turns in the --fork hint, resuming by %s",
		async kind => {
			const original = await mockGlobalMatch(recordedProject);
			const newer: SessionInfo = { ...original, path: path.join(recordedProject, "newer.jsonl") };
			const continuation: SessionContinuation = { session: newer, from: original.path, copies: 2 };
			if (kind === "path") vi.spyOn(sessionListingModule, "findSessionContinuation").mockResolvedValue(continuation);
			else vi.spyOn(sessionListingModule, "resolveResumeTarget").mockResolvedValue({ session: newer, continuation });
			const arg = kind === "path" ? original.path : "019e84ed";
			const caught = await createSessionManager(
				buildArgs(arg, undefined, otherProject),
				otherProject,
				stubSettings,
			).catch((err: unknown) => err);
			if (!(caught instanceof SessionResolutionError))
				throw new Error(`expected SessionResolutionError, got ${caught}`);
			expect(caught.hint).toContain(`--fork ${newer.path}`);
		},
	);

	it("opens --restore beside a --cwd that is not the recorded directory", async () => {
		const session = await mockGlobalMatch(recordedProject);
		const result = await createSessionManager(
			{ ...buildArgs("019e84ed", undefined, otherProject), restore: true },
			otherProject,
			stubSettings,
		);
		if (!result) throw new Error("expected the resumed session");
		try {
			expect(result.getSessionFile()).toBe(session.path);
		} finally {
			await result.close();
		}
	});

	it("reports a missing session path as not found", async () => {
		const missing = path.join(otherProject, "ghost.jsonl");
		const caught = await createSessionManager(
			buildArgs(missing, undefined, otherProject),
			otherProject,
			stubSettings,
		).catch((err: unknown) => err);
		if (!(caught instanceof SessionResolutionError))
			throw new Error(`expected SessionResolutionError, got ${caught}`);
		expect(caught.message).toContain("not found");
	});

	it("keeps the move prompt for a recorded directory that is gone", async () => {
		await mockGlobalMatch(path.join(root, "gone"), { write: false });
		const movePrompt = vi.fn(async () => "declined" as const);
		expect(
			await createSessionManager(
				buildArgs("019e84ed", undefined, otherProject),
				otherProject,
				stubSettings,
				movePrompt,
			),
		).toBeUndefined();
		expect(movePrompt).toHaveBeenCalledTimes(1);
	});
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
