type SubschemaKind = "schemas" | "map";

/**
 * Keywords holding subschemas: a schema or array of schemas, or a map of names
 * to schemas. A `Map`, so `then` is no thenable key and `constructor` no hit.
 */
const SUBSCHEMA_KEYWORDS = new Map<string, SubschemaKind>([
	["items", "schemas"],
	["additionalItems", "schemas"],
	["prefixItems", "schemas"],
	["contains", "schemas"],
	["additionalProperties", "schemas"],
	["propertyNames", "schemas"],
	["unevaluatedItems", "schemas"],
	["unevaluatedProperties", "schemas"],
	["not", "schemas"],
	["if", "schemas"],
	["then", "schemas"],
	["else", "schemas"],
	["allOf", "schemas"],
	["anyOf", "schemas"],
	["oneOf", "schemas"],
	["contentSchema", "schemas"],
	["properties", "map"],
	["patternProperties", "map"],
	["$defs", "map"],
	["definitions", "map"],
	["dependentSchemas", "map"],
	["dependencies", "map"],
]);

export function subschemaKind(keyword: string): SubschemaKind | undefined {
	return SUBSCHEMA_KEYWORDS.get(keyword);
}
