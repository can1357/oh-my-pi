import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { replaceTabs, truncateToWidth } from "../../../../utils/text-width";
import { shortenPath, TRUNCATE_LENGTHS } from "../../../../utils/render-utils";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import { findScopedSettings } from "../../../../config/settings";
import type { CustomCommand, CustomCommandAPI } from "../../../../extensibility/custom-commands/types";
import type { HookCommandContext } from "../../../../extensibility/hooks/types";
import { searchSelect } from "../../../../extensibility/extensions/search-select";
import { parsePrUrl } from "../../../../internal-urls/issue-pr-protocol";
import { parseMrUrl } from "../../../../internal-urls/mr-protocol";
import { parseInternalUrl } from "../../../../internal-urls/parse";
import reviewCustomRequestTemplate from "../../../../prompts/review-custom-request.md" with { type: "text" };
import reviewHeadlessRequestTemplate from "../../../../prompts/review-headless-request.md" with { type: "text" };
import * as gh from "../../../../tools/gh";
import { ghApiHostArgs, parseRepoRef } from "../../../../tools/gh-common";
import * as glab from "../../../../tools/glab-mr";
import { resolveToCwd } from "../../../../tools/path-utils";
import { listDirectChildRepos } from "../../../../utils/active-repo-context";
import { github } from "../../../../utils/github";
import { gitlab } from "../../../../utils/gitlab";
import { buildReviewPrompt } from "./prompt";
import {
	createResolvedReviewTarget,
	getReviewTargetIssue,
	LOCAL_REVIEW_CHOICES,
	type LocalReviewKind,
	type ResolvedReviewTarget,
	readUncommittedReviewTarget,
	resolveLocalReviewTarget,
	reviewRepository,
} from "./target";

/** `/review [<dir>] [<ref> | #N | !N] [instructions]` after resolution. */
export interface ReviewRequest {
	/** Leading `<dir>` when given, else the session cwd. */
	cwd: string;
	prRef: ReviewPrRef | undefined;
	extraInstructions: string;
}

/** A GitHub pull request or GitLab merge request to review. */
export interface ReviewPrRef {
	forge: "github" | "gitlab";
	/** GitHub `[HOST/]OWNER/REPO`, or GitLab `<host>/<namespace…>/<project>`. */
	repo: string;
	/** PR number or MR iid. */
	number: number;
	raw: string;
	kind: "github-url" | "pr-url" | "github-ref" | "gitlab-url" | "mr-url";
}

/** A diff the reviewer can target: a detected PR/MR or one local diff kind. */
export type ReviewTargetChoice =
	| { label: string; kind: "pr"; ref: ReviewPrRef }
	| { label: string; kind: LocalReviewKind };

export type ReviewChoice = ReviewTargetChoice | { label: string; kind: "custom" };

const REVIEW_CONTEXT_PR_LIMIT = 3;
const PICK_PR_CHOICE_LABEL = "4. Review a specific PR/MR";
/** Open PRs/MRs fetched per picker page. */
const PR_PICKER_PAGE_SIZE = 50;
/** GitHub search serves no results past the first 1000. */
const GITHUB_SEARCH_RESULT_CAP = 1000;
const REPO_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]+$/;
const GITHUB_REF_PATTERN = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d*)$/;
/** `#N` (GitHub PR) or `!N` (GitLab MR) in the review checkout's repository. */
const CHANGE_NUMBER_PATTERN = /^([#!])([1-9]\d*)$/;
/** `.`, `..`, `~` (alone or followed by a separator), an absolute path, or a drive path. */
const DIR_ARG_PATTERN = /^(?:\.{1,2}(?:[\\/]|$)|~(?:[\\/]|$)|[\\/]|[A-Za-z]:[\\/])/;
const PR_REF_TEXT_PATTERN =
	/https:\/\/github\.com\/[^\s<>"']+|pr:\/\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[^\s<>"']+|https:\/\/[^\s<>"'/]+\/[^\s<>"']*\/-\/merge_requests\/[^\s<>"']+|mr:\/\/[^\s<>"']+/g;

function stripTrailingPrRefPunctuation(text: string): string {
	return text.replace(/[.,)\]>]+$/g, "");
}

function isValidRepoSegment(segment: string | undefined): segment is string {
	return segment !== undefined && REPO_SEGMENT_PATTERN.test(segment);
}

function parsePositivePrNumber(value: string | undefined): number | undefined {
	if (value === undefined || !/^[1-9]\d*$/.test(value)) return undefined;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function parseGithubPrUrl(text: string): ReviewPrRef | undefined {
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" || url.hostname !== "github.com") return undefined;
	const parts = url.pathname.split("/").filter(Boolean);
	if (parts.length < 4 || parts[2] !== "pull") return undefined;
	const [owner, repo, , numberPart] = parts;
	if (!isValidRepoSegment(owner) || !isValidRepoSegment(repo)) return undefined;
	const number = parsePositivePrNumber(numberPart);
	if (number === undefined) return undefined;
	return { forge: "github", repo: `${owner}/${repo}`, number, raw: text, kind: "github-url" };
}

interface ShortPrRef {
	kind: "short-pr-url";
	number: number;
	raw: string;
}

type ParsedReviewRef = ReviewPrRef | ShortPrRef;

function isValidPrRepo(repo: string, rawHost: string): boolean {
	const parts = repo.split("/");
	if (parts.length === 2) return parts.every(isValidRepoSegment);
	if (parts.length === 3) return parts[0] === rawHost && parts.every(isValidRepoSegment);
	return false;
}

/** `pr://[host/][owner/repo/]<N>[/diff…]`; short `pr://<N>` carries no repo and resolves against the checkout. */
function parsePrScheme(text: string): ParsedReviewRef | undefined {
	if (!text.startsWith("pr://")) return undefined;
	try {
		const url = parseInternalUrl(text);
		const parsed = parsePrUrl(url);
		if (parsed.kind === "list") return undefined;
		if (!parsed.repo) return { kind: "short-pr-url", number: parsed.number, raw: text };
		if (!isValidPrRepo(parsed.repo, url.rawHost)) return undefined;
		return { forge: "github", repo: parsed.repo, number: parsed.number, raw: text, kind: "pr-url" };
	} catch {
		return undefined;
	}
}

/** GitHub `owner/repo#N` shorthand. */
function parseGithubRef(text: string): ReviewPrRef | undefined {
	const match = GITHUB_REF_PATTERN.exec(text);
	if (!match) return undefined;
	const [, owner, repo, numberPart] = match;
	const number = parsePositivePrNumber(numberPart);
	if (number === undefined) return undefined;
	return { forge: "github", repo: `${owner}/${repo}`, number, raw: text, kind: "github-ref" };
}

/** `https://<host>/<group…>/<project>/-/merge_requests/<iid>[/…]` */
function parseGitlabMrUrl(text: string): ReviewPrRef | undefined {
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:") return undefined;
	const parts = url.pathname.split("/").filter(Boolean);
	const dash = parts.indexOf("-");
	if (dash < 0 || parts[dash + 1] !== "merge_requests") return undefined;
	const repo = glab.parseGitlabProjectWebUrl(`${url.origin}/${parts.slice(0, dash).join("/")}`);
	const number = parsePositivePrNumber(parts[dash + 2]);
	if (!repo || number === undefined) return undefined;
	return { forge: "gitlab", repo, number, raw: text, kind: "gitlab-url" };
}

/** Fully qualified `mr://<host>/<group…>/<project>/<iid>/diff[/…]`; the short `mr://<iid>/…` form names no project. */
function parseMrSchemeRef(text: string): ReviewPrRef | undefined {
	if (!text.startsWith("mr://")) return undefined;
	try {
		const parsed = parseMrUrl(parseInternalUrl(text));
		if (parsed.kind === "list" || !parsed.project) return undefined;
		return { forge: "gitlab", repo: parsed.project, number: parsed.iid, raw: text, kind: "mr-url" };
	} catch {
		return undefined;
	}
}

function parseReviewTarget(text: string): ParsedReviewRef | undefined {
	const candidate = stripTrailingPrRefPunctuation(text);
	return (
		parseGithubPrUrl(candidate) ??
		parsePrScheme(candidate) ??
		parseGithubRef(candidate) ??
		parseGitlabMrUrl(candidate) ??
		parseMrSchemeRef(candidate)
	);
}

export function parseReviewPrRef(text: string): ReviewPrRef | undefined {
	const parsed = parseReviewTarget(text);
	return parsed?.kind === "short-pr-url" ? undefined : parsed;
}

/** `PR owner/repo#N` for GitHub, `MR host/group/project!N` for GitLab. */
export function formatReviewRefLabel(ref: ReviewPrRef): string {
	return ref.forge === "gitlab" ? `MR ${ref.repo}!${ref.number}` : `PR ${ref.repo}#${ref.number}`;
}

/**
 * A leading path that is an existing directory names the checkout; any other
 * leading path (`./src/auth.ts …`) stays instruction text. Only the next
 * argument may be a `#N`/`!N` number or `owner/repo#N`, so prose citing a
 * related PR keeps its meaning; full URLs and `pr://`/`mr://` (including
 * repo-less `pr://N[/diff…]`) still match anywhere. Throws when a number or
 * short `pr://N` cannot be resolved against the checkout's repository.
 */
export async function resolveReviewRequest(args: string[], sessionCwd: string): Promise<ReviewRequest> {
	const rest = [...args];
	let cwd = sessionCwd;
	if (rest[0] !== undefined && DIR_ARG_PATTERN.test(rest[0])) {
		const dir = resolveToCwd(rest[0], sessionCwd);
		const stat = await fs.promises.stat(dir).catch(() => undefined);
		if (stat?.isDirectory()) {
			cwd = dir;
			rest.shift();
		}
	}
	let prRef: ReviewPrRef | undefined;
	const numberMatch = rest[0] !== undefined ? CHANGE_NUMBER_PATTERN.exec(rest[0]) : null;
	const number = numberMatch ? parsePositivePrNumber(numberMatch[2]) : undefined;
	if (numberMatch && number !== undefined) {
		rest.shift();
		prRef = await resolveCheckoutRef(cwd, numberMatch[0], async () =>
			numberMatch[1] === "!"
				? mrNumberRef(await glab.resolveDefaultGitlabProjectMemoized(cwd), number)
				: prNumberRef(await gh.resolveDefaultRepoMemoized(cwd), number),
		);
	} else {
		// `owner/repo#N` counts only first; URL and scheme refs (including short `pr://N`) count anywhere.
		for (let i = 0; i < rest.length; i++) {
			const parsed = parseReviewTarget(rest[i]!);
			if (!parsed || (i > 0 && parsed.kind === "github-ref")) continue;
			rest.splice(i, 1);
			prRef =
				parsed.kind === "short-pr-url"
					? await resolveCheckoutRef(cwd, `pr://${parsed.number}`, async () => ({
							...prNumberRef(await gh.resolveDefaultRepoMemoized(cwd), parsed.number),
							raw: parsed.raw,
						}))
					: parsed;
			break;
		}
	}
	return { cwd, prRef, extraInstructions: rest.join(" ") };
}

async function resolveCheckoutRef(
	cwd: string,
	label: string,
	resolve: () => Promise<ReviewPrRef>,
): Promise<ReviewPrRef> {
	try {
		return await resolve();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Cannot resolve ${label} in ${pickerText(shortenPath(cwd))}: ${message}`);
	}
}

function extractReviewPrRefsFromText(text: string): ReviewPrRef[] {
	return Array.from(text.matchAll(PR_REF_TEXT_PATTERN), match => parseReviewPrRef(match[0])).filter(
		(ref): ref is ReviewPrRef => ref !== undefined,
	);
}

/** Fetch one PR/MR patch and freeze it before any overlay or LLM prompt is built; throws on fetch failure. */
export async function fetchPrReviewTarget(cwd: string, ref: ReviewPrRef): Promise<ResolvedReviewTarget> {
	const label = formatReviewRefLabel(ref);
	// Session settings are the active scope (set around `/review`). Without them,
	// `resolveCacheTtl(undefined)` uses the default enabled cache and a kill switch
	// still stores a generation.
	const settings = findScopedSettings(cwd);
	if (ref.forge === "gitlab") {
		try {
			const lookup = await glab.getOrFetchMrDiff({
				cwd,
				project: ref.repo,
				iid: ref.number,
				...(settings ? { settings } : {}),
			});
			return createResolvedReviewTarget(
				"pr",
				label,
				lookup.payload.unified,
				`${label} has no diff content available`,
				{
					prDiffUrl: `mr://${ref.repo}/${ref.number}/diff`,
				},
			);
		} catch (error) {
			throw new Error(
				`Failed to fetch MR diff for ${ref.repo}!${ref.number}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	try {
		const lookup = await gh.getOrFetchPrDiff({
			cwd,
			repo: ref.repo,
			number: ref.number,
			...(settings ? { settings } : {}),
		});
		const generationAt =
			lookup.status === "disabled"
				? null
				: gh.retainPrDiffGeneration({
						repo: ref.repo,
						number: ref.number,
						rendered: lookup.rendered,
						files: lookup.payload.files,
						fetchedAt: lookup.fetchedAt,
					});
		return createResolvedReviewTarget("pr", label, lookup.payload.unified, `${label} has no diff content available`, {
			prDiffUrl: `pr://${ref.repo}/${ref.number}/diff`,
			prDiffQuery: generationAt !== null ? `?at=${generationAt}` : "",
		});
	} catch (error) {
		throw new Error(
			`Failed to fetch PR diff for ${ref.repo}#${ref.number}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/** Interactive wrapper: notifies instead of throwing when a UI is available. */
export async function resolvePrReviewTarget(
	cwd: string,
	ctx: HookCommandContext,
	ref: ReviewPrRef,
): Promise<ResolvedReviewTarget | undefined> {
	try {
		return await fetchPrReviewTarget(cwd, ref);
	} catch (error) {
		if (!ctx.hasUI) throw error;
		ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
		return undefined;
	}
}

function getTextContentParts(content: unknown): string[] {
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];
	const parts: string[] = [];
	for (const item of content) {
		if (isRecord(item) && item.type === "text" && typeof item.text === "string") parts.push(item.text);
	}
	return parts;
}

export function findRecentPrRefs(ctx: HookCommandContext, limit: number): ReviewPrRef[] {
	const refs: ReviewPrRef[] = [];
	const seen = new Set<string>();
	const entries = ctx.sessionManager.getBranch();
	for (let index = entries.length - 1; index >= 0 && refs.length < limit; index--) {
		const entry = entries[index];
		if (entry?.type !== "message") continue;
		const message = entry.message;
		if (message.role !== "user" && message.role !== "assistant") continue;
		const parts = getTextContentParts(message.content);
		for (let partIndex = parts.length - 1; partIndex >= 0 && refs.length < limit; partIndex--) {
			const partRefs = extractReviewPrRefsFromText(parts[partIndex]!);
			for (let refIndex = partRefs.length - 1; refIndex >= 0 && refs.length < limit; refIndex--) {
				const ref = partRefs[refIndex]!;
				const key = `${ref.forge}:${ref.repo.toLowerCase()}#${ref.number}`;
				if (seen.has(key)) continue;
				seen.add(key);
				refs.push(ref);
			}
		}
	}
	return refs;
}

interface PrListItem {
	number?: number;
	title?: string;
	author?: { login?: string } | null;
	isDraft?: boolean;
	url?: string;
}

/** A pull request as GitHub REST lists it (`/repos/…/pulls`) and finds it (`/search/issues` items). */
interface GithubRestPr {
	number?: number;
	title?: string;
	user?: { login?: string } | null;
	draft?: boolean;
	html_url?: string;
}

/** One row of `glab mr list -F json` (GitLab REST list-MRs shape). */
interface GitlabMrListItem {
	iid?: number;
	title?: string;
	author?: { username?: string } | null;
	draft?: boolean;
	web_url?: string;
}

type PickablePr = PrListItem & { number: number };

/** One line, width-bounded: control characters and tabs never reach the picker. */
function pickerText(text: string): string {
	const collapsed = text.replace(/[\r\n\x00-\x1F\x7F]+/g, " ");
	return truncateToWidth(replaceTabs(collapsed).replace(/\s+/g, " ").trim(), TRUNCATE_LENGTHS.TITLE);
}

function formatPrPickerLabel(item: PickablePr, prefix: string): string {
	const title = pickerText(item.title ?? "") || "(no title)";
	const author = item.author?.login?.trim() || "unknown";
	const draftSuffix = item.isDraft ? "  [draft]" : "";
	return `${prefix}${item.number}  ${title}  @${author}${draftSuffix}`;
}

function prNumberRef(repo: string, number: number): ReviewPrRef {
	return { forge: "github", repo, number, raw: `pr://${repo}/${number}`, kind: "pr-url" };
}

function mrNumberRef(project: string, iid: number): ReviewPrRef {
	return { forge: "gitlab", repo: project, number: iid, raw: `mr://${project}/${iid}`, kind: "mr-url" };
}

function pickablePrs(items: PrListItem[]): PickablePr[] {
	return items.filter(
		(item): item is PickablePr =>
			typeof item.number === "number" && Number.isSafeInteger(item.number) && item.number > 0,
	);
}

/** One page of open PRs/MRs and the number of the next page, absent on the last. */
interface ChangeRequestPage {
	items: PrListItem[];
	next?: number;
}

/** The forge-specific half of the open PR/MR picker. */
interface ChangeRequestSource {
	repo: string;
	plural: "pull requests" | "merge requests";
	prefix: "#" | "!";
	searchPrompt: string;
	/** Page `page` (1-based) of open items, narrowed by a server-side search when `search` is set; throws on CLI failure. */
	fetch(search: string | undefined, page: number, signal: AbortSignal): Promise<ChangeRequestPage>;
	refFor(item: PickablePr): ReviewPrRef;
	refForNumber(number: number): ReviewPrRef;
}

/**
 * GitHub first; GitLab only when `gh` cannot resolve a repository and `glab`
 * is installed, so a checkout with both remotes keeps today's GitHub picker.
 */
async function resolveChangeRequestSource(
	cwd: string,
	ctx: HookCommandContext,
): Promise<ChangeRequestSource | undefined> {
	let ghMessage: string;
	try {
		const repo = await gh.resolveDefaultRepoMemoized(cwd);
		return {
			repo,
			plural: "pull requests",
			prefix: "#",
			searchPrompt: "Search open pull requests — title, author:login, or #123",
			fetch: async (search, page, signal) => {
				// `gh pr list` pages by `--limit` alone; REST pages by number, listing and searching alike.
				const ref = parseRepoRef(repo);
				const args = ["api", ...ghApiHostArgs(ref), "--method", "GET"];
				const paging = ["-f", `per_page=${PR_PICKER_PAGE_SIZE}`, "-f", `page=${page}`];
				let rows: GithubRestPr[];
				let more: boolean;
				if (search === undefined) {
					args.push(`/repos/${ref.slug}/pulls`, "-f", "state=open", ...paging);
					rows = await github.json<GithubRestPr[]>(cwd, args, signal, { repoProvided: true });
					more = rows.length === PR_PICKER_PAGE_SIZE;
				} else {
					args.push("/search/issues", "-f", `q=repo:${ref.slug} is:pr is:open ${search}`, ...paging);
					const found = await github.json<{ total_count?: number; items?: GithubRestPr[] }>(cwd, args, signal, {
						repoProvided: true,
					});
					rows = found.items ?? [];
					// Search serves the first 1000 results only.
					more = page * PR_PICKER_PAGE_SIZE < Math.min(found.total_count ?? 0, GITHUB_SEARCH_RESULT_CAP);
				}
				const items = rows.map(row => ({
					number: row.number,
					title: row.title,
					author: { login: row.user?.login },
					isDraft: row.draft,
					url: row.html_url,
				}));
				return { items, next: more ? page + 1 : undefined };
			},
			refFor: item => (item.url ? parseGithubPrUrl(item.url) : undefined) ?? prNumberRef(repo, item.number),
			refForNumber: number => prNumberRef(repo, number),
		};
	} catch (error) {
		ghMessage = error instanceof Error ? error.message : String(error);
	}
	if (!gitlab.available()) {
		ctx.ui.notify(`Failed to resolve repository for PR picker: ${ghMessage}`, "error");
		return undefined;
	}
	try {
		const project = await glab.resolveDefaultGitlabProjectMemoized(cwd);
		return {
			repo: project,
			plural: "merge requests",
			prefix: "!",
			searchPrompt: "Search open merge requests — title, description, or !123",
			fetch: async (search, page, signal) => {
				const args = ["mr", "list", "-R", glab.formatGitlabProjectArg(project), "-F", "json"];
				args.push("-P", String(PR_PICKER_PAGE_SIZE), "-p", String(page));
				if (search !== undefined) args.push("--search", search);
				const rows = await gitlab.json<GitlabMrListItem[]>(cwd, args, signal);
				const items = rows.map(item => ({
					number: item.iid,
					title: item.title,
					author: { login: item.author?.username },
					isDraft: item.draft,
					url: item.web_url,
				}));
				return { items, next: rows.length === PR_PICKER_PAGE_SIZE ? page + 1 : undefined };
			},
			refFor: item => mrNumberRef(project, item.number),
			refForNumber: iid => mrNumberRef(project, iid),
		};
	} catch (error) {
		const glMessage = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(`Failed to resolve repository for PR picker: GitHub: ${ghMessage}; GitLab: ${glMessage}`, "error");
		return undefined;
	}
}

/**
 * Pick one of the repository's open PRs/MRs: typing searches the forge, and
 * pages load on demand. `#123`/`!123` or a pasted PR/MR reference is offered
 * directly, because the forge search never matches item numbers.
 */
async function selectPullRequestRef(cwd: string, ctx: HookCommandContext): Promise<ReviewPrRef | undefined> {
	const source = await resolveChangeRequestSource(cwd, ctx);
	if (!source) return undefined;
	const { repo, plural, prefix } = source;
	return searchSelect(ctx.ui, `Open ${plural} in ${repo}`, {
		noun: `open ${plural}`,
		placeholder: source.searchPrompt,
		// GitHub allows about 30 searches a minute: one-character queries would spend them on noise.
		minQueryLength: 2,
		search: async (query, cursor, signal) => {
			let page: ChangeRequestPage;
			try {
				page = await source.fetch(query || undefined, cursor === undefined ? 1 : Number(cursor), signal);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(`Failed to list open ${plural} in ${repo}: ${message}`);
			}
			return {
				items: pickablePrs(page.items).map(item => ({
					label: formatPrPickerLabel(item, prefix),
					value: source.refFor(item),
				})),
				next: page.next === undefined ? undefined : String(page.next),
			};
		},
		direct: query => {
			const number = parsePositivePrNumber(query.startsWith(prefix) ? query.slice(1) : query);
			if (number !== undefined) {
				const ref = source.refForNumber(number);
				return [{ label: `${prefix}${number}`, description: `Review ${formatReviewRefLabel(ref)}`, value: ref }];
			}
			const ref = parseReviewPrRef(query);
			return ref ? [{ label: `Review ${formatReviewRefLabel(ref)}`, value: ref }] : [];
		},
	});
}

type ReviewMenuChoice = ReviewChoice | { label: string; kind: "pick-pr" };

/** A menu pick plus the checkout it reads. */
export interface ReviewSelection<Choice extends ReviewChoice = ReviewChoice> {
	choice: Choice;
	cwd: string;
}

/**
 * `cwd` when it lies in a repository; otherwise a picked direct-child
 * checkout (the same scan as the active-repo context), so `/review` from a
 * folder of checkouts still reaches one.
 */
async function selectCheckout(ctx: HookCommandContext, cwd: string): Promise<string | undefined> {
	if (vcs.repo(cwd)) return cwd;
	const repos = await listDirectChildRepos(cwd);
	const where = pickerText(shortenPath(cwd));
	if (repos.length === 0) {
		ctx.ui.notify(`No repository in ${where}; use /review <dir> or /review owner/repo#N`, "error");
		return undefined;
	}
	// Numbered rows stay distinct even when names sanitize or truncate alike.
	const labels = repos.map((repo, index) => `${index + 1}. ${pickerText(path.basename(repo))}`);
	const picked = await ctx.ui.select(`Select repository in ${where}`, labels);
	const index = picked === undefined ? -1 : labels.indexOf(picked);
	return index < 0 ? undefined : repos[index];
}

/**
 * Review target menu shared by `/review` and `/annotate code-review`. Picking
 * "Review a specific PR/MR" opens the open-PR/MR picker and resolves to a `pr`
 * choice, so callers never see the picker step. Local and picker choices
 * outside a repository first pick a child checkout.
 */
export async function selectReviewChoice(
	ctx: HookCommandContext,
	cwd: string,
): Promise<ReviewSelection<ReviewTargetChoice> | undefined>;
export async function selectReviewChoice(
	ctx: HookCommandContext,
	cwd: string,
	options: { includeCustom: boolean },
): Promise<ReviewSelection | undefined>;
export async function selectReviewChoice(
	ctx: HookCommandContext,
	cwd: string,
	options: { includeCustom: boolean } = { includeCustom: false },
): Promise<ReviewSelection | undefined> {
	const choices: ReviewMenuChoice[] = [
		...findRecentPrRefs(ctx, REVIEW_CONTEXT_PR_LIMIT).map(ref => ({
			label: `Review ${formatReviewRefLabel(ref)} from conversation`,
			kind: "pr" as const,
			ref,
		})),
		...LOCAL_REVIEW_CHOICES.map(choice => ({ label: choice.label, kind: choice.kind })),
		{ label: PICK_PR_CHOICE_LABEL, kind: "pick-pr" },
	];
	if (options.includeCustom) choices.push({ label: "5. Custom review instructions", kind: "custom" });
	const selected = await ctx.ui.select(
		"Review Mode",
		choices.map(choice => choice.label),
	);
	const choice = choices.find(candidate => candidate.label === selected);
	if (!choice) return undefined;
	if (choice.kind === "pr" || choice.kind === "custom") return { choice, cwd };
	const checkout = await selectCheckout(ctx, cwd);
	if (!checkout) return undefined;
	if (choice.kind !== "pick-pr") return { choice, cwd: checkout };
	const ref = await selectPullRequestRef(checkout, ctx);
	return ref
		? { choice: { label: `Review ${formatReviewRefLabel(ref)}`, kind: "pr", ref }, cwd: checkout }
		: undefined;
}

function reviewTargetPrompt(
	ctx: HookCommandContext,
	target: ResolvedReviewTarget,
	instructions?: string,
): string | undefined {
	const issue = getReviewTargetIssue(target);
	if (issue) {
		if (ctx.hasUI) ctx.ui.notify(issue, "warning");
		return undefined;
	}
	return buildReviewPrompt(target, instructions);
}

function buildHeadlessReviewPrompt(focus: string | undefined, repository: string | undefined): string {
	return prompt.render(reviewHeadlessRequestTemplate, { focus, repository });
}

/**
 * `api.cwd` freezes at command-load time; after /move or /wt the live session
 * cwd comes from the session manager (issue #12501).
 */
export function liveCommandCwd(api: CustomCommandAPI, ctx: HookCommandContext): string {
	return ctx.sessionManager?.getCwd?.() || api.cwd;
}

function buildCustomReviewPrompt(instructions: string, repository: string | undefined): string {
	return prompt.render(reviewCustomRequestTemplate, { instructions, repository });
}

export class ReviewCommand implements CustomCommand {
	name = "review";
	description = "Launch interactive code review";

	constructor(private readonly api: CustomCommandAPI) {}

	async execute(args: string[], ctx: HookCommandContext): Promise<string | undefined> {
		const sessionCwd = liveCommandCwd(this.api, ctx);
		let request: ReviewRequest;
		try {
			request = await resolveReviewRequest(args, sessionCwd);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!ctx.hasUI) return message;
			ctx.ui.notify(message, "error");
			return undefined;
		}
		const { prRef } = request;
		const extraInstructions = request.extraInstructions || undefined;
		if (prRef) {
			try {
				const target = await resolvePrReviewTarget(request.cwd, ctx, prRef);
				const result = target ? reviewTargetPrompt(ctx, target, extraInstructions) : undefined;
				return (
					result ??
					(ctx.hasUI ? undefined : `Unable to review ${formatReviewRefLabel(prRef)}: no diff content available.`)
				);
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
		}
		if (!ctx.hasUI) {
			return buildHeadlessReviewPrompt(extraInstructions, reviewRepository(request.cwd, sessionCwd));
		}
		const selection = await selectReviewChoice(ctx, request.cwd, { includeCustom: !extraInstructions });
		if (!selection) return undefined;
		const { choice, cwd } = selection;
		const repository = reviewRepository(cwd, sessionCwd);
		if (choice.kind === "pr") {
			const target = await resolvePrReviewTarget(cwd, ctx, choice.ref);
			return target ? reviewTargetPrompt(ctx, target, extraInstructions) : undefined;
		}
		if (choice.kind === "custom") {
			const instructions = await ctx.ui.editor(
				"Enter custom review instructions",
				"Review the following:\n\n",
				undefined,
				{ promptStyle: true },
			);
			if (!instructions?.trim()) return undefined;
			const target = await readUncommittedReviewTarget(cwd).catch(() => undefined);
			if (target?.rawDiff.trim()) {
				return buildReviewPrompt(
					{ ...target, mode: `Custom review: ${instructions.split("\n")[0].slice(0, 60)}…`, repository },
					instructions,
				);
			}
			return buildCustomReviewPrompt(instructions, repository);
		}
		const target = await resolveLocalReviewTarget(choice.kind, cwd, ctx.ui);
		return target ? reviewTargetPrompt(ctx, { ...target, repository }, extraInstructions) : undefined;
	}
}

export default ReviewCommand;
