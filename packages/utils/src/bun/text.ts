/**
 * Text, glob, and structured-format helpers with Bun fast paths and portable pure-JS fallbacks.
 * No static `bun*` or `node:*` imports are used so browsers and Node can bundle this module.
 */
import { getRawBun, isBrowser, isNode, loadBuiltinSync, UnsupportedRuntimeError } from "./detect";
import { getFileSystemAdapter } from "./fs";
import type {
	BrowserFileSystemAdapter,
	GlobOptions,
	GlobScanOptions,
	JsonlChunkResult,
	JsonlParser,
	StringWidthOptions,
	WrapAnsiOptions,
	XmlNode,
	XmlParseOptions,
} from "./types";

const textDecoder = new TextDecoder();

// ── ANSI helpers ────────────────────────────────────────────────────────────

// Comprehensive ANSI escape matcher covering CSI, OSC, and single-character sequences.
const ANSI_ESCAPE_RE =
	/[\u001B\u009B][[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*|[a-zA-Z\d]+(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

/** Pure-JS ANSI escape stripper used outside Bun. */
export function fallbackStripANSI(text: string): string {
	return text.replace(ANSI_ESCAPE_RE, "");
}

const rawStripANSI: unknown = getRawBun()?.stripANSI;
/** Remove ANSI escape sequences from text. */
export const stripANSI: (text: string) => string =
	typeof rawStripANSI === "function" ? (rawStripANSI as (text: string) => string) : fallbackStripANSI;

const MARK_RE = /^\p{Mark}$/u;
const FORMAT_RE = /^\p{Format}$/u;

function isControlCodePoint(codePoint: number): boolean {
	return codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f);
}

function isWideCodePoint(codePoint: number): boolean {
	return (
		(codePoint >= 0x1100 && codePoint <= 0x115f) ||
		codePoint === 0x2329 ||
		codePoint === 0x232a ||
		(codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
		(codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
		(codePoint >= 0xf900 && codePoint <= 0xfaff) ||
		(codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
		(codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
		(codePoint >= 0xff00 && codePoint <= 0xff60) ||
		(codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
		(codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
		(codePoint >= 0x1f680 && codePoint <= 0x1f6ff) ||
		(codePoint >= 0x1f900 && codePoint <= 0x1f9ff) ||
		(codePoint >= 0x1fa70 && codePoint <= 0x1faff) ||
		(codePoint >= 0x20000 && codePoint <= 0x3fffd)
	);
}

function codePointWidth(codePoint: number, text: string): number {
	if (isControlCodePoint(codePoint)) return 0;
	if (MARK_RE.test(text) || FORMAT_RE.test(text)) return 0;
	return isWideCodePoint(codePoint) ? 2 : 1;
}

function measurePlainText(text: string): number {
	let width = 0;
	for (const char of text) {
		const codePoint = char.codePointAt(0)!;
		width += codePointWidth(codePoint, char);
	}
	return width;
}

/** Pure-JS terminal display-width calculator used outside Bun. */
export function fallbackStringWidth(text: string, options?: StringWidthOptions): number {
	const input = options?.countAnsiEscapeCodes ? text : fallbackStripANSI(text);
	return measurePlainText(input);
}

const rawStringWidth: unknown = getRawBun()?.stringWidth;
/** Calculate terminal display width for text. */
export const stringWidth: (text: string, options?: StringWidthOptions) => number =
	typeof rawStringWidth === "function"
		? (rawStringWidth as (text: string, options?: StringWidthOptions) => number)
		: fallbackStringWidth;

interface WrapAtom {
	type: "ansi" | "space" | "char";
	text: string;
	width: number;
}

function tokenizeWrapLine(line: string): WrapAtom[] {
	const atoms: WrapAtom[] = [];
	let i = 0;
	while (i < line.length) {
		ANSI_ESCAPE_RE.lastIndex = i;
		const match = ANSI_ESCAPE_RE.exec(line);
		if (match && match.index === i) {
			atoms.push({ type: "ansi", text: match[0], width: 0 });
			i += match[0].length;
			continue;
		}
		const codePoint = line.codePointAt(i)!;
		const char = String.fromCodePoint(codePoint);
		i += char.length;
		if (char === " " || char === "\t") {
			atoms.push({ type: "space", text: char === "\t" ? " " : char, width: 1 });
		} else {
			atoms.push({ type: "char", text: char, width: codePointWidth(codePoint, char) });
		}
	}
	return atoms;
}

function wrapPlainLine(line: string, width: number, options: WrapAnsiOptions | undefined): string[] {
	if (width <= 0) return [line];
	const wordWrap = options?.wordWrap ?? true;
	const hard = options?.hard ?? false;
	const trim = options?.trim ?? true;
	const atoms = tokenizeWrapLine(line);
	const lines: string[] = [];
	let current = "";
	let currentWidth = 0;
	const activeAnsi: string[] = [];
	let pendingSpaceText = "";
	let pendingSpaceWidth = 0;

	const activePrefix = (): string => activeAnsi.join("");
	const flushLine = (): void => {
		let text = current;
		if (!trim && pendingSpaceText) text += pendingSpaceText;
		const prefix = activePrefix();
		if (prefix) text += "\x1b[0m";
		lines.push(text);
		current = prefix;
		currentWidth = 0;
		pendingSpaceText = "";
		pendingSpaceWidth = 0;
	};

	const appendAnsi = (token: string): void => {
		if (/^\x1b\[[0-9;]*m$/.test(token)) {
			if (token === "\x1b[0m" || token === "\x1b[m") activeAnsi.length = 0;
			else activeAnsi.push(token);
		}
		current += token;
	};

	if (!wordWrap) {
		for (const atom of atoms) {
			if (atom.type === "ansi") {
				appendAnsi(atom.text);
				continue;
			}
			if (atom.type === "space" && trim && currentWidth === 0) continue;
			if (currentWidth > 0 && currentWidth + atom.width > width) {
				flushLine();
				if (atom.type === "space" && trim) continue;
			}
			current += atom.text;
			currentWidth += atom.width;
		}
		if (trim) {
			current = current.replace(/ +$/, "");
		}
		lines.push(current);
		return lines;
	}

	let i = 0;
	while (i < atoms.length) {
		const atom = atoms[i]!;
		if (atom.type === "ansi") {
			appendAnsi(atom.text);
			i++;
			continue;
		}
		if (atom.type === "space") {
			pendingSpaceText += atom.text;
			pendingSpaceWidth += atom.width;
			i++;
			continue;
		}

		// Gather one word (characters and embedded ANSI sequences).
		const wordAtoms: WrapAtom[] = [];
		while (i < atoms.length && atoms[i]!.type !== "space") {
			wordAtoms.push(atoms[i]!);
			i++;
		}
		let wordWidth = 0;
		for (const part of wordAtoms) wordWidth += part.width;

		if (trim && currentWidth === 0) {
			pendingSpaceText = "";
			pendingSpaceWidth = 0;
		}

		if (currentWidth > 0 && currentWidth + pendingSpaceWidth + wordWidth > width) {
			flushLine();
		} else if (currentWidth > 0) {
			current += pendingSpaceText;
			currentWidth += pendingSpaceWidth;
			pendingSpaceText = "";
			pendingSpaceWidth = 0;
		} else if (!trim && pendingSpaceText) {
			current += pendingSpaceText;
			currentWidth += pendingSpaceWidth;
			pendingSpaceText = "";
			pendingSpaceWidth = 0;
		}

		if (wordWidth <= width || !hard) {
			for (const part of wordAtoms) {
				if (part.type === "ansi") appendAnsi(part.text);
				else {
					current += part.text;
					currentWidth += part.width;
				}
			}
			continue;
		}

		for (const part of wordAtoms) {
			if (part.type === "ansi") {
				appendAnsi(part.text);
				continue;
			}
			if (currentWidth > 0 && currentWidth + part.width > width) flushLine();
			current += part.text;
			currentWidth += part.width;
		}
	}

	if (!trim && pendingSpaceText) {
		current += pendingSpaceText;
	}
	if (trim) current = current.replace(/ +$/, "");
	lines.push(current);
	return lines;
}

/** Pure-JS ANSI-aware text wrapper used outside Bun. */
export function fallbackWrapAnsi(text: string, width: number, options?: WrapAnsiOptions): string {
	const paragraphs = text.split("\n");
	const out: string[] = [];
	for (const paragraph of paragraphs) {
		out.push(...wrapPlainLine(paragraph, width, options));
	}
	return out.join("\n");
}

const rawWrapAnsi: unknown = getRawBun()?.wrapAnsi;
/** Wrap text to a terminal width, preserving ANSI sequences. */
export const wrapAnsi: (text: string, width: number, options?: WrapAnsiOptions) => string =
	typeof rawWrapAnsi === "function"
		? (rawWrapAnsi as (text: string, width: number, options?: WrapAnsiOptions) => string)
		: fallbackWrapAnsi;

// ── Glob ────────────────────────────────────────────────────────────────────

function expandBraces(pattern: string): string[] {
	const open = pattern.indexOf("{");
	if (open < 0) return [pattern];
	let depth = 0;
	let close = -1;
	const parts: string[] = [];
	let segmentStart = open + 1;
	for (let i = open; i < pattern.length; i++) {
		const ch = pattern[i]!;
		if (ch === "\\") {
			i++;
			continue;
		}
		if (ch === "{") {
			depth++;
			if (depth === 1) segmentStart = i + 1;
		} else if (ch === "}") {
			depth--;
			if (depth === 0) {
				parts.push(pattern.slice(segmentStart, i));
				close = i;
				break;
			}
		} else if (ch === "," && depth === 1) {
			parts.push(pattern.slice(segmentStart, i));
			segmentStart = i + 1;
		}
	}
	if (close < 0) return [pattern];
	const prefix = pattern.slice(0, open);
	const suffix = pattern.slice(close + 1);
	if (parts.length === 1) {
		// A single brace group without commas is literal in most glob implementations.
		return [pattern];
	}
	const expanded: string[] = [];
	for (const part of parts) {
		for (const inner of expandBraces(prefix + part + suffix)) expanded.push(inner);
	}
	return expanded;
}

function globToRegExp(pattern: string, dot: boolean): RegExp {
	const source: string[] = ["^"];
	let i = 0;
	let atSegmentStart = true;
	while (i < pattern.length) {
		const ch = pattern[i]!;
		if (ch === "\\") {
			const next = pattern[i + 1];
			if (next !== undefined) {
				source.push(/[\\^$.*+?()[\]{}|]/.test(next) ? `\\${next}` : next);
				i += 2;
			} else {
				source.push("\\\\");
				i++;
			}
			atSegmentStart = false;
			continue;
		}
		if (ch === "*") {
			if (pattern[i + 1] === "*") {
				if (pattern[i + 2] === "/") {
					source.push(dot ? "(?:.*/)?" : "(?:(?!\\.)[^/]+/)*");
					i += 3;
					atSegmentStart = true;
					continue;
				}
				source.push(".*");
				i += 2;
				atSegmentStart = false;
				continue;
			}
			source.push(dot || !atSegmentStart ? "[^/]*" : "(?!\\.)[^/]*");
			i++;
			atSegmentStart = false;
			continue;
		}
		if (ch === "?") {
			source.push(dot || !atSegmentStart ? "[^/]" : "(?!\\.)[^/]");
			i++;
			atSegmentStart = false;
			continue;
		}
		if (ch === "[") {
			let j = i + 1;
			let cls = "";
			if (pattern[j] === "!" || pattern[j] === "^") {
				cls += "^";
				j++;
			}
			if (pattern[j] === "]") {
				cls += "\\]";
				j++;
			}
			while (j < pattern.length && pattern[j] !== "]") {
				const c = pattern[j]!;
				cls += c === "\\" ? "\\\\" : c;
				j++;
			}
			if (j >= pattern.length) {
				source.push("\\[");
				i++;
				continue;
			}
			source.push(`[${cls}]`);
			i = j + 1;
			atSegmentStart = false;
			continue;
		}
		if (ch === "/") {
			source.push("/");
			atSegmentStart = true;
			i++;
			continue;
		}
		source.push(/[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch);
		atSegmentStart = false;
		i++;
	}
	source.push("$");
	return new RegExp(source.join(""));
}

function compileGlobPatterns(pattern: string, dot: boolean): RegExp[] {
	return expandBraces(pattern).map(expanded => globToRegExp(expanded, dot));
}

/** Test a glob pattern against a relative path using pure-JS matching. */
export function matchGlob(pattern: string, path: string, dot = false): boolean {
	const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
	if (pattern.startsWith("./")) pattern = pattern.slice(2);
	for (const regex of compileGlobPatterns(pattern, dot)) {
		if (regex.test(normalized)) return true;
	}
	return false;
}

interface NodeDirentLike {
	name: string;
	isDirectory(): boolean;
	isFile(): boolean;
	isSymbolicLink(): boolean;
}

interface NodeStatLike {
	isDirectory(): boolean;
	isFile(): boolean;
}

interface NodeFsLike {
	readdirSync(path: string, options: { withFileTypes: true }): NodeDirentLike[];
	statSync(path: string, options?: { throwIfNoEntry?: boolean }): NodeStatLike;
	realpathSync?: (path: string) => string;
}

interface NodePathLike {
	resolve(...parts: string[]): string;
	join(...parts: string[]): string;
}

interface BunGlobLike {
	scan(options?: string | GlobScanOptions): AsyncIterableIterator<string>;
	scanSync(options?: string | GlobScanOptions): IterableIterator<string>;
}

function currentWorkingDirectory(): string {
	const proc: unknown = Reflect.get(globalThis, "process");
	if (proc !== null && (typeof proc === "object" || typeof proc === "function")) {
		const cwd: unknown = Reflect.get(proc, "cwd");
		if (typeof cwd === "function") {
			const result: unknown = (cwd as () => string).call(proc);
			if (typeof result === "string") return result;
		}
	}
	return "/";
}

function normalizeGlobScanOptions(
	optionsOrCwd: string | GlobScanOptions | undefined,
	base: GlobOptions,
): GlobScanOptions {
	const scanOptions: GlobScanOptions = typeof optionsOrCwd === "string" ? { cwd: optionsOrCwd } : { ...optionsOrCwd };
	return {
		cwd: scanOptions.cwd ?? base.cwd ?? currentWorkingDirectory(),
		dot: scanOptions.dot ?? base.dot ?? false,
		absolute: scanOptions.absolute ?? base.absolute ?? false,
		onlyFiles: scanOptions.onlyFiles ?? base.onlyFiles ?? false,
		followSymlinks: scanOptions.followSymlinks ?? base.followSymlinks ?? false,
	};
}

function* walkNodeDirectorySync(
	fs: NodeFsLike,
	pathMod: NodePathLike,
	root: string,
	relativeDir: string,
	pattern: string,
	options: GlobScanOptions,
	visited: Set<string>,
): IterableIterator<string> {
	const directory = relativeDir ? pathMod.join(root, relativeDir) : root;
	let entries: NodeDirentLike[];
	try {
		entries = fs.readdirSync(directory, { withFileTypes: true });
	} catch {
		return;
	}
	entries.sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (!options.dot && entry.name.startsWith(".")) continue;
		const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
		const fullPath = pathMod.join(root, relative);
		let isDirectory = entry.isDirectory();
		let isFile = entry.isFile();
		if (entry.isSymbolicLink()) {
			if (options.followSymlinks) {
				try {
					const stat = fs.statSync(fullPath);
					isDirectory = stat.isDirectory();
					isFile = stat.isFile();
				} catch {
					continue;
				}
			} else {
				isFile = true;
			}
		}
		if ((!options.onlyFiles || isFile) && matchGlob(pattern, relative, Boolean(options.dot))) {
			yield options.absolute ? pathMod.resolve(root, relative) : relative;
		}
		if (isDirectory) {
			if (options.followSymlinks) {
				let real = fullPath;
				try {
					real = fs.realpathSync ? fs.realpathSync(fullPath) : fullPath;
				} catch {
					continue;
				}
				if (visited.has(real)) continue;
				visited.add(real);
			}
			yield* walkNodeDirectorySync(fs, pathMod, root, relative, pattern, options, visited);
		}
	}
}

async function* walkVfsDirectory(
	adapter: BrowserFileSystemAdapter,
	root: string,
	relativeDir: string,
	pattern: string,
	options: GlobScanOptions,
): AsyncIterableIterator<string> {
	if (!adapter.readDir) throw new UnsupportedRuntimeError("Bun.Glob.scan");
	const directory = relativeDir ? `${root.replace(/\/+$/, "")}/${relativeDir}` : root;
	const names = await adapter.readDir(directory);
	names.sort((a, b) => a.localeCompare(b));
	for (const name of names) {
		if (!options.dot && name.startsWith(".")) continue;
		const relative = relativeDir ? `${relativeDir}/${name}` : name;
		const fullPath = `${root.replace(/\/+$/, "")}/${relative}`;
		const stat = adapter.stat ? await adapter.stat(fullPath) : null;
		const isDirectory = stat?.isDirectory === true;
		const isFile = stat ? stat.isFile !== false && stat.isDirectory !== true : true;
		if ((!options.onlyFiles || isFile) && matchGlob(pattern, relative, Boolean(options.dot))) {
			yield options.absolute ? fullPath : relative;
		}
		if (isDirectory) yield* walkVfsDirectory(adapter, root, relative, pattern, options);
	}
}

/** Glob matcher and scanner matching `Bun.Glob`; `.match()` is pure JS everywhere. */
export class Glob {
	/** Original glob pattern. */
	readonly pattern: string;
	/** Constructor options (dot, cwd, onlyFiles, etc.). */
	readonly options: GlobOptions;
	#matchers: RegExp[];

	constructor(pattern: string, options?: GlobOptions) {
		this.pattern = pattern;
		this.options = options ?? {};
		this.#matchers = compileGlobPatterns(pattern, Boolean(this.options.dot));
	}

	/** Check whether a path matches the glob pattern. */
	match(path: string): boolean {
		const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
		for (const matcher of this.#matchers) {
			if (matcher.test(normalized)) return true;
		}
		return false;
	}

	/** Scan the filesystem asynchronously for matching entries. */
	async *scan(optionsOrCwd?: string | GlobScanOptions): AsyncIterableIterator<string> {
		const options = normalizeGlobScanOptions(optionsOrCwd, this.options);
		const rawGlobCtor: unknown = getRawBun()?.Glob;
		if (typeof rawGlobCtor === "function") {
			const rawGlob = new (rawGlobCtor as new (pattern: string) => BunGlobLike)(this.pattern);
			for await (const entry of rawGlob.scan(options)) yield entry;
			return;
		}
		if (isNode) {
			const fs = loadBuiltinSync<NodeFsLike>("node:fs");
			const pathMod = loadBuiltinSync<NodePathLike>("node:path");
			const root = pathMod.resolve(options.cwd ?? currentWorkingDirectory());
			for (const entry of walkNodeDirectorySync(fs, pathMod, root, "", this.pattern, options, new Set<string>())) {
				yield entry;
			}
			return;
		}
		const adapter = getFileSystemAdapter();
		if (isBrowser && adapter?.readDir) {
			const root = adapter.resolvePath ? adapter.resolvePath(options.cwd ?? "/") : (options.cwd ?? "/");
			yield* walkVfsDirectory(adapter, root, "", this.pattern, options);
			return;
		}
		throw new UnsupportedRuntimeError("Bun.Glob.scan");
	}

	/** Scan the filesystem synchronously for matching entries. */
	*scanSync(optionsOrCwd?: string | GlobScanOptions): IterableIterator<string> {
		const options = normalizeGlobScanOptions(optionsOrCwd, this.options);
		const rawGlobCtor: unknown = getRawBun()?.Glob;
		if (typeof rawGlobCtor === "function") {
			const rawGlob = new (rawGlobCtor as new (pattern: string) => BunGlobLike)(this.pattern);
			yield* rawGlob.scanSync(options);
			return;
		}
		if (isNode) {
			const fs = loadBuiltinSync<NodeFsLike>("node:fs");
			const pathMod = loadBuiltinSync<NodePathLike>("node:path");
			const root = pathMod.resolve(options.cwd ?? currentWorkingDirectory());
			yield* walkNodeDirectorySync(fs, pathMod, root, "", this.pattern, options, new Set<string>());
			return;
		}
		throw new UnsupportedRuntimeError("Bun.Glob.scanSync");
	}
}

/** Pure-JS glob class alias for callers wanting to bypass Bun's scanner. */
export const fallbackGlob = Glob;

// ── JSONC / JSON5 / JSONL ───────────────────────────────────────────────────

function stripJsonComments(text: string): string {
	let out = "";
	let i = 0;
	const len = text.length;
	while (i < len) {
		const ch = text[i]!;
		if (ch === '"') {
			out += ch;
			i++;
			while (i < len) {
				const c = text[i]!;
				out += c;
				i++;
				if (c === "\\") {
					if (i < len) {
						out += text[i]!;
						i++;
					}
				} else if (c === '"') break;
			}
			continue;
		}
		if (ch === "/" && text[i + 1] === "/") {
			i += 2;
			while (i < len && text[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			i += 2;
			while (i < len && !(text[i] === "*" && text[i + 1] === "/")) i++;
			i += 2;
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

function stripTrailingCommas(text: string): string {
	let out = "";
	let i = 0;
	const len = text.length;
	while (i < len) {
		const ch = text[i]!;
		if (ch === '"') {
			out += ch;
			i++;
			while (i < len) {
				const c = text[i]!;
				out += c;
				i++;
				if (c === "\\") {
					if (i < len) {
						out += text[i]!;
						i++;
					}
				} else if (c === '"') break;
			}
			continue;
		}
		if (ch === ",") {
			let j = i + 1;
			while (j < len && /\s/.test(text[j]!)) j++;
			if (text[j] === "}" || text[j] === "]") {
				i++;
				continue;
			}
		}
		out += ch;
		i++;
	}
	return out;
}

function parseJsoncText(text: string): unknown {
	const cleaned = stripTrailingCommas(stripJsonComments(text));
	return JSON.parse(cleaned);
}

/** Pure-JS JSONC parser used outside Bun. */
export const fallbackJSONC: { parse(text: string): unknown } = { parse: parseJsoncText };

interface Json5ParserState {
	text: string;
	index: number;
}

function json5Skip(state: Json5ParserState): void {
	const len = state.text.length;
	while (state.index < len) {
		const ch = state.text[state.index]!;
		if (/\s/.test(ch)) {
			state.index++;
			continue;
		}
		if (ch === "/" && state.text[state.index + 1] === "/") {
			state.index += 2;
			while (state.index < len && state.text[state.index] !== "\n") state.index++;
			continue;
		}
		if (ch === "/" && state.text[state.index + 1] === "*") {
			state.index += 2;
			const end = state.text.indexOf("*/", state.index);
			if (end < 0) throw new SyntaxError("Unterminated comment in JSON5");
			state.index = end + 2;
			continue;
		}
		break;
	}
}

function json5ParseString(state: Json5ParserState): string {
	const quote = state.text[state.index]!;
	state.index++;
	let out = "";
	while (state.index < state.text.length) {
		const ch = state.text[state.index]!;
		state.index++;
		if (ch === quote) return out;
		if (ch === "\\") {
			const esc = state.text[state.index++];
			if (esc === undefined) throw new SyntaxError("Unterminated escape in JSON5 string");
			switch (esc) {
				case "b":
					out += "\b";
					break;
				case "f":
					out += "\f";
					break;
				case "n":
					out += "\n";
					break;
				case "r":
					out += "\r";
					break;
				case "t":
					out += "\t";
					break;
				case "v":
					out += "\v";
					break;
				case "0":
					out += "\0";
					break;
				case "x": {
					const hex = state.text.slice(state.index, state.index + 2);
					if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new SyntaxError("Invalid hex escape in JSON5 string");
					out += String.fromCharCode(Number.parseInt(hex, 16));
					state.index += 2;
					break;
				}
				case "u": {
					if (state.text[state.index] === "{") {
						const close = state.text.indexOf("}", state.index);
						if (close < 0) throw new SyntaxError("Invalid unicode escape in JSON5 string");
						const hex = state.text.slice(state.index + 1, close);
						if (!/^[0-9a-fA-F]+$/.test(hex)) throw new SyntaxError("Invalid unicode escape in JSON5 string");
						out += String.fromCodePoint(Number.parseInt(hex, 16));
						state.index = close + 1;
					} else {
						const hex = state.text.slice(state.index, state.index + 4);
						if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new SyntaxError("Invalid unicode escape in JSON5 string");
						out += String.fromCharCode(Number.parseInt(hex, 16));
						state.index += 4;
					}
					break;
				}
				case "\n":
					break;
				case "\r":
					if (state.text[state.index] === "\n") state.index++;
					break;
				default:
					out += esc;
			}
			continue;
		}
		if (ch === "\n" || ch === "\r") throw new SyntaxError("Unescaped newline in JSON5 string");
		out += ch;
	}
	throw new SyntaxError("Unterminated JSON5 string");
}

function json5ParseNumber(state: Json5ParserState): number {
	const rest = state.text.slice(state.index);
	const match = /^[+-]?(?:0[xX][0-9a-fA-F]+|Infinity|NaN|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(rest);
	if (!match) throw new SyntaxError(`Invalid JSON5 number at position ${state.index}`);
	state.index += match[0].length;
	const token = match[0];
	const sign = token.startsWith("-") ? -1 : 1;
	const unsigned = token.replace(/^[+-]/, "");
	if (unsigned === "Infinity") return sign * Infinity;
	if (unsigned === "NaN") return NaN;
	if (/^0[xX]/.test(unsigned)) return sign * Number.parseInt(unsigned.slice(2), 16);
	return Number(token);
}

function json5ReadIdentifier(state: Json5ParserState): string | undefined {
	const match = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(state.text.slice(state.index));
	if (!match) return undefined;
	state.index += match[0].length;
	return match[0];
}

function json5ParseValue(state: Json5ParserState): unknown {
	json5Skip(state);
	const ch = state.text[state.index];
	if (ch === undefined) throw new SyntaxError("Unexpected end of JSON5 input");
	if (ch === "{") return json5ParseObject(state);
	if (ch === "[") return json5ParseArray(state);
	if (ch === '"' || ch === "'") return json5ParseString(state);
	if (ch === "-" || ch === "+" || ch === "." || (ch >= "0" && ch <= "9")) return json5ParseNumber(state);
	const identifier = json5ReadIdentifier(state);
	if (identifier === undefined) throw new SyntaxError(`Unexpected token '${ch}' in JSON5 at position ${state.index}`);
	switch (identifier) {
		case "true":
			return true;
		case "false":
			return false;
		case "null":
			return null;
		case "Infinity":
			return Infinity;
		case "NaN":
			return NaN;
		default:
			throw new SyntaxError(`Unexpected identifier '${identifier}' in JSON5`);
	}
}

function assignSafe(target: Record<string, unknown>, key: string, value: unknown): void {
	if (key === "__proto__") {
		Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
	} else {
		target[key] = value;
	}
}

function json5ParseObject(state: Json5ParserState): Record<string, unknown> {
	state.index++;
	const result: Record<string, unknown> = {};
	json5Skip(state);
	if (state.text[state.index] === "}") {
		state.index++;
		return result;
	}
	while (true) {
		json5Skip(state);
		const ch = state.text[state.index];
		let key: string;
		if (ch === '"' || ch === "'") key = json5ParseString(state);
		else {
			const identifier = json5ReadIdentifier(state);
			if (identifier === undefined) throw new SyntaxError(`Invalid JSON5 object key at position ${state.index}`);
			key = identifier;
		}
		json5Skip(state);
		if (state.text[state.index] !== ":") throw new SyntaxError(`Expected ':' after JSON5 key '${key}'`);
		state.index++;
		const value = json5ParseValue(state);
		assignSafe(result, key, value);
		json5Skip(state);
		const next = state.text[state.index];
		if (next === ",") {
			state.index++;
			json5Skip(state);
			if (state.text[state.index] === "}") {
				state.index++;
				return result;
			}
			continue;
		}
		if (next === "}") {
			state.index++;
			return result;
		}
		throw new SyntaxError(`Expected ',' or '}' in JSON5 object at position ${state.index}`);
	}
}

function json5ParseArray(state: Json5ParserState): unknown[] {
	state.index++;
	const result: unknown[] = [];
	json5Skip(state);
	if (state.text[state.index] === "]") {
		state.index++;
		return result;
	}
	while (true) {
		result.push(json5ParseValue(state));
		json5Skip(state);
		const next = state.text[state.index];
		if (next === ",") {
			state.index++;
			json5Skip(state);
			if (state.text[state.index] === "]") {
				state.index++;
				return result;
			}
			continue;
		}
		if (next === "]") {
			state.index++;
			return result;
		}
		throw new SyntaxError(`Expected ',' or ']' in JSON5 array at position ${state.index}`);
	}
}

function parseJson5Text(text: string): unknown {
	const state: Json5ParserState = { text, index: 0 };
	const value = json5ParseValue(state);
	json5Skip(state);
	if (state.index !== text.length)
		throw new SyntaxError(`Unexpected trailing data in JSON5 at position ${state.index}`);
	return value;
}

function stringifyJson5Value(value: unknown, indentSize: number, currentIndent: number): string | undefined {
	if (value === null) return "null";
	const type = typeof value;
	if (type === "string") return JSON.stringify(value);
	if (type === "number") {
		if (Number.isNaN(value)) return "NaN";
		if (value === Infinity) return "Infinity";
		if (value === -Infinity) return "-Infinity";
		if (Object.is(value, -0)) return "-0";
		return String(value);
	}
	if (type === "boolean") return String(value);
	if (type === "bigint") return String(value);
	if (type === "undefined" || type === "function" || type === "symbol") return undefined;

	if (value instanceof Date) return JSON.stringify(value.toISOString());
	if (Array.isArray(value)) {
		if (value.length === 0) return "[]";
		const parts: string[] = [];
		for (const item of value) {
			const rendered = stringifyJson5Value(item, indentSize, currentIndent + indentSize) ?? "null";
			parts.push(rendered);
		}
		if (indentSize === 0) return `[${parts.join(",")}]`;
		const pad = " ".repeat(currentIndent + indentSize);
		const closePad = " ".repeat(currentIndent);
		return `[\n${parts.map(part => `${pad}${part}`).join(",\n")}\n${closePad}]`;
	}
	if (value !== null && typeof value === "object") {
		const entries: string[] = [];
		for (const key in value) {
			if (!Object.hasOwn(value, key)) continue;
			const rendered = stringifyJson5Value(Reflect.get(value, key), indentSize, currentIndent + indentSize);
			if (rendered === undefined) continue;
			const keyText = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
			entries.push(`${keyText}:${indentSize > 0 ? " " : ""}${rendered}`);
		}
		if (entries.length === 0) return "{}";
		if (indentSize === 0) return `{${entries.join(",")}}`;
		const pad = " ".repeat(currentIndent + indentSize);
		const closePad = " ".repeat(currentIndent);
		return `{\n${entries.map(entry => `${pad}${entry}`).join(",\n")}\n${closePad}}`;
	}
	return undefined;
}

function stringifyJson5(value: unknown, _replacer?: null, space?: string | number): string | undefined {
	let indentSize = 0;
	if (typeof space === "number") indentSize = Math.min(10, Math.max(0, Math.floor(space)));
	else if (typeof space === "string") indentSize = Math.min(10, space.length);
	return stringifyJson5Value(value, indentSize, 0);
}

/** Pure-JS JSON5 parser/stringifier used outside Bun. */
export const fallbackJSON5: {
	parse(text: string): unknown;
	stringify(value: unknown, replacer?: null, space?: string | number): string | undefined;
} = {
	parse: parseJson5Text,
	stringify: stringifyJson5,
};

function jsonlParseStrings(text: string): unknown[] {
	const values: unknown[] = [];
	const lines = text.split("\n");
	for (const rawLine of lines) {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (line.trim() === "") continue;
		try {
			values.push(JSON.parse(line));
		} catch (error) {
			if (values.length === 0) {
				throw new SyntaxError(`Failed to parse JSONL: ${error instanceof Error ? error.message : String(error)}`);
			}
			return values;
		}
	}
	return values;
}

function parseJsonlChunkString(input: string): JsonlChunkResult {
	const values: unknown[] = [];
	let offset = 0;
	const len = input.length;
	while (offset < len) {
		const newline = input.indexOf("\n", offset);
		if (newline < 0) {
			const trailing = input.slice(offset).replace(/\r$/, "");
			if (trailing.trim() === "") return { values, read: len, done: true, error: null };
			try {
				values.push(JSON.parse(trailing));
				return { values, read: len, done: true, error: null };
			} catch {
				return { values, read: offset, done: false, error: null };
			}
		}
		const line = input.slice(offset, newline).replace(/\r$/, "");
		if (line.trim() !== "") {
			try {
				values.push(JSON.parse(line));
			} catch (error) {
				return {
					values,
					read: offset,
					done: false,
					error: new SyntaxError(
						`Failed to parse JSONL: ${error instanceof Error ? error.message : String(error)}`,
					),
				};
			}
		}
		offset = newline + 1;
	}
	return { values, read: len, done: true, error: null };
}

function parseJsonlChunkBytes(input: Uint8Array): JsonlChunkResult {
	const values: unknown[] = [];
	let offset = 0;
	const len = input.length;
	while (offset < len) {
		let newline = -1;
		for (let i = offset; i < len; i++) {
			if (input[i] === 0x0a) {
				newline = i;
				break;
			}
		}
		if (newline < 0) {
			const trailingBytes = input.subarray(offset);
			const text = textDecoder.decode(trailingBytes).replace(/\r$/, "");
			if (text.trim() === "") return { values, read: len, done: true, error: null };
			try {
				values.push(JSON.parse(text));
				return { values, read: len, done: true, error: null };
			} catch {
				return { values, read: offset, done: false, error: null };
			}
		}
		const lineBytes = input.subarray(offset, newline);
		const line = textDecoder.decode(lineBytes).replace(/\r$/, "");
		if (line.trim() !== "") {
			try {
				values.push(JSON.parse(line));
			} catch (error) {
				return {
					values,
					read: offset,
					done: false,
					error: new SyntaxError(
						`Failed to parse JSONL: ${error instanceof Error ? error.message : String(error)}`,
					),
				};
			}
		}
		offset = newline + 1;
	}
	return { values, read: len, done: true, error: null };
}

function parseJsonlText(input: string | Uint8Array | ArrayBuffer): unknown[] {
	if (typeof input === "string") return jsonlParseStrings(input);
	return jsonlParseStrings(textDecoder.decode(input instanceof Uint8Array ? input : new Uint8Array(input)));
}

function parseJsonlChunk(input: string | Uint8Array | ArrayBuffer): JsonlChunkResult {
	if (typeof input === "string") return parseJsonlChunkString(input);
	return parseJsonlChunkBytes(input instanceof Uint8Array ? input : new Uint8Array(input));
}

/** Pure-JS JSONL parser used outside Bun. */
export const fallbackJSONL: JsonlParser = { parse: parseJsonlText, parseChunk: parseJsonlChunk };

// ── YAML ────────────────────────────────────────────────────────────────────

interface YamlLineInfo {
	indent: number;
	content: string;
}

function yamlLineInfo(raw: string): YamlLineInfo {
	let indent = 0;
	while (indent < raw.length && raw[indent] === " ") indent++;
	return { indent, content: raw.slice(indent) };
}

function yamlIsIgnorable(content: string): boolean {
	return content === "" || content.startsWith("#");
}

function yamlStripComment(text: string): string {
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (inDouble) {
			if (ch === "\\") i++;
			else if (ch === '"') inDouble = false;
			continue;
		}
		if (inSingle) {
			if (ch === "'") {
				if (text[i + 1] === "'") i++;
				else inSingle = false;
			}
			continue;
		}
		if (ch === '"') inDouble = true;
		else if (ch === "'") inSingle = true;
		else if (ch === "#" && (i === 0 || /\s/.test(text[i - 1]!))) return text.slice(0, i).trimEnd();
	}
	return text;
}

function yamlFindMappingColon(content: string): number {
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < content.length; i++) {
		const ch = content[i]!;
		if (inDouble) {
			if (ch === "\\") i++;
			else if (ch === '"') inDouble = false;
			continue;
		}
		if (inSingle) {
			if (ch === "'") {
				if (content[i + 1] === "'") i++;
				else inSingle = false;
			}
			continue;
		}
		if (ch === '"') inDouble = true;
		else if (ch === "'") inSingle = true;
		else if (ch === ":" && (i + 1 === content.length || content[i + 1] === " " || content[i + 1] === "\t")) return i;
	}
	return -1;
}

function yamlParseQuotedAt(text: string, start: number): { value: string; next: number } {
	const quote = text[start]!;
	let i = start + 1;
	let out = "";
	if (quote === "'") {
		while (i < text.length) {
			const ch = text[i]!;
			if (ch === "'") {
				if (text[i + 1] === "'") {
					out += "'";
					i += 2;
					continue;
				}
				return { value: out, next: i + 1 };
			}
			out += ch;
			i++;
		}
		throw new SyntaxError("Unterminated single-quoted YAML string");
	}
	while (i < text.length) {
		const ch = text[i]!;
		i++;
		if (ch === '"') return { value: out, next: i };
		if (ch !== "\\") {
			out += ch;
			continue;
		}
		const esc = text[i];
		if (esc === undefined) throw new SyntaxError("Unterminated escape in YAML string");
		i++;
		switch (esc) {
			case "0":
				out += "\0";
				break;
			case "a":
				out += "\x07";
				break;
			case "b":
				out += "\b";
				break;
			case "t":
			case "\t":
				out += "\t";
				break;
			case "n":
				out += "\n";
				break;
			case "v":
				out += "\v";
				break;
			case "f":
				out += "\f";
				break;
			case "r":
				out += "\r";
				break;
			case "e":
				out += "\x1b";
				break;
			case " ":
				out += " ";
				break;
			case '"':
				out += '"';
				break;
			case "/":
				out += "/";
				break;
			case "\\":
				out += "\\";
				break;
			case "N":
				out += "\u0085";
				break;
			case "_":
				out += "\u00a0";
				break;
			case "L":
				out += "\u2028";
				break;
			case "P":
				out += "\u2029";
				break;
			case "x":
			case "u":
			case "U": {
				const length = esc === "x" ? 2 : esc === "u" ? 4 : 8;
				const hex = text.slice(i, i + length);
				if (!new RegExp(`^[0-9a-fA-F]{${length}}$`).test(hex))
					throw new SyntaxError("Invalid unicode escape in YAML string");
				out += String.fromCodePoint(Number.parseInt(hex, 16));
				i += length;
				break;
			}
			case "\n":
				while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
				break;
			default:
				out += esc;
		}
	}
	throw new SyntaxError("Unterminated double-quoted YAML string");
}

function yamlParsePlainScalar(text: string): unknown {
	const value = text.trim();
	if (value === "" || value === "~" || value === "null" || value === "Null" || value === "NULL") return null;
	if (value === "true" || value === "True" || value === "TRUE") return true;
	if (value === "false" || value === "False" || value === "FALSE") return false;
	if (/^[-+]?\.(?:inf|Inf|INF)$/.test(value)) return value.startsWith("-") ? -Infinity : Infinity;
	if (/^\.(?:nan|NaN|NAN)$/.test(value)) return Number.NaN;
	if (/^[-+]?0x[0-9a-fA-F_]+$/.test(value)) {
		const negative = value.startsWith("-");
		const digits = value.replace(/^[-+]?0x/, "").replace(/_/g, "");
		const num = Number.parseInt(digits, 16);
		return negative ? -num : num;
	}
	if (/^[-+]?0o[0-7_]+$/.test(value)) {
		const negative = value.startsWith("-");
		const digits = value.replace(/^[-+]?0o/, "").replace(/_/g, "");
		const num = Number.parseInt(digits, 8);
		return negative ? -num : num;
	}
	if (/^[-+]?0b[01_]+$/.test(value)) {
		const negative = value.startsWith("-");
		const digits = value.replace(/^[-+]?0b/, "").replace(/_/g, "");
		const num = Number.parseInt(digits, 2);
		return negative ? -num : num;
	}
	if (/^[-+]?(?:0|[1-9][0-9_]*)$/.test(value)) {
		return Number(value.replace(/_/g, ""));
	}
	if (
		/^[-+]?(?:\d[\d_]*)?\.[\d_]+(?:[eE][-+]?\d+)?$/.test(value) ||
		/^[-+]?\d[\d_]*\.(?:[\d_]*)?(?:[eE][-+]?\d+)?$/.test(value) ||
		/^[-+]?\d[\d_]*[eE][-+]?\d+$/.test(value)
	) {
		return Number(value.replace(/_/g, ""));
	}
	return value;
}

interface YamlState {
	anchors: Map<string, unknown>;
}

function yamlParseFlow(text: string, state: YamlState): unknown {
	let i = 0;
	const skip = (): void => {
		while (i < text.length) {
			const ch = text[i]!;
			if (/\s/.test(ch)) {
				i++;
				continue;
			}
			if (ch === "#" && (i === 0 || /\s/.test(text[i - 1]!))) {
				while (i < text.length && text[i] !== "\n") i++;
				continue;
			}
			break;
		}
	};
	const parseValue = (): unknown => {
		skip();
		const ch = text[i];
		if (ch === undefined) throw new SyntaxError("Unexpected end of YAML flow value");
		if (ch === "[") {
			i++;
			const items: unknown[] = [];
			skip();
			if (text[i] === "]") {
				i++;
				return items;
			}
			while (true) {
				items.push(parseValue());
				skip();
				if (text[i] === ",") {
					i++;
					skip();
					if (text[i] === "]") {
						i++;
						return items;
					}
					continue;
				}
				if (text[i] === "]") {
					i++;
					return items;
				}
				throw new SyntaxError(`Expected ',' or ']' in YAML flow sequence at position ${i}`);
			}
		}
		if (ch === "{") {
			i++;
			const map: Record<string, unknown> = {};
			skip();
			if (text[i] === "}") {
				i++;
				return map;
			}
			while (true) {
				skip();
				let key: string;
				const keyStart = i;
				const first = text[i];
				if (first === '"' || first === "'") {
					const parsed = yamlParseQuotedAt(text, i);
					key = parsed.value;
					i = parsed.next;
				} else {
					while (i < text.length && text[i] !== ":" && text[i] !== "," && text[i] !== "}") i++;
					key = text.slice(keyStart, i).trim();
				}
				skip();
				if (text[i] !== ":") throw new SyntaxError(`Expected ':' in YAML flow mapping at position ${i}`);
				i++;
				const value = parseValue();
				assignSafe(map, key, value);
				skip();
				if (text[i] === ",") {
					i++;
					skip();
					if (text[i] === "}") {
						i++;
						return map;
					}
					continue;
				}
				if (text[i] === "}") {
					i++;
					return map;
				}
				throw new SyntaxError(`Expected ',' or '}' in YAML flow mapping at position ${i}`);
			}
		}
		if (ch === '"' || ch === "'") {
			const parsed = yamlParseQuotedAt(text, i);
			i = parsed.next;
			return parsed.value;
		}
		if (ch === "&") {
			let j = i + 1;
			while (j < text.length && !/[\s,[\]{}]/.test(text[j]!)) j++;
			const anchor = text.slice(i + 1, j);
			i = j;
			const value = parseValue();
			state.anchors.set(anchor, value);
			return value;
		}
		if (ch === "*") {
			let j = i + 1;
			while (j < text.length && !/[\s,[\]{}]/.test(text[j]!)) j++;
			const alias = text.slice(i + 1, j);
			i = j;
			if (!state.anchors.has(alias)) throw new SyntaxError(`Unknown YAML alias *${alias}`);
			return state.anchors.get(alias);
		}
		const start = i;
		while (i < text.length && text[i] !== "," && text[i] !== "]" && text[i] !== "}") i++;
		return yamlParsePlainScalar(text.slice(start, i));
	};
	const result = parseValue();
	skip();
	if (i !== text.length) throw new SyntaxError(`Unexpected trailing YAML flow content at position ${i}`);
	return result;
}

function yamlFlowBalance(text: string): number {
	let depth = 0;
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (inDouble) {
			if (ch === "\\") i++;
			else if (ch === '"') inDouble = false;
			continue;
		}
		if (inSingle) {
			if (ch === "'") {
				if (text[i + 1] === "'") i++;
				else inSingle = false;
			}
			continue;
		}
		if (ch === '"') inDouble = true;
		else if (ch === "'") inSingle = true;
		else if (ch === "[" || ch === "{") depth++;
		else if (ch === "]" || ch === "}") depth--;
	}
	return depth;
}

function yamlBlockScalarHeader(text: string): { style: "|" | ">"; chomp: "-" | "+" | ""; indent?: number } | undefined {
	const match = /^([|>])([+-]?)([1-9]?)\s*(?:#.*)?$/.exec(text) ?? /^([|>])([1-9]?)([+-]?)\s*(?:#.*)?$/.exec(text);
	if (!match) return undefined;
	const style = match[1] as "|" | ">";
	const second = match[2] ?? "";
	const third = match[3] ?? "";
	const chomp = second === "-" || second === "+" ? second : third === "-" || third === "+" ? third : "";
	const indentText = /^[1-9]$/.test(second) ? second : /^[1-9]$/.test(third) ? third : "";
	return { style, chomp, indent: indentText ? Number.parseInt(indentText, 10) : undefined };
}

class YamlBlockParser {
	#lines: string[];
	#index = 0;
	#anchors = new Map<string, unknown>();

	constructor(text: string) {
		this.#lines = text.replace(/\r\n?/g, "\n").split("\n");
	}

	#skipIgnorable(): void {
		while (this.#index < this.#lines.length) {
			const info = yamlLineInfo(this.#lines[this.#index]!);
			if (!yamlIsIgnorable(info.content)) break;
			this.#index++;
		}
	}

	#parseQuotedOrPlain(text: string): unknown {
		const trimmed = yamlStripComment(text).trim();
		if (trimmed === "") return null;
		if (trimmed.startsWith("*")) {
			const alias = trimmed.slice(1).trim();
			if (!this.#anchors.has(alias)) throw new SyntaxError(`Unknown YAML alias *${alias}`);
			return this.#anchors.get(alias);
		}
		if (trimmed.startsWith("&")) {
			const space = trimmed.search(/\s/);
			const anchor = space < 0 ? trimmed.slice(1) : trimmed.slice(1, space);
			const rest = space < 0 ? "" : trimmed.slice(space + 1).trim();
			const value = rest === "" ? null : this.#parseInline(rest, 0);
			this.#anchors.set(anchor, value);
			return value;
		}
		if (trimmed.startsWith("!!")) {
			const space = trimmed.search(/\s/);
			const tag = space < 0 ? trimmed : trimmed.slice(0, space);
			const rest = space < 0 ? "" : trimmed.slice(space + 1).trim();
			if (tag === "!!str") {
				if ((rest.startsWith('"') && rest.endsWith('"')) || (rest.startsWith("'") && rest.endsWith("'"))) {
					return yamlParseQuotedAt(rest, 0).value;
				}
				return rest;
			}
			return this.#parseQuotedOrPlain(rest);
		}
		if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
			const parsed = yamlParseQuotedAt(trimmed, 0);
			const trailing = trimmed.slice(parsed.next).trim();
			if (trailing !== "" && !trailing.startsWith("#"))
				throw new SyntaxError("Unexpected content after quoted YAML scalar");
			return parsed.value;
		}
		if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
			return yamlParseFlow(trimmed, { anchors: this.#anchors });
		}
		return yamlParsePlainScalar(trimmed);
	}

	#parseInline(text: string, parentIndent: number): unknown {
		let combined = yamlStripComment(text).trim();
		const startsFlow = combined.startsWith("[") || combined.startsWith("{");
		while (startsFlow && yamlFlowBalance(combined) > 0) {
			if (this.#index >= this.#lines.length) throw new SyntaxError("Unterminated YAML flow collection");
			const next = yamlLineInfo(this.#lines[this.#index]!);
			this.#index++;
			combined += ` ${yamlStripComment(next.content).trim()}`;
		}
		if (combined.startsWith("&")) {
			const space = combined.search(/\s/);
			const anchor = space < 0 ? combined.slice(1) : combined.slice(1, space);
			const rest = space < 0 ? "" : combined.slice(space + 1).trim();
			const value = rest === "" ? null : this.#parseInline(rest, parentIndent);
			this.#anchors.set(anchor, value);
			return value;
		}
		if (startsFlow) return yamlParseFlow(combined, { anchors: this.#anchors });
		if (combined.startsWith("*")) {
			const alias = combined.slice(1).trim();
			if (!this.#anchors.has(alias)) throw new SyntaxError(`Unknown YAML alias *${alias}`);
			return this.#anchors.get(alias);
		}
		if (combined.startsWith('"') || combined.startsWith("'")) {
			const parsed = yamlParseQuotedAt(combined, 0);
			const trailing = combined.slice(parsed.next).trim();
			if (trailing !== "" && !trailing.startsWith("#"))
				throw new SyntaxError("Unexpected content after quoted YAML scalar");
			return parsed.value;
		}
		if (combined.startsWith("!!")) {
			const space = combined.search(/\s/);
			const tag = space < 0 ? combined : combined.slice(0, space);
			const rest = space < 0 ? "" : combined.slice(space + 1).trim();
			if (tag === "!!str") return rest.replace(/^["']|["']$/g, "");
			return this.#parseQuotedOrPlain(rest);
		}
		return yamlParsePlainScalar(combined);
	}

	#parseBlockScalar(header: string, parentIndent: number): string {
		const info = yamlBlockScalarHeader(header);
		if (!info) throw new SyntaxError(`Invalid YAML block scalar header: ${header}`);
		const collected: string[] = [];
		let contentIndent = info.indent !== undefined ? parentIndent + info.indent : -1;
		while (this.#index < this.#lines.length) {
			const raw = this.#lines[this.#index]!;
			if (raw.trim() === "") {
				collected.push("");
				this.#index++;
				continue;
			}
			const lineInfo = yamlLineInfo(raw);
			if (contentIndent < 0) {
				if (lineInfo.indent <= parentIndent) break;
				contentIndent = lineInfo.indent;
			}
			if (lineInfo.indent < contentIndent) break;
			collected.push(raw.slice(contentIndent));
			this.#index++;
		}
		// Drop trailing blank lines that were followed by dedented content when chomping later.
		let content: string;
		if (info.style === "|") {
			content = collected.join("\n");
		} else {
			let folded = "";
			let pendingBlank = 0;
			let hasContent = false;
			for (const line of collected) {
				if (line === "") {
					pendingBlank++;
					continue;
				}
				if (hasContent) {
					if (pendingBlank > 0) folded += "\n".repeat(pendingBlank);
					else folded += " ";
				}
				folded += line;
				hasContent = true;
				pendingBlank = 0;
			}
			content = folded;
		}
		const stripped = content.replace(/\n+$/, "");
		if (info.chomp === "-") return stripped;
		if (info.chomp === "+") return collected.length > 0 ? `${content}\n` : "";
		return stripped === "" ? "" : `${stripped}\n`;
	}

	#assignKey(target: Record<string, unknown>, key: string, value: unknown): void {
		if (key === "<<") {
			const sources = Array.isArray(value) ? value : [value];
			for (const source of sources) {
				if (source && typeof source === "object") {
					for (const sourceKey in source) {
						if (Object.hasOwn(source, sourceKey) && !Object.hasOwn(target, sourceKey)) {
							assignSafe(target, sourceKey, Reflect.get(source, sourceKey));
						}
					}
				}
			}
			return;
		}
		assignSafe(target, key, value);
	}

	#parseNestedValue(indent: number): unknown {
		this.#skipIgnorable();
		const nextLine = this.#index < this.#lines.length ? yamlLineInfo(this.#lines[this.#index]!) : undefined;
		if (nextLine && nextLine.indent > indent) return this.#parseNode(nextLine.indent);
		if (nextLine && nextLine.indent === indent && (nextLine.content === "-" || nextLine.content.startsWith("- "))) {
			return this.#parseSequence(indent);
		}
		return null;
	}

	#parseEntryContent(target: Record<string, unknown>, content: string, keyIndent: number): void {
		const colon = yamlFindMappingColon(content);
		if (colon < 0) throw new SyntaxError(`Invalid YAML mapping entry: ${content}`);
		const rawKey = content.slice(0, colon).trim();
		let key: string;
		if (rawKey.startsWith('"') || rawKey.startsWith("'")) {
			key = yamlParseQuotedAt(rawKey, 0).value;
		} else {
			key = rawKey;
		}
		const rawRest = content.slice(colon + 1).trim();
		const rest = yamlStripComment(rawRest).trim();
		const anchorOnly = /^&([^\s#]+)\s*$/.exec(rest);
		if (rest === "" || anchorOnly) {
			const value = this.#parseNestedValue(keyIndent);
			if (anchorOnly) this.#anchors.set(anchorOnly[1]!, value);
			this.#assignKey(target, key, value);
			return;
		}
		const scalarHeader = yamlBlockScalarHeader(rest);
		if (scalarHeader) {
			const value = this.#parseBlockScalar(rest, keyIndent);
			this.#assignKey(target, key, value);
			return;
		}
		const value = this.#parseInline(rawRest, keyIndent);
		this.#assignKey(target, key, value);
	}

	#parseMapping(indent: number): Record<string, unknown> {
		const result: Record<string, unknown> = {};
		while (true) {
			this.#skipIgnorable();
			if (this.#index >= this.#lines.length) break;
			const info = yamlLineInfo(this.#lines[this.#index]!);
			if (info.indent !== indent) break;
			if (info.content === "-" || info.content.startsWith("- ")) break;
			if (yamlFindMappingColon(info.content) < 0) break;
			this.#index++;
			this.#parseEntryContent(result, info.content, indent);
		}
		return result;
	}

	#parseMappingWithFirst(firstContent: string, firstIndent: number, parentIndent: number): Record<string, unknown> {
		const result: Record<string, unknown> = {};
		this.#parseEntryContent(result, firstContent, firstIndent);
		while (true) {
			this.#skipIgnorable();
			if (this.#index >= this.#lines.length) break;
			const info = yamlLineInfo(this.#lines[this.#index]!);
			if (info.indent <= parentIndent || info.indent < firstIndent) break;
			if (info.content === "-" || info.content.startsWith("- ")) break;
			if (yamlFindMappingColon(info.content) < 0) break;
			this.#index++;
			this.#parseEntryContent(result, info.content, info.indent);
		}
		return result;
	}

	#parseSequence(indent: number): unknown[] {
		const result: unknown[] = [];
		while (true) {
			this.#skipIgnorable();
			if (this.#index >= this.#lines.length) break;
			const info = yamlLineInfo(this.#lines[this.#index]!);
			if (info.indent !== indent) break;
			const content = info.content;
			if (!(content === "-" || content.startsWith("- "))) break;
			this.#index++;
			const afterDash = content.slice(1);
			const spacesAfter = /^[ \t]*/.exec(afterDash)?.[0].length ?? 0;
			const rest = afterDash.slice(spacesAfter);
			const itemIndent = indent + 1 + spacesAfter;
			if (rest.trim() === "" || rest.trim().startsWith("#")) {
				this.#skipIgnorable();
				if (this.#index < this.#lines.length) {
					const nextLine = yamlLineInfo(this.#lines[this.#index]!);
					if (nextLine.indent > indent) {
						result.push(this.#parseNode(nextLine.indent));
						continue;
					}
				}
				result.push(null);
				continue;
			}
			const restClean = yamlStripComment(rest).trim();
			const scalarHeader = yamlBlockScalarHeader(restClean);
			if (scalarHeader) {
				result.push(this.#parseBlockScalar(restClean, indent));
				continue;
			}
			if (yamlFindMappingColon(rest) >= 0) {
				result.push(this.#parseMappingWithFirst(rest, itemIndent, indent));
				continue;
			}
			result.push(this.#parseInline(rest, indent));
		}
		return result;
	}

	#parseNode(indent: number): unknown {
		this.#skipIgnorable();
		if (this.#index >= this.#lines.length) return null;
		const info = yamlLineInfo(this.#lines[this.#index]!);
		if (info.indent < indent) return null;
		const effectiveIndent = info.indent;
		const content = info.content;
		if (content === "-" || content.startsWith("- ")) return this.#parseSequence(effectiveIndent);
		if (yamlFindMappingColon(content) >= 0) return this.#parseMapping(effectiveIndent);
		this.#index++;
		return this.#parseInline(content, effectiveIndent);
	}

	parse(): unknown {
		this.#skipIgnorable();
		if (this.#index >= this.#lines.length) return null;
		return this.#parseNode(0);
	}
}

function splitYamlDocuments(text: string): string[] {
	const normalized = text.replace(/\r\n?/g, "\n");
	const lines = normalized.split("\n");
	const documents: string[] = [];
	let current: string[] = [];
	let started = false;
	let hasContent = false;
	for (const line of lines) {
		const trimmed = line.trim();
		if (trimmed === "---") {
			if (hasContent || started) {
				documents.push(current.join("\n"));
				current = [];
			}
			started = true;
			hasContent = false;
			continue;
		}
		if (trimmed === "...") {
			if (hasContent || current.length > 0) documents.push(current.join("\n"));
			current = [];
			started = false;
			hasContent = false;
			continue;
		}
		if (!started && trimmed.startsWith("%")) continue;
		current.push(line);
		if (trimmed !== "" && !trimmed.startsWith("#")) hasContent = true;
	}
	if (hasContent || current.some(line => line.trim() !== "")) documents.push(current.join("\n"));
	return documents;
}

function parseYamlText(text: string): unknown {
	const documents = splitYamlDocuments(text);
	if (documents.length === 0) return null;
	const values = documents.map(doc => new YamlBlockParser(doc).parse());
	return values.length === 1 ? values[0] : values;
}

function yamlNeedsQuote(text: string): boolean {
	if (text === "") return true;
	if (/^\s|\s$/.test(text)) return true;
	if (/^(?:~|null|true|false|yes|no|on|off|y|n)$/i.test(text)) return true;
	if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(text)) return true;
	if (/^[-+]?\.(?:inf|nan)$/i.test(text)) return true;
	if (/^0[xob]/i.test(text)) return true;
	if (/[:#[\]{},&*!|>'"%@`]/.test(text)) return true;
	if (text.includes("\n") || text.includes("\r") || text.includes("\t")) return true;
	if (/^[-?:]/.test(text)) return true;
	return false;
}

function yamlScalarText(value: unknown): string {
	if (value === null || value === undefined) return "null";
	if (typeof value === "string") return yamlNeedsQuote(value) ? JSON.stringify(value) : value;
	if (typeof value === "boolean") return String(value);
	if (typeof value === "number") {
		if (Number.isNaN(value)) return ".nan";
		if (value === Infinity) return ".inf";
		if (value === -Infinity) return "-.inf";
		return String(value);
	}
	if (typeof value === "bigint") return String(value);
	if (value instanceof Date) {
		const iso = value.toISOString();
		return yamlNeedsQuote(iso) ? JSON.stringify(iso) : iso;
	}
	return JSON.stringify(String(value));
}

function yamlIsContainer(value: unknown): value is Record<string, unknown> | unknown[] {
	return value !== null && typeof value === "object" && !(value instanceof Date);
}

function yamlEmit(value: unknown, indent: number, seen: WeakSet<object>): string[] {
	const pad = " ".repeat(indent);
	if (!yamlIsContainer(value)) return [`${pad}${yamlScalarText(value)}`];
	if (seen.has(value)) throw new TypeError("Converting circular structure to YAML");
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			if (value.length === 0) return [`${pad}[]`];
			const lines: string[] = [];
			for (const item of value) {
				if (!yamlIsContainer(item)) {
					lines.push(`${pad}- ${yamlScalarText(item)}`);
					continue;
				}
				if (Array.isArray(item) && item.length === 0) {
					lines.push(`${pad}- []`);
					continue;
				}
				if (!Array.isArray(item) && Object.keys(item).length === 0) {
					lines.push(`${pad}- {}`);
					continue;
				}
				if (Array.isArray(item)) {
					lines.push(`${pad}-`);
					lines.push(...yamlEmit(item, indent + 2, seen));
					continue;
				}
				const nested = yamlEmit(item, indent + 2, seen);
				if (nested.length === 0) {
					lines.push(`${pad}- {}`);
					continue;
				}
				const first = nested[0]!;
				const firstContent = first.slice(indent + 2);
				lines.push(`${pad}- ${firstContent}`);
				for (let i = 1; i < nested.length; i++) lines.push(nested[i]!);
			}
			return lines;
		}
		const object = value as Record<string, unknown>;
		const keys: string[] = [];
		for (const key in object) {
			if (Object.hasOwn(object, key)) keys.push(key);
		}
		if (keys.length === 0) return [`${pad}{}`];
		const lines: string[] = [];
		for (const key of keys) {
			const keyText = yamlNeedsQuote(key) ? JSON.stringify(key) : key;
			const entry = Reflect.get(object, key);
			if (!yamlIsContainer(entry)) {
				lines.push(`${pad}${keyText}: ${yamlScalarText(entry)}`);
				continue;
			}
			if (Array.isArray(entry) && entry.length === 0) {
				lines.push(`${pad}${keyText}: []`);
				continue;
			}
			if (!Array.isArray(entry) && Object.keys(entry).length === 0) {
				lines.push(`${pad}${keyText}: {}`);
				continue;
			}
			lines.push(`${pad}${keyText}:`);
			lines.push(...yamlEmit(entry, indent + 2, seen));
		}
		return lines;
	} finally {
		seen.delete(value);
	}
}

function stringifyYaml(value: unknown, _replacer?: null, _space?: string | number): string {
	const lines = yamlEmit(value, 0, new WeakSet<object>());
	return lines.join("\n");
}

/** Pure-JS YAML parser/stringifier used outside Bun. */
export const fallbackYAML: {
	parse(text: string): unknown;
	stringify(value: unknown, replacer?: null, space?: string | number): string;
} = {
	parse: parseYamlText,
	stringify: stringifyYaml,
};

// ── TOML ────────────────────────────────────────────────────────────────────

class TomlParser {
	#text: string;
	#index = 0;
	#root: Record<string, unknown> = {};
	#current: Record<string, unknown> = this.#root;

	constructor(text: string) {
		this.#text = text;
	}

	#skipWhitespace(includeNewlines: boolean): void {
		while (this.#index < this.#text.length) {
			const ch = this.#text[this.#index]!;
			if (ch === " " || ch === "\t" || (includeNewlines && (ch === "\n" || ch === "\r"))) {
				this.#index++;
				continue;
			}
			if (ch === "#") {
				while (this.#index < this.#text.length && this.#text[this.#index] !== "\n") this.#index++;
				continue;
			}
			break;
		}
	}

	#peek(): string | undefined {
		return this.#text[this.#index];
	}

	#parseBasicString(multiline: boolean): string {
		if (this.#text.startsWith('"""', this.#index)) this.#index += 3;
		else this.#index++;
		if (multiline && this.#text[this.#index] === "\r" && this.#text[this.#index + 1] === "\n") this.#index += 2;
		else if (multiline && this.#text[this.#index] === "\n") this.#index++;
		let out = "";
		while (this.#index < this.#text.length) {
			if (multiline && this.#text.startsWith('"""', this.#index)) {
				this.#index += 3;
				return out;
			}
			const ch = this.#text[this.#index]!;
			if (!multiline && ch === '"') {
				this.#index++;
				return out;
			}
			if (ch === "\n" && !multiline) throw new SyntaxError("Unterminated TOML basic string");
			this.#index++;
			if (ch !== "\\") {
				out += ch;
				continue;
			}
			const esc = this.#text[this.#index];
			if (esc === undefined) throw new SyntaxError("Unterminated TOML escape");
			if (multiline && (esc === "\n" || esc === "\r" || esc === " " || esc === "\t")) {
				while (this.#index < this.#text.length && /[\s]/.test(this.#text[this.#index]!)) this.#index++;
				continue;
			}
			this.#index++;
			switch (esc) {
				case "b":
					out += "\b";
					break;
				case "t":
					out += "\t";
					break;
				case "n":
					out += "\n";
					break;
				case "f":
					out += "\f";
					break;
				case "r":
					out += "\r";
					break;
				case '"':
					out += '"';
					break;
				case "\\":
					out += "\\";
					break;
				case "u":
				case "U": {
					const length = esc === "u" ? 4 : 8;
					const hex = this.#text.slice(this.#index, this.#index + length);
					if (!new RegExp(`^[0-9a-fA-F]{${length}}$`).test(hex))
						throw new SyntaxError("Invalid unicode escape in TOML string");
					out += String.fromCodePoint(Number.parseInt(hex, 16));
					this.#index += length;
					break;
				}
				default:
					throw new SyntaxError(`Invalid escape sequence \\${esc} in TOML string`);
			}
		}
		throw new SyntaxError("Unterminated TOML basic string");
	}

	#parseLiteralString(multiline: boolean): string {
		if (this.#text.startsWith("'''", this.#index)) this.#index += 3;
		else this.#index++;
		if (multiline && this.#text[this.#index] === "\r" && this.#text[this.#index + 1] === "\n") this.#index += 2;
		else if (multiline && this.#text[this.#index] === "\n") this.#index++;
		const delimiter = multiline ? "'''" : "'";
		const start = this.#index;
		const end = this.#text.indexOf(delimiter, this.#index);
		if (end < 0) throw new SyntaxError("Unterminated TOML literal string");
		this.#index = end + delimiter.length;
		return this.#text.slice(start, end);
	}

	#parseKeySegment(): string {
		this.#skipWhitespace(false);
		const ch = this.#peek();
		if (ch === '"') return this.#parseBasicString(false);
		if (ch === "'") return this.#parseLiteralString(false);
		const match = /^[A-Za-z0-9_-]+/.exec(this.#text.slice(this.#index));
		if (!match) throw new SyntaxError(`Invalid TOML key at position ${this.#index}`);
		this.#index += match[0].length;
		return match[0];
	}

	#parseKeyPath(stopAtEquals: boolean): string[] {
		const parts: string[] = [];
		while (true) {
			this.#skipWhitespace(false);
			parts.push(this.#parseKeySegment());
			this.#skipWhitespace(false);
			const ch = this.#peek();
			if (ch === ".") {
				this.#index++;
				continue;
			}
			if (stopAtEquals && ch === "=") {
				this.#index++;
				break;
			}
			break;
		}
		return parts;
	}

	#parseDateTimeOrNumberToken(): unknown {
		const rest = this.#text.slice(this.#index);
		const dateMatch =
			/^(?:\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)/.exec(
				rest,
			);
		if (dateMatch) {
			this.#index += dateMatch[0].length;
			return dateMatch[0];
		}
		let end = this.#index;
		while (end < this.#text.length && !/[\s,\]}#]/.test(this.#text[end]!)) end++;
		const token = this.#text.slice(this.#index, end);
		this.#index = end;
		if (token === "true") return true;
		if (token === "false") return false;
		const cleaned = token.replace(/_/g, "");
		if (/^[+-]?inf$/.test(cleaned.toLowerCase())) return cleaned.startsWith("-") ? -Infinity : Infinity;
		if (/^[+-]?nan$/.test(cleaned.toLowerCase())) return Number.NaN;
		const negative = cleaned.startsWith("-");
		const unsigned = cleaned.replace(/^[+-]/, "");
		if (/^0x[0-9a-fA-F]+$/.test(unsigned)) {
			const num = Number.parseInt(unsigned.slice(2), 16);
			return negative ? -num : num;
		}
		if (/^0o[0-7]+$/.test(unsigned)) {
			const num = Number.parseInt(unsigned.slice(2), 8);
			return negative ? -num : num;
		}
		if (/^0b[01]+$/.test(unsigned)) {
			const num = Number.parseInt(unsigned.slice(2), 2);
			return negative ? -num : num;
		}
		if (/^[+-]?(?:\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(cleaned)) return Number(cleaned);
		return token;
	}

	#parseValue(): unknown {
		this.#skipWhitespace(false);
		const ch = this.#peek();
		if (ch === undefined) throw new SyntaxError("Unexpected end of TOML value");
		if (ch === '"') return this.#parseBasicString(this.#text.startsWith('"""', this.#index));
		if (ch === "'") return this.#parseLiteralString(this.#text.startsWith("'''", this.#index));
		if (ch === "[") {
			this.#index++;
			const items: unknown[] = [];
			while (true) {
				this.#skipWhitespace(true);
				if (this.#peek() === "]") {
					this.#index++;
					return items;
				}
				items.push(this.#parseValue());
				this.#skipWhitespace(true);
				if (this.#peek() === ",") {
					this.#index++;
					continue;
				}
				if (this.#peek() === "]") {
					this.#index++;
					return items;
				}
				throw new SyntaxError(`Expected ',' or ']' in TOML array at position ${this.#index}`);
			}
		}
		if (ch === "{") {
			this.#index++;
			const table: Record<string, unknown> = {};
			while (true) {
				this.#skipWhitespace(false);
				if (this.#peek() === "}") {
					this.#index++;
					return table;
				}
				const path = this.#parseKeyPath(true);
				const value = this.#parseValue();
				this.#assignPath(table, path, value);
				this.#skipWhitespace(false);
				if (this.#peek() === ",") {
					this.#index++;
					continue;
				}
				if (this.#peek() === "}") {
					this.#index++;
					return table;
				}
				throw new SyntaxError(`Expected ',' or '}' in TOML inline table at position ${this.#index}`);
			}
		}
		return this.#parseDateTimeOrNumberToken();
	}

	#assignPath(target: Record<string, unknown>, path: string[], value: unknown): void {
		let current = target;
		for (let i = 0; i < path.length - 1; i++) {
			const part = path[i]!;
			let next = current[part];
			if (Array.isArray(next)) next = next[next.length - 1];
			if (next === null || typeof next !== "object") {
				next = {};
				assignSafe(current, part, next);
			}
			current = next as Record<string, unknown>;
		}
		assignSafe(current, path[path.length - 1]!, value);
	}

	#resolveTableContainer(path: string[], arrayOfTables: boolean): Record<string, unknown> {
		let current: Record<string, unknown> = this.#root;
		for (let i = 0; i < path.length; i++) {
			const part = path[i]!;
			const isLast = i === path.length - 1;
			let next = current[part];
			if (isLast && arrayOfTables) {
				let list: Record<string, unknown>[];
				if (Array.isArray(next)) list = next as Record<string, unknown>[];
				else {
					list = [];
					assignSafe(current, part, list);
				}
				const item: Record<string, unknown> = {};
				list.push(item);
				return item;
			}
			if (Array.isArray(next)) {
				const last = next[next.length - 1];
				if (last === null || typeof last !== "object") throw new SyntaxError(`Invalid TOML table path at ${part}`);
				current = last as Record<string, unknown>;
				continue;
			}
			if (next === null || typeof next !== "object") {
				next = {};
				assignSafe(current, part, next);
			}
			current = next as Record<string, unknown>;
		}
		return current;
	}

	parse(): Record<string, unknown> {
		while (true) {
			this.#skipWhitespace(true);
			if (this.#index >= this.#text.length) return this.#root;
			const ch = this.#peek();
			if (ch === "[") {
				const arrayOfTables = this.#text[this.#index + 1] === "[";
				this.#index += arrayOfTables ? 2 : 1;
				const path = this.#parseKeyPath(false);
				this.#skipWhitespace(false);
				const closing = arrayOfTables ? "]]" : "]";
				if (!this.#text.startsWith(closing, this.#index))
					throw new SyntaxError(`Expected '${closing}' in TOML table header`);
				this.#index += closing.length;
				while (this.#index < this.#text.length && this.#text[this.#index] !== "\n") {
					if (this.#peek() === "#") {
						while (this.#index < this.#text.length && this.#text[this.#index] !== "\n") this.#index++;
						break;
					}
					if (this.#peek() !== "\r" && this.#peek() !== " ")
						throw new SyntaxError("Unexpected trailing content after TOML table header");
					this.#index++;
				}
				this.#current = this.#resolveTableContainer(path, arrayOfTables);
				continue;
			}
			const path = this.#parseKeyPath(true);
			const value = this.#parseValue();
			this.#assignPath(this.#current, path, value);
			this.#skipWhitespace(false);
			if (this.#peek() === "#") {
				while (this.#index < this.#text.length && this.#text[this.#index] !== "\n") this.#index++;
			}
			if (this.#index < this.#text.length && this.#peek() !== "\n" && this.#peek() !== "\r") {
				throw new SyntaxError(`Unexpected trailing content after TOML value at position ${this.#index}`);
			}
		}
	}
}

function parseTomlText(text: string): Record<string, unknown> {
	return new TomlParser(text).parse();
}

/** Pure-JS TOML parser used outside Bun. */
export const fallbackTOML: { parse(text: string): Record<string, unknown> } = { parse: parseTomlText };

// ── XML ─────────────────────────────────────────────────────────────────────

function decodeXmlEntities(text: string): string {
	if (!text.includes("&")) return text;
	return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]*);/g, (entity, body: string) => {
		if (body.startsWith("#x") || body.startsWith("#X"))
			return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
		if (body.startsWith("#")) return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
		switch (body) {
			case "amp":
				return "&";
			case "lt":
				return "<";
			case "gt":
				return ">";
			case "quot":
				return '"';
			case "apos":
				return "'";
			default:
				return entity;
		}
	});
}

class XmlParser {
	#text: string;
	#index = 0;

	constructor(text: string) {
		this.#text = text;
	}

	#startsWith(token: string): boolean {
		return this.#text.startsWith(token, this.#index);
	}

	#skipWhitespace(): void {
		while (this.#index < this.#text.length && /\s/.test(this.#text[this.#index]!)) this.#index++;
	}

	#readName(): string {
		const start = this.#index;
		while (this.#index < this.#text.length && !/[\s/>=]/.test(this.#text[this.#index]!)) this.#index++;
		if (this.#index === start) throw new SyntaxError(`Expected XML name at position ${this.#index}`);
		return this.#text.slice(start, this.#index);
	}

	#skipComment(): void {
		const end = this.#text.indexOf("-->", this.#index + 4);
		if (end < 0) throw new SyntaxError("Unterminated XML comment");
		this.#index = end + 3;
	}

	#skipProcessingInstruction(): void {
		const end = this.#text.indexOf("?>", this.#index + 2);
		if (end < 0) throw new SyntaxError("Unterminated XML processing instruction");
		this.#index = end + 2;
	}

	#skipDoctype(): void {
		let depth = 0;
		this.#index += 2;
		while (this.#index < this.#text.length) {
			const ch = this.#text[this.#index]!;
			if (ch === "[") depth++;
			else if (ch === "]") depth--;
			else if (ch === ">" && depth <= 0) {
				this.#index++;
				return;
			}
			this.#index++;
		}
		throw new SyntaxError("Unterminated XML doctype");
	}

	#skipProlog(): void {
		while (this.#index < this.#text.length) {
			this.#skipWhitespace();
			if (this.#startsWith("<?")) this.#skipProcessingInstruction();
			else if (this.#startsWith("<!--")) this.#skipComment();
			else if (this.#startsWith("<!DOCTYPE") || this.#startsWith("<!doctype")) this.#skipDoctype();
			else break;
		}
	}

	#parseElement(): XmlNode {
		if (this.#text[this.#index] !== "<") throw new SyntaxError(`Expected '<' at position ${this.#index}`);
		this.#index++;
		const name = this.#readName();
		const attributes: Record<string, string> = {};
		let selfClosing = false;
		while (this.#index < this.#text.length) {
			this.#skipWhitespace();
			if (this.#startsWith("/>")) {
				this.#index += 2;
				selfClosing = true;
				break;
			}
			if (this.#text[this.#index] === ">") {
				this.#index++;
				break;
			}
			const attributeName = this.#readName();
			this.#skipWhitespace();
			if (this.#text[this.#index] !== "=")
				throw new SyntaxError(`Expected '=' after XML attribute ${attributeName}`);
			this.#index++;
			this.#skipWhitespace();
			const quote = this.#text[this.#index];
			if (quote !== '"' && quote !== "'") throw new SyntaxError("Expected quote for XML attribute value");
			this.#index++;
			const valueStart = this.#index;
			const valueEnd = this.#text.indexOf(quote, valueStart);
			if (valueEnd < 0) throw new SyntaxError("Unterminated XML attribute value");
			const rawValue = this.#text.slice(valueStart, valueEnd);
			attributes[attributeName] = decodeXmlEntities(rawValue);
			this.#index = valueEnd + 1;
		}
		const children: Array<string | XmlNode> = [];
		if (selfClosing) return { name, attributes, children };
		while (this.#index < this.#text.length) {
			if (this.#text[this.#index] === "<") {
				if (this.#startsWith("</")) {
					this.#index += 2;
					const closingName = this.#readName();
					this.#skipWhitespace();
					if (this.#text[this.#index] !== ">")
						throw new SyntaxError(`Expected '>' closing XML element ${closingName}`);
					this.#index++;
					if (closingName !== name)
						throw new SyntaxError(`Mismatched XML closing tag </${closingName}> for <${name}>`);
					return { name, attributes, children };
				}
				if (this.#startsWith("<!--")) {
					this.#skipComment();
					continue;
				}
				if (this.#startsWith("<![CDATA[")) {
					const end = this.#text.indexOf("]]>", this.#index + 9);
					if (end < 0) throw new SyntaxError("Unterminated XML CDATA section");
					const cdata = this.#text.slice(this.#index + 9, end);
					if (cdata.length > 0) children.push(cdata);
					this.#index = end + 3;
					continue;
				}
				if (this.#startsWith("<?")) {
					this.#skipProcessingInstruction();
					continue;
				}
				if (this.#startsWith("<!")) {
					this.#skipDoctype();
					continue;
				}
				children.push(this.#parseElement());
				continue;
			}
			const textStart = this.#index;
			const nextTag = this.#text.indexOf("<", this.#index);
			this.#index = nextTag < 0 ? this.#text.length : nextTag;
			const rawText = this.#text.slice(textStart, this.#index);
			if (rawText.length > 0) children.push(decodeXmlEntities(rawText));
		}
		throw new SyntaxError(`Unclosed XML element <${name}>`);
	}

	parseDocument(): XmlNode {
		this.#skipProlog();
		if (this.#index >= this.#text.length) throw new SyntaxError("XML document has no root element");
		const root = this.#parseElement();
		this.#skipProlog();
		if (this.#index < this.#text.length) {
			throw new SyntaxError(`Unexpected trailing XML content at position ${this.#index}`);
		}
		return root;
	}
}

function compactXmlElement(node: XmlNode): unknown {
	let text = "";
	const elementChildren: XmlNode[] = [];
	for (const child of node.children) {
		if (typeof child === "string") {
			if (child.trim() !== "") text += child;
		} else {
			elementChildren.push(child);
		}
	}
	const attributeKeys: string[] = [];
	for (const key in node.attributes) {
		if (Object.hasOwn(node.attributes, key)) attributeKeys.push(key);
	}
	if (attributeKeys.length === 0 && elementChildren.length === 0) {
		return text;
	}
	const result: Record<string, unknown> = {};
	for (const key of attributeKeys) {
		result[`@${key}`] = node.attributes[key];
	}
	if (text !== "") result["#text"] = text;
	for (const child of elementChildren) {
		const value = compactXmlElement(child);
		if (Object.hasOwn(result, child.name)) {
			const existing = result[child.name];
			if (Array.isArray(existing)) existing.push(value);
			else result[child.name] = [existing, value];
		} else {
			result[child.name] = value;
		}
	}
	return result;
}

function parseXmlText(input: string | Uint8Array | ArrayBuffer, options?: XmlParseOptions): unknown {
	let text: string;
	if (typeof input === "string") text = input;
	else {
		const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
		if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe)
			text = new TextDecoder("utf-16le").decode(bytes.subarray(2));
		else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff)
			text = new TextDecoder("utf-16be").decode(bytes.subarray(2));
		else text = textDecoder.decode(bytes);
	}
	if (text.startsWith("\uFEFF")) text = text.slice(1);
	const root = new XmlParser(text).parseDocument();
	if (options?.compact === false) return root;
	return { [root.name]: compactXmlElement(root) };
}

/** Pure-JS XML parser used outside Bun. */
export const fallbackXML: { parse(input: string | Uint8Array | ArrayBuffer, options?: XmlParseOptions): unknown } = {
	parse: parseXmlText,
};

// ── Runtime selection ───────────────────────────────────────────────────────

const rawBun = getRawBun();

function pickNamespace<T>(name: string, requiredMethod: string, fallback: T): T {
	const candidate: unknown = rawBun?.[name];
	if (candidate !== null && (typeof candidate === "object" || typeof candidate === "function")) {
		const method: unknown = Reflect.get(candidate, requiredMethod);
		if (typeof method === "function") return candidate as T;
	}
	return fallback;
}

/** JSONL parser delegating to `Bun.JSONL` on Bun. */
export const JSONL: JsonlParser = pickNamespace<JsonlParser>("JSONL", "parse", fallbackJSONL);

/** JSON5 parser/stringifier delegating to `Bun.JSON5` on Bun. */
export const JSON5: {
	parse(text: string): unknown;
	stringify(value: unknown, replacer?: null, space?: string | number): string | undefined;
} = pickNamespace("JSON5", "parse", fallbackJSON5);

/** JSONC parser delegating to `Bun.JSONC` on Bun. */
export const JSONC: { parse(text: string): unknown } = pickNamespace("JSONC", "parse", fallbackJSONC);

/** YAML parser/stringifier delegating to `Bun.YAML` on Bun. */
export const YAML: {
	parse(text: string): unknown;
	stringify(value: unknown, replacer?: null, space?: string | number): string;
} = pickNamespace("YAML", "parse", fallbackYAML);

/** TOML parser delegating to `Bun.TOML` on Bun. */
export const TOML: { parse(text: string): Record<string, unknown> } = pickNamespace("TOML", "parse", fallbackTOML);

/** XML parser delegating to `Bun.XML` on Bun. */
export const XML: { parse(input: string | Uint8Array | ArrayBuffer, options?: XmlParseOptions): unknown } =
	pickNamespace("XML", "parse", fallbackXML);
