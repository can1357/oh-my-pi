/**
 * Loopback Streamable HTTP MCP server for the official Vibe ACP client.
 * Vibe's MCP client speaks JSON-RPC 2.0 over `POST /mcp`, accepts plain JSON
 * responses, and probes `server/discover` before falling back to `initialize`.
 * Tools are exposed under the `mcp_omp.<name>` group in Vibe.
 */
import type { Server } from "bun";
import { isRecord } from "@oh-my-pi/pi-utils";
import { timingSafeEqual } from "../../auth-gateway/http";

/** One fixed tool advertised over MCP `tools/list`. */
export interface McpToolDefinition {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

/** MCP result content; image bytes are preserved. */
export type McpContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** A completed or explicitly rejected MCP call. */
export interface McpToolOutput {
	content: McpContent[];
	isError?: boolean;
}

/** Park a forwarded call until the host supplies its actual result or cancels it. */
export type McpCallHandler = (name: string, args: unknown) => Promise<McpToolOutput>;

const PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]);
const SERVER_INFO = { name: "omp", version: "1.0.0" };
/**
 * Bun.serve closes idle HTTP requests after 10 seconds by default. A parked tool call waits up
 * to the host's 165-second hold limit plus cancellation drain, so keep the connection alive for
 * the maximum Bun allows.
 */
const MCP_IDLE_TIMEOUT_SECONDS = 255;

type JsonRpcId = string | number;

interface JsonRpcError {
	code: number;
	message: string;
}

function isRequestId(value: unknown): value is JsonRpcId {
	return typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value));
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function errorResponse(id: JsonRpcId | null, error: JsonRpcError): Response {
	return jsonResponse({ jsonrpc: "2.0", id, error });
}

function resultResponse(id: JsonRpcId, result: unknown): Response {
	return jsonResponse({ jsonrpc: "2.0", id, result });
}

/** Fixed-tool loopback HTTP server scoped to one `vibe-acp` process. */
export class McpHttpBridge {
	/** Streamable HTTP endpoint passed to `session/new` and `session/load`. */
	readonly url: string;
	/** Per-process bearer header Vibe must send with every MCP request. */
	readonly headers: Array<{ name: string; value: string }>;
	readonly #server: Server<undefined>;
	readonly #authorization: string;
	#closed = false;

	constructor(tools: readonly McpToolDefinition[], onCall: McpCallHandler) {
		const byName = new Map(tools.map(tool => [tool.name, tool]));
		if (byName.size !== tools.length) throw new Error("Duplicate Vibe CLI tool name");
		this.#authorization = `Bearer ${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
		this.headers = [{ name: "Authorization", value: this.#authorization }];
		this.#server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: MCP_IDLE_TIMEOUT_SECONDS,
			fetch: request => this.#handle(request, tools, byName, onCall),
		});
		this.url = `http://127.0.0.1:${this.#server.port}/mcp`;
	}

	/** Idempotently stop listening and release waiting replies. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#server.stop(true);
	}

	async #handle(
		request: Request,
		tools: readonly McpToolDefinition[],
		byName: ReadonlyMap<string, McpToolDefinition>,
		onCall: McpCallHandler,
	): Promise<Response> {
		const pathname = new URL(request.url).pathname;
		if (pathname !== "/mcp") return new Response("Not found", { status: 404 });
		if (!this.#isAuthorized(request)) {
			return new Response("Unauthorized", { status: 401, headers: { "www-authenticate": "Bearer" } });
		}
		switch (request.method) {
			case "GET":
				// No server-initiated stream: omitting Mcp-Session-Id keeps the client from polling one.
				return new Response("Method not allowed", { status: 405, headers: { allow: "POST, DELETE" } });
			case "DELETE":
				return new Response(null, { status: 204 });
			case "POST":
				break;
			default:
				return new Response("Method not allowed", { status: 405, headers: { allow: "POST, DELETE" } });
		}
		let message: unknown;
		try {
			message = await request.json();
		} catch {
			return errorResponse(null, { code: -32700, message: "Parse error" });
		}
		if (Array.isArray(message)) {
			const responses: unknown[] = [];
			for (const entry of message) {
				const response = await this.#dispatch(entry, tools, byName, onCall);
				if (response.status === 200) responses.push(await response.json());
			}
			return responses.length === 0 ? new Response(null, { status: 202 }) : jsonResponse(responses);
		}
		return this.#dispatch(message, tools, byName, onCall);
	}

	#isAuthorized(request: Request): boolean {
		const actual = request.headers.get("authorization");
		if (!actual) return false;
		const a = new TextEncoder().encode(actual);
		const b = new TextEncoder().encode(this.#authorization);
		return timingSafeEqual(a, b);
	}

	async #dispatch(
		message: unknown,
		tools: readonly McpToolDefinition[],
		byName: ReadonlyMap<string, McpToolDefinition>,
		onCall: McpCallHandler,
	): Promise<Response> {
		if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
			return errorResponse(null, { code: -32600, message: "Invalid request" });
		}
		const id = isRequestId(message.id) ? message.id : undefined;
		const params = isRecord(message.params) ? message.params : {};
		if (id === undefined) return new Response(null, { status: 202 });
		switch (message.method) {
			case "initialize": {
				const offered = typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
				const protocolVersion = offered && SUPPORTED_PROTOCOL_VERSIONS.has(offered) ? offered : PROTOCOL_VERSION;
				return resultResponse(id, {
					protocolVersion,
					capabilities: { tools: {} },
					serverInfo: SERVER_INFO,
				});
			}
			case "ping":
				return resultResponse(id, {});
			case "tools/list":
				return resultResponse(id, { tools });
			case "tools/call": {
				const name = typeof params.name === "string" ? params.name : undefined;
				const tool = name ? byName.get(name) : undefined;
				if (!tool) {
					return errorResponse(id, {
						code: -32602,
						message: name ? `Unknown tool: ${name.slice(0, 128)}` : "Unknown tool",
					});
				}
				const args = params.arguments === undefined ? {} : params.arguments;
				try {
					return resultResponse(id, await onCall(tool.name, args));
				} catch {
					return resultResponse(id, {
						content: [{ type: "text", text: "Tool transport failed" }],
						isError: true,
					});
				}
			}
			default:
				return errorResponse(id, { code: -32601, message: `Method not found: ${message.method}` });
		}
	}
}
