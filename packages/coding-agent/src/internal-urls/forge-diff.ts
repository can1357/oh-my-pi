/**
 * Helpers shared by the forge protocols (`pr://`, `mr://`): session cwd
 * resolution, URL-segment splitting, and diff-family rendering (`…/diff`,
 * `…/diff/all`, `…/diff/<i>`).
 */
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { AgentRegistry } from "../registry/agent-registry";
import type { PrDiffFile, PrDiffPayload } from "../tools/gh-pr-diff";
import type { ViewLookupResult } from "../tools/gh-view";
import { formatFreshnessNote } from "../tools/github-cache";
import { UNKNOWN_REMOTES } from "../utils/forge-cli";
import type { InternalResource, InternalUrl, ResolveContext } from "./types";

/**
 * Implicit Git and forge URLs use the checkout selected by the calling session.
 * Explicit forge targets keep the caller's cwd, including for host trust checks.
 * Without a caller, fall back to the first registered session's cwd, then process.cwd().
 */
export function resolveCwd(context: ResolveContext | undefined, explicitTarget?: string): string {
	if (!explicitTarget && context?.activeRepoRoot) return context.activeRepoRoot;
	if (context?.cwd) return context.cwd;
	for (const ref of AgentRegistry.global().list()) {
		const cwd = ref.session?.sessionManager?.getCwd();
		if (cwd) return cwd;
	}
	return process.cwd();
}

/**
 * Whether the lookup of the default repository of `cwd` that failed with `error` can never succeed: `cwd` is in no git
 * repository, or in one without a remote on that forge.
 */
export async function lacksRemotes(cwd: string, error: unknown, signal?: AbortSignal): Promise<boolean> {
	// `gh` and `glab` say so for remotes that are all on hosts they do not know.
	if (errorMessage(error).includes(UNKNOWN_REMOTES)) return true;
	// `gh` and `glab` also work in a bare repository.
	const repository = vcs.git(cwd, { gitDirs: true });
	return !repository || (await repository.remoteList(signal)).length === 0;
}

/**
 * Split an internal URL path into raw (undecoded) segments, rejecting empty,
 * `.`, `..`, and undecodable segments.
 */
export function splitInternalUrlSegments(url: InternalUrl, scheme: string): string[] {
	const rawPath = url.rawPathname ?? url.pathname;
	// Strip a single leading slash so we can detect empty internal segments
	// (e.g. `pr://owner//77` → pathname `//77` → stripped `/77` → ["", "77"]).
	const stripped = rawPath.startsWith("/") ? rawPath.slice(1) : rawPath;
	const parts: string[] = [];
	if (stripped === "") return parts;
	for (const seg of stripped.split("/")) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(seg);
		} catch {
			throw new Error(`Invalid ${scheme}:// URL: empty or unsafe path segment`);
		}
		if (decoded === "" || decoded === "." || decoded === "..") {
			throw new Error(`Invalid ${scheme}:// URL: empty or unsafe path segment`);
		}
		parts.push(seg);
	}
	return parts;
}

/** What a forge URL shows: an item, its diff (`mode`, one file at `index`), or without a number the list of items. */
export interface ForgeTarget {
	number?: number;
	mode?: "list" | "all" | "slice";
	index?: number;
}

/**
 * The names of `target` in one repository, by each spelling in `repos` (empty for the default one) and its lower case:
 * forges ignore the case of a repository.
 */
export function forgeNames(scheme: string, repos: readonly string[], { number, mode, index }: ForgeTarget): string[] {
	const diff = mode && ["diff", ...(mode === "all" ? ["all"] : mode === "slice" ? [String(index)] : [])];
	const item = number === undefined ? [] : [String(number), ...(diff ?? [])];
	const spellings = new Set(repos.flatMap(repo => [decodeURIComponent(repo), decodeURIComponent(repo).toLowerCase()]));
	return Array.from(spellings, repo => `${scheme}://${[...(repo ? [repo] : []), ...item].join("/")}`);
}

/** The last segment of every name of `target`; undefined for a list, which ends in the repository's name. */
export function forgeNameEnd(target: ForgeTarget): string | undefined {
	return target.number === undefined ? undefined : forgeNames("", [""], target)[0]?.split("/").at(-1);
}

export interface DiffFamilyLabels {
	/** URL prefix without `/diff`, e.g. `pr://owner/repo/7`. */
	baseUrl: string;
	/** Listing header title, e.g. `Pull Request Diff: owner/repo#7`. */
	heading: string;
	/** Short noun used in range errors, e.g. `PR`. */
	noun: string;
	/** Suffix such as `?at=<generation>` appended to nested diff URLs. */
	query?: string;
}

function formatFileLine(idx: number, file: PrDiffFile, baseUrl: string, query: string): string {
	const stats = file.changeType === "binary" ? "(binary)" : `+${file.additions} -${file.deletions}`;
	const rename = file.oldPath ? `  (renamed from ${file.oldPath})` : "";
	return `${idx}. ${file.path}  ${stats}  [${file.changeType}]${rename}\n   ${baseUrl}/diff/${idx}${query}`;
}

export function renderDiffFamilyResource(
	url: InternalUrl,
	mode: "list" | "all" | "slice",
	index: number | undefined,
	lookup: ViewLookupResult<PrDiffPayload>,
	labels: DiffFamilyLabels,
): InternalResource {
	const { baseUrl } = labels;
	const query = labels.query ?? "";
	const files = lookup.payload.files;
	const freshness = formatFreshnessNote(lookup.status, lookup.fetchedAt);
	const fileCount = `${files.length} file${files.length === 1 ? "" : "s"}`;
	const pinnedNote = query === "" ? [] : ["Pinned snapshot"];

	if (mode === "all") {
		const content = lookup.payload.unified;
		return {
			url: url.href,
			content,
			contentType: "text/plain",
			size: Buffer.byteLength(content, "utf-8"),
			notes: [freshness, ...pinnedNote, `Full diff for ${baseUrl} (${fileCount})`],
		};
	}

	if (mode === "slice") {
		const idx = index ?? 0;
		if (idx < 1 || idx > files.length) {
			throw new Error(
				`${baseUrl}/diff/${idx} is out of range; ${labels.noun} has ${fileCount}. Use ${baseUrl}/diff to list available indices.`,
			);
		}
		const file = files[idx - 1];
		if (!file) {
			throw new Error(`${baseUrl}/diff/${idx} resolved to a missing slice (parser bug).`);
		}
		const content = lookup.payload.unified.slice(file.startOffset, file.endOffset);
		return {
			url: url.href,
			content,
			contentType: "text/plain",
			size: Buffer.byteLength(content, "utf-8"),
			notes: [
				freshness,
				...pinnedNote,
				`Showing file ${idx}/${files.length}: ${file.path}`,
				`Read all: ${baseUrl}/diff/all${query}`,
			],
		};
	}

	const header = `# ${labels.heading} (${fileCount})`;
	const body =
		files.length === 0
			? "_No file changes._"
			: files.map((f, i) => formatFileLine(i + 1, f, baseUrl, query)).join("\n\n");
	const footer = `\n\n---\nRead all: \`${baseUrl}/diff/all${query}\`. Each file is also available as \`${baseUrl}/diff/<i>${query}\`.`;
	const content = `${header}\n\n${body}${footer}`;
	return {
		url: url.href,
		content,
		contentType: "text/markdown",
		size: Buffer.byteLength(content, "utf-8"),
		notes: [freshness, ...pinnedNote, `File listing for ${baseUrl}`],
	};
}
