import { expect, test } from "bun:test";
import {
	PANEL_PORT,
	type FromNativeHost,
	type OverlayCommand,
	type OverlayEvent,
	type PanelEvent,
	type PanelRequest,
	type PanelToWorker,
	type ToNativeHost,
	type WorkerContext,
	type WorkerToPanel,
} from "../extension/messages";
import { installOverlayEvents } from "../extension/worker/overlay-host";
import { installPanelHandlers } from "../extension/worker/panel-handlers";
import { PanelHub } from "../extension/worker/panel-hub";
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
				return frame.line === RPC_ABORT_LINE || frame.line.includes('"abort_and_restore_queue"') ? [frame.line] : [];
			});
		expect(old.tabIds).toEqual([8]);
		expect(stopCommands(sent[0])).toEqual([]);
		expect(stopCommands(sent[1])).toEqual([
			RPC_ABORT_LINE,
			JSON.stringify({ id: "rightful-panel", type: "abort_and_restore_queue" }),
		]);
		expect(windows).toEqual([3]);
		expect(events[0]).toEqual({ event: "overlay", windowId: 3, tabId: 7, action: "open" });
	} finally {
		const sessionKeys = (await sessions.list()).map(session => session.sessionKey);
		for (const key of sessionKeys) await sessions.close(key);
		restoreChrome();
	}
});

// The test above calls the overlay host directly; this one wires the hub, the
// panel-handler registrations, and the overlay events the way `background.ts`
// does, then drives fake panel ports over it: after a takeover, the cold Open
// is claimed through the `takeOverlayOpen` request route and a stale panel's
// Stop is declined through `acceptOverlayStop` before the rightful panel's
// acceptance reaches the native host.
test("overlay routing through the panel hub hands Open to the current owner and declines a stale panel Stop", async () => {
	const restoreChrome = preserveChrome();
	const sent: ToNativeHost[][] = [];
	let ack = Promise.withResolvers<{ tabId: number; delivered: boolean }>();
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
		sidePanel: { open: async () => {} },
		tabs: {
			sendMessage: async (tabId: number, command: OverlayCommand) => {
				if (command.op === "stopAck") ack.resolve({ tabId, delivered: command.delivered });
				return true;
			},
		},
	});
	const hub = new PanelHub(() => {});
	const sessions = new RpcSessions(
		() => {},
		() => {},
	);
	const ctx = {
		emit: (event: PanelEvent) => hub.emit(event),
		handle: (op: never, handler: never) => hub.handle(op, handler),
	} as unknown as WorkerContext;
	installPanelHandlers(ctx, sessions);
	const overlayEvents = installOverlayEvents(sessions, {
		emit: event => hub.emit(event),
		panelConnected: windowId => hub.hasPanel(windowId),
	});
	hub.handle("takeOverlayOpen", ({ windowId }) => overlayEvents.takeOpen(windowId));
	hub.handle("acceptOverlayStop", request => overlayEvents.acceptStop(request));

	const panelFrames: WorkerToPanel[] = [];
	const frameWaiters: { predicate: (frame: WorkerToPanel) => boolean; resolve: (frame: WorkerToPanel) => void }[] = [];
	let onPanelMessage: ((frame: PanelToWorker) => void) | undefined;
	const panelPort = {
		name: PANEL_PORT,
		onMessage: {
			addListener: (listener: (frame: PanelToWorker) => void) => {
				onPanelMessage = listener;
			},
		},
		onDisconnect: { addListener: () => {} },
		postMessage: (frame: WorkerToPanel) => {
			panelFrames.push(frame);
			for (let i = frameWaiters.length - 1; i >= 0; i--) {
				if (frameWaiters[i].predicate(frame)) {
					frameWaiters[i].resolve(frame);
					frameWaiters.splice(i, 1);
				}
			}
		},
	} as unknown as chrome.runtime.Port;
	hub.accept(panelPort);
	const panelSend = (frame: PanelToWorker) => onPanelMessage?.(frame);
	panelSend({ kind: "hello", windowId: 3 });

	const waitForFrame = (predicate: (frame: WorkerToPanel) => boolean): Promise<WorkerToPanel> => {
		const existing = panelFrames.find(predicate);
		if (existing) return Promise.resolve(existing);
		const { promise, resolve } = Promise.withResolvers<WorkerToPanel>();
		frameWaiters.push({ predicate, resolve });
		return promise;
	};
	let requestId = 0;
	const request = async (req: PanelRequest): Promise<unknown> => {
		const id = ++requestId;
		panelSend({ kind: "request", id, request: req });
		const frame = await waitForFrame(f => f.kind === "response" && f.id === id);
		if (frame.kind !== "response") throw new Error("expected a response frame");
		if (!frame.ok) throw new Error(frame.error);
		return frame.result;
	};
	const stopCommands = (frames: ToNativeHost[]) =>
		frames.flatMap(frame => {
			if (frame.t !== "rpc") return [];
			return frame.line === RPC_ABORT_LINE || frame.line.includes('"abort_and_restore_queue"') ? [frame.line] : [];
		});
	const click = (op: "open" | "stop") =>
		onOverlay({ omp: "overlay-event", op }, { id: "test-extension", tab: { id: 7, windowId: 3 } }, () => {});

	try {
		const old = await sessions.open({ cwd: "old", title: "Old", tabIds: [7, 8] });
		click("open");
		const current = await sessions.open({ cwd: "new", title: "New", tabIds: [9, 7] });
		click("stop");

		const offerFrame = await waitForFrame(
			f => f.kind === "event" && f.event.event === "overlay" && f.event.action === "stop",
		);
		if (offerFrame.kind !== "event" || offerFrame.event.event !== "overlay" || offerFrame.event.action !== "stop")
			throw new Error("expected an overlay stop offer");
		const offer = offerFrame.event;
		expect(offer.owner?.sessionKey).toBe(current.sessionKey);
		const token = offer.owner!.token;

		expect(await request({ op: "takeOverlayOpen", windowId: 3 })).toMatchObject({
			sessionKey: current.sessionKey,
		});
		expect(await request({ op: "takeOverlayOpen", windowId: 3 })).toBeNull();

		expect(await request({ op: "acceptOverlayStop", token, sessionKey: old.sessionKey, commandId: "stale-panel" })).toBe(
			false,
		);
		expect(stopCommands(sent[0] ?? [])).toEqual([]);
		expect(stopCommands(sent[1] ?? []).filter(line => line.includes("abort_and_restore"))).toEqual([]);

		expect(
			await request({ op: "acceptOverlayStop", token, sessionKey: current.sessionKey, commandId: "rightful-panel" }),
		).toBe(true);
		expect(await ack.promise).toEqual({ tabId: 7, delivered: true });
		expect(stopCommands(sent[1] ?? [])).toEqual([
			RPC_ABORT_LINE,
			JSON.stringify({ id: "rightful-panel", type: "abort_and_restore_queue" }),
		]);
	} finally {
		const sessionKeys = (await sessions.list()).map(session => session.sessionKey);
		for (const key of sessionKeys) await sessions.close(key);
		restoreChrome();
	}
});
