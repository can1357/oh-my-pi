/**
 * Convert JSON Type Definition (JTD, RFC 8927) schemas to JSON Schema for model APIs.
 * @see https://datatracker.ietf.org/doc/html/rfc8927
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { JTDPrimitive } from "./jtd-utils.js";
import {
	isJTDDiscriminator,
	isJTDElements,
	isJTDEnum,
	isJTDProperties,
	isJTDRef,
	isJTDType,
	isJTDValues,
} from "./jtd-utils.js";

const primitiveMap: Record<JTDPrimitive, string> = {
	boolean: "boolean",
	string: "string",
	timestamp: "string", // ISO 8601
	float32: "number",
	float64: "number",
	int8: "integer",
	uint8: "integer",
	int16: "integer",
	uint16: "integer",
	int32: "integer",
	uint32: "integer",
};

/** JTD primitives JSON Schema never names (`int32`, `float64`, …). */
function isJTDOnlyType(type: unknown): boolean {
	return typeof type === "string" && type !== "boolean" && type !== "string" && Object.hasOwn(primitiveMap, type);
}

function convertSchema(schema: unknown): unknown {
	if (schema === null || typeof schema !== "object") return {};
	const converted = convertSchemaForm(schema);
	return "nullable" in schema && schema.nullable === true ? { anyOf: [converted, { type: "null" }] } : converted;
}

function convertSchemaForm(schema: unknown): unknown {
	if (isJTDEnum(schema)) return { enum: schema.enum };
	if (isJTDElements(schema)) return { type: "array", items: convertSchema(schema.elements) };
	if (isJTDType(schema)) return { type: primitiveMap[schema.type as JTDPrimitive] ?? schema.type };
	if (isJTDValues(schema)) return { type: "object", additionalProperties: convertSchema(schema.values) };
	if (isJTDProperties(schema)) {
		const properties: Record<string, unknown> = {};
		const declared: Record<string, unknown> = { ...schema.properties, ...schema.optionalProperties };
		for (const key in declared) {
			if (Object.hasOwn(declared, key)) properties[key] = convertSchema(declared[key]);
		}
		const required = Object.keys(schema.properties ?? {});
		return { type: "object", properties, additionalProperties: false, ...(required.length > 0 ? { required } : {}) };
	}
	if (isJTDDiscriminator(schema)) {
		const { discriminator } = schema;
		const oneOf = Object.entries(schema.mapping).map(([tag, props]) => {
			const converted = convertSchema(props) as Record<string, unknown>;
			const properties = (converted.properties || {}) as Record<string, unknown>;
			properties[discriminator] = { const: tag };
			const required = ((converted.required as string[]) || []).slice();
			if (!required.includes(discriminator)) required.push(discriminator);
			return { ...converted, properties, required };
		});
		return { oneOf };
	}
	if (isJTDRef(schema) && typeof schema.ref === "string") {
		// `$defs` keys keep raw names and the in-repo $ref resolvers only decode
		// `~0`/`~1` pointer tokens, so the name must not be percent-encoded.
		const name = schema.ref.replace(/~/g, "~0").replace(/\//g, "~1");
		return { $ref: `#/$defs/${name}` };
	}
	// Empty form accepts anything.
	return {};
}

/** Whether `test` holds for every own entry of `record`. */
function everyOwn(record: Record<string, unknown>, test: (value: unknown, key: string) => boolean): boolean {
	for (const key in record) {
		if (Object.hasOwn(record, key) && !test(record[key], key)) return false;
	}
	return true;
}

const isJTDSchemaMap = (map: unknown): boolean => map === undefined || (isRecord(map) && everyOwn(map, isJTDDocument));
const isString = (value: unknown): boolean => typeof value === "string";

/** RFC 8927 keywords whose values are constrained; `metadata` alone is opaque. */
const jtdKeywordValues: Record<string, (value: unknown) => boolean> = {
	type: value => typeof value === "string" && Object.hasOwn(primitiveMap, value),
	enum: value => Array.isArray(value) && value.every(isString),
	ref: isString,
	discriminator: isString,
	nullable: value => typeof value === "boolean",
	additionalProperties: value => typeof value === "boolean",
	elements: isJTDDocument,
	values: isJTDDocument,
	properties: isJTDSchemaMap,
	optionalProperties: isJTDSchemaMap,
	definitions: isJTDSchemaMap,
	mapping: isJTDSchemaMap,
};
const jtdValueKeys = Object.keys(jtdKeywordValues);

/**
 * Whether `schema` and every sub-schema stay inside the JTD grammar (RFC 8927 §2). Resolves
 * documents whose root parses as both formats: one JSON Schema-only keyword (`items`, `$ref`, …)
 * or `type` (`"object"`, `"integer"`, …) anywhere rules the whole document out.
 */
function isJTDDocument(schema: unknown): boolean {
	if (!isRecord(schema)) return false;
	for (const key in schema) {
		if (Object.hasOwn(schema, key) && key !== "metadata" && !Object.hasOwn(jtdKeywordValues, key)) return false;
	}
	// Known keywords constrain the declaration even when supplied by its prototype or non-enumerable.
	for (const key of jtdValueKeys) {
		if (key in schema && !jtdKeywordValues[key](schema[key])) return false;
	}
	return true;
}

/** Detect whether a schema is JTD (vs JSON Schema). */
export function isJTDSchema(schema: unknown): boolean {
	if (schema === null || typeof schema !== "object") return false;
	const obj = schema as Record<string, unknown>;
	if (["elements", "values", "optionalProperties", "discriminator", "ref"].some(key => key in obj)) return true;
	if (isJTDOnlyType(obj.type)) return true;
	// `properties` without `type` parses as both. Only the whole document separates them, because the
	// JTD reading is destructive: `convertSchema` keeps JTD keywords alone and drops the rest (#12893).
	return "properties" in obj && !("type" in obj) && isJTDDocument(obj);
}

function isUnambiguousJTDSchema(schema: Record<string, unknown>): boolean {
	if (
		isRecord(schema.elements) ||
		isRecord(schema.values) ||
		isRecord(schema.optionalProperties) ||
		typeof schema.ref === "string" ||
		isJTDOnlyType(schema.type)
	) {
		return true;
	}
	if (typeof schema.discriminator !== "string" || !isRecord(schema.mapping)) return false;
	return everyOwn(schema.mapping, variant => {
		if (!isRecord(variant)) return false;
		const forms = ["properties", "optionalProperties"].filter(key => Object.hasOwn(variant, key));
		return forms.length > 0 && forms.every(key => isRecord(variant[key]));
	});
}

/** Map every own entry of an array or record, copying the container only when an entry changes. */
function mapEntries<T extends object>(container: T, map: (value: unknown, key: string) => unknown): T {
	let copy: Record<string, unknown> | undefined;
	for (const key in container) {
		if (!Object.hasOwn(container, key)) continue;
		const value: unknown = container[key];
		const mapped = map(value, key);
		if (mapped === value) continue;
		copy ??= (Array.isArray(container) ? container.slice() : { ...container }) as Record<string, unknown>;
		copy[key] = mapped;
	}
	return (copy ?? container) as T;
}

/** JSON Schema keywords holding a sub-schema, a list of them, or a map of them. */
const SUBSCHEMA_KEYWORDS = new Set([
	"not",
	"if",
	"then",
	"else",
	"items",
	"contains",
	"propertyNames",
	"additionalProperties",
	"unevaluatedProperties",
	"unevaluatedItems",
	"contentSchema",
]);
const SUBSCHEMA_LIST_KEYWORDS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const SUBSCHEMA_MAP_KEYWORDS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

function normalizeJsonSchemaNode(schema: unknown): unknown {
	if (!isRecord(schema)) return schema;
	if (isUnambiguousJTDSchema(schema)) return convertSchema(schema);
	return mapEntries(schema, (value, key) => {
		if (SUBSCHEMA_KEYWORDS.has(key)) return normalizeJsonSchemaNode(value);
		if (SUBSCHEMA_LIST_KEYWORDS.has(key) && Array.isArray(value)) return mapEntries(value, normalizeJsonSchemaNode);
		if (SUBSCHEMA_MAP_KEYWORDS.has(key) && isRecord(value)) return mapEntries(value, normalizeJsonSchemaNode);
		return value;
	});
}

/**
 * Convert a JTD document, mapping the root `definitions` map (RFC 8927 §2.2.1) to
 * JSON Schema `$defs` so `{ ref: "X" }` → `{ $ref: "#/$defs/X" }` resolves; without
 * this the refs dangle and consumers drop the whole schema as unvalidatable.
 */
function convertJtdDocument(schema: unknown): unknown {
	if (!isRecord(schema) || !isRecord(schema.definitions)) {
		return convertSchema(schema);
	}
	const $defs = Object.fromEntries(
		Object.entries(schema.definitions).map(([name, definition]) => [name, convertSchema(definition)]),
	);
	const root: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema)) {
		if (key !== "definitions") root[key] = value;
	}
	const convertedRoot = convertSchema(root) as Record<string, unknown>;
	return { ...convertedRoot, $defs };
}

/** Convert a JTD schema to JSON Schema; JSON Schema passes through with embedded JTD nodes converted. */
export function jtdToJsonSchema(schema: unknown): unknown {
	// convertSchema is recursive; re-walking its JSON Schema output caused #1345.
	return isJTDSchema(schema) ? convertJtdDocument(schema) : normalizeJsonSchemaNode(schema);
}

/** Normalize a schema given as a JSON string, object, or null/undefined; `error` carries a JSON parse failure. */
export function normalizeSchema(schema: unknown): { normalized?: unknown; error?: string } {
	if (schema === undefined || schema === null) return {};
	if (typeof schema !== "string") return { normalized: schema };
	try {
		return { normalized: JSON.parse(schema) };
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
}
