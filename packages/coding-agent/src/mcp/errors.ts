import * as AIError from "@oh-my-pi/pi-ai/error";
import { isRecord } from "@oh-my-pi/pi-utils";
import { MCPErrorCode } from "./protocol";
import type { JsonRpcError } from "./types";

/** MCP transport used by a failed operation. */
export type MCPTransportKind = "http" | "stdio" | "unknown";

/** Protocol stage at which an MCP operation failed. */
export type MCPFailureStage = "connect" | "send" | "receive" | "decode" | "protocol";

/** Stable failure classes exposed in MCP tool diagnostics. */
export type MCPFailureClass =
	| "connect"
	| "timeout"
	| "eof"
	| "reset"
	| "malformed_response"
	| "json_rpc"
	| "http_status"
	| "closed"
	| "unknown";

interface MCPTransportErrorOptions {
	transport: MCPTransportKind;
	stage: MCPFailureStage;
	failure: MCPFailureClass;
	message: string;
	/** Whether reconnecting and replaying follows the existing safe-retry policy. */
	retryable: boolean;
	/** Transport, HTTP, subprocess, or JSON-RPC error code when available. */
	code?: string | number;
	/** Bounded, credential-redacted JSON-RPC error data. */
	data?: string;
	/** Safe server trace or request identifier. */
	traceId?: string;
	rpc?: JsonRpcError;
	cause?: unknown;
	/**
	 * Server-stated wait before retrying, parsed from `Retry-After` (seconds or
	 * HTTP-date) and capped at {@link MAX_MCP_RETRY_AFTER_MS}. Present only on
	 * HTTP-status failures whose response carried the header.
	 */
	retryAfterMs?: number;
}

const MAX_MESSAGE_CHARS = 1_000;
const MAX_DATA_CHARS = 2_000;
const MAX_TRACE_ID_CHARS = 128;
const MAX_DATA_STRING_CHARS = 256;
const MAX_DATA_DEPTH = 5;
const MAX_DATA_ENTRIES = 30;
const FETCH_VERBOSE_ADVICE =
	/\s*For more information, pass `verbose: true` in the second argument to fetch\(\)\.?\s*$/i;
// Substring match, not exact: compound names (`client_secret`, `clientSecret`,
// `private_key`, `signingSecret`, `access_token`) must classify as secrets so
// their values never reach the exposed `data:` diagnostic.
const SECRET_KEY =
	/(?:authorization|bearer|cookie|secret|passw(?:or)?d|pwd|token|credential|api[-_]?key|private[-_]?key|access[-_]?key|signature)/i;
const TRACE_KEYS = /^(?:trace[-_]?id|request[-_]?id|correlation[-_]?id|traceparent)$/i;

export class MCPTransportError extends Error {
	/** Transport implementation handling the failed operation. */
	readonly transport: MCPTransportKind;
	/** Protocol stage reached before failure. */
	readonly stage: MCPFailureStage;
	/** Stable machine-readable failure classification. */
	readonly failure: MCPFailureClass;
	/** Whether reconnecting and replaying follows the existing safe-retry policy. */
	readonly retryable: boolean;
	/** Transport, HTTP, subprocess, or JSON-RPC error code when available. */
	readonly code: string | number | undefined;
	/** Bounded, credential-redacted JSON-RPC error data. */
	readonly data: string | undefined;
	/** Safe server trace or request identifier. */
	readonly traceId: string | undefined;
	/**
	 * The server's JSON-RPC error as received, for {@link createMCPJsonRpcError}
	 * failures. The MCP host forwards it to sessions unchanged: `data` drives
	 * protocol decisions (`supported` versions, required capabilities) that the
	 * redacted {@link data} string cannot.
	 */
	readonly rpc: JsonRpcError | undefined;
	/**
	 * Server-stated wait before retrying, parsed from `Retry-After` (seconds or
	 * HTTP-date) and capped at {@link MAX_MCP_RETRY_AFTER_MS}. Present only on
	 * HTTP-status failures whose response carried the header.
	 */
	readonly retryAfterMs: number | undefined;

	constructor(options: MCPTransportErrorOptions) {
		super(
			sanitizeDiagnosticText(options.message, MAX_MESSAGE_CHARS),
			options.cause === undefined ? undefined : { cause: options.cause },
		);
		this.name = "MCPTransportError";
		this.transport = options.transport;
		this.stage = options.stage;
		this.failure = options.failure;
		this.retryable = options.retryable;
		this.code = options.code;
		this.data = options.data;
		this.traceId = options.traceId;
		this.rpc = options.rpc;
		this.retryAfterMs = options.retryAfterMs;
	}
}

/** Why a stored MCP OAuth login can no longer authorize requests. */
export type MCPOAuthLoginRequiredCause =
	| { reason: "expired_without_refresh"; expires: number; missing: "refresh_token" | "token_endpoint" }
	| { reason: "refresh_rejected" };

function describeMcpOAuthLoginRequired(cause: MCPOAuthLoginRequiredCause): string {
	if (cause.reason === "refresh_rejected") {
		return "MCP OAuth login was refused by its authorization server on refresh and has been cleared; log in again";
	}
	const unrenewable =
		cause.missing === "refresh_token"
			? "holds no refresh token to renew it"
			: "cannot be refreshed: no token endpoint is known for it";
	return `MCP OAuth login expired at ${new Date(cause.expires).toISOString()} and ${unrenewable}; log in again`;
}

/**
 * A stored MCP OAuth login exists for the server but cannot authorize a request, so the server needs a new login.
 * The message names no credential id: a URL-keyed id embeds the server URL, query string included.
 */
export class MCPOAuthLoginRequiredError extends Error {
	readonly reason: MCPOAuthLoginRequiredCause["reason"];

	constructor(cause: MCPOAuthLoginRequiredCause) {
		super(describeMcpOAuthLoginRequired(cause));
		this.name = "MCPOAuthLoginRequiredError";
		this.reason = cause.reason;
		AIError.attach(this, AIError.create(AIError.Flag.AuthFailed));
	}
}
/**
 * Cap on a server-stated `Retry-After` wait the MCP reconnect path honors.
 * A longer hint still classifies the failure as retryable, but the wait is
 * clamped so one header cannot park reconnects or tool calls for hours.
 */
export const MAX_MCP_RETRY_AFTER_MS = 5 * 60_000;

/** Prevent replay once a request may have reached the server. */
export function nonRetryableMCPTransportError(error: MCPTransportError): MCPTransportError {
	if (!error.retryable) return error;
	return new MCPTransportError({
		transport: error.transport,
		stage: error.stage,
		failure: error.failure,
		message: error.message,
		retryable: false,
		code: error.code,
		data: error.data,
		traceId: error.traceId,
		rpc: error.rpc,
		retryAfterMs: error.retryAfterMs,
		cause: error,
	});
}

function errorCode(error: unknown): string | number | undefined {
	if (!isRecord(error)) return undefined;
	if (typeof error.code === "string" || typeof error.code === "number") return error.code;
	return error.cause === undefined ? undefined : errorCode(error.cause);
}

function sanitizeDiagnosticText(value: string, maxChars: number): string {
	return (
		value
			.replace(FETCH_VERBOSE_ADVICE, "")
			// A credential is token68 and never contains `"`; `Bearer name="…"` is a
			// WWW-Authenticate challenge whose params (resource_metadata, scope, error)
			// drive OAuth discovery, so leave it intact.
			.replace(/\b(Bearer|Basic)\s+(?![\w.~+/-]+\s*=\s*")[^\s,;]+/gi, "$1 [redacted]")
			.replace(/([?&](?:access[-_]?token|api[-_]?key|key|token|secret|password)=)[^&#\s]+/gi, "$1[redacted]")
			.replace(
				/((?:authorization|api[-_]?key|private[-_]?key|access[-_]?key|token|secret|passw(?:or)?d|pwd|credential)\s*[:=]\s*)[^\s,;}]+/gi,
				"$1[redacted]",
			)
			.slice(0, maxChars)
			.trim()
	);
}

function sanitizeData(value: unknown, depth: number, seen: WeakSet<object>): unknown {
	if (depth > MAX_DATA_DEPTH) return "[truncated]";
	if (typeof value === "string") return sanitizeDiagnosticText(value, MAX_DATA_STRING_CHARS);
	if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
	if (Array.isArray(value)) {
		if (seen.has(value)) return "[circular]";
		seen.add(value);
		return value.slice(0, MAX_DATA_ENTRIES).map(item => sanitizeData(item, depth + 1, seen));
	}
	if (!isRecord(value)) return String(value);
	if (seen.has(value)) return "[circular]";
	seen.add(value);
	const result: Record<string, unknown> = {};
	let count = 0;
	for (const key in value) {
		if (count++ === MAX_DATA_ENTRIES) break;
		const item = value[key];
		result[key] = SECRET_KEY.test(key) ? "[redacted]" : sanitizeData(item, depth + 1, seen);
	}
	return result;
}

function serializeData(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	try {
		const serialized = JSON.stringify(sanitizeData(value, 0, new WeakSet()));
		if (serialized.length <= MAX_DATA_CHARS) return serialized;
		let previewChars = MAX_DATA_CHARS - 64;
		for (;;) {
			const bounded = JSON.stringify({ truncated: true, preview: serialized.slice(0, previewChars) });
			if (bounded.length <= MAX_DATA_CHARS) return bounded;
			previewChars -= bounded.length - MAX_DATA_CHARS;
		}
	} catch {
		return undefined;
	}
}

function safeTraceId(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > MAX_TRACE_ID_CHARS || !/^[A-Za-z0-9._:/-]+$/.test(trimmed)) return undefined;
	return trimmed;
}

function findTraceId(value: unknown, depth = 0): string | undefined {
	if (depth > MAX_DATA_DEPTH || !isRecord(value)) return undefined;
	for (const key in value) {
		const item = value[key];
		if (TRACE_KEYS.test(key)) {
			const traceId = safeTraceId(item);
			if (traceId) return traceId;
		}
		const nested = findTraceId(item, depth + 1);
		if (nested) return nested;
	}
	return undefined;
}

/**
 * Parse a `Retry-After` header value (delay seconds or HTTP-date) into a wait
 * capped at {@link MAX_MCP_RETRY_AFTER_MS}. Returns `undefined` for a missing,
 * unparsable, or already-elapsed value.
 */
export function parseMCPRetryAfterMs(value: string | null | undefined, now = Date.now()): number | undefined {
	if (value === null || value === undefined) return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	const numeric = Number(trimmed);
	if (Number.isFinite(numeric)) {
		if (numeric <= 0) return undefined;
		return Math.min(Math.ceil(numeric * 1000), MAX_MCP_RETRY_AFTER_MS);
	}
	const targetMs = Date.parse(trimmed);
	if (Number.isNaN(targetMs)) return undefined;
	const delayMs = targetMs - now;
	if (delayMs <= 0) return undefined;
	return Math.min(Math.ceil(delayMs), MAX_MCP_RETRY_AFTER_MS);
}

/** Extract a capped `Retry-After` wait from an error's headers, when present. */
function parseMCPRetryAfterMsFromError(error: unknown): number | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const record = error as {
		headers?: unknown;
		response?: { headers?: unknown };
		cause?: unknown;
	};
	const candidates = [record.headers, record.response?.headers, record.cause];
	for (const candidate of candidates) {
		const headers = extractRetryAfterHeaders(candidate);
		if (!headers) continue;
		const delay = parseMCPRetryAfterMs(getRetryAfterHeaderValue(headers, "retry-after"));
		if (delay !== undefined) return delay;
	}
	return undefined;
}

function extractRetryAfterHeaders(value: unknown): Headers | Record<string, string | undefined> | undefined {
	if (!value) return undefined;
	if (value instanceof Headers) return value;
	if (typeof value === "object") return value as Record<string, string | undefined>;
	return undefined;
}

function getRetryAfterHeaderValue(headers: Headers | Record<string, string | undefined>, name: string): string | null {
	if (headers instanceof Headers) return headers.get(name);
	const target = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === target && typeof value === "string") return value;
	}
	return null;
}

/** Extract a safe request or trace identifier from MCP HTTP response headers. */
export function mcpTraceIdFromHeaders(headers: Headers): string | undefined {
	for (const name of ["traceparent", "x-request-id", "x-trace-id", "x-correlation-id", "cf-ray"]) {
		const traceId = safeTraceId(headers.get(name));
		if (traceId) return traceId;
	}
	return undefined;
}

/** Preserve a server-provided JSON-RPC error without exposing credential-shaped data. */
export function createMCPJsonRpcError(
	transport: MCPTransportKind,
	error: JsonRpcError,
	traceId?: string,
): MCPTransportError {
	return new MCPTransportError({
		transport,
		stage: "protocol",
		failure: "json_rpc",
		message:
			error.code === MCPErrorCode.MissingRequiredClientCapability
				? missingCapabilityMessage(error)
				: `MCP error ${error.code}: ${error.message}`,
		retryable: false,
		code: error.code,
		data: serializeData(error.data),
		traceId: safeTraceId(traceId) ?? findTraceId(error.data),
		rpc: error,
	});
}

/** The capabilities a `MissingRequiredClientCapabilityError` (-32021) lists in `data.requiredCapabilities`. */
function requiredCapabilities(error: JsonRpcError): string[] {
	const required = isRecord(error.data) ? error.data.requiredCapabilities : undefined;
	return isRecord(required) ? Object.keys(required) : [];
}

/** The message of a `MissingRequiredClientCapabilityError`: which capabilities the server needs. */
function missingCapabilityMessage(error: JsonRpcError): string {
	const names = requiredCapabilities(error);
	const listed = names.length > 0 ? names.map(name => `"${name}"`).join(", ") : "it did not name";
	return `MCP error ${error.code}: the server needs the client capability ${listed}, which this request did not declare`;
}

/** Classify an arbitrary transport exception while removing runtime-only advice. */
export function normalizeMCPTransportError(
	error: unknown,
	options: { transport: MCPTransportKind; stage: MCPFailureStage; traceId?: string },
): MCPTransportError {
	if (error instanceof MCPTransportError) return error;
	const message = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error), MAX_MESSAGE_CHARS);
	let code = errorCode(error);
	const normalizedCode = typeof code === "string" ? code.toUpperCase() : code;
	const httpStatusMatch = /^HTTP (\d{3}):/i.exec(message);
	const retryAfterMs = parseMCPRetryAfterMsFromError(error);
	let failure: MCPFailureClass = "unknown";
	let retryable = false;

	if (
		normalizedCode === "ECONNREFUSED" ||
		normalizedCode === "CONNECTIONREFUSED" ||
		normalizedCode === "ENETUNREACH" ||
		normalizedCode === "EHOSTUNREACH" ||
		normalizedCode === "ENOTFOUND" ||
		normalizedCode === "EAI_AGAIN" ||
		normalizedCode === "FAILEDTOOPENSOCKET" ||
		/\b(?:ECONNREFUSED|ConnectionRefused|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|FailedToOpenSocket)\b/i.test(
			message,
		)
	) {
		failure = "connect";
		retryable = true;
	} else if (normalizedCode === "ECONNRESET" || /\bECONNRESET\b/i.test(message)) {
		failure = "reset";
		retryable = true;
	} else if (normalizedCode === "EPIPE" || /\b(?:EPIPE|eof|transport closed|socket closed)\b/i.test(message)) {
		failure = "eof";
		retryable = true;
	} else if (/timeout|timed out/i.test(message)) {
		failure = "timeout";
		retryable = false;
	} else if (
		error instanceof SyntaxError ||
		/(?:invalid|unexpected end).*(?:json|jsonl)|jsonl? (?:parse|parser) error|malformed/i.test(message)
	) {
		failure = "malformed_response";
	} else if (httpStatusMatch) {
		code = Number(httpStatusMatch[1]);
		failure = "http_status";
		retryable = code === 404 || code === 429 || code === 502 || code === 503;
	} else if (/not connected|connection failed|fetch failed/i.test(message)) {
		failure = "connect";
		retryable = true;
	}

	return new MCPTransportError({
		transport: options.transport,
		stage: failure === "connect" ? "connect" : failure === "malformed_response" ? "decode" : options.stage,
		failure,
		message: message || "Unknown MCP transport failure",
		retryable,
		code,
		retryAfterMs,
		traceId: safeTraceId(options.traceId),
		cause: error,
	});
}

/**
 * Whether an initial handshake failure should join the quiet background
 * schedule. Only an HTTP 429 that carried `Retry-After` qualifies: the server
 * explicitly said when to retry. Other statuses — including 404 (permanent),
 * 502/503 (no stated wait), and connection timeouts — stay one-shot so the
 * endless schedule cannot mask a bad URL, rejected auth, or a hung server.
 */
export function isTransientMCPInitialFailure(error: unknown): boolean {
	if (error instanceof MCPTransportError) {
		return (
			error.retryable && error.failure === "http_status" && error.code === 429 && error.retryAfterMs !== undefined
		);
	}
	if (error instanceof Error && /^HTTP 429:/i.test(error.message)) {
		return parseMCPRetryAfterMsFromError(error) !== undefined;
	}
	return false;
}

function nextStep(error: MCPTransportError): string {
	// Every connection-class failure is retryable before dispatch, so a non-retryable one was lost after sending.
	if (
		!error.retryable &&
		(error.failure === "connect" ||
			error.failure === "eof" ||
			error.failure === "reset" ||
			error.failure === "closed")
	) {
		return "The connection was lost after the request was sent, so it may already have run; check its effect before retrying.";
	}
	switch (error.failure) {
		case "connect":
			return "Check that the MCP server is running and reachable, then retry.";
		case "timeout":
			return "Raise this server's `timeout` (ms) in its MCP config or set OMP_MCP_TIMEOUT_MS; the request outcome is unknown.";
		case "eof":
		case "reset":
			return error.transport === "stdio"
				? "Inspect the MCP subprocess logs, restart the server, then retry."
				: "Check the MCP server logs and availability, then retry.";
		case "malformed_response":
			return "Inspect the MCP server logs for an invalid JSON-RPC response.";
		case "json_rpc":
			if (error.rpc?.code === MCPErrorCode.MissingRequiredClientCapability) {
				return requiredCapabilities(error.rpc).includes("elicitation")
					? "The server asks questions, which a tool call can answer only where omp can show it a form: the TUI, --mode rpc-ui, or an ACP client with forms. Retrying here fails the same way."
					: "omp does not offer this capability, so retrying fails the same way.";
			}
			return "Address the server-reported MCP error before retrying.";
		case "http_status":
			return error.retryable
				? "Check the MCP server status, then retry."
				: "Check the MCP endpoint and authentication configuration.";
		case "closed":
			return "Reconnect the MCP server, then retry.";
		case "unknown":
			return "Inspect the MCP server logs and transport configuration.";
	}
}

/** Render an MCP tool failure as stable, actionable diagnostic fields. */
export function formatMCPToolFailure(error: unknown, serverName: string, toolName: string): string {
	const diagnostic =
		error instanceof MCPTransportError
			? error
			: normalizeMCPTransportError(error, { transport: "unknown", stage: "protocol" });
	const lines = [
		"MCP failure",
		`server: ${sanitizeDiagnosticText(serverName, MAX_MESSAGE_CHARS)}`,
		`tool: ${sanitizeDiagnosticText(toolName, MAX_MESSAGE_CHARS)}`,
		`transport: ${diagnostic.transport}`,
		`stage: ${diagnostic.stage}`,
		`failure: ${diagnostic.failure}`,
		`retryable: ${diagnostic.retryable ? "yes" : "no"}`,
		`message: ${diagnostic.message}`,
	];
	if (diagnostic.code !== undefined) lines.push(`code: ${String(diagnostic.code)}`);
	if (diagnostic.traceId !== undefined) lines.push(`trace_id: ${diagnostic.traceId}`);
	if (diagnostic.data !== undefined) lines.push(`data: ${diagnostic.data}`);
	lines.push(`next: ${nextStep(diagnostic)}`);
	return lines.join("\n");
}
