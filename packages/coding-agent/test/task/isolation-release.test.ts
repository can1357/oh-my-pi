import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { postmortem } from "@oh-my-pi/pi-utils";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { nativeWorkspace, runIsolatedSubprocess } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import * as worktreeModule from "@oh-my-pi/pi-coding-agent/task/worktree";
import * as natives from "@oh-my-pi/pi-natives";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import { executorOptions, taskResult } from "../helpers/Ucodingagen10";

const tempRoots: string[] = [];
/** Order of worktree captures and the run's IRC wake release. */
let events: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	events = [];
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

type RunSubprocessOptions = Parameters<typeof executorModule.runSubprocess>[0];
type RunSubprocessResult = ReturnType<typeof taskResult>;

/** An `AgentSession` stand-in with the prototype's type and only the shutdown methods the lifecycle calls. */
function lifecycleSession(dispose: () => Promise<void> = async () => {}): AgentSession {
	return Object.assign(Object.create(AgentSession.prototype), {
		prepareForHeadlessAdvisorDrain: () => {},
		waitForAdvisorCatchup: async () => true,
		dispose,
	});
}

/** Registers `session` under the run's id and settles it into the kept-alive lifecycle, as a finished run does. */
async function finishKeptAlive(options: RunSubprocessOptions, session: AgentSession): Promise<void> {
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
	/** Extra options for the isolated run. */
	base?: Partial<ExecutorOptions>;
	/** The mocked `runSubprocess`; defaults to a finished, kept-alive agent. */
	body?: (options: RunSubprocessOptions, result: RunSubprocessResult) => Promise<RunSubprocessResult>;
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
	const commitStarted = Promise.withResolvers<void>();
	const cleaned = Promise.withResolvers<void>();
	vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue({
		mergedDir: "/repo/isolated",
		backend: natives.IsoBackendKind.Rcopy,
		fellBack: false,
		fallbackReason: null,
	});
	vi.spyOn(worktreeModule, "captureIsolationBaseline").mockResolvedValue(baseline);
	const cleanupSpy = vi.spyOn(worktreeModule, "cleanupIsolation").mockImplementation(async () => {
		await setup.cleanup?.();
		events.push("cleanup");
		cleaned.resolve();
	});
	vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
		rootPatch: setup.releasePatch ?? patch,
		nestedPatches: [],
	});
	const commitSpy = vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(async () => {
		commitStarted.resolve();
		await setup.commitGate;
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
			mergeMode: "branch",
			artifactsDir,
			buildFailureResult: error => ({ ...result, exitCode: 1, error: String(error) }),
		});
	return {
		run,
		artifactsDir,
		cleanupSpy,
		commitSpy,
		runSubprocessSpy,
		commitStarted: commitStarted.promise,
		cleaned: cleaned.promise,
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

	it("captures once when the agent's release has started but its hook is still pending", async () => {
		const disposeGate = Promise.withResolvers<void>();
		let releasing: Promise<boolean> | undefined;
		const t = await setupKeptAlive("FailedWhileReleasing", {
			body: async (options, result) => {
				await finishKeptAlive(
					options,
					lifecycleSession(async () => {
						await disposeGate.promise;
					}),
				);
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

	it("hands the caller the deferred capture, so artifacts are removed only after the commit", async () => {
		const deferred = Promise.withResolvers<void>();
		const commitGate = Promise.withResolvers<void>();
		const handed: Promise<void>[] = [];
		const t = await setupKeptAlive("FailedDeferred", {
			commitGate: commitGate.promise,
			base: { onCleanupDeferred: completion => void handed.push(completion) },
			body: async (options, result) => {
				options.onCleanupDeferred?.(deferred.promise);
				return { ...result, exitCode: 1 };
			},
		});
		await t.run();
		expect(events).toEqual([]);
		const capture = handed.at(-1);
		expect(capture).not.toBe(deferred.promise);
		deferred.resolve();
		await t.commitStarted;
		expect(await Promise.race([capture?.then(() => "settled"), Promise.resolve("pending")])).toBe("pending");
		commitGate.resolve();
		await capture;
		expect(events).toEqual(["commit", "cleanup"]);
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
		await t.cleaned;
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
