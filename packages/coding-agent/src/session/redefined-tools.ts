/**
 * Refuses calls that follow a definition an MCP tool no longer has. When a server drops a parameter, the model may
 * still send it, and argument repair would delete or rename it: a call with a removed `dryRun: true` would run for
 * real. Other tools are not checked: they may handle fields they do not declare.
 */
import { type AgentTool, extractIntent } from "@oh-my-pi/pi-agent-core";
import { type Tool, validateToolArguments } from "@oh-my-pi/pi-ai";
import { parseContainerText, type SpilledArg } from "@oh-my-pi/pi-ai/utils/validation";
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
	/** The text with `<arg_key>` tags that repair discards. */
	discarded?: string;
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
	const spilled: Sent["spilled"] = [];
	const discarded: string[] = [];
	const seen = new Set<string>();
	for (const entry of spilledArgs) {
		if (typeof entry === "string") {
			discarded.push(entry);
			continue;
		}
		const [name, value] = entry;
		const key = JSON.stringify(entry);
		if (seen.has(key) || isPlaceholder(value)) continue;
		seen.add(key);
		spilled.push([name, value]);
	}
	return { args, spilled, discarded: discarded.join("\n"), validated };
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

/** A name that argument repair reads as a path if it has an index, such as `edits[0].old`. */
const NAME_PATH = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[\d+\])*$/;

/**
 * The fields that a key sent for `schema`, which lost `lost`, can name, each as the steps to it, `[` for an index:
 * models also send a key quoted or as a path. Repair keeps some of these keys as they are, so one that is itself the
 * name of a field, removed or not, is that field.
 */
function fieldsNamedBy(name: string, lost: Removed, schema: Schema): string[][] {
	let key = name;
	try {
		while (key.startsWith('"')) key = String(JSON.parse(key));
	} catch {
		// What is left is not quoted.
	}
	const isField = (lost instanceof Map && lost.has(key)) || Object.hasOwn(schema.properties ?? {}, key);
	const isPath = !isField && key.includes("[") && NAME_PATH.test(key);
	const steps = isPath ? key.match(/\[|[A-Za-z_$][\w$]*/g)! : [key];
	return key === name ? [steps] : [[name], steps];
}

/**
 * How much text of spilled arguments is read for what a field lost inside, and what each counts beyond its own length.
 * Reading broken JSON is slow, and text with more than this is hostile or broken.
 */
const MAX_SPILLED_TEXT = 200_000;
const SPILLED_READ_COST = 400;

/** `text` with its JSON escapes written alike, however many times it was encoded. */
const unescaped = (text: string): string =>
	text.replace(/\\+(?:u([\da-f]{4})|(["/]))?/gi, (_, code?: string, char?: string) =>
		code ? String.fromCharCode(Number.parseInt(code, 16)) : (char ?? "\\"),
	);

/**
 * Whether `text`, which is {@link unescaped}, has `name` as a whole word. The letter of an escape such as `\n` is not
 * part of the word after it, and is no word itself. A longer word such as `\note` may follow a plain backslash, so it
 * counts.
 */
function isNamedIn(text: string, name: string): boolean {
	const word = RegExp.escape(unescaped(name));
	const notBefore = /^[nrtbf]$/.test(name) ? "\\p{L}\\p{N}_\\\\" : "\\p{L}\\p{N}_";
	return new RegExp(`(?:(?<![${notBefore}])|(?<=\\\\[nrtbf]))${word}(?![\\p{L}\\p{N}_])`, "u").test(text);
}

/**
 * The copies of each field in `removed`, which `now` lost, that a call sends: by path, whether each has a value.
 *
 * The arguments are read as they were sent, each key and text in every way that argument repair can read it. They are
 * not repaired first: repair drops, renames, trims, merges and rejects, and any of these can hide a field. Text that
 * repair discards is not read at all: a field counts as sent if its own name is in there, whatever is around it.
 */
function removedIn(
	{ args, spilled, discarded, validated }: Sent,
	now: Schema,
	removed: Removed,
): Map<string, boolean[]> {
	const found = new Map<string, boolean[]>();
	// A call that is not valid does not run, so its own text needs no full reading either.
	let budget = validated === undefined ? MAX_SPILLED_TEXT : Number.POSITIVE_INFINITY;
	const add = (path: string, hasValue: boolean) => {
		const copies = found.get(path);
		if (copies) copies.push(hasValue);
		else found.set(path, [hasValue]);
	};
	/** Reads `value`, sent for a field that lost `lost` inside, or was lost itself. */
	const read = (value: unknown, lost: Removed | undefined, schema: unknown, path: string): void => {
		if (!lost) return add(path, !isPlaceholder(value));
		const isList = Array.isArray(lost);
		let sent = value;
		if (typeof value === "string") {
			budget -= value.length + SPILLED_READ_COST;
			// What is not read may hold any of them.
			if (budget < 0) return addAll(lost, path);
			sent = parseContainerText(value, isList ? ["array", "object"] : ["object"]);
		}
		if (isList) {
			// A lone item can stand for the list.
			for (const item of Array.isArray(sent) ? sent : [sent]) read(item, lost[0], (schema as Schema).items, path);
		} else if (isRecord(sent)) {
			for (const name in sent) readField(name, sent[name], lost, schema as Schema, path);
		}
	};
	const readField = (name: string, value: unknown, within: Removed, schema: Schema, parent: string): void => {
		for (const steps of fieldsNamedBy(name, within, schema)) readAt(steps, value, within, schema, parent);
	};
	const readAt = (steps: string[], value: unknown, within: Removed, schema: Schema, parent: string): void => {
		let lost: Removed | undefined = within;
		let field: unknown = schema;
		let path = parent;
		stepsLoop: for (const step of steps) {
			// An index consumes one list. A name leaves repair to wrap the item in every remaining list.
			while (Array.isArray(lost)) {
				lost = lost[0];
				field = (field as Schema).items;
				if (step === "[") continue stepsLoop;
			}
			if (!(lost instanceof Map) || !lost.has(step)) return;
			path = path ? `${path}.${step}` : step;
			lost = lost.get(step);
			if (!lost) break;
			field = ((field as Schema).properties as Schema)[step];
		}
		read(value, lost, field, path);
	};
	/** Adds the fields in `lost` whose own name passes `isSent`. */
	const addAll = (lost: Removed, path: string, isSent = (_name: string) => true): void => {
		if (Array.isArray(lost)) return addAll(lost[0], path, isSent);
		for (const [name, inside] of lost) {
			const field = path ? `${path}.${name}` : name;
			if (inside) addAll(inside, field, isSent);
			else if (isSent(name)) add(field, true);
		}
	};
	read(args, removed, now, "");
	budget = MAX_SPILLED_TEXT;
	for (const [name, value] of spilled) readField(name, value, removed, now, "");
	if (discarded) {
		const text = unescaped(discarded);
		addAll(removed, "", name => isNamedIn(text, name));
	}
	return found;
}

/** The paths of the fields of which any copy has a value. */
const sentPaths = (found: Map<string, boolean[]>): string[] =>
	[...found.keys()].filter(path => found.get(path)!.includes(true));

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
	if (sent.validated === undefined && isRecord(args) && Object.hasOwn(args, INTENT_FIELD)) {
		// Cursor calls are validated with the intent, and may be valid only by arguments that ran into it.
		const withIntent = sentBy(validatedBy, args);
		if (withIntent.validated !== undefined) sent = withIntent;
	}
	const stale = now && removedNow ? sentPaths(removedIn(sent, now, removedNow)) : [];
	if (now && stale.length > 0) {
		const required = [now.required ?? []].flat();
		const listed = [...new Set([...Object.keys(declaredBy(now) as Schema), ...required])]
			.map(name => (required.includes(name) ? `${name} (required)` : name))
			.join(", ");
		return `${refusalOf(tool.name)} during this session, and it no longer has ${quoted(stale)}.${listed ? EXPECTED + listed : " It takes no parameters."}`;
	}
	if (!replaced || !removedBefore || replaced === now) return undefined;
	// An open definition keeps the fields it does not declare, so they still reach the server.
	const kept = removedIn({ args: sent.validated, spilled: [], validated: sent.validated }, replaced, removedBefore);
	const copies = removedIn(sent, replaced, removedBefore);
	const lost = sentPaths(copies).filter(path => copies.get(path)!.length > (kept.get(path)?.length ?? 0));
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
