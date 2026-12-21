import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";

/**
 * The root a runner appends its path to: `model.baseUrl` without trailing slashes. A model whose
 * root is empty or only whitespace has none, and a request built on it would be relative, so this
 * throws the same "did not resolve a base URL" configuration error the chat transports throw,
 * before anything is sent.
 */
export function requestBaseUrl(model: Pick<Model<Api>, "provider" | "id" | "baseUrl">): string {
	if (!model.baseUrl?.trim()) {
		throw new AIError.ConfigurationError(`${model.provider}/${model.id} did not resolve a base URL`);
	}
	return model.baseUrl.replace(/\/+$/, "");
}
