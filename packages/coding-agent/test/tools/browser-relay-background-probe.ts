/**
 * Probe entry for browser-relay-background-bootstrap.test.ts, run in a fresh process per scenario (a failed top-level
 * evaluation stays cached in a module registry, and the worker keeps module state). It loads the stubs, then the
 * worker, links the native port it opened, runs one scenario through the worker's own listeners, and prints what the
 * host, the relay, the panel and the tabs saw. Scenario from the environment: `PROBE_DOWNLOADS`, `PROBE_DOWNLOAD_EVENTS`,
 * `PROBE_SCENARIO` (`panel`, `overlay`, `epoch`, `chunk`, `reconnect`, `refused`).
 */
import { FakePort, probe, sessionArea } from "./browser-relay-background-stubs";

/**
 * The worker, loaded after the stubs. A non-literal specifier keeps it out of this package's type program: it is
 * typed against Chrome's and the DOM's types in `browser-relay`'s own.
 */
const WORKER: string = "../../../browser-relay/extension/background";
if (Bun.env.PROBE_SESSION) await sessionArea.set(JSON.parse(Bun.env.PROBE_SESSION));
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

await settle();
const report: Record<string, unknown> = {};
// Nothing but the link request goes out before a relay listens.
const waking = Bun.env.PROBE_SCENARIO === "wakeOnComplete";
if (!waking) {
	report.postedBeforeLinked = [...host().posted];
	host().hostSays({ t: "linked" });
	await settle();
}
switch (Bun.env.PROBE_SCENARIO) {
	case "resume": {
		const url = "https://example.com/viewer.pdf";
		const item = {
			id: 8,
			url,
			finalUrl: url,
			byExtensionId: "a".repeat(32),
			state: "in_progress",
			referrer: "",
			filename: "",
			mime: "application/pdf",
			totalBytes: 4,
			fileSize: -1,
			bytesReceived: 0,
			danger: "safe",
			startTime: "2026-12-03T10:00:00.000Z",
		};
		probe.createDownload = () => {
			fire("downloadsOnCreated", item);
			fire("downloadsOnDeterminingFilename", { ...item, filename: "/d/original.pdf" }, () => {});
			return item.id;
		};
		relaySays({ t: "rpc", id: 10, op: "download", tabId: 5, url });
		await settleUntil(() => probe.sent.some(x => x.t === "rpcResult" && x.id === 10), "the PDF request");
		const stopped = { ...item, state: "interrupted", error: "NETWORK_FAILED", canResume: true };
		probe.searchResult = [stopped];
		fire("downloadsOnChanged", { id: 8, state: { previous: "in_progress", current: "interrupted" } });
		await settle();
		const slow = Promise.withResolvers<unknown[]>();
		probe.searchResult = slow.promise;
		fire("downloadsOnChanged", { id: 8, state: { previous: "interrupted", current: "in_progress" } });
		await settle();
		const done = { ...item, state: "complete", filename: "/d/final.pdf", bytesReceived: 4, fileSize: 4 };
		probe.searchResult = [done];
		fire("downloadsOnChanged", { id: 8, state: { previous: "in_progress", current: "complete" } });
		await settle();
		slow.resolve([item]);
		await settle();
		// Forget pending lookups on erase. A different ID can complete while this search is pending.
		const erased = Promise.withResolvers<unknown[]>();
		probe.searchResult = erased.promise;
		fire("downloadsOnChanged", { id: 10, state: { current: "complete" } });
		fire("downloadsOnErased", 10);
		const pageFile = { ...done, byExtensionId: undefined };
		probe.searchResult = [{ ...pageFile, id: 11 }];
		fire("downloadsOnChanged", { id: 11, state: { current: "complete" } });
		await settle();
		report.independent = probe.sent.some(x => x.t === "download" && (x.download as { id: number }).id === 11);
		erased.resolve([{ ...pageFile, id: 10 }]);
		await settle();
		// Both searches can see the same interruption of the most recent attempt.
		const late = Promise.withResolvers<unknown[]>();
		probe.searchResult = late.promise;
		const restart = { id: 12, state: { previous: "interrupted", current: "in_progress" } };
		fire("downloadsOnChanged", restart);
		const latest = { ...stopped, id: 12, byExtensionId: undefined, bytesReceived: 3 };
		probe.searchResult = [latest];
		fire("downloadsOnChanged", restart);
		late.resolve([latest]);
		await settle();
		// Chrome's own extension exports must still stay out of the tab's downloads.
		probe.searchResult = [{ ...done, id: 9 }];
		fire("downloadsOnChanged", { id: 9, state: { current: "complete" } });
		await settle();
		break;
	}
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
	default: {
		fire("tabsCreated", { id: 5, url: "https://example.com/", title: "Example", active: true });
		fire("debuggerOnEvent", { tabId: 5 }, "Page.loadEventFired", {});
		if (Bun.env.PROBE_DOWNLOAD_EVENTS === "1") {
			// The relay asks about the site's automatic-downloads setting, which this browser has no API for.
			relaySays({ t: "rpc", id: 1, op: "allowDownloads", url: "https://example.com/report" });
			// Only the original scenario has a page report. Recovery must rely on the relay's saved owner.
			if (!Bun.env.PROBE_SCENARIO)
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
			if (waking || Bun.env.PROBE_SCENARIO === "afterRestart" || Bun.env.PROBE_SCENARIO === "retryStorage") {
				if (Bun.env.PROBE_SCENARIO === "retryStorage") sessionArea.failNextRead();
				probe.searchResult = [
					{ ...item, state: "complete", filename: "/tmp/report.pdf", fileSize: 4, bytesReceived: 4 },
				];
				fire("downloadsOnChanged", { id: 7, state: { previous: "in_progress", current: "complete" } });
				await settle();
				if (waking) {
					report.postedBeforeLinked = [...host().posted];
					host().hostSays({ t: "linked" });
					await settle();
				}
				break;
			}
			fire("downloadsOnCreated", item);
			if (Bun.env.PROBE_SCENARIO === "beforeRestart") {
				await settle();
				relaySays({ t: "rpc", id: 2, op: "rememberDownloadOwner", downloadId: 7, tabId: 5 });
				await settle();
				probe.searchResult = [{ ...item, state: "interrupted", canResume: true, error: "NETWORK_FAILED" }];
				fire("downloadsOnChanged", { id: 7, state: { previous: "in_progress", current: "interrupted" } });
				await settle();
				probe.searchResult = [item];
				fire("downloadsOnChanged", { id: 7, state: { previous: "interrupted", current: "in_progress" } });
				await settle();
				report.session = await sessionArea.get();
				break;
			}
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
		sent: probe.sent,
		searchCalls: probe.searchCalls,
		...report,
	}),
);
