/** @jsxImportSource @oh-my-pi/pi-tui */
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { generateGitCommit } from "../commit/conventional/service";
import type { ModelUsageLedger } from "../session/model-usage-journal";
import { type FullscreenShell, withStandaloneShell } from "../ui/apps/fullscreen";
import { GitApp, GitAppModel, presentReviewApp } from "../ui/apps/git";
import { aiStage } from "./git-tui/ai-stage";
import { AvatarLoader } from "./git-tui/avatar";
import type { GitTuiHost } from "./git-tui/model/git-tui";
import { GitModel } from "./git-tui/state";

/** Repository selection for the git command and overlay. */
export interface GitTuiOptions {
	cwd?: string;
	/** Pin the view to one commit (any rev-parse-able revision). */
	revision?: string;
	/** Session the overlay opened on; generated commit messages are journaled there. */
	usageLedger?: Partial<ModelUsageLedger>;
}

async function createHost(options: GitTuiOptions): Promise<GitTuiHost> {
	const cwd = options.cwd ?? process.cwd();
	const repo = vcs.git(cwd);
	const root = repo?.info().repoRoot ?? null;
	if (!root) throw new Error(`Not a git repository: ${cwd}`);
	let pinnedSha: string | undefined;
	if (options.revision) {
		pinnedSha = (await repo?.resolveRef(options.revision)) ?? undefined;
		if (!pinnedSha) throw new Error(`Cannot resolve revision: ${options.revision}`);
	}
	return {
		model: new GitModel(root, { pinnedSha }),
		createAvatarSource: onReady => new AvatarLoader(onReady),
		aiStage,
		generateCommitMessage: request => generateGitCommit({ ...request, usageLedger: options.usageLedger }),
	};
}

/** The git app on `shell` until the user closes it. */
export function presentGitApp(shell: FullscreenShell, host: GitTuiHost): Promise<void> {
	return presentReviewApp(shell, {
		create: screen => new GitAppModel(host, { columns: screen.columns }),
		view: (app, onFocus) => <GitApp app={app} media={() => shell.native()} onFocus={onFocus} />,
	});
}

/** Open repository review on an interactive session's shell; resolves when the user closes it. */
export async function showGitOverlay(shell: FullscreenShell, options: GitTuiOptions = {}): Promise<void> {
	await presentGitApp(shell, await createHost(options));
}

/** Run standalone repository review (`omp git`) until the user quits. */
export async function runGitTui(options: GitTuiOptions = {}): Promise<void> {
	const host = await createHost(options);
	await withStandaloneShell({ title: "omp git" }, shell => presentGitApp(shell, host));
}
