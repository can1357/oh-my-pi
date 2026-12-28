/**
 * Standalone type definitions mirroring the Bun runtime APIs wrapped by `@oh-my-pi/pi-utils/bun`.
 * This file intentionally avoids importing `"bun"` or `"node:*"` so browser bundles stay portable.
 */

/** Text or binary encoding accepted by hashing and string helpers. */
export type Encoding = "utf8" | "utf-8" | "hex" | "base64" | "base64url" | "ascii" | "latin1" | "binary" | "buffer";

/** Encoding used when finalizing a hash digest. */
export type DigestEncoding = "hex" | "base64" | "base64url" | "utf8" | "buffer";

/** Structured-cloneable values accepted by worker and `postMessage` boundaries. */
export type Transferable =
	| ArrayBuffer
	| MessagePort
	| ReadableStream
	| WritableStream
	| TransformStream
	| ArrayBufferView;

/** Entry value of a `FormData` object. */
export type FormDataEntryValue = string | File;

/** Input accepted by Bun hashing functions. */
export type HashInput = string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer;

/** Binary data accepted by writers and compression helpers. */
export type BinaryInput = string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer;

/** Chunk accepted by compression, hashing, and file writers. */
export type DataInput =
	| string
	| Uint8Array
	| ArrayBuffer
	| ArrayBufferView
	| Blob
	| BunFile
	| readonly (string | Uint8Array | ArrayBuffer | ArrayBufferView | Blob)[];

/** Callable hash function with the named algorithm variants exposed by `Bun.hash`. */
export interface HashFunction {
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
export interface CryptoHasherInstance {
	/** Algorithm name the hasher was constructed with. */
	readonly algorithm: string;
	/** Digest length in bytes. */
	readonly byteLength: number;
	/** Append data to the hash state and return the hasher for chaining. */
	update(
		input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
		inputEncoding?: Encoding,
	): CryptoHasherInstance;
	/** Clone the current hash state. */
	copy(): CryptoHasherInstance;
	/** Finalize the hash as an encoded string. */
	digest(encoding: "hex" | "base64" | "base64url" | "utf8"): string;
	/** Finalize the hash as bytes. */
	digest(): Uint8Array;
	/** Finalize the hash into a caller-supplied buffer. */
	digest(encoding: "buffer"): Uint8Array;
	/** Finalize the hash into a caller-supplied buffer. */
	digest(hashInto: Uint8Array): Uint8Array;
}

/** Constructor for incremental cryptographic hashers. */
export interface CryptoHasherConstructor {
	new (algorithm: string, hmacKey?: string | ArrayBufferView | ArrayBuffer): CryptoHasherInstance;
	/** Run a one-shot hash over the input. */
	hash(
		algorithm: string,
		input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
		encoding: Exclude<DigestEncoding, "buffer">,
	): string;
	/** Run a one-shot hash into a caller-supplied buffer. */
	hash(
		algorithm: string,
		input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
		hashInto: Uint8Array,
	): Uint8Array;
	/** Run a one-shot hash returning raw bytes. */
	hash(
		algorithm: string,
		input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
		encoding: "buffer",
	): Uint8Array;
	/** Run a one-shot hash returning raw bytes. */
	hash(algorithm: string, input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer): Uint8Array;
	/** List of supported algorithm names. */
	readonly algorithms: string[];
}

/** Constructible SHA helper class matching `Bun.SHA256` and `Bun.SHA1`. */
export interface ShaHashObject {
	/** Create an incremental hasher instance for this algorithm. */
	new (): CryptoHasherInstance;
	/** Digest length in bytes. */
	readonly byteLength?: number;
	/** Hash input and return an encoded digest string. */
	hash(
		input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
		encoding: Exclude<DigestEncoding, "buffer">,
	): string;
	/** Hash input into a caller-supplied buffer. */
	hash(input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer, hashInto: Uint8Array): Uint8Array;
	/** Hash input and return raw digest bytes. */
	hash(input: Blob | string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer, encoding?: "buffer"): Uint8Array;
}

/** Sink for incremental file writes matching `Bun.FileSink`. */
export interface FileSink {
	/** Write a chunk and return the number of bytes queued. */
	write(chunk: string | Uint8Array): number | Promise<number>;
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

/** File stat metadata matching `node:fs.Stats` returned by `BunFile.stat()`. */
export interface FileStatInfo {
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

/** Output handle resolved by a Bun shell invocation. */
export interface ShellOutput {
	/** Process exit code. */
	exitCode: number;
	/** Captured standard output bytes. */
	stdout: Uint8Array;
	/** Captured standard error bytes. */
	stderr: Uint8Array;
	/** Decode stdout as UTF-8 text. */
	text(): string;
	/** Parse stdout as JSON. */
	json(): unknown;
	/** Return stdout as bytes. */
	bytes(): Uint8Array;
	/** Return stdout as an `ArrayBuffer`. */
	arrayBuffer(): ArrayBuffer;
	/** Return stdout as a `Blob`. */
	blob(): Blob;
}

/** Promise-like result of a Bun shell template invocation. */
export interface ShellPromise extends PromiseLike<ShellOutput> {
	/** Set the working directory for the command. */
	cwd(path: string): ShellPromise;
	/** Set environment overrides for the command. */
	env(values: Record<string, string | undefined>): ShellPromise;
	/** Discard command output from stdout/stderr. */
	quiet(): ShellPromise;
	/** Do not throw on non-zero exit codes. */
	nothrow(): ShellPromise;
	/** Throw on non-zero exit codes. */
	throws(): ShellPromise;
	/** Collect stdout as text. */
	text(): Promise<string>;
	/** Parse stdout as JSON. */
	json(): Promise<unknown>;
	/** Collect the first line of stdout. */
	line(): Promise<string>;
	/** Iterate stdout lines. */
	lines(): AsyncIterableIterator<string>;
	/** Execute the command and resolve with its result handle. */
	run(): Promise<ShellPromise>;
	/** Additional Bun shell modifiers. */
	[key: string]: unknown;
}

/** Bun `$` shell template tag contract. */
export interface ShellTag {
	(pieces: TemplateStringsArray, ...expressions: unknown[]): ShellPromise;
	[key: string]: unknown;
}

/** Bun-compatible file handle. */
export interface BunFile {
	/** Path or name associated with the file. */
	readonly name?: string;
	/** File size in bytes (0 when stat is unavailable). */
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

/** Options accepted by file writes. */
export interface WriteOptions {
	/** Create missing parent directories before writing. */
	createPath?: boolean;
	/** File mode in octal. */
	mode?: number;
	/** Buffer high-water mark for streaming writes. */
	highWaterMark?: number;
}

/** Options for `Bun.deepEquals`. */
export interface DeepEqualsOptions {
	/** Compare prototypes/constructors as well as own properties. */
	strict?: boolean;
}

/** Client-side WebSocket options accepted by Bun's `WebSocket` constructor and `ws`. */
export interface ClientWebSocketOptions {
	/** Additional HTTP headers sent with the upgrade request. */
	headers?: Headers | Record<string, string>;
	/** Optional HTTP/HTTPS proxy URL or configuration object. */
	proxy?: string | Record<string, unknown>;
	/** Requested WebSocket subprotocols. */
	protocols?: string | string[];
	/** TLS connection options. */
	tls?: Record<string, unknown>;
}

/** Options accepted by Bun server WebSockets and client WebSocket connections. */
export interface WebSocketOptions<T = unknown> extends ClientWebSocketOptions {
	/** WebSocket lifecycle callbacks. */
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
export interface ServerWebSocket<T = unknown> {
	/** Per-connection user data. */
	data: T;
	/** Numeric ready state (1 = open). */
	readonly readyState: number;
	/** Remote peer address string. */
	readonly remoteAddress?: string;
	/** Send a text, binary, or typed-array message. */
	send(data: string | ArrayBufferView | ArrayBuffer, compress?: boolean): number;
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
export interface WebSocketHandler<T = unknown> {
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
}

/** Raw TCP/UDP socket returned by Bun socket APIs. */
export interface BunSocket<T = undefined> {
	/** Per-connection user data. */
	data: T;
	/** Numeric ready state. */
	readonly readyState?: number;
	/** Queue bytes or text for writing. */
	write(data: string | Uint8Array): number | boolean;
	/** End the writable side of the socket. */
	end(data?: string | Uint8Array): void;
	/** Flush pending writes. */
	flush?(): number | Promise<number>;
	/** Close the socket gracefully. */
	close(): void;
	/** Immediately terminate the socket. */
	terminate?(): void;
	/** Keep the process alive while the socket is open. */
	ref(): void;
	/** Allow the process to exit while the socket is open. */
	unref(): void;
}

/** Lifecycle handler for Bun TCP/UDP sockets. */
export interface SocketHandler<T = undefined> {
	/** Called once the socket is connected. */
	open?(socket: BunSocket<T>): void | Promise<void>;
	/** Called with each incoming chunk of data. */
	data?(socket: BunSocket<T>, data: Uint8Array): void | Promise<void> | number;
	/** Called when the socket closes. */
	close?(socket: BunSocket<T>, error?: Error | null): void;
	/** Called when the write buffer drains. */
	drain?(socket: BunSocket<T>): void;
	/** Called on socket errors. */
	error?(socket: BunSocket<T>, error: Error): void;
	/** Called when a connection attempt fails. */
	connectError?(socket: BunSocket<T>, error: Error): void;
	/** Called when the socket times out. */
	timeout?(socket: BunSocket<T>): void;
}

/** Stdio target accepted by `Bun.spawn` and `Bun.spawnSync`. */
export type SpawnStdioOption =
	| "pipe"
	| "inherit"
	| "ignore"
	| "ipc"
	| number
	| null
	| undefined
	| BunFile
	| Blob
	| Uint8Array
	| ArrayBufferView
	| ArrayBuffer
	| ReadableStream<Uint8Array>
	| Request
	| Response;

/** Options accepted by `Bun.spawn`. */
export interface SpawnOptions {
	/** Working directory for the child process. */
	cwd?: string;
	/** Environment variables for the child process. */
	env?: Record<string, string | undefined>;
	/** Explicit argument vector when spawning from an options object. */
	cmd?: string[];
	/** Override argv[0]. */
	argv0?: string;
	/** Standard input mode, file descriptor, buffer, or stream. */
	stdin?: SpawnStdioOption;
	/** Standard output mode, file descriptor, or file target. */
	stdout?: SpawnStdioOption;
	/** Standard error mode, file descriptor, or file target. */
	stderr?: SpawnStdioOption;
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
	ipc?: (message: unknown, subprocess: BunSubprocess) => void;
	/** Serialization mode for IPC channels. */
	serialization?: "json" | "advanced";
	/** Callback invoked when the process exits. */
	onExit?: (proc: BunSubprocess, exitCode: number | null, signalCode: string | null, error?: Error) => void;
	/** Additional runtime-specific options. */
	[key: string]: unknown;
}

/** Child process handle returned by `Bun.spawn`. */
export interface BunSubprocess {
	/** Process identifier. */
	readonly pid: number;
	/** Writable stdin sink when stdio is piped. */
	readonly stdin: FileSink | null;
	/** Readable stdout stream when stdio is piped. */
	readonly stdout: ReadableStream<Uint8Array> | null;
	/** Readable stderr stream when stdio is piped. */
	readonly stderr: ReadableStream<Uint8Array> | null;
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
	/** Async disposer that kills and waits for the process. */
	[Symbol.asyncDispose](): Promise<void>;
}

/** Result of `Bun.spawnSync`. */
export interface SyncSubprocess {
	/** Exit code of the process. */
	readonly exitCode: number;
	/** Whether the process exited successfully. */
	readonly success: boolean;
	/** Captured standard output. */
	readonly stdout: Uint8Array;
	/** Captured standard error. */
	readonly stderr: Uint8Array;
	/** Signal name when terminated by a signal. */
	readonly signalCode: string | null;
	/** Error raised while spawning, if any. */
	readonly error?: Error;
	/** PID of the child process. */
	readonly pid: number;
}

/** Options accepted by `Bun.which`. */
export interface WhichOptions {
	/** Override the `PATH` environment variable. */
	PATH?: string;
	/** Directory used to resolve relative commands. */
	cwd?: string;
}

/** Options accepted by `Bun.serve`. */
export interface ServeOptions<T = unknown> {
	/** Port to listen on. */
	port?: number | string;
	/** Hostname to bind. */
	hostname?: string;
	/** Request handler. */
	fetch?(request: Request, server: BunServer<T>): Response | Promise<Response | undefined> | undefined;
	/** WebSocket upgrade handler. */
	websocket?: WebSocketHandler<T> & Omit<WebSocketOptions<T>, "handler">;
	/** TLS configuration. */
	tls?: Record<string, unknown>;
	/** Error handler. */
	error?(error: Error): Response | Promise<Response>;
	/** Development mode toggle or HMR/console options. */
	development?: boolean | { hmr?: boolean; console?: boolean };
	/** Idle timeout in seconds. */
	idleTimeout?: number;
	/** Unix socket name. */
	unix?: string;
	/** Static route table. */
	routes?: Record<string, unknown>;
	/** Additional runtime-specific options. */
	[key: string]: unknown;
}

/** Server returned by `Bun.serve`. */
export interface BunServer<T = unknown> {
	/** Bound port, when listening on TCP. */
	readonly port?: number;
	/** Bound hostname. */
	readonly hostname?: string;
	/** Server base URL. */
	readonly url: URL;
	/** Stop the server and wait for active connections to close. */
	stop(closeActiveConnections?: boolean): Promise<void>;
	/** Reload the server handler/options without rebinding. */
	reload?(options: Partial<ServeOptions<T>>): void;
	/** Handle an incoming request directly. */
	fetch?(request: Request): Response | Promise<Response> | undefined;
	/** Upgrade a request to a WebSocket. */
	upgrade?(
		request: Request,
		options?: { data?: T; headers?: Headers | Record<string, string> | Array<[string, string]> },
	): boolean;
	/** Ref/unref the server handle. */
	ref?(): void;
	unref?(): void;
	/** Publish a message to a WebSocket topic. */
	publish?(topic: string, data: string | ArrayBufferView | ArrayBuffer, compress?: boolean): number;
	/** Number of subscribers to a WebSocket topic. */
	subscriberCount?(topic: string): number;
	/** Resolve a request's remote address. */
	requestIP?(request: Request): { address: string; port: number; family: string } | null;
	/** Additional runtime-specific fields. */
	[key: string]: unknown;
}

/** TCP socket listener returned by `Bun.listen`. */
export interface TCPSocketListener<T = undefined> {
	/** Bound port. */
	readonly port: number;
	/** Bound hostname. */
	readonly hostname: string;
	/** Unix socket path when listening on a Unix domain socket. */
	readonly unix?: string;
	/** Stop accepting new connections. */
	stop(closeActiveConnections?: boolean): void;
	/** Keep the process alive. */
	ref?(): void;
	/** Allow the process to exit. */
	unref?(): void;
	/** Reload socket handlers. */
	reload?(options: { socket: SocketHandler<T> }): void;
	/** Additional runtime-specific fields. */
	[key: string]: unknown;
}

/** Result of a SQLite `run()` statement. */
export interface SqliteChanges {
	/** Number of rows changed. */
	readonly changes: number;
	/** Rowid of the last inserted row. */
	readonly lastInsertRowid: number | bigint;
}

/** Bind parameter accepted by SQLite statements. */
export type SqliteValue = null | number | bigint | string | Uint8Array | boolean | undefined;

/** Positional or named parameter pack accepted by SQLite statements. */
export type SqliteBindings = SqliteValue | Record<string, SqliteValue> | readonly SqliteValue[];

/** Prepared SQLite statement matching `bun:sqlite`'s `Statement`. */
export interface SqliteStatement<TReturn = unknown, _TParams = unknown> {
	/** Execute the statement and return change metadata. */
	run(...params: SqliteBindings[]): SqliteChanges;
	/** Return the first result row or null. */
	get<T = TReturn>(...params: SqliteBindings[]): T | null;
	/** Return all result rows. */
	all<T = TReturn>(...params: SqliteBindings[]): T[];
	/** Return all result rows as arrays of column values. */
	values<T = SqliteValue[]>(...params: SqliteBindings[]): T[];
	/** Iterate over result rows lazily. */
	iterate<T = TReturn>(...params: SqliteBindings[]): IterableIterator<T>;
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
}

/** Callable SQLite transaction matching `bun:sqlite`'s `Transaction`. */
export interface SqliteTransaction<Args extends unknown[], Result> {
	(...args: Args): Result;
	deferred(...args: Args): Result;
	immediate(...args: Args): Result;
	exclusive(...args: Args): Result;
}

/** SQLite database handle matching `bun:sqlite`'s `Database`. */
export interface SqliteDatabase {
	/** Close the database connection. */
	close(throwOnError?: boolean): void;
	/** Explicit resource management disposer (calls `close`). */
	[Symbol.dispose](): void;
	/** Prepare a statement for repeated execution. */
	prepare<TReturn = unknown, TParams = unknown>(sql: string): SqliteStatement<TReturn, TParams>;
	/** Prepare and execute a query statement. */
	query<TReturn = unknown, TParams = unknown>(sql: string): SqliteStatement<TReturn, TParams>;
	/** Execute a statement with parameters. */
	run(sql: string, ...params: SqliteBindings[]): SqliteChanges;
	/** Execute one or more SQL statements without returning rows. */
	exec(sql: string, ...params: SqliteBindings[]): void;
	/** Wrap a function in a SQLite transaction. */
	transaction<Args extends unknown[], Result>(fn: (...args: Args) => Result): SqliteTransaction<Args, Result>;
	/** Load a SQLite extension. */
	loadExtension?(name: string, entryPoint?: string): void;
	/** File path or `:memory:`. */
	readonly filename?: string;
	/** Whether a transaction is currently active. */
	readonly inTransaction?: boolean;
	/** Serialize the database to bytes. */
	serialize?(name?: string): Uint8Array;
	/** Additional runtime-specific fields. */
	[key: string]: unknown;
}

/** Options accepted by `Bun.listen`. */
export interface ListenOptions<T = undefined> {
	hostname?: string;
	port?: number;
	unix?: string;
	socket: SocketHandler<T>;
	tls?: Record<string, unknown>;
	data?: T;
	[key: string]: unknown;
}

/** Options accepted by `Bun.connect`. */
export interface ConnectOptions<T = undefined> {
	hostname?: string;
	port?: number;
	unix?: string;
	socket: SocketHandler<T>;
	tls?: boolean | Record<string, unknown>;
	data?: T;
	[key: string]: unknown;
}

/** Structural contract for `Bun.Image` instances. */
export interface BunImageInstance {
	metadata(): Promise<{ width: number; height: number; format?: string; [key: string]: unknown }>;
	resize(
		widthOrOptions: number | Record<string, unknown>,
		height?: number,
		options?: Record<string, unknown>,
	): BunImageInstance;
	/** Return the encoded image output as bytes. */
	bytes(): Promise<Uint8Array>;
	/** Return the encoded image output as base64 text. */
	toBase64(): Promise<string>;
	crop(options: Record<string, unknown>): BunImageInstance;
	rotate(angle: number): BunImageInstance;
	flip(): BunImageInstance;
	flop(): BunImageInstance;
	grayscale(): BunImageInstance;
	toBuffer(format?: string, options?: Record<string, unknown>): Promise<Uint8Array>;
	toBlob(format?: string, options?: Record<string, unknown>): Promise<Blob>;
	png(options?: Record<string, unknown>): BunImageInstance;
	jpeg(options?: Record<string, unknown>): BunImageInstance;
	webp(options?: Record<string, unknown>): BunImageInstance;
	[key: string]: unknown;
}

/** Constructor contract for `Bun.Image`. */
export interface BunImageConstructor {
	new (
		input: Uint8Array | ArrayBuffer | ArrayBufferView | Blob | string | BunFile,
		options?: Record<string, unknown>,
	): BunImageInstance;
}

/** Structural contract for `Bun.Archive` instances. */
export interface BunArchiveInstance {
	files(glob?: string): Promise<Map<string, File>>;
	bytes(): Promise<Uint8Array>;
	blob(): Promise<Blob>;
	extract(target: string, glob?: string): Promise<number>;
	[key: string]: unknown;
}

/** Constructor contract for `Bun.Archive`. */
export interface BunArchiveConstructor {
	new (
		input: Uint8Array | ArrayBuffer | ArrayBufferView | Blob | Record<string, unknown>,
		options?: Record<string, unknown>,
	): BunArchiveInstance;
	/** Create an archive from entries and write it to `path`. */
	write?(path: string, entries: Record<string, DataInput>, options?: Record<string, unknown>): Promise<number>;
}

/** Structural contract for `Bun.Transpiler` instances. */
export interface BunTranspilerInstance {
	transformSync(code: string, loader?: string): string;
	transform(code: string, loader?: string): Promise<string>;
	scan(code: string): { exports: string[]; imports: Array<{ path: string; kind: string }> };
	scanImports(code: string): Array<{ path: string; kind: string }>;
	[key: string]: unknown;
}

/** Constructor contract for `Bun.Transpiler`. */
export interface BunTranspilerConstructor {
	new (options?: Record<string, unknown>): BunTranspilerInstance;
}

/** Structural contract for `Bun.SQL` connections. */
export interface BunSqlInstance {
	(strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]>;
	unsafe(query: string, params?: unknown[]): Promise<unknown[]>;
	close(options?: { timeout?: number }): Promise<void>;
	[key: string]: unknown;
}

/** Constructor contract for `Bun.SQL`. */
export interface BunSqlConstructor {
	new (options?: string | Record<string, unknown>): BunSqlInstance;
}

/** Contract for `Bun.plugin`. */
export type BunPluginFunction = (plugin: {
	name: string;
	setup: (build: unknown) => void | Promise<void>;
}) => void | Promise<void>;

/** Contract for `Bun.build`. */
export type BunBuildFunction = (config: Record<string, unknown>) => Promise<{
	success: boolean;
	outputs: Array<{
		path: string;
		text(): Promise<string>;
		arrayBuffer(): Promise<ArrayBuffer>;
		bytes(): Promise<Uint8Array>;
		[key: string]: unknown;
	}>;
	logs: Array<{ message: string; level?: string; [key: string]: unknown }>;
	[key: string]: unknown;
}>;

/** Keychain secrets API matching `Bun.secrets`. */
export interface BunSecretsApi {
	get(options: { service: string; name: string }): Promise<string | null>;
	set(options: { service: string; name: string; value: string }): Promise<void>;
	delete(options: { service: string; name: string }): Promise<boolean>;
}

/** Options accepted by `installBunPolyfill`. */
export interface BunPolyfillOptions {
	/** Virtual filesystem adapter registered with the Bun fake. */
	fs?: BrowserFileSystemAdapter;
	/** SQLite adapter registered with the Bun fake. */
	sqlite?: BrowserSqliteAdapter;
	/** Environment variables merged into `bun.env`. */
	env?: Record<string, string>;
	/** Install even when a native `globalThis.Bun` already exists. */
	force?: boolean;
}

/** Injectable SQLite backend for runtimes without `bun:sqlite`. */
export interface BrowserSqliteAdapter {
	/** Open a database by path or `:memory:`. */
	openDatabase(filename: string, options?: Record<string, unknown>): SqliteDatabase;
	/** Optional Database constructor exposed through `sqlite.Database`. */
	Database?: new (filename: string, options?: Record<string, unknown>) => SqliteDatabase;
}

/** Metadata returned by a browser virtual filesystem adapter. */
export interface BrowserFileSystemStat {
	/** File size in bytes. */
	size: number;
	/** Last modification time in milliseconds. */
	mtimeMs?: number;
	/** Optional MIME type override. */
	type?: string;
	/** Whether the entry is a regular file. */
	isFile?: boolean;
	/** Whether the entry is a directory. */
	isDirectory?: boolean;
}

/** Injectable virtual filesystem backend for browser runtimes. */
export interface BrowserFileSystemAdapter {
	/** Read a file as bytes or text; throw when missing. */
	readFile(path: string): Uint8Array | string | Promise<Uint8Array | string>;
	/** Write bytes to a path. */
	writeFile?(path: string, data: Uint8Array): void | Promise<void>;
	/** Stat a path, returning null when missing. */
	stat?(path: string): BrowserFileSystemStat | null | Promise<BrowserFileSystemStat | null>;
	/** Delete a file. */
	deleteFile?(path: string): void | Promise<void>;
	/** List directory entry names for glob scanning. */
	readDir?(path: string): string[] | Promise<string[]>;
	/** Resolve/normalize a path. */
	resolvePath?(path: string): string;
}

/** Parsed XML node in Bun's non-compact shape. */
export interface XmlNode {
	/** Element tag name. */
	name: string;
	/** Element attributes mapped by name. */
	attributes: Record<string, string>;
	/** Child text segments and element nodes. */
	children: Array<string | XmlNode>;
}

/** Options accepted by `Bun.inspect`. */
export interface InspectOptions {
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
export interface InspectFunction {
	(value: unknown, options?: InspectOptions): string;
	/** Render tabular data as an aligned box-drawn table. */
	table(data: unknown, properties?: readonly string[] | Record<string, string>, options?: InspectOptions): string;
}

/** Output formats accepted by `Bun.color`. */
export type ColorOutputFormat =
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
export interface ColorRGBA {
	/** Red channel. */
	r: number;
	/** Green channel. */
	g: number;
	/** Blue channel. */
	b: number;
	/** Alpha channel in the 0-1 range. */
	a: number;
}

/** Cookie initialization options matching `Bun.Cookie`. */
export interface CookieInit {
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
export interface CookieInstance {
	/** Cookie name. */
	name: string;
	/** Cookie value. */
	value: string;
	/** Optional cookie domain. */
	domain?: string;
	/** Optional cookie path. */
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
	/** Return a plain object representation. */
	toJSON(): Record<string, unknown>;
}

/** Cookie constructor accepted by `bun.Cookie`. */
export interface CookieConstructor {
	new (name: string, value: string, options?: Partial<CookieInit>): CookieInstance;
	new (init: CookieInit): CookieInstance;
	/** Parse a serialized `Set-Cookie`/`Cookie` header into a cookie instance. */
	parse(cookieString: string): CookieInstance;
}

/** Map-like cookie jar matching `Bun.CookieMap`. */
export interface CookieMapInstance {
	/** Number of stored cookies. */
	readonly size: number;
	/** Return a cookie value or `null` when missing. */
	get(name: string): string | null;
	/** Return whether a cookie exists. */
	has(name: string): boolean;
	/** Set a cookie value with optional attributes. */
	set(name: string, value: string, options?: Partial<CookieInit>): void;
	/** Set a cookie from an initialization object. */
	set(options: CookieInit): void;
	/** Remove a cookie from the map. */
	delete(name: string): void;
	/** Return `Set-Cookie` header values describing mutations. */
	toSetCookieHeaders(): string[];
	/** Return a plain name/value record. */
	toJSON(): Record<string, string>;
	/** Iterate over `[name, value]` pairs. */
	entries(): IterableIterator<[string, string]>;
	/** Iterate over cookie names. */
	keys(): IterableIterator<string>;
	/** Iterate over cookie values. */
	values(): IterableIterator<string>;
	/** Invoke a callback for each cookie. */
	forEach(callback: (value: string, key: string, map: CookieMapInstance) => void): void;
	/** Iterate over `[name, value]` pairs. */
	[Symbol.iterator](): IterableIterator<[string, string]>;
}

/** CookieMap constructor accepted by `bun.CookieMap`. */
export interface CookieMapConstructor {
	new (init?: string | string[][] | Record<string, string>): CookieMapInstance;
}

/** Return type of `Bun.JSONL.parseChunk`. */
export interface JsonlChunkResult {
	/** Successfully parsed values from complete lines. */
	values: unknown[];
	/** Number of bytes/characters consumed. */
	read: number;
	/** Whether the input was fully consumed. */
	done: boolean;
	/** Parse error for the first malformed complete line, if any. */
	error: SyntaxError | null;
}

/** Parsed JSONL helper interface. */
export interface JsonlParser {
	/** Parse every line of a JSONL document into an array. */
	parse(input: string | Uint8Array | ArrayBuffer): unknown[];
	/** Parse a chunk of JSONL, returning consumed offset and partial state. */
	parseChunk(input: string | Uint8Array | ArrayBuffer): JsonlChunkResult;
}

/** Options accepted by `Bun.XML.parse`. */
export interface XmlParseOptions {
	/** Use Bun's compact object shape instead of `{ name, attributes, children }`. */
	compact?: boolean;
}

/** Options accepted by `Bun.wrapAnsi`. */
export interface WrapAnsiOptions {
	/** Prefer breaking at word boundaries. */
	wordWrap?: boolean;
	/** Break words that exceed the width. */
	hard?: boolean;
	/** Trim whitespace around line breaks. */
	trim?: boolean;
}

/** Options accepted by `Bun.stringWidth`. */
export interface StringWidthOptions {
	/** Count ANSI escape sequences as visible characters. */
	countAnsiEscapeCodes?: boolean;
}

/** Parsed semver version components. */
export interface SemverVersion {
	/** Major version. */
	major: number;
	/** Minor version. */
	minor: number;
	/** Patch version. */
	patch: number;
	/** Prerelease identifiers. */
	prerelease: Array<string | number>;
	/** Build metadata identifiers. */
	build: string[];
}

/** Semver helper interface matching `Bun.semver`. */
export interface SemverApi {
	/** Check whether a version satisfies a range expression. */
	satisfies(version: string, range: string): boolean;
	/** Compare two versions, returning -1, 0, or 1. */
	order(a: string, b: string): -1 | 0 | 1;
}

/** Options accepted by `Bun.Glob.scan` and `scanSync`. */
export interface GlobScanOptions {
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
export interface GlobOptions extends GlobScanOptions {}

/** MIME type marker for binary data. */
export type BinaryType = string;
