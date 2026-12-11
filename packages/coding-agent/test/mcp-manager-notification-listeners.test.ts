import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPServerConfig, MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { isRecord, removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { CUSTOM_NOTIFICATION_METHOD, CUSTOM_NOTIFICATION_PAYLOAD } from "./fixtures/notifications-mcp";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "notifications-mcp.ts");
const LIST_CHANGED = "notifications/tools/list_changed";

type CapturedFrame = { server: string; method: string; params: unknown };
interface FrameCollector {
	frames: CapturedFrame[];
	listener: (server: string, method: string, params: unknown) => void;
	awaitFrame: (server: string, method: string) => Promise<CapturedFrame>;
}

/** Equal configs share one server process per manager; a second handshake burst needs a second `instance`. */
function serverConfig(instance?: string): MCPServerConfig {
	const config: MCPStdioServerConfig = { type: "stdio", command: process.execPath, args: [FIXTURE_PATH] };
	if (instance) config.env = { NOTIFICATIONS_FIXTURE_INSTANCE: instance };
	return config;
}

/** A capturing listener plus a wait for one `(server, method)` frame. */
function makeFrameCollector(): FrameCollector {
	const frames: CapturedFrame[] = [];
	const waiters: Array<{ server: string; method: string; resolve: (frame: CapturedFrame) => void }> = [];
	return {
		frames,
		listener: (server, method, params) => {
			const frame = { server, method, params };
			frames.push(frame);
			for (const waiter of waiters.filter(w => w.server === server && w.method === method)) {
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.resolve(frame);
			}
		},
		awaitFrame: (server, method) => {
			const existing = frames.find(f => f.server === server && f.method === method);
			if (existing) return Promise.resolve(existing);
			const { promise, resolve } = Promise.withResolvers<CapturedFrame>();
			waiters.push({ server, method, resolve });
			return promise;
		},
	};
}

/** Both handshake frames arrive; order is not guaranteed because list_changed awaits a refresh before fanout. */
async function expectHandshakeFrames(collector: FrameCollector): Promise<void> {
	const [, custom] = await Promise.all([
		collector.awaitFrame("alpha", LIST_CHANGED),
		collector.awaitFrame("alpha", CUSTOM_NOTIFICATION_METHOD),
	]);
	expect(custom.params).toEqual(CUSTOM_NOTIFICATION_PAYLOAD);
}

describe("MCPManager notification listeners", () => {
	const managers: MCPManager[] = [];
	const dirs: string[] = [];

	afterEach(async () => {
		for (const manager of managers.splice(0)) await manager.disconnectAll();
		for (const dir of dirs.splice(0)) removeSyncWithRetries(dir);
	});

	function newManager(): MCPManager {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-notif-"));
		dirs.push(dir);
		const manager = new MCPManager(dir);
		managers.push(manager);
		return manager;
	}

	/** Connected to `alpha`, with the handshake's list_changed refresh already fanned out. */
	async function settledManager(): Promise<MCPManager> {
		const manager = newManager();
		const collector = makeFrameCollector();
		manager.addNotificationListener(collector.listener);
		await manager.connectServers({ alpha: serverConfig() }, {});
		await collector.awaitFrame("alpha", LIST_CHANGED);
		return manager;
	}

	it("delivers known and custom notifications to every listener, isolating a throwing one", async () => {
		const manager = newManager();
		const first = makeFrameCollector();
		const last = makeFrameCollector();
		manager.addNotificationListener(first.listener);
		manager.addNotificationListener(() => {
			throw new Error("listener intentionally throws");
		});
		manager.addNotificationListener(last.listener);

		await manager.connectServers({ alpha: serverConfig() }, {});
		await expectHandshakeFrames(first);
		await expectHandshakeFrames(last);
	});

	it("unsubscribe stops delivery to that listener without affecting others", async () => {
		const manager = newManager();
		const early = makeFrameCollector();
		const late = makeFrameCollector();
		const unsubscribeEarly = manager.addNotificationListener(early.listener);

		await manager.connectServers({ alpha: serverConfig() }, {});
		await early.awaitFrame("alpha", CUSTOM_NOTIFICATION_METHOD);
		const earlyCount = early.frames.length;
		unsubscribeEarly();

		// Dispatch is synchronous over the listener set: once `late` sees a beta frame, `early` would have too.
		manager.addNotificationListener(late.listener);
		await manager.connectServers({ beta: serverConfig("beta") }, {});
		await late.awaitFrame("beta", CUSTOM_NOTIFICATION_METHOD);
		expect(early.frames.length).toBe(earlyCount);
	});

	it("buffers notifications received before any listener attaches and drains them into the first", async () => {
		const manager = newManager();
		await manager.connectServers({ alpha: serverConfig() }, {});
		const collector = makeFrameCollector();
		manager.addNotificationListener(collector.listener);
		await expectHandshakeFrames(collector);
	});

	it("runs a refresh queued during a failed tools refresh instead of dropping it", async () => {
		const manager = await settledManager();
		let calls = 0;
		manager.setOnToolsChanged(async () => {
			calls++;
			if (calls === 1) {
				void manager.refreshServerTools("alpha");
				throw new Error("in-flight refresh failed");
			}
		});

		await manager.refreshServerTools("alpha");
		expect(calls).toBe(2);
	});

	it("coalesces a burst of tool refreshes into one trailing pass that every caller waits for", async () => {
		const manager = await settledManager();
		const firstEntered = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let calls = 0;
		manager.setOnToolsChanged(async () => {
			calls++;
			if (calls === 1) {
				firstEntered.resolve();
				await releaseFirst.promise;
			}
		});

		const first = manager.refreshServerTools("alpha");
		await firstEntered.promise;
		const burst = [1, 2, 3, 4].map(() => manager.refreshServerTools("alpha"));
		releaseFirst.resolve();
		await Promise.all([first, ...burst]);
		expect(calls).toBe(2);
	});

	it("fires a tools/list_changed listener only after the async setOnToolsChanged callback resolves (#6535)", async () => {
		const manager = newManager();
		const events: string[] = [];
		let cbCall = 0;
		const gate = Promise.withResolvers<void>();
		const initialDone = Promise.withResolvers<void>();
		const callbackStarted = Promise.withResolvers<void>();
		const listenerFired = Promise.withResolvers<void>();
		manager.setOnToolsChanged(async () => {
			// Call #1 is the initial load's background continuation; only the injected frame's call is gated.
			if (++cbCall === 1) {
				initialDone.resolve();
				return;
			}
			events.push("cb:start");
			callbackStarted.resolve();
			await gate.promise;
			events.push("cb:end");
		});
		// Only the injected frame counts, not the fixture's own startup list_changed.
		manager.addNotificationListener((_server, method, params) => {
			if (method === LIST_CHANGED && isRecord(params) && params.probe === "post-connect") {
				events.push("listener:fire");
				listenerFired.resolve();
			}
		});

		try {
			await manager.connectServers({ alpha: serverConfig() }, {}, undefined, 0);
			await initialDone.promise;
			const conn = manager.getConnection("alpha");
			if (!conn?.transport.onNotification) throw new Error("expected transport onNotification to be wired");
			void conn.transport.onNotification(LIST_CHANGED, { probe: "post-connect" });

			await callbackStarted.promise;
			expect(events).toEqual(["cb:start"]);
			gate.resolve();
			await listenerFired.promise;
			expect(events.indexOf("cb:end")).toBe(1);
			expect(events.indexOf("listener:fire")).toBeGreaterThan(1);
		} finally {
			gate.resolve();
		}
	}, 15_000);
});
