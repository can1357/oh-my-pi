/**
 * Shared HTTP helpers for the auth-gateway routes.
 *
 * Centralized so we share the same JSON shape, auth check,
 * and peer-resolution logic.
 */
import { timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";
import * as os from "node:os";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getInstallId } from "@oh-my-pi/pi-utils";
import { extractClaudeMetadataSessionId } from "../providers/anthropic-identity";
import type { Api, Model, ServiceTier } from "../types";
import type { ClientUsageIdentity } from "../usage";

const JSON_HEADERS = {
	"Content-Type": "application/json",
	"X-Content-Type-Options": "nosniff",
} as const;

export function json(status: number, body: unknown, headers?: Record<string, string>): Response {
	return new Response(JSON.stringify(body) ?? "null", {
		status,
		headers: headers ? { ...JSON_HEADERS, ...headers } : JSON_HEADERS,
	});
}

const NO_STORE_JSON_HEADERS = {
	"Content-Type": "application/json; charset=utf-8",
	"Cache-Control": "no-store",
} as const;

/** Error body of the media routes (embeddings, images, rerank, speech, transcriptions, video): `{ error: { code, type, message } }`. */
export function codedErrorResponse(status: number, type: string, message: string): Response {
	return new Response(JSON.stringify({ error: { code: status, type, message } }), {
		status,
		headers: NO_STORE_JSON_HEADERS,
	});
}

/** Error body of the pi-native and SystemOne routes: `{ error: { type, message } }`. */
export function noStoreErrorResponse(status: number, type: string, message: string): Response {
	return new Response(JSON.stringify({ error: { type, message } }), { status, headers: NO_STORE_JSON_HEADERS });
}

/**
 * Reads a gateway request's JSON body, answering a client abort (before or after the read) with a 499
 * and malformed JSON with a 400, both shaped by the route's own `errorResponse` envelope.
 */
export async function readGatewayJsonBody(
	req: Request,
	signal: AbortSignal,
	errorResponse: (status: number, type: string, message: string) => Response,
): Promise<{ body: unknown } | Response> {
	if (signal.aborted) return errorResponse(499, "request_aborted", "client closed request");
	let body: unknown;
	try {
		body = await req.json();
	} catch (error) {
		if (signal.aborted) return errorResponse(499, "request_aborted", "client closed request");
		return errorResponse(400, "invalid_request_error", `Invalid JSON body: ${String(error)}`);
	}
	if (signal.aborted) return errorResponse(499, "request_aborted", "client closed request");
	return { body };
}

/** Per-request state every JSON gateway route starts from. */
export interface GatewayJsonRequest {
	startedAt: number;
	requestId: string;
	/** Mirrors the client's abort; routes hand its signal upstream. */
	controller: AbortController;
	/** The route's 499 answer for a client that went away. */
	aborted: () => Response;
	body: unknown;
}

/**
 * An `AbortController` that follows the inbound request's abort signal. Routes
 * abort it themselves when the response body is cancelled mid-stream, which
 * `req.signal` alone does not observe.
 */
export function mirrorRequestAbort(req: Request): AbortController {
	const controller = new AbortController();
	if (req.signal.aborted) {
		controller.abort(req.signal.reason);
	} else {
		req.signal.addEventListener("abort", () => controller.abort(req.signal.reason), { once: true });
	}
	return controller;
}

/**
 * Starts a JSON gateway request: stamps its start time and id, mirrors the client abort, and reads the
 * body. Resolves the error response to send instead when the client left or the JSON is malformed.
 */
export async function beginGatewayJsonRequest(
	req: Request,
	errorResponse: (status: number, type: string, message: string) => Response,
): Promise<GatewayJsonRequest | Response> {
	const startedAt = performance.now();
	const requestId = crypto.randomUUID();
	const controller = mirrorRequestAbort(req);
	const read = await readGatewayJsonBody(req, controller.signal, errorResponse);
	if (read instanceof Response) return read;
	return {
		startedAt,
		requestId,
		controller,
		aborted: () => errorResponse(499, "request_aborted", "client closed request"),
		body: read.body,
	};
}

/** OpenAI wire error body: `{ error: { message, type } }`. */
export function openAIErrorResponse(status: number, type: string, message: string): Response {
	return new Response(JSON.stringify({ error: { message, type } }), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

/** Sent only with `exposeCredentialId`; `ServedCredential` defines which credential it names. */
const CREDENTIAL_ID_HEADER = "x-omp-credential-id";

/**
 * Diagnostic response headers for translated inference requests, mirroring the
 * names existing gateway-aware clients already parse: `x-request-id` /
 * `request-id` (surfaced as `_request_id` by the OpenAI and Anthropic SDKs,
 * matches the gateway log line), LiteLLM's model-resolution and cost headers,
 * and OpenAI's `openai-processing-ms`. Model/request-id headers are always
 * present; `costUsd` — known only once a non-streaming response has settled —
 * adds the computed cost, and `startedAt` the wall time. Streaming responses
 * send headers before usage exists, so they carry only the identity headers.
 * `credentialId` is set only when the operator opted in to naming the serving
 * credential (see `ServedCredential`).
 */
export function gatewayResponseHeaders(
	model: Model<Api>,
	info: { requestId: string; costUsd?: number; startedAt?: number; credentialId?: number },
): Record<string, string> {
	const headers: Record<string, string> = {
		"x-request-id": info.requestId,
		"request-id": info.requestId,
		"x-litellm-model-id": model.id,
	};
	if (model.baseUrl) headers["x-litellm-model-api-base"] = model.baseUrl;
	if (info.costUsd !== undefined) headers["x-litellm-response-cost"] = info.costUsd.toString();
	if (info.startedAt !== undefined) {
		const elapsed = (performance.now() - info.startedAt).toFixed(0);
		headers["x-litellm-response-duration-ms"] = elapsed;
		headers["openai-processing-ms"] = elapsed;
	}
	if (info.credentialId !== undefined) headers[CREDENTIAL_ID_HEADER] = info.credentialId.toString();
	return headers;
}

/**
 * Decode each run of percent-escapes on its own, so one malformed escape
 * elsewhere in the URL cannot hide an encoded token. A run that is not valid
 * UTF-8 still has its ASCII escapes decoded.
 */
function decodeUrlLeniently(location: string): string {
	return location.replace(/(?:%[0-9A-Fa-f]{2})+/g, run => {
		try {
			return decodeURIComponent(run);
		} catch {
			return run.replace(/%([0-7][0-9A-Fa-f])/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
		}
	});
}

/** Keep configured gateway credentials out of URL and forwarded/logged request fields. */
export function hasMisplacedBearer(req: Request, url: URL, tokens: ReadonlySet<string>): boolean {
	if (tokens.size === 0) return false;
	const location = url.pathname + url.search;
	const decodedLocation = decodeUrlLeniently(location);
	const headers = req.headers;
	for (const token of tokens) {
		if (location.includes(token) || decodedLocation.includes(token)) return true;
		for (const [name, value] of headers) {
			if (
				(PASSTHROUGH_HEADER_NAMES[name] ||
					name.startsWith("x-stainless-") ||
					name.startsWith("x-omp-") ||
					name === "x-forwarded-for" ||
					name === "x-real-ip" ||
					name === "forwarded") &&
				value.includes(token)
			) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Constant-time byte comparison. Falls back to a manual XOR accumulator if
 * `node:crypto.timingSafeEqual` isn't available. Always processes every byte
 * of the longer input so length itself doesn't leak via timing.
 */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length === b.length && typeof nodeTimingSafeEqual === "function") {
		return nodeTimingSafeEqual(a, b);
	}
	const len = Math.max(a.length, b.length);
	let diff = a.length ^ b.length;
	for (let i = 0; i < len; i++) {
		// Out-of-range reads return undefined → coerce to 0 via `| 0`.
		const av = (i < a.length ? a[i] : 0) | 0;
		const bv = (i < b.length ? b[i] : 0) | 0;
		diff |= av ^ bv;
	}
	return diff === 0;
}

const TOKEN_ENCODER = new TextEncoder();

/** The token of an `Authorization: Bearer <token>` header, trimmed; `undefined` without one. */
export function readBearerToken(req: Request): string | undefined {
	const header = req.headers.get("authorization");
	if (!header) return undefined;
	const match = header.match(/^Bearer\s+(.+)$/i);
	return match ? match[1].trim() : undefined;
}

export function isAuthorized(req: Request, tokens: ReadonlySet<string>): boolean {
	if (tokens.size === 0) return true;
	const token = readBearerToken(req);
	if (token === undefined) return false;
	const presented = TOKEN_ENCODER.encode(token);
	// Iterate every allowed token regardless of early hits so the result
	// timing reflects the full set, not the position of the match.
	let ok = false;
	for (const tok of tokens) {
		const expected = TOKEN_ENCODER.encode(tok);
		if (timingSafeEqual(presented, expected)) ok = true;
	}
	return ok;
}

/**
 * Allow-list of inbound request headers that the gateway forwards to the
 * provider for gateway-token requests (`applyCallerTrust`; scoped clients'
 * are dropped). Case-insensitive; `x-stainless-` is a prefix match.
 */
const PASSTHROUGH_HEADER_NAMES: Record<string, true> = {
	"anthropic-beta": true,
	"anthropic-version": true,
	"anthropic-user-profile-id": true,
	"openai-organization": true,
	"openai-project": true,
	"openai-beta": true,
	// Codex / ChatGPT-OAuth backend headers (see @oh-my-pi/pi-catalog/wire/codex).
	// `session-id` / `thread-id` (codex-rs since 2026-05) and the underscored
	// `session_id` / `conversation_id` (older Codex clients) thread the upstream
	// session so prompt caching and per-conversation rate limiting work;
	// `chatgpt-account-id` and `originator` identify the calling account and
	// client surface.
	"chatgpt-account-id": true,
	originator: true,
	"session-id": true,
	"thread-id": true,
	session_id: true,
	conversation_id: true,
	// Vendor-neutral cache-identity headers. The gateway also reads these to
	// populate `options.promptCacheKey` (see `resolvePromptCacheKey` below)
	// so explicit client hints win over the derived fallback.
	"x-prompt-cache-key": true,
	"x-session-id": true,
	"x-conversation-id": true,
};

/**
 * Extract allow-listed passthrough headers from an inbound request. Keys are
 * lowercased; empty values are dropped. Used by `applyCallerTrust` and by the
 * Anthropic parser, whose stream encoder reads the caller's `anthropic-beta`.
 */
export function captureRequestHeaders(headers: Headers): Record<string, string> {
	const out: Record<string, string> = {};
	headers.forEach((value, key) => {
		if (!value) return;
		const lower = key.toLowerCase();
		if (PASSTHROUGH_HEADER_NAMES[lower] || lower.startsWith("x-stainless-")) {
			out[lower] = value;
		}
	});
	return out;
}

/**
 * Resolve the usage-attribution identity for an inbound gateway request.
 *
 * pi-native omp clients send `x-omp-install-id` / `x-omp-hostname` /
 * `x-omp-app` (see `providers/pi-native-client.ts`); any client may set them.
 * Requests without an install id fall back to the gateway host's identity
 * under the `gateway` app label, so unlabeled foreign-SDK traffic (llm-git,
 * openai/anthropic SDKs) still lands in per-client burn tracking instead of
 * vanishing. These headers are attribution-only — they are deliberately
 * absent from {@link captureRequestHeaders}'s allow-list and never reach the
 * upstream provider.
 */
export function resolveClientIdentity(headers: Headers): ClientUsageIdentity {
	const read = (name: string): string | undefined => {
		const value = headers.get(name)?.trim();
		return value ? value : undefined;
	};
	const installId = read("x-omp-install-id");
	const app = read("x-omp-app");
	if (!installId) {
		return { installId: getInstallId(), hostname: os.hostname(), app: app ?? "gateway" };
	}
	return { installId, hostname: read("x-omp-hostname"), app: app ?? "gateway" };
}

/**
 * Priority order for resolving a client-supplied prompt-cache identity. The
 * first non-empty value wins. When none are present, the gateway derives a
 * stable UUID from the request's stable parts.
 */
const CACHE_KEY_HEADERS: readonly string[] = [
	"x-prompt-cache-key",
	"x-claude-code-session-id",
	"x-session-affinity",
	"session-id",
	"session_id",
	"thread-id",
	"conversation_id",
	"x-session-id",
	"x-conversation-id",
];

function readBodyCacheKey(body: unknown): string | undefined {
	if (body === null || typeof body !== "object") return undefined;
	const root = body as Record<string, unknown>;
	// Explicit body fields (OpenAI Responses / Chat).
	const direct = root.prompt_cache_key;
	if (typeof direct === "string" && direct.length > 0) return direct;
	// Nested `metadata` (Codex CLI / Anthropic clients that route a session
	// identifier through the metadata bag).
	const metadata = root.metadata;
	if (metadata === null || typeof metadata !== "object") return undefined;
	const meta = metadata as Record<string, unknown>;
	for (const field of ["prompt_cache_key", "session_id", "conversation_id"] as const) {
		const v = meta[field];
		if (typeof v === "string" && v.length > 0) return v;
	}
	// Claude Code nests its session id inside the `user_id` JSON string.
	return extractClaudeMetadataSessionId(meta.user_id);
}

/**
 * Resolve a prompt-cache identity from inbound request body + headers.
 * Order of precedence (first wins):
 *   1. Body `prompt_cache_key`
 *   2. Body `metadata.{prompt_cache_key,session_id,conversation_id}`, then the
 *      `session_id` inside Claude Code's `metadata.user_id`
 *   3. Header `x-prompt-cache-key`
 *   4. Header `x-claude-code-session-id` (Claude Code), `x-session-affinity` (OpenCode)
 *   5. Header `session-id` / `session_id`, then `thread-id` / `conversation_id`
 *      (Codex CLI; codex-rs sends both, and its session id is the cache key)
 *   6. Header `x-session-id` / `x-conversation-id` (common informal)
 * OpenCode's `x-parent-session-id` is deliberately ignored: it would key every
 * subagent on its parent's conversation.
 * Returns undefined when none present; the gateway then derives a stable
 * UUID from the request's stable parts.
 */
export function resolvePromptCacheKey(body: unknown, headers?: Headers): string | undefined {
	const fromBody = readBodyCacheKey(body);
	if (fromBody) return fromBody;
	if (!headers) return undefined;
	for (const name of CACHE_KEY_HEADERS) {
		const v = headers.get(name);
		if (v && v.length > 0) return v;
	}
	return undefined;
}

/** OpenAI-wire `reasoning_effort` / `reasoning.effort` values the gateway forwards. */
export function isOpenAIReasoningEffort(value: unknown): value is Effort {
	return (
		value === "minimal" ||
		value === "low" ||
		value === "medium" ||
		value === "high" ||
		value === "xhigh" ||
		value === "max" ||
		value === "persistent"
	);
}

/** OpenAI-wire `service_tier` values the gateway forwards. */
export function isOpenAIServiceTier(value: unknown): value is ServiceTier {
	return value === "auto" || value === "default" || value === "flex" || value === "scale" || value === "priority";
}

const CORS_HEADERS: Record<string, string> = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
	"Access-Control-Allow-Headers":
		"authorization, content-type, anthropic-version, anthropic-beta, anthropic-user-profile-id, openai-organization, openai-project, x-stainless-*, x-api-key, x-stencil-speed",
	"Access-Control-Expose-Headers":
		"x-request-id, request-id, x-litellm-model-id, x-litellm-model-api-base, x-litellm-response-cost, x-litellm-response-duration-ms, openai-processing-ms, retry-after",
	"Access-Control-Max-Age": "86400",
};

/**
 * Allow browser uploads with `Content-Encoding` only on the Spotlight route.
 */
export function corsHeaders(req: Request): Record<string, string> {
	const headers = { ...CORS_HEADERS };
	if (req.method === "OPTIONS" && new URL(req.url).pathname === "/v1/spotlight") {
		headers["Access-Control-Allow-Headers"] += ", content-encoding";
	}
	return headers;
}

/**
 * Re-emit `response` with CORS headers merged. The original response body is
 * passed through unchanged. Used by the gateway wrapper so every outbound
 * format-endpoint response carries the same CORS surface as the preflight.
 * The opt-in credential header is exposed only on a response that carries it.
 */
export function withCors(response: Response, req: Request): Response {
	const headers = new Headers(response.headers);
	const cors = corsHeaders(req);
	if (headers.has(CREDENTIAL_ID_HEADER)) cors["Access-Control-Expose-Headers"] += `, ${CREDENTIAL_ID_HEADER}`;
	for (const k in cors) headers.set(k, cors[k]);
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}
