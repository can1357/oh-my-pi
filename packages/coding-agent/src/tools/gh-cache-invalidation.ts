/**
 * Drop `github-cache` rows touched by `gh`/`glab` issue/PR mutations inside a bash command, before it runs, so the
 * next `issue://`/`pr://` read is fresh. A failed command costs at most one extra fetch; a stale cache would show
 * e.g. OPEN for up to softTtlSec after `gh issue close`, so we deliberately over-invalidate. Plain `git push` calls
 * are handled after a 0 exit, once their destination is resolvable (`invalidateGithubCacheForBashResult`).
 */
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { logger } from "@oh-my-pi/pi-utils";
import { parseGitUrl } from "../extensibility/plugins/git-url";
import { formatRepoRef, parsePositiveDecimalInt } from "./gh-common";
import { invalidateAllForNumber, invalidateAllForRepo, invalidatePullRequestsForRepo } from "./github-cache";
import { isGitlabHostSegment } from "../utils/gitlab";
import { tokenizeShellSegments } from "./shell-tokenize";

function words(list: string): string[] {
	return list.trim().split(/\s+/);
}

/**
 * Flags whose value is the next argv token, so `gh pr edit --milestone 3 14` targets #14, not #3. A few short flags
 * are booleans for *some* subcommands (`-c` for `pr review`); we bias toward value-taking because over-skipping at
 * worst falls back to repo-wide invalidation, while under-skipping invalidates the wrong number.
 */
const GH_VALUE_FLAGS = words(`
	-m --milestone -t --title -b --body -F --body-file --attach -a --assignee --add-assignee --remove-assignee
	-l --label --add-label --remove-label -p --project --add-project --remove-project --parent --add-sub-issue
	--remove-sub-issue --add-blocked-by --add-blocking --remove-blocked-by --remove-blocking --add-reviewer
	--remove-reviewer -B --base -c --comment -r --reason --branch --worktree --branch-repo -n --name --subject
	--match-head-commit --author-email
`);

/** One forge CLI's mutating `<cli> <subject> <subcmd> [<id-or-url>...]` shapes. */
interface ForgeCli {
	command: string;
	/** Per subject: subcommands that change the rendered view, and the item URL (host, project, number). */
	subjects: Record<string, { subcmds: ReadonlySet<string>; url: RegExp }>;
	valueFlags: ReadonlySet<string>;
	/** Positional identifier; group 1 is the number. */
	id: RegExp;
	repoFlag(raw: string): string | undefined;
	urlRepo(host: string, project: string): string;
	/** `gh issue edit 23 34` edits both; glab only acts on the first identifier. */
	allTargets: boolean;
}

function normalizeGlabRepoFlag(raw: string): string | undefined {
	const trimmed = raw
		.trim()
		.replace(/\/+$/, "")
		.replace(/\.git$/, "");
	if (/^https?:\/\//i.test(trimmed)) {
		try {
			const parsed = new URL(trimmed);
			const projectPath = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
			return projectPath ? `${parsed.host.toLowerCase()}/${projectPath}` : undefined;
		} catch {
			return undefined;
		}
	}
	const firstSlash = trimmed.indexOf("/");
	if (firstSlash < 0) return undefined;
	const hostPart = trimmed.slice(0, firstSlash);
	const rest = trimmed.slice(firstSlash + 1);
	return rest.includes("/") && isGitlabHostSegment(hostPart) ? `${hostPart.toLowerCase()}/${rest}` : undefined;
}

const FORGE_CLIS: ForgeCli[] = [
	{
		command: "gh",
		subjects: {
			issue: {
				subcmds: new Set(words("close reopen delete edit comment lock unlock pin unpin transfer develop")),
				url: /^https:\/\/([^/\s]+)\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)(?:[/?#].*)?$/i,
			},
			pr: {
				subcmds: new Set(words("close reopen merge ready edit comment review lock unlock")),
				url: /^https:\/\/([^/\s]+)\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i,
			},
		},
		valueFlags: new Set(GH_VALUE_FLAGS),
		id: /^(\d+)$/,
		repoFlag: raw => raw,
		urlRepo: formatRepoRef,
		allTargets: true,
	},
	{
		command: "glab",
		subjects: {
			mr: {
				subcmds: new Set(words("update note comment close reopen delete merge approve revoke rebase")),
				url: /^https?:\/\/([^/\s]+)\/(.+?)\/-\/merge_requests\/(\d+)(?:[/?#].*)?$/i,
			},
			issue: {
				subcmds: new Set(words("close reopen delete update note")),
				url: /^https?:\/\/([^/\s]+)\/(.+?)\/-\/issues\/(\d+)(?:[/?#].*)?$/i,
			},
		},
		valueFlags: new Set([
			...GH_VALUE_FLAGS.filter(flag => flag !== "-r"),
			...words(`
				-d --description --message --unlabel --reviewer --target-branch -s --source-branch --sha
				--squash-commit-message --merge-commit-message --weight --issue-type
			`),
		]),
		id: /^[!#]?(\d+)$/,
		repoFlag: normalizeGlabRepoFlag,
		urlRepo: (host, project) => `${host.toLowerCase()}/${project}`,
		allTargets: false,
	},
];

/**
 * Invalidate what one shell segment's `cli` mutation touches. With no identifier the CLI acts on the current
 * branch's item, which we cannot resolve synchronously, so the whole repo is dropped.
 */
function invalidateForMutation(cli: ForgeCli, tokens: readonly string[]): void {
	const start = tokens.indexOf(cli.command);
	if (start === -1) return;
	// Inherited repo flags can precede either command word or follow the subcommand.
	let repo: string | undefined;
	let subject: string | undefined;
	let argsStart: number | undefined;
	for (let i = start + 1; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "-R" || token === "--repo") {
			const next = tokens[++i];
			if (next) repo = cli.repoFlag(next);
		} else if (token.startsWith("--repo=")) {
			repo = cli.repoFlag(token.slice("--repo=".length));
		} else if (cli.command === "gh" && token.startsWith("-R")) {
			repo = cli.repoFlag(token.slice(token[2] === "=" ? 3 : 2));
		} else if (subject === undefined) {
			if (!Object.hasOwn(cli.subjects, token)) return;
			subject = token;
		} else if (argsStart === undefined) {
			if (!cli.subjects[subject].subcmds.has(token)) return;
			argsStart = i + 1;
		}
	}
	if (subject === undefined || argsStart === undefined) return;
	const spec = cli.subjects[subject];
	// Scan targets independently: a value-taking flag may be boolean for this subcommand (`gh pr review -c`).
	const targets: { number: number; urlRepo?: string }[] = [];
	for (let i = argsStart; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "-R" || token === "--repo" || cli.valueFlags.has(token)) {
			i++;
		} else if (!token.startsWith("-") && (cli.allTargets || targets.length === 0)) {
			const id = cli.id.exec(token);
			const url = id ? null : spec.url.exec(token);
			const number = parsePositiveDecimalInt(id ? id[1] : url?.[3]);
			if (number !== undefined) targets.push({ number, urlRepo: url ? cli.urlRepo(url[1], url[2]) : undefined });
		}
	}
	// `--repo` applies wherever it sits relative to the identifier; a URL's own repo wins over it.
	if (targets.length === 0) invalidateAllForRepo(repo);
	for (const target of targets) invalidateAllForNumber(target.number, target.urlRepo ?? repo);
}

/** Drop `github-cache` rows for any `gh`/`glab` issue/PR mutation embedded in `command`; no-op otherwise. */
export function invalidateGithubCacheForBashCommand(command: string): void {
	if (!command || (!command.includes("gh") && !command.includes("glab"))) return;
	for (const segment of tokenizeShellSegments(command)) {
		for (const cli of FORGE_CLIS) invalidateForMutation(cli, segment);
	}
}

/** Options of `git push` that consume the next argv token. */
const PUSH_VALUE_FLAGS = new Set(["--receive-pack", "--exec", "-o", "--push-option"]);

/** A redirection word (`2>&1` lexes as `2>`, `>/dev/null`) ends the argv. */
const REDIRECT = /^\d*[<>]/;

/** Repository a `git push` argv sends to, or undefined for dry runs and non-push commands. */
async function pushedRepo(tokens: readonly string[], cwd: string): Promise<string | undefined> {
	if (path.basename(tokens[0]) !== "git") return undefined;
	let i = 1;
	for (; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "-C") cwd = path.resolve(cwd, tokens[++i] ?? "");
		else if (token.startsWith("-C")) cwd = path.resolve(cwd, token.slice(2));
		else if (token !== "--no-pager" && token !== "--paginate") break;
	}
	if (tokens[i] !== "push") return undefined;
	let positional: string | undefined;
	let repoFlag: string | undefined;
	for (i++; i < tokens.length && !REDIRECT.test(tokens[i]); i++) {
		const token = tokens[i];
		if (token === "--dry-run" || /^-[^-]*n/.test(token)) return undefined;
		if (token === "--repo") repoFlag = tokens[++i];
		else if (token.startsWith("--repo=")) repoFlag = token.slice("--repo=".length);
		else if (PUSH_VALUE_FLAGS.has(token)) i++;
		else if (token === "--") {
			positional ??= tokens[i + 1];
			break;
		} else if (!token.startsWith("-")) positional ??= token;
	}
	// Git's precedence: the positional repository wins over `--repo`.
	let remote = positional ?? repoFlag;
	const repository = vcs.git(cwd);
	if (!remote) {
		if (!repository) return undefined;
		const branch = await repository.currentBranch();
		remote =
			(branch && (await repository.configGet(`branch.${branch}.pushRemote`))) ||
			(await repository.configGet("remote.pushDefault")) ||
			(branch && (await repository.configGet(`branch.${branch}.remote`))) ||
			undefined;
		if (!remote) {
			const remotes = await repository.remoteList();
			remote = remotes.length === 1 ? remotes[0] : "origin";
		}
	}
	const url =
		(await repository?.configGet(`remote.${remote}.pushurl`)) ?? (await repository?.remoteUrl(remote)) ?? remote;
	const source = parseGitUrl(url);
	return source ? formatRepoRef(source.host, source.path) : undefined;
}

/**
 * After a bash command exits 0, drop live PR metadata/diff rows for every repository a `git push` in it sent to.
 * Over-invalidates (a push behind `|| true` still clears): a spurious clear costs one refetch, a missed one serves
 * the old head until the TTL.
 */
export async function invalidateGithubCacheForBashResult(
	command: string,
	cwd: string,
	result: { exitCode?: number },
): Promise<void> {
	if (result.exitCode !== 0 || !command.includes("push")) return;
	for (const tokens of tokenizeShellSegments(command)) {
		try {
			const repo = await pushedRepo(tokens, cwd);
			if (repo) invalidatePullRequestsForRepo(repo);
		} catch (err) {
			logger.debug("github cache: push destination lookup failed", { err: String(err) });
		}
	}
}
