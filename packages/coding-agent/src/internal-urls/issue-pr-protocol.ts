/**
 * Protocol handlers for `issue://` and `pr://`.
 *
 * Both single-item reads route through the SQLite-backed `github-cache`,
 * sharing rendered markdown across sessions. Root and repo-scoped reads
 * (`issue://`, `pr://owner/repo`) issue a live `gh issue list` / `gh pr list`
 * for browsing.
 *
 * URL shapes:
 * - `issue://` / `pr://` — list recent items in the caller's default repo.
 * - `issue://owner/repo` / `pr://owner/repo` — list recent items for that repo.
 * - `issue://123` / `pr://123` — single item in the caller's default repo.
 * - `issue://owner/repo/123` / `pr://owner/repo/123` — fully qualified single
 *   item.
 * - `pr://ghe.example.com/owner/repo/123` — same, on a GitHub Enterprise host;
 *   any shape above may carry a `<host>/` prefix. A host with no dot (`ghe`) is
 *   recognized only in this numbered form.
 * - `issue://owner/repo/123?comments=0` — single item, comments suppressed.
 * - `issue://owner/repo?state=closed&limit=20` — list options pass through to
 *   `gh`.
 * - `pr://owner/repo/123/diff/2?at=<fetchedAt>` — that cached diff generation,
 *   not whatever the live row is after a background refresh.
 */
import issueDoc from "../prompts/internal-urls/issue.md" with { type: "text" };
import issueReferenceDoc from "../prompts/internal-urls/issue-reference.md" with { type: "text" };
import {
	formatRepoRef,
	getOrFetchIssue,
	getOrFetchPr,
	getOrFetchPrDiff,
	getPinnedPrDiff,
	githubIssueJsonWithStateReasonFallback,
	parsePositiveDecimalInt,
	resolveDefaultRepoMemoized,
} from "../tools/gh";
import {
	canonicalGhHost,
	defaultGhHost,
	GITHUB_REPO_SEGMENT_PATTERN,
	githubRepoSlugEquals,
	parseRepoRef,
} from "../tools/gh-common";
import { type CacheStatus, formatFreshnessNote } from "../tools/github-cache";
import { github } from "../utils/github";
import {
	type ForgeTarget,
	forgeNameEnd,
	forgeNames,
	renderDiffFamilyResource,
	resolveCwd,
	splitInternalUrlSegments,
} from "./forge-diff";
import type { InternalResource, InternalUrl, ProtocolHandler, ResolveContext, SchemeSpec } from "./types";

type Scheme = "issue" | "pr";

interface ParsedSingle {
	kind: "single";
	repo?: string;
	number: number;
	comments: boolean;
}

interface ParsedPrDiff {
	kind: "pr-diff";
	repo?: string;
	number: number;
	/**
	 * `list` → enumerate changed files.
	 * `all`  → full unified diff.
	 * `slice`→ single file's diff section (1-indexed `index`).
	 */
	mode: "list" | "all" | "slice";
	index?: number;
	/** Cache generation (`?at=`). When set, resolution must not read the live row. */
	fetchedAt?: number;
}

interface ParsedList {
	kind: "list";
	repo?: string;
	state: "open" | "closed" | "merged" | "all";
	limit: number;
	author: string | undefined;
	label: string | undefined;
}

export type ParsedPrUrl = ParsedSingle | ParsedList | ParsedPrDiff;

const LIST_LIMIT_DEFAULT = 30;
const LIST_LIMIT_MAX = 100;
const LIST_PARAMS = ["state", "limit", "author", "label"];

function listNarrowingHint(scheme: Scheme): string {
	return `Narrow with ?state=, ?author=, or ?label=, or raise ?limit= (max ${LIST_LIMIT_MAX}); for a complete enumeration run \`gh ${scheme} list --limit <N>\` from bash.`;
}

function parseListOptions(url: InternalUrl, scheme: Scheme, repo: string | undefined): ParsedList {
	// Reject unknown keys: `?page=2` / `?offset=100` silently returned the first
	// page again, indistinguishable from a real next page.
	for (const key of url.searchParams.keys()) {
		if (LIST_PARAMS.includes(key)) continue;
		const pagination =
			key === "page" || key === "offset" || key === "cursor"
				? ` ${scheme}:// lists do not paginate. ${listNarrowingHint(scheme)}`
				: "";
		throw new Error(
			`Unsupported ${scheme}:// list parameter '${key}'. Supported: ${LIST_PARAMS.join(", ")}.${pagination}`,
		);
	}
	const stateRaw = url.searchParams.get("state");
	const allowedStates: ParsedList["state"][] =
		scheme === "pr" ? ["open", "closed", "merged", "all"] : ["open", "closed", "all"];
	if (stateRaw !== null && !(allowedStates as string[]).includes(stateRaw)) {
		// Reject instead of silently falling back to "open": a typo'd state
		// would otherwise return the open list, indistinguishable from "no
		// matches for the requested state".
		throw new Error(`Invalid ${scheme}:// list state '${stateRaw}'. Expected one of: ${allowedStates.join(", ")}.`);
	}
	const state = (stateRaw ?? "open") as ParsedList["state"];

	const limitRaw = url.searchParams.get("limit");
	let limit = LIST_LIMIT_DEFAULT;
	if (limitRaw !== null) {
		const parsed = parsePositiveDecimalInt(limitRaw);
		if (parsed === undefined) {
			throw new Error(
				`Invalid ${scheme}:// list limit '${limitRaw}'. Expected a positive integer (max ${LIST_LIMIT_MAX}).`,
			);
		}
		limit = Math.min(parsed, LIST_LIMIT_MAX);
	}
	return {
		kind: "list",
		repo,
		state,
		limit,
		author: url.searchParams.get("author") ?? undefined,
		label: url.searchParams.get("label") ?? undefined,
	};
}

const REPO_HOST_PATTERN = /^[A-Za-z0-9.-]+(?::\d+)?$/;

/** `[HOST/]OWNER/REPO`; an encoded slash in any part would make the joined ref name another repository. */
function repoFromSegments(scheme: Scheme, host: string | undefined, owner: string, name: string): string {
	if (
		(host !== undefined && !REPO_HOST_PATTERN.test(host)) ||
		!GITHUB_REPO_SEGMENT_PATTERN.test(owner) ||
		!GITHUB_REPO_SEGMENT_PATTERN.test(name)
	) {
		throw new Error(`Invalid ${scheme}:// URL: malformed repository`);
	}
	return formatRepoRef(host, `${owner}/${name}`);
}

function parseUrl(url: InternalUrl, scheme: Scheme): ParsedPrUrl {
	let host = url.rawHost || url.hostname;
	let parts = splitInternalUrlSegments(url, scheme);

	// Detect a leading `<host>/` prefix. A dotted first segment can only be a
	// host, because GitHub owner names are alphanumeric-plus-hyphen, so dotted
	// hosts work with every shape below. A single-label host (`ghe`,
	// `localhost`) is only recognizable from the item number's position, so it
	// is accepted in the numbered form alone — `<host>/<owner>/<repo>` with no
	// number is indistinguishable from `<owner>/<repo>/<bad-number>`, and
	// keeping the latter's error beats guessing.
	let repoHost: string | undefined;
	const dottedHost = host.includes(".");
	if (dottedHost && parts.length < 2) {
		throw new Error(
			`Invalid ${scheme}:// URL. Expected ${scheme}://<host>/<owner>/<repo> or ${scheme}://<host>/<owner>/<repo>/<number>`,
		);
	}
	const hostPrefixed = dottedHost
		? parts.length >= 2
		: parsePositiveDecimalInt(host) === undefined &&
			parts.length >= 3 &&
			parsePositiveDecimalInt(parts[2]) !== undefined;
	if (hostPrefixed) {
		repoHost = host;
		host = parts[0] ?? "";
		parts = parts.slice(1);
	}

	// Shapes (each optionally prefixed with an enterprise `<host>/`):
	//   scheme://                    → list default repo
	//   scheme://N                   → single item, default repo
	//   scheme://owner/repo          → list specific repo
	//   scheme://owner/repo/N        → single item, specific repo
	//   pr://N/diff[/<sub>]          → diff family, default repo
	//   pr://owner/repo/N/diff[/<sub>] → diff family, specific repo
	let repo: string | undefined;
	let numberPart: string | undefined;
	let diffParts: string[] = [];

	if (!host && parts.length === 0) {
		return parseListOptions(url, scheme, undefined);
	}
	if (host && parts.length === 0) {
		// scheme://N (numeric) or scheme://owner (host-only, no repo segment)
		numberPart = host;
	} else if (parts[0] === "diff" && parsePositiveDecimalInt(host) !== undefined) {
		// <scheme>://N/diff[/<sub>] — short form with diff suffix. Restrict this
		// ambiguity to numeric hosts so `<scheme>://owner/diff` remains the valid
		// repo-scoped listing for a repository named `diff`. `issue://` falls
		// through to the `scheme === "issue"` branch below for the "issues have
		// no diff" rejection rather than being misparsed as repo `<N>/diff`.
		numberPart = host;
		diffParts = parts;
	} else if (host && parts.length === 1) {
		// scheme://owner/repo  → list
		repo = repoFromSegments(scheme, repoHost, host, parts[0]!);
		return parseListOptions(url, scheme, repo);
	} else if (host && parts.length >= 2) {
		// scheme://owner/repo/N[/diff[/<sub>]]
		repo = repoFromSegments(scheme, repoHost, host, parts[0]!);
		numberPart = parts[1];
		diffParts = parts.slice(2);
	} else {
		throw new Error(
			`Invalid ${scheme}:// URL. Expected ${scheme}://, ${scheme}://<number>, ${scheme}://<owner>/<repo>, or ${scheme}://<owner>/<repo>/<number>`,
		);
	}

	// Reject unrecognized trailing segments before parsing the number so
	// shapes like `issue://owner/repo/foo/bar` surface as "Invalid URL"
	// rather than the misleading "Invalid number: foo".
	if (diffParts.length > 0) {
		if (scheme === "issue") {
			throw new Error(
				`Invalid issue:// URL. Issue views do not have a diff; use pr://<owner>/<repo>/<n>/diff for pull requests.`,
			);
		}
		if (diffParts[0] !== "diff" || diffParts.length > 2) {
			throw new Error(
				`Invalid pr:// URL. Expected pr://<n>, pr://<n>/diff, pr://<n>/diff/all, or pr://<n>/diff/<i>`,
			);
		}
	}

	const num = parsePositiveDecimalInt(numberPart);
	if (num === undefined) {
		throw new Error(`Invalid ${scheme}:// number: ${numberPart ?? "(missing)"}`);
	}

	if (diffParts.length === 0) {
		const commentsParam = url.searchParams.get("comments");
		const comments =
			commentsParam === null ? true : !(commentsParam === "0" || commentsParam.toLowerCase() === "false");
		return { kind: "single", repo, number: num, comments };
	}

	// diffParts has already been validated above; scheme is `pr`.
	const fetchedAt = parsePinnedDiffGeneration(url);
	if (diffParts.length === 1) {
		return { kind: "pr-diff", repo, number: num, mode: "list", fetchedAt };
	}
	const sub = diffParts[1] ?? "";
	if (sub === "all") {
		return { kind: "pr-diff", repo, number: num, mode: "all", fetchedAt };
	}
	const idx = parsePositiveDecimalInt(sub);
	if (idx === undefined) {
		throw new Error(`Invalid pr:// diff sub-path '${sub}'. Use 'all' or a 1-indexed file number.`);
	}
	return { kind: "pr-diff", repo, number: num, mode: "slice", index: idx, fetchedAt };
}

export function parsePrUrl(url: InternalUrl): ParsedPrUrl {
	return parseUrl(url, "pr");
}

function parsePinnedDiffGeneration(url: InternalUrl): number | undefined {
	const raw = url.searchParams.get("at");
	if (raw === null) return undefined;
	const parsed = parsePositiveDecimalInt(raw);
	if (parsed === undefined) {
		throw new Error(`Invalid pr:// diff snapshot '${raw}'. Expected a positive integer cache generation.`);
	}
	return parsed;
}

function diffSnapshotQuery(fetchedAt: number | undefined): string {
	return fetchedAt === undefined ? "" : `?at=${fetchedAt}`;
}

/** `repo` with its host as `gh` and as the URL spells it, and without when `gh` takes it for a repository without one. */
function repoSpellings(repo: string | undefined): string[] {
	if (!repo) return [""];
	const { host = defaultGhHost(), slug } = parseRepoRef(repo);
	const asked = canonicalGhHost(host);
	const full = [formatRepoRef(asked, slug), formatRepoRef(host.toLowerCase(), slug)];
	return asked === canonicalGhHost(defaultGhHost()) ? [slug, ...full] : full;
}

function forgeTarget(parsed: ParsedPrUrl): ForgeTarget {
	return parsed.kind === "list" ? {} : parsed;
}

/**
 * The names of what `parsed` shows in `repos`. A single item has them in both schemes: GitHub numbers issues and PRs in
 * one sequence, and `issue://<N>` opens PR N too.
 */
function namesIn(scheme: Scheme, repos: readonly string[], parsed: ParsedPrUrl): string[] {
	const names = forgeNames(scheme, repos, forgeTarget(parsed));
	if (parsed.kind !== "single") return names;
	return [...names, ...forgeNames(scheme === "issue" ? "pr" : "issue", repos, forgeTarget(parsed))];
}

function openedNames(url: InternalUrl, scheme: Scheme): string[] {
	const parsed = parseUrl(url, scheme);
	return namesIn(scheme, repoSpellings(parsed.repo), parsed);
}

/** The names with the default repository spelled out, or left out when the URL names that one or it is not known. */
async function otherNames(
	url: InternalUrl,
	scheme: Scheme,
	context: ResolveContext | undefined,
): Promise<string[] | undefined> {
	const parsed = parseUrl(url, scheme);
	let repo: string | undefined;
	try {
		repo = await resolveDefaultRepoMemoized(resolveCwd(context), context?.signal);
	} catch {
		// No proof that a URL without a repository opens nothing: `issue://<N>` then opens the one `GH_REPO` names.
		if (!parsed.repo) return undefined;
	}
	if (parsed.repo && repo && !githubRepoSlugEquals(parsed.repo, repo)) return [];
	return namesIn(scheme, repoSpellings(parsed.repo ? undefined : repo), parsed);
}

/** A URL that names its repository can only gain the names without one. */
function possibleNames(url: InternalUrl, scheme: Scheme): string[] | undefined {
	const parsed = parseUrl(url, scheme);
	return parsed.repo ? namesIn(scheme, [""], parsed) : undefined;
}

async function resolveListRepo(
	scheme: Scheme,
	parsedRepo: string | undefined,
	cwd: string,
	signal?: AbortSignal,
): Promise<string> {
	if (parsedRepo) return parsedRepo;
	try {
		return await resolveDefaultRepoMemoized(cwd, signal);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(
			`${scheme}:// could not resolve a default repo from the current session: ${message}\nUse ${scheme}://<owner>/<repo> instead.`,
		);
	}
}

interface IssueListItem {
	number?: number;
	title?: string;
	state?: string;
	stateReason?: string | null;
	author?: { login?: string } | null;
	labels?: Array<{ name?: string }>;
	createdAt?: string;
	updatedAt?: string;
	url?: string;
}

interface PrListItem extends IssueListItem {
	isDraft?: boolean;
	baseRefName?: string;
	headRefName?: string;
}

function formatListItem(scheme: Scheme, repo: string, item: IssueListItem | PrListItem): string {
	const number = item.number ?? "?";
	const title = item.title ?? "(no title)";
	const state = item.state?.toLowerCase() ?? "?";
	const author = item.author?.login ?? "?";
	const updated = item.updatedAt ?? item.createdAt ?? "";
	const draftSuffix = scheme === "pr" && (item as PrListItem).isDraft ? " [draft]" : "";
	const labels = (item.labels ?? [])
		.map(l => l.name)
		.filter(Boolean)
		.join(", ");
	const labelSuffix = labels ? `  labels: ${labels}` : "";
	const itemUrl = number === "?" ? `${scheme}://${repo}` : `${scheme}://${repo}/${number}`;
	return `- [${state}${draftSuffix}] #${number}  @${author}  ${updated}\n    ${title}${labelSuffix}\n    ${itemUrl}`;
}

async function fetchAndRenderList(
	scheme: Scheme,
	options: ParsedList,
	url: InternalUrl,
	context: ResolveContext | undefined,
): Promise<InternalResource> {
	const cwd = resolveCwd(context, options.repo);
	const repo = await resolveListRepo(scheme, options.repo, cwd, context?.signal);
	const fields =
		scheme === "issue"
			? ["number", "title", "state", "author", "labels", "createdAt", "updatedAt", "url"]
			: [
					"number",
					"title",
					"state",
					"isDraft",
					"author",
					"baseRefName",
					"headRefName",
					"labels",
					"createdAt",
					"updatedAt",
					"url",
				];
	const args = [
		scheme,
		"list",
		"--repo",
		repo,
		"--state",
		options.state,
		"--limit",
		// One extra row tells whether the list was cut at the limit.
		String(options.limit + 1),
		"--json",
		fields.join(","),
	];
	if (options.author) args.push("--author", options.author);
	if (options.label) args.push("--label", options.label);

	const fetched =
		scheme === "issue"
			? await githubIssueJsonWithStateReasonFallback<Array<IssueListItem>>(cwd, args, context?.signal, {
					repoProvided: true,
				})
			: await github.json<Array<PrListItem>>(cwd, args, context?.signal, {
					repoProvided: true,
				});
	const hasMore = fetched.length > options.limit;
	const items = hasMore ? fetched.slice(0, options.limit) : fetched;
	const header =
		scheme === "issue"
			? `# Issues in ${repo} (${options.state}, up to ${options.limit})`
			: `# Pull Requests in ${repo} (${options.state}, up to ${options.limit})`;
	const body =
		items.length === 0 ? "_No matches._" : items.map(item => formatListItem(scheme, repo, item)).join("\n\n");
	const moreNote = hasMore ? `More than ${options.limit} matches; list truncated. ${listNarrowingHint(scheme)}\n` : "";
	const footer = `\n\n---\n${moreNote}Read a specific item: \`${scheme}://${repo}/<N>\` (or \`${scheme}://<N>\` for the current repo).`;
	const rendered = `${header}\n\n${body}${footer}`;

	return {
		url: url.href,
		content: rendered,
		contentType: "text/markdown",
		size: Buffer.byteLength(rendered, "utf-8"),
		notes: [`Live listing for ${repo}`],
	};
}

interface BuildSingleArgs {
	url: InternalUrl;
	scheme: Scheme;
	parsed: ParsedSingle;
	rendered: string;
	status: CacheStatus;
	fetchedAt: number;
	/** Resolved repo (post short-form expansion) — used for the PR-only diff hint. */
	repo?: string;
}

function buildSingleResource({
	url,
	scheme,
	parsed,
	rendered,
	status,
	fetchedAt,
	repo,
}: BuildSingleArgs): InternalResource {
	const notes: string[] = [formatFreshnessNote(status, fetchedAt)];
	if (!parsed.comments) notes.push("Comments disabled");
	if (scheme === "pr") {
		const repoSegment = repo ?? parsed.repo;
		const diffUrl = repoSegment ? `pr://${repoSegment}/${parsed.number}/diff` : `pr://${parsed.number}/diff`;
		notes.push(`Diff: ${diffUrl}`);
	}
	const content =
		status === "stale"
			? `> WARNING: Live GitHub refresh failed; this ${scheme} content is cached and may be stale.\n\n${rendered}`
			: rendered;
	return {
		url: url.href,
		content,
		contentType: "text/markdown",
		size: Buffer.byteLength(content, "utf-8"),
		notes,
	};
}

function loadPinnedPrDiff(repo: string, number: number, fetchedAt: number, settings: ResolveContext["settings"]) {
	const pinned = getPinnedPrDiff({ repo, number, fetchedAt, settings });
	if (!pinned) {
		throw new Error(
			`pr://${repo}/${number}/diff?at=${fetchedAt} is not available: the pinned snapshot expired, the GitHub cache is disabled, or it was saved under another GitHub account. Run /review again.`,
		);
	}
	return pinned;
}

async function fetchAndRenderPrDiff(
	url: InternalUrl,
	parsed: ParsedPrDiff,
	context: ResolveContext | undefined,
): Promise<InternalResource> {
	const cwd = resolveCwd(context, parsed.repo);
	let repo = parsed.repo;
	if (!repo) {
		try {
			repo = await resolveDefaultRepoMemoized(cwd, context?.signal);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			throw new Error(
				`pr://${parsed.number}/diff could not resolve a default repo from the current session: ${message}\nUse pr://<owner>/<repo>/${parsed.number}/diff.`,
			);
		}
	}
	const lookup =
		parsed.fetchedAt === undefined
			? await getOrFetchPrDiff({
					cwd,
					repo,
					number: parsed.number,
					signal: context?.signal,
					settings: context?.settings,
				})
			: loadPinnedPrDiff(repo, parsed.number, parsed.fetchedAt, context?.settings);
	return renderDiffFamilyResource(url, parsed.mode, parsed.index, lookup, {
		baseUrl: `pr://${repo}/${parsed.number}`,
		heading: `Pull Request Diff: ${repo}#${parsed.number}`,
		noun: "PR",
		query: diffSnapshotQuery(parsed.fetchedAt),
	});
}

/**
 * Handler for `issue://` URLs.
 */
export class IssueProtocolHandler implements ProtocolHandler {
	readonly scheme = "issue";
	readonly spec: SchemeSpec = { backing: "remote", selectors: "lines", immutable: true };

	openedNames(url: InternalUrl): string[] {
		return openedNames(url, "issue");
	}

	otherNames(url: InternalUrl, context?: ResolveContext): Promise<string[] | undefined> {
		return otherNames(url, "issue", context);
	}

	readonly otherNamesEnd = (url: InternalUrl) => forgeNameEnd(forgeTarget(parseUrl(url, "issue")));

	readonly possibleNames = (url: InternalUrl) => possibleNames(url, "issue");

	/** Advertised when `gh` is on PATH; the entry documents `pr://` too. */
	promptDoc(): string | undefined {
		return github.available() ? issueDoc.trim() : undefined;
	}

	promptReference(): string | undefined {
		return github.available() ? issueReferenceDoc.trim() : undefined;
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		if (context?.signal?.aborted) {
			throw new Error("aborted");
		}
		const parsed = parseUrl(url, "issue");
		if (parsed.kind === "list") {
			try {
				return await fetchAndRenderList("issue", parsed, url, context);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				throw new Error(`issue:// listing failed: ${message}`);
			}
		}
		// parseUrl already rejects `issue://.../diff`; this guard is a belt-and-
		// suspenders catch in case the union grows.
		if (parsed.kind !== "single") {
			throw new Error(`Invalid issue:// URL: unexpected variant '${parsed.kind}'`);
		}
		try {
			const lookup = await getOrFetchIssue({
				cwd: resolveCwd(context, parsed.repo),
				repo: parsed.repo,
				issue: String(parsed.number),
				includeComments: parsed.comments,
				signal: context?.signal,
				settings: context?.settings,
			});
			return buildSingleResource({
				url,
				scheme: "issue",
				parsed,
				rendered: lookup.rendered,
				status: lookup.status,
				fetchedAt: lookup.fetchedAt,
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			throw new Error(`issue:// resolution failed: ${message}`);
		}
	}
}

/**
 * Handler for `pr://` URLs.
 */
export class PrProtocolHandler implements ProtocolHandler {
	readonly scheme = "pr";
	readonly spec: SchemeSpec = { backing: "remote", selectors: "lines", immutable: true };

	openedNames(url: InternalUrl): string[] {
		return openedNames(url, "pr");
	}

	otherNames(url: InternalUrl, context?: ResolveContext): Promise<string[] | undefined> {
		return otherNames(url, "pr", context);
	}

	readonly otherNamesEnd = (url: InternalUrl) => forgeNameEnd(forgeTarget(parseUrl(url, "pr")));

	readonly possibleNames = (url: InternalUrl) => possibleNames(url, "pr");

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		if (context?.signal?.aborted) {
			throw new Error("aborted");
		}
		const parsed = parseUrl(url, "pr");
		if (parsed.kind === "list") {
			try {
				return await fetchAndRenderList("pr", parsed, url, context);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				throw new Error(`pr:// listing failed: ${message}`);
			}
		}
		if (parsed.kind === "pr-diff") {
			try {
				return await fetchAndRenderPrDiff(url, parsed, context);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				throw new Error(`pr:// diff resolution failed: ${message}`);
			}
		}
		const cwd = resolveCwd(context, parsed.repo);
		let repo = parsed.repo;
		if (!repo) {
			try {
				repo = await resolveDefaultRepoMemoized(cwd, context?.signal);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				throw new Error(
					`pr://${parsed.number} could not resolve a default repo from the current session: ${message}\nUse pr://<owner>/<repo>/${parsed.number}.`,
				);
			}
		}
		try {
			const lookup = await getOrFetchPr({
				cwd,
				repo,
				number: parsed.number,
				includeComments: parsed.comments,
				signal: context?.signal,
				settings: context?.settings,
			});
			return buildSingleResource({
				url,
				scheme: "pr",
				parsed,
				rendered: lookup.rendered,
				status: lookup.status,
				fetchedAt: lookup.fetchedAt,
				repo,
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			throw new Error(`pr:// resolution failed: ${message}`);
		}
	}
}
