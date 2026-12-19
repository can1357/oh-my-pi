import { type } from "@oh-my-pi/omptype";
import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolApprovalDecision,
} from "@oh-my-pi/pi-agent-core";
import type { ImageContent, ToolExample } from "@oh-my-pi/pi-ai";
import { formatBackgroundNotice, formatExitCodeNotice, formatTimeoutClampNotice } from "./details/bash";
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import { earlierCalls, OBSERVED_BY } from "./earlier-calls";
import { shortenEmbeddedPaths, TRUNCATE_LENGTHS } from "../utils/render-utils";
import { parseConfiguredThinkingLevel } from "../thinking/levels";
import { isRecord, prompt, sanitizeText, untilAborted } from "@oh-my-pi/pi-utils";
import { deriveEvalJobSlug, raceJobSettlement, resolveAutoBackgroundWaitMs } from "../async";
import { LineJournal, runJobOutputs } from "../async/job-output";
import {
	type EvalBackendPromptContext,
	getEvalBackendHost,
	getEvalLanguageLabel,
	jsBackend,
	pythonBackend,
} from "../eval";
import type { BackendAvailability, ExecutorBackend, ExecutorBackendResult } from "../eval/backend";
import { type EvalBackendDefinition, getValidatedEvalBackendApproval } from "../eval/plugin-host";
import type { EvalDisplayOutput } from "../eval/types";
import { EVAL_TIMEOUT_PAUSE_OP, EVAL_TIMEOUT_RESUME_OP } from "../eval/bridge-timeout";
import { IdleTimeout } from "../eval/idle-timeout";
import {
	evalPreludeSummary,
	getEnabledEvalPreludes,
	hasEvalPreludeGuide,
	noteEvalPreludesNamed,
} from "../eval/preludes";
import { type PreparedEvalSource, prepareEvalSource, standaloneEvalCommand, standaloneLoadTarget } from "../eval/input";
import { type BackendProbeOptions, DEFAULT_PROBE_TIMEOUT_MS } from "../eval/probe";
import { defaultEvalSessionId } from "../eval/session-id";
import { InternalUrlRouter } from "../internal-urls";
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
import { resolveSpawnPolicy } from "../task/spawn-policy";
import { canSpawnAtDepth } from "../task/types";
import { webpExclusionForModel } from "../utils/image-input";
import { formatDimensionNote, type ImageResizeOptions, resizeImage } from "../utils/image-resize";
import type { ToolSession } from ".";
import { truncateForPrompt } from "./approval";
import {
	evalBackendPromptText,
	getRegisteredEvalBackends,
	isEvalBackendAdvertised,
	resolveAdvertisedEvalBackends,
	resolveAdvertisedExtraEvalBackends,
	resolveEvalBackends,
} from "./eval-backends";
import { formatOutputNotice } from "./output-meta-format";
import { resolveOutputMaxColumns, resolveOutputSinkArtifactMaxBytes, resolveOutputSinkHeadBytes } from "./output-meta";
import { readPathCandidates, resolveToCwd } from "./path-utils";
import { ToolAbortError, ToolError, throwIfAborted } from "./tool-errors";
import { hasWaitTool } from "./wait";
import { toolResult } from "./tool-result";
import { clampTimeout, TOOL_TIMEOUTS } from "./tool-timeouts";
import { docTopicsReadable } from "./doc-topics";
import { FileChanges } from "./file-changes";

import { cfgEvalAutoProvision, cfgEvalToolsEnabled } from "../eval/settings";
import { cfgTaskMaxRecursionDepth, perCallModelEnabled } from "../task/settings";
import { getPerCallModelAdvertisement } from "../task/model-approval";
import { shapeToolResult } from "../spotlight";
import { cfgToolsMaxTimeout } from "./settings";

/** Language token for an `eval` call: built-in `py`/`js` or a plugin backend id. */
export type EvalLanguageToken = "py" | "js" | (string & {});
const EVAL_LANGUAGE_ORDER: readonly EvalLanguageToken[] = ["py", "js"];
const EVAL_LANGUAGES: Record<string, { runtime: string; name: string }> = {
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

function describeLanguageField(
	langs: readonly EvalLanguageToken[],
	descriptions?: ReadonlyMap<string, string>,
): string {
	return langs.map(lang => descriptions?.get(lang) ?? EVAL_LANGUAGES[lang]?.runtime ?? `"${lang}"`).join("; ");
}

const evalCellCommonFields = {
	code: type("string").describe("Code or standalone % command."),
	"title?": type("string").describe("Short transcript label."),
	"timeout?": evalTimeoutSchema(),
	"reset?": type("boolean").describe("Wipe only this kernel."),
};

function evalTimeoutSchema(
	maxTimeout?: number,
	options?: { boundedIds?: readonly string[]; unboundedIds?: readonly string[] },
) {
	const { min, max } = TOOL_TIMEOUTS.eval;
	// The deadline an omitted `timeout` resolves to, after any configured ceiling.
	const defaultTimeout = clampTimeout("eval", undefined, maxTimeout);
	const boundedIds = options?.boundedIds ?? [];
	const unboundedIds = options?.unboundedIds ?? ["py", "js"];
	let disabled: string;
	if (maxTimeout !== undefined && maxTimeout > 0) {
		disabled = `0 means the ceiling. Configured tools.maxTimeout: ${maxTimeout}s (effective ceiling ${clampTimeout("eval", max, maxTimeout)}s).`;
	} else if (boundedIds.length === 0) {
		disabled = "0 disables it.";
	} else if (unboundedIds.length === 0) {
		disabled = `0 clamps to ${max}s.`;
	} else {
		disabled = `0 disables it on ${unboundedIds.join("/")} (clamps to ${max}s on ${boundedIds.join("/")}).`;
	}
	return type("number").describe(
		`Cell deadline in seconds (default ${defaultTimeout}); nonzero values clamp to ${min}–${max}; ${disabled}`,
	);
}

/** Static schema with the built-in language union; {@link EvalTool.parameters} narrows or extends the wire copy per session. */
const evalSchema = type({
	language: type("'py' | 'js'").describe(describeLanguageField(EVAL_LANGUAGE_ORDER)),
	...evalCellCommonFields,
});
/** Parsed `eval` tool arguments with the language widened to any registered backend token. */
export type EvalToolParams = Omit<typeof evalSchema.infer, "language"> & {
	language: EvalLanguageToken;
};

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
/** Decode-verifies an `original`-detail image without resizing or re-encoding it: only the verified decode caps apply. */
const VERIFY_ORIGINAL_IMAGE_OPTIONS: ImageResizeOptions = {
	maxWidth: Number.MAX_SAFE_INTEGER,
	maxHeight: Number.MAX_SAFE_INTEGER,
	maxBytes: Number.MAX_SAFE_INTEGER,
	minDimension: 0,
	excludeWebP: false,
	verifyDecode: true,
};

/** Model-facing eval description: core kernel surface plus one pointer per linked doc topic. */
export function getEvalToolDescription(options: EvalToolDescriptionOptions = {}): string {
	const preludes: { name: string; summary: string }[] = [];
	const firstCallPreludes: { name: string; summary: string }[] = [];
	// An inline listing needs both each summary and its full topic. Read live documentation
	// (e.g. computer's act helpers) once, not separately for the two render paths.
	const definitions: EvalToolDescriptionOptions["preludes"] = options.inlineTopics
		? options.preludes?.map(({ name, documentation, summary }) => ({ name, documentation, summary }))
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
	/** Decode-verify returned images before attaching them to the tool result. */
	verifyDecodedImages: boolean;
	/** Aborts the run when the session tears down its eval executions. */
	sessionAbort: AbortController;
}

type JobFrameState = "running" | "completed" | "failed" | "cancelled";
type EmitUpdate = (text: string, details: EvalToolDetails) => void;

/** Settlement handed from a managed eval job to its foreground waiter. */
type ManagedEvalJobCompletion =
	| { kind: "completed"; result: AgentToolResult<EvalToolDetails | undefined> }
	| { kind: "failed"; error: unknown };

/**
 * Resolve a cell's source. A plugin's `prepareSource` runs under the cell deadline. Core `prepareEvalSource` reads
 * host files for `%load`, so a backend that declares itself filesystem-free without its own `prepareSource` never reaches it.
 */
async function prepareCellSource(
	params: EvalToolParams,
	def: EvalBackendDefinition | undefined,
	session: ToolSession,
	timeoutSec: number,
	signal: AbortSignal | undefined,
): Promise<PreparedEvalSource> {
	if (!def?.prepareSource) {
		if (def?.approvalTouchesFilesystem !== false) return prepareEvalSource(params, session, signal);
		if (standaloneEvalCommand(params.code) === "load") {
			throw new ToolError(
				`%load is unavailable on the "${def.id}" backend: it does not touch the host filesystem and defines no prepareSource.`,
			);
		}
		return { code: params.code };
	}
	const deadline = timeoutSec > 0 ? AbortSignal.timeout(timeoutSec * 1000) : undefined;
	const prepareSignal = deadline && signal ? AbortSignal.any([signal, deadline]) : (deadline ?? signal);
	try {
		const pending = def.prepareSource(
			{ language: params.language, code: params.code },
			session,
			prepareSignal,
			getEvalBackendHost(),
		);
		return await untilAborted(prepareSignal, pending);
	} catch (error) {
		throwIfAborted(signal);
		if (!deadline?.aborted) throw error;
		throw new ToolError(`Preparing ${def.label} source exceeded the ${timeoutSec}s cell timeout.`);
	}
}

/** Whether `%load` works on `def`: it owns source preparation, or core may read host files for it. */
function backendSupportsLoad(def: EvalBackendDefinition): boolean {
	return Boolean(def.prepareSource) || def.approvalTouchesFilesystem !== false;
}

/**
 * A plugin's availability probe, bounded by the cell timeout and {@link DEFAULT_PROBE_TIMEOUT_MS} like the built-in
 * probes: one that never settles would wedge the foreground call, even under `timeout: 0`. The plugin receives the
 * bounded signal so it can stop its own work.
 */
async function checkRegisteredAvailability(
	registered: EvalBackendDefinition,
	session: ToolSession,
	probeOpts: BackendProbeOptions,
): Promise<BackendAvailability> {
	const { signal, timeoutMs } = probeOpts;
	const cellBounded = Boolean(timeoutMs && timeoutMs > 0 && timeoutMs <= DEFAULT_PROBE_TIMEOUT_MS);
	const effectiveProbeMs =
		timeoutMs && timeoutMs > 0 ? Math.min(timeoutMs, DEFAULT_PROBE_TIMEOUT_MS) : DEFAULT_PROBE_TIMEOUT_MS;
	const deadline = AbortSignal.timeout(effectiveProbeMs);
	const probeSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
	try {
		return await untilAborted(probeSignal, () =>
			registered.checkAvailability(session, { ...probeOpts, signal: probeSignal }),
		);
	} catch (error) {
		throwIfAborted(signal);
		if (!deadline.aborted) throw error;
		throw new ToolError(
			`Checking ${registered.label} availability exceeded the ${effectiveProbeMs / 1000}s ${cellBounded ? "cell" : "probe"} timeout.`,
		);
	}
}

async function resolveBackend(
	session: ToolSession,
	language: EvalLanguage,
	registered: EvalBackendDefinition | undefined,
	probeOpts: BackendProbeOptions,
): Promise<ExecutorBackend> {
	if (registered) {
		if (!isEvalBackendAdvertised(registered, session)) {
			throw new ToolError(`${registered.label} backend is disabled in this session.`);
		}
		const availability = await checkRegisteredAvailability(registered, session, probeOpts);
		throwIfAborted(probeOpts.signal);
		if (!availability.ok) {
			throw new ToolError(availability.reason ?? `${registered.label} eval backend is unavailable.`);
		}
		const host = getEvalBackendHost();
		return {
			id: registered.id,
			label: registered.label,
			highlightLang: registered.highlightLang,
			checkAvailability: (probeSession, opts) => registered.checkAvailability(probeSession, opts),
			execute: (code, opts) => registered.execute(code, opts, host),
		};
	}
	const backends = resolveEvalBackends(session);
	if (language === "js") {
		if (!backends.js) throw new ToolError("JavaScript backend is disabled (PI_JS=0 or eval.js = false).");
		return jsBackend;
	}
	if (!backends.python) throw new ToolError("Python backend is disabled (PI_PY=0 or eval.py = false).");
	const availability = await pythonBackend.checkAvailability(session, probeOpts);
	throwIfAborted(probeOpts.signal);
	if (availability.ok) return pythonBackend;
	const extraFallbacks = resolveAdvertisedExtraEvalBackends(session).map(backend => `"${backend.id}"`);
	const fallbacks = [...(backends.js ? ['"js"'] : []), ...extraFallbacks];
	const remedy =
		fallbacks.length > 0
			? `Python backend is unavailable in this session. Pass language: ${joinWithOr(fallbacks)}, or provide a working Python 3.8+ on PATH (or set python.interpreter).`
			: 'Python backend is unavailable in this session. Provide a working Python 3.8+ on PATH (or set python.interpreter) to use language: "py".';
	if (!availability.reason) throw new ToolError(remedy);
	const reason = truncateToWidth(
		replaceTabs(sanitizeText(shortenEmbeddedPaths(availability.reason))).replaceAll("\n", " "),
		TRUNCATE_LENGTHS.RECAP,
	);
	throw new ToolError(`${remedy}\n${reason}`);
}

function formatEvalInputLanguage(value: string, session?: ToolSession | null): string {
	if (value === "py" || value === "python") return "python";
	if (value === "js" || value === "javascript") return "javascript";
	if (session) {
		const def = getRegisteredEvalBackends(session).get(value);
		if (def) return def.inputLabel ?? def.label;
	}
	return getEvalLanguageLabel(value) ?? value;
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
	readonly approval = (args: unknown): ToolApprovalDecision => {
		if (isRecord(args) && typeof args.language === "string" && this.session) {
			const def = getRegisteredEvalBackends(this.session).get(args.language);
			// The snapshot validated at registration: the plugin's own object may have changed since.
			const approval = def && getValidatedEvalBackendApproval(def);
			if (approval !== undefined) return approval;
		}
		return "exec";
	};
	readonly approvalTouchesFilesystem = (args: unknown): boolean => {
		if (isRecord(args) && typeof args.language === "string" && this.session) {
			const def = getRegisteredEvalBackends(this.session).get(args.language);
			if (def?.approvalTouchesFilesystem !== undefined) return def.approvalTouchesFilesystem;
		}
		return true;
	};
	/**
	 * The host script a standalone `%load` reads through core `prepareEvalSource`, so `tools.restrictedFolders` covers it
	 * whatever the backend's approval tier. A backend that owns `%load` (`prepareSource`) or touches no filesystem never
	 * reaches that read. Runs before preflight on unvalidated input: it reports only what it can resolve.
	 */
	readonly approvalRestrictionPaths = (args: unknown): readonly string[] | undefined => {
		const session = this.session;
		if (!session || !isRecord(args) || typeof args.code !== "string") return undefined;
		const file = standaloneLoadTarget(args.code);
		if (file === undefined) return undefined;
		const def = typeof args.language === "string" ? getRegisteredEvalBackends(session).get(args.language) : undefined;
		if (def && (def.prepareSource || def.approvalTouchesFilesystem === false)) return undefined;
		// Internal URLs resolve through their own handlers, and remote scripts are refused before any read.
		if (InternalUrlRouter.instance().canHandle(file)) return undefined;
		if (/^[a-z][a-z0-9+.-]*:\/\//i.test(file) && !file.startsWith("file://")) return undefined;
		try {
			// `resolveReadPath` may fall back to an alternate spelling of the name, so every candidate is checked.
			return [...new Set(readPathCandidates(resolveToCwd(file, session.cwd)))];
		} catch {
			return undefined;
		}
	};
	/** Records the backend that owned this call's language when it was approved; `#execute` refuses the call if that changes. */
	readonly bindApprovalTargets = (args: unknown): void => {
		if (!isRecord(args) || typeof args.language !== "string" || !this.session) return;
		this.#boundBackends.set(args, getRegisteredEvalBackends(this.session).get(args.language) ?? null);
	};
	readonly loadMode = "essential";
	readonly label = "Eval";
	readonly strict = true;

	readonly formatApprovalDetails = (args: unknown): string[] => {
		const params = isRecord(args) ? args : {};
		const language =
			typeof params.language === "string"
				? formatEvalInputLanguage(params.language, this.session)
				: "javascript (default)";
		const code = typeof params.code === "string" ? params.code : "";
		return [`Language: ${language}`, `Code:\n${truncateForPrompt(code)}`];
	};

	readonly intent = (args: Partial<EvalToolParams>): string | undefined => {
		const title = typeof args.title === "string" ? args.title : undefined;
		const language =
			typeof args.language === "string" ? formatEvalInputLanguage(args.language, this.session) : "javascript";
		return title || `running ${language}`;
	};

	/** One-line discovery summary listing the runtimes available this session. */
	get summary(): string {
		const registered = this.session ? getRegisteredEvalBackends(this.session) : undefined;
		const extraBackends = this.session ? resolveAdvertisedExtraEvalBackends(this.session) : [];
		const langs = this.#enabledLanguages(extraBackends);
		if (langs.length === 0) return "No eval runtimes are currently available";
		const names = langs.map(lang => registered?.get(lang)?.label ?? EVAL_LANGUAGES[lang]?.name ?? lang);
		// `%pip` and `%bun add` exist only on the built-in kernels; a plugin-only session can at most `%load`.
		const hasBuiltin = langs.some(lang => lang === "py" || lang === "js");
		const setup = hasBuiltin
			? "; load scripts or install packages"
			: extraBackends.some(backendSupportsLoad)
				? "; load scripts"
				: "";
		return `Execute ${joinWithOr(names)} in persistent kernels${setup}`;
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
		const evalTools = cfgEvalToolsEnabled.get(session.settings);
		const maxTimeout = cfgToolsMaxTimeout.get(session.settings);
		const spawns = depthAllowsSpawning ? (session.getSessionSpawns?.() ?? "*") : false;
		const promptCtx: EvalBackendPromptContext = {
			py: backends.python,
			js: backends.js,
			evalTools,
			spawns: resolveSpawnPolicy(spawns).enabled,
			maxTimeout,
		};
		const extraBackends = resolveAdvertisedExtraEvalBackends(session).map(backend => ({
			id: backend.id,
			label: backend.label,
			promptDescription: evalBackendPromptText(backend, "promptDescription", promptCtx),
			standalonePrelude: backend.standalonePrelude?.trim() || undefined,
			criticalGuidance: evalBackendPromptText(backend, "criticalGuidance", promptCtx),
			boundedTimeout: backend.boundedTimeout === true,
			preludeFlavor: backend.preludeFlavor,
			supportsLoad: backendSupportsLoad(backend),
		}));
		return {
			py: backends.python,
			js: backends.js,
			extraBackends,
			spawns,
			timedPromotion: session.timedPromotion !== false,
			evalTools,
			eagerDelegation: sessionDelegationBias(session) === "eager",
			waitTool: hasWaitTool(session),
			preludes: session.getAdvertisedEvalPreludes?.() ?? getEnabledEvalPreludes(session.getEvalPreludes?.() ?? []),
			inlineTopics: !docTopicsReadable(session),
			firstCallGuides: session.noteEvalPreludeCall !== undefined,
			autoProvision: cfgEvalAutoProvision.get(session.settings),
			perCallModel,
			perCallModelAdvertisement,
			toolNames: session.getAdvertisedEvalToolNames?.(),
			maxTimeout,
		};
	}

	/** Only syntax not obvious from the field schema; filtered by enabled language. */
	static readonly #examples: readonly ToolExample<typeof evalSchema.infer>[] = [
		{
			caption: "Load a script with spaces without echoing its source",
			call: { language: "py", code: '%load "scripts/my setup.py"' },
		},
	];
	get examples(): readonly ToolExample<typeof evalSchema.infer>[] {
		const extraBackends = this.session ? resolveAdvertisedExtraEvalBackends(this.session) : [];
		const langs = new Set(this.#enabledLanguages(extraBackends));
		return EvalTool.#examples.filter(ex => "call" in ex && langs.has(ex.call.language));
	}

	/** Session-scoped schema advertising only the enabled runtimes and the configured timeout ceiling. */
	get parameters(): typeof evalSchema {
		const maxTimeout = this.session ? cfgToolsMaxTimeout.get(this.session.settings) : undefined;
		const extraBackends = this.session ? resolveAdvertisedExtraEvalBackends(this.session) : [];
		const langs = this.#enabledLanguages(extraBackends);
		const boundedIds = extraBackends.filter(backend => backend.boundedTimeout).map(backend => backend.id);
		if (extraBackends.length === 0 && langs.length === EVAL_LANGUAGE_ORDER.length && !maxTimeout) return evalSchema;
		const descriptions = new Map<string, string>();
		for (const backend of extraBackends) {
			descriptions.set(backend.id, backend.runtimeDescription ?? `"${backend.id}": ${backend.label}`);
		}
		const key = `${langs.join(",")}:${boundedIds.join(",")}:${maxTimeout ?? 0}:${[...descriptions.values()].join("\0")}`;
		if (this.#paramsKey !== key || !this.#cachedParams) {
			const boundedSet = new Set(boundedIds);
			const unboundedIds = langs.filter(lang => !boundedSet.has(lang));
			const languageSchema = type.enumerated(...langs).describe(describeLanguageField(langs, descriptions));
			this.#cachedParams = type({
				language: languageSchema,
				...evalCellCommonFields,
				"timeout?": evalTimeoutSchema(maxTimeout, { boundedIds, unboundedIds }),
			}) as typeof evalSchema;
			this.#paramsKey = key;
		}
		return this.#cachedParams;
	}

	readonly #proxyExecutor?: EvalProxyExecutor;
	/** The backend that owned each approved call's language at approval (`null`: a built-in runtime), keyed by the call's arguments. */
	readonly #boundBackends = new WeakMap<object, EvalBackendDefinition | null>();
	#paramsKey?: string;
	#cachedParams?: typeof evalSchema;
	#validationKey?: string;
	#cachedValidation?: typeof evalSchema;
	readonly #environmentModes: Partial<Record<EvalLanguage, "managed" | "project">> = {};

	/** Refuses a call approved under one backend when another now owns its language, so a swap never runs under the old approval. */
	#assertApprovedBackend(input: unknown, registered: ReadonlyMap<string, EvalBackendDefinition> | undefined): void {
		if (!isRecord(input) || !this.#boundBackends.has(input)) return;
		const current = typeof input.language === "string" ? registered?.get(input.language) : undefined;
		if (this.#boundBackends.get(input) !== (current ?? null)) {
			throw new ToolError("Eval backend changed between approval and execution; retry the call.");
		}
	}

	/** Input schema accepting the built-in languages plus every registered plugin id; rebuilt only when the id set changes. */
	#validationSchema(registered: ReadonlyMap<string, EvalBackendDefinition> | undefined): typeof evalSchema {
		if (!registered || registered.size === 0) return evalSchema;
		const key = [...registered.keys()].join(",");
		if (this.#validationKey !== key || !this.#cachedValidation) {
			this.#cachedValidation = type({
				language: type.enumerated(...EVAL_LANGUAGE_ORDER, ...registered.keys()),
				...evalCellCommonFields,
			}) as typeof evalSchema;
			this.#validationKey = key;
		}
		return this.#cachedValidation;
	}

	/**
	 * Languages enabled for this session, in display order. Detached tools (no
	 * session) fall back to the shipped defaults (py/js). Synchronous reads use
	 * only definitive memoized probes, never blocking runtime discovery.
	 */
	#enabledLanguages(extraBackends: readonly EvalBackendDefinition[]): EvalLanguageToken[] {
		if (!this.session) return ["py", "js"];
		const backends = resolveAdvertisedEvalBackends(this.session);
		const langs: EvalLanguageToken[] = EVAL_LANGUAGE_ORDER.filter(lang =>
			lang === "py" ? backends.python : backends.js,
		);
		for (const backend of extraBackends) {
			langs.push(backend.id);
		}
		return langs;
	}

	constructor(
		private readonly session: ToolSession | null,
		options?: { proxyExecutor?: EvalProxyExecutor },
	) {
		this.#proxyExecutor = options?.proxyExecutor;
	}

	async execute(
		toolCallId: string,
		params: EvalToolParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<EvalToolDetails | undefined>> {
		// Like a shell command, a cell follows the batch's earlier writes; it also follows earlier cells, since one
		// kernel runs one foreground cell at a time in the order the model wrote them.
		const earlier = earlierCalls(ctx, signal, call => call.name === "eval" || OBSERVED_BY.exec(call));
		if (earlier) await earlier;
		const result = await this.#execute(toolCallId, params, signal, onUpdate, ctx);
		if (!this.session) return result;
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
		input: EvalToolParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<EvalToolDetails | undefined>> {
		const registeredBackends = this.session ? getRegisteredEvalBackends(this.session) : undefined;
		this.#assertApprovedBackend(input, registeredBackends);
		const params = this.#validationSchema(registeredBackends)(input);
		if (params instanceof type.errors) {
			throw new ToolError(`Validation failed for tool "eval": ${params.summary}`);
		}
		if (this.#proxyExecutor) return this.#proxyExecutor(params, signal);
		const session = this.session;
		if (!session) throw new ToolError("Eval tool requires a session when not using proxy executor");

		const registeredDef = registeredBackends?.get(params.language);
		const preludeFlavor = params.language === "py" ? "py" : (registeredDef?.preludeFlavor ?? "js");
		noteEvalPreludesNamed(params.code, preludeFlavor, session);
		const excludeWebP = webpExclusionForModel(session.getActiveModel?.());
		const language: EvalLanguage = params.language === "py" ? "python" : params.language;
		// Bound backend discovery by the cell timeout too: a hung probe would otherwise wedge the turn (#9466).
		// `timeout: 0` disables the deadline unless a positive `tools.maxTimeout` caps it (#21164);
		// backends with `boundedTimeout` always clamp `timeout: 0` to the bounded ceiling.
		const maxTimeout = cfgToolsMaxTimeout.get(session.settings);
		let timeoutSec: number;
		if (params.timeout !== 0) {
			timeoutSec = clampTimeout("eval", params.timeout, maxTimeout);
		} else if (registeredDef?.boundedTimeout) {
			timeoutSec = clampTimeout("eval", TOOL_TIMEOUTS.eval.max, maxTimeout);
		} else {
			timeoutSec = maxTimeout > 0 ? clampTimeout("eval", maxTimeout, maxTimeout) : 0;
		}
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
		// Discovery and preparation are async: an extension suspended or replaced meanwhile must not run the cell.
		const assertBackendCurrent = (): void => {
			if (registeredDef && getRegisteredEvalBackends(session).get(params.language) !== registeredDef) {
				throw new ToolError("Eval backend changed or was suspended before execution; retry the call.");
			}
		};
		const backend = await resolveBackend(session, language, registeredDef, {
			signal,
			timeoutMs: timeoutSec * 1000,
		});
		assertBackendCurrent();
		const source = await prepareCellSource(params, registeredDef, session, timeoutSec, signal);
		assertBackendCurrent();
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
			verifyDecodedImages: registeredDef?.verifyDecodedImages === true,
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
					// Hand the full result (images included) to the foreground waiter first.
					completion.resolve({ kind: "completed", result });
					// An errored cell re-enters the failure path so the job manager records it as failed.
					if (result.isError === true) throw new ToolError(finalText || "Eval cell failed");
					showJobFrame(finalText, result.details, "completed");
					await reportProgress(finalText, { ...result.details, async: asyncState("completed") });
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
					await reportProgress(message, { ...failedDetails, async: asyncState("failed") });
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
		const images: ImageContent[] = [];
		const cellResult: EvalCellResult = {
			index: 0,
			title: cell.title,
			code: cell.displayCode,
			language: backend.id,
			highlightLang: backend.highlightLang,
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
			if (live && images.length > 0) details.images = images;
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
			headBytes: resolveOutputSinkHeadBytes(session.settings),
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
					onStatus: event => {
						if (event.op === EVAL_TIMEOUT_PAUSE_OP) return idle?.pause();
						if (event.op === EVAL_TIMEOUT_RESUME_OP) return idle?.resume();
						if (event.op === "run" && typeof event.shellJobNotice === "string")
							shellNotices.push(event.shellJobNotice);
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
					if (output.detail === "original" && !cell.verifyDecodedImages) {
						images.push(output);
						continue;
					}
					const verifyDecode = cell.verifyDecodedImages;
					// Only the inline payload that will be published: a plugin's own `bytes` could describe other content.
					const resized = await resizeImage(
						verifyDecode ? { type: "image", data: output.data, mimeType: output.mimeType } : output,
						output.detail === "original" ? VERIFY_ORIGINAL_IMAGE_OPTIONS : { excludeWebP, verifyDecode },
					);
					if (verifyDecode && resized.decodeFailed) {
						imageNotes.push("omitted an unreadable or unsupported image");
						continue;
					}
					images.push({
						type: "image",
						data: resized.data,
						mimeType: resized.mimeType,
						...(output.detail === undefined ? {} : { detail: output.detail }),
						// Remote references are valid only while the bytes remain unchanged, and a verified image is published as
						// the inline bytes core decoded: a plugin's `url` or `providerFile` could name other content.
						...(!verifyDecode && resized.data === output.data && resized.mimeType === output.mimeType
							? { url: output.url, providerFile: output.providerFile }
							: {}),
					});
					const dimensionNote = formatDimensionNote(resized);
					if (dimensionNote) imageNotes.push(`image ${images.length}: ${dimensionNote}`);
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
							DEFAULT_MAX_BYTES -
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
			{
				index: 0,
				title: cell.title,
				code: cell.displayCode,
				language,
				highlightLang: backend.highlightLang,
				output: previewText,
				status: "running",
			},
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
