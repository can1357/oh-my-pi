import { getCustomApi } from "../api-registry";
import { getProviderHooks } from "../provider-hooks";
import type { Api, Model } from "../types";

/**
 * Whether `streamSimple` reports through `onRateLimitRetrySkipped` every 429
 * resend that `StreamOptions.retryRateLimits: false` makes it skip for this
 * model. The built-in providers report each resend they skip; one that never
 * honors the option skips none. A pi-native model's callback does not cross
 * the wire to the gateway that answers it, and a custom API or a provider
 * stream hook runs its own client, so none of them is assumed to report.
 */
export function reportsSkippedRateLimitRetries(model: Model<Api>): boolean {
	return model.transport !== "pi-native" && !getCustomApi(model.api) && !getProviderHooks(model.provider)?.stream;
}

/**
 * Whether `streamSimple` returns a rate limit (HTTP 429) for this model after
 * one request when `StreamOptions.retryRateLimits` is `false`, as an HTTP
 * status or inside the stream (apart from the exceptions that option lists),
 * and reports each resend it skipped ({@link reportsSkippedRateLimitRetries}).
 * The answer follows the API whose implementation sends the request. A
 * provider that wraps one of these APIs gets the same answer through the API
 * its catalog route assigns: every GitLab Duo model is `anthropic-messages`,
 * `openai-completions` or `openai-responses`.
 */
export function supportsRateLimitRetryControl(model: Model<Api>): boolean {
	if (!reportsSkippedRateLimitRetries(model)) return false;
	return (
		model.api === "anthropic-messages" ||
		model.api === "openai-completions" ||
		model.api === "openai-responses" ||
		model.api === "azure-openai-responses" ||
		model.api === "openrouter"
	);
}
