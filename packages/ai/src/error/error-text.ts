import type { AssistantMessage } from "../types";

type ErrorTextFields = Pick<AssistantMessage, "errorMessage" | "errorClassificationMessage">;

/**
 * Recovery-classification text for a failed turn: `errorClassificationMessage`
 * when the producer kept display-only diagnostics (such as a local
 * request-dump path or provider explanation) out of decisions, else
 * `errorMessage`. A thrown error keeps its shown text in `message` and, when
 * that text adds such diagnostics, its classification text on its own
 * `errorClassificationMessage`. Every decision about a failed turn or such an
 * error reads this rather than the shown text directly.
 */
export function errorClassificationText(error: Error & ErrorTextFields): string;
export function errorClassificationText(message: ErrorTextFields | undefined | null): string | undefined;
export function errorClassificationText(message: ErrorTextFields | undefined | null): string | undefined {
	if (!message) return undefined;
	if (message instanceof Error) return message.errorClassificationMessage ?? message.message;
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
