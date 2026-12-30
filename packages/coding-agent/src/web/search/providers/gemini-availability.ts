/** When the Gemini search provider can serve a model. Kept apart from `./gemini`, which `provider.ts` loads lazily. */
import type { Api, AuthStorage, Model } from "@oh-my-pi/pi-ai";
import { $env } from "@oh-my-pi/pi-utils";

/** The credential lookup these checks read: only `keys.source`. */
export type GeminiAuth = { readonly keys: Pick<AuthStorage["keys"], "source"> };

/** Origin of the Gemini Developer API, the `google` provider's default endpoint. */
const GEMINI_DEVELOPER_ORIGIN = "https://generativelanguage.googleapis.com";

/**
 * The GOOGLE_CLOUD_API_KEY that stands in for a missing Developer API key on the `google` provider.
 * Vertex keys only work on the Vertex endpoint, so the search sends them there, not to generativelanguage.
 * A custom base URL needs its own credential: its searches never go to Vertex instead. Origins are compared
 * whole because a proxy can carry Google's host in its path.
 */
export function vertexApiKey(authStorage: GeminiAuth, model: Model<Api>): string | undefined {
	if (model.api !== "google-generative-ai" || model.provider !== "google") return undefined;
	const baseUrl = model.baseUrl.trim();
	if (baseUrl && URL.parse(baseUrl)?.origin !== GEMINI_DEVELOPER_ORIGIN) return undefined;
	if (authStorage.keys.source("google") !== undefined) return undefined;
	return $env.GOOGLE_CLOUD_API_KEY || undefined;
}

/** Whether Gemini web search has a transport and a credential for `model`. */
export function geminiModelAvailable(authStorage: GeminiAuth, model: Model<Api>): boolean {
	if (model.api !== "google-generative-ai" && model.api !== "google-interactions") return false;
	return authStorage.keys.source(model.provider) !== undefined || vertexApiKey(authStorage, model) !== undefined;
}
