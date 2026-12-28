import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { IsoBackendKind, VcsGitRepo, VcsWorktreeEntry } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { $which, getWorktreeDir, hashPath, logger, pathIsWithin, ptree, slugify } from "@oh-my-pi/pi-utils";
import { runNewWorktreeHook } from "../session/session-worktree";
import { sanitizeDisplayWarnings } from "../utils/render-utils";
import { cfgGithubPrCheckoutHooks } from "./settings";
import { github } from "../utils/github";
import { formatIsolationBackend, parseIsolationBackend } from "../task/worktree";
import { resolveAvailableWorktreePath } from "../worktree/paths";
import { withRepoLock } from "../utils/repo-lock";
import type { ToolSession } from ".";
import type { GhPrCheckoutSummary, GhToolDetails } from "./details/github";
import {
	appendRepoFlag,
	buildTextResult,
	formatAuthor,
	formatLabels,
	formatRepoRef,
	githubRepoSlugEquals,
	normalizeOptionalString,
	normalizePrIdentifierList,
	parsePositiveDecimalInt,
	parsePullRequestUrl,
	parseRepoRef,
	requireCurrentGitBranch,
	requireNonEmpty,
	resolveOriginRepo,
	tryResolveCurrentRepoFresh,
} from "./gh-common";
import { pushLine } from "./gh-format";
import { formatShortSha } from "./gh-format";
import type { GhPrViewData, GhRepoViewData, GithubInput } from "./gh-types";
import { invalidateAllForNumber } from "./github-cache";
import { throwIfAborted } from "./tool-errors";
import { ToolError } from "./tool-errors";

import { cfgIsolationBackend, cfgWorktreeClone } from "../task/settings";

export const GH_REPO_CLONE_FIELDS = ["nameWithOwner", "sshUrl", "url"];
export const GH_PR_CREATE_FIELDS = [
	"author",
	"baseRefName",
	"createdAt",
	"headRefName",
	"isDraft",
	"labels",
	"number",
	"state",
	"title",
	"url",
];
export const GH_PR_CHECKOUT_FIELDS = [
	"baseRefName",
	"headRefName",
	"headRefOid",
	"headRepository",
	"headRepositoryOwner",
	"isCrossRepository",
	"maintainerCanModify",
	"number",
	"title",
	"url",
];
const PR_FETCH_TIMEOUT_MS = 30 * 60 * 1000;

export function sanitizeRemoteName(value: string): string {
	const sanitized = slugify(value);
	return sanitized.length > 0 ? `fork-${sanitized}` : "fork";
}

export function toLocalBranchRef(value: string): string {
	return `refs/heads/${value}`;
}

export async function requireGitRepoRoot(cwd: string, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	const repoRoot = vcs.git(cwd)?.info().repoRoot;
	if (!repoRoot) {
		throw new ToolError("Current git repository is unavailable.");
	}

	return repoRoot;
}

export async function requirePrimaryGitRepoRoot(cwd: string, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	const primaryRepoRoot = vcs.git(cwd)?.primaryRoot();
	if (!primaryRepoRoot) {
		throw new ToolError("Current git repository is unavailable.");
	}

	return primaryRepoRoot;
}

export function selectPrCloneUrl(originUrl: string | undefined, repo: Pick<GhRepoViewData, "url" | "sshUrl">): string {
	if (originUrl?.startsWith("http://") || originUrl?.startsWith("https://")) {
		return normalizeOptionalString(repo.url) ?? normalizeOptionalString(repo.sshUrl) ?? "";
	}

	return normalizeOptionalString(repo.sshUrl) ?? normalizeOptionalString(repo.url) ?? "";
}

async function ensurePrRemoteWithRepo(
	repoRoot: string,
	data: GhPrViewData,
	repository: VcsGitRepo,
	signal?: AbortSignal,
): Promise<{ name: string; url: string }> {
	if (!data.isCrossRepository) {
		const originUrl = await repository.remoteUrl("origin", signal);
		if (!originUrl) {
			throw new ToolError("origin remote is unavailable for this repository.");
		}

		return {
			name: "origin",
			url: originUrl,
		};
	}

	const headRepository = requireNonEmpty(data.headRepository?.nameWithOwner, "head repository");
	const pullRepo = parsePullRequestUrl(data.url).repo;
	const pullHost = pullRepo ? parseRepoRef(pullRepo).host : undefined;
	const repoSummary = await github.json<GhRepoViewData>(
		repoRoot,
		["repo", "view", formatRepoRef(pullHost, headRepository), "--json", GH_REPO_CLONE_FIELDS.join(",")],
		signal,
		{ repoProvided: true },
	);
	const originUrl = await repository.remoteUrl("origin", signal);
	const remoteUrl = selectPrCloneUrl(originUrl ?? undefined, repoSummary);
	if (!remoteUrl) {
		throw new ToolError(`Could not determine a clone URL for ${headRepository}.`);
	}

	const remotes = await listRemoteUrls(repository, signal);
	for (const [remoteName, url] of remotes) {
		if (url === remoteUrl) {
			return { name: remoteName, url };
		}
	}

	return addForkRemote(
		repository,
		remotes,
		data.headRepositoryOwner?.login ?? headRepository.split("/")[0] ?? "fork",
		remoteUrl,
		signal,
	);
}

/** Every configured remote of `repository` with its fetch URL, by remote name. */
export async function listRemoteUrls(
	repository: VcsGitRepo,
	signal: AbortSignal | undefined,
): Promise<Map<string, string>> {
	const remotes = new Map<string, string>();
	for (const remoteName of await repository.remoteList(signal)) {
		const url = await repository.remoteUrl(remoteName, signal);
		if (url) remotes.set(remoteName, url);
	}
	return remotes;
}

/** Add `remoteUrl` as a remote named after `owner`, suffixed `-2`, `-3`, … past names `remotes` already holds. */
export async function addForkRemote(
	repository: VcsGitRepo,
	remotes: Map<string, string>,
	owner: string,
	remoteUrl: string,
	signal: AbortSignal | undefined,
): Promise<{ name: string; url: string }> {
	const preferredRemoteName = sanitizeRemoteName(owner);
	let remoteName = preferredRemoteName;
	let suffix = 2;
	while (remotes.has(remoteName)) {
		remoteName = `${preferredRemoteName}-${suffix}`;
		suffix += 1;
	}
	await repository.remoteAdd(remoteName, remoteUrl, signal);
	return { name: remoteName, url: remoteUrl };
}

export async function resolvePrBranchPushTarget(
	repoRoot: string,
	localBranch: string,
	signal?: AbortSignal,
): Promise<{
	remoteName: string;
	remoteBranch: string;
	remoteUrl?: string;
	prUrl?: string;
	maintainerCanModify?: boolean;
	isCrossRepository: boolean;
}> {
	const repository = vcs.requireGit(repoRoot);
	const configPrefix = `branch.${localBranch}.`;
	const [headRef, pushRemote, remote, prUrl, maintainerCanModifyValue, isCrossRepositoryValue] = await Promise.all([
		repository.configGet(`${configPrefix}ompPrHeadRef`, signal),
		repository.configGet(`${configPrefix}pushRemote`, signal),
		repository.configGet(`${configPrefix}remote`, signal),
		repository.configGet(`${configPrefix}ompPrUrl`, signal),
		repository.configGet(`${configPrefix}ompPrMaintainerCanModify`, signal),
		repository.configGet(`${configPrefix}ompPrIsCrossRepository`, signal),
	]);
	if (!headRef) {
		throw new ToolError(`branch ${localBranch} has no PR push metadata; check it out via op: pr_checkout first`);
	}

	const remoteName = pushRemote ?? remote;
	if (!remoteName) {
		throw new ToolError(`branch ${localBranch} has no configured push remote`);
	}

	return {
		remoteName,
		remoteBranch: headRef,
		remoteUrl: (await repository.remoteUrl(remoteName, signal)) ?? undefined,
		prUrl: prUrl ?? undefined,
		maintainerCanModify:
			maintainerCanModifyValue == null
				? undefined
				: ["1", "true", "yes", "on"].includes(maintainerCanModifyValue.toLowerCase()),
		isCrossRepository: ["1", "true", "yes", "on"].includes((isCrossRepositoryValue ?? "").toLowerCase()),
	};
}

export function formatPrCheckoutResult(options: {
	data: GhPrViewData;
	localBranch: string;
	worktreePath: string;
	remoteName: string;
	remoteUrl: string;
	reused: boolean;
	clonedWith?: IsoBackendKind;
	warnings?: string[];
}): string {
	const { data, localBranch, worktreePath, remoteName, remoteUrl, reused, clonedWith, warnings = [] } = options;
	const lines: string[] = [
		reused ? `# Pull Request #${data.number ?? "?"} Worktree` : `# Checked Out Pull Request #${data.number ?? "?"}`,
		"",
	];
	pushLine(lines, "Title", data.title ?? undefined);
	pushLine(lines, "URL", data.url);
	pushLine(lines, "Base", data.baseRefName);
	pushLine(lines, "Head", data.headRefName);
	pushLine(lines, "Local branch", localBranch);
	pushLine(lines, "Worktree", formatWorktreeLocation(worktreePath, clonedWith));
	pushLine(lines, "Remote", remoteName);
	pushLine(lines, "Remote URL", remoteUrl);
	pushLine(lines, "Cross repository", data.isCrossRepository);
	pushLine(lines, "Maintainer can modify", data.maintainerCanModify);
	lines.push("");
	lines.push(
		reused
			? "Reused the existing PR worktree."
			: "Created a dedicated worktree for this PR and configured the local branch to push back to the PR head branch.",
	);
	for (const warning of sanitizeDisplayWarnings(warnings)) lines.push(`Warning: ${warning}`);
	return lines.join("\n").trim();
}

export function formatPrPushResult(options: {
	localBranch: string;
	remoteName: string;
	remoteBranch: string;
	remoteUrl?: string;
	prUrl?: string;
	forceWithLease: boolean;
}): string {
	const lines: string[] = ["# Pushed Pull Request Branch", ""];
	pushLine(lines, "Local branch", options.localBranch);
	pushLine(lines, "Remote", options.remoteName);
	pushLine(lines, "Remote branch", options.remoteBranch);
	pushLine(lines, "Remote URL", options.remoteUrl);
	pushLine(lines, "PR", options.prUrl);
	pushLine(lines, "Force with lease", options.forceWithLease);
	lines.push("");
	lines.push(`Pushed ${options.localBranch} to ${options.remoteName}:${options.remoteBranch}.`);
	return lines.join("\n").trim();
}

/** The worktree row of a checkout summary: its path, plus the isolation backend when it was cloned. */
export function formatWorktreeLocation(worktreePath: string, clonedWith: IsoBackendKind | undefined): string {
	return clonedWith != null ? `${worktreePath} (cloned via ${formatIsolationBackend(clonedWith)})` : worktreePath;
}

/**
 * Point the checkout's `localBranch` at `startRef`, creating it when missing. An existing branch at a
 * commit other than `expectedOid` is reset only with `force`, so local work is never silently dropped.
 */
export async function syncCheckoutBranch(
	repository: VcsGitRepo,
	localBranch: string,
	startRef: string,
	expectedOid: string | undefined,
	force: boolean,
	signal: AbortSignal | undefined,
): Promise<void> {
	const localBranchRef = toLocalBranchRef(localBranch);
	if (!(await repository.refExists(localBranchRef, signal))) {
		await repository.createBranch(localBranch, startRef, false, signal);
		return;
	}
	const existingOid = await repository.resolveRef(localBranchRef, signal);
	if (existingOid === expectedOid) return;
	if (!force) {
		throw new ToolError(
			`local branch ${localBranch} already exists at ${formatShortSha(existingOid ?? undefined) ?? existingOid ?? "unknown commit"}; pass force=true to reset it`,
		);
	}
	await repository.createBranch(localBranch, startRef, true, signal);
}

/**
 * Reuse the checkout's existing worktree, or add one for `localBranch` at a free path near
 * `worktreePath` (cloned when settings allow). Returns its real path and the clone backend used.
 */
export async function ensureCheckoutWorktree(
	session: ToolSession,
	repository: VcsGitRepo,
	localBranch: string,
	worktreePath: string,
	existingWorktrees: VcsWorktreeEntry[],
	existingWorktree: VcsWorktreeEntry | undefined,
	signal: AbortSignal | undefined,
): Promise<{ resolvedWorktreePath: string; clonedWith: IsoBackendKind | undefined }> {
	if (existingWorktree) {
		return { resolvedWorktreePath: await fs.realpath(existingWorktree.path), clonedWith: undefined };
	}
	const finalWorktreePath = await resolveAvailableWorktreePath(worktreePath, existingWorktrees);
	await fs.mkdir(path.dirname(finalWorktreePath), { recursive: true });
	// An abort before the add still skips it. Once started, the native add runs to the end, so it gets no
	// signal: passing one would reject the result of an add that still finishes, and its worktree would be
	// registered without the marker recording the owed hook.
	signal?.throwIfAborted();
	const result = await repository.worktreeAdd(finalWorktreePath, localBranch, {
		detach: false,
		clone: cfgWorktreeClone.get(session.settings),
		backend: parseIsolationBackend(cfgIsolationBackend.get(session.settings)),
	});
	if (result.cloneError) {
		logger.warn("worktree clone fell back to plain checkout", {
			path: finalWorktreePath,
			error: result.cloneError,
		});
	}
	return { resolvedWorktreePath: await fs.realpath(finalWorktreePath), clonedWith: result.clonedWith ?? undefined };
}

/**
 * Split a batch of settled checkouts into the outcomes and one failure line per failed ref.
 * When every checkout failed, rethrows the lone failure or throws one error listing them all.
 */
export function partitionCheckouts<T>(
	settled: PromiseSettledResult<T>[],
	refs: readonly (string | undefined)[],
	noun: "PR" | "MR",
	signal: AbortSignal | undefined,
): { outcomes: T[]; failureLines: string[] } {
	const outcomes: T[] = [];
	const failures: Array<{ ref: string | undefined; reason: unknown }> = [];
	for (let i = 0; i < settled.length; i++) {
		const entry = settled[i]!;
		if (entry.status === "fulfilled") outcomes.push(entry.value);
		else failures.push({ ref: refs[i], reason: entry.reason });
	}
	if (failures.length === 0) return { outcomes, failureLines: [] };
	throwIfAborted(signal);
	const failureLines = failures.map(
		f => `- ${f.ref ?? "(current branch)"}: ${f.reason instanceof Error ? f.reason.message : String(f.reason)}`,
	);
	if (outcomes.length === 0) {
		if (failures.length === 1) throw failures[0]!.reason;
		throw new ToolError(`all ${failures.length} ${noun} checkouts failed:\n${failureLines.join("\n")}`);
	}
	return { outcomes, failureLines };
}

/**
 * Text of a multi-checkout result: a count header over each outcome's section, then any failures.
 * `total` is how many checkouts were attempted.
 */
export function formatCheckoutBatch<T extends { reused: boolean }>(
	title: "Pull Request" | "Merge Request",
	outcomes: readonly T[],
	formatOutcome: (outcome: T) => string,
	total: number,
	failureLines: readonly string[],
): string {
	const sections = outcomes.map(formatOutcome);
	if (failureLines.length > 0) {
		const header = `# ${outcomes.length}/${total} ${title} Worktrees checked out (${failureLines.length} failed)`;
		return [header, "", ...joinSections(sections), "", "## Failed", ...failureLines].join("\n").trim();
	}
	const reusedCount = outcomes.reduce((acc, o) => acc + (o.reused ? 1 : 0), 0);
	const newCount = outcomes.length - reusedCount;
	const headerParts: string[] = [];
	if (newCount > 0) headerParts.push(`${newCount} checked out`);
	if (reusedCount > 0) headerParts.push(`${reusedCount} reused`);
	const header = `# ${outcomes.length} ${title} Worktrees (${headerParts.join(", ")})`;
	return [header, "", ...joinSections(sections)].join("\n").trim();
}

export function joinSections(sections: string[]): string[] {
	return sections.flatMap((section, idx) => (idx === 0 ? [section] : ["", "---", "", section]));
}

export async function executePrCheckout(
	session: ToolSession,
	params: GithubInput,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GhToolDetails>> {
	const repo = normalizeOptionalString(params.repo);
	const force = params.force ?? false;
	const prList = normalizePrIdentifierList(params.pr);
	const prRefs = prList.length > 0 ? prList : [undefined];
	const isMulti = prRefs.length > 1;

	const settled = await Promise.allSettled(
		prRefs.map(prRef => checkoutPullRequest(session, signal, { prRef, repo, force })),
	);
	const { outcomes, failureLines } = partitionCheckouts(settled, prRefs, "PR", signal);
	if (failureLines.length > 0) {
		// Partial success: report the worktrees that did get created alongside
		// the failures so the agent does not lose track of them.
		const text = formatCheckoutBatch("Pull Request", outcomes, formatPrCheckoutResult, settled.length, failureLines);
		return buildTextResult(text, undefined, {
			repo,
			checkouts: outcomes.map(outcomeToSummary),
		});
	}

	if (!isMulti) {
		const [outcome] = outcomes;
		return buildTextResult(formatPrCheckoutResult(outcome), outcome.data.url, {
			repo: repo ?? outcome.data.headRepository?.nameWithOwner,
			branch: outcome.localBranch,
			worktreePath: outcome.worktreePath,
			remote: outcome.remoteName,
			remoteBranch: outcome.headRefName,
			checkouts: [outcomeToSummary(outcome)],
		});
	}

	const text = formatCheckoutBatch("Pull Request", outcomes, formatPrCheckoutResult, settled.length, []);
	return buildTextResult(text, undefined, {
		repo,
		checkouts: outcomes.map(outcomeToSummary),
	});
}

export interface PrCheckoutOptions {
	prRef: string | undefined;
	repo: string | undefined;
	force: boolean;
}

/** Marker in a PR worktree's git dir while its `post-checkout` hook has not exited 0. */
const POST_CHECKOUT_OWED = "omp-post-checkout-owed";

/**
 * The hooks directory git resolves in `worktreePath` (absolute), or `undefined` when git cannot say.
 *
 * Runs `git` itself because git's own resolution of `--git-path hooks` (includes, `~`, includeIf) is what
 * decides which hooks run, and `vcs` has no such call. No `--path-format=absolute`: git before 2.31 prints
 * that option back as a line. `--git-path` is relative to the cwd, the worktree.
 */
async function resolveHooksDir(worktreePath: string, signal: AbortSignal | undefined): Promise<string | undefined> {
	const result = await ptree.exec(["git", "rev-parse", "--git-path", "hooks"], {
		cwd: worktreePath,
		signal,
		allowNonZero: true,
	});
	if (!result.ok) return undefined;
	const lines = result.stdout.split(/\r?\n/).filter(line => line !== "");
	if (lines.length !== 1) return undefined;
	return path.resolve(worktreePath, lines[0]);
}

/**
 * With `github.prCheckoutHooks` on, a PR worktree is finished only once its `post-checkout` hook has
 * exited 0. A new worktree gets {@link POST_CHECKOUT_OWED} in its git dir; any call that reaches a
 * worktree holding the marker runs the hook, so this must run inside the repo lock. Exit 0 removes the
 * marker; a failure keeps it and warns, so the next `pr_checkout` runs the hook again. A worktree
 * without the marker (made by `/wt`, by hand, or while the setting was off) runs nothing.
 *
 * The hook is skipped, with a warning and the marker removed, for a fork PR and when git places the
 * hooks directory inside the worktree (a relative `core.hooksPath` such as husky's `.husky/_`): the
 * PR controls those files, and hook managers in the repository's own hooks directory (lefthook,
 * pre-commit) read their config from the PR tree, so the agent's checkout must not run them for a
 * fork. The hook cannot be killed once started (`vcs.runPostCheckoutHook` takes no signal): an abort
 * returns at once, but the repo lock stays held until the hook exits. An abort before the hook starts
 * leaves the marker, so the next `pr_checkout` runs it. Two omp processes do not share the lock and may
 * both run the hook.
 */
async function settleOwedHook(options: {
	enabled: boolean;
	worktreePath: string;
	created: boolean;
	isFork: boolean;
	warnings: string[];
	signal: AbortSignal | undefined;
}): Promise<void> {
	const { enabled, worktreePath, created, isFork, warnings, signal } = options;
	if (!enabled) return;
	const repository = vcs.requireGit(worktreePath);
	const marker = path.join(repository.info().gitDir, POST_CHECKOUT_OWED);
	const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));
	let owed: boolean;
	// Whether the marker is on disk, so a failure can promise a retry only when there is one.
	let markerKept: boolean;
	if (created) {
		// The hook runs even when the marker cannot be written: only its retry is lost.
		owed = true;
		markerKept = await Bun.write(marker, "").then(
			() => true,
			error => {
				warnings.push(`post-checkout hook state could not be recorded: ${describe(error)}`);
				return false;
			},
		);
	} else {
		owed = await fs.access(marker).then(
			() => true,
			() => false,
		);
		markerKept = owed;
	}
	// Without a `git` executable no hook can run, and after an abort none should start: the marker stays.
	if (!owed || !$which("git") || signal?.aborted) return;
	const retry = markerKept ? " (will retry on next pr_checkout)" : "";

	const dropMarker = () =>
		fs.rm(marker, { force: true }).catch(error => {
			warnings.push(`post-checkout hook state could not be cleared: ${describe(error)}`);
		});
	const hooksDir = isFork ? undefined : await resolveHooksDir(worktreePath, signal);
	// Git failing to answer says nothing about the PR's hooks: keep the marker so the next call asks again.
	if (!isFork && !hooksDir) {
		warnings.push(`post-checkout hook not run${retry}: git could not resolve the hooks path`);
		return;
	}
	const skipped = isFork
		? "the PR comes from a fork"
		: hooksDir && pathIsWithin(worktreePath, hooksDir)
			? "core.hooksPath is relative or inside the worktree"
			: undefined;
	if (skipped) {
		warnings.push(`post-checkout hook skipped: ${skipped}`);
		await dropMarker();
		return;
	}
	const head = await repository.headSha(signal);
	if (!head) return;
	const failure = await runNewWorktreeHook(worktreePath, head);
	if (failure) {
		warnings.push(`post-checkout hook failed${retry}: ${failure}`);
		return;
	}
	await dropMarker();
}

export interface PrCheckoutOutcome {
	data: GhPrViewData;
	localBranch: string;
	worktreePath: string;
	remoteName: string;
	remoteUrl: string;
	headRefName: string;
	reused: boolean;
	clonedWith?: IsoBackendKind;
	/** Display-ready notes on the post-checkout hook; empty when it ran cleanly or was not asked for. */
	warnings: string[];
}

export async function checkoutPullRequest(
	session: ToolSession,
	signal: AbortSignal | undefined,
	options: PrCheckoutOptions,
): Promise<PrCheckoutOutcome> {
	const { prRef, repo, force } = options;
	if (prRef?.startsWith("-")) {
		throw new ToolError(`invalid PR identifier: ${prRef}. Pass a PR number, URL, or branch name.`);
	}
	const args = ["pr", "view"];
	if (prRef) args.push(prRef);
	appendRepoFlag(args, repo, prRef);
	args.push("--json", GH_PR_CHECKOUT_FIELDS.join(","));

	const data = await github.json<GhPrViewData>(session.cwd, args, signal, {
		repoProvided: Boolean(repo),
	});
	const prNumber = data.number;
	if (typeof prNumber !== "number") {
		throw new ToolError("GitHub CLI did not return a pull request number.");
	}

	const headRefName = requireNonEmpty(data.headRefName, "head branch");
	const headRefOid = requireNonEmpty(data.headRefOid, "head commit");
	const repoRoot = await requireGitRepoRoot(session.cwd, signal);
	const primaryRepoRoot = await requirePrimaryGitRepoRoot(repoRoot, signal);
	const localBranch = `pr-${prNumber}`;
	const worktreePath = getWorktreeDir(`${prNumber}-${hashPath(primaryRepoRoot)}`);

	// Every git mutation against `repoRoot` from here on must run under the
	// per-repo lock. Worktrees of the same primary repo share `.git/config`,
	// `commit-graph` chain, `packed-refs`, and worktree metadata files — git
	// uses O_EXCL lock files for each, with no waiter. Concurrent in-process
	// callers (e.g. parallel `pr_checkout` calls) would otherwise lose lock
	// races and surface "could not lock config file" / "Another git process
	// seems to be running" errors. The gh API call above stays outside the
	// lock so multiple checkouts can fetch PR metadata in parallel.
	return withRepoLock(
		repoRoot,
		async () => {
			const repository = vcs.requireGit(repoRoot);
			const existingWorktrees = await repository.worktrees(signal);
			const existingWorktree = existingWorktrees.find(entry => entry.branch === toLocalBranchRef(localBranch));

			const remote = await ensurePrRemoteWithRepo(repoRoot, data, repository, signal);
			await repository.fetch(
				remote.name,
				`refs/heads/${headRefName}`,
				`refs/remotes/${remote.name}/${headRefName}`,
				PR_FETCH_TIMEOUT_MS,
				signal,
			);

			if (!existingWorktree) {
				await syncCheckoutBranch(
					repository,
					localBranch,
					`refs/remotes/${remote.name}/${headRefName}`,
					headRefOid,
					force,
					signal,
				);
			}

			const configPrefix = `branch.${localBranch}.`;
			await repository.configSet(`${configPrefix}remote`, remote.name, signal);
			await repository.configSet(`${configPrefix}merge`, `refs/heads/${headRefName}`, signal);
			await repository.configSet(`${configPrefix}pushRemote`, remote.name, signal);
			await repository.configSet(`${configPrefix}ompPrHeadRef`, headRefName, signal);
			await repository.configSet(`${configPrefix}ompPrUrl`, data.url ?? "", signal);
			await repository.configSet(
				`${configPrefix}ompPrIsCrossRepository`,
				String(Boolean(data.isCrossRepository)),
				signal,
			);
			await repository.configSet(
				`${configPrefix}ompPrMaintainerCanModify`,
				String(Boolean(data.maintainerCanModify)),
				signal,
			);

			const { resolvedWorktreePath, clonedWith } = await ensureCheckoutWorktree(
				session,
				repository,
				localBranch,
				worktreePath,
				existingWorktrees,
				existingWorktree,
				signal,
			);

			const warnings: string[] = [];
			await settleOwedHook({
				enabled: cfgGithubPrCheckoutHooks.get(session.settings),
				worktreePath: resolvedWorktreePath,
				created: !existingWorktree,
				isFork: Boolean(data.isCrossRepository),
				warnings,
				signal,
			});

			return {
				data,
				localBranch,
				worktreePath: resolvedWorktreePath,
				remoteName: remote.name,
				remoteUrl: remote.url,
				headRefName,
				reused: Boolean(existingWorktree),
				clonedWith,
				warnings,
			};
		},
		signal,
	);
}

export function outcomeToSummary(outcome: PrCheckoutOutcome): GhPrCheckoutSummary {
	return {
		prNumber: typeof outcome.data.number === "number" ? outcome.data.number : undefined,
		url: outcome.data.url ?? undefined,
		branch: outcome.localBranch,
		worktreePath: outcome.worktreePath,
		remote: outcome.remoteName,
		remoteBranch: outcome.headRefName,
		reused: outcome.reused,
		clonedWith: outcome.clonedWith,
	};
}

/** The local branch `pr_checkout` made for `pr` (a number, `#N` or PR URL): `pr-N`, which its worktree holds. */
function prCheckoutBranch(pr: string | string[] | undefined): string | undefined {
	const [ref] = normalizePrIdentifierList(pr);
	if (!ref) return undefined;
	const number = /^#?(\d+)$/.exec(ref)?.[1] ?? parsePullRequestUrl(ref).prNumber;
	return number === undefined ? undefined : `pr-${number}`;
}

export async function executePrPush(
	session: ToolSession,
	params: GithubInput,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GhToolDetails>> {
	const repoRoot = await requireGitRepoRoot(session.cwd, signal);
	const repository = vcs.requireGit(repoRoot);
	const localBranch =
		normalizeOptionalString(params.branch) ??
		prCheckoutBranch(params.pr) ??
		(await requireCurrentGitBranch(repoRoot, signal));
	const refExists = await repository.refExists(toLocalBranchRef(localBranch), signal);
	if (!refExists) {
		throw new ToolError(`local branch ${localBranch} does not exist`);
	}

	const target = await resolvePrBranchPushTarget(repoRoot, localBranch, signal);
	const currentBranch = await repository.currentBranch(signal);
	const sourceRef = currentBranch === localBranch ? "HEAD" : toLocalBranchRef(localBranch);
	const refspec = `${sourceRef}:refs/heads/${target.remoteBranch}`;
	await repository.push(
		{
			forceWithLease: params.forceWithLease,
			refspec,
			remote: target.remoteName,
		},
		signal,
	);

	// A successful push changes what `pr://N` and `pr://N/diff` should show;
	// drop the cached rows so the canonical "push → re-read diff" flow sees
	// fresh data instead of a soft-TTL stale snapshot.
	const pushedPr = parsePullRequestUrl(target.prUrl);
	if (pushedPr.prNumber !== undefined) {
		invalidateAllForNumber(pushedPr.prNumber, pushedPr.repo);
	}

	return buildTextResult(
		formatPrPushResult({
			localBranch,
			remoteName: target.remoteName,
			remoteBranch: target.remoteBranch,
			remoteUrl: target.remoteUrl,
			prUrl: target.prUrl,
			forceWithLease: params.forceWithLease ?? false,
		}),
		target.prUrl,
		{
			branch: localBranch,
			remote: target.remoteName,
			remoteBranch: target.remoteBranch,
		},
	);
}

export async function executePrCreate(
	session: ToolSession,
	params: GithubInput,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GhToolDetails>> {
	const repo = normalizeOptionalString(params.repo);
	const title = normalizeOptionalString(params.title);
	const body = params.body;
	const base = normalizeOptionalString(params.base);
	const head = normalizeOptionalString(params.head);
	const draft = params.draft ?? false;
	const fill = params.fill ?? false;
	const reviewers = normalizePrIdentifierList(params.reviewer);
	const assignees = normalizePrIdentifierList(params.assignee);
	const labels = normalizePrIdentifierList(params.label);

	if (!fill && !title) {
		throw new ToolError("title is required unless fill is true");
	}
	if (fill && (title || body !== undefined)) {
		throw new ToolError("fill is mutually exclusive with title and body");
	}

	const args = ["pr", "create"];
	appendRepoFlag(args, repo);
	if (title) args.push("--title", title);
	if (base) args.push("--base", base);
	if (head) args.push("--head", head);
	if (draft) args.push("--draft");
	if (fill) args.push("--fill");
	for (const reviewer of reviewers) args.push("--reviewer", reviewer);
	for (const assignee of assignees) args.push("--assignee", assignee);
	for (const label of labels) args.push("--label", label);

	let bodyDir: string | undefined;
	try {
		if (!fill) {
			if (body !== undefined && body.length > 0) {
				// Route through a temp file so multi-KB bodies stay clear of any
				// argv-length limits and shell-quoting hazards on uncommon platforms.
				bodyDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-pr-body-"));
				const bodyFile = path.join(bodyDir, "body.md");
				await Bun.write(bodyFile, body);
				args.push("--body-file", bodyFile);
			} else {
				// Avoid gh dropping into an interactive editor when no body is given.
				args.push("--body", "");
			}
		}

		let output: string;
		try {
			output = await github.text(session.cwd, args, signal, {
				repoProvided: Boolean(repo),
			});
		} catch (error) {
			if (
				error instanceof ToolError &&
				head &&
				!head.includes(":") &&
				/Head ref must be a branch|Head sha can't be blank/i.test(error.message)
			) {
				const originHint = await buildCrossForkHeadHint(session.cwd, repo, head, signal);
				if (originHint) {
					throw new ToolError(`${error.message}\n${originHint}`, error.context);
				}
			}
			throw error;
		}
		const url =
			output
				.split("\n")
				.map(line => line.trim())
				.find(line => line.startsWith("https://")) ?? output.trim();
		const parsed = parsePullRequestUrl(url);
		const resolvedRepo = repo ?? parsed.repo;

		let prView: GhPrViewData | undefined;
		if (resolvedRepo && parsed.prNumber !== undefined) {
			try {
				prView = await github.json<GhPrViewData>(
					session.cwd,
					["pr", "view", String(parsed.prNumber), "--repo", resolvedRepo, "--json", GH_PR_CREATE_FIELDS.join(",")],
					signal,
					{ repoProvided: true },
				);
			} catch {
				// Best-effort summary; PR creation already succeeded.
			}
		}

		const text = formatPrCreateResult({
			url,
			prNumber: parsed.prNumber,
			data: prView,
			title,
			base,
			head,
			draft,
		});
		return buildTextResult(text, url || prView?.url);
	} finally {
		if (bodyDir) {
			await fs.rm(bodyDir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

export function formatPrCreateResult(options: {
	url: string;
	prNumber?: number;
	data?: GhPrViewData;
	title?: string;
	base?: string;
	head?: string;
	draft?: boolean;
}): string {
	const number = options.prNumber ?? options.data?.number;
	const headerTitle = options.data?.title ?? options.title ?? "Untitled";
	const header =
		number !== undefined
			? `# Created Pull Request #${number}: ${headerTitle}`
			: `# Created Pull Request: ${headerTitle}`;
	const lines: string[] = [header, ""];
	pushLine(lines, "URL", options.url || options.data?.url);
	pushLine(lines, "State", options.data?.state);
	pushLine(lines, "Draft", options.data?.isDraft ?? options.draft);
	pushLine(lines, "Base", options.data?.baseRefName ?? options.base);
	pushLine(lines, "Head", options.data?.headRefName ?? options.head);
	pushLine(lines, "Author", formatAuthor(options.data?.author));
	pushLine(lines, "Created", options.data?.createdAt);
	pushLine(lines, "Labels", formatLabels(options.data?.labels));

	return lines.join("\n").trim();
}

/** A `head="<owner>:<branch>"` retry hint when `origin` is not the PR's target repository, else undefined. */
async function buildCrossForkHeadHint(
	cwd: string,
	targetRepo: string | undefined,
	head: string,
	signal: AbortSignal | undefined,
): Promise<string | undefined> {
	const origin = await resolveOriginRepo(cwd, signal).catch(() => undefined);
	if (!origin) return undefined;
	const target = targetRepo ?? (await tryResolveCurrentRepoFresh(cwd, signal));
	if (target && githubRepoSlugEquals(target, origin.repo)) return undefined;
	const { slug } = parseRepoRef(origin.repo);
	const owner = slug.split("/")[0];
	return `Hint: 'origin' points to '${slug}'; if '${head}' was pushed to a user-owned fork, retry with head="${owner}:${head}".`;
}

function requireSinglePrIdentifier(value: string | string[] | undefined, op: string): string {
	if (Array.isArray(value)) {
		throw new ToolError(`${op} accepts a single PR identifier, not an array`);
	}
	const pr = requireNonEmpty(value, "pr");
	if (pr.startsWith("-")) {
		throw new ToolError(`${op} pr identifier must not start with '-'`);
	}
	return pr;
}

export async function executePrUpdate(
	session: ToolSession,
	params: GithubInput,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GhToolDetails>> {
	const pr = requireSinglePrIdentifier(params.pr, "pr_update");
	const repo = normalizeOptionalString(params.repo);
	// Blank optional fields are ignored like omitted ones, so an empty `body` never wipes the description.
	const title = normalizeOptionalString(params.title);
	const body = normalizeOptionalString(params.body) ? params.body : undefined;
	const base = normalizeOptionalString(params.base);
	const draft = params.draft;
	const state = params.state;
	const reviewers = normalizePrIdentifierList(params.reviewer);
	const assignees = normalizePrIdentifierList(params.assignee);
	const labels = normalizePrIdentifierList(params.label);

	const hasEdit = Boolean(title || body || base || reviewers.length > 0 || assignees.length > 0 || labels.length > 0);
	if (!hasEdit && draft === undefined && state === undefined) {
		throw new ToolError("pr_update requires at least one field to update");
	}

	const parsedUrl = parsePullRequestUrl(pr);
	if (parsedUrl.repo && repo && !githubRepoSlugEquals(repo, parsedUrl.repo)) {
		throw new ToolError("pr URL repository does not match the provided repo");
	}
	const strippedPr = pr.startsWith("#") ? pr.slice(1) : pr;
	const prNumberArg = parsePositiveDecimalInt(strippedPr);
	let targetNumber = prNumberArg ?? parsedUrl.prNumber;
	let resolvedRepo = parsedUrl.repo ?? repo ?? (await tryResolveCurrentRepoFresh(session.cwd, signal));
	let targetPr = prNumberArg !== undefined ? String(prNumberArg) : pr;

	// Resolve branch identifiers to a canonical PR number before any write so all
	// steps, cache invalidation, and summary lookup target the exact same PR.
	if (targetNumber === undefined) {
		const resolveArgs = ["pr", "view", pr];
		appendRepoFlag(resolveArgs, resolvedRepo, pr);
		resolveArgs.push("--json", "number,url");
		const resolved = await github.json<{ number?: number; url?: string }>(session.cwd, resolveArgs, signal, {
			repoProvided: Boolean(resolvedRepo),
		});
		if (resolved.number === undefined) {
			throw new ToolError(`Could not resolve pull request identifier '${pr}' to a PR number`);
		}
		targetNumber = resolved.number;
		resolvedRepo = parsePullRequestUrl(resolved.url).repo ?? resolvedRepo;
		targetPr = resolved.url ?? String(resolved.number);
	}

	let bodyDir: string | undefined;
	let attemptedWrite = false;
	const completedSteps: string[] = [];
	const runStep = async (label: string, stepArgs: string[]) => {
		attemptedWrite = true;
		try {
			await github.text(session.cwd, stepArgs, signal, { repoProvided: Boolean(resolvedRepo) });
			completedSteps.push(label);
		} catch (error) {
			if (error instanceof ToolError && completedSteps.length > 0) {
				throw new ToolError(`${error.message} (already applied: ${completedSteps.join(", ")})`, error.context);
			}
			throw error;
		}
	};

	try {
		// Prepare body file before any remote mutation so local I/O errors fail cleanly.
		let bodyFile: string | undefined;
		if (body) {
			bodyDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-pr-body-"));
			bodyFile = path.join(bodyDir, "body.md");
			await Bun.write(bodyFile, body);
		}

		// Reopen before edits/ready because `gh pr ready` rejects closed PRs.
		if (state === "open") {
			const reopenArgs = ["pr", "reopen", targetPr];
			appendRepoFlag(reopenArgs, resolvedRepo, targetPr);
			await runStep("reopen", reopenArgs);
		}

		if (hasEdit) {
			const editArgs = ["pr", "edit", targetPr];
			appendRepoFlag(editArgs, resolvedRepo, targetPr);
			if (title) editArgs.push("--title", title);
			if (base) editArgs.push("--base", base);
			if (bodyFile) editArgs.push("--body-file", bodyFile);
			for (const reviewer of reviewers) editArgs.push("--add-reviewer", reviewer);
			for (const assignee of assignees) editArgs.push("--add-assignee", assignee);
			for (const label of labels) editArgs.push("--add-label", label);
			await runStep("edit", editArgs);
		}

		if (draft !== undefined) {
			const readyArgs = ["pr", "ready", targetPr];
			if (draft) readyArgs.push("--undo");
			appendRepoFlag(readyArgs, resolvedRepo, targetPr);
			await runStep(draft ? "draft" : "ready", readyArgs);
		}

		if (state === "closed") {
			const closeArgs = ["pr", "close", targetPr];
			appendRepoFlag(closeArgs, resolvedRepo, targetPr);
			await runStep("close", closeArgs);
		}
	} finally {
		if (bodyDir) {
			await fs.rm(bodyDir, { recursive: true, force: true }).catch(() => {});
		}
		if (attemptedWrite) {
			invalidateAllForNumber(targetNumber, resolvedRepo);
		}
	}

	let prView: GhPrViewData | undefined;
	try {
		const viewArgs = ["pr", "view", targetPr];
		appendRepoFlag(viewArgs, resolvedRepo, targetPr);
		viewArgs.push("--json", GH_PR_CREATE_FIELDS.join(","));
		prView = await github.json<GhPrViewData>(session.cwd, viewArgs, signal, {
			repoProvided: Boolean(resolvedRepo),
		});
	} catch {
		// Best-effort summary; PR update already succeeded.
	}

	const prNumber = prView?.number ?? targetNumber;
	const headerTitle = prView?.title ?? title ?? pr;
	const header = `# Updated Pull Request #${prNumber}: ${headerTitle}`;
	const lines: string[] = [header, ""];
	pushLine(lines, "URL", prView?.url);
	pushLine(lines, "State", prView?.state ?? state?.toUpperCase());
	pushLine(lines, "Draft", prView?.isDraft ?? draft);
	pushLine(lines, "Base", prView?.baseRefName ?? base);
	pushLine(lines, "Head", prView?.headRefName);
	pushLine(lines, "Labels", formatLabels(prView?.labels));
	return buildTextResult(lines.join("\n").trim(), prView?.url);
}
