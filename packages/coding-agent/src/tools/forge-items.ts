/**
 * Issues, pull requests and merge requests of a checkout's repository, listed through `gh` or `glab`.
 */
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { ForgeCliError } from "../utils/forge-cli";
import { github } from "../utils/github";
import { resolveDefaultRepoMemoized } from "./gh-common";
import { encodeProjectPath, glabApiPaginated, parseCanonicalGitlabProject } from "./gl-common";
import type { GlIssueApi, GlMrApi } from "./gl-types";
import { resolveDefaultGitlabProjectMemoized } from "./glab-mr";
import { ToolError } from "./tool-errors";

export type ForgeItemFilter = "open" | "all";

export interface ForgeItem {
	/** `mr` is a GitLab merge request, `pr` a GitHub pull request. */
	kind: "pr" | "mr" | "issue";
	number: number;
	title: string;
	state: "open" | "closed" | "merged";
	isDraft: boolean;
	/** Login of the author; absent when the forge names none. */
	author?: string;
	/** ISO 8601 time of the last update. */
	updatedAt: string;
	/** Web page of the item. */
	url: string;
}

export interface ForgeItemList {
	forge: "github" | "gitlab";
	/** `[HOST/]OWNER/REPO` on GitHub, `HOST/GROUP/PROJECT` on GitLab: the form `pr://`, `issue://` and `mr://` take. */
	repo: string;
	/** Newest update first. */
	items: ForgeItem[];
}

export interface ForgeListOptions {
	query?: string;
	state: ForgeItemFilter;
	/** Most items of each kind. */
	limit: number;
}

/** One row of `gh pr list` / `gh issue list`. */
export interface GhListRow {
	number: number;
	title: string;
	state: string;
	/** Pull requests only. */
	isDraft?: boolean;
	author?: { login?: string } | null;
	updatedAt: string;
	url: string;
}

/** `gh pr list` or `gh issue list` of `repo`. */
export function listGithubRows(
	cwd: string,
	repo: string,
	kind: "pr" | "issue",
	options: ForgeListOptions,
	signal?: AbortSignal,
): Promise<GhListRow[]> {
	const args = [kind, "list", "--repo", repo, "--state", options.state, "--limit", String(options.limit)];
	if (options.query) args.push("--search", options.query);
	args.push("--json", `number,title,state,author,updatedAt,url${kind === "pr" ? ",isDraft" : ""}`);
	return github.json<GhListRow[]>(cwd, args, signal);
}

const LIST_TIMEOUT_MS = 60_000;

/**
 * A repository may turn issues or pull requests off, or hide them from the user; the other kind still lists. Matched
 * here on the CLIs' own words, not given a code: a 403 means this only for a list of one kind.
 */
const KIND_UNAVAILABLE = /has disabled |403 Forbidden/;

/** Host of a remote URL, in URL form or as `[user@]host:path`. */
const REMOTE_HOST = /^(?:[\w+]+:\/\/)?(?:[^@/]+@)?([^:/]+)[:/]/;

type ResolvedForge = Pick<ForgeItemList, "forge" | "repo">;

/** The forge and repository of `cwd`'s checkout, which has `remotes`: GitHub when `gh` knows one, else GitLab. */
async function resolveForge(
	repository: VcsGitRepo,
	remotes: readonly string[],
	cwd: string,
	signal: AbortSignal,
): Promise<ResolvedForge> {
	const urls = await Promise.all(remotes.map(name => repository.remoteUrl(name, signal)));
	const remotesKey = JSON.stringify([remotes, urls]);
	const hosts = urls.map(url => (url && REMOTE_HOST.exec(url)?.[1]?.toLowerCase()) || "");
	// A subdomain is the same forge: `ssh.github.com` and `altssh.gitlab.com` serve SSH over port 443.
	const isOn = (forge: string) => hosts.some(host => host === forge || host.endsWith(`.${forge}`));
	const github = async (): Promise<ResolvedForge> => ({
		forge: "github",
		repo: await resolveDefaultRepoMemoized(cwd, signal, remotesKey),
	});
	const gitlab = async (): Promise<ResolvedForge> => ({
		forge: "gitlab",
		repo: await resolveDefaultGitlabProjectMemoized(cwd, signal, remotesKey),
	});

	// On a forge's own host, only its CLI can list the repository or say what is wrong.
	const onGithub = isOn("github.com");
	const onGitlab = isOn("gitlab.com");
	if (onGithub && !onGitlab) return github();
	if (onGitlab && !onGithub) return gitlab();

	// Elsewhere, a CLI that fails for a reason without a code did recognize the remote. A signed-out `glab` did
	// too, but `gh` checks its login before it looks at the remotes.
	let ghFailure: unknown;
	try {
		return await github();
	} catch (err) {
		ghFailure = err;
	}
	try {
		return await gitlab();
	} catch (glabFailure) {
		if (!(glabFailure instanceof ForgeCliError) || glabFailure.code === "signed_out") throw glabFailure;
		if (!(ghFailure instanceof ForgeCliError)) throw ghFailure;
		throw new ForgeCliError(
			`${ghFailure.message}\n${glabFailure.message}`,
			ghFailure.code === "cli_missing" || glabFailure.code === "cli_missing" ? "cli_missing" : "no_repository",
		);
	}
}

function itemState(state: string | undefined): ForgeItem["state"] {
	const lower = state?.toLowerCase();
	return lower === "merged" || lower === "closed" ? lower : "open";
}

async function listGithubItems(
	cwd: string,
	repo: string,
	kind: "pr" | "issue",
	options: ForgeListOptions,
	signal: AbortSignal,
): Promise<ForgeItem[]> {
	const rows = await listGithubRows(cwd, repo, kind, options, signal);
	return rows.map(row => ({
		kind,
		number: row.number,
		title: row.title,
		state: itemState(row.state),
		isDraft: row.isDraft === true,
		author: row.author?.login || undefined,
		updatedAt: row.updatedAt,
		url: row.url,
	}));
}

async function listGitlabItems(
	cwd: string,
	repo: string,
	kind: "mr" | "issue",
	options: ForgeListOptions,
	signal: AbortSignal,
): Promise<ForgeItem[]> {
	const { host, path } = parseCanonicalGitlabProject(repo);
	const rows = await glabApiPaginated<GlMrApi & GlIssueApi>(
		cwd,
		host,
		`projects/${encodeProjectPath(path)}/${kind === "mr" ? "merge_requests" : "issues"}`,
		{
			state: options.state === "open" ? "opened" : "all",
			search: options.query,
			order_by: "updated_at",
			sort: "desc",
		},
		Math.ceil(options.limit / 100),
		signal,
	);
	const items: ForgeItem[] = [];
	for (const row of rows) {
		if (items.length === options.limit) break;
		// The API types make every field optional; an item nobody can open is no item.
		if (row.iid === undefined || !row.web_url) continue;
		items.push({
			kind,
			number: row.iid,
			title: row.title ?? "",
			state: itemState(row.state),
			isDraft: row.draft === true || row.work_in_progress === true,
			author: row.author?.username,
			updatedAt: row.updated_at ?? "",
			url: row.web_url,
		});
	}
	return items;
}

/**
 * The issues and pull (or merge) requests of `cwd`'s repository, newest update first.
 * @throws ForgeCliError when there is no repository to list, or its CLI is missing or signed out.
 */
export async function listForgeItems(cwd: string, options: ForgeListOptions): Promise<ForgeItemList> {
	const signal = AbortSignal.timeout(LIST_TIMEOUT_MS);
	const repository = vcs.git(cwd);
	const remotes = (await repository?.remoteList(signal)) ?? [];
	if (!repository || !remotes.length) {
		throw new ForgeCliError("The session directory has no Git repository with a remote.", "no_repository");
	}
	try {
		const { forge, repo } = await resolveForge(repository, remotes, cwd, signal);
		const settled = await Promise.allSettled(
			forge === "github"
				? [listGithubItems(cwd, repo, "pr", options, signal), listGithubItems(cwd, repo, "issue", options, signal)]
				: [listGitlabItems(cwd, repo, "mr", options, signal), listGitlabItems(cwd, repo, "issue", options, signal)],
		);
		const failures = settled.flatMap(result => (result.status === "rejected" ? [result.reason] : []));
		const failure =
			failures.length === settled.length
				? failures[0]
				: failures.find(reason => !KIND_UNAVAILABLE.test(errorMessage(reason)));
		if (failure) throw failure;
		const listed = settled.flatMap(result => (result.status === "fulfilled" ? result.value : []));
		// `gh` drops its own state filter when the query names a state, such as `is:closed`.
		const items = options.state === "open" ? listed.filter(item => item.state === "open") : listed;
		return { forge, repo, items: items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) };
	} catch (err) {
		if (signal.aborted) {
			throw new ToolError(`Listing issues and pull requests took longer than ${LIST_TIMEOUT_MS / 1000} seconds.`);
		}
		throw err;
	}
}
