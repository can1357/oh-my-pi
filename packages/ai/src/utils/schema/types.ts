export type JsonObject = Record<string, unknown>;

export function isJsonObject(value: unknown): value is JsonObject {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** True when `value` is a plain JSON object with no own enumerable keys. */
export function isJsonObjectEmpty(value: JsonObject): boolean {
	return Object.keys(value).length === 0;
}

/**
 * Define one own enumerable JSON key. Plain assignment invokes the legacy
 * `__proto__` setter for that name, replacing the target's prototype instead
 * of copying the property; `defineProperty` keeps it as the own data property
 * `JSON.parse` produces.
 */
export function setJsonObjectKey(target: JsonObject, key: string, value: unknown): void {
	if (key === "__proto__") {
		Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
		return;
	}
	target[key] = value;
}
