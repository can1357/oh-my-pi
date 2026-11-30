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
	requireNonEmpty,
	resolveGitHubRepo,
} from "./gh-common";
import { executePrCheckout, executePrCreate, executePrPush } from "./gh-pr-checkout";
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

interface GitHubContentsFile {
	type?: string;
	encoding?: string;
	size?: number;
	content?: string;
	html_url?: string | null;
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
	const filePath = requireNonEmpty(normalizeOptionalString(params.path), "path");
	if (filePath.startsWith("/")) throw new ToolError("path must be repository-relative");
	const branch = normalizeOptionalString(params.branch);
	const endpointPath = filePath.split("/").map(encodeURIComponent).join("/");
	const ref = parseRepoRef(repo);
	const args = [
		"api",
		...ghApiHostArgs(ref),
		`/repos/${ref.slug}/contents/${endpointPath}`,
		"--method",
		"GET",
		"-H",
		"Accept: application/vnd.github+json",
		"-H",
		"Accept-Encoding: identity",
	];
	if (branch) args.push("-f", `ref=${branch}`);
	let response: GitHubContentsFile | GitHubContentsFile[];
	try {
		response = await github.json(session.cwd, args, signal, { repoProvided: true, trimOutput: false });
	} catch (error) {
		if (!(error instanceof ToolError)) throw error;
		// Contents API 404s conflate repository, revision, path, and access failures; identify the request without guessing.
		throw new ToolError(
			`GitHub file read failed for '${repo}@${branch ?? "HEAD"}:${filePath}': ${error.message}`,
			error.context,
		);
	}
	if (Array.isArray(response) || response.type !== "file") {
		throw new ToolError(`GitHub path '${filePath}' is not a file.`);
	}

	// A host-less ref went to gh's default host, so the link has to match it.
	const sourceUrl =
		response.html_url ||
		`https://${ref.host ?? defaultGhHost()}/${ref.slug}/blob/${encodeURIComponent(branch ?? "HEAD")}/${endpointPath}`;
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

	return forgeFileContentResult(session, { filePath, base64: response.content, sourceUrl }, details, text =>
		buildTextResult(text, sourceUrl, details),
	);
}
