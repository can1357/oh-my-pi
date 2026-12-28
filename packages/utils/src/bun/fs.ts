/**
 * File-system helpers with Bun fast paths, a lazy `node:fs` wrapper on Node, and injectable browser VFS support.
 * No static `bun*` or `node:*` imports are used so browsers and Node can bundle this module.
 */
import { getRawBun, isBrowser, isNode, loadBuiltinSync, UnsupportedRuntimeError } from "./detect";
import type {
	BrowserFileSystemAdapter,
	BrowserFileSystemStat,
	BunFile,
	DataInput,
	FileSink,
	FileStatInfo,
	WriteOptions,
} from "./types";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let fileSystemAdapter: BrowserFileSystemAdapter | null = null;

/** Register an injectable virtual filesystem adapter (or `null` to clear); returns the previous adapter. */
export function registerFileSystem(adapter: BrowserFileSystemAdapter | null): BrowserFileSystemAdapter | null {
	const previous = fileSystemAdapter;
	fileSystemAdapter = adapter;
	return previous;
}

/** Return the currently registered virtual filesystem adapter, if any. */
export function getFileSystemAdapter(): BrowserFileSystemAdapter | null {
	return fileSystemAdapter;
}

const FILE_PATH_SYMBOL = Symbol.for("@oh-my-pi/pi-utils/bun.filePath");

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

// ── file URLs ───────────────────────────────────────────────────────────────

/** Pure-JS `file:` URL to path conversion used when Bun is unavailable. */
export function fallbackFileURLToPath(url: string | URL): string {
	const parsed = typeof url === "string" ? new URL(url) : url;
	if (parsed.protocol !== "file:") throw new TypeError(`The URL must use the file: protocol, got ${parsed.protocol}`);
	let pathname = decodeURIComponent(parsed.pathname);
	if (parsed.hostname && parsed.hostname !== "localhost") {
		pathname = `//${parsed.hostname}${pathname}`;
	}
	if (/^\/[A-Za-z]:/.test(pathname)) pathname = pathname.slice(1);
	return pathname;
}

/** Pure-JS path to `file:` URL conversion used when Bun is unavailable. */
export function fallbackPathToFileURL(path: string): URL {
	let resolved = path.replace(/\\/g, "/");
	if (!resolved.startsWith("/") && !/^[A-Za-z]:\//.test(resolved)) {
		const cwd = currentWorkingDirectory().replace(/\\/g, "/").replace(/\/+$/, "");
		resolved = `${cwd}/${resolved}`;
	}
	if (/^[A-Za-z]:\//.test(resolved)) resolved = `/${resolved}`;
	const encoded = resolved
		.split("/")
		.map((segment, index) => {
			if (index === 0) return "";
			if (index === 1 && /^[A-Za-z]:$/.test(segment)) return segment;
			return encodeURIComponent(segment);
		})
		.join("/");
	return new URL(`file://${encoded.startsWith("/") ? encoded : `/${encoded}`}`);
}

const rawBun = getRawBun();
const rawFileURLToPath: unknown = rawBun?.fileURLToPath;
/** Convert a `file:` URL to a filesystem path. */
export const fileURLToPath: (url: string | URL) => string =
	typeof rawFileURLToPath === "function" ? (rawFileURLToPath as (url: string | URL) => string) : fallbackFileURLToPath;

const rawPathToFileURL: unknown = rawBun?.pathToFileURL;
/** Convert a filesystem path to a `file:` URL. */
export const pathToFileURL: (path: string) => URL =
	typeof rawPathToFileURL === "function" ? (rawPathToFileURL as (path: string) => URL) : fallbackPathToFileURL;

// ── Node interop types and lazy backend ─────────────────────────────────────

type NodeStatLike = FileStatInfo;

interface NodeFsPromisesLike {
	readFile(path: string): Promise<Uint8Array>;
	stat(path: string): Promise<NodeStatLike>;
	writeFile(path: string, data: Uint8Array, options?: { mode?: number }): Promise<void>;
	unlink(path: string): Promise<void>;
	mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
}

interface NodeFsLike {
	promises: NodeFsPromisesLike;
	statSync(path: string): NodeStatLike;
	createReadStream?(path: string, options?: { start?: number; end?: number }): unknown;
}

interface NodePathLike {
	resolve(...parts: string[]): string;
	join(...parts: string[]): string;
	dirname(path: string): string;
}

interface NodeModuleLike {
	createRequire(filename: string): { resolve(id: string): string };
}

interface NodeStreamLike {
	Readable: {
		toWeb(stream: unknown): ReadableStream<Uint8Array<ArrayBuffer>>;
	};
}

interface FileStat {
	size: number;
	mtimeMs: number;
	type?: string;
	isFile?: boolean;
	isDirectory?: boolean;
	raw?: FileStatInfo;
}

interface FileBackend {
	readRange(path: string, start: number | undefined, end: number | undefined): Promise<Uint8Array>;
	stat(path: string): Promise<FileStat | null>;
	statMaybeSync(path: string): FileStat | null | undefined;
	write(path: string, bytes: Uint8Array, options?: WriteOptions): Promise<number>;
	delete(path: string): Promise<void>;
	stream?(path: string, start: number | undefined, end: number | undefined): ReadableStream<Uint8Array<ArrayBuffer>>;
}

class NodeFsBackend implements FileBackend {
	#fs: NodeFsLike | undefined;

	#loadFs(): NodeFsLike {
		if (!this.#fs) this.#fs = loadBuiltinSync<NodeFsLike>("node:fs");
		return this.#fs;
	}

	async readRange(path: string, start: number | undefined, end: number | undefined): Promise<Uint8Array> {
		const data = await this.#loadFs().promises.readFile(path);
		const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
		if (start === undefined && end === undefined) return bytes;
		return bytes.subarray(start ?? 0, end);
	}

	async stat(path: string): Promise<FileStat | null> {
		try {
			const result = await this.#loadFs().promises.stat(path);
			return {
				size: result.size,
				mtimeMs: result.mtimeMs,
				isFile: result.isFile(),
				isDirectory: result.isDirectory(),
				raw: result,
			};
		} catch {
			return null;
		}
	}

	statMaybeSync(path: string): FileStat | null | undefined {
		try {
			const result = this.#loadFs().statSync(path);
			return {
				size: result.size,
				mtimeMs: result.mtimeMs,
				isFile: result.isFile(),
				isDirectory: result.isDirectory(),
				raw: result,
			};
		} catch {
			return null;
		}
	}

	async write(path: string, bytes: Uint8Array, options?: WriteOptions): Promise<number> {
		const fs = this.#loadFs();
		if (options?.createPath) {
			const pathMod = loadBuiltinSync<NodePathLike>("node:path");
			await fs.promises.mkdir(pathMod.dirname(path), { recursive: true });
		}
		await fs.promises.writeFile(path, bytes, options?.mode !== undefined ? { mode: options.mode } : undefined);
		return bytes.length;
	}

	async delete(path: string): Promise<void> {
		await this.#loadFs().promises.unlink(path);
	}

	stream(path: string, start: number | undefined, end: number | undefined): ReadableStream<Uint8Array<ArrayBuffer>> {
		const fs = this.#loadFs();
		if (fs.createReadStream) {
			const streamMod = loadBuiltinSync<NodeStreamLike>("node:stream");
			const nodeStream = fs.createReadStream(path, {
				start: start ?? 0,
				end: end === undefined ? undefined : end - 1,
			});
			return streamMod.Readable.toWeb(nodeStream);
		}
		return new ReadableStream<Uint8Array<ArrayBuffer>>({
			start: async controller => {
				try {
					controller.enqueue(ensureArrayBufferBytes(await this.readRange(path, start, end)));
					controller.close();
				} catch (error) {
					controller.error(error);
				}
			},
		});
	}
}

class VfsBackend implements FileBackend {
	#adapter: BrowserFileSystemAdapter;
	#stats = new Map<string, FileStat | null>();

	constructor(adapter: BrowserFileSystemAdapter) {
		this.#adapter = adapter;
	}

	async readRange(path: string, start: number | undefined, end: number | undefined): Promise<Uint8Array> {
		const raw = await this.#adapter.readFile(path);
		const bytes =
			typeof raw === "string" ? textEncoder.encode(raw) : raw instanceof Uint8Array ? raw : new Uint8Array(raw);
		const existing = this.#stats.get(path);
		this.#stats.set(path, { size: bytes.length, mtimeMs: existing?.mtimeMs ?? 0, type: existing?.type });
		if (start === undefined && end === undefined) return bytes;
		return bytes.subarray(start ?? 0, end);
	}

	async stat(path: string): Promise<FileStat | null> {
		if (this.#adapter.stat) {
			const result = await this.#adapter.stat(path);
			const normalized: FileStat | null = result
				? {
						size: result.size,
						mtimeMs: result.mtimeMs ?? 0,
						type: result.type,
						isFile: result.isFile,
						isDirectory: result.isDirectory,
					}
				: null;
			this.#stats.set(path, normalized);
			return normalized;
		}
		try {
			const bytes = await this.readRange(path, undefined, undefined);
			return { size: bytes.length, mtimeMs: 0 };
		} catch {
			this.#stats.set(path, null);
			return null;
		}
	}

	statMaybeSync(path: string): FileStat | null | undefined {
		const cached = this.#stats.get(path);
		if (cached !== undefined) return cached;
		if (!this.#adapter.stat) return undefined;
		const result = this.#adapter.stat(path);
		if (result instanceof Promise) {
			const name = path;
			result.then(value => {
				this.#stats.set(name, value ? { size: value.size, mtimeMs: value.mtimeMs ?? 0, type: value.type } : null);
			});
			return undefined;
		}
		const value: BrowserFileSystemStat | null = result;
		const normalized: FileStat | null = value
			? { size: value.size, mtimeMs: value.mtimeMs ?? 0, type: value.type }
			: null;
		this.#stats.set(path, normalized);
		return normalized;
	}

	async write(path: string, bytes: Uint8Array, _options?: WriteOptions): Promise<number> {
		if (!this.#adapter.writeFile) throw new UnsupportedRuntimeError("Bun.write");
		await this.#adapter.writeFile(path, bytes);
		const existing = this.#stats.get(path);
		this.#stats.set(path, { size: bytes.length, mtimeMs: Date.now(), type: existing?.type });
		return bytes.length;
	}

	async delete(path: string): Promise<void> {
		if (!this.#adapter.deleteFile) throw new UnsupportedRuntimeError("Bun.file.delete");
		await this.#adapter.deleteFile(path);
		this.#stats.delete(path);
	}
}

const nodeBackend = isNode ? new NodeFsBackend() : undefined;

// ── BunFile wrapper ─────────────────────────────────────────────────────────

const MIME_BY_EXTENSION: Record<string, string> = {
	".json": "application/json;charset=utf-8",
	".jsonl": "application/jsonl;charset=utf-8",
	".jsonc": "application/jsonc;charset=utf-8",
	".json5": "application/json5;charset=utf-8",
	".txt": "text/plain;charset=utf-8",
	".md": "text/markdown;charset=utf-8",
	".html": "text/html;charset=utf-8",
	".htm": "text/html;charset=utf-8",
	".css": "text/css;charset=utf-8",
	".js": "text/javascript;charset=utf-8",
	".mjs": "text/javascript;charset=utf-8",
	".cjs": "text/javascript;charset=utf-8",
	".ts": "text/typescript;charset=utf-8",
	".tsx": "text/tsx;charset=utf-8",
	".jsx": "text/jsx;charset=utf-8",
	".xml": "application/xml;charset=utf-8",
	".yaml": "application/yaml;charset=utf-8",
	".yml": "application/yaml;charset=utf-8",
	".toml": "application/toml;charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".pdf": "application/pdf",
	".wasm": "application/wasm",
};

function guessMimeType(path: string): string {
	const dot = path.lastIndexOf(".");
	if (dot < 0) return "application/octet-stream";
	const extension = path.slice(dot).toLowerCase();
	return MIME_BY_EXTENSION[extension] ?? "application/octet-stream";
}

async function toBytesFromData(data: DataInput | Response): Promise<Uint8Array> {
	if (typeof data === "string") return textEncoder.encode(data);
	if (data instanceof Uint8Array) return data;
	if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	if (Array.isArray(data)) {
		const parts: Uint8Array[] = [];
		let total = 0;
		for (const part of data) {
			const bytes = await toBytesFromData(part);
			parts.push(bytes);
			total += bytes.length;
		}
		return concatByteChunks(parts, total);
	}
	if (typeof Response !== "undefined" && data instanceof Response) return new Uint8Array(await data.arrayBuffer());
	if (typeof Blob !== "undefined" && data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
	if (typeof data === "object" && data !== null && "arrayBuffer" in data && typeof data.arrayBuffer === "function") {
		return new Uint8Array(await data.arrayBuffer());
	}
	throw new TypeError("Unsupported file write data");
}

function concatByteChunks(chunks: Uint8Array[], total: number): Uint8Array {
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
}

class BufferedFileSink implements FileSink {
	#path: string;
	#backend: FileBackend;
	#chunks: Uint8Array[] = [];
	#total = 0;
	#ended = false;

	constructor(path: string, backend: FileBackend) {
		this.#path = path;
		this.#backend = backend;
	}

	write(chunk: string | Uint8Array): number {
		if (this.#ended) throw new Error("FileSink is closed");
		const bytes = typeof chunk === "string" ? textEncoder.encode(chunk) : chunk;
		this.#chunks.push(bytes);
		this.#total += bytes.length;
		return bytes.length;
	}

	async flush(): Promise<number> {
		if (this.#total === 0) return 0;
		await this.#backend.write(this.#path, concatByteChunks(this.#chunks, this.#total));
		return this.#total;
	}

	async end(): Promise<number> {
		const total = await this.flush();
		this.#ended = true;
		return total;
	}

	async close(): Promise<void> {
		this.#ended = true;
		this.#chunks = [];
		this.#total = 0;
	}

	start(_options?: { highWaterMark?: number }): FileSink {
		return this;
	}

	ref(): void {}

	unref(): void {}
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) {
		return bytes.buffer;
	}
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy.buffer;
}

function ensureArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
		return bytes as Uint8Array<ArrayBuffer>;
	}
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy;
}

interface ResolvedFileRange {
	start: number;
	end: number | undefined;
	size: number;
}

type RuntimeFileSlice =
	| { start: number; end: number; type?: string }
	| { parent: RuntimeBunFile; begin: number | undefined; end: number | undefined; type?: string };

function resolveSliceBound(value: number | undefined, total: number): number {
	if (value === undefined) return total;
	return value < 0 ? Math.max(total + value, 0) : Math.min(value, total);
}

class RuntimeBunFile implements BunFile {
	#path: string;
	#backend: FileBackend;
	#sliceStart: number | undefined;
	#sliceEnd: number | undefined;
	#sliceParent: RuntimeBunFile | undefined;
	#sliceBegin: number | undefined;
	#sliceRelativeEnd: number | undefined;
	#sliceType: string | undefined;
	#statCache: FileStat | null | undefined;

	constructor(path: string, backend: FileBackend, slice?: RuntimeFileSlice) {
		this.#path = path;
		this.#backend = backend;
		if (slice && "parent" in slice) {
			this.#sliceParent = slice.parent;
			this.#sliceBegin = slice.begin;
			this.#sliceRelativeEnd = slice.end;
		} else {
			this.#sliceStart = slice?.start;
			this.#sliceEnd = slice?.end;
		}
		this.#sliceType = slice?.type;
		Object.defineProperty(this, FILE_PATH_SYMBOL, {
			value: path,
			enumerable: false,
			configurable: false,
			writable: false,
		});
	}

	get name(): string {
		return this.#path;
	}

	#currentStat(): FileStat | null | undefined {
		if (this.#statCache !== undefined) return this.#statCache;
		const result = this.#backend.statMaybeSync(this.#path);
		if (result !== undefined) this.#statCache = result;
		return result;
	}

	#baseSize(): number | undefined {
		const stat = this.#currentStat();
		if (stat === undefined) return undefined;
		return stat?.size ?? 0;
	}

	#rangeEnd(): number | undefined {
		const end = this.#sliceEnd;
		if (end === undefined) return undefined;
		const baseSize = this.#baseSize();
		return baseSize === undefined ? end : Math.min(end, baseSize);
	}

	#resolveRange(baseSize: number): ResolvedFileRange {
		const start = this.#sliceStart ?? 0;
		const end = this.#sliceEnd;
		if (this.#sliceParent === undefined) {
			const baseEnd = end === undefined ? baseSize : Math.min(end, baseSize);
			return { start, end, size: Math.max(0, baseEnd - Math.min(start, baseEnd)) };
		}

		const parent = this.#sliceParent.#resolveRange(baseSize);
		const resolvedStart = this.#sliceBegin === undefined ? 0 : resolveSliceBound(this.#sliceBegin, parent.size);
		const resolvedEnd = Math.max(resolvedStart, resolveSliceBound(this.#sliceRelativeEnd, parent.size));
		const absoluteStart = parent.start + resolvedStart;
		let absoluteEnd = parent.start + resolvedEnd;
		if (parent.end !== undefined) absoluteEnd = Math.min(absoluteEnd, parent.end);
		const baseEnd = Math.min(absoluteEnd, baseSize);
		return {
			start: absoluteStart,
			end: absoluteEnd,
			size: Math.max(0, baseEnd - Math.min(absoluteStart, baseEnd)),
		};
	}

	get size(): number {
		const baseSize = this.#baseSize();
		return baseSize === undefined ? 0 : this.#resolveRange(baseSize).size;
	}

	get type(): string {
		return this.#sliceType ?? this.#currentStat()?.type ?? guessMimeType(this.#path);
	}

	get lastModified(): number {
		return this.#currentStat()?.mtimeMs ?? 0;
	}

	async #readBytes(): Promise<Uint8Array<ArrayBuffer>> {
		let bytes: Uint8Array;
		if (this.#sliceParent !== undefined) {
			const baseSize = this.#baseSize();
			if (baseSize === undefined) {
				const allBytes = await this.#backend.readRange(this.#path, undefined, undefined);
				const range = this.#resolveRange(allBytes.length);
				bytes = allBytes.subarray(range.start, range.end);
			} else {
				const range = this.#resolveRange(baseSize);
				const end = range.end === undefined ? undefined : Math.min(range.end, baseSize);
				bytes = await this.#backend.readRange(this.#path, range.start, end);
			}
		} else {
			bytes = await this.#backend.readRange(this.#path, this.#sliceStart, this.#rangeEnd());
		}
		const stat = await this.#backend.stat(this.#path);
		this.#statCache = stat;
		return ensureArrayBufferBytes(bytes);
	}

	async text(): Promise<string> {
		return textDecoder.decode(await this.#readBytes());
	}

	async json<T = unknown>(): Promise<T> {
		return JSON.parse(await this.text()) as T;
	}

	async bytes(): Promise<Uint8Array<ArrayBuffer>> {
		return this.#readBytes();
	}

	async arrayBuffer(): Promise<ArrayBuffer> {
		return toExactArrayBuffer(await this.#readBytes());
	}

	async blob(): Promise<Blob> {
		const bytes = await this.#readBytes();
		const copy = new Uint8Array(bytes.byteLength);
		copy.set(bytes);
		return new Blob([copy], { type: this.type });
	}

	async formData(): Promise<FormData> {
		return (await this.blob()).formData();
	}

	stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
		if (this.#sliceParent !== undefined) {
			const baseSize = this.#baseSize();
			if (baseSize !== undefined && this.#backend.stream) {
				const range = this.#resolveRange(baseSize);
				const end = range.end === undefined ? undefined : Math.min(range.end, baseSize);
				return this.#backend.stream(this.#path, range.start, end);
			}
		} else {
			const end = this.#rangeEnd();
			if (this.#backend.stream) return this.#backend.stream(this.#path, this.#sliceStart, end);
		}
		return new ReadableStream<Uint8Array<ArrayBuffer>>({
			start: async controller => {
				try {
					const bytes = await this.#readBytes();
					const copy = new Uint8Array(bytes.byteLength);
					copy.set(bytes);
					controller.enqueue(copy);
					controller.close();
				} catch (error) {
					controller.error(error);
				}
			},
		});
	}

	slice(begin?: number, end?: number, contentType?: string): BunFile;
	slice(begin?: number, contentType?: string): BunFile;
	slice(contentType?: string): BunFile;
	slice(beginOrType?: number | string, endOrType?: number | string, contentType?: string): BunFile {
		let begin: number | undefined;
		let end: number | undefined;
		let type = this.#sliceType;
		if (typeof beginOrType === "string") {
			type = beginOrType;
		} else {
			begin = beginOrType;
			if (typeof endOrType === "string") {
				type = endOrType;
			} else {
				end = endOrType;
				if (contentType !== undefined) type = contentType;
			}
		}
		const baseSize = this.#baseSize();
		if (baseSize === undefined) {
			return new RuntimeBunFile(this.#path, this.#backend, { parent: this, begin, end, type });
		}
		const parent = this.#resolveRange(baseSize);
		const resolvedStart = begin === undefined ? 0 : resolveSliceBound(begin, parent.size);
		const resolvedEnd = Math.max(resolvedStart, resolveSliceBound(end, parent.size));
		const absoluteStart = parent.start + resolvedStart;
		let absoluteEnd = parent.start + resolvedEnd;
		if (parent.end !== undefined) absoluteEnd = Math.min(absoluteEnd, parent.end);
		return new RuntimeBunFile(this.#path, this.#backend, { start: absoluteStart, end: absoluteEnd, type });
	}

	async exists(): Promise<boolean> {
		const stat = await this.#backend.stat(this.#path);
		this.#statCache = stat;
		return stat !== null;
	}

	async stat(): Promise<FileStatInfo> {
		const stat = await this.#backend.stat(this.#path);
		this.#statCache = stat;
		if (!stat) throw new Error(`ENOENT: no such file or directory, stat '${this.#path}'`);
		if (stat.raw) return stat.raw;
		const mtimeMs = stat.mtimeMs;
		const mtime = new Date(mtimeMs);
		const isDir = stat.isDirectory ?? false;
		const isReg = stat.isFile ?? !isDir;
		return {
			dev: 0,
			ino: 0,
			mode: isDir ? 0o040755 : 0o100644,
			nlink: 1,
			uid: 0,
			gid: 0,
			rdev: 0,
			size: stat.size,
			blksize: 4096,
			blocks: Math.ceil(stat.size / 512),
			atimeMs: mtimeMs,
			mtimeMs,
			ctimeMs: mtimeMs,
			birthtimeMs: mtimeMs,
			atime: mtime,
			mtime,
			ctime: mtime,
			birthtime: mtime,
			type: stat.type ?? guessMimeType(this.#path),
			isFile: () => isReg,
			isDirectory: () => isDir,
			isBlockDevice: () => false,
			isCharacterDevice: () => false,
			isSymbolicLink: () => false,
			isFIFO: () => false,
			isSocket: () => false,
		};
	}

	async delete(): Promise<void> {
		await this.#backend.delete(this.#path);
		this.#statCache = null;
	}

	async unlink(): Promise<void> {
		await this.delete();
	}

	async write(data: DataInput, options?: WriteOptions): Promise<number> {
		const bytes = await toBytesFromData(data);
		const count = await this.#backend.write(this.#path, bytes, options);
		this.#statCache = { size: bytes.length, mtimeMs: Date.now(), type: this.#statCache?.type };
		return count;
	}

	writer(_options?: { highWaterMark?: number }): FileSink {
		return new BufferedFileSink(this.#path, this.#backend);
	}

	get [Symbol.toStringTag](): string {
		return "Blob";
	}
}

function resolvePathInput(input: string | URL | BunFile): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) {
		if (input.protocol !== "file:") throw new TypeError(`The URL must use the file: protocol, got ${input.protocol}`);
		return fileURLToPath(input);
	}
	const internal: unknown = Reflect.get(input, FILE_PATH_SYMBOL);
	if (typeof internal === "string") return internal;
	const name: unknown = Reflect.get(input, "name");
	if (typeof name === "string") return name;
	throw new TypeError("Unable to determine a filesystem path from the provided value");
}

// ── Public API ──────────────────────────────────────────────────────────────

const rawBunFile: unknown = rawBun?.file;
const rawBunWrite: unknown = rawBun?.write;
const rawResolveSync: unknown = rawBun?.resolveSync;

/** Return a BunFile-compatible handle for a path or file URL. */
export function file(path: string | URL): BunFile {
	const resolvedPath = path instanceof URL ? fileURLToPath(path) : path;
	if (fileSystemAdapter) return new RuntimeBunFile(resolvedPath, new VfsBackend(fileSystemAdapter));
	if (typeof rawBunFile === "function") {
		return (rawBunFile as (path: string | URL) => BunFile).call(rawBun, path);
	}
	if (isNode && nodeBackend) return new RuntimeBunFile(resolvedPath, nodeBackend);
	if (isBrowser) throw new UnsupportedRuntimeError("Bun.file");
	throw new UnsupportedRuntimeError("Bun.file");
}

/** Write data to a path or BunFile destination, returning the byte count. */
export async function write(
	destination: string | URL | BunFile,
	data: DataInput | Response,
	options?: WriteOptions,
): Promise<number> {
	if (fileSystemAdapter) {
		const targetPath = resolvePathInput(destination);
		const bytes = await toBytesFromData(data);
		return new VfsBackend(fileSystemAdapter).write(targetPath, bytes, options);
	}
	if (typeof rawBunWrite === "function") {
		const result: unknown = (
			rawBunWrite as (dest: unknown, data: unknown, options?: WriteOptions) => Promise<number> | number
		).call(rawBun, destination, data, options);
		const written: unknown = await Promise.resolve(result);
		return typeof written === "number" ? written : 0;
	}
	if (isNode && nodeBackend) {
		const targetPath = resolvePathInput(destination);
		const bytes = await toBytesFromData(data);
		return nodeBackend.write(targetPath, bytes, options);
	}
	if (isBrowser) throw new UnsupportedRuntimeError("Bun.write");
	throw new UnsupportedRuntimeError("Bun.write");
}

/** Resolve a module specifier or relative path synchronously, matching `Bun.resolveSync`. */
export function resolveSync(specifier: string, parent?: string): string {
	if (typeof rawResolveSync === "function") {
		return (rawResolveSync as (specifier: string, parent?: string) => string).call(rawBun, specifier, parent);
	}
	if (!isNode) throw new UnsupportedRuntimeError("Bun.resolveSync");
	const fs = loadBuiltinSync<NodeFsLike>("node:fs");
	const pathMod = loadBuiltinSync<NodePathLike>("node:path");
	let baseDir = parent ? pathMod.resolve(parent) : currentWorkingDirectory();
	if (parent) {
		try {
			if (fs.statSync(baseDir).isFile()) baseDir = pathMod.dirname(baseDir);
		} catch {
			// Parent does not exist yet; treat it as a directory path.
		}
	}
	const isPathSpecifier = specifier.startsWith(".") || specifier.startsWith("/") || /^[A-Za-z]:[\\/]/.test(specifier);
	if (isPathSpecifier) {
		const base = pathMod.resolve(baseDir, specifier);
		const extensions = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json"];
		for (const extension of extensions) {
			try {
				if (fs.statSync(base + extension).isFile()) return base + extension;
			} catch {
				// Try the next candidate.
			}
		}
		for (const extension of extensions.slice(1)) {
			const indexCandidate = pathMod.join(base, `index${extension}`);
			try {
				if (fs.statSync(indexCandidate).isFile()) return indexCandidate;
			} catch {
				// Try the next candidate.
			}
		}
		throw new Error(`Cannot resolve "${specifier}" from "${baseDir}"`);
	}
	const moduleApi = loadBuiltinSync<NodeModuleLike>("node:module");
	const requireFromParent = moduleApi.createRequire(pathMod.join(baseDir, "__resolve__.js"));
	return requireFromParent.resolve(specifier);
}
