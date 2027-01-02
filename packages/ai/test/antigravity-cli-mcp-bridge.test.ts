import { describe, expect, it } from "bun:test";
import * as net from "node:net";
import { McpBridge, type McpToolDefinition } from "@oh-my-pi/pi-ai/providers/antigravity-cli/mcp-bridge";

describe("McpBridge", () => {
	it("buffers partial writes and flushes large UTF-8 replies in order on drain", async () => {
		const tools: McpToolDefinition[] = Array.from({ length: 100 }, (_, i) => ({
			name: `tool_${i}`,
			// Multi-byte UTF-8 ensures partial write slicing uses byte offsets, not UTF-16 code units.
			description: "é".repeat(50_000),
			inputSchema: { type: "object", properties: { a: { type: "string" } } },
		}));
		const callStarted = Promise.withResolvers<void>();
		const bridge = new McpBridge(tools, async () => {
			callStarted.resolve();
			return { content: [{ type: "text", text: "ok" }] };
		});
		const expectedToolsLine = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools } });
		const expectedBytes = Buffer.byteLength(`${expectedToolsLine}\n`);
		const client = net.createConnection({ host: "127.0.0.1", port: bridge.port });
		let idleTimer: Timer | undefined;
		try {
			const connected = Promise.withResolvers<void>();
			client.once("connect", () => connected.resolve());
			client.once("error", error => connected.reject(error));
			await connected.promise;

			client.pause();
			client.write(
				`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n` +
					`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n` +
					`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "tool_0", arguments: {} } })}\n`,
			);
			await callStarted.promise;

			const received = Promise.withResolvers<string[]>();
			const chunks: Buffer[] = [];
			let totalBytes = 0;
			let newlineCount = 0;
			const armIdleTimer = () => {
				if (idleTimer) clearTimeout(idleTimer);
				idleTimer = setTimeout(() => {
					received.reject(
						new Error(
							`Incomplete MCP response: got ${totalBytes} bytes (${newlineCount} newlines), expected at least ${expectedBytes} bytes (3 newlines)`,
						),
					);
				}, 2_000);
			};
			client.on("data", (chunk: Buffer) => {
				chunks.push(chunk);
				totalBytes += chunk.length;
				for (let i = chunk.indexOf(0x0a); i !== -1; i = chunk.indexOf(0x0a, i + 1)) {
					newlineCount += 1;
				}
				if (newlineCount >= 3) {
					if (idleTimer) clearTimeout(idleTimer);
					const lines = Buffer.concat(chunks).toString("utf8").split("\n");
					lines.pop();
					received.resolve(lines);
					return;
				}
				armIdleTimer();
			});
			client.once("error", error => received.reject(error));
			armIdleTimer();
			client.resume();

			const lines = await received.promise;
			expect(lines).toHaveLength(3);
			expect(Buffer.byteLength(lines[0]!)).toBe(Buffer.byteLength(expectedToolsLine));
			expect(lines[0] === expectedToolsLine).toBe(true);
			expect(JSON.parse(lines[1]!)).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
			expect(JSON.parse(lines[2]!)).toEqual({
				jsonrpc: "2.0",
				id: 3,
				result: { content: [{ type: "text", text: "ok" }] },
			});
		} finally {
			if (idleTimer) clearTimeout(idleTimer);
			client.destroy();
			bridge.close();
		}
	});
});
