import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const BUN_GLOBAL_DTS = path.resolve(import.meta.dir, "..", "types", "bun-global.d.ts");

/**
 * Fixture compiled with `"types": []`, DOM libs only, and no `@types/bun` or `@types/node`.
 * Every `Bun.*` value, `Bun.*` namespace type, and virtual `bun*` module export used by the
 * repository is referenced here so a missing or drifting declaration fails this test.
 */
const FIXTURE = `import BunDefault, {
	$,
	YAML,
	JSONC,
	type Subprocess,
	type Socket,
	type TCPSocketListener,
	type Server,
	type Spawn,
	type ServerWebSocket,
	type WebSocketOptions,
	type WebSocketHandler,
} from "bun";
import {
	Database,
	SQLiteError,
	constants,
	type Changes,
	type SQLQueryBindings,
	type Statement,
	type Transaction,
} from "bun:sqlite";
import {
	CString,
	FFIType,
	linkSymbols,
	ptr,
	suffix,
	toArrayBuffer,
	dlopen,
	type Pointer,
} from "bun:ffi";
import {
	deserialize,
	estimateShallowMemoryUsageOf,
	heapStats,
	memoryUsage,
	profile,
	samplingProfilerStackTraces,
	serialize,
	startRemoteDebugger,
	startSamplingProfiler,
	type HeapStats,
	type MemoryUsage,
	type SamplingProfile,
	type SamplingProfileStackTraces,
} from "bun:jsc";

// ── runtime metadata and primitives ─────────────────────────────────────────
const version: string = Bun.version;
const main: string = Bun.main;
const argv: string[] = Bun.argv;
const isMainThread: boolean = Bun.isMainThread;
const envValue: string | undefined = Bun.env.HOME;
const defaultBun: typeof Bun = BunDefault;
const defaultVersion: string = BunDefault.version;

Bun.gc();
await Bun.sleep(1);
Bun.sleepSync(1);
const equal: boolean = Bun.deepEquals({ a: 1 }, { a: 1 }, true);
const html: string = Bun.escapeHTML("<b>");
const uuid7: string = Bun.randomUUIDv7();
const uuid7Bytes: Uint8Array = Bun.randomUUIDv7("buffer");
const uuid5: string = Bun.randomUUIDv5("name", "dns");
const uuid5Bytes: Uint8Array = Bun.randomUUIDv5("name", "oid", "buffer");
const inspected: string = Bun.inspect({ a: 1 }, { depth: 2, colors: false });
const table: string = Bun.inspect.table([{ a: 1 }], ["a"], { colors: false });
const found: string | null = Bun.which("bun", { PATH: "/usr/bin", cwd: "/tmp" });
const satisfies: boolean = Bun.semver.satisfies("1.2.3", ">=1.0.0");
const order: -1 | 0 | 1 = Bun.semver.order("1.0.0", "2.0.0");
const hex: string | null = Bun.color("#ff0000", "hex");
const rgb: [number, number, number] | null = Bun.color("red", "[rgb]");
const rgba: number[] | null = Bun.color("red", "[rgba]");
const stripped: string = Bun.stripANSI("\\u001b[31mred\\u001b[39m");
const width: number = Bun.stringWidth("hello", { countAnsiEscapeCodes: false });
const wrapped: string = Bun.wrapAnsi("hello world", 5, { hard: true });
const streamText: string = await Bun.readableStreamToText(new Response("ok").body!);
const concatenated: Uint8Array = Bun.concatArrayBuffers([new Uint8Array([1])], Infinity, true);
const concatenatedBuffer: ArrayBuffer = Bun.concatArrayBuffers([new Uint8Array([1])]);
const nanos: number = Bun.nanoseconds();

// ── hashing and crypto ──────────────────────────────────────────────────────
const hashValue: bigint = Bun.hash("data");
const hashFunction: Bun.HashFunction = Bun.hash;
const wyhash: bigint = Bun.hash.wyhash("data", 1n);
const xxHash32: number = Bun.hash.xxHash32("data", 1);
const xxHash64: bigint = Bun.hash.xxHash64("data", 1n);
const xxHash3: bigint = Bun.hash.xxHash3("data");
const crc32: number = Bun.hash.crc32("data");
const adler32: number = Bun.hash.adler32("data");
const cityHash32: number = Bun.hash.cityHash32("data");
const cityHash64: bigint = Bun.hash.cityHash64("data");
const murmur32v3: number = Bun.hash.murmur32v3("data");
const murmur64v2: bigint = Bun.hash.murmur64v2("data");

const hasher: Bun.CryptoHasher = new Bun.CryptoHasher("sha256");
const hasherHex: string = hasher.update("a").update("b").digest("hex");
const hasherCopy: string = hasher.copy().digest("base64");
const hasherBytes: Uint8Array = new Bun.CryptoHasher("sha256").update("a").digest();
const hasherInto: Uint8Array = new Bun.CryptoHasher("sha256").update("a").digest(new Uint8Array(32));
const hasherStatic: string = Bun.CryptoHasher.hash("sha256", "data", "hex");

const sha256: Bun.SHA256 = new Bun.SHA256();
const sha256Hex: string = sha256.update("data").digest("hex");
const sha256Copy: Bun.SHA256 = sha256.copy();
const sha256Static: string = Bun.SHA256.hash("data", "base64url");
const sha256Into: Uint8Array = Bun.SHA256.hash("data", new Uint8Array(32));
const sha256Bytes: Uint8Array = Bun.SHA256.hash("data");

const sha1: Bun.SHA1 = new Bun.SHA1();
const sha1Hex: string = sha1.update("data").digest("hex");
const sha1Static: string = Bun.SHA1.hash("data", "hex");
const sha1Bytes: Uint8Array = Bun.SHA1.hash("data");
const shaHex: string = Bun.sha("data", "hex");
const shaBytes: Uint8Array = Bun.sha("data");

// ── filesystem, URLs, stdio ─────────────────────────────────────────────────
const file: Bun.BunFile = Bun.file("/tmp/example.txt", { type: "text/plain" });
const fileBytes: Promise<Uint8Array> = file.bytes();
const fileStream: ReadableStream<Uint8Array<ArrayBuffer>> = file.stream();
const fileStat: Promise<Bun.FileStatInfo> = file.stat();
const sink: Bun.FileSink = file.writer({ highWaterMark: 1024 });
sink.write("chunk");
await sink.flush();
await sink.end();
const written: number = await Bun.write(file, "content", { createPath: true });
const writtenStdout: number = await Bun.write(Bun.stdout, "out");
const url: URL = Bun.pathToFileURL("/tmp/a");
const filePath: string = Bun.fileURLToPath(url);
const resolved: string = Bun.resolveSync("./a", "/tmp");
const stdin: Bun.BunFile = Bun.stdin;
const stdinText: Promise<string> = stdin.text();
const stdout: Bun.BunFile = Bun.stdout;
const stderr: Bun.BunFile = Bun.stderr;
const stdoutSink: Bun.FileSink = stdout.writer();

// ── structured formats ──────────────────────────────────────────────────────
const glob: Bun.Glob = new Bun.Glob("**/*.ts", { dot: true });
const globMatch: boolean = glob.match("a.ts");
const globScan: AsyncIterableIterator<string> = glob.scan({ cwd: "/tmp", absolute: true });
const globScanSync: IterableIterator<string> = glob.scanSync("/tmp");
const yamlText: string = YAML.stringify({ a: 1 }, null, 2);
const yamlParsed: unknown = YAML.parse(yamlText);
const jsoncParsed: unknown = JSONC.parse('{"a":1}');
const json5Parsed: unknown = Bun.JSON5.parse("{a:1}");
const json5Text: string | undefined = Bun.JSON5.stringify({ a: 1 });
const jsonlValues: unknown[] = Bun.JSONL.parse("1\\n2\\n");
const jsonlChunk: Bun.JsonlChunkResult = Bun.JSONL.parseChunk("1\\n2\\n");
const tomlParsed: unknown = Bun.TOML.parse("a = 1");
const tomlText: string | undefined = Bun.TOML.stringify({ a: 1 });
const xmlNode: Bun.XML.Node = Bun.XML.parse("<root attr=\\"1\\">text</root>", { compact: false });
const xmlDocument: Bun.XML.Document = Bun.XML.parse("<root/>", { compact: true });
const xmlEither: Bun.XML.Node | Bun.XML.Document = Bun.XML.parse("<root/>");
const xmlText: string = Bun.XML.stringify(xmlNode);

// ── compression ─────────────────────────────────────────────────────────────
const payload = new TextEncoder().encode("payload");
const gzipped: Uint8Array = Bun.gzipSync(payload, { level: 9 });
const gunzipped: Uint8Array = Bun.gunzipSync(gzipped);
const deflated: Uint8Array = Bun.deflateSync(payload, { library: "libdeflate", level: 1 });
const inflated: Uint8Array = Bun.inflateSync(deflated, { windowBits: 15 });
const zstdCompressed: Uint8Array = await Bun.zstdCompress(payload, { level: 3 });
const zstdDecompressed: Uint8Array = await Bun.zstdDecompress(zstdCompressed);
const zstdCompressedSync: Uint8Array = Bun.zstdCompressSync(payload, { level: 3 });
const zstdDecompressedSync: Uint8Array = Bun.zstdDecompressSync(zstdCompressedSync);

// ── processes and shell ─────────────────────────────────────────────────────
const spawnOptions: Bun.SpawnOptions<"pipe", "pipe", "pipe"> = {
	stdin: "pipe",
	stdout: "pipe",
	stderr: "pipe",
};
const spawnOptionsAlias: Bun.SpawnOptions = spawnOptions;
const spawnOptionsNested: Bun.SpawnOptions.SpawnOptions<"pipe", "pipe", "pipe"> = spawnOptions;
const spawnOptionsImported: Spawn.SpawnOptions<"pipe", "pipe", "pipe"> = spawnOptions;
const spawnOptionsObject: Bun.SpawnOptions.OptionsObject<"pipe", "pipe", "pipe"> = spawnOptions;
const spawnOptionsBase: Bun.SpawnOptions.BaseOptions<"pipe", "pipe", "pipe"> = spawnOptions;
const writableIO: Bun.SpawnOptions.WritableToIO<"pipe"> | undefined = undefined;
const readableIO: Bun.SpawnOptions.ReadableToIO<"pipe"> | undefined = undefined;
const readableSyncIO: Bun.SpawnOptions.ReadableToSyncIO<"pipe"> | undefined = undefined;

const spawned: Bun.Subprocess<"pipe", "pipe", "ignore"> = Bun.spawn(["echo", "hi"], {
	stdin: "pipe",
	stdout: "pipe",
	stderr: "ignore",
});
const spawnedImported: Subprocess<"pipe", "pipe", "ignore"> = spawned;
const spawnedDefault: Bun.Subprocess = spawned;
const spawnedFromOptions: Bun.Subprocess = Bun.spawn({ cmd: ["echo", "hi"], stdout: "ignore" });
const childStdin: Bun.FileSink = spawned.stdin;
const childStdout: ReadableStream<Uint8Array<ArrayBuffer>> = spawned.stdout;
const childExit: Promise<number> = spawned.exited;
const childPid: number = spawned.pid;
spawned.kill("SIGTERM");
spawned.unref();
const childStderr: undefined = spawned.stderr;

const synced: Bun.SyncSubprocess = Bun.spawnSync(["echo", "hi"], {
	stdout: "pipe",
	stderr: "ignore",
	timeout: 1000,
});
const syncedStdout: Uint8Array = synced.stdout;
const syncedExit: number = synced.exitCode;
const syncedSuccess: boolean = synced.success;

const shellPromise: Bun.ShellPromise = $\`echo hi\`;
const shellText: string = await $\`echo hi\`.quiet().nothrow().text();
const shellOutput: Bun.ShellOutput = await $\`echo hi\`;
const shellExit: number = shellOutput.exitCode;
const shellStderr: Uint8Array = shellOutput.stderr;
const shellTag: Bun.ShellTag = $;
const shellTagFromBun: Bun.ShellTag = Bun.$;

// ── servers, sockets, WebSockets ────────────────────────────────────────────
const server: Bun.Server<{ id: number }> = Bun.serve<{ id: number }>({
	hostname: "127.0.0.1",
	port: 0,
	idleTimeout: 10,
	development: { hmr: false },
	routes: { "/": new Response("ok") },
	fetch(request: Request, srv: Bun.Server<{ id: number }>): Response | undefined {
		const ip = srv.requestIP(request);
		srv.timeout(request, 0);
		if (request.url.endsWith("/ws")) {
			const upgraded = srv.upgrade(request, { data: { id: 1 }, headers: { "x-token": "1" } });
			return upgraded ? undefined : new Response(null, { status: 400 });
		}
		return new Response(ip?.address ?? "unknown");
	},
	websocket: {
		maxPayloadLength: 1024,
		idleTimeout: 30,
		perMessageDeflate: false,
		open(ws: Bun.ServerWebSocket<{ id: number }>) {
			ws.subscribe("room");
		},
		message(ws, message) {
			ws.send(message);
			ws.publish("room", message);
		},
		close(ws, code, reason) {
			void [code, reason, ws.data.id];
		},
	},
});
const serverType: Server<{ id: number }> = server;
const serverPort: number | undefined = server.port;
const serverUrl: URL = server.url;
server.ref();
server.unref();
await server.stop(true);

const listener: TCPSocketListener<{ buf: string }> = Bun.listen<{ buf: string }>({
	hostname: "127.0.0.1",
	port: 0,
	socket: {
		open(socket: Socket<{ buf: string }>) {
			socket.data = { buf: "" };
			socket.timeout(1);
		},
		data(socket, data) {
			socket.write(data);
		},
		close(socket) {
			socket.unref();
		},
		error(socket, error) {
			void [socket, error];
		},
	},
});
const listenerType: Bun.TCPSocketListener<{ buf: string }> = listener;
const connectPromise: Promise<Socket<{ buf: string }>> = Bun.connect<{ buf: string }>({
	hostname: "127.0.0.1",
	port: 80,
	socket: {
		open(socket: Socket<{ buf: string }>) {
			socket.write("hello");
		},
		data(socket, data) {
			void [socket, data];
		},
	},
});
const connected: Bun.Socket<{ buf: string }> = await connectPromise;
const socketHandlerType: Bun.SocketHandler<{ buf: string }> = {
	open(socket) {
		socket.data = { buf: "" };
	},
};

const wsClientOptions: Bun.WebSocketOptions = {
	headers: { Authorization: "Bearer token" },
	proxy: "http://localhost:8080",
	protocols: ["x"],
	tls: { rejectUnauthorized: true },
};
const wsServerOptions: Bun.WebSocketOptions<{ id: number }> = {
	maxPayloadLength: 1024,
	perMessageDeflate: false,
};
const ws: Bun.WebSocket = new Bun.WebSocket("wss://example.com", wsClientOptions);
const wsFromBun: Bun.WebSocket = new Bun.WebSocket("wss://example.com", "proto");
const wsState: number = ws.readyState;
ws.onopen = () => {};
ws.onmessage = event => {
	void event.data;
};
ws.onerror = () => {};
ws.onclose = () => {};
ws.send("hello");
ws.close(1000, "done");
const wsHandler: Bun.WebSocketHandler<{ id: number }> = {
	message(socket, message) {
		socket.send(message);
	},
};
const wsHandlerType: WebSocketHandler<{ id: number }> = wsHandler;
const wsOptionsType: WebSocketOptions<{ id: number }> = wsServerOptions;

// ── cookies and terminal ────────────────────────────────────────────────────
const cookieInit: Bun.CookieInit = { name: "session", value: "abc", sameSite: "lax" };
const cookie: Bun.Cookie = Bun.Cookie.parse("session=abc; Path=/");
const cookieFromInit: Bun.Cookie = new Bun.Cookie(cookieInit);
const cookieByName: Bun.Cookie = new Bun.Cookie("session", "abc", { path: "/" });
const cookieSerialized: string = cookie.serialize();
const cookieExpired: boolean = cookie.isExpired();
const cookieMap: Bun.CookieMap = new Bun.CookieMap();
cookieMap.set("a", "b");
cookieMap.set(cookieInit);
const cookieValue: string | null = cookieMap.get("a");
const cookieHas: boolean = cookieMap.has("a");
const cookieHeaders: string[] = cookieMap.toSetCookieHeaders();
const cookieIter: IterableIterator<[string, string]> = cookieMap[Symbol.iterator]();
cookieMap.delete("a");

await using terminal = new Bun.Terminal({
	cols: 80,
	rows: 24,
	data(tty, data) {
		tty.write(data);
	},
	exit() {},
});
terminal.write("hi");
await terminal.close();
const terminalType: Bun.Terminal = terminal;
const terminalOptions: Bun.TerminalOptions = { cols: 80, rows: 24 };

// ── secrets ─────────────────────────────────────────────────────────────────
const secret: string | null = await Bun.secrets.get({ service: "svc", name: "n" });
await Bun.secrets.set({ service: "svc", name: "n", value: "v" });
const secretDeleted: boolean = await Bun.secrets.delete({ service: "svc", name: "n" });

// ── SQL, image, archive, transpiler, plugin, build ──────────────────────────
const sqlClient: Bun.SQL = new Bun.SQL("sqlite::memory:");
const sqlRows: unknown[] = await sqlClient.unsafe("SELECT 1", []);
const sqlTagged: unknown[] = await sqlClient\`SELECT 1\`;
await sqlClient.transaction(async transaction => {
	await transaction.unsafe("SELECT 1");
});
await sqlClient.end();

const image: Bun.Image = new Bun.Image(new Uint8Array([0]), { maxPixels: 1024 });
const imageMeta: Bun.Image.Metadata = await image.metadata();
const imageFormat: Bun.Image.Format = imageMeta.format;
const imagePipeline: Bun.Image = image
	.resize(10, 10)
	.crop({ left: 0, top: 0, width: 5, height: 5 })
	.rotate(90)
	.flip()
	.flop()
	.grayscale()
	.png()
	.jpeg({ quality: 80 })
	.webp();
const imageBytes: Uint8Array = await imagePipeline.bytes();
const imageBuffer: Uint8Array = await image.toBuffer("png");
const imageBlob: Blob = await image.toBlob("webp");
const imageBase64: string = await image.toBase64();

const archive: Bun.Archive = new Bun.Archive({ "a.txt": "hello" });
const archiveFromBytes: Bun.Archive = new Bun.Archive(new Uint8Array([0]));
const archiveFiles: Map<string, File> = await archive.files();
const archiveBytes: Uint8Array = await archive.bytes();
const archiveBlob: Blob = await archive.blob();
const extracted: number = await archive.extract("/tmp/out", { glob: "*.txt" });
await Bun.Archive.write("/tmp/out.tar.gz", { "a.txt": "hello" }, { compress: "gzip" });

const transpiler: Bun.Transpiler = new Bun.Transpiler({ loader: "ts" });
const transformed: string = transpiler.transformSync("const x: number = 1;");
const transformedAsync: string = await transpiler.transform("const x: number = 1;");
const scanned: { exports: string[]; imports: Array<{ path: string; kind: string }> } = transpiler.scan(
	"export const a = 1;",
);
const scannedImports: Array<{ path: string; kind: string }> = transpiler.scanImports("import x from 'y';");

const plugin: Bun.BunPlugin = {
	name: "fixture",
	target: "bun",
	setup(build) {
		build.onResolve({ filter: /^foo$/ }, args => ({ path: args.path, namespace: "fixture" }));
		build.onLoad({ filter: /.*/, namespace: "fixture" }, async args => ({
			contents: args.path,
			loader: "js",
		}));
	},
};
Bun.plugin(plugin);
const buildOutput: Bun.BuildOutput = await Bun.build({
	entrypoints: ["index.ts"],
	outdir: "dist",
	target: "bun",
	format: "esm",
	plugins: [plugin],
});
const buildSuccess: boolean = buildOutput.success;
const buildLogs: string[] = buildOutput.logs.map(log => log.message);
const compileTarget: Bun.Build.CompileTarget = "bun-darwin-arm64";

// ── bun:sqlite ──────────────────────────────────────────────────────────────
interface Row {
	id: string;
	n: number;
}

using db = new Database(":memory:");
const statement: Statement<Row, [string]> = db.query<Row, [string]>(
	"SELECT id, n FROM rows WHERE id = ?",
).safeIntegers(true);
const row: Row | null = statement.get("id");
const rows: Row[] = statement.all("id");
const columns: string[] = statement.columnNames;
const paramsCount: number = statement.paramsCount;
using disposableStatement = db.prepare("SELECT 1");
const transaction: Transaction<[string, number], number> = db.transaction((id: string, n: number) => {
	void id;
	return n + 1;
});
const deferredResult: number = transaction.deferred("id", 1);
const immediateResult: number = transaction.immediate("id", 1);
const exclusiveResult: number = transaction.exclusive("id", 1);
const binding: SQLQueryBindings = "value";
const runChanges: Changes = db.run("INSERT INTO rows VALUES (?, ?)", ["id", 1]);
db.exec("CREATE TABLE rows (id TEXT, n INTEGER)");
const opened: Database = Database.open(":memory:", { readonly: true, create: false, safeIntegers: true });
const flag: number = constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI;
const sqliteErrorCtor: typeof SQLiteError = SQLiteError;
db.close();

// ── bun:ffi ─────────────────────────────────────────────────────────────────
const lib = dlopen("libc.so.6", {
	getpid: { args: [], returns: FFIType.i32 },
	memcpy: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
});
const pid: number = lib.symbols.getpid();
const buffer = new Uint8Array(16);
const pointer: Pointer = ptr(buffer);
const copied: Pointer | bigint | null = lib.symbols.memcpy(pointer, pointer, 0);
lib.close();
const cstring: CString = new CString(pointer).toString();
const arrayBuffer: ArrayBuffer = toArrayBuffer(pointer, 0, 4);
const linkedLib = linkSymbols({ getpid: { args: [], returns: FFIType.i32 } });
const linkedPid: number = linkedLib.symbols.getpid();
const suffixString: string = suffix;
const ffiType: FFIType = FFIType.i32;

// ── bun:jsc ─────────────────────────────────────────────────────────────────
const serialized: SharedArrayBuffer = serialize({ a: 1 });
const deserialized: unknown = deserialize(serialized);
const nodeBufferPayload: Uint8Array = serialize({ a: 1 }, { binaryType: "nodebuffer" });
const heapStatsValue: HeapStats = heapStats();
const heapSize: number = heapStatsValue.heapSize;
const memoryUsageValue: MemoryUsage = memoryUsage();
const syncProfile: SamplingProfile = profile(() => 42);
const profileFunctions: string = syncProfile.functions;
const asyncProfile: Promise<SamplingProfile> = profile(async () => 42);
startSamplingProfiler("/tmp", 100);
const stackTraces: SamplingProfileStackTraces = samplingProfilerStackTraces();
const shallowBytes: number = estimateShallowMemoryUsageOf({ a: 1 });
startRemoteDebugger("127.0.0.1", 9229);

// ── Bun namespace types ─────────────────────────────────────────────────────
const bunFileType: Bun.BunFile = file;
const fileSinkType: Bun.FileSink = sink;
const subprocessType: Bun.Subprocess = spawned;
const syncSubprocessType: Bun.SyncSubprocess = synced;
const spawnOptionsType: Bun.SpawnOptions = spawnOptionsAlias;
const whichOptionsType: Bun.WhichOptions = { PATH: "/usr/bin" };
const socketType: Bun.Socket<{ buf: string }> = connected;
const tcpListenerType: Bun.TCPSocketListener<{ buf: string }> = listener;
const serverWebSocketType: Bun.ServerWebSocket<{ id: number }> =
	null as unknown as Bun.ServerWebSocket<{ id: number }>;
const clientWebSocketType: Bun.WebSocket = ws;
const encodingType: Bun.Encoding = "utf8";
const decoded: string = new TextDecoder(encodingType).decode(new Uint8Array([104, 105]));
const transferable: Bun.Transferable = new ArrayBuffer(8);
const formDataValue: Bun.FormDataEntryValue = "value";
const readResult: Bun.ReadableStreamDefaultReadResult<Uint8Array> = { done: false, value: new Uint8Array([1]) };
const shellOutputType: Bun.ShellOutput = shellOutput;
const shellPromiseType: Bun.ShellPromise = shellPromise;
const shellTagType: Bun.ShellTag = shellTag;
const serveOptionsType: Bun.ServeOptions<{ id: number }> = { port: 0 };
const listenOptionsType: Bun.ListenOptions<{ buf: string }> = {
	hostname: "127.0.0.1",
	port: 0,
	socket: { open() {} },
};
const connectOptionsType: Bun.ConnectOptions<{ buf: string }> = {
	hostname: "127.0.0.1",
	port: 0,
	socket: { open() {} },
};
const statType: Bun.FileStatInfo = await file.stat();
const cookieInitType: Bun.CookieInit = cookieInit;
const imageFormatType: Bun.Image.Format = imageFormat;
const pluginType: Bun.BunPlugin = plugin;
const globType: Bun.Glob = glob;
const cryptoHasherType: Bun.CryptoHasher = hasher;
const sha256Type: Bun.SHA256 = sha256;
const sha1Type: Bun.SHA1 = sha1;
const sqlType: Bun.SQL = sqlClient;
const imageType: Bun.Image = image;
const archiveType: Bun.Archive = archive;
const transpilerType: Bun.Transpiler = transpiler;
const cookieType: Bun.Cookie = cookie;
const cookieMapType: Bun.CookieMap = cookieMap;

void [
	defaultBun,
	defaultVersion,
	version,
	main,
	argv,
	isMainThread,
	envValue,
	equal,
	html,
	uuid7,
	uuid7Bytes,
	uuid5,
	uuid5Bytes,
	inspected,
	table,
	found,
	satisfies,
	order,
	hex,
	rgb,
	rgba,
	stripped,
	width,
	wrapped,
	streamText,
	concatenated,
	concatenatedBuffer,
	nanos,
	hashValue,
	hashFunction,
	wyhash,
	xxHash32,
	xxHash64,
	xxHash3,
	crc32,
	adler32,
	cityHash32,
	cityHash64,
	murmur32v3,
	murmur64v2,
	hasherHex,
	hasherCopy,
	hasherBytes,
	hasherInto,
	hasherStatic,
	sha256Hex,
	sha256Copy,
	sha256Static,
	sha256Into,
	sha256Bytes,
	sha1Hex,
	sha1Static,
	sha1Bytes,
	shaHex,
	shaBytes,
	fileBytes,
	fileStream,
	fileStat,
	written,
	writtenStdout,
	filePath,
	resolved,
	stdinText,
	stdoutSink,
	globMatch,
	globScan,
	globScanSync,
	yamlParsed,
	jsoncParsed,
	json5Parsed,
	json5Text,
	jsonlValues,
	jsonlChunk,
	tomlParsed,
	tomlText,
	xmlDocument,
	xmlEither,
	xmlText,
	gunzipped,
	deflated,
	inflated,
	zstdDecompressed,
	zstdDecompressedSync,
	spawnOptionsImported,
	spawnOptionsObject,
	spawnOptionsBase,
	writableIO,
	readableIO,
	readableSyncIO,
	spawnedImported,
	spawnedDefault,
	spawnedFromOptions,
	childStdin,
	childStdout,
	childExit,
	childPid,
	childStderr,
	syncedStdout,
	syncedExit,
	syncedSuccess,
	shellText,
	shellExit,
	shellStderr,
	shellTagFromBun,
	serverType,
	serverPort,
	serverUrl,
	listenerType,
	socketHandlerType,
	wsServerOptions,
	wsFromBun,
	wsState,
	wsHandlerType,
	wsOptionsType,
	cookieFromInit,
	cookieByName,
	cookieSerialized,
	cookieExpired,
	cookieValue,
	cookieHas,
	cookieHeaders,
	cookieIter,
	terminalType,
	terminalOptions,
	secret,
	secretDeleted,
	sqlRows,
	sqlTagged,
	imageMeta,
	imageBytes,
	imageBuffer,
	imageBlob,
	imageBase64,
	archiveFromBytes,
	archiveFiles,
	archiveBytes,
	archiveBlob,
	extracted,
	transformed,
	transformedAsync,
	scanned,
	scannedImports,
	buildSuccess,
	buildLogs,
	compileTarget,
	row,
	rows,
	columns,
	paramsCount,
	deferredResult,
	immediateResult,
	exclusiveResult,
	binding,
	runChanges,
	opened,
	flag,
	sqliteErrorCtor,
	pid,
	copied,
	cstring,
	arrayBuffer,
	linkedPid,
	suffixString,
	ffiType,
	deserialized,
	nodeBufferPayload,
	heapSize,
	memoryUsageValue,
	profileFunctions,
	asyncProfile,
	stackTraces,
	shallowBytes,
	bunFileType,
	fileSinkType,
	subprocessType,
	syncSubprocessType,
	spawnOptionsType,
	whichOptionsType,
	socketType,
	serverWebSocketType,
	clientWebSocketType,
	decoded,
	transferable,
	formDataValue,
	readResult,
	shellOutputType,
	shellPromiseType,
	shellTagType,
	serveOptionsType,
	listenOptionsType,
	connectOptionsType,
	statType,
	cookieInitType,
	imageFormatType,
	pluginType,
	globType,
	cryptoHasherType,
	sha256Type,
	sha1Type,
	sqlType,
	imageType,
	archiveType,
	transpilerType,
	cookieType,
	cookieMapType,
];
`;

describe("non-Bun TypeScript declarations", () => {
	test("bun-global.d.ts compiles without @types/bun", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-pi-utils-bun-global-"));
		try {
			const dtsRelative = path.relative(tempDir, BUN_GLOBAL_DTS).split(path.sep).join("/");
			const tsconfig = {
				compilerOptions: {
					types: [],
					lib: ["ESNext", "DOM", "DOM.Iterable"],
					strict: true,
					skipLibCheck: false,
					noEmit: true,
					target: "ESNext",
					module: "ESNext",
				},
				files: [dtsRelative, "fixture.ts"],
			};
			await fs.writeFile(path.join(tempDir, "tsconfig.json"), `${JSON.stringify(tsconfig, null, 2)}\n`);
			await fs.writeFile(path.join(tempDir, "fixture.ts"), FIXTURE);

			const result = Bun.spawnSync(
				[process.execPath, "check", "--no-script", "-p", path.join(tempDir, "tsconfig.json")],
				{ cwd: tempDir, stdout: "pipe", stderr: "pipe" },
			);
			const output = `${result.stdout.toString()}${result.stderr.toString()}`;
			expect(result.exitCode, output).toBe(0);
		} finally {
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});
});
