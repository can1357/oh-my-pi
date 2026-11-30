/**
 * Each MCP phase is bounded by its own deadline: the attach and `server/discover` by `connect`,
 * the list methods by `catalog`, everything else by `execution`. A fake host answers discovery
 * and stays silent on the methods under test (or answers them late), so the deadline that fires,
 * and the phase its error names, identify which timeout was applied.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	callTool,
	connectToServer,
	disconnectServer,
	type HostedMCPConnection,
	listTools,
	MCPConnectionTimeoutError,
} from "@oh-my-pi/pi-coding-agent/mcp/client";
import { MCPMeta } from "@oh-my-pi/pi-coding-agent/mcp/protocol";
import { type MCPTimeoutConfig, setMCPGlobalTimeouts } from "@oh-my-pi/pi-coding-agent/mcp/timeout";
import { rejectionOf } from "../helpers/rejection";
import { FakeHost, type Message, settled } from "./link-fake-host";

const TIMEOUT_ENV = "OMP_MCP_TIMEOUT_MS";
const DISCOVER = {
	resultType: "complete",
	supportedVersions: ["2026-07-28"],
	capabilities: { tools: { listChanged: true } },
	_meta: { [MCPMeta.serverInfo]: { name: "fixture-server", version: "1" } },
};

describe("MCP per-phase timeouts through the host link", () => {
	let host: FakeHost;
	let connections: HostedMCPConnection[];
	let savedTimeout: string | undefined;
	/** Methods the host never answers. */
	let silent: Record<string, true>;
	/** Methods the host answers this many milliseconds late. */
	let delayMs: Record<string, number>;

	beforeEach(() => {
		host = new FakeHost();
		connections = [];
		silent = {};
		delayMs = {};
		savedTimeout = Bun.env[TIMEOUT_ENV];
		delete Bun.env[TIMEOUT_ENV];
		host.answer = (message: Message, tunnel) => {
			const method = String(message.method);
			if (Object.hasOwn(silent, method)) return;
			const reply = (result: unknown): void => {
				const send = (): void => tunnel.push({ id: message.id, result });
				const delay = delayMs[method];
				if (delay) setTimeout(send, delay);
				else queueMicrotask(send);
			};
			if (method === "server/discover") reply(DISCOVER);
			else if (method === "tools/call") reply({ content: [{ type: "text", text: "ok" }] });
			else if (method === "subscriptions/listen") queueMicrotask(() => tunnel.acknowledge(message));
		};
		vi.useFakeTimers();
	});

	afterEach(async () => {
		vi.useRealTimers();
		for (const connection of connections) await disconnectServer(connection);
		setMCPGlobalTimeouts({});
		if (savedTimeout === undefined) delete Bun.env[TIMEOUT_ENV];
		else Bun.env[TIMEOUT_ENV] = savedTimeout;
	});

	async function connect(timeout: MCPTimeoutConfig): Promise<HostedMCPConnection> {
		const connection = await connectToServer(
			"fixture",
			{ type: "http", url: "https://mcp.example.test/mcp", timeout },
			{ access: host, roots: () => [] },
		);
		connections.push(connection);
		return connection;
	}

	/** Advance the clock by `ms`, flushing the promise turns each timer sets off. */
	async function elapse(ms: number): Promise<void> {
		vi.advanceTimersByTime(ms);
		await settled();
	}

	it("applies catalog to tools/list and execution to tools/call independently", async () => {
		silent["tools/list"] = true;
		silent["tools/call"] = true;
		const connection = await connect({ connect: 2_000, catalog: 60, execution: 250 });

		const list = rejectionOf(listTools(connection));
		await elapse(60);
		expect(await list).toMatchObject({
			failure: "timeout",
			message: "Request timeout after 60ms (catalog timeout, tools/list)",
		});

		// A catalog-sized deadline must not cut a tool call short: it lives until the execution deadline.
		const call = rejectionOf(callTool(connection, "echo", {}));
		let ended = false;
		void call.finally(() => {
			ended = true;
		});
		await elapse(249);
		expect(ended).toBe(false);
		await elapse(1);
		expect(await call).toMatchObject({
			failure: "timeout",
			message: "Request timeout after 250ms (execution timeout, tools/call)",
		});
	});

	it("applies connect to the discover handshake without touching the other phases", async () => {
		silent["server/discover"] = true;
		const connecting = rejectionOf(connect({ connect: 60, catalog: 2_000, execution: 2_000 }));
		await elapse(60);

		const error = await connecting;
		expect(error).toBeInstanceOf(MCPConnectionTimeoutError);
		expect((error as Error).message).toBe(
			'Connection to MCP server "fixture" timed out after 60ms (connect timeout)',
		);
	});

	it("a bare number bounds every phase, and a per-server phase beats the global setting", async () => {
		silent["tools/list"] = true;
		silent["tools/call"] = true;
		setMCPGlobalTimeouts({ catalog: 2_000, execution: 2_000 });

		const bare = await connect(70);
		const bareList = rejectionOf(listTools(bare));
		const bareCall = rejectionOf(callTool(bare, "echo", {}));
		await elapse(70);
		expect(((await bareList) as Error).message).toContain("after 70ms (catalog timeout");
		expect(((await bareCall) as Error).message).toContain("after 70ms (execution timeout");

		// catalog from the server entry, execution inherited from the global setting
		const partial = await connect({ catalog: 80 });
		setMCPGlobalTimeouts({ catalog: 2_000, execution: 120 });
		const partialList = rejectionOf(listTools(partial));
		const partialCall = rejectionOf(callTool(partial, "echo", {}));
		await elapse(120);
		expect(((await partialList) as Error).message).toContain("after 80ms (catalog timeout");
		expect(((await partialCall) as Error).message).toContain("after 120ms (execution timeout");
	});

	it("timeout.execution = 0 lets a slow call outlive a short catalog deadline", async () => {
		delayMs["tools/call"] = 120;
		const unbounded = await connect({ catalog: 30, execution: 0 });
		const bounded = await connect({ catalog: 2_000, execution: 30 });

		const slow = callTool(unbounded, "echo", {});
		const cut = rejectionOf(callTool(bounded, "echo", {}));
		await elapse(120);

		expect((await slow).content).toEqual([{ type: "text", text: "ok" }]);
		expect(((await cut) as Error).message).toContain("after 30ms (execution timeout");
	});
});
