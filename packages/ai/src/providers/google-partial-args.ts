/**
 * Serializes Vertex's streamed function-call argument fragments (`partialArgs`) into JSON text.
 *
 * With `toolConfig.functionCallingConfig.streamFunctionCallArguments`, Vertex sends a call's
 * arguments as fragments keyed by JSONPath, in the order the model generates them; a string
 * arrives as chunks under one path. {@link PartialArgsJson} turns each fragment into the JSON
 * text it appends, so the concatenated output is always a prefix of the final arguments object:
 * the contract `toolcall_delta` consumers and streaming previews rely on.
 *
 * @example
 * const json = new PartialArgsJson("google-vertex");
 * json.push({ jsonPath: "$.path", stringValue: "a.ts" }); // '{"path":"a.ts'
 * json.push({ jsonPath: "$.edits[0].text", stringValue: "x" }); // '","edits":[{"text":"x'
 * json.finish(); // '"}]}'
 */
import * as AIError from "../error";
import type { PartialArg } from "./google-types";

/** A JSONPath step: an object member name or an array index. */
type Segment = string | number;

/** An open object (its member names so far) or array (its element count so far). */
type Frame = { names: Set<string> } | { length: number };

/** `.name`, `[0]`, `['name']`, `["name"]`; RFC 9535 escapes stay in the quoted groups. */
const SEGMENT = /\.([^.[]+)|\[(\d+)\]|\['((?:[^'\\]|\\.)*)'\]|\["((?:[^"\\]|\\.)*)"\]/y;
const ESCAPE = /\\(?:u([0-9a-fA-F]{4})|(.))/g;
const ESCAPED: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/**
 * Splits a fragment's `jsonPath` into segments. A trailing `[]` / `{}` (Vertex's marker
 * for an empty array / object) is reported as `container`. `undefined` when malformed.
 */
function parseJsonPath(jsonPath: string): { segments: Segment[]; container?: "array" | "object" } | undefined {
	if (!jsonPath.startsWith("$")) return undefined;
	const container = jsonPath.endsWith("[]") ? "array" : jsonPath.endsWith("{}") ? "object" : undefined;
	const path = container ? jsonPath.slice(0, -2) : jsonPath;
	const segments: Segment[] = [];
	SEGMENT.lastIndex = 1;
	while (SEGMENT.lastIndex < path.length) {
		const match = SEGMENT.exec(path);
		if (!match) return undefined;
		const [, name, index, single, double] = match;
		if (name !== undefined) segments.push(name);
		else if (index !== undefined) segments.push(Number(index));
		else {
			segments.push(
				(single ?? double).replace(ESCAPE, (_, hex: string | undefined, char: string) =>
					hex ? String.fromCharCode(Number.parseInt(hex, 16)) : (ESCAPED[char] ?? char),
				),
			);
		}
	}
	return { segments, container };
}

/** JSON text of a fragment's non-string value; `undefined` for a valueless fragment. */
function scalarJson(arg: PartialArg): string | undefined {
	if (arg.numberValue !== undefined) return JSON.stringify(arg.numberValue);
	if (arg.boolValue !== undefined) return arg.boolValue ? "true" : "false";
	if ("nullValue" in arg) return "null";
	return undefined;
}

/**
 * Incremental JSON writer for one streamed function call. A string stays open until a
 * fragment for another path arrives, so `PartialArg.willContinue` needs no tracking.
 */
export class PartialArgsJson {
	readonly #provider: string;
	/** Open containers, the arguments object first. */
	readonly #frames: Frame[] = [{ names: new Set() }];
	/** `#path[i]` is the member of `#frames[i]` that `#frames[i + 1]` is. */
	readonly #path: Segment[] = [];
	/** `jsonPath` of the string open at the end of the text. */
	#openString: string | undefined;
	/** Text produced since `push`/`finish` last returned. */
	#out = "{";

	/** `provider` attributes the out-of-order error. */
	constructor(provider: string) {
		this.#provider = provider;
	}

	/**
	 * Applies one fragment; returns the JSON text it appends, empty when it adds none.
	 *
	 * @throws {AIError.ProviderResponseError} The path is malformed, or it does not continue the
	 * arguments in document order (revisits a written member, skips an array index).
	 */
	push(arg: PartialArg): string {
		const { jsonPath, stringValue } = arg;
		if (!jsonPath) return this.#take();
		// Another chunk of the open string appends as is; anything else first moves the writer.
		if ((stringValue === undefined || jsonPath !== this.#openString) && !this.#apply(jsonPath, arg)) {
			throw new AIError.ProviderResponseError(
				`Streamed function call argument ${jsonPath} does not continue the arguments in order`,
				{ provider: this.#provider, kind: "output" },
			);
		}
		// String-literal content: the JSON encoding without its quotes.
		if (stringValue !== undefined) this.#out += JSON.stringify(stringValue).slice(1, -1);
		return this.#take();
	}

	/** Closes the open string and every open container; returns the closing text. */
	finish(): string {
		this.#closeString();
		while (this.#path.length > 0) this.#closeFrame();
		this.#out += "}";
		return this.#take();
	}

	/** Writes the member a fragment starts; a string member is left open for its chunks. */
	#apply(jsonPath: string, arg: PartialArg): boolean {
		const parsed = parseJsonPath(jsonPath);
		if (!parsed) return false;
		const { segments, container } = parsed;
		if (container) return this.#declare(segments, container === "array");
		const isString = arg.stringValue !== undefined;
		const value = isString ? '"' : scalarJson(arg);
		// A valueless fragment ends a chunked string, which closes when the next path arrives.
		if (value === undefined) return true;
		const name = segments.pop();
		if (name === undefined || !this.#seek(segments, name) || !this.#member(name)) return false;
		this.#out += value;
		if (isString) this.#openString = jsonPath;
		return true;
	}

	/** Applies an empty-container marker: opens the container unless it is already written. */
	#declare(segments: Segment[], array: boolean): boolean {
		// The marker names an open container (the arguments object included): nothing to add.
		if (segments.length <= this.#path.length && segments.every((segment, i) => segment === this.#path[i])) {
			return true;
		}
		const name = segments.pop();
		if (name === undefined || !this.#seek(segments, name)) return false;
		const frame = this.#frames[this.#frames.length - 1];
		const written =
			"names" in frame
				? typeof name === "string" && frame.names.has(name)
				: typeof name === "number" && name < frame.length;
		if (written) return true;
		if (!this.#member(name)) return false;
		this.#openFrame(name, array);
		return true;
	}

	/**
	 * Makes `parents` the open container chain: closes the containers it leaves and opens the
	 * ones it enters. `child`, the member about to be written, decides the innermost kind.
	 */
	#seek(parents: Segment[], child: Segment): boolean {
		this.#closeString();
		let shared = 0;
		while (shared < parents.length && shared < this.#path.length && parents[shared] === this.#path[shared]) shared++;
		while (this.#path.length > shared) this.#closeFrame();
		for (let i = shared; i < parents.length; i++) {
			const segment = parents[i];
			if (!this.#member(segment)) return false;
			this.#openFrame(segment, typeof (parents[i + 1] ?? child) === "number");
		}
		return true;
	}

	/** Writes the separator and name of a new member of the innermost container. */
	#member(name: Segment): boolean {
		const frame = this.#frames[this.#frames.length - 1];
		if ("names" in frame) {
			if (typeof name !== "string" || frame.names.has(name)) return false;
			if (frame.names.size > 0) this.#out += ",";
			frame.names.add(name);
			this.#out += `${JSON.stringify(name)}:`;
			return true;
		}
		if (name !== frame.length) return false;
		if (frame.length > 0) this.#out += ",";
		frame.length++;
		return true;
	}

	#openFrame(name: Segment, array: boolean): void {
		this.#out += array ? "[" : "{";
		this.#frames.push(array ? { length: 0 } : { names: new Set() });
		this.#path.push(name);
	}

	#closeFrame(): void {
		const frame = this.#frames.pop();
		this.#path.pop();
		this.#out += frame && "names" in frame ? "}" : "]";
	}

	#closeString(): void {
		if (this.#openString === undefined) return;
		this.#out += '"';
		this.#openString = undefined;
	}

	#take(): string {
		const out = this.#out;
		this.#out = "";
		return out;
	}
}
