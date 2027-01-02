import { extractHttpStatusFromError, isRecord } from "@oh-my-pi/pi-utils";
import type { CapturedHttpErrorResponse } from "../utils/http-inspector";
import { isOpenAIRequestValidationError, OpenAIResponsesRequestRejection } from "./openai-request-error";

/**
 * Fallback marker: the server rejected the `chat_template_kwargs.reasoning_effort`
 * spelling itself (strict kwargs whitelists — Ninfer-style servers), not the
 * effort value. Apply strips the kwarg and hoists the value onto the top-level
 * `reasoning_effort` field when that spelling is absent.
 * @internal
 */
export const STRIP_TEMPLATE_KWARG_REASONING_EFFORT = Symbol("strip-template-kwarg-reasoning-effort");

/** @internal */
export type OpenAIReasoningEffortFallback = string | null | typeof STRIP_TEMPLATE_KWARG_REASONING_EFFORT;

/** @internal */
export interface ResolvedOpenAIReasoningEffortFallback {
	fallback: OpenAIReasoningEffortFallback;
	rejectedEffort: string | undefined;
}

/** @internal */
export interface OpenAIReasoningEffortFallbackState {
	reasoningEffortFallbacks: Map<string, OpenAIReasoningEffortFallback>;
}

const ENABLED_REASONING_VALUES = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const KNOWN_REASONING_VALUE: Readonly<Record<string, true>> = {
	none: true,
	minimal: true,
	low: true,
	medium: true,
	high: true,
	xhigh: true,
	max: true,
};
const REASONING_VALUE_RANK: Readonly<Record<string, number>> = {
	minimal: 0,
	low: 1,
	medium: 2,
	high: 3,
	xhigh: 4,
	max: 5,
};

/** @internal */
export function createOpenAIReasoningEffortFallbackState(): OpenAIReasoningEffortFallbackState {
	return { reasoningEffortFallbacks: new Map() };
}

/** @internal */
export function clearOpenAIReasoningEffortFallbackState(state: OpenAIReasoningEffortFallbackState): void {
	state.reasoningEffortFallbacks.clear();
}

/** @internal */
export function getOpenAIReasoningEffortFallback(
	state: OpenAIReasoningEffortFallbackState | undefined,
	key: string,
	rejectedEffort?: string,
): OpenAIReasoningEffortFallback | undefined {
	const fallbacks = state?.reasoningEffortFallbacks;
	if (!fallbacks) return undefined;
	const fallback = fallbacks.get(key);
	// Reasoning-unsupported is model-wide and wins over every effort-specific
	// remap. String fallbacks otherwise apply only to their rejected effort;
	// the kwargs-spelling marker remains model-wide.
	if (fallback === null) return null;
	if (rejectedEffort !== undefined) {
		const scoped = fallbacks.get(scopeOpenAIReasoningEffortFallbackKey(key, rejectedEffort));
		if (scoped !== undefined) return scoped;
	}
	return rejectedEffort !== undefined && typeof fallback === "string" ? undefined : fallback;
}

/** @internal */
export function rememberOpenAIReasoningEffortFallback(
	state: OpenAIReasoningEffortFallbackState | undefined,
	key: string,
	fallback: OpenAIReasoningEffortFallback,
	rejectedEffort?: string,
): void {
	const storageKey = typeof fallback === "string" ? scopeOpenAIReasoningEffortFallbackKey(key, rejectedEffort) : key;
	if (typeof fallback === "string" && rejectedEffort !== undefined && fallback === rejectedEffort) {
		state?.reasoningEffortFallbacks.delete(storageKey);
		return;
	}
	state?.reasoningEffortFallbacks.set(storageKey, fallback);
}

function scopeOpenAIReasoningEffortFallbackKey(key: string, rejectedEffort: string | undefined): string {
	return rejectedEffort === undefined ? key : `${key}:${rejectedEffort}`;
}

/** @internal */
export function createOpenAIReasoningEffortFallbackKey(
	endpoint: "chat-completions" | "responses" | "azure-responses",
	baseUrl: string | undefined,
	wireModelId: string | undefined,
): string {
	return `${endpoint}:${baseUrl ?? ""}:${wireModelId ?? ""}`;
}

function readTopLevelOpenAIReasoningEffort(params: Record<string, unknown>): string | undefined {
	if (typeof params.reasoning_effort === "string") return params.reasoning_effort;
	const reasoning = params.reasoning;
	if (isRecord(reasoning) && typeof reasoning.effort === "string") return reasoning.effort;
	return readTemplateKwargReasoningEffort(params);
}

/** @internal */
export function readOpenAIReasoningEffort(params: unknown): string | undefined {
	if (!isRecord(params)) return undefined;
	return readConfigurationUpdateReasoningEffort(params) ?? readTopLevelOpenAIReasoningEffort(params);
}

/** @internal */
export function readOpenAIReasoningEfforts(params: unknown): string[] {
	if (!isRecord(params)) return [];
	const efforts = new Set<string>();
	const topLevel = readTopLevelOpenAIReasoningEffort(params);
	if (topLevel !== undefined) efforts.add(topLevel);
	const input = params.input;
	if (Array.isArray(input)) {
		for (const item of input) {
			if (!isRecord(item) || item.type !== "configuration_update") continue;
			const reasoning = item.reasoning;
			if (isRecord(reasoning) && typeof reasoning.effort === "string") efforts.add(reasoning.effort);
		}
	}
	return [...efforts];
}

function readConfigurationUpdateReasoningEffort(params: Record<string, unknown>): string | undefined {
	const input = params.input;
	if (!Array.isArray(input)) return undefined;
	for (let index = input.length - 1; index >= 0; index--) {
		const item: unknown = input[index];
		if (!isRecord(item) || item.type !== "configuration_update") continue;
		const reasoning = item.reasoning;
		if (isRecord(reasoning) && typeof reasoning.effort === "string") return reasoning.effort;
	}
	return undefined;
}

function readTemplateKwargReasoningEffort(params: Record<string, unknown>): string | undefined {
	const kwargs = params.chat_template_kwargs;
	return isRecord(kwargs) && typeof kwargs.reasoning_effort === "string" ? kwargs.reasoning_effort : undefined;
}

/** Remove `chat_template_kwargs.reasoning_effort`, dropping the kwargs object when it becomes empty. */
function deleteTemplateKwargReasoningEffort(kwargs: Record<string, unknown>, parent: Record<string, unknown>): void {
	delete kwargs.reasoning_effort;
	for (const key in kwargs) {
		void key;
		return;
	}
	delete parent.chat_template_kwargs;
}

function deleteReasoningEffort(reasoning: Record<string, unknown>, parent: Record<string, unknown>): boolean {
	if (typeof reasoning.effort !== "string") return false;
	delete reasoning.effort;
	for (const key in reasoning) {
		if (key !== "effort") return true;
	}
	delete parent.reasoning;
	return true;
}

function applyConfigurationUpdateReasoningEffortFallback(
	params: Record<string, unknown>,
	rejectedEffort: string | undefined,
	fallback: string | null,
): boolean {
	const input = params.input;
	if (!Array.isArray(input) || rejectedEffort === undefined) return false;
	let changed = false;
	for (let index = input.length - 1; index >= 0; index--) {
		const item: unknown = input[index];
		if (!isRecord(item) || item.type !== "configuration_update") continue;
		const reasoning = item.reasoning;
		if (!isRecord(reasoning) || typeof reasoning.effort !== "string") continue;
		// A null fallback disables reasoning model-wide, so no effort update may
		// remain. A string fallback remaps only the rejected effort; other
		// updates and the pinned request-level baseline stay byte-stable.
		if (fallback === null) {
			input.splice(index, 1);
		} else {
			if (reasoning.effort !== rejectedEffort) continue;
			reasoning.effort = fallback;
		}
		changed = true;
	}
	return changed;
}

/**
 * Apply effort-specific string remaps in a single order-independent pass so
 * distinct cached entries never cascade into one another on the same request.
 * @internal
 */
export function applyOpenAIReasoningEffortRemaps(params: unknown, remaps: ReadonlyMap<string, string>): boolean {
	if (!isRecord(params) || remaps.size === 0) return false;
	let changed = false;
	const input = params.input;
	if (Array.isArray(input)) {
		for (const item of input) {
			if (!isRecord(item) || item.type !== "configuration_update") continue;
			const reasoning = item.reasoning;
			if (!isRecord(reasoning) || typeof reasoning.effort !== "string") continue;
			const next = remaps.get(reasoning.effort);
			if (next !== undefined && next !== reasoning.effort) {
				reasoning.effort = next;
				changed = true;
			}
		}
	}
	if (typeof params.reasoning_effort === "string") {
		const next = remaps.get(params.reasoning_effort);
		if (next !== undefined && next !== params.reasoning_effort) {
			params.reasoning_effort = next;
			changed = true;
		}
	}
	const reasoning = params.reasoning;
	if (isRecord(reasoning) && typeof reasoning.effort === "string") {
		const next = remaps.get(reasoning.effort);
		if (next !== undefined && next !== reasoning.effort) {
			reasoning.effort = next;
			changed = true;
		}
	}
	const kwargs = params.chat_template_kwargs;
	if (isRecord(kwargs) && typeof kwargs.reasoning_effort === "string") {
		const next = remaps.get(kwargs.reasoning_effort);
		if (next !== undefined && next !== kwargs.reasoning_effort) {
			kwargs.reasoning_effort = next;
			changed = true;
		}
	}
	return changed;
}

/** @internal */
export function applyOpenAIReasoningEffortFallback(
	params: unknown,
	fallback: OpenAIReasoningEffortFallback,
	rejectedEffortOverride?: string,
): boolean {
	if (!isRecord(params)) return false;
	if (fallback === STRIP_TEMPLATE_KWARG_REASONING_EFFORT) {
		const kwargs = params.chat_template_kwargs;
		if (!isRecord(kwargs) || typeof kwargs.reasoning_effort !== "string") return false;
		const effort = kwargs.reasoning_effort;
		deleteTemplateKwargReasoningEffort(kwargs, params);
		// The kwargs dialects (`qwen-chat-template`, `chat-template`) ride kwargs alone; keep the effort
		// selection alive on the standard OpenAI field (Ninfer-style servers
		// accept it, vLLM-style renderers ignore it).
		if (typeof params.reasoning_effort !== "string") params.reasoning_effort = effort;
		return true;
	}
	const configurationUpdateEffort = readConfigurationUpdateReasoningEffort(params);
	const rejectedEffort = rejectedEffortOverride ?? configurationUpdateEffort ?? readOpenAIReasoningEffort(params);
	let changed = applyConfigurationUpdateReasoningEffortFallback(params, rejectedEffort, fallback);
	const matchesRejectedEffort = (effort: string): boolean =>
		fallback === null || configurationUpdateEffort === undefined || effort === rejectedEffort;
	if (typeof params.reasoning_effort === "string" && matchesRejectedEffort(params.reasoning_effort)) {
		if (fallback === null) {
			delete params.reasoning_effort;
		} else {
			params.reasoning_effort = fallback;
		}
		changed = true;
	}
	const reasoning = params.reasoning;
	if (isRecord(reasoning) && typeof reasoning.effort === "string" && matchesRejectedEffort(reasoning.effort)) {
		if (fallback === null) {
			changed = deleteReasoningEffort(reasoning, params) || changed;
		} else {
			reasoning.effort = fallback;
			changed = true;
		}
	}
	// Keep the Qwen template kwarg twin in lockstep — a value remap or drop
	// must not leave a stale effort for kwargs-reading renderers.
	const kwargs = params.chat_template_kwargs;
	if (
		isRecord(kwargs) &&
		typeof kwargs.reasoning_effort === "string" &&
		matchesRejectedEffort(kwargs.reasoning_effort)
	) {
		if (fallback === null) {
			deleteTemplateKwargReasoningEffort(kwargs, params);
		} else {
			kwargs.reasoning_effort = fallback;
		}
		changed = true;
	}
	return changed;
}

function capturedStringField(
	captured: CapturedHttpErrorResponse | undefined,
	field: "code" | "message" | "param" | "type",
	requestError?: unknown,
) {
	if (requestError instanceof OpenAIResponsesRequestRejection) return requestError[field];
	const body = isRecord(captured?.bodyJson) ? captured.bodyJson : undefined;
	const error = isRecord(body?.error) ? body.error : undefined;
	if (typeof error?.[field] === "string") return error[field];
	return typeof body?.[field] === "string" ? body[field] : undefined;
}

function collectMessageParts(error: unknown, captured: CapturedHttpErrorResponse | undefined): string {
	const parts = [
		error instanceof Error ? error.message : undefined,
		capturedStringField(captured, "message", error),
		capturedStringField(captured, "param", error),
		capturedStringField(captured, "code", error),
		capturedStringField(captured, "type", error),
		captured?.bodyText,
	].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
	return parts.join("\n");
}

/**
 * Text that identifies a 400 as being about the reasoning-effort field.
 * OpenAI-compatible gateways (cliproxy, …) never name the field — they reject
 * the value alone with `level "none" not supported, valid levels: low, …` — so
 * the allowed-level phrasing counts as a mention too. GitHub Copilot phrases
 * the same rejection with `Supported values are: …`, so value lists count too.
 */
const REASONING_EFFORT_FIELD_PATTERN =
	/reasoning[_. ]?effort|reasoning value|(?:valid|supported|allowed) (?:levels?|values?)/i;

function mentionsReasoningEffort(error: unknown, captured: CapturedHttpErrorResponse | undefined): boolean {
	const param = capturedStringField(captured, "param", error);
	const code = capturedStringField(captured, "code", error);
	const type = capturedStringField(captured, "type", error);
	const message = collectMessageParts(error, captured);
	return (
		REASONING_EFFORT_FIELD_PATTERN.test(param ?? "") ||
		REASONING_EFFORT_FIELD_PATTERN.test(code ?? "") ||
		REASONING_EFFORT_FIELD_PATTERN.test(type ?? "") ||
		REASONING_EFFORT_FIELD_PATTERN.test(message)
	);
}

/** Which request field a rejection attributes itself to, parsed once. */
type EffortRejectionField = "reasoning-effort" | "other" | "unknown";

/**
 * Parsed attribution of a 400/422, in precedence order: the structured error
 * field first, the message verdict second, bare vocabulary last. New server
 * wordings extend these parsers; the decision in
 * {@link isInvalidReasoningEffortError} stays fixed.
 */
interface EffortRejectionSignal {
	/** Authoritative attribution: explicit `param`, else message content, else unknown. */
	field: EffortRejectionField;
	/** The message names the reasoning-effort option without a verdict. */
	namesFieldInMessage: boolean;
	/** The message carries a fielded rejection verdict (any word order). */
	messageVerdict: boolean;
	/** The message lists allowed tiers in gateway levels vocabulary. */
	listsLevels: boolean;
	/** The rejected effort is quoted next to a rejection verdict. */
	rejectedMatches: boolean;
}

const EFFORT_FIELD_PATTERN = /reasoning[_. ]?effort|reasoning value/i;
const ALLOWED_LEVELS_PATTERN = /(?:valid|supported|allowed) levels?/i;
const ALLOWED_LIST_CUE_PATTERN =
	/must be|one of|allowed values?|supported values?|expected|(?:valid|supported|allowed) levels?/i;
const INPUT_EFFORT_PARAM_PATTERN = /^input(?:\[(\d+)\]|\.(\d+))\.reasoning[._]effort$/i;
const TOP_LEVEL_EFFORT_PARAM_PATTERN = /^(?:chat_template_kwargs\.)?reasoning[._]?effort$/i;
const VALUE_BEFORE_VERDICT_PATTERN =
	/["'`](none|minimal|low|medium|high|xhigh|max)["'`]\s*(?:is\s+|was\s+)?(?:not\s+supported|not\s+valid|unsupported|invalid)/gi;
const VERDICT_BEFORE_VALUE_PATTERN =
	/(?:invalid|unsupported|not\s+supported|not\s+valid)((?:[^\n"'`.]|\.\w){0,60})["'`](none|minimal|low|medium|high|xhigh|max)["'`]/gi;

/** Fielded rejection verdicts in any word order: verdict-first, field-first, or bare mention plus verdict. */
function messageCarriesEffortVerdict(message: string): boolean {
	return (
		/invalid[^\n]*(?:reasoning[_. ]?effort|reasoning value)/i.test(message) ||
		/(?:reasoning[_. ]?effort|reasoning value)[^\n]*(?:invalid|unsupported|not supported|not permitted|must be|expected|unknown|unexpected|unrecognized)/i.test(
			message,
		) ||
		/(?:unsupported|not supported|not permitted|unknown|unexpected|unrecognized|extra)[^\n]*(?:reasoning[_. ]?effort|reasoning value)/i.test(
			message,
		)
	);
}

/**
 * Extract reasoning-effort literals quoted next to a rejection verdict without
 * crossing sentence boundaries or into an allowed-values list.
 */
function extractRejectedEffortValues(message: string): Set<string> {
	const values = new Set<string>();
	for (const match of message.matchAll(VALUE_BEFORE_VERDICT_PATTERN)) {
		values.add(match[1]!.toLowerCase());
	}
	for (const match of message.matchAll(VERDICT_BEFORE_VALUE_PATTERN)) {
		if (!ALLOWED_LIST_CUE_PATTERN.test(match[1]!)) {
			values.add(match[2]!.toLowerCase());
		}
	}
	return values;
}

function collectWireEfforts(params: Record<string, unknown>, sentInput: unknown): Map<string, string> {
	const wire = new Map<string, string>();
	const add = (effort: string) => {
		const normalized = effort.toLowerCase();
		if (!wire.has(normalized)) wire.set(normalized, effort);
	};
	const topLevel = readTopLevelOpenAIReasoningEffort(params);
	if (topLevel !== undefined) add(topLevel);
	const addInput = (input: unknown) => {
		if (!Array.isArray(input)) return;
		for (const item of input) {
			if (!isRecord(item) || item.type !== "configuration_update") continue;
			const reasoning = item.reasoning;
			if (isRecord(reasoning) && typeof reasoning.effort === "string") add(reasoning.effort);
		}
	};
	addInput(params.input);
	if (sentInput !== params.input) addInput(sentInput);
	return wire;
}

function readParamReasoningEffort(
	param: string,
	params: Record<string, unknown>,
	sentInput: unknown,
): string | undefined {
	const inputMatch = INPUT_EFFORT_PARAM_PATTERN.exec(param);
	if (inputMatch) {
		const input = Array.isArray(sentInput) ? sentInput : params.input;
		if (!Array.isArray(input)) return undefined;
		const item: unknown = input[Number(inputMatch[1] ?? inputMatch[2])];
		if (!isRecord(item) || item.type !== "configuration_update") return undefined;
		const reasoning = item.reasoning;
		return isRecord(reasoning) && typeof reasoning.effort === "string" ? reasoning.effort : undefined;
	}
	if (TOP_LEVEL_EFFORT_PARAM_PATTERN.test(param)) {
		return readTopLevelOpenAIReasoningEffort(params);
	}
	return undefined;
}

function resolveRejectedReasoningEffort(
	error: unknown,
	captured: CapturedHttpErrorResponse | undefined,
	params: unknown,
	message: string,
	rejectedValues: Set<string>,
	sentInput: unknown,
): string | undefined {
	if (!isRecord(params)) return undefined;
	const wireEfforts = collectWireEfforts(params, sentInput);
	const param = capturedStringField(captured, "param", error)?.trim() ?? "";
	const paramEffort = param ? readParamReasoningEffort(param, params, sentInput) : undefined;
	const quotedCandidates: string[] = [];
	for (const value of rejectedValues) {
		const wire = wireEfforts.get(value);
		if (wire !== undefined) quotedCandidates.push(wire);
	}
	if (paramEffort !== undefined && quotedCandidates.includes(paramEffort)) return paramEffort;
	if (quotedCandidates.length === 1) return quotedCandidates[0];
	if (paramEffort !== undefined) return paramEffort;
	return readOpenAIReasoningEffort(params);
}

function parseEffortRejectionSignal(
	message: string,
	captured: CapturedHttpErrorResponse | undefined,
	currentEffort: string,
	rejectedValues: Set<string>,
	error?: unknown,
): EffortRejectionSignal {
	const namesFieldInMessage = EFFORT_FIELD_PATTERN.test(message);
	const param = capturedStringField(captured, "param", error) ?? "";
	return {
		field:
			namesFieldInMessage || EFFORT_FIELD_PATTERN.test(param)
				? "reasoning-effort"
				: param.trim() !== ""
					? "other"
					: "unknown",
		namesFieldInMessage,
		messageVerdict: messageCarriesEffortVerdict(message),
		listsLevels: ALLOWED_LEVELS_PATTERN.test(message),
		rejectedMatches: rejectedValues.has(currentEffort.toLowerCase()),
	};
}

function isInvalidReasoningEffortError(
	error: unknown,
	captured: CapturedHttpErrorResponse | undefined,
	currentEffort: string,
	message: string,
	rejectedValues: Set<string>,
): boolean {
	if (!isOpenAIRequestValidationError(error, captured)) return false;
	if (!mentionsReasoningEffort(error, captured)) return false;
	if (/reasoning[_ ]content/i.test(message) && !REASONING_EFFORT_FIELD_PATTERN.test(message)) return false;
	const signal = parseEffortRejectionSignal(message, captured, currentEffort, rejectedValues, error);
	// Precedence is fixed: an explicit foreign field defeats the heuristic,
	// a fielded verdict always qualifies, and fieldless values-lists are
	// trusted only for the reasoning-off value (levels vocabulary is
	// gateway-effort dialect, so it stays trusted for every tier).
	if (signal.field === "other" && !signal.namesFieldInMessage) return false;
	if (signal.messageVerdict) return true;
	if (currentEffort.toLowerCase() !== "none" && !signal.namesFieldInMessage && !signal.listsLevels) return false;
	return signal.rejectedMatches;
}

function parseKnownReasoningValues(text: string): Set<string> {
	const values = new Set<string>();
	const quotedPattern = /["'`](none|minimal|low|medium|high|xhigh|max)["'`]/gi;
	let quotedMatch = quotedPattern.exec(text);
	while (quotedMatch !== null) {
		values.add(quotedMatch[1]!.toLowerCase());
		quotedMatch = quotedPattern.exec(text);
	}
	const allowedMatch =
		/(?:must be|one of|allowed values?|supported values?(?: are)?|expected|(?:valid|supported|allowed) levels?(?: are)?)[^.\n]+/i.exec(
			text,
		);
	if (allowedMatch) {
		const allowedText = allowedMatch[0]!;
		const barePattern = /\b(none|minimal|low|medium|high|xhigh|max)\b/gi;
		let bareMatch = barePattern.exec(allowedText);
		while (bareMatch !== null) {
			values.add(bareMatch[1]!.toLowerCase());
			bareMatch = barePattern.exec(allowedText);
		}
	}
	return values;
}

function parseAllowedReasoningValues(message: string, currentEffort: string): Set<string> | undefined {
	const values = parseKnownReasoningValues(message);
	const hasAllowedCue =
		/must be|one of|allowed values?|supported values?|expected|(?:valid|supported|allowed) levels?/i.test(message);
	values.delete(currentEffort.toLowerCase());
	if (!hasAllowedCue && values.size === 0) return undefined;
	return values;
}

function orderedEnabledAllowedValues(allowed: Set<string>): string[] {
	return ENABLED_REASONING_VALUES.filter(value => allowed.has(value));
}

function lowestEnabledAllowedValue(allowed: Set<string>): string | undefined {
	for (const value of ENABLED_REASONING_VALUES) {
		if (allowed.has(value)) return value;
	}
	return undefined;
}

function nearestEnabledReasoningFallback(currentEffort: string, allowed: Set<string>): string | undefined {
	const current = currentEffort.toLowerCase();
	const allowedEnabled = orderedEnabledAllowedValues(allowed);
	if (allowedEnabled.length === 0) return undefined;
	if (current === "minimal" && allowedEnabled.includes("low")) return "low";
	if (current === "xhigh" && allowedEnabled.includes("max")) return "max";
	if (current === "xhigh" && allowedEnabled.includes("high")) return "high";
	if (current === "max" && allowedEnabled.includes("xhigh")) return "xhigh";
	const currentRank = REASONING_VALUE_RANK[current];
	if (currentRank === undefined) return undefined;
	let best: string | undefined;
	let bestDistance = Number.POSITIVE_INFINITY;
	let bestRank = Number.NEGATIVE_INFINITY;
	for (const candidate of allowedEnabled) {
		if (candidate === current) continue;
		const candidateRank = REASONING_VALUE_RANK[candidate];
		if (candidateRank === undefined) continue;
		const distance = Math.abs(candidateRank - currentRank);
		if (distance < bestDistance || (distance === bestDistance && candidateRank > bestRank)) {
			best = candidate;
			bestDistance = distance;
			bestRank = candidateRank;
		}
	}
	return best;
}

/**
 * Text that identifies a rejection of the kwargs spelling itself: the server
 * names `chat_template_kwargs` together with `reasoning_effort` (Ninfer-style
 * strict kwargs whitelists: `chat_template_kwargs.reasoning_effort is not
 * supported`).
 */
const TEMPLATE_KWARG_EFFORT_PATTERN =
	/chat_template_kwargs[^\n]{0,120}reasoning[_. ]?effort|reasoning[_. ]?effort[^\n]{0,120}chat_template_kwargs/i;
const FIELD_REJECTION_PATTERN =
	/invalid|unsupported|not supported|not permitted|unknown|unexpected|unrecognized|rejected|extra input/i;

/**
 * Server-side template render crash caused by the kwargs spelling: HF
 * `apply_chat_template(..., reasoning_effort=..., **chat_template_kwargs)`
 * receives the effort twice and raises a `TypeError`, surfaced as a 5xx.
 */
const TEMPLATE_KWARG_RENDER_CONFLICT_PATTERN =
	/multiple values for (?:keyword )?argument \\?['"`]?reasoning[_]?effort/i;

/**
 * Whether a 5xx is the deterministic template render failure caused by
 * `chat_template_kwargs.reasoning_effort` in `params`. Transport retries must
 * skip it (replaying identical bytes cannot succeed) so the strip-kwarg
 * fallback runs on the first response.
 * @internal
 */
export function isTemplateKwargReasoningEffortRenderFailure(
	params: unknown,
	status: number | undefined,
	message: string,
): boolean {
	return (
		status !== undefined &&
		status >= 500 &&
		status <= 599 &&
		isRecord(params) &&
		readTemplateKwargReasoningEffort(params) !== undefined &&
		TEMPLATE_KWARG_RENDER_CONFLICT_PATTERN.test(message)
	);
}

function resolveStripTemplateKwargFallback(
	error: unknown,
	captured: CapturedHttpErrorResponse | undefined,
	params: unknown,
): typeof STRIP_TEMPLATE_KWARG_REASONING_EFFORT | undefined {
	if (!isRecord(params)) return undefined;
	const effort = readTemplateKwargReasoningEffort(params);
	if (effort === undefined) return undefined;
	const message = collectMessageParts(error, captured);
	const status = extractHttpStatusFromError(error) ?? captured?.status;
	if (isTemplateKwargReasoningEffortRenderFailure(params, status, message)) {
		return STRIP_TEMPLATE_KWARG_REASONING_EFFORT;
	}
	if (!isOpenAIRequestValidationError(error, captured)) return undefined;
	if (!TEMPLATE_KWARG_EFFORT_PATTERN.test(message) || !FIELD_REJECTION_PATTERN.test(message)) return undefined;
	// A value-level rejection listing allowed levels wants the value remapped
	// (in every spelling) by the ordinary flow, not the kwarg stripped.
	if (parseAllowedReasoningValues(message, effort) !== undefined) return undefined;
	return STRIP_TEMPLATE_KWARG_REASONING_EFFORT;
}

/** @internal */
export function resolveOpenAIReasoningEffortFallback(
	error: unknown,
	captured: CapturedHttpErrorResponse | undefined,
	params: unknown,
	options?: { explicitDisable?: boolean; sentInput?: unknown },
): ResolvedOpenAIReasoningEffortFallback | undefined {
	const strip = resolveStripTemplateKwargFallback(error, captured, params);
	if (strip !== undefined) return { fallback: strip, rejectedEffort: undefined };
	const message = collectMessageParts(error, captured);
	const rejectedValues = extractRejectedEffortValues(message);
	const currentEffort = resolveRejectedReasoningEffort(
		error,
		captured,
		params,
		message,
		rejectedValues,
		options?.sentInput,
	);
	if (!currentEffort || !KNOWN_REASONING_VALUE[currentEffort.toLowerCase()]) return undefined;
	if (!isInvalidReasoningEffortError(error, captured, currentEffort, message, rejectedValues)) return undefined;
	const allowed = parseAllowedReasoningValues(message, currentEffort);
	const normalizedCurrent = currentEffort.toLowerCase();
	if (allowed === undefined) return { fallback: null, rejectedEffort: currentEffort };
	if (options?.explicitDisable) {
		if (normalizedCurrent !== "none" && allowed.has("none")) {
			return { fallback: "none", rejectedEffort: currentEffort };
		}
		const fallback = lowestEnabledAllowedValue(allowed);
		return {
			fallback: fallback && fallback !== normalizedCurrent ? fallback : null,
			rejectedEffort: currentEffort,
		};
	}
	if (normalizedCurrent === "none") return { fallback: null, rejectedEffort: currentEffort };
	return {
		fallback: nearestEnabledReasoningFallback(normalizedCurrent, allowed) ?? null,
		rejectedEffort: currentEffort,
	};
}
