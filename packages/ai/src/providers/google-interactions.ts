/**
 * Gemini Interactions API (`google-interactions`): stateless streamed turns on
 * the per-user quota endpoint that bills the signed-in user's Google AI plan.
 *
 * Every request resends the full ordered step history with `store: false`.
 * Gemini signs its reasoning in `thought` steps; those steps replay verbatim,
 * in the position Gemini produced them, ahead of the call or output they sign.
 */
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	fetchWithRetry,
	formatDuration,
	isRecord,
	parseStreamingJson,
	readSseJson,
	USER_AGENT,
} from "@oh-my-pi/pi-utils";
import type { SseEventObserver } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { requestGoogleAiUltraReconsent } from "../registry/oauth/google-ai-ultra-consent";
import type {
	AssistantMessage,
	Context,
	MediaContent,
	Model,
	StreamFunction,
	StreamOptions,
	TextContent,
	ThinkingContent,
	ToolCall,
	UserContentBlock,
} from "../types";
import { normalizeSystemPrompts, normalizeToolCallId } from "../utils";
import { isUnresolvedBlobRef, unresolvedBlobPlaceholder } from "../utils/blob-ref";
import { clearStreamingPartialJson, kStreamingPartialJson } from "../utils/block-symbols";
import { transportExhaustedMessages, withReplaySafeStreamRetry } from "../utils/empty-completion-retry";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { rawSseEvent } from "../utils/sse-debug";
import type { RawHttpRequestDump } from "../utils/http-inspector";
import { armPreResponseTimeout, getStreamFirstEventTimeoutMs, getStreamIdleTimeoutMs } from "../utils/idle-iterator";
import { notifyProviderResponse } from "../utils/provider-response";
import { appendRetryAfterHint, getRetryAfterMsFromHeaders } from "../utils/retry-after";
import { notifyProviderRetry, waitForRetry } from "../utils/retry-wait";
import { normalizeSchemaForGoogle, toolWireSchema } from "../utils/schema";
import { parseToolCallArguments } from "../utils/tool-call-arguments";
import { applyFinalizeResult } from "./assistant-stream";
import {
	formatGoogleOffsetSeconds,
	type GoogleSharedStreamOptions,
	isValidThoughtSignature,
	mapGoogleUsage,
	nextToolCallId,
	pushBlockEndEvent,
	SKIP_THOUGHT_SIGNATURE,
	startTextOrThinkingBlock,
} from "./google-shared";
import { transformMessages } from "./transform-messages";
import {
	hasVideoClipMetadata,
	type MediaSupport,
	mediaOmissionPlaceholders,
	NON_AUDIO_PLACEHOLDER,
	NON_VIDEO_PLACEHOLDER,
	NON_VISION_IMAGE_PLACEHOLDER,
	partitionMediaContent,
	sendsAudioInputOnWire,
	sendsImageInputOnWire,
	sendsVideoInputOnWire,
} from "./vision-guard";
/** Default base URL; the model row's `baseUrl` (which includes the API version) wins. */
export const GOOGLE_INTERACTIONS_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
/**
 * The per-user quota method. The standard `/interactions` method rejects
 * per-user quota tokens (403 ACCESS_TOKEN_SCOPE_INSUFFICIENT).
 */
export const GOOGLE_INTERACTIONS_PATH = "/interactions:createPerUserQuota";

export interface GoogleInteractionsOptions extends StreamOptions {
	/** Wire `generation_config.thinking_level`; omitted when undefined. */
	thinkingLevel?: Effort;
	/** Ask Gemini for no thought summaries (thinking still runs and stays signed). */
	hideThinkingSummary?: boolean;
	toolChoice?: GoogleSharedStreamOptions["toolChoice"];
}

// ---------------------------------------------------------------------------
// Wire shapes
// ---------------------------------------------------------------------------

type InteractionText = { type: "text"; text: string };
type InteractionImage = { type: "image"; mime_type: string; data?: string; uri?: string };
type InteractionAudio = { type: "audio"; mime_type: string; data?: string; uri?: string };
type InteractionVideo = {
	type: "video";
	mime_type: string;
	data?: string;
	uri?: string;
	processing?: {
		type: "static";
		start_offset?: string;
		end_offset?: string;
		fps?: number;
	};
};
type InteractionContent = InteractionText | InteractionImage | InteractionAudio | InteractionVideo;
export type InteractionStep =
	| { type: "user_input"; content: InteractionContent[] }
	| { type: "thought"; signature: string; summary?: InteractionText[] }
	| { type: "function_call"; id: string; name: string; arguments: Record<string, unknown>; signature?: string }
	| {
			type: "function_result";
			call_id: string;
			name: string;
			result: string | InteractionContent[];
			is_error: boolean;
	  }
	| { type: "model_output"; content: InteractionText[] };

type InteractionToolChoice = "auto" | "any" | "none" | { allowed_tools: { mode: "any"; tools: string[] } };

export interface InteractionsRequest {
	model: string;
	store: false;
	stream: true;
	system_instruction?: string;
	tools?: { type: "function"; name: string; description: string; parameters: unknown }[];
	generation_config: {
		thinking_level?: string;
		thinking_summaries?: "auto";
		max_output_tokens?: number;
		stop_sequences?: string[];
		tool_choice?: InteractionToolChoice;
		stream_function_call_arguments?: boolean;
	};
	input: InteractionStep[];
}

interface StreamedStep {
	type?: string;
	id?: string;
	name?: string;
	arguments?: unknown;
	signature?: string;
	summary?: { text?: string }[];
	content?: { text?: string }[];
}

interface StreamedDelta {
	type?: string;
	text?: string;
	content?: { text?: string };
	signature?: string;
	arguments?: string;
}

interface InteractionUsage {
	total_tokens?: number;
	total_input_tokens?: number;
	total_cached_tokens?: number;
	total_output_tokens?: number;
	total_thought_tokens?: number;
}

interface InteractionError {
	message?: string;
	code?: string | number;
	/** `google.rpc.ErrorInfo.reason` from a gateway error's `details` (e.g. `SERVICE_DISABLED`). */
	reason?: string;
	/** The `google.rpc.QuotaFailure` violation a 429 is judged by. */
	quota?: QuotaViolation;
	/** `google.rpc.RetryInfo.retryDelay`, in milliseconds. */
	retryDelayMs?: number;
}

/** A `google.rpc.QuotaFailure` violation: the allowance one when present, else the first. */
interface QuotaViolation {
	/** The quota id names an allowance (`…PerMonth…`, `…PerDay…`), not a per-minute burst limit. */
	allowance: boolean;
	/** `quotaValue`; `0` means the plan serves neither the model nor the feature the request used. */
	value?: number;
}

interface InteractionEvent {
	event_type?: string;
	index?: number;
	step?: StreamedStep;
	delta?: StreamedDelta;
	interaction?: { status?: string; usage?: InteractionUsage; errors?: InteractionError[] };
	error?: InteractionError;
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

function convertInteractionMediaPart(item: MediaContent): InteractionContent {
	if (
		isUnresolvedBlobRef(item.data) &&
		!item.url &&
		!(item.providerFile?.provider === "google" && item.providerFile.uri)
	) {
		return { type: "text", text: unresolvedBlobPlaceholder(item.type) };
	}
	const source =
		item.providerFile?.provider === "google" && item.providerFile.uri
			? { uri: item.providerFile.uri }
			: item.url
				? { uri: item.url }
				: { data: item.data };
	if (item.type !== "video_data") {
		return { type: item.type, mime_type: item.mimeType, ...source };
	}
	if (!hasVideoClipMetadata(item)) {
		return { type: "video", mime_type: item.mimeType, ...source };
	}
	return {
		type: "video",
		mime_type: item.mimeType,
		...source,
		processing: {
			type: "static",
			...(item.startOffsetSec !== undefined ? { start_offset: formatGoogleOffsetSeconds(item.startOffsetSec) } : {}),
			...(item.endOffsetSec !== undefined ? { end_offset: formatGoogleOffsetSeconds(item.endOffsetSec) } : {}),
			...(item.fps !== undefined ? { fps: item.fps } : {}),
		},
	};
}

function userContent(content: string | readonly UserContentBlock[], support: MediaSupport): InteractionContent[] {
	if (typeof content === "string") {
		const text = content.toWellFormed();
		return text.trim() ? [{ type: "text", text }] : [];
	}
	const parts: InteractionContent[] = [];
	let omittedImages = false;
	let omittedAudio = false;
	let omittedVideo = false;
	for (const item of content) {
		switch (item.type) {
			case "text": {
				const text = item.text.toWellFormed();
				if (text.trim()) parts.push({ type: "text", text });
				break;
			}
			case "image":
				if (support.image) parts.push(convertInteractionMediaPart(item));
				else omittedImages = true;
				break;
			case "audio":
				if (support.audio) parts.push(convertInteractionMediaPart(item));
				else omittedAudio = true;
				break;
			case "video_data":
				if (support.video) parts.push(convertInteractionMediaPart(item));
				else if (item.preview) {
					if (support.image) parts.push(convertInteractionMediaPart(item.preview));
					else omittedImages = true;
				} else {
					omittedVideo = true;
				}
				break;
			case "video":
				if (item.preview) {
					if (support.image) parts.push(convertInteractionMediaPart(item.preview));
					else omittedImages = true;
				} else {
					omittedVideo = true;
				}
				break;
		}
	}
	if (omittedImages) parts.push({ type: "text", text: NON_VISION_IMAGE_PLACEHOLDER });
	if (omittedAudio) parts.push({ type: "text", text: NON_AUDIO_PLACEHOLDER });
	if (omittedVideo) parts.push({ type: "text", text: NON_VIDEO_PLACEHOLDER });
	return parts;
}

function toolResultValue(
	content: readonly UserContentBlock[],
	support: MediaSupport,
	supportsFunctionResponseMedia: boolean,
): { result: string | InteractionContent[]; followUpParts: InteractionContent[] } {
	const { textBlocks, mediaBlocks, omittedImages, omittedAudio, omittedVideo } = partitionMediaContent(
		content,
		support,
	);
	const nestedMedia = mediaBlocks.filter(
		item => item.type === "image" || (supportsFunctionResponseMedia && !hasVideoClipMetadata(item)),
	);
	const followUpMedia = mediaBlocks.filter(
		item => item.type !== "image" && (!supportsFunctionResponseMedia || hasVideoClipMetadata(item)),
	);
	const text = textBlocks
		.map(item => item.text)
		.join("\n")
		.toWellFormed();
	const placeholders = mediaOmissionPlaceholders({ omittedImages, omittedAudio, omittedVideo });
	const followUpParts = followUpMedia.map(convertInteractionMediaPart);
	if (nestedMedia.length === 0) {
		const fallback = followUpParts.length > 0 ? "(see attached media)" : "";
		const summary = placeholders.length > 0 ? [text, ...placeholders].filter(Boolean).join("\n") : text;
		return { result: summary || fallback, followUpParts };
	}
	const parts: InteractionContent[] = [];
	if (text) parts.push({ type: "text", text });
	for (const placeholder of placeholders) parts.push({ type: "text", text: placeholder });
	for (const media of nestedMedia) parts.push(convertInteractionMediaPart(media));
	return { result: parts, followUpParts };
}

/**
 * The full ordered step history for one turn.
 *
 * `transformMessages` has already demoted other models' thinking to text and
 * dropped their signatures, so a signature that survives belongs to this
 * model. A function call with no signed thought ahead of it in its turn (a
 * foreign call, or one whose thought was lost) carries the validator-skip
 * sentinel: Gemini rejects an unsigned call outright.
 */
export function convertInteractionSteps(model: Model<"google-interactions">, context: Context): InteractionStep[] {
	const support: MediaSupport = {
		image: sendsImageInputOnWire(model),
		audio: sendsAudioInputOnWire(model),
		video: sendsVideoInputOnWire(model),
	};
	const supportsFunctionResponseMedia = resolveCatalogPolicy(model).multimodalFunctionResponseMedia === true;
	const steps: InteractionStep[] = [];
	let pendingToolMedia: InteractionContent[] = [];
	const flushPendingToolMedia = () => {
		if (pendingToolMedia.length === 0) return;
		steps.push({
			type: "user_input",
			content: [{ type: "text", text: "Tool result media:" }, ...pendingToolMedia],
		});
		pendingToolMedia = [];
	};
	for (const msg of transformMessages(context.messages, model, id => normalizeToolCallId(id))) {
		if (msg.role === "user" || msg.role === "developer") {
			flushPendingToolMedia();
			const content = userContent(msg.content, support);
			if (content.length > 0) steps.push({ type: "user_input", content });
			continue;
		}
		if (msg.role === "toolResult") {
			const { result, followUpParts } = toolResultValue(msg.content, support, supportsFunctionResponseMedia);
			steps.push({
				type: "function_result",
				call_id: msg.toolCallId,
				name: msg.toolName,
				result,
				is_error: msg.isError,
			});
			if (followUpParts.length > 0) pendingToolMedia.push(...followUpParts);
			continue;
		}
		flushPendingToolMedia();
		let signed = false;
		for (const block of msg.content) {
			if (block.type === "thinking") {
				// An unsigned thought cannot replay: Gemini validates the signature, not the summary.
				const signature = block.thinkingSignature;
				if (!signature || !isValidThoughtSignature(signature)) continue;
				signed = true;
				const summary = block.thinking.toWellFormed();
				steps.push(
					summary.trim()
						? { type: "thought", signature, summary: [{ type: "text", text: summary }] }
						: { type: "thought", signature },
				);
			} else if (block.type === "text") {
				const text = block.text.toWellFormed();
				if (text.trim()) steps.push({ type: "model_output", content: [{ type: "text", text }] });
			} else if (block.type === "toolCall") {
				const own =
					block.thoughtSignature && isValidThoughtSignature(block.thoughtSignature)
						? block.thoughtSignature
						: undefined;
				const signature = own ?? (signed ? undefined : SKIP_THOUGHT_SIGNATURE);
				steps.push({
					type: "function_call",
					id: block.id,
					name: block.name,
					arguments: block.arguments ?? {},
					...(signature ? { signature } : {}),
				});
			}
		}
	}
	flushPendingToolMedia();
	return steps;
}

function mapToolChoice(choice: GoogleInteractionsOptions["toolChoice"]): InteractionToolChoice | undefined {
	if (!choice || choice === "auto") return undefined;
	if (choice === "any" || choice === "none") return choice;
	return { allowed_tools: { mode: "any", tools: [...choice.allowedFunctionNames] } };
}

export function buildInteractionsRequest(
	model: Model<"google-interactions">,
	context: Context,
	options: GoogleInteractionsOptions = {},
): InteractionsRequest {
	const systemPrompts = normalizeSystemPrompts(context.systemPrompt);
	const tools = context.tools?.length
		? context.tools.map(tool => ({
				type: "function" as const,
				name: tool.name,
				description: tool.description || "",
				parameters: normalizeSchemaForGoogle(toolWireSchema(tool)),
			}))
		: undefined;
	const toolChoice = tools ? mapToolChoice(options.toolChoice) : undefined;
	const streamCallArguments =
		tools && toolChoice !== "none" && options.streamFunctionCallArguments && model.compat.streamFunctionCallArguments;
	return {
		model: model.id,
		store: false,
		stream: true,
		...(systemPrompts.length > 0 ? { system_instruction: systemPrompts.join("\n\n") } : {}),
		...(tools ? { tools } : {}),
		generation_config: {
			...(options.thinkingLevel ? { thinking_level: options.thinkingLevel } : {}),
			...(options.thinkingLevel && !options.hideThinkingSummary ? { thinking_summaries: "auto" as const } : {}),
			...(options.maxTokens !== undefined ? { max_output_tokens: options.maxTokens } : {}),
			...(options.stopSequences?.length ? { stop_sequences: [...options.stopSequences] } : {}),
			...(toolChoice ? { tool_choice: toolChoice } : {}),
			...(streamCallArguments ? { stream_function_call_arguments: true } : {}),
		},
		input: convertInteractionSteps(model, context),
	};
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Google provisions a plan user's project on first use; for about a minute the
 * endpoint alternates successes with this 403. It clears by itself, so the
 * request is retried here instead of rotating away from a healthy account.
 */
const PERMISSION_PROPAGATION_PATTERN = /\bpropagation of the new permission may take a few minutes\b/i;
const PERMISSION_PROPAGATION_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 30_000];
/** Transient statuses retried in the transport: 503/504 back off 2 s then 4 s. */
const TRANSIENT_RETRY_DELAYS_MS = [2_000, 4_000];
const TRANSIENT_MAX_ATTEMPTS = 3;
/** Google's allowance copy, monthly or the older daily one: "You've reached your monthly Google AI Ultra allowance …". */
const ALLOWANCE_TEXT_PATTERN = /\breached (?:your monthly|today's)\b[^\n]*?\b(?:allowance|limit)\b/i;
/** Google's sanitized fallback: "Rate limit exceeded for model X (limit: 0 tokens per month)"; group 1 is the stated limit. */
const SANITIZED_QUOTA_PATTERN =
	/\brate limit exceeded(?: for model \S+)? \((?:limit: (\d+) )?(?:tokens|requests|usage|allowance) per (?:month|day)\)/i;
/** `QuotaFailure` ids of the plan allowance rather than a per-minute burst limit. */
const ALLOWANCE_QUOTA_ID_PATTERN = /Month|Per30Days|Week|PerDay/;
/** `RetryInfo.retryDelay`, a protobuf Duration such as `"17.5s"`. */
const RETRY_DELAY_PATTERN = /^(\d+(?:\.\d+)?)s$/;
const UPGRADE_TIER_PATTERN = /\bupgrade your tier\b/i;
const RETRY_IN_PATTERN = /\bretry in\b/i;
/**
 * Shortest wait that is the allowance's reset countdown. Without reset timing
 * Google may send a short default `Retry-After` (such as 30 s), which must not
 * read as the reset.
 */
const RESET_COUNTDOWN_MIN_MS = 300_000;
/** Google's upgrade shortlink for an account without an eligible plan. */
const GOOGLE_AI_ULTRA_UPGRADE_URL = "https://ai.dev/ultra";
/** Where a spent monthly allowance can continue, on the plan's weekly Google AI Ultra limits. */
const ANTIGRAVITY_URL = "https://antigravity.google/";
const UNSUPPORTED_LOCATION_PATTERN = /\blocation is not supported\b|\bnot available in your current location\b/i;
/** The plan's way past a spent allowance or a missing entitlement: the `google` provider's API key. */
const GEMINI_API_KEY_HINT = "use a Gemini API key (GEMINI_API_KEY)";
/** A token whose grant lacks the plan scope: only re-consent at Google heals it. */
const INSUFFICIENT_SCOPES_PATTERN = /\binsufficient authentication scopes\b/i;
/** Google switched off omp's OAuth client or the API for it: no account action helps. */
const CLIENT_NOT_AUTHORIZED_PATTERN = /\bOAuth client is not authorized\b/i;

function isScopeInsufficient(status: number, error: InteractionError | undefined, detail: string): boolean {
	return (
		status === 403 &&
		(error?.reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT" || INSUFFICIENT_SCOPES_PATTERN.test(detail))
	);
}

/** `{"error":{message,code}}` from a JSON body or from the SSE `event: error` frame Google sends on a rejected stream. */
export function parseInteractionsErrorBody(bodyText: string): InteractionError | undefined {
	const candidates = [bodyText];
	for (const line of bodyText.split(/\r?\n/)) {
		if (line.startsWith("data:")) candidates.push(line.slice(5).trim());
	}
	for (const candidate of candidates) {
		const trimmed = candidate.trim();
		if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			continue;
		}
		// 401s and gateway 403s arrive as a one-element array of google.rpc.Status.
		const status = Array.isArray(parsed) ? parsed[0] : parsed;
		if (!isRecord(status) || !isRecord(status.error)) continue;
		const { error } = status;
		const message = typeof error.message === "string" ? error.message : undefined;
		const code = typeof error.code === "string" || typeof error.code === "number" ? error.code : undefined;
		const details = Array.isArray(error.details) ? error.details.filter(isRecord) : [];
		const typed = (suffix: string) => details.find(item => String(item["@type"]).endsWith(suffix));
		const info = typed("google.rpc.ErrorInfo") ?? details.find(item => typeof item.reason === "string");
		const reason = typeof info?.reason === "string" ? info.reason : undefined;
		const violations = typed("google.rpc.QuotaFailure")?.violations;
		const quota = Array.isArray(violations) ? quotaViolation(violations.filter(isRecord)) : undefined;
		const retryDelay = typed("google.rpc.RetryInfo")?.retryDelay;
		const retryDelayMatch = typeof retryDelay === "string" ? RETRY_DELAY_PATTERN.exec(retryDelay) : null;
		return {
			message,
			code,
			reason,
			...(quota ? { quota } : {}),
			...(retryDelayMatch ? { retryDelayMs: Math.round(Number(retryDelayMatch[1]) * 1000) } : {}),
		};
	}
	return undefined;
}

function quotaViolation(violations: Record<string, unknown>[]): QuotaViolation | undefined {
	const isAllowance = (violation: Record<string, unknown>) =>
		typeof violation.quotaId === "string" && ALLOWANCE_QUOTA_ID_PATTERN.test(violation.quotaId);
	const violation = violations.find(isAllowance) ?? violations[0];
	if (!violation) return undefined;
	// `quotaValue` is an int64, which JSON carries as a string.
	const raw = violation.quotaValue;
	const value = typeof raw === "number" || (typeof raw === "string" && raw.trim() !== "") ? Number(raw) : undefined;
	return { allowance: isAllowance(violation), ...(value !== undefined && Number.isFinite(value) ? { value } : {}) };
}

/** The wait a 429 states: `RetryInfo`, else the `Retry-After` header. */
function statedWaitMs(error: InteractionError | undefined, headers: Headers): number | undefined {
	return error?.retryDelayMs ?? getRetryAfterMsFromHeaders(headers);
}

/**
 * Google's reading of a per-user quota 429:
 * - `unavailable`: a zero quota for the model or a feature the request used; it never resets.
 * - `allowance`: the account's monthly allowance, which every plan model shares, is spent.
 * - `burst`: a per-minute limit that clears after a short wait.
 */
type QuotaRefusal = "unavailable" | "allowance" | "burst";

function classifyQuotaRefusal(
	error: InteractionError | undefined,
	detail: string,
	waitMs: number | undefined,
): QuotaRefusal {
	const allowanceText = ALLOWANCE_TEXT_PATTERN.test(detail);
	const sanitized = SANITIZED_QUOTA_PATTERN.exec(detail);
	const upgradeOnly = UPGRADE_TIER_PATTERN.test(detail) && !RETRY_IN_PATTERN.test(detail) && waitMs === undefined;
	if (sanitized?.[1] === "0" || (!allowanceText && (error?.quota?.value === 0 || upgradeOnly))) return "unavailable";
	if (
		allowanceText ||
		sanitized ||
		error?.quota?.allowance ||
		(waitMs !== undefined && waitMs >= RESET_COUNTDOWN_MIN_MS)
	) {
		return "allowance";
	}
	return "burst";
}

/**
 * Error for a rejected request, per Google's error matrix. A spent allowance,
 * a zero quota, plan eligibility and unsupported regions get omp's own copy:
 * Google's text links a Gemini API key tier upgrade, which does not apply to
 * per-user quota. Every plan model draws from one monthly allowance, so its
 * 429 is account-wide; a zero quota reads as a per-user quota model refusal.
 */
function httpError(
	status: number,
	error: InteractionError | undefined,
	bodyText: string,
	headers: Headers,
	modelId: string,
): AIError.GoogleApiError {
	const detail =
		error?.message?.trim() ||
		AIError.summarizeHtmlErrorBody(bodyText, status, headers.get("content-type")) ||
		bodyText.trim() ||
		"Unknown error";
	const code = error?.code !== undefined && error.code !== status ? ` ${error.code}` : "";
	const fail = (message: string, override?: { headers: Headers | undefined }) =>
		new AIError.GoogleApiError(message, status, {
			headers: override ? override.headers : headers,
			code: typeof error?.code === "string" ? error.code : undefined,
		});
	if (status === 429) {
		const waitMs = statedWaitMs(error, headers);
		const refusal = classifyQuotaRefusal(error, detail, waitMs);
		if (refusal === "unavailable") {
			return fail(
				`Model ${modelId} is not supported for per-user quota requests: your Google AI Ultra plan does not cover this model or a feature the request uses. Switch to another Gemini model or ${GEMINI_API_KEY_HINT}.`,
			);
		}
		if (refusal === "allowance") {
			// Only a reset countdown times the block; without one, the usage report's reset does. The
			// error keeps no other retry headers, so a short default cannot reach the block either.
			const resetMs = waitMs !== undefined && waitMs >= RESET_COUNTDOWN_MIN_MS ? waitMs : undefined;
			const resetHeaders = resetMs === undefined ? undefined : new Headers({ "retry-after-ms": String(resetMs) });
			const reset = resetMs === undefined ? "" : `; it resets in ${formatDuration(resetMs)}`;
			return fail(
				appendRetryAfterHint(
					`You've reached your monthly Google AI Ultra allowance in third-party apps${reset}. Every Gemini model on the plan shares it: ${GEMINI_API_KEY_HINT}, or keep working in Antigravity (${ANTIGRAVITY_URL}) on your weekly Google AI Ultra limits.`,
					resetHeaders,
				),
				{ headers: resetHeaders },
			);
		}
	}
	// Copy stays classifiable: AIError.isClientAccessDisabledMessage keeps it out of refresh and rotation.
	if (status === 403 && (error?.reason === "SERVICE_DISABLED" || CLIENT_NOT_AUTHORIZED_PATTERN.test(detail))) {
		return fail(
			`Google has turned off Gemini access for omp's sign-in right now; signing in again will not help. Try again later or ${GEMINI_API_KEY_HINT}.`,
		);
	}
	// The sign-in stays stored: a grant without the scope (declined, or turned off at Google) is off, not dead.
	if (isScopeInsufficient(status, error, detail)) {
		return fail(
			"Your Google AI Ultra plan is off for this Google account (declined at sign-in or turned off at https://myaccount.google.com/connections). Run /login google-ai-ultra to turn it on.",
		);
	}
	// Every other 403 is the plan-eligibility refusal: no Ultra plan, or it lapsed during the grant.
	if (status === 403 && !PERMISSION_PROPAGATION_PATTERN.test(detail)) {
		return fail(
			`Using your Google AI Ultra plan in omp requires an active Google AI Ultra subscription. Upgrade to Google AI Ultra at ${GOOGLE_AI_ULTRA_UPGRADE_URL}, or ${GEMINI_API_KEY_HINT}.`,
		);
	}
	if (status === 400 && UNSUPPORTED_LOCATION_PATTERN.test(detail)) {
		return fail(`Gemini API access is not available in your region (${detail})`);
	}
	return fail(appendRetryAfterHint(`Gemini API error (${status}${code}): ${detail}`, headers));
}

/**
 * Whether `fetchWithRetry` may replay a refused per-user quota request: every
 * retryable status except a 429 for a spent allowance or a zero quota, which
 * never clears in time. Shared by the chat transport and Gemini web search.
 */
export function isRetryableInteractionResponse(response: Response, bodyText: string): boolean {
	if (response.status !== 429) return true;
	const error = parseInteractionsErrorBody(bodyText);
	const waitMs = statedWaitMs(error, response.headers);
	return classifyQuotaRefusal(error, error?.message ?? bodyText, waitMs) === "burst";
}

/**
 * Error for a refused per-user quota request, with the plan's own copy for a
 * spent allowance, plan eligibility, a declined scope and unsupported regions.
 * A grant missing the plan scope also makes the next sign-in force Google's
 * consent screen. Shared by the chat transport and Gemini web search.
 */
export async function interactionRefusal(
	response: Response,
	bodyText: string,
	modelId: string,
): Promise<AIError.GoogleApiError> {
	const error = parseInteractionsErrorBody(bodyText);
	if (isScopeInsufficient(response.status, error, error?.message ?? bodyText)) await requestGoogleAiUltraReconsent();
	return httpError(response.status, error, bodyText, response.headers, modelId);
}

function streamError(error: InteractionError | undefined, provider: string): Error {
	const message = error?.message?.trim() || "unknown error";
	const code = error?.code !== undefined ? ` (${error.code})` : "";
	const status = typeof error?.code === "number" && error.code >= 400 ? error.code : undefined;
	const text = `Gemini stream error${code}: ${message}`;
	return status !== undefined
		? new AIError.GoogleApiError(text, status)
		: new AIError.ProviderResponseError(text, { provider, kind: "output" });
}

/**
 * Error for an interaction that completed with a non-success status. The
 * interaction's own `errors` (e.g. `malformed_tool_call`) go into the message
 * so the shared classifiers can tell a retryable failure from a terminal one.
 */
function interactionStatusError(
	status: string,
	errors: readonly InteractionError[] | undefined,
	provider: string,
): AIError.ProviderResponseError {
	const details = (errors ?? []).map(({ message, code }) => {
		const text = message?.trim() || "unknown error";
		return code === undefined ? text : `${text} (${code})`;
	});
	const suffix = details.length > 0 ? `: ${details.join("; ")}` : "";
	return new AIError.ProviderResponseError(`Gemini interaction ended with status ${status}${suffix}`, {
		provider,
		kind: "output",
	});
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

type ToolCallBlock = ToolCall & { [kStreamingPartialJson]?: string };

type OpenStep =
	| { kind: "thought"; contentIndex: number; block: ThinkingContent }
	| { kind: "text"; contentIndex: number; block: TextContent }
	| { kind: "call"; contentIndex: number; block: ToolCallBlock };

function createOutput(model: Model<"google-interactions">): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function mapStatus(status: string | undefined, output: AssistantMessage): AssistantMessage["stopReason"] {
	switch (status) {
		case "requires_action":
			return "toolUse";
		case "incomplete":
			return "length";
		case "completed":
			return output.content.some(block => block.type === "toolCall") ? "toolUse" : "stop";
		default:
			return "error";
	}
}

/** Folds Interactions stream events into the assistant message, step by step. */
class InteractionStepFolder {
	readonly #output: AssistantMessage;
	readonly #stream: AssistantMessageEventStream;
	readonly #onProgress: () => void;
	readonly #open = new Map<number, OpenStep>();
	#completedStatus: string | undefined;
	#completedErrors: InteractionError[] | undefined;

	constructor(output: AssistantMessage, stream: AssistantMessageEventStream, onProgress: () => void) {
		this.#output = output;
		this.#stream = stream;
		this.#onProgress = onProgress;
	}

	/** The final `interaction.status`, once `interaction.completed` arrived. */
	get completedStatus(): string | undefined {
		return this.#completedStatus;
	}

	/** The final `interaction.errors`, reported alongside a failed status. */
	get completedErrors(): readonly InteractionError[] | undefined {
		return this.#completedErrors;
	}

	handle(event: InteractionEvent, model: Model<"google-interactions">): void {
		switch (event.event_type) {
			case "step.start":
				if (event.index !== undefined && event.step) this.#start(event.index, event.step);
				return;
			case "step.delta":
				if (event.index !== undefined && event.delta) this.#delta(event.index, event.delta);
				return;
			case "step.stop":
				if (event.index !== undefined) this.#stop(event.index);
				return;
			case "interaction.completed": {
				this.closeAll();
				const interaction = event.interaction;
				this.#completedStatus = interaction?.status ?? "unknown";
				this.#completedErrors = interaction?.errors;
				const usage = interaction?.usage;
				if (usage) {
					this.#output.usage = mapGoogleUsage({
						promptTokenCount: usage.total_input_tokens,
						cachedContentTokenCount: usage.total_cached_tokens,
						candidatesTokenCount: usage.total_output_tokens,
						thoughtsTokenCount: usage.total_thought_tokens,
						totalTokenCount: usage.total_tokens,
					});
					calculateCost(model, this.#output.usage, this.#output.timestamp);
				}
				return;
			}
			case "error":
				throw streamError(event.error, model.provider);
			default:
				// interaction.created / interaction.status_update carry nothing to render.
				return;
		}
	}

	/** Ends every step still open (a stream may end steps only implicitly). */
	closeAll(): void {
		for (const index of [...this.#open.keys()].sort((a, b) => a - b)) this.#stop(index);
	}

	#start(index: number, step: StreamedStep): void {
		if (this.#open.has(index)) return;
		const open = this.#openStep(index, step.type, step);
		if (!open) return;
		if (open.kind === "thought") {
			if (step.signature) open.block.thinkingSignature = step.signature;
			for (const part of step.summary ?? []) if (part.text) this.#appendThinking(open, part.text);
		} else if (open.kind === "text") {
			for (const part of step.content ?? []) if (part.text) this.#appendText(open, part.text);
		} else if (step.signature) {
			open.block.thoughtSignature = step.signature;
		}
	}

	#openStep(index: number, type: string | undefined, step?: StreamedStep): OpenStep | undefined {
		if (type === "thought") {
			const block = startTextOrThinkingBlock(true, this.#output, this.#stream);
			const open: OpenStep = { kind: "thought", contentIndex: this.#output.content.length - 1, block };
			this.#open.set(index, open);
			return open;
		}
		if (type === "model_output") {
			const block = startTextOrThinkingBlock(false, this.#output, this.#stream);
			const open: OpenStep = { kind: "text", contentIndex: this.#output.content.length - 1, block };
			this.#open.set(index, open);
			return open;
		}
		if (type === "function_call") {
			const name = step?.name ?? "";
			const providedId = step?.id;
			const duplicate =
				!providedId || this.#output.content.some(block => block.type === "toolCall" && block.id === providedId);
			const initialArguments =
				step?.arguments && typeof step.arguments === "object" && Object.keys(step.arguments).length > 0
					? JSON.stringify(step.arguments)
					: "";
			const block: ToolCallBlock = {
				type: "toolCall",
				id: duplicate || !providedId ? nextToolCallId(name || "tool") : providedId,
				name,
				arguments: parseStreamingJson<Record<string, unknown>>(initialArguments),
				[kStreamingPartialJson]: initialArguments,
			};
			this.#output.content.push(block);
			const contentIndex = this.#output.content.length - 1;
			this.#stream.push({ type: "toolcall_start", contentIndex, partial: this.#output });
			const open: OpenStep = { kind: "call", contentIndex, block };
			this.#open.set(index, open);
			if (initialArguments) {
				this.#onProgress();
				this.#stream.push({ type: "toolcall_delta", contentIndex, delta: initialArguments, partial: this.#output });
			}
			return open;
		}
		// Server-side tool steps are never requested; nothing to render.
		return undefined;
	}

	#delta(index: number, delta: StreamedDelta): void {
		let open = this.#open.get(index);
		if (!open) {
			// A delta before its `step.start`: infer the step from the delta kind.
			const type =
				delta.type === "text"
					? "model_output"
					: delta.type === "arguments_delta"
						? "function_call"
						: delta.type === "thought_summary" || delta.type === "thought_signature"
							? "thought"
							: undefined;
			open = this.#openStep(index, type);
			if (!open) return;
		}
		switch (delta.type) {
			case "thought_summary":
				if (open.kind === "thought" && delta.content?.text) this.#appendThinking(open, delta.content.text);
				return;
			case "thought_signature":
				if (!delta.signature) return;
				if (open.kind === "thought") open.block.thinkingSignature = delta.signature;
				else if (open.kind === "call") open.block.thoughtSignature = delta.signature;
				return;
			case "text":
				if (open.kind === "text" && delta.text) this.#appendText(open, delta.text);
				return;
			case "arguments_delta":
				if (open.kind === "call" && delta.arguments) {
					const partial = (open.block[kStreamingPartialJson] ?? "") + delta.arguments;
					open.block[kStreamingPartialJson] = partial;
					open.block.arguments = parseStreamingJson<Record<string, unknown>>(partial);
					this.#onProgress();
					this.#stream.push({
						type: "toolcall_delta",
						contentIndex: open.contentIndex,
						delta: delta.arguments,
						partial: this.#output,
					});
				}
				return;
			default:
				return;
		}
	}

	#appendThinking(open: Extract<OpenStep, { kind: "thought" }>, text: string): void {
		this.#onProgress();
		open.block.thinking += text;
		this.#stream.push({
			type: "thinking_delta",
			contentIndex: open.contentIndex,
			delta: text,
			partial: this.#output,
		});
	}

	#appendText(open: Extract<OpenStep, { kind: "text" }>, text: string): void {
		this.#onProgress();
		open.block.text += text;
		this.#stream.push({ type: "text_delta", contentIndex: open.contentIndex, delta: text, partial: this.#output });
	}

	#stop(index: number): void {
		const open = this.#open.get(index);
		if (!open) return;
		this.#open.delete(index);
		if (open.kind === "call") {
			const toolCall = open.block;
			toolCall.arguments = parseToolCallArguments(toolCall[kStreamingPartialJson]);
			clearStreamingPartialJson(toolCall);
			this.#stream.push({ type: "toolcall_end", contentIndex: open.contentIndex, toolCall, partial: this.#output });
			return;
		}
		pushBlockEndEvent(open.block, open.contentIndex, this.#output, this.#stream);
	}
}

const streamGoogleInteractionsOnce = (
	model: Model<"google-interactions">,
	context: Context,
	options: GoogleInteractionsOptions = {},
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();
	void (async () => {
		const startTime = performance.now();
		let firstTokenTime: number | undefined;
		const output = createOutput(model);
		let rawRequestDump: RawHttpRequestDump | undefined;
		let transportOwnedStatus = false;
		let transportRetriedStatus = false;
		try {
			const apiKey = options.apiKey;
			if (!apiKey) throw new AIError.MissingApiKeyError(model.provider);
			const base = (model.baseUrl?.trim() || GOOGLE_INTERACTIONS_BASE_URL).replace(/\/+$/, "");
			const url = `${base}${GOOGLE_INTERACTIONS_PATH}`;
			const request = buildInteractionsRequest(model, context, options);
			const body: unknown = (await options.onPayload?.(request, model)) ?? request;
			rawRequestDump = { provider: model.provider, api: model.api, model: model.id, method: "POST", url, body };
			const bodyJson = JSON.stringify(body);
			const headers: Record<string, string> = {
				...model.headers,
				...options.headers,
				// Google attributes plan traffic by this exact `omp/<semver>`; no header override may replace it.
				"User-Agent": USER_AGENT,
				Authorization: `Bearer ${apiKey}`,
				"Content-Type": "application/json",
				Accept: "text/event-stream",
			};
			// Bun's native fetch ceiling is off (`timeout: false`); this pre-response
			// timer covers direct callers that bypass the shared stream watchdog.
			const firstEventTimeoutMs =
				options.streamFirstEventTimeoutMs ??
				getStreamFirstEventTimeoutMs(options.streamIdleTimeoutMs ?? getStreamIdleTimeoutMs());

			let response: Response;
			for (let propagationRetry = 0; ; propagationRetry++) {
				let clearWatchdog: (() => void) | undefined;
				try {
					response = await fetchWithRetry(url, {
						method: "POST",
						headers,
						body: bodyJson,
						signal: options.signal,
						onRetry: retry => notifyProviderRetry(options, model, retry),
						prepareInit: () => {
							clearWatchdog?.();
							const watchdog = armPreResponseTimeout(options.signal, firstEventTimeoutMs);
							clearWatchdog = watchdog.clear;
							return { signal: watchdog.signal };
						},
						maxAttempts: TRANSIENT_MAX_ATTEMPTS,
						defaultDelayMs: TRANSIENT_RETRY_DELAYS_MS,
						maxDelayMs: options.maxRetryDelayMs,
						shouldRetryResponse: isRetryableInteractionResponse,
						fetch: options.fetch,
						timeout: false,
					});
				} finally {
					clearWatchdog?.();
				}
				if (response.ok) break;
				const bodyText = await response.text().catch(() => "");
				const error = parseInteractionsErrorBody(bodyText);
				const delayMs = PERMISSION_PROPAGATION_RETRY_DELAYS_MS[propagationRetry];
				if (
					response.status === 403 &&
					delayMs !== undefined &&
					PERMISSION_PROPAGATION_PATTERN.test(error?.message ?? bodyText)
				) {
					notifyProviderRetry(options, model, {
						attempt: propagationRetry + 1,
						maxAttempts: PERMISSION_PROPAGATION_RETRY_DELAYS_MS.length + 1,
						status: response.status,
						reason: error?.message ?? "permission propagation pending",
						delayMs,
					});
					await waitForRetry(options.providerRetryWait, delayMs, options.signal);
					continue;
				}
				transportOwnedStatus = AIError.isTransientStatus(response.status);
				transportRetriedStatus = response.status === 503 || response.status === 504;
				throw await interactionRefusal(response, bodyText, model.id);
			}
			await notifyProviderResponse(options, response, model, response.headers.get("x-goog-request-id"));
			if (!response.body) {
				throw new AIError.ProviderResponseError("Gemini API returned an empty response body", {
					provider: model.provider,
					kind: "empty-body",
				});
			}
			stream.push({ type: "start", partial: output });

			const onSseEvent = options.onSseEvent;
			const sseObserver: SseEventObserver | undefined = onSseEvent
				? event => onSseEvent(rawSseEvent(event), model)
				: undefined;
			const folder = new InteractionStepFolder(output, stream, () => {
				firstTokenTime ??= performance.now();
			});
			for await (const event of readSseJson<InteractionEvent>(response.body, options.signal, sseObserver)) {
				folder.handle(event, model);
			}
			folder.closeAll();
			if (options.signal?.aborted) throw new AIError.AbortError();
			const status = folder.completedStatus;
			if (status === undefined) {
				throw new AIError.ProviderResponseError(
					"Gemini stream ended before terminal completion event (interaction.completed)",
					{ provider: model.provider, kind: "incomplete-stream" },
				);
			}
			output.stopReason = mapStatus(status, output);
			if (output.stopReason === "error") {
				throw interactionStatusError(status, folder.completedErrors, model.provider);
			}
			output.duration = performance.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			const reason =
				output.stopReason === "length" ? "length" : output.stopReason === "toolUse" ? "toolUse" : "stop";
			stream.push({ type: "done", reason, message: output });
			stream.end();
		} catch (error) {
			for (const block of output.content) {
				if (block.type === "toolCall") clearStreamingPartialJson(block);
			}
			const result = await AIError.finalize(error, {
				api: model.api,
				provider: model.provider,
				model: model.id,
				signal: options.signal,
				rawRequestDump,
			});
			applyFinalizeResult(output, result);
			output.duration = performance.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			// The transport already spent its retries on this status; a replay would multiply them.
			if (transportOwnedStatus) transportExhaustedMessages.add(output);
			// A 503/504 already cost TRANSIENT_MAX_ATTEMPTS charged requests: no layer above may replay the turn.
			if (transportRetriedStatus) output.errorId = AIError.addFlag(output.errorId, AIError.Flag.RetriesExhausted);
			stream.push({ type: "error", reason: result.stopReason, error: output });
			stream.end();
		}
	})();
	return stream;
};

/**
 * Stream one Gemini Interactions turn. Empty completions and transient
 * failures before any output are replayed once more; nothing that already
 * streamed is ever duplicated.
 */
export const streamGoogleInteractions: StreamFunction<"google-interactions"> = (model, context, options) =>
	withReplaySafeStreamRetry(model, context, options, streamGoogleInteractionsOnce, {
		retryEmptyCompletion: true,
		retryProviderErrors: true,
		maxProviderErrorRetries: 1,
	});
