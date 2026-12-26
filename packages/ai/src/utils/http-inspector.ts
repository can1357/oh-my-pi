import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getLogsDir, isBunTestRuntime, isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import * as AIError from "../error/flags";
import type { AssistantMessage } from "../types";
import { appendRetryAfterHint, errorMessageText, getHeadersFromError } from "./retry-after.js";

export type RawHttpRequestDump = {
	provider: string;
	api: string;
	model: string;
	method?: string;
	url?: string;
	headers?: Record<string, string>;
	body?: unknown;
};

export type CapturedHttpErrorResponse = {
	status: number;
	headers?: Headers;
	bodyText?: string;
	bodyJson?: unknown;
};

/**
 * Matches any header name whose value carries a credential, so a persisted dump
 * never leaks one. A substring match — not a hand-maintained allow-list — so
 * provider-specific auth headers (`x-goog-api-key`, `x-amz-security-token`, …)
 * are redacted without enumerating every provider's spelling; the fixed list it
 * replaced silently leaked any auth header it did not name. Redacting a benign
 * header that happens to match is harmless: dumps exist to diagnose the request
 * body, not its transport headers.
 */
const SENSITIVE_HEADER_PATTERN = /key|token|secret|auth|credential|cookie/i;
const FALLBACK_CREDIT_TOKEN_JSON_PATTERN = /("fallback_credit_token"\s*:\s*)"((?:\\.|[^"\\])+)"/g;
const EMPTY_TOKENS: ReadonlySet<string> = new Set();

function addFallbackCreditToken(tokens: Set<string>, token: unknown): void {
	if (typeof token === "string" && token.length > 0 && token !== "[redacted]") {
		tokens.add(token);
	}
}

/** Collect redeemable fallback-credit tokens attached to an assistant refusal message. */
export function collectAssistantFallbackCreditTokens(
	message: Pick<AssistantMessage, "stopDetails" | "fallbackCreditHandle" | "fallbackCreditRedactionTokens">,
	tokens = new Set<string>(),
): Set<string> {
	addFallbackCreditToken(tokens, message.stopDetails?.fallback_credit_token);
	addFallbackCreditToken(tokens, message.fallbackCreditHandle?.token);
	for (const token of message.fallbackCreditRedactionTokens ?? []) addFallbackCreditToken(tokens, token);
	for (const token of message.fallbackCreditHandle?.fallbackCreditRedactionTokens ?? []) {
		addFallbackCreditToken(tokens, token);
	}
	return tokens;
}

/** Replace any known fallback-credit token values (and JSON `fallback_credit_token` fields) with `[redacted]`. */
export function maskFallbackCreditTokens(text: string, tokens: ReadonlySet<string>): string {
	if (!text) return text;
	let masked = text;
	for (const token of tokens) {
		if (masked.includes(token)) {
			masked = masked.replaceAll(token, "[redacted]");
		}
		const jsonEscaped = JSON.stringify(token).slice(1, -1);
		if (jsonEscaped !== token && masked.includes(jsonEscaped)) {
			masked = masked.replaceAll(jsonEscaped, "[redacted]");
		}
	}
	if (masked.includes("fallback_credit_token")) {
		masked = masked.replace(FALLBACK_CREDIT_TOKEN_JSON_PATTERN, '$1"[redacted]"');
	}
	return masked;
}

/** Copy-on-write projection that masks known credit tokens in every nested string. */
export function maskFallbackCreditTokensInValue<T>(value: T, tokens: ReadonlySet<string>): T {
	if (typeof value === "string") return maskFallbackCreditTokens(value, tokens) as T;
	if (Array.isArray(value)) {
		let masked: unknown[] | undefined;
		for (let index = 0; index < value.length; index++) {
			const item = maskFallbackCreditTokensInValue(value[index], tokens);
			if (item !== value[index]) {
				masked ??= value.slice();
				masked[index] = item;
			}
		}
		return (masked ?? value) as T;
	}
	if (!isRecord(value)) return value;
	let masked: Record<string, unknown> | undefined;
	for (const [key, item] of Object.entries(value)) {
		const next =
			key === "fallback_credit_token" && typeof item === "string" && item.length > 0
				? "[redacted]"
				: maskFallbackCreditTokensInValue(item, tokens);
		if (next !== item) {
			masked ??= { ...value };
			masked[key] = next;
		}
	}
	return (masked ?? value) as T;
}

/**
 * Build the JSON persisted for a rejected request. Request fields stay at the
 * top level (so existing dump parsers still read `body`); the provider's error
 * is added under `errorResponse` so a failed request is diagnosable from the
 * dump file rather than the request alone.
 */
export function buildHttp400DumpPayload(
	dump: RawHttpRequestDump,
	error: unknown,
	message: string,
): RawHttpRequestDump & { errorResponse: { status: number | undefined; message: string } } {
	const { dump: sanitized, tokens } = prepareSanitizedDump(dump);
	return {
		...sanitized,
		errorResponse: { status: AIError.status(error), message: maskFallbackCreditTokens(message, tokens) },
	};
}

/**
 * Build the JSON persisted for a refused request and its partial reply without
 * mutating the live reply or its fallback-credit handle.
 */
export function buildRefusalDumpPayload(
	dump: RawHttpRequestDump,
	message: string,
	reply: AssistantMessage,
): RawHttpRequestDump & {
	errorResponse: { message: string };
	reply: Pick<AssistantMessage, "requestId" | "stopDetails" | "content" | "refusalTimeline">;
} {
	const tokens = collectAssistantFallbackCreditTokens(reply);
	const { dump: sanitized } = prepareSanitizedDump(dump, tokens);
	const cleanMessage = maskFallbackCreditTokens(message, tokens);
	const rawStopDetails = reply.stopDetails;
	const stopDetails = rawStopDetails
		? {
				...rawStopDetails,
				...(typeof rawStopDetails.explanation === "string"
					? { explanation: maskFallbackCreditTokens(rawStopDetails.explanation, tokens) }
					: {}),
				...(typeof rawStopDetails.fallback_credit_token === "string" &&
				rawStopDetails.fallback_credit_token.length > 0
					? { fallback_credit_token: "[redacted]" }
					: {}),
			}
		: rawStopDetails;
	const { requestId, content, refusalTimeline } = reply;
	return {
		...sanitized,
		errorResponse: { message: cleanMessage },
		reply: {
			requestId,
			stopDetails,
			content: maskFallbackCreditTokensInValue(content, tokens),
			refusalTimeline,
		},
	};
}

/** HTTP statuses whose rejected request we persist for post-hoc diagnosis: the
 *  request-content rejections that wedge a session. 400 (bad request) and 413
 *  (payload too large — an oversized image / snapcompact frame payload that 413s
 *  and empties the turn). Auth (401/403), not-found (404), rate limits and 5xx
 *  are excluded: 429/5xx are retried, so persisting them here would write one
 *  dump per attempt. */
export function shouldDumpRejectedRequest(error: unknown): boolean {
	const status = AIError.status(error);
	return status === 400 || status === 413;
}

const RAW_HTTP_REQUEST_LINE = "raw-http-request=";
const RAW_HTTP_REQUEST_SAVE_FAILED_LINE = "raw-http-request-save-failed=";

/**
 * Remove the local request-dump lines {@link appendRawHttpRequestDumpFor400} and
 * {@link appendRawHttpRequestDumpForRefusal} append,
 * including when later context such as a retry fallback explanation follows them.
 */
export function stripRawHttpRequestDiagnostics(message: string): string {
	return message
		.split("\n")
		.filter(line => !line.startsWith(RAW_HTTP_REQUEST_LINE) && !line.startsWith(RAW_HTTP_REQUEST_SAVE_FAILED_LINE))
		.join("\n");
}

/**
 * Path of the rejected-request dump an error message references, for callers
 * that keep their own record of the refusal and want to point at the request
 * body that produced it. Undefined when the message carries no dump line.
 */
export function rawHttpRequestDumpPath(message: string): string | undefined {
	for (const line of message.split("\n")) {
		if (!line.startsWith(RAW_HTTP_REQUEST_LINE)) continue;
		const filePath = line.slice(RAW_HTTP_REQUEST_LINE.length).trim();
		if (filePath.length > 0) return filePath;
	}
	return undefined;
}

export async function appendRawHttpRequestDumpFor400(
	message: string,
	error: unknown,
	dump: RawHttpRequestDump | undefined,
): Promise<string> {
	if (!dump) return maskFallbackCreditTokens(message, EMPTY_TOKENS);
	if (!shouldDumpRejectedRequest(error)) {
		const tokens = new Set<string>();
		sanitizeFallbackCreditTokenRequestBody(dump.body, tokens);
		return maskFallbackCreditTokens(message, tokens);
	}
	const payload = buildHttp400DumpPayload(dump, error, message);
	return writeRequestDump(payload.errorResponse.message, payload);
}

/**
 * Persist a refused request with the reply streamed before the refusal, and
 * reference the dump in `message` as {@link appendRawHttpRequestDumpFor400} does.
 * Providers call it only when `StreamOptions.dumpRefusals` opts in.
 * A refusal ends a successful stream, so it has no status for the 400 path to
 * gate on, and refused turns never reach the session: the dump is the only
 * record of what was refused.
 */
export async function appendRawHttpRequestDumpForRefusal(
	message: string,
	dump: RawHttpRequestDump | undefined,
	reply: AssistantMessage,
): Promise<string> {
	if (!dump) return maskFallbackCreditTokens(message, collectAssistantFallbackCreditTokens(reply));
	const payload = buildRefusalDumpPayload(dump, message, reply);
	return writeRequestDump(payload.errorResponse.message, payload);
}

/**
 * Write `payload` into the dump directory, then reference the file (or the
 * write failure) on a line after `message`. Never persists under the test
 * runner: providers exercise the dump paths.
 */
async function writeRequestDump(message: string, payload: object): Promise<string> {
	if (isBunTestRuntime()) return message;
	const json = `${JSON.stringify(payload, null, 2)}\n`;
	const fileName = `${Date.now()}-${Bun.hash(json).toString(36)}.json`;
	const dumpDir = path.join(getLogsDir(), HTTP_DUMP_DIR_NAME);
	const filePath = path.join(dumpDir, fileName);

	try {
		await Bun.write(filePath, json);
		// Dumps are rare; bound the directory right after adding to it.
		pruneHttpRequestDumps(dumpDir, { keep: fileName }).catch(err => {
			logger.warn("Failed to prune HTTP request dumps", { dir: dumpDir, err });
		});
		return `${message}\n${RAW_HTTP_REQUEST_LINE}${filePath}`;
	} catch (writeError) {
		const writeMessage = writeError instanceof Error ? writeError.message : String(writeError);
		return `${message}\n${RAW_HTTP_REQUEST_SAVE_FAILED_LINE}${writeMessage}`;
	}
}

const HTTP_DUMP_DIR_NAME = "http-400-requests";
const HTTP_DUMP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const HTTP_DUMP_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

export interface HttpRequestDumpRetention {
	/** Dump file name never deleted (the one just written and referenced by the error). */
	keep?: string;
	/** Dumps last modified longer ago than this are deleted (default 7 days). */
	maxAgeMs?: number;
	/** Oldest remaining dumps are deleted until the directory totals at most this (default 64 MiB). */
	maxTotalBytes?: number;
	now?: number;
}

/**
 * Bound the rejected-request dump directory: delete `*.json` dumps older than
 * the age limit, then the oldest survivors until the total fits the size cap.
 */
export async function pruneHttpRequestDumps(dir: string, retention: HttpRequestDumpRetention = {}): Promise<void> {
	const maxAgeMs = retention.maxAgeMs ?? HTTP_DUMP_MAX_AGE_MS;
	const maxTotalBytes = retention.maxTotalBytes ?? HTTP_DUMP_MAX_TOTAL_BYTES;
	const now = retention.now ?? Date.now();
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch (err) {
		if (isEnoent(err)) return;
		throw err;
	}
	const dumps: Array<{ name: string; mtimeMs: number; size: number }> = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		try {
			const stat = await fs.stat(path.join(dir, name));
			if (stat.isFile()) dumps.push({ name, mtimeMs: stat.mtimeMs, size: stat.size });
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
	}
	dumps.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
	let retainedBytes = 0;
	for (const dump of dumps) {
		if (dump.name === retention.keep) {
			retainedBytes += dump.size;
			continue;
		}
		if (now - dump.mtimeMs <= maxAgeMs && retainedBytes + dump.size <= maxTotalBytes) {
			retainedBytes += dump.size;
			continue;
		}
		await fs.rm(path.join(dir, dump.name), { force: true });
	}
}

export async function finalizeErrorMessage(
	error: unknown,
	rawRequestDump: RawHttpRequestDump | undefined,
	capturedErrorResponse?: CapturedHttpErrorResponse,
): Promise<string> {
	const captured = formatCapturedHttpErrorParts(capturedErrorResponse);
	const body = captured
		? mergeCapturedBody(errorMessageText(error), captured, capturedErrorResponse?.status)
		: errorMessageText(error);
	const message = appendRetryAfterHint(body, capturedErrorResponse?.headers ?? getHeadersFromError(error));
	return appendRawHttpRequestDumpFor400(message, error, rawRequestDump);
}

const STATUS_PREFIX_PATTERN = /^\s*\d{3}\s+/;

/**
 * Fold the captured provider body into the thrown message so it prints once.
 * Works on the message before any retry hint is appended: OpenAI-family errors
 * cap the body they interpolate, so the thrown message may hold only a prefix
 * of the captured body, which the captured copy then replaces.
 */
function mergeCapturedBody(message: string, captured: CapturedHttpErrorText, status: number | undefined): string {
	if (/\bstatus code\s*\(no body\)/i.test(message)) {
		return `${status ?? "HTTP"} status code: ${captured.text}`;
	}
	const statusPrefix = STATUS_PREFIX_PATTERN.exec(message)?.[0] ?? "";
	const body = message.slice(statusPrefix.length).trimEnd();
	const carriesTruncatedBody = body.length > 0 && body.length < captured.core.length && captured.core.startsWith(body);
	if (carriesTruncatedBody) return withSuffix(`${statusPrefix}${captured.core}`, captured);
	if (message.includes(captured.core)) return withSuffix(message, captured);
	return message ? `${message}\n${captured.text}` : captured.text;
}

function withSuffix(message: string, captured: CapturedHttpErrorText): string {
	return captured.suffix && !message.includes(captured.suffix) ? `${message}${captured.suffix}` : message;
}

/**
 * Rewrite error message for GitHub Copilot request failures.
 * Must run AFTER finalizeErrorMessage since it replaces the message entirely.
 *
 * 401 = token invalid/expired → credential removal is safe, prompt re-login.
 * 403 = token valid but access denied (plan, model policy, org restriction) →
 *       do NOT reuse the auth-failed string (which triggers credential removal).
 * 400 is left verbatim: GitHub's body names the cause (`model_not_supported`,
 *       `model_not_available_for_integrator` with its `Available models` list)
 *       and a rewrite only hides it.
 */
export function rewriteCopilotError(errorMessage: string, error: unknown, provider: string): string {
	if (provider !== "github-copilot") return errorMessage;
	const status = AIError.status(error);
	if (status === 401) {
		return `GitHub Copilot authentication failed (HTTP 401). Your token may have been revoked. Please re-login with /login github-copilot`;
	}
	if (status === 403) {
		return `GitHub Copilot access denied (HTTP 403). Your token is valid but the account may not have access to this model or feature. Check your Copilot plan or model policy settings. Business organizations can also restrict which clients may call the API: omp sends Copilot-Integration-Id copilot-chat by default (COPILOT_INTEGRATION_ID overrides it) and retries a denied default-identity request once as the Copilot CLI (copilot-developer-cli). If both identities are denied, ask your org admin to allow one of them; if you pinned an identity, try the other.`;
	}
	return errorMessage;
}

const CLINE_PASS_NOT_SUBSCRIBED_PATTERN =
	/not subscribed to required model plan|no access to clinepass subscription models/i;
const CLINE_PASS_ORG_ACCOUNT_PATTERN = /organization accounts cannot use individual model inference subscriptions/i;
const CLINE_PASS_MODEL_NOT_FOUND_PATTERN = /model not found/i;

/**
 * Rewrite error messages for ClinePass request failures. Gated to the
 * cline-pass provider: the "model not found" marker is too generic to match
 * for other hosts.
 *
 * not-subscribed (400) = the key is valid but the account has no ClinePass
 *        subscription; free-tier models remain usable on the same key.
 * org restriction (400) = organization accounts cannot use individual
 *        inference subscriptions; a personal-account key is required.
 * model-not-found (400) = roster rotation removed the model since selection;
 *        the fix is reselection, not retry. (Quota windows — "clinepass
 *        limit", "free limit reached on model" — are classified upstream in
 *        error/rate-limit and need no rewrite.)
 * surface-gate (403) = the model is restricted to Cline's official clients.
 *        Requests carry the mirrored CLI identity headers, so reaching this
 *        means Cline's gate policy changed; the classifier exempts it from
 *        credential rotation (sibling keys fail identically).
 */
export function rewriteClinePassError(errorMessage: string, provider: string): string {
	if (provider !== "cline-pass") return errorMessage;
	if (CLINE_PASS_NOT_SUBSCRIBED_PATTERN.test(errorMessage)) {
		return 'This model requires a ClinePass subscription. Free-tier models (marked "(free)" in the picker) work with any Cline account.';
	}
	if (CLINE_PASS_ORG_ACCOUNT_PATTERN.test(errorMessage)) {
		return "ClinePass is unavailable for organization accounts: individual inference subscriptions are personal-plan only. Log in with a personal Cline API key.";
	}
	if (AIError.isClinePassSurfaceGateMessage(errorMessage)) {
		return "Cline restricts this model to its official product surfaces and the mirrored CLI client identity was not accepted. Pick another model with /model and report the regression — the header mirror may need updating.";
	}
	if (CLINE_PASS_MODEL_NOT_FOUND_PATTERN.test(errorMessage)) {
		return "Cline removed this model from the roster since it was selected. Pick another with /model — the roster refreshes automatically while your API key is configured.";
	}
	return errorMessage;
}

function collectFallbackCreditTokensFromValue(value: unknown, tokens: Set<string>): void {
	if (typeof value === "string") {
		if (!value.includes("fallback_credit_token")) return;
		for (const match of value.matchAll(FALLBACK_CREDIT_TOKEN_JSON_PATTERN)) {
			const rawToken = match[2];
			if (rawToken === undefined || rawToken === "[redacted]") continue;
			try {
				addFallbackCreditToken(tokens, JSON.parse(`"${rawToken}"`));
			} catch {
				addFallbackCreditToken(tokens, rawToken);
			}
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectFallbackCreditTokensFromValue(item, tokens);
		return;
	}
	if (!isRecord(value)) return;
	addFallbackCreditToken(tokens, value.fallback_credit_token);
	for (const item of Object.values(value)) collectFallbackCreditTokensFromValue(item, tokens);
}

/** Redact credit fields and their echoes from a copied request snapshot, never the outgoing body. */
export function sanitizeFallbackCreditTokenRequestBody(body: unknown, tokens = new Set<string>()): unknown {
	collectFallbackCreditTokensFromValue(body, tokens);
	return maskFallbackCreditTokensInValue(body, tokens);
}

function prepareSanitizedDump(
	dump: RawHttpRequestDump,
	tokens = new Set<string>(),
): { dump: RawHttpRequestDump; tokens: Set<string> } {
	return {
		dump: {
			...dump,
			url: redactUrlQuery(dump.url),
			headers: redactHeaders(dump.headers),
			body: sanitizeFallbackCreditTokenRequestBody(dump.body, tokens),
		},
		tokens,
	};
}

/**
 * Strips a persisted dump's query string entirely rather than picking sensitive
 * params by name: a configurable `baseUrl` (e.g. Bedrock's gateway routing) can
 * carry an arbitrary query-based credential the way `SENSITIVE_HEADER_PATTERN`
 * matches arbitrary header names, and dumps exist to diagnose the request body,
 * not the query.
 */
function redactUrlQuery(url: string | undefined): string | undefined {
	if (!url) return url;
	try {
		const parsed = new URL(url);
		if (!parsed.search) return url;
		parsed.search = "";
		return `${parsed.toString()}[redacted-query]`;
	} catch {
		return url;
	}
}

/** Copy of `headers` with every credential value replaced by `[redacted]`; shared by every persisted dump. */
export function redactHeaders<T>(headers: Record<string, T> | undefined): Record<string, T | string> | undefined {
	if (!headers) {
		return undefined;
	}

	const redacted: Record<string, T | string> = {};
	for (const [key, value] of Object.entries(headers)) {
		if (SENSITIVE_HEADER_PATTERN.test(key)) {
			redacted[key] = "[redacted]";
			continue;
		}
		redacted[key] = value;
	}
	return redacted;
}

interface CapturedHttpErrorText {
	/** Provider-supplied message with the envelope's structured fields removed. */
	core: string;
	/** `core` followed by the `(type=… param=… code=…)` suffix when the payload carries one. */
	text: string;
	/** Suffix alone, leading space included; absent when the payload has no type/param/code. */
	suffix?: string;
}

function formatCapturedHttpErrorParts(
	captured: CapturedHttpErrorResponse | undefined,
): CapturedHttpErrorText | undefined {
	if (!captured) return undefined;
	const bodyText = captured.bodyText?.trim();
	if (!bodyText) return undefined;
	const payload = parseCapturedErrorPayload(captured);
	if (!payload) return { core: bodyText, text: bodyText };

	const errorPayload = getObjectProperty(payload, "error") ?? payload;
	// {"error": "string"} — the error value is a plain string, not a nested object.
	// Fall back to it when the structured fields ("message", etc.) are absent.
	const stringError = errorPayload === payload ? getStringProperty(payload, "error") : undefined;
	const core =
		getStringProperty(errorPayload, "message") ?? getStringProperty(payload, "message") ?? stringError ?? bodyText;
	const extras = [
		getStringProperty(errorPayload, "type") ?? getStringProperty(payload, "type"),
		getStringProperty(errorPayload, "param") ?? getStringProperty(payload, "param"),
		getStringProperty(errorPayload, "code") ?? getStringProperty(payload, "code"),
	]
		.filter(Boolean)
		.map((value, index) => {
			if (index === 0) return `type=${value}`;
			if (index === 1) return `param=${value}`;
			return `code=${value}`;
		});
	if (extras.length === 0) return { core, text: core };
	const suffix = ` (${extras.join(" ")})`;
	return { core, text: `${core}${suffix}`, suffix };
}

function parseCapturedErrorPayload(captured: CapturedHttpErrorResponse): Record<string, unknown> | undefined {
	if (isRecord(captured.bodyJson)) {
		return captured.bodyJson;
	}
	if (!captured.bodyText) return undefined;
	try {
		const parsed = JSON.parse(captured.bodyText);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function getObjectProperty(value: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
	const property = value[key];
	return isRecord(property) ? property : undefined;
}

function getStringProperty(value: Record<string, unknown>, key: string): string | undefined {
	const property = value[key];
	return typeof property === "string" && property.trim().length > 0 ? property : undefined;
}
