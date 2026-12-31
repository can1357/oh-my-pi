/** Fits the options of a media action onto the input schema of an extension provider's model. */
import { ToolError } from "../tool-errors";
import { type HealResult, healValue, type RootSchema, type SchemaNode } from "./heal";
import type { ModelSchemaEntry } from "./schema-cache";
import { bindForm, bindMediaFiles, type FieldBinding } from "./schema-fit";

/** One option of a media action and the schema fields that can take it. */
export interface ExtensionOption {
	/** Option name, as messages show it. */
	name: string;
	value: unknown;
	/** Schema field names, best first; case and separators do not matter. */
	fields: readonly string[];
	/** Refuse the call, before anything is sent, when no field takes the option. */
	required?: boolean;
	/** The value names files: local ones are uploaded, and a missing one is an error. */
	file?: boolean;
	/** The value is a guess: leave it out when it does not fit. */
	lenient?: boolean;
	/** Restates the value in the unit or shape of the field it goes to. */
	adapt?(value: unknown, field: string, node: SchemaNode): unknown;
}

const fieldKey = (name: string): string => name.replace(/[^a-z0-9]/gi, "").toLowerCase();

/** The schema's own spelling of each of `names` it has, in the order of `names`. */
export function locateFields(schema: RootSchema, names: readonly string[]): string[] {
	const byKey = new Map<string, string>();
	for (const field in schema.fields) {
		const key = fieldKey(field);
		if (!byKey.has(key)) byKey.set(key, field);
	}
	const found = new Set<string>();
	for (const name of names) {
		const field = Object.hasOwn(schema.fields, name) ? name : byKey.get(fieldKey(name));
		if (field !== undefined) found.add(field);
	}
	return [...found];
}

/** Seconds as milliseconds for a field that counts those. */
export function adaptSeconds(value: unknown, field: string): unknown {
	return typeof value === "number" && /(?:_ms|Ms|illis(?:econds)?)$/.test(field) ? Math.round(value * 1000) : value;
}

/**
 * Model input for `entry` from `options`, with `extra` on top. Each option takes the first free field its value
 * fits; one that has no field is noted, or refused when it is required.
 */
export function fitExtensionInput(
	entry: ModelSchemaEntry,
	options: readonly ExtensionOption[],
	extra: Record<string, unknown>,
	notes: readonly string[] = [],
): HealResult {
	const files = new Map<string, unknown>();
	const params: Record<string, unknown> = {};
	const bindings: FieldBinding<Record<string, unknown>>[] = [];
	for (const option of options) {
		params[option.name] = option.value;
		bindings.push({
			param: option.name,
			paths: [],
			bind: (value, binder) => {
				const free = locateFields(entry.parsed, option.fields).filter(field => !binder.isSet(field));
				if (option.file) {
					if (bindMediaFiles(binder, value, free)) {
						const field = free.find(candidate => binder.isSet(candidate));
						if (field !== undefined) files.set(field, binder.out[field]);
						return true;
					}
				} else {
					const adapted = (field: string): unknown =>
						option.adapt ? option.adapt(value, field, entry.parsed.fields[field]!) : value;
					const field =
						free.find(
							candidate =>
								healValue(entry.parsed.fields[candidate]!, adapted(candidate), candidate) !== undefined,
						) ?? (option.lenient ? undefined : free[0]);
					if (field !== undefined) {
						binder.setHealed(field, adapted(field), option.name);
						return true;
					}
				}
				if (option.required) {
					binder.fail(
						`${entry.id} has no input for ${option.name}. See media.job.schema(${JSON.stringify(entry.id)}); media.job.run takes its fields as they are.`,
					);
				}
				return false;
			},
		});
	}
	const healed = bindForm(entry.parsed, params, bindings, extra);
	// Field names alone do not tell that `source` or `input` holds a file. `extra` may have replaced it, though.
	for (const [field, value] of files) {
		if (!Bun.deepEquals(healed.input[field], value)) continue;
		healed.fileFields.set(field, "strict");
		if (Array.isArray(value)) {
			for (let index = 0; index < value.length; index++) healed.fileFields.set(`${field}[${index}]`, "strict");
		}
	}
	return { ...healed, adjustments: [...notes, ...healed.adjustments] };
}

/** Refuses a `provider/model` id that no provider registered; every hosted id starts with `fal/`. */
export function assertHostedModel(model: string | undefined): void {
	if (model?.includes("/") && !model.startsWith("fal/")) {
		throw new ToolError(`No provider runs the media model '${model}'. Find a model id with media.job.models().`);
	}
}
