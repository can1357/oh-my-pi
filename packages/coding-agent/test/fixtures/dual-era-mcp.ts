#!/usr/bin/env bun
/**
 * Test fixture: a stdio MCP server of both eras that pins each connection to
 * the era of its first request, as the TypeScript and Python SDKs do.
 * The first command-line argument selects the JSON-RPC error code returned
 * to late `server/discover`; as the first request, discovery advertises 2026-07-28.
 *
 * Speaks newline-delimited JSON-RPC 2.0. Notifications are dropped.
 */
import * as readline from "node:readline";

export const DUAL_ERA_INSTRUCTIONS = "Dual-era fixture instructions.";

type Id = string | number;

function reply(id: Id, result: unknown): void {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function fail(id: Id, code: number): void {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message: "Request rejected" } })}\n`);
}

if (import.meta.main) {
	const refusalCode = Number(process.argv[2]);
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
		fail(message.id, refusalCode);
	});
}
