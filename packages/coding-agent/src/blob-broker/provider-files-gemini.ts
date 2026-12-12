import type { Model } from "@oh-my-pi/pi-ai";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import { isOfficialGeminiModel } from "../utils/gemini-endpoint";
import type { ProviderFileClient, ProviderFileHandle, ProviderFileUploadRequest } from "./provider-file-types";
import type { FetchImpl } from "./uploader-runtime";

const GEMINI_FILES_ORIGIN = "https://generativelanguage.googleapis.com";
const GEMINI_FILES_UPLOAD_URL = `${GEMINI_FILES_ORIGIN}/upload/v1beta/files`;
const GEMINI_FILES_RESOURCE_URL = `${GEMINI_FILES_ORIGIN}/v1beta`;
const GEMINI_POLL_INITIAL_DELAY_MS = 500;
const GEMINI_POLL_MAX_DELAY_MS = 4_000;
const GEMINI_POLL_TIMEOUT_MS = 120_000;
const GEMINI_POLL_REQUEST_TIMEOUT_MS = 15_000;
const GEMINI_DELETE_TIMEOUT_MS = 10_000;

export interface GeminiProviderFileClientOptions {
	readonly pollInitialDelayMs?: number;
	readonly pollMaxDelayMs?: number;
	readonly pollTimeoutMs?: number;
	readonly pollRequestTimeoutMs?: number;
}

interface ParsedGeminiFileStatus {
	state: string;
	errorMessage?: string;
	resource: GeminiFileResource;
}

interface GeminiFileResource {
	name: string;
	uri: string;
	mimeType: string;
	expiresAt: number;
}

function responseObject(value: unknown, context: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`Gemini Files API ${context} response is not a JSON object`);
	}
	return value as Record<string, unknown>;
}

async function responseJson(response: Response, context: string): Promise<Record<string, unknown>> {
	try {
		return responseObject((await response.json()) as unknown, context);
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("Gemini Files API")) throw error;
		throw new Error(`Gemini Files API ${context} response is not valid JSON`);
	}
}

function requireString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`Gemini Files API finalize response is missing ${field}`);
	}
	return value;
}

function parseFileStatus(payload: Record<string, unknown>, context: string): ParsedGeminiFileStatus {
	const file = responseObject(payload.file ?? payload, `${context} file`);
	const state = requireString(file.state, "file.state");

	const name = requireString(file.name, "file.name");
	if (!/^files\/[^/]+$/.test(name)) {
		throw new Error(`Gemini Files API ${context} response contains an invalid file.name`);
	}
	const uri = requireString(file.uri, "file.uri");
	const mimeType = requireString(file.mimeType, "file.mimeType");
	const expirationTime = requireString(file.expirationTime, "file.expirationTime");
	const expiresAt = Date.parse(expirationTime);
	if (!Number.isFinite(expiresAt)) {
		throw new Error(`Gemini Files API ${context} response contains an invalid file.expirationTime`);
	}
	const errorMessage =
		typeof file.error === "object" &&
		file.error !== null &&
		"message" in file.error &&
		typeof file.error.message === "string"
			? file.error.message
			: undefined;
	return { state, errorMessage, resource: { name, uri, mimeType, expiresAt } };
}

async function deleteGeminiFile(name: string, credential: string, fetchImpl: FetchImpl): Promise<void> {
	let response: Response;
	try {
		response = await fetchImpl(`${GEMINI_FILES_RESOURCE_URL}/${name}`, {
			method: "DELETE",
			headers: { "x-goog-api-key": credential },
			signal: AbortSignal.timeout(GEMINI_DELETE_TIMEOUT_MS),
		});
	} catch {
		throw new Error("Gemini Files API delete request failed");
	}
	if (!response.ok) throw new Error(`Gemini Files API delete failed with HTTP ${response.status}`);
}

async function waitForGeminiFileActive(
	initial: ParsedGeminiFileStatus,
	credential: string,
	fetchImpl: FetchImpl,
	signal: AbortSignal | undefined,
	options: GeminiProviderFileClientOptions,
): Promise<GeminiFileResource> {
	let current = initial;
	const deadline = Date.now() + (options.pollTimeoutMs ?? GEMINI_POLL_TIMEOUT_MS);
	let delayMs = Math.max(0, options.pollInitialDelayMs ?? GEMINI_POLL_INITIAL_DELAY_MS);
	const maxDelayMs = Math.max(delayMs, options.pollMaxDelayMs ?? GEMINI_POLL_MAX_DELAY_MS);
	const requestTimeoutMs = options.pollRequestTimeoutMs ?? GEMINI_POLL_REQUEST_TIMEOUT_MS;
	try {
		while (current.state === "PROCESSING") {
			if (signal?.aborted) {
				throw new Error("Gemini Files API processing aborted");
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				throw new Error("Gemini Files API file processing timed out before reaching ACTIVE state");
			}
			if (delayMs > 0) {
				await untilAborted(signal, Bun.sleep(Math.min(delayMs, remaining)));
				delayMs = Math.min(delayMs * 2, maxDelayMs);
			}
			if (signal?.aborted) {
				throw new Error("Gemini Files API processing aborted");
			}
			let pollResponse: Response;
			// The file is uploaded already, so a poll that fails in passing is only tried again.
			try {
				pollResponse = await fetchImpl(`${GEMINI_FILES_RESOURCE_URL}/${current.resource.name}`, {
					method: "GET",
					headers: { "x-goog-api-key": credential },
					signal: AbortSignal.any([
						...(signal ? [signal] : []),
						AbortSignal.timeout(Math.max(1, Math.min(requestTimeoutMs, deadline - Date.now()))),
					]),
				});
			} catch {
				continue;
			}
			if (pollResponse.status === 429 || pollResponse.status >= 500) continue;
			if (!pollResponse.ok) {
				throw new Error(`Gemini Files API file status poll failed with HTTP ${pollResponse.status}`);
			}
			current = parseFileStatus(await responseJson(pollResponse, "poll"), "poll");
		}
		if (current.state === "FAILED") {
			throw new Error(
				current.errorMessage
					? `Gemini Files API processing failed: ${current.errorMessage}`
					: "Gemini Files API file processing failed",
			);
		}
		if (current.state !== "ACTIVE") {
			throw new Error(`Gemini Files API finalized file state is ${current.state}, expected ACTIVE`);
		}
		return current.resource;
	} catch (error) {
		// Best effort: a file left behind expires after 48 hours.
		await deleteGeminiFile(current.resource.name, credential, fetchImpl).catch(() => {});
		throw error;
	}
}

/**
 * Create a native Gemini Files API client for a direct Google Generative AI model.
 * Unsupported model transports return `null` without issuing a network request.
 */
export function createGeminiProviderFileClient(
	model: Model,
	credential: string,
	fetchImpl: FetchImpl = globalThis.fetch,
	options: GeminiProviderFileClientOptions = {},
): ProviderFileClient | null {
	if (!isOfficialGeminiModel(model)) return null;
	if (credential.trim().length === 0) throw new Error("Gemini Files API credential is required");

	return {
		provider: "google",
		supportedMediaTypes: ["image", "audio", "video_data"],
		async upload(request: ProviderFileUploadRequest): Promise<ProviderFileHandle> {
			const byteLength = request.bytes.byteLength;
			let startResponse: Response;
			try {
				startResponse = await fetchImpl(GEMINI_FILES_UPLOAD_URL, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Goog-Upload-Command": "start",
						"X-Goog-Upload-Header-Content-Length": String(byteLength),
						"X-Goog-Upload-Header-Content-Type": request.mimeType,
						"X-Goog-Upload-Protocol": "resumable",
						"x-goog-api-key": credential,
					},
					body: JSON.stringify(request.filename ? { file: { display_name: request.filename } } : { file: {} }),
					signal: request.signal,
				});
			} catch {
				throw new Error("Gemini Files API upload initialization request failed");
			}
			if (!startResponse.ok) {
				throw new Error(`Gemini Files API upload initialization failed with HTTP ${startResponse.status}`);
			}

			const uploadUrl = startResponse.headers.get("X-Goog-Upload-URL")?.trim();
			if (!uploadUrl)
				throw new Error("Gemini Files API upload initialization response is missing X-Goog-Upload-URL");

			let finalizeResponse: Response;
			try {
				finalizeResponse = await fetchImpl(uploadUrl, {
					method: "POST",
					headers: {
						"Content-Length": String(byteLength),
						"X-Goog-Upload-Command": "upload, finalize",
						"X-Goog-Upload-Offset": "0",
					},
					body: request.bytes,
					signal: request.signal,
				});
			} catch {
				throw new Error("Gemini Files API upload finalization request failed");
			}
			if (!finalizeResponse.ok) {
				throw new Error(`Gemini Files API upload finalization failed with HTTP ${finalizeResponse.status}`);
			}

			const finalized = parseFileStatus(await responseJson(finalizeResponse, "finalize"), "finalize");
			const file =
				finalized.state === "ACTIVE"
					? finalized.resource
					: await waitForGeminiFileActive(finalized, credential, fetchImpl, request.signal, options);
			return {
				provider: "google",
				id: file.name,
				uri: file.uri,
				mimeType: file.mimeType,
				bytes: byteLength,
				expiresAt: file.expiresAt,
				delete: {
					method: "DELETE",
					url: `${GEMINI_FILES_RESOURCE_URL}/${file.name}`,
					headers: { "x-goog-api-key": credential },
				},
			};
		},
		async delete(handle: ProviderFileHandle): Promise<void> {
			if (handle.provider !== "google")
				throw new Error("Gemini Files API cannot delete a handle from another provider");
			const name = handle.id;
			if (typeof name !== "string" || !/^files\/[^/]+$/.test(name)) {
				throw new Error("Gemini Files API delete requires a valid file name");
			}
			await deleteGeminiFile(name, credential, fetchImpl);
		},
	};
}
