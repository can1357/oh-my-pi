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

/**
 * Rewrites the top-level keys of a JSON object while its text streams in, leaving everything else, malformed text
 * included, as it came. A key is held back until it is complete.
 */
export class TopLevelKeyRewriter {
	readonly #names: ReadonlyMap<string, string>;
	#depth = 0;
	/** The next string is a top-level key. */
	#keyNext = false;
	#inString = false;
	#escaped = false;
	/** Text of the top-level key being read, from its opening quote. */
	#key = "";

	constructor(names: ReadonlyMap<string, string>) {
		this.#names = names;
	}

	push(text: string): string {
		let out = "";
		for (const char of text) {
			if (this.#key) this.#key += char;
			else if (!this.#inString && char === '"' && this.#keyNext) this.#key = char;
			else out += char;

			if (this.#inString) {
				if (this.#escaped) this.#escaped = false;
				else if (char === "\\") this.#escaped = true;
				else if (char === '"') {
					this.#inString = false;
					if (this.#key) out += this.#rename(this.flush());
				}
			} else if (char === '"') {
				this.#inString = true;
				this.#keyNext = false;
			} else if (char === "{" || char === "[") {
				this.#depth++;
				this.#keyNext = char === "{" && this.#depth === 1;
			} else if (char === "}" || char === "]") this.#depth--;
			else if (char === ",") this.#keyNext = this.#depth === 1;
		}
		return out;
	}

	/** The key held back, when the text ended inside one. */
	flush(): string {
		const key = this.#key;
		this.#key = "";
		return key;
	}

	#rename(key: string): string {
		try {
			const name = this.#names.get(JSON.parse(key));
			return name === undefined ? key : JSON.stringify(name);
		} catch {
			return key;
		}
	}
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

	constructor(refused: readonly string[], properties: Record<string, unknown>, root: Record<string, unknown>) {
		const { $defs } = root;
		this.#rootDef = freeName("root", name => isRecord($defs) && Object.hasOwn($defs, name));
		// An open schema allows undeclared keys, a stand-in's name among them. Such a key trades places with the
		// tool's name, so that no two keys ever share a name.
		const open = (root.additionalProperties ?? false) !== false || root.patternProperties !== undefined;
		for (const name of refused) {
			const base = name.replace(/[^a-zA-Z0-9_.-]/gu, "_").slice(0, MAX_NAME_LENGTH) || "_";
			const wireName = freeName(base, taken => Object.hasOwn(properties, taken) || this.#toTool.has(taken));
			this.#toWire.set(name, wireName);
			this.#toTool.set(wireName, name);
			if (open) {
				this.#toWire.set(wireName, name);
				this.#toTool.set(name, wireName);
			}
		}
	}

	/** Undefined when the API accepts every top-level name of the object schema `root`. */
	static plan(root: Record<string, unknown>): AnthropicArgumentNames | undefined {
		if (!isRecord(root.properties)) return undefined;
		const refused = Object.keys(root.properties).filter(name => !ACCEPTED_NAME.test(name));
		return refused.length > 0 ? new AnthropicArgumentNames(refused, root.properties, root) : undefined;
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
		const properties = Object.entries(isRecord(schema.properties) ? schema.properties : {}).map(
			([name, property]) => {
				const wireName = this.#toWire.get(name);
				// `false` has no room for a description; `true` accepts anything, like `{}`.
				if (wireName === undefined || property === false) return [wireName ?? name, property];
				const described = isRecord(property) ? { ...property } : {};
				spillToDescription(described, [["name", name]]);
				return [wireName, described];
			},
		);
		const renamed: Record<string, unknown> = { ...schema, properties: Object.fromEntries(properties) };
		if (Array.isArray(schema.required)) {
			renamed.required = schema.required.map(name => this.#toWire.get(name) ?? name);
		}
		// These fix or suggest the whole input, so they hold argument names too.
		for (const keyword of ["const", "default"]) {
			if (isRecord(schema[keyword])) renamed[keyword] = this.encode(schema[keyword]);
		}
		if (Array.isArray(schema.enum)) {
			renamed.enum = schema.enum.map(input => (isRecord(input) ? this.encode(input) : input));
		}
		if (this.#rootDefUsed) {
			const { $defs, definitions: _definitions, ...root } = schema;
			renamed.$defs = { ...(isRecord($defs) ? $defs : {}), [this.#rootDef]: root };
		}
		return renamed;
	}

	/** Arguments of an earlier call, under the names the schema declares. */
	encode(args: Record<string, unknown>): Record<string, unknown> {
		return Object.fromEntries(Object.entries(args).map(([key, value]) => [this.#toWire.get(key) ?? key, value]));
	}

	/** Arguments of a model's call, under the tool's own names. */
	decode(args: Record<string, unknown>): Record<string, unknown> {
		return Object.fromEntries(Object.entries(args).map(([key, value]) => [this.#toTool.get(key) ?? key, value]));
	}

	/** {@link decode} for the JSON text of one call as it streams in. */
	decodeStream(): TopLevelKeyRewriter {
		return new TopLevelKeyRewriter(this.#toTool);
	}
}
