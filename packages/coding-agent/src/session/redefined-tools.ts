/**
 * Refuses calls that follow a definition an MCP tool no longer has. When a server drops a parameter, the model may
 * still send it, and argument repair would delete or rename it: a call with a removed `dryRun: true` would run for
 * real. Other tools are not checked: they may handle fields they do not declare.
 */
import { type AgentTool, extractIntent } from "@oh-my-pi/pi-agent-core";
import { type Tool, validateToolArguments } from "@oh-my-pi/pi-ai";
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
function containerOf(schema: Schema, isRoot = false): "object" | "array" | undefined {
	const { type = isRoot ? "object" : undefined } = schema;
	const [only, ...others] = [type].flat().filter(name => name !== "null");
	return others.length === 0 && (only === "object" || only === "array") ? only : undefined;
}

/** The fields a plain `schema` declares: a closed one without `properties` takes none, an open one takes any. */
const declaredBy = ({ properties, additionalProperties }: Schema): unknown =>
	properties ?? (additionalProperties === false ? {} : undefined);

/** Text for an empty value, written as JSON or not. Whitespace alone is a value, such as a delimiter. */
const EMPTY_TEXT = /^(?:\s*(?:null|"null"|""|\[\s*\]|\{\s*\})\s*)?$/;

/** Whether `value` stands for "not sent", which models also write as an empty object or array, or as text for one. */
function isPlaceholder(value: unknown): boolean {
	if (typeof value === "string") return EMPTY_TEXT.test(value);
	if (typeof value === "object") return value === null || Object.keys(value).length === 0;
	return value === undefined;
}

/**
 * What a definition lost: in an object its lost fields by name, with what a field it still has lost inside; in an array
 * what its items lost.
 */
type Removed = Map<string, Removed | undefined> | [items: Removed];

/** `now` with only the way to what it lost, so repair by it neither drops nor renames a field. */
function containersOf(now: Schema, removed: Removed): Schema {
	const { type = "object" } = now;
	if (Array.isArray(removed)) return { type, items: containersOf(now.items as Schema, removed[0]) };
	const fields: [string, Schema][] = [];
	for (const [name, inside] of removed) {
		if (inside) fields.push([name, containersOf((now.properties as Schema)[name] as Schema, inside)]);
	}
	return { type, properties: Object.fromEntries(fields) };
}

const callOf = (tool: Tool, args: unknown) => ({
	type: "toolCall" as const,
	id: "",
	name: tool.name,
	arguments: args as Schema,
});

/** What a call sends: its own arguments, and each one that ran into the text of another, once per name and text. */
interface Sent {
	args: unknown;
	spilled: [name: string, value: string][];
	/** What the validating tool runs with; undefined when the call is not valid. */
	validated?: unknown;
}

/** What `args` send. Only validation by `tool` tells an argument in the text of another one from text that looks like it. */
function sentBy(tool: AgentTool, args: unknown): Sent {
	const spilledArgs: SpilledArg[] = [];
	let validated: unknown;
	try {
		validated = validateToolArguments(tool, callOf(tool, args), { spilledArgs });
	} catch {
		// The call's own validation reports this.
	}
	// An argument whose value cannot be read was still sent: any value that is not a placeholder says so.
	const spilled: Sent["spilled"] = [];
	const seen = new Set<string>();
	for (const [name, value = "?"] of spilledArgs) {
		const key = JSON.stringify([name, value]);
		if (seen.has(key) || isPlaceholder(value)) continue;
		seen.add(key);
		spilled.push([name, value]);
	}
	return { args, spilled, validated };
}

/**
 * `args` in the shape argument repair gives them, with every field and its line ends kept; `containers` is from
 * {@link containersOf}.
 */
function repaired(containers: Schema, args: unknown): unknown {
	const tool = { name: "", description: "", parameters: containers };
	try {
		return validateToolArguments(tool, callOf(tool, args), { keepLineEnds: true });
	} catch {
		// A container of the wrong type: the call fails its own validation too.
		return args;
	}
}

/**
 * Adds to `removed` the fields that `shown` declares and `now` neither declares nor requires; undefined when there are
 * none. Comparing the definitions once keeps the check of a value independent of their size and number.
 */
function addRemoved(removed: Removed | undefined, shown: unknown, now: unknown, isRoot = false): Removed | undefined {
	if (!isPlain(shown) || !isPlain(now)) return removed;
	const container = containerOf(now, isRoot);
	if (!container || containerOf(shown, isRoot) !== container) return removed;
	if (container === "array") {
		const items = addRemoved(Array.isArray(removed) ? removed[0] : undefined, shown.items, now.items);
		return items && [items];
	}
	const declared = declaredBy(now);
	if (!isRecord(shown.properties) || !isRecord(declared)) return removed;
	// Empty `properties` do not mean that no field is taken: TypeScript MCP SDK 1.x publishes them for a union of
	// objects. Only a closed root says that the tool takes no parameters.
	if (Object.keys(declared).length === 0 && !(isRoot && now.additionalProperties === false)) return removed;
	const fields = removed instanceof Map ? removed : new Map<string, Removed | undefined>();
	for (const name of Object.keys(shown.properties)) {
		const isDeclared = Object.hasOwn(declared, name);
		if (!isDeclared && ([now.required].flat().includes(name) || (isRoot && name === INTENT_FIELD))) continue;
		const inside = isDeclared ? addRemoved(fields.get(name), shown.properties[name], declared[name]) : undefined;
		if (!isDeclared || inside) fields.set(name, inside);
	}
	return fields.size > 0 ? fields : undefined;
}

/** Adds to `found` the path of each field in `removed` that is sent in `value`, which was repaired by `schema`. */
function findRemoved(value: unknown, removed: Removed, schema: Schema, found: Set<string>, path = ""): void {
	if (Array.isArray(removed)) {
		if (!Array.isArray(value)) return;
		for (const item of value) findRemoved(item, removed[0], schema.items as Schema, found, path);
		return;
	}
	if (!isRecord(value)) return;
	for (const name in value) {
		if (isPlaceholder(value[name])) continue;
		if (removed.has(name)) {
			const inside = removed.get(name);
			const field = (schema.properties as Record<string, Schema>)[name]!;
			if (inside) findRemoved(value[name], inside, field, found, `${path}${name}.`);
			else found.add(path + name);
		} else if (name.startsWith('"')) {
			// Repair leaves a name quoted when the field it leads to is also sent.
			const lost = lostAt(name, removed, schema);
			if (lost) findLost(value[name], lost, found, path);
		}
	}
}

/** Adds to `found` the path of each lost field that `value` sends, where its name leads to `lost` but repair did not. */
function findLost(value: unknown, { path, inside, schema }: Lost, found: Set<string>, parent = ""): void {
	if (!inside) {
		found.add(parent + path);
		return;
	}
	const form = repaired({ type: "object", properties: { value: schema } }, { value }) as Schema;
	findRemoved(form.value, inside, schema, found, `${parent}${path}.`);
}

/** Adds to `found` the path of every field in `removed`. */
function addPaths(removed: Removed, found: Set<string>, path: string): void {
	if (Array.isArray(removed)) return addPaths(removed[0], found, path);
	for (const [name, inside] of removed) {
		if (inside) addPaths(inside, found, `${path}${name}.`);
		else found.add(path + name);
	}
}

/** A name that argument repair reads as a path if it has an index, such as `edits[0].old`. */
const NAME_PATH = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[\d+\])*$/;

/** `name` without the JSON quotes that models put around a key, once or more. */
function unquoted(name: string): string {
	let key = name;
	try {
		while (key.startsWith('"')) key = String(JSON.parse(key));
	} catch {
		// What is left is not quoted.
	}
	return key;
}

/** A lost field, or one that lost something `inside`, with the schema to repair it by. */
interface Lost {
	path: string;
	inside?: Removed;
	schema: Schema;
}

/**
 * The field in `removed` that a quoted or indexed name leads to; undefined when it leads to none. The name is read as
 * argument repair reads it, but without building the arrays it goes through, which can be as long as its indexes say.
 */
function lostAt(name: string, removed: Removed, containers: Schema): Lost | undefined {
	const key = unquoted(name);
	const steps = key.includes("[") && NAME_PATH.test(key) ? key.match(/\[|[A-Za-z_$][\w$]*/g)! : [key];
	const path: string[] = [];
	let inside: Removed | undefined = removed;
	let schema = containers;
	for (const step of steps) {
		if (step === "[" && !Array.isArray(inside)) return undefined;
		// A name in place of an index is that of a lone item.
		if (Array.isArray(inside)) {
			inside = inside[0];
			schema = schema.items as Schema;
			if (step === "[") continue;
		}
		if (!(inside instanceof Map) || !inside.has(step)) return undefined;
		path.push(step);
		inside = inside.get(step);
		if (!inside) break;
		schema = (schema.properties as Record<string, Schema>)[step]!;
	}
	return { path: path.join("."), inside, schema };
}

/**
 * How much text of spilled arguments is read for what a field lost inside, and what each counts beyond its own length.
 * Repair of broken JSON is slow, and text with more than this is hostile or broken.
 */
const MAX_SPILLED_TEXT = 200_000;
const SPILLED_READ_COST = 400;

/** The path of each field in `removed`, which `now` lost, that a call sends. */
function removedFrom({ args, spilled }: Sent, now: Schema, removed: Removed): Set<string> {
	const found = new Set<string>();
	const containers = containersOf(now, removed);
	const form = repaired(containers, args);
	findRemoved(form, removed, containers, found);
	// Repair leaves indexed names alone, or replaces what one holds, when another argument leads to the same place.
	const declared = declaredBy(now) as Schema;
	const root = isRecord(args) ? args : isRecord(form) ? form : {};
	for (const name in root) {
		if (!name.includes("[") || Object.hasOwn(declared, unquoted(name))) continue;
		const value = root[name];
		const lost = isPlaceholder(value) ? undefined : lostAt(name, removed, containers);
		if (lost) findLost(value, lost, found);
	}
	// Each spilled argument is checked on its own, as a name can occur twice, once empty.
	let budget = MAX_SPILLED_TEXT;
	for (const [name, value] of spilled) {
		const lost = lostAt(name, removed, containers);
		if (!lost) continue;
		if (lost.inside) budget -= value.length + SPILLED_READ_COST;
		// What is not read may hold any of them.
		if (lost.inside && budget < 0) addPaths(lost.inside, found, `${lost.path}.`);
		else findLost(value, lost, found);
	}
	return found;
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
	let removedNow: Removed | undefined;
	let removedBefore: Removed | undefined;
	let last: Schema | undefined;
	for (const shown of shownDefinitions(branch, tool.name)) {
		// Each head repeats the definitions that did not change.
		if (last && Bun.deepEquals(shown, last)) continue;
		last = shown;
		removedNow = addRemoved(removedNow, shown, now, true);
		removedBefore = addRemoved(removedBefore, shown, replaced, true);
	}
	if (!removedNow && !removedBefore) return undefined;
	// The harness's own intent is no argument, so what its text quotes was not sent.
	let sent = sentBy(validatedBy, isRecord(args) ? extractIntent(args, validatedBy).strippedArgs : args);
	if (sent.validated === undefined) {
		// Cursor calls are validated with the intent, and may be valid only by arguments that ran into it.
		const withIntent = sentBy(validatedBy, args);
		if (withIntent.validated !== undefined) sent = withIntent;
	}
	const stale = now && removedNow && removedFrom(sent, now, removedNow);
	if (now && stale?.size) {
		const required = [now.required ?? []].flat();
		const listed = [...new Set([...Object.keys(declaredBy(now) as Schema), ...required])]
			.map(name => (required.includes(name) ? `${name} (required)` : name))
			.join(", ");
		return `${refusalOf(tool.name)} during this session, and it no longer has ${quoted(stale)}.${listed ? EXPECTED + listed : " It takes no parameters."}`;
	}
	if (!replaced || !removedBefore || replaced === now) return undefined;
	// An open definition keeps the fields it does not declare, so they still reach the server. One of only line ends
	// arrives trimmed, as it does when it is declared.
	let running = sent.validated;
	try {
		running = validateToolArguments(validatedBy, callOf(validatedBy, sent.args), { keepLineEnds: true });
	} catch {
		// Valid only once trimmed, or not at all.
	}
	const kept = removedFrom({ args: running, spilled: [] }, replaced, removedBefore);
	const lost = [...removedFrom(sent, replaced, removedBefore)].filter(path => !kept.has(path));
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
