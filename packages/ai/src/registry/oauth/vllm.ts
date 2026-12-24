import * as AIError from "../../error";
import type { OAuthController } from "./types";

const DEFAULT_BASE_URL = "http://127.0.0.1:8000/v1";
/** Stored when the key prompt is left empty: a no-auth server, so it must never be sent as a bearer. */
export const DEFAULT_API_KEY = "vllm-local";

/**
 * Log in to a vLLM OpenAI-compatible server.
 *
 * The endpoint is prompted first (default: local no-auth server) because vLLM
 * servers are self-hosted at arbitrary URLs. The optional key falls back to
 * `vllm-local` for no-auth servers. Both are stored as JSON so request setup
 * targets the endpoint the user typed. An empty endpoint stores no `baseUrl`, so the model's configured or catalog URL still applies.
 */
export async function loginVllm(options: OAuthController): Promise<string> {
	if (!options.onPrompt) {
		throw new AIError.OnPromptRequiredError("vLLM");
	}

	options.onAuth?.({
		url: "https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html",
		instructions: "Paste your vLLM API key if your server requires auth. Leave empty for local no-auth mode.",
	});

	const baseUrlInput = await options.onPrompt({
		message: "Enter your vLLM OpenAI-compatible base URL",
		placeholder: DEFAULT_BASE_URL,
	});
	if (options.signal?.aborted) {
		throw new AIError.LoginCancelledError();
	}
	const typedBaseUrl = baseUrlInput.trim().replace(/\/+$/, "");

	const apiKeyInput = await options.onPrompt({
		message: "Paste your vLLM API key (optional for local no-auth)",
		placeholder: DEFAULT_API_KEY,
		secret: true,
	});
	if (options.signal?.aborted) {
		throw new AIError.LoginCancelledError();
	}
	const token = apiKeyInput.trim() || DEFAULT_API_KEY;

	return JSON.stringify(typedBaseUrl ? { token, baseUrl: typedBaseUrl } : { token });
}
