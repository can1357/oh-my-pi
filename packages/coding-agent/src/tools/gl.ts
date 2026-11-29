import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolApprovalDecision,
} from "@oh-my-pi/pi-agent-core";
import { webpExclusionForModel } from "../utils/image-input";
import { pushLine } from "./gh-format";
import type { GlToolDetails } from "./details/gitlab";
import { ToolError } from "./tool-errors";
import {
	BINARY_SNIFF_BYTES,
	formatBytes,
	isProbablyBinaryHeader,
	parseImageMetadata,
	prompt,
	untilAborted,
} from "@oh-my-pi/pi-utils";
import { cfgImagesAutoResize } from "../modes/settings";
import gitlabDescription from "../prompts/tools/gitlab.md" with { type: "text" };
import { gitlab } from "../utils/gitlab";
import { loadImageAttachmentInput } from "../utils/image-loading";
import { normalizeOptionalString } from "./gh-common";
import * as ci from "./gl-ci";
import {
	buildGlTextResult,
	encodeProjectPath,
	glabApiJson,
	glabApiPaginatedWithMeta,
	resolveGitlabProject,
} from "./gl-common";
import * as mr from "./gl-mr";
import { executeMrCheckout, executeMrPush } from "./gl-mr-checkout";
import * as search from "./gl-search";
import { type GitlabInput, gitlabSchema, type GlFileApi, type GlTreeEntryApi } from "./gl-types";
import { executeIssueView, executeRepoView } from "./gl-view";
import type { ToolSession } from ".";
import { toolResult } from "./tool-result";

export {
	defaultGitlabHost,
	encodeProjectPath,
	parseGitlabGroupRef,
	parseGitlabIssueUrl,
	parseGitlabJobUrl,
	parseGitlabMrUrl,
	parseGitlabPipelineUrl,
	parseGitlabProjectRef,
	resolveGitlabMrIid,
	resolveGitlabProject,
} from "./gl-common";
export { stripGitlabTraceAnsi } from "./gl-ci";
export {
	fetchMrViewFresh,
	formatMrView,
	getOrFetchMr,
	type GlIssueViewPayload,
	type GlMrViewPayload,
	type MrViewLookupOptions,
} from "./gl-view";
export {
	assertGitlabHostTrustedForEnvToken,
	formatGitlabProjectArg,
	getOrFetchMrDiff,
	GITLAB_HOST_PATTERN,
	GITLAB_PATH_SEGMENT_PATTERN,
	parseGitlabProjectWebUrl,
	resolveDefaultGitlabProjectMemoized,
} from "./glab-mr";

/** Each op's handler (`pipeline_watch` takes the widest signature) and approval tier. */
const GITLAB_OPS: Record<GitlabInput["op"], [typeof ci.executePipelineWatch, ToolApprovalDecision]> = {
	repo_view: [executeRepoView, "read"],
	file_read: [executeFileRead, "read"],
	issue_view: [executeIssueView, "read"],
	mr_create: [mr.executeMrCreate, "exec"],
	mr_update: [mr.executeMrUpdate, "exec"],
	mr_checkout: [executeMrCheckout, "exec"],
	mr_push: [executeMrPush, "exec"],
	mr_discussions: [mr.executeMrDiscussions, "read"],
	mr_note: [mr.executeMrNote, "exec"],
	mr_discussion_resolve: [mr.executeMrDiscussionResolve, "exec"],
	search_mrs: [search.executeSearchMrs, "read"],
	search_issues: [search.executeSearchIssues, "read"],
	search_code: [search.executeSearchCode, "read"],
	search_commits: [search.executeSearchCommits, "read"],
	search_projects: [search.executeSearchProjects, "read"],
	pipeline_list: [ci.executePipelineList, "read"],
	pipeline_view: [ci.executePipelineView, "read"],
	pipeline_watch: [ci.executePipelineWatch, "read"],
	job_log: [ci.executeJobLog, "read"],
	job_retry: [ci.executeJobRetry, "exec"],
	ci_lint: [ci.executeCiLint, "exec"],
};

function formatTreeListing(
	project: string,
	dirPath: string | undefined,
	refName: string | undefined,
	entries: readonly GlTreeEntryApi[],
	truncated: boolean,
): string {
	const lines = [`# Directory ${dirPath ? `${dirPath}/` : "/"} in ${project}`, ""];
	pushLine(lines, "Ref", refName);
	pushLine(lines, "Entries", truncated ? `${entries.length}+ (truncated)` : entries.length);
	lines.push("");
	if (entries.length === 0) {
		lines.push("_Empty directory._");
	} else {
		for (const entry of entries) {
			const name = entry.name ?? entry.path ?? "(unknown)";
			const kind = entry.type === "tree" ? "dir" : entry.type === "commit" ? "submodule" : "file";
			lines.push(`- [${kind}] ${name}${entry.type === "tree" ? "/" : ""}`);
		}
		if (truncated) lines.push("", "_Directory listing truncated after 1,000 entries._");
	}
	return lines.join("\n").trim();
}

export class GitlabTool implements AgentTool<typeof gitlabSchema, GlToolDetails> {
	readonly name = "gitlab";
	readonly approval = (args: unknown): ToolApprovalDecision => {
		const op = args && typeof args === "object" && "op" in args ? args.op : undefined;
		return typeof op === "string" && Object.hasOwn(GITLAB_OPS, op) ? GITLAB_OPS[op as GitlabInput["op"]][1] : "exec";
	};
	readonly summary = "Interact with GitLab projects, files, merge requests, discussions, and CI pipelines";
	readonly loadMode = "discoverable";
	readonly label = "GitLab";
	readonly description = prompt.render(gitlabDescription);
	readonly parameters = gitlabSchema;
	readonly strict = true;

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): GitlabTool | null {
		return gitlab.available() ? new GitlabTool(session) : null;
	}

	async execute(
		_toolCallId: string,
		params: GitlabInput,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<GlToolDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<GlToolDetails>> {
		return untilAborted(signal, () => GITLAB_OPS[params.op][0](this.session, params, signal, onUpdate));
	}
}

async function executeFileRead(
	session: ToolSession,
	params: GitlabInput,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GlToolDetails>> {
	const ref = await resolveGitlabProject(session.cwd, normalizeOptionalString(params.repo), undefined, signal);
	const rawPath = normalizeOptionalString(params.path);
	if (rawPath?.startsWith("/")) {
		throw new ToolError("path must be repository-relative");
	}
	const branchOrRef = normalizeOptionalString(params.ref);
	const revision = branchOrRef ?? "HEAD";
	const encodedProject = encodeProjectPath(ref.path);
	const listTree = async (dirPath: string | undefined, treeUrl: string, emptyIsMissing: boolean) => {
		const { items, truncated } = await glabApiPaginatedWithMeta<GlTreeEntryApi>(
			session.cwd,
			ref.host,
			`projects/${encodedProject}/repository/tree`,
			{ path: dirPath, ref: branchOrRef },
			10,
			signal,
		);
		if (emptyIsMissing && items.length === 0) return undefined;
		return buildGlTextResult(formatTreeListing(ref.full, dirPath, branchOrRef, items, truncated), treeUrl, {
			repo: ref.full,
			branch: branchOrRef,
		});
	};

	if (!rawPath || rawPath === ".") {
		const treeSuffix = branchOrRef ? `/-/tree/${encodeURIComponent(branchOrRef)}` : "";
		return (await listTree(undefined, `https://${ref.host}/${ref.path}${treeSuffix}`, false))!;
	}

	const filePath = rawPath.replace(/\/+$/, "");
	const endpointPath = filePath
		.split("/")
		.map(segment => encodeURIComponent(segment))
		.join("/");

	let file: GlFileApi;
	try {
		file = await glabApiJson<GlFileApi>(
			session.cwd,
			ref.host,
			`projects/${encodedProject}/repository/files/${encodeURIComponent(filePath)}`,
			{ query: { ref: revision } },
			signal,
		);
	} catch (error) {
		if (!(error instanceof ToolError)) throw error;
		if (error.message.includes("404") || error.message.includes("Not Found")) {
			const treeUrl = `https://${ref.host}/${ref.path}/-/tree/${encodeURIComponent(revision)}/${endpointPath}`;
			const listing = await listTree(filePath, treeUrl, true);
			if (listing) return listing;
		}
		throw new ToolError(
			`GitLab file read failed for '${ref.full}@${revision}:${filePath}': ${error.message}`,
			error.context,
		);
	}

	const effectiveRef = branchOrRef ?? file.ref;
	const sourceUrl = `https://${ref.host}/${ref.path}/-/blob/${encodeURIComponent(effectiveRef ?? "HEAD")}/${endpointPath}`;
	const textResult = (text: string) => buildGlTextResult(text, sourceUrl, { repo: ref.full, branch: effectiveRef });
	if (file.encoding !== "base64" || typeof file.content !== "string") {
		const size = typeof file.size === "number" && file.size >= 0 ? formatBytes(file.size) : "unknown size";
		return textResult(
			`[GitLab did not return file bytes for '${filePath}' (${size}). Open ${sourceUrl} to view it.]`,
		);
	}

	const encoded = file.content.replaceAll(/\s/g, "");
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
		return toolResult<GlToolDetails>({ repo: ref.full, branch: effectiveRef })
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
