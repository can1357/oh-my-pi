import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { __resetDirsFromEnvForTests, postmortem, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockHandler, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { FileSessionStorage, isSessionLeaseHeld } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { ISOLATION_OWNER_FILE } from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import { nativeWorkspace, runIsolatedSubprocess } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import * as labelModule from "@oh-my-pi/pi-coding-agent/task/label";
import * as worktreeModule from "@oh-my-pi/pi-coding-agent/task/worktree";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { ThreadService } from "@oh-my-pi/pi-coding-agent/thread/services";
import { agentsThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/agents";
import { identityThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/identity";
import {
	SubagentWorker,
	SubagentWorkerPool,
	setSubagentWorkerPoolForTests,
} from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import * as natives from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { executorOptions, taskResult } from "../helpers/Ucodingagen10";
import { initWorktreeFixture } from "../helpers/git-worktree";
import { createSessionDefaults } from "../helpers/session-defaults";
import { FakeChatServer } from "../helpers/fake-chat-server";
import { reservedToken, whenReleased, within } from "../helpers/launch-reservation";
import type { IsolationLaunchProbe, IsolationLaunchProbeGlobals } from "../fixtures/isolation-launch-worker";

const tempRoots: string[] = [];
/** Order of worktree captures and the run's IRC wake release. */
let events: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	events = [];
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

/**
 * Runs a kept-alive branch-mode isolated agent whose workspace delta is
 * `runEndPatch` when it finishes and `releasePatch` when it is released, and
 * returns how many times a task branch was committed.
 */
async function commitsAcrossRelease(
	id: string,
	runEndPatch: string,
	releasePatch: string,
	options: { cleanup?: () => Promise<void>; afterRun?: () => Promise<void> } = {},
): Promise<number> {
	const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-release-"));
	tempRoots.push(artifactsDir);
	const result = taskResult(id, "task", { output: "done", durationMs: 1, requests: 0 });
	const baseline = {
		root: { repoRoot: "/repo", headCommit: "base", staged: "", unstaged: "", untracked: [], untrackedPatch: "" },
		nested: [],
	};
	vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue({
		mergedDir: "/repo/isolated",
		backend: natives.IsoBackendKind.Rcopy,
		fellBack: false,
		fallbackReason: null,
	});
	vi.spyOn(worktreeModule, "captureIsolationBaseline").mockResolvedValue(baseline);
	vi.spyOn(worktreeModule, "cleanupIsolation").mockImplementation(options.cleanup ?? (async () => {}));
	vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: releasePatch, nestedPatches: [] });
	const commitSpy = vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(async () => {
		events.push("commit");
		return { branchName: `omp/task/${id}`, baseSha: "base", rootPatch: runEndPatch, nestedPatches: [] };
	});
	const session = {
		prepareForHeadlessAdvisorDrain: () => {},
		waitForAdvisorCatchup: async () => true,
		dispose: async () => {},
	} as unknown as AgentSession;
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		AgentRegistry.global().register({
			id: options.id,
			displayName: options.id,
			kind: "sub",
			session,
			sessionFile: `/tmp/${options.id}.jsonl`,
			status: "running",
		});
		// A held peer message would wake a turn in the worktree once released.
		options.deferIrcWakeRelease?.(() => events.push("irc wakes released"));
		await executorModule.finalizeSubagentLifecycle({
			id: options.id,
			session,
			aborted: false,
			keepAlive: true,
			isolated: true,
			agentIdleTtlMs: 0,
			reviveSession: async () => session,
			onRelease: options.onRelease,
		});
		return result;
	});

	await runIsolatedSubprocess({
		baseOptions: executorOptions(id, { cwd: "/repo" }),
		context: { repoRoot: "/repo" },
		openWorkspace: nativeWorkspace(undefined),
		agentId: id,
		mergeMode: "branch",
		artifactsDir,
		buildFailureResult: error => ({ ...result, exitCode: 1, error: String(error) }),
	});
	if (options.afterRun) await options.afterRun();
	else await AgentLifecycleManager.global().release(id);
	return commitSpy.mock.calls.length;
}

describe("isolated agent release", () => {
	const patch = "diff --git a/task.txt b/task.txt\n+work\n";

	it.each([
		["ReleaseUnchanged", patch, 1],
		["ReleaseChanged", `${patch}+follow-up\n`, 2],
	] as const)("commits only changed work on release (%s)", async (id, releasePatch, commits) => {
		expect(await commitsAcrossRelease(id, patch, releasePatch)).toBe(commits);
	});

	it("lets held peer messages wake the agent only after the run-end branch is committed", async () => {
		await commitsAcrossRelease("ReleaseAfterCapture", patch, patch);
		expect(events).toEqual(["commit", "irc wakes released"]);
	});

	it("keeps a timed-out shutdown release alive until the sandbox is removed", async () => {
		const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "omp-signal-isolation-"));
		tempRoots.push(sandbox);
		const finishCleanup = Promise.withResolvers<void>();
		const registrations = vi.spyOn(postmortem, "register");
		await commitsAcrossRelease("ReleaseAfterDeadline", patch, patch, {
			cleanup: async () => {
				await finishCleanup.promise;
				await fs.rm(sandbox, { recursive: true });
			},
			afterRun: async () => {
				await AgentLifecycleManager.global().dispose(Date.now());
				expect(
					await fs.stat(sandbox).then(
						() => true,
						() => false,
					),
				).toBe(true);
				const signalRelease = registrations.mock.calls.find(
					([id]) => id === "isolation-release:ReleaseAfterDeadline",
				)?.[1];
				expect(signalRelease).toBeDefined();
				const awaitedCleanup = signalRelease?.(postmortem.Reason.SIGHUP);
				finishCleanup.resolve();
				await awaitedCleanup;
				expect(
					await fs.stat(sandbox).then(
						() => true,
						() => false,
					),
				).toBe(false);
			},
		});
	});
});

/**
 * One entry of a directory tree: a file as its text when its bytes are UTF-8 text, else as their length and SHA-256;
 * a symlink as its target; a directory as itself. Equal entries are equal bytes.
 */
type TreeEntry = { text: string } | { bytes: number; sha256: string } | { symlink: string } | { directory: true };

function fileEntry(bytes: Buffer): TreeEntry {
	const text = bytes.toString("utf8");
	if (!text.includes("\0") && Buffer.from(text, "utf8").equals(bytes)) return { text };
	return { bytes: bytes.length, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
}

/**
 * Every entry under `dir` whose first path segment relative to `dir` passes `include`, as a {@link TreeEntry} by that
 * relative path; `null` when `dir` does not exist.
 */
async function treeEntries(
	dir: string,
	include: (topName: string) => boolean = () => true,
): Promise<Record<string, TreeEntry> | null> {
	let found;
	try {
		found = await fs.readdir(dir, { recursive: true, withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	const entries: Record<string, TreeEntry> = {};
	for (const entry of found) {
		const file = path.join(entry.parentPath, entry.name);
		const relative = path.relative(dir, file);
		if (!include(relative.split(path.sep)[0] ?? relative)) continue;
		if (entry.isSymbolicLink()) entries[relative] = { symlink: await fs.readlink(file) };
		else if (entry.isDirectory()) entries[relative] = { directory: true };
		else entries[relative] = fileEntry(await fs.readFile(file));
	}
	return entries;
}

/** Every entry named `<id>` or `<id>.<anything>` in `dir`, and everything under such a directory. */
function filesKeyedBy(dir: string, id: string): Promise<Record<string, TreeEntry> | null> {
	return treeEntries(dir, name => name === id || name.startsWith(`${id}.`));
}

/**
 * Which file sits at `file`: its inode and modification time in nanoseconds, as strings, so a file deleted and written
 * again with the same bytes reads as another file. `null` when nothing is there.
 */
async function fileIdentity(file: string): Promise<{ ino: string; mtimeNs: string } | null> {
	try {
		const stat = await fs.stat(file, { bigint: true });
		return { ino: stat.ino.toString(), mtimeNs: stat.mtimeNs.toString() };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/**
 * Who holds the ownership lease of session `sessionId`, whose lock files live in `dir` (see `tryAcquireSessionLease`;
 * a plain-token id names its lock file): whether it is held, every lock file there, and the session's lock file as
 * bytes and identity (`null` where the platform keeps no lock file).
 */
async function leaseOf(dir: string, sessionId: string) {
	const lockFile = path.join(dir, sessionId);
	const identity = await fileIdentity(lockFile);
	let lockFiles: string[] = [];
	try {
		lockFiles = (await fs.readdir(dir)).sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return {
		held: isSessionLeaseHeld(sessionId),
		lockFiles,
		lockFile: identity && { contents: fileEntry(await fs.readFile(lockFile)), ...identity },
	};
}

/** Every field of `ref`: its live session by reference, every other field by value. */
function recordOf(ref: AgentRef | undefined) {
	if (!ref) return undefined;
	const { session, ...fields } = ref;
	return { session, fields: structuredClone(fields) };
}

/** A frame a bus sent under an agent id. */
interface FrameUnderId {
	bus: string;
	channel: string;
	status: unknown;
	description: unknown;
}

/**
 * Records every frame each of `buses` sends from now on, on every channel, and returns a reader of the frames whose
 * `id` or `progress.id` is a given id.
 */
function recordFrames(buses: Record<string, EventBus>): (id: string) => FrameUnderId[] {
	const sent = Object.entries(buses).map(([bus, eventBus]) => ({ bus, emit: vi.spyOn(eventBus, "emit") }));
	return id =>
		sent.flatMap(({ bus, emit }) =>
			emit.mock.calls.flatMap(([channel, data]): FrameUnderId[] => {
				if (typeof data !== "object" || data === null) return [];
				const frame = data as {
					id?: unknown;
					status?: unknown;
					description?: unknown;
					progress?: { id?: unknown; status?: unknown; description?: unknown };
				};
				if (frame.id !== id && frame.progress?.id !== id) return [];
				return [
					{
						bus,
						channel,
						status: frame.status ?? frame.progress?.status,
						description: frame.description ?? frame.progress?.description,
					},
				];
			}),
		);
}

describe("a refused same-id launch in an isolated run leaves the owner's workspace, patches, task branch and record as they were", () => {
	const OWNER_ID = "IsolatedOwner";
	/** The id of the owner's session, in its transcript's header: its lease. */
	const OWNER_SESSION_ID = "owner-session";
	const MOCK_API_SOURCE = "test/isolation-release-refused-launch";
	const ENV_KEYS = [
		"HOME",
		"PI_CODING_AGENT_DIR",
		"OMP_PROFILE",
		"PI_PROFILE",
		"OMP_WORKTREE_DIR",
		"PI_TEST_SESSION_OWNERS_DIR",
	] as const;
	let savedEnv: Record<string, string | undefined> = {};
	let temp: TempDir;
	/** The owner's isolation workspace, torn down after the test with whatever a launch left in its place. */
	let ownerWorkspace: worktreeModule.IsolationHandle | undefined;
	/** Where this test's session ownership leases keep their lock files. */
	let ownersDir: string;

	function restoreEnvValue(key: string, value: string | undefined): void {
		if (value === undefined) {
			delete process.env[key];
			delete Bun.env[key];
			return;
		}
		process.env[key] = value;
		Bun.env[key] = value;
	}

	beforeEach(async () => {
		savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		temp = await TempDir.create("@omp-refused-isolated-launch-");
		// The scratch dir is the home: project discovery walks up from the checkout and stops at os.homedir().
		restoreEnvValue("HOME", temp.path());
		vi.spyOn(os, "homedir").mockReturnValue(temp.path());
		setAgentDir(temp.join(".omp", "agent"));
		restoreEnvValue("OMP_WORKTREE_DIR", temp.join("wt"));
		ownersDir = temp.join("session-owners");
		restoreEnvValue("PI_TEST_SESSION_OWNERS_DIR", ownersDir);
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		registerMockApi(MOCK_API_SOURCE);
	}, 15_000);

	afterEach(async () => {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		if (ownerWorkspace) await worktreeModule.cleanupIsolation(ownerWorkspace);
		ownerWorkspace = undefined;
		unregisterCustomApis(MOCK_API_SOURCE);
		vi.restoreAllMocks();
		for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
		__resetDirsFromEnvForTests();
		// The refused launch opened agent.db and models.db under the scratch home.
		AgentStorage.close();
		closeModelCache();
		await temp.remove();
	}, 30_000);

	/** Models whose `mock/mock-model` answers every request with one line by default, and whose task labels resolve at once. */
	function stubModels(
		authStorage: AuthStorage,
		handler: MockHandler = () => ({ content: ["The launch's reply."] }),
	): ModelRegistry {
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const mock = createMockModel({ handler });
		const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
		// The label resolves at once, so a label frame sent before a refusal is among the frames recorded.
		vi.spyOn(labelModule, "generateTaskLabel").mockResolvedValue("The launch's label");
		return modelRegistry;
	}

	/** An isolated launch of `agentId` (default `OWNER_ID`) in `repoRoot` on the stub models, through the isolation runner. */
	function launchIsolated(args: {
		agentId?: string;
		repoRoot: string;
		artifactsDir: string;
		mergeMode: "patch" | "branch";
		authStorage: AuthStorage;
		modelRegistry: ModelRegistry;
		eventBus?: EventBus;
		subagentEventBus?: EventBus;
		keepAlive?: boolean;
		signal?: AbortSignal;
		cleanupGraceMs?: number;
		onCleanupDeferred?: (completion: Promise<void>) => void;
	}): Promise<SingleResult> {
		const id = args.agentId ?? OWNER_ID;
		return runIsolatedSubprocess({
			baseOptions: {
				cwd: args.repoRoot,
				artifactsDir: args.artifactsDir,
				agent: {
					name: "task",
					description: "Task agent",
					systemPrompt: "test",
					tools: ["read"],
					source: "bundled",
				},
				task: "The launch's task",
				assignment: "The launch's assignment",
				index: 1,
				id,
				parentToolCallId: "launch-call",
				modelOverride: "mock/mock-model",
				authStorage: args.authStorage,
				modelRegistry: args.modelRegistry,
				settings: Settings.isolated({
					"async.enabled": false,
					"compaction.enabled": false,
					"retry.enabled": false,
					"todo.enabled": false,
					"todo.reminders": false,
					"advisor.enabled": false,
					modelRoles: { default: "mock/mock-model" },
				}),
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
				keepAlive: args.keepAlive,
				signal: args.signal,
				cleanupGraceMs: args.cleanupGraceMs,
				onCleanupDeferred: args.onCleanupDeferred,
				eventBus: args.eventBus,
				subagentEventBus: args.subagentEventBus,
			},
			context: { repoRoot: args.repoRoot },
			openWorkspace: nativeWorkspace(undefined),
			agentId: id,
			mergeMode: args.mergeMode,
			artifactsDir: args.artifactsDir,
			buildFailureResult: error => ({
				...taskResult(id, "task", { output: "done", durationMs: 1, requests: 0 }),
				exitCode: 1,
				error: String(error),
			}),
		});
	}

	for (const mergeMode of ["patch", "branch"] as const) {
		it(`in ${mergeMode} mode`, async () => {
			const { cwd: repoRoot } = await initWorktreeFixture(temp, []);
			const repo = vcs.requireGit(repoRoot);
			const base = await repo.headSha();
			if (!base) throw new Error("The fixture repository has no commit.");
			const taskBranch = `omp/task/${OWNER_ID}`;
			await repo.createBranch(taskBranch, base, false);
			// The owner's workspace, open at its slot, holds work the owner has not committed.
			ownerWorkspace = await worktreeModule.ensureIsolation(repoRoot, OWNER_ID);
			await Bun.write(path.join(ownerWorkspace.mergedDir, "lesson.txt"), "after\n");
			await Bun.write(path.join(ownerWorkspace.mergedDir, "owner-work.txt"), "The owner's uncommitted work.\n");
			const workspaceDir = worktreeModule.taskIsolationBaseDir(repoRoot, OWNER_ID);
			// Beside it: the owner's transcript, output, sidecar, root patch and one nested patch, each with known bytes.
			const artifactsDir = temp.join("artifacts");
			await fs.mkdir(artifactsDir, { recursive: true });
			const artifact = (suffix: string) => path.join(artifactsDir, `${OWNER_ID}.${suffix}`);
			const header = {
				type: "session",
				version: 3,
				id: OWNER_SESSION_ID,
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd: ownerWorkspace.mergedDir,
			};
			await Bun.write(artifact("jsonl"), `${JSON.stringify(header)}\n`);
			await Bun.write(artifact("md"), "The owner's report.\n");
			await Bun.write(artifact("json"), '{\n  "owner": true\n}\n');
			await Bun.write(artifact("patch"), "diff --git a/lesson.txt b/lesson.txt\n-before\n+after\n");
			await Bun.write(artifact("nested-0-vendor_lib.patch"), "diff --git a/lib.txt b/lib.txt\n-old\n+new\n");
			// The owner is live and kept alive: a session is attached, and the lifecycle holds it, so its workspace stays.
			const registry = AgentRegistry.global();
			const owner = registry.register({
				id: OWNER_ID,
				displayName: "task",
				kind: "sub",
				session: { ...createSessionDefaults() } as unknown as AgentSession,
				sessionFile: artifact("jsonl"),
				status: "idle",
				history: {
					agent: "task",
					outputPath: artifact("md"),
					patchPath: artifact("patch"),
					branchName: taskBranch,
					nestedPatchPaths: [artifact("nested-0-vendor_lib.patch")],
				},
			});
			AgentLifecycleManager.global().adopt(OWNER_ID, { idleTtlMs: 0 }, owner);
			/** Each resource keyed by the id. */
			const resources = async () => ({
				workspace: await treeEntries(workspaceDir),
				// The marker's bytes do not tell a rewrite with the same owner from the marker the owner wrote.
				marker: await fileIdentity(path.join(workspaceDir, ISOLATION_OWNER_FILE)),
				files: await filesKeyedBy(artifactsDir, OWNER_ID),
				taskBranch: await repo.resolveRef(`refs/heads/${taskBranch}`),
				record: recordOf(registry.get(OWNER_ID)),
				lease: await leaseOf(ownersDir, OWNER_SESSION_ID),
			});

			const eventBus = new EventBus();
			const subagentEventBus = new EventBus();
			const authStorage = createInMemoryAuthStorage();
			let releaseOwnerLease: (() => void) | null = null;
			let stopRegistryEvents: (() => void) | undefined;
			try {
				// The owner holds its session's ownership lease, as a session that has written its transcript does.
				releaseOwnerLease = new FileSessionStorage().claimSession(OWNER_SESSION_ID, artifact("jsonl"));
				if (!releaseOwnerLease) throw new Error("The owner could not take its session lease.");
				const modelRegistry = stubModels(authStorage);

				const before = await resources();
				const registryEvents: string[] = [];
				stopRegistryEvents = registry.onChange(event => {
					if (event.ref.id === OWNER_ID) registryEvents.push(event.type);
				});
				const framesUnder = recordFrames({ event: eventBus, subagent: subagentEventBus });

				const launched = await launchIsolated({
					repoRoot,
					artifactsDir,
					mergeMode,
					authStorage,
					modelRegistry,
					eventBus,
					subagentEventBus,
				});

				expect(launched.exitCode).toBe(1);
				expect(launched.error).toContain(`Agent "${OWNER_ID}" is already owned by another session generation.`);
				// Each resource keyed by the id, after the refused launch, against the same resource before it.
				expect({
					outputPath: launched.outputPath,
					...(await resources()),
					registryEvents,
					frames: framesUnder(OWNER_ID),
				}).toEqual({ outputPath: undefined, ...before, registryEvents: [], frames: [] });
				// Once the owner lets its lease go, the lease is free: the refused launch holds no claim on it.
				releaseOwnerLease();
				expect(isSessionLeaseHeld(OWNER_SESSION_ID)).toBe(false);
			} finally {
				stopRegistryEvents?.();
				releaseOwnerLease?.();
				authStorage.close();
			}
		}, 60_000);
	}

	it("for a parked owner that can still be revived, before it opens a workspace, and lets its reservation go", async () => {
		// Regression: a parked owner with no session lets the launch's reservation through, so only the free-id check
		// refuses the launch. Without it, the refused launch rebuilds the id's workspace over the one the parked owner
		// keeps: when the owner is revived, its uncommitted work is gone and its edits are undone.
		const { cwd: repoRoot } = await initWorktreeFixture(temp, []);
		const repo = vcs.requireGit(repoRoot);
		const base = await repo.headSha();
		if (!base) throw new Error("The fixture repository has no commit.");
		const taskBranch = `omp/task/${OWNER_ID}`;
		await repo.createBranch(taskBranch, base, false);
		// The owner's workspace, which stays open at its slot while the owner is parked, holds work it has not committed.
		ownerWorkspace = await worktreeModule.ensureIsolation(repoRoot, OWNER_ID);
		await Bun.write(path.join(ownerWorkspace.mergedDir, "lesson.txt"), "after\n");
		await Bun.write(path.join(ownerWorkspace.mergedDir, "owner-work.txt"), "The owner's uncommitted work.\n");
		const workspaceDir = worktreeModule.taskIsolationBaseDir(repoRoot, OWNER_ID);
		// Beside it: the owner's transcript, output, sidecar, root patch and one nested patch, each with known bytes.
		const artifactsDir = temp.join("artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const artifact = (suffix: string) => path.join(artifactsDir, `${OWNER_ID}.${suffix}`);
		const header = {
			type: "session",
			version: 3,
			id: OWNER_SESSION_ID,
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd: ownerWorkspace.mergedDir,
		};
		await Bun.write(artifact("jsonl"), `${JSON.stringify(header)}\n`);
		await Bun.write(artifact("md"), "The owner's report.\n");
		await Bun.write(artifact("json"), '{\n  "owner": true\n}\n');
		await Bun.write(artifact("patch"), "diff --git a/lesson.txt b/lesson.txt\n-before\n+after\n");
		await Bun.write(artifact("nested-0-vendor_lib.patch"), "diff --git a/lib.txt b/lib.txt\n-old\n+new\n");
		const registry = AgentRegistry.global();
		const lifecycle = AgentLifecycleManager.global();
		const eventBus = new EventBus();
		const subagentEventBus = new EventBus();
		const authStorage = createInMemoryAuthStorage();
		let releaseOwnerLease: (() => void) | null = null;
		let ownerRegistered = false;
		let stopRegistryEvents: (() => void) | undefined;
		try {
			// The owner's session holds its transcript's lease until the park disposes it, as a live session does.
			const releaseLease = new FileSessionStorage().claimSession(OWNER_SESSION_ID, artifact("jsonl"));
			if (!releaseLease) throw new Error("The owner could not take its session lease.");
			releaseOwnerLease = releaseLease;
			// The session a revive of the owner brings back, and the record each revive was asked to revive.
			const revived = { ...createSessionDefaults() } as unknown as AgentSession;
			const revivedFrom: AgentRef[] = [];
			let reviverDropped = 0;
			// The owner finished its run and stays alive: idle, adopted with its reviver, then parked.
			const owner = registry.register({
				id: OWNER_ID,
				displayName: "task",
				kind: "sub",
				session: { ...createSessionDefaults(), dispose: async () => releaseLease() } as unknown as AgentSession,
				sessionFile: artifact("jsonl"),
				status: "idle",
				history: {
					agent: "task",
					outputPath: artifact("md"),
					patchPath: artifact("patch"),
					branchName: taskBranch,
					nestedPatchPaths: [artifact("nested-0-vendor_lib.patch")],
				},
			});
			ownerRegistered = true;
			lifecycle.adopt(
				OWNER_ID,
				{
					idleTtlMs: 0,
					revive: async expected => {
						revivedFrom.push(expected);
						return revived;
					},
					onReviverDropped: () => {
						reviverDropped++;
					},
				},
				owner,
			);
			await lifecycle.park(OWNER_ID);
			const modelRegistry = stubModels(authStorage);
			/** Each resource keyed by the id, and whether the owner can still be revived as the park left it. */
			const ownerState = async () => ({
				workspace: await treeEntries(workspaceDir),
				// The marker's bytes do not tell a rewrite with the same owner from the marker the owner wrote.
				marker: await fileIdentity(path.join(workspaceDir, ISOLATION_OWNER_FILE)),
				files: await filesKeyedBy(artifactsDir, OWNER_ID),
				taskBranch: await repo.resolveRef(`refs/heads/${taskBranch}`),
				record: recordOf(registry.get(OWNER_ID)),
				lease: await leaseOf(ownersDir, OWNER_SESSION_ID),
				adopted: lifecycle.has(OWNER_ID, owner),
				revives: revivedFrom.length,
				reviverDropped,
			});
			const before = await ownerState();
			// Parked with no session and still adopted with its reviver.
			expect({
				session: before.record?.session,
				status: before.record?.fields.status,
				adopted: before.adopted,
			}).toEqual({ session: null, status: "parked", adopted: true });
			const openedWorkspaces = vi.spyOn(worktreeModule, "ensureIsolation");
			const reserve = vi.spyOn(registry, "reserveLaunch");
			const registryEvents: string[] = [];
			stopRegistryEvents = registry.onChange(event => {
				if (event.ref.id === OWNER_ID) registryEvents.push(event.type);
			});
			const framesUnder = recordFrames({ event: eventBus, subagent: subagentEventBus });

			const launched = await launchIsolated({
				repoRoot,
				artifactsDir,
				mergeMode: "branch",
				authStorage,
				modelRegistry,
				eventBus,
				subagentEventBus,
			});

			expect({ exitCode: launched.exitCode, error: launched.error }).toEqual({
				exitCode: 1,
				error: expect.stringContaining(`Agent "${OWNER_ID}" is already owned by another session generation.`),
			});
			// It opened no workspace, and each resource keyed by the id is as it was before the launch.
			expect({
				outputPath: launched.outputPath,
				openedWorkspaces: openedWorkspaces.mock.calls.length,
				...(await ownerState()),
				registryEvents,
				frames: framesUnder(OWNER_ID),
			}).toEqual({ outputPath: undefined, openedWorkspaces: 0, ...before, registryEvents: [], frames: [] });
			// The launch let its reservation go: its token holds nothing, and the id can be reserved again.
			const token = reservedToken(reserve);
			const heldAfter = token && registry.reserveLaunch(OWNER_ID, token);
			const again = registry.reserveLaunch(OWNER_ID);
			if (again) registry.releaseLaunch(OWNER_ID, again);
			expect({ token: typeof token, heldAfter, again: typeof again }).toEqual({
				token: "string",
				heldAfter: undefined,
				again: "string",
			});
			// The owner can still be revived: its reviver brings it back on the same record.
			const live = await lifecycle.ensureLive(OWNER_ID);
			expect({
				live: live === revived,
				revivedFrom: revivedFrom.map(ref => ref === owner),
				current: registry.get(OWNER_ID) === owner,
				status: owner.status,
			}).toEqual({ live: true, revivedFrom: [true], current: true, status: "idle" });
		} finally {
			stopRegistryEvents?.();
			if (ownerRegistered) await lifecycle.release(OWNER_ID);
			releaseOwnerLease?.();
			authStorage.close();
		}
	}, 60_000);

	it("while an isolated launch of the same id is still on its way to registering it", async () => {
		const { cwd: repoRoot } = await initWorktreeFixture(temp, []);
		const artifactsDir = temp.join("artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const workspaceDir = worktreeModule.taskIsolationBaseDir(repoRoot, OWNER_ID);
		const authStorage = createInMemoryAuthStorage();
		const firstAtRegistration = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let first: Promise<SingleResult> | undefined;
		try {
			const modelRegistry = stubModels(authStorage);
			// The first launch stops where its session would register the id, past its workspace and its transcript;
			// every later session is created as usual.
			const createAgentSession = sdkModule.createAgentSession;
			let sessions = 0;
			vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
				if (sessions++ === 0) {
					firstAtRegistration.resolve();
					await releaseFirst.promise;
				}
				return createAgentSession(options);
			});
			const launch = () =>
				launchIsolated({
					repoRoot,
					artifactsDir,
					mergeMode: "patch",
					authStorage,
					modelRegistry,
					keepAlive: false,
				});
			first = launch();
			await firstAtRegistration.promise;
			// What the first launch has made so far: its workspace with its owner marker, and its transcript.
			const firstLaunchLeft = async () => ({
				workspace: await treeEntries(workspaceDir),
				marker: await fileIdentity(path.join(workspaceDir, ISOLATION_OWNER_FILE)),
				files: await filesKeyedBy(artifactsDir, OWNER_ID),
			});
			const before = await firstLaunchLeft();

			const second = await launch();

			expect({
				second: {
					exitCode: second.exitCode,
					refused: second.error?.includes(`Agent "${OWNER_ID}" is already owned by another session generation.`),
				},
				...(await firstLaunchLeft()),
			}).toEqual({ second: { exitCode: 1, refused: true }, ...before });
		} finally {
			releaseFirst.resolve();
			await first;
			authStorage.close();
		}
	}, 60_000);

	it("while an isolated launch of the same id on another thread is still on its way to registering it", async () => {
		// A main-thread parent's task call may name its child `HomedParent.Child`, the id the parent `HomedParent`,
		// homed on a worker, gives its child `Child`: the two launches share the id's workspace slot.
		const id = "HomedParent.Child";
		const { cwd: repoRoot } = await initWorktreeFixture(temp, []);
		const artifactsDir = temp.join("artifacts");
		// The worker-homed parent's children keep their files in that parent's own artifacts directory.
		const homedParentArtifactsDir = path.join(artifactsDir, "HomedParent");
		await fs.mkdir(homedParentArtifactsDir, { recursive: true });
		const workspaceDir = worktreeModule.taskIsolationBaseDir(repoRoot, id);
		const registry = AgentRegistry.global();
		const authStorage = createInMemoryAuthStorage();
		const firstAtRegistration = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let first: Promise<SingleResult> | undefined;
		let worker: SubagentWorker | undefined;
		try {
			// The worker-homed parent's thread: a subagent worker whose agent registry and lifecycle are main's.
			const homedParent = Promise.withResolvers<IsolationLaunchProbe>();
			const probeService: ThreadService = {
				name: "isolation-launch-probe",
				globals: (): IsolationLaunchProbeGlobals => ({ ready: probe => homedParent.resolve(probe) }),
			};
			worker = new SubagentWorker({
				entry: new URL("../fixtures/isolation-launch-worker.ts", import.meta.url),
				services: [identityThreadService, agentsThreadService, probeService],
				initTimeoutMs: 30_000,
			});
			await worker.ready;
			const onWorker = await homedParent.promise;
			if ((await onWorker.slotOf(repoRoot, id)) !== workspaceDir) {
				throw new Error("The worker keeps the id's workspace in another slot than the main thread.");
			}
			const modelRegistry = stubModels(authStorage);
			// The main-thread launch stops where its session would register the id, past its workspace and its
			// transcript; every later session is created as usual.
			const createAgentSession = sdkModule.createAgentSession;
			let sessions = 0;
			vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
				if (sessions++ === 0) {
					firstAtRegistration.resolve();
					await releaseFirst.promise;
				}
				return createAgentSession(options);
			});
			first = launchIsolated({
				agentId: id,
				repoRoot,
				artifactsDir,
				mergeMode: "patch",
				authStorage,
				modelRegistry,
				keepAlive: false,
			});
			await firstAtRegistration.promise;
			// What the main-thread launch has made so far: its workspace with its owner marker, and its transcript.
			const firstLaunchLeft = async () => ({
				workspace: await treeEntries(workspaceDir),
				marker: await fileIdentity(path.join(workspaceDir, ISOLATION_OWNER_FILE)),
				files: await filesKeyedBy(artifactsDir, id),
				record: recordOf(registry.get(id)),
			});
			const before = await firstLaunchLeft();

			const second = await onWorker.launchIsolated({ agentId: id, repoRoot, artifactsDir: homedParentArtifactsDir });

			expect({
				second: {
					exitCode: second.exitCode,
					refused: second.error?.includes(`Agent "${id}" is already owned by another session generation.`),
					openedWorkspace: second.openedWorkspace,
				},
				...(await firstLaunchLeft()),
			}).toEqual({ second: { exitCode: 1, refused: true, openedWorkspace: false }, ...before });
		} finally {
			releaseFirst.resolve();
			await first;
			worker?.terminate("test end");
			authStorage.close();
		}
	}, 60_000);

	const releasePaths: ReadonlyArray<{
		name: string;
		agentId: string;
		makeHandler?: () => MockHandler;
		throwBeforeRegister?: boolean;
		firstSignal?: () => AbortSignal;
		expectFirst: (first: SingleResult, registered: string[]) => void;
	}> = [
		{
			name: "success",
			agentId: "IsolatedReleaseSuccess",
			expectFirst: (first, registered) => {
				expect({
					exitCode: first.exitCode,
					aborted: Boolean(first.aborted),
					error: first.error,
					registered,
				}).toEqual({
					exitCode: 0,
					aborted: false,
					error: undefined,
					registered: ["IsolatedReleaseSuccess"],
				});
			},
		},
		{
			name: "failure after registration",
			agentId: "IsolatedReleaseFailure",
			makeHandler: () => {
				let modelCalls = 0;
				return () =>
					modelCalls++ === 0
						? { throw: "provider error after registration" }
						: { content: ["The launch's reply."] };
			},
			expectFirst: (first, registered) => {
				expect(first.exitCode).toBe(1);
				expect(Boolean(first.aborted)).toBe(false);
				expect(first.error).toContain("provider error after registration");
				expect(registered).toEqual(["IsolatedReleaseFailure"]);
			},
		},
		{
			name: "abort",
			agentId: "IsolatedReleaseAbort",
			firstSignal: () => AbortSignal.abort("caller cancelled"),
			expectFirst: (first, registered) => {
				expect({
					exitCode: first.exitCode,
					aborted: Boolean(first.aborted),
					registered,
				}).toEqual({
					exitCode: 1,
					aborted: true,
					registered: [],
				});
			},
		},
		{
			name: "a throw before registration",
			agentId: "IsolatedReleaseThrow",
			throwBeforeRegister: true,
			expectFirst: (first, registered) => {
				expect(first.exitCode).toBe(1);
				expect(Boolean(first.aborted)).toBe(false);
				expect(first.error).toContain("session startup failed before registration");
				expect(registered).toEqual([]);
			},
		},
	];

	for (const row of releasePaths) {
		it(`releases its id reservation after ${row.name}`, async () => {
			const { cwd: repoRoot } = await initWorktreeFixture(temp, []);
			const artifactsDir = temp.join("artifacts");
			await fs.mkdir(artifactsDir, { recursive: true });
			const authStorage = createInMemoryAuthStorage();
			const registry = AgentRegistry.global();
			let registered: string[] = [];
			let stopRegistryEvents: (() => void) | undefined;
			try {
				const modelRegistry = stubModels(authStorage, row.makeHandler?.());
				if (row.throwBeforeRegister) {
					const createAgentSession = sdkModule.createAgentSession;
					let sessionCalls = 0;
					vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
						if (sessionCalls++ === 0) throw new Error("session startup failed before registration");
						return createAgentSession(options);
					});
				}
				stopRegistryEvents = registry.onChange(event => {
					if (event.type === "registered" && event.ref.id === row.agentId) registered.push(event.ref.id);
				});
				const launch = (signal?: AbortSignal) =>
					launchIsolated({
						agentId: row.agentId,
						repoRoot,
						artifactsDir,
						mergeMode: "patch",
						authStorage,
						modelRegistry,
						keepAlive: false,
						signal,
					});

				const first = await launch(row.firstSignal?.());
				row.expectFirst(first, registered);
				expect(registry.get(row.agentId)).toBeUndefined();

				registered = [];
				const second = await launch();
				expect({
					exitCode: second.exitCode,
					error: second.error,
					output: second.output.trim(),
					registered,
				}).toEqual({
					exitCode: 0,
					error: undefined,
					output: "The launch's reply.",
					registered: [row.agentId],
				});
			} finally {
				stopRegistryEvents?.();
				authStorage.close();
			}
		}, 60_000);
	}

	/**
	 * A subagent worker, as a worker-homed parent's thread, whose agent registry and lifecycle are main's, with the
	 * isolated-launch probe; `end` ends it.
	 */
	async function launchWorker(): Promise<{ worker: SubagentWorker; onWorker: IsolationLaunchProbe; end: () => void }> {
		const probe = Promise.withResolvers<IsolationLaunchProbe>();
		const probeService: ThreadService = {
			name: "isolation-launch-probe",
			globals: (): IsolationLaunchProbeGlobals => ({ ready: received => probe.resolve(received) }),
		};
		const worker = new SubagentWorker({
			entry: new URL("../fixtures/isolation-launch-worker.ts", import.meta.url),
			services: [identityThreadService, agentsThreadService, probeService],
			initTimeoutMs: 30_000,
		});
		try {
			await worker.ready;
			return { worker, onWorker: await probe.promise, end: () => worker.terminate("test end") };
		} catch (error) {
			worker.terminate("test end");
			throw error;
		}
	}

	it("releases a worker-homed launch's id reservation when its worker ends while the launch holds it", async () => {
		const id = "HeldOnWorker";
		const { cwd: repoRoot } = await initWorktreeFixture(temp, []);
		const artifactsDir = temp.join("artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const registry = AgentRegistry.global();
		const { worker, onWorker, end } = await launchWorker();
		try {
			const reserve = vi.spyOn(registry, "reserveLaunch");
			// The launch waits where it would open its workspace, holding the reservation it took on main.
			const launched = onWorker
				.launchIsolated({ agentId: id, repoRoot, artifactsDir, proceed: { hold: true } })
				.then(
					() => "settled",
					() => "lost with its worker",
				);
			await within(onWorker.whenHeld(), 30_000, "The worker launch's hold");
			const token = reservedToken(reserve);
			const heldMidLaunch = token && registry.reserveLaunch(id, token);
			worker.terminate("worker ended during its launch");

			expect({
				launch: await launched,
				heldMidLaunch,
				heldAfterExit: token && registry.reserveLaunch(id, token),
			}).toEqual({ launch: "lost with its worker", heldMidLaunch: token, heldAfterExit: undefined });
			expect(token).toBeString();
			const reservation = registry.reserveLaunch(id);
			expect(reservation).toBeString();
			if (reservation) registry.releaseLaunch(id, reservation);
		} finally {
			end();
		}
	}, 60_000);

	it("releases a worker-homed launch's id reservation when the launch ends on its worker", async () => {
		const id = "EndsOnWorker";
		const { cwd: repoRoot } = await initWorktreeFixture(temp, []);
		const artifactsDir = temp.join("artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const registry = AgentRegistry.global();
		const server = new FakeChatServer();
		const { onWorker, end } = await launchWorker();
		try {
			const modelsPath = await server.writeModelsYml(temp.join(".omp", "agent"));
			const reserve = vi.spyOn(registry, "reserveLaunch");

			const launched = await onWorker.launchIsolated({
				agentId: id,
				repoRoot,
				artifactsDir,
				proceed: { complete: { modelsPath, model: FakeChatServer.MODEL } },
			});

			const token = reservedToken(reserve);
			expect({
				launched,
				held: token && registry.reserveLaunch(id, token),
				record: registry.get(id),
			}).toEqual({
				launched: { exitCode: 0, error: undefined, openedWorkspace: true },
				held: undefined,
				record: undefined,
			});
			expect(token).toBeString();
			const reservation = registry.reserveLaunch(id);
			expect(reservation).toBeString();
			if (reservation) registry.releaseLaunch(id, reservation);
		} finally {
			end();
			server.stop();
		}
	}, 120_000);

	it("keeps the runner's reservation through a worker's end mid-run until the runner's finally", async () => {
		const id = "PlacedOnWorker";
		const { cwd: repoRoot } = await initWorktreeFixture(temp, []);
		const artifactsDir = temp.join("artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const registry = AgentRegistry.global();
		const server = new FakeChatServer();
		const pool = new SubagentWorkerPool({
			maxWorkers: () => 1,
			idleMs: 600_000,
			hostsOnMain: false,
			worker: { initTimeoutMs: 60_000 },
		});
		setSubagentWorkerPoolForTests(pool);
		const authStorage = createInMemoryAuthStorage();
		try {
			const modelRegistry = new ModelRegistry(authStorage, await server.writeModelsYml(temp.join(".omp", "agent")));
			await modelRegistry.refresh();
			const reserve = vi.spyOn(registry, "reserveLaunch");
			let heldWhenTheRunEnded: string | undefined;
			// A main-thread parent's isolated launch: the runner reserves the id on main and its run goes to the worker.
			const launched = runIsolatedSubprocess({
				baseOptions: {
					cwd: repoRoot,
					artifactsDir,
					agent: {
						name: "task",
						description: "Task agent",
						systemPrompt: server.marker,
						tools: ["read"],
						source: "bundled",
					},
					task: server.holdTask,
					index: 0,
					id,
					modelOverride: FakeChatServer.MODEL,
					authStorage,
					modelRegistry,
					settings: Settings.isolated({
						"async.enabled": false,
						"compaction.enabled": false,
						"retry.enabled": false,
						"todo.enabled": false,
						"todo.reminders": false,
						"advisor.enabled": false,
						"task.completionProbe": false,
						modelRoles: { default: FakeChatServer.MODEL },
					}),
					enableLsp: false,
					enableMCP: false,
					enableIrc: false,
					keepAlive: false,
				},
				context: { repoRoot },
				openWorkspace: nativeWorkspace(undefined),
				agentId: id,
				mergeMode: "patch",
				artifactsDir,
				buildFailureResult: error => ({
					...taskResult(id, "task", { output: "done", durationMs: 1, requests: 0 }),
					exitCode: 1,
					error: String(error),
				}),
				onSubprocessResult: () => {
					const token = reservedToken(reserve);
					heldWhenTheRunEnded = token && registry.reserveLaunch(id, token);
				},
			});
			// The run reached the model on the worker: its executor took the runner's reservation as its own.
			await within(server.held(), 60_000, "The placed run's model request");
			const token = reservedToken(reserve);
			const confirmedOnWorker = reserve.mock.calls.some(
				([calledId, calledToken], call) =>
					calledId === id && calledToken === token && reservedToken(reserve, call) === token,
			);
			const [worker] = pool.workers();
			if (!worker) throw new Error("The pool placed the run on the main thread.");
			worker.terminate("worker ended during the placed run");
			const ended = await launched;

			expect({
				confirmedOnWorker,
				exitCode: ended.exitCode,
				heldWhenTheRunEnded,
				heldAfterTheRunner: token && registry.reserveLaunch(id, token),
			}).toEqual({
				confirmedOnWorker: true,
				exitCode: 1,
				heldWhenTheRunEnded: token,
				heldAfterTheRunner: undefined,
			});
			expect(token).toBeString();
		} finally {
			setSubagentWorkerPoolForTests(undefined);
			pool.dispose();
			server.stop();
			authStorage.close();
		}
	}, 120_000);

	it("holds its id reservation until a failed one-shot run's deferred cleanup removes its workspace", async () => {
		const id = "DeferredCleanup";
		const { cwd: repoRoot } = await initWorktreeFixture(temp, []);
		const artifactsDir = temp.join("artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const workspaceDir = worktreeModule.taskIsolationBaseDir(repoRoot, id);
		const registry = AgentRegistry.global();
		const authStorage = createInMemoryAuthStorage();
		const disposal = Promise.withResolvers<void>();
		try {
			let modelCalls = 0;
			const modelRegistry = stubModels(authStorage, () =>
				modelCalls++ === 0 ? { throw: "provider error after registration" } : { content: ["The launch's reply."] },
			);
			// The first run's session takes until the test lets it go to dispose: past the run's cleanup grace.
			const createAgentSession = sdkModule.createAgentSession;
			let sessions = 0;
			vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
				const created = await createAgentSession(options);
				if (sessions++ === 0) {
					const dispose = created.session.dispose.bind(created.session);
					vi.spyOn(created.session, "dispose").mockImplementation(async disposeOptions => {
						await disposal.promise;
						await dispose(disposeOptions);
					});
				}
				return created;
			});
			const reserve = vi.spyOn(registry, "reserveLaunch");
			const released = whenReleased(registry, id, () => reservedToken(reserve));
			let deferred = false;
			const launch = (onCleanupDeferred?: (completion: Promise<void>) => void) =>
				launchIsolated({
					agentId: id,
					repoRoot,
					artifactsDir,
					mergeMode: "patch",
					authStorage,
					modelRegistry,
					keepAlive: false,
					cleanupGraceMs: 200,
					onCleanupDeferred,
				});
			const first = await launch(() => {
				deferred = true;
			});
			const token = reservedToken(reserve);
			if (!deferred || !token) throw new Error("The first run did not reserve its id and defer its cleanup.");
			// The first run's workspace, still at its slot while its cleanup waits.
			const firstWorkspace = async () => ({
				workspace: await treeEntries(workspaceDir),
				marker: await fileIdentity(path.join(workspaceDir, ISOLATION_OWNER_FILE)),
			});
			const inTheWindow = await firstWorkspace();

			const second = await launch();
			const afterTheSecond = await firstWorkspace();
			disposal.resolve();
			await within(released, 10_000, "The release of the first launch's reservation");

			expect({
				first: { exitCode: first.exitCode, error: first.error?.includes("provider error after registration") },
				second: {
					exitCode: second.exitCode,
					refused: second.error?.includes(`Agent "${id}" is already owned by another session generation.`),
				},
				workspaceInTheWindow: inTheWindow.marker !== null,
				afterTheSecond,
				afterTheCleanup: await treeEntries(workspaceDir),
				held: registry.reserveLaunch(id, token),
			}).toEqual({
				first: { exitCode: 1, error: true },
				second: { exitCode: 1, refused: true },
				workspaceInTheWindow: true,
				afterTheSecond: inTheWindow,
				afterTheCleanup: null,
				held: undefined,
			});
			const reservation = registry.reserveLaunch(id);
			expect(reservation).toBeString();
			if (reservation) registry.releaseLaunch(id, reservation);
		} finally {
			disposal.resolve();
			authStorage.close();
		}
	}, 60_000);
});
