import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	SandboxSubject,
} from "@oh-my-pi/pi-agent-core";
import type { ToolExample } from "@oh-my-pi/pi-ai";
import type { AstFindMatch, AstFindOptions, AstFindResult } from "@oh-my-pi/pi-natives";
import { prompt, untilAborted } from "@oh-my-pi/pi-utils";
import { earlierCalls, OBSERVED_BY } from "./earlier-calls";
import { getEditStore } from "../edit/store";
import { sessionResolveContext } from "../internal-urls/context";
import { InternalUrlFilesystem } from "../internal-urls/url-filesystem";
import astGrepDescription from "../prompts/tools/ast-grep.md" with { type: "text" };
import { containedAstGrep, containToolExecute, recordUnseenFileSnapshot } from "../sandbox/file-access";
import { sessionDelegationBias } from "../task/prompt-policy";
import { cfgTaskDisabledAgents } from "../task/settings";
import { isScoutSpawnable } from "../task/spawn-policy";
import { resolveFileDisplayMode } from "../utils/file-display-mode";
import { ensureGrammar, missingGrammarsNote, rerunWithGrammars } from "../utils/grammars";
import { capParseErrors, formatCodeFrameLine, formatParseErrors, toPathList } from "../utils/render-utils";
import { singleLine } from "../utils/text-width";
import type { ToolSession } from ".";
import { resolveToolTier } from "./approval";
import type { AstGrepToolDetails } from "./details/ast-grep";
import { MaterializedUrlFiles, materializeSearchUrl } from "./fetch";
import { webUrlSandboxSubjects } from "./web-url-subjects";
import { formatResultPath, resultSnapshotPath } from "./file-recorder";
import { type FileMatchSection, formatFileMatches, groupedOutputRows } from "./grouped-file-output";
import { creditOutputRows } from "./output-meta";
import { formatMatchLine } from "./match-line-format";
import {
	expandDelimitedPathEntries,
	parseSearchPath,
	relativeSearchResultPath,
	resolveTargetResultPath,
	resolveToolSearchScope,
	searchPathTier,
	searchResultName,
} from "./path-utils";
import { searchApprovalCacheTargets, searchApprovalDetails } from "./search-approval-targets";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

const astGrepSchema = type({
	pat: type("string").describe("ast pattern"),
	"path?": type("string").describe(
		'file, directory, glob, or internal URL to search; pass several as a semicolon-delimited list ("src; tests"). Omitted -> searches the workspace root (".")',
	),
	"lang?": type("string").describe("language override, e.g. cpp for ambiguous .h files"),
	"skip?": type("number").describe("matches to skip"),
});

const DEFAULT_AST_LIMIT = 50;

function compareAstFindMatch(left: AstFindMatch, right: AstFindMatch): number {
	return (
		left.path.localeCompare(right.path) ||
		left.startLine - right.startLine ||
		left.startColumn - right.startColumn ||
		left.endLine - right.endLine ||
		left.endColumn - right.endColumn ||
		left.byteStart - right.byteStart ||
		left.byteEnd - right.byteEnd
	);
}

function retainAstFindMatch(matches: AstFindMatch[], capacity: number, candidate: AstFindMatch): void {
	if (matches.length < capacity) {
		matches.push(candidate);
		return;
	}
	let worstIndex = 0;
	for (let index = 1; index < matches.length; index++) {
		if (compareAstFindMatch(matches[index]!, matches[worstIndex]!) > 0) worstIndex = index;
	}
	if (compareAstFindMatch(candidate, matches[worstIndex]!) < 0) matches[worstIndex] = candidate;
}

/** Searches each target with `base`, then pages the merged, re-sorted matches as one search would. */
async function runMultiTargetAstGrep(
	targets: Array<{ basePath: string; glob?: string; isDirectory: boolean }>,
	base: AstFindOptions,
	commonBasePath: string,
	skip: number,
	urlFiles: MaterializedUrlFiles,
): Promise<AstFindResult> {
	const collected: AstFindMatch[] = [];
	const capacity = skip + DEFAULT_AST_LIMIT + 1;
	const parseErrors: string[] = [];
	const missingGrammars = new Set<string>();
	let totalMatches = 0;
	let filesWithMatches = 0;
	let filesSearched = 0;
	let limitReached = false;
	for (const target of targets) {
		// A fetched web page is omp's own file, outside every container root: it is searched in omp.
		const targetResult = await urlFiles.search(target.basePath, () =>
			containedAstGrep({
				...base,
				path: target.basePath,
				glob: target.glob,
				offset: 0,
				limit: capacity,
			}),
		);
		totalMatches += targetResult.totalMatches;
		filesWithMatches += targetResult.filesWithMatches;
		filesSearched += targetResult.filesSearched;
		limitReached ||= targetResult.limitReached;
		if (targetResult.parseErrors) parseErrors.push(...targetResult.parseErrors);
		for (const language of targetResult.missingGrammars ?? []) missingGrammars.add(language);
		for (const match of targetResult.matches) {
			const rebased = relativeSearchResultPath(commonBasePath, resolveTargetResultPath(target, match.path));
			retainAstFindMatch(collected, capacity, { ...match, path: rebased });
		}
	}
	const visible = collected.sort(compareAstFindMatch).slice(skip);
	return {
		matches: visible.slice(0, DEFAULT_AST_LIMIT),
		totalMatches,
		filesWithMatches,
		filesSearched,
		limitReached: limitReached || visible.length > DEFAULT_AST_LIMIT,
		parseErrors: parseErrors.length > 0 ? parseErrors : undefined,
		missingGrammars: missingGrammars.size > 0 ? [...missingGrammars] : undefined,
	};
}

export class AstGrepTool implements AgentTool<typeof astGrepSchema, AstGrepToolDetails> {
	readonly name = "ast_grep";
	readonly approval = searchPathTier;
	/** `always-ask-cached` keys: the tree (or file) of every root it searches, as `grep` reports them. */
	readonly approvalCacheTargets = (args: unknown): readonly string[] | undefined =>
		searchApprovalCacheTargets(
			toPathList((args as { path?: string } | null | undefined)?.path),
			this.session.cwd,
			entry => parseSearchPath(entry).basePath,
		);
	readonly formatApprovalDetails = (args: unknown): string[] => {
		const a = args as { pat?: unknown; path?: string } | null | undefined;
		return searchApprovalDetails(this.session.cwd, toPathList(a?.path), { label: "Pattern", value: a?.pat });
	};
	/** A web URL among the roots is fetched by omp outside the OS sandbox: its host is what the sandbox's network policy sees. */
	readonly sandboxSubjects = (args: unknown): readonly SandboxSubject[] | undefined =>
		webUrlSandboxSubjects(this, args, toPathList((args as { path?: string } | null | undefined)?.path));
	readonly label = "AST Grep";
	readonly summary = "Search code with AST patterns (SHOULD be preferred for structural search)";
	get description(): string {
		const eagerDelegation = sessionDelegationBias(this.session) === "eager";
		const scoutAvailable = isScoutSpawnable(
			cfgTaskDisabledAgents.get(this.session.settings),
			this.session.getSessionSpawns?.() ?? "*",
		);
		// Both render inputs are booleans; pack them so repeat reads skip the template render.
		const key = (eagerDelegation ? 1 : 0) | (scoutAvailable ? 2 : 0);
		if (key !== this.#descriptionKey) {
			this.#description = prompt.render(astGrepDescription, { eagerDelegation, scoutAvailable });
			this.#descriptionKey = key;
		}
		return this.#description;
	}
	readonly parameters = astGrepSchema;
	readonly strict = true;

	readonly examples: readonly ToolExample<typeof astGrepSchema.inferIn>[] = [
		{ caption: "Search TypeScript files under src", call: { pat: "console.log($$$)", path: "src/**/*.ts" } },
		{
			caption: "Named imports from a specific package",
			call: { pat: 'import { $$$IMPORTS } from "react"', path: "src/**/*.ts" },
		},
		{
			caption: "Arrow functions assigned to a const",
			call: { pat: "const $NAME = ($$$ARGS) => $BODY", path: "src/utils/**/*.ts" },
		},
		{
			caption: "Method call on any object, ignoring method name with `$_`",
			call: { pat: "logger.$_($$$ARGS)", path: "src/**/*.ts" },
		},
		{
			caption: "Loosest existence check for a symbol in one file",
			call: { pat: "processItems", path: "src/worker.ts" },
		},
	];
	readonly loadMode = "discoverable";
	#descriptionKey = -1;
	#description = "";

	constructor(private readonly session: ToolSession) {}

	static {
		containToolExecute(this, tool => tool.session);
	}

	async execute(
		_toolCallId: string,
		params: typeof astGrepSchema.infer,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<AstGrepToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<AstGrepToolDetails>> {
		const earlier = earlierCalls(context, signal, OBSERVED_BY.read);
		if (earlier) await earlier;
		return untilAborted(signal, async () => {
			const pattern = params.pat.trim();
			if (pattern.length === 0) throw new ToolError("`pat` must be a non-empty pattern");
			const skip = params.skip === undefined ? 0 : Math.floor(params.skip);
			if (!Number.isFinite(skip) || skip < 0) throw new ToolError("skip must be a non-negative number");
			const scopedPaths = toPathList(params.path);
			const resolveContext = sessionResolveContext(this.session, { signal });
			// Internal URLs resolve inside the native search, bounded by the tier this call was approved at.
			const urlFilesystem = new InternalUrlFilesystem({
				context: resolveContext,
				tier: resolveToolTier(this, params),
			});
			const filesystem = urlFilesystem.shellFilesystem();
			const urlFiles = new MaterializedUrlFiles();
			const { searchPath, scopePath, isDirectory, multiTargets, globFilter, pageNames } =
				await resolveToolSearchScope({
					rawPaths: await expandDelimitedPathEntries(
						scopedPaths.length > 0 ? scopedPaths : ["."],
						this.session.cwd,
					),
					cwd: this.session.cwd,
					internalUrlAction: "search",
					filesystem: urlFilesystem,
					resolveExternalUrl: async rawPath => {
						const resolved = await materializeSearchUrl(this.session, rawPath, signal, this.name);
						if (resolved) urlFiles.add(resolved.sourcePath);
						return resolved;
					},
				});

			if (params.lang) await ensureGrammar({ lang: params.lang });
			const base: AstFindOptions = { patterns: [pattern], lang: params.lang, includeMeta: true, signal, filesystem };
			const result = await rerunWithGrammars(() =>
				multiTargets
					? runMultiTargetAstGrep(multiTargets, base, searchPath, skip, urlFiles)
					: urlFiles.search(searchPath, () =>
							containedAstGrep({ ...base, path: searchPath, glob: globFilter, offset: skip }),
						),
			);

			const normalizedParseErrors = (result.parseErrors ?? []).map(error => {
				let issue = error.match(/^.+: (.+: parse error \(syntax tree contains error nodes\))$/)?.[1] ?? error;
				// Native names a file target by its basename, first or after `pattern: `.
				for (const [file, name] of pageNames) {
					const base = `${path.basename(file)}: `;
					if (issue.startsWith(base)) issue = `${name}: ${issue.slice(base.length)}`;
					else issue = issue.replace(`: ${base}`, () => `: ${name}: `);
				}
				return issue;
			});
			const { errors: cappedParseErrors, total: parseErrorsTotal } = capParseErrors(normalizedParseErrors);
			const matchesByFile = Map.groupBy(
				result.matches,
				match =>
					searchResultName(pageNames, searchPath, isDirectory ? match.path : "") ??
					formatResultPath(match.path, isDirectory, searchPath, this.session.cwd),
			);
			const fileList = [...matchesByFile.keys()];

			const details: AstGrepToolDetails = {
				matchCount: result.totalMatches,
				fileCount: result.filesWithMatches,
				filesSearched: result.filesSearched,
				limitReached: result.limitReached,
				...(cappedParseErrors.length > 0 ? { parseErrors: cappedParseErrors, parseErrorsTotal } : {}),
				scopePath,
				searchPath,
				cwd: this.session.cwd,
				files: fileList,
				fileMatches: [],
			};
			const notes: string[] = [];
			if (cappedParseErrors.length) notes.push(formatParseErrors(cappedParseErrors, parseErrorsTotal).join("\n"));
			if (result.missingGrammars?.length) notes.push(missingGrammarsNote(result.missingGrammars));

			if (result.matches.length === 0) {
				const noMatchMessage = cappedParseErrors.length
					? "No matches found. Parse issues mean the query may be mis-scoped; narrow `path` before concluding absence."
					: "No matches found";
				// Zero matches is useless even with parse issues: the follow-up
				// call has already corrected course by the time compaction runs.
				return toolResult(details)
					.text([noMatchMessage, ...notes].join("\n"))
					.useless()
					.done();
			}

			const hashContexts = new Map<string, { tag: string; path: string }>();
			if (resolveFileDisplayMode(this.session).hashLines) {
				// Immutable schemes and web pages get no host file; mutable URLs (`local://`) bind to their backing file.
				const webPages = new Set(pageNames.values());
				const snapshotPaths = await Promise.all(
					fileList.map(relativePath =>
						webPages.has(relativePath)
							? undefined
							: resultSnapshotPath(relativePath, this.session.cwd, resolveContext),
					),
				);
				const store = getEditStore(this.session);
				for (let index = 0; index < fileList.length; index++) {
					const snapshotPath = snapshotPaths[index];
					if (snapshotPath === undefined) continue;
					// Whole-file content tag: any anchor validates while the file is
					// unchanged; over-cap / unreadable files get no tag (plain output).
					const tag = await recordUnseenFileSnapshot(store, snapshotPath);
					if (tag) hashContexts.set(fileList[index], { tag, path: snapshotPath });
				}
			}
			const renderMatchesForFile = (relativePath: string): FileMatchSection => {
				const model: string[] = [];
				const display: string[] = [];
				const fileMatches = matchesByFile.get(relativePath) ?? [];
				const hashContext = hashContexts.get(relativePath);
				const lineNumberWidth = fileMatches.reduce(
					(width, match) => Math.max(width, String(match.startLine + match.text.split("\n").length - 1).length),
					0,
				);
				for (const match of fileMatches) {
					match.text.split("\n").forEach((line, index) => {
						const lineNumber = match.startLine + index;
						const isMatch = index === 0;
						model.push(formatMatchLine(lineNumber, line, isMatch, { useHashLines: hashContext !== undefined }));
						display.push(formatCodeFrameLine(isMatch ? "*" : " ", lineNumber, line, lineNumberWidth));
					});
					if (match.metaVariables && Object.keys(match.metaVariables).length > 0) {
						const serializedMeta = Object.entries(match.metaVariables)
							.sort(([left], [right]) => left.localeCompare(right))
							.map(([key, value]) => `${key}=${value}`)
							.join(", ");
						// Indented, so a captured line such as `404: "x"` never reads as the file's numbered row 404.
						model.push(...`  meta: ${serializedMeta.replaceAll("\n", "\n    ")}`.split("\n"));
						// A capture can span lines; its display row stays one row, so the
						// renderer can tell it from the match's code frames and file headers.
						display.push(`  meta: ${singleLine(serializedMeta)}`);
					}
				}
				return { model, display, tag: hashContext?.tag };
			};

			const matchOutput = formatFileMatches(fileList, isDirectory, renderMatchesForFile);
			const rows = groupedOutputRows(matchOutput, hashContexts);
			const outputLines = matchOutput.model;
			const nextSkip = result.limitReached ? skip + result.matches.length : undefined;
			if (nextSkip !== undefined) {
				details.nextSkip = nextSkip;
				outputLines.push("", `Result limit reached; narrow path or use skip=${nextSkip} for the next page.`);
			}
			details.fileMatches = fileList.map(path => ({ path, count: matchesByFile.get(path)!.length }));
			details.displayContent = matchOutput.display.join("\n");
			for (const [file, name] of pageNames) (details.displayTargets ??= {})[name] = file;
			for (const note of notes) outputLines.push("", note);

			const output = toolResult(details).text(outputLines.join("\n")).done();
			creditOutputRows(this, output, getEditStore(this.session), rows);
			return output;
		});
	}
}
