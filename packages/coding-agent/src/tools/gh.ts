import { forgeFileContentResult } from "./forge-file-result";
import type { GhToolDetails } from "./details/github";
import type {
	AgentTool,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolApprovalDecision,
} from "@oh-my-pi/pi-agent-core";

import { formatBytes, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import githubDescription from "../prompts/tools/github.md" with { type: "text" };
import { github } from "../utils/github";
import type { ToolSession } from ".";
import {
	buildTextResult,
	defaultGhHost,
	ghApiHostArgs,
	normalizeOptionalString,
	parseRepoRef,
	resolveGitHubRepo,
} from "./gh-common";
import { pushLine } from "./gh-format";
import { executePrCheckout, executePrCreate, executePrPush, executePrUpdate } from "./gh-pr-checkout";
import { executeRunWatch } from "./gh-run-watch";
import {
	executeSearchCode,
	executeSearchCommits,
	executeSearchIssues,
	executeSearchPrs,
	executeSearchRepos,
} from "./gh-search";
import { type GithubInput, githubSchema } from "./gh-types";
import { executeRepoView } from "./gh-view";

import { ToolError } from "./tool-errors";

export { formatRepoRef, parsePositiveDecimalInt, resolveDefaultRepoMemoized } from "./gh-common";
export {
	getOrFetchPrDiff,
	getPinnedPrDiff,
	type PrDiffFile,
	type PrDiffLookupOptions,
	type PrDiffPayload,
	parsePrUnifiedDiff,
	retainPrDiffGeneration,
} from "./gh-pr-diff";
export { buildSearchDateQualifier, parseSearchDateBound } from "./gh-search";
export {
	getOrFetchIssue,
	getOrFetchPr,
	githubIssueJsonWithStateReasonFallback,
	type IssueViewLookupOptions,
	type PrViewLookupOptions,
	type ViewLookupResult,
} from "./gh-view";

type GithubOpHandler = (
	session: ToolSession,
	params: GithubInput,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<GhToolDetails> | undefined,
) => Promise<AgentToolResult<GhToolDetails>>;

/** Per op: handler, and whether it only reads (approval tier). */
const GITHUB_OPS: Record<GithubInput["op"], { readonly: boolean; run: GithubOpHandler }> = {
	repo_view: { readonly: true, run: executeRepoView },
	file_read: { readonly: true, run: executeFileRead },
	pr_create: { readonly: false, run: executePrCreate },
	pr_update: { readonly: false, run: executePrUpdate },
	pr_checkout: { readonly: false, run: executePrCheckout },
	pr_push: { readonly: false, run: executePrPush },
	search_issues: { readonly: true, run: executeSearchIssues },
	search_prs: { readonly: true, run: executeSearchPrs },
	search_code: { readonly: true, run: executeSearchCode },
	search_commits: { readonly: true, run: executeSearchCommits },
	search_repos: { readonly: true, run: executeSearchRepos },
	run_watch: {
		readonly: true,
		run: (session, params, signal, onUpdate) => executeRunWatch(session, "github", params, signal, onUpdate),
	},
};

interface GitHubContentsEntry {
	name?: string;
	path?: string;
	type?: string;
	encoding?: string;
	size?: number;
	content?: string;
	html_url?: string | null;
}

/** 1-indexed inclusive line window: `start`/`end` for `:start-end` and `:start-`, `tail` for `:-N`. */
interface FileLineRange {
	start?: number;
	end?: number;
	tail?: number;
}

const FILE_LINE_RANGE_SUFFIX = /:(?:(\d+)-(\d*)|-(\d+))$/;

/**
 * Split `path` into the repository path and an optional `:start-end` / `:start-` / `:-N` suffix. A bare `:N` is
 * not a range, so a literal name like `notes:80` stays whole; omitted or `.` names the root tree.
 */
function parseFileReadPath(rawPath: string | undefined): { filePath: string; lineRange?: FileLineRange } {
	const trimmed = normalizeOptionalString(rawPath);
	if (!trimmed || trimmed === ".") return { filePath: "" };
	const match = FILE_LINE_RANGE_SUFFIX.exec(trimmed);
	if (!match || match.index === 0) return { filePath: trimmed };
	const filePath = trimmed.slice(0, match.index);
	if (match[3] !== undefined) {
		const tail = Number.parseInt(match[3], 10);
		if (tail <= 0) throw new ToolError(`Invalid line range '${match[0]}': tail line count must be positive.`);
		return { filePath, lineRange: { tail } };
	}
	const start = Number.parseInt(match[1]!, 10);
	const end = match[2] ? Number.parseInt(match[2], 10) : undefined;
	if (start <= 0 || (end !== undefined && end < start)) {
		throw new ToolError(`Invalid line range '${match[0]}': expected 1-indexed start <= end.`);
	}
	return { filePath, lineRange: { start, end } };
}

/** Number the lines of `text` inside `range` (`N|line`), noting the window when it is not the whole file. */
function sliceFileLines(text: string, range: FileLineRange): string {
	if (text.length === 0) return "[File is empty.]";
	const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
	const total = lines.length;
	let startIdx: number;
	if (range.tail !== undefined) {
		startIdx = Math.max(0, total - range.tail);
	} else {
		const start = range.start ?? 1;
		if (start > total) return `[Line ${start} is beyond end of file (${total} lines total).]`;
		startIdx = start - 1;
	}
	const endIdx = range.end !== undefined ? Math.min(total, range.end) - 1 : total - 1;
	const out: string[] = [];
	for (let i = startIdx; i <= endIdx; i++) {
		const line = lines[i]!;
		out.push(`${i + 1}|${line.endsWith("\r") ? line.slice(0, -1) : line}`);
	}
	if (startIdx > 0 || endIdx < total - 1) out.push("", `[Showing lines ${startIdx + 1}-${endIdx + 1} of ${total}]`);
	return out.join("\n");
}

/** The Contents API returns at most this many entries for one directory. */
const GITHUB_CONTENTS_DIR_LIMIT = 1000;
const GITHUB_ENTRY_KINDS: Record<string, true> = { dir: true, submodule: true, symlink: true };

function formatDirectoryListing(
	repo: string,
	dirPath: string,
	branch: string | undefined,
	entries: readonly GitHubContentsEntry[],
): string {
	const truncated = entries.length >= GITHUB_CONTENTS_DIR_LIMIT;
	const lines = [`# Directory ${dirPath ? `${dirPath}/` : "/"} in ${repo}`, ""];
	pushLine(lines, "Branch", branch);
	pushLine(lines, "Entries", truncated ? `${entries.length}+ (may be truncated)` : entries.length);
	lines.push("");
	if (entries.length === 0) {
		lines.push("_Empty directory._");
		return lines.join("\n").trim();
	}
	for (const entry of entries) {
		const kind = entry.type && Object.hasOwn(GITHUB_ENTRY_KINDS, entry.type) ? entry.type : "file";
		lines.push(`- [${kind}] ${entry.name ?? entry.path ?? "(unknown)"}${kind === "dir" ? "/" : ""}`);
	}
	if (truncated) {
		lines.push(
			"",
			"_Directory listing may be incomplete (GitHub Contents API caps directory responses at 1,000 entries)._",
		);
	}
	return lines.join("\n").trim();
}

export class GithubTool implements AgentTool<typeof githubSchema, GhToolDetails> {
	readonly name = "github";
	readonly approval = (args: unknown): ToolApprovalDecision => {
		const op = (args as Partial<GithubInput>).op;
		return typeof op === "string" && Object.hasOwn(GITHUB_OPS, op) && GITHUB_OPS[op as GithubInput["op"]].readonly
			? "read"
			: "exec";
	};
	readonly summary = "Interact with GitHub repositories, files, pull requests, and Actions";
	readonly loadMode = "discoverable";
	readonly label = "GitHub";
	readonly description = prompt.render(githubDescription);
	readonly parameters = githubSchema;
	readonly strict = true;
	readonly #session: ToolSession;

	constructor(session: ToolSession) {
		this.#session = session;
	}

	/** A file of the remote repository, so a local link of that name is not followed. */
	openedPaths(args: unknown): readonly string[] | undefined {
		const { path } = args as Partial<GithubInput>;
		const whole = normalizeOptionalString(path);
		if (!path || !whole) return undefined;
		// A path with a range that names no file is read as a literal name, so both can be the file.
		const names = [whole, whole.replace(FILE_LINE_RANGE_SUFFIX, "")].map(name => name.replace(/\/+$/, ""));
		return Array.from(new Set([path, ...names]));
	}

	readonly waitsFor = () => undefined;

	static createIf(session: ToolSession): GithubTool | null {
		return github.available() ? new GithubTool(session) : null;
	}

	async execute(
		_toolCallId: string,
		params: GithubInput,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<GhToolDetails>,
	): Promise<AgentToolResult<GhToolDetails>> {
		return untilAborted(signal, () => GITHUB_OPS[params.op].run(this.#session, params, signal, onUpdate));
	}
}

async function executeFileRead(
	session: ToolSession,
	params: GithubInput,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GhToolDetails>> {
	const repo = await resolveGitHubRepo(session.cwd, normalizeOptionalString(params.repo), undefined, signal);
	const parsedPath = parseFileReadPath(params.path);
	if (parsedPath.filePath.startsWith("/")) throw new ToolError("path must be repository-relative");
	let filePath = parsedPath.filePath.replace(/\/+$/, "");
	let lineRange = parsedPath.lineRange;
	const branch = normalizeOptionalString(params.branch);
	const ref = parseRepoRef(repo);
	const fetchContents = (contentsPath: string): Promise<GitHubContentsEntry | GitHubContentsEntry[]> => {
		const encoded = contentsPath.split("/").map(encodeURIComponent).join("/");
		const args = [
			"api",
			...ghApiHostArgs(ref),
			encoded ? `/repos/${ref.slug}/contents/${encoded}` : `/repos/${ref.slug}/contents`,
			"--method",
			"GET",
			"-H",
			"Accept: application/vnd.github+json",
			"-H",
			"Accept-Encoding: identity",
		];
		if (branch) args.push("-f", `ref=${branch}`);
		return github.json(session.cwd, args, signal, { repoProvided: true, trimOutput: false });
	};
	let response: GitHubContentsEntry | GitHubContentsEntry[];
	try {
		response = await fetchContents(filePath);
	} catch (error) {
		if (!(error instanceof ToolError)) throw error;
		// A range-shaped suffix may be part of a literal name (`reports/test:1-2`): retry the whole path once.
		const literalPath = lineRange ? normalizeOptionalString(params.path)!.replace(/\/+$/, "") : undefined;
		const literal = literalPath ? await fetchContents(literalPath).catch(() => undefined) : undefined;
		if (!literal) {
			// Contents API 404s conflate repository, revision, path, and access failures; identify the request without guessing.
			throw new ToolError(
				`GitHub file read failed for '${repo}@${branch ?? "HEAD"}:${filePath || "/"}': ${error.message}`,
				error.context,
			);
		}
		response = literal;
		filePath = literalPath!;
		lineRange = undefined;
	}
	const endpointPath = filePath.split("/").map(encodeURIComponent).join("/");
	const webHost = ref.host ?? defaultGhHost();
	if (Array.isArray(response)) {
		if (lineRange) throw new ToolError(`Line range is not supported for directory '${filePath || "/"}'.`);
		const treeUrl = `https://${webHost}/${ref.slug}/tree/${encodeURIComponent(branch ?? "HEAD")}${endpointPath ? `/${endpointPath}` : ""}`;
		return buildTextResult(formatDirectoryListing(repo, filePath, branch, response), treeUrl, { repo, branch });
	}
	if (response.type !== "file") throw new ToolError(`GitHub path '${filePath}' is not a file.`);

	// A host-less ref went to gh's default host, so the link has to match it.
	const sourceUrl =
		response.html_url ||
		`https://${webHost}/${ref.slug}/blob/${encodeURIComponent(branch ?? "HEAD")}/${endpointPath}`;
	const details: GhToolDetails = { repo, branch };
	if (response.encoding !== "base64" || typeof response.content !== "string") {
		const size =
			typeof response.size === "number" && response.size >= 0 ? formatBytes(response.size) : "unknown size";
		return buildTextResult(
			`[GitHub did not return file bytes for '${filePath}' (${size}). Open ${sourceUrl} to view it.]`,
			sourceUrl,
			details,
		);
	}

	const range = lineRange;
	return forgeFileContentResult(
		session,
		{
			filePath,
			base64: response.content,
			sourceUrl,
			selectText: range ? text => sliceFileLines(text, range) : undefined,
		},
		details,
		text => buildTextResult(text, sourceUrl, details),
	);
}
