import { formatBytes, formatDuration } from "@oh-my-pi/pi-utils";
import type { CapturedHttpErrorResponse } from "../utils/http-inspector";
import { AbortError } from "./abort";
import { isHtmlErrorBody, summarizeHtmlErrorBody } from "./html-body";
import { networkFailureMessage } from "./network-cause";

/** Prefix on errors raised when an Anthropic SSE stream envelope is malformed. */
export const STREAM_ENVELOPE_ERROR_PREFIX = "Anthropic stream envelope error:";

/** Structured HTTP errors thrown by provider clients. */
export interface ProviderHttpErrorOptions {
	/** Response headers; enables `retry-after`/rate-limit extraction downstream. */
	headers?: Headers;
	/** Machine-readable error code from the response body (`error.code` / `error.type`). */
	code?: string;
	cause?: unknown;
}

/** Non-2xx HTTP response from a provider. */
export class ProviderHttpError extends Error {
	readonly status: number;
	readonly headers: Headers | undefined;
	readonly code: string | undefined;

	constructor(message: string, status: number, options?: ProviderHttpErrorOptions) {
		super(message, options?.cause === undefined ? undefined : { cause: options.cause });
		this.name = "ProviderHttpError";
		this.status = status;
		this.headers = options?.headers;
		this.code = options?.code;
	}
}

/**
 * A media request whose job may still run, and be billed, although the answer is an error. Sending the
 * request again, to this model or another, would pay twice.
 */
export class MediaJobUnsettledError extends ProviderHttpError {
	override readonly name = "MediaJobUnsettledError";

	constructor(
		message: string,
		status: number,
		/** Provider id of the running job; absent when the provider could not confirm one. */
		readonly jobId: string | undefined,
		options?: ProviderHttpErrorOptions,
	) {
		super(message, status, options);
	}
}

/** Non-2xx response from an OpenAI-wire endpoint, with the decoded body attached. */
export class OpenAIHttpError extends ProviderHttpError {
	readonly captured: CapturedHttpErrorResponse;

	constructor(message: string, captured: CapturedHttpErrorResponse, code?: string, cause?: unknown) {
		super(message, captured.status, { headers: captured.headers, code, cause });
		this.name = "OpenAIHttpError";
		this.captured = captured;
	}

	/**
	 * Pull a human-readable message and machine code out of an OpenAI-style error
	 * envelope (`{ error: { message, code, type } }`), tolerating the flat shapes
	 * compat hosts return (`{ error: "..." }`, `{ message: "..." }`) and falling
	 * back to the raw body text.
	 */
	static parseEnvelope(
		bodyJson: unknown,
		bodyText: string | undefined,
	): { detail: string | undefined; code: string | undefined } {
		if (typeof bodyJson === "object" && bodyJson !== null) {
			const envelope = bodyJson as { error?: unknown; message?: unknown };
			const error = envelope.error;
			if (typeof error === "object" && error !== null) {
				const { message, code, type } = error as { message?: unknown; code?: unknown; type?: unknown };
				return {
					detail: typeof message === "string" && message.length > 0 ? message : bodyText,
					code: typeof code === "string" ? code : typeof type === "string" ? type : undefined,
				};
			}
			if (typeof error === "string" && error.length > 0) {
				return { detail: error, code: undefined };
			}
			if (typeof envelope.message === "string" && envelope.message.length > 0) {
				return { detail: envelope.message, code: undefined };
			}
		}
		return { detail: bodyText, code: undefined };
	}
}

/** Non-2xx response from the Anthropic API. */
const DEFAULT_ANTHROPIC_ERROR_BODY_READ_TIMEOUT_MS = 5_000;
const MAX_ANTHROPIC_ERROR_BODY_BYTES = 64 * 1024;
const ANTHROPIC_ERROR_BODY_TRUNCATION_MARKER = "\n[Response body truncated after 64 KiB]";
let anthropicErrorBodyReadTimeoutMs = DEFAULT_ANTHROPIC_ERROR_BODY_READ_TIMEOUT_MS;

/** Test-only control for the otherwise bounded Anthropic error-body drain. */
export const __anthropicApiErrorForTesting = {
	setBodyReadTimeoutMs(timeoutMs: number | undefined): void {
		if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
			throw new RangeError("Anthropic error-body timeout must be a non-negative finite number.");
		}
		anthropicErrorBodyReadTimeoutMs = timeoutMs ?? DEFAULT_ANTHROPIC_ERROR_BODY_READ_TIMEOUT_MS;
	},
};

/** Non-2xx response from the Anthropic API. */
export class AnthropicApiError extends ProviderHttpError {
	declare readonly headers: Headers;
	readonly requestId: string | null;

	constructor(status: number, message: string, headers: Headers, options?: { code?: string; cause?: unknown }) {
		super(message, status, { headers, code: options?.code, cause: options?.cause });
		this.name = "AnthropicApiError";
		this.requestId = headers.get("request-id");
	}

	static async fromResponse(response: Response, signal?: AbortSignal): Promise<AnthropicApiError> {
		// Avoid getReader() throwing when another consumer already owns the body.
		const reader = response.body?.locked ? undefined : response.body?.getReader();

		if (!reader) {
			if (signal?.aborted) throw new AbortError("Request was aborted.");
			const detail = "status code (no body)";
			return new AnthropicApiError(response.status, `${response.status} ${detail}`, response.headers);
		}

		let aborted = false;
		let timedOut = false;
		let readerCancelled = false;
		const cancelReader = () => {
			if (readerCancelled) return;
			readerCancelled = true;
			void reader.cancel().catch(() => {});
		};
		const onAbort = () => {
			if (aborted) return;
			aborted = true;
			cancelReader();
		};
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });

		const deadline = performance.now() + anthropicErrorBodyReadTimeoutMs;
		const timeout = setTimeout(() => {
			timedOut = true;
			cancelReader();
		}, anthropicErrorBodyReadTimeoutMs);

		let capturedBytes = 0;
		let truncated = false;
		const bodyChunks: string[] = [];
		try {
			const decoder = new TextDecoder();
			let cleanEof = false;
			while (!aborted && !timedOut) {
				if (performance.now() >= deadline) {
					timedOut = true;
					cancelReader();
					break;
				}

				let result: { readonly done: boolean; readonly value?: Uint8Array };
				try {
					result = await reader.read();
				} catch {
					break;
				}
				if (aborted || timedOut) break;
				if (result.done) {
					cleanEof = true;
					break;
				}

				const chunk = result.value;
				if (!chunk) break;
				const bytesToCapture = Math.min(MAX_ANTHROPIC_ERROR_BODY_BYTES - capturedBytes, chunk.byteLength);
				if (bytesToCapture > 0) {
					bodyChunks.push(decoder.decode(chunk.subarray(0, bytesToCapture), { stream: true }));
					capturedBytes += bytesToCapture;
				}
				if (bytesToCapture < chunk.byteLength) {
					truncated = true;
					cancelReader();
					break;
				}
			}
			if (aborted || signal?.aborted) throw new AbortError("Request was aborted.");
			if (cleanEof) bodyChunks.push(decoder.decode());
			if (truncated) bodyChunks.push(ANTHROPIC_ERROR_BODY_TRUNCATION_MARKER);
		} finally {
			if (timeout !== undefined) clearTimeout(timeout);
			signal?.removeEventListener("abort", onAbort);
			reader.releaseLock();
		}

		const rawDetail = bodyChunks.join("").trim();
		const contentType = response.headers.get("content-type");
		let detail = rawDetail || "status code (no body)";
		let code: string | undefined;
		if (rawDetail) {
			try {
				const parsed: unknown = JSON.parse(detail);
				if (parsed && typeof parsed === "object" && "error" in parsed) {
					const err = parsed.error;
					if (err && typeof err === "object") {
						if (
							"details" in err &&
							err.details &&
							typeof err.details === "object" &&
							"error_code" in err.details &&
							typeof err.details.error_code === "string"
						) {
							code = err.details.error_code;
						} else if ("type" in err && typeof err.type === "string") {
							code = err.type;
						}
					}
				}
			} catch {
				if (isHtmlErrorBody(rawDetail, contentType)) {
					detail = summarizeHtmlErrorBody(rawDetail, response.status, contentType) ?? rawDetail;
				}
			}
		}
		return new AnthropicApiError(response.status, `${response.status} ${detail}`, response.headers, { code });
	}
}

/** How far a request got before its connection was lost. */
export interface RequestUploadProgress {
	/** Request body size on the wire; `undefined` when only reading the body would tell. */
	bodyBytes: number | undefined;
	/**
	 * Whether the socket had taken the whole body; the OS may still hold some of it unsent.
	 * `undefined` on Bun's `fetch`, which does not report it.
	 */
	bodySent: boolean | undefined;
	/** Time since the request started. */
	elapsedMs: number;
}

/**
 * Wording for a transport that does not report upload progress. Retry
 * classification reads this text (`isUnexpectedSocketCloseMessage`) and takes
 * any 4xx or 5xx figure in it for an HTTP status, so "503ms" is written "0.5s"
 * and "401.0KB" "0.4MB"; "403MB" is no figure of its own. A body under 0.1MB is too small to matter and is left out.
 */
function unansweredRequestText(bodyBytes: number | undefined, elapsedMs: number): string {
	const elapsed = elapsedMs < 1000 ? `${(elapsedMs / 1000).toFixed(1)}s` : formatDuration(elapsedMs);
	const megabytes = (bodyBytes ?? 0) / 1024 ** 2;
	const size = megabytes < 0.1 ? "" : `, ${megabytes.toFixed(megabytes < 100 ? 1 : 0)}MB request body`;
	return `connection lost after ${elapsed}${size}, no response received`;
}

/**
 * An established connection that failed before any response headers arrived,
 * naming how far the request body got. While part of the body is still queued
 * in the process, it is "uploading"; once the socket has taken all of it, it was
 * "written to the socket", which does not say the server received it. A
 * transport that reports neither names only the body's size.
 */
export class ConnectionLostBeforeResponseError extends Error {
	constructor(cause: unknown, { bodyBytes, bodySent, elapsedMs }: RequestUploadProgress) {
		const after = `connection lost after ${formatDuration(elapsedMs)}`;
		const code =
			typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
				? ` (${cause.code})`
				: "";
		const progress =
			bodySent === undefined
				? `${unansweredRequestText(bodyBytes, elapsedMs)}${code}`
				: !bodyBytes
					? `${after}, before any response${code}`
					: bodySent
						? `${after}, after the ${formatBytes(bodyBytes)} request body was written to the socket, before any response${code}`
						: `${after} while uploading the ${formatBytes(bodyBytes)} request body; no response received${code}`;
		super(progress, { cause });
		this.name = "ConnectionLostBeforeResponseError";
	}
}

/** Network-level failure (DNS, TLS, socket reset) after retries were exhausted. */
export class AnthropicConnectionError extends Error {
	constructor(cause: unknown, requestUrl?: string) {
		super(
			cause instanceof ConnectionLostBeforeResponseError
				? `Connection error: ${cause.message}.`
				: (networkFailureMessage(cause, requestUrl) ?? "Connection error."),
			{ cause },
		);
		this.name = "AnthropicConnectionError";
	}
}

/** No response headers arrived within the configured request timeout. */
export class AnthropicConnectionTimeoutError extends Error {
	constructor() {
		super("Request timed out.");
		this.name = "AnthropicConnectionTimeoutError";
	}
}

/**
 * A malformed or truncated Anthropic SSE stream envelope — events arriving out
 * of order (before `message_start`), a retryable in-band `error` frame that ends
 * the message before its terminal frame, or otherwise a stream that never
 * reached that frame. A deterministic provider rejection keeps its
 * completed-turn error instead. The message is prefixed with
 * {@link STREAM_ENVELOPE_ERROR_PREFIX} so the shared envelope predicates
 * classify it.
 */
export class AnthropicStreamEnvelopeError extends Error {
	constructor(detail: string) {
		super(`${STREAM_ENVELOPE_ERROR_PREFIX} ${detail}`);
		this.name = "AnthropicStreamEnvelopeError";
	}
}

/** Non-2xx response (or in-stream exception event) from the Bedrock runtime API. */
export class BedrockApiError extends ProviderHttpError {
	override readonly name = "BedrockApiError";
}

/** Non-2xx response (or in-stream error chunk) from the Google Generative Language / Vertex API. */
export class GoogleApiError extends ProviderHttpError {
	override readonly name = "GoogleApiError";
}

/** Non-2xx response from the Ollama `/api/chat` endpoint. */
export class OllamaApiError extends ProviderHttpError {
	override readonly name = "OllamaApiError";
}

/** Auth gateway HTTP failure. */
export class AuthGatewayError extends ProviderHttpError {
	constructor(message: string, status: number, headers?: Headers, code?: string) {
		super(message, status, { headers, code });
		this.name = "AuthGatewayError";
	}
}

export class CodexWebSocketTransportError extends Error {
	constructor(detail: string) {
		super(`Codex websocket transport failure: ${detail}`);
		this.name = "CodexWebSocketTransportError";
	}
}

export class CodexWhitespaceToolCallLoopError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CodexWhitespaceToolCallLoopError";
	}
}

export class CodexProviderStreamError extends Error {
	readonly retryable: boolean;

	constructor(message: string, options?: { retryable?: boolean; cause?: unknown }) {
		super(message, { cause: options?.cause });
		this.name = "CodexProviderStreamError";
		this.retryable = options?.retryable !== false;
	}
}

/**
 * What an {@link AuthBrokerError} says about the broker. Derived from the
 * HTTP status unless given explicitly, so every construction site classifies
 * the same way:
 * - `transport`: no HTTP response (connection failure, timeout, abort).
 * - `unauthorized`: the broker answered 401/403 — it is reachable but
 *   rejected the bearer token.
 * - `response`: the broker answered (any other status, including 200) but the
 *   response was unusable (other 4xx/5xx, malformed body, schema mismatch).
 */
export type AuthBrokerErrorKind = "transport" | "unauthorized" | "response";

export interface AuthBrokerErrorOptions {
	status?: number;
	body?: string;
	cause?: unknown;
	/** Override the status-derived classification. */
	kind?: AuthBrokerErrorKind;
}

/** Auth-broker request failure; `status`/`body` carry the HTTP response when the broker answered. */
export class AuthBrokerError extends Error {
	readonly status: number | undefined;
	readonly body: string | undefined;
	readonly kind: AuthBrokerErrorKind;
	constructor(message: string, opts: AuthBrokerErrorOptions = {}) {
		super(message, { cause: opts.cause });
		this.name = "AuthBrokerError";
		this.status = opts.status;
		this.body = opts.body;
		this.kind =
			opts.kind ??
			(opts.status === undefined
				? "transport"
				: opts.status === 401 || opts.status === 403
					? "unauthorized"
					: "response");
	}
}

/**
 * Thrown when a broker responds 404 to `GET /v1/snapshot/stream` — old
 * brokers that predate the SSE endpoint. Callers (`RemoteAuthCredentialStore`)
 * detect this sentinel to fall back to long-polling permanently.
 */
export class AuthBrokerStreamUnsupportedError extends AuthBrokerError {
	constructor(message = "Auth broker does not support /v1/snapshot/stream") {
		super(message, { status: 404 });
		this.name = "AuthBrokerStreamUnsupportedError";
	}
}
