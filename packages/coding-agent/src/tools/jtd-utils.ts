/**
 * JSON Type Definition (JTD) primitive types and schema-form guards.
 * @see https://datatracker.ietf.org/doc/html/rfc8927
 */
import { isRecord } from "@oh-my-pi/pi-utils";

export type JTDPrimitive =
	| "boolean"
	| "string"
	| "timestamp"
	| "float32"
	| "float64"
	| "int8"
	| "uint8"
	| "int16"
	| "uint16"
	| "int32"
	| "uint32";

function hasKey<K extends string>(schema: unknown, key: K): schema is Record<K, unknown> {
	return typeof schema === "object" && schema !== null && key in schema;
}

export function isJTDType(schema: unknown): schema is { type: JTDPrimitive } {
	return hasKey(schema, "type");
}

export function isJTDEnum(schema: unknown): schema is { enum: string[] } {
	return hasKey(schema, "enum") && Array.isArray(schema.enum);
}

export function isJTDElements(schema: unknown): schema is { elements: unknown } {
	return hasKey(schema, "elements");
}

export function isJTDValues(schema: unknown): schema is { values: unknown } {
	return hasKey(schema, "values");
}

export function isJTDProperties(
	schema: unknown,
): schema is { properties?: Record<string, unknown>; optionalProperties?: Record<string, unknown> } {
	return hasKey(schema, "properties") || hasKey(schema, "optionalProperties");
}

export function isJTDDiscriminator(
	schema: unknown,
): schema is { discriminator: string; mapping: Record<string, unknown> } {
	return (
		hasKey(schema, "discriminator") &&
		hasKey(schema, "mapping") &&
		typeof schema.discriminator === "string" &&
		isRecord(schema.mapping)
	);
}

export function isJTDRef(schema: unknown): schema is { ref: string } {
	return hasKey(schema, "ref");
}
