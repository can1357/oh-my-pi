/**
 * Yield-to-ask interception: classifies text-only assistant turn-ends with Jev
 * (`judge` role) to detect prose yields asking the user for confirmation, a
 * trigger word ("say the word", "say \"launch\""), or a decision (excluding
 * end-of-work git/PR/release wrap-ups like "should I commit?" / "should I push?"),
 * then extracts a succinct structured `ask` form with `@smol` and renders it
 * deterministically to valid `ask` HTML.
 */
import type { AgentMessage, AgentTelemetryConfig, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	completeSimple,
	type ImageContent,
	judgeQuestions,
	type Model,
	retryTransientCompletion,
	type TextContent,
} from "@oh-my-pi/pi-ai";
import { roleDefaultModels } from "@oh-my-pi/pi-catalog/compat/behavior";
import { isRecord, logger, prompt } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import { getModelMatchPreferences, resolveModelRoleValue } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import type { ExtensionFormDialogResult } from "../extensibility/extensions";
import { type JudgmentUsage, resolveJudge, sharedJudgmentCache } from "../judgment";
import { shiftImageMarkers } from "../modes/view-model/prompt/composer-attachments";
import questionFile from "../prompts/judge/yield-to-ask.json" with { type: "json" };
import extractSystemPromptTemplate from "../prompts/system/yield-to-ask-extract.md" with { type: "text" };
import extractUserPromptTemplate from "../prompts/system/yield-to-ask-user.md" with { type: "text" };
import { concreteThinkingLevel, toReasoningEffort } from "../thinking/levels";
import { formAnswers, type HtmlFormData, type OptionNote } from "../tools/html-form/data";
import { type HtmlForm, parseHtmlForm } from "../tools/html-form/parse";
import { operatorTitleText } from "./messages";
import { journalCompletion, type ModelUsageLedger } from "./model-usage-journal";

/** Maximum consecutive extracted `ask` forms within a single operator prompt turn. */
export const YIELD_TO_ASK_MAX_PER_TURN = 3;

/** Judge timeout for turn-end yield-to-ask classification. */
export const YIELD_TO_ASK_JUDGE_TIMEOUT_MS = 4_000;

/** Extraction timeout for `@smol` structured form extraction. */
export const YIELD_TO_ASK_EXTRACT_TIMEOUT_MS = 10_000;

/**
 * Calibrated gate thresholds validated on an 804-turn local archive census
 * (93.7% bimodal separation on `asks_greenlight`; `needs_user_prereq` filters
 * manual-user-action instructions).
 */
export const YIELD_TO_ASK_THRESHOLDS = {
	minAsksGreenlight: 0.85,
	maxEndOfWorkWrapup: 0.5,
	maxNeedsUserPrereq: 0.6,
} as const;

const QUESTIONS = judgeQuestions(questionFile);
const EXTRACT_SYSTEM_PROMPT = prompt.render(extractSystemPromptTemplate);
const EXTRACT_MAX_TOKENS = 1024;
const MIN_ASSISTANT_REPLY_CHARS = 8;
const USER_REQUEST_CHARS = 800;
const ASSISTANT_REPLY_CHARS = 2400;
/** Tail-biased split: deferral/trigger phrases ("Say the word", "Want me to…?") sit at the end. */
const ASSISTANT_HEAD_FRACTION = 0.25;
const MAX_FORM_FIELDS = 6;
const MAX_RADIO_OPTIONS = 6;
const MAX_CHECKBOX_OPTIONS = 8;
const MAX_BOOLDECK_CARDS = 5;

const RELAY_REQUEST_RE = /^(?:\*\*\[(HIGH|MEDIUM|LOW|CRITICAL)\]\s+sentinel|<irc>|From\s+[A-Z0-9_-]+:|Note from the )/i;
const OTHER_OPTION_RE = /^other(?:\s*\(.*\))?$/i;
const ACTION_KINDS = ["remainder", "commit_ship", "decision", "optional_extra", "none"] as const;

/** Classification category of what the assistant yielded for. */
export type YieldToAskActionKind = (typeof ACTION_KINDS)[number];

/** Compact turn context passed to Jev classification and `@smol` extraction. */
export interface YieldToAskTurnInput {
	userRequest: string;
	assistantReply: string;
}

/** Jev probabilities and choice label for a text-only turn end. */
export interface YieldToAskScores {
	asksGreenlight: number;
	actionKind: YieldToAskActionKind;
	endOfWorkWrapup: number;
	triggerPhrase: number;
	multipleItems: number;
	needsUserPrereq: number;
}

/** Classification verdict returned by {@link classifyYieldToAsk}. */
export interface YieldToAskVerdict {
	shouldExtract: boolean;
	scores: YieldToAskScores;
}

/** Runtime dependencies for {@link classifyYieldToAsk}. */
export interface ClassifyYieldToAskDeps {
	settings: Settings;
	registry: ModelRegistry;
	sessionId?: string;
	model?: Model;
	metadataResolver?: (provider: string) => Record<string, unknown> | undefined;
	onUsage?: (usage: JudgmentUsage) => void;
	telemetry?: AgentTelemetryConfig;
	signal?: AbortSignal;
}

/** Structured option emitted by `@smol` for a single radio or checkbox field. */
export interface ExtractedAskOption {
	value: string;
	label: string;
	checked?: boolean;
}

/** Structured field emitted by `@smol` for a standard form. */
export interface ExtractedAskField {
	name: string;
	legend: string;
	multi?: boolean;
	options: ExtractedAskOption[];
}

/** Structured card emitted by `@smol` for a `<booldeck>` swipe deck. */
export interface ExtractedAskCard {
	name: string;
	text: string;
}

/** Structured ask-form specification returned by `@smol` before deterministic HTML rendering. */
export type ExtractedAskSpec =
	| { kind: "none" }
	| {
			kind: "booldeck";
			prompt?: string;
			yes?: string;
			no?: string;
			cards: ExtractedAskCard[];
	  }
	| {
			kind: "form";
			fields: ExtractedAskField[];
	  };

/** Validated HTML form ready to present via `ExtensionUIContext.formDialog`. */
export interface RenderedYieldAskForm {
	html: string;
	form: HtmlForm;
}

/** Runtime dependencies for {@link extractYieldAskForm}. */
export interface ExtractYieldAskDeps {
	settings: Settings;
	registry: ModelRegistry;
	sessionId?: string;
	activeProvider?: string;
	usageLedger?: Partial<ModelUsageLedger>;
	signal?: AbortSignal;
}

/** Formatted follow-up user turn produced from a submitted form dialog result. */
export interface FormattedYieldAskAnswer {
	text: string;
	images: ImageContent[];
}

function sliceHeadTail(text: string, maxChars: number, headFraction: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= maxChars) return trimmed;
	const marker = "\n…[cut]…\n";
	const budget = Math.max(0, maxChars - marker.length);
	const headLen = Math.floor(budget * headFraction);
	const tailLen = budget - headLen;
	return `${trimmed.slice(0, headLen)}${marker}${trimmed.slice(trimmed.length - tailLen)}`;
}

/**
 * Extract the operator request and visible assistant reply for the turn ending
 * at `assistantMessage`. Returns `undefined` for empty/trivial replies, missing
 * operator requests, or automated/relayed requests.
 */
export function extractYieldToAskTurn(
	messages: readonly AgentMessage[],
	assistantMessage: AssistantMessage,
): YieldToAskTurnInput | undefined {
	const assistantReply = assistantMessage.content
		.filter((block): block is TextContent => block.type === "text")
		.map(block => block.text)
		.join("\n")
		.trim();
	if (assistantReply.length < MIN_ASSISTANT_REPLY_CHARS) return undefined;

	let endIndex = messages.lastIndexOf(assistantMessage);
	if (endIndex < 0) endIndex = messages.length - 1;

	for (let i = endIndex - 1; i >= 0; i--) {
		const candidate = operatorTitleText(messages[i]!);
		if (candidate !== undefined) {
			const userRequest = candidate.trim();
			if (!userRequest || RELAY_REQUEST_RE.test(userRequest)) return undefined;
			return { userRequest, assistantReply };
		}
	}
	return undefined;
}

/** Build the compact, tail-biased `JudgmentState` fed to Jev. */
export function buildYieldToAskState(input: YieldToAskTurnInput): {
	user_request: string;
	assistant_reply: string;
} {
	return {
		user_request: sliceHeadTail(input.userRequest, USER_REQUEST_CHARS, 0.5),
		assistant_reply: sliceHeadTail(input.assistantReply, ASSISTANT_REPLY_CHARS, ASSISTANT_HEAD_FRACTION),
	};
}

/** Evaluate Jev scores against the calibrated yield-to-ask gate. */
export function evaluateYieldToAskScores(scores: YieldToAskScores): boolean {
	return (
		scores.asksGreenlight >= YIELD_TO_ASK_THRESHOLDS.minAsksGreenlight &&
		scores.actionKind !== "none" &&
		scores.actionKind !== "commit_ship" &&
		scores.endOfWorkWrapup < YIELD_TO_ASK_THRESHOLDS.maxEndOfWorkWrapup &&
		scores.needsUserPrereq < YIELD_TO_ASK_THRESHOLDS.maxNeedsUserPrereq
	);
}

/** Classify whether a finished text-only turn yielded for user greenlight/choice; `undefined` when no judge answered. */
export async function classifyYieldToAsk(
	input: YieldToAskTurnInput,
	deps: ClassifyYieldToAskDeps,
): Promise<YieldToAskVerdict | undefined> {
	try {
		const judge = resolveJudge({
			settings: deps.settings,
			registry: deps.registry,
			sessionModel: deps.model,
			sessionId: deps.sessionId,
			metadataResolver: deps.metadataResolver,
			purpose: "yield-to-ask",
			onUsage: deps.onUsage,
			telemetry: deps.telemetry,
			cache: sharedJudgmentCache(),
		});
		const state = buildYieldToAskState(input);
		const { answers } = await judge.judge({ state, questions: QUESTIONS }, { signal: deps.signal });
		const rawKind = answers.action_kind.choice;
		const actionKind: YieldToAskActionKind = ACTION_KINDS.includes(rawKind) ? rawKind : "none";
		const scores: YieldToAskScores = {
			asksGreenlight: answers.asks_greenlight.noul,
			actionKind,
			endOfWorkWrapup: answers.end_of_work_wrapup.noul,
			triggerPhrase: answers.trigger_phrase.noul,
			multipleItems: answers.multiple_items.noul,
			needsUserPrereq: answers.needs_user_prereq.noul,
		};
		return { shouldExtract: evaluateYieldToAskScores(scores), scores };
	} catch (error) {
		logger.debug("yield-to-ask: classification failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

/** Escape plain text for HTML while converting inline `` `code` `` spans to `<code>…</code>`. */
function renderInlineHtml(text: string): string {
	const cleaned = text.replace(/\s+/g, " ").trim();
	const parts = cleaned.split(/`([^`\n]+)`/);
	let out = "";
	for (let i = 0; i < parts.length; i++) {
		const chunk = Bun.escapeHTML(parts[i]!);
		out += i % 2 === 1 ? `<code>${chunk}</code>` : chunk;
	}
	return out;
}

function sanitizeSlug(raw: string, fallback: string, used: Set<string>): string {
	const base =
		raw
			.toLowerCase()
			.replace(/[^a-z0-9_]+/g, "_")
			.replace(/^_+|_+$/g, "")
			.slice(0, 40) || fallback;
	let candidate = base;
	let suffix = 2;
	while (used.has(candidate)) {
		candidate = `${base}_${suffix++}`;
	}
	used.add(candidate);
	return candidate;
}

/** Parse and validate raw `@smol` JSON text into an {@link ExtractedAskSpec}. */
export function parseExtractedAskSpec(rawText: string): ExtractedAskSpec | undefined {
	let text = rawText.trim();
	if (!text) return undefined;
	const fenceMatch = text.match(/^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i);
	if (fenceMatch) text = fenceMatch[1]!.trim();
	const firstBrace = text.indexOf("{");
	const lastBrace = text.lastIndexOf("}");
	if (firstBrace < 0 || lastBrace <= firstBrace) return undefined;

	let parsed: unknown;
	try {
		parsed = JSON.parse(text.slice(firstBrace, lastBrace + 1));
	} catch {
		return undefined;
	}
	if (!isRecord(parsed) || typeof parsed.kind !== "string") return undefined;
	if (parsed.kind === "none") return { kind: "none" };

	if (parsed.kind === "booldeck") {
		if (!Array.isArray(parsed.cards)) return undefined;
		const cards: ExtractedAskCard[] = [];
		for (const item of parsed.cards) {
			if (!isRecord(item) || typeof item.name !== "string" || typeof item.text !== "string") continue;
			const cardText = item.text.trim();
			if (!cardText) continue;
			cards.push({ name: item.name, text: cardText });
		}
		return {
			kind: "booldeck",
			prompt: typeof parsed.prompt === "string" && parsed.prompt.trim() ? parsed.prompt.trim() : undefined,
			yes: typeof parsed.yes === "string" && parsed.yes.trim() ? parsed.yes.trim() : undefined,
			no: typeof parsed.no === "string" && parsed.no.trim() ? parsed.no.trim() : undefined,
			cards,
		};
	}

	if (parsed.kind === "form") {
		if (!Array.isArray(parsed.fields)) return undefined;
		const fields: ExtractedAskField[] = [];
		for (const item of parsed.fields) {
			if (
				!isRecord(item) ||
				typeof item.name !== "string" ||
				typeof item.legend !== "string" ||
				!Array.isArray(item.options)
			) {
				continue;
			}
			const legend = item.legend.trim();
			if (!legend) continue;
			const options: ExtractedAskOption[] = [];
			for (const opt of item.options) {
				if (!isRecord(opt) || typeof opt.value !== "string" || typeof opt.label !== "string") continue;
				const label = opt.label.trim();
				if (!label) continue;
				options.push({
					value: opt.value,
					label,
					checked: opt.checked === true,
				});
			}
			fields.push({
				name: item.name,
				legend,
				multi: item.multi === true,
				options,
			});
		}
		return { kind: "form", fields };
	}

	return undefined;
}

/**
 * Deterministically render an {@link ExtractedAskSpec} into valid `ask` HTML and
 * verify it through {@link parseHtmlForm}. Eliminates malformed HTML, unwrapped
 * labels, split radio groups, and leaked `"Other"` options by construction.
 */
export function renderExtractedAskHtml(spec: ExtractedAskSpec): RenderedYieldAskForm | undefined {
	if (spec.kind === "none") return undefined;

	let html: string;
	if (spec.kind === "booldeck") {
		const usedNames = new Set<string>();
		const cards: ExtractedAskCard[] = [];
		for (const card of spec.cards.slice(0, MAX_BOOLDECK_CARDS)) {
			const text = card.text.replace(/\s+/g, " ").trim();
			if (!text) continue;
			cards.push({ name: sanitizeSlug(card.name, `item_${cards.length + 1}`, usedNames), text });
		}
		if (cards.length === 0) return undefined;
		const yesLabel = (spec.yes ?? "Yes").replace(/\s+/g, " ").trim().slice(0, 24) || "Yes";
		const noLabel = (spec.no ?? "No").replace(/\s+/g, " ").trim().slice(0, 24) || "No";
		// A single yes/no card is clearer and faster as a 2-option radio than a 1-card swipe deck.
		if (cards.length === 1) {
			const only = cards[0]!;
			html =
				`<form><fieldset><legend>${renderInlineHtml(only.text)}</legend>` +
				`<label><input type="radio" name="${only.name}" value="yes" checked> ${renderInlineHtml(yesLabel)}</label>` +
				`<label><input type="radio" name="${only.name}" value="no"> ${renderInlineHtml(noLabel)}</label>` +
				`</fieldset></form>`;
		} else {
			const promptHtml = spec.prompt ? `<p>${renderInlineHtml(spec.prompt)}</p>` : "";
			const cardHtml = cards
				.map(card => `<card name="${card.name}"><p>${renderInlineHtml(card.text)}</p></card>`)
				.join("");
			html =
				`<form>${promptHtml}<booldeck yes="${Bun.escapeHTML(yesLabel)}" no="${Bun.escapeHTML(noLabel)}">` +
				`${cardHtml}</booldeck></form>`;
		}
	} else {
		const usedFields = new Set<string>();
		const fieldsets: string[] = [];
		for (const field of spec.fields.slice(0, MAX_FORM_FIELDS)) {
			const legend = field.legend.replace(/\s+/g, " ").trim();
			if (!legend) continue;
			const multi = field.multi === true;
			const maxOptions = multi ? MAX_CHECKBOX_OPTIONS : MAX_RADIO_OPTIONS;
			const usedValues = new Set<string>();
			const options: ExtractedAskOption[] = [];
			for (const opt of field.options) {
				const label = opt.label.replace(/\s+/g, " ").trim();
				if (!label || OTHER_OPTION_RE.test(label) || OTHER_OPTION_RE.test(opt.value.trim())) continue;
				options.push({
					value: sanitizeSlug(opt.value, `opt_${options.length + 1}`, usedValues),
					label,
					checked: opt.checked === true,
				});
				if (options.length >= maxOptions) break;
			}
			if (multi ? options.length < 1 : options.length < 2) continue;

			const fieldName = sanitizeSlug(field.name, `q_${fieldsets.length + 1}`, usedFields);
			const inputType = multi ? "checkbox" : "radio";
			let radioCheckedSeen = false;
			const inputs = options
				.map(opt => {
					let isChecked = opt.checked === true;
					if (!multi) {
						if (isChecked && radioCheckedSeen) isChecked = false;
						if (isChecked) radioCheckedSeen = true;
					}
					const checkedAttr = isChecked ? " checked" : "";
					return `<label><input type="${inputType}" name="${fieldName}" value="${opt.value}"${checkedAttr}> ${renderInlineHtml(opt.label)}</label>`;
				})
				.join("");
			fieldsets.push(`<fieldset><legend>${renderInlineHtml(legend)}</legend>${inputs}</fieldset>`);
		}
		if (fieldsets.length === 0) return undefined;
		html = `<form>${fieldsets.join("")}</form>`;
	}

	const form = parseHtmlForm(html);
	const hasNamedFields = form.fields.some(field => Boolean(field.name));
	const hasNamedCards = form.cards.some(card => Boolean(card.name));
	if (!hasNamedFields && !hasNamedCards) return undefined;
	return { html, form };
}

function getSmolModelCandidates(
	registry: ModelRegistry,
	settings: Settings,
	activeProvider?: string,
): Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }> {
	const availableModels = cfgOffline.get(settings)
		? registry.getAvailable().filter(model => activeProvider !== undefined && model.provider === activeProvider)
		: registry.getAvailable();
	if (availableModels.length === 0) return [];

	const candidates: Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }> = [];
	const addCandidate = (model?: Model<Api>, thinkingLevel?: ThinkingLevel): void => {
		if (!model) return;
		if (candidates.some(c => c.model.provider === model.provider && c.model.id === model.id)) return;
		candidates.push({ model, thinkingLevel });
	};

	const matchPreferences = getModelMatchPreferences(settings);
	const configuredSmol = resolveModelRoleValue(settings.getModelRole("smol"), availableModels, {
		settings,
		matchPreferences,
	});
	addCandidate(configuredSmol.model, concreteThinkingLevel(configuredSmol.thinkingLevel));

	for (const pattern of roleDefaultModels().smol) {
		const needle = pattern.toLowerCase();
		addCandidate(availableModels.find(m => m.id.toLowerCase() === needle));
		addCandidate(availableModels.find(m => m.id.toLowerCase().includes(needle)));
	}

	return candidates;
}

/** Extract a succinct validated `ask` HTML form using `@smol`; `undefined` when nothing actionable or on failure. */
export async function extractYieldAskForm(
	input: YieldToAskTurnInput,
	deps: ExtractYieldAskDeps,
): Promise<RenderedYieldAskForm | undefined> {
	const candidates = getSmolModelCandidates(deps.registry, deps.settings, deps.activeProvider);
	if (candidates.length === 0) {
		logger.debug("yield-to-ask: no smol model available for form extraction");
		return undefined;
	}

	const userMessage = prompt.render(extractUserPromptTemplate, {
		userRequest: sliceHeadTail(input.userRequest, USER_REQUEST_CHARS, 0.5),
		assistantReply: sliceHeadTail(input.assistantReply, ASSISTANT_REPLY_CHARS, ASSISTANT_HEAD_FRACTION),
	});

	for (const candidate of candidates) {
		if (deps.signal?.aborted) return undefined;
		const apiKey = await deps.registry.getApiKey(candidate.model, deps.sessionId, { signal: deps.signal });
		if (!apiKey) continue;

		try {
			const journal = journalCompletion(deps.usageLedger, { purpose: "yield-to-ask:extract", role: "smol" });
			const response = await retryTransientCompletion(
				async () => {
					const attempt = await completeSimple(
						candidate.model,
						{
							systemPrompt: [EXTRACT_SYSTEM_PROMPT],
							messages: [{ role: "user", content: userMessage, timestamp: Date.now() }],
						},
						{
							apiKey: deps.registry.resolver(candidate.model, deps.sessionId),
							sessionId: deps.sessionId,
							maxTokens: EXTRACT_MAX_TOKENS,
							reasoning: toReasoningEffort(candidate.thinkingLevel),
							signal: deps.signal,
							oneOff: true,
						},
					);
					journal?.(attempt, userMessage);
					return attempt;
				},
				{ provider: candidate.model.provider, signal: deps.signal },
			);
			if (response.stopReason === "aborted") return undefined;
			if (response.stopReason === "error") {
				logger.debug("yield-to-ask: smol extraction error", {
					model: candidate.model.id,
					error: response.errorMessage,
				});
				continue;
			}
			const text = response.content
				.filter((block): block is TextContent => block.type === "text")
				.map(block => block.text)
				.join("\n")
				.trim();
			const spec = parseExtractedAskSpec(text);
			if (!spec) {
				logger.debug("yield-to-ask: smol returned unparseable spec", { model: candidate.model.id });
				continue;
			}
			return renderExtractedAskHtml(spec);
		} catch (error) {
			if (deps.signal?.aborted) return undefined;
			logger.debug("yield-to-ask: smol extraction failed", {
				model: candidate.model.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	return undefined;
}

/**
 * Format a submitted `ExtensionFormDialogResult` into concise readable text and
 * ordered image attachments for the continuing user message. Returns `undefined`
 * when nothing was answered and no notes were attached.
 */
export function formatYieldAskAnswer(
	form: HtmlForm,
	answered: ExtensionFormDialogResult,
): FormattedYieldAskAnswer | undefined {
	const images: ImageContent[] = [];
	const shiftedNotes: OptionNote[] = [];
	for (const { images: noteImages, ...note } of answered.notes ?? []) {
		const trimmed = note.text.replace(/\r\n?/g, "\n").trim();
		if (!trimmed && !noteImages?.length) continue;
		shiftedNotes.push({
			...note,
			text: shiftImageMarkers(trimmed, images.length, noteImages?.length ?? 0),
		});
		if (noteImages) images.push(...noteImages);
	}

	const data: HtmlFormData = { ...answered.data };
	for (const [name, fieldImages] of answered.images ?? []) {
		const offset = images.length;
		images.push(...fieldImages);
		const value = data[name];
		if (value === undefined) continue;
		data[name] = Array.isArray(value)
			? value.map(entry =>
					typeof entry === "string" ? shiftImageMarkers(entry, offset, fieldImages.length) : entry,
				)
			: typeof value === "string"
				? shiftImageMarkers(value, offset, fieldImages.length)
				: value;
	}

	const answers = formAnswers(form, data).filter(entry => entry.answer.trim().length > 0);
	if (answers.length === 0 && shiftedNotes.length === 0) return undefined;

	const lines: string[] = [];
	if (answers.length === 1 && shiftedNotes.length === 0) {
		const only = answers[0]!;
		lines.push(`${only.question} → ${only.answer}`);
	} else {
		for (const entry of answers) {
			lines.push(`- ${entry.question} → ${entry.answer}`);
		}
		for (const note of shiftedNotes) {
			const suffix = note.unchosen ? " (not chosen)" : "";
			const formattedNote = note.text.replace(/\n/g, "\n  ");
			lines.push(`- Note on ${note.question} [${note.option}${suffix}]: ${formattedNote}`);
		}
	}

	return { text: lines.join("\n"), images };
}
