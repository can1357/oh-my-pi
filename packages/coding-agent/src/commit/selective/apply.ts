/**
 * Commit a {@link Draft}'s selection in a workspace other agents keep editing.
 *
 * The commit is built in a private index file: HEAD's tree plus one patch per selected path
 * rendering the exact content the draft chose. `commitReconciled` prepares the shared index
 * under its lock before moving HEAD, then installs it only if the guarded HEAD update succeeds.
 * Hooks see the private index; its staged rewrites are included in the reconciliation.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { VcsCommitHookSession, VcsGitRepo, VcsReconciledCommit } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { shortenPath } from "../../utils/render-utils";
import { assertNotColocatedJj, type Draft, type SelectedChange } from "./draft";
import { formatTextPatch } from "./patch";

/** One selected path's patch, also used to diagnose a conflicting HEAD move. */
interface PathPatch {
	path: string;
	patch: string;
}

/** Attempts when HEAD moves between building the private index and committing it. */
const HEAD_RACE_ATTEMPTS = 3;

/** Message and mode of a selective commit. */
export interface CommitRequest {
	/** One-line subject. */
	subject: string;
	/** Body paragraphs or lines; joined with newlines after a blank line. */
	body?: string | readonly string[];
	/** Issue references appended as `Fixes #N` lines (`123`, `"#123"`, `"owner/repo#123"`). */
	fixes?: number | string | ReadonlyArray<number | string>;
	/** Replace HEAD, the commit the draft was made on, with a new message and any selected changes. */
	amend?: boolean;
	/** Skip the `pre-commit` and `commit-msg` hooks, like `git commit --no-verify`. */
	noVerify?: boolean;
	/** Commit even when rewrites of in-scope lines are still held for review, leaving them out of the commit. */
	allowReview?: boolean;
	/** Commit even when nothing is selected, like `git commit --allow-empty`: the new commit has HEAD's tree. */
	allowEmpty?: boolean;
}

/** Result of {@link commitSelection}. */
export interface CommitOutcome {
	sha: string;
	subject: string;
	/** Repo-relative paths the commit changed against `parent` (on amend: everything the amended commit changes). */
	paths: string[];
	/**
	 * First parent of the commit, `null` for a root commit. Without amend this is the HEAD the commit was
	 * placed on, which differs from the draft's HEAD when someone committed meanwhile.
	 */
	parent: string | null;
	/** On amend, the commit that was replaced. */
	amended?: string;
	/** On amend, whether only the message changed because nothing was selected. */
	messageOnly?: boolean;
	/** Staged content kept in the shared index, or warnings publishing the index. */
	indexNotes: string[];
}

/**
 * Commit message with a single-line subject, a blank line, the body, and `Fixes` trailers.
 * @throws when the subject is empty or spans lines.
 */
export function composeMessage(request: CommitRequest): string {
	const subject = request.subject.trim();
	if (!subject) throw new Error("Commit subject is empty.");
	if (subject.includes("\n")) throw new Error("Commit subject must be one line; put details in `body`.");
	const body = (typeof request.body === "string" ? request.body : (request.body ?? []).join("\n")).trim();
	const references = request.fixes === undefined ? [] : Array.isArray(request.fixes) ? request.fixes : [request.fixes];
	const fixes = references.map(reference => `Fixes ${/^\d+$/.test(String(reference)) ? `#${reference}` : reference}`);
	return `${[subject, body, fixes.join("\n")].filter(Boolean).join("\n\n")}\n`;
}

/** Abbreviated commit id, or a stand-in for the unborn HEAD. */
function shortSha(sha: string | null): string {
	return sha?.slice(0, 10) ?? "(no commits yet)";
}

async function patchFor(repo: VcsGitRepo, change: SelectedChange, signal?: AbortSignal): Promise<string> {
	if (change.kind === "text") {
		if (change.after?.mode === "160000") {
			const absolute = path.join(repo.info().repoRoot, change.path);
			const module = vcs.git(absolute);
			const sameRoot = module && (await fs.realpath(module.info().repoRoot)) === (await fs.realpath(absolute));
			if (!sameRoot || `Subproject commit ${await module.headSha()}\n` !== change.after.text) {
				throw new Error(`${change.path}: submodule HEAD changed since the draft; build a new draft.`);
			}
		}
		return formatTextPatch(change.path, change.before, change.after);
	}
	return repo.diffBlobs(
		{
			path: change.path,
			oldId: change.before?.id,
			newId: change.after?.id,
			oldMode: change.before?.mode,
			newMode: change.after?.mode,
		},
		true,
		signal,
	);
}

/**
 * Commit the draft's selection on top of the current HEAD.
 * An empty selection keeps HEAD's tree with `allowEmpty`, or with `amend` when no change awaits review.
 * @throws when a merge, cherry-pick, revert, rebase, or git am is in progress, or the index has
 * unresolved conflicts; when nothing is selected, except as above;
 * on `amend` when the branch has no commit yet or HEAD moved since the draft; when HEAD moved onto
 * changes that conflict with the selection; when a hook fails; when the shared index cannot be prepared;
 * or when the checkout is colocated with Jujutsu.
 */
export async function commitSelection(
	draft: Draft,
	request: CommitRequest,
	context: {
		hookSession?: VcsCommitHookSession;
		signal?: AbortSignal;
	},
): Promise<CommitOutcome> {
	const changes = draft.selection();
	const emptyAmend = request.amend === true && changes.length === 0;
	if (!request.allowReview && !(changes.length === 0 && (request.allowEmpty || emptyAmend))) {
		const details = draft.unreviewedRewriteDetails();
		if (details.length > 0) {
			const describe = (entry: { path: string; actors: string[] }) =>
				entry.actors.length > 0 ? `${entry.path} (rewritten by ${entry.actors.join(", ")})` : entry.path;
			const guides = details
				.map(entry =>
					entry.oneActorInScope
						? `show(${JSON.stringify(entry.path)}), then take(${JSON.stringify(entry.path)}, units) for the lines you want`
						: `show(${JSON.stringify(entry.path)}) and review whose lines those are; take(${JSON.stringify(entry.path)}, units) only for your own lines`,
				)
				.join("; ");
			throw new Error(
				`Refusing to commit: ${details.map(describe).join(", ")} hold rewrites of in-scope lines that are not selected, so committing now would silently drop them. ${guides} — or pass allowReview (allow_review in Python) to commit without them.`,
			);
		}
	}
	if (emptyAmend && !request.allowEmpty && draft.needsReview) {
		throw new Error(
			"Nothing selected, but changes await review; take() what belongs in the amend, or allow an empty selection to change only the message.",
		);
	}
	const allowsNoPatch = emptyAmend || request.allowEmpty;
	if (changes.length === 0 && !allowsNoPatch) {
		if (draft.paths.length > 0) throw new Error("Nothing selected; use take() first.");
		throw new Error(
			draft.skipped.length > 0
				? `Nothing to commit: only ${draft.skipped.join(", ")} changed (submodule or nested repository), which selective commits skip.`
				: `Nothing to commit: ${shortenPath(draft.root)} has no changes against HEAD.`,
		);
	}
	const repo = vcs.requireGit(draft.root);
	await assertNotColocatedJj(draft.root);
	const operation = await repo.operationKind(context.signal);
	if (operation === "unmerged-index") {
		throw new Error("The index has unresolved conflicts; resolve them before using commit().");
	}
	if (operation) {
		throw new Error(
			`A ${operation === "am" ? "git am" : operation} is in progress; finish or abort it before using commit(). Use plain \`git commit\` for commits within that operation.`,
		);
	}
	const gitDir = repo.info().gitDir;
	const message = composeMessage(request);
	const patches: PathPatch[] = [];
	for (const change of changes) {
		const patch = await patchFor(repo, change, context.signal);
		if (patch) patches.push({ path: change.path, patch });
	}
	if (patches.length === 0 && !allowsNoPatch) throw new Error("The selection matches HEAD; nothing to commit.");
	if (request.amend && draft.head === null) throw new Error("Nothing to amend: the branch has no commits yet.");
	const joined = vcs.joinPatches(patches.map(entry => entry.patch));
	const indexPath = path.join(
		gitDir,
		`omp-commit-${draft.id}-${Math.floor(Math.random() * 46656).toString(36)}.index`,
	);
	let committed: VcsReconciledCommit | undefined;
	/** HEAD the commit was built on; on amend, the commit it replaced. */
	let base = draft.head;
	try {
		for (let attempt = 1; committed === undefined; attempt++) {
			context.signal?.throwIfAborted();
			const head = (await repo.headSha(context.signal)) ?? null;
			// An amend replaces exactly the commit the draft named, never one that landed after it.
			if (request.amend && head !== draft.head) {
				throw new Error(
					`HEAD moved from ${shortSha(draft.head)} to ${shortSha(head)} since the draft; build a new draft to amend ${shortSha(head)}.`,
				);
			}
			if (patches.length === 0 && head === null) {
				throw new Error(
					"allowEmpty needs an existing HEAD; make the branch's first commit with plain `git commit`.",
				);
			}
			// Hooks see this index; preserve HEAD's sparse exclusions from the shared index.
			if (head === null) await fs.rm(indexPath, { force: true });
			else await repo.readTreeKeepingSparse(head, indexPath, context.signal);
			try {
				if (patches.length > 0) await repo.applyPatch(joined, { cached: true, indexPath }, context.signal);
			} catch (error) {
				if (head === draft.head) throw error;
				const blocked: string[] = [];
				for (const entry of patches) {
					if (!(await repo.canApplyPatch(entry.patch, { cached: true, indexPath }))) blocked.push(entry.path);
				}
				throw new Error(
					`HEAD moved from ${shortSha(draft.head)} to ${shortSha(head)}, which changed ${blocked.join(", ") || "selected paths"}; build a new draft.`,
				);
			}
			try {
				const commitOptions = {
					indexPath,
					expectedHead: head ?? undefined,
					amend: request.amend ?? false,
					noVerify: request.noVerify ?? false,
					allowEmpty: request.allowEmpty ?? false,
					hookSession: context.hookSession,
				};
				// An empty selection has no patch to reconcile; the private index already holds HEAD's tree.
				committed =
					patches.length > 0
						? await repo.commitReconciled(message, commitOptions, joined, context.signal)
						: { sha: await repo.commitCreate(message, commitOptions, context.signal), indexNotes: [] };
				base = head;
			} catch (error) {
				if (!(vcs.isVcsError(error) && error.code === "HeadMoved") || attempt >= HEAD_RACE_ATTEMPTS) throw error;
			}
		}
	} finally {
		await fs.rm(indexPath, { force: true });
	}
	const { sha, indexNotes } = committed;

	const selected = patches.map(entry => entry.path);
	// The commit exists: the reads below describe it and are not cancelled.
	const details = await repo.commitDetails(sha);
	const subject = details.message.split("\n", 1)[0];
	if (!request.amend) return { sha, subject, paths: selected, parent: base, indexNotes };
	// An amended commit keeps the replaced commit's parents and carries its changes along with this selection.
	const parent = details.parents[0] ?? null;
	const paths =
		parent === null
			? (await repo.lsTree(sha, [])).map(entry => entry.path)
			: await repo.changedFiles({ base: parent, head: sha });
	return { sha, subject, paths, parent, amended: base ?? undefined, messageOnly: patches.length === 0, indexNotes };
}
