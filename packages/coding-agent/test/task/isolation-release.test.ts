import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { nativeWorkspace, runIsolatedSubprocess } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import * as worktreeModule from "@oh-my-pi/pi-coding-agent/task/worktree";
import * as natives from "@oh-my-pi/pi-natives";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { executorOptions, taskResult } from "../helpers/Ucodingagen10";

const tempRoots: string[] = [];

beforeAll(async () => {
	await Settings.init({ inMemory: true, cwd: os.tmpdir() });
});
/** Order of worktree captures and the run's IRC wake release. */
let events: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	events = [];
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

/** A real in-memory session; `dispose` is the real one unless a test spies on it. */
function lifecycleSession(): AgentSession {
	const dir = path.join(os.tmpdir(), "omp-isolation-release-session");
	const model = createMockModel({ provider: "anthropic" });
	return new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: [], tools: [] },
			streamFn: model.stream,
		}),
		sessionManager: SessionManager.inMemory(dir),
		settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
		modelRegistry: new ModelRegistry(createInMemoryAuthStorage(), path.join(dir, "models.yml")),
	});
}

/** Registers `session` under the run's id and settles it into the kept-alive lifecycle, as a finished run does. */
async function finishKeptAlive(options: ExecutorOptions, session: AgentSession): Promise<void> {
	AgentRegistry.global().register({
		id: options.id,
		displayName: options.id,
		kind: "sub",
		session,
		sessionFile: `/tmp/${options.id}.jsonl`,
		status: "running",
	});
	await executorModule.finalizeSubagentLifecycle({
		id: options.id,
		session,
		aborted: false,
		keepAlive: true,
		isolated: true,
		agentIdleTtlMs: 0,
		maxIdleAgents: 0,
		reviveSession: async () => session,
		onRelease: options.onRelease,
	});
}

interface KeptAliveSetup {
	/** What `commitToBranch` returns as the run-end patch. */
	runEndPatch?: string;
	/** What `captureDeltaPatch` reports when the agent is released. */
	releasePatch?: string;
	cleanup?: () => Promise<void>;
	/** `commitToBranch` waits for this before returning. */
	commitGate?: Promise<void>;
	/** `commitToBranch` rejects with this. */
	commitError?: Error;
	/** Extra options for the isolated run. */
	base?: Partial<ExecutorOptions>;
	/** Passed as the run's `cleanupDeadlineMs`. */
	cleanupDeadlineMs?: number;
	/** The mocked `runSubprocess`; defaults to a finished, kept-alive agent. */
	body?: (options: ExecutorOptions, result: SingleResult) => Promise<SingleResult>;
	/** The run's merge mode; branch unless given. */
	mergeMode?: "branch" | "patch";
}

/**
 * Mocks the worktree layer and prepares a kept-alive branch-mode isolated agent.
 * `commitStarted` and `cleaned` resolve on the first commit entry and the first workspace cleanup.
 */
async function setupKeptAlive(id: string, setup: KeptAliveSetup = {}) {
	const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-release-"));
	tempRoots.push(artifactsDir);
	const result = taskResult(id, "task", { output: "", durationMs: 1, requests: 0 });
	const patch = "diff --git a/task.txt b/task.txt\n+work\n";
	const baseline = {
		root: { repoRoot: "/repo", headCommit: "base", staged: "", unstaged: "", untracked: [], untrackedPatch: "" },
		nested: [],
	};
	// A real directory, so retaining the workspace can move it.
	const slot = path.join(artifactsDir, "slot");
	const mergedDir = path.join(slot, "merged");
	await fs.mkdir(mergedDir, { recursive: true });
	const commitStarted = Promise.withResolvers<void>();
	vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue({
		mergedDir,
		backend: natives.IsoBackendKind.Rcopy,
		fellBack: false,
		fallbackReason: null,
	});
	vi.spyOn(worktreeModule, "captureIsolationBaseline").mockResolvedValue(baseline);
	const cleanupSpy = vi.spyOn(worktreeModule, "cleanupIsolation").mockImplementation(async () => {
		await setup.cleanup?.();
		events.push("cleanup");
	});
	const captureSpy = vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
		rootPatch: setup.releasePatch ?? patch,
		nestedPatches: [],
	});
	const commitSpy = vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(async (...args) => {
		commitStarted.resolve();
		await setup.commitGate;
		if (setup.commitError) throw setup.commitError;
		// Like the real one, a release's empty delta commits no branch.
		const delta = args[5];
		if (delta && !delta.rootPatch && delta.nestedPatches.length === 0) return null;
		events.push("commit");
		return {
			branchName: `omp/task/${id}`,
			baseSha: "base",
			rootPatch: setup.runEndPatch ?? patch,
			nestedPatches: [],
		};
	});
	let hook: (() => Promise<void>) | undefined;
	const runSubprocessSpy = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		hook = options.onRelease;
		if (setup.body) return setup.body(options, result);
		// A held peer message would wake a turn in the worktree once released.
		options.deferIrcWakeRelease?.(() => events.push("irc wakes released"));
		await finishKeptAlive(options, lifecycleSession());
		return result;
	});
	const run = () =>
		runIsolatedSubprocess({
			baseOptions: executorOptions(id, { cwd: "/repo", ...setup.base }),
			context: { repoRoot: "/repo" },
			openWorkspace: nativeWorkspace(undefined),
			agentId: id,
			mergeMode: setup.mergeMode ?? "branch",
			artifactsDir,
			cleanupDeadlineMs: setup.cleanupDeadlineMs,
			buildFailureResult: error => ({ ...result, exitCode: 1, error: String(error) }),
		});
	return {
		run,
		artifactsDir,
		slot,
		cleanupSpy,
		captureSpy,
		commitSpy,
		runSubprocessSpy,
		commitStarted: commitStarted.promise,
		hook: () => hook,
	};
}

/**
 * Runs a kept-alive agent whose workspace delta is `runEndPatch` when it finishes and `releasePatch` when it
 * is released, and returns how many times a task branch was committed.
 */
async function commitsAcrossRelease(
	id: string,
	runEndPatch: string,
	releasePatch: string,
	options: { cleanup?: () => Promise<void>; afterRun?: () => Promise<void> } = {},
): Promise<number> {
	const t = await setupKeptAlive(id, { runEndPatch, releasePatch, cleanup: options.cleanup });
	await t.run();
	if (options.afterRun) await options.afterRun();
	else await AgentLifecycleManager.global().release(id);
	return t.commitSpy.mock.calls.length;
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
		expect(events).toEqual(["commit", "irc wakes released", "cleanup"]);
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

	it("captures a failed kept-alive run's edits before its result, when no release hook has started", async () => {
		const t = await setupKeptAlive("FailedBeforeHook", {
			body: async (_o, result) => ({ ...result, exitCode: 1, error: "boom" }),
		});
		await t.run();
		expect(events).toEqual(["commit", "cleanup"]);
		await t.hook()?.();
		expect(t.commitSpy).toHaveBeenCalledTimes(1);
		expect(t.cleanupSpy).toHaveBeenCalledTimes(1);
	});

	it("returns a failed never-adopted run's patch and branch, and a later hook joins that capture", async () => {
		const t = await setupKeptAlive("FailedReturnsCapture", {
			body: async (_o, result) => ({ ...result, exitCode: 1, error: "boom" }),
		});
		const result = await t.run();
		expect(result.error).toBe("boom");
		expect(result.branchName).toBe("omp/task/FailedReturnsCapture");
		expect(result.branchBaseSha).toBe("base");
		expect(result.patchPath).toBe(path.join(t.artifactsDir, "FailedReturnsCapture.patch"));
		expect(await fs.readFile(result.patchPath ?? "", "utf8")).toBe(patch);
		await t.hook()?.();
		expect(t.commitSpy).toHaveBeenCalledTimes(1);
		expect(t.cleanupSpy).toHaveBeenCalledTimes(1);
	});

	it("returns the capture of a run that threw", async () => {
		const t = await setupKeptAlive("ThrewReturnsCapture", {
			body: async () => {
				throw new Error("crashed");
			},
		});
		const result = await t.run();
		expect(result.error).toContain("crashed");
		expect(result.branchName).toBe("omp/task/ThrewReturnsCapture");
		expect(await fs.readFile(result.patchPath ?? "", "utf8")).toBe(patch);
		expect(t.cleanupSpy).toHaveBeenCalledTimes(1);
	});

	it("returns a failed run's patch when its branch commit throws, and cleans the workspace", async () => {
		const t = await setupKeptAlive("FailedCommitThrows", {
			commitError: new Error("commit exploded"),
			body: async (_o, result) => ({ ...result, exitCode: 1, error: "boom" }),
		});
		const result = await t.run();
		expect(t.cleanupSpy).toHaveBeenCalledTimes(1);
		expect(result.error).toContain("boom");
		expect(result.error).toContain("commit exploded");
		expect(result.branchName).toBeUndefined();
		expect(await fs.readFile(result.patchPath ?? "", "utf8")).toBe(patch);
	});

	it("returns the capture of a failed run whose release hook ran before the result", async () => {
		const t = await setupKeptAlive("FailedAfterKill", {
			body: async (options, result) => {
				await finishKeptAlive(options, lifecycleSession());
				await AgentLifecycleManager.global().release(options.id);
				return { ...result, exitCode: 1, error: "killed" };
			},
		});
		const result = await t.run();
		expect(events).toEqual(["commit", "cleanup"]);
		expect(result.error).toBe("killed");
		expect(result.branchName).toBe("omp/task/FailedAfterKill");
		expect(await fs.readFile(result.patchPath ?? "", "utf8")).toBe(patch);
	});

	it("names a retained workspace in a failed run's result when its release started before the return and the patch write failed", async () => {
		const t = await setupKeptAlive("FailedKillRetained", {
			body: async (options, result) => {
				await finishKeptAlive(options, lifecycleSession());
				await AgentLifecycleManager.global().release(options.id);
				return { ...result, exitCode: 1, error: "killed" };
			},
		});
		t.captureSpy.mockRejectedValue(new Error("disk full"));
		const result = await t.run();
		expect(result.error).toStartWith("killed");
		expect(result.error).toContain("disk full");
		expect(result.error).toContain(".retained-");
		expect(t.cleanupSpy).not.toHaveBeenCalled();
		expect(t.commitSpy).not.toHaveBeenCalled();
	});

	it("returns no patch for a failed run that changed nothing", async () => {
		const t = await setupKeptAlive("FailedNoChanges", {
			releasePatch: "",
			body: async (_o, result) => ({ ...result, exitCode: 1, error: "boom" }),
		});
		const result = await t.run();
		expect(result.error).toBe("boom");
		expect(result.patchPath).toBeUndefined();
		expect(result.branchName).toBeUndefined();
		expect(t.cleanupSpy).toHaveBeenCalledTimes(1);
	});

	it("captures once when the agent's release has started but its hook is still pending", async () => {
		const disposeGate = Promise.withResolvers<void>();
		let releasing: Promise<boolean> | undefined;
		const t = await setupKeptAlive("FailedWhileReleasing", {
			body: async (options, result) => {
				const session = lifecycleSession();
				vi.spyOn(session, "dispose").mockImplementation(async () => {
					await disposeGate.promise;
				});
				await finishKeptAlive(options, session);
				releasing = AgentLifecycleManager.global().release(options.id);
				return { ...result, exitCode: 1 };
			},
		});
		await t.run();
		expect(events).toEqual(["commit", "cleanup"]);
		disposeGate.resolve();
		await releasing;
		expect(t.commitSpy).toHaveBeenCalledTimes(1);
		expect(t.cleanupSpy).toHaveBeenCalledTimes(1);
	});

	/** Adopts the run's agent, then releases the adoption right after the run end first reads that it holds the agent. */
	async function adoptReleasedAtFirstCheck(options: ExecutorOptions): Promise<() => Promise<boolean> | undefined> {
		const session = lifecycleSession();
		// A quick dispose lets the release reach its hook right after the run ends, before the run's cleanup.
		vi.spyOn(session, "dispose").mockResolvedValue();
		await finishKeptAlive(options, session);
		const lifecycle = AgentLifecycleManager.global();
		const has = lifecycle.has.bind(lifecycle);
		let releasing: Promise<boolean> | undefined;
		vi.spyOn(lifecycle, "has").mockImplementation(id => {
			const held = has(id);
			if (held) releasing ??= lifecycle.release(id);
			return held;
		});
		return () => releasing;
	}

	it.each([
		["FailedReleasedAtReturn", false],
		["ThrewReleasedAtReturn", true],
	] as const)(
		"returns the capture of a failed run whose adoption is released after the run left the capture to it (%s)",
		async (id, throws) => {
			let releasing: (() => Promise<boolean> | undefined) | undefined;
			const t = await setupKeptAlive(id, {
				body: async (options, result) => {
					releasing = await adoptReleasedAtFirstCheck(options);
					if (throws) throw new Error("boom");
					return { ...result, exitCode: 1, error: "boom" };
				},
			});
			const result = await t.run();
			await releasing?.();
			expect(result.error).toContain("boom");
			expect(result.branchName).toBe(`omp/task/${id}`);
			expect(await fs.readFile(result.patchPath ?? "", "utf8")).toBe(patch);
			expect(t.commitSpy).toHaveBeenCalledTimes(1);
			expect(t.cleanupSpy).toHaveBeenCalledTimes(1);
		},
	);

	it.each([
		["ReleasedAtReturnDeferred", false],
		["ReleasedAtThrowDeferred", true],
	] as const)(
		"waits for the deferred cleanup before capturing a failed run whose adoption is released at its end (%s)",
		async (id, throws) => {
			const deferredGate = Promise.withResolvers<void>();
			const bodyReturned = Promise.withResolvers<void>();
			const deferred = deferredGate.promise.then(() => void events.push("deferred settled"));
			let releasing: (() => Promise<boolean> | undefined) | undefined;
			const t = await setupKeptAlive(id, {
				body: async (options, result) => {
					options.onCleanupDeferred?.(deferred);
					releasing = await adoptReleasedAtFirstCheck(options);
					bodyReturned.resolve();
					if (throws) throw new Error("boom");
					return { ...result, exitCode: 1, error: "boom" };
				},
			});
			let settled = false;
			const running = t.run().finally(() => {
				settled = true;
			});
			await bodyReturned.promise;
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
			expect(t.captureSpy).not.toHaveBeenCalled();
			expect(settled).toBe(false);
			deferredGate.resolve();
			const result = await running;
			await releasing?.();
			expect(events).toEqual(["deferred settled", "commit", "cleanup"]);
			expect(result.branchName).toBe(`omp/task/${id}`);
			expect(await fs.readFile(result.patchPath ?? "", "utf8")).toBe(patch);
		},
	);

	it("returns a failed run's capture only after its deferred cleanup settled", async () => {
		const deferredGate = Promise.withResolvers<void>();
		const bodyReturned = Promise.withResolvers<void>();
		const handed: Promise<void>[] = [];
		const deferred = deferredGate.promise.then(() => void events.push("deferred settled"));
		const t = await setupKeptAlive("FailedDeferred", {
			base: { onCleanupDeferred: completion => void handed.push(completion) },
			body: async (options, result) => {
				options.onCleanupDeferred?.(deferred);
				bodyReturned.resolve();
				return { ...result, exitCode: 1 };
			},
		});
		let settled = false;
		const running = t.run().finally(() => {
			settled = true;
		});
		await bodyReturned.promise;
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		expect(t.captureSpy).not.toHaveBeenCalled();
		expect(settled).toBe(false);
		deferredGate.resolve();
		const result = await running;
		expect(events).toEqual(["deferred settled", "commit", "cleanup"]);
		expect(result.branchName).toBe("omp/task/FailedDeferred");
		expect(await fs.readFile(result.patchPath ?? "", "utf8")).toBe(patch);
		expect(handed).toEqual([deferred]);
	});

	it.each([
		["PendingCleanupFailed", 1],
		["PendingCleanupSucceeded", 0],
	] as const)(
		"retains the workspace instead of capturing when the deferred cleanup outlives its deadline (%s)",
		async (id, exitCode) => {
			const t = await setupKeptAlive(id, {
				cleanupDeadlineMs: 0,
				body: async (options, result) => {
					// Never settles: the executor's cleanup is hung.
					options.onCleanupDeferred?.(Promise.withResolvers<void>().promise);
					return { ...result, exitCode, error: exitCode === 0 ? undefined : "boom" };
				},
			});
			const result = await t.run();
			expect(result.exitCode).toBe(exitCode);
			expect(result.error).toContain("deferred cleanup did not finish");
			expect(result.error).toContain(".retained-");
			if (exitCode !== 0) expect(result.error).toStartWith("boom");
			expect(result.branchName).toBeUndefined();
			expect(t.commitSpy).not.toHaveBeenCalled();
			expect(t.captureSpy).not.toHaveBeenCalled();
			expect(t.cleanupSpy).not.toHaveBeenCalled();
		},
	);

	it("stops waiting for the deferred cleanup when the run is aborted meanwhile", async () => {
		const controller = new AbortController();
		const bodyReturned = Promise.withResolvers<void>();
		const t = await setupKeptAlive("PendingCleanupAborted", {
			base: { signal: controller.signal },
			body: async (options, result) => {
				options.onCleanupDeferred?.(Promise.withResolvers<void>().promise);
				bodyReturned.resolve();
				return result;
			},
		});
		const running = t.run();
		await bodyReturned.promise;
		// The run's result is now waiting on the cleanup; the abort arrives after that wait began.
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		controller.abort();
		const result = await running;
		expect(result.error).toContain("deferred cleanup did not finish");
		expect(t.commitSpy).not.toHaveBeenCalled();
	});

	it("returns a failed run's capture while the release's workspace removal is still stalled", async () => {
		const removal = Promise.withResolvers<void>();
		let releasing: Promise<boolean> | undefined;
		const t = await setupKeptAlive("FailedRemovalStalled", {
			cleanup: () => removal.promise,
			body: async (options, result) => {
				const session = lifecycleSession();
				vi.spyOn(session, "dispose").mockResolvedValue();
				await finishKeptAlive(options, session);
				releasing = AgentLifecycleManager.global().release(options.id);
				// The release's capture starts while the run is still running.
				await t.commitStarted;
				return { ...result, exitCode: 1, error: "killed" };
			},
		});
		const result = await t.run();
		expect(result.branchName).toBe("omp/task/FailedRemovalStalled");
		expect(await fs.readFile(result.patchPath ?? "", "utf8")).toBe(patch);
		expect(t.cleanupSpy).toHaveBeenCalledTimes(1);
		expect(events).not.toContain("cleanup");
		removal.resolve();
		await releasing;
		expect(events).toContain("cleanup");
	});

	it.each([
		["SucceededPatchAfterKill", patch],
		["SucceededEmptyAfterKill", ""],
	] as const)(
		"hands a patch-mode run's patch, even an empty one, and no branch to the caller when its release started first (%s)",
		async (id, releasePatch) => {
			const branchCleanup = vi.spyOn(worktreeModule, "cleanupTaskBranches").mockResolvedValue();
			const t = await setupKeptAlive(id, {
				mergeMode: "patch",
				releasePatch,
				body: async (options, result) => {
					await finishKeptAlive(options, lifecycleSession());
					// A kill keeps the agent's row, and with it the history its result records.
					await AgentLifecycleManager.global().release(options.id, undefined, { tombstone: true });
					return result;
				},
			});
			const result = await t.run();
			expect(result.error).toBeUndefined();
			expect(result.patchPath).toBe(path.join(t.artifactsDir, `${id}.patch`));
			expect(await fs.readFile(result.patchPath ?? "", "utf8")).toBe(releasePatch);
			expect(result.branchName).toBeUndefined();
			if (releasePatch) expect(branchCleanup).toHaveBeenCalledWith("/repo", [`omp/task/${id}`]);
			else expect(branchCleanup).not.toHaveBeenCalled();
			expect(AgentRegistry.global().get(id)?.history?.branchName).toBeUndefined();
		},
	);

	it("hands a patch-mode run its patch when the release it joins could not commit a branch", async () => {
		const branchCleanup = vi.spyOn(worktreeModule, "cleanupTaskBranches").mockResolvedValue();
		const warn = vi.spyOn(logger, "warn");
		const t = await setupKeptAlive("SucceededPatchCommitFailed", {
			mergeMode: "patch",
			commitError: new Error("commit exploded"),
			body: async (options, result) => {
				await finishKeptAlive(options, lifecycleSession());
				await AgentLifecycleManager.global().release(options.id, undefined, { tombstone: true });
				return result;
			},
		});
		const result = await t.run();
		expect(result.error).toBeUndefined();
		expect(await fs.readFile(result.patchPath ?? "", "utf8")).toBe(patch);
		expect(result.branchName).toBeUndefined();
		// The id's branch name may be another session's branch: a failed commit's ref is left alone, and logged once.
		expect(branchCleanup).not.toHaveBeenCalled();
		await AgentLifecycleManager.global().release("SucceededPatchCommitFailed");
		expect(
			warn.mock.calls.filter(([message]) => String(message).includes("could not commit its task branch")),
		).toHaveLength(1);
	});

	it("names a joined release's branch-commit failure in a successful branch-mode run's result", async () => {
		const t = await setupKeptAlive("SucceededBranchCommitFailed", {
			commitError: new Error("commit exploded"),
			body: async (options, result) => {
				await finishKeptAlive(options, lifecycleSession());
				await AgentLifecycleManager.global().release(options.id, undefined, { tombstone: true });
				return result;
			},
		});
		const result = await t.run();
		expect(result.error).toContain("commit exploded");
		expect(await fs.readFile(result.patchPath ?? "", "utf8")).toBe(patch);
	});

	it("keeps the task branch of a failed patch-mode run whose release started during the run", async () => {
		const branchCleanup = vi.spyOn(worktreeModule, "cleanupTaskBranches").mockResolvedValue();
		const t = await setupKeptAlive("FailedPatchAfterKill", {
			mergeMode: "patch",
			body: async (options, result) => {
				await finishKeptAlive(options, lifecycleSession());
				// A kill keeps the agent's row, and with it the history its result records.
				await AgentLifecycleManager.global().release(options.id, undefined, { tombstone: true });
				return { ...result, exitCode: 1, error: "killed" };
			},
		});
		const result = await t.run();
		expect(result.branchName).toBe("omp/task/FailedPatchAfterKill");
		expect(await fs.readFile(result.patchPath ?? "", "utf8")).toBe(patch);
		expect(AgentRegistry.global().get("FailedPatchAfterKill")?.history?.branchName).toBe(
			"omp/task/FailedPatchAfterKill",
		);
		expect(branchCleanup).not.toHaveBeenCalled();
	});

	it("returns the release's branch for a successful run whose release started before its run-end capture", async () => {
		const t = await setupKeptAlive("SucceededAfterKill", {
			body: async (options, result) => {
				await finishKeptAlive(options, lifecycleSession());
				await AgentLifecycleManager.global().release(options.id);
				return result;
			},
		});
		const result = await t.run();
		expect(result.error).toBeUndefined();
		expect(result.branchName).toBe("omp/task/SucceededAfterKill");
		expect(await fs.readFile(result.patchPath ?? "", "utf8")).toBe(patch);
		expect(t.commitSpy).toHaveBeenCalledTimes(1);
		expect(t.cleanupSpy).toHaveBeenCalledTimes(1);
	});

	it("commits once for a successful run whose release starts during the run and reaches its hook after the run-end capture began", async () => {
		const disposeGate = Promise.withResolvers<void>();
		const holderGate = Promise.withResolvers<void>();
		const commitGate = Promise.withResolvers<void>();
		let disposing: Promise<void> | undefined;
		const hookEntered = Promise.withResolvers<void>();
		const t = await setupKeptAlive("SucceededWhileDisposing", {
			commitGate: commitGate.promise,
			body: async (runOptions, result) => {
				const options: ExecutorOptions = {
					...runOptions,
					onRelease: async () => {
						hookEntered.resolve();
						await runOptions.onRelease?.();
					},
				};
				// A manager that is already tearing down releases an adoption at once, and the release
				// reaches the hook only after the session's dispose finished.
				const holder = lifecycleSession();
				vi.spyOn(holder, "dispose").mockImplementation(async () => {
					await holderGate.promise;
				});
				await finishKeptAlive({ ...options, id: "DisposingHolder", onRelease: undefined }, holder);
				disposing = AgentLifecycleManager.global().dispose();
				const session = lifecycleSession();
				vi.spyOn(session, "dispose").mockImplementation(async () => {
					await disposeGate.promise;
				});
				await finishKeptAlive(options, session);
				return result;
			},
		});
		const running = t.run();
		await t.commitStarted;
		disposeGate.resolve();
		// The release now runs its hook while the run-end commit is still held.
		await hookEntered.promise;
		commitGate.resolve();
		const result = await running;
		holderGate.resolve();
		await disposing;
		expect(result.error).toBeUndefined();
		expect(result.branchName).toBe("omp/task/SucceededWhileDisposing");
		expect(t.commitSpy).toHaveBeenCalledTimes(1);
		expect(t.cleanupSpy).toHaveBeenCalledTimes(1);
		expect(events).toEqual(["commit", "cleanup"]);
	});

	it("captures instead of retaining when the deferred cleanup outlives its deadline for a run that stays adopted", async () => {
		const t = await setupKeptAlive("PendingCleanupAdopted", {
			cleanupDeadlineMs: 0,
			body: async (options, result) => {
				options.onCleanupDeferred?.(Promise.withResolvers<void>().promise);
				await finishKeptAlive(options, lifecycleSession());
				return result;
			},
		});
		const result = await t.run();
		expect(AgentLifecycleManager.global().has("PendingCleanupAdopted")).toBe(true);
		expect(result.error).toBeUndefined();
		expect(result.branchName).toBe("omp/task/PendingCleanupAdopted");
		expect(await fs.readdir(t.slot)).toEqual(["merged"]);
		await AgentLifecycleManager.global().release("PendingCleanupAdopted");
		expect(t.commitSpy).toHaveBeenCalledTimes(1);
		expect(t.cleanupSpy).toHaveBeenCalledTimes(1);
	});

	it("returns an already-aborted run's result without waiting for the deferred cleanup", async () => {
		const controller = new AbortController();
		controller.abort();
		const t = await setupKeptAlive("PendingCleanupPreAborted", {
			base: { signal: controller.signal },
			cleanupDeadlineMs: 600_000,
			body: async (options, result) => {
				options.onCleanupDeferred?.(Promise.withResolvers<void>().promise);
				return result;
			},
		});
		const result = await t.run();
		expect(result.error).toContain("deferred cleanup did not finish");
		expect(t.commitSpy).not.toHaveBeenCalled();
	});

	it("captures an already-aborted run that stays adopted, without waiting for the deferred cleanup", async () => {
		const controller = new AbortController();
		controller.abort();
		const t = await setupKeptAlive("PendingCleanupPreAbortedAdopted", {
			base: { signal: controller.signal },
			cleanupDeadlineMs: 600_000,
			body: async (options, result) => {
				options.onCleanupDeferred?.(Promise.withResolvers<void>().promise);
				await finishKeptAlive(options, lifecycleSession());
				return result;
			},
		});
		const result = await t.run();
		expect(result.error).toBeUndefined();
		expect(result.branchName).toBe("omp/task/PendingCleanupPreAbortedAdopted");
		expect(await fs.readdir(t.slot)).toEqual(["merged"]);
		await AgentLifecycleManager.global().release("PendingCleanupPreAbortedAdopted");
	});

	it("registers the signal-exit wait while a release hook still waits for the run-end capture", async () => {
		const commitGate = Promise.withResolvers<void>();
		const registrations = vi.spyOn(postmortem, "register");
		const t = await setupKeptAlive("HookWaitsForRunEnd", { commitGate: commitGate.promise });
		const running = t.run();
		await t.commitStarted;
		const hooked = t.hook()?.();
		expect(registrations.mock.calls.some(([id]) => id === "isolation-release:HookWaitsForRunEnd")).toBe(true);
		commitGate.resolve();
		await running;
		await hooked;
		await AgentLifecycleManager.global().release("HookWaitsForRunEnd");
	});

	it("does not hold the caller's artifact removal for a one-shot run's deferred cleanup", async () => {
		const deferred = Promise.withResolvers<void>();
		const handed: Promise<void>[] = [];
		const cleaned = Promise.withResolvers<void>();
		const t = await setupKeptAlive("OneShotDeferred", {
			cleanup: async () => cleaned.resolve(),
			base: { keepAlive: false, onCleanupDeferred: completion => void handed.push(completion) },
			body: async (options, result) => {
				options.onCleanupDeferred?.(deferred.promise);
				return { ...result, exitCode: 1 };
			},
		});
		await t.run();
		expect(handed).toEqual([deferred.promise]);
		deferred.resolve();
		await cleaned.promise;
		expect(t.commitSpy).not.toHaveBeenCalled();
		expect(t.cleanupSpy).toHaveBeenCalledTimes(1);
	});

	it("leaves the artifacts of the agent holding the id alone when the launch is refused", async () => {
		const t = await setupKeptAlive("RefusedLaunch", {
			body: async (_o, result) => ({ ...result, exitCode: 1, refused: true }),
		});
		const owned = path.join(t.artifactsDir, "RefusedLaunch.patch");
		await fs.writeFile(owned, "owner patch");
		await t.run();
		expect(await fs.readFile(owned, "utf8")).toBe("owner patch");
		expect(t.commitSpy).not.toHaveBeenCalled();
	});

	it("cleans a refused launch's own workspace although the id's holder is adopted", async () => {
		vi.spyOn(AgentLifecycleManager.prototype, "has").mockReturnValue(true);
		const t = await setupKeptAlive("RefusedWhileHeld", {
			body: async (_o, result) => ({ ...result, exitCode: 1, refused: true }),
		});
		await t.run();
		expect(t.cleanupSpy).toHaveBeenCalledTimes(1);
		expect(t.commitSpy).not.toHaveBeenCalled();
	});

	it("marks a launch refused at its reservation, before any workspace opens", async () => {
		const registry = AgentRegistry.global();
		const holder = registry.reserveLaunch("RefusedAtReservation");
		expect(holder).toBeString();
		try {
			const t = await setupKeptAlive("RefusedAtReservation");
			const result = await t.run();
			expect(result.refused).toBe(true);
			expect(result.exitCode).toBe(1);
			expect(t.runSubprocessSpy).not.toHaveBeenCalled();
		} finally {
			if (holder) registry.releaseLaunch("RefusedAtReservation", holder);
		}
	});
});
