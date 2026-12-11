#!/usr/bin/env bun
/**
 * Test fixture: a stdio MCP server of both eras that pins each connection to
 * the era of its first request, as the TypeScript SDK v2's `serveStdio` does.
 * Opened with `initialize`, it is handshake-era and refuses `server/discover`
 * as an unknown method; opened with `server/discover`, it is 2026-07-28.
 *
 * Used by `upstream-probe.test.ts` to prove such a server is classified
 * modern (#21673). `FIXTURE_FAIL_CODE` overrides the -32601 code its refusals
 * carry, to model servers that refuse with another JSON-RPC error.
 *
 * Speaks newline-delimited JSON-RPC 2.0. Notifications are dropped.
 */
import * as readline from "node:readline";

export const DUAL_ERA_INSTRUCTIONS = "Dual-era fixture instructions.";

const FAIL_CODE = Number(process.env.FIXTURE_FAIL_CODE ?? "-32601");

type Id = string | number;

function reply(id: Id, result: unknown): void {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function fail(id: Id, message: string): void {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: FAIL_CODE, message } })}\n`);
}

if (import.meta.main) {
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
