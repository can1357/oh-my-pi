import type { Model } from "@oh-my-pi/pi-ai";
import type { ProviderFileClient, ProviderFileHandle, ProviderFileUploadRequest } from "./provider-file-types";
import type { FetchImpl } from "./uploader-runtime";
import { sleepLong, untilAborted } from "@oh-my-pi/pi-utils";
import { boundedCleanup } from "../utils/bounded-cleanup";

const GEMINI_FILES_ORIGIN = "https://generativelanguage.googleapis.com";
const GEMINI_FILES_UPLOAD_URL = `${GEMINI_FILES_ORIGIN}/upload/v1beta/files`;
const GEMINI_FILES_RESOURCE_URL = `${GEMINI_FILES_ORIGIN}/v1beta`;

interface GeminiFileResource {
	name: string;
	uri: string;
	mimeType: string;
	expiresAt: number;
	state: string;
}

/** Polling of a file the Files API still processes after upload (videos finalize as `PROCESSING`). */
export interface GeminiFileProcessingOptions {
	/** Delay between state checks; default 2 s. */
	readonly pollIntervalMs?: number;
	/** Longest wait for `ACTIVE` before the upload is abandoned; default 15 min. */
	readonly maxWaitMs?: number;
	/** Deadline of the best-effort delete of an upload that failed or was abandoned; default 5 s. */
	readonly cleanupTimeoutMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_MAX_PROCESSING_WAIT_MS = 15 * 60_000;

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

function requireString(value: unknown, field: string, context: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`Gemini Files API ${context} response is missing ${field}`);
	}
	return value;
}

function parseFileResource(file: Record<string, unknown>, context: string): GeminiFileResource {
	const state = requireString(file.state, "file.state", context);
	const name = requireString(file.name, "file.name", context);
	if (!/^files\/[^/]+$/.test(name)) {
		throw new Error(`Gemini Files API ${context} response contains an invalid file.name`);
	}
	const uri = requireString(file.uri, "file.uri", context);
	const mimeType = requireString(file.mimeType, "file.mimeType", context);
	const expirationTime = requireString(file.expirationTime, "file.expirationTime", context);
	const expiresAt = Date.parse(expirationTime);
	if (!Number.isFinite(expiresAt)) {
		throw new Error(`Gemini Files API ${context} response contains an invalid file.expirationTime`);
	}
	return { name, uri, mimeType, expiresAt, state };
}

/** Whether `model` is a direct AI Studio (`google`, API key) model on the official v1beta endpoint. */
export function isOfficialGeminiModel(model: Model): boolean {
	if (model.provider !== "google" || model.api !== "google-generative-ai") return false;
	try {
		const baseUrl = new URL(model.baseUrl);
		return (
			baseUrl.protocol === "https:" &&
			baseUrl.hostname === "generativelanguage.googleapis.com" &&
			baseUrl.port === "" &&
			baseUrl.username === "" &&
			baseUrl.password === "" &&
			baseUrl.pathname.replace(/\/+$/, "") === "/v1beta" &&
			baseUrl.search === "" &&
			baseUrl.hash === ""
		);
	} catch {
		return false;
	}
}

/**
 * Create a native Gemini Files API client for a direct Google Generative AI model.
 * Unsupported model transports return `null` without issuing a network request.
 * Uploads resolve once the file is `ACTIVE`: a video finalizes as `PROCESSING`
 * and is polled until the service finishes; a file that fails or stalls is
 * deleted and the upload rejects.
 */
export function createGeminiProviderFileClient(
	model: Model,
	credential: string,
	fetchImpl: FetchImpl = globalThis.fetch,
	processing: GeminiFileProcessingOptions = {},
): ProviderFileClient | null {
	if (!isOfficialGeminiModel(model)) return null;
	if (credential.trim().length === 0) throw new Error("Gemini Files API credential is required");

	const deleteFile = async (name: string, signal?: AbortSignal): Promise<void> => {
		let response: Response;
		try {
			response = await fetchImpl(`${GEMINI_FILES_RESOURCE_URL}/${name}`, {
				method: "DELETE",
				headers: { "x-goog-api-key": credential },
				signal,
			});
		} catch {
			throw new Error("Gemini Files API delete request failed");
		}
		if (!response.ok) throw new Error(`Gemini Files API delete failed with HTTP ${response.status}`);
	};

	const awaitActive = async (initial: GeminiFileResource, signal: AbortSignal | undefined) => {
		const pollIntervalMs = processing.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
		// One deadline for the whole processing phase: the waits, the state requests and their bodies all observe it.
		const deadline = AbortSignal.timeout(processing.maxWaitMs ?? DEFAULT_MAX_PROCESSING_WAIT_MS);
		const phaseSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
		let file = initial;
		try {
			try {
				while (file.state === "PROCESSING" || file.state === "STATE_UNSPECIFIED") {
					await sleepLong(pollIntervalMs, phaseSignal);
					let response: Response;
					try {
						response = await fetchImpl(`${GEMINI_FILES_RESOURCE_URL}/${file.name}`, {
							method: "GET",
							headers: { "x-goog-api-key": credential },
							signal: phaseSignal,
						});
					} catch (error) {
						if (phaseSignal.aborted) throw error;
						throw new Error("Gemini Files API file state request failed");
					}
					if (!response.ok) {
						throw new Error(`Gemini Files API file state request failed with HTTP ${response.status}`);
					}
					const body = await untilAborted(phaseSignal, responseJson(response, "file state"));
					file = parseFileResource(body, "file state");
				}
			} catch (error) {
				if (deadline.aborted && !signal?.aborted) {
					throw new Error(`Gemini Files API did not finish processing ${file.name} in time`);
				}
				throw error;
			}
			if (file.state !== "ACTIVE") {
				throw new Error(`Gemini Files API could not process ${file.name} (state ${file.state})`);
			}
			return file;
		} catch (error) {
			// The bytes are already stored remotely; never leave an unusable upload behind.
			// Under its own deadline: the upload's signal may already have fired, and a stalled delete must not hold it.
			await boundedCleanup(signal => deleteFile(initial.name, signal), processing.cleanupTimeoutMs);
			throw error;
		}
	};

	return {
		provider: "google",
		async upload(request: ProviderFileUploadRequest): Promise<ProviderFileHandle> {
			const byteLength = request.bytes instanceof Blob ? request.bytes.size : request.bytes.byteLength;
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

			const finalized = await responseJson(finalizeResponse, "finalize");
			let file = parseFileResource(responseObject(finalized.file, "finalize file"), "finalize");
			if (file.state !== "ACTIVE") file = await awaitActive(file, request.signal);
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
		async delete(handle: ProviderFileHandle, signal?: AbortSignal): Promise<void> {
			if (handle.provider !== "google")
				throw new Error("Gemini Files API cannot delete a handle from another provider");
			const name = handle.id;
			if (typeof name !== "string" || !/^files\/[^/]+$/.test(name)) {
				throw new Error("Gemini Files API delete requires a valid file name");
			}
			await deleteFile(name, signal);
		},
	};
}
