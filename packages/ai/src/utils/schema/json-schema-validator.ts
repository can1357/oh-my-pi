/**
 * In-tree JSON Schema validator.
 *
 * Used by `validation.ts` for tools authored as plain JSON Schema (no Zod
 * runtime). Covers the keyword set tool authors actually rely on — type,
 * enum, const, combinators, if/then/else, object/array/string/number
 * constraints, $ref, prefixItems/items, contains, propertyNames, pattern &
 * dependent* — but treats `unevaluatedProperties` / `unevaluatedItems` as
 * permissive (with a one-shot warning) since those require evaluation
 * tracking we do not implement.
 *
 * Compared to AJV this is single-pass, synchronous, dependency-free, and
 * tolerates non-standard shapes (`nullable`) that LLM-emitted schemas carry.
 */
import { parseLocalRefPointer } from "@oh-my-pi/omptype";
import { isRecord, logger, type NestedWalk, runNested } from "@oh-my-pi/pi-utils";
import { areJsonValuesEqual } from "./equality";
import { stamp } from "./stamps";

export interface JsonSchemaValidationIssue {
	path: PropertyKey[];
	message: string;
	expectedTypes?: string[];
	keyword?: string;
	/**
	 * Marks issues surfaced from a failed `anyOf` / `oneOf` branch (at any
	 * depth). Such a diagnosis is one candidate branch's guess, not
	 * authoritative: the tool-argument coercion layer keeps lossy repairs
	 * (container stringification, unrecognized-key deletion, singleton-array
	 * wrapping) off for these while still applying lossless ones.
	 */
	fromUnionBranch?: boolean;
}

export interface JsonSchemaValidationResult {
	success: boolean;
	issues: JsonSchemaValidationIssue[];
}

/**
 * Cycle bookkeeping for recursive `$ref` schemas. We track pairs of (resolved
 * ref, value identity) rather than refs alone: returning `true` for every
 * nested occurrence of a ref previously allowed recursive schemas to silently
 * validate values they should have rejected. For primitive values we fall back
 * to a depth counter capped at MAX_REF_DEPTH so a self-referential schema can
 * still bottom out without infinite recursion.
 */
interface ValidationContext {
	root: unknown;
	seenPairs: Set<string>;
	objectIds: WeakMap<object, number>;
	nextObjectId: { value: number };
	refDepth: number;
}

const MAX_REF_DEPTH = 64;

/** Module-level guard so the unevaluatedItems/unevaluatedProperties warning fires once per process. */
let seenUnevaluatedWarning = false;

function getValueIdentity(ctx: ValidationContext, value: object): number {
	let id = ctx.objectIds.get(value);
	if (id !== undefined) return id;
	id = ctx.nextObjectId.value;
	ctx.nextObjectId.value += 1;
	ctx.objectIds.set(value, id);
	return id;
}

/**
 * Whether `value` matches every `const`/`enum` discriminator property the
 * branch declares (with at least one such property present and matching).
 * A uniquely tag-selected branch's validation issues are authoritative — the
 * model named its intended variant — so the coercion layer may apply lossy
 * repairs to them; without a unique tag, branch issues are guesses.
 */
function isTagSelectedBranch(branch: unknown, value: unknown): boolean {
	if (!isRecord(branch) || !isRecord(value)) return false;
	const props = branch.properties;
	if (!isRecord(props)) return false;
	let matched = false;
	for (const key in props) {
		const propSchema = props[key];
		if (!isRecord(propSchema)) continue;
		const hasConst = Object.hasOwn(propSchema, "const");
		const enumValues = Array.isArray(propSchema.enum) ? propSchema.enum : undefined;
		if (!hasConst && !enumValues) continue;
		if (!Object.hasOwn(value, key)) return false;
		const candidate = value[key];
		if (hasConst) {
			if (!areJsonValuesEqual(candidate, propSchema.const)) return false;
		} else if (enumValues && !enumValues.some(entry => areJsonValuesEqual(entry, candidate))) {
			return false;
		}
		matched = true;
	}
	return matched;
}

/** The unique discriminator-selected branch, or undefined when selection is ambiguous or absent. */
export function getTagSelectedUnionBranch(branches: readonly unknown[], value: unknown): unknown {
	let selected: unknown;
	for (const branch of branches) {
		if (!isTagSelectedBranch(branch, value)) continue;
		if (selected !== undefined) return undefined;
		selected = branch;
	}
	return selected;
}

/**
 * Where an issue sits in the validated value: each level's key, innermost
 * last, as a chain each nested step extends without copying the levels above
 * (a value nests as deep as `JSON.parse` reads, and a key array copied at each
 * level costs the square of the depth). {@link pushIssue} writes it out.
 */
interface IssuePath {
	readonly parent: IssuePath | undefined;
	readonly key: PropertyKey;
}

function pushIssue(
	issues: JsonSchemaValidationIssue[],
	path: IssuePath | undefined,
	message: string,
	options: { expectedTypes?: string[]; keyword?: string } = {},
): void {
	const keys: PropertyKey[] = [];
	for (let at = path; at !== undefined; at = at.parent) keys.push(at.key);
	issues.push({ path: keys.reverse(), message, ...options });
}

function typeOfJsonValue(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	if (typeof value === "number" && Number.isInteger(value)) return "integer";
	return typeof value;
}

/** Push a validation issue with a copied path so later mutations to `path` do not corrupt earlier issues. */

/** Whether `value` satisfies any of a JSON-Schema `type` list; `integer` is a refinement of `number`. Shared by validation and LLM-argument coercion. */
export function matchesJsonSchemaTypes(value: unknown, types: readonly string[]): boolean {
	return types.some(type => matchesJsonSchemaType(value, type));
}

function matchesJsonSchemaType(value: unknown, type: string): boolean {
	switch (type) {
		case "string":
			return typeof value === "string";
		case "number":
			return typeof value === "number" && Number.isFinite(value);
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "boolean":
			return typeof value === "boolean";
		case "object":
			return isRecord(value);
		case "array":
			return Array.isArray(value);
		case "null":
			return value === null;
		default:
			return false;
	}
}

function schemaTypes(schema: Record<string, unknown>): string[] {
	const raw = schema.type;
	const types =
		typeof raw === "string"
			? [raw]
			: Array.isArray(raw)
				? raw.filter((entry): entry is string => typeof entry === "string")
				: [];
	if (schema.nullable === true && !types.includes("null")) {
		return [...types, "null"];
	}
	return types;
}

/** Extract the effective `type` list from a schema, treating `nullable: true` as adding `"null"`. */

function resolveLocalRef(root: unknown, ref: string): unknown | undefined {
	const pointer = parseLocalRefPointer(ref);
	if (pointer === undefined) return undefined;
	let current: unknown = root;
	for (const token of pointer) {
		if (!isRecord(current) && !Array.isArray(current)) return undefined;
		current = (current as Record<string, unknown>)[token];
	}
	return current;
}

/** A presence-only constraint, as distinct from restrictions on a property's value. */
function requiresOnlyPropertyPresence(schema: unknown, key: string, root: unknown, depth = 0): boolean {
	if (!isRecord(schema) || depth >= MAX_REF_DEPTH) return false;
	for (const keyword of Object.keys(schema)) {
		switch (keyword) {
			case "required":
			case "type":
			case "$ref":
			case "description":
			case "title":
			case "$comment":
				break;
			default:
				return false;
		}
	}
	if ("$ref" in schema) {
		if (typeof schema.$ref !== "string" || schema.required !== undefined || schema.type !== undefined) return false;
		return requiresOnlyPropertyPresence(resolveLocalRef(root, schema.$ref), key, root, depth + 1);
	}
	return (
		(schema.type === undefined || schema.type === "object") &&
		Array.isArray(schema.required) &&
		schema.required.includes(key) &&
		schema.required.every(entry => typeof entry === "string")
	);
}

/**
 * Memo slot for {@link schemaDefinesProperty}'s per-schema answer cache: one
 * slot per schema object, with the property name as the key inside it.
 */
const kDefinesPropertyCache = Symbol("ai.schemaDefinesPropertyCache");

/**
 * Whether any same-instance schema declaration or constraint owns this property name.
 *
 * The answer depends on exactly two things: the property name, and the content
 * of the JSON-Schema graph reachable from the root. The cache is keyed by BOTH
 * — the root's object identity (through {@link stamp}, the repo's
 * identity-keyed side table) and the property name within it — so two
 * schemas asking about the same name keep separate answers, and one schema
 * asked about two names keeps two answers.
 *
 * The root identity covers the graph because callers must not mutate a schema
 * after its first query: wire schemas are covered by that same rule (their
 * derived values memoize against the same identity), and raw MCP
 * `inputSchema` and eval-tool `parameters` graphs reach this function with no
 * other stamp on them, so a new identity is what resets the memo for those.
 */
export function schemaDefinesProperty(schema: unknown, key: string): boolean {
	if (!isRecord(schema)) return false;
	const cache = stamp(schema, kDefinesPropertyCache, () => new Map<string, boolean>());
	const cached = cache.get(key);
	if (cached !== undefined) return cached;
	const result = computeSchemaDefinesProperty(schema, key);
	cache.set(key, result);
	return result;
}

/**
 * Uncached walk of the schema graph. {@link schemaDefinesProperty} fronts
 * this with the memo described there.
 */
function computeSchemaDefinesProperty(schema: unknown, key: string): boolean {
	const root = schema;
	const visited = new WeakMap<object, number>();
	const visit = (node: unknown, context: "positive" | "negative" | "predicate" = "positive"): boolean => {
		if (!isRecord(node)) return false;
		const contextBit = context === "positive" ? 1 : context === "negative" ? 2 : 4;
		const previousContexts = visited.get(node) ?? 0;
		if (previousContexts & contextBit) return false;
		visited.set(node, previousContexts | contextBit);
		if (isRecord(node.const) && Object.hasOwn(node.const, key)) return true;
		if (Array.isArray(node.enum) && node.enum.some(value => isRecord(value) && Object.hasOwn(value, key))) {
			return true;
		}
		const properties = node.properties;
		if (isRecord(properties) && Object.hasOwn(properties, key)) {
			return properties[key] !== false || context !== "positive";
		}
		const required = node.required;
		if (Array.isArray(required) && required.includes(key)) return true;
		if (
			node.propertyNames !== undefined &&
			node.additionalProperties !== false &&
			validateSchemaValueInRoot(node.propertyNames, key, root).success
		) {
			return true;
		}
		const patternProperties = node.patternProperties;
		if (isRecord(patternProperties)) {
			for (const [pattern, patternSchema] of Object.entries(patternProperties)) {
				try {
					if (new RegExp(pattern).test(key)) {
						if (patternSchema !== false) return true;
					}
				} catch {
					// Invalid patterns are rejected by validation and cannot declare ownership.
				}
			}
		}
		if (isRecord(node.unevaluatedProperties)) return true;
		if (isRecord(node.additionalProperties)) return true;
		for (const keyword of ["anyOf", "oneOf", "allOf"] as const) {
			const branches = node[keyword];
			if (Array.isArray(branches) && branches.some(branch => visit(branch, context))) return true;
		}
		if (visit(node.if, "predicate")) return true;
		for (const keyword of ["then", "else"] as const) {
			if (visit(node[keyword], context)) return true;
		}
		// `not: { required: [key] }` forbids the name rather than declaring data.
		// Negated value constraints still own their inputs and must be validated.
		if (
			(context !== "positive" || !requiresOnlyPropertyPresence(node.not, key, root)) &&
			visit(node.not, context === "predicate" ? "predicate" : context === "positive" ? "negative" : "positive")
		) {
			return true;
		}
		const dependentSchemas = node.dependentSchemas;
		if (isRecord(dependentSchemas)) {
			if (Object.hasOwn(dependentSchemas, key)) return true;
			if (Object.values(dependentSchemas).some(dependency => visit(dependency, context))) return true;
		}
		const dependentRequired = node.dependentRequired;
		if (isRecord(dependentRequired)) {
			if (Object.hasOwn(dependentRequired, key)) return true;
			for (const dependencies of Object.values(dependentRequired)) {
				if (Array.isArray(dependencies) && dependencies.includes(key)) return true;
			}
		}
		const dependencies = node.dependencies;
		if (isRecord(dependencies)) {
			if (Object.hasOwn(dependencies, key)) return true;
			for (const dependency of Object.values(dependencies)) {
				if (Array.isArray(dependency) && dependency.includes(key)) return true;
				if (visit(dependency, context)) return true;
			}
		}
		if (typeof node.$ref === "string") {
			const resolved = resolveLocalRef(root, node.$ref);
			if (resolved !== undefined && visit(resolved, context)) return true;
		}
		return false;
	};
	return visit(schema);
}

/** Resolve a `#/path/to/node` pointer against the root schema. Returns `undefined` for external/unsupported refs. */

function isRequiredSet(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(entry => typeof entry === "string");
}

/** Narrow `required: unknown` to `required: string[]` — the spec allows it to be missing but rejects non-string entries. */

/**
 * Core validator. Walks a schema node, applies every applicable keyword to
 * `value`, and accumulates issues. Returns `true` only if no keyword
 * rejected; combinators may add issues but still return true (e.g. `anyOf`
 * succeeds if at least one branch matches). Each schema it applies (a `$ref`'s,
 * a branch's, a property's or an item's) is a nested step ({@link runNested}),
 * so a recursive schema (`$ref: "#"`) validates a value as deep as `JSON.parse`
 * reads, where a recursive walk ran out of stack.
 */
function* validateSchemaNode(
	schema: unknown,
	value: unknown,
	path: IssuePath | undefined,
	ctx: ValidationContext,
	issues: JsonSchemaValidationIssue[],
): NestedWalk<boolean> {
	if (schema === true) return true;
	if (schema === false) {
		pushIssue(issues, path, "must not match false schema", { keyword: "false" });
		return false;
	}
	if (!isRecord(schema)) {
		pushIssue(issues, path, "schema must be an object or boolean", { keyword: "schema" });
		return false;
	}

	const ref = schema.$ref;
	if (typeof ref === "string") {
		const resolved = resolveLocalRef(ctx.root, ref);
		if (resolved === undefined) {
			pushIssue(issues, path, `unresolved reference ${ref}`, { keyword: "$ref" });
			return false;
		}
		// Cycle detection: for object/array values we key on (ref, value-identity)
		// so the same schema applied to a different value still recurses; only an
		// exact (schema, value) repeat short-circuits as a true cycle. For
		// primitives we fall back to a depth counter so self-referential schemas
		// without a base case still terminate.
		let pairKey: string | undefined;
		if (value !== null && typeof value === "object") {
			pairKey = `${ref}:${getValueIdentity(ctx, value)}`;
			if (ctx.seenPairs.has(pairKey)) return true;
			ctx.seenPairs.add(pairKey);
		} else {
			if (ctx.refDepth >= MAX_REF_DEPTH) {
				pushIssue(issues, path, "reference depth exceeded", { keyword: "$ref" });
				return false;
			}
			ctx.refDepth += 1;
		}
		const ok = (yield validateSchemaNode(resolved, value, path, ctx, issues)) as boolean;
		if (pairKey !== undefined) ctx.seenPairs.delete(pairKey);
		else ctx.refDepth -= 1;
		return ok;
	}

	if (value === null && schema.nullable === true) return true;

	let valid = true;
	const types = schemaTypes(schema);
	if (types.length > 0 && !matchesJsonSchemaTypes(value, types)) {
		pushIssue(issues, path, `expected ${types.join(" or ")}, received ${typeOfJsonValue(value)}`, {
			keyword: "type",
			expectedTypes: types,
		});
		return false;
	}

	if ("const" in schema && !areJsonValuesEqual(value, schema.const)) {
		pushIssue(issues, path, "must equal const value", { keyword: "const" });
		valid = false;
	}

	if (Array.isArray(schema.enum) && !schema.enum.some(entry => areJsonValuesEqual(entry, value))) {
		pushIssue(issues, path, "must be one of the allowed enum values", { keyword: "enum" });
		valid = false;
	}

	for (const keyword of ["anyOf", "oneOf", "allOf"] as const) {
		const branches = schema[keyword];
		if (!Array.isArray(branches)) continue;
		if (keyword === "allOf") {
			for (const branch of branches) {
				valid = ((yield validateSchemaNode(branch, value, path, ctx, issues)) as boolean) && valid;
			}
			continue;
		}

		let matches = 0;
		let firstIssues: JsonSchemaValidationIssue[] | undefined;
		let selectedIssues: JsonSchemaValidationIssue[] | undefined;
		const selectedBranch = getTagSelectedUnionBranch(branches, value);
		for (const branch of branches) {
			const branchIssues: JsonSchemaValidationIssue[] = [];
			if ((yield validateSchemaNode(branch, value, path, ctx, branchIssues)) as boolean) {
				matches += 1;
				continue;
			}
			if (!firstIssues) firstIssues = branchIssues;
			if (branch === selectedBranch) selectedIssues = branchIssues;
		}
		const branchValid = keyword === "anyOf" ? matches > 0 : matches === 1;
		if (!branchValid) {
			if (matches === 0 && selectedIssues && selectedIssues.length > 0) {
				// A const/enum discriminator uniquely identifies the intended
				// variant, so its diagnosis is authoritative: surface untagged and
				// keep every repair (including lossy ones) available.
				issues.push(...selectedIssues);
			} else if (matches === 0 && firstIssues && firstIssues.length > 0) {
				// No variant matched and no tag picks one: everything reported is
				// the first failing branch's guess — another variant may accept the
				// value as-is. Surface all issues (deep ones remain individually
				// repairable by lossless coercions) but mark their provenance so
				// lossy repairs (stringify, key deletion, singleton wrap) stay off.
				for (const branchIssue of firstIssues) {
					issues.push(branchIssue.fromUnionBranch ? branchIssue : { ...branchIssue, fromUnionBranch: true });
				}
			} else {
				pushIssue(
					issues,
					path,
					keyword === "anyOf" ? "must match at least one schema" : "must match exactly one schema",
					{
						keyword,
					},
				);
			}
			valid = false;
		}
	}

	if ("not" in schema) {
		const notIssues: JsonSchemaValidationIssue[] = [];
		if ((yield validateSchemaNode(schema.not, value, path, ctx, notIssues)) as boolean) {
			pushIssue(issues, path, "must not match excluded schema", { keyword: "not" });
			valid = false;
		}
	}

	// if/then/else: validate the if-branch silently; based on its outcome,
	// validate against then/else. Each sub-schema is treated as a schema node
	// (no requirement that branches be objects). This is a minimal correct
	// semantic — schemas where the if-branch references properties only present
	// after applying then will still resolve consistently for the LLM-emitted
	// shapes we encounter.
	if ("if" in schema) {
		const ifIssues: JsonSchemaValidationIssue[] = [];
		const ifOk = (yield validateSchemaNode(schema.if, value, path, ctx, ifIssues)) as boolean;
		const branch = ifOk ? schema.then : schema.else;
		if (branch !== undefined) {
			valid = ((yield validateSchemaNode(branch, value, path, ctx, issues)) as boolean) && valid;
		}
	}

	// `unevaluatedProperties` / `unevaluatedItems` require tracking which
	// keys/indices were "evaluated" by sibling keywords across composed
	// schemas — expensive bookkeeping we do not implement. Warn once so tool
	// authors who rely on them know the keyword is silently permissive in
	// this validator.
	if (("unevaluatedProperties" in schema || "unevaluatedItems" in schema) && !seenUnevaluatedWarning) {
		seenUnevaluatedWarning = true;
		logger.warn(
			"JSON Schema unevaluatedProperties/unevaluatedItems are not enforced by the in-tree validator; treating as permissive",
		);
	}

	if (isRecord(value)) {
		valid = (yield* validateObjectKeywords(schema, value, path, ctx, issues)) && valid;
	}
	if (Array.isArray(value)) {
		valid = (yield* validateArrayKeywords(schema, value, path, ctx, issues)) && valid;
	}
	if (typeof value === "string") {
		valid = validateStringKeywords(schema, value, path, issues) && valid;
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		valid = validateNumberKeywords(schema, value, path, issues) && valid;
	}

	return valid;
}

/** Apply object-shaped JSON-Schema keywords: `required`, `properties`, `propertyNames`, `patternProperties`, `dependentRequired`, `dependentSchemas`, `additionalProperties`, and the `min/maxProperties` counts. */
function* validateObjectKeywords(
	schema: Record<string, unknown>,
	value: Record<string, unknown>,
	path: IssuePath | undefined,
	ctx: ValidationContext,
	issues: JsonSchemaValidationIssue[],
): NestedWalk<boolean> {
	let valid = true;
	const properties = isRecord(schema.properties) ? schema.properties : {};
	if (isRequiredSet(schema.required)) {
		for (const key of schema.required) {
			if (!(key in value)) {
				pushIssue(issues, { parent: path, key }, "is required", { keyword: "required" });
				valid = false;
			}
		}
	}

	for (const key in properties) {
		if (!(key in value)) continue;
		valid =
			((yield validateSchemaNode(properties[key], value[key], { parent: path, key }, ctx, issues)) as boolean) &&
			valid;
	}

	if (schema.propertyNames !== undefined) {
		for (const key of Object.keys(value)) {
			valid =
				((yield validateSchemaNode(schema.propertyNames, key, { parent: path, key }, ctx, issues)) as boolean) &&
				valid;
		}
	}

	const known = new Set(Object.keys(properties));
	if (isRecord(schema.patternProperties)) {
		const patternProperties = schema.patternProperties;
		for (const pattern in patternProperties) {
			const patternSchema = patternProperties[pattern];
			let re: RegExp;
			try {
				re = new RegExp(pattern);
			} catch {
				pushIssue(issues, path, `invalid patternProperties regex ${pattern}`, { keyword: "patternProperties" });
				valid = false;
				continue;
			}
			for (const key in value) {
				if (!re.test(key)) continue;
				known.add(key);
				valid =
					((yield validateSchemaNode(patternSchema, value[key], { parent: path, key }, ctx, issues)) as boolean) &&
					valid;
			}
		}
	}

	if (isRecord(schema.dependentRequired)) {
		const dependentRequired = schema.dependentRequired;
		for (const key in dependentRequired) {
			const deps = dependentRequired[key];
			if (!(key in value)) continue;
			if (!Array.isArray(deps)) continue;
			for (const dep of deps) {
				if (typeof dep !== "string") continue;
				if (!(dep in value)) {
					pushIssue(issues, { parent: path, key: dep }, `is required when "${key}" is present`, {
						keyword: "dependentRequired",
					});
					valid = false;
				}
			}
		}
	}

	if (isRecord(schema.dependentSchemas)) {
		const dependentSchemas = schema.dependentSchemas;
		for (const key in dependentSchemas) {
			if (!(key in value)) continue;
			valid = ((yield validateSchemaNode(dependentSchemas[key], value, path, ctx, issues)) as boolean) && valid;
		}
	}

	// `known` includes property names and any keys matched by patternProperties
	// above, so additionalProperties only governs the genuine leftovers.
	const additional = schema.additionalProperties;
	if (additional === false) {
		for (const key of Object.keys(value)) {
			if (known.has(key)) continue;
			pushIssue(issues, { parent: path, key }, "must not be present", { keyword: "additionalProperties" });
			valid = false;
		}
	} else if (additional !== undefined && additional !== true) {
		for (const key in value) {
			if (known.has(key)) continue;
			valid =
				((yield validateSchemaNode(additional, value[key], { parent: path, key }, ctx, issues)) as boolean) &&
				valid;
		}
	}

	if (typeof schema.minProperties === "number" && Object.keys(value).length < schema.minProperties) {
		pushIssue(issues, path, `must have at least ${schema.minProperties} properties`, { keyword: "minProperties" });
		valid = false;
	}
	if (typeof schema.maxProperties === "number" && Object.keys(value).length > schema.maxProperties) {
		pushIssue(issues, path, `must have at most ${schema.maxProperties} properties`, { keyword: "maxProperties" });
		valid = false;
	}

	return valid;
}

/** Apply array-shaped keywords: `min/maxItems`, `uniqueItems`, `prefixItems` + `items` tuple validation, and `contains` with `min/maxContains`. */
function* validateArrayKeywords(
	schema: Record<string, unknown>,
	value: unknown[],
	path: IssuePath | undefined,
	ctx: ValidationContext,
	issues: JsonSchemaValidationIssue[],
): NestedWalk<boolean> {
	let valid = true;
	if (typeof schema.minItems === "number" && value.length < schema.minItems) {
		pushIssue(issues, path, `must have at least ${schema.minItems} items`, { keyword: "minItems" });
		valid = false;
	}
	if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
		pushIssue(issues, path, `must have at most ${schema.maxItems} items`, { keyword: "maxItems" });
		valid = false;
	}
	if (schema.uniqueItems === true) {
		for (let i = 0; i < value.length; i += 1) {
			for (let j = i + 1; j < value.length; j += 1) {
				if (!areJsonValuesEqual(value[i], value[j])) continue;
				pushIssue(issues, { parent: path, key: j }, "must be unique", { keyword: "uniqueItems" });
				valid = false;
			}
		}
	}

	// Tuple validation uses JSON Schema 2020-12 `prefixItems` for per-index
	// schemas. When present, `items` is the schema for every remaining element.
	const prefixItems = Array.isArray(schema.prefixItems) ? schema.prefixItems : undefined;
	const items = schema.items;
	if (Array.isArray(items)) {
		pushIssue(issues, path, "array-valued items is not valid in JSON Schema 2020-12; use prefixItems", {
			keyword: "items",
		});
		valid = false;
	} else if (prefixItems) {
		const limit = Math.min(prefixItems.length, value.length);
		for (let i = 0; i < limit; i += 1) {
			valid =
				((yield validateSchemaNode(prefixItems[i], value[i], { parent: path, key: i }, ctx, issues)) as boolean) &&
				valid;
		}
		if (items !== undefined) {
			for (let i = prefixItems.length; i < value.length; i += 1) {
				valid =
					((yield validateSchemaNode(items, value[i], { parent: path, key: i }, ctx, issues)) as boolean) && valid;
			}
		}
	} else if (items !== undefined) {
		for (let i = 0; i < value.length; i += 1) {
			valid =
				((yield validateSchemaNode(items, value[i], { parent: path, key: i }, ctx, issues)) as boolean) && valid;
		}
	}

	if (schema.contains !== undefined) {
		const minContains = typeof schema.minContains === "number" ? schema.minContains : 1;
		const maxContains = typeof schema.maxContains === "number" ? schema.maxContains : Infinity;
		let count = 0;
		for (let i = 0; i < value.length; i += 1) {
			const containsIssues: JsonSchemaValidationIssue[] = [];
			if (
				(yield validateSchemaNode(
					schema.contains,
					value[i],
					{ parent: path, key: i },
					ctx,
					containsIssues,
				)) as boolean
			) {
				count += 1;
			}
		}
		if (count < minContains) {
			pushIssue(issues, path, `must contain at least ${minContains} matching item(s)`, { keyword: "contains" });
			valid = false;
		}
		if (count > maxContains) {
			pushIssue(issues, path, `must contain at most ${maxContains} matching item(s)`, { keyword: "maxContains" });
			valid = false;
		}
	}

	return valid;
}

/** Apply string-shaped keywords: `min/maxLength`, `pattern`. Invalid regexes flag the schema itself rather than the value. */
function validateStringKeywords(
	schema: Record<string, unknown>,
	value: string,
	path: IssuePath | undefined,
	issues: JsonSchemaValidationIssue[],
): boolean {
	let valid = true;
	if (typeof schema.minLength === "number" && value.length < schema.minLength) {
		pushIssue(issues, path, `must be at least ${schema.minLength} characters`, { keyword: "minLength" });
		valid = false;
	}
	if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
		pushIssue(issues, path, `must be at most ${schema.maxLength} characters`, { keyword: "maxLength" });
		valid = false;
	}
	if (typeof schema.pattern === "string") {
		try {
			if (!new RegExp(schema.pattern).test(value)) {
				pushIssue(issues, path, "must match pattern", { keyword: "pattern" });
				valid = false;
			}
		} catch {
			pushIssue(issues, path, "schema pattern is invalid", { keyword: "pattern" });
			valid = false;
		}
	}
	return valid;
}

/** Apply number-shaped keywords: `minimum`/`maximum`, `exclusiveMinimum`/`exclusiveMaximum` (both numeric draft 2020-12 and boolean draft-07 forms), and `multipleOf`. */
function validateNumberKeywords(
	schema: Record<string, unknown>,
	value: number,
	path: IssuePath | undefined,
	issues: JsonSchemaValidationIssue[],
): boolean {
	let valid = true;
	if (typeof schema.minimum === "number" && value < schema.minimum) {
		pushIssue(issues, path, `must be >= ${schema.minimum}`, { keyword: "minimum" });
		valid = false;
	}
	if (typeof schema.maximum === "number" && value > schema.maximum) {
		pushIssue(issues, path, `must be <= ${schema.maximum}`, { keyword: "maximum" });
		valid = false;
	}
	if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
		pushIssue(issues, path, `must be > ${schema.exclusiveMinimum}`, { keyword: "exclusiveMinimum" });
		valid = false;
	}
	if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
		pushIssue(issues, path, `must be < ${schema.exclusiveMaximum}`, { keyword: "exclusiveMaximum" });
		valid = false;
	}
	if (schema.exclusiveMinimum === true && typeof schema.minimum === "number" && value <= schema.minimum) {
		pushIssue(issues, path, `must be > ${schema.minimum}`, { keyword: "exclusiveMinimum" });
		valid = false;
	}
	if (schema.exclusiveMaximum === true && typeof schema.maximum === "number" && value >= schema.maximum) {
		pushIssue(issues, path, `must be < ${schema.maximum}`, { keyword: "exclusiveMaximum" });
		valid = false;
	}
	if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
		const quotient = value / schema.multipleOf;
		if (Math.abs(quotient - Math.round(quotient)) > Number.EPSILON * 10) {
			pushIssue(issues, path, `must be a multiple of ${schema.multipleOf}`, { keyword: "multipleOf" });
			valid = false;
		}
	}
	return valid;
}

function validateSchemaValueInRoot(schema: unknown, value: unknown, root: unknown): JsonSchemaValidationResult {
	const issues: JsonSchemaValidationIssue[] = [];
	const success = runNested(
		validateSchemaNode(
			schema,
			value,
			undefined,
			{ root, seenPairs: new Set(), objectIds: new WeakMap(), nextObjectId: { value: 0 }, refDepth: 0 },
			issues,
		),
	);
	return { success, issues };
}

export function validateJsonSchemaValue(
	schema: unknown,
	value: unknown,
	root: unknown = schema,
): JsonSchemaValidationResult {
	return validateSchemaValueInRoot(schema, value, root);
}

/** Validate a subschema using its complete schema's local-reference context. */
export function isJsonSchemaValueValid(schema: unknown, value: unknown, root: unknown = schema): boolean {
	return validateSchemaValueInRoot(schema, value, root).success;
}
