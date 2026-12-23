/**
 * Issue #24031: the shared headless Chromium unit never idled out. An open that replaces a tab holds the browser
 * across the old tab's release; when that release rejects (a page close that outlasts its budget), the hold must
 * still be dropped, or the browser handle is never disposed and its daemon lease lives as long as the process.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { projectScope } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import {
	holdBrowser,
	type PuppeteerBrowserHandle,
	releaseBrowser,
} from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import type { WorkerInbound, WorkerOutbound } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import {
	type AcquireTabOptions,
	acquireTab,
	releaseAllTabs,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { describeUnit, UnitLease } from "@oh-my-pi/pi-coding-agent/tools/browser/unit-lease";
import type { Browser } from "puppeteer-core";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { shProc } from "../fixtures/daemon-proc-harness";

const UNIT_KEY = "omp.browser.headless";
const RealWorker = globalThis.Worker;

/** Stands in for the tab worker thread: reports a ready page on `init` and `closed` on `close`. */
class FakeTabWorker extends EventTarget {
	static opened = 0;

	postMessage(message: WorkerInbound): void {
		if (message.type === "init") {
			const targetId = `target-${++FakeTabWorker.opened}`;
			this.#emit({ type: "setup" });
			this.#emit({
				type: "ready",
				info: { targetId, url: "about:blank", title: "", viewport: { width: 800, height: 600 } },
			});
		} else if (message.type === "close") {
			this.#emit({ type: "closed" });
		}
	}

	terminate(): void {}

	#emit(data: WorkerOutbound): void {
		queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data })));
	}
}

let daemon: IsolatedDaemon;
let endpoint: ReturnType<typeof Bun.serve>;

beforeEach(async () => {
	daemon = await IsolatedDaemon.create();
	// The stand-in Chromium stays healthy, so a failed page close leaves the unit running.
	endpoint = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({}) });
	globalThis.Worker = FakeTabWorker as unknown as typeof Worker;
});

afterEach(async () => {
	globalThis.Worker = RealWorker;
	await releaseAllTabs().catch(() => undefined);
	await endpoint.stop(true);
	await daemon.dispose();
});

/** A shared-headless handle holding a real lease on a real daemon unit; only Chromium is faked. */
async function sharedHandle(closeHangs: () => boolean) {
	const client = await daemonClient();
	daemon.track(client.welcome.daemon.pid);
	const wsEndpoint = `ws://127.0.0.1:${endpoint.port}/devtools/browser/test`;
	const request = {
		kind: "proc",
		scope: projectScope(daemon.dir),
		key: UNIT_KEY,
		proc: shProc(`echo 'DevTools listening on ${wsEndpoint}'; exec sleep 60`, daemon.dir, {
			ready: { log: String.raw`DevTools listening on ws://\S+`, timeoutMs: 10_000 },
		}),
		policy: { hold: "leases" as const, idleMs: 3_000, onIdle: "stop" as const, survive: "none" as const },
	};
	const opened = await client.open(request);
	daemon.track(...opened.unit.pids);
	const lease = new UnitLease(client, request, opened);

	const destroyed = new Set<(event: { targetId: string }) => void>();
	const connection = {
		createSession: () => {},
		on: (_event: string, listener: (event: { targetId: string }) => void) => destroyed.add(listener),
		off: (_event: string, listener: (event: { targetId: string }) => void) => destroyed.delete(listener),
		send: async (method: string, params?: { targetId: string }) => {
			if (method === "Target.getTargets") return { targetInfos: [] };
			// A wedged page: Chromium never answers the close.
			if (closeHangs()) await Promise.withResolvers<never>().promise;
			queueMicrotask(() => {
				for (const listener of destroyed) listener({ targetId: params!.targetId });
			});
			return { success: true };
		},
	};
	const handle: PuppeteerBrowserHandle = {
		key: "headless:1:",
		kind: { kind: "headless", headless: true },
		refCount: 0,
		browser: {
			connected: true,
			targets: () => [],
			disconnect: () => {},
			_connection: connection,
		} as unknown as Browser,
		wsEndpoint,
		sharedDaemon: { name: UNIT_KEY, projectDir: daemon.dir },
		daemonLease: lease,
		stealth: { browserSession: null, override: null },
	};
	const leases = async () => (await describeUnit(client, opened.unit.id))?.leases;
	return { handle, leases };
}

/** Open a tab the way the browser tool does: under the caller's own hold, dropped whether or not the open succeeds. */
async function open(
	handle: PuppeteerBrowserHandle,
	opts: Partial<AcquireTabOptions> = {},
	name = "tab",
): Promise<void> {
	holdBrowser(handle);
	try {
		await acquireTab(name, handle, { timeoutMs: 10_000, ...opts });
	} finally {
		await releaseBrowser(handle, { kill: false });
	}
}

describe("replacing a tab on the shared headless browser", () => {
	it("leaves no lease on the unit when closing the replaced tab fails", async () => {
		let hang = false;
		const { handle, leases } = await sharedHandle(() => hang);
		await open(handle);
		await open(handle, {}, "sibling");
		expect(await leases()).toBe(1);

		hang = true;
		await expect(open(handle, { dialogs: "accept" })).rejects.toThrow("orphan CDP target");
		// The sibling tab still drives the browser, so the failed open must not have let it go.
		expect(await leases()).toBe(1);

		hang = false;
		await releaseAllTabs();
		expect(await leases()).toBe(0);
	}, 30_000);

	it("keeps the lease for the replacement tab and releases it when that tab closes", async () => {
		const { handle, leases } = await sharedHandle(() => false);
		await open(handle);
		await open(handle, { dialogs: "accept" });
		expect(await leases()).toBe(1);

		await releaseAllTabs();
		expect(await leases()).toBe(0);
	}, 30_000);
});
