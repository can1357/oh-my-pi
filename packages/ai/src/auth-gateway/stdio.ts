/**
 * The auth-gateway's routes over JSON lines, for a parent process that owns
 * the gateway as its child: one request per input line, one response per
 * output line.
 *
 * ```text
 * → {"id": 1, "path": "/v1/chat/completions", "body": {"model": "…", "messages": […]}}
 * ← {"id": 1, "status": 200, "body": {"choices": […]}}
 * ```
 *
 * The first output line is `{"ready": true, "version": "…"}`. `method`
 * defaults to `POST` when a request carries a `body` and to `GET` otherwise.
 * `/v1/spotlight` also takes `encoding: "zstd+base64"` or `"gzip+base64"`
 * with the compressed JSON as a base64 string in `body`. Only base64 is decoded here.
 * Requests run concurrently and answer in completion order, matched by `id`
 * (a string or number). A JSON response body is embedded as JSON, a text one
 * (a `stream: true` reply's SSE) as a string, anything else (audio, video) as
 * base64 with `"encoding": "base64"`. A line that is not a request answers
 * status 400 with the `id` it carried, if any. Serving ends once input ends
 * and every request has been answered.
 */
import { logger, readLines } from "@oh-my-pi/pi-utils";
import { MAX_SPOTLIGHT_BODY_BYTES } from "@oh-my-pi/pi-wire";

/** Request ids are opaque to the transport: echoed back as received. */
type StdioId = string | number;

/** One response line. */
interface StdioResponse {
	id: StdioId | null;
	status: number;
	body: unknown;
	encoding?: "base64";
}

export interface AuthGatewayStdioOptions {
	/** Request lines. */
	input: ReadableStream<Uint8Array>;
	/** Writes one response line, newline included. */
	write(line: string): void;
	/** Answers one request; never rejects (the gateway router's `route`, or a wrapper around it). */
	route(req: Request): Promise<Response>;
	/** Reported on the ready line. */
	version?: string;
}

/** Origin of the `Request`s built from input lines; only the path reaches the routes. */
const STDIO_ORIGIN = "http://stdio";

/** Serves `opts.input` until it ends and every request it carried is answered. */
export async function serveAuthGatewayStdio(opts: AuthGatewayStdioOptions): Promise<void> {
	const send = (response: StdioResponse): void => opts.write(`${JSON.stringify(response)}\n`);
	opts.write(`${JSON.stringify({ ready: true, version: opts.version })}\n`);
	const inFlight = new Set<Promise<void>>();
	const decoder = new TextDecoder();
	for await (const line of readLines(opts.input)) {
		const text = decoder.decode(line).trim();
		if (!text) continue;
		const request = parseRequest(text);
		if ("error" in request) {
			send({
				id: request.id,
				status: request.status ?? 400,
				body:
					request.status === 413
						? { error: "payload_too_large", message: request.error }
						: { error: { message: request.error, type: "invalid_request_error" } },
			});
			continue;
		}
		const answered = opts
			.route(request.req)
			.then(readResponse)
			.then(
				response => send({ id: request.id, ...response }),
				(error: unknown) => {
					logger.error("auth-gateway stdio request failed", { error: String(error) });
					send({
						id: request.id,
						status: 500,
						body: { error: { message: "internal error", type: "server_error" } },
					});
				},
			);
		inFlight.add(answered);
		void answered.finally(() => inFlight.delete(answered));
	}
	await Promise.all(inFlight);
}

/** A request line as a `Request`, or why it isn't one (with its `id` when it had a usable one). */
function parseRequest(
	text: string,
): { id: StdioId; req: Request } | { id: StdioId | null; error: string; status?: 413 } {
	let frame: unknown;
	try {
		frame = JSON.parse(text);
	} catch (error) {
		return { id: null, error: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (typeof frame !== "object" || frame === null || Array.isArray(frame)) {
		return { id: null, error: "A request is a JSON object" };
	}
	const { id, method, path, body, encoding } = frame as Record<string, unknown>;
	if (typeof id !== "string" && typeof id !== "number") {
		return { id: null, error: "`id` must be a string or a number" };
	}
	if (typeof path !== "string" || !path.startsWith("/")) {
		return { id, error: "`path` must be an absolute path such as /v1/chat/completions" };
	}
	if (method !== undefined && typeof method !== "string") {
		return { id, error: "`method` must be a string" };
	}
	try {
		const url = new URL(`${STDIO_ORIGIN}${path}`);
		const init: RequestInit = { method: method ?? (body === undefined ? "GET" : "POST") };
		if (url.pathname === "/v1/spotlight" && encoding !== undefined) {
			if ((encoding !== "zstd+base64" && encoding !== "gzip+base64") || typeof body !== "string") {
				return {
					id,
					error: 'Compressed Spotlight frames require "zstd+base64" or "gzip+base64" and a base64 body',
				};
			}
			if (body.length > Math.ceil(MAX_SPOTLIGHT_BODY_BYTES / 3) * 4) {
				return { id, status: 413, error: "Request payload exceeds the 32 MiB limit" };
			}
			init.headers = {
				"content-type": "application/json",
				"content-encoding": encoding === "zstd+base64" ? "zstd" : "gzip",
			};
			init.body = Uint8Array.fromBase64(body, { lastChunkHandling: "strict" });
		} else if (body !== undefined) {
			init.headers = { "content-type": "application/json" };
			init.body = JSON.stringify(body);
		}
		return { id, req: new Request(url.href, init) };
	} catch (error) {
		return { id, error: error instanceof Error ? error.message : String(error) };
	}
}

/** A whole response as a line's `status`/`body`/`encoding`. */
async function readResponse(response: Response): Promise<Omit<StdioResponse, "id">> {
	const type = response.headers.get("content-type") ?? "";
	const bytes = new Uint8Array(await response.arrayBuffer());
	if (bytes.length === 0) return { status: response.status, body: null };
	if (type.includes("json")) {
		const text = new TextDecoder().decode(bytes);
		try {
			return { status: response.status, body: JSON.parse(text) };
		} catch {
			return { status: response.status, body: text };
		}
	}
	if (type.startsWith("text/")) return { status: response.status, body: new TextDecoder().decode(bytes) };
	return { status: response.status, body: bytes.toBase64(), encoding: "base64" };
}
