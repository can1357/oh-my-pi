export function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Reads an own string-valued property without invoking accessors. */
export function stringProperty(value: object, key: string): string | undefined {
	const field = Object.getOwnPropertyDescriptor(value, key)?.value;
	return typeof field === "string" ? field : undefined;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
	return isRecord(value) ? value : null;
}

/** `value` when it is a non-empty string, else `undefined`. */
export function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Message text of a thrown value: `Error.message` for errors, `String(value)` otherwise.
 * `String()` can itself throw (a null-prototype object, a throwing `toString`); that error propagates.
 */
export function errorMessage(value: unknown): string {
	return value instanceof Error ? value.message : String(value);
}

/**
 * A thrown value as an `Error`. Never throws itself: a value `String()` rejects (a null-prototype object,
 * a throwing `toString`) becomes a generic error, so a catch block converting it cannot mask the original.
 */
export function toError(value: unknown): Error {
	if (value instanceof Error) return value;
	try {
		return new Error(String(value));
	} catch {
		return new Error("Non-error value thrown");
	}
}
