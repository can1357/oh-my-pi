/**
 * Shared Gemini Files API transport (`POST /upload/v1beta/files`, `GET/DELETE /v1beta/files/{id}`).
 *
 * Used by both `packages/ai/src/judgment/media-session.ts` (for multimodal Gemini
 * Decisions uploads with PROCESSING->ACTIVE polling) and
 * `packages/coding-agent/src/blob-broker/provider-files-gemini.ts` (for chat image uploads).
 */
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { isRecord } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";

export const GEMINI_FILES_ORIGIN = "https://generativelanguage.googleapis.com";
export const GEMINI_FILES_UPLOAD_URL = `${GEMINI_FILES_ORIGIN}/upload/v1beta/files`;
export const GEMINI_FILES_RESOURCE_URL = `${GEMINI_FILES_ORIGIN}/v1beta`;

const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;
const DEFAULT_PROCESSING_TIMEOUT_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;

export type GeminiFileStage = "upload-start" | "upload" | "poll" | "delete";

/** Stage-tagged error from the Gemini Files API, distinct from decision-model inference rejections. */
export class GeminiFilesError extends Error {
	override readonly name = "GeminiFilesError";
	readonly stage: GeminiFileStage;
	readonly status?: number;

	constructor(message: string, stage: GeminiFileStage, status?: number) {
		super(message);
		this.stage = stage;
		this.status = status;
	}
}

export interface GeminiFileResource {
	name: string;
	uri: string;
	mimeType: string;
	state: string;
	expiresAt: number;
}

export interface GeminiFileUploadOptions {
	apiKey: string;
	mimeType: string;
	body: Uint8Array | Blob;
	byteLength: number;
	filename?: string;
	/** Base URL of the Gemini API (e.g. `https://generativelanguage.googleapis.com/v1beta`). */
	baseUrl?: string;
	fetch?: FetchImpl;
	signal?: AbortSignal;
	/** Timeout for upload initiation and byte transfer; defaults to 120s. */
	uploadTimeoutMs?: number;
	/** Timeout for polling `PROCESSING -> ACTIVE`; defaults to 60s. */
	processingTimeoutMs?: number;
	/** Poll interval in milliseconds while `PROCESSING`; defaults to 1000ms. */
	pollIntervalMs?: number;
	/**
	 * When true (default), polls `PROCESSING` files until `ACTIVE`.
	 * When false, rejects immediately if the finalized file is not already `ACTIVE`.
	 */
	waitForActive?: boolean;
	/**
	 * Invoked immediately after finalize returns a valid `files/<id>` name, BEFORE polling,
	 * so callers can register cleanup ownership even if polling fails or is aborted.
	 */
	onCreated?: (fileName: string) => void;
}

export interface GeminiFileDeleteOptions {
	apiKey: string;
	fileName: string;
	baseUrl?: string;
	fetch?: FetchImpl;
	timeoutMs?: number;
}

/** Whether `baseUrl` targets Google's official `/v1beta` Gemini API origin without custom ports or credentials. */
export function isOfficialGeminiFilesBaseUrl(baseUrl: string): boolean {
	try {
		const url = new URL(baseUrl);
		return (
			url.protocol === "https:" &&
			url.hostname === "generativelanguage.googleapis.com" &&
			url.port === "" &&
			url.username === "" &&
			url.password === "" &&
			url.pathname.replace(/\/+$/, "") === "/v1beta" &&
			url.search === "" &&
			url.hash === ""
		);
	} catch {
		return false;
	}
}

function uploadEndpointFor(baseUrl: string): string {
	const url = new URL(baseUrl.replace(/\/+$/, ""));
	const trimmedPath = url.pathname.replace(/\/+$/, "");
	if (trimmedPath.includes("/upload/")) {
		url.pathname = `${trimmedPath}/files`;
	} else if (trimmedPath) {
		url.pathname = `/upload${trimmedPath}/files`;
	} else {
		url.pathname = "/upload/v1beta/files";
	}
	return url.toString();
}

function resourceEndpointFor(baseUrl: string, fileName: string): string {
	const normalized = baseUrl.replace(/\/+$/, "");
	return `${normalized}/${fileName.replace(/^\/+/, "")}`;
}

function extractFileName(payload: unknown): string | undefined {
	if (!isRecord(payload)) return undefined;
	const file = isRecord(payload.file) ? payload.file : payload;
	return typeof file.name === "string" && /^files\/[^/]+$/.test(file.name) ? file.name : undefined;
}

function parseFilePayload(payload: unknown, stage: GeminiFileStage): GeminiFileResource {
	if (!isRecord(payload)) {
		throw new GeminiFilesError(`Gemini Files API ${stage} response is not a JSON object`, stage);
	}
	const file = isRecord(payload.file) ? payload.file : payload;
	const state = typeof file.state === "string" && file.state.length > 0 ? file.state : undefined;
	if (!state) throw new GeminiFilesError(`Gemini Files API ${stage} response is missing file.state`, stage);

	const name = extractFileName(payload);
	if (!name) {
		throw new GeminiFilesError(`Gemini Files API ${stage} response contains an invalid file.name`, stage);
	}
	const uri = typeof file.uri === "string" && file.uri.length > 0 ? file.uri : undefined;
	if (!uri) throw new GeminiFilesError(`Gemini Files API ${stage} response is missing file.uri`, stage);

	const mimeType = typeof file.mimeType === "string" && file.mimeType.length > 0 ? file.mimeType : undefined;
	if (!mimeType) throw new GeminiFilesError(`Gemini Files API ${stage} response is missing file.mimeType`, stage);

	const expirationTime =
		typeof file.expirationTime === "string" && file.expirationTime.length > 0 ? file.expirationTime : undefined;
	const expiresAt = expirationTime ? Date.parse(expirationTime) : Number.NaN;
	if (!Number.isFinite(expiresAt)) {
		throw new GeminiFilesError(`Gemini Files API ${stage} response contains an invalid file.expirationTime`, stage);
	}
	return { name, uri, mimeType, state, expiresAt };
}

async function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
	if (ms <= 0) return;
	signal?.throwIfAborted();
	const gate = Promise.withResolvers<void>();
	const timer = setTimeout(() => gate.resolve(), ms);
	timer.unref?.();
	const onAbort = (): void => {
		clearTimeout(timer);
		gate.reject(signal?.reason instanceof Error ? signal.reason : new AIError.AbortError("Gemini Files API aborted"));
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		await gate.promise;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

function remainingBudgetMs(deadline: number | undefined, stage: GeminiFileStage, message: string): number | undefined {
	if (deadline === undefined) return undefined;
	const remaining = deadline - Date.now();
	if (remaining <= 0) throw new GeminiFilesError(message, stage);
	return remaining;
}

async function parseJsonBody(response: Response, stage: GeminiFileStage): Promise<unknown> {
	try {
		return (await response.json()) as unknown;
	} catch {
		throw new GeminiFilesError(`Gemini Files API ${stage} response is not valid JSON`, stage);
	}
}

function combinedSignal(signal: AbortSignal | undefined, timeoutMs: number | undefined): AbortSignal | undefined {
	if (timeoutMs === undefined) return signal;
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function fetchGeminiStage(
	fetchImpl: FetchImpl,
	url: string,
	init: RequestInit,
	stage: GeminiFileStage,
	callerSignal: AbortSignal | undefined,
	messages: { abort: string; network: string; httpPrefix: string },
): Promise<Response> {
	let response: Response;
	try {
		response = await fetchImpl(url, init);
	} catch {
		if (callerSignal?.aborted) {
			throw callerSignal.reason instanceof Error ? callerSignal.reason : new AIError.AbortError(messages.abort);
		}
		throw new GeminiFilesError(messages.network, stage);
	}
	if (!response.ok) {
		throw new GeminiFilesError(`${messages.httpPrefix} ${response.status}`, stage, response.status);
	}
	return response;
}

/**
 * Upload a file via Google's resumable Gemini Files API, optionally polling until `ACTIVE`.
 * Accepts `Uint8Array` or `Blob` so large local videos stream without extra copies.
 */
export async function uploadGeminiFile(options: GeminiFileUploadOptions): Promise<GeminiFileResource> {
	const apiKey = options.apiKey.trim();
	if (apiKey.length === 0) throw new GeminiFilesError("Gemini Files API credential is required", "upload-start");

	const fetchImpl = options.fetch ?? fetch;
	const baseUrl = (options.baseUrl ?? GEMINI_FILES_RESOURCE_URL).replace(/\/+$/, "");
	const waitForActive = options.waitForActive ?? true;
	const uploadTimeoutMs = options.uploadTimeoutMs ?? (waitForActive ? DEFAULT_UPLOAD_TIMEOUT_MS : undefined);
	const processingTimeoutMs = options.processingTimeoutMs ?? DEFAULT_PROCESSING_TIMEOUT_MS;
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const uploadDeadline = uploadTimeoutMs !== undefined ? Date.now() + uploadTimeoutMs : undefined;

	options.signal?.throwIfAborted();

	const startResponse = await fetchGeminiStage(
		fetchImpl,
		uploadEndpointFor(baseUrl),
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Goog-Upload-Command": "start",
				"X-Goog-Upload-Header-Content-Length": String(options.byteLength),
				"X-Goog-Upload-Header-Content-Type": options.mimeType,
				"X-Goog-Upload-Protocol": "resumable",
				"x-goog-api-key": apiKey,
			},
			body: JSON.stringify(options.filename ? { file: { display_name: options.filename } } : { file: {} }),
			signal: combinedSignal(
				options.signal,
				remainingBudgetMs(uploadDeadline, "upload-start", "Gemini Files API upload timed out"),
			),
		},
		"upload-start",
		options.signal,
		{
			abort: "Gemini Files API upload aborted",
			network: "Gemini Files API upload initialization request failed",
			httpPrefix: "Gemini Files API upload initialization failed with HTTP",
		},
	);

	const uploadUrl = startResponse.headers.get("X-Goog-Upload-URL")?.trim();
	if (!uploadUrl) {
		throw new GeminiFilesError(
			"Gemini Files API upload initialization response is missing X-Goog-Upload-URL",
			"upload-start",
		);
	}

	const finalizeResponse = await fetchGeminiStage(
		fetchImpl,
		uploadUrl,
		{
			method: "POST",
			headers: {
				"Content-Length": String(options.byteLength),
				"X-Goog-Upload-Command": "upload, finalize",
				"X-Goog-Upload-Offset": "0",
			},
			body: options.body,
			signal: combinedSignal(
				options.signal,
				remainingBudgetMs(uploadDeadline, "upload", "Gemini Files API upload timed out"),
			),
		},
		"upload",
		options.signal,
		{
			abort: "Gemini Files API upload aborted",
			network: "Gemini Files API upload finalization request failed",
			httpPrefix: "Gemini Files API upload finalization failed with HTTP",
		},
	);

	const finalizedBody = await parseJsonBody(finalizeResponse, "upload");
	// Register ownership as soon as a valid `files/<id>` name is returned, even if other envelope fields fail validation.
	const createdName = extractFileName(finalizedBody);
	if (createdName) options.onCreated?.(createdName);

	const finalized = parseFilePayload(finalizedBody, "upload");
	if (finalized.state === "ACTIVE") return finalized;
	if (finalized.state === "FAILED") {
		throw new GeminiFilesError(`Gemini Files API processing failed for ${finalized.name}`, "poll");
	}
	if (!waitForActive) {
		// Caller cannot take ownership without `onCreated`; clean up best-effort before rejecting.
		if (!options.onCreated) {
			await deleteGeminiFile({
				apiKey,
				fileName: finalized.name,
				baseUrl,
				fetch: fetchImpl,
				timeoutMs: 5_000,
			}).catch(() => {});
		}
		throw new GeminiFilesError("Gemini Files API finalized file state is not ACTIVE", "upload");
	}

	const deadline = Date.now() + processingTimeoutMs;
	const statusUrl = resourceEndpointFor(baseUrl, finalized.name);
	while (Date.now() < deadline) {
		const waitMs = Math.min(pollIntervalMs, deadline - Date.now());
		if (waitMs <= 0) break;
		await abortableSleep(waitMs, options.signal);
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;

		const pollResponse = await fetchGeminiStage(
			fetchImpl,
			statusUrl,
			{
				method: "GET",
				headers: { "x-goog-api-key": apiKey },
				signal: combinedSignal(options.signal, remaining),
			},
			"poll",
			options.signal,
			{
				abort: "Gemini Files API polling aborted",
				network: `Gemini Files API poll request failed for ${finalized.name}`,
				httpPrefix: "Gemini Files API poll failed with HTTP",
			},
		);
		const polled = parseFilePayload(await parseJsonBody(pollResponse, "poll"), "poll");
		if (polled.state === "ACTIVE") return polled;
		if (polled.state === "FAILED") {
			throw new GeminiFilesError(`Gemini Files API processing failed for ${finalized.name}`, "poll");
		}
	}

	throw new GeminiFilesError(`Gemini Files API timed out waiting for ${finalized.name} to become ACTIVE`, "poll");
}

/** Delete an uploaded Gemini Files API resource (`files/<id>`). */
export async function deleteGeminiFile(options: GeminiFileDeleteOptions): Promise<void> {
	const apiKey = options.apiKey.trim();
	if (apiKey.length === 0) throw new GeminiFilesError("Gemini Files API credential is required", "delete");
	if (typeof options.fileName !== "string" || !/^files\/[^/]+$/.test(options.fileName)) {
		throw new GeminiFilesError("Gemini Files API delete requires a valid file name", "delete");
	}
	const fetchImpl = options.fetch ?? fetch;
	const baseUrl = (options.baseUrl ?? GEMINI_FILES_RESOURCE_URL).replace(/\/+$/, "");
	let response: Response;
	try {
		response = await fetchImpl(resourceEndpointFor(baseUrl, options.fileName), {
			method: "DELETE",
			headers: { "x-goog-api-key": apiKey },
			...(options.timeoutMs !== undefined ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
		});
	} catch {
		throw new GeminiFilesError("Gemini Files API delete request failed", "delete");
	}
	if (!response.ok) {
		throw new GeminiFilesError(
			`Gemini Files API delete failed with HTTP ${response.status}`,
			"delete",
			response.status,
		);
	}
}
