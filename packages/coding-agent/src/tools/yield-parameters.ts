/**
 * Parameter schema of the `yield` tool, built from an output schema. Kept apart from `yield.ts` so the
 * `--output-schema` launch check can run the exact build the tool runs without widening the public tool surface.
 */
import {
	dereferenceJsonSchema,
	isValidJsonSchema,
	sanitizeSchemaForStrictMode,
	tryEnforceStrictSchema,
} from "@oh-my-pi/pi-ai/utils/schema";
import { hasUnresolvedRefs } from "./output-schema-validator";

export function looseRecordSchema(description: string): Record<string, unknown> {
	return {
		type: "object",
		additionalProperties: true,
		description,
	};
}

export const yieldTypeSchema: Record<string, unknown> = {
	anyOf: [
		{ type: "string" },
		{
			type: "array",
			minItems: 1,
			items: { type: "string" },
		},
	],
	description:
		"Optional result type. A non-empty string array labels an incremental section; a string is terminal and, without data, finalizes the submitted sections.",
};

/**
 * Expand a plain-object `data` schema into a strict union that ALSO accepts each
 * top-level section value (and array element) on its own. Agents that yield
 * incrementally (`type: ["findings"]`, `type: ["confidence"]`, …) submit one
 * section per call, so `data` is a single finding object or a lone verdict value
 * — never the full output object. Without this, strict-mode providers constrain
 * `data` to the whole schema and reject/—under constrained decoding—forbid the
 * partial. Every branch is a typed sub-schema, so strict representability holds;
 * the full-output object stays the first (terminal) branch. The assembled whole
 * is still validated against the full schema at finalization. Non-object / loose
 * schemas are returned unchanged.
 */
export function withSectionVariants(dataSchema: Record<string, unknown>): Record<string, unknown> {
	if (dataSchema.type !== "object") return dataSchema;
	const props = dataSchema.properties;
	if (props === null || typeof props !== "object") return dataSchema;
	const propRecord = props as Record<string, unknown>;
	const { description, ...fullWithoutDescription } = dataSchema;
	const branches: unknown[] = [];
	const seen = new Set<string>();
	const add = (schema: unknown): void => {
		if (schema === null || typeof schema !== "object") return;
		const key = JSON.stringify(schema);
		if (seen.has(key)) return;
		seen.add(key);
		branches.push(schema);
	};
	add(fullWithoutDescription);
	for (const name in propRecord) {
		const prop = propRecord[name];
		add(prop);
		if (prop !== null && typeof prop === "object") {
			const propObj = prop as Record<string, unknown>;
			if (propObj.type === "array") add(propObj.items);
		}
	}
	if (branches.length <= 1) return dataSchema;
	return description !== undefined ? { description, anyOf: branches } : { anyOf: branches };
}

export function buildYieldParameters(dataSchema: Record<string, unknown>): Record<string, unknown> {
	// `data` xor `error`, and "omitted data requires a `type`", are enforced in
	// `execute()` at runtime, NOT in this schema: a top-level combinator
	// (`allOf`/`anyOf`/`oneOf`/...) makes OpenAI/Codex Responses reject the whole
	// tool with `invalid_function_parameters`, so the parameters stay a plain
	// object with optional properties (strict enforcement makes them nullable).
	return {
		type: "object",
		additionalProperties: false,
		description: "submit data or error",
		properties: {
			type: yieldTypeSchema,
			data: dataSchema,
			error: { type: "string", description: "Failure reason; mutually exclusive with data" },
		},
		required: [],
	};
}

/** The schema the yield tool's `data` parameter is built from, and whether strict providers can enforce it as is. */
export function sanitizeYieldSchema(normalizedSchema: Record<string, unknown>): {
	schema: Record<string, unknown>;
	strict: boolean;
} {
	const probe = tryEnforceStrictSchema(normalizedSchema);
	return probe.strict
		? { schema: sanitizeSchemaForStrictMode(normalizedSchema), strict: true }
		: { schema: normalizedSchema, strict: false };
}

export function finishYieldParameters(dataSchema: Record<string, unknown>): Record<string, unknown> {
	const parameters = buildYieldParameters(dataSchema);
	JSON.stringify(parameters);
	if (!isValidJsonSchema(parameters)) throw new Error("yield parameters schema is invalid");
	return parameters;
}

/** Build the yield tool's parameters for a sanitized output schema; throws when the tool could not enforce it. */
export function buildYieldDataParameters(
	sanitizedSchema: Record<string, unknown>,
	description: string,
): Record<string, unknown> {
	const resolved = dereferenceJsonSchema({ ...sanitizedSchema, description }) as Record<string, unknown>;
	if (hasUnresolvedRefs(resolved)) throw new Error("schema contains unresolved $ref after dereferencing");
	return finishYieldParameters(withSectionVariants(resolved));
}

/**
 * Throw when the yield tool would loosen `jsonSchema` to an unconstrained object (unresolved `$ref`, invalid
 * section variants or parameters). The same build the {@link YieldTool} constructor runs.
 */
export function assertYieldEnforcesSchema(jsonSchema: Record<string, unknown>): void {
	buildYieldDataParameters(sanitizeYieldSchema(jsonSchema).schema, "Structured output");
}
