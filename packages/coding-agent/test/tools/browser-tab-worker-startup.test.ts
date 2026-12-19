import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";

// Browser globals read inside page.evaluate callbacks; absent from bun-types.
declare const devicePixelRatio: number;
declare const window: { open(url: string, target: string, features: string): unknown };

import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as attach from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import * as launch from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import {
	acquireBrowser,
	type BrowserHandle,
	holdBrowser,
	type PuppeteerBrowserHandle,
	releaseBrowser,
} from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { waitForDetached } from "@oh-my-pi/pi-coding-agent/tools/browser/selector-wait";
import type { ReadyInfo, WorkerInbound, WorkerOutbound } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import {
	acquireTab,
	freezeTabsForOwner,
	getTab,
	initializeTabWorkerForTest,
	releaseTab,
	runInTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { errorMessage } from "@oh-my-pi/pi-utils";
import type { Browser, CDPSession } from "puppeteer-core";
import { chromiumAvailable, visibleBrowserAvailable } from "./chromium-probe";

setDefaultTimeout(45_000);

const CHROMIUM_AVAILABLE = await chromiumAvailable();
// Headful launches additionally need a display, and must never open a desktop window during ordinary runs:
// the manual viewport smoke test runs only with OMP_TEST_VISIBLE_BROWSER=1.
const VISIBLE_BROWSER_AVAILABLE = process.env.OMP_TEST_VISIBLE_BROWSER === "1" && (await visibleBrowserAvailable());

// One headless Chromium for the file: every test opens and closes its own tabs, and none changes the browser in a
// way another test reads.
let sharedHeadless: PuppeteerBrowserHandle | undefined;

// When the shared browser is lost, later scenarios get a replaced browser, and no error carries how the first one
// ended. So for each browser it acquires, the fixture keeps what it can observe of that browser's end, and writes
// it to the test log once that browser is lost. It attributes no cause: a recorded call shows only that it was
// made, so its outcome is recorded with it.
const LOSS_LINE_PREFIX = "OMP_BROWSER_LOSS ";
const STDERR_TAIL_BYTES = 4_096;
const EXIT_SETTLE_MS = 2_000;
const CALL_STACK_FRAMES = 6;

type JsonScalar = string | number | boolean | null;
type CallArgs = Record<string, JsonScalar>;
/** Calls that can end the process, calls that ask whether it exists, and calls that dispose of the browser. */
type CallKind = "termination" | "existence" | "disposal";

interface ObservedCall {
	kind: CallKind;
	operation: string;
	at: string;
	args: CallArgs;
	stack: string[];
	/** Null until the call returns or throws, or until its promise settles. */
	outcome: { returned: JsonScalar } | { threw: string } | null;
}

/** What the fixture observed of one browser it acquired: a record not seen yet is null, and a list is empty. */
interface WatchedBrowser {
	/** 1 for the browser of `beforeAll`, then one more for each replacement. */
	ordinal: number;
	pid: number | null;
	exit: { code: number | null; signal: string | null; at: string } | null;
	closeAt: string | null;
	disconnectedAt: string | null;
	refCountAtDisconnect: number | null;
	stderrTail: Buffer | null;
	calls: ObservedCall[];
	events: Array<"disconnected" | "exit" | "close">;
	linesWritten: number;
	cancelExitTimer?: () => void;
}

const watchedByBrowser = new Map<Browser, WatchedBrowser>();
const watchedByPid = new Map<number, WatchedBrowser>();
const lossRestores: Array<() => void> = [];
let lossTeardownStarted = false;

/** Spies that pass every call through, and record the calls on a watched browser's process or Browser. */
function installLossSpies(): void {
	const { gracefulKillTreeOnce, killTreeOnce } = attach;
	const { closeLaunchedBrowser } = launch;
	const processKill = process.kill.bind(process);
	const spies = [
		spyOn(attach, "killTreeOnce").mockImplementation(pid => {
			const watched = watchedByPid.get(pid);
			if (!watched) return killTreeOnce(pid);
			const call = recordCall(watched, "termination", "killTreeOnce", { pid });
			return settleAsync(call, () => killTreeOnce(pid));
		}),
		spyOn(attach, "gracefulKillTreeOnce").mockImplementation((...args) => {
			const [pid, gracePeriodMs] = args;
			const watched = watchedByPid.get(pid);
			if (!watched) return gracefulKillTreeOnce(...args);
			const recorded = { pid, gracePeriodMs: gracePeriodMs ?? null };
			const call = recordCall(watched, "termination", "gracefulKillTreeOnce", recorded);
			return settleAsync(call, () => gracefulKillTreeOnce(...args));
		}),
		spyOn(process, "kill").mockImplementation((...args) => {
			const [pid, signal] = args;
			const watched = watchedByPid.get(Math.abs(pid));
			if (!watched) return processKill(...args);
			// Signal 0 sends nothing: it asks whether the process exists.
			const kind = signal === 0 ? "existence" : "termination";
			const call = recordCall(watched, kind, "process.kill", { pid, signal: signal ?? null });
			return settleSync(call, () => processKill(...args));
		}),
		spyOn(launch, "closeLaunchedBrowser").mockImplementation(options => {
			const watched = watchedByBrowser.get(options.browser);
			if (!watched) return closeLaunchedBrowser(options);
			// The Browser is no JSON value: its pid stands for it.
			const recorded = { pid: watched.pid, userDataDir: options.userDataDir ?? null };
			const call = recordCall(watched, "disposal", "closeLaunchedBrowser", recorded);
			return settleAsync(call, () => closeLaunchedBrowser(options));
		}),
	];
	for (const spy of spies) lossRestores.push(() => spy.mockRestore());
}

/** Starts keeping the records of a browser the fixture acquired. */
function watchForLoss(handle: PuppeteerBrowserHandle): void {
	const { browser } = handle;
	if (watchedByBrowser.has(browser)) return;
	const child = browser.process();
	const watched: WatchedBrowser = {
		ordinal: watchedByBrowser.size + 1,
		pid: child?.pid ?? null,
		exit: null,
		closeAt: null,
		disconnectedAt: null,
		refCountAtDisconnect: null,
		stderrTail: null,
		calls: [],
		events: [],
		linesWritten: 0,
	};
	watchedByBrowser.set(browser, watched);
	if (watched.pid !== null) watchedByPid.set(watched.pid, watched);
	browser.on("disconnected", () => {
		watched.events.push("disconnected");
		watched.disconnectedAt = new Date().toISOString();
		// The count only: it records no disposal or kill.
		watched.refCountAtDisconnect = handle.refCount;
		if (!lossTeardownStarted) writeLossLine(watched, 1, "disconnected");
	});
	const close = browser.close.bind(browser);
	wrapOwn(browser, "close", () => {
		const call = recordCall(watched, "disposal", "browser.close", {});
		return settleAsync(call, close);
	});
	const disconnect = browser.disconnect.bind(browser);
	wrapOwn(browser, "disconnect", () => {
		const call = recordCall(watched, "disposal", "browser.disconnect", {});
		return settleAsync(call, disconnect);
	});
	if (!child) return;
	child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
		watched.events.push("exit");
		watched.exit = { code, signal, at: new Date().toISOString() };
		if (lossTeardownStarted) return;
		writeLossLine(watched, 1, "exit");
		if (watched.linesWritten === 2) return;
		// Real time, as this times a real Chromium's end; nothing waits on the timer, and line 2 cancels it.
		const timer = setTimeout(() => writeLossLine(watched, 2, `${EXIT_SETTLE_MS} ms after exit`), EXIT_SETTLE_MS);
		watched.cancelExitTimer = () => clearTimeout(timer);
	});
	child.on("close", () => {
		watched.events.push("close");
		watched.closeAt = new Date().toISOString();
		if (!lossTeardownStarted) writeLossLine(watched, 2, "close");
	});
	// Puppeteer's launcher pipes this stream and reads it too, and one more listener changes nothing for it.
	// Bytes that Chromium wrote before this listener attached are not in the tail.
	child.stderr?.on("data", (chunk: Buffer | string) => {
		const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		const tail = watched.stderrTail ? Buffer.concat([watched.stderrTail, bytes]) : bytes;
		watched.stderrTail = tail.subarray(Math.max(0, tail.length - STDERR_TAIL_BYTES));
	});
	const kill = child.kill.bind(child);
	wrapOwn(child, "kill", (...args) => {
		const recorded = { pid: watched.pid, signal: args[0] ?? null };
		const call = recordCall(watched, "termination", "childProcess.kill", recorded);
		return settleSync(call, () => kill(...args));
	});
}

/** Replaces an instance's method with an own property; teardown puts back what was there. */
function wrapOwn<T extends object, K extends keyof T>(target: T, name: K, replacement: T[K]): void {
	const own = Object.getOwnPropertyDescriptor(target, name);
	target[name] = replacement;
	lossRestores.push(() => {
		if (own) Object.defineProperty(target, name, own);
		else Reflect.deleteProperty(target, name);
	});
}

/** Records a call on a watched browser as it starts, with the first frames of its caller's stack. */
function recordCall(watched: WatchedBrowser, kind: CallKind, operation: string, args: CallArgs): ObservedCall {
	const frames = (new Error().stack ?? "").split("\n").slice(1);
	// The recorder's own frames lead the stack: keep the frames from the first one outside this file.
	const first = Math.max(
		0,
		frames.findIndex(frame => !frame.includes(import.meta.path)),
	);
	const call: ObservedCall = {
		kind,
		operation,
		at: new Date().toISOString(),
		args,
		stack: frames.slice(first, first + CALL_STACK_FRAMES).map(frame => frame.trim()),
		outcome: null,
	};
	watched.calls.push(call);
	return call;
}

/** Runs the call, records what it returned or threw, and returns or throws that same value. */
function settleSync<T>(call: ObservedCall, run: () => T): T {
	try {
		const value = run();
		call.outcome = { returned: jsonScalar(value) };
		return value;
	} catch (error) {
		call.outcome = { threw: errorMessage(error) };
		throw error;
	}
}

/** Runs the call, records what its promise resolved to or rejected with, and resolves or rejects with that. */
async function settleAsync<T>(call: ObservedCall, run: () => Promise<T>): Promise<T> {
	try {
		const value = await run();
		call.outcome = { returned: jsonScalar(value) };
		return value;
	} catch (error) {
		call.outcome = { threw: errorMessage(error) };
		throw error;
	}
}

/** The value itself when JSON carries it as it is, else the name of its type. */
function jsonScalar(value: unknown): JsonScalar {
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	return typeof value === "number" && Number.isFinite(value) ? value : typeof value;
}

/** Writes line 1 of a browser's loss, or line 2 once line 1 is out; no line is written twice. */
function writeLossLine(watched: WatchedBrowser, line: 1 | 2, reason: string): void {
	if (watched.linesWritten !== line - 1) return;
	watched.linesWritten = line;
	if (line === 2) watched.cancelExitTimer?.();
	const record = {
		line,
		reason,
		events: watched.events,
		browser: watched.ordinal,
		pid: watched.pid,
		exit: watched.exit,
		closeAt: watched.closeAt,
		disconnectedAt: watched.disconnectedAt,
		refCountAtDisconnect: watched.refCountAtDisconnect,
		stderrTail: watched.stderrTail?.toString("utf8") ?? null,
		calls: watched.calls,
	};
	process.stderr.write(`${LOSS_LINE_PREFIX}${JSON.stringify(record)}\n`);
}

async function acquireSharedHeadless(): Promise<PuppeteerBrowserHandle> {
	const launched = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
	if (!("browser" in launched)) throw new Error("Expected a Puppeteer browser");
	watchForLoss(launched);
	holdBrowser(launched);
	sharedHeadless = launched;
	return launched;
}

beforeAll(async () => {
	if (!CHROMIUM_AVAILABLE) return;
	installLossSpies();
	await acquireSharedHeadless();
});

afterAll(async () => {
	lossTeardownStarted = true;
	for (const watched of watchedByBrowser.values()) writeLossLine(watched, 2, "afterAll");
	try {
		if (sharedHeadless) await releaseBrowser(sharedHeadless, { kill: true });
	} finally {
		for (const restore of lossRestores.splice(0).reverse()) restore();
	}
});

/** The shared browser, replaced if it disconnected: take it only at a scenario's entry, then reuse that handle. */
async function headless(): Promise<PuppeteerBrowserHandle> {
	if (sharedHeadless === undefined) throw new Error("Expected the shared headless browser");
	if (sharedHeadless.browser.connected) return sharedHeadless;
	// One lost shared browser must fail only the scenario that lost it, so later scenarios get a new one.
	await releaseBrowser(sharedHeadless, { kill: true });
	return await acquireSharedHeadless();
}

/** The scenario's own handle, refused once disconnected: a replacement browser would hide the disconnection. */
function requireConnected(handle: PuppeteerBrowserHandle): PuppeteerBrowserHandle {
	if (!handle.browser.connected) throw new Error("The scenario's browser disconnected");
	return handle;
}

const session = {
	cwd: process.cwd(),
	hasUI: false,
	settings: Settings.isolated(),
	getSessionFile: () => null,
} as unknown as ToolSession;

const html = (body: string): string => `data:text/html,${encodeURIComponent(body)}`;

/**
 * Open a headless tab (default page: titled with the tab's name) in `options.browser`, else in the shared browser
 * taken here as the scenario's entry, run `body` with that browser, then kill the tab.
 */
async function withTab(
	options: { url?: string; ownerSessionId?: string; browser?: PuppeteerBrowserHandle },
	body: (name: string, url: string, browser: PuppeteerBrowserHandle) => Promise<void>,
): Promise<void> {
	const name = `tab-${crypto.randomUUID()}`;
	const url = options.url ?? `data:text/html,<title>${name}</title>`;
	try {
		const browser = options.browser ?? (await headless());
		await acquireTab(name, requireConnected(browser), {
			url,
			ownerSessionId: options.ownerSessionId,
			timeoutMs: 30_000,
		});
		await body(name, url, browser);
	} finally {
		await releaseTab(name, { kill: true });
	}
}

/** The load gate and the real server whose responses wait on it. */
interface PopupFixture {
	server: Bun.Server<undefined>;
	loadGate: PromiseWithResolvers<void>;
}

/**
 * Run `setup`, then `body`, against a load gate and a real server whose responses wait on it. Cleanup covers the
 * server from its creation, before anything that can fail, so a failed setup cannot leave it listening. It then
 * releases the gate, stops the server, and only then closes the opener `setup` returned, so a close that hangs
 * cannot hold the listener open.
 */
async function withPopupSetup<Setup extends { opener: { close(): Promise<void> } }>(
	setup: (fixture: PopupFixture) => Promise<Setup>,
	body: (fixture: PopupFixture, prepared: Setup) => Promise<void>,
): Promise<void> {
	const loadGate = Promise.withResolvers<void>();
	let opener: { close(): Promise<void> } | undefined;
	// Whether setup or body threw, kept apart from what it threw: a callback may throw `undefined`.
	let runFailed = false;
	let runError: unknown;
	const server = Bun.serve({
		port: 0,
		fetch: async () => {
			await loadGate.promise;
			return new Response("<title>late-commit</title>", { headers: { "content-type": "text/html" } });
		},
	});
	try {
		const fixture: PopupFixture = { server, loadGate };
		const prepared = await setup(fixture);
		opener = prepared.opener;
		await body(fixture, prepared);
	} catch (error) {
		runFailed = true;
		runError = error;
	}
	let cleanupFailed = false;
	let cleanupError: unknown;
	loadGate.resolve();
	try {
		await server.stop(true);
	} catch (error) {
		cleanupFailed = true;
		cleanupError = error;
	}
	if (opener !== undefined) {
		try {
			await opener.close();
		} catch (error) {
			if (!cleanupFailed) {
				cleanupFailed = true;
				cleanupError = error;
			}
		}
	}
	// A setup or body failure outranks every cleanup failure; the first cleanup failure outranks the rest.
	if (runFailed) throw runError;
	if (cleanupFailed) throw cleanupError;
}

async function run(name: string, code: string, timeoutMs = 10_000): Promise<unknown> {
	return (await runInTab(name, { code, timeoutMs, session })).returnValue;
}

/** The run's rejection as text. */
async function failure(name: string, code: string): Promise<string> {
	return String(await runInTab(name, { code, timeoutMs: 10_000, session }).catch((error: unknown) => error));
}

function workerTab(name: string) {
	const tab = getTab(name);
	if (tab?.backend !== "worker") throw new Error("Expected a worker tab");
	return tab;
}

/** Make `worker.terminate()` run `after` once the real terminate finished. */
function afterTerminate(worker: { terminate(): Promise<void> }, after: () => Promise<void>) {
	const terminate = worker.terminate.bind(worker);
	return spyOn(worker, "terminate").mockImplementation(async () => {
		await terminate();
		await after();
	});
}

/** Use the scenario's handle so a replacement browser cannot hide a disconnection. */
async function liveTargetIds(handle: PuppeteerBrowserHandle): Promise<string[]> {
	const watcher = await requireConnected(handle).browser.target().createCDPSession();
	const { targetInfos } = await watcher.send("Target.getTargets");
	await watcher.detach();
	return targetInfos.map(info => info.targetId);
}

class FakeStartupWorker {
	#errorHandlers = new Set<(error: Error) => void>();
	#messageHandlers = new Set<(msg: WorkerOutbound) => void>();
	readonly sent: WorkerInbound[] = [];
	readonly mode = "worker" as const;

	send(msg: WorkerInbound): void {
		this.sent.push(msg);
	}

	onMessage(handler: (msg: WorkerOutbound) => void): () => void {
		this.#messageHandlers.add(handler);
		return () => this.#messageHandlers.delete(handler);
	}

	onError(handler: (error: Error) => void): () => void {
		this.#errorHandlers.add(handler);
		return () => this.#errorHandlers.delete(handler);
	}

	onExit(): () => void {
		return () => {};
	}

	async terminate(): Promise<void> {}

	emit(msg: WorkerOutbound): void {
		for (const handler of this.#messageHandlers) handler(msg);
	}

	emitError(error: Error): void {
		for (const handler of this.#errorHandlers) handler(error);
	}
}

const initPayload = {
	mode: "headless" as const,
	browserWSEndpoint: "ws://127.0.0.1/devtools/browser/test",
	safeDir: "/tmp/omp-puppeteer",
	uploadDir: "/tmp/omp-uploads-test",
};

describe("browser tab worker startup", () => {
	it("surfaces worker startup errors instead of waiting for the generic init timeout", async () => {
		const worker = new FakeStartupWorker();
		const pending = initializeTabWorkerForTest(worker, initPayload, 1_000);
		worker.emitError(new Error("Cannot find tab-worker-entry.ts"));
		await expect(pending).rejects.toThrow("Tab worker failed during startup: Cannot find tab-worker-entry.ts");
		expect(worker.sent).toEqual([{ type: "init", payload: initPayload }]);
	});

	// The inline transport delivers messages on microtasks, so what follows `setup` can land in the same tick; the
	// single listener spanning both phases must handle it instead of dropping it or reporting the generic timeout.
	it("resolves with ready info when the worker sends setup before ready", async () => {
		const worker = new FakeStartupWorker();
		const info: ReadyInfo = {
			url: "about:blank",
			title: "Test",
			viewport: { width: 1280, height: 720 },
			targetId: "t",
		};
		const pending = initializeTabWorkerForTest(worker, initPayload, 1_000);
		worker.emit({ type: "setup" });
		worker.emit({ type: "ready", info });
		await expect(pending).resolves.toEqual(info);
	});

	it("surfaces a reported init failure that arrives right after setup", async () => {
		const worker = new FakeStartupWorker();
		const pending = initializeTabWorkerForTest(worker, initPayload, 3_000);
		worker.emit({ type: "setup" });
		const error = { name: "Error", message: "connect failed", isToolError: false, isAbort: false };
		worker.emit({ type: "init-failed", error });
		await expect(pending).rejects.toThrow("connect failed");
	});
});

describe.skipIf(!CHROMIUM_AVAILABLE)("OMP-owned browser evaluation", () => {
	it("continues detached polling after a real document context replacement", async () => {
		const page = await requireConnected(await headless()).browser.newPage();
		const queried = Promise.withResolvers<void>();
		const replaced = Promise.withResolvers<void>();
		let first = true;
		try {
			await page.setContent('<button id="present">old document</button>');
			const frame = page.mainFrame();
			const pending = waitForDetached(async () => {
				if (!first) return frame.$("#present");
				first = false;
				const stale = await frame.$("#present");
				if (!stale) throw new Error("Expected an old-document handle");
				queried.resolve();
				await replaced.promise;
				try {
					return (await stale.evaluateHandle(element => element)).asElement();
				} finally {
					await stale.dispose().catch(() => undefined);
				}
			}, new AbortController().signal).then(
				value => ({ value }),
				error => ({ error }),
			);
			await queried.promise;
			await page.goto("data:text/html,new-document");
			replaced.resolve();
			expect(await pending).toEqual({ value: null });
		} finally {
			replaced.resolve();
			await page.close().catch(() => undefined);
		}
	});

	it("accepts selector wait states on tabs and frames, rejects unknown options, and settles across navigation", async () => {
		const fixture =
			'<button id="visible">shown</button><div id="hidden" style="display:none">hidden</div><iframe name="child" srcdoc="<div id=hidden style=display:none>hidden</div><div id=visible>shown</div>"></iframe>';
		await withTab({ url: html(fixture) }, async name => {
			const code = `
				const timesOut = wait => wait.then(() => false, e => e.message.includes("timed out"));
				const refOf = async target => (await target.ariaSnapshot("#visible")).match(/ref=(e[0-9]+)/)[1];
				const style = (target, js) => target.evaluate("document.querySelector('#visible')" + js);
				const handles = [];
				const kept = async wait => { const handle = await wait; handles.push(handle); return !!handle; };
				const rejected = await Promise.all([{state:"gone"}, {visble:true}, {visible:"true"}, {hidden:1}, {timeout:"250"},
					{visible:true, hidden:true}].map(opts => tab.waitForSelector("#visible", opts).then(() => "accepted", e => e.message)));
				const frame = await tab.frame("child");
				// A frame wait whose catch is attached only after the real Chromium timeout fired still settles in the run.
				const delayedCatch = frame.waitForSelector("#missing", {timeout:50});
				await wait(150);
				const nulls = [
					await tab.waitForSelector("#removed", {state:"hidden"}),
					await tab.waitForSelector("#removed", {state:"detached"}),
					await tab.waitForSelector("#removed", {hidden:true}),
				];
				const truthy = [
					await kept(tab.waitForSelector("#hidden", {state:"hidden"})),
					await kept(tab.waitForSelector("#hidden", {state:"attached"})),
					await kept(tab.waitForSelector("#visible", {state:"visible", timeout:Infinity})),
					await kept(tab.waitForSelector("#visible", {visible:true})),
					await frame.waitForSelector("#removed", {state:"hidden"}),
					await frame.waitForSelector("#removed", {state:"detached"}),
					await frame.waitForSelector("#hidden", {state:"attached", timeout:Infinity}),
					await timesOut(tab.waitForSelector("#hidden", {state:"detached", timeout:50})),
				];
				const frameRef = await refOf(frame);
				truthy.push(
					await timesOut(frame.waitForSelector(frameRef, {state:"detached", timeout:50})),
					await frame.waitForSelector(frameRef, {state:"visible"}),
				);
				await style(frame, ".style.display = 'none'");
				truthy.push(
					await frame.waitForSelector(frameRef, {state:"hidden"}),
					await timesOut(frame.waitForSelector(frameRef, {state:"visible", timeout:50})),
				);
				await style(frame, ".remove()");
				truthy.push(
					await frame.waitForSelector(frameRef, {state:"detached"}),
					await frame.waitForSelector(frameRef, {state:"hidden"}),
				);
				const ref = await refOf(tab);
				truthy.push(
					await timesOut(tab.waitForSelector(ref, {state:"detached", timeout:50})),
					await timesOut(tab.waitForSelector(ref, {state:"hidden", timeout:50})),
				);
				await style(tab, ".style.display = 'none'");
				truthy.push(
					await timesOut(tab.waitForSelector(ref, {state:"visible", timeout:50})),
					await kept(tab.waitForSelector(ref, {state:"hidden"})),
					await kept(tab.waitForSelector(ref, {hidden:true})),
				);
				const pendingVisible = tab.waitForSelector(ref, {state:"visible"});
				await style(tab, ".style.display = ''");
				truthy.push(await kept(pendingVisible));
				await Promise.all(handles.map(handle => handle.dispose()));
				await style(tab, ".remove()");
				nulls.push(await tab.waitForSelector(ref, {state:"detached"}), await tab.waitForSelector(ref, {state:"hidden"}));
				truthy.push(await timesOut(delayedCatch));
				// A public detached wait completes when navigation replaces the document.
				const navigatedAway = tab.waitForSelector("#hidden", {state:"detached", timeout:2000});
				await tab.evaluate("document.querySelector('#hidden').isConnected");
				await page.goto("data:text/html,replacement-document");
				nulls.push(await navigatedAway);
				return { rejected, nulls, truthy };`;
			expect(await run(name, code)).toEqual({
				rejected: Array(6).fill(expect.stringContaining("waitForSelector() accepts")),
				nulls: Array(6).fill(null),
				truthy: Array(21).fill(true),
			});
		});
	});

	it("adopts isolated element arguments into the main world without consuming caller handles", async () => {
		await withTab(
			{ url: html('<button id="first">First</button><button id="second">Second</button>') },
			async name => {
				const code = `
				await tab.evaluate("globalThis.__ompPageMarker = 'main-world'");
				const first = await tab.waitForSelector("#first");
				const second = await tab.waitForSelector("#second");
				const mainElement = await page.evaluateHandle(() => {
					//!world=main
					return document.querySelector("#first");
				});
				const mainObject = await page.evaluateHandle(() => {
					//!world=main
					return { value: 9 };
				});
				const evaluated = await tab.evaluate(
					(a, b, existingElement, existingObject, plain) => ({
						marker: globalThis.__ompPageMarker,
						texts: [a.textContent, b.textContent, existingElement.textContent],
						mainValue: existingObject.value,
						plain,
					}),
					first, second, mainElement, mainObject, { asElement: "ordinary-data", nested: { value: 4 } },
				);
				const callbackFailure = await tab.evaluate(() => { throw new Error("expected callback failure"); }, first, second)
					.then(() => "", error => error.message);
				const stringMarker = await tab.evaluate("globalThis.__ompPageMarker", first, second);
				const handlesAfterward = [
					await first.evaluate(element => element.textContent),
					await second.evaluate(element => element.textContent),
					await mainElement.evaluate(element => element.textContent),
					await mainObject.evaluate(object => object.value),
				];
				await Promise.all([first.dispose(), second.dispose(), mainElement.dispose(), mainObject.dispose()]);
				return { evaluated, callbackFailure, stringMarker, handlesAfterward };`;
				expect(await run(name, code, 15_000)).toEqual({
					evaluated: {
						marker: "main-world",
						texts: ["First", "Second", "First"],
						mainValue: 9,
						plain: { asElement: "ordinary-data", nested: { value: 4 } },
					},
					callbackFailure: expect.stringContaining("expected callback failure"),
					stringMarker: "main-world",
					handlesAfterward: ["First", "Second", "First", 9],
				});
			},
		);
	});

	const pageContractFixture = `<script>
		globalThis.__ompPageMarker = 47;
		customElements.define("x-answer", class extends HTMLElement { get answer() { return 42; } });
	</script><x-answer id="first"></x-answer><x-answer></x-answer>`;

	it.each<[string, string, unknown]>([
		[
			"runs page evaluation methods and chained calls in the main world, and reports a missing $eval selector",
			`const first = await page.$("#first");
			const marker = await page.evaluateHandle(() => globalThis.__ompPageMarker);
			try {
				return [
					await page.evaluate(() => globalThis.__ompPageMarker),
					await page.evaluate("globalThis.__ompPageMarker"),
					await marker.jsonValue(),
					await page.evaluate(element => element.answer, first),
					await page.$eval("#first", (element, add) => element.answer + add, 1),
					await page.$$eval("x-answer", elements => elements.map(element => element.answer)),
					await page.on("console", () => {}).evaluate(() => globalThis.__ompPageMarker),
					await page.evaluate(() => String(customElements)),
					await page.$eval("#absent", element => element.answer).catch(error => error.message),
				];
			} finally { await Promise.all([first.dispose(), marker.dispose()]); }`,
			[
				47,
				47,
				47,
				42,
				43,
				[42, 42],
				47,
				"[object CustomElementRegistry]",
				expect.stringContaining('failed to find element matching selector "#absent"'),
			],
		],
		[
			"bounds false and never-settling predicates by the wait deadline",
			`return Promise.all([() => false, () => Promise.withResolvers().promise].map(predicate =>
				page.waitForFunction(predicate, { timeout: 200 }).then(() => "resolved", error => error.name)));`,
			["TimeoutError", "TimeoutError"],
		],
		[
			"observes a transient DOM mutation without leaking query bindings",
			`const pending = page.waitForFunction(() => {
				globalThis.__ompChecks = (globalThis.__ompChecks ?? 0) + 1;
				return document.querySelector("#flash")?.id;
			}, { polling: "mutation" });
			await page.waitForFunction(() => globalThis.__ompChecks >= 1);
			await page.evaluate(() => {
				const flash = document.createElement("i");
				flash.id = "flash";
				document.body.append(flash);
				Promise.resolve().then(() => Promise.resolve()).then(() => flash.remove());
			});
			const handle = await pending;
			try {
				return [await handle.jsonValue(),
					await page.evaluate(() => Object.keys(globalThis).filter(key => /puppeteer|QuerySelector/.test(key)))];
			} finally { await handle.dispose(); }`,
			["flash", []],
		],
		[
			"runs numeric polling on the page interval",
			`const clock = await page.createCDPSession();
			await clock.send("Emulation.setVirtualTimePolicy", { policy: "pause" });
			const count = () => page.evaluate(() => globalThis.__ompNumericChecks);
			const pending = page.waitForFunction(() => {
				globalThis.__ompNumericChecks = (globalThis.__ompNumericChecks ?? 0) + 1;
				return globalThis.__ompNumericChecks === 3;
			}, { polling: 17, timeout: 0 });
			try {
				await (await page.waitForFunction(() => globalThis.__ompNumericChecks >= 1, { polling: "mutation" })).dispose();
				const checks = [await count()];
				for (const budget of [16, 1, 17]) {
					const elapsed = Promise.withResolvers();
					clock.once("Emulation.virtualTimeBudgetExpired", elapsed.resolve);
					await clock.send("Emulation.setVirtualTimePolicy", { policy: "advance", budget });
					await elapsed.promise;
					checks.push(await count());
				}
				await (await pending).dispose();
				return checks;
			} finally { await clock.detach(); }`,
			[1, 1, 2, 3],
		],
		[
			"rejects unsupported polling values before evaluating the predicate",
			`return Promise.all(["rafx", true].map(polling =>
				page.waitForFunction(() => { throw new Error("predicate ran"); }, { polling, timeout: 0 })
					.then(() => "resolved", error => error.message)));`,
			["Unknown polling option: rafx", "Unknown polling option: true"],
		],
		[
			"preserves abort reasons and stops the page poller",
			`const reason = new Error("caller stopped waiting");
			const preAborted = new AbortController();
			preAborted.abort(reason);
			const outcomes = [await page.waitForFunction(() => false, { signal: preAborted.signal }).then(() => false, error => error === reason)];
			const frame = () => page.evaluate(() => new Promise(requestAnimationFrame));
			for (const polling of ["raf", "mutation"]) {
				await page.evaluate(() => { globalThis.__ompAbortChecks = 0; });
				const controller = new AbortController();
				const pending = page.waitForFunction(() => {
					globalThis.__ompAbortChecks++;
					return false;
				}, { polling, timeout: 0, signal: controller.signal }).then(() => false, error => error === reason);
				await page.waitForFunction(() => globalThis.__ompAbortChecks > 0);
				controller.abort(reason);
				outcomes.push(await pending);
				await frame();
				const before = await page.evaluate(() => globalThis.__ompAbortChecks);
				await page.evaluate(() => { document.body.append(document.createElement("b")); });
				await frame();
				outcomes.push(before === await page.evaluate(() => globalThis.__ompAbortChecks));
			}
			return outcomes;`,
			Array(5).fill(true),
		],
		[
			"disposes the specific result returned after host cancellation",
			`const realm = page.mainFrame().mainRealm();
			const originalEvaluateHandle = realm.evaluateHandle;
			const sample = await page.evaluateHandle(() => ({}));
			const prototype = Object.getPrototypeOf(sample);
			const originalDispose = prototype.dispose;
			const controller = new AbortController();
			const release = Promise.withResolvers();
			const disposed = Promise.withResolvers();
			let lateHandle;
			prototype.dispose = function() {
				if (this === lateHandle) disposed.resolve();
				return originalDispose.call(this);
			};
			realm.evaluateHandle = async function(fn, ...args) {
				const handle = await originalEvaluateHandle.call(this, fn, ...args);
				if (String(fn).includes("held.promise")) {
					lateHandle = handle;
					controller.abort();
					await release.promise;
				}
				return handle;
			};
			try {
				const outcome = await page.waitForFunction(() => ({ late: true }), { signal: controller.signal })
					.then(() => "resolved", error => error.name);
				release.resolve();
				await disposed.promise;
				return outcome;
			} finally {
				release.resolve();
				realm.evaluateHandle = originalEvaluateHandle;
				prototype.dispose = originalDispose;
				await sample.dispose();
			}`,
			"AbortError",
		],
		[
			"cancels a wait whose poller cleanup never settles",
			`const sample = await page.evaluateHandle(() => ({}));
			const prototype = Object.getPrototypeOf(sample);
			const originalDispose = prototype.dispose;
			const controller = new AbortController();
			prototype.dispose = function() {
				queueMicrotask(() => controller.abort());
				return originalDispose.call(this).then(() => Promise.withResolvers().promise);
			};
			try {
				return await page.waitForFunction(() => true, { timeout: 0, signal: controller.signal })
					.then(() => "resolved", error => error.name);
			} finally {
				prototype.dispose = originalDispose;
				await sample.dispose();
			}`,
			"AbortError",
		],
		[
			"bounds the truthiness protocol call by timeout and cancellation",
			`const outcomes = [];
			for (const cancellation of ["timeout", "signal"]) {
				const realm = page.mainFrame().mainRealm();
				const originalEvaluate = realm.evaluate;
				const controller = new AbortController();
				realm.evaluate = function(fn, ...args) {
					if (!String(fn).includes("!!held")) return originalEvaluate.call(this, fn, ...args);
					if (cancellation === "signal") controller.abort();
					return originalEvaluate.call(this, held => {
						const { promise, resolve } = Promise.withResolvers();
						globalThis.__ompTruthinessRelease = () => resolve(!!held);
						return promise;
					}, ...args);
				};
				try {
					outcomes.push(await page.waitForFunction(() => true, {
						timeout: cancellation === "timeout" ? 50 : 0, signal: controller.signal,
					}).then(async handle => { await handle.dispose(); return "resolved"; }, error => error.name));
				} finally {
					realm.evaluate = originalEvaluate;
					await originalEvaluate.call(realm, () => globalThis.__ompTruthinessRelease?.());
				}
			}
			return outcomes;`,
			["TimeoutError", "AbortError"],
		],
		[
			"accepts concise predicates despite page Promise and Boolean shims",
			`await page.evaluate(() => {
				globalThis.__ompOriginalPromise = Promise;
				globalThis.__ompOriginalBoolean = Boolean;
				class LegacyPromise extends Promise {}
				Object.defineProperty(LegacyPromise, "withResolvers", { value: undefined });
				globalThis.Promise = LegacyPromise;
				globalThis.Boolean = () => false;
			});
			const values = [];
			try {
				for (const polling of [100, "raf", "mutation"]) {
					const method = polling === "raf"
						? { ready() { return globalThis.__ompPageMarker; } }.ready
						: new class { async ready() { return globalThis.__ompPageMarker; } }().ready;
					const handle = await page.waitForFunction(method, { polling });
					values.push(await handle.jsonValue());
					await handle.dispose();
				}
				return values;
			} finally {
				await page.evaluate(() => {
					globalThis.Promise = globalThis.__ompOriginalPromise;
					globalThis.Boolean = globalThis.__ompOriginalBoolean;
				});
			}`,
			[47, 47, 47],
		],
		[
			"reports predicate rejection without a page unhandled rejection",
			`await page.evaluate(() => {
				globalThis.__ompUnhandledWaits = 0;
				addEventListener("unhandledrejection", event => {
					if (String(event.reason).includes("expected poller rejection")) globalThis.__ompUnhandledWaits++;
				});
			});
			const outcomes = [];
			for (const polling of ["raf", "mutation"]) {
				outcomes.push(await page.waitForFunction(() => { throw new Error("expected poller rejection"); }, { polling })
					.then(() => "resolved", error => error.message));
			}
			return [...outcomes, await page.evaluate(() => globalThis.__ompUnhandledWaits)];`,
			["expected poller rejection", "expected poller rejection", 0],
		],
		[
			"retries a navigation context error without waiting for the polling interval",
			`const handle = await page.waitForFunction(() => {
				if (globalThis.__ompRetriedContext) return "retried";
				globalThis.__ompRetriedContext = true;
				throw new Error("Execution context was destroyed, most likely because of a navigation.");
			}, { polling: 5_000, timeout: 2_000 });
			try { return await handle.jsonValue(); } finally { await handle.dispose(); }`,
			"retried",
		],
	])("%s", async (_title, code, expected) => {
		await withTab({ url: html(pageContractFixture) }, async name => {
			expect(await run(name, code, 15_000)).toEqual(expected);
		});
	});

	it("tells a caller running calls on one tab together to await each one or use one run", async () => {
		await withTab({}, async name => {
			const [first, second] = await Promise.allSettled([
				run(name, "return await page.title();"),
				run(name, "return await page.title();"),
			]);
			expect(first?.status).toBe("fulfilled");
			const refused = String(second?.status === "rejected" ? second.reason : "");
			for (const part of ["is busy", "Await each call before starting the next", "tab.run("]) {
				expect(refused).toContain(part);
			}
		});
	});

	it("says where run code runs when it reaches for a page global, and not when the page throws", async () => {
		// The page deletes its own `CSS`, so reading it in the page fails with the same name.
		await withTab({ url: html("<script>delete window.CSS</script>") }, async name => {
			const stack = (code: string): Promise<string> =>
				runInTab(name, { code, timeoutMs: 10_000, session }).then(
					() => `${code} succeeded`,
					(error: unknown) => (error instanceof Error ? `${error.stack}` : String(error)),
				);
			const reached = await stack("return document.title;");
			expect(reached).toStartWith("ReferenceError: document is not defined: ");
			expect(reached).toContain("tab.evaluate(");
			expect(await stack("return await tab.evaluate(() => CSS.escape('a'));")).toStartWith(
				"ReferenceError: CSS is not defined\n",
			);
			expect(await stack("return cellVariable;")).toStartWith("ReferenceError: cellVariable is not defined\n");
		});
	});
});

describe.skipIf(!CHROMIUM_AVAILABLE)("OMP-owned browser input", () => {
	it("clicks background tabs through selector, observed handle, and raw Puppeteer actions", async () => {
		const fixture = `<button onclick="document.querySelector('output').textContent++">Increment</button><output>0</output>`;
		await withTab({ url: html(fixture) }, async (name, _url, browser) => {
			const foreground = await requireConnected(browser).browser.newPage();
			try {
				await foreground.bringToFront();
				const code = `await tab.click("button");
					const observation = await tab.observe();
					await (await tab.id(observation.elements[0].id)).click();
					await page.click("button");
					return await page.$eval("output", element => element.textContent);`;
				expect(await run(name, code, 15_000)).toBe("3");
			} finally {
				await foreground.close();
			}
		});
	});

	it("waits for a hover target's layout box, then hovers it as Puppeteer does", async () => {
		const mark = `onmouseover="this.dataset.hovered = 'yes'"`;
		// Responsive markup: the first `.menu` is the hidden desktop copy. A row's actions show only on hover.
		const fixture = `<style>.del { opacity: 0 } .row:hover .del { opacity: 1 }
			.edit { visibility: hidden } #edit-row:hover .edit { visibility: visible }
			@keyframes drift { from { transform: translateX(0) } to { transform: translateX(200px) } }</style>
			<a class="menu" href="#" style="display:none">Menu</a>
			<a class="menu" id="mobile" href="#" ${mark}>Menu</a>
			<div class="row">Row <button class="del" ${mark}>Delete</button></div>
			<div id="edit-row">Row <button class="edit">Edit</button></div>
			<span id="icon-host" ${mark}><svg id="icon" width="20" height="20" style="pointer-events:none"><rect width="20" height="20"/></svg></span>
			<div><button id="drifting" style="animation: drift 1s linear infinite" ${mark}>Drifting</button></div>
			<div style="margin-top:1500px"><button id="low" ${mark}>Low</button></div>
			<div style="margin-top:2000px"><button id="far" ${mark}>Far</button></div>
			<nav id="drawer" style="position:fixed;left:-300px;top:0;width:200px;height:100px">Drawer</nav>`;
		await withTab({ url: html(fixture) }, async name => {
			const attempt = (code: string, timeoutMs?: number): Promise<unknown> =>
				run(
					name,
					`try { ${code} } catch (error) { return error instanceof Error ? error.message : String(error); }`,
					timeoutMs,
				);
			const hovered = (selector: string, probe: string): Promise<unknown> =>
				attempt(`await tab.hover("${selector}"); return ${probe};`);

			// These independent targets cannot be hovered, so wait for their diagnostics concurrently.
			const [viaSelector, viaHandle, offCanvas] = (await run(
				name,
				`const message = action => action().then(() => "hovered", error => error instanceof Error ? error.message : String(error));
				return await Promise.all([
					message(() => tab.hover(".menu")),
					message(async () => (await tab.waitForSelector(".menu")).hover()),
					message(() => tab.hover("#drawer")),
				]);`,
				3_000,
			)) as string[];
			expect(viaSelector).toContain(
				"never became clickable (last check: display:none; selector matches 2 element(s))",
			);
			expect(viaHandle).toContain("handle.hover() timed out");
			expect(viaHandle).toContain("never became clickable (last check: display:none)");
			expect(offCanvas).toContain(
				"never became clickable (last check: off-viewport; selector matches 1 element(s))",
			);
			// What hovering may reveal is hovered at once; a target that keeps moving is not held back until it stops.
			expect([
				await hovered("#mobile", `await tab.attr("#mobile", "data-hovered")`),
				await hovered(".del", `await tab.attr(".del", "data-hovered")`),
				await hovered(".edit", `await tab.isVisible(".edit")`),
				await hovered("#icon", `await tab.attr("#icon-host", "data-hovered")`),
				await hovered("#drifting", `"hovered"`),
			]).toEqual(["yes", "yes", true, "yes", "hovered"]);
			// Puppeteer scrolls only a target that is not fully in view, through a handle too.
			expect(
				await attempt(`const before = await tab.evaluate(() => {
					const low = document.querySelector("#low");
					window.scrollTo(0, low.offsetTop + low.offsetHeight + 8 - innerHeight);
					return scrollY;
				});
				await tab.hover("#low");
				return (await tab.evaluate(() => scrollY)) === before && before > 0;`),
			).toBe(true);
			expect(
				await attempt(`await tab.evaluate(() => window.scrollTo(0, 0));
				await (await tab.waitForSelector("#far")).hover();
				return [await tab.attr("#far", "data-hovered"), await tab.evaluate(() => scrollY > 0)];`),
			).toEqual(["yes", true]);
		});
	});
});

describe("visible OMP-owned browser tabs", () => {
	it.skipIf(!VISIBLE_BROWSER_AVAILABLE)(
		"creates independent pages without pinning the resizable window viewport",
		async () => {
			let browser: BrowserHandle | undefined;
			const names: string[] = [];
			const open = async (label: string) => {
				if (!browser) throw new Error("Expected a browser");
				const name = `visible-owned-${label}-${crypto.randomUUID()}`;
				const url = `data:text/html,<title>${name}</title>`;
				names.push(name);
				return { url, opened: await acquireTab(name, browser, { url, timeoutMs: 30_000 }) };
			};
			try {
				browser = await acquireBrowser({ kind: "headless", headless: false }, { cwd: process.cwd() });
				if (!("browser" in browser)) throw new Error("Expected a Puppeteer browser");
				const first = await open("a");
				// Shared broker launches use --no-startup-window. Mirror that OMP-owned-only target set, but only after
				// the owned page exists: a headful Chromium quits when its last window closes.
				for (const page of await browser.browser.pages()) {
					if (page.url() !== first.url) await page.close();
				}
				const remaining = await browser.browser.pages();
				expect(remaining.map(page => page.url())).toEqual([first.url]);
				const firstPage = remaining[0];
				if (!firstPage) throw new Error("Expected the first managed page");

				const viewport = () => firstPage.evaluate(() => ({ width: innerWidth, height: innerHeight }));
				const before = await viewport();
				const client = await firstPage.createCDPSession();
				const { windowId } = await client.send("Browser.getWindowForTarget");
				await client.send("Browser.setWindowBounds", { windowId, bounds: { width: 1700, height: 1000 } });
				const after = await viewport();
				expect(after.width).toBeGreaterThan(before.width + 100);
				expect(after.height).toBeGreaterThan(before.height + 100);

				const second = await open("b");
				expect(second.opened.tab.targetId).not.toBe(first.opened.tab.targetId);
				expect(firstPage.url()).toBe(first.url);
			} finally {
				for (const name of names.reverse()) await releaseTab(name, { kill: true });
				if (browser && "browser" in browser && browser.browser.connected) {
					await releaseBrowser(browser, { kill: true });
				}
			}
		},
	);

	it.skipIf(!CHROMIUM_AVAILABLE)("keeps deterministic viewport emulation for hidden launches", async () => {
		await withTab({}, async (_name, url, browser) => {
			const page = (await requireConnected(browser).browser.pages()).find(candidate => candidate.url() === url);
			if (!page) throw new Error("Expected the managed hidden page");
			expect(await page.evaluate(() => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio }))).toEqual(
				{ width: 1365, height: 768, dpr: 1.25 },
			);
		});
	});
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser tabs whose renderer crashed", () => {
	/** Watch the page at `url` over a CDP session of the test's own; `crashed` resolves once Chromium reports its renderer died. */
	async function watchRenderer(
		browser: PuppeteerBrowserHandle,
		url: string,
	): Promise<{ client: CDPSession; crashed: Promise<void> }> {
		requireConnected(browser);
		const target = await browser.browser.waitForTarget(candidate => candidate.url() === url, { timeout: 5_000 });
		const client = await target.createCDPSession();
		const crashed = Promise.withResolvers<void>();
		client.once("Inspector.targetCrashed", () => crashed.resolve());
		await client.send("Inspector.enable");
		return { client, crashed: crashed.promise };
	}

	/** Kill the page's renderer; resolves once Chromium reports the crash. */
	async function crashRenderer(url: string, browser: PuppeteerBrowserHandle): Promise<void> {
		const { client, crashed } = await watchRenderer(browser, url);
		// Page.crash never answers: the renderer it would answer from is gone.
		void client.send("Page.crash").catch(() => undefined);
		await crashed;
	}

	const RELOADED = "its page reloaded";
	const TITLE = "return await page.title();";

	it("fails a call on a tab whose renderer crashed while idle at once, with the page reloaded for the next and closed on release", async () => {
		await withTab({}, async (name, url) => {
			const { browser, targetId } = workerTab(name);
			await crashRenderer(url, browser);
			const idle = await failure(name, TITLE);
			expect(idle).toContain("Browser tab's renderer");
			expect(idle).toContain(RELOADED);
			expect(await run(name, TITLE)).toBe(name);
			// Releasing the reattached headless tab closes its page.
			await releaseTab(name, { kill: false });
			expect(await liveTargetIds(browser)).not.toContain(targetId);
		});
	});

	it("fails the call in flight when the renderer crashes under it", async () => {
		await withTab({}, async (name, url, browser) => {
			const stalled = failure(name, "return await page.evaluate(() => new Promise(() => {}));");
			await crashRenderer(url, browser);
			const failed = await stalled;
			expect(failed).toContain("Browser tab's renderer crashed during this run");
			expect(failed).toContain(RELOADED);
			expect(await run(name, TITLE)).toBe(name);
		});
	});

	it("keeps a crashed tab busy while the failing call reloads it", async () => {
		await withTab({}, async (name, url, browser) => {
			const tab = workerTab(name);
			await crashRenderer(url, browser);
			const recycling = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			// The recycle terminates the crashed page's worker before starting a new one: hold it there.
			const terminateSpy = afterTerminate(tab.worker, async () => {
				recycling.resolve();
				await resume.promise;
			});
			try {
				const failed = failure(name, "return 1;");
				await recycling.promise;
				expect(await failure(name, "return 2;")).toContain("is busy");
				resume.resolve();
				expect(await failed).toContain(RELOADED);
			} finally {
				resume.resolve();
				terminateSpy.mockRestore();
			}
			expect(await run(name, TITLE)).toBe(name);
		});
	});

	it("closes a tab whose page crashes again as it reloads", async () => {
		await withTab({}, async (name, url, browser) => {
			const { client } = await watchRenderer(browser, url);
			// chrome://crash kills the renderer on every load, so reattaching cannot bring the page back. The call
			// fails the same way whether the crash lands under it or just before it.
			const failed = failure(name, "await wait(5_000);");
			void client.send("Page.navigate", { url: "chrome://crash" }).catch(() => undefined);
			expect(await failed).toContain("the tab could not be reattached and was closed");
			expect(getTab(name)).toBeUndefined();
		});
	});

	it("answers a run whose page crashes as its result is put together", async () => {
		await withTab({}, async name => {
			// The run returns while its navigation is still under way; the crash lands while the worker reads the
			// page's title for the result, or after the result went out, when the next call meets it.
			const first = await failure(name, 'void page.goto("chrome://crash").catch(() => undefined);');
			const outcome = getTab(name) ? await failure(name, "return 1;") : first;
			expect(outcome).toContain("the tab could not be reattached and was closed");
		});
	});

	it("brings back a settle-frozen tab whose renderer crashed", async () => {
		const owner = `crashed-frozen-owner-${crypto.randomUUID()}`;
		await withTab({ ownerSessionId: owner }, async (name, url, browser) => {
			expect(await freezeTabsForOwner(owner)).toBe(1);
			await crashRenderer(url, browser);
			expect(await failure(name, "return 1;")).toContain(RELOADED);
			expect(await run(name, `await page.evaluate(() => new Promise(requestAnimationFrame)); ${TITLE}`)).toBe(name);
		});
	});

	it("reports the reload when an open navigates a tab whose renderer crashed", async () => {
		await withTab({}, async (name, url, browser) => {
			await crashRenderer(url, browser);
			const reopened = await acquireTab(name, requireConnected(browser), { url, timeoutMs: 30_000 });
			expect(reopened.created).toBe(false);
			expect(reopened.note).toContain("This tab's renderer had crashed");
			expect(reopened.tab.info.title).toBe(name);
		});
	});

	it("leaves a tab closed while its crashed page is being reattached closed", async () => {
		const launched = await headless();
		const name = `crashed-closed-${crypto.randomUUID()}`;
		const url = `data:text/html,<title>${name}</title>`;
		const userPage = await requireConnected(launched).browser.newPage();
		try {
			await userPage.goto(url);
			// A connected tab: closing it leaves the page there for a reattach to find.
			const connected = await acquireBrowser(
				{ kind: "connected", cdpUrl: `http://${new URL(requireConnected(launched).wsEndpoint).host}` },
				{ cwd: process.cwd() },
			);
			await acquireTab(name, connected, { target: url, timeoutMs: 30_000 });
			const tab = workerTab(name);
			await crashRenderer(url, launched);
			const crashedWorker = tab.worker;
			let released: Promise<boolean> | undefined;
			// The reattach terminates the crashed page's worker before starting a new one: close the tab right then.
			const terminateSpy = afterTerminate(crashedWorker, async () => {
				released ??= releaseTab(name, { kill: false });
			});
			try {
				const outcome = await failure(name, "return 1;");
				await released;
				expect(outcome).toContain("was closed");
				expect(tab.state).toBe("dead");
				expect(tab.worker).toBe(crashedWorker);
			} finally {
				terminateSpy.mockRestore();
			}
		} finally {
			await releaseTab(name, { kill: false });
			await userPage.close().catch(() => undefined);
		}
	});

	it("leaves a tab reopened under the same name alone when the closed one's reattach fails", async () => {
		await withTab({}, async (name, url) => {
			const tab = workerTab(name);
			await crashRenderer(url, tab.browser);
			let reopening = false;
			// The reattach terminates the crashed page's worker first: close the tab (its page goes with it) and open
			// a new one under the same name right then, so the reattach finds no page. The close terminates it again.
			const terminateSpy = afterTerminate(tab.worker, async () => {
				if (reopening) return;
				reopening = true;
				await releaseTab(name, { kill: true });
				await acquireTab(name, requireConnected(tab.browser), {
					url: `data:text/html,<title>${name}-new</title>`,
					timeoutMs: 30_000,
				});
			});
			try {
				expect(await failure(name, "return 1;")).toContain("was closed");
			} finally {
				terminateSpy.mockRestore();
			}
			const replacement = getTab(name);
			expect(replacement).not.toBe(tab);
			expect(replacement?.state).toBe("alive");
			expect(await run(name, TITLE)).toBe(`${name}-new`);
		});
	});

	it("reattaches to a page Puppeteer has not listed yet because its URL is still empty", async () => {
		await withPopupSetup(
			async () => {
				const browser = await headless();
				const opener = await requireConnected(browser).browser.newPage();
				return { browser, opener };
			},
			async ({ server, loadGate }, { browser, opener }) => {
				await withTab({ browser }, async (name, url) => {
					const tab = workerTab(name);
					// A crashed page revived by the reattach reports an empty URL for a moment, and Puppeteer lists no
					// page until its URL is set. A popup whose first load has not committed stays in that state on demand,
					// so the reattach here is pointed at one.
					const watcher = await requireConnected(browser).browser.target().createCDPSession();
					await watcher.send("Target.setDiscoverTargets", { discover: true });
					const popupCreated = Promise.withResolvers<string>();
					watcher.on("Target.targetCreated", event => {
						if (event.targetInfo.type === "page" && event.targetInfo.url === "")
							popupCreated.resolve(event.targetInfo.targetId);
					});
					await opener.evaluate(
						popupUrl => void window.open(popupUrl, "_blank", "noopener"),
						`http://127.0.0.1:${server.port}/popup`,
					);
					const popupId = await popupCreated.promise;
					await watcher.detach();
					await crashRenderer(url, browser);
					tab.targetId = popupId;
					// Commit the popup's load only after the new worker has looked the target up. The worker lists
					// Puppeteer's targets in the same turn it reports `setup`, so that report releases the load.
					const RealWorker = globalThis.Worker;
					globalThis.Worker = class SetupReportingWorker extends RealWorker {
						constructor(...args: ConstructorParameters<typeof Worker>) {
							super(...args);
							this.addEventListener("message", event => {
								if ((event.data as WorkerOutbound).type === "setup") loadGate.resolve();
							});
						}
					};
					let failed: string;
					try {
						failed = await failure(name, "return 1;");
					} finally {
						globalThis.Worker = RealWorker;
					}
					expect(failed).toContain(RELOADED);
					// The worker that looked the page up adopted it; an inline fallback would retry
					// after the load committed.
					expect(getTab(name)).toMatchObject({ worker: { mode: "worker" } });
					expect(await run(name, TITLE)).toBe("late-commit");
				});
			},
		);
	});
});

describe.skipIf(!CHROMIUM_AVAILABLE)("closing an OMP-owned page", () => {
	it("closes the page by id when its worker reports closed without closing it", async () => {
		const name = `unconfirmed-close-${crypto.randomUUID()}`;
		try {
			await acquireTab(name, requireConnected(await headless()), { timeoutMs: 30_000 });
			const tab = workerTab(name);
			const targetId = tab.targetId;
			// A worker whose page close failed (its CDP socket broke) still answers `closed`.
			const handlers = new Set<(msg: WorkerOutbound) => void>();
			const subscribe = tab.worker.onMessage.bind(tab.worker);
			spyOn(tab.worker, "onMessage").mockImplementation(handler => {
				handlers.add(handler);
				const unsubscribe = subscribe(handler);
				return () => {
					handlers.delete(handler);
					unsubscribe();
				};
			});
			const send = tab.worker.send.bind(tab.worker);
			spyOn(tab.worker, "send").mockImplementation((msg, transfer) => {
				if (msg.type !== "close") return send(msg, transfer);
				queueMicrotask(() => {
					for (const handler of handlers) handler({ type: "closed" });
				});
			});
			await releaseTab(name, { kill: false });
			expect(await liveTargetIds(tab.browser)).not.toContain(targetId);
		} finally {
			await releaseTab(name, { kill: true });
		}
	});
});
