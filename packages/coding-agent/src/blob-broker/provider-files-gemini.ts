import type { Model } from "@oh-my-pi/pi-ai";
import {
	deleteGeminiFile,
	GEMINI_FILES_RESOURCE_URL,
	isOfficialGeminiFilesBaseUrl,
	uploadGeminiFile,
} from "@oh-my-pi/pi-ai/providers/google-files";
import type { ProviderFileClient, ProviderFileHandle, ProviderFileUploadRequest } from "./provider-file-types";
import type { FetchImpl } from "./uploader-runtime";

function isOfficialGeminiModel(model: Model): boolean {
	return (
		model.provider === "google" && model.api === "google-generative-ai" && isOfficialGeminiFilesBaseUrl(model.baseUrl)
	);
}

/**
 * Create a native Gemini Files API client for a direct Google Generative AI model.
 * Unsupported model transports return `null` without issuing a network request.
 */
export function createGeminiProviderFileClient(
	model: Model,
	credential: string,
	fetchImpl: FetchImpl = globalThis.fetch,
): ProviderFileClient | null {
	if (!isOfficialGeminiModel(model)) return null;
	if (credential.trim().length === 0) throw new Error("Gemini Files API credential is required");

	return {
		provider: "google",
		async upload(request: ProviderFileUploadRequest): Promise<ProviderFileHandle> {
			const file = await uploadGeminiFile({
				apiKey: credential,
				mimeType: request.mimeType,
				body: request.bytes,
				byteLength: request.bytes.byteLength,
				filename: request.filename,
				baseUrl: GEMINI_FILES_RESOURCE_URL,
				fetch: fetchImpl,
				signal: request.signal,
				waitForActive: false,
			});
			return {
				provider: "google",
				id: file.name,
				uri: file.uri,
				mimeType: file.mimeType,
				bytes: request.bytes.byteLength,
				expiresAt: file.expiresAt,
				delete: {
					method: "DELETE",
					url: `${GEMINI_FILES_RESOURCE_URL}/${file.name}`,
					headers: { "x-goog-api-key": credential },
				},
			};
		},
		async delete(handle: ProviderFileHandle): Promise<void> {
			if (handle.provider !== "google") {
				throw new Error("Gemini Files API cannot delete a handle from another provider");
			}
			const fileName = handle.id;
			if (typeof fileName !== "string" || !/^files\/[^/]+$/.test(fileName)) {
				throw new Error("Gemini Files API delete requires a valid file name");
			}
			await deleteGeminiFile({
				apiKey: credential,
				fileName,
				baseUrl: GEMINI_FILES_RESOURCE_URL,
				fetch: fetchImpl,
			});
		},
	};
}
