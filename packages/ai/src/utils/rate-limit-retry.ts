import { getCustomApi } from "../api-registry";
import { getProviderHooks } from "../provider-hooks";
import type { Api, Model } from "../types";

/**
 * Whether `streamSimple` returns a rate limit (HTTP 429) for this model after
 * one request when `StreamOptions.retryRateLimits` is `false`. A pi-native
 * model is answered by a gateway that resolves its own model, and a custom API
 * or a provider stream hook runs its own client, so none of them is assumed to
 * honor the option.
 */
export function supportsRateLimitRetryControl(model: Model<Api>): boolean {
	if (model.transport === "pi-native" || getCustomApi(model.api) || getProviderHooks(model.provider)?.stream) {
		return false;
	}
	if (model.provider === "gitlab-duo") return true;
	return (
		model.api === "anthropic-messages" ||
		model.api === "openai-completions" ||
		model.api === "openai-responses" ||
		model.api === "azure-openai-responses"
	);
}
