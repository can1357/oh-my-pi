import type { ResolvedApiKey } from "../auth-retry";
import type { AssistantMessage } from "../types";

/**
 * Which config-list entry served a request, as its `ResolvedApiKey.configEntryId`.
 * An enumerable symbol key: object-spread snapshots of the message keep it, and
 * `JSON.stringify` leaves it out of session history.
 */
export const kRequestConfigEntry = Symbol("request-config-entry");

type StampedAssistantMessage = AssistantMessage & { [kRequestConfigEntry]?: string };

/** Record on `message` the config-list entry that served its request. */
export function stampRequestConfigEntry(message: AssistantMessage, configEntryId: string): void {
	(message as StampedAssistantMessage)[kRequestConfigEntry] = configEntryId;
}

/** The credential that served a failed request, for `limits.markReached` and `limits.rotate`. */
export function failedRequestCredential(
	message: AssistantMessage,
): Pick<ResolvedApiKey, "credentialId" | "configEntryId"> {
	if (message.credentialId !== undefined) return { credentialId: message.credentialId };
	return { configEntryId: (message as StampedAssistantMessage)[kRequestConfigEntry] };
}
