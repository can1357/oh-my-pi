import { beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as mcpClient from "@oh-my-pi/pi-coding-agent/mcp/client";
import * as mcpConfigWriter from "@oh-my-pi/pi-coding-agent/mcp/config-writer";
import type { MCPConfigFile, MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { MCPCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/mcp-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { useMcpTestEnv, writeMcpConfig } from "./helpers/halve-mcp-command";
import {
	type ContextOverrides,
	createInteractiveModeContext,
	createMcpManagerStub,
	renderTranscript,
} from "./helpers/interactive-mode-context";

const GITHUB: MCPStdioServerConfig = { type: "stdio", command: "github-mcp-server", args: ["serve"] };
const CANCELLED = `Cancelled MCP test for "github"`;

/** Stubs a successful connect + listTools; the connection's transport is never touched. */
function connectSucceeds() {
	const connection = {
		name: "github",
		config: GITHUB,
		serverInfo: { name: "GitHub MCP", version: "1.0.0" },
		capabilities: {},
	} as unknown as mcpClient.HostedMCPConnection;
	return {
		connection,
		connectToServer: vi.spyOn(mcpClient, "connectToServer").mockResolvedValue(connection),
		listTools: vi.spyOn(mcpClient, "listTools").mockResolvedValue([{ name: "search_issues" }] as never),
		disconnectServer: vi.spyOn(mcpClient, "disconnectServer").mockResolvedValue(),
	};
}

function createController(overrides: ContextOverrides = {}) {
	const escapeHandlers = new Set<() => void>();
	const mcpManager = createMcpManagerStub(overrides.mcpManager);
	const ctx = createInteractiveModeContext({ ...overrides, mcpManager, mcpTestEscapeHandlers: escapeHandlers });
	/** Consume like InputController does: clear the set, then fire. */
	const pressEsc = () => {
		// oxlint-disable-next-line unicorn/no-useless-spread -- handlers are removed while dispatching
		for (const handler of [...escapeHandlers]) {
			escapeHandlers.delete(handler);
			handler();
		}
	};
	return { controller: new MCPCommandController(ctx), ctx, escapeHandlers, pressEsc };
}

const transcript = (ctx: InteractiveModeContext) => renderTranscript(ctx, 80).join("\n");

describe("interactive /mcp test", () => {
	const env = useMcpTestEnv();

	beforeEach(async () => {
		await writeMcpConfig(path.join(env.projectDir, ".mcp.json"), { mcpServers: { github: GITHUB } });
	});

	it("tests a discovered server and keeps its advertised Esc cancellation grace", async () => {
		vi.useFakeTimers();
		const { connection, connectToServer, listTools, disconnectServer } = connectSucceeds();
		const { controller, ctx, escapeHandlers, pressEsc } = createController();

		await controller.handle("/mcp test github");
		const signal = connectToServer.mock.calls[0]?.[2]?.signal;
		expect(signal?.aborted).toBe(false);
		expect(transcript(ctx)).toContain(`Tested connection to "github".`);

		// The grace window holds while untouched, and a press inside it gives
		// feedback instead of silently aborting the already-settled test.
		vi.advanceTimersByTime(4_999);
		expect(escapeHandlers).toHaveLength(1);
		pressEsc();
		expect(ctx.showStatus).toHaveBeenCalledWith(`MCP test for "github" already finished`);
		expect(signal?.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(escapeHandlers).toHaveLength(0);

		expect(ctx.showError).not.toHaveBeenCalled();
		expect(connectToServer).toHaveBeenCalledWith(
			"github",
			expect.objectContaining(GITHUB),
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(listTools).toHaveBeenCalledWith(connection, expect.objectContaining({ signal: expect.any(AbortSignal) }));
		expect(disconnectServer).toHaveBeenCalledWith(connection);
	});

	it("cancelling a pending test consumes Esc ownership without a grace window", async () => {
		// Connect starts after the hint renders: cancelling then exercises the post-hint path.
		const connectStarted = Promise.withResolvers<void>();
		const connectToServer = vi.spyOn(mcpClient, "connectToServer").mockImplementation((_name, _config, options) => {
			connectStarted.resolve();
			const { promise, reject } = Promise.withResolvers<never>();
			const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
			if (options?.signal?.aborted) abort();
			else options?.signal?.addEventListener("abort", abort);
			return promise;
		});
		vi.spyOn(mcpClient, "disconnectServer").mockResolvedValue();
		const { controller, ctx, escapeHandlers, pressEsc } = createController();

		const pending = controller.handle("/mcp test github");
		await connectStarted.promise;
		expect(transcript(ctx)).toContain(`Testing connection to "github"... (`);
		pressEsc();
		await pending;

		expect(ctx.showStatus).toHaveBeenCalledWith(CANCELLED);
		expect(ctx.showStatus).not.toHaveBeenCalledWith(`MCP test for "github" already finished`);
		// Ownership was consumed by the press: no 5s grace window may swallow the next Esc.
		expect(escapeHandlers).toHaveLength(0);
		expect(connectToServer).toHaveBeenCalledTimes(1);
		// The hint reads as cancelled and stops advertising esc.
		expect(ctx.shell.transcript.blocks()).toHaveLength(1);
		expect(transcript(ctx)).toContain(`Cancelled connection test for "github".`);
		expect(transcript(ctx)).not.toContain("to cancel)");
	});

	it("treats an abort landing during manager sync as a completed test", async () => {
		connectSucceeds();
		const syncStarted = Promise.withResolvers<void>();
		const syncGate = Promise.withResolvers<void>();
		const { controller, ctx, pressEsc } = createController({
			mcpManager: {
				getConnectionStatus: vi.fn(() => "disconnected" as const),
				connectServers: vi.fn(async () => {
					syncStarted.resolve();
					await syncGate.promise;
					return { tools: [], errors: new Map<string, string>(), connectedServers: [], exaApiKeys: [] };
				}),
			},
		});

		const pending = controller.handle("/mcp test github");
		// Past listTools and inside #syncManagerConnection, an abort is not observed.
		await syncStarted.promise;
		pressEsc();
		syncGate.resolve();
		await pending;

		const rendered = transcript(ctx);
		expect(rendered).toContain(`Successfully connected to "github"`);
		expect(rendered).toContain(`Tested connection to "github".`);
		expect(rendered).not.toContain("Cancelled connection test");
		expect(ctx.showStatus).not.toHaveBeenCalledWith(CANCELLED);
	});

	it("records the pending selection when the direct test succeeds but the manager is still connecting", async () => {
		connectSucceeds();
		let status: "connected" | "connecting" | "disconnected" = "disconnected";
		const signal = new AbortController().signal;
		const refreshMCPTools = vi.fn(async () => {});
		const { controller, ctx } = createController({
			session: { refreshMCPTools },
			mcpManager: {
				getConnectionStatus: vi.fn(() => status),
				connectServers: vi.fn(async () => {
					status = "connecting";
					return { tools: [], errors: new Map<string, string>(), connectedServers: [], exaApiKeys: [] };
				}),
				getConnectionAttempts: vi.fn(() => [{ name: "github", signal }]),
				getTools: vi.fn(() => []),
			},
		});

		await controller.handle("/mcp test github");

		expect(transcript(ctx)).toContain(`Successfully connected to "github"`);
		expect(refreshMCPTools).toHaveBeenCalledWith([], { userServers: [{ name: "github", signal }] });
	});

	it("cancels while the awaited lookup is still pending, without ever advertising esc", async () => {
		// The config read never settles (e.g. config on a stuck network FS).
		vi.spyOn(mcpConfigWriter, "readMCPConfigFile").mockReturnValue(Promise.withResolvers<MCPConfigFile>().promise);
		const { controller, ctx, escapeHandlers, pressEsc } = createController();

		const pending = controller.handle("/mcp test github");
		expect(escapeHandlers).toHaveLength(1);
		pressEsc();
		// The command settles while the read is STILL pending.
		await pending;

		expect(ctx.presentCommandOutput).not.toHaveBeenCalled();
		expect(ctx.showStatus).toHaveBeenCalledWith(CANCELLED);
		expect(escapeHandlers).toHaveLength(0);
	});

	it("releases Esc immediately when lookup fails before the hint is shown", async () => {
		vi.spyOn(mcpConfigWriter, "readMCPConfigFile").mockRejectedValue(new Error("EACCES: config unreadable"));
		const connectToServer = vi.spyOn(mcpClient, "connectToServer");
		const { controller, ctx, escapeHandlers } = createController();

		await controller.handle("/mcp test github");

		// No hint rendered, so no grace window: Esc is free again immediately.
		expect(escapeHandlers).toHaveLength(0);
		expect(connectToServer).not.toHaveBeenCalled();
		expect(ctx.showError).toHaveBeenCalled();
	});
});
