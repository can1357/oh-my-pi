/**
 * `bun run gen:config-schema`: regenerates `src/config/config-schema.json`, the JSON Schema editors
 * use for `config.yml`, from the settings registry. `test/config/config-schema.test.ts` fails when
 * it is stale. Loading the settings needs the native addon.
 */
import * as path from "node:path";
import { type Def, type } from "@oh-my-pi/omptype";
import "../src/config/all-settings";
import { all, type AnySetting, type ArrayDefinition } from "../src/config/registry";
import { CONFIG_SCHEMA_URL } from "../src/config/yaml-reconcile";

export const CONFIG_SCHEMA_PATH = path.resolve(import.meta.dir, "../src/config/config-schema.json");

interface JsonSchema {
	[keyword: string]: unknown;
	type?: string | readonly string[];
	enum?: readonly unknown[];
	properties?: Record<string, JsonSchema>;
	required?: readonly string[];
	items?: JsonSchema;
	anyOf?: readonly JsonSchema[];
}

type Definitions = Record<string, JsonSchema>;

const SCOPE_KEYS = ["path", "paths", "pathPrefix", "pathPrefixes"];
const STRING_LIST: JsonSchema = { $ref: "#/$defs/stringOrList" };
/** A `null` scope key counts as absent. */
const SCOPE: JsonSchema = { anyOf: [STRING_LIST, { type: "null" }] };
const PATH: JsonSchema = { type: "string", pattern: "\\S" };
/** At least one scope key names a path; empty lists and blank strings scope nothing. */
const REQUIRES_SCOPE: JsonSchema = {
	anyOf: SCOPE_KEYS.map(key => ({
		required: [key],
		properties: { [key]: { anyOf: [PATH, { type: "array", contains: PATH }] } },
	})),
};

const compile = (definition: Def): JsonSchema => type.raw(definition).toJsonSchema({ io: "input" });

const mapKeys = (keys: readonly string[], schema: JsonSchema): Record<string, JsonSchema> =>
	Object.fromEntries(keys.map(key => [key, schema]));

/** Items of a string list whose entries may be scoped to directories. */
function scopedStringItems(valuesKey: string): JsonSchema {
	return {
		anyOf: [
			{ type: "string" },
			{
				type: "object",
				properties: {
					...mapKeys(SCOPE_KEYS, SCOPE),
					...mapKeys([valuesKey, "values", "items"], STRING_LIST),
				},
				additionalProperties: false,
				...REQUIRES_SCOPE,
			},
		],
	};
}

/**
 * A rule, a rule scoped to directories, or a scope holding nested rules. Nested rules need a scope;
 * an entry with any field of its own must be a complete rule, nested rules or not. The alternatives
 * of a union rule share one property list and differ only in what they require.
 */
function scopedRule(rule: JsonSchema, valuesKey: string, ref: string): JsonSchema {
	const alternatives = rule.anyOf ?? [rule];
	const fields: Record<string, JsonSchema> = {};
	for (const { properties = {} } of alternatives) {
		for (const key in properties) fields[key] = { ...fields[key], ...properties[key] };
	}
	const listKeys = [valuesKey, "values", "items"];
	const hasNestedRules: JsonSchema = { anyOf: listKeys.map(key => ({ required: [key] })) };
	return {
		type: "object",
		properties: {
			...fields,
			...mapKeys(SCOPE_KEYS, SCOPE),
			...mapKeys(listKeys, { type: "array", items: { $ref: ref } }),
		},
		additionalProperties: false,
		allOf: [
			// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema keyword
			{ if: hasNestedRules, then: REQUIRES_SCOPE },
			{
				if: { ...hasNestedRules, propertyNames: { enum: [...SCOPE_KEYS, ...listKeys] } },
				else: { anyOf: alternatives.map(({ required }) => ({ required })) },
			},
		],
	};
}

function arraySchema(id: string, definition: ArrayDefinition, $defs: Definitions): JsonSchema {
	const { items, pathScoped, schema } = definition;
	if (items) return { type: "array", items: { type: "string", enum: items.values } };
	const list = compile(schema ?? "string[]");
	if (!pathScoped) return list;
	if (pathScoped.itemType !== "object") return { ...list, items: scopedStringItems(pathScoped.valuesKey) };
	if (!list.items) throw new Error(`${id}: \`schema\` must describe a list of rules`);
	const ref = `#/$defs/${id}`;
	$defs[id] = scopedRule(list.items, pathScoped.valuesKey, ref);
	return { ...list, items: { $ref: ref } };
}

function valueSchema({ id, definition }: AnySetting, $defs: Definitions): JsonSchema {
	switch (definition.type) {
		case "boolean":
		case "number":
			return { type: definition.type, default: definition.default };
		case "string":
			// No default: some are derived from the environment.
			return { type: "string" };
		case "enum":
			return { type: "string", enum: definition.values, default: definition.default };
		case "array":
			return arraySchema(id, definition, $defs);
		case "record":
			return compile(definition.schema);
	}
}

/** `null` leaves any setting unset, so a key, or the whole file, may be left empty. */
function nullable(schema: JsonSchema): JsonSchema {
	return {
		...schema,
		type: [schema.type ?? [], "null"].flat(),
		...(schema.enum ? { enum: [...schema.enum, null] } : {}),
	};
}

function settingSchema(setting: AnySetting, $defs: Definitions): JsonSchema {
	const { ui } = setting.definition;
	// A getter builds its text from the platform's key names, so it has no single published form.
	const description = ui && Object.getOwnPropertyDescriptor(ui, "description")?.value;
	return { title: ui?.label, description, ...nullable(valueSchema(setting, $defs)) };
}

/** The settings under one id prefix, keyed by the next id segment. */
class Group {
	readonly children = new Map<string, Group | AnySetting>();

	add(setting: AnySetting, [key, ...rest]: readonly string[]): void {
		if (rest.length === 0) {
			this.children.set(key, setting);
			return;
		}
		let group = this.children.get(key);
		if (!(group instanceof Group)) {
			group = new Group();
			this.children.set(key, group);
		}
		group.add(setting, rest);
	}

	schema($defs: Definitions): JsonSchema {
		const properties: Record<string, JsonSchema> = {};
		for (const key of [...this.children.keys()].sort()) {
			const child = this.children.get(key)!;
			properties[key] = child instanceof Group ? child.schema($defs) : settingSchema(child, $defs);
		}
		return nullable({ type: "object", properties, additionalProperties: false });
	}
}

export function generateConfigSchema(): string {
	const root = new Group();
	for (const setting of all()) root.add(setting, setting.segments);
	const $defs: Definitions = {
		stringOrList: compile("string | string[]"),
	};
	const schema = {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		$id: CONFIG_SCHEMA_URL,
		title: "OMP settings",
		description: "Schema for ~/.omp/agent/config.yml and .omp/config.yml used by the OMP coding agent.",
		...root.schema($defs),
		$defs,
	};
	return `${JSON.stringify(schema, null, 2)}\n`;
}

if (import.meta.main) {
	await Bun.write(CONFIG_SCHEMA_PATH, generateConfigSchema());
	console.log(`wrote ${path.relative(process.cwd(), CONFIG_SCHEMA_PATH)}`);
}
