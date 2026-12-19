#!/usr/bin/env bun
/**
 * Test fixture: a handshake-era (2025-11-25) stdio MCP server that exercises
 * what the existing legacy fixtures do not: a server-to-client `roots/list`
 * request, list-change and resource-update notifications on demand, and
 * `resources/subscribe` bookkeeping. Tools:
 *
 * - `roots`: asks the client for its roots and returns them.
 * - `capabilities`: returns the `capabilities` the client declared in `initialize`.
 * - `elicit`: sends `elicitation/create` and returns the client's answer, or
 *   the error it was refused with.
 * - `hold`: leaves the call unanswered until a `release` call answers it.
 * - `release`: answers every call a `hold` left open.
 * - `change`: sends `notifications/tools/list_changed`.
 * - `touch`: sends `notifications/resources/updated` for `arguments.uri`.
 * - `subscribed`: returns the URIs currently subscribed.
 * - `params`: returns the `tools/call` params exactly as received.
 * - `custom`: sends `arguments.count` (default 1) `notifications/custom/tick`
 *   notifications numbered from 0.
 * - `subscribe_calls`: returns how many `resources/subscribe` requests arrived.
 *
 * `resources/subscribe` answers a `slow:` URI after 150 ms and refuses a
 * `fail:` URI.
 */
import * as readline from "node:readline";

interface Message {
	jsonrpc: "2.0";
	id?: string | number;
	method?: string;
	params?: Record<string, unknown>;
	result?: Record<string, unknown>;
	error?: Record<string, unknown>;
}

const subscribed = new Set<string>();
let subscribeCalls = 0;
/** Client requests waiting for an answer of ours, by the id we asked with; the value is the call's id. */
const awaiting = new Map<string, { caller: string | number; kind: "roots" | "elicit" }>();
/** Calls a `hold` tool left unanswered, by their id. */
const holding = new Set<string | number>();
let initializeCapabilities: unknown;
let asked = 0;

const write = (frame: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(frame)}\n`);

const tool = (name: string, description: string, properties: Record<string, unknown> = {}) => ({
	name,
	description,
	inputSchema: { type: "object", properties, additionalProperties: false },
});

const TOOLS = [
	tool("roots", "Asks the client for its roots and returns them."),
	tool("capabilities", "Returns the capabilities the client declared in initialize."),
	tool("elicit", "Asks the client's user to confirm, and returns the answer.", {
		message: { type: "string", description: "What to ask." },
	}),
	tool("hold", "Leaves the call unanswered until a release call answers it."),
	tool("release", "Answers every call a hold left open."),
	tool("change", "Sends notifications/tools/list_changed."),
	tool("touch", "Sends notifications/resources/updated for a URI.", { uri: { type: "string" } }),
	tool("custom", "Sends count notifications/custom/tick.", { count: { type: "number" } }),
	tool("subscribe_calls", "Returns how many resources/subscribe requests arrived."),
	tool("subscribed", "Returns the URIs currently subscribed."),
	tool("params", "Returns the tools/call params exactly as received."),
];
const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

function handle(message: Message): void {
	if (message.method === undefined) {
		const waiting = typeof message.id === "string" ? awaiting.get(message.id) : undefined;
		if (waiting !== undefined) {
			const answer =
				waiting.kind === "roots" ? (message.result?.roots ?? null) : (message.error ?? message.result ?? null);
			write({ jsonrpc: "2.0", id: waiting.caller, result: text(answer) });
		}
		return;
	}
	const id = message.id;
	if (id === undefined) return;
	const params = message.params ?? {};
	const args = (params.arguments ?? {}) as Record<string, unknown>;
	switch (message.method) {
		case "initialize":
			initializeCapabilities = (params as { capabilities?: unknown }).capabilities;
			write({
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: "2025-11-25",
					serverInfo: { name: "legacy-host-fixture", version: "2.0.0" },
					capabilities: { tools: { listChanged: true }, resources: { subscribe: true } },
				},
			});
			return;
		case "tools/list":
			write({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
			return;
		case "resources/subscribe": {
			const uri = String(params.uri);
			subscribeCalls++;
			if (uri.startsWith("fail:")) {
				write({ jsonrpc: "2.0", id, error: { code: -32002, message: `Cannot subscribe to ${uri}` } });
				return;
			}
			subscribed.add(uri);
			if (uri.startsWith("slow:")) {
				setTimeout(() => write({ jsonrpc: "2.0", id, result: {} }), 150);
				return;
			}
			break;
		}
		case "resources/unsubscribe":
			subscribed.delete(String(params.uri));
			break;
		case "tools/call":
			switch (params.name) {
				case "roots": {
					const request = `roots-${++asked}`;
					awaiting.set(request, { caller: id, kind: "roots" });
					write({ jsonrpc: "2.0", id: request, method: "roots/list" });
					return;
				}
				case "hold":
					holding.add(id);
					return;
				case "release": {
					const released = [...holding];
					holding.clear();
					for (const caller of released) write({ jsonrpc: "2.0", id: caller, result: text("released") });
					write({ jsonrpc: "2.0", id, result: text(released.length) });
					return;
				}
				case "capabilities":
					write({ jsonrpc: "2.0", id, result: text(initializeCapabilities ?? null) });
					return;
				case "elicit": {
					const request = `elicit-${++asked}`;
					awaiting.set(request, { caller: id, kind: "elicit" });
					write({
						jsonrpc: "2.0",
						id: request,
						method: "elicitation/create",
						params: {
							message: typeof args.message === "string" ? args.message : "Confirm the change",
							requestedSchema: {
								type: "object",
								properties: { confirm: { type: "boolean", title: "Confirm" } },
								required: ["confirm"],
							},
						},
					});
					return;
				}
				case "change":
					write({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
					break;
				case "touch":
					write({ jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri: args.uri } });
					break;
				case "custom":
					for (let n = 0; n < Number(args.count ?? 1); n++) {
						write({ jsonrpc: "2.0", method: "notifications/custom/tick", params: { n } });
					}
					break;
				case "subscribe_calls":
					write({ jsonrpc: "2.0", id, result: text(subscribeCalls) });
					return;
				case "subscribed":
					write({ jsonrpc: "2.0", id, result: text([...subscribed].sort()) });
					return;
				case "params":
					write({ jsonrpc: "2.0", id, result: text(params) });
					return;
			}
			break;
		default:
			write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
			return;
	}
	write({ jsonrpc: "2.0", id, result: {} });
}

if (import.meta.main) {
	const lines = readline.createInterface({ input: process.stdin });
	lines.on("line", line => {
		if (line.trim().length > 0) handle(JSON.parse(line) as Message);
	});
	lines.on("close", () => process.exit(0));
}
