import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { MCP_REMOTE_WORKER_ARG } from "@oh-my-pi/pi-coding-agent/cli/worker-selectors";
import { spawnManagedChild } from "@oh-my-pi/pi-coding-agent/daemon/children";
import { daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { decodeMessage, encodeMessage, FrameDecoder } from "@oh-my-pi/pi-coding-agent/daemon/modules/speech-frames";
import { daemonDbPath } from "@oh-my-pi/pi-coding-agent/daemon/paths";
import { readStoredUnits } from "@oh-my-pi/pi-coding-agent/daemon/store";
import { holdSharedMcp, mcpHostAccess } from "@oh-my-pi/pi-coding-agent/mcp/host/access";
import {
	MCP_DRAIN_METHOD,
	MCP_MODULE_KIND,
	MCP_REMOTE_PROTOCOL,
	mcpUnitPolicy,
} from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { MCP_PROTOCOL_VERSION, MCP_SUBSCRIPTION_ACKNOWLEDGED, MCPMeta } from "@oh-my-pi/pi-coding-agent/mcp/protocol";
import type { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { resolveCliEntryCmd } from "@oh-my-pi/pi-coding-agent/subprocess/worker-client";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { isRecord } from "@oh-my-pi/pi-utils";
import { isAlive, IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { rejectionOf } from "../helpers/rejection";
import { withEnv } from "../helpers/Ucodingagen4";
import { currentGeneration, leasedUnits, requestUpgrade, upgradeDaemon } from "./reexec-support";
import { linkOver } from "./scripted";
import { httpSpec } from "./upstream-support";

const noCtx = {} as Parameters<MCPTool["execute"]>[3];
const encoder = new TextEncoder();
const tool = { name: "count", description: "Count calls", inputSchema: { type: "object" } };

/** One origin serving modern HTTP, handshake-era Streamable HTTP and a legacy event stream. */
function serve(listen?: (id: unknown) => Response) {
	const token = crypto.randomUUID();
	const urlKey = crypto.randomUUID();
	const sessions = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
	const calls: string[] = [];
	const initializes: string[] = [];
	const deleted: string[] = [];
	const hold = Promise.withResolvers<void>();
	const running = Promise.withResolvers<AbortSignal>();
	const roots: unknown[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			if (request.headers.get("Authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
			const { pathname } = new URL(request.url);
			if (request.method === "GET") {
				if (pathname !== "/sse") return new Response(null, { status: 405 });
				const endpoint = `/messages/${crypto.randomUUID()}`;
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							sessions.set(endpoint, controller);
							controller.enqueue(encoder.encode(`event: endpoint\ndata: ${endpoint}\n\n`));
						},
						cancel: () => {
							sessions.delete(endpoint);
						},
					}),
					{ headers: { "Content-Type": "text/event-stream" } },
				);
			}
			const stream = sessions.get(pathname);
			const session = stream ? pathname : (request.headers.get("Mcp-Session-Id") ?? pathname);
			if (request.method === "DELETE") {
				deleted.push(session);
				return new Response(null, { status: 204 });
			}
			const { id, method, result } = (await request.json()) as Record<string, unknown>;
			const event = (message: object) =>
				stream?.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`));
			function reply(value: object, headers?: Record<string, string>): Response {
				const response = { jsonrpc: "2.0", id, result: { resultType: "complete", ...value } };
				if (!stream) return Response.json(response, { headers });
				event(response);
				return new Response(null, { status: 202 });
			}
			if (method === "server/discover") {
				if (pathname !== "/modern") return new Response(null, { status: 405 });
				const tools = listen ? { listChanged: true } : {};
				return reply({ supportedVersions: [MCP_PROTOCOL_VERSION], capabilities: { tools } });
			}
			if (method === "subscriptions/listen" && listen) return listen(id);
			if (method === "initialize") {
				const key = stream ? pathname : crypto.randomUUID();
				initializes.push(key);
				return reply(
					{
						protocolVersion: stream ? "2024-11-05" : "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "counter", version: "1" },
					},
					{ "Mcp-Session-Id": key },
				);
			}
			if (method === "tools/list") return reply({ tools: [tool] });
			if (method === "tools/call") {
				calls.push(session);
				if (stream) event({ jsonrpc: "2.0", id: crypto.randomUUID(), method: "roots/list", params: {} });
				if (pathname === "/http" && calls.filter(key => key === session).length === 2) {
					running.resolve(request.signal);
					await hold.promise;
				}
				return reply({ content: [{ type: "text", text: session }] });
			}
			if (!method && isRecord(result)) roots.push(result.roots);
			return new Response(null, { status: 202 });
		},
	});
	const config = (name: string) => ({
		url: `http://127.0.0.1:${server.port}/${name}?key=${urlKey}`,
		headers: { Authorization: `Bearer ${token}` },
	});
	const configs = {
		modern: { type: "http", ...config("modern") },
		http: { type: "http", ...config("http") },
		sse: { type: "sse", ...config("sse") },
	} as const;
	return { server, configs, token, urlKey, calls, initializes, deleted, hold, running, roots };
}

function workerPids(): Set<number> {
	const units = readStoredUnits(daemonDbPath()).filter(unit => unit.kind === MCP_MODULE_KIND);
	return new Set(
		units.map(({ moduleState }) => {
			if (!isRecord(moduleState) || !isRecord(moduleState.remote) || typeof moduleState.remote.pid !== "number") {
				throw new Error("No remote worker in the private daemon's snapshot");
			}
			return moduleState.remote.pid;
		}),
	);
}

function workerPid(): number {
	const workers = workerPids();
	expect(workers.size).toBe(1);
	return [...workers][0]!;
}

it("never asks an older daemon to persist remote credentials", () => {
	for (const transport of ["http", "sse"] as const) {
		const spec = { transport, url: "https://example.invalid", headers: { Authorization: "private" }, timeoutMs: 0 };
		expect(mcpUnitPolicy(spec, "legacy", 0).survive).toBe("none");
		expect(mcpUnitPolicy(spec, "modern", 100).survive).toBe("none");
	}
});

it("accepts an upgrade with idle HTTP and SSE clients still attached", async () => {
	await using harness = await IsolatedDaemon.running();
	const daemon = await daemonClient();
	const pid = daemon.welcome.daemon.pid;
	const fixture = serve();
	const shared = holdSharedMcp(true);
	const manager = new MCPManager(harness.dir);
	try {
		const { http, sse } = fixture.configs;
		await manager.connectServers({ http, sse }, {});
		expect((await manager.waitForStartup(0)).connected.sort()).toEqual(["http", "sse"]);
		await leasedUnits(daemon, 2);
		expect(await requestUpgrade(resolveCliEntryCmd())).toEqual({ reexec: true });
		if (process.platform === "win32") await waitFor(() => !isAlive(pid), "Windows daemon to exit after drain");
		else expect((await currentGeneration(harness)).pid).toBe(pid);
	} finally {
		await manager.disconnectAll();
		shared.release();
		await disposeLocalMcpHost();
		await fixture.server.stop(true);
	}
}, 30_000);

describe.skipIf(process.platform === "win32")("remote MCP across rolling daemon upgrades", () => {
	it("refuses an incompatible resume without returning parked credentials", async () => {
		const [application, ...args] = resolveCliEntryCmd();
		const child = spawnManagedChild({
			application: application!,
			args: [...args, MCP_REMOTE_WORKER_ARG],
			env: { PATH: process.env.PATH! },
			cwd: import.meta.dir,
		});
		const decoder = new FrameDecoder();
		const events: unknown[] = [];
		child.onStdout(chunk => decoder.push(chunk, frame => events.push(decodeMessage(frame))));
		child.onStderr(() => {});
		try {
			const secret = crypto.randomUUID();
			child.write(encodeMessage({ type: "park", id: "p", specs: [["id", { url: secret }]] }));
			expect(await waitFor(() => events.shift(), "park acknowledgement")).toMatchObject({ type: "result", id: "p" });
			child.write(encodeMessage({ type: "resume", id: "r", protocol: MCP_REMOTE_PROTOCOL + 1 }));
			const refused = await waitFor(() => events.shift(), "protocol rejection");
			expect(refused).toMatchObject({ type: "error", id: "r" });
			expect(JSON.stringify(refused)).not.toContain(secret);
		} finally {
			child.closeInput();
			await child.exited;
		}
	});

	it("delivers tool changes after the generation retries a listen that received HTTP 503", async () => {
		await using harness = await IsolatedDaemon.running();
		let attempts = 0;
		const fixture = serve(id => {
			if (++attempts === 1) return new Response(null, { status: 503 });
			const _meta = { [MCPMeta.subscriptionId]: id };
			const frames = [
				{
					jsonrpc: "2.0",
					method: MCP_SUBSCRIPTION_ACKNOWLEDGED,
					params: { notifications: { toolsListChanged: true }, _meta },
				},
				{ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: { _meta } },
			];
			return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
				headers: { "Content-Type": "text/event-stream" },
			});
		});
		const shared = holdSharedMcp(true);
		try {
			const { url, headers } = fixture.configs.modern;
			const access = await mcpHostAccess();
			expect(access.shared).toBe(true);
			const attachment = await access.attach({
				spec: httpSpec(url, headers),
				era: "modern",
				name: "changes",
				instance: "changes",
				idleMs: 0,
			});
			try {
				const link = linkOver(attachment.tunnel);
				link.request("watch", "subscriptions/listen", { notifications: { toolsListChanged: true } });
				await link.call(1, "tools/list");
				harness.track(workerPid());
				await waitFor(() => attempts >= 2, "a replacement listen after HTTP 503");
				const change = await link.next(
					message => message.method === "notifications/tools/list_changed",
					"tool change",
				);
				expect(change.params).toMatchObject({ _meta: { [MCPMeta.subscriptionId]: "watch" } });
			} finally {
				attachment.tunnel.close();
				attachment.release();
			}
		} finally {
			shared.release();
			await fixture.server.stop(true);
		}
	}, 30_000);

	it("uses the daemon's proxy for both discovery and tool calls", async () => {
		const fixture = serve();
		try {
			const env = {
				ALL_PROXY: `http://127.0.0.1:${fixture.server.port}`,
				all_proxy: undefined,
				HTTP_PROXY: undefined,
				http_proxy: undefined,
				HTTPS_PROXY: undefined,
				https_proxy: undefined,
				NO_PROXY: undefined,
				no_proxy: undefined,
			};
			await using harness = await withEnv(env, () => IsolatedDaemon.running());
			const shared = holdSharedMcp(true);
			const manager = new MCPManager(harness.dir);
			try {
				const config = { ...fixture.configs.modern, url: "http://mcp.invalid/modern" };
				await manager.connectServers({ proxy: config }, {});
				expect((await manager.waitForStartup(0)).connected).toEqual(["proxy"]);
				harness.track(workerPid());
				const count = manager.getTools().find(tool => tool.mcpToolName === "count")!;
				await count.execute("proxy", {}, () => {}, noCtx);
				expect(fixture.calls).toEqual(["/modern"]);
			} finally {
				await manager.disconnectAll();
				shared.release();
				await disposeLocalMcpHost();
			}
		} finally {
			await fixture.server.stop(true);
		}
	}, 30_000);

	it("cancels a held call across activation and retires old transport workers independently", async () => {
		await using harness = await IsolatedDaemon.running();
		const daemon = await daemonClient();
		const initial = await currentGeneration(harness);
		const fixture = serve();
		const shared = holdSharedMcp(true);
		const first = new MCPManager(harness.dir);
		const second = new MCPManager(harness.dir);
		async function count(manager: MCPManager, signal?: AbortSignal): Promise<string> {
			const tool = manager.getTools().find(tool => tool.mcpToolName === "count")!;
			const result = await tool.execute(crypto.randomUUID(), {}, () => {}, noCtx, signal);
			const content = result.content[0];
			if (content?.type !== "text" || result.details?.isError) throw new Error("Remote count failed");
			return content.text;
		}
		try {
			await first.connectServers({ http: fixture.configs.http }, {});
			expect((await first.waitForStartup(0)).connected).toEqual(["http"]);
			const http = await count(first);
			const original = workerPid();
			harness.track(original);
			const { units } = await daemon.request({ op: "list", kind: MCP_MODULE_KIND });
			const observer = linkOver(await daemon.attach(units[0]!.id));
			const caller = new AbortController();
			const cancelled = rejectionOf(count(first, caller.signal));
			const request = await fixture.running.promise;
			const middle = await upgradeDaemon(harness, initial);
			try {
				await observer.next(message => message.method === MCP_DRAIN_METHOD, "HTTP drain request");
				caller.abort();
				expect(await cancelled).toBeInstanceOf(ToolAbortError);
				await waitFor(() => request.aborted, "cancellation to reach the original HTTP request");
			} finally {
				observer.disconnect();
				fixture.hold.resolve();
			}
			await waitFor(() => !isAlive(initial.generationPid), "the cancelled call's generation to retire");
			expect(await count(first)).toBe(http);
			expect(fixture.calls).toEqual([http, http, http]);
			await second.connectServers({ sse: fixture.configs.sse }, {});
			expect((await second.waitForStartup(0)).connected).toEqual(["sse"]);
			const sse = await count(second);
			const workers = workerPids();
			expect(workers.delete(original)).toBe(true);
			expect(workers.size).toBe(1);
			const [next] = workers;
			harness.track(next!);
			const initializations = [...fixture.initializes];
			await upgradeDaemon(harness, middle);
			await waitFor(() => !isAlive(middle.generationPid), "the second application generation to retire");
			expect(await count(first)).toBe(http);
			expect(await count(second)).toBe(sse);
			expect(fixture.initializes).toEqual(initializations);
			await leasedUnits(daemon, 2);
			await first.disconnectAll();
			await waitFor(() => fixture.deleted.includes(http), "the first unit closing its HTTP session");
			await waitFor(() => !isAlive(original), "last unit releasing the old worker");
			expect(workerPid()).toBe(next!);
			expect(await count(second)).toBe(sse);
		} finally {
			fixture.hold.resolve();
			await first.disconnectAll();
			await second.disconnectAll();
			shared.release();
			await disposeLocalMcpHost();
			await fixture.server.stop(true);
		}
	}, 90_000);

	it("does not replay a possibly executed request when the worker dies, but starts a new session for the next call", async () => {
		await using harness = await IsolatedDaemon.running();
		const fixture = serve();
		const shared = holdSharedMcp(true);
		const manager = new MCPManager(harness.dir);
		try {
			await manager.connectServers({ http: fixture.configs.http }, {});
			expect((await manager.waitForStartup(0)).connected).toEqual(["http"]);
			const count = manager.getTools().find(tool => tool.mcpToolName === "count")!;
			const before = await count.execute("before", {}, () => {}, noCtx);
			expect(before.details?.isError).not.toBe(true);
			const worker = workerPid();
			expect(worker).not.toBe(process.pid);
			expect(worker).not.toBe((await daemonClient()).welcome.daemon.pid);
			const interrupted = count.execute("interrupted", {}, () => {}, noCtx);
			await fixture.running.promise;
			process.kill(worker, "SIGKILL");
			fixture.hold.resolve();
			expect((await interrupted).details?.isError).toBe(true);
			const fresh = await count.execute("after", {}, () => {}, noCtx);
			expect(fresh.details?.isError).not.toBe(true);
			const [first, second, third] = fixture.calls;
			expect(fixture.calls).toHaveLength(3);
			expect(second).toBe(first);
			expect(third).not.toBe(first);
			harness.track(workerPid());
		} finally {
			fixture.hold.resolve();
			await manager.disconnectAll();
			shared.release();
			await disposeLocalMcpHost();
			await fixture.server.stop(true);
		}
	}, 90_000);

	it("drains a live call, keeps both handshake sessions and never puts credentials in the daemon store", async () => {
		await using harness = await IsolatedDaemon.running();
		const fixture = serve();
		const shared = holdSharedMcp(true);
		const manager = new MCPManager(harness.dir);
		const daemon = await daemonClient();
		const initial = await currentGeneration(harness);
		let seq = 0;
		async function call(server: string): Promise<string> {
			const count = manager.getTools().find(tool => tool.mcpServerName === server && tool.mcpToolName === "count");
			if (!count) throw new Error(`No count tool for ${server}`);
			const result = await count.execute(`call-${++seq}`, {}, () => {}, noCtx);
			const first = result.content[0];
			if (first?.type !== "text" || result.details?.isError) throw new Error(`Call to ${server} failed`);
			return first.text;
		}
		try {
			await manager.connectServers(fixture.configs, {});
			expect((await manager.waitForStartup(0)).connected.sort()).toEqual(["http", "modern", "sse"]);
			const http = await call("http");
			const sse = await call("sse");
			expect(await call("modern")).toBe("/modern");
			const initializations = [...fixture.initializes];
			expect(initializations).toContain(http);
			expect(initializations).toContain(sse);
			const worker = workerPid();
			harness.track(worker);
			const { units } = await daemon.request({ op: "list", kind: MCP_MODULE_KIND });
			const ids = units.map(unit => unit.id).sort();
			expect(ids).toHaveLength(3);
			expect(units.every(unit => unit.policy.survive === "exec")).toBe(true);
			async function checkSessions() {
				const resumed = await leasedUnits(daemon, 3);
				expect(resumed.map(unit => unit.id).sort()).toEqual(ids);
				expect(workerPid()).toBe(worker);
				const stored = JSON.stringify(readStoredUnits(daemonDbPath()));
				for (const value of [fixture.token, fixture.urlKey, http, sse]) expect(stored).not.toContain(value);
			}

			const sseUnit = units.find(unit => unit.label === "mcp sse")!;
			const observer = linkOver(await daemon.attach(sseUnit.id));
			try {
				expect(await requestUpgrade([path.join(harness.dir, "no-such-image")])).toEqual({
					reexec: false,
					reason: "failed",
				});
				expect(await currentGeneration(harness)).toEqual(initial);
				expect(await observer.call("still-serving", "tools/list")).toMatchObject({
					result: { tools: [{ name: "count" }] },
				});
				expect(observer.named(MCP_DRAIN_METHOD)).toEqual([]);
				await checkSessions();
				expect(await call("sse")).toBe(sse);

				const pending = call("http");
				const request = await fixture.running.promise;
				const middle = await upgradeDaemon(harness, initial);
				const drain = await observer.next(message => message.method === MCP_DRAIN_METHOD, "SSE drain request");
				observer.raw({ jsonrpc: "2.0", id: drain.id, result: true });
				await waitFor(() => observer.closed, "SSE handoff while HTTP is still running");
				manager.setCwd(path.join(harness.dir, "moved"));
				expect(await call("sse")).toBe(sse);
				expect(await call("modern")).toBe("/modern");
				expect(isAlive(initial.generationPid)).toBe(true);
				expect(request.aborted).toBe(false);
				fixture.hold.resolve();
				expect(await pending).toBe(http);
				await waitFor(() => !isAlive(initial.generationPid), "the original HTTP generation to retire");
				await checkSessions();

				await upgradeDaemon(harness, middle);
				await waitFor(() => !isAlive(middle.generationPid), "the middle generation to retire");
				await checkSessions();
			} finally {
				observer.disconnect();
			}
			expect(await call("http")).toBe(http);
			expect(await call("sse")).toBe(sse);
			await waitFor(() => fixture.roots.length === 4, "answers to roots/list");
			expect(fixture.roots.at(-1)).toMatchObject([{ name: "moved" }]);
			expect(fixture.calls).toEqual([http, sse, "/modern", sse, http, sse, "/modern", http, sse]);
			expect(fixture.initializes).toEqual(initializations);
			expect(fixture.deleted).not.toContain(http);
			await manager.disconnectAll();
			await waitFor(() => fixture.deleted.includes(http), "the released session's DELETE");
		} finally {
			fixture.hold.resolve();
			await manager.disconnectAll();
			shared.release();
			await disposeLocalMcpHost();
			await fixture.server.stop(true);
		}
	}, 90_000);
});
