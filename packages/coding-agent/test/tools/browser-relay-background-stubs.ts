/**
 * Stubs for the extension service worker's `chrome` global, installed when this module loads. The
 * probe entry imports it before the worker, so the worker's top level runs against them. `PROBE_DOWNLOADS=1` exposes
 * a `chrome.downloads` API; without it the worker sees none, as in a browser whose permission set predates `downloads`.
 * A stub method behind a gate ({@link gated}) answers when the probe says so, so a scenario can order Chrome's answers
 * against its events. `chrome.debugger` answers from a model of this extension's attachments. `PROBE_CLOCK=1` runs the
 * worker's timers on a clock only the scenario moves ({@link probe.advance}).
 */
type Listener = (...args: never[]) => unknown;

/** A timer on the probe's clock. */
interface ClockTimer {
	at: number;
	run(): void;
}

/** What the probe's `setTimeout` returns: a Node timer's `ref` and `unref` do nothing on this clock. */
interface ClockHandle {
	id: number;
	ref(): ClockHandle;
	unref(): ClockHandle;
	hasRef(): boolean;
}

/** The probe's clock under `PROBE_CLOCK=1`: the time {@link probe.advance} reached, and the timers set on it. */
const clock = { now: 0, nextId: 1, timers: new Map<number, ClockTimer>() };

/** A page tab as the stubbed `chrome.tabs` reports it. */
export interface StubTab {
	id: number;
	windowId: number;
	url: string;
	title: string;
	active: boolean;
	pinned: boolean;
	groupId: number;
	width?: number;
	height?: number;
}

/** A stub call a gate holds: the stub's own answer, read when asked, and how to settle the call. */
interface HeldCall {
	own(): unknown;
	resolve(value: unknown): void;
	reject(error: Error): void;
}

/** What the worker did against the stubs, for the probe to report, and the answers the probe holds. */
export const probe = {
	listeners: {} as Record<string, Listener[]>,
	/** Every `chrome.runtime.connectNative` port the worker opened, oldest first. */
	nativePorts: [] as FakeNativePort[],
	/** Relay messages the worker sent, decoded from the `relay` frames of every native port. */
	sent: [] as Array<Record<string, unknown>>,
	/** Every frame on the native ports, in order: `out` the worker posted on port `port`, `in` the host said to it. */
	wire: [] as Array<{ port: number; dir: "in" | "out"; message: unknown }>,
	searchCalls: [] as unknown[],
	/** What `chrome.downloads.search` answers. */
	searchResult: [] as unknown[],
	/** `chrome.tabs.sendMessage` calls: tab and message. */
	tabMessages: [] as Array<{ tabId: number; message: unknown }>,
	/** `chrome.scripting.executeScript` calls that injected files. */
	injected: [] as Array<{ tabId: number; files: string[] }>,
	tabs: new Map<number, StubTab>(),
	/** What `chrome.debugger.getTargets` answers. */
	targets: [] as Array<{ tabId?: number; attached: boolean }>,
	zoom: 1,
	/** `chrome.runtime.lastError` while a native port's disconnect listeners run. */
	lastError: undefined as { message: string } | undefined,
	/** Chrome's debugger as the stubs model it: the tabs whose attachment this extension holds. */
	chromeAttached: new Set<number>(),
	/** Refusals the next `chrome.debugger.attach` calls answer with, oldest first, ahead of the model. */
	attachRefusals: [] as string[],
	/** How many times the worker called each counted `chrome.*` method. */
	calls: { attach: 0 },
	/** The gates by stub name ({@link gated}): how many calls each holds yet, and the calls it holds, oldest first. */
	gates: new Map<string, { armed: number; held: HeldCall[] }>(),
	/** Hold the next `times` calls to the stub behind gate `name`, until {@link probe.release} answers each. */
	arm(name: string, times = 1): void {
		const gate = probe.gates.get(name) ?? { armed: 0, held: [] };
		gate.armed += times;
		probe.gates.set(name, gate);
	},
	/**
	 * Answer the oldest call gate `name` holds: with `error` when given, else with `value`, else with the stub's own
	 * answer as it reads now. Throws when the gate holds no call, so a scenario cannot release a hold that never began.
	 */
	release(name: string, value?: unknown, error?: Error): void {
		const call = probe.gates.get(name)?.held.shift();
		if (!call) throw new Error(`the probe holds no ${name} call to release`);
		if (error) call.reject(error);
		else call.resolve(value === undefined ? call.own() : value);
	},
	/**
	 * Move the clock (`PROBE_CLOCK=1`) on by `ms`, running each timer that comes due, earliest first. A timer's own work
	 * runs at once; what it awaits runs when the scenario next settles.
	 */
	advance(ms: number): void {
		const until = clock.now + ms;
		for (;;) {
			let due: [number, ClockTimer] | undefined;
			for (const entry of clock.timers) {
				if (entry[1].at <= until && (due === undefined || entry[1].at < due[1].at)) due = entry;
			}
			if (due === undefined) break;
			clock.timers.delete(due[0]);
			clock.now = due[1].at;
			due[1].run();
		}
		clock.now = until;
	},
};

/** Tabs whose page runs a content script that answers `chrome.tabs.sendMessage`. */
const scripted = new Set<number>();

/** A native messaging port to the omp host; the probe plays the host behind it. */
export class FakeNativePort {
	readonly host: string;
	/** This port's place in {@link probe.nativePorts}, which names it in {@link probe.wire}. */
	readonly index: number;
	/** Every frame the worker posted, in order. */
	readonly posted: Array<Record<string, unknown>> = [];
	disconnected = false;
	readonly #messageListeners: Array<(message: unknown) => void> = [];
	readonly #disconnectListeners: Array<() => void> = [];
	readonly onMessage = {
		addListener: (listener: (message: unknown) => void) => this.#messageListeners.push(listener),
	};
	readonly onDisconnect = {
		addListener: (listener: () => void) => this.#disconnectListeners.push(listener),
	};
	constructor(host: string) {
		this.host = host;
		this.index = probe.nativePorts.push(this) - 1;
	}
	postMessage(message: Record<string, unknown>): void {
		if (this.disconnected) throw new Error("Attempting to use a disconnected port object");
		this.posted.push(message);
		probe.wire.push({ port: this.index, dir: "out", message });
		if (message.t === "relay" && typeof message.line === "string") probe.sent.push(JSON.parse(message.line));
	}
	disconnect(): void {
		this.disconnected = true;
	}
	/** Deliver `message` from the host to the worker. */
	hostSays(message: unknown): void {
		probe.wire.push({ port: this.index, dir: "in", message });
		for (const listener of this.#messageListeners) listener(message);
	}
	/** The host process exits, or the browser refuses to start it with `lastError`: Chrome disconnects the port. */
	hostExits(lastError?: string): void {
		this.disconnected = true;
		probe.lastError = lastError === undefined ? undefined : { message: lastError };
		for (const listener of this.#disconnectListeners) listener();
		probe.lastError = undefined;
	}
}

/** A `chrome.runtime.Port` the probe drives as a side panel. */
export class FakePort {
	readonly name: string;
	readonly received: unknown[] = [];
	readonly #messageListeners: Array<(message: unknown) => void> = [];
	readonly onMessage = {
		addListener: (listener: (message: unknown) => void) => this.#messageListeners.push(listener),
	};
	readonly onDisconnect = { addListener: () => {} };
	constructor(name: string) {
		this.name = name;
	}
	postMessage(message: unknown): void {
		this.received.push(message);
	}
	/** Deliver `message` to the worker, as the panel's `postMessage` would. */
	deliver(message: unknown): void {
		for (const listener of this.#messageListeners) listener(message);
	}
}

const event = (name: string) => ({
	addListener(callback: Listener): void {
		(probe.listeners[name] ??= []).push(callback);
	},
	removeListener(): void {},
});

/** `chrome.storage` area over a map, honoring the key shapes `get` accepts. */
function storageArea() {
	const items = new Map<string, unknown>();
	return {
		onChanged: event("storageAreaChanged"),
		async get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>> {
			if (keys === undefined || keys === null) return Object.fromEntries(items);
			if (typeof keys === "string") keys = [keys];
			if (Array.isArray(keys))
				return Object.fromEntries(keys.filter(key => items.has(key)).map(key => [key, items.get(key)]));
			const found: Record<string, unknown> = {};
			for (const key in keys) found[key] = items.has(key) ? items.get(key) : keys[key];
			return found;
		},
		async set(values: Record<string, unknown>): Promise<void> {
			for (const key in values) items.set(key, values[key]);
		},
	};
}

function tabFor(id: number): StubTab {
	return (
		probe.tabs.get(id) ?? {
			id,
			windowId: 1,
			url: "https://example.com/",
			title: "Example",
			active: true,
			pinned: false,
			groupId: -1,
		}
	);
}

/**
 * Stub method `answer` behind gate `name`: while the gate is armed ({@link probe.arm}), a call waits until
 * {@link probe.release} answers it; otherwise it answers at once.
 */
function gated<Args extends unknown[], Result>(
	name: string,
	answer: (...args: Args) => Result,
): (...args: Args) => Promise<Result> {
	return async (...args) => {
		const gate = probe.gates.get(name);
		if (!gate || gate.armed === 0) return answer(...args);
		gate.armed--;
		const held = Promise.withResolvers<Result>();
		gate.held.push({
			own: () => answer(...args),
			resolve: value => held.resolve(value as Result),
			reject: held.reject,
		});
		return held.promise;
	};
}

/**
 * `chrome.debugger.attach` against the model ({@link probe.chromeAttached}): a queued refusal first, then Chrome's
 * refusal of a tab this extension already holds, else a new attachment.
 */
const attachDebugger = gated("attach", async ({ tabId }: { tabId: number }) => {
	const refusal = probe.attachRefusals.shift();
	if (refusal !== undefined) throw new Error(refusal);
	if (probe.chromeAttached.has(tabId)) {
		throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`);
	}
	probe.chromeAttached.add(tabId);
});

if (Bun.env.PROBE_CLOCK === "1") {
	// The worker reads both globals when it calls them, and it loads after this module.
	globalThis.setTimeout = ((run: (...args: unknown[]) => void, delay = 0, ...args: unknown[]): ClockHandle => {
		const id = clock.nextId++;
		clock.timers.set(id, { at: clock.now + Math.max(0, delay), run: () => run(...args) });
		const handle: ClockHandle = { id, ref: () => handle, unref: () => handle, hasRef: () => true };
		return handle;
	}) as unknown as typeof setTimeout;
	globalThis.clearTimeout = ((handle?: ClockHandle) => {
		if (handle) clock.timers.delete(handle.id);
	}) as unknown as typeof clearTimeout;
}

const globals = globalThis as Record<string, unknown>;
globals.chrome = {
	runtime: {
		id: "a".repeat(32),
		get lastError() {
			return probe.lastError;
		},
		ContextType: { OFFSCREEN_DOCUMENT: "OFFSCREEN_DOCUMENT" },
		reload() {},
		getURL: (path: string) => `chrome-extension://${"a".repeat(32)}/${path}`,
		getContexts: async () => [],
		sendMessage: async () => undefined,
		connectNative: (host: string) => new FakeNativePort(host),
		onInstalled: event("runtimeOnInstalled"),
		onStartup: event("runtimeOnStartup"),
		onConnect: event("runtimeOnConnect"),
		onMessage: event("runtimeOnMessage"),
	},
	action: {
		onClicked: event("actionClicked"),
		setBadgeText: async () => {},
		setBadgeBackgroundColor: async () => {},
	},
	storage: {
		local: storageArea(),
		session: storageArea(),
		onChanged: event("storageChanged"),
	},
	alarms: { create: async () => {}, clear: async () => true, getAll: async () => [], onAlarm: event("alarm") },
	tabs: {
		onCreated: event("tabsCreated"),
		onUpdated: event("tabsUpdated"),
		onActivated: event("tabsActivated"),
		onRemoved: event("tabsRemoved"),
		// Every tab in `probe.tabs`, which only the live-link scenarios fill before the prelude's hello.
		query: gated("tabsQuery", () => [...probe.tabs.values()]),
		// Chrome's answer about one tab. The activation, the user detach and the panel all ask it, so a scenario arms the
		// gate right before the call it holds.
		get: gated("tabsGet", (id: number) => tabFor(id)),
		getZoom: async () => probe.zoom,
		update: async (id: number) => tabFor(id),
		sendMessage: async (tabId: number, message: unknown) => {
			probe.tabMessages.push({ tabId, message });
			if (!scripted.has(tabId)) throw new Error("Could not establish connection. Receiving end does not exist.");
			return true;
		},
	},
	tabGroups: { query: async () => [], get: async () => ({}), update: async () => ({}) },
	windows: { update: async () => ({}), getLastFocused: async () => ({ id: 1 }) },
	scripting: {
		executeScript: async (injection: { target: { tabId: number }; files?: string[] }) => {
			if (injection.files) {
				probe.injected.push({ tabId: injection.target.tabId, files: injection.files });
				scripted.add(injection.target.tabId);
			}
			return [{ frameId: 0, documentId: "doc", result: undefined }];
		},
	},
	sidePanel: { setPanelBehavior: async () => {}, open: async () => {}, close: async () => {} },
	commands: { onCommand: event("commandsOnCommand") },
	notifications: { create: async () => "", clear: async () => true, onClicked: event("notificationsOnClicked") },
	debugger: {
		onEvent: event("debuggerOnEvent"),
		onDetach: event("debuggerOnDetach"),
		getTargets: gated("getTargets", () => probe.targets),
		attach: (target: { tabId: number }) => {
			probe.calls.attach++;
			return attachDebugger(target);
		},
		// Chrome's own detach fires no `onDetach`; Chrome refuses it, as every request, on a tab no attachment holds.
		detach: async ({ tabId }: { tabId: number }) => {
			if (!probe.chromeAttached.delete(tabId)) {
				throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
			}
		},
		// Every command, the hello's ownership probe (`Target.getTargetInfo`) among them, answers `{}` on a held tab.
		sendCommand: gated("sendCommand", async ({ tabId }: { tabId: number }) => {
			if (!probe.chromeAttached.has(tabId)) {
				throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
			}
			return {};
		}),
	},
	...(Bun.env.PROBE_DOWNLOADS === "1"
		? {
				downloads: {
					search: async (query: unknown) => {
						probe.searchCalls.push(query);
						return probe.searchResult;
					},
					onCreated: event("downloadsOnCreated"),
					onChanged: event("downloadsOnChanged"),
					onDeterminingFilename: event("downloadsOnDeterminingFilename"),
				},
			}
		: {}),
};
