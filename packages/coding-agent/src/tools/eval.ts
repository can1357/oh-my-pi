import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { formatBackgroundNotice, formatExitCodeNotice, formatTimeoutClampNotice } from "./details/bash";
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import { earlierCalls, OBSERVED_BY } from "./earlier-calls";
import { shortenEmbeddedPaths, TRUNCATE_LENGTHS } from "../utils/render-utils";
import { parseConfiguredThinkingLevel } from "../thinking/levels";
import { isRecord, logger, prompt, sanitizeText } from "@oh-my-pi/pi-utils";
import { deriveEvalJobSlug, raceJobSettlement, resolveAutoBackgroundWaitMs } from "../async";
import { LineJournal, runJobOutputs } from "../async/job-output";
import { jsBackend, pythonBackend } from "../eval";
import type { ExecutorBackend, ExecutorBackendResult } from "../eval/backend";
import type { EvalDisplayOutput } from "../eval/types";
import { EVAL_TIMEOUT_PAUSE_OP, EVAL_TIMEOUT_RESUME_OP } from "../eval/bridge-timeout";
import { IdleTimeout } from "../eval/idle-timeout";
import {
	evalPreludeSummary,
	getEnabledEvalPreludes,
	hasEvalPreludeGuide,
	noteEvalPreludesNamed,
} from "../eval/preludes";
import { type PreparedEvalSource, prepareEvalSource } from "../eval/input";
import type { BackendProbeOptions } from "../eval/probe";
import { defaultEvalSessionId } from "../eval/session-id";
import {
	type EvalCellResult,
	type EvalLanguage,
	type EvalStatusEvent,
	type EvalToolDetails,
	type EvalViewEntry,
	recordStatusEvent,
	type StatusEventLog,
} from "./details/eval";
import evalDescription from "../prompts/tools/eval.md" with { type: "text" };
import evalLogOmittedNotice from "../prompts/tools/eval-log-omitted.md" with { type: "text" };
import { type EvalToolDescriptionOptions, evalTemplateContext, getEvalDocTopics } from "./eval-doc-topics";
import {
	DEFAULT_MAX_BYTES,
	findColumnCapped,
	OutputSink,
	type OutputSummary,
	TailBuffer,
	truncateTail,
} from "./streaming-output";
import { sessionDelegationBias } from "../task/prompt-policy";
import { canSpawnAtDepth } from "../task/types";
import { webpExclusionForModel } from "../utils/image-input";
import { formatDimensionNote, resizeImage } from "../utils/image-resize";
import { storeOriginalImage } from "../session/blob-store";
import type { ToolSession } from ".";
import { truncateForPrompt } from "./approval";
import { resolveAdvertisedEvalBackends, resolveEvalBackends } from "./eval-backends";
import { formatOutputNotice } from "./output-meta-format";
import {
	resolveArtifactSpillThreshold,
	resolveOutputMaxColumns,
	resolveOutputSinkArtifactMaxBytes,
	resolveOutputSinkWindows,
} from "./output-meta";
import { ToolAbortError, ToolError, throwIfAborted } from "./tool-errors";
import { hasWaitTool } from "./wait";
import { toolResult } from "./tool-result";
import { clampTimeout, TOOL_TIMEOUTS } from "./tool-timeouts";
import { docTopicsReadable } from "./doc-topics";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FileChanges } from "./file-changes";
import { InternalUrlRouter } from "../internal-urls";
import { sessionResolveContext } from "../internal-urls/context";
import { maybeWriteSnapshotHeader } from "./write-content";

import { cfgEvalAutoProvision, cfgEvalToolsEnabled } from "../eval/settings";
import { cfgTaskMaxRecursionDepth, perCallModelEnabled } from "../task/settings";
import { getPerCallModelAdvertisement } from "../task/model-approval";
import { shapeToolResult } from "../spotlight";
import { cfgToolsMaxTimeout } from "./settings";

/** Language tokens the eval tool accepts, in stable display order. */
type EvalLanguageToken = "py" | "js";
const EVAL_LANGUAGE_ORDER: readonly EvalLanguageToken[] = ["py", "js"];
const EVAL_LANGUAGES: Record<EvalLanguageToken, { runtime: string; name: string }> = {
	py: { runtime: '"py": Python', name: "Python" },
	js: { runtime: '"js": Bun', name: "JavaScript" },
};

/** Whether a cell of the call read the session archive: the `archive` prelude leaves a status event per call. */
function readsArchive(details: EvalToolDetails | undefined): boolean {
	return details?.cells?.some(cell => cell.statusEvents?.some(event => event.op === "archive")) ?? false;
}

/** Join names as an English "or" list: ["A"]→"A", ["A","B"]→"A or B", 3+→"A, B, or C". */
function joinWithOr(items: readonly string[]): string {
	if (items.length <= 1) return items[0] ?? "";
	if (items.length === 2) return `${items[0]} or ${items[1]}`;
	return `${items.slice(0, -1).join(", ")}, or ${items[items.length - 1]}`;
}

function describeLanguageField(langs: readonly EvalLanguageToken[]): string {
	return langs.map(lang => EVAL_LANGUAGES[lang].runtime).join("; ");
}

const evalCellCommonFields = {
	code: type("string").describe("Code or standalone % command."),
	"title?": type("string"),
	"timeout?": evalTimeoutSchema(),
	"reset?": type("boolean").describe("Wipe only this kernel."),
};

function evalTimeoutSchema(maxTimeout?: number) {
	const { min, max } = TOOL_TIMEOUTS.eval;
	// The deadline an omitted `timeout` resolves to, after any configured ceiling.
	const defaultTimeout = clampTimeout("eval", undefined, maxTimeout);
	const disabled =
		maxTimeout !== undefined && maxTimeout > 0
			? `0 means the ceiling. Configured tools.maxTimeout: ${maxTimeout}s (effective ceiling ${clampTimeout("eval", max, maxTimeout)}s).`
			: "0 disables it.";
	return type("number").describe(
		`Cell deadline in seconds (default ${defaultTimeout}); nonzero values clamp to ${min}–${max}; ${disabled}`,
	);
}

/** Static schema with the full language union; {@link EvalTool.parameters} narrows the wire copy per session. */
const evalSchema = type({
	language: type("'py' | 'js'").describe(describeLanguageField(EVAL_LANGUAGE_ORDER)),
	...evalCellCommonFields,
});
export type EvalToolParams = typeof evalSchema.infer;

type EvalProxyExecutor = (
	params: EvalToolParams,
	signal?: AbortSignal,
) => Promise<AgentToolResult<EvalToolDetails | undefined>>;

/** Largest pretty view (by `JSON.stringify` length) kept in a cell's details; bigger ones show as text only. */
const MAX_VIEW_JSON_CHARS = 32 * 1024;
/** Pretty views' total `JSON.stringify` length kept per cell; the views past it show as text only. */
const MAX_CELL_VIEW_JSON_CHARS = 256 * 1024;
/** Minimum spacing between live eval updates; bursts coalesce to one trailing snapshot. */
const LIVE_UPDATE_INTERVAL_MS = 50;
/** Minimum line count for auto-saving a failed inline eval cell to `local://` for patch-and-rerun. */
const FAILED_EVAL_SAVE_MIN_LINES = 40;

function hasAtLeastLines(source: string, minLines: number): boolean {
	if (minLines <= 1) return source.length > 0;
	const end = source.endsWith("\n") ? source.length - 1 : source.length;
	let lines = 1;
	for (let i = 0; i < end; i++) {
		if (source.charCodeAt(i) === 10 && ++lines >= minLines) return true;
	}
	return false;
}

const FAILED_EVAL_SAVE_MAX_ATTEMPTS = 3;

/**
 * Save a failed inline eval cell at or above {@link FAILED_EVAL_SAVE_MIN_LINES} to session-scoped `local://`
 * via the normal `local://` locate checks and exclusive creation, pre-seeding `EditStore` in hashline mode
 * so the model can patch and re-run via `%load`.
 */
async function saveFailedEvalCell(
	session: ToolSession,
	language: EvalLanguage,
	code: string,
): Promise<string | undefined> {
	if (!hasAtLeastLines(code, FAILED_EVAL_SAVE_MIN_LINES)) return undefined;
	const ext = language === "python" ? "py" : "js";
	const router = InternalUrlRouter.instance();
	const resolveContext = sessionResolveContext(session);
	for (let attempt = 0; attempt < FAILED_EVAL_SAVE_MAX_ATTEMPTS; attempt++) {
		const displayUrl = `local://eval-failed-${crypto.randomUUID().slice(0, 8)}.${ext}`;
		try {
			const absPath = await router.locate(displayUrl, resolveContext, { create: true });
			if (!absPath) return undefined;
			await fs.mkdir(path.dirname(absPath), { recursive: true });
			let handle: fs.FileHandle;
			try {
				handle = await fs.open(absPath, "wx");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
				throw error;
			}
			try {
				await handle.writeFile(code, "utf-8");
			} finally {
				await handle.close();
			}
			const snapshotHeader = maybeWriteSnapshotHeader(session, absPath, code, displayUrl);
			const target = snapshotHeader ?? displayUrl;
			return `[saved to ${target} — fix with edit and re-run %load ${displayUrl}]`;
		} catch (error) {
			logger.debug("Failed to auto-save failed eval cell", { displayUrl, error });
			return undefined;
		}
	}
	return undefined;
}

/** Model-facing eval description: core kernel surface plus one pointer per linked doc topic. */
export function getEvalToolDescription(options: EvalToolDescriptionOptions = {}): string {
	const preludes: { name: string; summary: string }[] = [];
	const firstCallPreludes: { name: string; summary: string }[] = [];
	// An inline listing needs both each summary and its full topic. Read live documentation
	// (e.g. computer's act helpers) once, not separately for the two render paths.
	const definitions: EvalToolDescriptionOptions["preludes"] = options.inlineTopics
		? options.preludes?.map(({ name, documentation, summary, topics }) => ({ name, documentation, summary, topics }))
		: options.preludes;
	for (const prelude of definitions ?? []) {
		const summary = evalPreludeSummary(prelude);
		if (summary === undefined) continue;
		// Without `read` every topic is inlined in full, so a first-call guide changes nothing there.
		const firstCall = options.firstCallGuides && !options.inlineTopics && hasEvalPreludeGuide(prelude);
		(firstCall ? firstCallPreludes : preludes).push({ name: prelude.name, summary });
	}
	const inlineTopics = options.inlineTopics ? getEvalDocTopics({ ...options, preludes: definitions }) : undefined;
	const description = prompt.doc(evalDescription, {
		...evalTemplateContext(options),
		preludes,
		firstCallPreludes: firstCallPreludes.length > 0 ? firstCallPreludes : undefined,
		toolNames: options.toolNames,
		inlineTopics: inlineTopics !== undefined,
	});
	for (const name in inlineTopics) description.block("inlineTopics").append(inlineTopics[name]);
	return description.render();
}

/** The single cell an eval call runs, resolved against its backend. */
interface ResolvedEvalCell extends PreparedEvalSource {
	toolCallId: string;
	title?: string;
	displayCode: string;
	/** The cell selects an environment (`%environment` etc.), committed only after success. */
	environmentChange: boolean;
	timeoutMs: number;
	reset: boolean;
	backend: ExecutorBackend;
	/** Timeout-clamp notice prefixed to every frame and the result. */
	notice: string | undefined;
	excludeWebP: boolean | undefined;
	programmatic: boolean;
	/** Aborts the run when the session tears down its eval executions. */
	sessionAbort: AbortController;
}

type JobFrameState = "running" | "completed" | "failed" | "cancelled";
type EmitUpdate = (text: string, details: EvalToolDetails) => void;

/** Settlement handed from a managed eval job to its foreground waiter. */
type ManagedEvalJobCompletion =
	| { kind: "completed"; result: AgentToolResult<EvalToolDetails | undefined> }
	| { kind: "failed"; error: unknown };

async function resolveBackend(
	session: ToolSession,
	language: EvalLanguage,
	probeOpts: BackendProbeOptions,
): Promise<ExecutorBackend> {
	const backends = resolveEvalBackends(session);
	if (language === "js") {
		if (!backends.js) throw new ToolError("JavaScript backend is disabled (PI_JS=0 or eval.js = false).");
		return jsBackend;
	}
	if (!backends.python) throw new ToolError("Python backend is disabled (PI_PY=0 or eval.py = false).");
	const availability = await pythonBackend.checkAvailability(session, probeOpts);
	throwIfAborted(probeOpts.signal);
	if (availability.ok) return pythonBackend;
	const remedy = backends.js
		? 'Python backend is unavailable in this session. Pass language: "js", or provide a working Python 3.8+ on PATH (or set python.interpreter).'
		: 'Python backend is unavailable in this session. Provide a working Python 3.8+ on PATH (or set python.interpreter) to use language: "py".';
	if (!availability.reason) throw new ToolError(remedy);
	const reason = truncateToWidth(
		replaceTabs(sanitizeText(shortenEmbeddedPaths(availability.reason))).replaceAll("\n", " "),
		TRUNCATE_LENGTHS.RECAP,
	);
	throw new ToolError(`${remedy}\n${reason}`);
}

function formatEvalInputLanguage(value: string): string {
	if (value === "py" || value === "python") return "python";
	if (value === "js" || value === "javascript") return "javascript";
	return value;
}

/** A backend status event with its configured thinking level resolved. */
function resolveStatusEvent(event: EvalStatusEvent): EvalStatusEvent {
	const level = event.resolvedThinkingLevel;
	return {
		...event,
		resolvedThinkingLevel: parseConfiguredThinkingLevel(typeof level === "string" ? level : undefined),
	};
}

export class EvalTool implements AgentTool<typeof evalSchema> {
	readonly name = "eval";
	readonly approval = "exec" as const;
	readonly loadMode = "essential";
	readonly label = "Eval";
	readonly strict = true;

	readonly formatApprovalDetails = (args: unknown): string[] => {
		const params = isRecord(args) ? args : {};
		const language =
			typeof params.language === "string" ? formatEvalInputLanguage(params.language) : "javascript (default)";
		const code = typeof params.code === "string" ? params.code : "";
		return [`Language: ${language}`, `Code:\n${truncateForPrompt(code)}`];
	};

	readonly intent = (args: Partial<typeof evalSchema.infer>): string | undefined => {
		const title = typeof args.title === "string" ? args.title : undefined;
		const language = typeof args.language === "string" ? formatEvalInputLanguage(args.language) : "javascript";
		return title || `running ${language}`;
	};

	/** One-line discovery summary listing the runtimes available this session. */
	get summary(): string {
		const names = this.#enabledLanguages().map(lang => EVAL_LANGUAGES[lang].name);
		return names.length > 0
			? `Execute ${joinWithOr(names)} in persistent kernels; load scripts or install packages`
			: "No eval runtimes are currently available";
	}

	get description(): string {
		return getEvalToolDescription(this.#descriptionOptions());
	}

	/** `help://eval/<topic>` docs follow the live prelude set, so a newly announced prelude is readable at once. */
	docTopics(): Record<string, string> {
		return getEvalDocTopics({
			...this.#descriptionOptions(),
			preludes: getEnabledEvalPreludes(this.session?.getEvalPreludes?.() ?? []),
		});
	}

	/** Description inputs; preludes come from the advertised snapshot so toggles never rewrite the cached tool prefix. */
	#descriptionOptions(): EvalToolDescriptionOptions {
		const session = this.session;
		if (!session) return {};
		const backends = resolveAdvertisedEvalBackends(session);
		const depthAllowsSpawning = canSpawnAtDepth(
			cfgTaskMaxRecursionDepth.get(session.settings),
			session.taskDepth ?? 0,
		);
		const perCallModel = perCallModelEnabled(session.settings, "eval");
		const perCallModelAdvertisement =
			session.advertisedPerCallModel?.() ??
			(perCallModel
				? getPerCallModelAdvertisement(session.settings, session.getActiveModel?.(), session.modelRegistry)
				: undefined);
		return {
			py: backends.python,
			js: backends.js,
			spawns: depthAllowsSpawning ? (session.getSessionSpawns?.() ?? "*") : false,
			timedPromotion: session.timedPromotion !== false,
			evalTools: cfgEvalToolsEnabled.get(session.settings),
			eagerDelegation: sessionDelegationBias(session) === "eager",
			waitTool: hasWaitTool(session),
			preludes: session.getAdvertisedEvalPreludes?.() ?? getEnabledEvalPreludes(session.getEvalPreludes?.() ?? []),
			inlineTopics: !docTopicsReadable(session),
			firstCallGuides: session.noteEvalPreludeCall !== undefined,
			autoProvision: cfgEvalAutoProvision.get(session.settings),
			perCallModel,
			perCallModelAdvertisement,
			toolNames: session.getAdvertisedEvalToolNames?.(),
			maxTimeout: cfgToolsMaxTimeout.get(session.settings),
		};
	}

	/** Session-scoped schema advertising only the enabled runtimes and the configured timeout ceiling. */
	get parameters(): typeof evalSchema {
		const langs = this.#enabledLanguages();
		const maxTimeout = this.session ? cfgToolsMaxTimeout.get(this.session.settings) : undefined;
		if (langs.length === EVAL_LANGUAGE_ORDER.length && !maxTimeout) return evalSchema;
		const key = `${langs.join(",")}:${maxTimeout ?? 0}`;
		if (this.#paramsKey !== key || !this.#cachedParams) {
			this.#cachedParams = type({
				language: type.enumerated(...langs).describe(describeLanguageField(langs)),
				...evalCellCommonFields,
				"timeout?": evalTimeoutSchema(maxTimeout),
			});
			this.#paramsKey = key;
		}
		return this.#cachedParams;
	}

	readonly #proxyExecutor?: EvalProxyExecutor;
	#paramsKey?: string;
	#cachedParams?: typeof evalSchema;
	readonly #environmentModes: Partial<Record<EvalLanguage, "managed" | "project">> = {};

	/**
	 * Languages enabled for this session, in display order. Detached tools (no
	 * session) fall back to the shipped defaults (py/js). Synchronous reads use
	 * only definitive memoized probes, never blocking runtime discovery.
	 */
	#enabledLanguages(): EvalLanguageToken[] {
		if (!this.session) return ["py", "js"];
		const backends = resolveAdvertisedEvalBackends(this.session);
		return EVAL_LANGUAGE_ORDER.filter(lang => (lang === "py" ? backends.python : backends.js));
	}

	constructor(
		private readonly session: ToolSession | null,
		options?: { proxyExecutor?: EvalProxyExecutor },
	) {
		this.#proxyExecutor = options?.proxyExecutor;
	}

	async execute(
		toolCallId: string,
		params: typeof evalSchema.infer,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<EvalToolDetails | undefined>> {
		// Like a shell command, a cell follows the batch's earlier writes; it also follows earlier cells, since one
		// kernel runs one foreground cell at a time in the order the model wrote them.
		const earlier = earlierCalls(ctx, signal, call => call.name === "eval" || OBSERVED_BY.exec(call));
		if (earlier) await earlier;
		const result = await this.#execute(toolCallId, params, signal, onUpdate, ctx);
		// A program parses the result: Spotlight's markers and cut lines would corrupt it.
		if (!this.session || ctx?.programmatic) return result;
		// Output shaped by the session's Spotlight experiment no longer matches the sink's line ranges.
		return shapeToolResult(
			this.session,
			toolCallId,
			{
				tool: "eval",
				command: params.code,
				source: params.code,
				exitCode: result.isError ? 1 : 0,
				archive: readsArchive(result.details),
			},
			result,
			signal,
			{ dropTruncation: true },
		);
	}

	async #execute(
		toolCallId: string,
		input: typeof evalSchema.infer,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<EvalToolDetails | undefined>> {
		const params = evalSchema(input);
		if (params instanceof type.errors) {
			throw new ToolError(`Validation failed for tool "eval": ${params.summary}`);
		}
		if (this.#proxyExecutor) return this.#proxyExecutor(params, signal);
		const session = this.session;
		if (!session) throw new ToolError("Eval tool requires a session when not using proxy executor");

		noteEvalPreludesNamed(params.code, params.language, session);
		const excludeWebP = webpExclusionForModel(session.getActiveModel?.());
		const language: EvalLanguage = params.language === "py" ? "python" : params.language;
		// Bound backend discovery by the cell timeout too: a hung probe would otherwise wedge the turn (#9466).
		// `timeout: 0` disables the deadline unless a positive `tools.maxTimeout` caps it (#21164).
		const maxTimeout = cfgToolsMaxTimeout.get(session.settings);
		const timeoutSec =
			params.timeout === 0 && !(maxTimeout > 0)
				? 0
				: clampTimeout("eval", params.timeout === 0 ? maxTimeout : params.timeout, maxTimeout);
		const notice =
			params.timeout !== undefined && params.timeout !== timeoutSec
				? formatTimeoutClampNotice(params.timeout, timeoutSec)
				: undefined;
		if (notice) {
			onUpdate?.({
				content: [{ type: "text", text: notice }],
				details: { language, languages: [language], notice },
			});
		}
		const backend = await resolveBackend(session, language, { signal, timeoutMs: timeoutSec * 1000 });
		const source = await prepareEvalSource(params, session, signal);
		const sessionAbortController = new AbortController();
		const cell: ResolvedEvalCell = {
			toolCallId,
			title: params.title,
			...source,
			displayCode: params.code,
			environmentChange: source.environment !== undefined,
			environment: source.environment ?? (this.#environmentModes[language] === "project" ? "project" : undefined),
			timeoutMs: timeoutSec * 1000,
			reset: params.reset ?? false,
			backend,
			notice,
			excludeWebP,
			programmatic: ctx?.programmatic === true,
			sessionAbort: sessionAbortController,
		};
		const emitToolUpdate: EmitUpdate | undefined = onUpdate
			? (text, details) => onUpdate({ content: [{ type: "text", text }], details })
			: undefined;
		const run = (
			runSignal: AbortSignal | undefined,
			emitUpdate: EmitUpdate | undefined,
			journal?: LineJournal,
		): Promise<AgentToolResult<EvalToolDetails | undefined>> => {
			const execution = this.#runCell(session, cell, runSignal, emitUpdate, journal);
			return session.trackEvalExecution?.(execution, sessionAbortController) ?? execution;
		};

		const autoBgManager = session.asyncJobManager;
		// At the running-job cap, run in the foreground instead of failing until a slot frees up.
		if (!autoBgManager || autoBgManager.atCapacity) {
			return await run(signal, emitToolUpdate);
		}

		// The cell budget pauses across bridge calls, so a cell may outlive it in wall time.
		const deadlineSec = timeoutSec === 0 ? undefined : timeoutSec;
		const foregroundWaitMs =
			session.timedPromotion !== false
				? resolveAutoBackgroundWaitMs(deadlineSec === undefined ? undefined : deadlineSec * 1000)
				: undefined;

		const rawLabel = params.title?.trim() || params.code.trim().split("\n", 1)[0] || "eval cell";
		const label = rawLabel.length > 120 ? `${rawLabel.slice(0, 117)}...` : rawLabel;

		let latestText = notice ?? "";
		let latestDetails: EvalToolDetails | undefined;
		let backgrounded = false;
		const completion = Promise.withResolvers<ManagedEvalJobCompletion>();
		const journal = new LineJournal();

		const jobId = autoBgManager.register(
			"eval",
			label,
			async ({ jobId, signal: runSignal, reportProgress }) => {
				const asyncState = (state: JobFrameState) => ({ state, jobId, type: "eval" }) as const;
				// Backgrounded frames carry `details.async`.
				const showJobFrame = (text: string, details: EvalToolDetails | undefined, state: JobFrameState) => {
					if (backgrounded) emitToolUpdate?.(text, { ...details, async: asyncState(state) });
				};
				// The delivery attaches these; the cell's card frames, which are persisted too, never carry them.
				let images: ImageContent[] | undefined;
				try {
					const result = await run(
						runSignal,
						(text, details) => {
							latestText = text;
							latestDetails = details;
							void reportProgress(text, { async: asyncState("running") });
							if (backgrounded) showJobFrame(text, details, "running");
							else emitToolUpdate?.(text, details);
						},
						journal,
					);
					const finalText =
						(result.content.find(block => block.type === "text")?.text ?? "") +
						formatOutputNotice(result.details?.meta);
					latestText = finalText;
					latestDetails = result.details;
					images = result.content.filter(block => block.type === "image");
					// Hand the full result (images included) to the foreground waiter first.
					completion.resolve({ kind: "completed", result });
					// An errored cell re-enters the failure path so the job manager records it as failed.
					if (result.isError === true) throw new ToolError(finalText || "Eval cell failed");
					showJobFrame(finalText, result.details, "completed");
					await reportProgress(finalText, { ...result.details, images, async: asyncState("completed") });
					return finalText;
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					latestText = message;
					const settledCellStatus = runSignal.aborted ? ("pending" as const) : ("error" as const);
					const failedDetails = latestDetails?.cells?.some(cell => cell.status === "running")
						? {
								...latestDetails,
								cells: latestDetails.cells.map(cell =>
									cell.status === "running" ? { ...cell, status: settledCellStatus } : cell,
								),
							}
						: latestDetails;
					latestDetails = failedDetails;
					completion.resolve({ kind: "failed", error });
					showJobFrame(message, failedDetails, runSignal.aborted ? "cancelled" : "failed");
					await reportProgress(message, { ...failedDetails, images, async: asyncState("failed") });
					throw error;
				} finally {
					journal.end();
				}
			},
			{
				slug: deriveEvalJobSlug(params.title, language),
				origin: "eval",
				outputs: runJobOutputs(journal, undefined, ctx?.toolSecrets?.sanitizeText),
				ownerId: session.getAgentId?.() ?? undefined,
				foreground: true,
				intent: session.getToolCallIntent?.(toolCallId),
				toolCallId,
			},
		);

		const backgroundStartResult = (reason?: string) =>
			buildBackgroundStartResult(jobId, cell, latestText, latestDetails, deadlineSec, reason);
		// Foreground-backed jobs stay hidden and undelivered until backgroundJob() promotes them.
		const waitResult = await raceJobSettlement(
			completion.promise,
			foregroundWaitMs,
			signal,
			ctx?.toolCall?.steeringSignal,
		);
		// A detaching interrupt (`detachTools`) asks a backgroundable cell to keep
		// running: the detach and the hard abort land in the same tick, so the wait can
		// still report the abort. The request decides, not which signal won the race.
		const detachRequested = ctx?.toolCall?.detachSignal?.aborted === true;
		switch (waitResult.kind) {
			case "completed":
				autoBgManager.releaseForegroundJob(jobId);
				return waitResult.result;
			case "failed":
				autoBgManager.releaseForegroundJob(jobId);
				throw waitResult.error;
			case "aborted":
				if (!detachRequested) {
					autoBgManager.cancel(jobId);
					autoBgManager.releaseForegroundJob(jobId);
					throw new ToolAbortError(latestText || "Eval cell aborted");
				}
		}
		backgrounded = true;
		autoBgManager.backgroundJob(jobId, { foregroundWindowSpent: waitResult.kind === "elapsed" && !detachRequested });
		// "steer": a queued message arrived mid-wait; background the cell so it injects promptly.
		return backgroundStartResult(waitResult.kind === "steer" || detachRequested ? "incoming message" : undefined);
	}

	/**
	 * Execute the resolved cell against its backend, streaming tail/detail updates through
	 * `emitUpdate`. Runs identically in the foreground path and inside a managed background job
	 * (which passes the job's own signal).
	 */
	async #runCell(
		session: ToolSession,
		cell: ResolvedEvalCell,
		signal: AbortSignal | undefined,
		emitUpdate: EmitUpdate | undefined,
		journal?: LineJournal,
	): Promise<AgentToolResult<EvalToolDetails | undefined>> {
		const { backend, notice, excludeWebP } = cell;
		if (signal?.aborted) throw new ToolAbortError();
		session.assertEvalExecutionAllowed?.();

		const languages = [backend.id];
		const tailBuffer = new TailBuffer(DEFAULT_MAX_BYTES * 2);
		const shellNotices: string[] = [];
		let backgroundJobIds: Set<string> | undefined;
		let mediaPaths: Set<string> | undefined;
		const images: ImageContent[] = [];
		const cellResult: EvalCellResult = {
			index: 0,
			title: cell.title,
			code: cell.displayCode,
			language: backend.id,
			output: "",
			status: "running",
		};
		// Live output of the running cell: the last `liveChars` UTF-16 units of `tailBuffer`, sliced on emit.
		let liveChars: number | undefined = 0;
		let updateTimer: NodeJS.Timeout | undefined;

		const changes = new FileChanges();
		/** Live snapshots copy the mutable parts; the final details hand them over. */
		const buildDetails = (live: boolean): EvalToolDetails => {
			const details: EvalToolDetails = {
				language: backend.id,
				languages,
				cells: [
					live
						? { ...cellResult, statusEvents: cellResult.statusEvents && [...cellResult.statusEvents] }
						: cellResult,
				],
			};
			if (backgroundJobIds) {
				let backgroundJobs: { id: string; label: string }[] | undefined;
				for (const id of backgroundJobIds) {
					const job = session.asyncJobManager?.getJob(id);
					if (job?.type === "bash" && job.status === "running") {
						(backgroundJobs ??= []).push({ id, label: job.label });
					}
				}
				if (backgroundJobs) details.backgroundJobs = backgroundJobs;
			}
			if (live && images.length > 0) details.images = images;
			if (mediaPaths) details.mediaPaths = [...mediaPaths];
			if (notice) details.notice = notice;
			return details;
		};

		// Chunks and status events can be very frequent: coalesce to one trailing snapshot per interval.
		const flushUpdate = () => {
			if (!updateTimer) return;
			clearTimeout(updateTimer);
			updateTimer = undefined;
			const text = tailBuffer.text();
			if (liveChars !== undefined) {
				cellResult.output = liveChars >= text.length ? text : text.slice(text.length - liveChars);
			}
			emitUpdate?.(notice ? `${notice}\n\n${text}` : text, buildDetails(true));
		};
		const pushUpdate = () => {
			if (!emitUpdate || updateTimer) return;
			updateTimer = setTimeout(flushUpdate, LIVE_UPDATE_INTERVAL_MS);
		};

		const outputSink = new OutputSink({
			allocateArtifact: session.allocateOutputArtifact,
			...resolveOutputSinkWindows(session.settings),
			artifactMaxBytes: resolveOutputSinkArtifactMaxBytes(session.settings),
			maxColumns: resolveOutputMaxColumns(session.settings),
			onChunk: chunk => {
				tailBuffer.append(chunk);
				journal?.push(chunk);
				if (liveChars !== undefined) liveChars += chunk.length;
				pushUpdate();
			},
		});
		let dumped: Promise<OutputSummary> | undefined;
		const finalizeOutput = () => (dumped ??= outputSink.dump());

		try {
			// The timeout budgets the runtime's own work; bridge waits pause it (EVAL_TIMEOUT_PAUSE_OP/RESUME_OP), and
			// no wall-clock deadline goes downstream so backends never arm a competing timer.
			const idleTimeoutMs = cell.timeoutMs === 0 ? undefined : cell.timeoutMs;
			const idle = idleTimeoutMs === undefined ? undefined : new IdleTimeout(idleTimeoutMs);
			const signals = [signal, idle?.signal, cell.sessionAbort.signal].filter(s => s !== undefined);
			pushUpdate();

			const startTime = Date.now();
			let result: ExecutorBackendResult;
			try {
				result = await backend.execute(cell.code, {
					cwd: session.cwd,
					sessionId: session.getEvalSessionId?.() ?? defaultEvalSessionId(session),
					parentToolCallId: cell.toolCallId,
					sessionFile: session.getSessionFile?.() ?? undefined,
					kernelOwnerId: session.getEvalKernelOwnerId?.() ?? undefined,
					signal: AbortSignal.any(signals),
					session,
					idleTimeoutMs,
					reset: cell.reset,
					filename: cell.filename,
					packages: cell.packages,
					environment: cell.environment,
					onChunk: chunk => outputSink.push(chunk),
					onFileChange: change => changes.add(change),
					onMedia: path => {
						(mediaPaths ??= new Set()).add(path);
						pushUpdate();
					},
					onStatus: event => {
						if (event.op === EVAL_TIMEOUT_PAUSE_OP) return idle?.pause();
						if (event.op === EVAL_TIMEOUT_RESUME_OP) return idle?.resume();
						if (event.op === "run") {
							if (typeof event.shellJobNotice === "string") shellNotices.push(event.shellJobNotice);
							// Display events are bounded; recovery must keep handles from earlier bridge calls too.
							if (Array.isArray(event.backgroundJobIds)) {
								for (const id of event.backgroundJobIds) {
									if (typeof id === "string") (backgroundJobIds ??= new Set()).add(id);
								}
							}
						}
						if (event.op === "log" && journal) journal.push(`${String(event.message ?? "")}\n`);
						recordStatusEvent(cellResult, resolveStatusEvent(event));
						pushUpdate();
					},
				});
			} finally {
				idle?.dispose();
				// Publish the cell's last live state before its final output replaces it.
				flushUpdate();
				liveChars = undefined;
			}
			const durationMs = Date.now() - startTime;

			const cellStatus: StatusEventLog = {};
			const cellViews = keptViews(result.displayOutputs);
			const imageNotes: string[] = [];
			let loggedLines = 0;
			for (const output of result.displayOutputs) {
				if (output.type === "image") {
					// Computer frames keep their native input coordinate space: no display resizing.
					if (output.detail === "original") {
						images.push(output);
						continue;
					}
					const resized = await resizeImage(output, { excludeWebP });
					const original =
						output.original ??
						(resized.data === output.data
							? undefined
							: await storeOriginalImage(Buffer.from(output.data, "base64")));
					images.push({
						type: "image",
						data: resized.data,
						mimeType: resized.mimeType,
						...(output.detail === undefined ? {} : { detail: output.detail }),
						...(original ? { original } : {}),
						// Remote references are valid only while the bytes remain unchanged.
						...(resized.data === output.data && resized.mimeType === output.mimeType
							? { url: output.url, providerFile: output.providerFile }
							: {}),
					});
					const dimensionNote = formatDimensionNote(resized);
					if (dimensionNote) imageNotes.push(`image ${imageNotes.length + 1}: ${dimensionNote}`);
				} else if (output.type === "status") {
					if (output.event.op === "log") loggedLines++;
					// Kept on the cell only: a call-level copy doubled every persisted event.
					recordStatusEvent(cellStatus, resolveStatusEvent(output.event));
				}
			}

			const runtimeOutput = result.output.trim();
			const stdoutTrimmed =
				cell.environmentChange && result.exitCode === 0
					? `${runtimeOutput ? `${runtimeOutput}\n` : ""}Eval environment: ${cell.environment}.`
					: runtimeOutput;
			const cellOutput = [stdoutTrimmed, imageNotes.join("\n")].filter(Boolean).join("\n\n");
			Object.assign(cellResult, {
				output: cellOutput,
				views: cellViews.length > 0 ? placeViews(cellOutput, cellViews) : undefined,
				exitCode: result.exitCode,
				durationMs,
				statusEvents: cellStatus.statusEvents,
				statusEventsElided: cellStatus.statusEventsElided,
			});
			if (cellOutput) tailBuffer.append(cellOutput);

			const { exitCode } = result;
			const failed = result.cancelled || (exitCode !== 0 && exitCode !== undefined);
			const aborted = failed && (result.cancelled || exitCode === undefined);
			// The text around the log block: the timeout clamp notice and a cancelled cell's raw output (or "[aborted]")
			// open the result, a nonzero exit's notice closes it.
			const leading = aborted ? cellOutput || result.output || "[aborted]" : cellOutput;
			const trailing = failed && !aborted && exitCode !== undefined ? formatExitCodeNotice(exitCode) : "";
			// The log block gets what that text, and the blank line joining it to each side, leaves of the inline budget.
			const logText =
				loggedLines > 0
					? formatLogLines(
							cellStatus.statusEvents ?? [],
							loggedLines,
							resolveArtifactSpillThreshold(session.settings) -
								(notice ? Buffer.byteLength(notice, "utf-8") + 2 : 0) -
								(leading ? Buffer.byteLength(leading, "utf-8") + 2 : 0) -
								(trailing ? Buffer.byteLength(trailing, "utf-8") + 2 : 0),
						)
					: "";
			let outputText: string;
			if (failed) {
				cellResult.status = "error";
				outputText = [leading, logText, trailing].filter(Boolean).join("\n\n");
			} else {
				if (cell.environmentChange && cell.environment) this.#environmentModes[backend.id] = cell.environment;
				cellResult.status = "complete";
				outputText =
					[cellOutput, logText].filter(Boolean).join("\n\n") ||
					(images.length > 0
						? `(${images.length} image${images.length === 1 ? "" : "s"}; no text output)`
						: "(no output)");
			}
			pushUpdate();

			// A cell need not print sh()'s return value. Its new jobs must still be addressable
			// from the cell result, without repeating a notice the caller did print.
			for (const promoted of shellNotices) {
				if (!outputText.includes(promoted)) outputText += `\n\n${promoted}`;
			}
			if (failed && !aborted && !cell.programmatic && !cell.loadedFromFile) {
				const savedHint = await saveFailedEvalCell(session, backend.id, cell.code);
				if (savedHint) outputText += `\n\n${savedHint}`;
			}
			const summary = summarizeFinal(cellOutput, await finalizeOutput());
			const details = buildDetails(false);
			// Transcripts draw changed files only after the settled cell.
			Object.assign(details, await changes.details());
			if (failed) details.isError = true;
			return toolResult(details)
				.content([{ type: "text", text: notice ? `${notice}\n\n${outputText}` : outputText }, ...images])
				.truncationFromSummary(summary, { direction: "tail" })
				.error(failed)
				.done();
		} finally {
			clearTimeout(updateTimer);
			if (!dumped) await finalizeOutput().catch(() => {});
		}
	}
}

/** Result when the cell converts into a background job: the live tail plus the background notice. */
function buildBackgroundStartResult(
	jobId: string,
	cell: ResolvedEvalCell,
	previewText: string,
	latestDetails: EvalToolDetails | undefined,
	timeoutSec: number | undefined,
	reason?: string,
): AgentToolResult<EvalToolDetails> {
	// latestDetails is a per-update copy, so tagging the async marker cannot leak into later progress.
	const { notice, backend } = cell;
	const language = backend.id;
	const details: EvalToolDetails = latestDetails ?? {
		language,
		languages: [language],
		cells: [
			{ index: 0, title: cell.title, code: cell.displayCode, language, output: previewText, status: "running" },
		],
	};
	if (notice) details.notice ??= notice;
	details.async = { state: "running", jobId, type: "eval" };
	const lines: string[] = [];
	const trimmedPreview = previewText.trimEnd();
	if (notice && !trimmedPreview.startsWith(notice)) lines.push(notice, "");
	if (trimmedPreview.length > 0) lines.push(trimmedPreview, "");
	lines.push(formatBackgroundNotice(jobId, timeoutSec, reason));
	return { content: [{ type: "text", text: lines.join("\n") }], details };
}

/**
 * The pretty views a cell keeps, in print order. Views only restyle text already in stdout, so a
 * dropped one still shows as that text: one over {@link MAX_VIEW_JSON_CHARS}, every one past
 * {@link MAX_CELL_VIEW_JSON_CHARS}, and a `small` one unless a full-size view of its print site is
 * kept too, so a loop's values render alike.
 */
function keptViews(outputs: readonly EvalDisplayOutput[]): EvalViewEntry[] {
	const sized: { entry: EvalViewEntry; small: boolean; site?: string; chars: number }[] = [];
	const sites = new Set<string>();
	for (const output of outputs) {
		if (output.type !== "view") continue;
		const chars = JSON.stringify(output.view).length;
		if (chars > MAX_VIEW_JSON_CHARS) continue;
		const text = sanitizeText(output.text).trim();
		if (!text) continue;
		const small = output.small === true;
		sized.push({ entry: { text, view: output.view }, small, site: output.site, chars });
		if (!small && output.site !== undefined) sites.add(output.site);
	}
	const kept: EvalViewEntry[] = [];
	let budget = MAX_CELL_VIEW_JSON_CHARS;
	for (const { entry, small, site, chars } of sized) {
		if (small && (site === undefined || !sites.has(site))) continue;
		budget -= chars;
		if (budget < 0) break;
		kept.push(entry);
	}
	return kept;
}

/** `views` with each `text` replaced by the span of `output` showing it (the column cap may have cut it). */
function placeViews(output: string, views: readonly EvalViewEntry[]): EvalViewEntry[] {
	let cursor = 0;
	return views.map(entry => {
		const span = findColumnCapped(output, entry.text, cursor);
		if (!span) return entry;
		cursor = span.end;
		return { text: output.slice(span.start, span.end), view: entry.view };
	});
}

/** The sink's summary re-based on the cell output the model sees, keeping what the sink dropped. */
function summarizeFinal(output: string, raw: OutputSummary): OutputSummary {
	const outputLines = output.length > 0 ? output.split("\n").length : 0;
	const outputBytes = Buffer.byteLength(output, "utf-8");
	return {
		output,
		truncated: raw.truncated,
		totalLines: outputLines + Math.max(0, raw.totalLines - raw.outputLines),
		totalBytes: outputBytes + Math.max(0, raw.totalBytes - raw.outputBytes),
		outputLines,
		outputBytes,
		artifactId: raw.artifactId,
		artifactElidedBytes: raw.artifactElidedBytes,
		artifactError: raw.artifactError,
		columnDroppedBytes: raw.columnDroppedBytes,
		columnTruncatedLines: raw.columnTruncatedLines,
		columnTruncatedRange: raw.columnTruncatedRange,
		columnMax: raw.columnMax,
	};
}

const LOG_BLOCK_HEADER = "log():";
const LOG_BLOCK_OMITTED = prompt.render(evalLogOmittedNotice);

/**
 * The cell's `log()` lines, so the model reads what the user's status display shows, held to `budgetBytes`. When the
 * budget or the bounded status log ({@link recordStatusEvent}) left lines out, the block keeps the newest that fit
 * and says so. Printed text that leaves no room for that line leaves the lines on the user's display only, as on
 * `main`.
 */
function formatLogLines(events: readonly EvalStatusEvent[], logged: number, budgetBytes: number): string {
	const messages = events.filter(event => event.op === "log").map(event => sanitizeText(String(event.message ?? "")));
	const body = messages.join("\n");
	const whole = `${LOG_BLOCK_HEADER}\n${body}`;
	if (messages.length === logged && Buffer.byteLength(whole, "utf-8") <= budgetBytes) return whole;
	const marked = `${LOG_BLOCK_HEADER}\n${LOG_BLOCK_OMITTED}`;
	// Room for kept lines after the newline that would precede them.
	const room = budgetBytes - Buffer.byteLength(marked, "utf-8") - 1;
	if (room < -1) return "";
	const content = room > 0 ? truncateTail(body, { maxBytes: room, maxLines: Number.MAX_SAFE_INTEGER }).content : "";
	return content ? `${marked}\n${content}` : marked;
}
