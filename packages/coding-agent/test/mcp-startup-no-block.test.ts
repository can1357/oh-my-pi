import { expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { MCPManager } from "../src/mcp/manager";
import type { MCPStdioServerConfig } from "../src/mcp/types";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "hang-during-init-mcp.ts");
const BUN_EXEC = process.execPath;

// #2100: stalled MCP initialization must not gate startup.
it("returns promptly when a configured MCP server stalls on initialize", async () => {
	using tmp = TempDir.createSync("@omp-mcp-startup-");
	const manager = new MCPManager(tmp.path());
	const config: MCPStdioServerConfig = {
		type: "stdio",
		command: BUN_EXEC,
		args: [FIXTURE_PATH],
	};

	try {
		const start = performance.now();
		const result = await manager.connectServers({ hang: config }, {});
		const elapsedMs = performance.now() - start;

		expect(elapsedMs).toBeLessThan(5_000);

		expect(result.tools).toEqual([]);
		expect(result.connectedServers).toEqual([]);
		expect(result.errors.has("hang")).toBe(false);

		const second = await manager.connectServers({ hang: config }, {});
		expect(second.tools).toEqual([]);
		expect(second.errors.has("hang")).toBe(false);
	} finally {
		await manager.disconnectAll();
	}
}, 15_000);
