import { prompt } from "@oh-my-pi/pi-utils";
import assignmentTemplate from "../prompts/panel/assignment.md" with { type: "text" };
import synthesisTemplate from "../prompts/panel/synthesis.md" with { type: "text" };
import type { PanelistResult, PanelPersona, PanelStrategy, PanelTaskMode } from "./types";

/** Maximum UTF-16 code units emitted for one panelist assignment prompt. */
export const PANEL_ASSIGNMENT_MAX_CHARS = 16_000;
/** Maximum UTF-8 bytes emitted for one panelist assignment prompt. */
export const PANEL_ASSIGNMENT_MAX_BYTES = 32_000;
/** Maximum UTF-16 code units emitted for a primary-session synthesis prompt. */
export const PANEL_SYNTHESIS_MAX_CHARS = 64_000;
/** Maximum UTF-8 bytes emitted for a primary-session synthesis prompt. */
export const PANEL_SYNTHESIS_MAX_BYTES = 128_000;
/** Maximum UTF-16 code units retained from one panelist result. */
export const PANEL_RESULT_MAX_CHARS = 6_000;
/** Maximum UTF-8 bytes retained from one panelist result. */
export const PANEL_RESULT_MAX_BYTES = 12_000;

export interface PanelAssignmentOptions {
	readonly taskMode: PanelTaskMode;
	readonly strategy: PanelStrategy;
	readonly request: string;
	readonly persona?: PanelPersona;
}

export interface PanelSynthesisOptions {
	readonly roleId: string;
	readonly taskMode: PanelTaskMode;
	readonly strategy: PanelStrategy;
	readonly request: string;
	readonly results: readonly PanelistResult[];
}

interface TextLimits {
	readonly maxChars: number;
	readonly maxBytes: number;
}

interface BoundedText {
	readonly text: string;
	readonly truncated: boolean;
}

const ASSIGNMENT_LIMITS: TextLimits = {
	maxChars: PANEL_ASSIGNMENT_MAX_CHARS,
	maxBytes: PANEL_ASSIGNMENT_MAX_BYTES,
};
const SYNTHESIS_LIMITS: TextLimits = {
	maxChars: PANEL_SYNTHESIS_MAX_CHARS,
	maxBytes: PANEL_SYNTHESIS_MAX_BYTES,
};
const ASSIGNMENT_REQUEST_LIMITS: TextLimits = { maxChars: 8_000, maxBytes: 16_000 };
const PERSONA_INSTRUCTION_LIMITS: TextLimits = { maxChars: 4_000, maxBytes: 8_000 };
const SYNTHESIS_REQUEST_LIMITS: TextLimits = { maxChars: 8_000, maxBytes: 16_000 };
/**
 * A rendered record contains six bounded identity strings, plus output and
 * error, whose worst-case totals are 7,280 UTF-16 code units / 14,560 UTF-8
 * bytes; fixed JSON labels, booleans, and finite host-number fields add at
 * most 492 ASCII characters/bytes. One record therefore fits within 8,192
 * characters and 16,384 bytes, so four allowed members (PANEL_MAX_MEMBERS)
 * consume at most 32,768 characters / 65,536 bytes, leaving more than half of
 * PANEL_SYNTHESIS_MAX_CHARS/BYTES for the host-owned request record, preamble,
 * and footer.
 */
const PANELIST_OUTPUT_LIMITS: TextLimits = {
	maxChars: PANEL_RESULT_MAX_CHARS,
	maxBytes: PANEL_RESULT_MAX_BYTES,
};
const PANELIST_FIELD_LIMITS: TextLimits = { maxChars: 128, maxBytes: 256 };
const PANELIST_ERROR_LIMITS: TextLimits = { maxChars: 512, maxBytes: 1_024 };
const TRUNCATION_MARKER = "\n[truncated]";

// Substitute after layout so a persona's trailing newlines survive template normalization.
const PERSONA_SLOT = "\u0000persona\u0000";
const OMITTED_RESULTS_RECORD = '{"panelistRecordsTruncated":true}';

/** Whether `value` fits both the character and UTF-8 byte budget of `limits`. */
function fits(value: string, limits: TextLimits): boolean {
	return value.length <= limits.maxChars && Buffer.byteLength(value, "utf8") <= limits.maxBytes;
}

/** Nudges a code-unit boundary left by one when it would split a surrogate pair. */
function safePrefixEnd(value: string, end: number): number {
	if (
		end > 0 &&
		end < value.length &&
		value.charCodeAt(end - 1) >= 0xd800 &&
		value.charCodeAt(end - 1) <= 0xdbff &&
		value.charCodeAt(end) >= 0xdc00 &&
		value.charCodeAt(end) <= 0xdfff
	) {
		return end - 1;
	}
	return end;
}

/** Binary-searches the longest surrogate-safe prefix of `value` for which `allowed` holds. */
function largestAllowedPrefix(value: string, maxEnd: number, allowed: (candidate: string) => boolean): string {
	let low = 0;
	let high = maxEnd;
	while (low < high) {
		const candidateEnd = Math.ceil((low + high) / 2);
		const candidate = value.slice(0, safePrefixEnd(value, candidateEnd));
		if (allowed(candidate)) {
			low = candidateEnd;
		} else {
			high = candidateEnd - 1;
		}
	}
	return value.slice(0, safePrefixEnd(value, low));
}

/** Bounds plain prompt text while retaining a visible truncation marker. */
function boundText(value: string, limits: TextLimits): BoundedText {
	if (fits(value, limits)) return { text: value, truncated: false };
	if (!fits(TRUNCATION_MARKER, limits)) return { text: "", truncated: true };

	const maxEnd = Math.min(value.length, Math.max(0, limits.maxChars - TRUNCATION_MARKER.length));
	const prefix = largestAllowedPrefix(value, maxEnd, candidate => fits(`${candidate}${TRUNCATION_MARKER}`, limits));
	return { text: `${prefix}${TRUNCATION_MARKER}`, truncated: true };
}

/**
 * Serializes untrusted text as one JSON string, so it cannot create renderer-owned
 * records or labels. The serialized representation, rather than the source text,
 * is bounded because escaping can expand control characters.
 */
function quoteBoundedText(value: string, limits: TextLimits): BoundedText {
	if (value.length <= limits.maxChars) {
		const quoted = JSON.stringify(value);
		if (fits(quoted, limits)) return { text: quoted, truncated: false };
	}

	const marker = TRUNCATION_MARKER;
	const maxEnd = Math.min(value.length, Math.max(0, limits.maxChars - marker.length - 2));
	const prefix = largestAllowedPrefix(value, maxEnd, candidate =>
		fits(JSON.stringify(`${candidate}${marker}`), limits),
	);
	const quoted = JSON.stringify(`${prefix}${marker}`);
	if (fits(quoted, limits)) return { text: quoted, truncated: true };
	return { text: '""', truncated: true };
}

/** Same as {@link quoteBoundedText}, but renders an absent value as a JSON `null`. */
function quoteOptional(value: string | undefined, limits: TextLimits): BoundedText {
	return value === undefined ? { text: "null", truncated: false } : quoteBoundedText(value, limits);
}

function renderPanelistRecord(result: PanelistResult): string {
	const model = quoteBoundedText(result.member.model, PANELIST_FIELD_LIMITS);
	const selector = quoteBoundedText(result.member.selector, PANELIST_FIELD_LIMITS);
	const modelId = quoteBoundedText(result.member.modelId, PANELIST_FIELD_LIMITS);
	const family = quoteBoundedText(result.member.family, PANELIST_FIELD_LIMITS);
	const persona = quoteOptional(result.member.persona, PANELIST_FIELD_LIMITS);
	const thinking = quoteOptional(
		result.member.thinking === undefined ? undefined : String(result.member.thinking),
		PANELIST_FIELD_LIMITS,
	);
	const output = quoteBoundedText(result.output, PANELIST_OUTPUT_LIMITS);
	const error = quoteOptional(result.error, PANELIST_ERROR_LIMITS);
	const truncated = result.truncated === true || output.truncated;
	// Host-owned status/index; coerce defensively in case an upstream caller ever
	// forwards an unvalidated record, without trusting panelist output for either.
	const status = result.status === "completed" || result.status === "aborted" ? result.status : "failed";
	const index = Number.isInteger(result.member.index) && result.member.index >= 0 ? result.member.index : 0;

	return `{${[
		`"index":${index}`,
		`"model":${model.text}`,
		`"modelTruncated":${model.truncated}`,
		`"selector":${selector.text}`,
		`"selectorTruncated":${selector.truncated}`,
		`"modelId":${modelId.text}`,
		`"modelIdTruncated":${modelId.truncated}`,
		`"family":${family.text}`,
		`"familyTruncated":${family.truncated}`,
		`"persona":${persona.text}`,
		`"personaTruncated":${persona.truncated}`,
		`"thinking":${thinking.text}`,
		`"thinkingTruncated":${thinking.truncated}`,
		`"status":${JSON.stringify(status)}`,
		`"truncated":${truncated}`,
		`"durationMs":${Number.isFinite(result.durationMs) ? result.durationMs : 0}`,
		`"tokens":${Number.isFinite(result.tokens) ? result.tokens : 0}`,
		`"requests":${Number.isFinite(result.requests) ? result.requests : 0}`,
		`"cost":${Number.isFinite(result.cost) ? result.cost : 0}`,
		`"output":${output.text}`,
		`"outputTruncated":${output.truncated}`,
		`"error":${error.text}`,
		`"errorTruncated":${error.truncated}`,
	].join(",")}}`;
}

/**
 * Renders the complete user assignment for one panel participant. Persona text is
 * deliberately inserted here, never in the shared panel-agent system prompt.
 */
export function renderPanelAssignment(options: PanelAssignmentOptions): string {
	const taskMode = options.taskMode === "plan" ? "plan" : "answer";
	const strategy = options.strategy === "personas" ? "personas" : "independent";
	const request = quoteBoundedText(options.request, ASSIGNMENT_REQUEST_LIMITS);
	const instructions =
		strategy === "personas" && options.persona
			? boundText(options.persona.instructions, PERSONA_INSTRUCTION_LIMITS).text
			: undefined;
	const rendered = prompt.render(assignmentTemplate, {
		taskMode,
		strategy,
		instructions: instructions === undefined ? undefined : PERSONA_SLOT,
		request: request.text,
	});
	const assignment = instructions === undefined ? rendered : rendered.replace(PERSONA_SLOT, () => instructions);
	return boundText(assignment, ASSIGNMENT_LIMITS).text;
}

/**
 * Renders host-owned panel metadata alongside JSON-escaped panelist evidence for
 * the primary session. This renderer never gives panelist text structural control.
 */
export function renderPanelSynthesisInput(options: PanelSynthesisOptions): string {
	const roleId = quoteBoundedText(options.roleId, PANELIST_FIELD_LIMITS);
	const request = quoteBoundedText(options.request, SYNTHESIS_REQUEST_LIMITS);
	const taskMode = options.taskMode === "plan" ? "plan" : "answer";
	const strategy = options.strategy === "personas" ? "personas" : "independent";
	const roleRecord = `{${[
		`"roleId":${roleId.text}`,
		`"roleIdTruncated":${roleId.truncated}`,
		`"taskMode":${JSON.stringify(taskMode)}`,
		`"strategy":${JSON.stringify(strategy)}`,
		`"request":${request.text}`,
		`"requestTruncated":${request.truncated}`,
	].join(",")}}`;

	// Reserve the entire template before admitting whole JSON records.
	const frame = prompt.render(synthesisTemplate, { roleRecord, records: "" });
	let chars = SYNTHESIS_LIMITS.maxChars - frame.length;
	let bytes = SYNTHESIS_LIMITS.maxBytes - Buffer.byteLength(frame);
	let records = "";
	for (const result of options.results) {
		const record = renderPanelistRecord(result);
		const size = Buffer.byteLength(record);
		if (record.length + 1 > chars || size + 1 > bytes) {
			if (OMITTED_RESULTS_RECORD.length + 1 <= Math.min(chars, bytes)) records += `\n${OMITTED_RESULTS_RECORD}`;
			break;
		}
		records += `\n${record}`;
		chars -= record.length + 1;
		bytes -= size + 1;
	}
	return records ? prompt.render(synthesisTemplate, { roleRecord, records }) : frame;
}
