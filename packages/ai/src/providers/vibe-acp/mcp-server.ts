/**
 * Loopback NDJSON MCP server behind the stdio MCP server Vibe launches
 * (`nc 127.0.0.1 <port>`). Vibe discovers tools over a short-lived connection
 * and calls them over pooled ones, so connections come and go freely; only a
 * connection dropped while one of its calls is unanswered stops the turn.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { Socket, TCPSocketListener } from "bun";
import type { McpCallHandler, McpToolDefinition } from "../antigravity-cli/mcp-bridge";

interface Connection {
	buffer: string;
	decoder: TextDecoder;
	closed: boolean;
	ended: PromiseWithResolvers<void>;
	requests: Set<string | number>;
}

const PROTOCOL_VERSION = "2025-06-18";
const MAX_FRAME_BYTES = 32 * 1024 * 1024;

/** Fixed-tool TCP server scoped to one Vibe process; close terminates every connection. */
export class VibeMcpServer {
	readonly port: number;
	readonly #server: TCPSocketListener<Connection>;
	readonly #sockets = new Set<Socket<Connection>>();
	#closed = false;

	/** Listens immediately on an ephemeral IPv4 loopback port. */
	constructor(tools: readonly McpToolDefinition[], onCall: McpCallHandler, onCallLost: () => void) {
		const listed = { tools };
		this.#server = Bun.listen<Connection>({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				open: socket => {
					socket.data = {
						buffer: "",
						decoder: new TextDecoder(),
						closed: false,
						ended: Promise.withResolvers<void>(),
						requests: new Set(),
					};
					if (this.#closed) {
						socket.terminate();
						return;
					}
					this.#sockets.add(socket);
				},
				data: (socket, chunk) => {
					if (socket.data.closed) return;
					socket.data.buffer += socket.data.decoder.decode(chunk, { stream: true });
					if (socket.data.buffer.length > MAX_FRAME_BYTES) {
						socket.terminate();
						return;
					}
					for (
						let newline = socket.data.buffer.indexOf("\n");
						newline >= 0;
						newline = socket.data.buffer.indexOf("\n")
					) {
						const line = socket.data.buffer.slice(0, newline).trim();
						socket.data.buffer = socket.data.buffer.slice(newline + 1);
						if (line) handleLine(socket, line, listed, onCall);
					}
				},
				close: socket => {
					socket.data.closed = true;
					socket.data.ended.resolve();
					this.#sockets.delete(socket);
					if (socket.data.requests.size > 0 && !this.#closed) onCallLost();
				},
				error: socket => {
					socket.terminate();
				},
			},
		});
		this.port = this.#server.port;
	}

	/** Idempotently stop listening, release waiting replies and terminate all connections. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		for (const socket of this.#sockets) {
			socket.data.closed = true;
			socket.data.ended.resolve();
			socket.terminate();
		}
		this.#sockets.clear();
		this.#server.stop(true);
	}
}

function handleLine(
	socket: Socket<Connection>,
	line: string,
	listed: { tools: readonly McpToolDefinition[] },
	onCall: McpCallHandler,
): void {
	let request: unknown;
	try {
		request = JSON.parse(line);
	} catch {
		return;
	}
	if (!isRecord(request) || request.jsonrpc !== "2.0") return;
	const id = request.id;
	// Notifications (initialized, cancelled) need no reply.
	if (typeof id !== "string" && !(typeof id === "number" && Number.isSafeInteger(id))) return;
	const reply = (body: { result: unknown } | { error: { code: number; message: string } }) => {
		if (socket.data.closed) return;
		try {
			socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`);
		} catch {
			socket.terminate();
		}
	};
	const params = isRecord(request.params) ? request.params : {};
	switch (request.method) {
		case "initialize":
			reply({
				result: {
					protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION,
					capabilities: { tools: {} },
					serverInfo: { name: "omp", version: "1.0.0" },
				},
			});
			return;
		case "ping":
			reply({ result: {} });
			return;
		case "tools/list":
			reply({ result: listed });
			return;
		case "tools/call": {
			if (typeof params.name !== "string") {
				reply({ error: { code: -32602, message: "Missing tool name" } });
				return;
			}
			if (socket.data.requests.has(id)) {
				reply({ error: { code: -32600, message: "Duplicate request id" } });
				return;
			}
			const name = params.name;
			const args = params.arguments === undefined ? {} : params.arguments;
			socket.data.requests.add(id);
			// Unknown names reach the host too: it rejects them and stops the step.
			void Promise.race([
				Promise.resolve().then(() => onCall(name, args, undefined)),
				socket.data.ended.promise.then(() => undefined),
			])
				.then(
					output => {
						if (output) reply({ result: output });
					},
					() => reply({ result: { content: [{ type: "text", text: "Tool transport failed" }], isError: true } }),
				)
				.finally(() => socket.data.requests.delete(id));
			return;
		}
		default:
			reply({ error: { code: -32601, message: "Method not found" } });
	}
}
