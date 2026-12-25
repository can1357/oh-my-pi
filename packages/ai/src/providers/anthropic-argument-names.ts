import { formatLocalRefPointer, parseLocalRefPointer } from "@oh-my-pi/omptype";
import { isRecord } from "../utils";
import { spillToDescription } from "../utils/schema/spill";

const MAX_NAME_LENGTH = 64;
/** Names the API accepts at the top level of an `input_schema`. It does not check nested ones. */
const ACCEPTED_NAME = /^[a-zA-Z0-9_.-]{1,64}$/;

/** Accepted stand-ins for the arguments of one tool whose own names the API refuses. */
export interface AnthropicArgumentNames {
	/** The tool's name → the name sent. */
	toWire: ReadonlyMap<string, string>;
	/** The name sent → the tool's name. */
	toTool: ReadonlyMap<string, string>;
}

/** Stand-ins for the refused names of `properties`; they depend on nothing else, so every request picks the same ones. */
function planArgumentNames(properties: Record<string, unknown>): AnthropicArgumentNames | undefined {
	const names = Object.keys(properties);
	const refused = names.filter(name => !ACCEPTED_NAME.test(name));
	if (refused.length === 0) return undefined;
	const taken = new Set(names);
	const toWire = new Map<string, string>();
	const toTool = new Map<string, string>();
	for (const name of refused) {
		const base = name.replace(/[^a-zA-Z0-9_.-]/gu, "_").slice(0, MAX_NAME_LENGTH) || "_";
		let wireName = base;
		for (let n = 2; taken.has(wireName); n++) {
			const suffix = `_${n}`;
			wireName = base.slice(0, MAX_NAME_LENGTH - suffix.length) + suffix;
		}
		taken.add(wireName);
		toWire.set(name, wireName);
		toTool.set(wireName, name);
	}
	return { toWire, toTool };
}

/** A copy of `node` whose `$ref`s into the root `properties` use the names sent. */
function renameRefs(node: unknown, toWire: ReadonlyMap<string, string>): unknown {
	if (Array.isArray(node)) return node.map(entry => renameRefs(entry, toWire));
	if (!isRecord(node)) return node;
	return Object.fromEntries(
		Object.entries(node).map(([key, value]) => {
			if (key !== "$ref" || typeof value !== "string") return [key, renameRefs(value, toWire)];
			const [root, name, ...rest] = parseLocalRefPointer(value) ?? [];
			const wireName = root === "properties" && name !== undefined ? toWire.get(name) : undefined;
			return [key, wireName === undefined ? value : formatLocalRefPointer([root, wireName, ...rest])];
		}),
	);
}

/**
 * Give the top-level properties of a normalized `input_schema` names the API accepts, naming the original in the
 * description. One refused name fails the whole request, not just its tool. Returns undefined when all are accepted.
 */
export function renameAnthropicSchemaArguments(
	schema: Record<string, unknown>,
): { schema: Record<string, unknown>; names: AnthropicArgumentNames } | undefined {
	if (!isRecord(schema.properties)) return undefined;
	const names = planArgumentNames(schema.properties);
	if (!names) return undefined;
	const { toWire } = names;
	const renamed = renameRefs(schema, toWire) as Record<string, unknown>;
	renamed.properties = Object.fromEntries(
		Object.entries(renamed.properties as Record<string, unknown>).map(([name, property]) => {
			const wireName = toWire.get(name);
			if (wireName === undefined) return [name, property];
			// `true` accepts anything, like `{}`; `false` has no room for a description.
			const described = property === true ? {} : property;
			if (isRecord(described)) spillToDescription(described, [["name", name]]);
			return [wireName, described];
		}),
	);
	if (Array.isArray(renamed.required)) renamed.required = renamed.required.map(name => toWire.get(name) ?? name);
	return { schema: renamed, names };
}

/** `args` with its top-level keys renamed; returned as is when none are. A key never overwrites another. */
export function renameAnthropicArguments<T>(args: T, names: ReadonlyMap<string, string> | undefined): T {
	if (!names || !isRecord(args) || !Object.keys(args).some(key => names.has(key))) return args;
	return Object.fromEntries(
		Object.entries(args).map(([key, value]) => {
			const name = names.get(key);
			return [name === undefined || Object.hasOwn(args, name) ? key : name, value];
		}),
	) as T;
}
