/**
 * Prime Inference API key login (`login "custom" hook="prime-inference"`).
 *
 * Opens `https://app.primeintellect.ai/dashboard/tokens`, prompts for the key,
 * and validates `data.scope.inference.write === true` against
 * `GET https://api.primeintellect.ai/api/v1/user/whoami`. `/v1/models` answers
 * 200 without a key, so whoami validates the key without spending tokens.
 */
import { isRecord, ptree } from "@oh-my-pi/pi-utils";
import * as AIError from "../../error";
import { ProviderHttpError } from "../../error/classes";
import { throwIfCancelled } from "../engine/common";
import type { OAuthController } from "./types";

const PROVIDER = "prime-inference";
const PROVIDER_LABEL = "Prime Inference";
const PRIME_TOKENS_URL = "https://app.primeintellect.ai/dashboard/tokens";
const WHOAMI_URL = "https://api.primeintellect.ai/api/v1/user/whoami";
const REQUEST_TIMEOUT_MS = 15_000;

function readErrorMessage(payload: unknown, rawText: string, status: number): string {
	if (isRecord(payload)) {
		if (isRecord(payload.error) && typeof payload.error.message === "string" && payload.error.message.trim()) {
			return payload.error.message.trim();
		}
		for (const field of ["detail", "message"] as const) {
			const value = payload[field];
			if (typeof value === "string" && value.trim()) return value.trim();
		}
	}
	const trimmed = rawText.trim();
	return trimmed || `HTTP ${status}`;
}

/** Validates a Prime Inference API key against `/api/v1/user/whoami` and requires `scope.inference.write`. */
export async function validatePrimeInferenceApiKey(
	apiKey: string,
	options: Pick<OAuthController, "signal" | "fetch"> = {},
): Promise<void> {
	throwIfCancelled(options.signal);
	const fetchImpl = options.fetch ?? fetch;
	let response: Response;
	let rawText = "";
	let payload: unknown;
	try {
		response = await fetchImpl(WHOAMI_URL, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${apiKey}`,
				Accept: "application/json",
			},
			signal: ptree.combineSignals(options.signal, REQUEST_TIMEOUT_MS),
		});
		rawText = await response.text();
		payload = rawText ? JSON.parse(rawText) : undefined;
	} catch (error) {
		throwIfCancelled(options.signal);
		if (error instanceof SyntaxError) {
			throw new AIError.OAuthError("Prime Intellect whoami returned an invalid response", {
				kind: "validation",
				provider: PROVIDER,
			});
		}
		throw error;
	}

	if (!response.ok) {
		const detail = readErrorMessage(payload, rawText, response.status);
		throw new ProviderHttpError(
			`${PROVIDER_LABEL} API key validation failed (${response.status}): ${detail}`,
			response.status,
			{ headers: response.headers },
		);
	}
	if (!isRecord(payload) || !isRecord(payload.data)) {
		throw new AIError.OAuthError("Prime Intellect whoami response is missing user data", {
			kind: "validation",
			provider: PROVIDER,
		});
	}
	const scope = payload.data.scope;
	if (!isRecord(scope)) {
		throw new AIError.OAuthError("Prime Intellect token is missing permission scope data", {
			kind: "entitlement",
			provider: PROVIDER,
		});
	}
	const inference = scope.inference;
	if (!isRecord(inference) || inference.write !== true) {
		throw new AIError.OAuthError("Prime Intellect API key does not have Inference write permission", {
			kind: "entitlement",
			provider: PROVIDER,
		});
	}
}

/** `login "custom" hook="prime-inference"`: opens the Prime Intellect tokens page and validates the pasted key. */
export async function loginPrimeInference(ctrl: OAuthController): Promise<string> {
	if (!ctrl.onPrompt) {
		throw new AIError.OnPromptRequiredError(PROVIDER_LABEL);
	}
	ctrl.onAuth?.({
		url: PRIME_TOKENS_URL,
		instructions:
			"Create or copy an API key with Inference write permission from Prime Intellect (Settings > API Keys)",
	});
	const answer = await ctrl.onPrompt({
		message: "Paste your Prime Inference API key",
		placeholder: "pit_...",
	});
	throwIfCancelled(ctrl.signal);
	const trimmed = answer.trim().replace(/^bearer\b\s*/i, "");
	if (!trimmed) {
		throw new AIError.ApiKeyRequiredError();
	}
	ctrl.onProgress?.("Validating Prime Inference API key...");
	await validatePrimeInferenceApiKey(trimmed, ctrl);
	return trimmed;
}
