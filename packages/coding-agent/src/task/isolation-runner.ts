/**
 * Reusable isolation lifecycle for subagent execution.
 *
 * Both `TaskTool` and the eval `agent()` bridge spawn subagents that can run
 * inside a copy-on-write worktree, capture their changes, and (optionally)
 * apply those changes back to the parent repo. The orchestration is identical
 * for both callers; this module hosts the shared lifecycle so eval `agent()`
 * does not need to round-trip through `TaskTool.#runSpawn`.
 *
 * Shape:
 *   1. {@link prepareIsolationContext} — resolve the git root.
 *   2. {@link runIsolatedSubprocess}    — start worktree, capture its
 *                                        baseline, run, capture changes, and
 *                                        transfer cleanup ownership.
 *   3. {@link mergeIsolatedChanges}     — apply captured changes back to the
 *                                        parent repo (skip when the caller
 *                                        opted out).
 *
 * Step 1 happens once per top-level call; steps 2 and 3 are per-spawn.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type * as natives from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { logger, postmortem, prompt } from "@oh-my-pi/pi-utils";
import isolationErrorTemplate from "../prompts/tools/isolation-error.md" with { type: "text" };
import isolationSummaryTemplate from "../prompts/tools/isolation-summary.md" with { type: "text" };
import {
	AgentIdOwnedError,
	AgentLifecycleManager,
	freeAgentIdForSpawn,
	LAUNCH_CLEANUP_DEADLINE_MS,
	releaseLaunchAfter,
} from "../registry/agent-lifecycle";
import { AgentRegistry } from "../registry/agent-registry";
import { readSnapshot } from "../commit/selective/journal";
import type { FileChangeReport, ToolSession } from "../tools";
import { generateCommitMessage } from "../utils/commit-message-generator";
import { patchSectionPaths, splitPatchSections } from "../utils/git-diff-paths";
import { trackLateCleanup } from "../utils/late-cleanup";
import { withRepoLock } from "../utils/repo-lock";
import type { ExecutorOptions } from "./executor";
import { runSubprocess } from "./executor";
import { needsNativeTeardown, writeRetainedBackend } from "./isolation-ownership";
import type { NestedRepoPatch, SingleResult } from "./task-details";
import {
	applyNestedPatches,
	captureDeltaPatch,
	captureIsolationBaseline,
	cleanupIsolation,
	cleanupTaskBranches,
	type CommitToBranchResult,
	commitToBranch,
	type DeltaPatchResult,
	ensureIsolation,
	getRepoRoot,
	mergeTaskBranches,
	type WorktreeBaseline,
} from "./worktree";

import { cfgTaskIsolationCommits } from "./settings";

type IsoBackendKind = natives.IsoBackendKind;

/** Which isolation outcome `isolation-summary.md` should describe. */
export type IsolationSummaryKind =
	| "captured"
	| "capture-error"
	| "nested-apply-failed"
	| "not-applied"
	| "branch-merge-failed"
	| "branch-capture-failed"
	| "merge-error";

/** Context for `isolation-summary.md`; unused fields are simply absent. */
export interface IsolationSummaryContext {
	kind: IsolationSummaryKind;
	branchName?: string;
	/** Root patch path, only when it holds changes. */
	rootPatchPath?: string;
	nestedCount?: number;
	nestedPatchPaths?: string[];
	error?: string;
	conflict?: string;
}

/**
 * Render one isolation outcome as the model-facing suffix appended to a task
 * result. Always starts with a blank line so it separates from the output it
 * follows.
 */
export function renderIsolationSummary(context: IsolationSummaryContext): string {
	return `\n\n${prompt.render(isolationSummaryTemplate, { ...context })}`;
}

/**
 * Record artifact locations for `agent://` and mark the result as an isolated run. A result with none records
 * nothing: a launch refused for an id another agent holds wrote none, and the record under the id is that agent's.
 */
function rememberAgentArtifacts(result: SingleResult): SingleResult {
	const { outputPath, patchPath, branchName, nestedPatchPaths } = result;
	if ([outputPath, patchPath, branchName, nestedPatchPaths].some(location => location !== undefined)) {
		AgentRegistry.global().setHistory(result.id, { outputPath, patchPath, branchName, nestedPatchPaths });
	}
	return { ...result, isolated: true };
}

/**
 * Decide the fate of a half-built task branch after apply-back threw.
 *
 * Returns the branch name when it carries at least one commit past `baseSha`
 * — the caller must keep it, because the isolation worktree that also held
 * those objects is about to be torn down. Returns `undefined` after deleting
 * a branch that is absent, empty, or still pinned at the baseline, preserving
 * the original stale-branch cleanup for the cases where nothing is at stake.
 *
 * `revList.range` throws when the branch does not exist, which is the common
 * "commitToBranch failed before it created anything" path; that is treated as
 * "nothing to rescue" only after confirming the ref is absent. Other probe
 * failures preserve the branch because deleting it could lose the only reachable
 * copy of the agent's commits.
 */
async function rescueTaskBranch(repoRoot: string, branchName: string, baseSha: string): Promise<string | undefined> {
	const repo = vcs.git(repoRoot);
	try {
		const carriedCommits = (await vcs.requireGit(repoRoot).revListRange(baseSha, branchName)).length;
		if (carriedCommits > 0) return branchName;
	} catch {
		try {
			if (await repo?.refExists(`refs/heads/${branchName}`)) return branchName;
		} catch {
			// An inconclusive recovery probe must never risk deleting the only ref.
			return branchName;
		}
	}
	try {
		await repo?.deleteBranch(branchName, true);
	} catch {
		// Best-effort cleanup matches the old façade's tryDelete semantics.
	}
	return undefined;
}

/** Resolved repo shared by every isolated spawn in a single call. */
export interface IsolationContext {
	repoRoot: string;
}

/**
 * Resolve the git repo root isolated spawns are copied from and merged back
 * into. Throws when the cwd is not inside a git repository; callers surface
 * the error as a task-tool failure. Each spawn captures its own baseline from
 * its isolation copy (see {@link captureIsolationBaseline}).
 */
export async function prepareIsolationContext(cwd: string): Promise<IsolationContext> {
	return { repoRoot: await getRepoRoot(cwd) };
}

/** Fingerprint of a captured delta, used to skip re-committing an unchanged workspace on release. */
function deltaFingerprint(rootPatch: string, nestedPatches: readonly NestedRepoPatch[]): bigint | number {
	let key = rootPatch;
	for (const { relativePath, patch } of nestedPatches) key += `\0${relativePath}\0${patch}`;
	return Bun.hash(key);
}

/** Build a commit-message callback for branch/nested commits; `undefined` ⇒ fall back to generic message. */
export type BuildCommitMessage = () => undefined | ((diff: string) => Promise<string | null>);

/**
 * Construct the commit-message factory used by isolation branch commits and
 * nested-repo patch commits. Returns a closure that, each time it's called,
 * either yields an AI-backed `(diff) => Promise<string|null>` callback (when
 * `task.isolation.commits === "ai"` and a model registry is available) or
 * `undefined` so the caller falls back to a generic commit message.
 *
 * Centralized so `TaskTool` and the eval `agent()` bridge share one wiring;
 * a drift here previously meant the two callers built subtly different
 * generators for the same setting.
 */
export function makeIsolationCommitMessage(session: ToolSession): BuildCommitMessage {
	return () => {
		const style = cfgTaskIsolationCommits.get(session.settings);
		if (style !== "ai" || !session.modelRegistry) return undefined;
		const registry = session.modelRegistry;
		const settings = session.settings;
		const sessionId = session.getSessionId?.() ?? undefined;
		return async (diff: string) =>
			generateCommitMessage(
				diff,
				registry,
				settings,
				sessionId,
				session.getActiveModel?.()?.provider,
				session.sessionManager,
			);
	};
}

export interface IsolatedRunOptions {
	/**
	 * Base run options handed to the subagent subprocess. This helper sets
	 * `worktree`, clears prepared/path extension preloads and custom-tool paths
	 * (isolated runs re-discover inside the worktree), and forwards everything
	 * else unchanged.
	 */
	baseOptions: ExecutorOptions;
	/** Context returned by {@link prepareIsolationContext}. */
	context: IsolationContext;
	/** Materialises the run's workspace: {@link nativeWorkspace} or `ovnfsWorkspace` (`./ovnfs`). */
	openWorkspace: OpenWorkspace;
	/** Stable id used as the isolation worktree namespace and as the branch suffix. */
	agentId: string;
	/** Merge mode driving how changes are captured ("branch" commits, "patch" diffs). */
	mergeMode: "patch" | "branch";
	/** Output dir for `${agentId}.patch` artifacts (patch mode and branch-mode commit failures). */
	artifactsDir: string;
	/** Human description carried onto the branch commit (branch mode). */
	description?: string;
	/** Build a commit-message callback (`task.isolation.commits === "ai"`). */
	buildCommitMessage?: BuildCommitMessage;
	/**
	 * Construct a `SingleResult` when isolation setup throws — the caller has
	 * the full metadata (index, agent, assignment, modelOverride) needed to
	 * build a result shape consistent with their non-isolated path.
	 */
	buildFailureResult: (err: unknown) => SingleResult;
	/**
	 * How long past the run's end the run-end capture waits for the executor's deferred cleanup before it
	 * retains the workspace instead. Defaults to {@link LAUNCH_CLEANUP_DEADLINE_MS}; a test seam.
	 */
	cleanupDeadlineMs?: number;
	/** Observe the real child result before post-run isolation work. */
	onSubprocessResult?: (result: SingleResult) => void;
}

/**
 * Write each nested-repo patch to `${artifactsDir}/${agentId}.nested-<n>-<path>.patch`
 * and return the paths. Throws on the first write failure: the caller must
 * then keep the isolation workspace alive, because it is the only other copy.
 * Every attempted destination is removed best-effort on failure — including
 * the in-progress file, which `Bun.write` may have created or truncated
 * before rejecting — so a half-written set cannot be mistaken for the
 * complete capture by the persisted-agent scanner.
 */
export async function persistNestedPatches(
	artifactsDir: string,
	agentId: string,
	nestedPatches: readonly NestedRepoPatch[],
): Promise<string[]> {
	const saved: string[] = [];
	try {
		for (const [index, nestedPatch] of nestedPatches.entries()) {
			const destination = path.join(
				artifactsDir,
				`${agentId}.nested-${index}-${nestedPatch.relativePath.replace(/[^a-zA-Z0-9._-]/g, "_") || "root"}.patch`,
			);
			// Track before writing: a mid-write failure (ENOSPC, quota) can
			// leave a truncated file behind, and `force: true` makes removing
			// a never-created path a no-op.
			saved.push(destination);
			await Bun.write(destination, nestedPatch.patch);
		}
	} catch (error) {
		await Promise.all(saved.map(file => fs.rm(file, { force: true }).catch(() => undefined)));
		throw error;
	}
	return saved;
}

interface IsolationPatchArtifacts {
	patchPath: string;
	hasRootChanges: boolean;
	nestedPatches: NestedRepoPatch[];
	nestedPatchPaths: string[];
}

interface IsolationPatchCapture {
	artifacts: IsolationPatchArtifacts;
	/** The delta written. */
	delta: DeltaPatchResult;
	/** {@link deltaFingerprint} of the written delta. */
	fingerprint: bigint | number;
}

/**
 * Capture the isolation delta and write every part of it to disk — the root
 * patch and one file per nested repo — before the caller tears the workspace
 * down. Throws when any write fails so nothing captured is ever the only copy.
 */
async function writeIsolationPatch(
	changes: RunChanges,
	artifactsDir: string,
	agentId: string,
): Promise<IsolationPatchCapture> {
	const delta = await changes.delta();
	const patchPath = path.join(artifactsDir, `${agentId}.patch`);
	await Bun.write(patchPath, delta.rootPatch);
	const nestedPatchPaths = await persistNestedPatches(artifactsDir, agentId, delta.nestedPatches);
	return {
		artifacts: {
			patchPath,
			hasRootChanges: delta.rootPatch.trim().length > 0,
			nestedPatches: delta.nestedPatches,
			nestedPatchPaths,
		},
		delta,
		fingerprint: deltaFingerprint(delta.rootPatch, delta.nestedPatches),
	};
}

/** How an isolated run's changes are read: relative to the state its workspace opened in. */
interface RunChanges {
	/** Every change since the workspace opened. */
	delta(): Promise<DeltaPatchResult>;
	/** The baseline the workspace opened in, for branch commits. */
	baseline(): Promise<WorktreeBaseline>;
}

/**
 * Read `workspace`'s changes. A workspace that keeps its own starting state
 * ({@link IsolationWorkspace.start}) needs nothing taken now; any other gets
 * its baseline captured before the run begins.
 */
async function trackChanges(workspace: IsolationWorkspace, repoRoot: string): Promise<RunChanges> {
	const start = workspace.start;
	if (!start) {
		const baseline = await captureIsolationBaseline(workspace.dir, repoRoot);
		return {
			delta: () => captureDeltaPatch(workspace.dir, baseline),
			baseline: async () => baseline,
		};
	}
	let pending: Promise<WorktreeBaseline> | undefined;
	const baseline = (): Promise<WorktreeBaseline> => {
		const read =
			pending ??
			start.baseline().catch((err: unknown) => {
				pending = undefined;
				throw err;
			});
		pending = read;
		return read;
	};
	return {
		delta: async () => {
			const rootPatch = await start.rootPatch();
			if (rootPatch !== undefined) return { rootPatch, nestedPatches: [] };
			return captureDeltaPatch(workspace.dir, await baseline());
		},
		baseline,
	};
}

/**
 * Move a retained isolation workspace out of its deterministic
 * (`repoRoot` + agent id) slot into a globally unique sibling, so a later
 * isolated run with the same id cannot wipe it: `ensureIsolation`
 * unconditionally removes the deterministic base dir before writing its
 * owner marker. The owner marker, `m` mount, and backend sidecar move along,
 * so `omp worktree clear` still classifies and reclaims the workspace with
 * native teardown. Backends needing it (mounts, Btrfs subvolumes) record the
 * sidecar BEFORE the move so it travels atomically — a crash between rename
 * and a later write would leave a mounted workspace with a dead owner and
 * no metadata, and cleanup would traverse the live mount.
 */
export interface RetainedWorkspace {
	/** Workspace path to report (unique sibling on success, original dir when the move fails). */
	dir: string;
	/**
	 * False when cleanup metadata is missing that `clear` would need: the
	 * sidecar could not be written (plausible under the same disk pressure
	 * that forced retention). The error must then say the mount needs a
	 * manual unmount instead of advertising plain `worktree clear`.
	 */
	sidecarOk: boolean;
}

export async function retainIsolationWorkspace(
	isolationDir: string,
	backend?: natives.IsoBackendKind,
): Promise<RetainedWorkspace> {
	const baseDir = path.dirname(isolationDir);
	const needsSidecar = backend !== undefined && needsNativeTeardown(backend);
	let sidecarOk = !needsSidecar;
	if (needsSidecar && backend !== undefined) {
		try {
			await writeRetainedBackend(baseDir, backend);
			sidecarOk = true;
		} catch {
			sidecarOk = false;
		}
	}
	const retainedBase = await vacateIsolationSlot(baseDir);
	return { dir: retainedBase ? path.join(retainedBase, path.basename(isolationDir)) : isolationDir, sidecarOk };
}

/**
 * Move a task-isolation base dir out of its deterministic slot into a unique
 * sibling and return the sibling, or `undefined` when the move keeps failing
 * (the workspace then stays where it is).
 */
export async function vacateIsolationSlot(baseDir: string): Promise<string | undefined> {
	const retainedBase = `${baseDir}.retained-${Date.now().toString(36)}-${Math.floor(Math.random() * 2 ** 32).toString(16)}`;
	// A valid move can still fail transiently (Windows AV/indexer locks);
	// retry briefly before conceding the deterministic slot.
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			await fs.rename(baseDir, retainedBase);
			return retainedBase;
		} catch {
			if (attempt < 2) await Bun.sleep(25);
		}
	}
	return undefined;
}

/**
 * The state a workspace opened in, kept by the workspace itself (an ovnfs
 * checkout's capture), so the runner need not take a baseline when it opens.
 */
export interface WorkspaceStart {
	/**
	 * The root repo's changes since the workspace opened, as `git diff --binary`
	 * writes them; `undefined` when only git can tell (they are then diffed
	 * against {@link baseline}).
	 */
	rootPatch(): Promise<string | undefined>;
	/** The baseline the workspace opened in, read from a copy of that state; for branch commits. */
	baseline(): Promise<WorktreeBaseline>;
}

/**
 * The checkout an isolated run works in, from materialisation to teardown:
 * a native copy or mount ({@link nativeWorkspace}) or an ovnfs checkout
 * (`ovnfsWorkspace` in `./ovnfs`). Capture and merge only see {@link dir}.
 */
export interface IsolationWorkspace {
	/** The checkout the subagent runs in. */
	readonly dir: string;
	/** Set when the workspace keeps the state it opened in; then no baseline is taken at start. */
	readonly start?: WorkspaceStart;
	/** Keep the workspace past the run (its changes could not be captured) and say where it stays. */
	retain(): Promise<RetainedWorkspace>;
	/** Tear the workspace down. */
	cleanup(): Promise<void>;
}

/** Opens the workspace of one isolated run in `repoRoot` for agent `agentId`. */
export type OpenWorkspace = (repoRoot: string, agentId: string) => Promise<IsolationWorkspace>;

/** Workspaces materialised by the natives PAL, `backend` a hint (`undefined` ⇒ the resolver picks). */
export function nativeWorkspace(backend: IsoBackendKind | undefined): OpenWorkspace {
	return async (repoRoot, agentId) => {
		const handle = await ensureIsolation(repoRoot, agentId, backend);
		return {
			dir: handle.mergedDir,
			retain: () => retainIsolationWorkspace(handle.mergedDir, handle.backend),
			cleanup: () => cleanupIsolation(handle),
		};
	};
}
/** Context for `isolation-error.md`: the `result.error` text for a run whose changes could not be captured or landed. */
interface IsolationErrorContext {
	kind: "merge-failed" | "patch-capture-failed" | "nested-capture-failed" | "cleanup-pending";
	/** The underlying error; a `cleanup-pending` run has none. */
	message?: string;
	captureError?: string;
	rescueBranch?: string;
	/** Set when the workspace was kept because its changes could not be written out. */
	retainedDir?: string;
	/**
	 * Set when the retained mount's unmount metadata is missing: cleanup
	 * cannot unmount before removal, so the message must direct a manual
	 * unmount instead of advertising plain `worktree clear`.
	 */
	sidecarMissing?: boolean;
}

function renderIsolationError(context: IsolationErrorContext): string {
	return prompt.render(isolationErrorTemplate, { ...context });
}

/**
 * Run a subagent inside an isolation worktree and capture its changes.
 *
 * Branch mode: on success, commits the diff onto `omp/task/${agentId}` and
 * returns `branchName` + `nestedPatches` (+ `nestedPatchPaths`). On commit
 * failure the still-live isolation diff is written to
 * `${artifactsDir}/${agentId}.patch`, the task branch is kept when it already
 * carries commits (deleted otherwise), and `result.error` carries the
 * merge-failure message plus recovery hint.
 *
 * Patch mode: on success, writes `${artifactsDir}/${agentId}.patch` plus one
 * `${agentId}.nested-<n>-<path>.patch` per nested repo and returns
 * `patchPath` + `nestedPatches` + `nestedPatchPaths`.
 *
 * Failure paths preserve the underlying `SingleResult` whenever possible so
 * the caller can still surface the subagent's output; only isolation setup
 * itself routes through {@link IsolatedRunOptions.buildFailureResult}, and so
 * does a launch for an id another agent holds, refused before its workspace
 * opens so the holder's workspace, patches, branch and record stay as they were.
 *
 * Kept-alive runs retain the isolation handle through idle/parked lifecycle
 * transitions, then capture final changes and clean up on release. One-shot
 * and failed startup paths clean up in `finally`. If captured changes cannot
 * be written to disk, the workspace is retained under a unique `.retained-*`
 * sibling and its path is named in the resulting error.
 */
export async function runIsolatedSubprocess(opts: IsolatedRunOptions): Promise<SingleResult> {
	let changes: RunChanges | undefined;
	/** Fingerprint of the delta already handed to the caller at run end; release only re-captures on change. */
	let handedOff: bigint | number | undefined;
	let workspace: IsolationWorkspace | undefined;
	let deferredCleanup: Promise<void> | undefined;
	let retainWorkspace = false;
	/** The launch was refused its id: it never held it, so it captures nothing under it. */
	let refused = false;
	/** What the release capture has written so far, merged into the result of a failed run captured before it returns. */
	let releaseArtifacts: Partial<SingleResult> = {};
	/** The failed run's result, when `captureFailedRun` left its capture to the agent's adoption. */
	let leftToAdoption: SingleResult | undefined;
	let baseReleasePromise: Promise<void> | undefined;
	let cleanupPromise: Promise<void> | undefined;
	/** The capture-and-cleanup body, started once by whichever caller comes first. */
	let releaseCorePromise: Promise<void> | undefined;
	/** The capture part of {@link releaseCorePromise}, which a result waits for; the workspace removal follows it. */
	let releaseCapturePromise: Promise<void> | undefined;
	/** Why the release's task branch could not be committed; its patch is on disk regardless. */
	let releaseBranchError: string | undefined;
	/** A result reported (or dropped) {@link releaseBranchError}, or the log did. */
	let branchErrorReported = false;
	/** The lifecycle hook's release: the core, after the run-end phase when the run has already returned or thrown. */
	let hookReleasePromise: Promise<void> | undefined;
	/** `runSubprocess` has returned or thrown; the run-end capture phase is under way or done. */
	let runSettled = false;
	/** Settles when the run-end phase is over (its capture done, or decided not to capture); a hook release waits for it. */
	const runEnded = Promise.withResolvers<void>();
	/** The run's IRC wake hold, released only once the run-end capture is done. */
	let releaseIrcWakes: (() => void) | undefined;
	/** The workspace cleanup the run's `finally` chains after the executor's deferred cleanup. */
	let lateCleanup: Promise<void> | undefined;
	/** When the run returned or threw; the deferred cleanup's deadline counts from here. */
	let runEndedAt: number | undefined;
	/** The launch reservation of the id this launch holds, from the registry on main. */
	let reservation: string | undefined;
	const refusal = (): SingleResult => {
		return { ...opts.buildFailureResult(new AgentIdOwnedError(opts.agentId)), isolated: true, refused: true };
	};
	const releaseBase = (): Promise<void> => {
		baseReleasePromise ??= opts.baseOptions.onRelease?.() ?? Promise.resolve();
		return baseReleasePromise;
	};
	const cleanupHandle = (): Promise<void> => {
		cleanupPromise ??= (async () => {
			await releaseBase();
			if (workspace && !retainWorkspace) await workspace.cleanup();
		})();
		return cleanupPromise;
	};
	/**
	 * The capture and workspace removal, one writer: the run-end phase calls it directly, the lifecycle
	 * hook through {@link releaseIsolation}, which first lets the run-end phase finish. The removal runs once
	 * the capture is done, whatever the capture did; a failed capture still rejects the release. Each part's
	 * failure is reported here, once; its waiters only read the outcome.
	 */
	const releaseCore = (): Promise<void> => {
		if (releaseCorePromise) return releaseCorePromise;
		const captured = captureForRelease(!runSettled);
		const removal = captured.then(cleanupHandle, cleanupHandle);
		releaseCapturePromise = captured;
		releaseCorePromise = captured.then(
			() => removal,
			async err => {
				await removal.catch(() => {});
				throw err;
			},
		);
		captured.catch(err => {
			logger.warn("Isolated run capture failed", {
				agentId: opts.agentId,
				error: err instanceof Error ? err.message : String(err),
			});
		});
		trackLateCleanup(removal, { agentId: opts.agentId, resource: "isolation" });
		releaseCorePromise.catch(() => {});
		coverExit();
		return releaseCorePromise;
	};
	/**
	 * Starts the release if none has, and waits for its capture only: a result needs the patch and branch,
	 * not the workspace removal, which a stalled backend could hold for good.
	 */
	const releaseCaptured = (): Promise<void> => {
		void releaseCore();
		return releaseCapturePromise ?? Promise.resolve();
	};
	/**
	 * The release's capture: the patch, then the task branch; a failed patch write retains the workspace. A release
	 * that starts while the run is still running is joined into the run's result, which records what it keeps
	 * ({@link joinStartedRelease}); a later release records its capture in the agent's history itself.
	 */
	const captureForRelease = async (duringRun: boolean): Promise<void> => {
		if (!workspace || !changes || retainWorkspace) return;
		let capture: IsolationPatchCapture;
		try {
			capture = await writeIsolationPatch(changes, opts.artifactsDir, opts.agentId);
		} catch (captureErr) {
			retainWorkspace = true;
			const retained = await workspace.retain();
			throw new Error(
				renderIsolationError({
					kind: "patch-capture-failed",
					message: captureErr instanceof Error ? captureErr.message : String(captureErr),
					retainedDir: retained.dir,
					sidecarMissing: !retained.sidecarOk,
				}),
			);
		}
		const patchResult = capture.artifacts;
		releaseArtifacts = { ...patchResult };
		if (!duringRun) {
			AgentRegistry.global().setHistory(opts.agentId, {
				patchPath: patchResult.patchPath,
				nestedPatchPaths: patchResult.nestedPatchPaths,
			});
		}
		// Nothing changed since the run-end capture the caller already
		// merged or applied: a branch now would only duplicate that work.
		if (capture.fingerprint === handedOff) return;
		// A failed commit leaves the patch on disk. Whether the branch matters is the result's call for a release
		// the run joins (joinStartedRelease); otherwise reportBranchError logs the failure.
		let commitResult: CommitToBranchResult | null;
		try {
			commitResult = await commitToBranch(
				workspace.dir,
				await changes.baseline(),
				opts.agentId,
				opts.description,
				undefined,
				capture.delta,
			);
		} catch (commitErr) {
			releaseBranchError = commitErr instanceof Error ? commitErr.message : String(commitErr);
			return;
		}
		releaseArtifacts = {
			...patchResult,
			branchName: commitResult?.branchName,
			branchBaseSha: commitResult?.baseSha,
		};
		if (!duringRun) {
			AgentRegistry.global().setHistory(opts.agentId, {
				patchPath: patchResult.patchPath,
				branchName: commitResult?.branchName,
				nestedPatchPaths: patchResult.nestedPatchPaths,
			});
		}
	};
	/** Logs a branch-commit failure that no result reports. */
	const reportBranchError = (): void => {
		if (releaseBranchError === undefined || branchErrorReported) return;
		branchErrorReported = true;
		logger.warn("Isolated release could not commit its task branch; the branch may hold part of it", {
			agentId: opts.agentId,
			branchName: `omp/task/${opts.agentId}`,
			error: releaseBranchError,
		});
	};
	let exitCovered = false;
	/**
	 * Session teardown has only a short grace period. Once the session has stopped, let a signal exit wait
	 * for the final capture and backend stop rather than abandoning a large sandbox when that grace period
	 * expires. Covers the hook's wait for the run-end phase as well as the core; registered once, by
	 * whichever starts first, and dropped when what it covers settles.
	 */
	const coverExit = (): void => {
		if (exitCovered) return;
		exitCovered = true;
		const unregister = postmortem.register(
			`isolation-release:${opts.agentId}`,
			() => hookReleasePromise ?? releaseCorePromise,
			{ exitOnly: true, deadlineMs: 120_000, waitMessage: "Finishing isolated task cleanup" },
		);
		const covered = hookReleasePromise ?? releaseCorePromise;
		void covered?.then(unregister, unregister);
	};
	/**
	 * The lifecycle's `onRelease`. A release that arrives after the run returned or threw (an adopt on a
	 * disposing manager reaches here only after the session's dispose) waits for the run-end phase, so its
	 * capture sees the fingerprint that phase handed off, the workspace outlives the run-end commit, and a
	 * failed run's capture is the one its result names. One that starts while the run is still running does
	 * not wait: the run's own return may be waiting on it.
	 */
	const releaseIsolation = (): Promise<void> => {
		hookReleasePromise ??= (async () => {
			const afterRun = runSettled;
			if (afterRun) await runEnded.promise;
			// releaseCore reports its own failures; a branch-commit failure is the run's result's to report when
			// the run joins this release (any that starts while it runs).
			await releaseCore().catch(() => {});
			if (afterRun) reportBranchError();
		})();
		coverExit();
		return hookReleasePromise;
	};
	const keptAlive = opts.baseOptions.keepAlive !== false;
	/**
	 * Waits for the executor's deferred cleanup, which still owns the worktree. Gives up (false) once the
	 * deadline since the run's end passes or the run is aborted meanwhile; a hung cleanup would otherwise
	 * hold the result, and the id's reservation, for good.
	 */
	const deferredCleanupSettled = async (): Promise<boolean> => {
		const pending = deferredCleanup;
		if (!pending) return true;
		runEndedAt ??= Date.now();
		const remaining = Math.max(0, (opts.cleanupDeadlineMs ?? LAUNCH_CLEANUP_DEADLINE_MS) - (Date.now() - runEndedAt));
		const outcome = Promise.withResolvers<boolean>();
		const signal = opts.baseOptions.signal;
		// An aborted run does not wait: its caller is stopping, so the result must not sit out the deadline.
		if (signal?.aborted) return false;
		const timer = setTimeout(() => outcome.resolve(false), remaining);
		timer.unref?.();
		const onAbort = () => outcome.resolve(false);
		signal?.addEventListener("abort", onAbort, { once: true });
		pending.then(() => outcome.resolve(true), outcome.reject);
		try {
			return await outcome.promise;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		}
	};
	/** The deferred cleanup did not finish: keep the workspace, as nothing may touch it safely, and say where it is. */
	const retainForPendingCleanup = async (kept: IsolationWorkspace, result: SingleResult): Promise<SingleResult> => {
		retainWorkspace = true;
		const retained = await kept.retain();
		const error = renderIsolationError({
			kind: "cleanup-pending",
			retainedDir: retained.dir,
			sidecarMissing: !retained.sidecarOk,
		});
		return rememberAgentArtifacts({ ...result, error: result.error ? `${result.error}\n\n${error}` : error });
	};
	/**
	 * Awaits the started release's capture and merges what it captured; a failed capture names its error. A
	 * successful run keeps an empty capture too, which tells the apply step there was nothing to apply; a failed
	 * run reports a patch only when there were changes.
	 */
	const joinStartedRelease = async (base: SingleResult): Promise<SingleResult> => {
		let captureError: string | undefined;
		try {
			await releaseCaptured();
		} catch (err) {
			captureError = err instanceof Error ? err.message : String(err);
		}
		const hasChanges =
			releaseArtifacts.hasRootChanges === true || (releaseArtifacts.nestedPatchPaths?.length ?? 0) > 0;
		const succeeded = base.exitCode === 0 && !base.error && !base.aborted;
		let artifacts: Partial<SingleResult> = hasChanges || succeeded ? releaseArtifacts : {};
		// A successful run in patch mode hands its patch to the caller to apply, as its own run-end capture does. A
		// release that began during the run committed a task branch, not knowing the run would succeed; it would only
		// duplicate the patch, so it goes (best effort) and the result, which the agent's history records, names
		// neither it nor a failure to commit it. A commit that failed is left as it is: the id's branch name may be
		// another session's.
		const keepsBranch = !succeeded || opts.mergeMode === "branch";
		if (!keepsBranch && artifacts.branchName) {
			const { branchName, branchBaseSha: _branchBaseSha, ...patchOnly } = artifacts;
			artifacts = patchOnly;
			await cleanupTaskBranches(opts.context.repoRoot, [branchName]);
		}
		// A result that keeps the branch names a failure to commit it; one that drops it leaves it to the log, since
		// a commit that fetched the agent's commits before failing leaves them on the id's branch.
		if (keepsBranch) branchErrorReported = true;
		else reportBranchError();
		const errors = [base.error, captureError, keepsBranch ? releaseBranchError : undefined].filter(
			(error): error is string => error !== undefined,
		);
		return rememberAgentArtifacts({
			...base,
			...artifacts,
			...(errors.length > 0 ? { error: errors.join("\n\n") } : {}),
		});
	};
	/**
	 * A failed kept-alive run that will capture is captured before its result is returned, so the patch and
	 * branch reach the caller, which removes a temporary artifact directory when it is done with the result.
	 * The capture is awaited wherever it comes from: one a lifecycle hook started while the run was running (a
	 * kill, a shutdown), or one begun here, which a hook arriving after the run settled waits for and joins; all
	 * are the same memoised release. A capture that fails names its error in the result. Only a capture with
	 * changes is merged in.
	 */
	const captureFailedRun = async (failed: SingleResult): Promise<SingleResult> => {
		if (!keptAlive || failed.refused || !workspace || !changes) return rememberAgentArtifacts(failed);
		// A release already started (a kill, a shutdown) is awaited and merged, whatever it did to the workspace.
		if (!releaseCorePromise) {
			// Otherwise the capture is this run's unless an adoption owns the agent; its hook captures then.
			if (retainWorkspace) return rememberAgentArtifacts(failed);
			if (AgentLifecycleManager.global().has(opts.agentId)) return (leftToAdoption = rememberAgentArtifacts(failed));
			if (deferredCleanup) {
				// The deferred cleanup still owns the worktree and may release the agent itself.
				// No capture can have started meanwhile: a hook arriving now waits for the run-end phase.
				if (!(await deferredCleanupSettled())) return await retainForPendingCleanup(workspace, failed);
				if (AgentLifecycleManager.global().has(opts.agentId)) {
					return (leftToAdoption = rememberAgentArtifacts(failed));
				}
			}
		}
		return await joinStartedRelease(failed);
	};
	try {
		// The workspace slot is keyed by the id, and an agent holding the id owns the
		// checkout there: the id must be free before the workspace opens. The launch
		// reserves the id in main's registry, in one step with checking that no other
		// launch on any thread holds it, then asks whether the id is free while it
		// holds that reservation.
		const registry = AgentRegistry.global();
		reservation = registry.reserveLaunch(opts.agentId);
		if (reservation === undefined) return refusal();
		if (!(await freeAgentIdForSpawn(registry, opts.agentId))) return refusal();
		workspace = await opts.openWorkspace(opts.context.repoRoot, opts.agentId);
		const isolationDir = workspace.dir;
		const runChanges = await trackChanges(workspace, opts.context.repoRoot);
		changes = runChanges;
		const result = await runSubprocess({
			...opts.baseOptions,
			worktree: isolationDir,
			launchReservation: reservation,
			preloadedExtensionPaths: undefined,
			preloadedPreparedExtensions: undefined,
			preloadedCustomToolPaths: undefined,
			onCleanupDeferred: completion => {
				deferredCleanup = completion;
				opts.baseOptions.onCleanupDeferred?.(completion);
			},
			// One-shot runs get `releaseBase` (never touches the worktree): their
			// `finalizeSubagentLifecycle` calls `onRelease` before this function's
			// post-run capture, so the handle must survive until the `finally`
			// below cleans it up. Only kept-alive runs hand full capture+cleanup
			// (`releaseIsolation`) to the agent lifecycle.
			onRelease: opts.baseOptions.keepAlive === false ? releaseBase : releaseIsolation,
			deferIrcWakeRelease: release => {
				releaseIrcWakes = release;
			},
		}).finally(() => {
			runSettled = true;
			runEndedAt = Date.now();
		});
		refused = result.refused === true;
		opts.onSubprocessResult?.(result);
		// A successful result cannot be captured while deferred owner jobs or
		// shutdown hooks may still write the worktree. A failed run that starts its own
		// capture waits for them in `captureFailedRun`; any other failed run's cleanup stays asynchronous.
		// Giving up retains the workspace only while no adoption owns the agent: a retained (renamed) workspace
		// under a live adopted agent would break its worktree. An adopted run captures now instead; a later
		// release re-captures what was written since and its fingerprint then differs from `handedOff`. An
		// already-aborted run does not wait at all.
		if (deferredCleanup && result.exitCode === 0) {
			if (
				!(await deferredCleanupSettled()) &&
				!releaseCorePromise &&
				!(keptAlive && AgentLifecycleManager.global().has(opts.agentId))
			)
				return await retainForPendingCleanup(workspace, result);
		}
		// A release whose capture began during the run (a kill or shutdown) owns it; this run-end capture
		// would race its removal of the workspace. A hook release arriving after the run returned waits
		// for this phase instead, so it is not seen here.
		if (keptAlive && result.exitCode === 0 && releaseCorePromise) return await joinStartedRelease(result);
		if (opts.mergeMode === "branch" && result.exitCode === 0) {
			let commitResult: CommitToBranchResult | null;
			let baseline: WorktreeBaseline | undefined;
			try {
				baseline = await runChanges.baseline();
				commitResult = await commitToBranch(
					isolationDir,
					baseline,
					opts.agentId,
					opts.description,
					opts.buildCommitMessage?.(),
					await runChanges.delta(),
				);
			} catch (mergeErr) {
				// Agent succeeded but the branch commit failed. `commitToBranch`
				// is not atomic: the clean-baseline path fetches the agent's
				// commits into the parent ODB and creates `omp/task/<id>` before
				// it commits the leftover working-tree delta, so a throw from
				// that trailing step leaves behind a branch that already holds
				// every commit the agent made. The isolation worktree — the only
				// other copy of those objects — is destroyed by the `finally`
				// below, so deleting the branch unconditionally turned a
				// recoverable merge conflict into permanent loss of committed
				// work (#8868). Delete only when nothing is at stake. Without a
				// baseline no branch was started.
				const branchName = `omp/task/${opts.agentId}`;
				const rescueBranch = baseline
					? await rescueTaskBranch(opts.context.repoRoot, branchName, baseline.root.headCommit)
					: undefined;
				const msg = mergeErr instanceof Error ? mergeErr.message : String(mergeErr);
				try {
					const capture = await writeIsolationPatch(runChanges, opts.artifactsDir, opts.agentId);
					return rememberAgentArtifacts({
						...result,
						...capture.artifacts,
						error: renderIsolationError({ kind: "merge-failed", message: msg, rescueBranch }),
					});
				} catch (patchErr) {
					retainWorkspace = true;
					const retained = await workspace.retain();
					return rememberAgentArtifacts({
						...result,
						error: renderIsolationError({
							kind: "merge-failed",
							message: msg,
							captureError: patchErr instanceof Error ? patchErr.message : String(patchErr),
							rescueBranch,
							retainedDir: retained.dir,
							sidecarMissing: !retained.sidecarOk,
						}),
					});
				}
			}
			handedOff = deltaFingerprint(commitResult?.rootPatch ?? "", commitResult?.nestedPatches ?? []);
			// The branch holds the root-repo work, but nested-repo patches exist
			// only in memory until written; the workspace goes away in `finally`.
			try {
				const nestedPatchPaths = await persistNestedPatches(
					opts.artifactsDir,
					opts.agentId,
					commitResult?.nestedPatches ?? [],
				);
				return rememberAgentArtifacts({
					...result,
					branchName: commitResult?.branchName,
					branchBaseSha: commitResult?.baseSha,
					nestedPatches: commitResult?.nestedPatches,
					nestedPatchPaths,
				});
			} catch (persistErr) {
				retainWorkspace = true;
				const retained = await workspace.retain();
				return rememberAgentArtifacts({
					...result,
					branchName: commitResult?.branchName,
					branchBaseSha: commitResult?.baseSha,
					nestedPatches: commitResult?.nestedPatches,
					error: renderIsolationError({
						kind: "nested-capture-failed",
						message: persistErr instanceof Error ? persistErr.message : String(persistErr),
						retainedDir: retained.dir,
						sidecarMissing: !retained.sidecarOk,
					}),
				});
			}
		}
		if (result.exitCode === 0) {
			try {
				const capture = await writeIsolationPatch(runChanges, opts.artifactsDir, opts.agentId);
				handedOff = capture.fingerprint;
				return rememberAgentArtifacts({ ...result, ...capture.artifacts });
			} catch (patchErr) {
				retainWorkspace = true;
				const retained = await workspace.retain();
				return rememberAgentArtifacts({
					...result,
					error: renderIsolationError({
						kind: "patch-capture-failed",
						message: patchErr instanceof Error ? patchErr.message : String(patchErr),
						retainedDir: retained.dir,
						sidecarMissing: !retained.sidecarOk,
					}),
				});
			}
		}
		return await captureFailedRun(result);
	} catch (err) {
		return await captureFailedRun(opts.buildFailureResult(err));
	} finally {
		try {
			// The adoption a failed run was left to was released before the result reached the caller. Its hook
			// waits for this phase, so the capture is this run's, and its artifacts go into the very object being
			// returned: the caller keeps a temporary artifact directory only for a result that names them.
			if (leftToAdoption && !AgentLifecycleManager.global().has(opts.agentId)) {
				Object.assign(leftToAdoption, await captureFailedRun(leftToAdoption));
			}
			// A live adoption leaves cleanup to the lifecycle hook. Without one the hook
			// may not have started yet (an adopt during a dispose releases at once) or
			// the global manager may have changed, so a kept-alive run captures here
			// first; a later hook joins the same memoised capture and loses nothing.
			// A refused launch held nothing: it never captures under the id's artifacts,
			// and `has()` then answers for the holder's adoption, not this launch's, so
			// its own workspace is cleaned whatever the lifecycle says.
			if (
				workspace &&
				!retainWorkspace &&
				!releaseCorePromise &&
				(refused || !(keptAlive && AgentLifecycleManager.global().has(opts.agentId)))
			) {
				const captures = keptAlive && !refused;
				if (deferredCleanup) {
					// A capture can fail after the workspace is retained or after the patch is on disk;
					// releaseCore reports that, trackLateCleanup a plain cleanup's failure.
					lateCleanup = captures
						? deferredCleanup.then(async () => {
								const release = releaseCore();
								await releaseCaptured().then(reportBranchError, () => {});
								await release.catch(() => {});
							})
						: deferredCleanup.then(cleanupHandle);
					trackLateCleanup(lateCleanup, { agentId: opts.agentId, resource: "isolation" });
					// The caller removes the run's artifacts once the cleanup it was handed settles;
					// a capture writes into them, so it is part of that. A plain cleanup writes nothing,
					// so it holds the removal no longer than the executor's own deferred cleanup does.
					if (captures)
						opts.baseOptions.onCleanupDeferred?.(deferredCleanup.then(releaseCaptured).catch(() => {}));
				} else if (captures) {
					// The capture writes into the caller's artifacts, which it removes as soon as this
					// returns, so the capture is awaited; the workspace removal after it runs on, and the id
					// stays reserved for it below. A failed capture retains the workspace; the run's result stands.
					await releaseCaptured().then(reportBranchError, () => {});
				} else {
					await cleanupHandle();
				}
			}
			// On the direct path the worktree is captured before this point; on the deferred path the
			// capture follows the executor's deferred cleanup (an owner-job reap, an active-session abort
			// or the session's shutdown). The session is then disposed or being released, so no wake turn
			// runs in the worktree being captured.
			if (releaseIrcWakes && opts.baseOptions.deferIrcWakeRelease)
				opts.baseOptions.deferIrcWakeRelease(releaseIrcWakes);
			else releaseIrcWakes?.();
		} finally {
			runEnded.resolve();
			// The id is this launch's until its run's deferred cleanup, the workspace cleanup this `finally`
			// hands on after it, and a release's workspace removal still under way have settled.
			if (reservation !== undefined) {
				const pending = [lateCleanup ?? deferredCleanup, releaseCorePromise].filter(p => p !== undefined);
				releaseLaunchAfter(
					AgentRegistry.global(),
					opts.agentId,
					reservation,
					pending.length > 0 ? Promise.allSettled(pending) : undefined,
				);
			}
		}
	}
}

export interface IsolationMergeOptions {
	result: SingleResult;
	repoRoot: string;
	mergeMode: "patch" | "branch";
	/**
	 * Journal each file a patch-mode merge rewrites as the subagent's change
	 * (see {@link ToolSession.recordFileChange}); the subagent's own edit records
	 * name its isolated checkout, not this repository.
	 */
	recordFileChange?: (change: FileChangeReport) => void;
	/** Agent id of the session merging the result (the subagent's parent). */
	parentAgentId?: string;
}

/** Repo-relative paths a git patch touches (both sides of each `diff --git` header). */
function patchPaths(patch: string): string[] {
	const paths = new Set<string>();
	for (const section of splitPatchSections(patch)) {
		for (const file of patchSectionPaths(section)) paths.add(file);
	}
	return [...paths];
}

export interface IsolationMergeOutcome {
	/** Trailing summary appended to the subagent's result text. May be empty. */
	summary: string;
	/**
	 * Tri-state apply outcome:
	 * - `true`  — merge ran (or had nothing to apply) and left the repo clean.
	 * - `false` — merge attempted and failed; artifacts are preserved.
	 * - `null`  — caller skipped the merge phase entirely (e.g. `apply=false`).
	 */
	changesApplied: boolean | null;
	hadAnyChanges: boolean;
	/** True iff the root branch actually merged — gates nested-repo patch application. */
	mergedBranchForNestedPatches: boolean;
}

/**
 * Apply changes captured by {@link runIsolatedSubprocess} back to the parent
 * repo: patch apply (patch mode) or cherry-pick + cleanup (branch mode).
 *
 * The caller decides whether to run this at all — eval `agent()` with
 * `apply=False` skips this step and surfaces the patch artifact / branch name
 * instead.
 */
export async function mergeIsolatedChanges(opts: IsolationMergeOptions): Promise<IsolationMergeOutcome> {
	const { result, repoRoot, mergeMode } = opts;
	const repo = vcs.requireGit(repoRoot);
	try {
		if (mergeMode === "branch") {
			if (!result.branchName && result.exitCode === 0 && !result.aborted && result.error) {
				return {
					summary: renderIsolationSummary({
						kind: "branch-capture-failed",
						error: result.error,
						rootPatchPath: result.patchPath,
						nestedPatchPaths: result.nestedPatchPaths,
					}),
					changesApplied: false,
					hadAnyChanges: false,
					mergedBranchForNestedPatches: false,
				};
			}
			const canApplyNestedOnly =
				!result.branchName && result.exitCode === 0 && !result.aborted && (result.nestedPatches?.length ?? 0) > 0;
			if (!result.branchName || result.exitCode !== 0 || result.aborted) {
				return {
					summary: canApplyNestedOnly
						? "\n\nNo root changes to apply; nested repository patches captured."
						: "\n\nNo changes to apply.",
					changesApplied: true,
					hadAnyChanges: canApplyNestedOnly,
					mergedBranchForNestedPatches: canApplyNestedOnly,
				};
			}
			const mergeResult = await mergeTaskBranches(repoRoot, [
				{
					branchName: result.branchName,
					taskId: result.id,
					description: result.description,
					baseSha: result.branchBaseSha,
				},
			]);
			const mergedBranchForNestedPatches = mergeResult.merged.includes(result.branchName);
			const changesApplied = mergeResult.failed.length === 0;
			const hadAnyChanges = changesApplied && mergeResult.merged.length > 0;

			let summary: string;
			if (changesApplied) {
				summary = hadAnyChanges ? `\n\nMerged branch: ${result.branchName}` : "\n\nNo changes to apply.";
			} else {
				// The nested patches are skipped when the branch did not merge; name
				// their files so the parent can recover them alongside the branch.
				summary = renderIsolationSummary({
					kind: "branch-merge-failed",
					branchName: result.branchName,
					conflict: mergeResult.conflict,
					nestedPatchPaths: result.nestedPatchPaths,
				});
			}

			// Clean up the merged branch (keep failed ones for manual resolution)
			if (changesApplied) {
				await cleanupTaskBranches(repoRoot, [result.branchName]);
			}
			return { summary, changesApplied, hadAnyChanges, mergedBranchForNestedPatches };
		}

		// Patch mode: apply the patch from a successful run. A failed or
		// aborted run has nothing to apply and must not block the result.
		let changesApplied: boolean;
		let hadAnyChanges: boolean;
		const succeeded = result.exitCode === 0 && !result.error && !result.aborted;
		if (!succeeded) {
			changesApplied = true;
			hadAnyChanges = false;
		} else if (!result.patchPath) {
			changesApplied = false;
			hadAnyChanges = false;
		} else {
			const patchText = await Bun.file(result.patchPath).text();
			if (!patchText.trim()) {
				changesApplied = true;
				hadAnyChanges = false;
			} else {
				const normalized = patchText.endsWith("\n") ? patchText : `${patchText}\n`;
				const touched = opts.recordFileChange
					? await Promise.all(
							patchPaths(normalized).map(async file => {
								const absolute = path.join(repoRoot, file);
								return { absolute, before: await readSnapshot(absolute) };
							}),
						)
					: [];
				({ changesApplied, hadAnyChanges } = await applyRootPatch(repo, repoRoot, normalized));
				if (changesApplied && hadAnyChanges) {
					for (const { absolute, before } of touched) {
						const after = await readSnapshot(absolute);
						if (!before || !after || before.text === after.text) continue;
						opts.recordFileChange?.({
							path: absolute,
							tool: "task",
							before: before.text,
							after: after.text,
							agent: { agent: result.id, parent: opts.parentAgentId },
						});
					}
				}
			}
		}

		let summary: string;
		if (changesApplied) {
			summary = hadAnyChanges ? "\n\nApplied patches: yes" : "\n\nNo changes to apply.";
		} else {
			// Nested apply is skipped when the root patch did not apply; the
			// persisted nested patches are the parent's only pointer to that work.
			summary = renderIsolationSummary({
				kind: "not-applied",
				rootPatchPath: result.patchPath,
				nestedPatchPaths: result.nestedPatchPaths,
			});
		}
		return { summary, changesApplied, hadAnyChanges, mergedBranchForNestedPatches: false };
	} catch (mergeErr) {
		return {
			summary: renderIsolationSummary({
				kind: "merge-error",
				error: mergeErr instanceof Error ? mergeErr.message : String(mergeErr),
				branchName: result.branchName,
				rootPatchPath: result.patchPath,
				nestedPatchPaths: result.nestedPatchPaths,
			}),
			changesApplied: false,
			hadAnyChanges: false,
			mergedBranchForNestedPatches: false,
		};
	}
}

/**
 * Check and apply one isolated run's root patch to the parent worktree.
 *
 * Holds the per-repo lock across the checks and the apply: `git apply`
 * rewrites each touched file whole, so concurrent merge-backs touching the
 * same file would otherwise read the same preimage and the last writer would
 * silently drop the others' hunks while every caller reports success.
 */
async function applyRootPatch(
	repo: natives.VcsGitRepo,
	repoRoot: string,
	patch: string,
): Promise<{ changesApplied: boolean; hadAnyChanges: boolean }> {
	return withRepoLock(repoRoot, async () => {
		// Idempotence: declare a no-op only when the reverse patch applies AND
		// the forward patch does not. `--reverse --check` alone can theoretically
		// succeed if the file happens to carry the postimage at another location
		// via git-apply's fuzz factor; requiring the forward check to fail
		// removes that ambiguity while still catching true already-applied
		// runs. Reads only — neither call touches the worktree, unlike
		// `--3way --check`, which exits 0 even when the real apply would
		// leave conflict markers and unmerged index entries.
		const [alreadyApplied, forwardApplies] = await Promise.all([
			repo.canApplyPatch(patch, { reverse: true }).catch(() => false),
			repo.canApplyPatch(patch, {}).catch(() => false),
		]);
		if (alreadyApplied && !forwardApplies) return { changesApplied: true, hadAnyChanges: false };
		if (!forwardApplies) return { changesApplied: false, hadAnyChanges: false };
		try {
			await repo.applyPatch(patch, {});
			return { changesApplied: true, hadAnyChanges: true };
		} catch {
			return { changesApplied: false, hadAnyChanges: false };
		}
	});
}

export interface NestedPatchApplyOptions {
	/** Subagent result carrying `nestedPatches`/`exitCode`/`aborted`. */
	result: SingleResult;
	repoRoot: string;
	mergeMode: "patch" | "branch";
	/** Parent merge outcome — patch mode skips nested apply when this is `false`. */
	changesApplied: boolean | null;
	/** Branch mode gates nested apply on whether the root branch merged. */
	mergedBranchForNestedPatches: boolean;
	/** Optional AI commit-message callback for nested commits; falls back to a generic message. */
	commitMessage?: (diff: string) => Promise<string | null>;
}

/**
 * Apply nested-repo patches after the parent merge phase. Centralizes the
 * three-way gate (exitCode/aborted, patch-mode failed parent, branch-mode
 * branch-merged) and the non-fatal failure handling so `TaskTool` and the
 * eval `agent()` bridge use one implementation.
 *
 * Returns a system-notification suffix to append to the parent merge summary,
 * or an empty string when nothing was applied or the nested apply succeeded.
 */
export async function applyEligibleNestedPatches(opts: NestedPatchApplyOptions): Promise<string> {
	const { result, repoRoot, mergeMode, changesApplied, mergedBranchForNestedPatches, commitMessage } = opts;
	if (mergeMode === "patch" && changesApplied === false) return "";
	const nestedPatches = result.nestedPatches ?? [];
	const eligible =
		nestedPatches.length > 0 &&
		result.exitCode === 0 &&
		!result.aborted &&
		(mergeMode !== "branch" || mergedBranchForNestedPatches);
	if (!eligible) return "";
	try {
		const warnings = await applyNestedPatches(repoRoot, nestedPatches, commitMessage);
		if (warnings.length === 0) return "";
		return `\n\n<system-notification>${warnings.join("\n")}</system-notification>`;
	} catch (applyErr) {
		// Nested patch failures are non-fatal to the parent merge, but the patch
		// files are the only surviving copy of that work — name them.
		return renderIsolationSummary({
			kind: "nested-apply-failed",
			error: applyErr instanceof Error ? applyErr.message : String(applyErr),
			nestedPatchPaths: result.nestedPatchPaths,
		});
	}
}
