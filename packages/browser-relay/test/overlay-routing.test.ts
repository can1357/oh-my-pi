import { expect, test } from "bun:test";
import type { FromNativeHost, OverlayCommand, OverlayEvent, PanelEvent, ToNativeHost } from "../extension/messages";
import { installOverlayEvents } from "../extension/worker/overlay-host";
import { RPC_ABORT_LINE, RpcSessions } from "../extension/worker/rpc-sessions";
import { preserveChrome } from "./helpers/Ubrowserrel1";

type StopOffer = Extract<PanelEvent, { event: "overlay"; action: "stop" }>;

test("overlay routing handles takeovers and restores the queue only through the rightful panel", async () => {
	const restoreChrome = preserveChrome();
	const sent: ToNativeHost[][] = [];
	const events: PanelEvent[] = [];
	const windows: number[] = [];
	let ack = Promise.withResolvers<{ tabId: number; delivered: boolean }>();
	let offered = Promise.withResolvers<StopOffer>();
	let onOverlay!: (
		event: OverlayEvent,
		sender: { id: string; tab: { id: number; windowId: number } },
		respond: () => void,
	) => void;
	Reflect.set(globalThis, "chrome", {
		runtime: {
			id: "test-extension",
			onMessage: {
				addListener: (listener: typeof onOverlay) => {
					onOverlay = listener;
				},
			},
			connectNative: () => {
				const frames: ToNativeHost[] = [];
				sent.push(frames);
				let receive!: (frame: FromNativeHost) => void;
				return {
					onMessage: {
						addListener: (listener: typeof receive) => {
							receive = listener;
						},
					},
					onDisconnect: { addListener: () => {} },
					postMessage: (frame: ToNativeHost) => {
						frames.push(frame);
						if (frame.t === "open") queueMicrotask(() => receive({ t: "ready", pid: 1 }));
					},
					disconnect: () => {},
				};
			},
		},
		storage: { session: { get: async () => ({}), set: async () => {} } },
		sidePanel: {
			open: async ({ windowId }: { windowId: number }) => {
				windows.push(windowId);
			},
		},
		tabs: {
			sendMessage: async (tabId: number, command: OverlayCommand) => {
				if (command.op === "stopAck") ack.resolve({ tabId, delivered: command.delivered });
				return true;
			},
		},
	});
	const sessions = new RpcSessions(
		() => {},
		() => {},
	);
	try {
		const overlay = installOverlayEvents(sessions, {
			emit: event => {
				events.push(event);
				if (event.event === "overlay" && event.action === "stop") offered.resolve(event);
			},
			panelConnected: () => true,
		});
		const click = (op: "open" | "stop") =>
			onOverlay({ omp: "overlay-event", op }, { id: "test-extension", tab: { id: 7, windowId: 3 } }, () => {});
		const old = await sessions.open({ cwd: "old", title: "Old", tabIds: [7, 8] });
		click("open");
		const current = await sessions.open({ cwd: "new", title: "New", tabIds: [9, 7] });
		click("stop");

		expect(await overlay.takeOpen(2)).toBeNull();
		expect((await overlay.takeOpen(3))?.sessionKey).toBe(current.sessionKey);
		expect(await overlay.takeOpen(3)).toBeNull();

		const stale = await offered.promise;
		expect(stale.owner?.sessionKey).toBe(current.sessionKey);
		const staleToken = stale.owner!.token;
		expect(
			await overlay.acceptStop({ token: staleToken, sessionKey: old.sessionKey, commandId: "stale-panel" }),
		).toBe(false);
		expect(await ack.promise).toEqual({ tabId: 7, delivered: true });
		expect(await overlay.acceptStop({ token: staleToken, sessionKey: current.sessionKey, commandId: "late" })).toBe(
			false,
		);

		ack = Promise.withResolvers();
		offered = Promise.withResolvers();
		click("stop");
		const rightful = await offered.promise;
		expect(rightful.owner?.sessionKey).toBe(current.sessionKey);
		const accepted = { token: rightful.owner!.token, sessionKey: current.sessionKey, commandId: "rightful-panel" };
		expect(await overlay.acceptStop(accepted)).toBe(true);
		expect(await overlay.acceptStop(accepted)).toBe(false);
		expect(await ack.promise).toEqual({ tabId: 7, delivered: true });

		const stopCommands = (frames: ToNativeHost[]) =>
			frames.flatMap(frame => {
				if (frame.t !== "rpc") return [];
				const command = JSON.parse(frame.line) as { type: string; id?: string };
				return command.type === "abort" || command.type === "abort_and_restore_queue" ? [command] : [];
			});
		expect(old.tabIds).toEqual([8]);
		expect(stopCommands(sent[0])).toEqual([]);
		expect(stopCommands(sent[1])).toEqual([
			JSON.parse(RPC_ABORT_LINE),
			{ type: "abort_and_restore_queue", id: "rightful-panel" },
		]);
		expect(windows).toEqual([3]);
		expect(events[0]).toEqual({ event: "overlay", windowId: 3, tabId: 7, action: "open" });
	} finally {
		const sessionKeys = (await sessions.list()).map(session => session.sessionKey);
		for (const key of sessionKeys) await sessions.close(key);
		restoreChrome();
	}
});
