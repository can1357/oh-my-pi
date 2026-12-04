/**
 * `find`: semantic grep over the workspace, driven by the session's judge
 * role. The exploration (lexical prior, filename ranking, sketch routing,
 * passage verification) lives in {@link runCascade}; this file is the tool
 * contract and the model-facing report.
 */
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { FindAnyDetails, FindToolDetails } from "../details/find";
import { ToolError } from "../tool-errors";
import { formatBytes, formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import { sessionResolveContext } from "../../internal-urls/context";
import { InternalUrlFilesystem } from "../../internal-urls/url-filesystem";
import {
	type JudgeDeps,
	judgeGateOpen,
	journalJudgmentUsage,
	nativeJudgeRejection,
	resolveJudge,
	sharedJudgmentCache,
} from "../../judgment";
import findDescription from "../../prompts/tools/find.md" with { type: "text" };
import { SPOTLIGHT_ENTRY } from "../../spotlight/types";
import type { ToolSession } from "..";
import { resolveToolTier } from "../approval";
import {
	formatPathRelativeToCwd,
	normalizePathLikeInput,
	resolveSearchResultPath,
	searchPathTier,
} from "../path-utils";
import { searchApprovalCacheTargets } from "../search-approval-targets";
import { cfgFindVerifyModel } from "../settings";
import { toolResult } from "../tool-result";
import { type CascadeResult, runCascade } from "./cascade";
import { ContentSearch, type ContentSearchOptions } from "./content-search";
import {
	contentParams,
	type FindToolInput,
	findSchema,
	inferFindMode,
	nameParams,
	resolveFindCall,
	scopeWithGlob,
} from "./modes";
import { NameSearch } from "./name-search";
import { escapeRegex } from "./lexical";
import { rankedHeat } from "./passages";
import { resolveSearchRoot } from "./tree";

import { cfgFindEnabled, cfgFindHitThreshold, cfgFindTimeoutMs } from "../settings";
import { grep, GrepOutputMode } from "@oh-my-pi/pi-natives";

export { type FindToolInput, findSchema };
export {
	ContentSearch,
	type ContentSearchOptions,
	DEFAULT_FILE_LIMIT,
	type GrepToolInput,
	MULTI_FILE_PER_FILE_MATCHES,
	SINGLE_FILE_MATCHES,
} from "./content-search";
export {
	type GlobOperations,
	type GlobOperationsOptions,
	type GlobToolInput,
	type GlobToolOptions,
	NameSearch,
} from "./name-search";

/** Line ranges shown per hit in the model-facing text, strongest first. */
const RANGES_SHOWN = 3;

/**
 * Resolve `find.enabled` for a session: `auto` enables `find` only when the
 * judge role is backed by a working native System One model ({@link hasNativeJudge})
 * rather than a prompted small model or a native route that rejected the account.
 * Gates tool creation and the `find` hints in sibling tool prompts.
 */
export function isFindEnabled(session: ToolSession): boolean {
	return judgeGateOpen(
		cfgFindEnabled.get(session.settings),
		session.settings,
		session.modelRegistry,
		session.getActiveModel?.(),
	);
}

/**
 * Whether sibling tool descriptions (`grep`, `glob`, `bash`) point at `find`:
 * the prompt-frozen {@link ToolSession.findHintVisible} in a managed session,
 * else the live roster, else the setting.
 */
export function findHintVisible(session: ToolSession): boolean {
	return session.findHintVisible ?? session.isToolActive?.("find") ?? isFindEnabled(session);
}

/** Construction-time overrides; the Cursor bridge builds a scoped `find` per frame to honor the frame's context width and match cap. */
export interface FindToolOptions {
	content?: ContentSearchOptions;
	literalGrep?: typeof grep;
}
/** Unified search: judged semantic search, exact content search and exact name matching behind one tool; {@link resolveFindCall} picks the engine. */
export class FindTool implements AgentTool<typeof findSchema, FindAnyDetails> {
	readonly name = "find";
	readonly approval = (args: unknown) => {
		const params = (args ?? {}) as FindToolInput;
		return searchPathTier({ path: scopeWithGlob(params.path, params.glob) });
	};
	/** `always-ask-cached` keys: whatever the engine this call routes to would key. */
	readonly approvalCacheTargets = (args: unknown): readonly string[] | undefined => {
		const params = (args ?? {}) as FindToolInput;
		const mode = inferFindMode(params);
		if (mode === "content") return this.#content.approvalCacheTargets(contentParams(params));
		if (mode === "names") return this.#names.approvalCacheTargets(nameParams(params));
		return searchApprovalCacheTargets(params.path ? [params.path] : [], this.session.cwd, entry => entry);
	};
	readonly loadMode = "essential";
	readonly label = "Find";
	readonly summary = "Search files: by description (judged), by regex over contents, or by name/glob";
	readonly description = findDescription;
	readonly parameters = findSchema;
	readonly strict = true;

	readonly #content: ContentSearch;
	readonly #names: NameSearch;
	readonly literalGrep: typeof grep;

	constructor(
		private readonly session: ToolSession,
		options?: FindToolOptions,
	) {
		this.#content = new ContentSearch(session, options?.content);
		this.literalGrep = options?.literalGrep ?? grep;
		this.#names = new NameSearch(session, { rootPathAlias: true });
	}

	async execute(
		toolCallId: string,
		params: FindToolInput,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<FindAnyDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<FindAnyDetails>> {
		const { mode, notes } = resolveFindCall(params);
		let result: AgentToolResult<FindAnyDetails>;
		if (mode === "content") {
			const run = await this.#content.execute(toolCallId, contentParams(params), signal, undefined, context);
			result = { ...run, details: run.details && { ...run.details, mode } };
		} else if (mode === "names") {
			const run = await this.#names.execute(toolCallId, nameParams(params), signal, undefined, context);
			result = { ...run, details: run.details && { ...run.details, mode } };
		} else {
			result = await this.#executeSemantic(toolCallId, params, signal, onUpdate);
		}
		return notes.length === 0
			? result
			: { ...result, content: [...result.content, { type: "text", text: notes.join("\n") }] };
	}

	async #executeSemantic(
		toolCallId: string,
		params: FindToolInput,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<FindAnyDetails>,
	): Promise<AgentToolResult<FindToolDetails>> {
		const query = (params.query ?? "").trim();
		const cwd = this.session.cwd;
		const rawScopeInput = params.path === undefined ? "" : normalizePathLikeInput(params.path);
		// Host paths stay native; internal URLs (`local://`, `omp://`, …) are
		// listed, scanned, and read in place through the URL filesystem.
		const filesystem = new InternalUrlFilesystem({
			context: sessionResolveContext(this.session, { signal, containSkillPaths: true }),
			tier: resolveToolTier(this, params),
		});
		const root = await resolveSearchRoot(filesystem, rawScopeInput, cwd);
		const scopePath =
			root.path === path.resolve(cwd)
				? undefined
				: formatPathRelativeToCwd(root.path, cwd, { trailingSlash: root.type === "directory" });
		const registry = this.session.modelRegistry;
		if (!registry) throw new ToolError("find has no model registry to resolve a judge from");
		const sessionModel = this.session.getActiveModel?.();
		const rejected = nativeJudgeRejection(this.session.settings, registry, sessionModel);
		if (rejected) {
			throw new ToolError(
				`find is disabled for this session: judge ${rejected}. \`query\` needs a judge model; use \`pattern\` (regex over contents) or \`glob\` (names), which need none.`,
			);
		}
		const judgeDeps: JudgeDeps = {
			settings: this.session.settings,
			registry,
			sessionModel,
			sessionId: this.session.getSessionId?.() ?? undefined,
			purpose: "find",
			onUsage: journalJudgmentUsage(this.session.sessionManager),
			telemetry: this.session.getTelemetry?.(),
			cache: sharedJudgmentCache(),
			costGate: this.session.costGate,
		};
		const judge = resolveJudge(judgeDeps);
		const verifyModel = cfgFindVerifyModel.get(this.session.settings)?.trim();
		const verifyJudge = verifyModel ? resolveJudge({ ...judgeDeps, leadModel: verifyModel }) : undefined;
		const experiment = this.session.spotlight;
		const started = performance.now();
		const timeoutMs = cfgFindTimeoutMs.get(this.session.settings);
		const deadline = AbortSignal.timeout(timeoutMs);
		// The phase the deadline interrupts, named when nothing was verified before it.
		let phase = "lexical scan";
		let result: CascadeResult | undefined;
		try {
			result = await runCascade({
				root,
				filesystem,
				query,
				extraKeywords: params.grep_keywords ?? [],
				judge,
				verifyJudge,
				spotlight: experiment ? { client: experiment.client, thinking: experiment.thinking } : undefined,
				includeHidden: false,
				signal,
				deadline,
				threshold: cfgFindHitThreshold.get(this.session.settings),
				onProgress: message => {
					// Keep the phase the deadline interrupted; the cascade still reads files after it.
					if (!deadline.aborted) phase = message;
					onUpdate?.({ content: [{ type: "text", text: message }] });
				},
			});
		} catch (error) {
			// A deadline or a stopped model step both end in a bounded literal search below.
			if (!deadline.aborted && !signal?.aborted) throw error;
		}
		// No cascade result: the deadline fired before one existed, or the model step was stopped.
		if (!result || result.timeout?.passages === 0) {
			const cause = signal?.aborted ? "find aborted" : `find timed out at "${phase}"`;
			const fallbackKeywords = (params.grep_keywords ?? []).filter(keyword => keyword.length > 0);
			if (fallbackKeywords.length === 0) {
				return toolResult<FindToolDetails>()
					.text(`${cause}; no grep_keywords supplied. Use find with pattern/glob for a literal search.`)
					.done();
			}
			// A stopped model step must not cancel the bounded literal search.
			const literal = await this.literalGrep({
				pattern: fallbackKeywords.map(escapeRegex).join("|"),
				path: root.path,
				ignoreCase: true,
				hidden: false,
				gitignore: true,
				mode: GrepOutputMode.Content,
				maxCount: 200,
				maxColumns: 160,
				timeoutMs: 30_000,
				filesystem: filesystem.shellFilesystem(),
			});
			const rows = literal.matches.map(match => {
				const rel = formatPathRelativeToCwd(resolveSearchResultPath(root.path, match.path), cwd);
				return `${rel}:${match.lineNumber}  ${match.line}`;
			});
			return toolResult<FindToolDetails>()
				.text(
					[
						`${cause}; showing literal matches for: ${fallbackKeywords.join(", ")} (not semantically judged).`,
						...(rows.length > 0 ? rows : ["No literal keyword hits."]),
						...(literal.limitReached ? ["Literal keyword hits truncated at 200 matches."] : []),
					].join("\n"),
				)
				.done();
		}
		const elapsedMs = performance.now() - started;
		const { stats, threshold, keywords, coverage, ranking, timeout } = result;
		experiment?.log(SPOTLIGHT_ENTRY.find, {
			toolCallId,
			ranker: ranking.ranker,
			candidates: ranking.candidates,
			read: ranking.read,
			hits: result.hits.length,
			spotlightMs: ranking.spotlight?.ms,
			spotlightTokens: ranking.spotlight?.inputTokens,
			spotlightCostUsd: ranking.spotlight?.costUsd,
			spotlightError: ranking.spotlight?.error,
			judgeRequests: stats.requests,
			judgeRequestsSaved: ranking.judgeRequestsSaved,
			judgeCostUsd: stats.cost - (ranking.spotlight?.costUsd ?? 0),
			elapsedMs: Math.round(elapsedMs),
		});
		// Cascade paths are root-relative; the model and renderer want paths
		// `read` resolves (cwd-relative files, URLs under URL scopes, including
		// with `:start-end` selectors) without knowing the scope.
		const hits = result.hits.map(hit => ({
			...hit,
			rel: formatPathRelativeToCwd(resolveSearchResultPath(root.path, hit.rel), cwd),
		}));
		const lexicalFallback = result.lexicalFallback.map(match => ({
			...match,
			rel: formatPathRelativeToCwd(resolveSearchResultPath(root.path, match.rel), cwd),
		}));
		const details: FindToolDetails = {
			query,
			keywords,
			threshold,
			hits,
			lexicalFallback,
			coverage,
			stats,
			timeout,
			elapsedMs,
			cwd,
			scopePath,
		};
		const where = scopePath === undefined ? "" : ` in ${scopePath}`;
		const out: string[] = [];
		const disabled =
			coverage === "unavailable" ? nativeJudgeRejection(this.session.settings, registry, sessionModel) : undefined;
		if (disabled) {
			out.push(
				`find is disabled for this session: judge ${disabled}. Nothing was judged for "${query}"${where}; use \`pattern\` (regex over contents) instead, which needs no judge.`,
			);
		} else if (coverage === "unavailable") {
			out.push(
				`find unavailable for "${query}"${where}: all ${stats.requests} judge requests failed, nothing was judged. This is not evidence of absence; use \`pattern\` (exact regex, no judge) to search directly.`,
			);
		} else if (stats.listed === 0) {
			out.push(
				`no eligible files${where || " in the workspace"}: find skips gitignored, hidden, binary and credential files and build/vendor dirs (dist, build, out, target, node_modules, …). \`pattern\` or \`glob\` with \`gitignore: false\` searches them.`,
			);
		} else if (hits.length === 0) {
			out.push(`no hits for "${query}"${where} (τ ${threshold.toFixed(2)})`);
			if (stats.filesVerified < stats.listed) {
				out.push(
					`not exhaustive: passages were verified in ${stats.filesVerified} of ${stats.listed} eligible files; the others may still match. Narrow \`path\` or use \`pattern\`.`,
				);
			}
		} else {
			out.push(`${hits.length} hit(s) for "${query}"${where} (τ ${threshold.toFixed(2)}), strongest first`);
		}
		if (timeout && timeout.passages > 0) {
			out.push(
				`partial: timed out after ${formatDuration(timeoutMs)} with ${timeout.verified} of ${timeout.passages} passages verified; unverified files may still match. Narrow \`path\` for a complete search.`,
			);
		}
		if (coverage === "partial" && stats.failed > 0) {
			out.push(
				`partial: ${stats.failed} of ${stats.requests} judge requests failed; unjudged files may still match`,
			);
		}
		if (hits.length > 0) out.push("");
		for (const hit of hits) {
			const seen = hit.truncated ? `${hit.linesSeen} lines judged, partial` : `${hit.linesSeen} lines judged`;
			out.push(`${hit.rel}  ${hit.contentScore.toFixed(2)}  ${seen}`);
			for (const range of rankedHeat(hit.ranges, RANGES_SHOWN)) {
				const span = range.start === range.end ? String(range.start) : `${range.start}-${range.end}`;
				out.push(`  ${hit.rel}:${span}  ${range.p.toFixed(2)}  ${range.snippet}`);
			}
		}
		if (lexicalFallback.length > 0) {
			out.push("", "unranked literal keyword matches (not semantically judged):");
			for (const match of lexicalFallback) out.push(`  ${match.rel}:${match.line}  ${match.snippet}`);
		}
		const unanswered = stats.unanswered > 0 ? ` · ${stats.unanswered} unanswered` : "";
		out.push(
			"",
			`listed ${stats.listed} · scored ${stats.judged} filenames · read ${stats.filesRead} files (${formatBytes(stats.fileBytes)}) · verified ${stats.windowsJudged} passages · ${stats.requests} requests${unanswered} · ${formatNumber(stats.inputTokens)} tokens · $${stats.cost.toFixed(4)} · ${formatDuration(elapsedMs)} wall / ${formatDuration(stats.apiMs)} api`,
		);
		if (stats.failures.length > 0) out.push("failures:", ...stats.failures.map(failure => `  ${failure}`));
		const builder = toolResult(details).text(out.join("\n"));
		if (coverage === "unavailable") builder.error();
		else if (hits.length === 0) builder.useless();
		return builder.done();
	}
}
