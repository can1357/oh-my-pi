#!/usr/bin/env bun
/**
 * Test fixture: a stdio MCP server of both eras that pins each connection to
 * the era of its first request. Opened with `initialize`, it is handshake-era
 * and refuses `server/discover` with the JSON-RPC code given as its first
 * argument: `-32601` (default) as the TypeScript SDK v2's `serveStdio` does,
 * `-32600` as the Python SDK 2.x does. Opened with `server/discover`, it is
 * 2026-07-28.
 *
 * Used by `upstream-probe.test.ts` to prove such a server is classified
 * modern (#21673, #22041).
 *
 * Speaks newline-delimited JSON-RPC 2.0. Notifications are dropped.
 */
import * as readline from "node:readline";

export const DUAL_ERA_INSTRUCTIONS = "Dual-era fixture instructions.";

type Id = string | number;

function reply(id: Id, result: unknown): void {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function fail(id: Id, message: string, code = -32601): void {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

if (import.meta.main) {
	const lateDiscoverCode = Number(process.argv[2] ?? -32601);
	let era: "legacy" | "modern" | undefined;
	const line = readline.createInterface({ input: process.stdin });
	line.on("line", raw => {
		let message: { id?: Id; method: string };
		try {
			message = JSON.parse(raw);
		} catch {
			return;
		}
		if (message.id === undefined) return; // notification
		era ??= message.method === "initialize" ? "legacy" : "modern";
		if (era === "legacy" && message.method === "initialize") {
			reply(message.id, {
				protocolVersion: "2025-11-25",
				capabilities: { tools: {} },
				serverInfo: { name: "dual-era-fixture", version: "1.0.0" },
			});
			return;
		}
		if (era === "legacy" && message.method === "server/discover") {
			fail(message.id, "this connection serves the handshake protocol era", lateDiscoverCode);
			return;
		}
		if (era === "modern" && message.method === "server/discover") {
			reply(message.id, {
				resultType: "complete",
				supportedVersions: ["2026-07-28"],
				capabilities: { tools: {} },
				instructions: DUAL_ERA_INSTRUCTIONS,
			});
			return;
		}
		fail(message.id, "Method not found");
	});
}
