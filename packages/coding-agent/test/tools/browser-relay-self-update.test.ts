import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import { RelayBridge, type RelaySocket } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/bridge";
import {
	extensionIdForPath,
	installedRelayExtensionVersion,
	relayExtensionFiles,
	writeRelayExtension,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/extension-files";
import type {
	RelayExtensionStamp,
	RelayToExtMessage,
	TabSnapshot,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";
import { TempDir } from "@oh-my-pi/pi-utils";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";

const OLD = "18.6.1";
const EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";

class FakeExtSocket implements RelaySocket {
	readonly messages: RelayToExtMessage[] = [];
	closed = false;
	send(text: string): void {
		this.messages.push(JSON.parse(text) as RelayToExtMessage);
	}
	close(): void {
		this.closed = true;
	}
	get reloads(): number {
		return this.messages.filter(msg => msg.t === "reload").length;
	}
}

const FAKE_CDP: RelaySocket = { send() {}, close() {} };

function tab(tabId: number): TabSnapshot {
	return {
		tabId,
		url: "https://example.com/",
		title: "Example",
		active: true,
		discarded: false,
		windowId: 1,
		pinned: false,
		groupId: -1,
	};
}

interface Hello {
	instanceId?: string;
	ompVersion?: string;
	ompBuild?: string;
	reloadProtocol?: number;
	extensionId?: string;
	attachedTabIds?: number[];
}

function hello(bridge: RelayBridge, opts: Hello = {}): FakeExtSocket {
	const socket = new FakeExtSocket();
	const {
		instanceId = "chrome",
		ompVersion = OLD,
		ompBuild,
		reloadProtocol = 1,
		extensionId = EXTENSION_ID,
		attachedTabIds = [],
	} = opts;
	bridge.extConnected(socket, extensionId || undefined);
	bridge.extMessage(
		socket,
		JSON.stringify({
			t: "hello",
			instanceId,
			userAgent: "test",
			browserVersion: "Chrome/155.0.0.0",
			discardedTabsProtocol: 1,
			ompVersion,
			ompBuild,
			reloadProtocol,
			tabs: [tab(1)],
			attachedTabIds,
		}),
	);
	return socket;
}

/** A bridge whose updater records the ids it was asked about and resolves when the test says. */
function bridgeWithUpdater(): {
	bridge: RelayBridge;
	calls: string[];
	finish: (updated: boolean) => Promise<void>;
} {
	const calls: string[] = [];
	const pending: Array<(updated: boolean) => void> = [];
	const bridge = new RelayBridge({
		updateExtension: extensionId => {
			calls.push(extensionId);
			const { promise, resolve } = Promise.withResolvers<boolean>();
			pending.push(resolve);
			return promise;
		},
	});
	const finish = async (updated: boolean) => {
		for (const resolve of pending.splice(0)) resolve(updated);
		await flushMicrotasks();
	};
	return { bridge, calls, finish };
}

/** Let the bridge's promise chains for a CDP command or an extension answer run. */
async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

const targetId = `PAGE${new Bun.CryptoHasher("sha256").update("chrome").digest("base64url").slice(0, 8)}.1`;
type RelayRpc = Extract<RelayToExtMessage, { t: "rpc" }>;

function observe(bridge: RelayBridge) {
	const conn = bridge.cdpConnected(FAKE_CDP);
	return {
		close: () => bridge.cdpClosed(conn),
		async command(method: string, params: object) {
			bridge.cdpMessage(conn, JSON.stringify({ id: 1, method, params }));
			await flushMicrotasks();
		},
	};
}

function rpc(socket: FakeExtSocket, op: RelayRpc["op"]): RelayRpc {
	const request = socket.messages.find(msg => msg.t === "rpc" && msg.op === op);
	if (!request || request.t !== "rpc") throw new Error(`No extension RPC: ${op}`);
	return request;
}

async function answer(
	bridge: RelayBridge,
	socket: FakeExtSocket,
	op: RelayRpc["op"],
	result: object = {},
	error?: string,
) {
	bridge.extMessage(socket, JSON.stringify({ t: "rpcResult", id: rpc(socket, op).id, ok: !error, result, error }));
	await flushMicrotasks();
}

describe("relay extension self-update decisions", () => {
	it("blocks new clients until the updated extension reloads and reconnects", async () => {
		const { bridge, calls, finish } = bridgeWithUpdater();
		const socket = hello(bridge);
		expect(calls).toEqual([EXTENSION_ID]);
		expect(bridge.ready).toBe(false);
		expect(socket.reloads).toBe(0);
		await finish(true);
		expect(socket.reloads).toBe(1);
		expect(socket.closed).toBe(true);
		expect(bridge.ready).toBe(false);
		hello(bridge, { ompVersion: VERSION });
		expect(bridge.ready).toBe(true);
		expect(bridge.versionInfo("ws://x/cdp").ompExtensionVersion).toBe(VERSION);
		expect(calls).toHaveLength(1);
	});

	it("retires a reloading socket while a different browser stays ready", async () => {
		const { bridge, finish } = bridgeWithUpdater();
		const socket = hello(bridge);
		hello(bridge, { instanceId: "edge", ompVersion: VERSION });
		await finish(true);
		expect(socket.reloads).toBe(1);
		expect(bridge.ready).toBe(true);
		const sent = socket.messages.length;
		await observe(bridge).command("Target.attachToTarget", { targetId, flatten: true });
		expect(socket.messages).toHaveLength(sent);
	});

	it.each([
		["legacy protocol", { reloadProtocol: 0 }],
		["current version", { ompVersion: VERSION }],
		["future version", { ompVersion: "999.0.0" }],
		["no version", { ompVersion: "" }],
		["invalid version", { ompVersion: "dev" }],
		["no Chrome extension id", { extensionId: "" }],
		["attached debugger", { attachedTabIds: [1] }],
	] satisfies [string, Hello][])("stays ready and does not rewrite for %s", (_kind, options) => {
		const { bridge, calls } = bridgeWithUpdater();
		hello(bridge, options);
		expect(calls).toEqual([]);
		expect(bridge.ready).toBe(true);
	});

	it("updates only after the last existing CDP client leaves", async () => {
		const { bridge, calls, finish } = bridgeWithUpdater();
		const first = observe(bridge);
		const second = observe(bridge);
		const socket = hello(bridge);
		expect(calls).toEqual([]);
		expect(bridge.ready).toBe(true);
		first.close();
		await flushMicrotasks();
		expect(calls).toEqual([]);
		second.close();
		await finish(true);
		expect(calls).toEqual([EXTENSION_ID]);
		expect(socket.reloads).toBe(1);
	});

	it.each(["new client", "unchanged files"])("does not reload after an update with %s", async why => {
		const { bridge, finish } = bridgeWithUpdater();
		const socket = hello(bridge);
		if (why === "new client") observe(bridge);
		await finish(why === "new client");
		expect(socket.reloads).toBe(0);
		expect(bridge.ready).toBe(true);
	});

	it.each(["create", "timed-out create", "attach"])(
		"waits for the orphan from a %s to be undone before updating",
		async operation => {
			vi.useFakeTimers();
			try {
				const { bridge, calls, finish } = bridgeWithUpdater();
				const conn = observe(bridge);
				const socket = hello(bridge);
				const creating = operation !== "attach";
				await (creating
					? conn.command("Target.createTarget", { background: true })
					: conn.command("Target.attachToTarget", { targetId, flatten: true }));
				if (operation === "timed-out create") {
					vi.advanceTimersByTime(20_000);
					await flushMicrotasks();
				}
				conn.close();
				await flushMicrotasks();
				expect(calls).toEqual([]);
				await answer(bridge, socket, creating ? "createTab" : "attach", creating ? { tab: tab(2) } : {});
				const undo = creating ? "removeTab" : "detach";
				if (creating) expect(rpc(socket, undo)).toHaveProperty("tabId", 2);
				expect(calls).toEqual([]);
				await answer(bridge, socket, undo);
				expect(calls).toEqual([EXTENSION_ID]);
				await finish(true);
				expect(socket.reloads).toBe(1);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("waits for a refused tab close to retry on reconnect before reloading", async () => {
		const { bridge, calls, finish } = bridgeWithUpdater();
		const conn = observe(bridge);
		const socket = hello(bridge);
		await conn.command("Target.closeTarget", { targetId });
		await answer(bridge, socket, "removeTab", {}, "dragging");
		conn.close();
		await flushMicrotasks();
		expect(calls).toEqual([]);
		const again = hello(bridge);
		expect(calls).toEqual([]);
		await answer(bridge, again, "removeTab");
		expect(calls).toEqual([EXTENSION_ID]);
		await finish(true);
		expect(again.reloads).toBe(1);
	});

	it("reloads once per old version even if the same service worker reconnects", async () => {
		const { bridge, calls, finish } = bridgeWithUpdater();
		for (const [ompVersion, count] of [
			[OLD, 1],
			[OLD, 0],
			["18.7.0", 1],
			[OLD, 0],
		] as const) {
			const socket = hello(bridge, { ompVersion });
			await finish(true);
			expect(socket.reloads).toBe(count);
			bridge.extClosed(socket);
		}
		expect(calls).toEqual([EXTENSION_ID, EXTENSION_ID]);
	});
});

describe("reloading into the installed folder", () => {
	function folder(build?: string) {
		const stamp = (ompBuild: string): RelayExtensionStamp => ({ ompVersion: VERSION, ompBuild });
		const installed = { stamp: build ? stamp(build) : null };
		const updateExtension = vi.fn(async () => true);
		const bridge = new RelayBridge({ installedStamp: async () => installed.stamp, updateExtension });
		return {
			bridge,
			updateExtension,
			open: (ompBuild: string) => hello(bridge, { ompVersion: VERSION, ompBuild }),
			recheck(ompBuild: string) {
				installed.stamp = stamp(ompBuild);
				bridge.recheckExtensions();
				return flushMicrotasks();
			},
		};
	}

	it("reloads a stale build just once without rewriting its installed folder", async () => {
		const f = folder("rebuilt");
		const first = f.open("stale");
		await flushMicrotasks();
		expect(first.reloads).toBe(1);
		expect(first.closed).toBe(true);
		const back = f.open("stale");
		await flushMicrotasks();
		expect(back.reloads).toBe(0);
		expect(f.updateExtension).not.toHaveBeenCalled();
	});

	it("keeps matching builds until a folder recheck and defers reload until the last client leaves", async () => {
		const f = folder("current");
		const socket = f.open("current");
		await flushMicrotasks();
		expect(socket.reloads).toBe(0);
		const conn = observe(f.bridge);
		await f.recheck("rebuilt");
		expect(socket.reloads).toBe(0);
		conn.close();
		await flushMicrotasks();
		expect(socket.reloads).toBe(1);
	});

	it("never reloads into an unmanaged folder", async () => {
		const socket = folder().open("anything");
		await flushMicrotasks();
		expect(socket.reloads).toBe(0);
	});
});

it.each([
	["darwin", "lnkgfdknojmdambfcanadbhmfjfljobb"],
	["linux", "lnkgfdknojmdambfcanadbhmfjfljobb"],
	["win32", "jjlkojfgbeklddcpckipekckcmgcbfjn"],
] as const)("matches Chromium's unpacked extension id on %s", (platform, id) => {
	expect(extensionIdForPath("/path/to/file.ext", platform)).toBe(id);
});

it("normalizes the Windows drive letter when hashing the extension id", () => {
	expect(extensionIdForPath("c:\\Users\\me\\ext", "win32")).toBe(extensionIdForPath("C:\\Users\\me\\ext", "win32"));
});

describe("writing the omp extension", () => {
	let home: TempDir;

	beforeEach(async () => {
		home = await TempDir.create("@omp-relay-self-update-");
	});

	afterEach(async () => {
		await home.remove();
	});

	it("installs the side panel, worker, content scripts, and icons under Chrome's expected paths", async () => {
		const dir = home.join("extension");
		expect(await writeRelayExtension(dir, VERSION)).toBe(true);
		const files = await relayExtensionFiles(VERSION);
		for (const name in files) {
			const content = files[name]!;
			const installed = await Bun.file(home.join(`extension/${name}`)).bytes();
			const expected = typeof content === "string" ? new TextEncoder().encode(content) : content;
			expect(Buffer.compare(installed, expected), name).toBe(0);
		}

		const manifest: {
			background: { service_worker: string };
			side_panel: { default_path: string };
			icons: Record<string, string>;
			action: { default_icon: Record<string, string> };
		} = await Bun.file(home.join("extension/manifest.json")).json();
		const worker = manifest.background.service_worker;
		const script = await Bun.file(home.join(`extension/${worker}`)).text();
		const needed = new Set([
			manifest.side_panel.default_path,
			...Object.values(manifest.icons),
			...Object.values(manifest.action.default_icon),
			...Array.from(script.matchAll(/"([\w/-]+\.(?:css|html|js|png))"/g), match => match[1]!),
		]);
		for (const name of needed) {
			const file = Bun.file(home.join(`extension/${name}`));
			expect(await file.exists()).toBe(true);
			if (name.endsWith(".html")) {
				for (const [, asset] of (await file.text()).matchAll(/\b(?:src|href)="([^"]+)"/g)) needed.add(asset!);
			}
		}

		for (const [size, name] of Object.entries(manifest.icons)) {
			const icon = Buffer.from(await Bun.file(home.join(`extension/${name}`)).arrayBuffer());
			expect(icon.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
			expect(icon.readUInt32BE(16)).toBe(Number(size));
			expect(icon.readUInt32BE(20)).toBe(Number(size));
		}
	});

	it("repairs a corrupted nested icon even when the installed version matches", async () => {
		const dir = home.join("extension");
		const icon = home.join("extension/icons/omp-32.png");
		await writeRelayExtension(dir, VERSION);
		const original = await Bun.file(icon).bytes();
		await Bun.write(icon, original.with(0, 0));

		expect(await writeRelayExtension(dir, VERSION)).toBe(true);
		expect(await Bun.file(icon).bytes()).toEqual(original);
		expect(await writeRelayExtension(dir, VERSION)).toBe(false);
	});

	it("writes background.js last, so an update that fails midway leaves the old version reported", async () => {
		const dir = home.join("extension");
		await writeRelayExtension(dir, OLD);
		// Publishing the new manifest fails (a full disk, an I/O error); background.js has not been written yet.
		const rename = nodeFs.promises.rename.bind(nodeFs.promises);
		const spy = spyOn(nodeFs.promises, "rename").mockImplementation(async (from, to) => {
			if (String(to).endsWith("manifest.json")) {
				throw Object.assign(new Error("EIO: i/o error, rename"), {
					code: "EIO",
				});
			}
			return rename(from, to);
		});
		try {
			await expect(writeRelayExtension(dir, VERSION)).rejects.toThrow("EIO");
		} finally {
			spy.mockRestore();
		}
		expect(await installedRelayExtensionVersion(dir)).toBe(OLD);
		expect((await fs.readdir(dir)).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});

	it("replaces a file Windows refuses to rename over, as when Chrome or antivirus holds it", async () => {
		const dir = home.join("extension");
		await writeRelayExtension(dir, OLD);
		const rename = nodeFs.promises.rename.bind(nodeFs.promises);
		let refused = 0;
		const spy = spyOn(nodeFs.promises, "rename").mockImplementation(async (from, to) => {
			// Windows answers a rename over a held file with EPERM; moving the held file aside still works.
			if (String(from).endsWith(".tmp") && refused++ === 0) {
				throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
			}
			return rename(from, to);
		});
		try {
			await writeRelayExtension(dir, VERSION);
		} finally {
			spy.mockRestore();
		}
		expect(refused).toBeGreaterThan(1);
		expect(await installedRelayExtensionVersion(dir)).toBe(VERSION);
		expect((await fs.readdir(dir)).filter(name => name.endsWith(".tmp") || name.endsWith(".bak"))).toEqual([]);
	});
});
