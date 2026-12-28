/**
 * `!command` header values mint short-lived bearer tokens; the process-cached
 * result must be re-minted on 401, manual reconnect, and reload (issue #18631).
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPHttpServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { type FlakyHttpMcpServer, startFlakyHttpMcpServer } from "./fixtures/flaky-http-mcp";

const GUARD_MS = 5_000;
const noop = () => {};
const noCtx = {} as Parameters<MCPTool["execute"]>[3];

describe("MCP command-backed headers", () => {
	let workDir: string;
	let manager: MCPManager | undefined;
	let server: FlakyHttpMcpServer | undefined;

	afterEach(async () => {
		await manager?.disconnectAll();
		server?.stop();
		manager = undefined;
		server = undefined;
		if (workDir) removeSyncWithRetries(workDir);
	});

	/** Connect a server whose `Authorization` header is minted by `!cat <token file>`. */
	async function connected() {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-command-header-"));
		const tokenFile = path.join(workDir, "token");
		let token = "Bearer token-1";
		fs.writeFileSync(tokenFile, token);
		const rotate = (next: string) => {
			token = next;
			fs.writeFileSync(tokenFile, next);
		};
		server = startFlakyHttpMcpServer({ authorization: () => token });
		manager = new MCPManager(workDir);
		const config: MCPHttpServerConfig = {
			type: "http",
			url: server.url,
			timeout: GUARD_MS,
			headers: { Authorization: `!cat '${tokenFile}'` },
		};
		await manager.connectServers({ minted: config }, {});
		expect((await manager.waitForStartup(0)).connected).toEqual(["minted"]);
		return { manager, server, config, rotate };
	}

	it("re-runs the command and retries the call when it gets 401 after the token rotates", async () => {
		const { manager, server, rotate } = await connected();
		rotate("Bearer token-2");

		const ping = manager.getTools().find(tool => tool.mcpServerName === "minted")!;
		const result = await ping.execute("call-1", {}, noop, noCtx);

		expect(result.isError).toBeFalsy();
		expect(result.content[0]).toEqual({ type: "text", text: server.pong });
	});

	it("sends a freshly minted value on a manual reconnect and after a reload", async () => {
		const { manager, config, rotate } = await connected();
		rotate("Bearer token-2");
		expect(await manager.reconnectServer("minted", { manual: true })).not.toBeNull();
		expect(manager.getConnectionStatus("minted")).toBe("connected");

		rotate("Bearer token-3");
		await manager.disconnectAll();
		await manager.connectServers({ minted: config }, {});
		expect((await manager.waitForStartup(0)).connected).toEqual(["minted"]);
	});
});
