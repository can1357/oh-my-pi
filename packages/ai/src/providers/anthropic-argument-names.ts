import { formatLocalRefPointer, parseLocalRefPointer } from "@oh-my-pi/omptype";
import { isRecord } from "../utils";
import { spillToDescription } from "../utils/schema/spill";

const MAX_NAME_LENGTH = 64;
/** Names the API accepts at the top level of an `input_schema`. It does not check nested ones. */
const ACCEPTED_NAME = /^[a-zA-Z0-9_.-]{1,64}$/;

/** `base`, or its first numbered variant that is not `taken`, within the accepted length. */
function freeName(base: string, taken: (name: string) => boolean): string {
	let name = base;
	for (let n = 2; taken(name); n++) {
		const suffix = `_${n}`;
		name = base.slice(0, MAX_NAME_LENGTH - suffix.length) + suffix;
	}
	return name;
}

/** `args` with its top-level keys renamed; returned as is when none are. A key never overwrites another. */
function renameKeys<T>(args: T, names: ReadonlyMap<string, string>): T {
	if (!isRecord(args) || !Object.keys(args).some(key => names.has(key))) return args;
	return Object.fromEntries(
		Object.entries(args).map(([key, value]) => {
			const name = names.get(key);
			return [name === undefined || Object.hasOwn(args, name) ? key : name, value];
		}),
	) as T;
}

/**
 * Accepted stand-ins for the arguments of one tool whose own names the API refuses. One refused top-level name fails
 * the whole request, not just its tool. The stand-ins depend only on the schema, so every request picks the same ones.
 */
export class AnthropicArgumentNames {
	/** The tool's name → the name sent. */
	readonly #toWire = new Map<string, string>();
	/** The name sent → the tool's name. */
	readonly #toTool = new Map<string, string>();
	/** Name under `$defs` of a copy of the root, for the `$ref`s that point into it. */
	readonly #rootDef: string;
	#rootDefUsed = false;

	constructor(refused: readonly string[], properties: Record<string, unknown>, defs: unknown) {
		this.#rootDef = freeName("root", name => isRecord(defs) && Object.hasOwn(defs, name));
		for (const name of refused) {
			const base = name.replace(/[^a-zA-Z0-9_.-]/gu, "_").slice(0, MAX_NAME_LENGTH) || "_";
			const wireName = freeName(base, taken => Object.hasOwn(properties, taken) || this.#toTool.has(taken));
			this.#toWire.set(name, wireName);
			this.#toTool.set(wireName, name);
		}
	}

	/** Undefined when the API accepts every top-level name of the object schema `root`. */
	static plan(root: Record<string, unknown>): AnthropicArgumentNames | undefined {
		if (!isRecord(root.properties)) return undefined;
		const refused = Object.keys(root.properties).filter(name => !ACCEPTED_NAME.test(name));
		return refused.length > 0 ? new AnthropicArgumentNames(refused, root.properties, root.$defs) : undefined;
	}

	/**
	 * Where a schema's `$ref` points once the root is renamed. A `$ref` into the root moves to a copy with the tool's
	 * own names: only top-level arguments are restored, so nested ones must never be declared under a stand-in.
	 */
	readonly retargetRef = (ref: string): string => {
		const pointer = parseLocalRefPointer(ref);
		if (!pointer || pointer[0] === "$defs" || pointer[0] === "definitions") return ref;
		this.#rootDefUsed = true;
		return formatLocalRefPointer(["$defs", this.#rootDef, ...pointer]);
	};

	/** The normalized root `schema` under the stand-ins, each naming the original in its description. */
	renameSchema(schema: Record<string, unknown>): Record<string, unknown> {
		const properties = Object.entries(schema.properties as Record<string, unknown>).map(([name, property]) => {
			const wireName = this.#toWire.get(name);
			// `false` has no room for a description; `true` accepts anything, like `{}`.
			if (wireName === undefined || property === false) return [wireName ?? name, property];
			const described = isRecord(property) ? { ...property } : {};
			spillToDescription(described, [["name", name]]);
			return [wireName, described];
		});
		const renamed: Record<string, unknown> = { ...schema, properties: Object.fromEntries(properties) };
		if (Array.isArray(schema.required)) {
			renamed.required = schema.required.map(name => this.#toWire.get(name) ?? name);
		}
		if (this.#rootDefUsed) {
			const { $defs, definitions: _definitions, ...root } = schema;
			renamed.$defs = { ...(isRecord($defs) ? $defs : {}), [this.#rootDef]: root };
		}
		return renamed;
	}

	/** Arguments of an earlier call, under the names the schema declares. */
	encode<T>(args: T): T {
		return renameKeys(args, this.#toWire);
	}

	/** Arguments of a model's call, under the tool's own names. */
	decode<T>(args: T): T {
		return renameKeys(args, this.#toTool);
	}
}
