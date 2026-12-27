/**
 * Refuses calls that follow a definition an MCP tool no longer has. When a server drops a parameter, the model may
 * still send it, and argument repair would delete or rename it: a call with a removed `dryRun: true` would run for
 * real. Other tools are not checked: they may handle fields they do not declare.
 */
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { validateToolArguments } from "@oh-my-pi/pi-ai";
import type { SpilledArg } from "@oh-my-pi/pi-ai/utils/validation";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { isRecord } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { mcpToolRoute } from "../mcp/namespaces";
import {
	COMMITTED_HEAD_CUSTOM_TYPE,
	LISTED_PARAMETERS_CUSTOM_TYPE,
	type ListedParametersData,
	type SessionEntry,
} from "./session-entries";
import type { PersistedHeadData } from "./session-tools";

type Schema = Record<string, unknown>;

/**
 * The keywords of a schema simple enough to tell which fields it takes. Any other one, known or not, may name or admit
 * a field, so nothing at or below it is refused. Even `minProperties` can ask for a field that is not declared.
 */
const PLAIN_KEYWORDS: ReadonlySet<string> = new Set(
	"type properties required items additionalProperties title description default examples deprecated readOnly writeOnly format $schema $id $comment $defs definitions minItems maxItems uniqueItems maxProperties".split(
		" ",
	),
);

function isPlain(schema: unknown): schema is Schema {
	if (!isRecord(schema) || (schema.additionalProperties ?? false) !== false) return false;
	return Object.keys(schema).every(key => PLAIN_KEYWORDS.has(key));
}

/** Which container `schema` takes, also when it takes `null` too; undefined for any other type or mix of types. */
function containerOf({ type }: Schema): "object" | "array" | undefined {
	const [only, ...others] = [type].flat().filter(name => name !== "null");
	return others.length === 0 && (only === "object" || only === "array") ? only : undefined;
}

/** The fields a plain `schema` declares: a closed one without `properties` takes none, an open one takes any. */
const declaredBy = ({ properties, additionalProperties }: Schema): unknown =>
	properties ?? (additionalProperties === false ? {} : undefined);

/** Whether `value` stands for "not sent", which models also write as text or as an empty object or array. */
function isPlaceholder(value: unknown): boolean {
	if (typeof value === "object") return value === null || Object.keys(value).length === 0;
	return value === undefined || value === "" || value === "null";
}

/** `schema` with only what {@link findRemoved} descends into, so repair by it neither drops nor renames a field. */
function containersOf(schema: unknown, isRoot = false): Schema {
	if (!isPlain(schema)) return {};
	const { type = isRoot ? "object" : undefined, properties, items } = schema;
	const container = containerOf({ type });
	if (container === "array") return { type, items: containersOf(items) };
	if (container !== "object") return {};
	const fields = Object.entries(isRecord(properties) ? properties : {});
	return {
		type,
		properties: Object.fromEntries(fields.map(([name, field]) => [name, containersOf(field)])),
	};
}

const callOf = (tool: AgentTool, args: unknown) => ({
	type: "toolCall" as const,
	id: "",
	name: tool.name,
	arguments: args as Schema,
});

/**
 * `args`, and also each argument that validation by `tool` finds in the text of another one, on its own because a name
 * can occur twice, once empty. Only that validation tells such an argument from text that just looks like it.
 * `validated` is what `tool` runs with.
 */
function sentForms(tool: AgentTool, args: unknown): { forms: unknown[]; validated?: unknown } {
	const spilledArgs: SpilledArg[] = [];
	let validated: unknown;
	try {
		validated = validateToolArguments(tool, callOf(tool, args), { spilledArgs });
	} catch {
		// The call's own validation reports this.
	}
	// An argument whose value cannot be read was still sent: any value that is not a placeholder says so.
	const forms = [args, ...spilledArgs.map(([name, value = "?"]) => ({ [name]: value }))];
	return { forms, validated };
}

/** `args` in the shape argument repair gives them, with every field kept. */
function repaired(name: string, args: unknown, now: Schema): unknown {
	const tool = { name, description: "", parameters: containersOf(now, true) };
	try {
		return validateToolArguments(tool, { type: "toolCall", id: "", name, arguments: args as Schema });
	} catch {
		// A container of the wrong type: the call fails its own validation too.
		return args;
	}
}

/** Adds to `found` the path of each field sent in `value` that `shown` declares and `now` neither declares nor requires. */
function findRemoved(value: unknown, shown: unknown, now: unknown, found: Set<string>, path = ""): void {
	if (!isPlain(shown) || !isPlain(now)) return;
	if (Array.isArray(value)) {
		if (containerOf(shown) !== "array" || containerOf(now) !== "array") return;
		for (const item of value) findRemoved(item, shown.items, now.items, found, path);
		return;
	}
	const isRoot = path === "";
	const takesObject = (schema: Schema) => containerOf(schema) === "object" || (isRoot && schema.type === undefined);
	if (!isRecord(value) || !takesObject(shown) || !takesObject(now)) return;
	const declared = declaredBy(now);
	if (!isRecord(shown.properties) || !isRecord(declared)) return;
	// Empty `properties` do not mean that no field is taken: TypeScript MCP SDK 1.x publishes them for a union of
	// objects. Only a closed root says that the tool takes no parameters.
	if (Object.keys(declared).length === 0 && !(isRoot && now.additionalProperties === false)) return;
	for (const name in value) {
		if (!Object.hasOwn(shown.properties, name) || isPlaceholder(value[name])) continue;
		if (Object.hasOwn(declared, name)) {
			findRemoved(value[name], shown.properties[name], declared[name], found, `${path}${name}.`);
		} else if (![now.required].flat().includes(name) && !(isRoot && name === INTENT_FIELD)) {
			found.add(path + name);
		}
	}
}

const withFields = (names: string[]): Schema => ({ properties: Object.fromEntries(names.map(name => [name, {}])) });

const EXPECTED = "\n\nExpected parameters: ";

/**
 * Every definition of `name` the model was shown since the last `/clear`: those its requests declared, and the
 * parameters a rejected call listed, which may be of a change no request declared yet. Only the tool's own results are
 * read for these; a call made from another tool has them recorded, as that tool's text can say anything.
 */
function* shownDefinitions(branch: readonly SessionEntry[], name: string): Generator<Schema> {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type === "reset_boundary") return;
		if (entry.type === "custom" && entry.customType === COMMITTED_HEAD_CUSTOM_TYPE) {
			const wire = (entry.data as PersistedHeadData | undefined)?.wire;
			for (const spec of [...(wire?.tools ?? []), ...(wire?.standby ?? [])]) {
				if (spec.name === name && isRecord(spec.parameters)) yield spec.parameters;
			}
		} else if (entry.type === "custom" && entry.customType === LISTED_PARAMETERS_CUSTOM_TYPE) {
			const listed = entry.data as ListedParametersData | undefined;
			if (listed?.tool === name) yield withFields(listed.parameters);
		} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.isError) {
			const [block] = entry.message.content;
			if (entry.message.toolName !== name || block?.type !== "text") continue;
			if (![`Validation failed for tool "${name}"`, refusalOf(name)].some(start => block.text.startsWith(start)))
				continue;
			const listed = block.text.split(EXPECTED)[1]?.split("\n", 1)[0];
			if (!listed) continue;
			yield withFields(listed.split(", ").map(field => field.replace(/ \((required|optional)\)$/, "")));
		}
	}
}

const refusalOf = (name: string): string => `Tool "${name}" was not run: its definition changed`;

/** The definition by which calls to `tool` are checked: its server's own, if that is plain. */
function checkedBy(tool: AgentTool): Schema | undefined {
	if (!mcpToolRoute(tool) || !("mcpInputSchema" in tool)) return undefined;
	return isPlain(tool.mcpInputSchema) ? tool.mcpInputSchema : undefined;
}

const quoted = (paths: Iterable<string>): string => [...paths].map(path => JSON.stringify(path)).join(", ");

/**
 * Why `args`, as the model sent them, must not run: they have fields the MCP tool `tool` no longer has. Earlier
 * definitions count whatever kind of tool they came from; only `tool` decides which fields are accepted. `validatedBy`
 * is the definition that validates and runs the call, when `tool` has replaced it since. It may have dropped a field
 * that `tool` has again.
 */
export function staleCallRefusal(
	branch: readonly SessionEntry[],
	tool: AgentTool,
	args: unknown,
	validatedBy = tool,
): string | undefined {
	const now = checkedBy(tool);
	const replaced = validatedBy === tool ? undefined : checkedBy(validatedBy);
	if (!now && !replaced) return undefined;
	const shown = [...shownDefinitions(branch, tool.name)];
	if (shown.length === 0) return undefined;
	const { forms, validated } = sentForms(validatedBy, args);
	const removedBy = (schema: Schema, sent: unknown[]) => {
		const found = new Set<string>();
		for (const form of sent) {
			const value = repaired(tool.name, form, schema);
			for (const earlier of shown) findRemoved(value, earlier, schema, found);
		}
		return found;
	};
	const stale = now && removedBy(now, forms);
	if (now && stale?.size) {
		const required = [now.required ?? []].flat();
		const listed = [...new Set([...Object.keys(declaredBy(now) as Schema), ...required])]
			.map(name => (required.includes(name) ? `${name} (required)` : name))
			.join(", ");
		return `${refusalOf(tool.name)} during this session, and it no longer has ${quoted(stale)}.${listed ? EXPECTED + listed : " It takes no parameters."}`;
	}
	if (!replaced || replaced === now) return undefined;
	// An open definition keeps the fields it does not declare, so they still reach the server.
	const kept = removedBy(replaced, [validated]);
	const lost = [...removedBy(replaced, forms)].filter(path => !kept.has(path));
	if (lost.length === 0) return undefined;
	return `${refusalOf(tool.name)} while it was being called, and it would have run without ${quoted(lost)}. Call it again.`;
}

/**
 * The parameters that the error of a rejected call lists, to record for a call whose result may not carry the name of
 * `tool`; undefined when the call is not rejected, its error lists none, or an earlier definition has them all.
 */
export function listedParameters(
	branch: readonly SessionEntry[],
	tool: AgentTool,
	args: unknown,
	refusal: string | undefined,
): ListedParametersData | undefined {
	if (!mcpToolRoute(tool)) return undefined;
	// The names come from the definition, not from the error, which also quotes what was sent.
	const { properties } = toolWireSchema(tool);
	if (!isRecord(properties)) return undefined;
	const parameters = Object.keys(properties);
	for (const shown of shownDefinitions(branch, tool.name)) {
		const { properties: earlier } = shown;
		if (isPlain(shown) && isRecord(earlier) && parameters.every(name => Object.hasOwn(earlier, name)))
			return undefined;
	}
	let error = refusal;
	try {
		if (!error) validateToolArguments(tool, callOf(tool, args));
	} catch (invalid) {
		error = String(invalid);
	}
	return error?.includes(EXPECTED) ? { tool: tool.name, parameters } : undefined;
}
