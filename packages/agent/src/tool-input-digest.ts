/**
 * Keyed digest of the exact input a tool received.
 *
 * The agent loop digests the arguments object it hands to the tool at the
 * moment of dispatch: after intent stripping, validation, `beforeToolCall`, and
 * the host argument transform. Compaction dedupe compares these digests instead
 * of reconstructing inputs from recorded calls, which cannot show what the tool
 * received.
 *
 * Canonical encoding (value semantics). Two inputs encode alike exactly when
 * every reflectively observable part matches:
 * - Primitives by type and value: `undefined`, `null`, booleans, numbers (NaN,
 *   -0, and each infinity distinct), bigints, strings (a lone surrogate is
 *   escaped, so it never collides with U+FFFD), and registered symbols by
 *   registry key.
 * - Objects by brand and prototype, extensibility, and every own property:
 *   string and symbol keys, enumerable or not, each with its enumerable,
 *   writable, and configurable bits and its value. Keys are sorted, since tool
 *   arguments are JSON objects, whose members are unordered.
 * - Supported objects: plain objects (prototype `Object.prototype` or null, two
 *   distinct brands), arrays (elements in index order, a hole distinct from
 *   `undefined`), Date (time value), RegExp (source and flags), Map and Set
 *   (entries in iteration order), ArrayBuffer (bytes), and typed arrays (kind,
 *   offset, length, and their whole buffer). Exotic state is read through the
 *   intrinsic accessors, never through properties the object could shadow, and
 *   only an object carrying its intrinsic prototype qualifies (or
 *   `Buffer.prototype` for a Buffer, its own brand).
 * - A subtree reached through several references encodes in full once, then as
 *   a reference to that first occurrence: a tool can tell sharing from copying
 *   (`===`, or by mutating one path), so the two never digest alike.
 *
 * Everything else has no canonical form and gets no digest, so its result is
 * never deduped: functions and accessor properties (a callable's identity says
 * nothing about what it returns, and evaluating one at capture would run host
 * code), proxies, unregistered and well-known symbols, cycles, class instances
 * and any other prototype (private fields and side tables hold state reflection
 * cannot see), other objects with engine-internal state, resizable and shared
 * buffers, and inputs past {@link MAX_NODES} values or
 * {@link MAX_ENCODED_LENGTH} encoded characters.
 *
 * Capture-time semantics: the digest describes the input as the tool received
 * it. Mutation afterwards, by the tool or anyone else, and global state the tool
 * reads (intrinsic prototypes included) are outside it.
 *
 * The digest is HMAC-SHA-256, truncated to 128 bits, under the host's key
 * (`AgentLoopConfig.inputDigestKey`) or, without one, a random key that lives
 * only in this process. The input holds deobfuscated secrets, so the key must
 * never be stored in or derivable from anything the session file holds: an
 * unkeyed digest, or one under a key the file carries, would let whoever holds
 * the file (or a `/share` snapshot that redacts the secrets everywhere else)
 * brute-force low-entropy secrets offline. Digests only match under one key: with
 * the per-process fallback, results recorded before a restart never dedupe
 * against results recorded after it.
 */
import * as types from "node:util/types";

/** Encodings past this many characters (buffer bytes included) get no digest. */
const MAX_ENCODED_LENGTH = 16 * 1024 * 1024;
/** Inputs past this many values get no digest; bounds subtrees shared many times over. */
const MAX_NODES = 10_000;

const PROCESS_KEY = crypto.getRandomValues(new Uint8Array(32));

/** Thrown inside the walk when the input has no canonical form. */
const NO_CANONICAL_FORM = Symbol("no canonical form");

function intrinsicGetter(target: object, key: PropertyKey): (this: unknown) => unknown {
	const get = Object.getOwnPropertyDescriptor(target, key)?.get;
	if (!get) throw new Error(`Missing intrinsic accessor ${String(key)}`);
	return get;
}

const TYPED_ARRAY_PROTOTYPE: object = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayKind = intrinsicGetter(TYPED_ARRAY_PROTOTYPE, Symbol.toStringTag);
const typedArrayBuffer = intrinsicGetter(TYPED_ARRAY_PROTOTYPE, "buffer");
const typedArrayByteOffset = intrinsicGetter(TYPED_ARRAY_PROTOTYPE, "byteOffset");
const typedArrayLength = intrinsicGetter(TYPED_ARRAY_PROTOTYPE, "length");
const TYPED_ARRAY_PROTOTYPES: Record<string, object> = Object.fromEntries(
	[
		Int8Array,
		Uint8Array,
		Uint8ClampedArray,
		Int16Array,
		Uint16Array,
		Int32Array,
		Uint32Array,
		Float32Array,
		Float64Array,
		BigInt64Array,
		BigUint64Array,
	].map(constructor => [constructor.name, constructor.prototype]),
);
const bufferByteLength = intrinsicGetter(ArrayBuffer.prototype, "byteLength");
const bufferResizable = intrinsicGetter(ArrayBuffer.prototype, "resizable");
const bufferDetached = intrinsicGetter(ArrayBuffer.prototype, "detached");
const regExpSource = intrinsicGetter(RegExp.prototype, "source");
const REGEXP_FLAGS = (
	[
		["d", "hasIndices"],
		["g", "global"],
		["i", "ignoreCase"],
		["m", "multiline"],
		["s", "dotAll"],
		["u", "unicode"],
		["v", "unicodeSets"],
		["y", "sticky"],
	] as const
)
	// A flag the engine lacks has no getter, and no regular expression can carry it.
	.filter(([, name]) => Object.getOwnPropertyDescriptor(RegExp.prototype, name)?.get !== undefined)
	.map(([flag, name]) => [flag, intrinsicGetter(RegExp.prototype, name)] as const);
const dateTime = Date.prototype.getTime;
const mapForEach = Map.prototype.forEach;
const setForEach = Set.prototype.forEach;

/**
 * Engine-internal state a plain-looking object can carry under a swapped
 * prototype; the walk cannot read it, so such an object has no canonical form.
 */
function hasHiddenState(value: object): boolean {
	return (
		types.isAnyArrayBuffer(value) ||
		types.isArrayBufferView(value) ||
		types.isBoxedPrimitive(value) ||
		types.isNativeError(value) ||
		types.isPromise(value) ||
		types.isWeakMap(value) ||
		types.isWeakSet(value) ||
		types.isMapIterator(value) ||
		types.isSetIterator(value) ||
		types.isGeneratorObject(value) ||
		types.isModuleNamespaceObject(value) ||
		types.isArgumentsObject(value) ||
		types.isExternal(value)
	);
}

function registryKey(symbol: symbol): string {
	const key = Symbol.keyFor(symbol);
	if (key === undefined) throw NO_CANONICAL_FORM;
	return key;
}

/**
 * Self-delimiting string token: a well-formed string as its UTF-16 length and
 * raw text (its UTF-8 bytes are then unambiguous), otherwise `!` and its JSON
 * literal, which escapes lone surrogates.
 */
function stringToken(value: string): string {
	return value.isWellFormed() ? `${value.length}:${value}` : `!${JSON.stringify(value)}`;
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** In-place code-unit sort; insertion sort beats the generic sort on the few keys arguments carry. */
function sortStrings(keys: string[]): void {
	if (keys.length > 16) {
		keys.sort(compareStrings);
		return;
	}
	for (let index = 1; index < keys.length; index++) {
		const key = keys[index];
		let slot = index - 1;
		while (slot >= 0 && keys[slot] > key) {
			keys[slot + 1] = keys[slot];
			slot--;
		}
		keys[slot + 1] = key;
	}
}

/**
 * Streams the canonical encoding into the keyed hasher. Every token is
 * self-delimiting (fixed tag, `;`-terminated number, {@link stringToken}, or a
 * length-prefixed byte run), and objects open with `{` and their brand, so the
 * token stream decodes back to one value.
 */
class CanonicalEncoder {
	readonly #hasher: Bun.CryptoHasher;
	readonly #ancestors = new Set<object>();
	/** Every object encoded so far, by first-occurrence ordinal. */
	readonly #seen = new Map<object, number>();
	#pending = "";
	#length = 0;
	#nodes = 0;

	constructor(key: Uint8Array) {
		this.#hasher = new Bun.CryptoHasher("sha256", key);
	}

	digest(value: unknown): string {
		this.#value(value);
		this.#hasher.update(this.#pending);
		return this.#hasher.digest().subarray(0, 16).toString("base64url");
	}

	#emit(token: string): void {
		this.#length += token.length;
		if (this.#length > MAX_ENCODED_LENGTH) throw NO_CANONICAL_FORM;
		this.#pending += token;
	}

	#emitBytes(bytes: Uint8Array): void {
		this.#emit(`n${bytes.length};`);
		this.#length += bytes.length;
		if (this.#length > MAX_ENCODED_LENGTH) throw NO_CANONICAL_FORM;
		this.#hasher.update(this.#pending);
		this.#pending = "";
		this.#hasher.update(bytes);
	}

	/** Encodes `value` after `prefix` (the key and attribute bits that hold it). */
	#value(value: unknown, prefix = ""): void {
		if (++this.#nodes > MAX_NODES) throw NO_CANONICAL_FORM;
		switch (typeof value) {
			case "undefined":
				this.#emit(`${prefix}u`);
				return;
			case "boolean":
				this.#emit(`${prefix}${value ? "t" : "f"}`);
				return;
			case "number":
				this.#emit(`${prefix}n${Object.is(value, -0) ? "-0" : String(value)};`);
				return;
			case "bigint":
				this.#emit(`${prefix}b${String(value)};`);
				return;
			case "string":
				this.#emit(`${prefix}s${stringToken(value)}`);
				return;
			case "symbol":
				this.#emit(`${prefix}y${stringToken(registryKey(value))}`);
				return;
			case "object":
				if (value === null) {
					this.#emit(`${prefix}z`);
				} else {
					this.#emit(prefix);
					this.#object(value);
				}
				return;
			default:
				throw NO_CANONICAL_FORM;
		}
	}

	#object(value: object): void {
		// A proxy runs host traps on every reflective read.
		if (types.isProxy(value) || this.#ancestors.has(value)) throw NO_CANONICAL_FORM;
		const first = this.#seen.get(value);
		if (first !== undefined) {
			this.#emit(`@${first};`);
			return;
		}
		this.#seen.set(value, this.#seen.size);
		this.#ancestors.add(value);
		const proto: unknown = Object.getPrototypeOf(value);
		const head = Object.isExtensible(value) ? "{x" : "{-";
		// Leading integer-index keys the brand already encoded as elements.
		let elements = 0;
		if (Array.isArray(value)) {
			if (proto !== Array.prototype) throw NO_CANONICAL_FORM;
			elements = this.#elements(value, head);
		} else if (types.isTypedArray(value)) {
			const kind = String(typedArrayKind.call(value));
			let brand: string;
			if (proto === TYPED_ARRAY_PROTOTYPES[kind]) brand = "T";
			else if (kind === "Uint8Array" && proto === Buffer.prototype) brand = "F";
			else throw NO_CANONICAL_FORM;
			// Its elements are views of the buffer's bytes.
			elements = typedArrayLength.call(value) as number;
			this.#emit(`${head}${brand}s${stringToken(kind)}n${typedArrayByteOffset.call(value)};n${elements};`);
			this.#value(typedArrayBuffer.call(value));
		} else if (types.isArrayBuffer(value)) {
			if (proto !== ArrayBuffer.prototype || bufferResizable.call(value)) throw NO_CANONICAL_FORM;
			if (bufferDetached.call(value)) {
				this.#emit(`${head}Bx`);
			} else {
				this.#emit(`${head}B`);
				this.#emitBytes(new Uint8Array(value as ArrayBuffer, 0, bufferByteLength.call(value) as number));
			}
		} else if (types.isDate(value)) {
			if (proto !== Date.prototype) throw NO_CANONICAL_FORM;
			this.#emit(`${head}D`);
			this.#value(dateTime.call(value as Date));
		} else if (types.isRegExp(value)) {
			if (proto !== RegExp.prototype) throw NO_CANONICAL_FORM;
			let flags = "";
			for (const [flag, get] of REGEXP_FLAGS) if (get.call(value)) flags += flag;
			this.#emit(`${head}Rs${stringToken(String(regExpSource.call(value)))}s${stringToken(flags)}`);
		} else if (types.isMap(value)) {
			if (proto !== Map.prototype) throw NO_CANONICAL_FORM;
			this.#emit(`${head}M(`);
			mapForEach.call(value as Map<unknown, unknown>, (entry, key) => {
				this.#value(key);
				this.#value(entry);
			});
			this.#emit(")");
		} else if (types.isSet(value)) {
			if (proto !== Set.prototype) throw NO_CANONICAL_FORM;
			this.#emit(`${head}S(`);
			setForEach.call(value as Set<unknown>, entry => this.#value(entry));
			this.#emit(")");
		} else if ((proto === Object.prototype || proto === null) && !hasHiddenState(value)) {
			this.#emit(`${head}${proto === null ? "N" : "O"}`);
		} else {
			throw NO_CANONICAL_FORM;
		}
		this.#properties(value, elements);
		this.#emit("}");
		this.#ancestors.delete(value);
	}

	/**
	 * Array elements in index order, each a hole (`h`) or its attribute bits and
	 * value; returns how many own index keys that covered.
	 */
	#elements(array: unknown[], head: string): number {
		const length = array.length;
		this.#emit(`${head}An${length};`);
		let present = 0;
		for (let index = 0; index < length; index++) {
			const descriptor = Object.getOwnPropertyDescriptor(array, index);
			if (descriptor === undefined) {
				this.#emit("h");
			} else {
				present++;
				this.#descriptor(descriptor, "");
			}
		}
		return present;
	}

	/**
	 * Own properties, strings then symbols, each sorted. The first `skip` keys
	 * are integer indices the brand encoded: own keys list integer indices first,
	 * in ascending order.
	 */
	#properties(value: object, skip: number): void {
		const keys = Reflect.ownKeys(value);
		const strings: string[] = [];
		const symbols: [name: string, key: symbol][] = [];
		for (let index = skip; index < keys.length; index++) {
			const key = keys[index];
			if (typeof key === "string") strings.push(key);
			else symbols.push([registryKey(key), key]);
		}
		sortStrings(strings);
		symbols.sort(([a], [b]) => compareStrings(a, b));
		for (const key of strings) this.#property(value, key, `s${stringToken(key)}`);
		for (const [name, key] of symbols) this.#property(value, key, `y${stringToken(name)}`);
	}

	#property(value: object, key: PropertyKey, token: string): void {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor === undefined) throw NO_CANONICAL_FORM;
		this.#descriptor(descriptor, token);
	}

	#descriptor(descriptor: PropertyDescriptor, prefix: string): void {
		// An accessor's value is whatever its getter returns when read.
		if (!Object.hasOwn(descriptor, "value")) throw NO_CANONICAL_FORM;
		const bits = (descriptor.enumerable ? 4 : 0) + (descriptor.writable ? 2 : 0) + (descriptor.configurable ? 1 : 0);
		this.#value(descriptor.value, `${prefix}${bits}`);
	}
}

/**
 * Digest of `input` as a tool receives it (see the module documentation for the
 * encoding and its boundaries), or `undefined` when it has no canonical form or
 * `key` throws. `key` supplies the HMAC key (see
 * `AgentLoopConfig.inputDigestKey`); without it the per-process key is used.
 * Equal digests mean equal inputs under one key. Never throws, and runs no host
 * code besides `key`.
 */
export function digestToolInput(input: unknown, key?: () => Uint8Array): string | undefined {
	try {
		return new CanonicalEncoder(key ? key() : PROCESS_KEY).digest(input);
	} catch {
		return undefined;
	}
}
