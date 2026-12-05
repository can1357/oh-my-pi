import type { AssistantMessage } from "../types";

type ErrorTextFields = Pick<AssistantMessage, "errorMessage" | "errorClassificationMessage">;

/**
 * Recovery-classification text for a failed turn: `errorClassificationMessage`
 * when the producer kept display-only diagnostics (such as a local
 * request-dump path or provider explanation) out of decisions, else
 * `errorMessage`. Every decision about a failed turn reads this rather than
 * `errorMessage` directly.
 */
export function errorClassificationText(message: ErrorTextFields | undefined | null): string | undefined {
	if (!message) return undefined;
	return message.errorClassificationMessage ?? message.errorMessage;
}

/**
 * Read `errorClassificationMessage` (falling back to `errorMessage`) from an
 * untyped failure record, or `undefined` when `value` carries neither as a
 * string.
 */
export function errorClassificationTextFromRecord(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	if ("errorClassificationMessage" in value && typeof value.errorClassificationMessage === "string") {
		return value.errorClassificationMessage;
	}
	if ("errorMessage" in value && typeof value.errorMessage === "string") {
		return value.errorMessage;
	}
	return undefined;
}

/**
 * Clear a failed turn's displayed error text and its separate classification
 * text together, so neither outlives the other on a retried or recovered turn.
 */
export function clearErrorText(message: ErrorTextFields): void {
	message.errorMessage = undefined;
	message.errorClassificationMessage = undefined;
}
