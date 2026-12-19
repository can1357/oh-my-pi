import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { connectToServer } from "@oh-my-pi/pi-coding-agent/mcp/client";
import { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPServerConnection } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const TOOL_DEF = { name: "record_effect", inputSchema: { type: "object" as const } };
const connections: MCPServerConnection[] = [];
let dir: TempDir;
let effectsPath: string;
let auth: AuthStorage;
let context: CustomToolContext;

beforeEach(async () => {
	dir = TempDir.createSync("omp-mcp-no-replay-");
	effectsPath = dir.join("effects.txt");
	auth = await AuthStorage.create(":memory:");
	context = {
		sessionManager: SessionManager.inMemory(),
		modelRegistry: new ModelRegistry(auth, undefined, { cacheDbPath: ":memory:" }),
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
	};
});

afterEach(async () => {
	for (const connection of connections) await connection.transport.close();
	connections.length = 0;
	auth.close();
	await dir.remove();
});

async function openConnection(): Promise<MCPServerConnection> {
	const connection = await connectToServer("side-effect", {
		type: "stdio",
		command: process.execPath,
		args: [path.join(import.meta.dir, "fixtures", "side-effect-mcp.ts"), effectsPath],
	});
	connections.push(connection);
	return connection;
}

async function effects(): Promise<string[]> {
	return (await Bun.file(effectsPath).text()).trimEnd().split("\n");
}

describe("MCP tool calls after dispatch", () => {
	async function setupTool() {
		const connection = await openConnection();
		let reconnects = 0;
		const tool = new MCPTool(connection, TOOL_DEF, async () => {
			reconnects++;
			return openConnection();
		});
		return { tool, connection, reconnects: () => reconnects };
	}

	it("does not replay a crashed MCPTool call and recovers for the next call", async () => {
		const { tool, reconnects } = await setupTool();

		const failed = await tool.execute("crash", { crash: true }, undefined, context);

		expect(failed.details?.isError).toBe(true);
		const diagnostic = failed.content[0];
		if (diagnostic?.type !== "text") throw new Error("Expected MCP failure diagnostics");
		expect(diagnostic.text).toContain("retryable: no");
		expect(diagnostic.text).toContain("may already have run; check its effect before retrying");
		expect(reconnects()).toBe(0);
		expect(await effects()).toEqual(["record_effect"]);

		const recovered = await tool.execute("recover", {}, undefined, context);

		expect(recovered.details?.isError).toBeFalsy();
		expect(recovered.content).toEqual([{ type: "text", text: "effect recorded" }]);
		// The host starts a fresh server for the next request; the session has nothing to reconnect.
		expect(reconnects()).toBe(0);
		expect(await effects()).toEqual(["record_effect", "record_effect"]);
	});

	it("reconnects and retries a definitely unsent call exactly once", async () => {
		const { tool, connection, reconnects } = await setupTool();
		await connection.transport.close();

		const result = await tool.execute("unsent", {}, undefined, context);

		expect(result.details?.isError).toBeFalsy();
		expect(result.content).toEqual([{ type: "text", text: "effect recorded" }]);
		expect(reconnects()).toBe(1);
		expect(await effects()).toEqual(["record_effect"]);
	});
});
