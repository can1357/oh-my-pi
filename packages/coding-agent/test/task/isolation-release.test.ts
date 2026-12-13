import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { postmortem } from "@oh-my-pi/pi-utils";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { nativeWorkspace, runIsolatedSubprocess } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import * as worktreeModule from "@oh-my-pi/pi-coding-agent/task/worktree";
import * as natives from "@oh-my-pi/pi-natives";
import { executorOptions, taskResult } from "../helpers/Ucodingagen10";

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
			maxIdleAgents: 0,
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

/** Polls until `check` stops throwing. */
async function waitFor(check: () => void): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			return check();
		} catch (error) {
			if (attempt >= 200) throw error;
			await Bun.sleep(5);
		}
	}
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

	/** Mocks the worktree layer and runs a kept-alive branch-mode isolated agent whose `runSubprocess` is `body`. */
	async function runKeptAlive(
		id: string,
		body: (
			options: Parameters<typeof executorModule.runSubprocess>[0],
			result: ReturnType<typeof taskResult>,
		) => Promise<ReturnType<typeof taskResult>>,
		gates: { commit?: Promise<void> } = {},
	) {
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-release-"));
		tempRoots.push(artifactsDir);
		const result = taskResult(id, "task", { output: "", durationMs: 1, requests: 0 });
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
		const cleanupSpy = vi.spyOn(worktreeModule, "cleanupIsolation").mockImplementation(async () => {
			events.push("cleanup");
		});
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "diff --git a/task.txt b/task.txt\n+work\n",
			nestedPatches: [],
		});
		const commitSpy = vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(async () => {
			await gates.commit;
			events.push("commit");
			return { branchName: `omp/task/${id}`, baseSha: "base", rootPatch: "", nestedPatches: [] };
		});
		let hook: (() => Promise<void>) | undefined;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			hook = options.onRelease;
			return body(options, result);
		});
		const run = () =>
			runIsolatedSubprocess({
				baseOptions: executorOptions(id, { cwd: "/repo" }),
				context: { repoRoot: "/repo" },
				openWorkspace: nativeWorkspace(undefined),
				agentId: id,
				mergeMode: "branch",
				artifactsDir,
				buildFailureResult: error => ({ ...result, exitCode: 1, error: String(error) }),
			});
		return { run, artifactsDir, cleanupSpy, commitSpy, hook: () => hook };
	}

	it("captures a failed kept-alive run's edits before cleaning up when no release hook has started", async () => {
		const t = await runKeptAlive("FailedBeforeHook", async (_o, result) => ({
			...result,
			exitCode: 1,
			error: "boom",
		}));
		await t.run();
		await waitFor(() => expect(t.cleanupSpy).toHaveBeenCalledTimes(1));
		expect(events).toEqual(["commit", "cleanup"]);
		await t.hook()?.();
		expect(t.commitSpy).toHaveBeenCalledTimes(1);
		expect(t.cleanupSpy).toHaveBeenCalledTimes(1);
	});

	it("returns a failed run's result without waiting for its capture", async () => {
		const gate = Promise.withResolvers<void>();
		const t = await runKeptAlive("FailedResultNotBlocked", async (_o, result) => ({ ...result, exitCode: 1 }), {
			commit: gate.promise,
		});
		const outcome = await Promise.race([t.run().then(() => "returned"), Bun.sleep(500).then(() => "blocked")]);
		expect(outcome).toBe("returned");
		expect(events).toEqual([]);
		gate.resolve();
		await waitFor(() => expect(t.cleanupSpy).toHaveBeenCalledTimes(1));
		expect(events).toEqual(["commit", "cleanup"]);
	});

	it("captures once when the agent's release has started but its hook is still pending", async () => {
		const disposeGate = Promise.withResolvers<void>();
		const session = {
			prepareForHeadlessAdvisorDrain: () => {},
			waitForAdvisorCatchup: async () => true,
			dispose: async () => {
				await disposeGate.promise;
			},
		} as unknown as AgentSession;
		let releasing: Promise<boolean> | undefined;
		const t = await runKeptAlive("FailedWhileReleasing", async (options, result) => {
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
			releasing = AgentLifecycleManager.global().release(options.id);
			return { ...result, exitCode: 1 };
		});
		await t.run();
		await waitFor(() => expect(t.cleanupSpy).toHaveBeenCalledTimes(1));
		expect(events).toEqual(["commit", "cleanup"]);
		disposeGate.resolve();
		await releasing;
		expect(t.commitSpy).toHaveBeenCalledTimes(1);
		expect(t.cleanupSpy).toHaveBeenCalledTimes(1);
	});

	it("captures after the run's deferred cleanup settles", async () => {
		const deferred = Promise.withResolvers<void>();
		const t = await runKeptAlive("FailedDeferred", async (options, result) => {
			options.onCleanupDeferred?.(deferred.promise);
			return { ...result, exitCode: 1 };
		});
		await t.run();
		expect(events).toEqual([]);
		deferred.resolve();
		await waitFor(() => expect(t.cleanupSpy).toHaveBeenCalledTimes(1));
		expect(events).toEqual(["commit", "cleanup"]);
	});

	it("leaves the artifacts of the agent holding the id alone when the launch is refused", async () => {
		const t = await runKeptAlive("RefusedLaunch", async (_o, result) => ({ ...result, exitCode: 1, refused: true }));
		const owned = path.join(t.artifactsDir, "RefusedLaunch.patch");
		await fs.writeFile(owned, "owner patch");
		await t.run();
		await waitFor(() => expect(t.cleanupSpy).toHaveBeenCalledTimes(1));
		expect(await fs.readFile(owned, "utf8")).toBe("owner patch");
		expect(t.commitSpy).not.toHaveBeenCalled();
	});
});
