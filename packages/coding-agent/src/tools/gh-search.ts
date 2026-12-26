import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { github } from "../utils/github";
import type { ToolSession } from ".";
import type { GhToolDetails } from "./details/github";
import {
	buildTextResult,
	formatAuthor,
	formatLabels,
	normalizeOptionalString,
	normalizeText,
	parseRepoRef,
	requireNonEmpty,
	tryResolveCurrentRepo,
} from "./gh-common";
import { pushLine } from "./gh-format";
import { formatShortSha } from "./gh-format";
import type {
	GhApiLabel,
	GhApiSearchCodeItem,
	GhApiSearchCommitItem,
	GhApiSearchIssueItem,
	GhApiSearchRepoItem,
	GhApiSearchResponse,
	GhApiUser,
	GhLabel,
	GhSearchCodeResult,
	GhSearchCodeTextMatch,
	GhSearchCommitResult,
	GhSearchRepoResult,
	GhSearchResult,
	GhUser,
	GithubInput,
} from "./gh-types";
import { ToolError } from "./tool-errors";

export const SEARCH_LIMIT_DEFAULT = 10;
export const SEARCH_LIMIT_MAX = 50;
export const FILE_PREVIEW_LIMIT = 50;

export function resolveSearchLimit(value: number | undefined): number {
	if (value === undefined) {
		return SEARCH_LIMIT_DEFAULT;
	}

	if (!Number.isFinite(value) || value <= 0) {
		throw new ToolError("limit must be a positive number");
	}

	return Math.min(Math.floor(value), SEARCH_LIMIT_MAX);
}

const RELATIVE_DURATION_PATTERN = /^(\d+)\s*(m|h|d|w|mo|y)$/i;
export const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const FIXED_UNIT_MS: Record<string, number> = {
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
	w: 7 * 86_400_000,
};

/**
 * The instant a relative duration (`7d`, `3mo`, `1y`) reaches back to from `now`, or `undefined` when `trimmed` is
 * not one; months and years step the calendar, shorter units subtract fixed milliseconds. GitHub and GitLab search
 * format the result their own way.
 */
export function relativeDurationBound(trimmed: string, now: Date): Date | undefined {
	const relMatch = RELATIVE_DURATION_PATTERN.exec(trimmed);
	if (!relMatch) return undefined;
	const count = Number(relMatch[1]);
	const unit = relMatch[2]!.toLowerCase();
	const fixedMs = FIXED_UNIT_MS[unit];
	if (fixedMs !== undefined) return new Date(now.getTime() - count * fixedMs);
	const bound = new Date(now);
	if (unit === "mo") {
		bound.setUTCMonth(bound.getUTCMonth() - count);
	} else {
		bound.setUTCFullYear(bound.getUTCFullYear() - count);
	}
	return bound;
}

/** Leave other formats to the caller, but reject dates that roll into another month. */
export function isSearchDateOnly(trimmed: string): boolean {
	if (!ISO_DATE_PATTERN.test(trimmed)) return false;
	const date = new Date(trimmed);
	if (Number.isNaN(date.getTime()) || !date.toISOString().startsWith(trimmed)) {
		throw new ToolError(`Invalid calendar date: ${trimmed}`);
	}
	return true;
}

/**
 * Resolve a search date bound to a GitHub-search-compatible literal. Returns
 * either a `YYYY-MM-DD` date (relative durations and date-only inputs) or a
 * full ISO 8601 datetime string (datetime inputs), so the caller can drop it
 * straight into a qualifier like `created:>=<value>`.
 */
export function parseSearchDateBound(raw: string, now: Date = new Date()): string {
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new ToolError("date bound must not be empty");
	}

	const relativeBound = relativeDurationBound(trimmed, now);
	if (relativeBound) {
		return relativeBound.toISOString().slice(0, 10);
	}

	if (isSearchDateOnly(trimmed)) {
		return trimmed;
	}

	const parsedMs = Date.parse(trimmed);
	if (!Number.isNaN(parsedMs)) {
		// GitHub search qualifiers accept seconds precision only
		// (`YYYY-MM-DDTHH:MM:SSZ`); strip the milliseconds toISOString emits.
		return new Date(parsedMs).toISOString().replace(/\.\d{3}Z$/, "Z");
	}

	throw new ToolError(
		`invalid date bound: ${raw}. Expected a relative duration like "3d", "12h", "2w", an ISO date "YYYY-MM-DD", or an ISO datetime.`,
	);
}

/**
 * Build the GitHub-search qualifier (e.g. `created:>=2026-05-09`) for the
 * provided bounds, or `undefined` if neither bound is set.
 */
export function buildSearchDateQualifier(
	field: string,
	since: string | undefined,
	until: string | undefined,
	now?: Date,
): string | undefined {
	const sinceVal = since ? parseSearchDateBound(since, now) : undefined;
	const untilVal = until ? parseSearchDateBound(until, now) : undefined;
	if (sinceVal && untilVal) {
		return `${field}:${sinceVal}..${untilVal}`;
	}
	if (sinceVal) {
		return `${field}:>=${sinceVal}`;
	}
	if (untilVal) {
		return `${field}:<=${untilVal}`;
	}
	return undefined;
}

export function resolveSearchDateField(
	command: "issues" | "prs" | "commits" | "repos",
	requested: "created" | "updated" | undefined,
): string {
	if (command === "commits") {
		return "committer-date";
	}
	const dateField = requested ?? "created";
	if (command === "repos" && dateField === "updated") {
		return "pushed";
	}
	return dateField;
}

export function composeSearchQuery(parts: ReadonlyArray<string | undefined>): string {
	const cleaned: string[] = [];
	for (const part of parts) {
		const trimmed = part?.trim();
		if (trimmed) cleaned.push(trimmed);
	}
	if (cleaned.length === 0) {
		throw new ToolError("query is required (or pass since/until to filter by date)");
	}
	return cleaned.join(" ");
}

export function buildGhApiSearchArgs(
	endpoint: "issues" | "code" | "commits" | "repositories",
	query: string,
	limit: number,
	options?: { host?: string; extraHeaders?: ReadonlyArray<string> },
): string[] {
	const args = ["api"];
	if (options?.host) args.push("--hostname", options.host);
	args.push("-X", "GET", `/search/${endpoint}`, "-f", `q=${query}`, "-F", `per_page=${limit}`);
	for (const header of options?.extraHeaders ?? []) {
		args.push("-H", header);
	}
	return args;
}

/** Enterprise API roots prefix the path with `/api/v3`, so match the tail. */
const REPOSITORY_API_URL_PATTERN = /\/repos\/([^/]+\/[^/]+)$/;

export function repoFromRepositoryUrl(value: string | undefined): string | undefined {
	return value ? (REPOSITORY_API_URL_PATTERN.exec(value)?.[1] ?? undefined) : undefined;
}

export function apiUserToGhUser(user: GhApiUser | null | undefined): GhUser | undefined {
	if (!user) return undefined;
	const login = user.login ?? undefined;
	const name = user.name ?? undefined;
	if (login === undefined && name === undefined) return undefined;
	return { login, name };
}

export function apiLabelsToGhLabels(labels: GhApiLabel[] | undefined): GhLabel[] {
	return labels?.map(label => ({ name: label.name })) ?? [];
}

export function apiIssueToSearchResult(item: GhApiSearchIssueItem): GhSearchResult {
	const merged = Boolean(item.pull_request?.merged_at);
	return {
		author: apiUserToGhUser(item.user) ?? null,
		createdAt: item.created_at,
		labels: apiLabelsToGhLabels(item.labels),
		number: item.number,
		repository: { nameWithOwner: repoFromRepositoryUrl(item.repository_url) },
		state: merged ? "merged" : item.state,
		title: item.title,
		updatedAt: item.updated_at,
		url: item.html_url,
	};
}

export function apiCodeToSearchResult(item: GhApiSearchCodeItem): GhSearchCodeResult {
	return {
		path: item.path,
		repository: { nameWithOwner: item.repository?.full_name },
		sha: item.sha,
		textMatches: item.text_matches?.map(({ fragment, property, matches }) => ({ fragment, property, matches })),
		url: item.html_url,
	};
}

export function apiCommitToSearchResult(item: GhApiSearchCommitItem): GhSearchCommitResult {
	return {
		author: apiUserToGhUser(item.author) ?? null,
		commit: item.commit
			? {
					author: item.commit.author ?? null,
					committer: item.commit.committer ?? null,
					message: item.commit.message,
				}
			: null,
		committer: apiUserToGhUser(item.committer) ?? null,
		id: item.node_id,
		repository: { nameWithOwner: item.repository?.full_name },
		sha: item.sha,
		url: item.html_url,
	};
}

export function apiRepoToSearchResult(item: GhApiSearchRepoItem): GhSearchRepoResult {
	return {
		createdAt: item.created_at,
		description: item.description,
		forksCount: item.forks_count,
		fullName: item.full_name,
		isArchived: item.archived,
		isFork: item.fork,
		isPrivate: item.private,
		language: item.language,
		openIssuesCount: item.open_issues_count,
		owner: apiUserToGhUser(item.owner) ?? null,
		stargazersCount: item.stargazers_count,
		updatedAt: item.updated_at,
		url: item.html_url,
		visibility: item.visibility ?? null,
	};
}

/**
 * Matches search-query qualifiers that already scope to a repository, org, or
 * user. When present, callers should avoid layering a default `repo:<current>`
 * on top — the user has already expressed an explicit scope.
 *
 * Only the leading `repo:`/`org:`/`user:`/`owner:` token is treated as a
 * scope marker; arbitrary substrings (e.g. inside quoted text) are ignored.
 */
export const REPO_SCOPE_QUALIFIER_PATTERN = /(?:^|\s)-?(?:repo|org|user|owner):\S/i;

/**
 * Resolve the effective `repo:` scope for a search op. Returns the explicit
 * `repo` when set, `undefined` when the query already carries a scoping
 * qualifier, and otherwise the current checkout's `owner/repo` via
 * `resolveDefaultRepoMemoized`. Resolution failures (no git/gh context, no
 * configured remote) silently fall back to `undefined` so the search proceeds
 * across all of GitHub instead of throwing.
 */
export async function resolveSearchRepoScope(
	cwd: string,
	repo: string | undefined,
	query: string | undefined,
	signal: AbortSignal | undefined,
): Promise<string | undefined> {
	if (repo) return repo;
	if (query && REPO_SCOPE_QUALIFIER_PATTERN.test(query)) return undefined;
	return tryResolveCurrentRepo(cwd, signal);
}

/** Whether `query` already carries an unquoted, non-negated `repo:<slug>` token (slugs compare case-insensitively). */
function hasUnquotedPositiveRepoQualifier(query: string, slug: string): boolean {
	const target = `repo:${slug.toLowerCase()}`;
	return query
		.replaceAll(/"(?:\\.|[^"\\])*"/g, " ")
		.split(/\s+/)
		.some(token => token.toLowerCase() === target);
}

/**
 * Split a resolved scope into the `repo:` qualifier and the host to search.
 * GitHub's search qualifiers take a bare `owner/repo`, so an enterprise host
 * has to travel as a separate `--hostname` instead of inside the query. A query
 * that already names the same repo keeps only the host so the qualifier is not doubled.
 */
function searchScope(repo: string | undefined, query: string): { qualifier?: string; host?: string } {
	if (!repo) return {};
	const ref = parseRepoRef(repo);
	if (hasUnquotedPositiveRepoQualifier(query, ref.slug)) return { host: ref.host };
	return { qualifier: `repo:${ref.slug}`, host: ref.host };
}

export function formatSearchResults(
	kind: "issues" | "pull requests",
	query: string,
	repo: string | undefined,
	items: GhSearchResult[],
): string {
	const lines: string[] = [`# GitHub ${kind} search`, "", `Query: ${query}`];
	pushLine(lines, "Repository", repo);
	pushLine(lines, "Results", items.length);

	if (items.length === 0) {
		lines.push("");
		lines.push(`No ${kind} found.`);
		return lines.join("\n").trim();
	}

	for (const item of items) {
		lines.push("");
		lines.push(`- #${item.number ?? "?"} ${item.title ?? "Untitled"}`);
		pushLine(lines, "  Repo", item.repository?.nameWithOwner);
		pushLine(lines, "  State", item.state);
		pushLine(lines, "  Author", formatAuthor(item.author));
		pushLine(lines, "  Labels", formatLabels(item.labels));
		pushLine(lines, "  Created", item.createdAt);
		pushLine(lines, "  Updated", item.updatedAt);
		pushLine(lines, "  URL", item.url);
	}

	return lines.join("\n").trim();
}

/** The fragment line holding the first reported match, falling back to the first non-blank fragment line. */
function extractCodeMatchLine(match: GhSearchCodeTextMatch | undefined): string | undefined {
	const fragment = match?.fragment;
	if (!fragment) return undefined;
	const start = match.matches?.[0]?.indices?.[0];
	if (typeof start === "number" && start >= 0 && start <= fragment.length) {
		const lineStart = start === 0 ? 0 : fragment.lastIndexOf("\n", start - 1) + 1;
		const rawEnd = fragment.indexOf("\n", start);
		const matchedLine = normalizeText(fragment.slice(lineStart, rawEnd === -1 ? fragment.length : rawEnd));
		if (matchedLine) return matchedLine;
	}
	return normalizeText(fragment)
		.split("\n")
		.find(line => line.trim().length > 0);
}

const SEARCH_CODE_OR_PATTERN = /(?:^|\s)OR(?:\s|$)/;
const SEARCH_CODE_SINGLE_QUOTE_PATTERN = /(?:^|\s)'[^']+'(?:\s|$)/;

export function formatSearchCodeResults(query: string, repo: string | undefined, items: GhSearchCodeResult[]): string {
	const lines: string[] = [`# GitHub code search`, "", `Query: ${query}`];
	pushLine(lines, "Repository", repo);
	pushLine(lines, "Results", items.length);

	if (items.length === 0) {
		lines.push("");
		lines.push("No code matches found.");
		if (SEARCH_CODE_OR_PATTERN.test(query) || SEARCH_CODE_SINGLE_QUOTE_PATTERN.test(query)) {
			lines.push(
				"Note: GitHub REST /search/code treats OR as a literal word (run separate queries) and requires double quotes for phrases.",
			);
		}
		return lines.join("\n").trim();
	}

	for (const item of items) {
		lines.push("");
		lines.push(`- ${item.path ?? "(unknown path)"}`);
		pushLine(lines, "  Repo", item.repository?.nameWithOwner);
		pushLine(lines, "  Blob SHA", formatShortSha(item.sha));
		pushLine(lines, "  URL", item.url);
		pushLine(lines, "  Match", extractCodeMatchLine(item.textMatches?.find(match => match.fragment)));
	}

	return lines.join("\n").trim();
}

export function formatSearchCommitMessage(message: string | undefined): string | undefined {
	if (!message) return undefined;
	const firstLine = normalizeText(message).split("\n", 1)[0];
	return firstLine || undefined;
}

export function formatSearchCommitsResults(
	query: string,
	repo: string | undefined,
	items: GhSearchCommitResult[],
): string {
	const lines: string[] = [`# GitHub commits search`, "", `Query: ${query}`];
	pushLine(lines, "Repository", repo);
	pushLine(lines, "Results", items.length);

	if (items.length === 0) {
		lines.push("");
		lines.push("No commits found.");
		return lines.join("\n").trim();
	}

	for (const item of items) {
		lines.push("");
		const sha = formatShortSha(item.sha) ?? "(unknown sha)";
		const subject = formatSearchCommitMessage(item.commit?.message) ?? "(no commit message)";
		lines.push(`- ${sha} ${subject}`);
		pushLine(lines, "  Repo", item.repository?.nameWithOwner);
		pushLine(lines, "  Author", formatAuthor(item.author) ?? item.commit?.author?.name);
		pushLine(lines, "  Date", item.commit?.author?.date ?? item.commit?.committer?.date);
		pushLine(lines, "  URL", item.url);
	}

	return lines.join("\n").trim();
}

export function formatSearchReposResults(query: string, items: GhSearchRepoResult[]): string {
	const lines: string[] = [`# GitHub repositories search`, "", `Query: ${query}`];
	pushLine(lines, "Results", items.length);

	if (items.length === 0) {
		lines.push("");
		lines.push("No repositories found.");
		return lines.join("\n").trim();
	}

	for (const item of items) {
		lines.push("");
		lines.push(`- ${item.fullName ?? "(unknown repository)"}`);
		const description = normalizeText(item.description).split("\n", 1)[0];
		if (description) {
			pushLine(lines, "  Description", description);
		}
		pushLine(lines, "  Language", item.language ?? undefined);
		pushLine(lines, "  Stars", item.stargazersCount);
		pushLine(lines, "  Forks", item.forksCount);
		pushLine(lines, "  Open issues", item.openIssuesCount);
		pushLine(lines, "  Visibility", item.visibility ?? undefined);
		pushLine(lines, "  Archived", item.isArchived);
		pushLine(lines, "  Fork", item.isFork);
		pushLine(lines, "  Updated", item.updatedAt);
		pushLine(lines, "  URL", item.url);
	}

	return lines.join("\n").trim();
}

/** The limit, display query (with its date qualifier), repo and repo scope a dated issue/PR/commit search runs with. */
async function resolveDatedSearch(
	session: ToolSession,
	params: GithubInput,
	command: "issues" | "prs" | "commits",
	signal: AbortSignal | undefined,
): Promise<{
	limit: number;
	displayQuery: string;
	repo: string | undefined;
	scope: { qualifier?: string; host?: string };
}> {
	const limit = resolveSearchLimit(params.limit);
	const dateField = resolveSearchDateField(command, params.dateField);
	const dateQualifier = buildSearchDateQualifier(dateField, params.since, params.until);
	const displayQuery = composeSearchQuery([params.query, dateQualifier]);
	const repo = await resolveSearchRepoScope(session.cwd, normalizeOptionalString(params.repo), displayQuery, signal);
	return { limit, displayQuery, repo, scope: searchScope(repo, displayQuery) };
}

/** Issue and pull request search share GitHub's `search/issues` endpoint, split by the `is:` qualifier. */
async function searchIssuesOrPrs(
	session: ToolSession,
	params: GithubInput,
	signal: AbortSignal | undefined,
	command: "issues" | "prs",
): Promise<AgentToolResult<GhToolDetails>> {
	const { limit, displayQuery, repo, scope } = await resolveDatedSearch(session, params, command, signal);
	const apiQuery = composeSearchQuery([displayQuery, scope.qualifier, command === "issues" ? "is:issue" : "is:pr"]);
	const args = buildGhApiSearchArgs("issues", apiQuery, limit, { host: scope.host });

	const response = await github.json<GhApiSearchResponse<GhApiSearchIssueItem>>(session.cwd, args, signal);
	const items = (response.items ?? []).map(apiIssueToSearchResult);
	const kind = command === "issues" ? "issues" : "pull requests";
	return buildTextResult(formatSearchResults(kind, displayQuery, repo, items), undefined, undefined, {
		useless: items.length === 0,
	});
}

export async function executeSearchIssues(
	session: ToolSession,
	params: GithubInput,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GhToolDetails>> {
	return searchIssuesOrPrs(session, params, signal, "issues");
}

export async function executeSearchPrs(
	session: ToolSession,
	params: GithubInput,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GhToolDetails>> {
	return searchIssuesOrPrs(session, params, signal, "prs");
}

export async function executeSearchCode(
	session: ToolSession,
	params: GithubInput,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GhToolDetails>> {
	const query = requireNonEmpty(params.query, "query");
	const since = normalizeOptionalString(params.since);
	const until = normalizeOptionalString(params.until);
	if (since !== undefined || until !== undefined) {
		throw new ToolError("search_code does not support since/until; GitHub code search has no date qualifier.");
	}
	const limit = resolveSearchLimit(params.limit);
	const repo = await resolveSearchRepoScope(session.cwd, normalizeOptionalString(params.repo), query, signal);
	const scope = searchScope(repo, query);
	const apiQuery = composeSearchQuery([query, scope.qualifier]);
	const args = buildGhApiSearchArgs("code", apiQuery, limit, {
		host: scope.host,
		extraHeaders: ["Accept: application/vnd.github.text-match+json"],
	});

	const response = await github.json<GhApiSearchResponse<GhApiSearchCodeItem>>(session.cwd, args, signal);
	const items = (response.items ?? []).map(apiCodeToSearchResult);
	return buildTextResult(formatSearchCodeResults(query, repo, items), undefined, undefined, {
		useless: items.length === 0,
	});
}

export async function executeSearchCommits(
	session: ToolSession,
	params: GithubInput,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GhToolDetails>> {
	const { limit, displayQuery, repo, scope } = await resolveDatedSearch(session, params, "commits", signal);
	const apiQuery = composeSearchQuery([displayQuery, scope.qualifier]);
	const args = buildGhApiSearchArgs("commits", apiQuery, limit, { host: scope.host });

	const response = await github.json<GhApiSearchResponse<GhApiSearchCommitItem>>(session.cwd, args, signal);
	const items = (response.items ?? []).map(apiCommitToSearchResult);
	return buildTextResult(formatSearchCommitsResults(displayQuery, repo, items), undefined, undefined, {
		useless: items.length === 0,
	});
}

export async function executeSearchRepos(
	session: ToolSession,
	params: GithubInput,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GhToolDetails>> {
	const limit = resolveSearchLimit(params.limit);
	const dateField = resolveSearchDateField("repos", params.dateField);
	const dateQualifier = buildSearchDateQualifier(dateField, params.since, params.until);
	const query = composeSearchQuery([params.query, dateQualifier]);
	const args = buildGhApiSearchArgs("repositories", query, limit);

	const response = await github.json<GhApiSearchResponse<GhApiSearchRepoItem>>(session.cwd, args, signal);
	const items = (response.items ?? []).map(apiRepoToSearchResult);
	return buildTextResult(formatSearchReposResults(query, items), undefined, undefined, {
		useless: items.length === 0,
	});
}
