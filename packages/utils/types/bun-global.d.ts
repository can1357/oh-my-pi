/**
 * Self-contained ambient declarations for the subset of the Bun runtime used by oh-my-pi.
 *
 * Include this file (directly, via `/// <reference path="..." />`, or through the
 * `@oh-my-pi/pi-utils/bun/global` export) in non-Bun TypeScript projects that do not
 * install `@types/bun`. None of the declarations below import `"bun"`, `"node:*"`, or
 * `@types/bun`; the only ambient globals required are ECMAScript plus DOM (`File`, `Blob`,
 * `ReadableStream`, `Request`, `Response`, `URL`, `WebSocket`, event types).
 *
 * The `"bun"`, `"bun:sqlite"`, `"bun:ffi"`, and `"bun:jsc"` virtual modules are declared here
 * so application code can keep its normal imports while bundlers alias them to the shims in
 * `@oh-my-pi/pi-utils/bun/shims/*` or the polyfill in `@oh-my-pi/pi-utils/bun/polyfill`.
 */

interface BunRuntimeGlobal {
	// ── runtime metadata ───────────────────────────────────────────────────────
	/** Bun runtime version string. */
	readonly version: string;
	/** Entry module path of the running process. */
	readonly main: string;
	/** Command-line arguments of the running process. */
	readonly argv: string[];
	/** Whether the current thread is the main thread. */
	readonly isMainThread: boolean;
	/** Environment variables of the process. */
	readonly env: Record<string, string | undefined>;

	// ── core utilities ─────────────────────────────────────────────────────────
	/** Run garbage collection (optionally synchronously). */
	gc(force?: boolean): void;
	/** Sleep for the given milliseconds or until the given date. */
	sleep(ms: number | Date): Promise<void>;
	/** Block the current thread for the given milliseconds. */
	sleepSync(ms: number): void;
	/** Deep structural equality comparison. */
	deepEquals(a: unknown, b: unknown, strict?: boolean): boolean;
	/** Escape HTML-special characters in a string or value. */
	escapeHTML(input: string | object | number | boolean): string;
	/** Generate an RFC 9562 version 7 UUID. */
	randomUUIDv7(encoding?: "hex" | "base64" | "base64url", timestamp?: number | Date): string;
	/** Generate an RFC 9562 version 7 UUID as bytes. */
	randomUUIDv7(encoding: "buffer", timestamp?: number | Date): Uint8Array<ArrayBuffer>;
	/** Generate a version 5 UUID from a name and namespace. */
	randomUUIDv5(
		name: string | ArrayBufferView | ArrayBuffer,
		namespace: string | ArrayBufferView | ArrayBuffer | "dns" | "url" | "oid" | "x500",
		encoding?: "hex" | "base64" | "base64url",
	): string;
	/** Generate a version 5 UUID as bytes. */
	randomUUIDv5(
		name: string | ArrayBufferView | ArrayBuffer,
		namespace: string | ArrayBufferView | ArrayBuffer | "dns" | "url" | "oid" | "x500",
		encoding: "buffer",
	): Uint8Array<ArrayBuffer>;
	/** Inspect a value with Bun's pretty printer; exposes `inspect.table`. */
	inspect: Bun.InspectFunction;
	/** Locate an executable on `PATH`. */
	which(command: string, options?: Bun.WhichOptions): string | null;
	/** Semantic-version range helpers. */
	semver: Bun.SemverApi;
	/** Parse and format CSS colors. */
	color: Bun.ColorApi;
	/** Remove ANSI escape sequences from a string. */
	stripANSI(input: string): string;
	/** Measure the display width of a string. */
	stringWidth(input: string, options?: Bun.StringWidthOptions): number;
	/** Wrap a string to a maximum terminal column width. */
	wrapAnsi(input: string, columns: number, options?: Bun.WrapAnsiOptions): string;
	/** Read a web stream to text. */
	readableStreamToText(stream: ReadableStream<Uint8Array | string> | Response): Promise<string>;
	/** Concatenate buffers into one `ArrayBuffer`. */
	concatArrayBuffers(buffers: readonly (ArrayBufferView | ArrayBufferLike)[], maxLength?: number): ArrayBuffer;
	/** Concatenate buffers into one `ArrayBuffer`. */
	concatArrayBuffers(
		buffers: readonly (ArrayBufferView | ArrayBufferLike)[],
		maxLength: number,
		asUint8Array: false,
	): ArrayBuffer;
	/** Concatenate buffers into one `Uint8Array`. */
	concatArrayBuffers(
		buffers: readonly (ArrayBufferView | ArrayBufferLike)[],
		maxLength: number,
		asUint8Array: true,
	): Uint8Array<ArrayBuffer>;
	/** Concatenate buffers into one `ArrayBuffer` or `Uint8Array`. */
	concatArrayBuffers(
		buffers: readonly (ArrayBufferView | ArrayBufferLike)[],
		maxLength?: number,
		asUint8Array?: boolean,
	): ArrayBuffer | Uint8Array<ArrayBuffer>;
	/** High-resolution monotonic timestamp in nanoseconds. */
	nanoseconds(): number;

	// ── hashing and crypto ────────────────────────────────────────────────────
	/** Non-cryptographic hash (callable as Wyhash, plus named algorithm variants). */
	hash: Bun.HashFunction;
	/** Incremental cryptographic hasher constructor with static `hash`. */
	CryptoHasher: Bun.CryptoHasherConstructor;
	/** SHA-256 constructor with static one-shot `hash`. */
	SHA256: Bun.SHA256Constructor;
	/** SHA-1 constructor with static one-shot `hash`. */
	SHA1: Bun.SHA1Constructor;
	/** One-shot hash helper. */
	sha: Bun.ShaFunction;

	// ── filesystem, URLs, stdio ───────────────────────────────────────────────
	/** Create a lazy `BunFile` from a path, bytes, or file descriptor. */
	file(path: string | URL, options?: Bun.FileOptions): Bun.BunFile;
	/** Create a lazy `BunFile` from bytes. */
	file(data: ArrayBufferLike | Uint8Array, options?: Bun.FileOptions): Bun.BunFile;
	/** Create a lazy `BunFile` from a file descriptor. */
	file(fd: number, options?: Bun.FileOptions): Bun.BunFile;
	/** Write data to a file, path, or descriptor. */
	write(
		destination: Bun.BunFile | string | URL | number,
		data: Bun.WriteData,
		options?: Bun.WriteOptions,
	): Promise<number>;
	/** Resolve a module specifier or relative path relative to a parent path. */
	resolveSync(moduleId: string, parent?: string): string;
	/** Convert a `file:` URL to a filesystem path. */
	fileURLToPath(url: URL | string): string;
	/** Convert a filesystem path to a `file:` URL. */
	pathToFileURL(path: string): URL;
	/** Standard input file. */
	stdin: Bun.BunFile;
	/** Standard output file. */
	stdout: Bun.BunFile;
	/** Standard error file. */
	stderr: Bun.BunFile;

	// ── structured formats ────────────────────────────────────────────────────
	/** Glob pattern matcher and filesystem scanner. */
	Glob: Bun.GlobConstructor;
	/** JSON Lines parser. */
	JSONL: Bun.JsonlApi;
	/** JSON5 parser and serializer. */
	JSON5: Bun.Json5Api;
	/** JSONC parser. */
	JSONC: Bun.JsoncApi;
	/** YAML parser and serializer. */
	YAML: Bun.YamlApi;
	/** TOML parser and serializer. */
	TOML: Bun.TomlApi;
	/** XML parser and serializer. */
	XML: Bun.XmlApi;

	// ── compression ───────────────────────────────────────────────────────────
	/** Gzip-compress data synchronously. */
	gzipSync(data: Bun.BinaryInput, options?: Bun.CompressionOptions): Uint8Array<ArrayBuffer>;
	/** Gunzip data synchronously. */
	gunzipSync(data: Bun.BinaryInput, options?: Bun.CompressionOptions): Uint8Array<ArrayBuffer>;
	/** Deflate data synchronously. */
	deflateSync(data: Bun.BinaryInput, options?: Bun.CompressionOptions): Uint8Array<ArrayBuffer>;
	/** Inflate deflate-compressed data synchronously. */
	inflateSync(data: Bun.BinaryInput, options?: Bun.CompressionOptions): Uint8Array<ArrayBuffer>;
	/** Zstandard-compress data asynchronously. */
	zstdCompress(data: Bun.BinaryInput, options?: Bun.ZstdOptions): Promise<Uint8Array<ArrayBuffer>>;
	/** Zstandard-decompress data asynchronously. */
	zstdDecompress(data: Bun.BinaryInput, options?: Bun.ZstdOptions): Promise<Uint8Array<ArrayBuffer>>;
	/** Zstandard-compress data synchronously. */
	zstdCompressSync(data: Bun.BinaryInput, options?: Bun.ZstdOptions): Uint8Array<ArrayBuffer>;
	/** Zstandard-decompress data synchronously. */
	zstdDecompressSync(data: Bun.BinaryInput, options?: Bun.ZstdOptions): Uint8Array<ArrayBuffer>;

	// ── processes, shell, sockets, servers ────────────────────────────────────
	/** Spawn a child process from an options object. */
	spawn<
		In extends Bun.SpawnOptions.Writable = "ignore",
		Out extends Bun.SpawnOptions.Readable = "pipe",
		Err extends Bun.SpawnOptions.Readable = "inherit",
	>(
		options: Bun.SpawnOptions<In, Out, Err> & { cmd: string[] },
	): Bun.Subprocess<In, Out, Err>;
	/** Spawn a child process from an argument vector. */
	spawn<
		In extends Bun.SpawnOptions.Writable = "ignore",
		Out extends Bun.SpawnOptions.Readable = "pipe",
		Err extends Bun.SpawnOptions.Readable = "inherit",
	>(
		cmd: string[],
		options?: Bun.SpawnOptions<In, Out, Err>,
	): Bun.Subprocess<In, Out, Err>;
	/** Spawn a child process synchronously from an options object. */
	spawnSync<
		In extends Bun.SpawnOptions.Writable = "ignore",
		Out extends Bun.SpawnOptions.Readable = "pipe",
		Err extends Bun.SpawnOptions.Readable = "pipe",
	>(
		options: Bun.SpawnOptions.SpawnSyncOptions<In, Out, Err> & { cmd: string[]; onExit?: never },
	): Bun.SyncSubprocess;
	/** Spawn a child process synchronously from an argument vector. */
	spawnSync<
		In extends Bun.SpawnOptions.Writable = "ignore",
		Out extends Bun.SpawnOptions.Readable = "pipe",
		Err extends Bun.SpawnOptions.Readable = "pipe",
	>(
		cmd: string[],
		options?: Bun.SpawnOptions.SpawnSyncOptions<In, Out, Err>,
	): Bun.SyncSubprocess;
	/** Bun shell template tag. */
	$: Bun.ShellTag;
	/** Start an HTTP/WebSocket server. */
	serve<T = undefined>(options: Bun.ServeOptions<T>): Bun.Server<T>;
	/** Listen on a TCP, UDP, or Unix socket. */
	listen<T = undefined>(options: Bun.ListenOptions<T>): Bun.TCPSocketListener<T>;
	/** Connect to a TCP, UDP, or Unix socket. */
	connect<T = undefined>(options: Bun.ConnectOptions<T>): Promise<Bun.Socket<T>>;
	/** WebSocket client constructor. */
	WebSocket: Bun.WebSocketConstructor;
	/** Cookie constructor with static `parse`/`from`. */
	Cookie: Bun.CookieConstructor;
	/** Cookie jar map constructor. */
	CookieMap: Bun.CookieMapConstructor;
	/** Pseudo-terminal constructor for spawning processes under a PTY. */
	Terminal: Bun.TerminalConstructor;
	/** OS keychain secrets API. */
	secrets: Bun.SecretsApi;

	// ── SQL, images, archives, transpiler, plugins, builds ────────────────────
	/** SQL client constructor. */
	SQL: Bun.SQLConstructor;
	/** Image decoder/encoder constructor. */
	Image: Bun.ImageConstructor;
	/** Archive reader/writer constructor with static `write`. */
	Archive: Bun.ArchiveConstructor;
	/** TypeScript/JSX transpiler constructor. */
	Transpiler: Bun.TranspilerConstructor;
	/** Register a runtime/bundler plugin. */
	plugin(plugin: Bun.BunPlugin): void;
	/** Bundle or compile an application. */
	build(config: Bun.BuildConfig): Promise<Bun.BuildOutput>;
}

declare const Bun: BunRuntimeGlobal;

declare namespace Bun {
	// ── shared primitives ─────────────────────────────────────────────────────
	/** Text or binary encoding accepted by hashing and string helpers. */
	type Encoding =
		| "utf8"
		| "utf-8"
		| "ucs2"
		| "ucs-2"
		| "utf16le"
		| "utf-16le"
		| "hex"
		| "base64"
		| "base64url"
		| "ascii"
		| "latin1"
		| "binary"
		| "buffer";

	/** Digest encoding accepted by hashers. */
	type DigestEncoding = "hex" | "base64" | "base64url" | "utf8" | "buffer";

	/** Structured-cloneable values accepted by worker and `postMessage` transfer lists. */
	type Transferable = ArrayBuffer | MessagePort | ReadableStream | WritableStream | TransformStream;

	/** Entry value of a `FormData` object. */
	type FormDataEntryValue = string | File;

	/** Input accepted by Bun hashing functions. */
	type HashInput = string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer;

	/** Binary data accepted by writers and compression helpers. */
	type BinaryInput = string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer;

	/** Chunk accepted by file writers and `Bun.write`. */
	type DataInput =
		| string
		| Uint8Array
		| ArrayBuffer
		| ArrayBufferView
		| Blob
		| BunFile
		| readonly (string | Uint8Array | ArrayBuffer | ArrayBufferView | Blob)[];

	/** Payload accepted by `Bun.write`. */
	type WriteData =
		| DataInput
		| File
		| Archive
		| Request
		| Response
		| ReadableStream<Uint8Array | string>
		| ArrayBufferLike;

	/** Request/response body accepted by Bun's fetch and server APIs. */
	type BodyInit =
		| string
		| ArrayBuffer
		| ArrayBufferView
		| Blob
		| FormData
		| URLSearchParams
		| ReadableStream<Uint8Array>
		| BunFile
		| null;

	/** Proxy configuration accepted by fetch and WebSocket options. */
	type FetchProxyOption =
		| string
		| URL
		| false
		| {
				/** Proxy URL. */
				url: string | URL;
				/** Extra headers sent to the proxy. */
				headers?: HeadersInit;
				/** Whether `NO_PROXY` hosts bypass the proxy. */
				respectNoProxy?: boolean;
		  };

	/** Result union returned by `ReadableStreamDefaultReader.read()`. */
	type ReadableStreamDefaultReadResult<T> =
		| { readonly done: false; readonly value: T }
		| { readonly done: true; readonly value?: undefined };

	/** Options accepted by `Bun.file`. */
	interface FileOptions {
		/** Override the MIME type reported by the file. */
		type?: string;
	}

	/** Options accepted by file writes. */
	interface WriteOptions {
		/** Create missing parent directories before writing. */
		createPath?: boolean;
		/** File mode in octal. */
		mode?: number;
		/** Buffer high-water mark for streaming writes. */
		highWaterMark?: number;
	}

	/** File stat metadata returned by `BunFile.stat()`. */
	interface FileStatInfo {
		dev: number;
		ino: number;
		mode: number;
		nlink: number;
		uid: number;
		gid: number;
		rdev: number;
		size: number;
		blksize: number;
		blocks: number;
		atimeMs: number;
		mtimeMs: number;
		ctimeMs: number;
		birthtimeMs: number;
		atime: Date;
		mtime: Date;
		ctime: Date;
		birthtime: Date;
		/** Optional MIME type override. */
		type?: string;
		isFile(): boolean;
		isDirectory(): boolean;
		isBlockDevice(): boolean;
		isCharacterDevice(): boolean;
		isSymbolicLink(): boolean;
		isFIFO(): boolean;
		isSocket(): boolean;
	}

	/** Sink for incremental file writes matching `Bun.FileSink`. */
	interface FileSink {
		/** Write a chunk and return the number of bytes queued. */
		write(chunk: string | Uint8Array | ArrayBufferView): number | Promise<number>;
		/** Flush buffered data to the underlying destination. */
		flush(): number | Promise<number>;
		/** Finish writing and close the sink. */
		end(): number | Promise<number>;
		/** Close the sink without flushing pending data if possible. */
		close(): void | Promise<void>;
		/** Start using the sink, optionally with a different high-water mark. */
		start(options?: { highWaterMark?: number }): FileSink;
		/** Keep the process alive while the sink is open. */
		ref(): void;
		/** Allow the process to exit while the sink is open. */
		unref(): void;
		/** Underlying sink identifier, when provided by the runtime. */
		readonly sinkId?: number;
		/** Return the underlying file descriptor, when available. */
		_getFd?(): number;
	}

	/** Bun-compatible file handle. */
	interface BunFile {
		/** Path or name associated with the file. */
		readonly name?: string;
		/** File size in bytes. */
		readonly size: number;
		/** MIME type derived from the path or slice. */
		readonly type: string;
		/** Last modification time in milliseconds since the epoch. */
		readonly lastModified: number;
		/** Read the file as UTF-8 text. */
		text(): Promise<string>;
		/** Read and parse the file as JSON. */
		json<T = unknown>(): Promise<T>;
		/** Read the file as an `ArrayBuffer`. */
		arrayBuffer(): Promise<ArrayBuffer>;
		/** Read the file as bytes. */
		bytes(): Promise<Uint8Array<ArrayBuffer>>;
		/** Read the file as a `Blob`. */
		blob(): Promise<Blob>;
		/** Stream the file contents as web-readable chunks. */
		stream(): ReadableStream<Uint8Array<ArrayBuffer>>;
		/** Decode the file as multipart form data. */
		formData(): Promise<FormData>;
		/** Check whether the file exists. */
		exists(): Promise<boolean>;
		/** Delete the file. */
		delete(): Promise<void>;
		/** Alias for `delete()`. */
		unlink(): Promise<void>;
		/** Create a streaming writer for the file. */
		writer(options?: { highWaterMark?: number }): FileSink;
		/** Return a view over a byte range of the file. */
		slice(begin?: number, end?: number, contentType?: string): BunFile;
		/** Return a view with an overridden content type. */
		slice(begin?: number, contentType?: string): BunFile;
		/** Return a view with an overridden content type. */
		slice(contentType?: string): BunFile;
		/** Write data to the file and return the number of bytes written. */
		write(data: DataInput, options?: WriteOptions): Promise<number>;
		/** Stat the underlying path. */
		stat(): Promise<FileStatInfo>;
		/** Blob-compatible string tag. */
		readonly [Symbol.toStringTag]?: string;
	}

	// ── hashing and crypto ────────────────────────────────────────────────────
	/** Callable hash function with the named algorithm variants exposed by `Bun.hash`. */
	interface HashFunction {
		(data: HashInput, seed?: number | bigint): bigint;
		wyhash(data: HashInput, seed?: number | bigint): bigint;
		xxHash32(data: HashInput, seed?: number): number;
		xxHash64(data: HashInput, seed?: number | bigint): bigint;
		xxHash3(data: HashInput, seed?: number | bigint): bigint;
		crc32(data: HashInput, seed?: number): number;
		adler32(data: HashInput, seed?: number): number;
		cityHash32(data: HashInput, seed?: number): number;
		cityHash64(data: HashInput, seed?: number | bigint): bigint;
		murmur32v3(data: HashInput, seed?: number): number;
		murmur64v2(data: HashInput, seed?: number | bigint): bigint;
	}

	/** Incremental cryptographic hasher instance matching `Bun.CryptoHasher`. */
	interface CryptoHasher {
		/** Algorithm name the hasher was constructed with. */
		readonly algorithm: string;
		/** Digest length in bytes. */
		readonly byteLength: number;
		/** Append data to the hash state and return the hasher for chaining. */
		update(input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer, inputEncoding?: Encoding): this;
		/** Clone the current hash state. */
		copy(): CryptoHasher;
		/** Finalize the hash as an encoded string. */
		digest(encoding: Exclude<DigestEncoding, "buffer">): string;
		/** Finalize the hash as bytes. */
		digest(): Uint8Array<ArrayBuffer>;
		/** Finalize the hash into a caller-supplied buffer. */
		digest(encoding: "buffer"): Uint8Array<ArrayBuffer>;
		/** Finalize the hash into a caller-supplied buffer. */
		digest(hashInto: Uint8Array): Uint8Array;
	}

	/** Constructor for incremental cryptographic hashers. */
	interface CryptoHasherConstructor {
		new (algorithm: string, hmacKey?: string | ArrayBufferView | ArrayBuffer): CryptoHasher;
		/** Run a one-shot hash over the input. */
		hash(algorithm: string, input: HashInput, encoding: Exclude<DigestEncoding, "buffer">): string;
		/** Run a one-shot hash into a caller-supplied buffer. */
		hash(algorithm: string, input: HashInput, hashInto: Uint8Array): Uint8Array;
		/** Run a one-shot hash returning raw bytes. */
		hash(algorithm: string, input: HashInput, encoding: "buffer"): Uint8Array<ArrayBuffer>;
		/** Run a one-shot hash returning raw bytes. */
		hash(algorithm: string, input: HashInput): Uint8Array<ArrayBuffer>;
		/** List of supported algorithm names. */
		readonly algorithms: readonly string[];
	}

	/** Incremental SHA-256 hasher instance matching `Bun.SHA256`. */
	interface SHA256 {
		/** Digest length in bytes. */
		readonly byteLength: number;
		/** Append data to the hash state and return the hasher for chaining. */
		update(input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer, inputEncoding?: Encoding): this;
		/** Clone the current hash state. */
		copy(): SHA256;
		/** Finalize the hash as an encoded string. */
		digest(encoding: Exclude<DigestEncoding, "buffer">): string;
		/** Finalize the hash as bytes. */
		digest(): Uint8Array<ArrayBuffer>;
		/** Finalize the hash into a caller-supplied buffer. */
		digest(hashInto: Uint8Array): Uint8Array;
	}

	/** Constructor for SHA-256 hashers with one-shot static `hash`. */
	interface SHA256Constructor {
		new (): SHA256;
		/** Run a one-shot SHA-256 hash over the input. */
		hash(
			input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
			encoding: Exclude<DigestEncoding, "buffer">,
		): string;
		/** Run a one-shot SHA-256 hash into a caller-supplied buffer. */
		hash(input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer, hashInto: Uint8Array): Uint8Array;
		/** Run a one-shot SHA-256 hash returning raw bytes. */
		hash(
			input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
			encoding?: "buffer",
		): Uint8Array<ArrayBuffer>;
		/** Run a one-shot SHA-256 hash returning raw bytes. */
		hash(input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer): Uint8Array<ArrayBuffer>;
	}

	/** Incremental SHA-1 hasher instance matching `Bun.SHA1`. */
	interface SHA1 {
		/** Digest length in bytes. */
		readonly byteLength: number;
		/** Append data to the hash state and return the hasher for chaining. */
		update(input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer, inputEncoding?: Encoding): this;
		/** Clone the current hash state. */
		copy(): SHA1;
		/** Finalize the hash as an encoded string. */
		digest(encoding: Exclude<DigestEncoding, "buffer">): string;
		/** Finalize the hash as bytes. */
		digest(): Uint8Array<ArrayBuffer>;
		/** Finalize the hash into a caller-supplied buffer. */
		digest(hashInto: Uint8Array): Uint8Array;
	}

	/** Constructor for SHA-1 hashers with one-shot static `hash`. */
	interface SHA1Constructor {
		new (): SHA1;
		/** Run a one-shot SHA-1 hash over the input. */
		hash(
			input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
			encoding: Exclude<DigestEncoding, "buffer">,
		): string;
		/** Run a one-shot SHA-1 hash into a caller-supplied buffer. */
		hash(input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer, hashInto: Uint8Array): Uint8Array;
		/** Run a one-shot SHA-1 hash returning raw bytes. */
		hash(
			input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
			encoding?: "buffer",
		): Uint8Array<ArrayBuffer>;
		/** Run a one-shot SHA-1 hash returning raw bytes. */
		hash(input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer): Uint8Array<ArrayBuffer>;
	}

	/** One-shot hash helper matching `Bun.sha`. */
	interface ShaFunction {
		/** Hash input and return an encoded digest string. */
		(input: HashInput, encoding: Exclude<DigestEncoding, "buffer">): string;
		/** Hash input into a caller-supplied buffer. */
		(input: HashInput, hashInto: Uint8Array): Uint8Array;
		/** Hash input and return raw digest bytes. */
		(input: HashInput, encoding: "buffer"): Uint8Array<ArrayBuffer>;
		/** Hash input and return raw digest bytes. */
		(input: HashInput): Uint8Array<ArrayBuffer>;
	}

	// ── utilities ─────────────────────────────────────────────────────────────
	/** Options accepted by `Bun.inspect`. */
	interface InspectOptions {
		/** Maximum nesting depth to print. */
		depth?: number;
		/** Whether to include ANSI colors in the output. */
		colors?: boolean;
		/** Sort object keys before printing. */
		sorted?: boolean;
		/** Compact array/object formatting. */
		compact?: boolean | number;
	}

	/** Inspect helper with Bun's attached `table` formatter. */
	interface InspectFunction {
		(value: unknown, options?: InspectOptions): string;
		/** Render tabular data as an aligned box-drawn table. */
		table(data: unknown, properties?: readonly string[] | Record<string, string>, options?: InspectOptions): string;
	}

	/** Options accepted by `Bun.which`. */
	interface WhichOptions {
		/** Override the `PATH` environment variable. */
		PATH?: string;
		/** Directory used to resolve relative commands. */
		cwd?: string;
	}

	/** Semver helper interface matching `Bun.semver`. */
	interface SemverApi {
		/** Check whether a version satisfies a range expression. */
		satisfies(version: string, range: string): boolean;
		/** Compare two versions, returning -1, 0, or 1. */
		order(a: string, b: string): -1 | 0 | 1;
	}

	/** Output formats accepted by `Bun.color`. */
	type ColorOutputFormat =
		| "css"
		| "ansi"
		| "ansi-16"
		| "ansi_16"
		| "ansi-256"
		| "ansi_256"
		| "ansi256"
		| "ansi-16m"
		| "ansi_16m"
		| "ansi-24bit"
		| "ansi-truecolor"
		| "hex"
		| "HEX"
		| "number"
		| "rgb"
		| "rgba"
		| "[rgb]"
		| "[rgba]"
		| "{rgb}"
		| "{rgba}"
		| "hsl";

	/** Parsed RGBA color with 0-255 channels and alpha in the 0-1 range. */
	interface ColorRGBA {
		r: number;
		g: number;
		b: number;
		a: number;
	}

	/** Input accepted by `Bun.color`. */
	type ColorInput =
		| string
		| number
		| { r?: number; g?: number; b?: number; a?: number }
		| [number, number, number]
		| [number, number, number, number];

	/** Color parser/formatter matching `Bun.color`. */
	interface ColorApi {
		(input: ColorInput, format: "[rgb]"): [number, number, number] | null;
		(input: ColorInput, format: "[rgba]"): [number, number, number, number] | null;
		(input: ColorInput, format: "{rgb}"): { r: number; g: number; b: number } | null;
		(input: ColorInput, format: "{rgba}"): ColorRGBA | null;
		(input: ColorInput, format: "number"): number | null;
		(input: ColorInput, format?: ColorOutputFormat): string | null;
	}

	/** Options accepted by `Bun.stringWidth`. */
	interface StringWidthOptions {
		/** Count ANSI escape codes as visible characters. */
		countAnsiEscapeCodes?: boolean;
		/** Treat ambiguous-width characters as one column wide. */
		ambiguousIsNarrow?: boolean;
		/** Measure per code point instead of per grapheme. */
		perCodePoint?: boolean;
	}

	/** Options accepted by `Bun.wrapAnsi`. */
	interface WrapAnsiOptions {
		/** Prefer breaking at word boundaries. */
		wordWrap?: boolean;
		/** Break words that exceed the width. */
		hard?: boolean;
		/** Trim whitespace around line breaks. */
		trim?: boolean;
	}

	// ── compression options ───────────────────────────────────────────────────
	/** Options accepted by synchronous zlib-compatible compression helpers. */
	interface CompressionOptions {
		/** Compression level. */
		level?: number;
		/** Implementation library, when selectable. */
		library?: "zlib" | "libdeflate";
		/** Window bits for deflate/inflate. */
		windowBits?: number;
		/** Compression strategy. */
		strategy?: number;
		/** Memory level. */
		memLevel?: number;
	}

	/** Options accepted by Zstandard compression helpers. */
	interface ZstdOptions {
		/** Compression level. */
		level?: number;
	}

	// ── structured formats ────────────────────────────────────────────────────
	/** Options accepted by `Bun.Glob.scan` and `scanSync`. */
	interface GlobScanOptions {
		/** Directory to scan. */
		cwd?: string;
		/** Include dot-prefixed entries. */
		dot?: boolean;
		/** Yield absolute paths. */
		absolute?: boolean;
		/** Yield only files (skip directories). */
		onlyFiles?: boolean;
		/** Follow directory symlinks during traversal. */
		followSymlinks?: boolean;
	}

	/** Constructor options for `Bun.Glob`. */
	interface GlobOptions extends GlobScanOptions {}

	/** Glob matcher and scanner instance. */
	interface Glob {
		/** Scan the filesystem asynchronously for matching entries. */
		scan(optionsOrCwd?: string | GlobScanOptions): AsyncIterableIterator<string>;
		/** Scan the filesystem synchronously for matching entries. */
		scanSync(optionsOrCwd?: string | GlobScanOptions): IterableIterator<string>;
		/** Check whether a path matches the glob pattern. */
		match(str: string): boolean;
	}

	/** Constructor for `Bun.Glob`. */
	interface GlobConstructor {
		new (pattern: string, options?: GlobOptions): Glob;
		prototype: Glob;
	}

	/** Return type of `Bun.JSONL.parseChunk`. */
	interface JsonlChunkResult {
		/** Successfully parsed values from complete lines. */
		values: unknown[];
		/** Number of bytes/characters consumed. */
		read: number;
		/** Whether the input was fully consumed. */
		done: boolean;
		/** Parse error for the first malformed complete line, if any. */
		error: SyntaxError | null;
	}

	/** JSON Lines parser matching `Bun.JSONL`. */
	interface JsonlApi {
		/** Parse every line of a JSONL document into an array. */
		parse(input: string | ArrayBufferView | ArrayBuffer): unknown[];
		/** Parse a chunk of JSONL, returning consumed offset and partial state. */
		parseChunk(input: string | ArrayBufferView | ArrayBuffer, start?: number, end?: number): JsonlChunkResult;
	}

	/** JSON5 parser and serializer matching `Bun.JSON5`. */
	interface Json5Api {
		/** Parse a JSON5 document. */
		parse(input: string): unknown;
		/** Serialize a value as JSON5. */
		stringify(input: unknown, replacer?: null, space?: string | number): string | undefined;
	}

	/** JSONC parser matching `Bun.JSONC`. */
	interface JsoncApi {
		/** Parse a JSON-with-comments document. */
		parse(input: string): unknown;
	}

	/** YAML parser and serializer matching `Bun.YAML`. */
	interface YamlApi {
		/** Parse a YAML document or stream. */
		parse(input: string | ArrayBufferView | ArrayBuffer | Blob): unknown;
		/** Serialize a value as YAML. */
		stringify(input: unknown, replacer?: null, space?: string | number): string;
	}

	/** TOML parser and serializer matching `Bun.TOML`. */
	interface TomlApi {
		/** Parse a TOML document. */
		parse(input: string | ArrayBufferView | ArrayBuffer | Blob): unknown;
		/** Serialize a value as TOML. */
		stringify(input: unknown, replacer?: null, space?: string | number): string | undefined;
	}

	/** XML parser and serializer matching `Bun.XML`. */
	interface XmlApi {
		/** Parse an XML document into Bun's non-compact node shape. */
		parse(input: string | ArrayBufferView | ArrayBuffer | Blob, options?: { compact?: false }): XML.Node;
		/** Parse an XML document into Bun's compact document shape. */
		parse(input: string | ArrayBufferView | ArrayBuffer | Blob, options: { compact: true }): XML.Document;
		/** Parse an XML document. */
		parse(
			input: string | ArrayBufferView | ArrayBuffer | Blob,
			options?: { compact?: boolean },
		): XML.Node | XML.Document;
		/** Serialize an XML node or document. */
		stringify(value: XML.Node | XML.Document, replacer?: null, space?: string | number): string;
	}

	namespace XML {
		/** Compact XML value. */
		type Value = string | Element;
		/** Compact XML element mapping. */
		interface Element {
			[key: string]: Value | Value[];
		}
		/** Compact XML document mapping root names to values. */
		interface Document {
			[rootName: string]: Value;
		}
		/** Non-compact XML element node. */
		interface Node {
			name: string;
			attributes: Record<string, string>;
			children: Array<string | Node>;
		}
	}

	// ── shell ─────────────────────────────────────────────────────────────────
	/** Result of awaiting a Bun shell invocation. */
	interface ShellOutput {
		/** Captured standard output bytes. */
		readonly stdout: Uint8Array;
		/** Captured standard error bytes. */
		readonly stderr: Uint8Array;
		/** Process exit code. */
		readonly exitCode: number;
		/** Decode captured stdout as text. */
		text(encoding?: string): string;
		/** Parse captured stdout as JSON. */
		json(): unknown;
		/** Captured stdout as an `ArrayBuffer`. */
		arrayBuffer(): Promise<ArrayBuffer>;
		/** Captured stdout as a `Blob`. */
		blob(): Promise<Blob>;
		/** Captured stdout as bytes. */
		bytes(): Uint8Array;
	}

	/** Promise-like result of a Bun shell template invocation. */
	interface ShellPromise extends Promise<ShellOutput> {
		/** Set the working directory for the command. */
		cwd(path: string): this;
		/** Set environment overrides for the command. */
		env(values: Record<string, string | undefined>): this;
		/** Discard command output from stdout/stderr. */
		quiet(isQuiet?: boolean): this;
		/** Do not throw on non-zero exit codes. */
		nothrow(): this;
		/** Throw on non-zero exit codes. */
		throws(shouldThrow?: boolean): this;
		/** Collect stdout as text. */
		text(encoding?: string): Promise<string>;
		/** Parse stdout as JSON. */
		json(): Promise<unknown>;
		/** Collect the first line of stdout. */
		line(): Promise<string>;
		/** Iterate stdout lines. */
		lines(): AsyncIterableIterator<string>;
		/** Collect stdout as an `ArrayBuffer`. */
		arrayBuffer(): Promise<ArrayBuffer>;
		/** Collect stdout as a `Blob`. */
		blob(): Promise<Blob>;
		/** Writable stdin stream for the command. */
		readonly stdin: WritableStream<Uint8Array>;
		/** Execute the command and resolve with its output. */
		run(): Promise<ShellOutput>;
	}

	/** Bun `$` shell template tag contract. */
	interface ShellTag {
		(pieces: TemplateStringsArray, ...expressions: unknown[]): ShellPromise;
		/** Escape a string for safe interpolation into shell syntax. */
		escape(input: string): string;
		/** Expand shell brace expressions. */
		braces(pattern: string): string[];
		/** Create or query a shell with a working directory. */
		cwd(newCwd?: string): ShellTag;
		/** Create or query a shell with environment overrides. */
		env(values?: Record<string, string | undefined>): ShellTag;
		/** Create a non-throwing shell. */
		nothrow(): ShellTag;
		/** Control throwing on non-zero exit codes. */
		throws(shouldThrow?: boolean): ShellTag;
	}

	// ── processes ─────────────────────────────────────────────────────────────
	/** Spawn options namespace mirroring `Bun.SpawnOptions.*`. */
	namespace SpawnOptions {
		/** Output destination accepted for stdout/stderr. */
		type Readable =
			| "pipe"
			| "inherit"
			| "ignore"
			| null
			| undefined
			| BunFile
			| ArrayBufferView
			| ArrayBuffer
			| number;
		/** Input source accepted for stdin. */
		type Writable =
			| "pipe"
			| "inherit"
			| "ignore"
			| null
			| undefined
			| BunFile
			| ArrayBufferView
			| ArrayBuffer
			| number
			| ReadableStream
			| Blob
			| Response
			| Request;

		/** Shared spawn options. */
		interface BaseOptions<In extends Writable, Out extends Readable, Err extends Readable> {
			/** Working directory for the child process. */
			cwd?: string;
			/** Environment variables for the child process. */
			env?: Record<string, string | undefined>;
			/** Explicit argument vector when spawning from an options object. */
			cmd?: string[];
			/** Override argv[0]. */
			argv0?: string;
			/** Explicit stdio triple. */
			stdio?: [In, Out, Err, ...(Readable | "socket-fd")[]];
			/** Standard input mode, descriptor, buffer, or stream. */
			stdin?: In;
			/** Standard output mode, descriptor, or file target. */
			stdout?: Out;
			/** Standard error mode, descriptor, or file target. */
			stderr?: Err;
			/** Hide the child console window on Windows. */
			windowsHide?: boolean;
			/** Do not quote arguments on Windows. */
			windowsVerbatimArguments?: boolean;
			/** Kill the child after this many milliseconds. */
			timeout?: number;
			/** Signal sent on timeout or abort. */
			killSignal?: string | number;
			/** Maximum buffered output for `spawnSync`. */
			maxBuffer?: number;
			/** Abort signal used to kill the child. */
			signal?: AbortSignal;
			/** Detached process group flag. */
			detached?: boolean;
			/** IPC callback for Bun IPC channels. */
			ipc?(message: unknown, subprocess: Subprocess<In, Out, Err>, handle?: unknown): void;
			/** Serialization mode for IPC channels. */
			serialization?: "json" | "advanced";
			/** Callback invoked when the process exits. */
			onExit?(
				subprocess: Subprocess<In, Out, Err>,
				exitCode: number | null,
				signalCode: string | number | null,
				error?: Error,
			): void | Promise<void>;
			/** Callback invoked when the IPC channel disconnects. */
			onDisconnect?(): void | Promise<void>;
		}

		/** Options accepted by `Bun.spawn`. */
		interface SpawnOptions<
			In extends Writable = Writable,
			Out extends Readable = Readable,
			Err extends Readable = Readable,
		> extends BaseOptions<In, Out, Err> {
			/** Spawn lazily (defer execution until awaited/used). */
			lazy?: boolean;
			/** Run the child under a pseudo-terminal. */
			terminal?: Terminal | TerminalOptions;
		}

		/** Options accepted by `Bun.spawnSync`. */
		interface SpawnSyncOptions<
			In extends Writable = Writable,
			Out extends Readable = Readable,
			Err extends Readable = Readable,
		> extends BaseOptions<In, Out, Err> {}

		/** Deprecated alias for `BaseOptions`. */
		type OptionsObject<In extends Writable, Out extends Readable, Err extends Readable> = BaseOptions<In, Out, Err>;

		/** Async stdio mapping for a child process stream. */
		type ReadableToIO<X extends Readable> = X extends "pipe" | undefined
			? ReadableStream<Uint8Array<ArrayBuffer>>
			: X extends BunFile | ArrayBufferView | number
				? number
				: undefined;

		/** Sync stdio mapping for a child process stream. */
		type ReadableToSyncIO<X extends Readable> = X extends "pipe" | undefined ? Uint8Array<ArrayBuffer> : undefined;

		/** Writable stdio value. */
		type WritableIO = FileSink | number | undefined;

		/** Stdin mapping for a child process. */
		type WritableToIO<X extends Writable> = X extends "pipe"
			? FileSink
			: X extends BunFile | ArrayBufferView | Blob | Request | Response | number
				? number
				: undefined;
	}

	/** Spawn options generic alias. */
	type SpawnOptions<
		In extends SpawnOptions.Writable = SpawnOptions.Writable,
		Out extends SpawnOptions.Readable = SpawnOptions.Readable,
		Err extends SpawnOptions.Readable = SpawnOptions.Readable,
	> = SpawnOptions.SpawnOptions<In, Out, Err>;

	/** Child process handle returned by `Bun.spawn`. */
	interface Subprocess<
		In extends SpawnOptions.Writable = SpawnOptions.Writable,
		Out extends SpawnOptions.Readable = SpawnOptions.Readable,
		Err extends SpawnOptions.Readable = SpawnOptions.Readable,
	> {
		/** Writable stdin sink when stdio is piped. */
		readonly stdin: SpawnOptions.WritableToIO<In>;
		/** Readable stdout stream when stdio is piped. */
		readonly stdout: SpawnOptions.ReadableToIO<Out>;
		/** Readable stderr stream when stdio is piped. */
		readonly stderr: SpawnOptions.ReadableToIO<Err>;
		/** Process identifier. */
		readonly pid: number;
		/** Promise resolving to the exit code. */
		readonly exited: Promise<number>;
		/** Exit code once the process has exited. */
		readonly exitCode: number | null;
		/** Signal name once terminated by a signal. */
		readonly signalCode: string | null;
		/** Whether the process was killed. */
		readonly killed: boolean;
		/** Send a signal or kill the process. */
		kill(exitCode?: number | string): void;
		/** Keep the process alive. */
		ref(): void;
		/** Allow the process to exit. */
		unref(): void;
		/** Send a message over the IPC channel. */
		send(message: unknown): void;
		/** Close the IPC channel. */
		disconnect(): void;
		/** Async disposer that kills and waits for the process. */
		[Symbol.asyncDispose](): Promise<void>;
	}

	/** Result of `Bun.spawnSync`. */
	interface SyncSubprocess {
		/** Exit code of the process. */
		readonly exitCode: number;
		/** Whether the process exited successfully. */
		readonly success: boolean;
		/** Captured standard output. */
		readonly stdout: Uint8Array<ArrayBuffer>;
		/** Captured standard error. */
		readonly stderr: Uint8Array<ArrayBuffer>;
		/** Signal name when terminated by a signal. */
		readonly signalCode: string | null;
		/** Error raised while spawning, if any. */
		readonly error?: Error;
		/** PID of the child process. */
		readonly pid: number;
	}

	// ── WebSockets and servers ────────────────────────────────────────────────
	/** Constructor options for `Bun.WebSocket` clients and `Bun.serve` WebSockets. */
	interface WebSocketOptions<T = undefined> {
		/** Headers sent with the WebSocket upgrade request. */
		headers?: HeadersInit | Record<string, string | string[] | undefined> | Array<[string, string]>;
		/** Proxy configuration for the client connection. */
		proxy?: FetchProxyOption;
		/** Subprotocols to offer. */
		protocols?: string | string[];
		/** TLS options for the client connection. */
		tls?: Record<string, unknown> | boolean;
		/** Server WebSocket lifecycle handler. */
		handler?: WebSocketHandler<T>;
		/** Idle timeout in seconds. */
		idleTimeout?: number;
		/** Maximum incoming payload size in bytes. */
		maxPayloadLength?: number;
		/** Backpressure limit in bytes. */
		backpressureLimit?: number;
		/** Close the connection when the backpressure limit is reached. */
		closeOnBackpressureLimit?: boolean;
		/** Send periodic ping frames. */
		sendPings?: boolean;
		/** Deliver published messages to the publishing socket as well. */
		publishToSelf?: boolean;
		/** Enable per-message deflate compression. */
		perMessageDeflate?: boolean | { compressionToggle?: boolean; compressOnlyWhenText?: boolean; level?: number };
	}

	/** Server-side WebSocket connection passed to Bun WebSocket handlers. */
	interface ServerWebSocket<T = undefined> {
		/** Per-connection user data. */
		data: T;
		/** Numeric ready state (1 = open). */
		readonly readyState: number;
		/** Remote peer address string. */
		readonly remoteAddress?: string;
		/** Send a text, binary, or typed-array message. */
		send(data: string | ArrayBufferView | ArrayBuffer | Blob, compress?: boolean): number;
		/** Close the connection with an optional code and reason. */
		close(code?: number, reason?: string): void;
		/** Immediately terminate the connection. */
		terminate(): void;
		/** Send a ping frame. */
		ping?(data?: string | Uint8Array, compress?: boolean): number;
		/** Send a pong frame. */
		pong?(data?: string | Uint8Array, compress?: boolean): number;
		/** Subscribe to a broadcast topic. */
		subscribe(topic: string): void;
		/** Unsubscribe from a broadcast topic. */
		unsubscribe(topic: string): void;
		/** Publish a binary or text message to a topic. */
		publish(topic: string, data: string | ArrayBufferView | ArrayBuffer, compress?: boolean): number;
		/** Publish a text message to a topic. */
		publishText(topic: string, data: string, compress?: boolean): number;
		/** Publish a binary message to a topic. */
		publishBinary(topic: string, data: Uint8Array, compress?: boolean): number;
		/** Check whether the socket is subscribed to a topic. */
		isSubscribed(topic: string): boolean;
		/** Batch multiple sends into a single corked write. */
		cork(cb: () => void): void;
		/** Binary type for incoming messages. */
		binaryType?: string;
	}

	/** Lifecycle handler for Bun server WebSockets. */
	interface WebSocketHandler<T = unknown> {
		/** Default per-connection user data. */
		data?: T;
		/** Called when the socket opens. */
		open?(ws: ServerWebSocket<T>): void | Promise<void>;
		/** Called for each incoming message. */
		message?(ws: ServerWebSocket<T>, message: string | Uint8Array): void | Promise<void>;
		/** Called when the socket closes. */
		close?(ws: ServerWebSocket<T>, code: number, reason: string): void | Promise<void>;
		/** Called when the socket drain event fires. */
		drain?(ws: ServerWebSocket<T>): void | Promise<void>;
		/** Called when a ping frame arrives. */
		ping?(ws: ServerWebSocket<T>, data: Uint8Array): void | Promise<void>;
		/** Called when a pong frame arrives. */
		pong?(ws: ServerWebSocket<T>, data: Uint8Array): void | Promise<void>;
		/** Idle timeout in seconds. */
		idleTimeout?: number;
		/** Maximum incoming payload size in bytes. */
		maxPayloadLength?: number;
		/** Backpressure limit in bytes. */
		backpressureLimit?: number;
		/** Close the connection when the backpressure limit is reached. */
		closeOnBackpressureLimit?: boolean;
		/** Send periodic ping frames. */
		sendPings?: boolean;
		/** Deliver published messages to the publishing socket as well. */
		publishToSelf?: boolean;
		/** Enable per-message deflate compression. */
		perMessageDeflate?: boolean | { compressionToggle?: boolean; compressOnlyWhenText?: boolean; level?: number };
	}

	/** Client-side WebSocket matching Bun's extended WebSocket implementation. */
	interface WebSocket extends EventTarget {
		/** The URL of the WebSocket connection. */
		readonly url: string;
		/** Current connection state. */
		readonly readyState: number;
		/** Type used for incoming binary messages. */
		binaryType: string;
		/** Bytes queued for sending. */
		readonly bufferedAmount: number;
		/** Negotiated subprotocol. */
		readonly protocol: string;
		/** Called when the connection opens. */
		onopen: ((event: Event) => void) | null;
		/** Called for each incoming message. */
		onmessage: ((event: MessageEvent) => void) | null;
		/** Called on connection errors. */
		onerror: ((event: Event) => void) | null;
		/** Called when the connection closes. */
		onclose: ((event: CloseEvent) => void) | null;
		/** Send a text or binary message. */
		send(data: string | ArrayBufferView | ArrayBuffer | Blob): void;
		/** Close the connection. */
		close(code?: number, reason?: string): void;
		/** Send an application-level ping frame. */
		ping?(data?: string | Uint8Array): number;
		/** Send an application-level pong frame. */
		pong?(data?: string | Uint8Array): number;
		/** Immediately terminate the connection. */
		terminate?(): void;
	}

	/** Constructor for Bun's WebSocket client. */
	interface WebSocketConstructor {
		new (url: string | URL, protocols?: string | string[] | WebSocketOptions): WebSocket;
		prototype: WebSocket;
		readonly CONNECTING: number;
		readonly OPEN: number;
		readonly CLOSING: number;
		readonly CLOSED: number;
	}

	/** Raw TCP/UDP/Unix socket returned by Bun socket APIs. */
	interface Socket<T = undefined> {
		/** Per-connection user data. */
		data: T;
		/** Numeric ready state. */
		readonly readyState?: number;
		/** Queue bytes or text for writing. */
		write(data: string | Uint8Array | ArrayBufferView): number | boolean;
		/** End the writable side of the socket. */
		end(data?: string | Uint8Array): void;
		/** Flush pending writes. */
		flush(): number | Promise<number> | void;
		/** Close the socket gracefully. */
		close(): void;
		/** Immediately terminate the socket. */
		terminate(): void;
		/** Set a timeout handler delay in seconds. */
		timeout(seconds: number): void;
		/** Keep the process alive while the socket is open. */
		ref(): void;
		/** Allow the process to exit while the socket is open. */
		unref(): void;
		/** Explicit resource management disposer. */
		[Symbol.dispose](): void;
	}

	/** Lifecycle handler for Bun TCP/UDP/Unix sockets. */
	interface SocketHandler<T = unknown> {
		/** Called once the socket is connected. */
		open?(socket: Socket<T>): void | Promise<void>;
		/** Called with each incoming chunk of data. */
		data?(socket: Socket<T>, data: Uint8Array): void | Promise<void> | number;
		/** Called when the socket closes. */
		close?(socket: Socket<T>, error?: Error | null): void;
		/** Called when the write buffer drains. */
		drain?(socket: Socket<T>): void;
		/** Called on socket errors. */
		error?(socket: Socket<T>, error: Error): void;
		/** Called when a connection attempt fails. */
		connectError?(socket: Socket<T>, error: Error): void;
		/** Called when the socket times out. */
		timeout?(socket: Socket<T>): void;
		/** Choose the binary chunk representation. */
		binaryType?: "buffer" | "arraybuffer" | "uint8array" | "text";
	}

	/** TCP socket listener returned by `Bun.listen`. */
	interface TCPSocketListener<T = unknown> {
		/** Bound port. */
		readonly port: number;
		/** Bound hostname. */
		readonly hostname: string;
		/** Unix socket path when listening on a Unix domain socket. */
		readonly unix?: string;
		/** Stop accepting new connections. */
		stop(closeActiveConnections?: boolean): void;
		/** Keep the process alive. */
		ref(): void;
		/** Allow the process to exit. */
		unref(): void;
		/** Reload socket handlers. */
		reload(options: { socket: SocketHandler<T> } | ListenOptions<T>): void;
		/** Explicit resource management disposer. */
		[Symbol.dispose](): void;
	}

	/** Options accepted by `Bun.listen`. */
	interface ListenOptions<T = undefined> {
		/** Hostname to bind. */
		hostname?: string;
		/** Port to bind. */
		port?: number;
		/** Unix socket path to bind. */
		unix?: string;
		/** Socket lifecycle handlers. */
		socket: SocketHandler<T>;
		/** TLS configuration. */
		tls?: Record<string, unknown> | boolean;
		/** Default per-connection user data. */
		data?: T;
		/** Allow half-open connections. */
		allowHalfOpen?: boolean;
		/** Exclusive bind flag. */
		exclusive?: boolean;
		/** Reuse address/port flag. */
		reusePort?: boolean;
		/** Bind IPv6 only. */
		ipv6Only?: boolean;
	}

	/** Options accepted by `Bun.connect`. */
	interface ConnectOptions<T = undefined> {
		/** Hostname to connect to. */
		hostname?: string;
		/** Port to connect to. */
		port?: number;
		/** Unix socket path to connect to. */
		unix?: string;
		/** Socket lifecycle handlers. */
		socket: SocketHandler<T>;
		/** TLS configuration. */
		tls?: boolean | Record<string, unknown>;
		/** Initial per-connection user data. */
		data?: T;
		/** Allow half-open connections. */
		allowHalfOpen?: boolean;
		/** Exclusive connection flag. */
		exclusive?: boolean;
		/** Reuse address/port flag. */
		reusePort?: boolean;
		/** Connect using IPv6 only. */
		ipv6Only?: boolean;
	}

	/** Options accepted by `Bun.serve`. */
	interface ServeOptions<T = undefined> {
		/** Port to listen on. */
		port?: number | string;
		/** Hostname to bind. */
		hostname?: string;
		/** Request handler. */
		fetch?(request: Request, server: Server<T>): Response | Promise<Response | undefined> | undefined;
		/** WebSocket upgrade handler and server options. */
		websocket?: WebSocketHandler<T> & Omit<WebSocketOptions<T>, "handler">;
		/** Static route table. */
		routes?: Record<string, unknown>;
		/** TLS configuration. */
		tls?: Record<string, unknown> | Record<string, unknown>[];
		/** Error handler. */
		error?(error: Error): Response | Promise<Response> | void | Promise<void>;
		/** Development mode toggle or details. */
		development?: boolean | { hmr?: boolean; console?: boolean; allowedHosts?: string[] | true };
		/** Idle timeout in seconds. */
		idleTimeout?: number;
		/** Unix socket path to bind. */
		unix?: string;
		/** Maximum request body size in bytes. */
		maxRequestBodySize?: number;
		/** Reuse address/port flag. */
		reusePort?: boolean;
	}

	/** Server returned by `Bun.serve`. */
	interface Server<T = undefined> {
		/** Bound port, when listening on TCP. */
		readonly port?: number;
		/** Bound hostname. */
		readonly hostname?: string;
		/** Server base URL. */
		readonly url: URL;
		/** Stop the server and wait for active connections to close. */
		stop(closeActiveConnections?: boolean): Promise<void>;
		/** Close idle keep-alive connections. */
		closeIdleConnections(): number;
		/** Reload the server handler/options without rebinding. */
		reload(options: Partial<ServeOptions<T>>): Server<T>;
		/** Execute a fetch against the server. */
		fetch(request: Request | string | URL, init?: RequestInit): Response | Promise<Response>;
		/** Upgrade a request to a WebSocket. */
		upgrade(request: Request, options?: { data?: T; headers?: HeadersInit }): boolean;
		/** Resolve a request's remote address. */
		requestIP(request: Request): { address: string; port: number; family: string } | null;
		/** Override the idle timeout for a single request. */
		timeout(request: Request, seconds: number): void;
		/** Publish a message to a WebSocket topic. */
		publish(topic: string, data: string | ArrayBufferView | ArrayBuffer, compress?: boolean): number;
		/** Number of subscribers to a WebSocket topic. */
		subscriberCount(topic: string): number;
		/** Keep the process alive while the server is open. */
		ref(): void;
		/** Allow the process to exit while the server is open. */
		unref(): void;
		/** Number of in-flight requests. */
		pendingRequests: number;
		/** Number of open WebSocket connections. */
		pendingWebSockets: number;
		/** Explicit resource management disposer. */
		[Symbol.dispose](): void;
	}

	// ── cookies ───────────────────────────────────────────────────────────────
	/** Cookie initialization options matching `Bun.Cookie`. */
	interface CookieInit {
		/** Cookie name. */
		name: string;
		/** Cookie value. */
		value?: string;
		/** Optional cookie domain. */
		domain?: string;
		/** Cookie path; defaults to `/`. */
		path?: string;
		/** Expiration date. */
		expires?: Date | number | string;
		/** Max-age in seconds. */
		maxAge?: number;
		/** Secure-only flag. */
		secure?: boolean;
		/** HTTP-only flag. */
		httpOnly?: boolean;
		/** SameSite policy. */
		sameSite?: "strict" | "lax" | "none" | "Strict" | "Lax" | "None";
		/** Partitioned flag. */
		partitioned?: boolean;
	}

	/** Cookie instance matching `Bun.Cookie`. */
	interface Cookie {
		/** Cookie name. */
		name: string;
		/** Cookie value. */
		value: string;
		/** Optional cookie domain. */
		domain?: string;
		/** Cookie path. */
		path: string;
		/** Optional expiration date. */
		expires?: Date;
		/** Optional max-age in seconds. */
		maxAge?: number;
		/** Whether the cookie is secure-only. */
		secure: boolean;
		/** Whether the cookie is HTTP-only. */
		httpOnly: boolean;
		/** SameSite policy. */
		sameSite: "strict" | "lax" | "none";
		/** Whether the cookie is partitioned. */
		partitioned: boolean;
		/** Check whether the cookie has expired. */
		isExpired(now?: number): boolean;
		/** Serialize the cookie for a `Set-Cookie` header. */
		serialize(): string;
		/** Serialize the cookie for a `Set-Cookie` header. */
		toString(): string;
		/** Return a plain object representation. */
		toJSON(): Record<string, unknown>;
	}

	/** Cookie constructor matching `Bun.Cookie`. */
	interface CookieConstructor {
		new (name: string, value: string, options?: Partial<CookieInit>): Cookie;
		new (cookieString: string): Cookie;
		new (init?: CookieInit): Cookie;
		/** Parse a serialized cookie string into a cookie. */
		parse(cookieString: string): Cookie;
		/** Create a cookie from a name, value, and options. */
		from(name: string, value: string, options?: CookieInit): Cookie;
	}

	/** Cookie jar matching `Bun.CookieMap`. */
	interface CookieMap extends Iterable<[string, string]> {
		/** Get a cookie value by name. */
		get(name: string): string | null;
		/** Check whether a cookie exists. */
		has(name: string): boolean;
		/** Set a cookie by name and value. */
		set(name: string, value: string, options?: CookieInit): void;
		/** Set a cookie from an options object. */
		set(options: CookieInit): void;
		/** Delete a cookie by name. */
		delete(name: string): void;
		/** Return the `Set-Cookie` headers for pending changes. */
		toSetCookieHeaders(): string[];
		/** Return a plain object of cookie name/value pairs. */
		toJSON(): Record<string, string>;
		/** Iterate cookie name/value pairs. */
		entries(): IterableIterator<[string, string]>;
		/** Iterate cookie names. */
		keys(): IterableIterator<string>;
		/** Iterate cookie values. */
		values(): IterableIterator<string>;
		/** Iterate cookie name/value pairs. */
		[Symbol.iterator](): IterableIterator<[string, string]>;
		/** Number of cookies in the jar. */
		readonly size: number;
	}

	/** Constructor for `Bun.CookieMap`. */
	interface CookieMapConstructor {
		new (init?: string[][] | Record<string, string> | string | Headers): CookieMap;
		prototype: CookieMap;
	}

	// ── terminal ──────────────────────────────────────────────────────────────
	/** Options accepted by `new Bun.Terminal(...)`. */
	interface TerminalOptions {
		/** Terminal column count. */
		cols?: number;
		/** Terminal row count. */
		rows?: number;
		/** Terminal device name. */
		name?: string;
		/** Called when the terminal receives output. */
		data?(terminal: Terminal, data: Uint8Array): void;
		/** Called when the terminal closes. */
		exit?(terminal: Terminal, exitCode: number, signal: string | null): void;
		/** Called when the terminal is drained. */
		drain?(terminal: Terminal): void;
		/** Desired output buffer size. */
		desiredSize?: number;
	}

	/** Pseudo-terminal matching `Bun.Terminal`. */
	interface Terminal {
		/** Whether the terminal is closed. */
		readonly closed: boolean;
		/** Write data to the terminal's input side. */
		write(data: string | ArrayBufferView | ArrayBuffer): number;
		/** Resize the terminal. */
		resize(cols: number, rows: number): void;
		/** Toggle raw mode. */
		setRawMode(enabled: boolean): void;
		/** Keep the process alive while the terminal is open. */
		ref(): void;
		/** Allow the process to exit while the terminal is open. */
		unref(): void;
		/** Close the terminal. */
		close(): Promise<void> | void;
		/** Async disposer that closes the terminal. */
		[Symbol.asyncDispose](): Promise<void>;
	}

	/** Constructor for `Bun.Terminal`. */
	interface TerminalConstructor {
		new (options: TerminalOptions): Terminal;
		prototype: Terminal;
	}

	// ── secrets ───────────────────────────────────────────────────────────────
	/** Keychain secrets API matching `Bun.secrets`. */
	interface SecretsApi {
		/** Read a secret value, or null when missing. */
		get(options: { service: string; name: string }): Promise<string | null>;
		/** Store a secret value. */
		set(options: { service: string; name: string; value: string }): Promise<void>;
		/** Delete a secret value. */
		delete(options: { service: string; name: string }): Promise<boolean>;
	}

	// ── SQL ───────────────────────────────────────────────────────────────────
	/** Bun SQL client matching `new Bun.SQL(...)` and tagged-template queries. */
	interface SQL {
		/** Run a tagged-template SQL query. */
		<T = unknown>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]>;
		/** Run a SQL query string. */
		(query: string, values?: unknown[]): Promise<unknown[]>;
		/** Run a raw SQL query. */
		unsafe<T = unknown>(query: string, values?: unknown[]): Promise<T[]>;
		/** Run a callback inside a transaction. */
		transaction<T>(callback: (transaction: SQL) => T | Promise<T>): Promise<T>;
		/** Start a transaction. */
		begin<T>(callback: (transaction: SQL) => T | Promise<T>): Promise<T>;
		/** Close the connection pool. */
		close(options?: { timeout?: number } | number): Promise<void>;
		/** Close the connection pool. */
		end(options?: { timeout?: number } | number): Promise<void>;
		/** Wait for the connection to be ready. */
		connect(): Promise<SQL>;
		/** Flush pending work. */
		flush(): void;
		/** Resolved connection options. */
		readonly options: { adapter?: string; [key: string]: unknown };
		/** Async disposer that closes the client. */
		[Symbol.asyncDispose](): Promise<void>;
	}

	/** Constructor for `Bun.SQL`. */
	interface SQLConstructor {
		new (connectionString: string | URL, options?: Record<string, unknown>): SQL;
		new (options?: Record<string, unknown>): SQL;
	}

	// ── images ────────────────────────────────────────────────────────────────
	namespace Image {
		/** Image format name. */
		type Format = "jpeg" | "png" | "webp" | "heic" | "avif" | "bmp" | "tiff" | "gif";
		/** Resampling filter. */
		type Filter =
			| "nearest"
			| "box"
			| "bilinear"
			| "linear"
			| "cubic"
			| "mitchell"
			| "lanczos2"
			| "lanczos3"
			| "mks2013"
			| "mks2021";
		/** Options for decoding an image. */
		interface ConstructorOptions {
			/** Maximum allowed pixel count. */
			maxPixels?: number;
			/** Auto-orient according to EXIF. */
			autoOrient?: boolean;
		}
		/** Options for resizing. */
		interface ResizeOptions {
			/** Target width. */
			width?: number;
			/** Target height. */
			height?: number;
			/** Resampling filter. */
			filter?: Filter;
			/** Fit strategy. */
			fit?: "fill" | "inside";
			/** Do not enlarge images smaller than the target. */
			withoutEnlargement?: boolean;
		}
		/** Crop rectangle. */
		interface CropOptions {
			left?: number;
			top?: number;
			width?: number;
			height?: number;
		}
		/** Decoded image metadata. */
		interface Metadata {
			width: number;
			height: number;
			format: Format;
		}
	}

	/** Image pipeline instance matching `Bun.Image`. */
	interface Image {
		/** Decode and inspect image dimensions and format. */
		metadata(): Promise<Image.Metadata>;
		/** Resize the image. */
		resize(widthOrOptions: number | Image.ResizeOptions, height?: number, options?: Image.ResizeOptions): this;
		/** Crop the image. */
		crop(options: Image.CropOptions): this;
		/** Crop the image. */
		crop(left: number, top: number, width: number, height: number): this;
		/** Rotate the image in degrees. */
		rotate(angle: number): this;
		/** Flip vertically. */
		flip(): this;
		/** Flop horizontally. */
		flop(): this;
		/** Convert to grayscale. */
		grayscale(): this;
		/** Select PNG output. */
		png(options?: Record<string, unknown>): this;
		/** Select JPEG output. */
		jpeg(options?: { quality?: number; progressive?: boolean; maxBytes?: number }): this;
		/** Select WebP output. */
		webp(options?: { quality?: number; lossless?: boolean }): this;
		/** Encode the image to bytes. */
		toBuffer(format?: string, options?: Record<string, unknown>): Promise<Uint8Array<ArrayBuffer>>;
		/** Encode the image to a `Blob`. */
		toBlob(format?: string, options?: Record<string, unknown>): Promise<Blob>;
		/** Encode the image to bytes. */
		bytes(): Promise<Uint8Array<ArrayBuffer>>;
		/** Encode the image as a Base64 string. */
		toBase64(): Promise<string>;
	}

	/** Constructor for `Bun.Image`. */
	interface ImageConstructor {
		new (
			input: Uint8Array | ArrayBuffer | ArrayBufferView | Blob | string | BunFile,
			options?: Image.ConstructorOptions,
		): Image;
		prototype: Image;
	}

	// ── archives ──────────────────────────────────────────────────────────────
	/** Input accepted when constructing or writing an archive. */
	type ArchiveInput = Blob | ArrayBufferView | ArrayBufferLike | string | Record<string, unknown>;

	/** Archive reader/writer matching `Bun.Archive`. */
	interface Archive {
		/** Read archive entries as files, optionally filtered by glob. */
		files(glob?: string | readonly string[]): Promise<Map<string, File>>;
		/** Serialize the archive to bytes. */
		bytes(): Promise<Uint8Array<ArrayBuffer>>;
		/** Serialize the archive to a `Blob`. */
		blob(): Promise<Blob>;
		/** Extract archive entries into a target directory. */
		extract(
			target: string,
			options?: { glob?: string | readonly string[] } | string | readonly string[],
		): Promise<number>;
	}

	/** Constructor for `Bun.Archive` including static `write`. */
	interface ArchiveConstructor {
		new (input: ArchiveInput, options?: Record<string, unknown>): Archive;
		prototype: Archive;
		/** Create and write an archive to a path. */
		write(
			path: string,
			data: ArchiveInput | Archive,
			options?: { compress?: "gzip" | "deflate" | boolean; [key: string]: unknown },
		): Promise<void>;
	}

	// ── transpiler ────────────────────────────────────────────────────────────
	/** Loader name accepted by `Bun.Transpiler`. */
	type JavascriptLoader = "js" | "jsx" | "ts" | "tsx" | "json" | "toml" | "text" | "file" | "napi" | "wasm" | "object";

	/** Options accepted by `new Bun.Transpiler(...)`. */
	interface TranspilerOptions {
		/** Default loader for transformed sources. */
		loader?: JavascriptLoader;
		/** Compile-time define replacements. */
		define?: Record<string, string>;
		/** Build target. */
		target?: string;
		/** Path or inline tsconfig overrides. */
		tsconfig?: string | Record<string, unknown>;
	}

	/** Import descriptor returned by `Bun.Transpiler.scan`. */
	interface TranspilerImport {
		path: string;
		kind: string;
	}

	/** Source transpiler matching `Bun.Transpiler`. */
	interface Transpiler {
		/** Transpile source asynchronously. */
		transform(code: string | Uint8Array, loader?: JavascriptLoader): Promise<string>;
		/** Transpile source synchronously. */
		transformSync(code: string | Uint8Array, loader?: JavascriptLoader): string;
		/** Scan exports and imports of a module. */
		scan(code: string | Uint8Array): { exports: string[]; imports: TranspilerImport[] };
		/** Scan imports of a module. */
		scanImports(code: string | Uint8Array): TranspilerImport[];
	}

	/** Constructor for `Bun.Transpiler`. */
	interface TranspilerConstructor {
		new (options?: TranspilerOptions): Transpiler;
		prototype: Transpiler;
	}

	// ── plugins and builds ────────────────────────────────────────────────────
	/** Arguments passed to a build plugin's `onLoad` callback. */
	interface OnLoadArgs {
		path: string;
		namespace: string;
		loader?: string;
		[key: string]: unknown;
	}

	/** Result returned by a build plugin's `onLoad` callback. */
	interface OnLoadResult {
		contents?: string | Uint8Array;
		loader?: JavascriptLoader | string;
		exports?: Record<string, unknown>;
		resolveDir?: string;
		[key: string]: unknown;
	}

	/** Callback for a build plugin's `onLoad` hook. */
	type OnLoadCallback<Result = OnLoadResult | undefined> = (args: OnLoadArgs) => Result | Promise<Result>;

	/** Arguments passed to a build plugin's `onResolve` callback. */
	interface OnResolveArgs {
		path: string;
		importer?: string;
		namespace?: string;
		resolveDir?: string;
		kind?: string;
		[key: string]: unknown;
	}

	/** Result returned by a build plugin's `onResolve` callback. */
	interface OnResolveResult {
		path: string;
		namespace?: string;
		external?: boolean;
		sideEffects?: boolean;
		[key: string]: unknown;
	}

	/** Build target name. */
	type Target = "bun" | "node" | "browser" | "neutral";

	/** Output format name. */
	type Format = "esm" | "cjs" | "iife";

	/** Hook constraints for `onLoad`/`onResolve`. */
	interface PluginConstraints {
		filter: RegExp;
		namespace?: string;
	}

	/** Builder object passed to a `BunPlugin`'s `setup` callback. */
	interface BunPluginBuilder {
		/** Register a module resolution hook. */
		onResolve(
			constraints: PluginConstraints,
			callback: (args: OnResolveArgs) => OnResolveResult | undefined | Promise<OnResolveResult | undefined>,
		): void;
		/** Register a module loading hook. */
		onLoad(constraints: PluginConstraints, callback: OnLoadCallback): void;
		/** Register a build-start hook. */
		onStart?(callback: () => void | Promise<void>): void;
		/** Register a build-end hook. */
		onEnd?(callback: (result: BuildOutput) => void | Promise<void>): void;
		/** Register a cleanup hook. */
		onDispose?(callback: () => void | Promise<void>): void;
	}

	/** Plugin object accepted by `Bun.plugin` and `Bun.build`. */
	interface BunPlugin {
		/** Human-readable plugin name. */
		name: string;
		/** Optional plugin target. */
		target?: Target;
		/** Register hooks on the builder. */
		setup(build: BunPluginBuilder): void | Promise<void>;
	}

	namespace Build {
		/** Cross-compilation target accepted by `build.compile.target`. */
		type CompileTarget =
			| "bun-darwin-arm64"
			| "bun-darwin-x64"
			| "bun-darwin-x64-baseline"
			| "bun-linux-arm64"
			| "bun-linux-arm64-musl"
			| "bun-linux-x64"
			| "bun-linux-x64-baseline"
			| "bun-linux-x64-musl"
			| "bun-linux-x64-musl-baseline"
			| "bun-windows-arm64"
			| "bun-windows-x64"
			| "bun-windows-x64-baseline";
	}

	/** Options for `Bun.build`. */
	interface BuildConfig {
		/** Entrypoint paths. */
		entrypoints: string[] | string;
		/** Output directory. */
		outdir?: string;
		/** Root directory for relative paths. */
		root?: string;
		/** Build target. */
		target?: Target;
		/** Output module format. */
		format?: Format;
		/** Emit precompiled bytecode. */
		bytecode?: boolean;
		/** Enable code splitting. */
		splitting?: boolean;
		/** Output naming templates. */
		naming?: string | { entry?: string; chunk?: string; asset?: string };
		/** Minification options. */
		minify?: boolean | { whitespace?: boolean; syntax?: boolean; identifiers?: boolean; keepNames?: boolean };
		/** Keep these modules external. */
		external?: string[];
		/** Compile-time define replacements. */
		define?: Record<string, string>;
		/** Sourcemap mode. */
		sourcemap?: "none" | "inline" | "external" | "linked";
		/** Extra virtual files exposed to the build. */
		files?: Record<string, Blob | Uint8Array | ArrayBuffer | string>;
		/** Build plugins. */
		plugins?: BunPlugin[];
		/** Standalone executable compilation options. */
		compile?:
			| boolean
			| {
					/** Cross-compilation target or platform/arch pair. */
					target?: Build.CompileTarget | { platform?: string; arch?: string };
					/** Path to the Bun executable used as the compile base. */
					executablePath?: string;
					/** Output executable path. */
					outfile?: string;
					/** Extra arguments forwarded to Bun's runtime. */
					execArgv?: string[];
					/** Skip built-in codesigning on macOS. */
					skipBuiltinCodesign?: boolean;
					/** Autoload bunfig.toml at runtime. */
					autoloadBunfig?: boolean;
					/** Autoload .env at runtime. */
					autoloadDotenv?: boolean;
					/** Autoload tsconfig.json at runtime. */
					autoloadTsconfig?: boolean;
					/** Autoload package.json at runtime. */
					autoloadPackageJson?: boolean;
					/** Additional compiler options. */
					[key: string]: unknown;
			  };
		/** Throw on build errors instead of returning `success: false`. */
		throw?: boolean;
		/** Additional runtime-specific options. */
		[key: string]: unknown;
	}

	/** Single artifact produced by `Bun.build`. */
	interface BuildArtifact {
		/** Output path. */
		path: string;
		/** Artifact kind (`entry-point`, `chunk`, `asset`, etc.). */
		kind: string;
		/** Content hash, when available. */
		hash?: string;
		/** Read the artifact as text. */
		text(): Promise<string>;
		/** Read the artifact as an `ArrayBuffer`. */
		arrayBuffer(): Promise<ArrayBuffer>;
		/** Read the artifact as bytes. */
		bytes(): Promise<Uint8Array<ArrayBuffer>>;
		/** Read the artifact as a `Blob`. */
		blob(): Promise<Blob>;
		/** Additional runtime-specific fields. */
		[key: string]: unknown;
	}

	/** Diagnostic message produced by `Bun.build`. */
	interface BuildMessage {
		/** Human-readable diagnostic text. */
		message: string;
		/** Diagnostic severity level. */
		level?: string;
	}

	/** Result of `Bun.build`. */
	interface BuildOutput {
		/** Whether the build succeeded. */
		success: boolean;
		/** Produced artifacts. */
		outputs: BuildArtifact[];
		/** Diagnostic messages. */
		logs: BuildMessage[];
	}
}

declare module "bun" {
	export const $: typeof Bun.$;
	export const YAML: typeof Bun.YAML;
	export const JSONC: typeof Bun.JSONC;
	export const JSON5: typeof Bun.JSON5;
	export const JSONL: typeof Bun.JSONL;
	export const TOML: typeof Bun.TOML;
	export const XML: typeof Bun.XML;
	export const Glob: typeof Bun.Glob;
	export const Cookie: typeof Bun.Cookie;
	export const CookieMap: typeof Bun.CookieMap;
	export const CryptoHasher: typeof Bun.CryptoHasher;
	export const SHA256: typeof Bun.SHA256;
	export const SHA1: typeof Bun.SHA1;
	export const SQL: typeof Bun.SQL;
	export const file: typeof Bun.file;
	export const write: typeof Bun.write;
	export const hash: typeof Bun.hash;
	export const sleep: typeof Bun.sleep;
	export const sleepSync: typeof Bun.sleepSync;
	export const spawn: typeof Bun.spawn;
	export const spawnSync: typeof Bun.spawnSync;
	export const serve: typeof Bun.serve;
	export const listen: typeof Bun.listen;
	export const connect: typeof Bun.connect;
	export const which: typeof Bun.which;
	export const env: typeof Bun.env;
	export const gc: typeof Bun.gc;
	export const inspect: typeof Bun.inspect;
	export const semver: typeof Bun.semver;
	export const color: typeof Bun.color;
	export const escapeHTML: typeof Bun.escapeHTML;
	export const stripANSI: typeof Bun.stripANSI;
	export const stringWidth: typeof Bun.stringWidth;
	export const wrapAnsi: typeof Bun.wrapAnsi;
	export const randomUUIDv7: typeof Bun.randomUUIDv7;
	export const randomUUIDv5: typeof Bun.randomUUIDv5;

	export type BunFile = Bun.BunFile;
	export type FileSink = Bun.FileSink;
	export type Subprocess<
		In extends Bun.SpawnOptions.Writable = Bun.SpawnOptions.Writable,
		Out extends Bun.SpawnOptions.Readable = Bun.SpawnOptions.Readable,
		Err extends Bun.SpawnOptions.Readable = Bun.SpawnOptions.Readable,
	> = Bun.Subprocess<In, Out, Err>;
	export type SyncSubprocess = Bun.SyncSubprocess;
	export type Server<T = undefined> = Bun.Server<T>;
	export type Socket<T = undefined> = Bun.Socket<T>;
	export type SocketHandler<T = unknown> = Bun.SocketHandler<T>;
	export type TCPSocketListener<T = unknown> = Bun.TCPSocketListener<T>;
	export type ServerWebSocket<T = undefined> = Bun.ServerWebSocket<T>;
	export type WebSocketHandler<T = unknown> = Bun.WebSocketHandler<T>;
	export type WebSocketOptions<T = undefined> = Bun.WebSocketOptions<T>;
	export type WebSocket = Bun.WebSocket;
	export type Encoding = Bun.Encoding;
	export type Transferable = Bun.Transferable;
	export type FormDataEntryValue = Bun.FormDataEntryValue;
	export type ReadableStreamDefaultReadResult<T> = Bun.ReadableStreamDefaultReadResult<T>;
	export type ShellOutput = Bun.ShellOutput;
	export type ShellPromise = Bun.ShellPromise;
	export type ShellTag = Bun.ShellTag;
	export type ServeOptions<T = undefined> = Bun.ServeOptions<T>;
	export type ListenOptions<T = undefined> = Bun.ListenOptions<T>;
	export type ConnectOptions<T = undefined> = Bun.ConnectOptions<T>;
	export type FileStatInfo = Bun.FileStatInfo;
	export type Cookie = Bun.Cookie;
	export type CookieMap = Bun.CookieMap;
	export type CookieInit = Bun.CookieInit;
	export type Glob = Bun.Glob;
	export type CryptoHasher = Bun.CryptoHasher;
	export type SHA256 = Bun.SHA256;
	export type SHA1 = Bun.SHA1;
	export type SQL = Bun.SQL;
	export type BodyInit = Bun.BodyInit;
	export type FetchProxyOption = Bun.FetchProxyOption;
	export type OnLoadCallback<Result = Bun.OnLoadResult | undefined> = Bun.OnLoadCallback<Result>;
	export type OnLoadArgs = Bun.OnLoadArgs;
	export type OnLoadResult = Bun.OnLoadResult;
	export type BunPlugin = Bun.BunPlugin;
	export type SpawnOptions<
		In extends Bun.SpawnOptions.Writable = Bun.SpawnOptions.Writable,
		Out extends Bun.SpawnOptions.Readable = Bun.SpawnOptions.Readable,
		Err extends Bun.SpawnOptions.Readable = Bun.SpawnOptions.Readable,
	> = Bun.SpawnOptions<In, Out, Err>;

	/** Spawn option and stdio helper types matching `Spawn` namespace exports. */
	export namespace Spawn {
		export type Readable = Bun.SpawnOptions.Readable;
		export type Writable = Bun.SpawnOptions.Writable;
		export type BaseOptions<
			In extends Writable,
			Out extends Readable,
			Err extends Readable,
		> = Bun.SpawnOptions.BaseOptions<In, Out, Err>;
		export type SpawnOptions<
			In extends Writable = Writable,
			Out extends Readable = Readable,
			Err extends Readable = Readable,
		> = Bun.SpawnOptions.SpawnOptions<In, Out, Err>;
		export type SpawnSyncOptions<
			In extends Writable = Writable,
			Out extends Readable = Readable,
			Err extends Readable = Readable,
		> = Bun.SpawnOptions.SpawnSyncOptions<In, Out, Err>;
		export type OptionsObject<
			In extends Writable,
			Out extends Readable,
			Err extends Readable,
		> = Bun.SpawnOptions.OptionsObject<In, Out, Err>;
		export type ReadableToIO<X extends Readable> = Bun.SpawnOptions.ReadableToIO<X>;
		export type ReadableToSyncIO<X extends Readable> = Bun.SpawnOptions.ReadableToSyncIO<X>;
		export type WritableIO = Bun.SpawnOptions.WritableIO;
		export type WritableToIO<X extends Writable> = Bun.SpawnOptions.WritableToIO<X>;
	}

	export default Bun;
}

declare module "bun:sqlite" {
	/** Options for opening a SQLite database. */
	export interface DatabaseOptions {
		/** Open the database as read-only. */
		readonly?: boolean;
		/** Allow creating the database file if missing. */
		create?: boolean;
		/** Open the database for reading and writing. */
		readwrite?: boolean;
		/** Return 64-bit integers as `bigint` by default. */
		safeIntegers?: boolean;
		/** Enable strict binding/column typing. */
		strict?: boolean;
	}

	/** Bind parameter accepted by SQLite statements. */
	export type SQLQueryBindings =
		| string
		| bigint
		| ArrayBufferView
		| ArrayBuffer
		| SharedArrayBuffer
		| number
		| boolean
		| null
		| Record<string, string | bigint | ArrayBufferView | ArrayBuffer | SharedArrayBuffer | number | boolean | null>;

	/** Result metadata of a SQLite `run()`. */
	export interface Changes {
		/** Number of rows changed. */
		readonly changes: number;
		/** Rowid of the last inserted row. */
		readonly lastInsertRowid: number | bigint;
	}

	/** Call arguments for a SQLite statement's bind parameter type. */
	type StatementParams<TParams> = TParams extends readonly unknown[]
		? TParams
		: TParams extends SQLQueryBindings
			? [TParams]
			: SQLQueryBindings[];

	/** Prepared SQLite statement matching `bun:sqlite`'s `Statement`. */
	export class Statement<ReturnType = unknown, ParamsType = unknown> implements Disposable {
		/** Return all result rows. */
		all(...params: StatementParams<ParamsType>): ReturnType[];
		/** Return the first result row or null. */
		get(...params: StatementParams<ParamsType>): ReturnType | null;
		/** Iterate over result rows lazily. */
		iterate(...params: StatementParams<ParamsType>): IterableIterator<ReturnType>;
		/** Iterate over result rows lazily. */
		[Symbol.iterator](): IterableIterator<ReturnType>;
		/** Execute the statement and return change metadata. */
		run(...params: StatementParams<ParamsType>): Changes;
		/** Return all result rows as arrays of column values. */
		values(...params: StatementParams<ParamsType>): Array<Array<string | bigint | number | Uint8Array | null>>;
		/** Return all result rows as arrays of raw byte values. */
		raw(...params: StatementParams<ParamsType>): Array<Array<Uint8Array | null>>;
		/** Toggle returning 64-bit integers as `bigint` instead of `number`. */
		safeIntegers(enabled?: boolean): this;
		/** Release native statement resources. */
		finalize(): void;
		/** Explicit resource management disposer (calls `finalize`). */
		[Symbol.dispose](): void;
		/** Declared column names for the statement. */
		readonly columnNames: string[];
		/** Number of bind parameters declared by the statement. */
		readonly paramsCount: number;
		/** Expanded SQL with bound parameters, when available. */
		readonly expandedSQL?: string;
		/** Original SQL text, when available. */
		readonly sourceSQL?: string;
	}

	/** Callable SQLite transaction matching `bun:sqlite`'s `Transaction`. */
	export interface Transaction<Args extends unknown[] = unknown[], Result = unknown> {
		/** Run the transaction. */
		(...args: Args): Result;
		/** Run the transaction with a deferred lock. */
		deferred(...args: Args): Result;
		/** Run the transaction with an immediate lock. */
		immediate(...args: Args): Result;
		/** Run the transaction with an exclusive lock. */
		exclusive(...args: Args): Result;
	}

	/** SQLite flag constants matching `bun:sqlite`'s `constants`. */
	export interface SqliteConstants {
		readonly SQLITE_OPEN_READONLY: number;
		readonly SQLITE_OPEN_READWRITE: number;
		readonly SQLITE_OPEN_CREATE: number;
		readonly SQLITE_OPEN_URI: number;
		readonly SQLITE_OPEN_MEMORY: number;
		readonly SQLITE_FCNTL_PERSIST_WAL: number;
		readonly SQLITE_FCNTL_DATA_VERSION: number;
		readonly [key: string]: number;
	}

	/** SQLite connection flags matching `bun:sqlite`'s `constants`. */
	export const constants: SqliteConstants;

	/** SQLite database handle matching `bun:sqlite`'s `Database`. */
	export class Database implements Disposable {
		/** Open a database by path (or `:memory:`) with options or open flags. */
		constructor(filename?: string, options?: number | DatabaseOptions);
		/** Open a database by path with options or open flags. */
		static open(filename: string, options?: number | DatabaseOptions): Database;
		/** Deserialize a database from bytes. */
		static deserialize(source: Uint8Array): Database;
		/** Override the SQLite library used by the process. */
		static setCustomSQLite(path: string): boolean;
		/** File path or `:memory:` of the open database. */
		readonly filename: string;
		/** Native database handle. */
		readonly handle: number;
		/** Whether a transaction is currently active. */
		readonly inTransaction: boolean;
		/** Prepare a statement for repeated execution. */
		prepare<ReturnType = unknown, ParamsType = SQLQueryBindings[]>(
			sql: string,
			params?: ParamsType,
		): Statement<ReturnType, ParamsType>;
		/** Prepare and execute a query statement. */
		query<ReturnType = unknown, ParamsType = SQLQueryBindings[]>(sql: string): Statement<ReturnType, ParamsType>;
		/** Execute a statement with an array parameter pack. */
		run<ParamsType extends SQLQueryBindings[]>(sql: string, ...bindings: ParamsType[]): Changes;
		/** Execute a statement with variadic bindings. */
		run(sql: string, ...bindings: SQLQueryBindings[]): Changes;
		/** Execute one or more SQL statements without returning rows. */
		exec(sql: string, ...bindings: SQLQueryBindings[]): Changes;
		/** Wrap a function in a SQLite transaction. */
		transaction<Args extends unknown[], Result>(fn: (...args: Args) => Result): Transaction<Args, Result>;
		/** Load a SQLite extension. */
		loadExtension(extension: string, entryPoint?: string): void;
		/** Clear the prepared-statement cache. */
		clearQueryCache(): void;
		/** Issue a low-level SQLite file control pragma. */
		fileControl(opcode: number, ...args: number[]): number;
		/** Serialize the database to bytes. */
		serialize(name?: string): Uint8Array;
		/** Close the database connection. */
		close(throwOnError?: boolean): void;
		/** Explicit resource management disposer (calls `close`). */
		[Symbol.dispose](): void;
	}

	/** Error raised by SQLite operations matching `bun:sqlite`'s `SQLiteError`. */
	export class SQLiteError extends Error {
		readonly name: "SQLiteError";
		/** SQLite result code. */
		errno: number;
		/** Symbolic SQLite error code. */
		code?: string;
		/** Byte offset in the SQL text for compile errors. */
		readonly byteOffset: number;
	}
}

declare module "bun:ffi" {
	/** Scalar C type tags accepted by FFI signatures. */
	export enum FFIType {
		char = 0,
		int8_t = 1,
		i8 = 1,
		uint8_t = 2,
		u8 = 2,
		int16_t = 3,
		i16 = 3,
		uint16_t = 4,
		u16 = 4,
		int32_t = 5,
		i32 = 5,
		int = 5,
		uint32_t = 6,
		u32 = 6,
		int64_t = 7,
		i64 = 7,
		uint64_t = 8,
		u64 = 8,
		double = 9,
		f64 = 9,
		float = 10,
		f32 = 10,
		bool = 11,
		ptr = 12,
		pointer = 12,
		void = 13,
		cstring = 14,
		i64_fast = 15,
		u64_fast = 16,
		function = 17,
		napi_env = 18,
		napi_value = 19,
		buffer = 20,
		buffer_length = 21,
	}

	/** Opaque pointer value returned by `ptr()`. */
	export type Pointer = number & { __pointer__?: null };

	/** One FFI symbol signature. */
	export interface FFIFunction {
		/** Argument type tags. */
		args: readonly (FFIType | string)[];
		/** Return type tag (defaults to void). */
		returns?: FFIType | string | null;
		/** Whether the function may be called from any thread. */
		threadsafe?: boolean;
	}

	/** Mapping from FFI argument type tags to JavaScript argument types. */
	export interface FFITypeToArgsType {
		[FFIType.char]: number;
		[FFIType.int8_t]: number;
		[FFIType.uint8_t]: number;
		[FFIType.int16_t]: number;
		[FFIType.uint16_t]: number;
		[FFIType.int32_t]: number;
		[FFIType.uint32_t]: number;
		[FFIType.int64_t]: number | bigint;
		[FFIType.uint64_t]: number | bigint;
		[FFIType.double]: number;
		[FFIType.float]: number;
		[FFIType.bool]: boolean;
		[FFIType.ptr]: ArrayBufferView | Pointer | bigint | null;
		[FFIType.void]: undefined;
		[FFIType.cstring]: string | ArrayBufferView | Pointer | bigint | null;
		[FFIType.i64_fast]: number | bigint;
		[FFIType.u64_fast]: number | bigint;
		[FFIType.function]: Pointer | JSCallback;
		[FFIType.napi_env]: unknown;
		[FFIType.napi_value]: unknown;
		[FFIType.buffer]: ArrayBufferView;
		[FFIType.buffer_length]: ArrayBufferView;
	}

	/** Mapping from FFI return type tags to JavaScript return types. */
	export interface FFITypeToReturnsType {
		[FFIType.char]: number;
		[FFIType.int8_t]: number;
		[FFIType.uint8_t]: number;
		[FFIType.int16_t]: number;
		[FFIType.uint16_t]: number;
		[FFIType.int32_t]: number;
		[FFIType.uint32_t]: number;
		[FFIType.int64_t]: bigint;
		[FFIType.uint64_t]: bigint;
		[FFIType.double]: number;
		[FFIType.float]: number;
		[FFIType.bool]: boolean;
		[FFIType.ptr]: Pointer | bigint | null;
		[FFIType.void]: undefined;
		[FFIType.cstring]: string | null;
		[FFIType.i64_fast]: number | bigint;
		[FFIType.u64_fast]: number | bigint;
		[FFIType.function]: Pointer | bigint | null;
		[FFIType.napi_env]: unknown;
		[FFIType.napi_value]: unknown;
		[FFIType.buffer]: ArrayBufferView;
		[FFIType.buffer_length]: ArrayBufferView;
	}

	/** Type tag or string name accepted in FFI signatures. */
	export type FFITypeOrString = FFIType | string;

	/** Convert a type tag or string name into an `FFIType` key. */
	type ToFFIType<T extends FFITypeOrString> = T extends FFIType ? T : FFIType;

	/** Mapped callable symbols for a library loaded by `dlopen`. */
	type ConvertFns<Fns extends Record<string, FFIFunction>> = {
		[K in keyof Fns]: (
			...args: Fns[K]["args"] extends infer A extends readonly (FFIType | string)[]
				? { [L in keyof A]: FFITypeToArgsType[ToFFIType<A[L]>] }
				: unknown[]
		) => undefined extends Fns[K]["returns"]
			? undefined
			: Fns[K]["returns"] extends null | undefined
				? undefined
				: FFITypeToReturnsType[ToFFIType<NonNullable<Fns[K]["returns"]>>];
	};

	/** Loaded native library handle. */
	export interface Library<Fns extends Record<string, FFIFunction>> {
		/** Callable native symbols. */
		readonly symbols: ConvertFns<Fns>;
		/** Unload the native library. */
		close(): void;
	}

	/** Load a native library and bind the given symbols. */
	export function dlopen<Fns extends Record<string, FFIFunction>>(name: string | URL, symbols: Fns): Library<Fns>;

	/** Link raw symbol pointers into a callable library. */
	export function linkSymbols<Fns extends Record<string, FFIFunction>>(symbols: Fns): Library<Fns>;

	/** Obtain a pointer to a typed array or buffer. */
	export function ptr(view: ArrayBufferView | ArrayBuffer | SharedArrayBuffer, byteOffset?: number): Pointer;

	/** Copy memory at a pointer into an `ArrayBuffer`. */
	export function toArrayBuffer(
		pointer: Pointer | number | bigint,
		byteOffset?: number,
		byteLength?: number,
	): ArrayBuffer;

	/** C string value type. */
	export type CString = string;

	/** C string constructor. */
	export interface CStringConstructor {
		new (pointer: Pointer | number | bigint | null, byteOffset?: number, byteLength?: number): string;
		(pointer: Pointer | number | bigint | null, byteOffset?: number, byteLength?: number): string;
	}

	/** Read a NUL-terminated C string from a pointer. */
	export const CString: CStringConstructor;

	/** Platform shared-library suffix. */
	export const suffix: string;

	/** JavaScript callback callable from native code. */
	export class JSCallback {
		constructor(callback: (...args: unknown[]) => unknown, definition: FFIFunction);
		/** Pointer to the native trampoline. */
		readonly ptr: Pointer | null;
		/** Whether the callback is thread-safe. */
		readonly threadsafe: boolean;
		/** Release the callback. */
		close(): void;
	}
}

declare module "bun:jsc" {
	/** JSC heap statistics returned by `heapStats()`. */
	export interface HeapStats {
		heapSize: number;
		heapCapacity: number;
		extraMemorySize: number;
		objectCount: number;
		protectedObjectCount: number;
		globalObjectCount: number;
		protectedGlobalObjectCount: number;
		objectTypeCounts: Record<string, number>;
		protectedObjectTypeCounts: Record<string, number>;
	}

	/** JSC memory usage counters returned by `memoryUsage()`. */
	export interface MemoryUsage {
		current: number;
		peak: number;
		currentCommit: number;
		peakCommit: number;
		pageFaults: number;
	}

	/** One frame in a sampling profiler stack trace. */
	export interface SamplingProfileStackFrame {
		sourceID: number;
		name: string;
		location: string;
		sourceURL?: string;
		line: number;
		column: number;
		category: string;
		flags: number;
		inliner?: {
			name: string;
			location: string;
			line: number;
			column: number;
			category: string;
		};
	}

	/** Stack traces captured by the sampling profiler. */
	export interface SamplingProfileStackTraces {
		interval: number;
		traces: Array<{
			timestamp: number;
			frames: SamplingProfileStackFrame[];
		}>;
		sources: Array<{
			sourceID: number;
			url?: string;
			sourceURL?: string;
			sourceMappingURL?: string;
		}>;
	}

	/** Formatted sampling profile returned by `profile()`. */
	export interface SamplingProfile {
		/** Formatted summary of the hottest functions. */
		functions: string;
		[key: string]: string;
	}

	/** Structured-clone serialize a value into a shared buffer. */
	export function serialize(value: unknown, options?: { binaryType?: "arraybuffer" }): SharedArrayBuffer;
	/** Structured-clone serialize a value into bytes. */
	export function serialize(value: unknown, options: { binaryType: "nodebuffer" | "buffer" }): Uint8Array<ArrayBuffer>;
	/** Structured-clone deserialize a value. */
	export function deserialize(value: ArrayBufferLike | ArrayBufferView): unknown;
	/** JSC memory usage counters for the current process. */
	export function memoryUsage(): MemoryUsage;
	/** JSC heap statistics for the current process. */
	export function heapStats(): HeapStats;
	/** Profile a synchronous or asynchronous callback with the sampling profiler. */
	export function profile<T extends (...args: never[]) => unknown>(
		callback: T,
		sampleInterval?: number,
		...args: Parameters<T>
	): T extends (...args: never[]) => Promise<unknown> ? Promise<SamplingProfile> : SamplingProfile;
	/** Start the sampling profiler, optionally writing to a directory. */
	export function startSamplingProfiler(optionalDirectory?: string, sampleInterval?: number): void;
	/** Read stack traces collected by the sampling profiler. */
	export function samplingProfilerStackTraces(): SamplingProfileStackTraces;
	/** Estimate the shallow memory footprint of a value. */
	export function estimateShallowMemoryUsageOf(value: object | CallableFunction | bigint | symbol | string): number;
	/** Start JSC's WebKit remote inspector server. */
	export function startRemoteDebugger(host?: string, port?: number): void;
}
