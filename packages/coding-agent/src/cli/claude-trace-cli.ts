/**
 * Fully automated Claude Code /v1/messages capture helper.
 *
 * Starts a local CONNECT proxy, MITMs TLS using a local self-signed debug
 * certificate, drives Claude Code through a headless PTY/xterm, and returns the
 * first completed /v1/messages request/response exchange.
 */
import * as net from "node:net";
import * as path from "node:path";
import * as tls from "node:tls";
import * as zlib from "node:zlib";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import { PtySession } from "@oh-my-pi/pi-natives";
import { errorMessage } from "@oh-my-pi/pi-utils";
import xterm from "@oh-my-pi/pi-utils/vterm";

const DEFAULT_PROXY_HOST = "127.0.0.1";
const DEFAULT_PROXY_PORT = 8080;
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 40;
const DOUBLE_CRLF = Buffer.from("\r\n\r\n", "latin1");
const CRLF = Buffer.from("\r\n", "latin1");
const EMPTY = Buffer.alloc(0);
const TEXT_DECODER = new TextDecoder();
const BAD_REQUEST = "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n";

// Debug-only local MITM certificate. Claude is launched with
// NODE_TLS_REJECT_UNAUTHORIZED=0, so the certificate has no trust value; it only
// lets Node's TLS stack complete the CONNECT tunnel handshake.
export const CLAUDE_TRACE_DEBUG_CERT = `-----BEGIN CERTIFICATE-----
MIIDFzCCAf+gAwIBAgIUAe9omAqLbydZc5ZYZGhwbbpMSF0wDQYJKoZIhvcNAQEL
BQAwGzEZMBcGA1UEAwwQb21wLWNsYXVkZS10cmFjZTAeFw0yNjA2MDIwODA2MjFa
Fw0zNjA1MzAwODA2MjFaMBsxGTAXBgNVBAMMEG9tcC1jbGF1ZGUtdHJhY2UwggEi
MA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCmpGe5T8B0oA2L82Rn5JJdXOBS
ZX0DyBjiIK+Tqe8T3oAr41XDLnweqtrMDSBDYbVqAoKjNbaTUSYYcxSm0MAVs63w
08SfJmShZM9pElfANqXqMiyhksFgji7JEyt/rbbId207a7s5KvRvm3g/sxN/wGtr
C5LCLMlc2GWEGD8qrVIQbmLw884qvtXi70RFUPP3Wpy4wGMWSdE+9IA27R5cMJS5
oHsO4HGB6J8VzLY+HGY2yr4BJ9qrAyjd1UetFd9RdcjyWpsbAfX8nWP+uleTNOiT
ExNz7dPt/k6OPLNmI1iT/ruRS0uUzHZTimPd67TPQR/70RaW7Bh5wArawGw9AgMB
AAGjUzBRMB0GA1UdDgQWBBQa4Ir8P3GAolZoPiuB4V2cq3riAjAfBgNVHSMEGDAW
gBQa4Ir8P3GAolZoPiuB4V2cq3riAjAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3
DQEBCwUAA4IBAQClPYki235gDEUu7eDm60qsAGWxbKVv4pSh+vB+xgNgzMk4aOuU
mSfp8Y8covwklph8VfDoKTaEGqqX0Q5s74Ctl6Mwy7b0u8Zztk/g4GynLocI7TQD
ftZMgZka49+FkEsjp+XZtQbO4vOL5UsccpsLhFQQQuhVyiJ4gNo/VzgvSDkBuf3Q
Rz7xFiDKCqFEoMPty4+nKEw5832FJ5mDCOyMk6fGSO8Wbt/hmRQQFu2cSdoBs0OT
AQQJETQjPkKeTDX4jdSAlOeKwfyjfdfgeQuMkzX8xafisJa66MLPzOVbIuGbvbWD
QVCd76iYPcfNK+JZUhmAUvTHSuwgJMZ6+NgI
-----END CERTIFICATE-----`;

export const CLAUDE_TRACE_DEBUG_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCmpGe5T8B0oA2L
82Rn5JJdXOBSZX0DyBjiIK+Tqe8T3oAr41XDLnweqtrMDSBDYbVqAoKjNbaTUSYY
cxSm0MAVs63w08SfJmShZM9pElfANqXqMiyhksFgji7JEyt/rbbId207a7s5KvRv
m3g/sxN/wGtrC5LCLMlc2GWEGD8qrVIQbmLw884qvtXi70RFUPP3Wpy4wGMWSdE+
9IA27R5cMJS5oHsO4HGB6J8VzLY+HGY2yr4BJ9qrAyjd1UetFd9RdcjyWpsbAfX8
nWP+uleTNOiTExNz7dPt/k6OPLNmI1iT/ruRS0uUzHZTimPd67TPQR/70RaW7Bh5
wArawGw9AgMBAAECggEADX2mhA3H0pPuj35J36X/5Me9xWM//AwOr6febwGalazg
Ctg3EOZ01/VptzaiKQetAdhoLmxidooNn9HD7JQJKPid7q7w7m1+R26mN/xrLD2A
WyBqv+iQoo+ANs5y1BMChuIxmVY/FwFk6UWDNlekuXqgzPln4okbrYTmBbaszniO
Mu1SI/3fpnTA3iJ634FUSRVoUPP8r0WEEUtpW1wAhsJR701gvKRYw/+YcRglkhm7
T4l6TuBcgIVzUqAc3oZLHVIMKN0ZprZSeopSRozTcUANfYONakvK9Hx1qf+/rmTR
qZHg2uOxlqvxyABnwdk8rmyFx8YqUeN9jaAbbXxtBQKBgQDQRjc0gVg4STqcFqUu
FW35MZ88S7+xTuRd/EG1dpsu2lptx1yhSLTsF5GfxBQKXCQUfWrpkyuCmlV6s+wJ
H0LSyAJQ4ffBsFterQz7dRKTlhRJNk5PYn8jjNCAuBYVSbQZqZ3yZgG3CT3G5+PZ
8Ln3tJHqTRfP5B8KTMcNYiLI0wKBgQDM0/gdb9Dvdz/32GIpxwNNIb52IxnNVVrm
M69+4XNg6CqvctZFuaMQ03W2J5IKAdESaCGLz9pwHZRjfBORcw3BPKD2QkfN5NJg
hWvLlfAsblCYiCCjTCB6rf1OJOQ5fHoNFh1wqDaQCk0flsb9nlZmQQR5ZUHaJhSC
QqMmeKvMrwKBgQDDzp+sH0Z/dGlDwg59auw/caWRHG4WFmOg8L4eCmoO/H4z41B0
2VQu+mGQYNmue733/Yl8Gz62xL5EY88vLFK4tA1pWWiCknj0Y6Fm70QNuPVNd17c
R2/cTlDgEzG/xdEqp0q1T62hFXEdBXoztZxBA2SDcQNIEeIU3uXs8SxevQKBgFp4
acf+wody4aNERR900sV32RtvJ49lWxAA1kwxone0NF5oV7JWa2scK4r4cW3QHZuG
uQJ7HV2WAxvqCu6cpf+rGuGKpxKPNkkBxXoX0Qye8SReRCQ8lL/7J74jV1b43yP2
l6xR8D+w/R2tyFjvXfQuVZ6VFgAX/8kFS/DLLf7rAoGAcnFgCwyzcq6FWL8iW23J
GnbZ0IQk6SPch87MzMmnOFlEXrCf5l832vwI65tNzOoB0yQoWVfBv5sb4Zy9zeFj
FbkpRZC0Kfi9PLzDV4IawoIINYthOJxIKJg+yrmrUWCggXxwdzYIYKLRIskMXoYs
mNMXfUstElEcKO7+DKiPi6U=
-----END PRIVATE KEY-----`;

export interface HeaderEntry {
	name: string;
	value: string;
}

interface CapturedHttpMessage {
	version: string;
	headers: HeaderEntry[];
	body: string;
}

export interface CapturedRequest extends CapturedHttpMessage {
	method: string;
	path: string;
}

export interface CapturedResponse extends CapturedHttpMessage {
	statusCode: number | undefined;
	statusMessage: string;
}

export interface CapturedMessagesExchange {
	target: string;
	request: CapturedRequest;
	response: CapturedResponse;
}

export type ClaudeMessagesProxyOptions = Pick<
	ClaudeTraceCommandArgs,
	"host" | "port" | "upstreamTlsRejectUnauthorized"
>;

export interface ClaudeTraceCommandArgs {
	command?: string;
	message?: string;
	cwd?: string;
	host?: string;
	port?: number;
	timeoutMs?: number;
	inputDelayMs?: number;
	json?: boolean;
	upstreamTlsRejectUnauthorized?: boolean;
}

/** Request fields are empty on responses; status fields are unset on requests. */
interface ParsedHttpMessage {
	method: string;
	path: string;
	version: string;
	statusCode?: number;
	statusMessage: string;
	headers: HeaderEntry[];
	body: Buffer;
}

interface ConnectTarget {
	host: string;
	port: number;
	display: string;
}

/** Fixed byte length (0 = no body), chunked transfer, or read until the connection ends. */
type BodyMode = number | "chunked" | "until-end";

type ParsedHead = Omit<ParsedHttpMessage, "body"> & { bodyMode: BodyMode };

function headerValue(headers: readonly HeaderEntry[], name: string): string | undefined {
	return headers.find(header => header.name.toLowerCase() === name)?.value;
}

function parseHeaders(headText: string): { startLine: string; headers: HeaderEntry[] } {
	const [startLine = "", ...lines] = headText.split("\r\n");
	const headers: HeaderEntry[] = [];
	for (const line of lines) {
		const colon = line.indexOf(":");
		if (colon > 0) headers.push({ name: line.slice(0, colon), value: line.slice(colon + 1).trim() });
	}
	return { startLine, headers };
}

function isValidPort(port: number): boolean {
	return Number.isSafeInteger(port) && port > 0 && port <= 65535;
}

/** Decoded chunked body and the bytes it spans (including trailers), or null while incomplete. */
function parseChunkedBody(buffer: Buffer): { end: number; body: Buffer } | null {
	let offset = 0;
	const chunks: Buffer[] = [];
	while (true) {
		const lineEnd = buffer.indexOf(CRLF, offset);
		if (lineEnd < 0) return null;
		const sizeLine = buffer.subarray(offset, lineEnd).toString("latin1");
		const size = Number.parseInt(sizeLine.split(";", 1)[0]!.trim(), 16);
		if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Invalid chunk size: ${sizeLine}`);
		const dataStart = lineEnd + CRLF.length;
		if (size === 0) {
			if (buffer.length < dataStart + CRLF.length) return null;
			if (buffer.subarray(dataStart, dataStart + CRLF.length).equals(CRLF)) {
				return { end: dataStart + CRLF.length, body: Buffer.concat(chunks) };
			}
			const trailerEnd = buffer.indexOf(DOUBLE_CRLF, dataStart);
			if (trailerEnd < 0) return null;
			return { end: trailerEnd + DOUBLE_CRLF.length, body: Buffer.concat(chunks) };
		}
		const chunkEnd = dataStart + size;
		if (buffer.length < chunkEnd + CRLF.length) return null;
		chunks.push(buffer.subarray(dataStart, chunkEnd));
		offset = chunkEnd + CRLF.length;
	}
}

function resolveBodyMode(isResponse: boolean, status: number | undefined, headers: readonly HeaderEntry[]): BodyMode {
	if (status !== undefined && ((status >= 100 && status < 200) || status === 204 || status === 304)) return 0;
	const transferEncoding = headerValue(headers, "transfer-encoding")?.toLowerCase();
	if (transferEncoding?.split(",").some(part => part.trim() === "chunked")) return "chunked";
	const lengthHeader = headerValue(headers, "content-length");
	const length = lengthHeader ? Number.parseInt(lengthHeader, 10) : 0;
	if (!Number.isSafeInteger(length) || length < 0) throw new Error(`Invalid Content-Length header: ${lengthHeader}`);
	return length === 0 && isResponse ? "until-end" : length;
}

/** Incremental HTTP/1.x parser for one direction of a keep-alive connection. */
class HttpMessageParser {
	readonly #isResponse: boolean;
	#buffer = EMPTY;
	#head: ParsedHead | null = null;

	constructor(kind: "request" | "response") {
		this.#isResponse = kind === "response";
	}

	/** Messages completed by `chunk`; `final` (connection end) also completes a read-until-close body. */
	push(chunk: Buffer, final = false): ParsedHttpMessage[] {
		if (chunk.length > 0) {
			this.#buffer = this.#buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.#buffer, chunk]);
		}
		const messages: ParsedHttpMessage[] = [];
		while ((this.#head ??= this.#parseHead())) {
			const { bodyMode, ...head } = this.#head;
			let end: number;
			let body: Buffer;
			if (bodyMode === "chunked") {
				const chunked = parseChunkedBody(this.#buffer);
				if (!chunked) break;
				({ end, body } = chunked);
			} else {
				end = bodyMode === "until-end" ? (final ? this.#buffer.length : -1) : bodyMode;
				if (end < 0 || this.#buffer.length < end) break;
				body = this.#buffer.subarray(0, end);
			}
			this.#buffer = this.#buffer.subarray(end);
			this.#head = null;
			messages.push({ ...head, body });
		}
		return messages;
	}

	#parseHead(): ParsedHead | null {
		const headerEnd = this.#buffer.indexOf(DOUBLE_CRLF);
		if (headerEnd < 0) return null;
		const { startLine, headers } = parseHeaders(this.#buffer.subarray(0, headerEnd).toString("latin1"));
		this.#buffer = this.#buffer.subarray(headerEnd + DOUBLE_CRLF.length);
		if (!this.#isResponse) {
			const [method = "", path = "", version = ""] = startLine.split(/\s+/u);
			return {
				method,
				path,
				version,
				statusMessage: "",
				headers,
				bodyMode: resolveBodyMode(false, undefined, headers),
			};
		}
		const match = /^(HTTP\/\d(?:\.\d)?)\s+(\d{3})(?:\s+(.*))?$/u.exec(startLine);
		const statusCode = match ? Number.parseInt(match[2]!, 10) : undefined;
		return {
			method: "",
			path: "",
			version: match?.[1] ?? "",
			statusCode,
			statusMessage: match?.[3] ?? "",
			headers,
			bodyMode: resolveBodyMode(true, statusCode, headers),
		};
	}
}

function parseConnectTarget(raw: string): ConnectTarget | null {
	const bracketed = raw.startsWith("[");
	let host: string;
	let portText: string | undefined;
	if (bracketed) {
		const end = raw.indexOf("]");
		if (end < 0) return null;
		host = raw.slice(1, end);
		if (raw.startsWith(":", end + 1)) portText = raw.slice(end + 2);
	} else {
		const colon = raw.lastIndexOf(":");
		host = colon >= 0 ? raw.slice(0, colon) : raw;
		if (colon >= 0) portText = raw.slice(colon + 1);
		if (!host) return null;
	}
	const port = Number.parseInt(portText ?? "443", 10);
	if (!isValidPort(port)) return null;
	return { host, port, display: bracketed ? `[${host}]:${port}` : `${host}:${port}` };
}

function isMessagesPath(requestTarget: string): boolean {
	let pathname = requestTarget;
	if (requestTarget.startsWith("http://") || requestTarget.startsWith("https://")) {
		try {
			pathname = new URL(requestTarget).pathname;
		} catch {}
	} else {
		pathname = requestTarget.split("?", 1)[0]!;
	}
	return pathname === "/v1/messages";
}

function decodeBody(headers: readonly HeaderEntry[], body: Buffer): string {
	const encoding = headerValue(headers, "content-encoding")?.toLowerCase().trim();
	try {
		if (encoding === "gzip") return zlib.gunzipSync(body).toString("utf8");
		if (encoding === "br") return zlib.brotliDecompressSync(body).toString("utf8");
		if (encoding === "deflate") return zlib.inflateSync(body).toString("utf8");
	} catch {}
	return TEXT_DECODER.decode(body);
}

// Claude Code fires a background warmup/classification call on its small fast
// model (a haiku variant, ANTHROPIC_SMALL_FAST_MODEL) before sending the user's
// real message. Skip it so the capture lands on the actual prompt.
function isBackgroundModelBody(body: string): boolean {
	try {
		const { model } = JSON.parse(body) as { model?: unknown };
		return typeof model === "string" && classifyModel("anthropic", model, { lenient: true }).family === "haiku";
	} catch {
		return false;
	}
}

/** One message's section of the capture report. */
function formatPart(title: string, startLine: string, message: CapturedHttpMessage): string[] {
	const headers = message.headers.map(header => `${header.name}: ${header.value}`).join("\n");
	return [`## ${title}`, startLine.trim(), "", "### Headers", headers, "", "### Body", message.body, ""];
}

export function formatCapturedMessagesExchange({ target, request, response }: CapturedMessagesExchange): string {
	return [
		`# /v1/messages capture (${target})`,
		"",
		...formatPart("Request", `${request.method} ${request.path} ${request.version}`, request),
		...formatPart(
			"Response",
			`${response.version || "HTTP"} ${response.statusCode ?? ""} ${response.statusMessage}`,
			response,
		),
	].join("\n");
}

export class ClaudeMessagesProxy {
	readonly #host: string;
	readonly #requestedPort: number;
	readonly #upstreamTlsRejectUnauthorized: boolean;
	#server: net.Server | null = null;
	#sockets = new Set<net.Socket>();
	#completed: CapturedMessagesExchange[] = [];
	#waiters: PromiseWithResolvers<CapturedMessagesExchange>[] = [];
	#stopped = false;
	#port = 0;

	constructor(options: ClaudeMessagesProxyOptions = {}) {
		this.#host = options.host ?? DEFAULT_PROXY_HOST;
		this.#requestedPort = options.port ?? DEFAULT_PROXY_PORT;
		this.#upstreamTlsRejectUnauthorized = options.upstreamTlsRejectUnauthorized ?? true;
	}

	get url(): string {
		return `http://${this.#host}:${this.#port}`;
	}

	async start(): Promise<void> {
		if (this.#server) return;
		const server = net.createServer(socket => this.#handleConnection(socket));
		this.#server = server;
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		server.once("error", reject);
		server.listen(this.#requestedPort, this.#host, () => {
			server.off("error", reject);
			const address = server.address();
			if (!address || typeof address === "string") {
				reject(new Error("Proxy did not bind to a TCP address"));
				return;
			}
			this.#port = address.port;
			resolve();
		});
		await promise;
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		for (const waiter of this.#waiters.splice(0)) {
			waiter.reject(new Error("Proxy stopped before a /v1/messages response completed"));
		}
		for (const socket of this.#sockets) socket.destroy();
		this.#sockets.clear();
		const server = this.#server;
		this.#server = null;
		if (!server) return;
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		server.close(error => (error ? reject(error) : resolve()));
		await promise;
	}

	waitForCapture(timeoutMs: number): Promise<CapturedMessagesExchange> {
		const existing = this.#completed.shift();
		if (existing) return Promise.resolve(existing);
		if (this.#stopped) return Promise.reject(new Error("Proxy is stopped"));
		const waiter = Promise.withResolvers<CapturedMessagesExchange>();
		this.#waiters.push(waiter);
		const timer = setTimeout(() => {
			const index = this.#waiters.indexOf(waiter);
			if (index >= 0) this.#waiters.splice(index, 1);
			waiter.reject(new Error("Timed out waiting for a completed /v1/messages response"));
		}, timeoutMs);
		return waiter.promise.finally(() => clearTimeout(timer));
	}

	#complete(exchange: CapturedMessagesExchange): void {
		const waiter = this.#waiters.shift();
		if (waiter) waiter.resolve(exchange);
		else this.#completed.push(exchange);
	}

	#track<T extends net.Socket>(socket: T): T {
		this.#sockets.add(socket);
		socket.once("close", () => this.#sockets.delete(socket));
		return socket;
	}

	/** Buffer the proxy request head, then tunnel CONNECT through the MITM or forward plain HTTP. */
	#handleConnection(socket: net.Socket): void {
		this.#track(socket);
		let buffer = EMPTY;
		const onData = (chunk: Buffer) => {
			const data = Buffer.from(chunk);
			buffer = buffer.length === 0 ? data : Buffer.concat([buffer, data]);
			const headerEnd = buffer.indexOf(DOUBLE_CRLF);
			if (headerEnd < 0) return;
			socket.off("data", onData);
			const head = buffer.subarray(0, headerEnd).toString("latin1");
			const rest = buffer.subarray(headerEnd + DOUBLE_CRLF.length);
			const [method, requestTarget = ""] = (head.split("\r\n", 1)[0] ?? "").split(/\s+/u);
			if (method !== "CONNECT") {
				this.#forward(socket, head, requestTarget, rest);
				return;
			}
			const target = parseConnectTarget(requestTarget);
			if (!target) socket.end(BAD_REQUEST);
			else
				socket.write("HTTP/1.1 200 Connection Established\r\n\r\n", () =>
					this.#openMitmTunnel(socket, target, rest),
				);
		};
		socket.on("data", onData);
		socket.on("error", () => socket.destroy());
	}

	#forward(socket: net.Socket, head: string, targetUrl: string, rest: Buffer): void {
		let target: ConnectTarget | null = null;
		if (targetUrl.startsWith("http://") || targetUrl.startsWith("https://")) {
			try {
				const { hostname, port: portText, protocol } = new URL(targetUrl);
				const port = portText ? Number.parseInt(portText, 10) : protocol === "https:" ? 443 : 80;
				if (isValidPort(port)) target = { host: hostname, port, display: `${hostname}:${port}` };
			} catch {}
		}
		if (!target) {
			const hostHeader = headerValue(parseHeaders(head).headers, "host");
			if (hostHeader) target = parseConnectTarget(hostHeader);
		}
		if (!target) {
			socket.end(BAD_REQUEST);
			return;
		}
		const upstream = this.#track(
			net.connect({ host: target.host, port: target.port }, () => {
				upstream.write(head);
				upstream.write(DOUBLE_CRLF);
				if (rest.length > 0) upstream.write(rest);
				socket.pipe(upstream);
				upstream.pipe(socket);
			}),
		);
		upstream.on("error", () => socket.destroy());
	}

	#openMitmTunnel(socket: net.Socket, target: ConnectTarget, rest: Buffer): void {
		const clientTls = this.#track(
			new tls.TLSSocket(socket, {
				isServer: true,
				cert: CLAUDE_TRACE_DEBUG_CERT,
				key: CLAUDE_TRACE_DEBUG_KEY,
				ALPNProtocols: ["http/1.1"],
			}),
		);
		if (rest.length > 0) clientTls.unshift(rest);
		// Explicit type argument: `tls.connect` infers `any` under some @types/node versions.
		const upstreamTls = this.#track<tls.TLSSocket>(
			tls.connect({
				host: target.host,
				port: target.port,
				servername: net.isIP(target.host) ? undefined : target.host,
				rejectUnauthorized: this.#upstreamTlsRejectUnauthorized,
				ALPNProtocols: ["http/1.1"],
			}),
		);
		const requestParser = new HttpMessageParser("request");
		const responseParser = new HttpMessageParser("response");
		// One slot per request in pipeline order; null marks requests that are not captured.
		const responseQueue: Array<Omit<CapturedMessagesExchange, "response"> | null> = [];
		const flushResponses = (messages: ParsedHttpMessage[]) => {
			for (const { statusCode, statusMessage, version, headers, body } of messages) {
				const pending = responseQueue.shift();
				if (!pending) continue;
				const response = { statusCode, statusMessage, version, headers, body: decodeBody(headers, body) };
				this.#complete({ ...pending, response });
			}
		};
		clientTls.on("data", chunk => {
			const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			upstreamTls.write(data);
			for (const { method, path, version, headers, body: raw } of requestParser.push(data)) {
				const body = isMessagesPath(path) ? decodeBody(headers, raw) : undefined;
				responseQueue.push(
					body === undefined || isBackgroundModelBody(body)
						? null
						: { target: target.display, request: { method, path, version, headers, body } },
				);
			}
		});
		upstreamTls.on("data", chunk => {
			const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			clientTls.write(data);
			flushResponses(responseParser.push(data));
		});
		clientTls.on("end", () => upstreamTls.end());
		upstreamTls.on("end", () => {
			try {
				flushResponses(responseParser.push(EMPTY, true));
			} catch {}
			clientTls.end();
		});
		clientTls.on("error", () => upstreamTls.destroy());
		upstreamTls.on("error", () => clientTls.destroy());
	}
}

async function shutdownPty(session: PtySession, runPromise: Promise<unknown>): Promise<void> {
	try {
		session.write("\x03");
	} catch {}
	await Bun.sleep(100);
	try {
		session.kill();
	} catch {}
	await runPromise.catch(() => {});
}

export async function runClaudeMessagesCapture(args: ClaudeTraceCommandArgs = {}): Promise<CapturedMessagesExchange> {
	const proxy = new ClaudeMessagesProxy(args);
	await proxy.start();
	const session = new PtySession();
	const terminal = new xterm.Terminal({
		cols: DEFAULT_COLS,
		rows: DEFAULT_ROWS,
		disableStdin: true,
		allowProposedApi: true,
		scrollback: 10_000,
	});
	terminal.onData(data => {
		try {
			session.write(data);
		} catch {}
	});
	const timeoutMs = args.timeoutMs ?? 120_000;
	let ptyOutput = "";
	const runPromise = session.start(
		{
			command: args.command ?? "claude",
			cwd: path.resolve(args.cwd ?? process.cwd()),
			timeoutMs,
			env: {
				HTTPS_PROXY: proxy.url,
				HTTP_PROXY: proxy.url,
				NODE_TLS_REJECT_UNAUTHORIZED: "0",
				TERM: "xterm-256color",
			},
			cols: DEFAULT_COLS,
			rows: DEFAULT_ROWS,
		},
		(error, chunk) => {
			if (error || !chunk) return;
			ptyOutput = (ptyOutput + chunk).slice(-20_000);
			terminal.write(chunk);
		},
	);
	try {
		const outputSuffix = () => (ptyOutput.trim() ? `\n\nClaude output:\n${ptyOutput}` : "");
		void (async () => {
			await Bun.sleep(args.inputDelayMs ?? 3_000);
			try {
				session.write(`${args.message ?? "hi"}\r`);
			} catch (error) {
				ptyOutput += `\n[omp input write failed: ${errorMessage(error)}]\n`;
			}
		})();
		const captureRace = proxy.waitForCapture(timeoutMs).then(
			exchange => ({ kind: "capture" as const, exchange }),
			(error: unknown) => ({ kind: "capture-error" as const, error }),
		);
		const ptyRace = runPromise.then(
			() => ({ kind: "pty-exit" as const }),
			(error: unknown) => ({ kind: "pty-error" as const, error }),
		);
		const first = await Promise.race([captureRace, ptyRace]);
		if (first.kind === "capture-error") throw new Error(`${errorMessage(first.error)}${outputSuffix()}`);
		// The PTY exited first: give an in-flight response a moment to complete.
		const result =
			first.kind === "capture" ? first : await Promise.race([captureRace, Bun.sleep(250).then(() => first)]);
		if (result.kind === "capture") {
			await shutdownPty(session, runPromise);
			return result.exchange;
		}
		if (first.kind === "pty-error") {
			throw new Error(
				`Claude command failed before /v1/messages completed: ${errorMessage(first.error)}${outputSuffix()}`,
			);
		}
		throw new Error(`Claude command exited before /v1/messages completed${outputSuffix()}`);
	} finally {
		terminal.dispose();
		await proxy.stop();
	}
}

export async function runClaudeTraceCommand(args: ClaudeTraceCommandArgs = {}): Promise<void> {
	process.stderr.write(
		`Starting Claude trace proxy on ${args.host ?? DEFAULT_PROXY_HOST}:${args.port ?? DEFAULT_PROXY_PORT}\n`,
	);
	const exchange = await runClaudeMessagesCapture(args);
	// The formatted report already ends with a newline.
	process.stdout.write(
		args.json ? `${JSON.stringify(exchange, null, 2)}\n` : formatCapturedMessagesExchange(exchange),
	);
}
