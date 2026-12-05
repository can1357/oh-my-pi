import {
	appendRawHttpRequestDumpFor400,
	type CapturedHttpErrorResponse,
	formatErrorMessageWithCapturedBody,
	type RawHttpRequestDump,
	rewriteClinePassError,
	rewriteCopilotError,
} from "../utils/http-inspector";
import { formatErrorMessageWithRetryAfter } from "../utils/retry-after";
import { isOpenCodeFreeTierGateMessage, LLAMA_CPP_TOOL_CALL_PARSE_PATTERN } from "./flags";

function rewriteOllamaToolCallJsonError(message: string, classificationMessage: string = message): string {
	if (!LLAMA_CPP_TOOL_CALL_PARSE_PATTERN.test(classificationMessage)) return message;
	return `Local Ollama model emitted malformed tool-call JSON and llama.cpp rejected it (HTTP 500). This is usually a deterministic model-output failure after context degradation, not a transient server outage; reload the model or reduce context, then retry.\n${message}`;
}

/** Matched on the provider's text, not the provider id, so custom providers fronting Zen get it too. */
function rewriteOpenCodeFreeTierError(message: string, classificationMessage: string = message): string {
	if (!isOpenCodeFreeTierGateMessage(classificationMessage)) return message;
	return `OpenCode Console only serves its free models to the OpenCode app, so omp cannot use this one; your key still works for paid Console models. Pick another model with /model, or run this one in OpenCode.\n${message}`;
}

/** Inputs that steer {@link formatMessage}'s formatter selection. */
export interface FormatMessageOptions {
	/** When present, the raw request is dumped into the message for 400-class failures. */
	rawRequestDump?: RawHttpRequestDump;
	/** Captured non-2xx response body, appended to the message when available. */
	capturedErrorResponse?: CapturedHttpErrorResponse;
	/** Provider id; gates provider-specific user-facing rewrites. */
	provider?: string;
}

/** User-facing error text alongside its classification text when display-only diagnostics or rewrites differ. */
export interface FormattedErrorMessage {
	/** User-facing message: may include a local request-dump path and provider-specific rewrites. */
	message: string;
	/**
	 * Provider text plus any response retry-after hint, without local request-dump lines or
	 * user-facing rewrites. Present only when it differs from `message`.
	 */
	classificationMessage?: string;
}

/**
 * Format a provider error into both its user-facing display text and its
 * classification text (without local request-dump lines or user-facing rewrites).
 */
export async function formatErrorParts(
	error: unknown,
	opts: FormatMessageOptions = {},
): Promise<FormattedErrorMessage> {
	const classification = opts.rawRequestDump
		? formatErrorMessageWithCapturedBody(error, opts.capturedErrorResponse)
		: formatErrorMessageWithRetryAfter(error);
	let message = opts.rawRequestDump
		? await appendRawHttpRequestDumpFor400(classification, error, opts.rawRequestDump)
		: classification;
	if (opts.provider === "github-copilot") {
		message = rewriteCopilotError(message, error, opts.provider);
	}
	if (opts.provider === "cline-pass") {
		message = rewriteClinePassError(message, opts.provider, classification);
	}
	if (opts.provider === "ollama") {
		message = rewriteOllamaToolCallJsonError(message, classification);
	}
	message = rewriteOpenCodeFreeTierError(message, classification);
	return message === classification ? { message } : { message, classificationMessage: classification };
}

/**
 * Format a provider error into a user-facing message, unifying the three
 * formatters: lightweight retry-after extraction, the raw-dump finalizer, and
 * the copilot rewrite.
 *
 * Selection is driven by inputs, not a mode flag: a `rawRequestDump` routes
 * through {@link appendRawHttpRequestDumpFor400} (retry-after + raw dump + captured body),
 * otherwise the lightweight {@link formatErrorMessageWithRetryAfter} is used.
 */
export async function formatMessage(error: unknown, opts: FormatMessageOptions = {}): Promise<string> {
	return (await formatErrorParts(error, opts)).message;
}
