import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import { RelayBridge, type RelaySocket } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/bridge";
import {
	extensionIdForPath,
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

/** {@link hello} with the default options and `tabs`, as two events: the connect, a drain, then the hello frame. */
async function helloTabs(bridge: RelayBridge, socket: FakeExtSocket, tabs: TabSnapshot[]): Promise<void> {
	bridge.extConnected(socket, EXTENSION_ID);
	await flushMicrotasks();
	bridge.extMessage(
		socket,
		JSON.stringify({
			t: "hello",
			instanceId: "chrome",
			userAgent: "test",
			browserVersion: "Chrome/155.0.0.0",
			discardedTabsProtocol: 1,
			ompVersion: OLD,
			reloadProtocol: 1,
			tabs,
			attachedTabIds: [],
		}),
	);
}

/** A bridge whose updater records the ids it was asked about and resolves when the test says. */
function bridgeWithUpdater(group?: { title: string; color: string }): {
	bridge: RelayBridge;
	calls: string[];
	finish: (updated: boolean) => Promise<void>;
} {
	const calls: string[] = [];
	const pending: Array<(updated: boolean) => void> = [];
	const bridge = new RelayBridge({
		group,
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

describe("relay extension update waits for keyed cleanup", () => {
	const focus = "Emulation.setFocusEmulationEnabled";
	const code = new Bun.CryptoHasher("sha256").update("chrome").digest("base64url").slice(0, 8);
	const target = `PAGE${code}.2`;
	const rpcFrames = (socket: FakeExtSocket) =>
		socket.messages.filter((message): message is Extract<RelayToExtMessage, { t: "rpc" }> => message.t === "rpc");
	interface ClientMessage {
		id?: number;
		method?: string;
		result?: { sessionId?: string };
	}

	it.each([{ phase: "switch-wait" }, { phase: "committed" }] as const)(
		"waits for an omitted owner's switch cleanup before updating ($phase)",
		async ({ phase }) => {
			const { bridge, calls, finish } = bridgeWithUpdater();
			const messages: ClientMessage[] = [];
			const conn = bridge.cdpConnected({
				send(raw) {
					messages.push(JSON.parse(raw) as ClientMessage);
				},
				close() {},
			});
			await flushMicrotasks();
			const socket = new FakeExtSocket();
			await helloTabs(bridge, socket, [tab(1), tab(2)]);
			await flushMicrotasks();
			bridge.cdpMessage(
				conn,
				JSON.stringify({ id: 1, method: "Target.attachToTarget", params: { targetId: target, flatten: true } }),
			);
			await flushMicrotasks();
			const attach = rpcFrames(socket).find(message => message.op === "attach")!;
			bridge.extMessage(socket, JSON.stringify({ t: "rpcResult", id: attach.id, ok: true, result: {} }));
			await flushMicrotasks();
			const page = messages.find(message => message.id === 1)?.result?.sessionId;
			expect(page).toBeDefined();
			bridge.cdpMessage(conn, JSON.stringify({ id: 2, sessionId: page, method: focus, params: { enabled: true } }));
			await flushMicrotasks();
			const enable = rpcFrames(socket).find(message => message.op === "send" && message.method === focus)!;
			bridge.extMessage(socket, JSON.stringify({ t: "rpcResult", id: enable.id, ok: true, result: {} }));
			await flushMicrotasks();
			bridge.cdpClosed(conn);
			await flushMicrotasks();
			const reset = rpcFrames(socket).find(
				message => message.op === "send" && message.method === focus && message.params?.enabled === false,
			)!;
			expect(reset).toBeDefined();
			if (phase === "committed") {
				bridge.extMessage(socket, JSON.stringify({ t: "rpcResult", id: reset.id, ok: true, result: {} }));
				await flushMicrotasks();
			}
			await helloTabs(bridge, socket, [tab(1)]);
			await flushMicrotasks();
			expect(calls).toEqual([]);
			if (phase === "switch-wait") {
				bridge.extMessage(socket, JSON.stringify({ t: "rpcResult", id: reset.id, ok: true, result: {} }));
				await flushMicrotasks();
			}
			expect(calls).toEqual([]);
			const detach = rpcFrames(socket).filter(message => message.op === "detach");
			expect(detach).toHaveLength(1);
			bridge.extMessage(socket, JSON.stringify({ t: "rpcResult", id: detach[0]!.id, ok: true, result: {} }));
			await flushMicrotasks();
			expect(calls).toEqual([EXTENSION_ID]);
			await finish(true);
			expect(socket.reloads).toBe(1);
		},
	);

	it("updates after late acquisition cleanup with discovery-only demand", async () => {
		const { bridge, calls, finish } = bridgeWithUpdater();
		const messages: ClientMessage[] = [];
		const owner = bridge.cdpConnected({
			send(raw) {
				messages.push(JSON.parse(raw) as ClientMessage);
			},
			close() {},
		});
		await flushMicrotasks();
		const observer = bridge.cdpConnected(FAKE_CDP);
		await flushMicrotasks();
		const socket = new FakeExtSocket();
		await helloTabs(bridge, socket, [tab(1), tab(2)]);
		await flushMicrotasks();
		bridge.cdpMessage(
			observer,
			JSON.stringify({ id: 10, method: "Target.setDiscoverTargets", params: { discover: true } }),
		);
		await flushMicrotasks();
		bridge.cdpMessage(
			owner,
			JSON.stringify({ id: 1, method: "Target.attachToTarget", params: { targetId: target, flatten: true } }),
		);
		await flushMicrotasks();
		const first = rpcFrames(socket).find(message => message.op === "attach")!;
		bridge.extMessage(socket, JSON.stringify({ t: "rpcResult", id: first.id, ok: true, result: {} }));
		await flushMicrotasks();
		const back = new FakeExtSocket();
		await helloTabs(bridge, back, [tab(1), tab(2)]);
		await flushMicrotasks();
		const attach = rpcFrames(back).filter(message => message.op === "attach");
		expect(attach).toHaveLength(1);
		bridge.cdpClosed(owner);
		await flushMicrotasks();
		const departed = messages.length;
		bridge.extMessage(back, JSON.stringify({ t: "rpcResult", id: attach[0]!.id, ok: true, result: {} }));
		await flushMicrotasks();
		expect(messages.slice(departed).filter(message => message.method === "Target.attachedToTarget")).toEqual([]);
		const detach = rpcFrames(back).filter(message => message.op === "detach");
		expect(detach).toHaveLength(1);
		expect(calls).toEqual([]);
		bridge.extMessage(back, JSON.stringify({ t: "rpcResult", id: detach[0]!.id, ok: true, result: {} }));
		await flushMicrotasks();
		expect(calls).toEqual([]);
		bridge.cdpClosed(observer);
		await flushMicrotasks();
		expect(calls).toEqual([EXTENSION_ID]);
		await finish(true);
		expect(back.reloads).toBe(1);
	});
	const updatePairs: Array<{ pair: "R/U" | "G/U"; order: "forward" | "reverse" }> = (["R/U", "G/U"] as const).flatMap(
		pair => (["forward", "reverse"] as const).map(order => ({ pair, order })),
	);
	it.each(updatePairs)("same-key physical operations ($pair, $order)", async ({ pair, order }) => {
		const { bridge, calls, finish } = bridgeWithUpdater(pair === "G/U" ? { title: "omp", color: "cyan" } : undefined);
		const messages: ClientMessage[] = [];
		const socket = new FakeExtSocket();
		const client: RelaySocket = {
			send(raw) {
				messages.push(JSON.parse(raw) as ClientMessage);
			},
			close() {},
		};
		let conn: number;
		if (order === "forward") {
			conn = bridge.cdpConnected(client);
			await flushMicrotasks();
			await helloTabs(bridge, socket, [tab(2)]);
			await flushMicrotasks();
			expect(calls).toEqual([]);
		} else {
			await helloTabs(bridge, socket, [tab(2)]);
			await flushMicrotasks();
			expect(calls).toEqual([EXTENSION_ID]);
			conn = bridge.cdpConnected(client);
			await flushMicrotasks();
		}
		if (pair === "R/U") {
			bridge.cdpMessage(
				conn,
				JSON.stringify({ id: 1, method: "Target.attachToTarget", params: { targetId: target, flatten: true } }),
			);
			await flushMicrotasks();
			const attach = rpcFrames(socket).find(message => message.op === "attach")!;
			bridge.extMessage(socket, JSON.stringify({ t: "rpcResult", id: attach.id, ok: true, result: {} }));
			await flushMicrotasks();
			const page = messages.find(message => message.id === 1)?.result?.sessionId;
			bridge.cdpMessage(conn, JSON.stringify({ id: 2, sessionId: page, method: "Runtime.enable" }));
			await flushMicrotasks();
			const disable = rpcFrames(socket).find(
				message => message.op === "send" && message.method === "Runtime.disable",
			)!;
			if (order === "reverse") {
				await finish(true);
				expect(socket.reloads).toBe(0);
				bridge.extMessage(socket, JSON.stringify({ t: "rpcResult", id: disable.id, ok: true, result: {} }));
				await flushMicrotasks();
				const enable = rpcFrames(socket).find(
					message => message.op === "send" && message.method === "Runtime.enable",
				)!;
				bridge.extMessage(socket, JSON.stringify({ t: "rpcResult", id: enable.id, ok: true, result: {} }));
				await flushMicrotasks();
			}
			bridge.cdpClosed(conn);
			await flushMicrotasks();
			if (order === "forward") {
				expect(calls).toEqual([]);
				bridge.extMessage(socket, JSON.stringify({ t: "rpcResult", id: disable.id, ok: true, result: {} }));
				await flushMicrotasks();
			}
			const detach = rpcFrames(socket).find(message => message.op === "detach")!;
			expect(detach).toBeDefined();
			expect(socket.reloads).toBe(0);
			bridge.extMessage(socket, JSON.stringify({ t: "rpcResult", id: detach.id, ok: true, result: {} }));
			await flushMicrotasks();
		} else {
			const claimant = bridge.cdpConnected(client, target);
			await flushMicrotasks();
			const group = rpcFrames(socket).find(message => message.op === "group")!;
			expect(group).toMatchObject({ tabIds: [2] });
			if (order === "reverse") {
				await finish(true);
				expect(socket.reloads).toBe(0);
			}
			bridge.cdpClosed(conn);
			await flushMicrotasks();
			bridge.cdpClosed(claimant);
			await flushMicrotasks();
			if (order === "forward") expect(calls).toEqual([]);
			bridge.extMessage(
				socket,
				JSON.stringify({ t: "rpcResult", id: group.id, ok: true, result: { grouped: { "2": 42 } } }),
			);
			await flushMicrotasks();
			const ungroup = rpcFrames(socket).find(message => message.op === "ungroup")!;
			expect(ungroup).toMatchObject({ tabIds: [2] });
			expect(socket.reloads).toBe(0);
			bridge.extMessage(socket, JSON.stringify({ t: "rpcResult", id: ungroup.id, ok: true, result: {} }));
			await flushMicrotasks();
		}
		await finish(true);
		expect(socket.reloads).toBe(1);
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
		home = await TempDir.create("omp-relay-self-update-");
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
		expect((await fs.readdir(dir)).filter(name => name.endsWith(".tmp") || name.endsWith(".bak"))).toEqual([]);
	});
});

describe("relay extension updater invocation ownership", () => {
	function bridgeWithDeferredInvocations() {
		const calls: Array<{ extensionId: string; resolve: (updated: boolean) => void }> = [];
		const bridge = new RelayBridge({
			updateExtension: extensionId => {
				const { promise, resolve } = Promise.withResolvers<boolean>();
				calls.push({ extensionId, resolve });
				return promise;
			},
		});
		return { bridge, calls };
	}

	/** A hello on an already connected socket, including repeated same-socket hellos. */
	async function deliverUpdateHello(bridge: RelayBridge, socket: FakeExtSocket, ompVersion = OLD): Promise<void> {
		bridge.extMessage(
			socket,
			JSON.stringify({
				t: "hello",
				instanceId: "chrome",
				userAgent: "test",
				browserVersion: "Chrome/155.0.0.0",
				discardedTabsProtocol: 1,
				ompVersion,
				reloadProtocol: 1,
				tabs: [tab(1)],
				attachedTabIds: [],
			}),
		);
		await flushMicrotasks();
	}

	it.each([{ updated: false }, { updated: true }])(
		"ignores an older updater completion while a newer same-socket update waits ($updated)",
		async ({ updated }) => {
			const { bridge, calls } = bridgeWithDeferredInvocations();
			const socket = new FakeExtSocket();
			bridge.extConnected(socket, EXTENSION_ID);
			await flushMicrotasks();
			await deliverUpdateHello(bridge, socket);
			expect(calls.map(call => call.extensionId)).toEqual([EXTENSION_ID]);
			expect(bridge.ready).toBe(false);
			await deliverUpdateHello(bridge, socket);
			expect(calls.map(call => call.extensionId)).toEqual([EXTENSION_ID, EXTENSION_ID]);
			const a = calls[0]!;
			const b = calls[1]!;
			a.resolve(updated);
			await flushMicrotasks();
			expect(socket.reloads).toBe(0);
			expect(bridge.ready).toBe(false);
			expect(socket.closed).toBe(false);
			b.resolve(true);
			await flushMicrotasks();
			expect(socket.reloads).toBe(1);
			expect(socket.closed).toBe(true);
			expect(bridge.ready).toBe(false);
			const compatible = new FakeExtSocket();
			bridge.extConnected(compatible, EXTENSION_ID);
			await flushMicrotasks();
			await deliverUpdateHello(bridge, compatible, VERSION);
			expect(bridge.ready).toBe(true);
			expect(bridge.versionInfo("ws://x/cdp").ompExtensionVersion).toBe(VERSION);
			expect(calls).toHaveLength(2);
			expect(socket.reloads).toBe(1);
			expect(compatible.reloads).toBe(0);
		},
	);
});
