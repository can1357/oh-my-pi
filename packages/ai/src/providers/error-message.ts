import type { Api, Model } from "../types";
import { createInitialAssistantMessage } from "./assistant-stream";

export function createProviderErrorMessage(model: Model<Api>, err: unknown) {
	const errorMessage = err instanceof Error ? err.message : String(err);
	return {
		...createInitialAssistantMessage(model.api, model.provider, model.id),
		errorMessage,
		stopReason: "error" as const,
	};
}
