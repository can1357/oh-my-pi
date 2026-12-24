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

type JsonSchema = Record<string, unknown>;

const SCOPE_KEYS = ["path", "paths", "pathPrefix", "pathPrefixes"];
const STRING_LIST = { $ref: "#/$defs/stringOrList" };
/** A `null` scope key counts as absent. */
const SCOPE = { anyOf: [STRING_LIST, { type: "null" }] };
const REQUIRES_SCOPE = { anyOf: SCOPE_KEYS.map(key => ({ required: [key] })) };

const compile = (definition: Def): JsonSchema => type.raw(definition).toJsonSchema({ io: "input" });

const mapKeys = (keys: readonly string[], schema: JsonSchema): JsonSchema =>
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

/** A rule, a rule scoped to directories, or a scope holding nested rules. */
function scopedRule(rule: JsonSchema, valuesKey: string, ref: string): JsonSchema {
	const listKeys = [valuesKey, "values", "items"];
	return {
		type: "object",
		properties: {
			...(rule.properties as JsonSchema),
			...mapKeys(SCOPE_KEYS, SCOPE),
			...mapKeys(listKeys, { type: "array", items: { $ref: ref } }),
		},
		additionalProperties: false,
		if: { anyOf: listKeys.map(key => ({ required: [key] })) },
		// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema keyword
		then: REQUIRES_SCOPE,
		else: { required: rule.required },
	};
}

function arraySchema(id: string, definition: ArrayDefinition, $defs: JsonSchema): JsonSchema {
	const { items, pathScoped, schema } = definition;
	if (items) return { type: "array", items: { type: "string", enum: items.values } };
	const list = compile(schema ?? "string[]");
	if (!pathScoped) return list;
	if (pathScoped.itemType !== "object") return { ...list, items: scopedStringItems(pathScoped.valuesKey) };
	const ref = `#/$defs/${id}`;
	$defs[id] = scopedRule(list.items as JsonSchema, pathScoped.valuesKey, ref);
	return { ...list, items: { $ref: ref } };
}

function valueSchema({ id, definition }: AnySetting, $defs: JsonSchema): JsonSchema {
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
		type: [schema.type, "null"],
		...(schema.enum ? { enum: [...(schema.enum as readonly string[]), null] } : {}),
	};
}

function settingSchema(setting: AnySetting, $defs: JsonSchema): JsonSchema {
	const { ui } = setting.definition;
	// A getter builds its text from the platform's key names, so it has no single published form.
	const description = ui && Object.getOwnPropertyDescriptor(ui, "description")?.value;
	return { title: ui?.label, description, ...nullable(valueSchema(setting, $defs)) };
}

interface Group {
	[key: string]: Group | AnySetting;
}

function groupSchema(group: Group, $defs: JsonSchema, settings: ReadonlySet<unknown>): JsonSchema {
	const properties: JsonSchema = {};
	for (const key of Object.keys(group).sort()) {
		const node = group[key];
		properties[key] = settings.has(node)
			? settingSchema(node as AnySetting, $defs)
			: nullable(groupSchema(node as Group, $defs, settings));
	}
	return { type: "object", properties, additionalProperties: false };
}

export function generateConfigSchema(): string {
	const settings = all();
	const root: Group = {};
	for (const setting of settings) {
		const segments = [...setting.segments];
		const leaf = segments.pop()!;
		let group = root;
		for (const segment of segments) group = (group[segment] ??= {}) as Group;
		group[leaf] = setting;
	}
	const $defs: JsonSchema = {
		stringOrList: compile("string | string[]"),
	};
	const schema = {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		$id: CONFIG_SCHEMA_URL,
		title: "OMP settings",
		description: "Schema for ~/.omp/agent/config.yml and .omp/config.yml used by the OMP coding agent.",
		...nullable(groupSchema(root, $defs, new Set(settings))),
		$defs,
	};
	return `${JSON.stringify(schema, null, 2)}\n`;
}

if (import.meta.main) {
	await Bun.write(CONFIG_SCHEMA_PATH, generateConfigSchema());
	console.log(`wrote ${path.relative(process.cwd(), CONFIG_SCHEMA_PATH)}`);
}
