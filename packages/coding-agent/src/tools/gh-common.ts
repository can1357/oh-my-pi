import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import {
	BINARY_SNIFF_BYTES,
	formatBytes,
	isProbablyBinaryHeader,
	logger,
	parseImageMetadata,
	sanitizeText,
	spillUrl,
} from "@oh-my-pi/pi-utils";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { cfgImagesAutoResize } from "../modes/settings";
import { CwdLookupMemo } from "../utils/forge-cli";
import { github } from "../utils/github";
import { webpExclusionForModel } from "../utils/image-input";
import { loadImageAttachmentInput } from "../utils/image-loading";
import type { ToolSession } from ".";
import type { GhToolDetails } from "./details/github";
import type { GlToolDetails } from "./details/gitlab";
import type { GhLabel, GhUser } from "./gh-types";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

function normalizeNewlinesAndTabs(value: string | null | undefined): string {
	return (value ?? "").replaceAll("\r\n", "\n").replaceAll("\r", "\n").replaceAll("\t", "    ");
}

export function normalizeText(value: string | null | undefined): string {
	return normalizeNewlinesAndTabs(value).trim();
}

export function normalizeBlock(value: string | null | undefined): string {
	return sanitizeText(normalizeNewlinesAndTabs(value)).trimEnd();
}

export function normalizeOptionalString(value: string | null | undefined): string | undefined {
	return value?.trim() || undefined;
}

export function normalizePrIdentifierList(value: string | string[] | undefined): string[] {
	if (value === undefined) return [];
	const raw = typeof value === "string" ? [value] : value;
	return raw.map(entry => entry?.trim()).filter(Boolean);
}

export function requireNonEmpty(value: string | null | undefined, label: string): string {
	const normalized = normalizeOptionalString(value);
	if (!normalized) throw new ToolError(`${label} must not be empty`);
	return normalized;
}

export function appendRepoFlag(args: string[], repo: string | undefined, identifier?: string): void {
	// A full URL identifier already names host, repo, and number; `gh` rejects a competing `--repo`.
	if (repo && !identifier?.startsWith("https://")) args.push("--repo", repo);
}

/** `[HOST/]OWNER/REPO`; a known host (github.com included) is kept since a host-less ref follows `GH_HOST`. */
export interface GhRepoRef {
	host?: string;
	/** `OWNER/REPO`, never host-qualified. */
	slug: string;
}

/** Split `[HOST/]OWNER/REPO`; anything with another shape is taken as a slug. */
export function parseRepoRef(repo: string): GhRepoRef {
	const parts = repo.split("/");
	return parts.length === 3 ? { host: parts[0], slug: `${parts[1]}/${parts[2]}` } : { slug: repo };
}

/** Join a known host and `OWNER/REPO` into the form `--repo` accepts. */
export function formatRepoRef(host: string | undefined, slug: string): string {
	return host ? `${host}/${slug}` : slug;
}

/** `gh api` endpoint paths carry no host, so a ref names its host with a flag instead. */
export function ghApiHostArgs(ref: GhRepoRef): string[] {
	return ref.host ? ["--hostname", ref.host] : [];
}

/** `https://HOST/OWNER/REPO` → repo; the host is dropped only when it is the one `gh` would assume anyway. */
function repoFromUrl(value: string): string | undefined {
	const match = /^https?:\/\/([^/]+)\/([^/]+)\/([^/?#]+)/.exec(value.trim());
	if (!match) return undefined;
	const host = match[1].toLowerCase();
	const slug = `${match[2]}/${match[3]}`;
	return host === defaultGhHost() ? slug : formatRepoRef(host, slug);
}

export async function requireCurrentGitBranch(cwd: string, signal?: AbortSignal): Promise<string> {
	const branch = await vcs
		.git(cwd)
		?.currentBranch(signal)
		.catch(() => null);
	if (!branch) throw new ToolError("Current git branch is unavailable. Pass `branch` or `run` explicitly.");
	return branch;
}

export async function requireCurrentGitHead(cwd: string, signal?: AbortSignal): Promise<string> {
	const headSha = await vcs
		.git(cwd)
		?.headSha(signal)
		.catch(() => null);
	if (!headSha) throw new ToolError("Current git HEAD is unavailable. Pass `run` explicitly.");
	return headSha;
}

export function formatAuthor(author: GhUser | null | undefined): string | undefined {
	if (author?.login) return `@${author.login}`;
	return author?.name || undefined;
}

export function formatLabels(labels: GhLabel[] | undefined): string | undefined {
	const names = labels?.map(label => label.name).filter(Boolean) ?? [];
	return names.length > 0 ? names.join(", ") : undefined;
}

const PR_URL_PATTERN = /^https:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\/(\d+)(?:\/.*)?$/;
const ISSUE_URL_PATTERN = /^https:\/\/([^/]+)\/([^/]+\/[^/]+)\/issues\/(\d+)(?:\/.*)?$/;

function parseItemUrl(value: string | undefined, pattern: RegExp): { repo: string; number: number } | undefined {
	const match = normalizeOptionalString(value)?.match(pattern);
	return match ? { repo: formatRepoRef(match[1], match[2]), number: Number(match[3]) } : undefined;
}

export function parsePullRequestUrl(value: string | undefined): { repo?: string; prNumber?: number } {
	const parsed = parseItemUrl(value, PR_URL_PATTERN);
	return parsed ? { repo: parsed.repo, prNumber: parsed.number } : {};
}

export function parseIssueUrl(value: string | undefined): { repo?: string; issueNumber?: number } {
	const parsed = parseItemUrl(value, ISSUE_URL_PATTERN);
	return parsed ? { repo: parsed.repo, issueNumber: parsed.number } : {};
}

/** Digit-only positive integer, else undefined: `1e2`, `0x10`, `12.0`, `+1` would key the cache to the wrong row. */
export function parsePositiveDecimalInt(value: string | undefined): number | undefined {
	if (!value || !/^\d+$/.test(value)) return undefined;
	const num = Number(value);
	return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

/** The host `gh` falls back to for any ref that names none. */
export function defaultGhHost(): string {
	return (process.env.GH_HOST || "github.com").toLowerCase();
}

/** Case-insensitive repo comparison; a host-less ref means `GH_HOST`'s instance, not any host. */
export function githubRepoSlugEquals(left: string | undefined, right: string): boolean {
	if (left === undefined) return false;
	const leftRef = parseRepoRef(left);
	const rightRef = parseRepoRef(right);
	const host = (ref: GhRepoRef) => ref.host?.toLowerCase() ?? defaultGhHost();
	return host(leftRef) === host(rightRef) && leftRef.slug.toLowerCase() === rightRef.slug.toLowerCase();
}

/**
 * `gh`'s repository for the checkout as `[HOST/]OWNER/REPO`, via the URL so enterprise hosts survive (`nameWithOwner`
 * drops them); corrected by {@link unrelatedOrigin}.
 */
async function resolveRepoFromCwd(cwd: string, signal?: AbortSignal): Promise<string> {
	const url = requireNonEmpty(await github.text(cwd, ["repo", "view", "--json", "url", "-q", ".url"], signal), "repo");
	const repo = repoFromUrl(url);
	if (!repo) throw new ToolError(`GitHub CLI returned an unrecognized repository URL: ${url}`);
	const origin = await unrelatedOrigin(cwd, repo, signal).catch(err => {
		logger.debug("gh: origin remote check failed; keeping gh's repo pick", { cwd, repo, err: String(err) });
		return undefined;
	});
	return origin ?? repo;
}

/**
 * The `origin` repository when `gh` picked an unrelated remote over it, else undefined. Without `gh repo set-default`,
 * `gh` ranks `upstream` > `github` > `origin`, assuming an `origin` fork; when `origin` is not a fork of that pick,
 * PRs and issues live on `origin`. Rejects when git or `gh` cannot answer; the caller then keeps the pick.
 */
async function unrelatedOrigin(cwd: string, picked: string, signal?: AbortSignal): Promise<string | undefined> {
	const repository = vcs.git(cwd);
	if (!repository) return undefined;
	const remotes = await repository.remoteList(signal);
	const outranksOrigin = (name: string) => ["upstream", "github"].includes(name.toLowerCase());
	if (!remotes.includes("origin") || !remotes.some(outranksOrigin)) return undefined;
	// `gh repo set-default` marks the chosen remote `gh-resolved`.
	for (const name of remotes) {
		if (await repository.configGet(`remote.${name}.gh-resolved`, signal)) return undefined;
	}
	const originUrl = await repository.remoteUrl("origin", signal);
	if (!originUrl) return undefined;
	const view = await github.json<{ url: string; parent: { name: string; owner: { login: string } } | null }>(
		cwd,
		["repo", "view", originUrl, "--json", "url,parent"],
		signal,
	);
	const origin = repoFromUrl(view.url);
	if (!origin || githubRepoSlugEquals(origin, picked)) return undefined;
	if (view.parent) {
		const parent = formatRepoRef(parseRepoRef(origin).host, `${view.parent.owner.login}/${view.parent.name}`);
		if (githubRepoSlugEquals(parent, picked)) return undefined;
	}
	return origin;
}

export async function resolveGitHubRepo(
	cwd: string,
	repo: string | undefined,
	runRepo: string | undefined,
	signal?: AbortSignal,
): Promise<string> {
	if (repo && runRepo && !githubRepoSlugEquals(repo, runRepo)) {
		throw new ToolError("run URL repository does not match the provided repo");
	}
	return repo || runRepo || resolveRepoFromCwd(cwd, signal);
}

const defaultRepoMemo = new CwdLookupMemo(cwd => resolveRepoFromCwd(cwd));

/** `gh repo view` for `cwd`, memoized per absolute cwd (see {@link CwdLookupMemo}). */
export function resolveDefaultRepoMemoized(cwd: string, signal?: AbortSignal): Promise<string> {
	return defaultRepoMemo.get(cwd, signal);
}

/** Cached cwd → `owner/repo`, `undefined` on any failure; for convenience fallbacks, not safety checks. */
export function tryResolveCurrentRepo(cwd: string, signal: AbortSignal | undefined): Promise<string | undefined> {
	return resolveDefaultRepoMemoized(cwd, signal).catch(() => undefined);
}

/** Fresh cwd → `owner/repo`, `undefined` on any failure; for safety checks that must see the repo mounted now. */
export function tryResolveCurrentRepoFresh(cwd: string, signal: AbortSignal | undefined): Promise<string | undefined> {
	return resolveGitHubRepo(cwd, undefined, undefined, signal).catch(() => undefined);
}

export async function saveArtifactText(session: ToolSession, text: string): Promise<string | undefined> {
	const { path: artifactPath, id: artifactId } = (await session.allocateOutputArtifact?.()) ?? {};
	if (!artifactPath || !artifactId) return undefined;
	await Bun.write(artifactPath, text);
	return artifactId;
}

export function appendArtifactReference(text: string, artifactId: string | undefined, label: string): string {
	return artifactId ? `${text}\n\n${label}: ${spillUrl(artifactId)}` : text;
}

/**
 * Turn a forge file's base64 `content` into a tool result: an image attachment, UTF-8 text, or a notice
 * pointing at `sourceUrl` for binary data. Shared by the GitHub and GitLab file reads.
 */
export async function forgeFileContentResult<TDetails extends GhToolDetails | GlToolDetails>(
	session: ToolSession,
	file: { filePath: string; base64: string; sourceUrl: string },
	details: TDetails,
	textResult: (text: string) => AgentToolResult<TDetails>,
): Promise<AgentToolResult<TDetails>> {
	const { filePath, sourceUrl } = file;
	const encoded = file.base64.replaceAll(/\s/g, "");
	const bytes = Buffer.from(encoded, "base64");
	const imageMetadata = parseImageMetadata(bytes);
	const image =
		imageMetadata &&
		(await loadImageAttachmentInput({
			image: { type: "image", data: encoded, mimeType: imageMetadata.mimeType },
			label: filePath,
			uri: sourceUrl,
			autoResize: cfgImagesAutoResize.get(session.settings),
			excludeWebP: webpExclusionForModel(session.getActiveModel?.()),
		}));
	if (imageMetadata && image) {
		const dimensions =
			imageMetadata.width !== undefined && imageMetadata.height !== undefined
				? `\nDimensions: ${imageMetadata.width}x${imageMetadata.height}`
				: "";
		return toolResult<TDetails>(details)
			.content([
				{
					type: "text",
					text: `Image file: ${filePath}\nMIME: ${image.mimeType}\nSize: ${formatBytes(bytes.byteLength)}${dimensions}`,
				},
				{ type: "image", data: image.data, mimeType: image.mimeType },
			])
			.sourceUrl(sourceUrl)
			.done();
	}

	if (!isProbablyBinaryHeader(bytes.subarray(0, BINARY_SNIFF_BYTES))) {
		try {
			return textResult(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
		} catch {}
	}
	return textResult(
		`[Cannot read binary file '${filePath}' (${formatBytes(bytes.byteLength)}); not valid UTF-8 text. Open ${sourceUrl} to view it.]`,
	);
}

export function buildTextResult(
	text: string,
	sourceUrl?: string,
	details?: GhToolDetails,
	options?: { artifactId?: string; artifactLabel?: string; useless?: boolean },
): AgentToolResult<GhToolDetails> {
	const builder = toolResult<GhToolDetails>(details).text(
		appendArtifactReference(text, options?.artifactId, options?.artifactLabel ?? "Saved artifact"),
	);
	if (sourceUrl) builder.sourceUrl(sourceUrl);
	if (options?.useless) builder.useless();
	return builder.done();
}
