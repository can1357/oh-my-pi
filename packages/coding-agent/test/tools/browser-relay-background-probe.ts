/**
 * Probe entry for browser-relay-background-bootstrap.test.ts, run in a fresh process per scenario (a failed top-level
 * evaluation stays cached in a module registry, and the worker keeps module state). It loads the stubs, then the
 * worker, links the native port it opened, runs one scenario through the worker's own listeners, and prints what the
 * host, the relay, the panel and the tabs saw. Scenario from the environment: `PROBE_DOWNLOADS`, `PROBE_DOWNLOAD_EVENTS`,
 * `PROBE_LINK_TAG` (the host numbers its links), `PROBE_CLOCK` (the stubs' clock), `PROBE_CELL` (the cell of a row with
 * several), and `PROBE_SCENARIO` (`panel`, `overlay`, `epoch`, `chunk`, `reconnect`, `refused`, `r01`, `r03`, `r11`,
 * `b1`, `b2`, `b3`, `b5`, `chatJoin`, `count`, `tags`, `untagged`, `readMoment`, `call`, `busy`, `b8ext`, `b8guard`).
 */
import { type FakeNativePort, FakePort, probe, type StubTab } from "./browser-relay-background-stubs";

/**
 * The worker, loaded after the stubs. A non-literal specifier keeps it out of this package's type program: it is
 * typed against Chrome's and the DOM's types in `browser-relay`'s own.
 */
const WORKER: string = "../../../browser-relay/extension/background";
await import(WORKER);

async function settle(): Promise<void> {
	for (let tick = 0; tick < 50; tick++) await Promise.resolve();
	await Bun.sleep(0);
	for (let tick = 0; tick < 50; tick++) await Promise.resolve();
}

/**
 * Turn the event loop until `done` holds. Some answers wait on work off this thread: a panel `tabContext` builds the
 * relay's page target id from a `crypto.subtle.digest` of this browser's identity, which completes on WebCrypto's
 * work queue, so no fixed number of turns ({@link settle}) is enough on a loaded machine. Fails after 10s.
 */
async function settleUntil(done: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`the probe waited 10s for ${what}`);
		await Bun.sleep(1);
	}
}

/** Whether the panel port got the worker's response to request `id`. */
function answered(port: FakePort, id: number): boolean {
	return port.received.some(
		frame =>
			typeof frame === "object" &&
			frame !== null &&
			"kind" in frame &&
			frame.kind === "response" &&
			"id" in frame &&
			frame.id === id,
	);
}

function fire(name: string, ...args: unknown[]): void {
	for (const listener of probe.listeners[name] ?? []) (listener as (...values: unknown[]) => unknown)(...args);
}

/** The worker's current port to the native host. */
function host() {
	const port = probe.nativePorts.at(-1);
	if (!port) throw new Error("the worker opened no native port");
	return port;
}

function relaySays(message: Record<string, unknown>): void {
	host().hostSays({ t: "relay", line: JSON.stringify(message) });
}

/**
 * Hold the worker's reconnect timers for the probe to fire, in the order set. Anything else runs as usual but unref'd:
 * the alarm's connect arms a 15s link deadline that never comes due here and would hold the probe open long after it
 * reported.
 */
function holdReconnects(): Array<{ delay: number; run: () => void }> {
	const timers: Array<{ delay: number; run: () => void }> = [];
	const realSetTimeout = globalThis.setTimeout;
	const hold = (run: () => void, delay?: number): NodeJS.Timeout => {
		if (delay !== undefined && delay >= 1_000 && delay <= 10_000) {
			timers.push({ delay, run });
			return 0 as unknown as NodeJS.Timeout;
		}
		return realSetTimeout(run, delay).unref();
	};
	globalThis.setTimeout = hold as unknown as typeof setTimeout;
	return timers;
}

/** A side panel connected to the worker, which hears its relay status from now on. */
async function openPanel(): Promise<FakePort> {
	const panel = new FakePort("omp-panel");
	fire("runtimeOnConnect", panel);
	panel.deliver({ kind: "hello", windowId: 1 });
	await settle();
	return panel;
}

/** Chrome's tabs in the hello scenarios: 4 at /first, active, and 5 at /second, both in window 1. */
function openTabs(): void {
	const tab = { windowId: 1, pinned: false, groupId: -1 };
	probe.tabs.set(4, { ...tab, id: 4, url: "https://example.com/first", title: "First", active: true });
	probe.tabs.set(5, { ...tab, id: 5, url: "https://example.com/second", title: "Second", active: false });
}

/**
 * Tab `id` of window 1 at `https://example.com/<path>`, in the background: a tab the scenario opens, or one Chrome
 * reports without listing it.
 */
function pageTab(id: number, path: string, title: string): StubTab {
	return { id, windowId: 1, url: `https://example.com/${path}`, title, active: false, pinned: false, groupId: -1 };
}

/** Chrome opens `tab`, and the worker hears of it. */
function openTab(tab: StubTab): void {
	probe.tabs.set(tab.id, tab);
	fire("tabsCreated", tab);
}

/** Tab `tabId` navigates to `url`, titled `title`, and the worker hears of the update. */
function navigate(tabId: number, url: string, title: string): void {
	const tab = { ...probe.tabs.get(tabId)!, url, title };
	probe.tabs.set(tabId, tab);
	fire("tabsUpdated", tabId, { url, title }, tab);
}

/** Chrome makes tab `tabId` the active tab of its window, and the worker hears of the activation. */
function activate(tabId: number): void {
	const { windowId } = probe.tabs.get(tabId)!;
	for (const tab of probe.tabs.values()) {
		if (tab.windowId === windowId) probe.tabs.set(tab.id, { ...tab, active: tab.id === tabId });
	}
	fire("tabsActivated", { tabId, windowId });
}

/** Chrome closes tab `tabId`, and the worker hears of it. */
function closeTab(tabId: number): void {
	probe.tabs.delete(tabId);
	fire("tabsRemoved", tabId, { windowId: 1, isWindowClosing: false });
}

/**
 * The relay goes away and the host links the next one: link 2 starts, numbered `link` when the host numbers its links,
 * and the worker builds its hello.
 */
function relink(link?: number): void {
	host().hostSays({ t: "unlinked", reason: "omp relay went away" });
	host().hostSays(link === undefined ? { t: "linked" } : { t: "linked", link });
}

/**
 * A side panel that named no window: its requests are served, and the worker asks Chrome nothing about its window's
 * tabs, which would take a call a gate is armed for.
 */
function connectPanel(): FakePort {
	const panel = new FakePort("omp-panel");
	fire("runtimeOnConnect", panel);
	return panel;
}

/** Native port `index`, in the order the worker opened them: 0 is the relay link's, then one per chat. */
function nativePort(index: number): FakeNativePort {
	const port = probe.nativePorts[index];
	if (!port) throw new Error(`the worker opened no native port ${index}`);
	return port;
}

/** `panel` starts a chat session (request `id`): the worker opens the chat's native port, not yet linked. */
async function openChat(panel: FakePort, id: number): Promise<FakeNativePort> {
	const ports = probe.nativePorts.length;
	panel.deliver({ kind: "request", id, request: { op: "rpcOpen", cwd: "/work", title: "chat", tabIds: [] } });
	await settle();
	return nativePort(ports);
}

/**
 * End the chat session on `port`: its host reports omp started, then exited. The start lets the session set its
 * heartbeat and clears its start deadline, and the exit clears the heartbeat, so the probe process can end.
 */
async function endChat(port: FakeNativePort): Promise<void> {
	port.hostSays({ t: "ready", pid: 1 });
	await settle();
	port.hostSays({ t: "exit", code: 0, stderr: "" });
	await settle();
}

/** The relay answers each panel call the worker posted so far with one collab host. */
function answerCalls(): void {
	for (const call of probe.sent.filter(frame => frame.t === "call")) {
		relaySays({ t: "callResult", id: call.id, ok: true, result: [{ instanceId: "host-1", cwd: "/work" }] });
	}
}

await settle();
const report: Record<string, unknown> = {};
/** The row's cell, for a scenario that holds several. */
const cell = Bun.env.PROBE_CELL ?? "";
// Nothing but the link request goes out before a relay listens.
report.postedBeforeLinked = [...host().posted];
// The live-link scenarios' tabs are open before link 1's hello reads them.
if (Bun.env.PROBE_SCENARIO === "b2" || Bun.env.PROBE_SCENARIO === "b3") openTabs();
host().hostSays(Bun.env.PROBE_LINK_TAG === "1" ? { t: "linked", link: 1 } : { t: "linked" });
await settle();

switch (Bun.env.PROBE_SCENARIO) {
	case "panel": {
		const port = new FakePort("omp-panel");
		fire("runtimeOnConnect", port);
		port.deliver({ kind: "hello", windowId: 1 });
		port.deliver({ kind: "request", id: 1, request: { op: "collabHosts" } });
		await settle();
		const call = probe.sent.find(frame => frame.t === "call");
		relaySays({
			t: "callResult",
			id: call?.id,
			ok: true,
			result: [{ instanceId: "host-1", cwd: "/work" }],
		});
		// An answer for an id nobody asked about is dropped.
		relaySays({ t: "callResult", id: 999, ok: true, result: [] });
		port.deliver({ kind: "request", id: 2, request: { op: "collabLink", instanceId: "host-1" } });
		probe.tabs.set(5, {
			id: 5,
			windowId: 1,
			url: "https://example.com/a",
			title: "A",
			active: true,
			pinned: false,
			groupId: -1,
			width: 1280,
			height: 800,
		});
		probe.zoom = 1.25;
		port.deliver({ kind: "request", id: 3, request: { op: "tabContext", tabId: 5 } });
		await settleUntil(() => answered(port, 3), "the panel's tabContext answer");
		// The relay goes away with the collabLink call unanswered.
		host().hostSays({ t: "unlinked", reason: "omp relay went away" });
		await settle();
		report.panelReceived = port.received;
		break;
	}
	case "overlay": {
		relaySays({ t: "rpc", id: 1, op: "overlay", tabId: 5, action: "mount" });
		await settle();
		relaySays({ t: "input", tabId: 5, input: { kind: "move", x: 10, y: 20 } });
		// Input for a tab the relay never mounted is not drawn.
		relaySays({ t: "input", tabId: 6, input: { kind: "move", x: 1, y: 2 } });
		relaySays({ t: "rpc", id: 2, op: "overlay", tabId: 6, action: "hide" });
		await settle();
		report.tabMessages = probe.tabMessages;
		report.injected = probe.injected;
		break;
	}
	case "epoch": {
		relaySays({ t: "rpc", id: 1, op: "nameDownloads", active: false });
		// The relay goes away and the next one links before the RPC settles: its answer must not reach the new relay.
		host().hostSays({ t: "unlinked", reason: "omp relay went away" });
		host().hostSays({ t: "linked" });
		await settle();
		relaySays({ t: "rpc", id: 2, op: "nameDownloads", active: false });
		await settle();
		break;
	}
	case "chunk": {
		const line = JSON.stringify({ t: "rpc", id: 1, op: "nameDownloads", active: false });
		const third = Math.ceil(line.length / 3);
		host().hostSays({ t: "chunk", id: 9, index: 0, last: false, data: line.slice(0, third) });
		// A whole line between the pieces is its own message.
		relaySays({ t: "rpc", id: 2, op: "nameDownloads", active: false });
		host().hostSays({ t: "chunk", id: 9, index: 1, last: false, data: line.slice(third, 2 * third) });
		host().hostSays({ t: "chunk", id: 9, index: 2, last: true, data: line.slice(2 * third) });
		await settle();
		break;
	}
	case "reconnect": {
		const timers = holdReconnects();
		const panel = await openPanel();
		// The host exits six times in a row without linking, then links once and exits again.
		for (let exit = 0; exit < 7; exit++) {
			if (exit === 6) {
				host().hostSays({ t: "linked" });
				await settle();
			}
			host().hostExits();
			await settle();
			if (exit < 6) timers.at(-1)?.run();
		}
		// The keepalive alarm reconnects at once, without waiting out the backoff.
		const portsBeforeAlarm = probe.nativePorts.length;
		fire("alarm", { name: "omp-relay-keepalive" });
		await settle();
		report.reconnectDelays = timers.map(timer => timer.delay);
		report.portsBeforeAlarm = portsBeforeAlarm;
		report.panelReceived = panel.received;
		break;
	}
	case "refused": {
		const timers = holdReconnects();
		const panel = await openPanel();
		// A linked host exits (Chrome's reason is no refusal), then the browser refuses to start it twice, then a host
		// links.
		host().hostExits("Native host has exited.");
		await settle();
		for (let refusal = 0; refusal < 2; refusal++) {
			timers.at(-1)?.run();
			host().hostExits("Access to the native messaging host was disabled by the system administrator.");
			await settle();
		}
		timers.at(-1)?.run();
		host().hostSays({ t: "linked" });
		await settle();
		report.panelReceived = panel.received;
		break;
	}
	case "r01": {
		// Tab 5 closes after link 2's hello read the tabs and before the hello goes out.
		openTabs();
		probe.arm("getTargets");
		relink();
		await settle();
		fire("tabsRemoved", 5, { windowId: 1, isWindowClosing: false });
		probe.tabs.delete(5);
		probe.release("getTargets", []);
		await settle();
		break;
	}
	case "r11": {
		// Tab 5 logs, then closes, while link 2's hello waits for its tab read, which then omits the tab.
		const line = "logged before the page closed";
		openTabs();
		probe.arm("tabsQuery");
		relink();
		await settle();
		fire("debuggerOnEvent", { tabId: 5 }, "Runtime.consoleAPICalled", { args: [{ value: line }] });
		fire("tabsRemoved", 5, { windowId: 1, isWindowClosing: false });
		probe.tabs.delete(5);
		probe.release("tabsQuery");
		await settle();
		break;
	}
	case "b5": {
		// A frame of tab 5 logs, then Chrome ends the tab's attachment, while link 2's hello waits for its tab read and
		// its targets, which then show the tab unattached.
		const line = "frame logged before the parent detached";
		openTabs();
		probe.arm("tabsQuery");
		probe.arm("getTargets");
		relink();
		await settle();
		fire("debuggerOnEvent", { tabId: 5, sessionId: "child-1" }, "Runtime.consoleAPICalled", {
			args: [{ value: line }],
		});
		// The worker reports the detach once its `tabs.get` answers.
		fire("debuggerOnDetach", { tabId: 5 }, "target_closed");
		await settle();
		probe.release("tabsQuery");
		await settle();
		probe.release("getTargets", []);
		await settle();
		break;
	}
	case "r03": {
		// Tab 5 is activated before link 2's hello reads the tabs; Chrome answers the activation after tab 5 navigated.
		openTabs();
		probe.arm("tabsQuery");
		relink(2);
		await settle();
		probe.arm("tabsGet");
		activate(5);
		probe.release("tabsQuery");
		await settle();
		const atActivation = probe.tabs.get(5);
		navigate(5, "https://example.com/login?who=after", "Login after");
		probe.release("tabsGet", atActivation);
		await settle();
		break;
	}
	case "b1": {
		// Link 2's hello read the tabs and waits for the targets; tab 5 is activated and closes before Chrome answers.
		openTabs();
		probe.arm("getTargets");
		relink(2);
		await settle();
		probe.arm("tabsGet");
		activate(5);
		const atActivation = probe.tabs.get(5);
		closeTab(5);
		probe.release("tabsGet", atActivation);
		await settle();
		probe.release("getTargets");
		await settle();
		break;
	}
	case "b2": {
		// On the live link 1, tab 5 is activated and navigates before Chrome answers the activation.
		probe.arm("tabsGet");
		activate(5);
		const atActivation = probe.tabs.get(5);
		navigate(5, "https://example.com/login?who=live", "Login live");
		probe.release("tabsGet", atActivation);
		await settle();
		break;
	}
	case "b3": {
		// On the live link 1, tab 4 and then tab 5 are activated in window 1; Chrome answers 4's activation last.
		probe.arm("tabsGet");
		activate(4);
		const atActivation = probe.tabs.get(4);
		activate(5);
		await settle();
		probe.release("tabsGet", atActivation);
		await settle();
		break;
	}
	case "chatJoin": {
		// A chat's host links it; tab 5 updates before the chat's hello reads the tabs, and tab 9 opens after.
		openTabs();
		const chat = await openChat(connectPanel(), 1);
		probe.arm("tabsQuery");
		probe.arm("getTargets");
		chat.hostSays({ t: "linked", link: 1 });
		await settle();
		navigate(5, "https://example.com/second?before", "Second before");
		probe.release("tabsQuery");
		await settle();
		openTab(pageTab(9, "ninth", "Ninth"));
		probe.release("getTargets");
		await settle();
		await endChat(chat);
		break;
	}
	case "count": {
		// Link 1 sends tab events; on link 2, tab 5 updates before Chrome answers the tab read, and tab 9 opens after.
		openTabs();
		navigate(4, "https://example.com/first?again", "First again");
		openTab(pageTab(6, "sixth", "Sixth"));
		probe.arm("tabsQuery");
		probe.arm("getTargets");
		relink(2);
		await settle();
		navigate(5, "https://example.com/second?before", "Second before");
		if (cell === "X-R02") {
			// Before the read, tab 7 navigates to /first and closes, so the read lacks it.
			const seventh = pageTab(7, "first", "First");
			fire("tabsUpdated", 7, { url: seventh.url }, seventh);
			fire("tabsRemoved", 7, { windowId: 1, isWindowClosing: false });
		} else if (cell !== "count") {
			throw new Error(`no count cell ${cell}`);
		}
		probe.release("tabsQuery");
		await settle();
		openTab(pageTab(9, "ninth", "Ninth"));
		probe.release("getTargets");
		await settle();
		break;
	}
	case "tags": {
		// Each link carries a tab event, a debugger event and a download.
		const events = (download: number): void => {
			openTab(pageTab(5, "fifth", "Fifth"));
			fire("debuggerOnEvent", { tabId: 5 }, "Page.loadEventFired", {});
			const url = "https://example.com/report.pdf";
			fire("downloadsOnCreated", { id: download, url, finalUrl: url, state: "in_progress" });
		};
		events(7);
		relink(2);
		await settle();
		events(8);
		await settle();
		break;
	}
	case "untagged": {
		// An older host: neither the relay link's `linked` nor the chat's carries a number.
		openTabs();
		probe.arm("tabsQuery");
		relink();
		await settle();
		navigate(5, "https://example.com/second?before", "Second before");
		probe.release("tabsQuery");
		await settle();
		const chat = await openChat(connectPanel(), 1);
		chat.hostSays({ t: "linked" });
		await settle();
		await endChat(chat);
		break;
	}
	case "readMoment": {
		// Tab 5 is activated; a chat links and reads the tabs before Chrome answers the activation.
		openTabs();
		const panel = connectPanel();
		probe.arm("tabsGet");
		activate(5);
		const chat = await openChat(panel, 1);
		chat.hostSays({ t: "linked", link: 1 });
		await settle();
		probe.release("tabsGet", probe.tabs.get(5));
		await settle();
		await endChat(chat);
		break;
	}
	case "call": {
		// A panel asks the relay for its collab hosts while link 2's hello waits for its tab read (`held`), or after the
		// hello went out (`posted`); then the cell's event happens.
		const panel = connectPanel();
		probe.arm("tabsQuery");
		relink(2);
		await settle();
		if (cell.startsWith("posted")) {
			probe.release("tabsQuery");
			await settle();
		}
		panel.deliver({ kind: "request", id: 1, request: { op: "collabHosts" } });
		await settle();
		switch (cell) {
			case "held-hello":
				probe.release("tabsQuery");
				await settle();
				answerCalls();
				break;
			case "held-unlinked":
				host().hostSays({ t: "unlinked", reason: "omp relay went away" });
				await settle();
				probe.release("tabsQuery");
				break;
			case "held-timeout":
				probe.advance(15_000);
				break;
			case "held-expired":
				probe.advance(15_000);
				await settle();
				probe.release("tabsQuery");
				break;
			case "posted-result":
				answerCalls();
				break;
			case "posted-timeout":
				probe.advance(15_000);
				await settle();
				// The relay answers after the call timed out.
				answerCalls();
				break;
			default:
				throw new Error(`no call cell ${cell}`);
		}
		await settle();
		report.panelReceived = panel.received;
		break;
	}
	case "busy": {
		// A panel conversation starts working in tab 4 while link 2's hello waits for its tab read.
		const panel = connectPanel();
		probe.arm("tabsQuery");
		relink(2);
		await settle();
		panel.deliver({
			kind: "request",
			id: 1,
			request: { op: "setActivity", tabId: 4, activity: { state: "working", session: "chat", canStop: true } },
		});
		await settle();
		probe.release("tabsQuery");
		await settle();
		break;
	}
	case "b8ext": {
		if (cell === "orphan") {
			// Tabs 6 and 5 hold attachments link 1 left. Chrome ends 5's while link 2's hello checks that 6's is this
			// extension's; the hello checks the targets in order (debugger-ownership.ts), so the held check is 6's.
			probe.targets = [
				{ tabId: 6, attached: true },
				{ tabId: 5, attached: true },
			];
			probe.chromeAttached.add(6);
			probe.chromeAttached.add(5);
			probe.arm("sendCommand");
			relink();
			await settle();
			fire("debuggerOnDetach", { tabId: 5 }, "target_closed");
			probe.chromeAttached.delete(5);
			await settle();
			probe.release("sendCommand");
			await settle();
			report.attachCallsBefore = probe.calls.attach;
			relaySays({ t: "rpc", id: 1, op: "attach", tabId: 5 });
			await settle();
			relaySays({ t: "rpc", id: 2, op: "send", tabId: 5, method: "Runtime.evaluate", params: { expression: "1" } });
			await settle();
			break;
		}
		// The user cancels the debugging of tab 5 while the relay's attach of it waits for Chrome's answer.
		probe.arm("attach");
		relaySays({ t: "rpc", id: 1, op: "attach", tabId: 5 });
		await settle();
		fire("debuggerOnDetach", { tabId: 5 }, "canceled_by_user");
		await settle();
		// The attach succeeds; Chrome then holds no attachment of tab 5 ("ended"), or still holds one ("live").
		if (cell === "live") probe.chromeAttached.add(5);
		else if (cell !== "ended") throw new Error(`no b8ext cell ${cell}`);
		probe.release("attach", null);
		await settle();
		relaySays({ t: "rpc", id: 2, op: "attach", tabId: 5 });
		await settle();
		relaySays({ t: "rpc", id: 3, op: "send", tabId: 5, method: "Runtime.evaluate", params: { expression: "1" } });
		await settle();
		break;
	}
	case "b8guard": {
		// Chrome's answer to the relay's attach of tab 5 (rpc 2) by cell; where it attaches, a command follows (rpc 3).
		switch (cell) {
			case "adopt":
				// This extension holds tab 5 already, so Chrome refuses the attach as already attached.
				probe.chromeAttached.add(5);
				break;
			case "R06 retry":
				// Link 1's attach is cut off: Chrome attached, but answers after link 2's hello read the targets.
				probe.arm("attach");
				relaySays({ t: "rpc", id: 1, op: "attach", tabId: 5 });
				await settle();
				probe.chromeAttached.add(5);
				probe.targets = [{ tabId: 5, attached: true }];
				relink();
				await settle();
				probe.release("attach", null);
				await settle();
				break;
			case "R08":
				probe.attachRefusals.push("Cannot attach to this target.");
				break;
			case "R07":
				probe.attachRefusals.push("Cannot access a chrome-extension:// URL of different extension");
				break;
			default:
				throw new Error(`no b8guard cell ${cell}`);
		}
		relaySays({ t: "rpc", id: 2, op: "attach", tabId: 5 });
		await settle();
		if (cell === "adopt" || cell === "R06 retry") {
			relaySays({ t: "rpc", id: 3, op: "send", tabId: 5, method: "Runtime.evaluate", params: { expression: "1" } });
			await settle();
		}
		break;
	}
	default: {
		fire("tabsCreated", { id: 5, url: "https://example.com/", title: "Example", active: true });
		fire("debuggerOnEvent", { tabId: 5 }, "Page.loadEventFired", {});
		if (Bun.env.PROBE_DOWNLOAD_EVENTS === "1") {
			// The relay asks about the site's automatic-downloads setting, which this browser has no API for.
			relaySays({ t: "rpc", id: 1, op: "allowDownloads", url: "https://example.com/report" });
			// A driven tab's page reports a download; Chrome then creates its item and later finishes it.
			fire("debuggerOnEvent", { tabId: 5 }, "Page.downloadWillBegin", {
				guid: "g",
				url: "https://example.com/report.pdf",
			});
			const item = {
				id: 7,
				url: "https://example.com/report.pdf",
				finalUrl: "https://example.com/report.pdf",
				referrer: "https://example.com/",
				filename: "",
				mime: "application/pdf",
				totalBytes: 4,
				fileSize: -1,
				bytesReceived: 0,
				state: "in_progress",
				danger: "safe",
				startTime: "2026-12-03T10:00:00.000Z",
				exists: true,
			};
			fire("downloadsOnCreated", item);
			// Nobody names downloads: Chrome's filename choice is never held.
			const suggested: unknown[] = [];
			const held = probe.listeners.downloadsOnDeterminingFilename?.map(listener =>
				(listener as (...values: unknown[]) => unknown)(
					{ ...item, filename: "/tmp/report.pdf" },
					(suggestion?: unknown) => suggested.push(suggestion ?? null),
				),
			);
			report.filenameHeld = held;
			report.filenameSuggested = suggested;
			probe.searchResult = [
				{ ...item, filename: "/tmp/report.pdf", state: "complete", fileSize: 4, bytesReceived: 4 },
			];
			fire("downloadsOnChanged", { id: 7, state: { previous: "in_progress", current: "complete" } });
			// Byte progress alone is no news.
			fire("downloadsOnChanged", { id: 7, exists: { previous: true, current: false } });
			await settle();
		}
	}
}

console.log(
	JSON.stringify({
		linkRequests: probe.nativePorts.map(port => ({ host: port.host, first: port.posted[0] })),
		ports: probe.nativePorts.map(port => ({ host: port.host, posted: port.posted })),
		sent: probe.sent,
		wire: probe.wire,
		calls: probe.calls,
		searchCalls: probe.searchCalls,
		...report,
	}),
);
