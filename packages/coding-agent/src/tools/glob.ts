import { type GlobToolDetails, globSearchPath } from "./details/glob";
import { earlierCalls, fileOrder, OBSERVED_BY } from "./earlier-calls";
import * as fs from "node:fs";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import * as natives from "@oh-my-pi/pi-natives";
import { formatGroupedPaths, hasFsCode, isEnoent, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import { InternalUrlRouter, sessionResolveContext } from "../internal-urls";
import { InternalUrlFilesystem, type UrlFileStat, UrlFsError } from "../internal-urls/url-filesystem";
import { rejectNonLocalPathsForRev, resolveGitRev } from "./git-rev";
import globDescription from "../prompts/tools/glob.md" with { type: "text" };
import { truncateHead } from "./streaming-output";
import { sessionDelegationBias } from "../task/prompt-policy";
import { isScoutSpawnable } from "../task/spawn-policy";
import type { ToolSession } from ".";
import { resolveToolTier } from "./approval";
import { findHintVisible } from "./jfind";
import { applyListLimit } from "./list-limit";
import {
	assertNotFilesystemRoot,
	expandDelimitedPathEntries,
	formatPathRelativeToCwd,
	normalizePathLikeInput,
	parseFindPattern,
	partitionExistingPaths,
	resolveExplicitFindPatterns,
	resolveSearchBase,
	resolveSearchResultPath,
	searchPathTier,
} from "./path-utils";
import { searchApprovalCacheTargets, searchApprovalDetails } from "./search-approval-targets";
import { toPathList } from "../utils/render-utils";
import { ToolAbortError, throwIfAborted } from "./tool-errors";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

import { cfgTaskDisabledAgents } from "../task/settings";

const findSchema = type({
	"path?": "string",
	"hidden?": "boolean",
	"gitignore?": "boolean",
	"limit?": "number.integer >= 1",
	"rev?": "string",
});

export type GlobToolInput = typeof findSchema.infer;

/** Every `glob` argument, plus the `pattern` models pass for the glob itself; any other key is refused, not dropped unread. */
const GLOB_ARGUMENTS: ReadonlySet<string> = new Set(["path", "hidden", "gitignore", "limit", "pattern", "rev"]);

const DEFAULT_LIMIT = 200;
/** Most paths one call returns; a larger `limit` is clamped to it. */
const MAX_LIMIT = 200;
const DEFAULT_GLOB_TIMEOUT_MS = 5000;

/**
 * Pluggable operations for the find tool.
 * Override these to delegate file search to remote systems (e.g., SSH).
 */
export interface GlobOperations {
	/** Check if path exists */
	exists: (absolutePath: string) => Promise<boolean> | boolean;
	/** Optional stat for distinguishing files vs directories. */
	stat?: (
		absolutePath: string,
	) => Promise<{ isFile(): boolean; isDirectory(): boolean }> | { isFile(): boolean; isDirectory(): boolean };
	/** Find files matching glob pattern. Returns relative paths. */
	glob: (pattern: string, cwd: string, options: GlobOperationsOptions) => Promise<string[]> | string[];
}

/** Search policy the tool resolved for this call, plus the cancellation signal. */
export interface GlobOperationsOptions {
	/** Globs the tool always excludes. */
	ignore: string[];
	/** Effective result cap for this call, already clamped to the tool maximum. */
	limit: number;
	/** Include dotfiles. Resolved from the caller's `hidden`, defaulting to true. */
	hidden: boolean;
	/** Honour gitignore files. Resolved from the caller's `gitignore`, defaulting to true. */
	gitignore: boolean;
	/** Restrict matches to this entry type, including symlinks to that type. */
	fileType?: natives.FileType;
	/** Aborts when the caller cancels or when the tool's scan deadline expires.
	 * Backends are expected to stop on it; the tool does not wait for one that
	 * does not, but it still stops reporting at the deadline. */
	signal?: AbortSignal;
}

/**
 * Model-facing text for a scan that hit the tool deadline. Shared by the native
 * and custom backends so both describe the same failure the same way.
 */
function globTimeoutNotice(partialCount: number, timeoutMs: number): string {
	const seconds = timeoutMs % 1000 === 0 ? `${timeoutMs / 1000}` : (timeoutMs / 1000).toFixed(1);
	// Walk cost tracks directory-tree size, not pattern specificity: a
	// mtime-ranked scan cannot early-exit, so a "narrow" pattern over a
	// huge tree still times out. Say so instead of implying the pattern
	// was too broad.
	return partialCount > 0
		? `glob timed out after ${seconds}s; returning ${partialCount} partial matches — results are incomplete, scope to a deeper directory instead of retrying blindly`
		: `Glob timed out after ${seconds}s before finding any matches — the scan is incomplete, NOT proof of absence. The walk is bounded by directory size, not pattern width; scope the search to a deeper directory (e.g. \`sub/dir/*.ext\` instead of \`*.ext\` at a huge root).`;
}

export interface GlobToolOptions {
	/** Custom operations for find. Default: local filesystem + rg */
	operations?: GlobOperations;
	/** Remap slash-only paths to the session cwd before root-search validation. */
	rootPathAlias?: boolean;
	/** Glob backend (`natives.glob`). Override only in tests. */
	nativeGlob?: typeof natives.glob;
	/** Filesystem stat used before native scans. Override only in tests. */
	stat?: typeof fs.promises.stat;
	/** Native and user-facing scan timeout. Override only in tests. */
	timeoutMs?: number;
}

interface GlobTarget {
	searchPath: string;
	globPattern: string;
	hasGlob: boolean;
	directoryOnly?: boolean;
}

interface NativePreparedTarget {
	target: GlobTarget;
	result?: Array<{ path: string; mtime: number }>;
}

export class GlobTool implements AgentTool<typeof findSchema, GlobToolDetails> {
	readonly name = "glob";
	readonly approval = (args: unknown) => searchPathTier({ path: globSearchPath(args) });
	/**
	 * `always-ask-cached` keys: the folders and files this glob searches, so a
	 * folder grant recorded by a `read` (or by a grep) covers a search inside it
	 * and a search rooted at one file shares that file's read grant. Roots report
	 * the walkable base `parseFindPattern` finds — no glob is expanded — and each
	 * costs a single stat; see {@link searchApprovalCacheTargets}.
	 */
	readonly approvalCacheTargets = (args: unknown): readonly string[] | undefined => {
		const a = args as { rev?: string } | null | undefined;
		const rev = typeof a?.rev === "string" && a.rev.trim().length > 0 ? a.rev.trim() : undefined;
		return searchApprovalCacheTargets(
			toPathList(globSearchPath(args)),
			this.session.cwd,
			entry => parseFindPattern(entry).basePath,
			{
				isRecursive: entry => {
					const { globPattern } = parseFindPattern(entry);
					// A bare pattern recurses (`*.ts` matches at any depth); only a one-segment pattern
					// under an explicit base (`dir/*.ts`) stays inside the folder's own entries.
					return globPattern === "" || globPattern.includes("**");
				},
				rev,
			},
		);
	};
	readonly formatApprovalDetails = (args: unknown): string[] => {
		const a = args as { rev?: string } | null | undefined;
		return searchApprovalDetails(this.session.cwd, toPathList(globSearchPath(args)), undefined, a?.rev);
	};
	readonly loadMode = "essential";
	readonly label = "Glob";
	get description(): string {
		const hasFind = findHintVisible(this.session);
		const eagerDelegation = sessionDelegationBias(this.session) === "eager";
		const scoutAvailable = isScoutSpawnable(
			cfgTaskDisabledAgents.get(this.session.settings),
			this.session.getSessionSpawns?.() ?? "*",
		);
		// Every render input is a boolean; pack them so repeat reads skip the template render.
		const key = (hasFind ? 1 : 0) | (eagerDelegation ? 2 : 0) | (scoutAvailable ? 4 : 0);
		if (key !== this.#descriptionKey) {
			this.#description = prompt.render(globDescription, { hasFind, eagerDelegation, scoutAvailable });
			this.#descriptionKey = key;
		}
		return this.#description;
	}
	readonly parameters = findSchema;

	readonly strict = true;
	/**
	 * Unknown keys reach {@link execute} so a misplaced `pattern` is refused: the
	 * closed schema would drop it and list the whole tree instead. Arguments the
	 * agent loop could not repair arrive raw and are validated there too.
	 */
	readonly lenientArgValidation = true;

	readonly #customOps?: GlobOperations;
	readonly #rootPathAlias: boolean;
	readonly #nativeGlob: typeof natives.glob;
	readonly #stat: typeof fs.promises.stat;
	readonly #timeoutMs: number;
	#descriptionKey = -1;
	#description = "";

	constructor(
		private readonly session: ToolSession,
		options?: GlobToolOptions,
	) {
		this.#customOps = options?.operations;
		this.#rootPathAlias = options?.rootPathAlias === true;
		this.#nativeGlob = options?.nativeGlob ?? natives.glob;
		this.#stat = options?.stat ?? fs.promises.stat;
		this.#timeoutMs = options?.timeoutMs ?? DEFAULT_GLOB_TIMEOUT_MS;
		if (!Number.isFinite(this.#timeoutMs) || this.#timeoutMs <= 0) {
			throw new TypeError("Glob timeout must be a positive number");
		}
	}

	async execute(
		_toolCallId: string,
		params: typeof findSchema.infer,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<GlobToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<GlobToolDetails>> {
		const earlier =
			"rev" in params && params.rev !== undefined
				? earlierCalls(context, signal, fileOrder("read", []))
				: earlierCalls(context, signal, OBSERVED_BY.read);
		if (earlier) await earlier;
		const undeclared = Object.keys(params).filter(key => !GLOB_ARGUMENTS.has(key));
		if (undeclared.length > 0) {
			const keys = undeclared.map(key => `\`${key}\``).join(", ");
			throw new ToolError(`glob has no ${keys} argument; put the glob in \`path\``);
		}
		const { pattern, ...declared }: Record<string, unknown> = params;
		if (pattern !== undefined && typeof pattern !== "string") throw new ToolError("`pattern` must be a string glob");
		const validated = findSchema(declared);
		if (validated instanceof type.errors) throw new ToolError(validated.summary);
		const { limit, hidden, gitignore, rev } = validated;
		const pathInput = globSearchPath(params);
		if (rev !== undefined && this.#customOps?.glob) {
			throw new ToolError("Cannot combine `rev` with custom glob operations.");
		}
		throwIfAborted(signal);
		// Preparation still rejects immediately on caller abort. Once every
		// filesystem stat has settled, detach this proxy before launching native
		// scans so execute can drain each worker through the real caller signal.
		// Custom operations receive the combined signal via GlobOperationsOptions,
		// but keep immediate caller-abort coverage for their entire execution.
		const preparationController = !this.#customOps?.glob && signal ? new AbortController() : undefined;
		const abortPreparation = (): void => preparationController?.abort();
		if (preparationController && signal) {
			signal.addEventListener("abort", abortPreparation, { once: true });
		}
		const immediateAbortSignal = this.#customOps?.glob ? signal : preparationController?.signal;
		const execution = untilAborted(immediateAbortSignal, async () => {
			const formatScopePath = (targetPath: string): string => formatPathRelativeToCwd(targetPath, this.session.cwd);
			const scopedPaths = toPathList(pathInput);
			const effectivePaths = scopedPaths.length > 0 ? scopedPaths : ["."];
			const internalRouter = InternalUrlRouter.instance();
			const gitRev = rev !== undefined ? await resolveGitRev(this.session, rev, signal) : undefined;
			// Internal URLs resolve inside the native walk, bounded by the tier this call was approved at.
			const urlFilesystem = gitRev
				? undefined
				: new InternalUrlFilesystem({
						context: sessionResolveContext(this.session, { signal, containSkillPaths: true }),
						tier: resolveToolTier(this, params),
					});
			const rawPatternInputs = this.#customOps
				? effectivePaths
				: await expandDelimitedPathEntries(effectivePaths, this.session.cwd, {
						splitter: parseFindPattern,
						mixedLocalPaths: urlFilesystem,
						statFs: gitRev?.scopeFs,
					});
			const rawPatterns = rawPatternInputs.map(input => normalizePathLikeInput(input).replace(/\\/g, "/"));
			const aliasResolvedPatterns = this.#rootPathAlias
				? rawPatterns.map(pattern => (/^\/+$/.test(pattern) ? "." : pattern))
				: rawPatterns;
			// Without the alias a slash-only pattern is the root, refused before
			// resolveSearchBase would collapse it to the workspace.
			assertNotFilesystemRoot(aliasResolvedPatterns.filter(pattern => /^\/+$/.test(pattern)));
			const normalizedPatterns = aliasResolvedPatterns.map(pattern => internalRouter.normalize(pattern));
			if (normalizedPatterns.some(pattern => pattern.length === 0)) {
				throw new ToolError("`path` must contain non-empty globs or paths");
			}
			if (gitRev) {
				rejectNonLocalPathsForRev(normalizedPatterns);
			}

			// Tolerate missing entries in a multi-path call: skip ones whose base
			// directory is gone, and only error if every entry is missing. Single
			// missing path keeps the original ENOENT semantics — the user explicitly
			// asked about that one path, so silent empty results would be misleading.
			let missingPaths: string[] = [];
			let effectivePatterns = normalizedPatterns;
			if (normalizedPatterns.length > 1 && !this.#customOps) {
				const partition = await partitionExistingPaths(
					normalizedPatterns,
					this.session.cwd,
					parseFindPattern,
					gitRev ? gitRev.scopeFs : urlFilesystem!,
				);
				if (partition.valid.length === 0) {
					throw new ToolError(
						`None of the ${partition.missing.length} paths exist:\n${partition.missing.map(missing => `- ${missing}`).join("\n")}`,
					);
				}
				effectivePatterns = partition.valid;
				missingPaths = partition.missing;
			}

			const multiPattern = await resolveExplicitFindPatterns(effectivePatterns, this.session.cwd);
			const isSingle = !multiPattern;
			const targets: GlobTarget[] = multiPattern
				? multiPattern.targets.map(target => ({
						searchPath: target.basePath,
						globPattern: target.globPattern,
						hasGlob: target.hasGlob,
						directoryOnly: target.directoryOnly,
					}))
				: [
						(() => {
							const parsed = parseFindPattern(effectivePatterns[0] ?? ".");
							return {
								searchPath: resolveSearchBase(parsed.basePath, this.session.cwd),
								globPattern: parsed.globPattern,
								hasGlob: parsed.hasGlob,
								directoryOnly: parsed.directoryOnly,
							};
						})(),
					];
			const scopePath = multiPattern?.scopePath ?? formatScopePath(targets[0].searchPath);

			assertNotFilesystemRoot(targets.map(target => target.searchPath));

			const effectiveLimit = Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT);
			// Reported with the reached-limit notice so a caller that asked for more learns why a larger limit cannot help (#13263).
			const clampedFrom = limit !== undefined && limit > MAX_LIMIT ? limit : undefined;
			const includeHidden = hidden ?? true;
			const useGitignore = gitignore ?? true;
			const timeoutMs = this.#timeoutMs;
			const timeoutSignal = AbortSignal.timeout(timeoutMs);
			const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
			const formatMatchPath = (matchPath: string, base: string, fileType?: natives.FileType): string => {
				const hadTrailingSlash = matchPath.endsWith("/") || matchPath.endsWith("\\");
				return formatPathRelativeToCwd(resolveSearchResultPath(base, matchPath), this.session.cwd, {
					trailingSlash: fileType === natives.FileType.Dir || hadTrailingSlash,
				});
			};

			const missingPathsNote =
				missingPaths.length > 0 ? `Skipped missing paths: ${missingPaths.join(", ")}` : undefined;
			// An empty result after delimiter recovery split one entry must say so,
			// or a parsing effect reads as proof of absence (issue #12179).
			const splitNote =
				rawPatternInputs.length > effectivePaths.length && effectivePaths.some(entry => /\s/.test(entry))
					? `\`path\` was split into ${rawPatternInputs.length} entries: ${rawPatternInputs.map(entry => `\`${entry}\``).join(", ")}; to match a space inside one name, use \`?\``
					: undefined;

			const buildResult = (
				files: string[],
				opts?: { notice?: string; forceTruncated?: boolean; timedOut?: boolean },
			): AgentToolResult<GlobToolDetails> => {
				const notice = opts?.notice;
				const forceTruncated = opts?.forceTruncated ?? false;
				if (files.length === 0) {
					const details: GlobToolDetails = {
						scopePath,
						fileCount: 0,
						files: [],
						truncated: forceTruncated,
						timedOut: opts?.timedOut || undefined,
						cwd: this.session.cwd,
						missingPaths: missingPaths.length > 0 ? missingPaths : undefined,
						...(gitRev ? { rev: gitRev.rev } : {}),
					};
					// A timed-out empty result is an incomplete scan, not a verified
					// absence — never emit the definitive "No files found" claim next
					// to a timeout notice (the two statements contradict each other).
					const parts = opts?.timedOut ? [] : ["No files found matching pattern"];
					if (splitNote) parts.push(splitNote);
					if (notice) parts.push(notice);
					if (missingPathsNote) parts.push(missingPathsNote);
					// Zero results is useless regardless of notices: the follow-up
					// call has already corrected course by the time compaction runs.
					return toolResult(details).text(parts.join("\n")).useless().done();
				}

				const listLimit = applyListLimit(files, { limit: effectiveLimit });
				const limited = listLimit.items;
				const limitMeta = listLimit.meta;
				const baseOutput = formatGroupedPaths(limited);
				const trailingNotes: string[] = [];
				if (notice) trailingNotes.push(notice);
				if (missingPathsNote) trailingNotes.push(missingPathsNote);
				const rawOutput = trailingNotes.length > 0 ? `${baseOutput}\n\n${trailingNotes.join("\n")}` : baseOutput;
				const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });

				const details: GlobToolDetails = {
					scopePath,
					fileCount: limited.length,
					files: limited,
					truncated: Boolean(forceTruncated || limitMeta.resultLimit || truncation.truncated),
					timedOut: opts?.timedOut || undefined,
					resultLimitReached: limitMeta.resultLimit?.reached,
					truncation: truncation.truncated ? truncation : undefined,
					cwd: this.session.cwd,
					missingPaths: missingPaths.length > 0 ? missingPaths : undefined,
					...(gitRev ? { rev: gitRev.rev } : {}),
				};

				// Cap the doubled suggestion at MAX_LIMIT; once the reached count
				// is already the cap there is no larger usable limit, so suppress
				// the advice rather than recommend a value that clamps back (#13263).
				const reachedLimit = limitMeta.resultLimit;
				const cappedSuggestion =
					reachedLimit === undefined ? undefined : Math.min(reachedLimit.reached * 2, MAX_LIMIT);
				const resultLimitInput =
					reachedLimit === undefined
						? undefined
						: cappedSuggestion !== undefined && cappedSuggestion > reachedLimit.reached
							? { reached: reachedLimit.reached, suggestion: cappedSuggestion }
							: { reached: reachedLimit.reached, suggestion: null, requested: clampedFrom };
				const resultBuilder = toolResult(details)
					.text(truncation.content)
					.limits({ resultLimit: resultLimitInput });
				if (truncation.truncated) {
					resultBuilder.truncation(truncation, { direction: "head" });
				}

				return resultBuilder.done();
			};

			// Walk each user path as its own root and run the globs concurrently.
			// Collapsing multiple paths to a shared base would force the walker to
			// traverse and stat every unrelated sibling under that ancestor; per-path
			// roots keep each scan bounded to exactly what the user asked for.
			if (this.#customOps?.glob) {
				const customOps = this.#customOps;
				let customTimedOut = false;
				// A custom backend is third-party code that may never settle and is
				// under no obligation to honour the signal, so never await one
				// outright: race every call against the tool deadline instead. The
				// detached operation keeps a settlement handler attached, so a late
				// rejection lands there instead of becoming an unhandled rejection
				// after we returned.
				//
				// An unanswered call resolves to `{ timedOut: true }` rather than to a
				// stand-in value. A stand-in is a lie the caller cannot see: reading
				// "the deadline fired" as "the path is absent" turned a slow `exists()`
				// into `Path not found: <root>`, telling the model a directory is gone
				// when the scan merely ran out of time. Absence and timeout are
				// different user-facing outcomes, so each call site decides.
				type CustomCall<T> = { timedOut: false; value: T } | { timedOut: true; value?: never };
				const runCustom = async <T>(operation: Promise<T>): Promise<CustomCall<T>> => {
					const settled = operation.then(
						value => ({ kind: "settled" as const, value }),
						(error: unknown) => ({ kind: "failed" as const, error }),
					);
					const ABORTED = Symbol("custom-glob-aborted");
					const { promise: aborted, resolve: resolveAborted } = Promise.withResolvers<typeof ABORTED>();
					const onAbort = (): void => resolveAborted(ABORTED);
					if (combinedSignal.aborted) resolveAborted(ABORTED);
					else combinedSignal.addEventListener("abort", onAbort, { once: true });
					try {
						const outcome = await Promise.race([settled, aborted]);
						if (outcome === ABORTED) {
							if (signal?.aborted) throw new ToolAbortError();
							customTimedOut = true;
							return { timedOut: true };
						}
						if (outcome.kind === "failed") throw outcome.error;
						return { timedOut: false, value: outcome.value };
					} finally {
						combinedSignal.removeEventListener("abort", onAbort);
					}
				};
				const perTarget = await Promise.all(
					targets.map(async target => {
						const exists = await runCustom(Promise.resolve(customOps.exists(target.searchPath)));
						if (exists.timedOut) return [] as string[];
						if (!exists.value) {
							if (isSingle) throw new ToolError(`Path not found: ${scopePath}`);
							return [] as string[];
						}
						if (!target.hasGlob && customOps.stat) {
							const stat = await runCustom(Promise.resolve(customOps.stat(target.searchPath)));
							if (stat.timedOut) return [] as string[];
							if (stat.value.isFile()) return [formatScopePath(target.searchPath)];
						}
						const fileType = target.directoryOnly ? natives.FileType.Dir : undefined;
						const results = await runCustom(
							Promise.resolve(
								customOps.glob(target.globPattern, target.searchPath, {
									ignore: ["**/node_modules/**", "**/.git/**"],
									limit: effectiveLimit,
									hidden: includeHidden,
									gitignore: useGitignore,
									fileType,
									signal: combinedSignal,
								}),
							),
						);
						if (results.timedOut) return [] as string[];
						return results.value.map(matchPath => formatMatchPath(matchPath, target.searchPath, fileType));
					}),
				);
				const seen = new Set<string>();
				const merged: string[] = [];
				for (const group of perTarget) {
					for (const entry of group) {
						if (seen.has(entry)) continue;
						seen.add(entry);
						merged.push(entry);
					}
				}
				if (customTimedOut) {
					// Roots that finished before the deadline still count: report them
					// as incomplete rather than throwing the partial work away.
					return buildResult(merged, {
						notice: globTimeoutNotice(merged.length, timeoutMs),
						forceTruncated: true,
						timedOut: true,
					});
				}
				return buildResult(merged);
			}

			const preparedTargets: NativePreparedTarget[] = await Promise.all(
				targets.map(async target => {
					throwIfAborted(signal);
					let stat: UrlFileStat;
					if (gitRev) {
						try {
							const revStat = await gitRev.scopeFs.stat(target.searchPath);
							stat = { type: revStat.type, size: revStat.size, mtimeMs: 0 };
						} catch (err) {
							if (err instanceof UrlFsError && err.code === "ENOENT") {
								if (isSingle) throw new ToolError(`Path not found: ${scopePath}`);
								return { target, result: [] };
							}
							throw err;
						}
					} else if (internalRouter.canHandle(target.searchPath)) {
						// A URL failure carries its handler's diagnosis (a missing `local://` file, a `skill://` URL without a name).
						stat = await urlFilesystem!.stat(target.searchPath).catch((err: unknown) => {
							throw new ToolError(
								`Cannot glob ${target.searchPath}: ${err instanceof Error ? err.message : String(err)}`,
							);
						});
					} else {
						try {
							const hostStat = await this.#stat(target.searchPath);
							stat = {
								type: hostStat.isDirectory() ? "directory" : hostStat.isFile() ? "file" : "other",
								size: hostStat.size,
								mtimeMs: hostStat.mtimeMs,
							};
						} catch (err) {
							// ENAMETOOLONG can never name a real target; surface a clean
							// "Path not found" instead of leaking the raw errno (issue #7597).
							if (isEnoent(err) || hasFsCode(err, "ENAMETOOLONG")) {
								if (isSingle) throw new ToolError(`Path not found: ${scopePath}`);
								return { target, result: [] };
							}
							throw err;
						}
					}
					if (!target.hasGlob && stat.type === "file") {
						return {
							target,
							result: [{ path: formatScopePath(target.searchPath), mtime: stat.mtimeMs }],
						};
					}
					if (stat.type !== "directory") {
						if (isSingle) throw new ToolError(`Path is not a directory: ${target.searchPath}`);
						return { target, result: [] };
					}
					return { target };
				}),
			);
			const nativeScanPending = preparedTargets.some(prepared => prepared.result === undefined);
			if (nativeScanPending && preparationController && signal) {
				signal.removeEventListener("abort", abortPreparation);
			}
			throwIfAborted(signal);

			const onUpdateMatches: string[] = [];
			const onUpdateMtimes: number[] = [];
			const updateIntervalMs = 200;
			let lastUpdate = 0;
			const emitUpdate = () => {
				if (!onUpdate) return;
				const now = Date.now();
				if (now - lastUpdate < updateIntervalMs) return;
				lastUpdate = now;
				const details: GlobToolDetails = {
					scopePath,
					fileCount: onUpdateMatches.length,
					files: onUpdateMatches.slice(),
					truncated: false,
				};
				onUpdate({
					content: [{ type: "text", text: onUpdateMatches.join("\n") }],
					details,
				});
			};
			const streamed = new Set<string>();
			const makeOnMatch =
				(formatTargetMatch: (match: natives.GlobMatch) => string) =>
				(err: Error | null, match: natives.GlobMatch | null): void => {
					if (err || combinedSignal.aborted || !match?.path) return;
					const relativePath = formatTargetMatch(match);
					if (streamed.has(relativePath)) return;
					streamed.add(relativePath);
					onUpdateMatches.push(relativePath);
					onUpdateMtimes.push(match.mtime ?? 0);
					emitUpdate();
				};

			let timedOut = false;
			const runTarget = async (prepared: NativePreparedTarget): Promise<Array<{ path: string; mtime: number }>> => {
				if (prepared.result) return prepared.result;
				const { target } = prepared;
				// Native streams exactly the matches it returns; the streamed update and
				// the final list share one formatting pass per raw path (a path's file
				// type is fixed within one walk).
				const formattedPaths = new Map<string, string>();
				const formatTargetMatch = (match: natives.GlobMatch): string => {
					let formatted = formattedPaths.get(match.path);
					if (formatted === undefined) {
						formatted = formatMatchPath(match.path, target.searchPath, match.fileType);
						formattedPaths.set(match.path, formatted);
					}
					return formatted;
				};
				try {
					const result = await this.#nativeGlob(
						{
							pattern: target.globPattern,
							path: target.searchPath,
							fileType: target.directoryOnly ? natives.FileType.Dir : undefined,
							hidden: includeHidden,
							maxResults: effectiveLimit,
							sortByMtime: !gitRev,
							gitignore: useGitignore,
							// parseFindPattern explicitly prepends "**/" when the user's
							// pattern begins with a glob (so `*.ts` becomes `**/*.ts`).
							// Anything that arrives here without "**/" was scoped to a
							// single directory by the user (e.g. `dir/*`); disable the
							// native auto-recursion so `dir/*` does not silently match
							// `dir/sub/nested.ts`.
							recursive: false,
							followLinks: target.searchPath.startsWith("skill://"),
							// `node_modules/**/x` scopes the walk to node_modules, whose nested
							// node_modules the native walk would otherwise prune.
							includeNodeModules: target.searchPath.split(/[\\/]/).includes("node_modules") || undefined,
							signal: combinedSignal,
							timeoutMs,
							filesystem: gitRev ? undefined : urlFilesystem!.shellFilesystem(),
							gitTree: gitRev?.gitTree,
						},
						makeOnMatch(formatTargetMatch),
					);
					throwIfAborted(signal);
					const out: Array<{ path: string; mtime: number }> = [];
					for (const match of result.matches) {
						if (!match.path) continue;
						out.push({ path: formatTargetMatch(match), mtime: match.mtime ?? 0 });
					}
					return out;
				} catch (error) {
					const nativeAbort =
						error instanceof Error &&
						(error.name === "AbortError" || error.name === "TimeoutError" || error.message.includes("Aborted:"));
					if (nativeAbort) {
						if (
							!signal?.aborted &&
							(timeoutSignal.aborted || (error instanceof Error && error.message.includes("Aborted: Timeout")))
						) {
							timedOut = true;
							return [];
						}
						throw new ToolAbortError();
					}
					throw error;
				}
			};

			const settledTargets = await Promise.allSettled(preparedTargets.map(runTarget));
			const perTarget = settledTargets.map(result => {
				if (result.status === "rejected") throw result.reason;
				return result.value;
			});

			if (timedOut) {
				// Drain the partial matches accumulated during streaming and return them
				// instead of throwing — empty results after a multi-second wait force the
				// caller to retry blind, which is the worst possible outcome.
				const partial = onUpdateMatches.map((entry, index) => ({ p: entry, m: onUpdateMtimes[index] ?? 0 }));
				partial.sort((a, b) => b.m - a.m);
				const sortedPaths = partial.map(entry => entry.p);
				return buildResult(sortedPaths, {
					notice: globTimeoutNotice(sortedPaths.length, timeoutMs),
					forceTruncated: true,
					timedOut: true,
				});
			}

			// Merge per-target results: native glob already ranks each target's own
			// matches by mtime and caps them at the limit, so a global mtime re-sort
			// plus dedup yields the correct top-N across all roots.
			const seen = new Set<string>();
			const merged: Array<{ path: string; mtime: number }> = [];
			for (const group of perTarget) {
				for (const entry of group) {
					if (seen.has(entry.path)) continue;
					seen.add(entry.path);
					merged.push(entry);
				}
			}
			merged.sort((a, b) => b.mtime - a.mtime);
			return buildResult(merged.map(entry => entry.path));
		});
		return execution.finally(() => {
			signal?.removeEventListener("abort", abortPreparation);
		});
	}
}
