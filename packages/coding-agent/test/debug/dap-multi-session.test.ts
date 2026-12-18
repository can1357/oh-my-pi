import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { DapSessionManager } from "@oh-my-pi/pi-coding-agent/dap/session";
import type { DapResolvedAdapter } from "@oh-my-pi/pi-coding-agent/dap/types";
import { type ChildProcess, ptree } from "@oh-my-pi/pi-utils";
import { FakeDapClient, type FakeDapOptions, stubDapClients } from "../helpers/tcodingagen38";

const TEST_ADAPTER: DapResolvedAdapter = {
	name: "js-debug-adapter",
	command: "node",
	args: ["dapDebugServer.js", "$" + "{port}", "127.0.0.1"],
	resolvedCommand: "node",
	languages: ["javascript", "typescript"],
	fileTypes: [".js", ".ts"],
	rootMarkers: ["package.json"],
	launchDefaults: { request: "launch", type: "pwa-node", stopOnEntry: true },
	attachDefaults: { request: "attach", type: "pwa-node" },
	connectMode: "tcp",
	acceptsDirectoryProgram: false,
};

const fake = (options: FakeDapOptions = {}) => new FakeDapClient({ stopOnLaunch: true, ...options });
const countRequests = (client: FakeDapClient, command: string) =>
	client.requests.filter(request => request.command === command).length;

/** Launches `program` through the stubbed root adapter. */
async function launch(program: string, timeout = 1_000) {
	const manager = new DapSessionManager();
	const launched = await manager.launch({ adapter: TEST_ADAPTER, program, cwd: "/tmp" }, undefined, timeout);
	return { manager, launched };
}

/** Root launcher answering `threads` with nothing whose launch requests a `main` child, and two children. */
function threadlessTree(program: string, mainThreads: string, workerThreads: string) {
	const root = fake({
		child: { name: program, type: "pwa-node", __pendingTargetId: "main", program: `/tmp/${program}` },
		threads: [],
	});
	const main = fake({ threads: [{ id: 1, name: mainThreads }], stopThreadId: 1 });
	const worker = fake({ stopOnLaunch: false, threads: [{ id: 1, name: workerThreads }] });
	stubDapClients(root, main, worker);
	return root;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("DAP multi-session debugging", () => {
	it("routes recursive js-debug children, breakpoints, and termination through one session tree", async () => {
		const root = fake({
			child: { name: "target.js", type: "pwa-node", __pendingTargetId: "child", program: "/tmp/target.js" },
		});
		const child = fake({ child: { name: "[worker 1]", type: "pwa-node", __pendingTargetId: "grandchild" } });
		const grandchild = fake();
		stubDapClients(root, child, grandchild);

		const { manager, launched } = await launch("/tmp/target.js");

		expect(launched.status).toBe("stopped");
		expect(launched.parentSessionId).toBeDefined();
		expect(launched.line).toBe(2);
		expect(manager.listSessions()).toHaveLength(3);

		const breakpoint = await manager.setBreakpoint("/tmp/target.js", 2, undefined, undefined, 1_000);
		expect(breakpoint.breakpoints).toEqual([
			{ line: 2, condition: undefined, id: 0, verified: true, message: undefined },
		]);
		for (const client of [root, child, grandchild]) expect(countRequests(client, "setBreakpoints")).toBe(1);

		await manager.terminate(undefined, 1_000);
		expect(manager.listSessions()).toEqual([]);
		for (const client of [root, child, grandchild]) {
			expect(countRequests(client, "disconnect")).toBeGreaterThan(0);
			expect(client.disposed).toBe(true);
		}
	});

	it("targets a running attach child before it emits a stopped event", async () => {
		const root = fake({
			child: { name: "attached.js", type: "pwa-node", __pendingTargetId: "attached-child" },
			childRequest: "attach",
			threads: [],
		});
		const child = fake({ stopOnLaunch: false });
		stubDapClients(root, child);

		const { manager } = await launch("/tmp/attached.js", 25);
		const threads = await manager.threads(undefined, 100);

		expect(manager.getActiveSession()?.parentSessionId).toBeDefined();
		expect(threads.threads).toEqual([{ id: 7, name: "target.js" }]);
		expect(countRequests(child, "threads")).toBe(1);
		// The threadless root is queried too (no topology guess) but contributes nothing.
		expect(countRequests(root, "threads")).toBe(1);
		await manager.terminate(undefined, 100);
	});

	it("reactivates a live session when the active child terminates", async () => {
		const root = fake({ child: { name: "target.js", type: "pwa-node", __pendingTargetId: "child" } });
		const child = fake();
		stubDapClients(root, child);
		const { manager, launched } = await launch("/tmp/target.js");
		expect(launched.parentSessionId).toBeDefined();

		child.emit("terminated", {});
		await child.dispose();

		const active = manager.getActiveSession();
		expect(active).not.toBeNull();
		expect(active?.id).not.toBe(launched.id);
		expect(active?.status).not.toBe("terminated");
		expect((await manager.threads(undefined, 100)).threads).toEqual([{ id: 7, name: "target.js" }]);
		expect(countRequests(root, "threads")).toBe(1);
		await manager.terminate(undefined, 100);
	});

	it("keeps focus on the stopped script child when a worker attaches later", async () => {
		const root = threadlessTree("script.mts", "script.mts", "[worker 1]");
		const { manager, launched } = await launch("/tmp/script.mts");
		expect(launched.status).toBe("stopped");

		// A worker_threads spawn triggers a late child attach on the launcher.
		await root.triggerReverse("startDebugging", {
			request: "launch",
			configuration: { name: "[worker 1]", type: "pwa-node" },
		});
		expect(manager.listSessions()).toHaveLength(3);
		const active = manager.getActiveSession();
		expect(active?.id).toBe(launched.id);
		expect(active?.threadId).toBe(1);

		// `threads` surfaces every live thread across the tree.
		const threads = await manager.threads(undefined, 1_000);
		expect(threads.threads).toHaveLength(2);
		expect(threads.threads).toEqual(
			expect.arrayContaining([
				{ id: 1, name: "script.mts" },
				{ id: 1, name: "[worker 1]" },
			]),
		);
		expect(countRequests(root, "threads")).toBe(1);
		await manager.terminate(undefined, 1_000);
	});

	it("preserves per-session threads that share an id and name across children", async () => {
		const root = threadlessTree("pool.mjs", "worker.js", "worker.js");
		const { manager } = await launch("/tmp/pool.mjs");
		await root.triggerReverse("startDebugging", {
			request: "launch",
			configuration: { name: "worker #2", type: "pwa-node" },
		});
		expect(manager.listSessions()).toHaveLength(3);

		// DAP scopes thread ids per session, so identical threads are not collapsed.
		expect((await manager.threads(undefined, 1_000)).threads).toEqual([
			{ id: 1, name: "worker.js" },
			{ id: 1, name: "worker.js" },
		]);
		await manager.terminate(undefined, 1_000);
	});

	it("drains a runInTerminal debuggee's stdout into the session output buffer", async () => {
		const root = fake();
		stubDapClients(root);

		// >64KB ahead of a unique marker, then a sentinel and EOF: undrained, the marker never reaches the buffer.
		// The sentinel guarantees the marker chunk is routed before `closed` resolves.
		const marker = "__RUNINTERMINAL_MARKER__";
		const enc = new TextEncoder();
		const chunks = [enc.encode("x".repeat(128 * 1024)), enc.encode(`${marker}\n`), enc.encode("tail\n")];
		const closed = Promise.withResolvers<void>();
		const stdout = new ReadableStream<Uint8Array>({
			pull(controller) {
				const chunk = chunks.shift();
				if (chunk) return controller.enqueue(chunk);
				controller.close();
				closed.resolve();
			},
		});
		const spawnSpy = spyOn(ptree, "spawn").mockReturnValue({ pid: 4242, stdout } as unknown as ChildProcess);

		const { manager } = await launch("/tmp/target.js");
		await root.triggerReverse("runInTerminal", { args: ["/usr/bin/debuggee", "--verbose"] });
		await closed.promise;

		expect(spawnSpy).toHaveBeenCalledTimes(1);
		expect(spawnSpy.mock.calls[0]?.[0]).toEqual(["/usr/bin/debuggee", "--verbose"]);
		const output = manager.getOutput();
		expect(output.output).toContain(marker);
		expect(output.snapshot.outputBytes).toBeGreaterThan(128 * 1024);
		expect(output.snapshot.outputTruncated).toBe(true);
		expect(Buffer.byteLength(output.output, "utf-8")).toBeLessThanOrEqual(128 * 1024);
		await manager.terminate(undefined, 1_000);
	});
});
