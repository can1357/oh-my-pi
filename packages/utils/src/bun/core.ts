/**
 * Core runtime utilities with Bun fast paths and portable pure-JS fallbacks.
 * No static `bun*` or `node:*` imports are used so browsers and Node can bundle this module.
 */
import { encodeBase64Bytes, sha1DigestBytes } from "./crypto";
import { getRawBun, isNode, loadBuiltinSync, UnsupportedRuntimeError } from "./detect";
import type {
	ColorOutputFormat,
	ColorRGBA,
	CookieConstructor,
	CookieInit,
	CookieInstance,
	CookieMapConstructor,
	CookieMapInstance,
	InspectFunction,
	InspectOptions,
	SemverApi,
	SemverVersion,
} from "./types";

const textEncoder = new TextEncoder();

// ── sleep ───────────────────────────────────────────────────────────────────

function sleepDuration(ms: number | Date): number {
	if (typeof ms === "number") return Number.isFinite(ms) ? Math.max(0, ms) : 0;
	return Math.max(0, ms.getTime() - Date.now());
}

/** Pure-JS sleepy promise used outside Bun. */
export function fallbackSleep(ms: number | Date): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, sleepDuration(ms));
	return promise;
}

/** Pure-JS synchronous sleep used outside Bun. */
export function fallbackSleepSync(ms: number | Date): void {
	const end = Date.now() + sleepDuration(ms);
	if (end <= Date.now()) return;
	if (typeof SharedArrayBuffer !== "undefined" && typeof Atomics !== "undefined") {
		const signal = new Int32Array(new SharedArrayBuffer(4));
		while (true) {
			const remaining = end - Date.now();
			if (remaining <= 0) return;
			try {
				Atomics.wait(signal, 0, 0, remaining);
			} catch {
				break;
			}
		}
	}
	while (Date.now() < end) {
		// Busy-wait only when Atomics.wait is unavailable (e.g. browser main thread).
	}
}

const rawSleep: unknown = getRawBun()?.sleep;
/** Sleep asynchronously for a duration or until a date. */
export const sleep: (ms: number | Date) => Promise<void> =
	typeof rawSleep === "function" ? (rawSleep as (ms: number | Date) => Promise<void>) : fallbackSleep;

const rawSleepSync: unknown = getRawBun()?.sleepSync;
/** Sleep synchronously for a duration or until a date. */
export const sleepSync: (ms: number | Date) => void =
	typeof rawSleepSync === "function" ? (rawSleepSync as (ms: number | Date) => void) : fallbackSleepSync;

// ── deepEquals ──────────────────────────────────────────────────────────────

function enumerableOwnKeys(obj: object): Array<string | symbol> {
	const keys: Array<string | symbol> = [];
	for (const key in obj) {
		if (Object.hasOwn(obj, key)) keys.push(key);
	}
	for (const symbol of Object.getOwnPropertySymbols(obj)) {
		const descriptor = Object.getOwnPropertyDescriptor(obj, symbol);
		if (descriptor?.enumerable) keys.push(symbol);
	}
	return keys;
}

function isArrayBufferLike(value: object): value is ArrayBuffer {
	return (
		value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer)
	);
}

function bytesEqual(a: ArrayBufferView | ArrayBuffer, b: ArrayBufferView | ArrayBuffer): boolean {
	const viewA = a instanceof ArrayBuffer ? new Uint8Array(a) : new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
	const viewB = b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
	if (viewA.byteLength !== viewB.byteLength) return false;
	for (let i = 0; i < viewA.byteLength; i++) {
		if (viewA[i] !== viewB[i]) return false;
	}
	return true;
}

function deepEqualsInternal(
	left: unknown,
	right: unknown,
	strict: boolean,
	seen: Map<object, WeakSet<object>>,
): boolean {
	if (Object.is(left, right)) return true;
	if (left === null || right === null) return false;
	if (typeof left !== "object" || typeof right !== "object") return false;

	let seenRight = seen.get(left);
	if (seenRight?.has(right)) return true;
	if (!seenRight) {
		seenRight = new WeakSet<object>();
		seen.set(left, seenRight);
	}
	seenRight.add(right);

	if (strict && Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false;

	const leftIsArray = Array.isArray(left);
	const rightIsArray = Array.isArray(right);
	if (leftIsArray || rightIsArray) {
		if (!leftIsArray || !rightIsArray || left.length !== right.length) return false;
		for (let i = 0; i < left.length; i++) {
			if (!deepEqualsInternal(left[i], right[i], strict, seen)) return false;
		}
		return true;
	}

	if (left instanceof Date || right instanceof Date) {
		return left instanceof Date && right instanceof Date && Object.is(left.getTime(), right.getTime());
	}
	if (left instanceof RegExp || right instanceof RegExp) {
		return (
			left instanceof RegExp && right instanceof RegExp && left.source === right.source && left.flags === right.flags
		);
	}
	if (left instanceof Error || right instanceof Error) {
		if (!(left instanceof Error) || !(right instanceof Error)) return false;
		if (left.name !== right.name || left.message !== right.message) return false;
	}

	const leftBuffer = isArrayBufferLike(left);
	const rightBuffer = isArrayBufferLike(right);
	if (leftBuffer || rightBuffer) {
		return leftBuffer && rightBuffer && bytesEqual(left, right);
	}
	if (ArrayBuffer.isView(left) || ArrayBuffer.isView(right)) {
		if (!ArrayBuffer.isView(left) || !ArrayBuffer.isView(right)) return false;
		if (left.constructor !== right.constructor) return false;
		return bytesEqual(left, right);
	}

	if (left instanceof Map || right instanceof Map) {
		if (!(left instanceof Map) || !(right instanceof Map) || left.size !== right.size) return false;
		const rightEntries = Array.from(right.entries());
		const used = Array.from({ length: rightEntries.length }, () => false);
		for (const [key, value] of left.entries()) {
			let matched = false;
			for (let i = 0; i < rightEntries.length; i++) {
				if (used[i]) continue;
				const [otherKey, otherValue] = rightEntries[i]!;
				if (
					deepEqualsInternal(key, otherKey, strict, seen) &&
					deepEqualsInternal(value, otherValue, strict, seen)
				) {
					used[i] = true;
					matched = true;
					break;
				}
			}
			if (!matched) return false;
		}
		return true;
	}
	if (left instanceof Set || right instanceof Set) {
		if (!(left instanceof Set) || !(right instanceof Set) || left.size !== right.size) return false;
		const rightValues = Array.from(right.values());
		const used = Array.from({ length: rightValues.length }, () => false);
		for (const value of left.values()) {
			let matched = false;
			for (let i = 0; i < rightValues.length; i++) {
				if (used[i]) continue;
				if (deepEqualsInternal(value, rightValues[i], strict, seen)) {
					used[i] = true;
					matched = true;
					break;
				}
			}
			if (!matched) return false;
		}
		return true;
	}

	if (left instanceof WeakMap || left instanceof WeakSet || left instanceof Promise) return false;
	if (right instanceof WeakMap || right instanceof WeakSet || right instanceof Promise) return false;

	if (left instanceof Number || right instanceof Number) {
		return left instanceof Number && right instanceof Number && Object.is(left.valueOf(), right.valueOf());
	}
	if (left instanceof String || right instanceof String) {
		return left instanceof String && right instanceof String && left.valueOf() === right.valueOf();
	}
	if (left instanceof Boolean || right instanceof Boolean) {
		return left instanceof Boolean && right instanceof Boolean && left.valueOf() === right.valueOf();
	}

	const leftKeys = enumerableOwnKeys(left);
	const rightKeys = enumerableOwnKeys(right);
	if (leftKeys.length !== rightKeys.length) return false;
	for (const key of leftKeys) {
		if (!Object.hasOwn(right, key)) return false;
		if (!deepEqualsInternal(Reflect.get(left, key), Reflect.get(right, key), strict, seen)) return false;
	}
	return true;
}

/** Pure-JS structural deep equality used outside Bun. */
export function fallbackDeepEquals(a: unknown, b: unknown, strict = false): boolean {
	return deepEqualsInternal(a, b, strict, new Map<object, WeakSet<object>>());
}

const rawDeepEquals: unknown = getRawBun()?.deepEquals;
/** Structural deep equality delegating to `Bun.deepEquals` on Bun. */
export const deepEquals: (a: unknown, b: unknown, strict?: boolean) => boolean =
	typeof rawDeepEquals === "function"
		? (rawDeepEquals as (a: unknown, b: unknown, strict?: boolean) => boolean)
		: fallbackDeepEquals;

// ── escapeHTML ──────────────────────────────────────────────────────────────

const HTML_REPLACEMENTS: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#x27;",
};

/** Pure-JS HTML escaping used outside Bun. */
export function fallbackEscapeHTML(value: unknown): string {
	return String(value).replace(/[&<>"']/g, ch => HTML_REPLACEMENTS[ch] ?? ch);
}

const rawEscapeHTML: unknown = getRawBun()?.escapeHTML;
/** Escape HTML special characters. */
export const escapeHTML: (value: unknown) => string =
	typeof rawEscapeHTML === "function" ? (rawEscapeHTML as (value: unknown) => string) : fallbackEscapeHTML;

// ── UUIDs ───────────────────────────────────────────────────────────────────

function randomBytes(length: number): Uint8Array {
	const out = new Uint8Array(length);
	const cryptoValue: unknown = Reflect.get(globalThis, "crypto");
	if (cryptoValue !== null && (typeof cryptoValue === "object" || typeof cryptoValue === "function")) {
		const getRandomValues: unknown = Reflect.get(cryptoValue, "getRandomValues");
		if (typeof getRandomValues === "function") {
			(getRandomValues as (array: Uint8Array) => Uint8Array).call(cryptoValue, out);
			return out;
		}
	}
	for (let i = 0; i < length; i++) out[i] = Math.floor(Math.random() * 256);
	return out;
}

function formatUuidBytes(bytes: Uint8Array): string {
	const hex = Array.from(bytes.subarray(0, 16), byte => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

let lastUuidTimestamp = -1;
let lastUuidSequence = 0;

function createUuidV7Bytes(timestamp?: number | Date): Uint8Array {
	let ms =
		timestamp === undefined ? Date.now() : timestamp instanceof Date ? timestamp.getTime() : Math.trunc(timestamp);
	if (!Number.isFinite(ms) || ms < 0) throw new RangeError("UUIDv7 timestamp must be a non-negative finite number");
	ms = Math.trunc(ms);
	if (ms <= lastUuidTimestamp) {
		ms = lastUuidTimestamp;
		lastUuidSequence = (lastUuidSequence + 1) & 0xfff;
		if (lastUuidSequence === 0) ms = lastUuidTimestamp + 1;
	} else {
		const random = randomBytes(2);
		lastUuidSequence = ((random[0]! << 8) | random[1]!) & 0xfff;
	}
	lastUuidTimestamp = ms;
	const bytes = randomBytes(16);
	const timestampValue = BigInt(ms);
	bytes[0] = Number((timestampValue >> 40n) & 0xffn);
	bytes[1] = Number((timestampValue >> 32n) & 0xffn);
	bytes[2] = Number((timestampValue >> 24n) & 0xffn);
	bytes[3] = Number((timestampValue >> 16n) & 0xffn);
	bytes[4] = Number((timestampValue >> 8n) & 0xffn);
	bytes[5] = Number(timestampValue & 0xffn);
	bytes[6] = 0x70 | ((lastUuidSequence >> 8) & 0x0f);
	bytes[7] = lastUuidSequence & 0xff;
	bytes[8] = (bytes[8]! & 0x3f) | 0x80;
	return bytes;
}

/** Pure-JS RFC 9562 UUIDv7 generator with monotonic ordering. */
export function fallbackRandomUUIDv7(
	encoding?: "hex" | "base64" | "base64url" | "buffer",
	timestamp?: number | Date,
): string | Uint8Array {
	const bytes = createUuidV7Bytes(timestamp);
	switch (encoding) {
		case undefined:
		case "hex":
			return formatUuidBytes(bytes);
		case "base64":
			return encodeBase64Bytes(bytes, false);
		case "base64url":
			return encodeBase64Bytes(bytes, true);
		case "buffer": {
			const BufferCtor: unknown = Reflect.get(globalThis, "Buffer");
			if (typeof BufferCtor === "function") {
				const from: unknown = Reflect.get(BufferCtor, "from");
				if (typeof from === "function") {
					return (from as (data: Uint8Array) => Uint8Array).call(BufferCtor, bytes);
				}
			}
			return bytes;
		}
		default:
			throw new TypeError(`Unsupported UUIDv7 encoding: ${String(encoding)}`);
	}
}

function parseNamespaceUUID(namespace: string | Uint8Array): Uint8Array {
	if (namespace instanceof Uint8Array) {
		if (namespace.length !== 16) throw new TypeError("UUID namespace must be 16 bytes");
		return namespace;
	}
	const hex = namespace.replace(/^urn:uuid:/i, "").replace(/-/g, "");
	if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new TypeError(`Invalid UUID namespace: ${namespace}`);
	const out = new Uint8Array(16);
	for (let i = 0; i < 16; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return out;
}

/** Pure-JS RFC 4122 UUIDv5 generator (SHA-1 name-based). */
export function fallbackRandomUUIDv5(name: string, namespace: string | Uint8Array): string {
	const namespaceBytes = parseNamespaceUUID(namespace);
	const nameBytes = textEncoder.encode(name);
	const combined = new Uint8Array(namespaceBytes.length + nameBytes.length);
	combined.set(namespaceBytes, 0);
	combined.set(nameBytes, namespaceBytes.length);
	const digest = sha1DigestBytes(combined).subarray(0, 16);
	digest[6] = (digest[6]! & 0x0f) | 0x50;
	digest[8] = (digest[8]! & 0x3f) | 0x80;
	return formatUuidBytes(digest);
}

const rawRandomUUIDv7: unknown = getRawBun()?.randomUUIDv7;
/** Generate a UUIDv7 string or encoded bytes. */
export const randomUUIDv7: typeof fallbackRandomUUIDv7 =
	typeof rawRandomUUIDv7 === "function"
		? (rawRandomUUIDv7 as unknown as typeof fallbackRandomUUIDv7)
		: fallbackRandomUUIDv7;

const rawRandomUUIDv5: unknown = getRawBun()?.randomUUIDv5;
/** Generate a UUIDv5 string from a name and namespace. */
export const randomUUIDv5: (name: string, namespace: string | Uint8Array) => string =
	typeof rawRandomUUIDv5 === "function"
		? (rawRandomUUIDv5 as (name: string, namespace: string | Uint8Array) => string)
		: fallbackRandomUUIDv5;

// ── inspect ─────────────────────────────────────────────────────────────────

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function inspectPrimitive(value: unknown): string | undefined {
	if (value === undefined) return "undefined";
	if (value === null) return "null";
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "number") {
		if (Object.is(value, -0)) return "-0";
		return String(value);
	}
	if (typeof value === "bigint") return `${value}n`;
	if (typeof value === "boolean") return String(value);
	if (typeof value === "symbol") return value.toString();
	if (typeof value === "function") return `[Function: ${value.name || "anonymous"}]`;
	return undefined;
}

interface InspectState {
	depth: number;
	sorted: boolean;
	seen: WeakSet<object>;
}

function formatInspectValue(value: unknown, state: InspectState, indent: number): string {
	const primitive = inspectPrimitive(value);
	if (primitive !== undefined) return primitive;
	if (value === null || typeof value !== "object") return String(value);

	if (value instanceof Date) return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
	if (value instanceof RegExp) return value.toString();

	if (state.seen.has(value)) return "[Circular]";
	if (state.depth <= 0) return Array.isArray(value) ? "[Array]" : "[Object]";
	state.seen.add(value);
	state.depth--;
	try {
		if (Array.isArray(value)) {
			if (value.length === 0) return "[]";
			const rendered = value.map(item => formatInspectValue(item, state, indent + 2));
			const inline = `[ ${rendered.join(", ")} ]`;
			if (!inline.includes("\n") && inline.length <= 72) return inline;
			const pad = " ".repeat(indent + 2);
			return `[\n${rendered.map(item => `${pad}${item},`).join("\n")}\n${" ".repeat(indent)}]`;
		}
		if (value instanceof Map) {
			if (value.size === 0) return "Map(0) {}";
			const entries = Array.from(value.entries(), ([key, entryValue]) => {
				return `${formatInspectValue(key, state, indent + 2)} => ${formatInspectValue(entryValue, state, indent + 2)}`;
			});
			return `Map(${value.size}) { ${entries.join(", ")} }`;
		}
		if (value instanceof Set) {
			if (value.size === 0) return "Set(0) {}";
			const entries = Array.from(value.values(), item => formatInspectValue(item, state, indent + 2));
			return `Set(${value.size}) { ${entries.join(", ")} }`;
		}
		if (ArrayBuffer.isView(value)) {
			const ctorName = value.constructor?.name ?? "TypedArray";
			const elements = Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
			return `${ctorName}(${value.byteLength}) [ ${elements.join(", ")} ]`;
		}
		if (isArrayBufferLike(value)) {
			const elements = Array.from(new Uint8Array(value));
			return `ArrayBuffer(${value.byteLength}) [ ${elements.join(", ")} ]`;
		}

		const keys = enumerableOwnKeys(value);
		if (state.sorted) keys.sort((a, b) => String(a).localeCompare(String(b)));
		const prototype = Object.getPrototypeOf(value);
		let prefix = "";
		if (prototype !== Object.prototype && prototype !== null) {
			const ctorName: unknown = Reflect.get(prototype, "constructor");
			const nameValue: unknown =
				ctorName !== null && typeof ctorName === "function" ? Reflect.get(ctorName, "name") : undefined;
			if (typeof nameValue === "string" && nameValue && nameValue !== "Object") prefix = `${nameValue} `;
		}
		if (keys.length === 0) return `${prefix}{}`;
		const pad = " ".repeat(indent + 2);
		const lines: string[] = [];
		for (const key of keys) {
			const keyText =
				typeof key === "symbol" ? `[${key.toString()}]` : IDENTIFIER_RE.test(key) ? key : JSON.stringify(key);
			const rawValue = Reflect.get(value, key);
			const rendered = formatInspectValue(rawValue, state, indent + 2);
			lines.push(`${pad}${keyText}: ${rendered},`);
		}
		return `${prefix}{\n${lines.join("\n")}\n${" ".repeat(indent)}}`;
	} finally {
		state.seen.delete(value);
		state.depth++;
	}
}

function tableCellText(value: unknown): string {
	if (value === undefined) return "";
	if (value === null) return "null";
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
	return formatInspectValue(value, { depth: 1, sorted: false, seen: new WeakSet<object>() }, 0).replace(/\n/g, " ");
}

function fallbackInspectTable(
	data: unknown,
	properties?: readonly string[] | Record<string, string>,
	_options?: InspectOptions,
): string {
	let rows: unknown[] = [];
	if (Array.isArray(data)) rows = data;
	else if (data !== null && typeof data === "object" && Symbol.iterator in data) {
		rows = Array.from(data as Iterable<unknown>);
	}

	let columns: string[] = [];
	if (Array.isArray(properties)) columns = properties.map(String);
	else if (properties !== null && typeof properties === "object") {
		for (const key in properties) columns.push(key);
	} else {
		const seen = new Set<string>();
		for (const row of rows) {
			if (row !== null && typeof row === "object") {
				for (const key in row) seen.add(key);
			}
		}
		columns = Array.from(seen);
	}

	const headers = ["", ...columns];
	const body = rows.map((row, index) => {
		const cells: string[] = [String(index)];
		for (const column of columns) {
			const value = row !== null && typeof row === "object" ? Reflect.get(row, column) : undefined;
			cells.push(tableCellText(value));
		}
		return cells;
	});

	const widths = headers.map((header, columnIndex) => {
		let width = Array.from(header).length;
		for (const cells of body) {
			width = Math.max(width, Array.from(cells[columnIndex] ?? "").length);
		}
		return width;
	});

	const border = (left: string, middle: string, right: string): string =>
		`${left}${widths.map(width => "─".repeat(width + 2)).join(middle)}${right}`;
	const renderRow = (cells: string[]): string =>
		`│${widths.map((width, index) => ` ${(cells[index] ?? "").padEnd(width)} `).join("│")}│`;

	const lines: string[] = [border("┌", "┬", "┐"), renderRow(headers), border("├", "┼", "┤")];
	for (const cells of body) lines.push(renderRow(cells));
	lines.push(border("└", "┴", "┘"));
	return lines.join("\n");
}

/** Pure-JS `inspect` implementation used outside Bun/Node. */
export const fallbackInspect: InspectFunction = Object.assign(
	(value: unknown, options?: InspectOptions): string => {
		const state: InspectState = {
			depth: options?.depth ?? 2,
			sorted: options?.sorted ?? false,
			seen: new WeakSet<object>(),
		};
		return formatInspectValue(value, state, 0);
	},
	{ table: fallbackInspectTable },
);

function selectInspect(): InspectFunction {
	const rawInspect: unknown = getRawBun()?.inspect;
	if (typeof rawInspect === "function") {
		const fn = rawInspect as InspectFunction;
		if (typeof fn.table !== "function") {
			return Object.assign((value: unknown, options?: InspectOptions): string => fn(value, options), {
				table: fallbackInspectTable,
			});
		}
		return fn;
	}
	if (isNode) {
		try {
			const util = loadBuiltinSync<{ inspect?: (value: unknown, options?: InspectOptions) => string }>("node:util");
			const nodeInspect = util.inspect;
			if (typeof nodeInspect === "function") {
				return Object.assign((value: unknown, options?: InspectOptions): string => nodeInspect(value, options), {
					table: fallbackInspectTable,
				});
			}
		} catch {
			// Fall through to the browser-safe formatter.
		}
	}
	return fallbackInspect;
}

/** Value inspector delegating to `Bun.inspect` (or Node `util.inspect`) when available. */
export const inspect: InspectFunction = selectInspect();

// ── semver ──────────────────────────────────────────────────────────────────

interface PartialVersion {
	major: number | null;
	minor: number | null;
	patch: number | null;
	prerelease: Array<string | number>;
}

function parsePrerelease(text: string): Array<string | number> {
	if (!text) return [];
	return text.split(".").map(part => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : part));
}

function parsePartialVersion(spec: string): PartialVersion {
	let text = spec.trim();
	if (text.startsWith("v") || text.startsWith("=")) text = text.slice(1);
	const plusIndex = text.indexOf("+");
	if (plusIndex >= 0) text = text.slice(0, plusIndex);
	const dashIndex = text.indexOf("-");
	const main = dashIndex >= 0 ? text.slice(0, dashIndex) : text;
	const prerelease = dashIndex >= 0 ? parsePrerelease(text.slice(dashIndex + 1)) : [];
	const parts = main.split(".");
	const parsePart = (part: string | undefined): number | null => {
		if (part === undefined || part === "" || part === "*" || part.toLowerCase() === "x") return null;
		if (!/^\d+$/.test(part)) throw new TypeError(`Invalid semantic version: ${spec}`);
		return Number.parseInt(part, 10);
	};
	return {
		major: parsePart(parts[0]),
		minor: parts.length > 1 ? parsePart(parts[1]) : null,
		patch: parts.length > 2 ? parsePart(parts[2]) : null,
		prerelease,
	};
}

function parseSemver(input: string): SemverVersion {
	const partial = parsePartialVersion(input);
	if (partial.major === null || partial.minor === null || partial.patch === null) {
		throw new TypeError(`Invalid semantic version: ${input}`);
	}
	return {
		major: partial.major,
		minor: partial.minor,
		patch: partial.patch,
		prerelease: partial.prerelease,
		build: [],
	};
}

function compareSemver(a: SemverVersion, b: SemverVersion): -1 | 0 | 1 {
	if (a.major !== b.major) return a.major < b.major ? -1 : 1;
	if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
	if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
	const aPre = a.prerelease;
	const bPre = b.prerelease;
	if (aPre.length === 0 && bPre.length === 0) return 0;
	if (aPre.length === 0) return 1;
	if (bPre.length === 0) return -1;
	const length = Math.max(aPre.length, bPre.length);
	for (let i = 0; i < length; i++) {
		const left = aPre[i];
		const right = bPre[i];
		if (left === undefined) return -1;
		if (right === undefined) return 1;
		if (left === right) continue;
		const leftNumeric = typeof left === "number";
		const rightNumeric = typeof right === "number";
		if (leftNumeric && rightNumeric) return left < right ? -1 : 1;
		if (leftNumeric) return -1;
		if (rightNumeric) return 1;
		return String(left) < String(right) ? -1 : 1;
	}
	return 0;
}

interface CompiledComparator {
	test(version: SemverVersion): boolean;
	prereleaseTuple?: [number, number, number];
}

function makeBoundary(major: number, minor: number, patch: number): SemverVersion {
	return { major, minor, patch, prerelease: [], build: [] };
}

function compileComparator(token: string): CompiledComparator {
	const match = /^(>=|<=|>|<|=|\^|~>|~)?\s*(.+)$/.exec(token.trim());
	if (!match) throw new TypeError(`Invalid semver range comparator: ${token}`);
	const operator = match[1] ?? "=";
	const partial = parsePartialVersion(match[2]!);
	if (partial.major === null) {
		return { test: () => true };
	}
	const major = partial.major;
	const minor = partial.minor;
	const patch = partial.patch;
	const full = minor !== null && patch !== null;
	const lower = makeBoundary(major, minor ?? 0, patch ?? 0);
	const target: SemverVersion = {
		major,
		minor: minor ?? 0,
		patch: patch ?? 0,
		prerelease: partial.prerelease,
		build: [],
	};
	const prereleaseTuple: [number, number, number] | undefined =
		partial.prerelease.length > 0 ? [lower.major, lower.minor, lower.patch] : undefined;

	if (operator === "^") {
		let upper: SemverVersion;
		if (major > 0) upper = makeBoundary(major + 1, 0, 0);
		else if (minor === null) upper = makeBoundary(1, 0, 0);
		else if (minor > 0) upper = makeBoundary(0, minor + 1, 0);
		else if (patch === null) upper = makeBoundary(0, 1, 0);
		else upper = makeBoundary(0, 0, patch + 1);
		return {
			prereleaseTuple,
			test: version => compareSemver(version, target) >= 0 && compareSemver(version, upper) < 0,
		};
	}
	if (operator === "~" || operator === "~>") {
		const upper = minor === null ? makeBoundary(major + 1, 0, 0) : makeBoundary(major, minor + 1, 0);
		return {
			prereleaseTuple,
			test: version => compareSemver(version, target) >= 0 && compareSemver(version, upper) < 0,
		};
	}
	if (operator === ">=") {
		return { prereleaseTuple, test: version => compareSemver(version, target) >= 0 };
	}
	if (operator === ">") {
		if (full) return { prereleaseTuple, test: version => compareSemver(version, target) > 0 };
		const upper = minor === null ? makeBoundary(major + 1, 0, 0) : makeBoundary(major, minor + 1, 0);
		return { prereleaseTuple, test: version => compareSemver(version, upper) >= 0 };
	}
	if (operator === "<") {
		return { prereleaseTuple, test: version => compareSemver(version, target) < 0 };
	}
	if (operator === "<=") {
		if (full) return { prereleaseTuple, test: version => compareSemver(version, target) <= 0 };
		const upper = minor === null ? makeBoundary(major + 1, 0, 0) : makeBoundary(major, minor + 1, 0);
		return { prereleaseTuple, test: version => compareSemver(version, upper) < 0 };
	}
	if (full) {
		return { prereleaseTuple, test: version => compareSemver(version, target) === 0 };
	}
	const upper = minor === null ? makeBoundary(major + 1, 0, 0) : makeBoundary(major, minor + 1, 0);
	return {
		prereleaseTuple,
		test: version => compareSemver(version, target) >= 0 && compareSemver(version, upper) < 0,
	};
}

function satisfiesComparatorSet(version: SemverVersion, set: string): boolean {
	const trimmed = set.trim();
	if (trimmed === "" || trimmed === "*" || trimmed === "x" || trimmed === "X") return version.prerelease.length === 0;

	const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(trimmed);
	if (hyphen) {
		const lowToken = `>=${hyphen[1]!}`;
		const highPartial = parsePartialVersion(hyphen[2]!);
		let highToken: string;
		if (highPartial.minor === null || highPartial.patch === null) {
			highToken = `<${highPartial.major! + (highPartial.minor === null ? 1 : 0)}.${highPartial.minor === null ? 0 : highPartial.minor! + 1}.0`;
		} else {
			highToken = `<=${hyphen[2]!}`;
		}
		return satisfiesComparatorSet(version, `${lowToken} ${highToken}`);
	}

	const rawTokens = trimmed.split(/\s+/).filter(Boolean);
	const tokens: string[] = [];
	for (let i = 0; i < rawTokens.length; i++) {
		const token = rawTokens[i]!;
		if (/^(>=|<=|>|<|=|\^|~>|~)$/.test(token) && i + 1 < rawTokens.length) {
			tokens.push(token + rawTokens[i + 1]!);
			i++;
		} else {
			tokens.push(token);
		}
	}

	const comparators = tokens.map(compileComparator);
	for (const comparator of comparators) {
		if (!comparator.test(version)) return false;
	}
	if (version.prerelease.length > 0) {
		const tupleMatches = comparators.some(comparator => {
			const tuple = comparator.prereleaseTuple;
			if (!tuple) return false;
			return tuple[0] === version.major && tuple[1] === version.minor && tuple[2] === version.patch;
		});
		if (!tupleMatches) return false;
	}
	return true;
}

/** Pure-JS semver range comparison used outside Bun. */
export const fallbackSemver: SemverApi = {
	satisfies(version: string, range: string): boolean {
		const parsed = parseSemver(version);
		return range.split("||").some(part => satisfiesComparatorSet(parsed, part));
	},
	order(a: string, b: string): -1 | 0 | 1 {
		return compareSemver(parseSemver(a), parseSemver(b));
	},
};

const rawSemver: unknown = getRawBun()?.semver;
/** Semver range helper delegating to `Bun.semver` on Bun. */
export const semver: SemverApi =
	rawSemver !== null && (typeof rawSemver === "object" || typeof rawSemver === "function")
		? (rawSemver as SemverApi)
		: fallbackSemver;

// ── color ───────────────────────────────────────────────────────────────────

const NAMED_COLORS: Record<string, string> = {
	black: "#000000",
	white: "#ffffff",
	red: "#ff0000",
	lime: "#00ff00",
	green: "#008000",
	blue: "#0000ff",
	yellow: "#ffff00",
	cyan: "#00ffff",
	aqua: "#00ffff",
	magenta: "#ff00ff",
	fuchsia: "#ff00ff",
	gray: "#808080",
	grey: "#808080",
	silver: "#c0c0c0",
	maroon: "#800000",
	olive: "#808000",
	purple: "#800080",
	teal: "#008080",
	navy: "#000080",
	orange: "#ffa500",
	pink: "#ffc0cb",
	brown: "#a52a2a",
	transparent: "#00000000",
};

function parseHexColor(hex: string): ColorRGBA | null {
	const value = hex.slice(1);
	if (value.length === 3 || value.length === 4) {
		const r = Number.parseInt(value[0]! + value[0]!, 16);
		const g = Number.parseInt(value[1]! + value[1]!, 16);
		const b = Number.parseInt(value[2]! + value[2]!, 16);
		const a = value.length === 4 ? Number.parseInt(value[3]! + value[3]!, 16) / 255 : 1;
		if ([r, g, b].some(Number.isNaN)) return null;
		return { r, g, b, a };
	}
	if (value.length === 6 || value.length === 8) {
		const r = Number.parseInt(value.slice(0, 2), 16);
		const g = Number.parseInt(value.slice(2, 4), 16);
		const b = Number.parseInt(value.slice(4, 6), 16);
		const a = value.length === 8 ? Number.parseInt(value.slice(6, 8), 16) / 255 : 1;
		if ([r, g, b, a].some(Number.isNaN)) return null;
		return { r, g, b, a };
	}
	return null;
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
	const hue = ((h % 360) + 360) % 360;
	const c = (1 - Math.abs(2 * l - 1)) * s;
	const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
	const m = l - c / 2;
	let r = 0;
	let g = 0;
	let b = 0;
	if (hue < 60) [r, g, b] = [c, x, 0];
	else if (hue < 120) [r, g, b] = [x, c, 0];
	else if (hue < 180) [r, g, b] = [0, c, x];
	else if (hue < 240) [r, g, b] = [0, x, c];
	else if (hue < 300) [r, g, b] = [x, 0, c];
	else [r, g, b] = [c, 0, x];
	return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

function rgbToHsl(color: ColorRGBA): [number, number, number] {
	const r = color.r / 255;
	const g = color.g / 255;
	const b = color.b / 255;
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	const l = (max + min) / 2;
	if (max === min) return [0, 0, l];
	const delta = max - min;
	const s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
	let h: number;
	if (max === r) h = ((g - b) / delta + (g < b ? 6 : 0)) / 6;
	else if (max === g) h = ((b - r) / delta + 2) / 6;
	else h = ((r - g) / delta + 4) / 6;
	return [Math.round(h * 360), s, l];
}

function parseColorInput(input: string): ColorRGBA | null {
	const text = input.trim().toLowerCase();
	if (!text) return null;
	if (text.startsWith("#")) return parseHexColor(text);
	const named = NAMED_COLORS[text];
	if (named) return parseHexColor(named);
	const fnMatch = /^(rgba?|hsla?)\((.*)\)$/.exec(text);
	if (fnMatch) {
		const fnName = fnMatch[1]!;
		const args = fnMatch[2]!
			.split(/[,\s/]+/)
			.filter(Boolean)
			.map(part => part.trim());
		if (args.length < 3) return null;
		const parseChannel = (part: string): number =>
			part.endsWith("%") ? Math.round((Number.parseFloat(part) / 100) * 255) : Math.round(Number.parseFloat(part));
		const parseAlpha = (part: string | undefined): number => {
			if (part === undefined) return 1;
			const value = part.endsWith("%") ? Number.parseFloat(part) / 100 : Number.parseFloat(part);
			return Math.min(1, Math.max(0, value));
		};
		if (fnName === "rgb" || fnName === "rgba") {
			const r = parseChannel(args[0]!);
			const g = parseChannel(args[1]!);
			const b = parseChannel(args[2]!);
			const a = parseAlpha(args[3]);
			if ([r, g, b, a].some(Number.isNaN)) return null;
			return { r, g, b, a };
		}
		const h = Number.parseFloat(args[0]!);
		const s = Number.parseFloat(args[1]!) / 100;
		const l = Number.parseFloat(args[2]!) / 100;
		const a = parseAlpha(args[3]);
		if ([h, s, l, a].some(Number.isNaN)) return null;
		const [r, g, b] = hslToRgb(h, s, l);
		return { r, g, b, a };
	}
	return null;
}

function toHexByte(value: number): string {
	return Math.max(0, Math.min(255, Math.round(value)))
		.toString(16)
		.padStart(2, "0");
}

function formatCssColor(color: ColorRGBA): string {
	const r = toHexByte(color.r);
	const g = toHexByte(color.g);
	const b = toHexByte(color.b);
	const alpha = Math.round(color.a * 255);
	const a = toHexByte(alpha);
	const hex6 = `${r}${g}${b}`;
	const hex8 = `${hex6}${a}`;
	if (alpha === 255) {
		if (r[0] === r[1] && g[0] === g[1] && b[0] === b[1]) return `#${r[0]}${g[0]}${b[0]}`;
		return `#${hex6}`;
	}
	if (r[0] === r[1] && g[0] === g[1] && b[0] === b[1] && a[0] === a[1]) return `#${r[0]}${g[0]}${b[0]}${a[0]}`;
	return `#${hex8}`;
}

function nearestAnsi256(color: ColorRGBA): number {
	const r = Math.round(color.r);
	const g = Math.round(color.g);
	const b = Math.round(color.b);
	const toCube = (channel: number): number => Math.round((channel / 255) * 5);
	const cube = 16 + 36 * toCube(r) + 6 * toCube(g) + toCube(b);
	return cube;
}

function formatAnsi16(color: ColorRGBA): string {
	const bright = Math.max(color.r, color.g, color.b) > 170;
	const bit = (color.r > 127 ? 1 : 0) + (color.g > 127 ? 2 : 0) + (color.b > 127 ? 4 : 0);
	const table = [30, 34, 32, 36, 31, 35, 33, 37];
	const code = table[bit]! + (bright ? 60 : 0);
	return `\x1b[${code}m`;
}

function formatAlphaChannel(alpha: number): string {
	return String(Math.round(alpha * 1000) / 1000);
}

/** Pure-JS CSS color parser/formatter used outside Bun. */
export function fallbackColor(
	input: string,
	format?: ColorOutputFormat,
):
	| string
	| number
	| ColorRGBA
	| number[]
	| { r: number; g: number; b: number }
	| { r: number; g: number; b: number; a: number }
	| null {
	const color = parseColorInput(input);
	if (!color) return null;
	const outputFormat = format ?? "css";
	switch (outputFormat) {
		case "css":
			return formatCssColor(color);
		case "hex":
			return `#${toHexByte(color.r)}${toHexByte(color.g)}${toHexByte(color.b)}`;
		case "HEX":
			return `#${toHexByte(color.r)}${toHexByte(color.g)}${toHexByte(color.b)}`.toUpperCase();
		case "number":
			return ((Math.round(color.r) << 16) | (Math.round(color.g) << 8) | Math.round(color.b)) >>> 0;
		case "rgb":
			return `rgb(${Math.round(color.r)}, ${Math.round(color.g)}, ${Math.round(color.b)})`;
		case "rgba":
			return `rgba(${Math.round(color.r)}, ${Math.round(color.g)}, ${Math.round(color.b)}, ${formatAlphaChannel(color.a)})`;
		case "[rgb]":
			return [Math.round(color.r), Math.round(color.g), Math.round(color.b)];
		case "[rgba]":
			return [Math.round(color.r), Math.round(color.g), Math.round(color.b), Math.round(color.a * 255)];
		case "{rgb}":
			return { r: Math.round(color.r), g: Math.round(color.g), b: Math.round(color.b) };
		case "{rgba}":
			return { r: Math.round(color.r), g: Math.round(color.g), b: Math.round(color.b), a: color.a };
		case "ansi":
		case "ansi-16m":
		case "ansi_16m":
		case "ansi-24bit":
		case "ansi-truecolor":
			return `\x1b[38;2;${Math.round(color.r)};${Math.round(color.g)};${Math.round(color.b)}m`;
		case "ansi-256":
		case "ansi_256":
		case "ansi256":
			return `\x1b[38;5;${nearestAnsi256(color)}m`;
		case "ansi-16":
		case "ansi_16":
			return formatAnsi16(color);
		case "hsl": {
			const [h, s, l] = rgbToHsl(color);
			return `hsl(${h}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%)`;
		}
		default:
			throw new TypeError(`Unsupported color output format: ${String(outputFormat)}`);
	}
}

const rawColor: unknown = getRawBun()?.color;
/** Parse and format CSS colors delegating to `Bun.color` on Bun. */
export const color: typeof fallbackColor =
	typeof rawColor === "function" ? (rawColor as unknown as typeof fallbackColor) : fallbackColor;

// ── concatArrayBuffers / streams ────────────────────────────────────────────

/** Pure-JS buffer concatenation used outside Bun. */
export function fallbackConcatArrayBuffers(buffers: ReadonlyArray<ArrayBuffer | ArrayBufferView>): ArrayBuffer {
	let total = 0;
	for (const buffer of buffers) total += buffer.byteLength;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const buffer of buffers) {
		const view = ArrayBuffer.isView(buffer)
			? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
			: new Uint8Array(buffer);
		out.set(view, offset);
		offset += view.byteLength;
	}
	return out.buffer;
}

const rawConcatArrayBuffers: unknown = getRawBun()?.concatArrayBuffers;
/** Concatenate array buffers delegating to `Bun.concatArrayBuffers` on Bun. */
export const concatArrayBuffers: (buffers: ReadonlyArray<ArrayBuffer | ArrayBufferView>) => ArrayBuffer =
	typeof rawConcatArrayBuffers === "function"
		? (rawConcatArrayBuffers as (buffers: ReadonlyArray<ArrayBuffer | ArrayBufferView>) => ArrayBuffer)
		: fallbackConcatArrayBuffers;

/** Pure-JS readable stream text collector used outside Bun. */
export async function fallbackReadableStreamToText(stream: ReadableStream<Uint8Array | string>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let out = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (typeof value === "string") out += value;
			else if (value) out += decoder.decode(value, { stream: true });
		}
		out += decoder.decode();
	} finally {
		reader.releaseLock();
	}
	return out;
}

const rawReadableStreamToText: unknown = getRawBun()?.readableStreamToText;
/** Read a web `ReadableStream` to a UTF-8 string. */
export const readableStreamToText: (stream: ReadableStream<Uint8Array | string>) => Promise<string> =
	typeof rawReadableStreamToText === "function"
		? (rawReadableStreamToText as (stream: ReadableStream<Uint8Array | string>) => Promise<string>)
		: fallbackReadableStreamToText;

// ── WebSocket ───────────────────────────────────────────────────────────────

class UnsupportedWebSocket extends EventTarget {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	readonly CONNECTING = 0;
	readonly OPEN = 1;
	readonly CLOSING = 2;
	readonly CLOSED = 3;
	readonly binaryType = "blob";
	readonly bufferedAmount = 0;
	readonly extensions = "";
	readonly protocol = "";
	readonly readyState = 3;
	readonly url = "";

	constructor() {
		super();
		throw new UnsupportedRuntimeError("WebSocket");
	}
	close(): void {}
	send(): void {}
}

const rawBunWebSocket: unknown = getRawBun()?.WebSocket;
const globalWebSocket: unknown = Reflect.get(globalThis, "WebSocket");
const selectedWebSocket: unknown =
	typeof rawBunWebSocket === "function"
		? rawBunWebSocket
		: typeof globalWebSocket === "function"
			? globalWebSocket
			: UnsupportedWebSocket;

/** WebSocket constructor from Bun or the platform global. */
export const WebSocket: typeof globalThis.WebSocket = selectedWebSocket as unknown as typeof globalThis.WebSocket;

// ── Cookie ──────────────────────────────────────────────────────────────────

function normalizeSameSite(value: string | undefined): "strict" | "lax" | "none" {
	const lower = (value ?? "lax").toLowerCase();
	if (lower === "strict" || lower === "none") return lower;
	return "lax";
}

function toExpirationDate(value: Date | number | string | undefined): Date | undefined {
	if (value === undefined) return undefined;
	if (value instanceof Date) return value;
	return new Date(value);
}

function parseCookieHeader(header: string): CookieInit {
	const segments = header.split(";");
	const pair = (segments.shift() ?? "").trim();
	const separator = pair.indexOf("=");
	const name = (separator === -1 ? pair : pair.slice(0, separator)).trim();
	const value = separator === -1 ? "" : pair.slice(separator + 1).trim();
	const init: CookieInit = { name, value };
	for (const segment of segments) {
		const trimmed = segment.trim();
		if (!trimmed) continue;
		const index = trimmed.indexOf("=");
		const key = (index === -1 ? trimmed : trimmed.slice(0, index)).trim().toLowerCase();
		const rawValue = index === -1 ? "" : trimmed.slice(index + 1).trim();
		switch (key) {
			case "domain":
				if (rawValue) init.domain = rawValue;
				break;
			case "path":
				init.path = rawValue || "/";
				break;
			case "expires": {
				const expires = new Date(rawValue);
				if (!Number.isNaN(expires.getTime())) init.expires = expires;
				break;
			}
			case "max-age": {
				const maxAge = Number.parseInt(rawValue, 10);
				if (Number.isFinite(maxAge)) init.maxAge = maxAge;
				break;
			}
			case "secure":
				init.secure = true;
				break;
			case "httponly":
				init.httpOnly = true;
				break;
			case "partitioned":
				init.partitioned = true;
				break;
			case "samesite":
				if (rawValue) init.sameSite = normalizeSameSite(rawValue);
				break;
			default:
				break;
		}
	}
	return init;
}

/** Pure-JS Cookie implementation used outside Bun. */
export class PureCookie implements CookieInstance {
	name: string;
	value: string;
	domain?: string;
	path: string;
	expires?: Date;
	maxAge?: number;
	secure: boolean;
	httpOnly: boolean;
	sameSite: "strict" | "lax" | "none";
	partitioned: boolean;

	constructor(name: string, value: string, options?: Partial<CookieInit>);
	constructor(init: CookieInit);
	constructor(nameOrInit: string | CookieInit, value?: string, options?: Partial<CookieInit>) {
		const init: Partial<CookieInit> =
			typeof nameOrInit === "string" ? { ...options, name: nameOrInit, value: value ?? "" } : nameOrInit;
		this.name = init.name ?? "";
		this.value = init.value ?? "";
		this.domain = init.domain;
		this.path = init.path ?? "/";
		this.expires = toExpirationDate(init.expires);
		this.maxAge = init.maxAge;
		this.secure = init.secure ?? false;
		this.httpOnly = init.httpOnly ?? false;
		this.sameSite = normalizeSameSite(init.sameSite);
		this.partitioned = init.partitioned ?? false;
	}

	/** Parse a serialized `Set-Cookie`/`Cookie` header into a cookie instance. */
	static parse(cookieString: string): PureCookie {
		return new PureCookie(parseCookieHeader(cookieString));
	}

	isExpired(now = Date.now()): boolean {
		if (this.expires !== undefined) return this.expires.getTime() <= now;
		if (this.maxAge !== undefined) return this.maxAge <= 0;
		return false;
	}

	serialize(): string {
		let out = `${this.name}=${this.value}`;
		if (this.domain) out += `; Domain=${this.domain}`;
		out += `; Path=${this.path}`;
		if (this.expires) out += `; Expires=${this.expires.toUTCString()}`;
		if (this.maxAge !== undefined) out += `; Max-Age=${this.maxAge}`;
		if (this.secure) out += "; Secure";
		if (this.httpOnly) out += "; HttpOnly";
		if (this.partitioned) out += "; Partitioned";
		const sameSite = this.sameSite;
		out += `; SameSite=${sameSite.charAt(0).toUpperCase()}${sameSite.slice(1)}`;
		return out;
	}

	toString(): string {
		return this.serialize();
	}

	toJSON(): Record<string, unknown> {
		const result: Record<string, unknown> = {
			name: this.name,
			value: this.value,
			path: this.path,
			secure: this.secure,
			sameSite: this.sameSite,
			httpOnly: this.httpOnly,
			partitioned: this.partitioned,
		};
		if (this.domain !== undefined) result.domain = this.domain;
		if (this.expires !== undefined) result.expires = this.expires.toISOString();
		if (this.maxAge !== undefined) result.maxAge = this.maxAge;
		return result;
	}
}

/** Pure-JS `Cookie` constructor used outside Bun. */
export const fallbackCookie: CookieConstructor = PureCookie as unknown as CookieConstructor;

const rawCookie: unknown = getRawBun()?.Cookie;
/** Cookie constructor delegating to `Bun.Cookie` on Bun. */
export const Cookie: CookieConstructor =
	typeof rawCookie === "function" ? (rawCookie as CookieConstructor) : fallbackCookie;

/** Pure-JS CookieMap implementation used outside Bun. */
export class PureCookieMap implements CookieMapInstance {
	#cookies = new Map<string, PureCookie>();
	#mutations = new Map<string, { kind: "set"; cookie: PureCookie } | { kind: "delete"; init: CookieInit }>();

	constructor(init?: string | string[][] | Record<string, string>) {
		if (init === undefined) return;
		if (typeof init === "string") {
			for (const part of init.split(";")) {
				const trimmed = part.trim();
				const index = trimmed.indexOf("=");
				if (index <= 0) continue;
				const name = trimmed.slice(0, index).trim();
				const value = trimmed.slice(index + 1).trim();
				if (name) this.#cookies.set(name, new PureCookie(name, value));
			}
			return;
		}
		if (Array.isArray(init)) {
			for (const entry of init) {
				const [name, value] = entry;
				if (typeof name === "string" && typeof value === "string") {
					this.#cookies.set(name, new PureCookie(name, value));
				}
			}
			return;
		}
		for (const name in init) {
			if (!Object.hasOwn(init, name)) continue;
			const value = init[name];
			if (typeof value === "string") this.#cookies.set(name, new PureCookie(name, value));
		}
	}

	get size(): number {
		return this.#cookies.size;
	}

	get(name: string): string | null {
		return this.#cookies.get(name)?.value ?? null;
	}

	has(name: string): boolean {
		return this.#cookies.has(name);
	}

	set(name: string, value: string, options?: Partial<CookieInit>): void;
	set(options: CookieInit): void;
	set(nameOrOptions: string | CookieInit, value?: string, options?: Partial<CookieInit>): void {
		const init: CookieInit =
			typeof nameOrOptions === "string" ? { ...options, name: nameOrOptions, value: value ?? "" } : nameOrOptions;
		const cookie = new PureCookie(init);
		this.#cookies.set(init.name, cookie);
		this.#mutations.delete(init.name);
		this.#mutations.set(init.name, { kind: "set", cookie });
	}

	delete(name: string): void {
		const existing = this.#cookies.get(name);
		if (!existing) return;
		this.#cookies.delete(name);
		const init: CookieInit = {
			name,
			value: "",
			path: existing.path,
			domain: existing.domain,
			expires: new Date(0),
		};
		this.#mutations.delete(name);
		this.#mutations.set(name, { kind: "delete", init });
	}

	toSetCookieHeaders(): string[] {
		const headers: string[] = [];
		for (const mutation of this.#mutations.values()) {
			if (mutation.kind === "set") headers.push(mutation.cookie.serialize());
			else headers.push(new PureCookie(mutation.init).serialize());
		}
		return headers;
	}

	toJSON(): Record<string, string> {
		const result: Record<string, string> = {};
		for (const [name, cookie] of this.#cookies) result[name] = cookie.value;
		return result;
	}

	*entries(): IterableIterator<[string, string]> {
		for (const [name, cookie] of this.#cookies) yield [name, cookie.value];
	}

	keys(): IterableIterator<string> {
		return this.#cookies.keys();
	}

	*values(): IterableIterator<string> {
		for (const cookie of this.#cookies.values()) yield cookie.value;
	}

	forEach(callback: (value: string, key: string, map: CookieMapInstance) => void): void {
		for (const [name, cookie] of this.#cookies) callback(cookie.value, name, this);
	}

	[Symbol.iterator](): IterableIterator<[string, string]> {
		return this.entries();
	}
}

/** Pure-JS `CookieMap` constructor used outside Bun. */
export const fallbackCookieMap: CookieMapConstructor = PureCookieMap as unknown as CookieMapConstructor;

const rawCookieMap: unknown = getRawBun()?.CookieMap;
/** CookieMap constructor delegating to `Bun.CookieMap` on Bun. */
export const CookieMap: CookieMapConstructor =
	typeof rawCookieMap === "function" ? (rawCookieMap as CookieMapConstructor) : fallbackCookieMap;
