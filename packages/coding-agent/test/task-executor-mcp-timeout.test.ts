import { expect, test, vi } from "bun:test";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { HostLink } from "@oh-my-pi/pi-coding-agent/mcp/link";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPServerConnection, MCPToolDefinition } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { createMCPProxyTools } from "@oh-my-pi/pi-coding-agent/task/executor";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { FakeHost, REMOTE_SPEC } from "./mcp-host/link-fake-host";

import { createMockConnection, createMockTransport } from "./mcp-test-utils";

const TOOL_DEFINITION: MCPToolDefinition = {
	name: "test_tool",
	description: "A test tool",
	inputSchema: { type: "object", properties: {} },
};

function source(connection: MCPServerConnection) {
	const manager = new MCPManager(process.cwd());
	vi.spyOn(manager, "getTools").mockReturnValue([new MCPTool(connection, TOOL_DEFINITION)]);
	const [proxy] = createMCPProxyTools(manager, "child");
	if (!proxy?.execute) throw new Error("Missing proxy tool execute");
	return proxy.execute;
}

const context = {} as CustomToolContext;

test("MCP proxy aborts the live transport request with the caller", async () => {
	const entered = Promise.withResolvers<AbortSignal>();
	const transport = createMockTransport(new Map());
	vi.spyOn(transport, "request").mockImplementation((_method, _params, options) => {
		const signal = options?.signal;
		if (!signal) throw new Error("Expected request signal");
		const pending = Promise.withResolvers<never>();
		signal.addEventListener("abort", () => pending.reject(new Error("aborted")), { once: true });
		entered.resolve(signal);
		return pending.promise;
	});
	const execute = source(createMockConnection({}, transport));
	const caller = new AbortController();
	const result = execute("call_1", {}, undefined, context, caller.signal);
	const signal = await entered.promise;
	expect(signal.aborted).toBe(false);
	caller.abort();
	await expect(result).rejects.toBeInstanceOf(ToolAbortError);
	expect(signal.aborted).toBe(true);
});

test.each([180_000, 0])("MCP proxy honors a link deadline of %i beyond 60s", async timeout => {
	// The link owns the deadline; an environment override would replace both rows' values.
	const savedTimeout = Bun.env.OMP_MCP_TIMEOUT_MS;
	delete Bun.env.OMP_MCP_TIMEOUT_MS;
	const host = new FakeHost();
	const link = new HostLink({
		name: "test-server",
		spec: REMOTE_SPEC,
		instance: "manager-1",
		roots: () => [],
		idleMs: 1_000,
		timeout,
		access: host,
	});
	const execute = source({
		name: "test-server",
		config: { type: "http", url: REMOTE_SPEC.url, timeout },
		transport: link,
		serverInfo: { name: "test", version: "1" },
		capabilities: {},
	});
	try {
		await link.connect();
		vi.useFakeTimers();
		const resultPromise = execute("queued-report", {}, undefined, context);
		const call = await host.tunnel.next("tools/call");
		// Advance the proxy's and the link's timers while the host holds the call.
		// The former independent 60s watchdog discarded this server's answer.
		vi.advanceTimersByTime(61_000);
		host.tunnel.push({
			id: call.id,
			result: { resultType: "complete", content: [{ type: "text", text: "Queued report completed" }] },
		});
		const result = await resultPromise;
		expect(result.content).toEqual([{ type: "text", text: "Queued report completed" }]);
		expect(result.isError).not.toBe(true);
	} finally {
		vi.useRealTimers();
		await link.close();
		vi.restoreAllMocks();
		if (savedTimeout === undefined) delete Bun.env.OMP_MCP_TIMEOUT_MS;
		else Bun.env.OMP_MCP_TIMEOUT_MS = savedTimeout;
	}
});
