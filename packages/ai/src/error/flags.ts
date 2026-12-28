import { STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { isTransientErrnoCode, isUnexpectedSocketCloseMessage } from "@oh-my-pi/pi-utils/fetch-retry";
import type { Api, AssistantMessage, Usage } from "../types";
import { AwsCredentialsError } from "./aws";
import {
	AnthropicConnectionError,
	AnthropicConnectionTimeoutError,
	ProviderHttpError,
	STREAM_ENVELOPE_ERROR_PREFIX,
} from "./classes";
import {
	is402BillingCapBody,
	isAccountScopedCapText,
	isDashScopeTokenLimitText,
	isOpaqueStatusBody,
	isUsageLimitStatus,
	matchesUsageLimitText,
	parseJsonBody,
	parseRateLimitReason,
} from "./rate-limit";

export const Flag = {
	Class: 0x1000,
	ThinkingLoop: 0x0001_0000,
	Transient: 0x0002_0000,
	Timeout: 0x0004_0000,
	UsageLimit: 0x0008_0000,
	StaleResponsesItem: 0x0010_0000,
	MalformedFunctionCall: 0x0020_0000,
	ProviderFinishError: 0x0040_0000,
	EmptyResponse: 0x0000_2000,
	ContentBlocked: 0x0000_8000,
	/** Account-scoped provider policy denial that may succeed with another credential. */
	AccountPolicy: 0x0000_4000,
	ContextOverflow: 0x0080_0000,
	AuthFailed: 0x0100_0000,
	SilentAbort: 0x0200_0000,
	UserInterrupt: 0x0400_0000,
	Abort: 0x0800_0000,
	/** Strict-tool rejection (400): grammar too large, schema too complex, or structured outputs unsupported by the model/endpoint. */
	Grammar: 0x1000_0000,
	/** Anthropic model/account does not support fast mode / the `speed` parameter. */
	FastModeUnsupported: 0x2000_0000,
	/** OAuth refresh failed definitively — the stored grant is dead, re-login required. */
	OAuthExpiry: 0x4000_0000,
	/**
	 * An Anthropic-compatible endpoint rejected the `cache_control` field with a
	 * 400, so prompt-cache breakpoints must be dropped for it.
	 *
	 * Every bit from {@link Flag.Class} up is already taken, so this claims a low
	 * bit instead. Those belong to the raw-status lane — an unclassified id is an
	 * HTTP status (100-599, see `statusFromId`) — and 0x800 is 2048, above every
	 * status value, so no raw status id can set it.
	 */
	CacheControlUnsupported: 0x0000_0800,
	/**
	 * No layer may replay this transient failure on the same model: the transport
	 * already spent its own retry budget on the status (e.g. 503 backed off twice),
	 * or the server answered `x-should-retry: false`. Turn recovery still walks the
	 * fallback chain. A low bit like {@link Flag.CacheControlUnsupported}: 0x400 is
	 * 1024, above every HTTP status.
	 */
	RetriesExhausted: 0x0000_0400,
	/** HTTP 413 byte/media rejection — token compaction cannot shrink bytes or media budgets (#9235). */
	PayloadRejected: 0x8000_0000,
} as const;

export type Flag = (typeof Flag)[keyof typeof Flag];

const KIND_MASK =
	Flag.ThinkingLoop |
	Flag.Transient |
	Flag.Timeout |
	Flag.UsageLimit |
	Flag.StaleResponsesItem |
	Flag.MalformedFunctionCall |
	Flag.ProviderFinishError |
	Flag.EmptyResponse |
	Flag.ContentBlocked |
	Flag.AccountPolicy |
	Flag.ContextOverflow |
	Flag.AuthFailed |
	Flag.PayloadRejected |
	Flag.SilentAbort |
	Flag.UserInterrupt |
	Flag.Abort |
	Flag.Grammar |
	Flag.FastModeUnsupported |
	Flag.CacheControlUnsupported |
	Flag.RetriesExhausted |
	Flag.OAuthExpiry;

const RETRIABLE_KINDS =
	Flag.Transient |
	Flag.UsageLimit |
	Flag.ThinkingLoop |
	Flag.StaleResponsesItem |
	Flag.ProviderFinishError |
	Flag.EmptyResponse;

const CONTEXT_OVERFLOW_EVIDENCE_PATTERNS = [
	/prompt is too long/i, // Anthropic
	/input is too long for requested model/i, // Amazon Bedrock
	/exceeds the context window/i, // OpenAI (Completions & Responses API)
	/input token count.*exceeds the maximum/i, // Google (Gemini)
	/maximum prompt length is \d+/i, // xAI (Grok)
	/reduce the length of the messages/i, // Groq
	/maximum context length is \d+ tokens/i, // OpenRouter (all backends)
	/exceeds the available context size/i, // llama.cpp server
	/\bprompt\s*\(\s*\d+\s+tokens\s*\)\s*\+\s*max\s+tokens\s*\(\s*\d+\s*\)\s+exceeds\s+the\s+context\s*\(\s*\d+\s*\)/i, // Strata server
	/\bprompt\s*\(\s*\d+\s+tokens\s*\)\s+leaves\s+no\s+room\s+to\s+answer\s+in\s+the\s+context\s*\(\s*\d+\s*\)/i, // Strata server
	/requested tokens?.*exceed.*context (window|length|size)/i, // llama.cpp / OpenAI-compatible local servers
	/context (window|length|size).*(exceeded|overflow|too small)/i, // Generic local server variants
	/(prompt|input).*(too long|too large).*(context|n_ctx)/i, // llama.cpp phrasing variants
	/requested tokens?.*(exceeds?|greater than).*(n_ctx|context)/i, // llama.cpp n_ctx variants
	/greater than the context length/i, // LM Studio
	/context window exceeds limit/i, // MiniMax
	/exceeded model token limit/i, // Kimi For Coding
	/context[_ ]length[_ ]exceeded/i, // Generic fallback
	/too many tokens/i, // Generic fallback
	/token limit exceeded/i, // Generic fallback
	/request_too_large[^\n]*\btokens?\b/i,
	/\btokens?\b[^\n]*request_too_large/i,
	/model_context_window_exceeded/i, // z.ai non-standard finish_reason surfaced as error text
	/prompt filled the context window/i, // Ollama OpenAI-compatible empty length completion
	/exceeds the limit of \d+ tokens?\b/i,
	/chat history exceeds the \d+-message limit/i, // Provider message-count cap
] as const;
// Numeric limit pattern — also matches media budgets, so must never veto a payload flag (#9235).
const GENERIC_LIMIT_OVERFLOW_PATTERN = /exceeds the limit of \d+/i;
const OVERFLOW_PATTERNS = [...CONTEXT_OVERFLOW_EVIDENCE_PATTERNS, GENERIC_LIMIT_OVERFLOW_PATTERN];
/** Provider error codes (`error.code` / `error.type`) that name a context-window overflow. An overflow the code names needs no message match. */
const CONTEXT_OVERFLOW_CODE_PATTERN =
	/^(?:context_length_exceeded|context_window_exceeded|model_context_window_exceeded)$/;

/**
 * A gateway's generic 400 for a request body over its byte cap, with no token count (#22302).
 * Overflow, not PayloadRejected: the cap can fire below the occupancy ceiling payload arbitration uses.
 */
const REQUEST_BODY_READ_FAILURE_PATTERN = /\bread body failed\b/i;

/** Token-context evidence only — excludes GENERIC_LIMIT_OVERFLOW_PATTERN which media budgets also match (#9235). */
function hasTokenContextOverflowEvidence(text: string): boolean {
	return CONTEXT_OVERFLOW_EVIDENCE_PATTERNS.some(p => p.test(text));
}

/** Checks every cause-chain link's message and code; a wrapper whose nested 413 names the token budget stays overflow-only (#9235). */
function hasCauseTokenContextOverflowEvidence(error: unknown): boolean {
	const seen = new Set<object>();
	let link: unknown = error;
	while (link !== undefined && link !== null) {
		if (typeof link !== "object") {
			if (typeof link === "string" && hasTokenContextOverflowEvidence(link)) return true;
			break;
		}
		if (seen.has(link)) break;
		seen.add(link);
		if ("message" in link) {
			const message: unknown = link.message;
			if (typeof message === "string" && hasTokenContextOverflowEvidence(message)) return true;
		}
		if ("code" in link && typeof link.code === "string" && CONTEXT_OVERFLOW_CODE_PATTERN.test(link.code)) return true;
		if ("cause" in link) {
			link = link.cause;
			continue;
		}
		break;
	}
	return false;
}

const OVERFLOW_NO_BODY_PATTERN = /\b4(00|13)\s*(status code)?\s*\(no body\)/i;
// Bare `413 (no body)` deliberately dual-flagged; maintenance arbitrates against local headroom (#9235).
const PAYLOAD_REJECTION_PATTERNS = [
	/\b413\s*(?:status code\s*)?\(no body\)/i,
	/\b413\b[^.\n]{0,120}\b(?:request|payload|entity|body)\b[^.\n]{0,60}\b(?:exceed|too large|limit)/i,
	/request_too_large/i,
	/(?:payload|entity) too large/i,
	/request exceeds the maximum (?:size|number of bytes)/i,
	// Vertex AI's 30 MB request cap, a 400 also relayed by gateways routing there (OpenRouter's Muse and Claude):
	// "The message size (30037042 bytes) exceeds 30.000MB limit."
	/\bmessage size \(\d+ bytes\) exceeds [\d.]+\s*MB limit/i,
] as const;

function matchesPayloadRejectionText(text: string): boolean {
	if (!PAYLOAD_REJECTION_PATTERNS.some(p => p.test(text))) return false;
	// Token-context evidence vetoes; only token wording counts — generic numeric limits also match media budgets.
	if (hasTokenContextOverflowEvidence(text)) return false;
	return true;
}

const TIMEOUT_PATTERN = /\b(?:operation\s+)?timed?\s*out\b|\btimeout\b|\bstream stall(?:ed|s|ing)?\b/i;
const TRANSIENT_ENVELOPE_PATTERN = /anthropic stream envelope error:/i;
const TRANSIENT_ENVELOPE_TRUNCATION_PATTERN = /before message_(?:start|delta|stop)/i;
export const STREAM_READ_ERROR_PATTERN = /stream[_ -]?read[_ -]?error/i;
/** Python h2/httpx diagnostics forwarded through provider or proxy error events. */
export const PYTHON_HTTP2_STREAM_RESET_PATTERN = /<StreamReset stream_id:\d+, error_code:(?:2|7), remote_reset:True>/;
/** Python h11/httpx EOF while reading an HTTP/1.1 chunked response body. */
export const PYTHON_HTTP_INCOMPLETE_CHUNK_PATTERN =
	/peer closed connection without sending complete message body \(incomplete chunked read\)/;
/** reqwest body-frame failures forwarded by the Codex HTTP proxy. */
export const CODEX_HTTP_BODY_READ_ERROR_PATTERN = /\btransport error reading codex response body\b/i;

const RESPONSES_REQUEST_BODY_READ_TIMEOUT_PATTERN = /\btimed out reading request body\b/i;

/** Exact HTTP request-body-read timeout diagnostic. */
export function isRequestBodyReadTimeout(status: number | undefined, message: string | undefined): boolean {
	return status === 408 && RESPONSES_REQUEST_BODY_READ_TIMEOUT_PATTERN.test(message ?? "");
}

/** Exact pre-output Responses 408 that needs a changed-request recovery path. */
export function isResponsesRequestBodyReadTimeout(message: {
	api?: Api;
	errorStatus?: number;
	errorMessage?: string;
	requestBodyReadTimeoutFullReplay?: boolean;
}): boolean {
	return (
		message.api === "openai-responses" &&
		message.requestBodyReadTimeoutFullReplay === true &&
		isRequestBodyReadTimeout(message.errorStatus, message.errorMessage)
	);
}

/**
 * Codex code for the experimental native turn lane refusing a mid-response
 * `response.steer`; the server then drops the in-flight response and closes
 * the socket.
 */
export const CODEX_NATIVE_LANE_STEER_REJECTED_CODE = "unsupported_native_inflight_message";

/**
 * A Codex turn the native turn lane dropped because omp steered it. The
 * rejection answers our own `response.steer`, not the model's health: the
 * provider stops steering the session, so the same model replays cleanly.
 */
export function isCodexSteerRejection(message: { api?: Api; errorMessage?: string }): boolean {
	return (
		message.api === "openai-codex-responses" &&
		message.errorMessage?.includes(`code=${CODEX_NATIVE_LANE_STEER_REJECTED_CODE}`) === true
	);
}

/**
 * Transport-failure wording that marks an error transient. Covers
 * diagnostics forwarded verbatim by gateways/proxies in other runtimes, e.g.
 * undici's "other side closed" and Go's `net.ErrClosed` ("use of closed
 * network connection", #15385). Also covers OMP's own network-failure
 * sentences from `networkFailureMessage` (offline / unreachable / refused /
 * TLS), which must stay at least as retryable as the bare `Connection error.`
 * text they replaced.
 */
export const TRANSIENT_TRANSPORT_PATTERN =
	/\b(?:no[_ -]?capacity|(?:high|peak)[ _-]?demand|(?:at|over|insufficient)[ _-]?capacity|capacity[ _-]?(?:exceeded|exhausted)|peak[ _-]?load)\b|overloaded|provider.?returned.?error|rate.?limit|too many requests|auth-gateway\s+5\d{2}(?=[:\s]|$)|\b(?:429|500|502|503|504|520|521|522|523|524)\b|service.?unavailable|temporar(?:y|ily)[ _-]?unavailable|server.?error|internal.?error|retry your request|network.?error|connection.?error|connection.?refused|connection.?reset|unable.?to.?connect\.\s*is the computer able to access the url\?|other side closed|use of closed network connection|fetch failed|upstream.?connect|upstream.?request.?failed|reset before headers|socket hang up|timed? out|timeout|terminated|retry delay|stream stall|no error details in response|HTTP2(?:StreamReset|RefusedStream|EnhanceYourCalm)|nghttp2_(?:internal_error|refused_stream)|stream closed with error code nghttp2_(?:internal_error|refused_stream)|\bE(?:PROTO|TIMEOUT|TIMEDOUT|NOTFOUND|NETUNREACH|HOSTUNREACH|AI_AGAIN|CONNABORTED|CONNREFUSED|CONNRESET|PIPE)\b|\bUND_ERR_(?:BODY_TIMEOUT|CLOSED|CONNECT_TIMEOUT|HEADERS_TIMEOUT|SOCKET)\b|\bFailedToOpenSocket\b|no internet connection|couldn.?t reach|couldn.?t connect to|tls certificate verification failed|tls handshake (?:failed|timed? ?out|error)|malformed.?function.?call/i;
const AUTH_FAILURE_PATTERN =
	/\b(?:401|403|unauthorized|forbidden|authentication|auth[_ ]?unavailable|no auth available|(?:invalid|no)[_ ]?api[_ ]?key)\b/i;
const MALFORMED_FUNCTION_CALL_PATTERN =
	/\b(?:malformed[_. ]?(?:(?:function|tool)[_. ]?call|response)|unexpected[_. ]?tool[_. ]?call)\b/i;
const PROVIDER_FINISH_ERROR_PATTERN = /\bProvider (?:returned error finish_reason|finish_reason:\s*error)\b/i;
const EMPTY_RESPONSE_PATTERN = /\bthought-only response without final output\b/i;
/** Gemini's MALFORMED_RESPONSE finish is a backend fault: the same request can succeed. Kept narrow so
 *  other "malformed response" errors (e.g. an image API's) stay terminal. */
export const MALFORMED_RESPONSE_FINISH_PATTERN = /\bfinish reason:\s*MALFORMED_RESPONSE\b/i;
const CONTENT_FILTER_PATTERN = /\b(?:incomplete:\s*)?content_filter\b/i;
/** OpenAI's verdict on the prompt itself: every credential, transport and replay is refused alike. */
const PROMPT_POLICY_REFUSAL_PATTERN = /\byour prompt was flagged as potentially violating our usage policy\b/i;
const ACCOUNT_POLICY_PATTERN = /\bcyber_policy\b|trusted access for cyber/i;
/**
 * A refusal of an account without an eligible Google AI plan: Gemini's own
 * "Using your Google AI plan in third-party apps requires an active Google AI
 * Pro or Google AI Ultra subscription", and the copy `google-interactions`
 * gives every plan-eligibility 403. Another signed-in account may hold a plan,
 * so the credential is parked rather than invalidated.
 */
const GOOGLE_AI_PLAN_REQUIRED_PATTERN = /\brequires an active Google AI\b[^\n]{0,60}\bsubscription\b/i;

/**
 * Google AI Studio's device-verification gate on a Gemini account: "Your
 * account must be verified before it can continue using the Gemini API. Verify
 * your account at https://aistudio.google.com/verify-account." The sign-in is
 * valid and only the user can clear the gate, so the credential is parked like
 * a plan refusal rather than invalidated.
 */
const GEMINI_VERIFICATION_REQUIRED_PATTERN = /\bmust be verified before it can continue using the Gemini API\b/i;

/** Whether Gemini refused the account until the user completes Google AI Studio verification. */
export function isGeminiVerificationRequiredText(text: string): boolean {
	return GEMINI_VERIFICATION_REQUIRED_PATTERN.test(text);
}

export const ANTHROPIC_ACCOUNT_POLICY_PATTERN =
	/\b(?:oauth_not_allowed_for_organization|permission_error)\b|\bOAuth authentication is currently not allowed for this organization\b/i;

/** Whether an error message represents an Anthropic account-scoped permission/policy denial. */
export function isAnthropicAccountPolicyText(text: string, provider?: string, statusArg?: number): boolean {
	if (provider !== undefined && provider !== "anthropic") return false;
	const statusCandidate = statusArg ?? (text ? status({ message: text }) : undefined);
	if (statusCandidate !== undefined && statusCandidate !== 403) return false;
	return ANTHROPIC_ACCOUNT_POLICY_PATTERN.test(text);
}

const IMMUTABLE_LATEST_THINKING_PATTERN =
	/messages\.\d+\.content\.\d+.*\b(?:thinking|redacted_thinking)\b.*\blatest assistant message cannot be modified\b/is;

/**
 * Anthropic's rejection of a replayed latest assistant turn whose `thinking` or
 * `redacted_thinking` blocks no longer verify. Resending the same turn fails the
 * same way; only a request that changes that turn's reasoning can succeed.
 */
export function isImmutableLatestThinkingText(text: string): boolean {
	return IMMUTABLE_LATEST_THINKING_PATTERN.test(text);
}

/** Rejections of a replayed thinking block's signature: Anthropic's and compatible proxies' wording. */
export const INVALID_THINKING_SIGNATURE_PATTERN = /invalid\s+`?signature`?\s+in\s+`?thinking`?(?:\s+block)?/i;
const THINKING_PREFIX_BINDING_PATTERN =
	/(?:bound to a different conversation|block_binding\.prefix_mismatch_behavior|prefix_mismatch_behavior)/i;
/** Server-compaction error codes, which are never thinking-signature rejections. */
export const COMPACTION_ERROR_PATTERN = /\bcompaction_[a-z_]+\b/i;

/** Detects the preserved-thinking error caused by rewriting a signed block's conversation prefix. */
export function isThinkingPrefixBindingError(message: string): boolean {
	return (
		!COMPACTION_ERROR_PATTERN.test(message) &&
		INVALID_THINKING_SIGNATURE_PATTERN.test(message) &&
		THINKING_PREFIX_BINDING_PATTERN.test(message)
	);
}

const COMPACTION_CONTENT_MISMATCH_PATTERN = /\bcompaction_content_mismatch\b/i;

/**
 * An Anthropic 400 rejecting replayed signed content as modified: latest-turn thinking that no longer
 * verifies, or a server-compaction block (`compaction_content_mismatch`). The same request fails the
 * same way on any credential or model and whatever its length, so nothing retries, rotates, falls back
 * or compacts it (#15377). `api` is the API the request went to.
 */
export function isSignedContentRejection(
	api: Api | undefined,
	message: { readonly errorStatus?: number; readonly errorId?: number; readonly errorMessage?: string },
): boolean {
	if (api !== "anthropic-messages") return false;
	const text = message.errorMessage ?? "";
	if (message.errorStatus !== 400 && message.errorId !== 400 && !text.startsWith("400 ")) return false;
	return IMMUTABLE_LATEST_THINKING_PATTERN.test(text) || COMPACTION_CONTENT_MISMATCH_PATTERN.test(text);
}

const CODEX_CHATGPT_ACCOUNT_MODEL_POLICY_PATTERN =
	/\bThe ['"]([^'"\r\n]+)['"] model is not supported when using Codex with a ChatGPT account\./i;
const CODEX_CHATGPT_ACCOUNT_MODEL_MAX_LENGTH = 256;
const CURSOR_PLAN_POLICY_MARKER_PATTERN = /\bERROR_RATE_LIMITED_CHANGEABLE\b/i;
const CURSOR_PLAN_POLICY_PATTERN = /\bNamed models unavailable\b|\bModel unavailable on\b|\bFree plans can only use\b/i;

function isCursorPlanPolicyText(text: string): boolean {
	return CURSOR_PLAN_POLICY_MARKER_PATTERN.test(text) && CURSOR_PLAN_POLICY_PATTERN.test(text);
}

function normalizeCodexChatGPTAccountPolicyModel(modelId: string | undefined): string | undefined {
	if (typeof modelId !== "string") return undefined;
	const separator = modelId.lastIndexOf("/");
	const bareModelId = (separator === -1 ? modelId : modelId.slice(separator + 1)).trim().toLowerCase();
	if (!bareModelId || bareModelId.length > CODEX_CHATGPT_ACCOUNT_MODEL_MAX_LENGTH || bareModelId.includes("\0")) {
		return undefined;
	}
	return bareModelId;
}

function codexChatGPTAccountPolicyModelFromText(text: string): string | undefined {
	const modelId = CODEX_CHATGPT_ACCOUNT_MODEL_POLICY_PATTERN.exec(text)?.[1]?.trim();
	return normalizeCodexChatGPTAccountPolicyModel(modelId) === undefined ? undefined : modelId;
}

function isCodexChatGPTAccountPolicyText(
	text: string,
	provider: string | undefined,
	modelId: string | undefined,
): boolean {
	if (provider !== "openai-codex") return false;
	const deniedModel = codexChatGPTAccountPolicyModelFromText(text);
	const deniedIdentity = normalizeCodexChatGPTAccountPolicyModel(deniedModel);
	const requestedIdentity = normalizeCodexChatGPTAccountPolicyModel(modelId);
	return deniedIdentity !== undefined && deniedIdentity === requestedIdentity;
}
const STALE_RESPONSE_ITEM_PATTERNS = [/\bItem with id ['"][^'"]+['"] not found\.?/i, /previous[ _]?response/i] as const;
const STALE_RESPONSE_ITEM_DETAIL_PATTERN = /not[ _]?found|invalid|expired|stale|zero[ _-]?data[ _-]?retention/i;
/**
 * Local llama.cpp / Ollama deterministic tool-call argument JSON parse failure.
 * The model emitted invalid JSON in a tool call and the server returned HTTP 500
 * with this exact text — replaying the same prompt yields the same malformed
 * output, so callers strip {@link Flag.Transient} when this matches.
 */
export const LLAMA_CPP_TOOL_CALL_PARSE_PATTERN =
	/failed to parse tool call arguments as json|\[json\.exception\.parse_error\.101\]/i;

// Fireworks (and other OpenAI-compat backends) can abort mid-generation with an
// HTTP 400 `invalid_request_error` whose body reports a model-side numerical
// fault: "Floating point NaN (not-a-number) is detected in generation". Despite
// the request-validation wrapper this is a decode-time logits overflow, not a
// bad request — a byte-identical replay of the same payload succeeds. The fault
// fires before any content is emitted, so retry is replay-safe. Kept narrow
// (both the NaN wording and "detected in generation") so it cannot swallow
// genuine request-validation 400s.
const GENERATION_NAN_PATTERN = /floating[ _-]?point nan\b.*\bdetected in generation/is;
// Aliyun DashScope's compatible-mode multimodal gateway intermittently fails
// perfectly valid inline image payloads with a validation-flavored 400:
// "The provided URL does not appear to be valid" or "Download multimodal file
// timed out" (InternalError.Algo.InvalidParameter). The gateway's internal
// fetch/decode of the data-URL image flakes; a byte-identical replay of the
// same payload succeeds (verified against production with the original
// failing request). Kept narrow to these two gateway phrasings so genuine
// request-validation 400s stay terminal; the retry budget bounds a truly bad
// payload to maxRetries attempts before it surfaces anyway.
export const ALIYUN_MM_GATEWAY_PATTERN = /provided url does not appear to be valid|download multimodal file timed out/i;
// Anthropic strict-tool grammar too large / schema too complex (400 invalid_request_error).
// Feature-gated deployments (Azure Foundry, Baseten, …) reject `strict: true`
// tools outright when the hosted model lacks structured outputs, e.g.
// "structured_outputs not supported" — without an invalid_request_error wrapper.
const GRAMMAR_TOO_LARGE_PATTERN = /compiled grammar/i;
const GRAMMAR_TOO_LARGE_DETAIL_PATTERN = /too large/i;
const SCHEMA_TOO_COMPLEX_PATTERN = /schema/i;
const SCHEMA_TOO_COMPLEX_DETAIL_PATTERN = /too complex/i;
const SCHEMA_COMPILE_PATTERN = /compil/i;
const INVALID_REQUEST_PATTERN = /invalid_request_error/i;
const STRUCTURED_OUTPUTS_PATTERN = /structured[_ -]?outputs?/i;
const FEATURE_NOT_SUPPORTED_PATTERN = /not (?:supported|available|enabled)|unsupported|does(?: not|n'?t) support/i;
// Claude on Vertex AI: a GCP organization policy
// (`constraints/vertexai.allowedPartnerModelFeatures`) denies the partner
// feature `structured_outputs` by default, so a request carrying `strict` tools
// fails with `400 FAILED_PRECONDITION: ... attempting to use a disallowed
// feature structured_outputs for Partner model ...`. The wording is a denial,
// not "unsupported", so it never reaches FEATURE_NOT_SUPPORTED_PATTERN. Anchored
// on the adjacent `disallowed feature structured_outputs` phrase so a 400 that
// only mentions both words apart stays terminal.
const VERTEX_STRUCTURED_OUTPUTS_POLICY_PATTERN = /\bdisallowed feature\s+structured[_ -]?outputs?\b/i;
const ANTHROPIC_STRICT_FIELD_PATTERN = /\btools\.\d+\.custom\.strict\b/i;
const EXTRA_INPUTS_NOT_PERMITTED_PATTERN = /extra inputs? (?:are|is) not permitted/i;
// Upstream strict-schema validation surfaced through a translating gateway.
// Vercel AI Gateway serves non-Anthropic upstreams on its Anthropic
// `/v1/messages` route and applies Anthropic's `strict: true` to an OpenAI
// function tool. OpenAI strict mode additionally demands every `properties`
// key in `required`, which Anthropic's strict subset does not, so a
// legally-optional parameter is rejected only after translation and the sole
// recovery is dropping `strict`. Mirrors the phrasings
// `shouldRetryWithoutStrictTools` already recognizes on the OpenAI-family path.
const STRICT_TOOL_SCHEMA_REJECTION_PATTERN = /invalid schema for function|invalid tool parameters schema/i;
// Anthropic fast-mode unsupported: 400 rejecting `speed`, or 429 rate_limit_error
// because the account lacks the extra-usage entitlement fast mode requires.
const FAST_MODE_SPEED_PARAM_PATTERN = /\bspeed\b/i;
const FAST_MODE_NOT_SUPPORTED_PATTERN = /not support/i;
const FAST_MODE_RATE_LIMIT_PATTERN = /rate_limit_error/i;
const FAST_MODE_ENTITLEMENT_PATTERN = /fast mode/i;
// Anthropic-compatible proxies that do not implement prompt caching reject the
// `cache_control` field itself with a 400 naming it. Requires rejection wording
// so a 400 that merely mentions the field for another reason stays terminal.
//
// The trigger is deliberately a bare mention. Whether such a 400 refused the
// field or one option *under* it — `ttl`, `scope` — is not decidable from the
// message. The forward direction is: punctuation between the field and a
// following member proves the member is the next token, for any joiner, without
// enumerating them. The backward direction is not, and it is where four rounds
// of this rule died. Prose subordinates a member to the field through an
// English connective, grammar does not partition the way syntax does, and
// `unsupported content type for cache_control` is unresolvable in principle:
// `type` is both a member of `CacheControlEphemeral` and an ordinary noun, and
// the construction that clause uses is the construction a real member refusal
// uses. A rule that decides one direction and guesses the other still hands its
// caller a partition the caller cannot trust.
//
// So this predicate answers only "this 400 is about `cache_control`", and the
// retry ladder in `providers/anthropic.ts` asks the endpoint the rest. When the
// failing request carried `ttl` or `scope`, the ladder replays with every
// breakpoint intact and those options removed, and the rung that carries the
// turn names what was refused: that rung succeeding means the field is
// supported and an option was not, so short-lived caching stays on for the
// session instead of being latched off by a reading of the prose. When the
// request carried neither option a nested refusal is impossible — `type` is
// mandatory and its only legal value is constant — so the ladder starts at the
// breakpoint-free replay, which is the behavior this predicate has always had.
const CACHE_CONTROL_FIELD_PATTERN = /\bcache_control\b/i;
const CACHE_CONTROL_REJECTION_PATTERN =
	/\bunexpected\b|\bunrecognized\b|\bnot permitted\b|\bnot allowed\b|\bnot recognized\b|\bnot supported\b|\bunsupported\b|\binvalid[_ ]field\b|\bextra (?:inputs?|fields?)\b/i;
// The bare-word gate above reads prose, and `_` is a word character, so it
// misses every snake_cased error code: `\bunsupported\b` never fires on
// `unsupported_parameter`, `\bunrecognized\b` never fires on
// `unrecognized_keys`. Strict decoders and OpenAI-compatible validators report
// a refused *member* rather than a forbidden extra input, either as a negation
// (`json: unknown field "cache_control"` — Go `DisallowUnknownFields`;
// `unknown_parameter` — OpenAI-compatible error codes; `Unpermitted parameter`
// — Rails strong parameters; `is not a valid field` — hand-rolled validators)
// or as a bare adjective (`Invalid parameter: cache_control` and the
// `invalid_parameter` / `unsupported_parameter` codes — OpenAI-compatible;
// `unrecognized_keys` — a strict Zod object, which is how this repo's own
// auth-broker 400'd an extension field; `invalid_argument` — the gRPC/Connect
// canonical code; `Unknown name "cache_control": Cannot find field` —
// protojson, so every Google-gateway-fronted deployment).
//
// Both families stay anchored to a schema-member noun one joiner away, and that
// anchor is the false-positive bound: `invalid_request_error` prefixes nearly
// every Anthropic 400 and still cannot match, because `request` is not a member
// noun. `value` is absent for the same reason — a 400 refusing a cache_control
// *value* while naming no member says nothing about the field.
const CACHE_CONTROL_MEMBER_REFUSAL_PATTERN =
	/\b(?:un(?:known|permitted|supported|recognized|expected)|invalid|bad|not (?:an? )?(?:known|valid|accepted|supported|permitted|allowed|recognized))[_ -](?:field|name|param(?:eter)?|argument|key|propert(?:y|ies)|attribute|member|option|input)s?\b/i;
// Anthropic rejects a breakpoint on an empty text block with a 400 that names
// `cache_control` too. That is a content-shape fault — dropping every
// breakpoint neither fixes it nor proves the endpoint lacks prompt caching.
const CACHE_CONTROL_EMPTY_TEXT_PATTERN =
	/empty text block|text content block.*non-(?:empty|whitespace)|text.{0,40}must (?:be non-empty|not be empty)/i;
// Definitive OAuth refresh failure — the stored grant/client is dead.
const OAUTH_DEFINITIVE_FAILURE_PATTERN =
	/invalid_grant|invalid_token|unauthorized_client|\brevoked\b|refresh[\s_]?token.*expired/i;
const OAUTH_TRANSIENT_FAILURE_PATTERN =
	/timeout|network|fetch failed|EPROTO|tls handshake (?:failed|timed? ?out|error)|ECONN(?:REFUSED|RESET)|ETIMEDOUT|ETIMEOUT|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|FailedToOpenSocket|EAI_AGAIN|socket hang up|\b(?:408|425|429|5\d{2})\b|rate.?limit|too many requests|temporar|unavailable|forbidden|permission_denied|cloudflare|captcha/i;
const OAUTH_HTTP_AUTH_PATTERN = /\b401\b/;

function matchesStrictToolsRejection(message: string, errorStatus: number | undefined): boolean {
	if (errorStatus !== 400) return false;
	if (ANTHROPIC_STRICT_FIELD_PATTERN.test(message) && EXTRA_INPUTS_NOT_PERMITTED_PATTERN.test(message)) {
		return true;
	}
	if (STRUCTURED_OUTPUTS_PATTERN.test(message) && FEATURE_NOT_SUPPORTED_PATTERN.test(message)) return true;
	if (VERTEX_STRUCTURED_OUTPUTS_POLICY_PATTERN.test(message)) return true;
	if (STRICT_TOOL_SCHEMA_REJECTION_PATTERN.test(message)) return true;
	if (!INVALID_REQUEST_PATTERN.test(message)) return false;
	const grammarTooLarge = GRAMMAR_TOO_LARGE_PATTERN.test(message) && GRAMMAR_TOO_LARGE_DETAIL_PATTERN.test(message);
	const schemaTooComplex =
		SCHEMA_TOO_COMPLEX_PATTERN.test(message) &&
		SCHEMA_TOO_COMPLEX_DETAIL_PATTERN.test(message) &&
		SCHEMA_COMPILE_PATTERN.test(message);
	return grammarTooLarge || schemaTooComplex;
}

function matchesFastModeUnsupported(message: string, errorStatus: number | undefined): boolean {
	if (errorStatus !== 400 && errorStatus !== 429) return false;
	if (
		errorStatus === 400 &&
		INVALID_REQUEST_PATTERN.test(message) &&
		FAST_MODE_SPEED_PARAM_PATTERN.test(message) &&
		FAST_MODE_NOT_SUPPORTED_PATTERN.test(message)
	) {
		return true;
	}
	return (
		errorStatus === 429 && FAST_MODE_RATE_LIMIT_PATTERN.test(message) && FAST_MODE_ENTITLEMENT_PATTERN.test(message)
	);
}

function matchesCacheControlRejection(message: string, errorStatus: number | undefined): boolean {
	if (errorStatus !== 400) return false;
	if (!CACHE_CONTROL_FIELD_PATTERN.test(message)) return false;
	if (CACHE_CONTROL_EMPTY_TEXT_PATTERN.test(message)) return false;
	return CACHE_CONTROL_REJECTION_PATTERN.test(message) || CACHE_CONTROL_MEMBER_REFUSAL_PATTERN.test(message);
}

/** Whether an OAuth refresh error message means the grant is definitively dead. */
export function isOAuthExpiry(errorMessage: string): boolean {
	if (OAUTH_DEFINITIVE_FAILURE_PATTERN.test(errorMessage)) return true;
	return OAUTH_HTTP_AUTH_PATTERN.test(errorMessage) && !OAUTH_TRANSIENT_FAILURE_PATTERN.test(errorMessage);
}

const ERROR_KIND_LABELS: readonly [Flag, string][] = [
	[Flag.ThinkingLoop, "thinking-loop"],
	[Flag.Transient, "transient"],
	[Flag.Timeout, "timeout"],
	[Flag.UsageLimit, "usage-limit"],
	[Flag.StaleResponsesItem, "stale-responses-item"],
	[Flag.MalformedFunctionCall, "malformed-function-call"],
	[Flag.ProviderFinishError, "provider-finish-error"],
	[Flag.EmptyResponse, "empty-response"],
	[Flag.ContentBlocked, "content-blocked"],
	[Flag.AccountPolicy, "account-policy"],
	[Flag.ContextOverflow, "context-overflow"],
	[Flag.PayloadRejected, "payload-rejected"],
	[Flag.AuthFailed, "auth-failed"],
	[Flag.SilentAbort, "silent-abort"],
	[Flag.UserInterrupt, "user-interrupt"],
	[Flag.Abort, "abort"],
	[Flag.RetriesExhausted, "retries-exhausted"],
];

const STATUS_MESSAGE_PATTERNS = [
	/\bstatus(?:_code)?[:=]\s*(\d{3})\b/i,
	/\bstatus\s+(\d{3})\b/i,
	/\bHTTP\s+(\d{3})\b/i,
	/\bAPI error\s*\((\d{3})\)/i,
	/\b(?:error|failed)\s*[:=]?\s*(\d{3})\b/i,
	/(?:^|\s)(\d{3})\s+(?:[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)/,
] as const;

export function create(...flags: number[]): number {
	let bits = 0;
	for (const f of flags) bits |= f;
	return bits | Flag.Class;
}

export function is(id: number | undefined, flag: Flag): boolean {
	return ((id ?? 0) & flag) !== 0;
}

export function retriable(id: number | undefined, opts?: { replayUnsafe?: boolean }): boolean {
	if (is(id, Flag.ContentBlocked)) return false;
	if (is(id, Flag.PayloadRejected)) return false;
	if (is(id, Flag.RetriesExhausted)) return false;
	if (opts?.replayUnsafe) return false;
	if (is(id, Flag.MalformedFunctionCall)) return true;
	return ((id ?? 0) & RETRIABLE_KINDS) !== 0;
}

function isClassified(id: number | undefined): boolean {
	return ((id ?? 0) & Flag.Class) !== 0;
}

/** `id` with `flag` set; a raw-status id becomes a classified one carrying only `flag`. */
export function addFlag(id: number | undefined, flag: Flag): number {
	return isClassified(id) ? (id ?? 0) | flag : create(flag);
}

function statusFromId(id: number | undefined): number | undefined {
	return id && !isClassified(id) ? id : undefined;
}

export function status(error: unknown): number | undefined {
	return statusInternal(error, 0);
}

function statusInternal(error: unknown, depth: number): number | undefined {
	if (depth > 2 || error === undefined || error === null) return undefined;
	if (typeof error === "object") {
		const errObj = error as Record<string, unknown>;

		if (typeof errObj.status === "number" && errObj.status >= 100 && errObj.status <= 599) {
			return errObj.status;
		}
		if (typeof errObj.statusCode === "number" && errObj.statusCode >= 100 && errObj.statusCode <= 599) {
			return errObj.statusCode;
		}
		if (typeof errObj.errorStatus === "number" && errObj.errorStatus >= 100 && errObj.errorStatus <= 599) {
			return errObj.errorStatus;
		}
		if (typeof errObj.response === "object" && errObj.response !== null) {
			const resp = errObj.response as Record<string, unknown>;
			if (typeof resp.status === "number" && resp.status >= 100 && resp.status <= 599) {
				return resp.status;
			}
		}

		if ("cause" in errObj) {
			const nested = statusInternal(errObj.cause, depth + 1);
			if (nested !== undefined) return nested;
		}
	}

	if (error instanceof Error || (typeof error === "object" && error !== null && "message" in error)) {
		const message = (error as { message: string }).message;
		if (typeof message === "string") {
			for (const pattern of STATUS_MESSAGE_PATTERNS) {
				const match = pattern.exec(message);
				if (match) {
					const code = parseInt(match[1], 10);
					if (code >= 100 && code <= 599) return code;
				}
			}
		}
	}
	return undefined;
}

export function isStreamReadErrorText(text: string): boolean {
	return STREAM_READ_ERROR_PATTERN.test(text);
}

/** Persisted-text form of {@link isStreamEnvelopeError}: recognizes the
 *  prefix-tagged envelope diagnostic on an aborted turn's `errorMessage` /
 *  `stopDetails.explanation` so loop-level salvage can classify it after the
 *  original `Error` instance is gone. */
export function isStreamEnvelopeErrorText(text: string): boolean {
	return text.includes(STREAM_ENVELOPE_ERROR_PREFIX);
}

/** Persisted-text form of a truncated stream envelope: an
 *  `Anthropic stream envelope error:` diagnostic naming the frame the stream
 *  never reached (`before message_start|delta|stop`). Covers both a connection
 *  that dies inside an open envelope and an in-band `error` frame that a
 *  gateway or proxy substitutes for the cut, so turn recovery can classify the
 *  family by its envelope marker instead of per-gateway wording. */
export function isStreamEnvelopeTruncationText(text: string): boolean {
	return TRANSIENT_ENVELOPE_PATTERN.test(text) && TRANSIENT_ENVELOPE_TRUNCATION_PATTERN.test(text);
}

function isTransientErrorText(text: string): boolean {
	return (
		isUnexpectedSocketCloseMessage(text) ||
		isStreamReadErrorText(text) ||
		PYTHON_HTTP2_STREAM_RESET_PATTERN.test(text) ||
		PYTHON_HTTP_INCOMPLETE_CHUNK_PATTERN.test(text) ||
		isStreamEnvelopeTruncationText(text) ||
		TRANSIENT_TRANSPORT_PATTERN.test(text)
	);
}

function isTimeoutText(text: string): boolean {
	return TIMEOUT_PATTERN.test(text);
}

function isAuthFailureText(text: string): boolean {
	return AUTH_FAILURE_PATTERN.test(text);
}

function isStaleResponsesText(text: string): boolean {
	return (
		STALE_RESPONSE_ITEM_PATTERNS[0].test(text) ||
		(STALE_RESPONSE_ITEM_PATTERNS[1].test(text) && STALE_RESPONSE_ITEM_DETAIL_PATTERN.test(text))
	);
}

function isMalformedFunctionCallText(text: string): boolean {
	return MALFORMED_FUNCTION_CALL_PATTERN.test(text);
}

function isProviderFinishErrorText(text: string): boolean {
	return PROVIDER_FINISH_ERROR_PATTERN.test(text);
}

/** Whether error text (or a raw response body) carries a provider usage-policy refusal of the prompt. */
export function isPromptPolicyRefusal(text: string): boolean {
	return PROMPT_POLICY_REFUSAL_PATTERN.test(text);
}

function isContentBlockedText(text: string): boolean {
	return CONTENT_FILTER_PATTERN.test(text) || isPromptPolicyRefusal(text);
}

function matchesOverflowText(text: string): boolean {
	return OVERFLOW_PATTERNS.some(p => p.test(text)) || OVERFLOW_NO_BODY_PATTERN.test(text);
}

/**
 * Overflow evidence in error text under its HTTP status. A 429/402 is a throughput or quota
 * decision, never window excess, even when worded like one (Bedrock: "429 Too many tokens, please
 * wait…"): overflow would skip retry and the fallback chain for a compaction that cannot clear a rate cap.
 */
function isOverflowText(text: string, errorStatus: number | undefined): boolean {
	if (errorStatus === 400 && REQUEST_BODY_READ_FAILURE_PATTERN.test(text)) return true;
	return matchesOverflowText(text) && !isUsageLimitStatus(errorStatus);
}

/**
 * A 4xx the provider rejected as a deterministic client error — every 4xx
 * except 408 (Request Timeout) and 429 (Too Many Requests), the retryable
 * pair. Mirrors the 4xx policy in {@link isProviderRetryableError}: such a
 * request replays identically, so a transient signal riding on it (e.g. a
 * truncation phrase in the body) must not flip it to retryable.
 */
function isTerminalClientErrorStatus(status: number | undefined): boolean {
	return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function classifyText(
	errorMessage: string | undefined,
	errorStatus: number | undefined,
	priorTokenOverflowEvidence = false,
	api?: Api,
	provider?: string,
	modelId?: string,
): number {
	let kinds = 0;
	if (errorMessage) {
		const statusClean = errorStatus ? errorStatus : (status({ message: errorMessage }) ?? undefined);
		if (isOverflowText(errorMessage, statusClean)) kinds |= Flag.ContextOverflow;
		if (matchesPayloadRejectionText(errorMessage)) kinds |= Flag.PayloadRejected;
		if (isMalformedFunctionCallText(errorMessage)) kinds |= Flag.MalformedFunctionCall;
		if (isProviderFinishErrorText(errorMessage)) kinds |= Flag.ProviderFinishError;
		if (EMPTY_RESPONSE_PATTERN.test(errorMessage)) kinds |= Flag.EmptyResponse | Flag.Transient;
		if (MALFORMED_RESPONSE_FINISH_PATTERN.test(errorMessage)) kinds |= Flag.Transient;
		if (isContentBlockedText(errorMessage)) kinds |= Flag.ContentBlocked;

		if (
			ACCOUNT_POLICY_PATTERN.test(errorMessage) ||
			isCodexChatGPTAccountPolicyText(errorMessage, provider, modelId) ||
			(provider === "cursor" && isCursorPlanPolicyText(errorMessage))
		) {
			kinds |= Flag.AccountPolicy | Flag.ContentBlocked;
		}
		if (
			isAnthropicAccountPolicyText(errorMessage, provider, statusClean) ||
			GOOGLE_AI_PLAN_REQUIRED_PATTERN.test(errorMessage) ||
			isGeminiVerificationRequiredText(errorMessage)
		) {
			kinds |= Flag.AccountPolicy;
		}
		if (isAuthFailureText(errorMessage)) kinds |= Flag.AuthFailed;
		const cleanMessage = errorMessage;
		const isOpaque = isOpaqueStatusBody(cleanMessage);

		const isLimitStatus = isUsageLimitStatus(statusClean);
		const reason = parseRateLimitReason(cleanMessage);
		const is402BillingCap = statusClean === 402 && is402BillingCapBody(cleanMessage);
		// Concurrency caps (e.g. Vertex "Online prediction concurrent requests
		// quota exceeded") are shed-and-backoff, not credential-rotatable —
		// exclude them even when the quota-worded phrasing matches the generic
		// usage-limit text matcher, whose `quota.?exceeded` arm would otherwise
		// set Flag.UsageLimit and burn a healthy sibling credential. HTTP 402 is
		// excluded from this gate: a 402 whose body merely mentions concurrency
		// still classifies as a usage limit, mirroring isUsageLimitOutcome.
		const concurrencyExcluded = reason === "CONCURRENT_LIMIT" && statusClean !== 402;
		if (
			!concurrencyExcluded &&
			(is402BillingCap ||
				matchesUsageLimitText(cleanMessage) ||
				((statusClean === 403 || statusClean === undefined) && isAccountScopedCapText(cleanMessage)) ||
				(isLimitStatus && (isOpaque || reason === "QUOTA_EXHAUSTED")))
		) {
			kinds |= Flag.UsageLimit;
		}
		// Transport/timeout/truncation wording that rides on a terminal 4xx (e.g. a
		// "400 unexpected EOF" malformed request, or a region/entitlement denial
		// whose body carries `type=server_error`) describes a deterministic client
		// error that replays identically, so keep it terminal — the same 4xx policy
		// as isProviderRetryableError. classify() carries the outer terminal status
		// down the cause chain so a wrapped phrase (ProviderHttpError 400 → cause
		// "unexpected EOF") is caught here too.
		if (!isTerminalClientErrorStatus(statusClean)) {
			if (isTimeoutText(errorMessage)) kinds |= Flag.Transient | Flag.Timeout;
			else if (isTransientErrorText(errorMessage)) kinds |= Flag.Transient;
			// A stream truncation, transport-level stream drop, or forwarded Codex
			// HTTP body-read failure may not match TRANSIENT_TRANSPORT_PATTERN. Flag
			// it explicitly so AIError.retriable and the turn-recovery layer treat it
			// as retryable, matching the provider retry path. Separate `if` (not
			// chained onto the else-if) so a timeout whose text also reads as a
			// truncation keeps Flag.Timeout alongside Flag.Transient. The string arm
			// applies the strict STREAM_PARSE_DIAGNOSTIC_PATTERN, per the rationale
			// on isTransientStreamParseError.
			if (
				isTransientStreamParseError(errorMessage) ||
				isTransientStreamDropError(errorMessage) ||
				CODEX_HTTP_BODY_READ_ERROR_PATTERN.test(errorMessage)
			) {
				kinds |= Flag.Transient;
			}
		}
		// A concurrency cap (e.g. Vertex "Online prediction concurrent requests
		// quota exceeded") is transient — shed-and-backoff. The bare wording need
		// not match TRANSIENT_TRANSPORT_PATTERN, so flag it explicitly to keep
		// AIError.retriable from treating the temporary cap as terminal.
		if (reason === "CONCURRENT_LIMIT") kinds |= Flag.Transient;
		if ((api === "openai-responses" || api === "openai-codex-responses") && isStaleResponsesText(errorMessage)) {
			kinds |= Flag.StaleResponsesItem;
		}
		// Retryable like the provider's own classification of the code, so a
		// message reclassified from its text alone still retries.
		if (isCodexSteerRejection({ api, errorMessage })) kinds |= Flag.Transient;

		// Fireworks mid-generation NaN 400 is a model-side decode fault, not a bad
		// request; a byte-identical replay succeeds, so treat it as transient.
		if (statusClean === 400 && GENERATION_NAN_PATTERN.test(cleanMessage)) kinds |= Flag.Transient;
		// Same shape for Aliyun's multimodal gateway: a flaky 400 on valid inline
		// images — replay succeeds (see the pattern's rationale).
		if (statusClean === 400 && ALIYUN_MM_GATEWAY_PATTERN.test(cleanMessage)) kinds |= Flag.Transient;
		if (matchesStrictToolsRejection(cleanMessage, statusClean)) kinds |= Flag.Grammar;
		if (matchesFastModeUnsupported(cleanMessage, statusClean)) kinds |= Flag.FastModeUnsupported;
		if (matchesCacheControlRejection(cleanMessage, statusClean)) kinds |= Flag.CacheControlUnsupported;
	}
	// Status-only 413: infer PayloadRejected unless prior classification carries token-context evidence (#9235).
	const statusEvidence = errorStatus ?? (errorMessage ? status({ message: errorMessage }) : undefined);
	if (
		statusEvidence === 413 &&
		!priorTokenOverflowEvidence &&
		!(errorMessage && hasTokenContextOverflowEvidence(errorMessage))
	) {
		kinds |= Flag.PayloadRejected;
	}
	if (statusEvidence === 402 && (errorMessage === undefined || isOpaqueStatusBody(errorMessage))) {
		kinds |= Flag.UsageLimit;
	}
	if (kinds !== 0) return create(kinds);
	const fallbackStatus = errorStatus ?? (errorMessage ? status({ message: errorMessage }) : undefined);
	if (fallbackStatus === 401 || fallbackStatus === 403) return create(Flag.AuthFailed);
	return fallbackStatus ?? 0;
}

export function classify(error: unknown, api?: Api): number {
	let kinds = 0;
	const seen = new Set<object>();
	const causeTokenEvidence = hasCauseTokenContextOverflowEvidence(error);
	const clientAttestationDenied = isClientAttestationDenialError(error);
	let link: unknown = error;
	// A terminal 4xx on an outer link governs its own cause diagnostics: a
	// wrapped truncation or transport phrase is describing why the deterministic
	// request failed, not an independently retryable transport fault. Carry it
	// down so the terminal-4xx guard in classifyText sees it on the status-less
	// cause.
	let governingTerminalStatus: number | undefined;
	// The outermost status on the chain. A 429 never becomes governingTerminalStatus, so the
	// overflow-code guard reads this for a status-less cause: finalize puts a captured 429 on the outer link.
	let governingStatus: number | undefined;
	while (link !== undefined && link !== null) {
		if (typeof link === "object") {
			if (seen.has(link)) break;
			seen.add(link);

			if ("errorId" in link && typeof (link as { errorId: unknown }).errorId === "number") {
				kinds |= (link as { errorId: number }).errorId & KIND_MASK;
			}
			if ("code" in link && typeof link.code === "string") {
				if (ACCOUNT_POLICY_PATTERN.test(link.code)) {
					kinds |= Flag.AccountPolicy | Flag.ContentBlocked;
				} else if (ANTHROPIC_ACCOUNT_POLICY_PATTERN.test(link.code)) {
					kinds |= Flag.AccountPolicy;
				}
				if (CONTEXT_OVERFLOW_CODE_PATTERN.test(link.code) && !isUsageLimitStatus(status(link) ?? governingStatus)) {
					kinds |= Flag.ContextOverflow;
				}
				if (
					isTransientErrnoCode(link.code) &&
					!isTerminalClientErrorStatus(status(link) ?? governingTerminalStatus)
				) {
					kinds |= Flag.Transient;
				}
			}
		}

		if (link instanceof AwsCredentialsError) {
			kinds |= Flag.AuthFailed;
		} else if (link instanceof AnthropicConnectionTimeoutError) {
			kinds |= Flag.Timeout | Flag.Transient;
		} else if (link instanceof AnthropicConnectionError) {
			kinds |= Flag.Transient;
		} else if (
			typeof link === "object" &&
			"name" in link &&
			(link as { name: string }).name === "CodexWebSocketTransportError"
		) {
			kinds |= Flag.Transient;
		} else if (
			link instanceof Error &&
			link.name === "CodexProviderStreamError" &&
			"retryable" in link &&
			(link as { retryable: unknown }).retryable === true
		) {
			kinds |= Flag.Transient;
		} else if (link instanceof ProviderHttpError) {
			let linkKinds = 0;
			const { status: codeStatus, code } = link;
			if (
				code === "usage_limit_reached" ||
				(code === "insufficient_quota" && !isDashScopeTokenLimitText(link.message)) ||
				(codeStatus === 402 &&
					(is402BillingCapBody(link.message) ||
						(code !== undefined && !isOpaqueStatusBody(code) && is402BillingCapBody(code))))
			) {
				linkKinds |= Flag.UsageLimit;
			}
			if (code === "overloaded_error" || code === "rate_limit_error") {
				linkKinds |= Flag.Transient;
			}
			if (
				code === "oauth_not_allowed_for_organization" ||
				code === "permission_error" ||
				(codeStatus === 403 && ANTHROPIC_ACCOUNT_POLICY_PATTERN.test(link.message))
			) {
				linkKinds |= Flag.AccountPolicy;
			}
			if (
				(codeStatus === 401 || codeStatus === 403) &&
				!(codeStatus === 403 && parseRateLimitReason(link.message) === "CONCURRENT_LIMIT")
			) {
				linkKinds |= Flag.AuthFailed;
			} else if (codeStatus === 429) {
				if ((linkKinds & Flag.UsageLimit) === 0) {
					linkKinds |= Flag.Transient;
				}
			} else if (codeStatus >= 500) {
				linkKinds |= Flag.Transient;
			}
			kinds |= linkKinds;
		}

		let linkMessage: string | undefined;
		if (link instanceof Error) {
			linkMessage = link.message;
		} else if (typeof link === "string") {
			linkMessage = link;
		} else if (typeof link === "object") {
			if ("message" in link && typeof link.message === "string") {
				linkMessage = link.message;
			} else if ("errorMessage" in link && typeof link.errorMessage === "string") {
				linkMessage = link.errorMessage;
			}
		}

		const linkStatus = status(link);
		const textId = classifyText(linkMessage, linkStatus ?? governingTerminalStatus, causeTokenEvidence, api);
		kinds |= textId & KIND_MASK;
		if (isTerminalClientErrorStatus(linkStatus)) governingTerminalStatus = linkStatus;
		if (governingStatus === undefined) governingStatus = linkStatus;

		link = typeof link === "object" && "cause" in link ? (link as { cause: unknown }).cause : undefined;
	}

	if (clientAttestationDenied) kinds &= ~Flag.AccountPolicy;
	return kinds !== 0 ? create(kinds) : (status(error) ?? 0);
}

/**
 * Whether an error (or message string) classifies as an account usage/quota
 * limit — the persistent, credential-rotation-worthy kind. This is the public
 * accessor for {@link Flag.UsageLimit}; prefer it over re-running message
 * regexes at call sites.
 */
export function isUsageLimit(error: unknown, api?: Api): boolean {
	return is(classify(error, api), Flag.UsageLimit);
}

/** Whether an upstream rejection is an account-scoped policy denial worth retrying with a sibling credential. */
export function isAccountPolicyError(error: unknown, api?: Api): boolean {
	return is(classify(error, api), Flag.AccountPolicy);
}

/**
 * Model id from Codex's exact ChatGPT-account entitlement denial. Generic
 * unsupported-model invalid requests deliberately do not match.
 */
function codexChatGPTAccountPolicyModel(error: unknown, depth = 0): string | undefined {
	if (depth > 6) return undefined;
	if (typeof error === "string") return codexChatGPTAccountPolicyModelFromText(error);
	if (!error || typeof error !== "object") return undefined;
	const errorMessage =
		"errorMessage" in error && typeof error.errorMessage === "string" ? error.errorMessage : undefined;
	const message = "message" in error && typeof error.message === "string" ? error.message : undefined;
	const direct =
		(errorMessage ? codexChatGPTAccountPolicyModelFromText(errorMessage) : undefined) ??
		(message ? codexChatGPTAccountPolicyModelFromText(message) : undefined);
	if (direct !== undefined) return direct;
	return "cause" in error ? codexChatGPTAccountPolicyModel(error.cause, depth + 1) : undefined;
}

/** Whether the exact Codex entitlement denial applies to this provider and requested model. */
function isCodexChatGPTAccountPolicyError(error: unknown, provider: string, modelId: string | undefined): boolean {
	const deniedModel = codexChatGPTAccountPolicyModel(error);
	const deniedIdentity = normalizeCodexChatGPTAccountPolicyModel(deniedModel);
	const requestedIdentity = normalizeCodexChatGPTAccountPolicyModel(modelId);
	return provider === "openai-codex" && deniedIdentity !== undefined && deniedIdentity === requestedIdentity;
}

/** Model id from Anthropic's HTTP 404 model-not-found envelope, not a thread or endpoint failure. */
function anthropicModelNotFoundId(error: unknown, depth = 0): string | undefined {
	if (depth > 6 || !error || typeof error !== "object") return undefined;
	const message =
		"errorMessage" in error && typeof error.errorMessage === "string"
			? error.errorMessage
			: "message" in error && typeof error.message === "string"
				? error.message
				: undefined;
	if (status(error) === 404 && message !== undefined) {
		const body = parseJsonBody(message);
		if (body?.type === "error") {
			const detail = body.error;
			if (
				detail &&
				typeof detail === "object" &&
				"type" in detail &&
				detail.type === "not_found_error" &&
				"message" in detail &&
				typeof detail.message === "string" &&
				detail.message.startsWith("model: ")
			) {
				return detail.message.slice("model: ".length);
			}
		}
	}
	return "cause" in error ? anthropicModelNotFoundId(error.cause, depth + 1) : undefined;
}

/** Whether Anthropic's exact model-not-found envelope names this request's model. */
function isAnthropicModelNotFoundError(error: unknown, provider: string, modelId: string | undefined): boolean {
	return (
		provider === "anthropic" &&
		typeof modelId === "string" &&
		modelId.length > 0 &&
		anthropicModelNotFoundId(error) === modelId
	);
}

const AGY_UNKNOWN_MODEL = /^Unknown model ID: (\S+)$/;

/**
 * Model id from agy's ACP `session/set_config_option` rejection. agy builds
 * its `model` roster per signed-in account, so a catalog model the account's
 * tier lacks fails with this exact message before any inference.
 */
function antigravityCliUnknownModelId(error: unknown, depth = 0): string | undefined {
	if (depth > 6) return undefined;
	if (typeof error === "string") return AGY_UNKNOWN_MODEL.exec(error.trim())?.[1];
	if (!error || typeof error !== "object") return undefined;
	for (const text of [
		"errorMessage" in error ? error.errorMessage : undefined,
		"message" in error ? error.message : undefined,
	]) {
		const id = typeof text === "string" ? AGY_UNKNOWN_MODEL.exec(text.trim())?.[1] : undefined;
		if (id !== undefined) return id;
	}
	return "cause" in error ? antigravityCliUnknownModelId(error.cause, depth + 1) : undefined;
}

/** Whether agy rejected this request's model, bare or as its effort-suffixed roster value, for the signed-in account. */
function isAntigravityCliUnknownModelError(error: unknown, provider: string, modelId: string | undefined): boolean {
	if (provider !== "antigravity-cli" || !modelId) return false;
	const denied = antigravityCliUnknownModelId(error);
	if (denied === undefined || !denied.startsWith(modelId)) return false;
	const suffix = denied.slice(modelId.length);
	return suffix === "" || STANDARD_EFFORTS.some(effort => suffix === `-${effort}`);
}

// Gemini's per-user quota endpoint refuses a model the signed-in plan does not
// serve: "Model gemini-4-argon is not supported for per-user quota requests."
const PER_USER_QUOTA_MODEL_DENIAL_PATTERN = /\bModel (\S+) is not supported for per-user quota requests\b/;

/** Model id from a Gemini per-user quota model refusal. */
function perUserQuotaDeniedModelId(error: unknown, depth = 0): string | undefined {
	if (depth > 6) return undefined;
	if (typeof error === "string") return PER_USER_QUOTA_MODEL_DENIAL_PATTERN.exec(error)?.[1];
	if (!error || typeof error !== "object") return undefined;
	for (const text of [
		"errorMessage" in error ? error.errorMessage : undefined,
		"message" in error ? error.message : undefined,
	]) {
		const id = typeof text === "string" ? PER_USER_QUOTA_MODEL_DENIAL_PATTERN.exec(text)?.[1] : undefined;
		if (id !== undefined) return id;
	}
	return "cause" in error ? perUserQuotaDeniedModelId(error.cause, depth + 1) : undefined;
}

/** Whether Cursor returned a non-retryable plan entitlement denial for this account. */
function isCursorPlanAccountPolicyError(error: unknown, provider: string, depth = 0): boolean {
	if (provider !== "cursor" || depth > 6) return false;
	if (typeof error === "string") return isCursorPlanPolicyText(error);
	if (!error || typeof error !== "object") return false;
	if (
		"errorMessage" in error &&
		typeof error.errorMessage === "string" &&
		isCursorPlanPolicyText(error.errorMessage)
	) {
		return true;
	}
	if ("message" in error && typeof error.message === "string" && isCursorPlanPolicyText(error.message)) return true;
	return "cause" in error && isCursorPlanAccountPolicyError(error.cause, provider, depth + 1);
}

/**
 * Flags for a rejection that denies this credential only the requested model
 * (Codex ChatGPT-account entitlement, Cursor plan, Anthropic model-not-found
 * 404, agy `Unknown model ID`, Gemini per-user quota model refusal), or 0. A denial that names a model must match
 * `provider` and the requested `modelId`, so provider-controlled text cannot
 * block another model.
 */
export function modelEntitlementDenialKinds(error: unknown, provider: string, modelId: string | undefined): number {
	if (isCodexChatGPTAccountPolicyError(error, provider, modelId) || isCursorPlanAccountPolicyError(error, provider)) {
		return Flag.AccountPolicy | Flag.ContentBlocked;
	}
	return isAnthropicModelNotFoundError(error, provider, modelId) ||
		isAntigravityCliUnknownModelError(error, provider, modelId) ||
		(!!modelId && perUserQuotaDeniedModelId(error) === modelId)
		? Flag.AccountPolicy
		: 0;
}

/** Whether a rejection denies this credential only the requested model; see {@link modelEntitlementDenialKinds}. */
export function isModelEntitlementDenial(error: unknown, provider: string, modelId: string | undefined): boolean {
	return modelEntitlementDenialKinds(error, provider, modelId) !== 0;
}

/**
 * Whether a model-entitlement denial names a model other than this provider's
 * requested one. Such provider-controlled input must not change credential state.
 */
export function isMismatchedModelEntitlementDenial(
	error: unknown,
	provider: string,
	modelId: string | undefined,
): boolean {
	const namesModel =
		codexChatGPTAccountPolicyModel(error) !== undefined ||
		anthropicModelNotFoundId(error) !== undefined ||
		(provider === "antigravity-cli" && antigravityCliUnknownModelId(error) !== undefined) ||
		perUserQuotaDeniedModelId(error) !== undefined;
	return namesModel && !isModelEntitlementDenial(error, provider, modelId);
}

/**
 * Strict-tool rejection: grammar too large, schema too complex, or structured
 * outputs unsupported by the model/endpoint.
 * Accessor for {@link Flag.Grammar}.
 */
export function isGrammarError(error: unknown): boolean {
	return is(classify(error), Flag.Grammar);
}

/**
 * Anthropic model/account does not support fast mode / the `speed` parameter.
 * Accessor for {@link Flag.FastModeUnsupported}.
 */
export function isFastModeUnsupported(error: unknown): boolean {
	return is(classify(error), Flag.FastModeUnsupported);
}

/**
 * An Anthropic-compatible endpoint returned a 400 rejecting something about
 * `cache_control`. Whether it refused the field or one nested option is not
 * decidable here (see {@link CACHE_CONTROL_FIELD_PATTERN}); the caller's retry
 * ladder settles it by replaying.
 * Accessor for {@link Flag.CacheControlUnsupported}.
 *
 * Unlike the high-bit accessors this also requires a classified id. The flag
 * sits in the raw-status lane (see {@link Flag.CacheControlUnsupported}), and
 * while no HTTP status reaches 0x800, `is` is a bare bit test — the extra gate
 * keeps a stray non-HTTP status out of the retry path.
 */
export function isCacheControlUnsupported(error: unknown): boolean {
	const id = classify(error);
	return isClassified(id) && is(id, Flag.CacheControlUnsupported);
}

const CLINE_PASS_SURFACE_GATE_PATTERN = /only available via cline product surfaces/i;

/**
 * Cline's gateway gates some roster entries (certain free-tier models) to its
 * own product surfaces with a 403. The API key is valid — the restriction is
 * per-model client policy — so it must neither rotate sibling credentials (they
 * fail identically) nor surface as an auth failure.
 */
export function isClinePassSurfaceGateMessage(errorMessage: string | undefined): boolean {
	return errorMessage !== undefined && CLINE_PASS_SURFACE_GATE_PATTERN.test(errorMessage);
}

const OPENCODE_FREE_TIER_GATE_PATTERN = /\bfree tier can only be used from within OpenCode\b/i;

/**
 * OpenCode Zen serves its free models (`big-pickle`, `*-free`, the
 * `*-contributor-free` Muse Spark builds) only to the OpenCode app and answers
 * any other client with a 403 `FreeTierError` (#12306). The key is valid —
 * paid Zen models keep working on it — and sibling keys fail identically, so
 * the refusal must neither rotate nor block credentials.
 */
export function isOpenCodeFreeTierGateMessage(errorMessage: string | undefined): boolean {
	return errorMessage !== undefined && OPENCODE_FREE_TIER_GATE_PATTERN.test(errorMessage);
}

/**
 * omp's own copy for a provider that switched off omp's OAuth client or API
 * ("Google has turned off Gemini access for omp's sign-in right now"). The
 * outage is omp-wide, not the account's: refreshing, rotating siblings, signing
 * in again, or disabling the credential cannot help.
 */
const CLIENT_ACCESS_DISABLED_PATTERN = /\bhas turned off [^\n]{0,60}\baccess for omp's sign-in\b/i;

/** Whether `errorMessage` is a transport's client-disabled copy (see {@link CLIENT_ACCESS_DISABLED_PATTERN}). */
export function isClientAccessDisabledMessage(errorMessage: string | undefined): boolean {
	return errorMessage !== undefined && CLIENT_ACCESS_DISABLED_PATTERN.test(errorMessage);
}

export const MUSE_CODE_CLIENT_ATTESTATION_DENIED_CODE = "client_attestation_denied";

const CLIENT_ATTESTATION_DENIED_MESSAGE_PATTERN =
	/(?:^|[\s({,])(?:code|param)=client_attestation_denied\b|"(?:code|param)"\s*:\s*"client_attestation_denied"|(?:^|\n|\b403\s+)(?:Error Code\s+)?client_attestation_denied:/;

function isClientAttestationDenialRecord(record: Record<string, unknown>): boolean {
	if (record.code === MUSE_CODE_CLIENT_ATTESTATION_DENIED_CODE) return true;
	if (record.param === MUSE_CODE_CLIENT_ATTESTATION_DENIED_CODE) return true;
	const nested = record.error;
	return (
		typeof nested === "object" &&
		nested !== null &&
		((nested as Record<string, unknown>).code === MUSE_CODE_CLIENT_ATTESTATION_DENIED_CODE ||
			(nested as Record<string, unknown>).param === MUSE_CODE_CLIENT_ATTESTATION_DENIED_CODE)
	);
}

/**
 * Whether `errorMessage` (under optional HTTP `errorStatus`) is Muse Code's
 * `client_attestation_denied` refusal. That 403 rejects the request itself
 * (e.g. a reserved tool name or non-Muse client), not the credential, so
 * sibling accounts fail identically and must not be rotated or blocked.
 */
export function isClientAttestationDenialMessage(errorMessage: string | undefined, errorStatus?: number): boolean {
	if (errorStatus !== undefined && errorStatus !== 403) return false;
	if (!errorMessage || !errorMessage.includes(MUSE_CODE_CLIENT_ATTESTATION_DENIED_CODE)) return false;
	const inferredStatus = errorStatus ?? status({ message: errorMessage });
	if (inferredStatus !== undefined && inferredStatus !== 403) return false;
	return CLIENT_ATTESTATION_DENIED_MESSAGE_PATTERN.test(errorMessage);
}

/**
 * Whether `error` (a thrown error, `OpenAIHttpError`, stream error record, or
 * bare message) is Muse Code's `client_attestation_denied` refusal. Checks
 * structured `code`/`param` fields (including a captured HTTP error payload)
 * as well as the formatted message forms.
 */
export function isClientAttestationDenialError(
	error: unknown,
	explicitStatus?: number,
	explicitMessage?: string,
	depth = 0,
): boolean {
	if (depth > 6) return false;
	const rawErrorStatus =
		explicitStatus ??
		status(error) ??
		(typeof error === "object" && error !== null && "errorStatus" in error && typeof error.errorStatus === "number"
			? error.errorStatus
			: undefined);
	if (rawErrorStatus !== undefined && rawErrorStatus !== 403) return false;

	if (typeof error === "object" && error !== null) {
		if (isClientAttestationDenialRecord(error as Record<string, unknown>)) return true;
		if ("captured" in error && typeof error.captured === "object" && error.captured !== null) {
			const captured = error.captured as { status?: unknown; bodyJson?: unknown; bodyText?: unknown };
			const capturedStatus = typeof captured.status === "number" ? captured.status : rawErrorStatus;
			if (capturedStatus !== undefined && capturedStatus !== 403) return false;
			const payload =
				typeof captured.bodyJson === "object" && captured.bodyJson !== null
					? (captured.bodyJson as Record<string, unknown>)
					: typeof captured.bodyText === "string"
						? parseJsonBody(captured.bodyText)
						: undefined;
			if (payload && isClientAttestationDenialRecord(payload)) return true;
		}
	}

	if (isClientAttestationDenialMessage(explicitMessage, rawErrorStatus)) return true;
	const classificationMessage =
		typeof error === "object" &&
		error !== null &&
		"errorClassificationMessage" in error &&
		typeof error.errorClassificationMessage === "string"
			? error.errorClassificationMessage
			: undefined;
	if (
		classificationMessage !== explicitMessage &&
		isClientAttestationDenialMessage(classificationMessage, rawErrorStatus)
	) {
		return true;
	}
	const errorMessage =
		typeof error === "string"
			? error
			: error instanceof Error
				? error.message
				: typeof error === "object" &&
					  error !== null &&
					  "errorMessage" in error &&
					  typeof error.errorMessage === "string"
					? error.errorMessage
					: undefined;
	if (
		errorMessage !== explicitMessage &&
		errorMessage !== classificationMessage &&
		isClientAttestationDenialMessage(errorMessage, rawErrorStatus)
	) {
		return true;
	}

	if (typeof error === "object" && error !== null && "cause" in error && error.cause !== undefined) {
		return isClientAttestationDenialError(error.cause, rawErrorStatus, undefined, depth + 1);
	}
	return false;
}

const GITHUB_COPILOT_POLICY_DENIAL_PATTERN = /GitHub Copilot access denied \(HTTP 403\)/;

/**
 * GitHub Copilot 403s are plan/model-policy/org denials against a valid token —
 * never a revoked credential (those arrive as 401). Wiping stored credentials
 * on them hides the whole provider from `/model` and forces a pointless
 * re-login, so credential-lifetime decisions must exempt them even though
 * they still classify as `Flag.AuthFailed` (issue #11275). Mirrors the 403
 * contract in `rewriteCopilotError` (`utils/http-inspector.ts`).
 */
export function isGitHubCopilotPolicyDenial(
	provider: string | undefined,
	status: number | undefined,
	errorMessage: string | undefined,
): boolean {
	if (provider !== "github-copilot") return false;
	if (status === 403) return true;
	return errorMessage !== undefined && GITHUB_COPILOT_POLICY_DENIAL_PATTERN.test(errorMessage);
}

export function classifyMessage(message: {
	api?: Api;
	provider?: string;
	model?: string;
	errorId?: number;
	errorMessage?: string;
	errorClassificationMessage?: string;
	errorStatus?: number;
	errorRequiresCompaction?: boolean;
}): number {
	if (message.errorRequiresCompaction === true) {
		const id = create(Flag.ContextOverflow);
		message.errorId = id;
		return id;
	}
	const existingId = message.errorId;
	const currentStatus = message.errorStatus ?? statusFromId(existingId);
	const existingOverflowOnly =
		existingId !== undefined && is(existingId, Flag.ContextOverflow) && !is(existingId, Flag.PayloadRejected);
	const classificationMessage = message.errorClassificationMessage ?? message.errorMessage;
	const textId = classifyText(
		classificationMessage,
		currentStatus,
		existingOverflowOnly,
		message.api,
		message.provider,
		message.model,
	);

	let kinds = ((existingId ?? 0) | textId) & KIND_MASK;
	if (isClientAttestationDenialMessage(classificationMessage, currentStatus)) {
		kinds &= ~Flag.AccountPolicy;
	}
	// Two-phase finalization: drop stale status-inferred payload bit when final text proves token overflow (#9235).
	if (
		currentStatus === 413 &&
		classificationMessage &&
		hasTokenContextOverflowEvidence(classificationMessage) &&
		!(textId & Flag.PayloadRejected)
	) {
		kinds &= ~Flag.PayloadRejected;
	}
	if (classificationMessage && LLAMA_CPP_TOOL_CALL_PARSE_PATTERN.test(classificationMessage)) {
		// Deterministic local-model tool-call JSON parse failure: HTTP 500 is misleading
		// because the same prompt reproduces the same malformed output, so the agent-level
		// auto-retry would loop. Strip Transient so the recovery message surfaces immediately.
		kinds &= ~Flag.Transient;
	}
	const id = kinds !== 0 ? create(kinds) : (statusFromId(textId) ?? statusFromId(existingId) ?? currentStatus ?? 0);

	message.errorId = id;
	return id;
}

export function attach<E extends object>(error: E, id: number): E {
	Object.defineProperty(error, "errorId", { value: id, enumerable: false, configurable: true });
	return error;
}

/** Overflow-classification evidence, including errors received before token usage is available. */
export interface ContextOverflowMessage extends Pick<
	AssistantMessage,
	"errorId" | "errorStatus" | "stopReason" | "errorMessage" | "errorRequiresCompaction"
> {
	readonly usage?: Pick<Usage, "input" | "cacheRead" | "cacheWrite" | "contextTokens">;
}

/**
 * Provider-reported usage proves context-window excess — authoritative, compaction-owned (#9235).
 *
 * Prefers `contextTokens` when the provider reports it: providers that run
 * several model calls per turn (Cursor's server-side tool loop) report
 * `input`/`cacheRead` summed across those calls, which can exceed the window
 * many times over while the conversation itself stays small.
 */
export function isUsageBackedContextOverflow(message: ContextOverflowMessage, contextWindow?: number): boolean {
	const usage = message.usage;
	if (!contextWindow || !usage) return false;
	const inputTokens = usage.contextTokens ?? usage.input + usage.cacheRead + usage.cacheWrite;
	return inputTokens > contextWindow;
}

/** Classify overflow from error flags, available token usage, or provider error text. */
export function isContextOverflow(message: ContextOverflowMessage, contextWindow?: number): boolean {
	if (message.stopReason === "error" && message.errorRequiresCompaction === true) return true;
	if (is(message.errorId, Flag.ContextOverflow)) return true;
	if (isUsageBackedContextOverflow(message, contextWindow)) return true;
	if (message.stopReason !== "error" || !message.errorMessage) return false;
	// The status comes from the field, a raw-status id, or the text's own code, as in classifyText.
	const errorStatus =
		message.errorStatus ?? statusFromId(message.errorId) ?? status({ message: message.errorMessage });
	return isOverflowText(message.errorMessage, errorStatus);
}

/** HTTP 413 byte/media rejection (#9235); may co-occur with {@link isContextOverflow} for bare `413 (no body)`.
 *  Callers with local headroom should skip compaction when this returns true. */
export function isPayloadRejection(message: AssistantMessage): boolean {
	if (is(message.errorId, Flag.PayloadRejected)) return true;
	const { errorMessage } = message;
	if (message.stopReason !== "error" || !errorMessage) return false;
	return matchesPayloadRejectionText(errorMessage);
}

/** Dual-flagged 413 (PayloadRejected + ContextOverflow) with no provider-reported token excess (#9235).
 *  The co-flag means a different provider's larger byte/media budget may accept the request.
 *  Usage-backed overflows are authoritative window excesses and never ambiguous. */
export function isTextAmbiguousContextOverflow(
	errorId: number,
	message: ContextOverflowMessage | undefined,
	contextWindow?: number,
): boolean {
	if (message?.errorRequiresCompaction === true) return false;
	const overflowFlagged =
		is(errorId, Flag.ContextOverflow) || (message !== undefined && isContextOverflow(message, contextWindow));
	if (!overflowFlagged) return false;
	if (!is(errorId, Flag.PayloadRejected)) return false;
	return !(message !== undefined && isUsageBackedContextOverflow(message, contextWindow));
}

export function stringify(id: number | undefined): string {
	if (!id) return "none";
	if (!isClassified(id)) return `status:${id}`;
	const labels = ERROR_KIND_LABELS.filter(([kind]) => is(id, kind)).map(([, label]) => label);
	return labels.length > 0 ? labels.join("|") : `classified:0x${id.toString(16)}`;
}

const STREAM_PARSE_TRUNCATION_PATTERN =
	/unterminated string|unexpected end of json input|unexpected end of data|unexpected eof|end of file|eof while parsing|truncated/i;
const STREAM_PARSE_DIAGNOSTIC_PATTERN =
	/(?:json parse error:\s*(?:unterminated string|unexpected end of json input|unexpected end of data|unexpected eof|end of file|eof while parsing|truncated)|json\.parse:\s*(?:unterminated string|unexpected end of data)|unexpected end of json input|unexpected eof|eof while parsing)/i;
const STREAM_EVENT_ORDER_PATTERN = /stream event order|before message_start/i;

/**
 * Transient stream corruption where the response was truncated mid-JSON.
 *
 * Strings (persisted `stopDetails.explanation`/`errorMessage` diagnostics) are matched with the
 * stricter {@link STREAM_PARSE_DIAGNOSTIC_PATTERN} — bare "truncated"/"end of file" text is too
 * low-signal to trust once detached from a live transport `Error`, which keeps the broad pattern.
 */
export function isTransientStreamParseError(error: unknown): boolean {
	if (typeof error === "string") return STREAM_PARSE_DIAGNOSTIC_PATTERN.test(error);
	return error instanceof Error && STREAM_PARSE_TRUNCATION_PATTERN.test(error.message);
}

/**
 * Transport-level stream drops: the connection or upstream stream ended before a
 * terminal event, with no JSON-parse signal and no retryable status attached.
 *
 * Distinct from {@link STREAM_PARSE_TRUNCATION_PATTERN} (mid-body JSON
 * truncation) — these name the transport itself dropping (proxy/gateway closing
 * the SSE stream, a relay's upstream HTTP/2 stream failing, socket dying before
 * the TLS handshake completes). The wording is the statusless twin of a
 * `408 stream disconnected`, which the status path already retries; an
 * identical replay recovers it, so callers under a non-terminal status treat it
 * as transient (#11805, #23444).
 */
const STREAM_DROP_PATTERN =
	/stream disconnected before completion|(?:stream|websocket) closed before response\.completed|websocket closed \((?:1001|1006|1012|1013)\)|tunnel (?:closed before the response ended|response was cut short)|stream (?:was )?interrupted|stream ended before (?:terminal (?:chunk|completion event)|message_(?:start|delta|stop))|socket disconnected before secure tls connection|\bupstream_http2_stream_error\b|upstream http\/2 stream failed/i;

/**
 * Transport stream-drop diagnostic (see {@link STREAM_DROP_PATTERN}). Unlike
 * {@link isTransientStreamParseError}, one pattern serves both the live `Error`
 * and the persisted-string forms: the phrasings are high-signal enough to trust
 * detached from a transport `Error`.
 */
export function isTransientStreamDropError(error: unknown): boolean {
	if (typeof error === "string") return STREAM_DROP_PATTERN.test(error);
	return error instanceof Error && STREAM_DROP_PATTERN.test(error.message);
}

/** Any malformed stream-envelope error (prefix-tagged or out-of-order events). */
export function isStreamEnvelopeError(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.message.includes(STREAM_ENVELOPE_ERROR_PREFIX) || STREAM_EVENT_ORDER_PATTERN.test(error.message))
	);
}

/** Stream-envelope errors safe to retry against the provider (event ordering only). */
export function isRetryableStreamEnvelopeError(error: unknown): boolean {
	return error instanceof Error && STREAM_EVENT_ORDER_PATTERN.test(error.message);
}
