import * as fs from "node:fs";
import type { AstEditToolDetails } from "./details/ast-edit";
import { isReadableUrlPath } from "./details/read";
import { earlierCalls, OBSERVED_BY } from "./earlier-calls";
import { type } from "@oh-my-pi/omptype";
import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolApprovalDecision,
} from "@oh-my-pi/pi-agent-core";
import type { ToolExample } from "@oh-my-pi/pi-ai";
import { type AstReplaceChange, type AstReplaceFileChange, astEdit, type ShellFilesystem } from "@oh-my-pi/pi-natives";

import { $envpos, hasFsCode, isEnoent, isRecord, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import { getEditStore } from "../edit/store";
import { normalizeToLF } from "../edit/normalize";
import { InternalUrlRouter, type ResolveContext, sessionResolveContext } from "../internal-urls";
import { InternalUrlFilesystem } from "../internal-urls/url-filesystem";
import { formatHashlineHeader } from "./hashline-format";

import astEditDescription from "../prompts/tools/ast-edit.md" with { type: "text" };

import { resolveFileDisplayMode } from "../utils/file-display-mode";
import { missingGrammarsNote, rerunWithGrammars } from "../utils/grammars";
import type { ToolSession } from ".";
import { resolveToolTier, strictestApproval, truncateForPrompt } from "./approval";
import { approvalDirectoryKey } from "./approval-cache";
import { approvalTargetKey, approvalTreeSearchKey, isApprovalPublicUrl } from "./approval-targets";
import { parseReadUrlTarget } from "./fetch";
import { type FileSnapshot, readSnapshot } from "../commit/selective/journal";
import { createFileRecorder, formatResultPath, resultSnapshotPath } from "./file-recorder";
import { formatGroupedFiles } from "./grouped-file-output";

import {
	expandDelimitedPathEntries,
	hasGlobPathChars,
	isInternalUrlPath,
	normalizePathLikeInput,
	parseSearchPath,
	relativeSearchResultPath,
	resolveTargetResultPath,
	resolveToCwd,
	resolveToolSearchScope,
} from "./path-utils";
import {
	capParseErrors,
	formatCodeFrameLine,
	formatParseErrors,
	splitTopLevelDelimitedPath,
} from "../utils/render-utils";
import { formatCount } from "@oh-my-pi/pi-utils";
import { enforcePlanModeWrite } from "./plan-mode-guard";
import { PREVIEW_PENDING_NOTICE, queueResolveHandler } from "./resolve";
import { approvalRootCandidates } from "./search-approval-targets";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

const astEditOpSchema = type({
	pat: type("string").describe("ast pattern"),
	out: type("string").describe("replacement template"),
});

const astEditSchema = type({
	ops: astEditOpSchema.array().atLeastLength(1).describe("rewrite ops"),
	paths: type("string")
		.describe("file, directory, glob, or internal URL to rewrite")
		.array()
		.atLeastLength(1)
		.describe("files, directories, globs, or internal URLs to rewrite"),
});

interface AstEditCallOptions {
	rewrites: Record<string, string>;
	dryRun: boolean;
	maxFiles: number;
	failOnParseError: boolean;
	signal?: AbortSignal;
	filesystem: ShellFilesystem;
}

interface AstEditAggregatedResult {
	changes: AstReplaceChange[];
	fileChanges: AstReplaceFileChange[];
	totalReplacements: number;
	filesTouched: number;
	filesSearched: number;
	applied: boolean;
	limitReached: boolean;
	parseErrors?: string[];
	missingGrammars?: string[];
}

async function runAstEditTargets(
	targets: Array<{ basePath: string; glob?: string; isDirectory: boolean }>,
	commonBasePath: string,
	options: AstEditCallOptions,
): Promise<AstEditAggregatedResult> {
	const aggregatedChanges: AstReplaceChange[] = [];
	const fileCounts = new Map<string, number>();
	const parseErrors: string[] = [];
	const missingGrammars = new Set<string>();
	let totalReplacements = 0;
	let filesSearched = 0;
	let limitReached = false;
	let applied = !options.dryRun;
	// Stage every target before writing any: a target whose rewrite fails
	// (an ambiguous overlap) must not leave the targets before it written.
	if (!options.dryRun && targets.length > 1) {
		for (const target of targets) {
			await astEdit({
				rewrites: options.rewrites,
				path: target.basePath,
				glob: target.glob,
				dryRun: true,
				maxFiles: options.maxFiles,
				failOnParseError: options.failOnParseError,
				signal: options.signal,
				filesystem: options.filesystem,
			});
		}
	}
	for (const target of targets) {
		const targetResult = await astEdit({
			rewrites: options.rewrites,
			path: target.basePath,
			glob: target.glob,
			dryRun: options.dryRun,
			maxFiles: options.maxFiles,
			failOnParseError: options.failOnParseError,
			signal: options.signal,
			filesystem: options.filesystem,
		});
		totalReplacements += targetResult.totalReplacements;
		filesSearched += targetResult.filesSearched;
		limitReached = limitReached || targetResult.limitReached;
		applied = applied && targetResult.applied;
		if (targetResult.parseErrors) parseErrors.push(...targetResult.parseErrors);
		for (const language of targetResult.missingGrammars ?? []) missingGrammars.add(language);
		for (const change of targetResult.changes) {
			const absolute = resolveTargetResultPath(target, change.path);
			aggregatedChanges.push({ ...change, path: relativeSearchResultPath(commonBasePath, absolute) });
		}
		for (const fileChange of targetResult.fileChanges) {
			const absolute = resolveTargetResultPath(target, fileChange.path);
			const rebased = relativeSearchResultPath(commonBasePath, absolute);
			fileCounts.set(rebased, (fileCounts.get(rebased) ?? 0) + fileChange.count);
		}
	}
	const fileChanges: AstReplaceFileChange[] = Array.from(fileCounts, ([changePath, count]) => ({
		path: changePath,
		count,
	}));
	return {
		changes: aggregatedChanges,
		fileChanges,
		totalReplacements,
		filesTouched: fileChanges.length,
		filesSearched,
		applied,
		limitReached,
		parseErrors: parseErrors.length > 0 ? parseErrors : undefined,
		missingGrammars: missingGrammars.size > 0 ? [...missingGrammars] : undefined,
	};
}

function runAstEditOnce(
	targets: Array<{ basePath: string; glob?: string; isDirectory: boolean }> | undefined,
	resolvedSearchPath: string,
	globFilter: string | undefined,
	options: AstEditCallOptions,
): Promise<AstEditAggregatedResult> {
	if (targets) {
		return runAstEditTargets(targets, resolvedSearchPath, options);
	}
	return astEdit({
		rewrites: options.rewrites,
		path: resolvedSearchPath,
		glob: globFilter,
		dryRun: options.dryRun,
		maxFiles: options.maxFiles,
		failOnParseError: options.failOnParseError,
		signal: options.signal,
		filesystem: options.filesystem,
	});
}

/** Targets one raw `paths` entry can expand into at execution time, for fail-closed write-tier checks. */
function writeTierTargetsForEntry(entry: string): string[] {
	const normalized = normalizePathLikeInput(entry);
	if (isInternalUrlPath(normalized)) {
		const parts = splitTopLevelDelimitedPath(normalized, "semicolon")
			.map(normalizePathLikeInput)
			.filter(part => part.length > 0);
		if (parts.length > 1 && parts.every(isInternalUrlPath)) return parts;
		return [normalized];
	}
	const targets = [normalized];
	for (const candidate of approvalRootCandidates(normalized).slice(1)) {
		if (isInternalUrlPath(candidate)) targets.push(candidate);
	}
	return targets;
}

function tryStatSync(absolutePath: string): fs.Stats | "missing" | "ambiguous" {
	try {
		return fs.statSync(absolutePath);
	} catch (err) {
		return isEnoent(err) || hasFsCode(err, "ENAMETOOLONG") ? "missing" : "ambiguous";
	}
}

function astEditPartResolvesSync(entry: string, cwd: string): boolean {
	if (isInternalUrlPath(entry)) return true;
	const { basePath } = parseSearchPath(entry);
	return tryStatSync(resolveToCwd(basePath, cwd)) !== "missing";
}

function trySplitAstEditEntrySync(
	entry: string,
	cwd: string,
	mode: "semicolon" | "comma" | "whitespace" | "mixed",
	requirement: "all" | "some" | "none",
): string[] | null {
	const rawParts = splitTopLevelDelimitedPath(entry, mode);
	if (rawParts.length < 2) return null;
	const parts = rawParts.map(normalizePathLikeInput).filter(part => part.length > 0);
	if (parts.length === 0) return null;
	if (parts.length < 2 && rawParts.length === parts.length) return null;
	if (
		(mode === "whitespace" || mode === "mixed") &&
		parts.some(part => hasGlobPathChars(part) && !/[/\\]/.test(part) && !/^[*?[{]/.test(part))
	) {
		return null;
	}
	if (requirement === "all" && !parts.every(part => astEditPartResolvesSync(part, cwd))) return null;
	if (requirement === "some" && !parts.some(part => astEditPartResolvesSync(part, cwd))) return null;
	return parts;
}

/** Sync mirror of `expandDelimitedPathEntries` for `approvalCacheTargets`, preserving spaces inside `;`/`,` members. */
function expandAstEditApprovalEntries(entries: readonly string[], cwd: string): string[] {
	const expanded: string[] = [];
	for (const rawEntry of entries) {
		const entry = normalizePathLikeInput(rawEntry);
		if (entry.length === 0) continue;
		if (isInternalUrlPath(entry)) {
			const parts = trySplitAstEditEntrySync(entry, cwd, "semicolon", "none");
			if (parts && parts.length > 1 && parts.every(isInternalUrlPath)) expanded.push(...parts);
			else expanded.push(entry);
			continue;
		}
		if (tryStatSync(resolveToCwd(entry, cwd)) !== "missing") {
			expanded.push(entry);
			continue;
		}
		if (!hasGlobPathChars(entry) && astEditPartResolvesSync(entry, cwd)) {
			expanded.push(entry);
			continue;
		}
		const split =
			trySplitAstEditEntrySync(entry, cwd, "semicolon", "none") ??
			trySplitAstEditEntrySync(entry, cwd, "comma", "some") ??
			trySplitAstEditEntrySync(entry, cwd, "whitespace", "all") ??
			trySplitAstEditEntrySync(entry, cwd, "mixed", "all");
		if (split) expanded.push(...split);
		else expanded.push(entry);
	}
	return expanded;
}

/** Approval cache key for one expanded `ast_edit` member, preferring an existing literal entry over glob splitting. */
function astEditApprovalKey(entry: string, cwd: string): string | undefined {
	const normalized = normalizePathLikeInput(entry);
	if (normalized.length === 0) return undefined;
	if (isReadableUrlPath(normalized)) {
		return isApprovalPublicUrl(normalized) ? undefined : approvalTargetKey(cwd, normalized);
	}
	const router = InternalUrlRouter.instance();
	if (router.canHandle(router.normalize(normalized))) return approvalTargetKey(cwd, normalized);
	// Match `parseSearchPathPreferringLiteral`: an existing literal path (e.g. `app/[id]/page.ts`)
	// keys that file directly instead of collapsing to a recursive tree key on `app`.
	const literalAbsolute = resolveToCwd(normalized, cwd);
	const literalStat = tryStatSync(literalAbsolute);
	if (literalStat !== "missing") {
		if (literalStat === "ambiguous") return approvalTargetKey(cwd, normalized);
		return literalStat.isDirectory()
			? approvalTreeSearchKey(approvalDirectoryKey(literalAbsolute))
			: approvalTargetKey(cwd, normalized);
	}
	const basePath = normalizePathLikeInput(parseSearchPath(normalized).basePath);
	if (basePath.length === 0) return undefined;
	const baseAbsolute = resolveToCwd(basePath, cwd);
	const baseStat = tryStatSync(baseAbsolute);
	if (baseStat === "missing") return undefined;
	if (baseStat === "ambiguous") return approvalTargetKey(cwd, basePath);
	return baseStat.isDirectory()
		? approvalTreeSearchKey(approvalDirectoryKey(baseAbsolute))
		: approvalTargetKey(cwd, basePath);
}

type AstEditSchemaInfer = typeof astEditSchema.infer;

export class AstEditTool implements AgentTool<typeof astEditSchema, AstEditToolDetails> {
	readonly name = "ast_edit";
	/** Always a write for later calls of its batch, whatever its approval tier (a `local://` path needs none) (#22180). */
	readonly effect = "write";
	/** Strictest write decision ({@link strictestApproval}) over every path; "write" when none is given. */
	readonly approval = (args: unknown): ToolApprovalDecision => {
		const paths = isRecord(args) ? args.paths : undefined;
		if (!Array.isArray(paths) || paths.length === 0) return "write";
		const router = InternalUrlRouter.instance();
		const decisions: ToolApprovalDecision[] = [];
		for (const target of paths) {
			// A malformed entry fails closed rather than reaching a tier decision.
			if (typeof target !== "string") return "exec";
			for (const candidate of writeTierTargetsForEntry(target)) {
				decisions.push(router.writeTier(candidate, undefined, this.session));
			}
		}
		return strictestApproval(decisions);
	};
	/** `always-ask-cached` and `tools.restrictedFolders` keys: every file, folder, or tree root `paths` can rewrite. */
	readonly approvalCacheTargets = (args: unknown): readonly string[] | undefined => {
		const paths = isRecord(args) ? args.paths : undefined;
		if (!Array.isArray(paths) || paths.length === 0 || paths.some(entry => typeof entry !== "string")) {
			return undefined;
		}
		const keys = new Set<string>();
		for (const member of expandAstEditApprovalEntries(paths, this.session.cwd)) {
			const key = astEditApprovalKey(member, this.session.cwd);
			if (key !== undefined) keys.add(key);
		}
		return keys.size > 0 ? [...keys] : undefined;
	};
	readonly formatApprovalDetails = (args: unknown): string[] => {
		const params = args as Partial<AstEditSchemaInfer>;
		const lines: string[] = [];
		const ops = Array.isArray(params.ops) ? params.ops : [];
		const firstOp = ops[0];
		if (firstOp) {
			lines.push(`Pattern: ${truncateForPrompt(firstOp.pat)}`);
			lines.push(`Replacement: ${truncateForPrompt(firstOp.out)}`);
			if (ops.length > 1) {
				lines.push(`+${ops.length - 1} more op${ops.length === 2 ? "" : "s"}`);
			}
		}
		if (Array.isArray(params.paths) && params.paths.length > 0) {
			lines.push(`Paths: ${truncateForPrompt(params.paths.join(", "))}`);
		}
		return lines;
	};
	readonly label = "AST Edit";
	readonly summary = "Perform AST-aware code edits (SHOULD be preferred for codemods)";
	readonly description: string;
	readonly parameters = astEditSchema;
	readonly strict = true;

	readonly examples: readonly ToolExample<AstEditSchemaInfer>[] = [
		{
			caption: "Rename a call site across TypeScript files",
			call: {
				ops: [{ pat: "oldApi($$$ARGS)", out: "newApi($$$ARGS)" }],
				paths: ["src/**/*.ts"],
			},
		},
		{
			caption: "Delete matching calls",
			call: {
				ops: [{ pat: "console.log($$$ARGS)", out: "" }],
				paths: ["src/**/*.ts"],
			},
		},
		{
			caption: "Rewrite import source path",
			call: {
				ops: [{ pat: 'import { $$$IMPORTS } from "old-package"', out: 'import { $$$IMPORTS } from "new-package"' }],
				paths: ["src/**/*.ts"],
			},
		},
		{
			caption: "Modernize to optional chaining (same metavariable enforces identity)",
			call: {
				ops: [{ pat: "$A && $A()", out: "$A?.()" }],
				paths: ["src/**/*.ts"],
			},
		},
		{
			caption: "Swap two arguments using captures",
			call: {
				ops: [{ pat: "assertEqual($A, $B)", out: "assertEqual($B, $A)" }],
				paths: ["tests/**/*.ts"],
			},
		},
		{
			caption: "Python — convert print calls to logging",
			call: {
				ops: [{ pat: "print($$$ARGS)", out: "logger.info($$$ARGS)" }],
				paths: ["src/**/*.py"],
			},
		},
	];
	readonly deferrable = true;
	readonly loadMode = "discoverable";
	constructor(private readonly session: ToolSession) {
		this.description = prompt.render(astEditDescription);
	}

	async #enforcePlanModeTargets(targets: readonly string[], signal?: AbortSignal): Promise<void> {
		if (!this.session.getPlanModeState?.()?.enabled) return;
		for (const target of targets) {
			await enforcePlanModeWrite(this.session, target, { op: "update", signal });
		}
	}

	async #enforcePlanModeMatchedFiles(
		fileList: readonly string[],
		context: ResolveContext,
		signal?: AbortSignal,
	): Promise<void> {
		if (!this.session.getPlanModeState?.()?.enabled || fileList.length === 0) return;
		const matchedTargets = await Promise.all(
			fileList.map(
				async relativePath => (await resultSnapshotPath(relativePath, this.session.cwd, context)) ?? relativePath,
			),
		);
		await this.#enforcePlanModeTargets(matchedTargets, signal);
	}

	async execute(
		_toolCallId: string,
		params: AstEditSchemaInfer,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<AstEditToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<AstEditToolDetails>> {
		const earlier = earlierCalls(context, signal, OBSERVED_BY.write);
		if (earlier) await earlier;
		return untilAborted(signal, async () => {
			const ops = params.ops.map((entry, index) => {
				if (entry.pat.length === 0) {
					throw new ToolError(`\`ops[${index}].pat\` must be a non-empty pattern`);
				}
				return [entry.pat, entry.out] as const;
			});
			if (ops.length === 0) {
				throw new ToolError("`ops` must include at least one op entry");
			}
			const seenPatterns = new Set<string>();
			for (const [pat] of ops) {
				if (seenPatterns.has(pat)) {
					throw new ToolError(`Duplicate rewrite pattern: ${pat}`);
				}
				seenPatterns.add(pat);
			}
			const normalizedRewrites = Object.fromEntries(ops);
			const maxFiles = $envpos("PI_MAX_AST_FILES", 1000);

			const resolveContext = sessionResolveContext(this.session, { signal });
			// Internal URLs resolve inside the native rewrite, bounded by the tier this call was approved at.
			const tier = resolveToolTier(this, params);
			const urlFilesystem = new InternalUrlFilesystem({ context: resolveContext, tier });
			const scope = await resolveToolSearchScope({
				rawPaths: await expandDelimitedPathEntries(params.paths, this.session.cwd),
				cwd: this.session.cwd,
				internalUrlAction: "rewrite",
				filesystem: urlFilesystem,
				fileWritableOnly: true,
				resolveExternalUrl: async rawPath => {
					if (!parseReadUrlTarget(rawPath)) return undefined;
					throw new ToolError(
						`Cannot rewrite external URL: ${rawPath}. Use \`read\` or \`search\` to inspect fetched web content; ast_edit only applies to local files.`,
					);
				},
			});
			const { searchPath: resolvedSearchPath, scopePath, isDirectory, multiTargets, globFilter } = scope;
			const planTargets = multiTargets ? multiTargets.map(target => target.basePath) : [resolvedSearchPath];
			await this.#enforcePlanModeTargets(planTargets, signal);

			// Dry run, so a re-run after installing missing grammars cannot double-apply.
			const result = await rerunWithGrammars(() =>
				runAstEditOnce(multiTargets, resolvedSearchPath, globFilter, {
					rewrites: normalizedRewrites,
					dryRun: true,
					maxFiles,
					failOnParseError: false,
					signal,
					filesystem: urlFilesystem.shellFilesystem(),
				}),
			);
			const grammarNote = result.missingGrammars?.length ? missingGrammarsNote(result.missingGrammars) : undefined;

			const { errors: cappedParseErrors, total: parseErrorsTotal } = capParseErrors(result.parseErrors);
			const formatPath = (filePath: string): string =>
				formatResultPath(filePath, isDirectory, resolvedSearchPath, this.session.cwd);

			const { record: recordFile, list: fileList } = createFileRecorder();
			const fileReplacementCounts = new Map<string, number>();
			const changesByFile = new Map<string, AstReplaceChange[]>();
			for (const fileChange of result.fileChanges) {
				const relativePath = formatPath(fileChange.path);
				recordFile(relativePath);
				fileReplacementCounts.set(relativePath, (fileReplacementCounts.get(relativePath) ?? 0) + fileChange.count);
			}
			for (const change of result.changes) {
				const relativePath = formatPath(change.path);
				recordFile(relativePath);
				if (!changesByFile.has(relativePath)) {
					changesByFile.set(relativePath, []);
				}
				changesByFile.get(relativePath)!.push(change);
			}

			const baseDetails: AstEditToolDetails = {
				totalReplacements: result.totalReplacements,
				filesTouched: result.filesTouched,
				filesSearched: result.filesSearched,
				applied: result.applied,
				limitReached: result.limitReached,
				...(cappedParseErrors.length > 0 ? { parseErrors: cappedParseErrors, parseErrorsTotal } : {}),
				scopePath,
				searchPath: resolvedSearchPath,
				cwd: this.session.cwd,
				files: fileList,
				fileReplacements: [],
			};

			if (result.totalReplacements === 0) {
				const parseMessage = cappedParseErrors.length
					? `\n${formatParseErrors(cappedParseErrors, parseErrorsTotal).join("\n")}`
					: "";
				const grammarMessage = grammarNote ? `\n${grammarNote}` : "";
				return toolResult(baseDetails).text(`No replacements made${parseMessage}${grammarMessage}`).done();
			}

			const useHashLines = resolveFileDisplayMode(this.session).hashLines;
			const hashContexts = new Map<string, { tag: string }>();
			if (useHashLines) {
				const snapshotStore = getEditStore(this.session);
				for (const relativePath of fileList) {
					// A `local://` result binds to its backing file.
					const snapshotPath = await resultSnapshotPath(relativePath, this.session.cwd, resolveContext);
					if (snapshotPath === undefined) continue;
					try {
						const fullText = normalizeToLF(await Bun.file(snapshotPath).text());
						const tag = snapshotStore.recordSnapshot(snapshotPath, fullText);
						hashContexts.set(relativePath, { tag });
					} catch {
						// Best-effort: if a file disappears between ast-edit and rendering, emit plain line output.
					}
				}
			}
			const outputLines: string[] = [];
			const displayLines: string[] = [];
			const renderChangesForFile = (relativePath: string): { model: string[]; display: string[] } => {
				const modelOut: string[] = [];
				const displayOut: string[] = [];
				const fileChanges = changesByFile.get(relativePath) ?? [];
				const hashContext = hashContexts.get(relativePath);
				const lineNumberWidth = fileChanges.reduce(
					(width, change) => Math.max(width, String(change.startLine).length),
					0,
				);
				for (const change of fileChanges) {
					const beforeFirstLine = change.before.split("\n", 1)[0] ?? "";
					const afterFirstLine = change.after.split("\n", 1)[0] ?? "";
					const beforeLine = beforeFirstLine.slice(0, 120);
					const afterLine = afterFirstLine.slice(0, 120);
					const beforeRef = hashContext ? `${change.startLine}` : `${change.startLine}:${change.startColumn}`;
					const afterRef = hashContext ? `${change.startLine}` : `${change.startLine}:${change.startColumn}`;
					const lineSeparator = hashContext ? ":" : " ";
					modelOut.push(`-${beforeRef}${lineSeparator}${beforeLine}`);
					modelOut.push(`+${afterRef}${lineSeparator}${afterLine}`);
					displayOut.push(formatCodeFrameLine("-", change.startLine, beforeLine, lineNumberWidth));
					displayOut.push(formatCodeFrameLine("+", change.startLine, afterLine, lineNumberWidth));
				}
				return { model: modelOut, display: displayOut };
			};

			if (isDirectory) {
				const grouped = formatGroupedFiles(fileList, relativePath => {
					const rendered = renderChangesForFile(relativePath);
					const count = fileReplacementCounts.get(relativePath) ?? 0;
					const hashContext = hashContexts.get(relativePath);
					const hashSuffix = hashContext ? `#${hashContext.tag}` : "";
					return {
						headerSuffix: `${hashSuffix} (${formatCount("replacement", count)})`,
						modelLines: rendered.model,
						displayLines: rendered.display,
						skip: rendered.model.length === 0,
					};
				});
				outputLines.push(...grouped.model);
				displayLines.push(...grouped.display);
			} else {
				for (const relativePath of fileList) {
					const rendered = renderChangesForFile(relativePath);
					if (rendered.model.length === 0) continue;
					if (outputLines.length > 0) {
						outputLines.push("");
						displayLines.push("");
					}
					const hashContext = hashContexts.get(relativePath);
					if (hashContext) {
						outputLines.push(formatHashlineHeader(relativePath, hashContext.tag));
					}
					outputLines.push(...rendered.model);
					displayLines.push(...rendered.display);
				}
			}

			const fileReplacements = fileList.map(filePath => ({
				path: filePath,
				count: fileReplacementCounts.get(filePath) ?? 0,
			}));
			if (result.limitReached) {
				outputLines.push("", "Limit reached; narrow paths.");
			}
			if (cappedParseErrors.length) {
				outputLines.push("", ...formatParseErrors(cappedParseErrors, parseErrorsTotal));
			}
			if (grammarNote) {
				outputLines.push("", grammarNote);
			}

			await this.#enforcePlanModeMatchedFiles(fileList, resolveContext, signal);

			// Register pending action so `resolve` can apply or discard these previewed changes
			if (!result.applied && result.totalReplacements > 0) {
				const previewReplacementPlural = result.totalReplacements !== 1 ? "s" : "";
				const previewFilePlural = result.filesTouched !== 1 ? "s" : "";
				queueResolveHandler(this.session, {
					label: `AST Edit: ${result.totalReplacements} replacement${previewReplacementPlural} in ${result.filesTouched} file${previewFilePlural}`,
					sourceToolName: this.name,
					apply: async (_reason: string) => {
						// The apply outlives the preview call: its filesystem carries no signal.
						const applyContext = sessionResolveContext(this.session);
						await this.#enforcePlanModeTargets(planTargets);
						await this.#enforcePlanModeMatchedFiles(fileList, applyContext);
						// Snapshot the previewed files so each rewrite is journaled with its before/after.
						const journaled: Array<{ path: string; before: FileSnapshot }> = [];
						if (this.session.recordFileChange) {
							for (const relativePath of fileList) {
								const absolute = await resultSnapshotPath(relativePath, this.session.cwd, applyContext);
								const before = absolute === undefined ? undefined : await readSnapshot(absolute);
								if (absolute !== undefined && before) journaled.push({ path: absolute, before });
							}
						}
						const applyResult = await runAstEditOnce(multiTargets, resolvedSearchPath, globFilter, {
							rewrites: normalizedRewrites,
							dryRun: false,
							maxFiles,
							failOnParseError: false,
							filesystem: new InternalUrlFilesystem({ context: applyContext, tier }).shellFilesystem(),
						});
						for (const { path: file, before } of journaled) {
							const after = await readSnapshot(file);
							if (!after || after.text === before.text) continue;
							this.session.recordFileChange?.({
								path: file,
								tool: "ast_edit",
								before: before.text,
								after: after.text,
							});
						}
						const { errors: cappedApplyParseErrors, total: applyParseErrorsTotal } = capParseErrors(
							applyResult.parseErrors,
						);
						const { record: recordAppliedFile, list: appliedFileList } = createFileRecorder();
						const appliedFileReplacementCounts = new Map<string, number>();
						for (const fileChange of applyResult.fileChanges) {
							const relativePath = formatPath(fileChange.path);
							recordAppliedFile(relativePath);
							appliedFileReplacementCounts.set(
								relativePath,
								(appliedFileReplacementCounts.get(relativePath) ?? 0) + fileChange.count,
							);
						}
						for (const change of applyResult.changes) {
							recordAppliedFile(formatPath(change.path));
						}
						// The preview minted tags from pre-apply content; the rewrite just
						// invalidated them. Re-record post-apply snapshots (canonical keys)
						// so the model's next hashline edit anchors against fresh tags.
						const freshTagLines: string[] = [];
						if (useHashLines) {
							const snapshotStore = getEditStore(this.session);
							for (const relativePath of appliedFileList) {
								const appliedPath = await resultSnapshotPath(relativePath, this.session.cwd, applyContext);
								if (appliedPath === undefined) continue;
								try {
									const fullText = normalizeToLF(await Bun.file(appliedPath).text());
									const freshTag = snapshotStore.recordSnapshot(appliedPath, fullText);
									freshTagLines.push(formatHashlineHeader(relativePath, freshTag));
								} catch {
									// File disappeared between apply and re-read; skip its tag.
								}
							}
						}
						const appliedFileReplacements = appliedFileList.map(filePath => ({
							path: filePath,
							count: appliedFileReplacementCounts.get(filePath) ?? 0,
						}));
						const appliedDetails: AstEditToolDetails = {
							totalReplacements: applyResult.totalReplacements,
							filesTouched: applyResult.filesTouched,
							filesSearched: applyResult.filesSearched,
							applied: applyResult.applied,
							limitReached: applyResult.limitReached,
							...(cappedApplyParseErrors.length > 0
								? { parseErrors: cappedApplyParseErrors, parseErrorsTotal: applyParseErrorsTotal }
								: {}),
							scopePath,
							files: appliedFileList,
							fileReplacements: appliedFileReplacements,
						};
						const stalePreview =
							applyResult.totalReplacements !== result.totalReplacements ||
							applyResult.filesTouched !== result.filesTouched ||
							fileList.some(
								filePath => appliedFileReplacementCounts.get(filePath) !== fileReplacementCounts.get(filePath),
							) ||
							appliedFileList.some(
								filePath => fileReplacementCounts.get(filePath) !== appliedFileReplacementCounts.get(filePath),
							);
						if (stalePreview) {
							const staleText =
								applyResult.totalReplacements === 0
									? `Preview is stale / no longer matches; no replacements were applied. Preview expected ${result.totalReplacements} replacement${previewReplacementPlural} in ${result.filesTouched} file${previewFilePlural}.`
									: applyResult.totalReplacements < result.totalReplacements
										? `Preview is stale / no longer matches; only ${applyResult.totalReplacements} of ${result.totalReplacements} replacements were applied in ${applyResult.filesTouched} of ${result.filesTouched} files.`
										: `Preview is stale / no longer matches; applied ${applyResult.totalReplacements} replacements but preview expected ${result.totalReplacements}.`;
							const staleWithTags =
								freshTagLines.length > 0 ? `${staleText}\n${freshTagLines.join("\n")}` : staleText;
							return { ...toolResult(appliedDetails).text(staleWithTags).done(), isError: true };
						}
						const appliedReplacementPlural = applyResult.totalReplacements !== 1 ? "s" : "";
						const appliedFilePlural = applyResult.filesTouched !== 1 ? "s" : "";
						const appliedText = `Applied ${applyResult.totalReplacements} replacement${appliedReplacementPlural} in ${applyResult.filesTouched} file${appliedFilePlural}.`;
						const text = freshTagLines.length > 0 ? `${appliedText}\n${freshTagLines.join("\n")}` : appliedText;
						return toolResult(appliedDetails).text(text).done();
					},
				});
				// The renderer's ⟨proposed⟩ badge is TUI-only; this line is the model's
				// in-result signal that the diff above is staged, not applied.
				outputLines.unshift(PREVIEW_PENDING_NOTICE, "");
			}

			const details: AstEditToolDetails = {
				...baseDetails,
				fileReplacements,
				displayContent: displayLines.join("\n"),
			};
			return toolResult(details).text(outputLines.join("\n")).done();
		});
	}
}
