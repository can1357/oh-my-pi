/**
 * Refuses calls that follow a definition an MCP tool no longer has. When a server drops a parameter, the model may
 * still send it, and argument repair would delete or rename it: a call with a removed `dryRun: true` would run for
 * real. Other tools are not checked: they may handle fields they do not declare.
 */
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { validateToolArguments } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { mcpToolRoute } from "../mcp/namespaces";
import { mcpInputSchemaOf } from "../mcp/tool-bridge";
import { COMMITTED_HEAD_CUSTOM_TYPE, type SessionEntry } from "./session-entries";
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
	const { type, properties, items } = schema;
	if (type === "array") return { type, items: containersOf(items) };
	if (type !== "object" && !(isRoot && type === undefined)) return {};
	const fields = Object.entries(isRecord(properties) ? properties : {});
	return {
		type: "object",
		properties: Object.fromEntries(fields.map(([name, field]) => [name, containersOf(field)])),
	};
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
		if (shown.type !== "array" || now.type !== "array") return;
		for (const item of value) findRemoved(item, shown.items, now.items, found, path);
		return;
	}
	const isRoot = path === "";
	const takesObject = ({ type }: Schema) => type === "object" || (isRoot && type === undefined);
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

const EXPECTED = "\n\nExpected parameters: ";

/**
 * Every definition of `name` the model was shown since the last `/clear`: those its requests declared, and the
 * parameters a rejected call listed, which may be of a change no request declared yet.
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
		} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.isError) {
			const [block] = entry.message.content;
			if (entry.message.toolName !== name || block?.type !== "text") continue;
			if (![`Validation failed for tool "${name}"`, refusalOf(name)].some(start => block.text.startsWith(start)))
				continue;
			const listed = block.text.split(EXPECTED)[1]?.split("\n", 1)[0];
			if (!listed) continue;
			const names = listed.split(", ").map(field => field.replace(/ \((required|optional)\)$/, ""));
			yield { properties: Object.fromEntries(names.map(name => [name, {}])) };
		}
	}
}

const refusalOf = (name: string): string => `Tool "${name}" was not run: its definition changed`;

/**
 * Why `args`, as the model sent them, must not run: they have fields the MCP tool `tool` no longer has. Earlier
 * definitions count whatever kind of tool they came from; only `tool` decides which fields are accepted.
 */
export function staleCallRefusal(branch: readonly SessionEntry[], tool: AgentTool, args: unknown): string | undefined {
	if (!mcpToolRoute(tool)) return undefined;
	const now = mcpInputSchemaOf(tool.parameters as object);
	if (!isPlain(now)) return undefined;
	const stale = new Set<string>();
	const sent = repaired(tool.name, args, now);
	for (const shown of shownDefinitions(branch, tool.name)) findRemoved(sent, shown, now, stale);
	if (stale.size === 0) return undefined;
	const required = [now.required ?? []].flat();
	const listed = [...new Set([...Object.keys(declaredBy(now) as Schema), ...required])]
		.map(name => (required.includes(name) ? `${name} (required)` : name))
		.join(", ");
	return `${refusalOf(tool.name)} during this session, and it no longer has ${[...stale]
		.map(path => JSON.stringify(path))
		.join(", ")}.${listed ? EXPECTED + listed : " It takes no parameters."}`;
}
