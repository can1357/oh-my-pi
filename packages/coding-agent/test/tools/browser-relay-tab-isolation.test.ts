import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BrowserDownload } from "@oh-my-pi/pi-coding-agent/tools/browser/downloads";
import {
	closeLaunchedBrowser,
	ensureChromiumExecutable,
	RENDERER_PRIORITY_ARGS,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { type BrowserHandle, acquireBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import type { RelaySocket } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/bridge";
import { unpackedExtensionId } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/extension-files";
import { waitForRelayExtension } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/probe";
import type {
	ExtToRelayMessage,
	RelayRpcRequest,
	RelayToExtMessage,
	TabSnapshot,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";
import { type RelayServer, startRelayServer } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/server";
import type {
	WorkerInbound,
	WorkerInitPayload,
	WorkerOutbound,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import {
	type AcquireTabOptions,
	type AcquireTabResult,
	acquireTab,
	getTabsMapForTest,
	releaseTab,
	releaseTabsForOwner,
	runInTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { WorkerCore } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-worker";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { getPuppeteerDir } from "@oh-my-pi/pi-utils";
import puppeteer, { type Browser, type Page, type Protocol } from "puppeteer-core";
import { type FixtureRelayExtension, prepareRelayExtension } from "./browser-relay-fixture";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const tempDirs: string[] = [];
afterAll(async () => {
	await Promise.all(tempDirs.map(dir => fs.rm(dir, { recursive: true, force: true })));
});

interface TestWorker {
	outcome: Promise<Extract<WorkerOutbound, { type: "ready" | "init-failed" }>>;
	close(): Promise<void>;
}

function startWorker(payload: WorkerInitPayload): TestWorker {
	const outcome = Promise.withResolvers<Extract<WorkerOutbound, { type: "ready" | "init-failed" }>>();
	const closed = Promise.withResolvers<void>();
	let receive!: (message: WorkerInbound | WorkerOutbound) => void;
	new WorkerCore(
		{
			send(message) {
				if (message.type === "ready" || message.type === "init-failed") outcome.resolve(message);
			},
			onMessage(handler) {
				receive = handler;
				return () => {};
			},
			close() {
				closed.resolve();
			},
		},
		false,
	);
	receive({ type: "init", payload });
	return {
		outcome: outcome.promise,
		async close() {
			receive({ type: "close" });
			await closed.promise;
		},
	};
}

interface RelayBrowser {
	browser: Browser;
	/** Evaluates `expression` on an extension page, where Chrome's tab and runtime APIs are in scope. */
	inExtension(expression: string): Promise<unknown>;
}

interface RelayFixture extends RelayBrowser {
	server: RelayServer;
	cdpUrl: string;
	origin: string;
	/** The folder the fixture's browsers save downloads to. */
	downloads: string;
	/** The `index`-th request for `/held.csv`, whose body ends only once the test resolves it. */
	heldDownload(index: number): Promise<PromiseWithResolvers<void>>;
	/** Another Chromium with its own profile and the same extension, as a second browser on the relay. */
	launchBrowser(): Promise<RelayBrowser>;
	close(): Promise<void>;
}

const PAGES: Record<string, (url: URL) => string> = {
	"/first": () =>
		`<title>First</title><button onclick="this.textContent='clicked'">First</button><p id="hover" onmouseover="this.textContent='hovered'">Hover</p>`,
	"/second": () => "<title>Second</title><button>Second</button>",
	"/login": url =>
		`<title>Login ${url.searchParams.get("who")}</title><form onsubmit="event.preventDefault(); document.title = 'Signed in'"><input id="pw" type="password"><button id="go">Log in</button></form>`,
	"/download": () =>
		`<title>Download</title><a id="report" href="/report.csv">Report</a><a id="held" href="/held.csv">Held</a><a id="popup" href="/report.csv" target="_blank">Popup</a><a id="pdf" href="/statement.pdf">Statement</a>`,
	// Another site (localhost, not 127.0.0.1), so Chrome runs the frame in its own process and session.
	"/framed": url => `<title>Framed</title><iframe src="http://localhost:${url.port}/download"></iframe>`,
};

/** A one-page PDF Chrome's viewer opens. */
const PDF =
	"%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";

const TEST_BACKGROUND = `const testRegisterDetach = chrome.debugger.onDetach.addListener.bind(chrome.debugger.onDetach);
chrome.debugger.onDetach.addListener = listener => {
	globalThis.testDebuggerDetach = listener;
	testRegisterDetach(listener);
};
const testRemoveTab = chrome.tabs.remove.bind(chrome.tabs);
chrome.tabs.remove = tabId => {
	if (globalThis.testRefuseRemoves > 0) {
		globalThis.testRefuseRemoves--;
		return Promise.reject(new Error("Tabs cannot be edited right now (user may be dragging a tab)."));
	}
	return testRemoveTab(tabId);
};
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
	if (message.op === "refuseRemoves") {
		globalThis.testRefuseRemoves = message.count;
		respond({});
	} else if (message.op === "dismissDebugger") {
		chrome.debugger.detach({ tabId: message.tabId }).then(() => {
			globalThis.testDebuggerDetach({ tabId: message.tabId }, message.reason ?? "canceled_by_user");
			respond({});
		}, error => respond({ error: String(error) }));
		return true;
	}
});
`;

/**
 * Headless Chromium running the real relay extension, and any `extensions` beside it, against a relay on a free
 * port, plus a loopback site. A test-only message listener controls its service worker: a programmatic debugger
 * detach does not fire `onDetach`, so `dismissDebugger` calls the worker's listener with `reason` (default
 * `canceled_by_user`), and `testRefuseRemoves` makes that many `chrome.tabs.remove` calls reject first. `prepare` runs
 * on the relay server before any browser dials it.
 */
async function launchRelayFixture(
	log?: (message: string, data?: Record<string, unknown>) => void,
	extensions: string[] = [],
	prepare?: (server: RelayServer) => void,
): Promise<RelayFixture> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-isolation-"));
	const hello = Promise.withResolvers<void>();
	const server = startRelayServer({
		port: 0,
		group: false,
		log(message, data) {
			if (message === "extension connected") hello.resolve();
			log?.(message, data);
		},
		installRegistryFile: path.join(root, "omp", "installs.json"),
	});
	prepare?.(server);
	let install: FixtureRelayExtension;
	// Every fixture browser saves downloads here, as the user's Chrome would its own folder (real names, " (1)" on a clash).
	const downloads = await fs.realpath(await fs.mkdtemp(path.join(root, "downloads-")));
	const held: Array<PromiseWithResolvers<void>> = [];
	let heldArrived = Promise.withResolvers<void>();
	const csv = (name: string, body: string | ReadableStream<Uint8Array>) =>
		new Response(body, {
			headers: { "Content-Type": "text/csv", "Content-Disposition": `attachment; filename="${name}"` },
		});
	const pages = Bun.serve({
		port: 0,
		fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/report.csv") return csv("report.csv", "a,b\n1,2\n");
			if (url.pathname === "/statement.pdf") {
				return new Response(PDF, { headers: { "Content-Type": "application/pdf" } });
			}
			if (url.pathname === "/held.csv") {
				const release = Promise.withResolvers<void>();
				held.push(release);
				heldArrived.resolve();
				heldArrived = Promise.withResolvers<void>();
				const body = new ReadableStream<Uint8Array>({
					async start(controller) {
						controller.enqueue(new TextEncoder().encode("a,b\n"));
						await release.promise;
						controller.enqueue(new TextEncoder().encode("1,2\n"));
						controller.close();
					},
				});
				return csv("held.csv", body);
			}
			const html = PAGES[url.pathname]?.(url) ?? "<title>Human sentinel</title><h1>Keep me</h1>";
			return new Response(html, { headers: { "Content-Type": "text/html" } });
		},
	});
	const browsers: Browser[] = [];
	async function close() {
		// A failed test may leave a held download open; end it so the browser and server can stop.
		for (const release of held) release.resolve();
		try {
			await Promise.all(browsers.map(browser => closeLaunchedBrowser({ browser })));
		} finally {
			server.stop();
			pages.stop(true);
			await install?.dispose();
			await fs.rm(root, { recursive: true, force: true });
		}
	}
	async function launchBrowser(): Promise<RelayBrowser> {
		const userDataDir = await fs.mkdtemp(path.join(root, "profile-"));
		await install.configureProfile(userDataDir);
		await Bun.write(
			path.join(userDataDir, "Default", "Preferences"),
			JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false } }),
		);
		const browser = await puppeteer.launch({
			executablePath: await ensureChromiumExecutable(),
			headless: true,
			pipe: true,
			userDataDir,
			enableExtensions: true,
			env: { ...process.env, PI_CODING_AGENT_DIR: path.join(root, "omp") },
			args: [
				"--no-sandbox",
				"--disable-setuid-sandbox",
				"--no-first-run",
				"--no-default-browser-check",
				"--use-mock-keychain",
				...RENDERER_PRIORITY_ARGS,
			],
		});
		browsers.push(browser);
		// Puppeteer's `enableExtensions` list does not wait for its installs, so a page could load before a stand-in
		// vault's content script is registered.
		for (const extension of [install.dir, ...extensions]) await browser.installExtension(extension);
		// A service worker is transient: it may start and stop before Puppeteer observes its target.
		// An extension page can wake it via runtime messaging and remains available for tab queries.
		const page = await browser.newPage();
		// Chrome registers an unpacked extension asynchronously after `Extensions.loadUnpacked`
		// returns; until then its pages fail with ERR_BLOCKED_BY_CLIENT. No CDP event marks
		// registration (the service worker target is transient), so poll the real browser.
		const deadline = Date.now() + 10_000;
		for (;;) {
			try {
				// This shipped document listens for GIF requests but doesn't open a panel or start a chat.
				await page.goto(`chrome-extension://${install.id}/offscreen.html`);
				break;
			} catch (error) {
				if (!String(error).includes("ERR_BLOCKED_BY_CLIENT") || Date.now() > deadline) throw error;
				await Bun.sleep(50);
			}
		}
		// Puppeteer's `page.evaluate` lands in a context without the extension APIs; the page's
		// default context, which `Runtime.evaluate` targets, has them.
		const cdp = await page.createCDPSession();
		async function inExtension(expression: string): Promise<unknown> {
			const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
				expression,
				awaitPromise: true,
				returnByValue: true,
			});
			if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
			return result.value;
		}
		return { browser, inExtension };
	}
	try {
		install = await prepareRelayExtension(root, server.port);
		const backgroundPath = path.join(install.dir, "background.js");
		await Bun.write(backgroundPath, TEST_BACKGROUND + (await Bun.file(backgroundPath).text()));
		const { browser, inExtension } = await launchBrowser();
		const cdpUrl = `http://127.0.0.1:${server.port}`;
		// The relay logs only after processing the hello; avoid polling while Chrome starts the extension.
		const timer = setTimeout(() => hello.reject(new Error("Relay fixture extension did not connect")), 10_000);
		try {
			await hello.promise;
		} finally {
			clearTimeout(timer);
		}
		const outcome = await waitForRelayExtension(cdpUrl);
		if (outcome !== "ready") throw new Error(`Relay fixture handshake failed: ${outcome}`);
		return {
			browser,
			inExtension,
			server,
			cdpUrl,
			origin: `http://127.0.0.1:${pages.port}`,
			downloads,
			async heldDownload(index) {
				while (held.length <= index) await heldArrived.promise;
				return held[index]!;
			},
			launchBrowser,
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

function chromeTabId(targetId: string): number {
	return Number(targetId.slice(targetId.lastIndexOf(".") + 1));
}

/** A message the relay sends a CDP client, with the fields the rows read. */
interface CdpMessage {
	id?: number;
	sessionId?: string;
	method?: string;
	params?: {
		sessionId?: string;
		targetId?: string;
		targetInfo?: { targetId: string; type?: string };
		args?: Array<{ value?: unknown }>;
	};
	result?: { sessionId?: string; targetId?: string };
	error?: { code?: number; message: string };
}

interface RelayClient {
	/** Everything the relay sent this client, in order. */
	messages: CdpMessage[];
	/** Sends a command; resolves with the relay's reply. */
	call(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<CdpMessage>;
	close(): void;
}

/** A CDP client of the fixture's relay, in this process. */
function relayClient(fixture: RelayFixture): RelayClient {
	const bridge = fixture.server.bridge;
	const messages: CdpMessage[] = [];
	const replies = new Map<number, (reply: CdpMessage) => void>();
	const connId = bridge.cdpConnected({
		send(text) {
			const message = JSON.parse(text) as CdpMessage;
			messages.push(message);
			if (message.id !== undefined) replies.get(message.id)?.(message);
		},
		close() {},
	});
	let lastId = 0;
	return {
		messages,
		call(method, params = {}, sessionId) {
			const id = ++lastId;
			const reply = Promise.withResolvers<CdpMessage>();
			replies.set(id, reply.resolve);
			bridge.cdpMessage(connId, JSON.stringify({ id, method, params, sessionId }));
			return reply.promise;
		},
		close: () => bridge.cdpClosed(connId),
	};
}

/** Attaches `client` to the page of Chrome's tab `tabId`; resolves with the page session. */
async function attachPage(fixture: RelayFixture, client: RelayClient, tabId: number): Promise<string> {
	const target = fixture.server.bridge.listTargets().find(target => chromeTabId(target.id) === tabId);
	if (!target) throw new Error(`The relay lists no tab ${tabId}`);
	const reply = await client.call("Target.attachToTarget", { targetId: target.id, flatten: true });
	const sessionId = reply.result?.sessionId;
	if (sessionId === undefined) throw new Error(`Attach to tab ${tabId} failed: ${reply.error?.message}`);
	return sessionId;
}

const session = {
	cwd: process.cwd(),
	hasUI: false,
	settings: Settings.isolated(),
	getSessionFile: () => null,
} as unknown as ToolSession;

function run(name: string, code: string, timeoutMs = 10_000) {
	return runInTab(name, { code, timeoutMs, session });
}

interface RelayCase {
	fixture: RelayFixture;
	/** The relay browser handle, acquired on first use. */
	connect(): Promise<BrowserHandle>;
	/** Opens tab `relay-<label>-<pid>`; a `url` is a path on the fixture site. Released when the test ends. */
	open(
		label: string,
		options: Omit<AcquireTabOptions, "timeoutMs"> & { timeoutMs?: number },
	): Promise<AcquireTabResult & { name: string }>;
	/** Chrome's own view of a tab (`{ active }`), or null once it is closed. */
	chromeTab(tabId: number): Promise<unknown>;
}

/**
 * Runs `body` against a fresh relay fixture, releasing every tab it opened and the relay handle afterwards. `prepare`
 * runs on the relay server before any browser dials it.
 */
async function withRelay(
	body: (relay: RelayCase) => Promise<void>,
	log?: (message: string, data?: Record<string, unknown>) => void,
	extensions?: string[],
	prepare?: (server: RelayServer) => void,
): Promise<void> {
	const fixture = await launchRelayFixture(log, extensions, prepare);
	let handle: Promise<BrowserHandle> | undefined;
	const connect = () => {
		handle ??= acquireBrowser({ kind: "relay", cdpUrl: fixture.cdpUrl }, { cwd: process.cwd() });
		return handle;
	};
	const names: string[] = [];
	try {
		await body({
			fixture,
			connect,
			async open(label, { url, ...options }) {
				const name = `relay-${label}-${process.pid}`;
				names.push(name);
				const opened = await acquireTab(name, await connect(), {
					timeoutMs: 15_000,
					...options,
					url: url && `${fixture.origin}${url}`,
				});
				return { ...opened, name };
			},
			chromeTab: tabId =>
				fixture.inExtension(
					`chrome.tabs.query({}).then(tabs => { const tab = tabs.find(tab => tab.id === ${tabId}); return tab ? { active: tab.active } : null; })`,
				),
		});
	} finally {
		for (const name of names) await releaseTab(name).catch(() => undefined);
		if (handle) await releaseBrowser(await handle, { kill: false });
		await fixture.close();
	}
}

type HelloMessage = Extract<ExtToRelayMessage, { t: "hello" }>;
type RpcResultMessage = Extract<ExtToRelayMessage, { t: "rpcResult" }>;
/** A relay → extension RPC a socket proxy saw; `swallowed` when the proxy kept it from the extension. */
type ProxiedRpc = Extract<RelayToExtMessage, { t: "rpc" }> & { swallowed: boolean };

/** Items in the order they came, and the first one a test waits for. */
function recording<T>() {
	const items: T[] = [];
	let waiters: Array<{ match: (item: T) => boolean; resolve: (item: T) => void }> = [];
	return {
		push(item: T): void {
			items.push(item);
			const waiting = waiters;
			waiters = [];
			for (const waiter of waiting) {
				if (waiter.match(item)) waiter.resolve(item);
				else waiters.push(waiter);
			}
		},
		/** The first item, recorded already or still to come, that `match` accepts. */
		when(match: (item: T) => boolean): Promise<T> {
			const found = items.find(match);
			if (found !== undefined) return Promise.resolve(found);
			const { promise, resolve } = Promise.withResolvers<T>();
			waiters.push({ match, resolve });
			return promise;
		},
	};
}

/** What a socket proxy keeps from the bridge until `release`: the lines, in the order they came. */
type SocketHold =
	| {
			kind: "hello";
			rewrite?: (hello: HelloMessage) => HelloMessage;
			held: PromiseWithResolvers<HelloMessage>;
			lines: string[];
	  }
	| { kind: "all"; instance: string; held: PromiseWithResolvers<HelloMessage>; lines: string[] };

/**
 * The relay's side of the fixture's extension sockets, driven from the test. The server hands each extension socket's
 * open, messages and close to the bridge by property lookup, so wrapping those three entries puts a proxy between every
 * socket and the bridge.
 */
interface ExtSocketProxy {
	/**
	 * Puts a proxy in front of each extension socket the server opens from now on. Run it before any browser dials the
	 * relay (`withRelay`'s `prepare`): the bridge keeps knowing a socket it already has by that socket.
	 */
	install(server: RelayServer): void;
	/** The first frame, passed already or still to come, that `match` accepts. */
	whenPassed(match: (frame: ExtToRelayMessage) => boolean): Promise<ExtToRelayMessage>;
	/** The first RPC the relay sent through a proxy, already or still to come, that `match` accepts. */
	whenRpc(match: (rpc: ProxiedRpc) => boolean): Promise<ProxiedRpc>;
	/** Keeps the RPCs `op` the relay sends on the current socket from now on from the extension. */
	swallowRpc(op: RelayRpcRequest["op"]): void;
	/** Closes the current extension socket on the relay's side (`ws.close()`); the native host then links again. */
	close(): void;
	/**
	 * Holds the next socket's first hello, as `rewrite` returns it, and passes the frames after it; resolves with the
	 * hello.
	 */
	holdHello(options?: { rewrite?: (hello: HelloMessage) => HelloMessage }): Promise<HelloMessage>;
	/** Holds every frame of browser `instance`'s next socket, in order; resolves with its hello. */
	holdAll(options: { instance: string }): Promise<HelloMessage>;
	/** Holds the extension's answer to RPC `id`; resolves with it. */
	holdRpcResult(id: number): Promise<RpcResultMessage>;
	/** Passes whatever is held, in the order it came, and holds nothing more. */
	release(): void;
}

function extSocketProxy(): ExtSocketProxy {
	interface Proxied {
		ws: RelaySocket;
		/** What the bridge holds in place of `ws`. */
		socket: RelaySocket;
		swallowed: Set<string>;
		hold?: SocketHold;
	}
	const proxies = new Map<RelaySocket, Proxied>();
	const passed = recording<ExtToRelayMessage>();
	const rpcs = recording<ProxiedRpc>();
	/** The hold the next socket gets. */
	let armed: SocketHold | undefined;
	let resultHold:
		| { id: number; held: PromiseWithResolvers<RpcResultMessage>; proxy?: Proxied; lines: string[] }
		| undefined;
	let latest: Proxied | undefined;
	let pass = (_proxy: Proxied, _line: string): void => {
		throw new Error("The socket proxy is not installed");
	};
	const current = (): Proxied => {
		if (!latest) throw new Error("No extension socket has connected");
		return latest;
	};
	return {
		whenPassed: passed.when,
		whenRpc: rpcs.when,
		install({ bridge }) {
			const connected = bridge.extConnected;
			const message = bridge.extMessage;
			const closed = bridge.extClosed;
			pass = (proxy, line) => {
				message.call(bridge, proxy.socket, line);
				passed.push(JSON.parse(line) as ExtToRelayMessage);
			};
			bridge.extConnected = (ws, extensionId) => {
				const proxy: Proxied = {
					ws,
					socket: {
						send(text) {
							if (text.startsWith('{"t":"rpc"')) {
								const rpc = JSON.parse(text) as Extract<RelayToExtMessage, { t: "rpc" }>;
								const swallowed = proxy.swallowed.has(rpc.op);
								rpcs.push({ ...rpc, swallowed });
								if (swallowed) return;
							}
							ws.send(text);
						},
						close() {
							ws.close();
						},
					},
					swallowed: new Set(),
					hold: armed,
				};
				armed = undefined;
				proxies.set(ws, proxy);
				latest = proxy;
				connected.call(bridge, proxy.socket, extensionId);
			};
			bridge.extMessage = (ws, line) => {
				const proxy = proxies.get(ws);
				if (!proxy) {
					message.call(bridge, ws, line);
					return;
				}
				const frame = JSON.parse(line) as ExtToRelayMessage;
				const hold = proxy.hold;
				if (hold?.kind === "all") {
					hold.lines.push(line);
					if (frame.t !== "hello") return;
					if (frame.instanceId === hold.instance) {
						hold.held.resolve(frame);
						return;
					}
					// Another browser's socket goes on, and the hold waits for the next socket.
					proxy.hold = undefined;
					armed = { ...hold, lines: [] };
					for (const held of hold.lines) pass(proxy, held);
					return;
				}
				if (hold?.kind === "hello" && frame.t === "hello" && hold.lines.length === 0) {
					const hello = hold.rewrite?.(frame) ?? frame;
					hold.lines.push(JSON.stringify(hello));
					hold.held.resolve(hello);
					return;
				}
				const result = resultHold;
				if (result && !result.proxy && frame.t === "rpcResult" && frame.id === result.id) {
					result.proxy = proxy;
					result.lines.push(line);
					result.held.resolve(frame);
					return;
				}
				pass(proxy, line);
			};
			bridge.extClosed = ws => closed.call(bridge, proxies.get(ws)?.socket ?? ws);
		},
		swallowRpc(op) {
			current().swallowed.add(op);
		},
		close() {
			current().ws.close();
		},
		holdHello({ rewrite } = {}) {
			const held = Promise.withResolvers<HelloMessage>();
			armed = { kind: "hello", rewrite, held, lines: [] };
			return held.promise;
		},
		holdAll({ instance }) {
			const held = Promise.withResolvers<HelloMessage>();
			armed = { kind: "all", instance, held, lines: [] };
			return held.promise;
		},
		holdRpcResult(id) {
			const held = Promise.withResolvers<RpcResultMessage>();
			resultHold = { id, held, lines: [] };
			return held.promise;
		},
		release() {
			armed = undefined;
			for (const proxy of proxies.values()) {
				const hold = proxy.hold;
				proxy.hold = undefined;
				for (const line of hold?.lines ?? []) pass(proxy, line);
			}
			const result = resultHold;
			resultHold = undefined;
			if (result?.proxy) for (const line of result.lines) pass(result.proxy, line);
		},
	};
}

/** The relay's listing of the tab at `url`, once `ext` has passed the extension's report of that URL to the relay. */
async function listedAt(fixture: RelayFixture, ext: ExtSocketProxy, url: string): Promise<Record<string, string>> {
	await ext.whenPassed(frame => (frame.t === "tabCreated" || frame.t === "tabUpdated") && frame.tab.url === url);
	const target = fixture.server.bridge.listTargets().find(listed => listed.url === url);
	if (!target) throw new Error(`The relay lists no tab at ${url}`);
	return target;
}

/** Holds only the acquiring connection's root discovery and subsequent public CDP frames. */
function holdOfflineDiscovery(fixture: RelayFixture) {
	const bridge = fixture.server.bridge;
	const connected = bridge.cdpConnected;
	const message = bridge.cdpMessage;
	const closed = bridge.extClosed;
	const discovery = Promise.withResolvers<void>();
	const offline = Promise.withResolvers<void>();
	const configured = Promise.withResolvers<void>();
	const fifo: Array<{ conn: number; raw: string }> = [];
	let acquiring: number | undefined;
	let discoverId: number | undefined;
	let autoAttachId: number | undefined;
	const replied = new Set<number>();
	const offlineReplies: Array<{ id: number; ready: boolean; result: unknown; error: unknown }> = [];
	let holding = true;
	let restored = false;
	function observe(conn: number, raw: string) {
		if (restored || conn !== acquiring) return;
		const reply = JSON.parse(raw) as { id?: number; error?: unknown; result?: unknown };
		if (reply.id !== discoverId && reply.id !== autoAttachId) return;
		if (reply.id !== undefined) {
			offlineReplies.push({ id: reply.id, ready: bridge.ready, result: reply.result, error: reply.error });
			replied.add(reply.id);
		}
		if (
			discoverId !== undefined &&
			autoAttachId !== undefined &&
			replied.has(discoverId) &&
			replied.has(autoAttachId)
		) {
			configured.resolve();
		}
	}
	bridge.cdpConnected = (socket, claim) => {
		let conn = 0;
		conn = connected.call(
			bridge,
			{
				send(raw) {
					observe(conn, raw);
					socket.send(raw);
				},
				close() {
					socket.close();
				},
			},
			claim,
		);
		return conn;
	};
	function forward(conn: number, raw: string) {
		const command = JSON.parse(raw) as { id?: number; method?: string; sessionId?: string };
		if (conn === acquiring && !command.sessionId && command.method === "Target.setAutoAttach") {
			autoAttachId = command.id;
		}
		message.call(bridge, conn, raw);
	}
	bridge.cdpMessage = (conn, raw) => {
		const command = JSON.parse(raw) as { id?: number; method?: string; sessionId?: string };
		if (acquiring === undefined && !command.sessionId && command.method === "Target.setDiscoverTargets") {
			acquiring = conn;
			discoverId = command.id;
			discovery.resolve();
		}
		if (holding && conn === acquiring) fifo.push({ conn, raw });
		else forward(conn, raw);
	};
	bridge.extClosed = socket => {
		closed.call(bridge, socket);
		if (acquiring !== undefined && !bridge.ready) offline.resolve();
	};
	return {
		discovery: discovery.promise,
		offline: offline.promise,
		configured: configured.promise,
		assertConfigured() {
			expect(offlineReplies).toHaveLength(2);
			for (const reply of offlineReplies) {
				expect(reply.ready).toBeFalse();
				expect(reply.error).toBeUndefined();
				expect(reply.result).toEqual({});
			}
		},
		async forwardOffline() {
			expect(acquiring).toBeDefined();
			expect(bridge.ready).toBeFalse();
			for (;;) {
				const frame = fifo.shift();
				if (!frame) break;
				expect(bridge.ready).toBeFalse();
				forward(frame.conn, frame.raw);
				for (let hop = 0; hop < 12; hop++) await Promise.resolve();
			}
			holding = false;
		},
		restore() {
			restored = true;
			bridge.cdpConnected = connected;
			bridge.cdpMessage = message;
			bridge.extClosed = closed;
			for (const frame of fifo.splice(0)) message.call(bridge, frame.conn, frame.raw);
		},
	};
}

/**
 * A stand-in password manager running `contentScript` on the fixture site, which may draw its `menu.html` and
 * `notification.html` into the page as chrome-extension:// frames.
 */
async function writeStandInVault(contentScript: string): Promise<{ vaultDir: string; vaultId: string }> {
	const vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-vault-"));
	tempDirs.push(vaultDir);
	const files: Record<string, string> = {
		"manifest.json": JSON.stringify({
			manifest_version: 3,
			name: "Stand-in vault",
			version: "1.0",
			content_scripts: [{ matches: ["http://127.0.0.1/*"], js: ["content.js"], run_at: "document_start" }],
			web_accessible_resources: [{ resources: ["menu.html", "notification.html"], matches: ["http://127.0.0.1/*"] }],
		}),
		"menu.html": "<button>Fill</button>",
		"notification.html": "<title>Vault: save login</title><h3>Save login?</h3><button>Save</button>",
		// A page the vault does not expose to sites, so no site can frame it.
		"private.html": "<title>Vault private</title>",
		"content.js": contentScript,
	};
	for (const file in files) await Bun.write(path.join(vaultDir, file), files[file]!);
	const vaultId = await unpackedExtensionId(vaultDir);
	if (!vaultId) throw new Error("Missing stand-in vault directory");
	return { vaultDir, vaultId };
}

/** The text a call showed the agent, or the error it failed with. */
const shown = (result: { displays: Array<{ type: string; text?: string }> }) =>
	result.displays.map(display => display.text ?? "").join("\n");

/** How often `text` holds `part`. */
const occurrences = (text: string, part: string) => text.split(part).length - 1;

/**
 * What the calls on tab `name` showed, starting with what `told` holds so far, until one names `extensionId` and then
 * one more: the relay reports what it hid while the calls go on, so a later call may carry it. At most 20 more calls.
 */
async function untilNamed(name: string, extensionId: string, ...told: string[]): Promise<string[]> {
	for (let call = 0; call < 20 && !told.some(text => text.includes(extensionId)); call++) {
		told.push(shown(await run(name, "return await tab.title();")));
	}
	told.push(shown(await run(name, "return await tab.title();")));
	return told;
}

/** The iframes in `page`, closed shadow roots included, that the relay emptied: they carry its blank `srcdoc`. */
async function emptiedFrames(page: Page): Promise<number> {
	const cdp = await page.createCDPSession();
	try {
		const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
		let count = 0;
		const visit = (node: Protocol.DOM.Node) => {
			if (node.nodeName === "IFRAME" && node.attributes?.some((name, i) => i % 2 === 0 && name === "srcdoc"))
				count++;
			for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) visit(child);
		};
		visit(root);
		return count;
	} finally {
		await cdp.detach();
	}
}

describe.skipIf(!CHROMIUM_AVAILABLE)("relay tab ownership", () => {
	it("keeps another connection's cross-site frame alive when a page disables auto-attach", async () => {
		await withRelay(async ({ fixture }) => {
			const source = await fixture.browser.newPage();
			await source.goto(`${fixture.origin}/framed`);
			const first = await puppeteer.connect({ browserURL: fixture.cdpUrl });
			const second = await puppeteer.connect({ browserURL: fixture.cdpUrl });
			try {
				const firstPage = (await first.pages()).find(page => page.url() === source.url())!;
				const secondPage = (await second.pages()).find(page => page.url() === source.url())!;
				const frame = secondPage.frames().find(frame => frame.parentFrame())!;
				const frameTitle = () =>
					frame.client.send("Runtime.evaluate", { expression: "document.title", returnByValue: true });
				expect(await frameTitle()).toMatchObject({ result: { value: "Download" } });
				const detached: string[] = [];
				secondPage.mainFrame().client.on("Target.detachedFromTarget", event => detached.push(event.sessionId));

				await firstPage.mainFrame().client.send("Target.setAutoAttach", {
					autoAttach: false,
					waitForDebuggerOnStart: false,
					flatten: true,
				});
				// A command on the surviving child proves Chrome did not tear down its shared session.
				expect(await frameTitle()).toMatchObject({ result: { value: "Download" } });
				expect(detached).toEqual([]);
			} finally {
				await first.disconnect();
				await second.disconnect();
			}
		});
	});

	it("opens default relay tabs in the background and closes them, leaving borrowed pages open", async () => {
		await withRelay(async ({ fixture, open, chromeTab }) => {
			const human = await fixture.browser.newPage();
			const humanUrl = `${fixture.origin}/human`;
			await human.goto(humanUrl);
			await human.bringToFront();
			const activeUrl = () =>
				fixture.inExtension(
					"chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(tabs => tabs[0]?.url)",
				);
			const first = await open("first", { url: "/first" });
			// An open that adopted the selected tab would have navigated it to the `url`.
			expect(human.url()).toBe(humanUrl);
			const second = await open("second", { url: "/second" });
			expect(first.tab.targetId).not.toBe(second.tab.targetId);
			expect(human.url()).toBe(humanUrl);
			expect(await human.title()).toBe("Human sentinel");
			const firstId = chromeTabId(first.tab.targetId);
			const expectUnselected = async () => {
				// The user's tab stays selected; the owned tabs were created unselected.
				expect(await activeUrl()).toBe(humanUrl);
				expect(await chromeTab(firstId)).toEqual({ active: false });
			};
			await expectUnselected();

			expect(
				(await run(first.name, "await tab.click('button'); return await tab.text('button');")).returnValue,
			).toBe("clicked");
			// Hover waits for a rendered frame, which a hidden tab never produces: this passes only while the
			// unselected tab is focus-emulated.
			expect(
				(await run(first.name, "await tab.hover('#hover'); return await tab.text('#hover');")).returnValue,
			).toBe("hovered");
			// A screenshot of the unselected tab is captured in place: it never selects the tab.
			expect((await run(first.name, "return typeof (await tab.screenshot());")).returnValue).toBe("string");
			await expectUnselected();

			await releaseTab(first.name);
			expect(await chromeTab(firstId)).toBeNull();
			expect(await human.title()).toBe("Human sentinel");
			expect((await run(second.name, "return await tab.title();")).returnValue).toBe("Second");

			// `target` borrows the user's page; closing releases it without closing it.
			const borrowed = await open("borrowed", { target: "Human sentinel" });
			expect(borrowed.tab.targetId).not.toBe(first.tab.targetId);
			await releaseTab(borrowed.name);
			expect(human.isClosed()).toBeFalse();
			expect(await human.title()).toBe("Human sentinel");
		});
	}, 60_000);

	it("opens a default tab in the browser of the tab omp used last, not the first selected one", async () => {
		const secondHello = Promise.withResolvers<void>();
		let hellos = 0;
		await withRelay(
			async ({ fixture, open }) => {
				// The first browser shows the first selected tab, which a new tab would otherwise follow.
				const human = await fixture.browser.newPage();
				await human.goto(`${fixture.origin}/human`);
				await human.bringToFront();
				/** The browser a relay target id belongs to (`PAGE<browser>.<tab>`). */
				const browserOf = ({ tab }: { tab: { targetId: string } }) =>
					tab.targetId.slice(4, tab.targetId.lastIndexOf("."));
				// Borrowing waits until the relay lists the tab, so the first browser's selected tab is listed first.
				const inFirst = await open("near-human", { target: "Human sentinel" });
				const other = await fixture.launchBrowser();
				// The relay announces a browser's tabs to connected clients only as they change after its hello.
				await secondHello.promise;
				await (await other.browser.newPage()).goto(`${fixture.origin}/first`);
				const inSecond = await open("near-other", { target: "First" });
				expect(browserOf(inSecond)).not.toBe(browserOf(inFirst));
				expect(browserOf(await open("near-own", { url: "/second" }))).toBe(browserOf(inSecond));
			},
			message => {
				if (message === "extension connected" && ++hellos === 2) secondHello.resolve();
			},
		);
	}, 60_000);

	// The forced case of the row above: omp's client starts discovery while the relay is offline, and the browser's
	// hello comes only after the client configured. The relay drops the extension's socket and holds the hello of the
	// socket the native host links again, so the client hears of the selected tab only from the hello's catch-up.
	it("opens a default tab in the last-used browser after discovery starts while its extension is offline", async () => {
		const adopted = new Set<string>();
		const secondBrowser = Promise.withResolvers<void>();
		let firstInstance: string | undefined;
		const ext = extSocketProxy();
		const fixture = await launchRelayFixture(
			(message, data) => {
				if (message !== "extension connected" || typeof data?.instanceId !== "string") return;
				adopted.add(data.instanceId);
				firstInstance ??= data.instanceId;
				if (data.instanceId !== firstInstance) secondBrowser.resolve();
			},
			[],
			ext.install,
		);
		const names = [
			`relay-forced-near-human-${process.pid}`,
			`relay-forced-near-other-${process.pid}`,
			`relay-forced-near-own-${process.pid}`,
		];
		const browserOf = (targetId: string) => targetId.slice(4, targetId.lastIndexOf("."));
		const abort = new AbortController();
		let relay: BrowserHandle | undefined;
		let acquiring: Promise<BrowserHandle> | undefined;
		let gate: { restore(): void } | undefined;
		let helloHeld = false;
		let helloReleased = false;
		let fixtureClosed = false;
		const acquisitionFailed = Promise.withResolvers<never>();
		void acquisitionFailed.promise.catch(() => undefined);
		try {
			const human = await fixture.browser.newPage();
			await human.goto(`${fixture.origin}/human`);
			await human.bringToFront();
			await listedAt(fixture, ext, `${fixture.origin}/human`);
			expect(fixture.server.bridge.listTargets()).toContainEqual(
				expect.objectContaining({ url: `${fixture.origin}/human` }),
			);
			expect(firstInstance).toBeDefined();
			expect(adopted.size).toBe(1);
			const held = ext.holdAll({ instance: firstInstance! });
			const controller = holdOfflineDiscovery(fixture);
			gate = controller;
			acquiring = acquireBrowser(
				{ kind: "relay", cdpUrl: fixture.cdpUrl },
				{ cwd: process.cwd(), signal: abort.signal },
			);
			void acquiring.catch(error => acquisitionFailed.reject(error));
			await Promise.race([controller.discovery, acquisitionFailed.promise]);
			// The relay drops browser one's socket; its native host links again by itself.
			ext.close();
			await Promise.race([controller.offline, acquisitionFailed.promise]);
			expect(fixture.server.bridge.ready).toBeFalse();
			await Promise.race([held, acquisitionFailed.promise]);
			helloHeld = true;
			await controller.forwardOffline();
			await Promise.race([controller.configured, acquisitionFailed.promise]);
			controller.assertConfigured();
			relay = await acquiring;
			expect(fixture.server.bridge.ready).toBeFalse();
			ext.release();
			helloReleased = true;
			expect(fixture.server.bridge.ready).toBeTrue();
			const firstBorrow = acquireTab(names[0]!, relay, { target: "Human sentinel", timeoutMs: 15_000 });
			await expect(firstBorrow.then(result => typeof result.tab.targetId)).resolves.toBe("string");
			const inFirst = await firstBorrow;
			const other = await fixture.launchBrowser();
			await secondBrowser.promise;
			await (await other.browser.newPage()).goto(`${fixture.origin}/first`);
			let inSecond: AcquireTabResult;
			try {
				inSecond = await acquireTab(names[1]!, relay, { target: "First", timeoutMs: 15_000 });
			} catch (error) {
				throw new Error(
					`second borrow (acquireTab #2): ${error instanceof Error ? error.message : String(error)}`,
					{ cause: error },
				);
			}
			expect(browserOf(inSecond.tab.targetId)).not.toBe(browserOf(inFirst.tab.targetId));
			let owned: AcquireTabResult;
			try {
				owned = await acquireTab(names[2]!, relay, { url: `${fixture.origin}/second`, timeoutMs: 15_000 });
			} catch (error) {
				throw new Error(`owned create (acquireTab #3): ${error instanceof Error ? error.message : String(error)}`, {
					cause: error,
				});
			}
			expect(browserOf(owned.tab.targetId)).toBe(browserOf(inSecond.tab.targetId));
		} finally {
			abort.abort();
			try {
				gate?.restore();
				// Let what the relay held reach it, as the worker's held hello would go on.
				if (helloHeld && !helloReleased) ext.release();
			} finally {
				try {
					if (!relay && acquiring) {
						try {
							await fixture.close();
						} finally {
							fixtureClosed = true;
							relay = await acquiring.catch(() => undefined);
						}
					}
					for (const name of names) await releaseTab(name).catch(() => undefined);
					if (relay) await releaseBrowser(relay, { kill: false });
				} finally {
					if (!fixtureClosed) await fixture.close();
				}
			}
		}
	}, 60_000);

	it("closes an owned tab Chrome refuses to close at first", async () => {
		await withRelay(async ({ fixture, open, chromeTab }) => {
			const { tab, name } = await open("refused-close", { url: "/first" });
			// A release sends two closes (the worker's, then the supervisor's by id); Chrome refuses the first two tries.
			await fixture.inExtension('chrome.runtime.sendMessage({ op: "refuseRemoves", count: 2 })');
			await releaseTab(name);
			// The close returned with the tab gone.
			expect(await chromeTab(chromeTabId(tab.targetId))).toBeNull();
		});
	}, 60_000);

	it("leaves a persist tab open in the user's browser when its session ends and closes the others", async () => {
		await withRelay(async ({ fixture, open, chromeTab }) => {
			const owner = `relay-session-${process.pid}`;
			const kept = await open("persist", { url: "/first", ownerSessionId: owner, persist: true });
			const closed = await open("plain", { url: "/second", ownerSessionId: owner });
			// What session dispose runs.
			expect(await releaseTabsForOwner(owner, { kill: true })).toBe(2);
			const keptTabId = chromeTabId(kept.tab.targetId);
			expect(await fixture.inExtension(`chrome.tabs.get(${keptTabId}).then(tab => tab.url)`)).toBe(
				`${fixture.origin}/first`,
			);
			expect(await chromeTab(chromeTabId(closed.tab.targetId))).toBeNull();
			expect(getTabsMapForTest().has(kept.name)).toBeFalse();
		});
	}, 60_000);

	it("closes a persist tab whose close joins its session's end", async () => {
		await withRelay(async ({ open, chromeTab }) => {
			const owner = `relay-joined-session-${process.pid}`;
			const { tab, name } = await open("joined-close", { url: "/first", ownerSessionId: owner, persist: true });
			const ending = releaseTabsForOwner(owner, { kill: true });
			expect(await releaseTab(name)).toBe(true);
			await ending;
			expect(await chromeTab(chromeTabId(tab.targetId))).toBeNull();
		});
	}, 60_000);

	it("closes a persist tab when its close joins after the keep decision and browser disconnect", async () => {
		await withRelay(async ({ connect, open, chromeTab }) => {
			const relay = await connect();
			if (!("browser" in relay)) throw new Error("Expected relay Chromium");
			const owner = `relay-late-session-${process.pid}`;
			const { tab, name } = await open("late-close", { url: "/first", ownerSessionId: owner, persist: true });
			const disconnect = relay.browser.disconnect.bind(relay.browser);
			let closing: Promise<boolean> | undefined;
			// releaseBrowser disconnects only after the supervisor has decided to keep the page.
			relay.browser.disconnect = () => {
				const disconnected = disconnect();
				closing = releaseTab(name);
				return disconnected;
			};
			try {
				await releaseTabsForOwner(owner, { kill: true });
				expect(closing).toBeDefined();
				expect(await closing).toBe(true);
				expect(await chromeTab(chromeTabId(tab.targetId))).toBeNull();
			} finally {
				relay.browser.disconnect = disconnect;
			}
		});
	}, 60_000);

	it("empties a password manager's menu only in the tab omp drives", async () => {
		// A stand-in password manager: a focused password field opens its inline menu, a chrome-extension:// frame in
		// a closed shadow root, the way 1Password draws it.
		const { vaultDir, vaultId } = await writeStandInVault(
			`document.addEventListener("focusin", event => {
	if (event.target.type !== "password" || document.querySelector("vault-menu")) return;
	const host = document.createElement("vault-menu");
	const menu = document.createElement("iframe");
	menu.src = chrome.runtime.getURL("menu.html");
	host.attachShadow({ mode: "closed" }).append(menu);
	document.body.append(host);
});`,
		);
		await withRelay(
			async ({ fixture, open }) => {
				const menuOpen = (page: Page) => page.frames().some(frame => frame.url().startsWith("chrome-extension://"));
				const driven = await fixture.browser.newPage();
				await driven.goto(`${fixture.origin}/login?who=driven`);
				// The user's own tab has its menu open when omp connects.
				const user = await fixture.browser.newPage();
				await user.goto(`${fixture.origin}/login?who=user`);
				await user.focus("#pw");
				await user.waitForFrame(frame => frame.url().startsWith("chrome-extension://"));
				const { name } = await open("vault", { target: "Login driven", timeoutMs: 20_000 });
				const fill = "await tab.fill('#pw', 'secret'); return await tab.value('#pw');";
				// Focusing the field opens the menu, and Chrome detaches omp from the tab during the call.
				const failed = await run(name, fill).then(shown, (error: unknown) => String(error));
				const filled = await run(name, fill);
				expect(filled.returnValue).toBe("secret");
				// A call names what omp hid, once: that call, the next or a later one, as the relay reports it. Chrome can
				// also drop omp as the menu starts loading and that load then never commit: omp hid nothing, and says nothing.
				if ((await emptiedFrames(driven)) > 0) {
					const told = await untilNamed(name, vaultId, failed, shown(filled));
					expect(occurrences(told.join("\n"), vaultId)).toBe(1);
					expect(told.join("\n")).toContain(`"menu.html"`);
					expect(told.at(-1)).not.toContain(vaultId);
				} else {
					expect(`${failed}\n${shown(filled)}\n${shown(await run(name, fill))}`).not.toContain(vaultId);
				}
				// The menu opened, and its frame was emptied.
				expect(await driven.$("vault-menu")).not.toBeNull();
				expect(menuOpen(driven)).toBeFalse();
				// Chrome refused the relay the user's tab too, yet its menu there is left alone.
				expect(menuOpen(user)).toBeTrue();
			},
			undefined,
			[vaultDir],
		);
	}, 60_000);

	it("says once what it hid when a submit opens a password manager's save card", async () => {
		const { vaultDir, vaultId } = await writeStandInVault(
			`document.addEventListener("submit", () => {
	const card = document.createElement("vault-notification");
	const frame = document.createElement("iframe");
	frame.src = chrome.runtime.getURL("notification.html");
	card.attachShadow({ mode: "closed" }).append(frame);
	document.documentElement.append(card);
}, true);`,
		);
		await withRelay(
			async ({ fixture, open }) => {
				const { name } = await open("vault-submit", { url: "/login?who=submit", timeoutMs: 20_000 });
				const page = (await fixture.browser.pages()).find(page => page.url().includes("who=submit"));
				if (!page) throw new Error("omp's tab is gone");
				// The page adds frames of its own as the card opens, so one sweep empties them with it: one to an extension
				// that is not installed, one to a vault page no site may load, and one whose `src` carries page text.
				await page.evaluate(`document.addEventListener("submit", () => {
	for (const src of ["chrome-extension://${"p".repeat(32)}/decoy.html", "chrome-extension://${vaultId}/private.html", "chrome-extension://${vaultId}/Page text/../notification.html"]) {
		const frame = document.createElement("iframe");
		frame.src = src;
		document.body.append(frame);
	}
});`);
				const submitted = await run(name, "await tab.click('#go');").then(shown, (error: unknown) => String(error));
				const firstRead = await run(name, "return await tab.title();").then(
					result => {
						expect(result.returnValue).toBe("Signed in");
						return shown(result);
					},
					(error: unknown) => {
						if (!(error instanceof Error) || !error.message.includes("omp could not reattach to the tab"))
							throw error;
						return error.message;
					},
				);
				// A blocked decoy can finish on Chrome's internal error document, which still refuses debugging.
				// Check the submitted document from the fixture before navigating away, not by retrying a refused read.
				// Poll: puppeteer's waitForFrame re-checks only on a frame attach or navigation, and the last frame to
				// settle may bring neither.
				const frameUrls = () =>
					page
						.mainFrame()
						.childFrames()
						.map(frame => frame.url());
				const settledBy = Date.now() + 10_000;
				while (
					!(
						frameUrls().length === 4 &&
						frameUrls().every(url => url === "about:srcdoc" || url === "chrome-error://chromewebdata/")
					)
				) {
					if (Date.now() > settledBy)
						throw new Error(`the page's frames never settled: ${JSON.stringify(frameUrls())}`);
					await Bun.sleep(50);
				}
				expect(await page.title()).toBe("Signed in");
				expect(page.frames().filter(frame => frame.url().startsWith("chrome-extension://"))).toEqual([]);
				await page.goto(`${fixture.origin}/second`);
				const nextPage = await run(name, "return await tab.title();");
				expect(nextPage.returnValue).toBe("Second");
				const notices = await untilNamed(name, vaultId, submitted, firstRead, shown(nextPage));
				const transcript = notices.join("\n");
				// The card's page, once, by the title the vault gave it.
				expect(occurrences(transcript, vaultId)).toBe(1);
				expect(transcript).toContain(`"notification.html"`);
				expect(transcript).toContain(`"Vault: save login"`);
				expect(notices.at(-1)).not.toContain(vaultId);
				// The page's frames to an extension that is not installed, or to a page the vault does not expose, are emptied
				// but never reported: they could not have shown that extension's page. A `/../` in a planted `src` still
				// loads the vault's page; only the URL that loaded is reported.
				for (const hidden of ["decoy.html", "private.html", "Page text"]) expect(transcript).not.toContain(hidden);
			},
			undefined,
			[vaultDir],
		);
	}, 60_000);

	it("closes an owned relay tab whose debugger the user dismissed", async () => {
		const detached = Promise.withResolvers<void>();
		let ownedTabId = 0;
		await withRelay(
			async ({ fixture, open, chromeTab }) => {
				const human = await fixture.browser.newPage();
				await human.goto(`${fixture.origin}/human`);
				const other = await open("detached-other", { url: "/second", timeoutMs: 20_000 });
				const { tab, name } = await open("detached", { url: "/first", timeoutMs: 20_000 });
				ownedTabId = chromeTabId(tab.targetId);
				const listed = () => fixture.server.bridge.listTargets().some(target => target.id === tab.targetId);
				expect(listed()).toBeTrue();
				// Replay the infobar dismissal through the extension's real listener.
				expect(
					await fixture.inExtension(`chrome.runtime.sendMessage({ op: "dismissDebugger", tabId: ${ownedTabId} })`),
				).toEqual({});
				await detached.promise;
				expect(listed()).toBeFalse();
				expect(await chromeTab(ownedTabId)).not.toBeNull();
				await releaseTab(name);
				expect(await chromeTab(ownedTabId)).toBeNull();
				expect(await chromeTab(chromeTabId(other.tab.targetId))).not.toBeNull();
				expect(await human.title()).toBe("Human sentinel");
			},
			(message, data) => {
				if (
					message === "tab detached" &&
					typeof data?.tabKey === "string" &&
					data.tabKey.endsWith(`:${ownedTabId}`)
				)
					detached.resolve();
			},
		);
	}, 60_000);

	it("reports a relay tab's downloads at the path Chrome saved them to, each its own file even when a later one finishes first", async () => {
		await withRelay(async ({ fixture, open }) => {
			const { name } = await open("download", { url: "/download" });
			const waitForDownload = async () =>
				(await run(name, "return await tab.waitForDownload({ timeout: 10000 });", 20_000))
					.returnValue as BrowserDownload;
			// Clicked before any wait: the tab tracks downloads from the moment it opens. The download finishes before
			// the wait starts, the way it does on a fast machine.
			await run(name, "await tab.click('#report');", 20_000);
			const finishedBy = Date.now() + 10_000;
			while (((await run(name, "return (await tab.downloads()).length;")).returnValue as number) === 0) {
				if (Date.now() > finishedBy) throw new Error("the download did not finish");
				await Bun.sleep(20);
			}
			const download = await waitForDownload();
			expect(download).toEqual({
				path: path.join(fixture.downloads, "report.csv"),
				suggestedFilename: "report.csv",
				filename: "report.csv",
				url: `${fixture.origin}/report.csv`,
				finalUrl: `${fixture.origin}/report.csv`,
				mimeType: "text/csv",
				bytes: 8,
				state: "complete",
			});
			expect(await Bun.file(download.path).text()).toBe("a,b\n1,2\n");
			// The wait let the site start several downloads without Chrome's prompt.
			expect(
				await fixture.inExtension(
					`chrome.contentSettings.automaticDownloads.get({ primaryUrl: ${JSON.stringify(`${fixture.origin}/`)} }).then(found => found.setting)`,
				),
			).toBe("allow");

			// From a cross-site frame.
			await run(
				name,
				`await tab.goto(${JSON.stringify(`${fixture.origin}/framed`)}); await (await tab.frame('iframe')).click('#report');`,
				20_000,
			);
			const framed = await waitForDownload();
			expect(framed.url).toBe(`http://localhost:${new URL(fixture.origin).port}/report.csv`);
			expect(framed.path).toBe(path.join(fixture.downloads, "report (1).csv"));
			expect((await run(name, "return await tab.downloads();")).returnValue).toEqual([download, framed]);

			// Two downloads of one URL: Chrome names the first `held.csv` and the second `held (1).csv`; the second
			// finishes first.
			await run(
				name,
				`await tab.goto(${JSON.stringify(`${fixture.origin}/download`)}); await tab.click('#held');`,
				20_000,
			);
			const first = await fixture.heldDownload(0);
			await run(name, "await tab.click('#held');", 20_000);
			const second = await fixture.heldDownload(1);
			second.resolve();
			expect((await waitForDownload()).path).toBe(path.join(fixture.downloads, "held (1).csv"));
			first.resolve();
			const earlier = await waitForDownload();
			expect(earlier.path).toBe(path.join(fixture.downloads, "held.csv"));
			expect(await Bun.file(earlier.path).text()).toBe("a,b\n1,2\n");

			// From a tab the link opened, which Chrome turns into the download and closes: no page of omp's reports it.
			await run(
				name,
				`await tab.goto(${JSON.stringify(`${fixture.origin}/download`)}); await tab.click('#popup');`,
				20_000,
			);
			const popped = await waitForDownload();
			expect(popped).toMatchObject({ url: `${fixture.origin}/report.csv`, state: "complete" });
			expect(await Bun.file(popped.path).text()).toBe("a,b\n1,2\n");

			// A wait names the file Chrome saves, and moves it to the caller's folder.
			const wanted = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-wanted-"));
			tempDirs.push(wanted);
			const placed = (
				await run(
					name,
					`const pending = tab.waitForDownload({ dir: ${JSON.stringify(wanted)}, filename: "march.csv", timeout: 10000 }); await tab.click('#report'); return await pending;`,
					20_000,
				)
			).returnValue as BrowserDownload;
			expect(placed).toMatchObject({
				path: path.join(wanted, "march.csv"),
				filename: "march.csv",
				state: "complete",
			});
			expect(await Bun.file(placed.path).text()).toBe("a,b\n1,2\n");
		});
	}, 60_000);

	it("saves a PDF a link opens in the tab as the tab's download", async () => {
		await withRelay(async ({ fixture, open }) => {
			const { name, tab } = await open("pdf", { url: "/download" });
			const pdfUrl = `${fixture.origin}/statement.pdf`;
			// Chrome detaches omp as the tab opens its PDF viewer, which may fail this call.
			const clicked = await run(name, "await tab.click('#pdf');", 20_000).then(shown, (error: unknown) =>
				String(error),
			);
			expect(clicked).toContain(pdfUrl);
			// The call can end on the PDF's response, before the viewer commits; leaving then would cancel it, and the
			// tab would never have shown the PDF.
			await fixture.inExtension(`(() => {
	const { promise, resolve } = Promise.withResolvers();
	const tabId = ${chromeTabId(tab.targetId)};
	const settle = tab => {
		if (tab.url !== ${JSON.stringify(pdfUrl)}) return;
		chrome.tabs.onUpdated.removeListener(updated);
		resolve(true);
	};
	const updated = (id, _change, tab) => id === tabId && settle(tab);
	chrome.tabs.onUpdated.addListener(updated);
	chrome.tabs.get(tabId).then(settle);
	return promise;
})()`);
			await run(name, `await tab.goto(${JSON.stringify(`${fixture.origin}/download`)});`, 20_000);
			const result = await run(name, "return await tab.waitForDownload({ timeout: 10000 });", 20_000);
			const saved = result.returnValue as BrowserDownload;
			expect(saved).toMatchObject({ mimeType: "application/pdf", state: "complete" });
			expect(await Bun.file(saved.path).text()).toBe(PDF);
		});
	}, 60_000);

	it("saves a file the page fetches with the user's session", async () => {
		await withRelay(async ({ fixture, open }) => {
			const { name } = await open("fetch-file", { url: "/download" });
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-fetch-"));
			tempDirs.push(dir);
			const fetched = (
				await run(name, `return await tab.fetchFile("/report.csv", { dir: ${JSON.stringify(dir)} });`, 20_000)
			).returnValue as BrowserDownload;
			expect(fetched).toEqual({
				path: path.join(dir, "report.csv"),
				suggestedFilename: "report.csv",
				filename: "report.csv",
				url: "/report.csv",
				finalUrl: `${fixture.origin}/report.csv`,
				mimeType: "text/csv",
				bytes: 8,
				state: "complete",
			});
			expect(await Bun.file(fetched.path).text()).toBe("a,b\n1,2\n");
			expect((await run(name, "return await tab.downloads();")).returnValue).toEqual([fetched]);
		});
	}, 60_000);
});

describe.skipIf(!CHROMIUM_AVAILABLE)("owned tab recovery", () => {
	it("keeps an owned target alive after a failed recovery init so a retry can adopt it", async () => {
		const launched = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
		if (!("browser" in launched)) throw new Error("Expected Chromium");
		const page = await launched.browser.newPage();
		await page.goto("data:text/html,<title>Recovery sentinel</title>");
		const target = page.target();
		if (!("_targetId" in target) || typeof target._targetId !== "string") throw new Error("Missing target ID");
		const payload: WorkerInitPayload = {
			mode: "attach",
			browserWSEndpoint: launched.wsEndpoint,
			safeDir: getPuppeteerDir(),
			uploadDir: "/tmp/omp-uploads-test",
			page: { kind: "owned", targetId: target._targetId },
			recover: true,
		};
		const downloadDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-recovery-download-"));
		tempDirs.push(downloadDir);
		const blockedDownloadPath = path.join(downloadDir, "not-a-directory");
		await Bun.write(blockedDownloadPath, "existing file");
		const failed = startWorker({ ...payload, downloadsPath: blockedDownloadPath });
		let retried: TestWorker | undefined;
		try {
			expect((await failed.outcome).type).toBe("init-failed");
			expect(page.isClosed()).toBeFalse();
			retried = startWorker(payload);
			const ready = await retried.outcome;
			if (ready.type !== "ready") throw new Error("Expected the retry to adopt the owned target");
			expect(ready.info.targetId).toBe(target._targetId);
			await retried.close();
			retried = undefined;
			// Closing the worker that owns the page closes it. Ask Chrome: this connection's `page`
			// learns of the close only once its own target event arrives.
			const cdp = await launched.browser.target().createCDPSession();
			const { targetInfos } = await cdp.send("Target.getTargets");
			await cdp.detach();
			expect(targetInfos.map(info => info.targetId)).not.toContain(target._targetId);
		} finally {
			await retried?.close();
			await failed.close();
			await page.close().catch(() => undefined);
			await releaseBrowser(launched, { kill: true });
		}
	}, 30_000);
});

describe.skipIf(!CHROMIUM_AVAILABLE)("relay extension socket", () => {
	/** The relay's hellos: `next()` resolves at the first hello after the call. */
	function helloWatch() {
		let hello = Promise.withResolvers<void>();
		return {
			log(message: string) {
				if (message === "extension connected") hello.resolve();
			},
			next(): Promise<void> {
				hello = Promise.withResolvers<void>();
				return hello.promise;
			},
		};
	}

	/** `withRelay` with a proxy on the relay's extension sockets and an in-process CDP client, closed at the end. */
	async function withProxiedRelay(
		body: (relay: RelayCase & { ext: ExtSocketProxy; client: RelayClient }) => Promise<void>,
	): Promise<void> {
		const ext = extSocketProxy();
		await withRelay(
			async relay => {
				const client = relayClient(relay.fixture);
				try {
					await body({ ...relay, ext, client });
				} finally {
					client.close();
				}
			},
			undefined,
			undefined,
			ext.install,
		);
	}

	// The relay's attach of a new tab for an auto-attaching client dies with the socket the relay drops. A lost socket
	// is not Chrome refusing the tab: taken for one, it hid the tab until its URL changed.
	it("attaches a tab whose auto-attach was cut off when the relay dropped the extension's socket", async () => {
		const hellos = helloWatch();
		const ext = extSocketProxy();
		await withRelay(
			async ({ fixture, connect, open }) => {
				await connect();
				ext.swallowRpc("attach");
				await (await fixture.browser.newPage()).goto(`${fixture.origin}/second`);
				const tabId = (await fixture.inExtension(
					'chrome.tabs.query({}).then(tabs => tabs.find(tab => tab.url.endsWith("/second")).id)',
				)) as number;
				// The attach never reaches the worker, so Chrome never attaches the tab.
				await ext.whenRpc(rpc => rpc.op === "attach" && rpc.tabId === tabId && rpc.swallowed);
				const helloed = hellos.next();
				ext.close();
				// The native host linked again, and the worker said hello on the new socket.
				await helloed;
				expect(fixture.server.bridge.listTargets().map(target => target.url)).toContain(`${fixture.origin}/second`);
				const { tab } = await open("cut-off", { target: "Second" });
				expect(chromeTabId(tab.targetId)).toBe(tabId);
			},
			hellos.log,
			undefined,
			ext.install,
		);
	}, 60_000);

	// The worker's debugger attachment outlives its link, and the user ends it while the new socket's hello waits at
	// the relay: the worker's report comes first. Dropped, the hello's word that the tab is attached wins, so the relay
	// keeps offering a tab the user refused, and the client's session on it never ends.
	it("hears of a user detach that reaches the relay before the extension's hello on its new socket", async () => {
		await withProxiedRelay(async ({ fixture, ext, client }) => {
			await (await fixture.browser.newPage()).goto(`${fixture.origin}/second`);
			const tabId = chromeTabId((await listedAt(fixture, ext, `${fixture.origin}/second`)).id);
			const sessionId = await attachPage(fixture, client, tabId);
			const held = ext.holdHello();
			ext.close();
			// The new link adopted the attachment the old one left.
			expect((await held).attachedTabIds).toContain(tabId);
			expect(
				await fixture.inExtension(`chrome.runtime.sendMessage({ op: "dismissDebugger", tabId: ${tabId} })`),
			).toEqual({});
			await ext.whenPassed(frame => frame.t === "detached" && frame.tabId === tabId);
			ext.release();
			expect(fixture.server.bridge.listTargets().map(target => target.url)).not.toContain(
				`${fixture.origin}/second`,
			);
			const ended = client.messages.filter(
				message => message.method === "Target.detachedFromTarget" && message.params?.sessionId === sessionId,
			);
			expect(ended).toHaveLength(1);
		});
	}, 60_000);

	// The worker's debugger attachment outlives its link, and the page logs while the new socket's hello waits at the
	// relay: the worker sends the event first. Dropped, the client whose session enabled Runtime never sees the log.
	it("passes on a page event that reaches the relay before the extension's hello on its new socket", async () => {
		await withProxiedRelay(async ({ fixture, ext, client }) => {
			const page = await fixture.browser.newPage();
			await page.goto(`${fixture.origin}/second`);
			const tabId = chromeTabId((await listedAt(fixture, ext, `${fixture.origin}/second`)).id);
			const sessionId = await attachPage(fixture, client, tabId);
			expect((await client.call("Runtime.enable", {}, sessionId)).error).toBeUndefined();
			const held = ext.holdHello();
			ext.close();
			await held;
			const line = "logged while the hello is held";
			await page.evaluate(text => console.log(text), line);
			await ext.whenPassed(frame => frame.t === "cdpEvent" && JSON.stringify(frame.params ?? {}).includes(line));
			ext.release();
			const logged = client.messages
				.filter(message => message.sessionId === sessionId && message.method === "Runtime.consoleAPICalled")
				.map(message => message.params?.args?.[0]?.value);
			expect(logged).toContain(line);
		});
	}, 60_000);

	// Chrome's answer to a create reaches the relay after the new tab closed. Applied as it came, the answer listed the
	// closed tab again, and a client without auto-attach got its dead target id.
	it("answers createTarget with an error when its tab closed before the relay received Chrome's create answer", async () => {
		await withProxiedRelay(async ({ fixture, ext, client }) => {
			await client.call("Target.setDiscoverTargets", { discover: true });
			const creating = client.call("Target.createTarget", { url: `${fixture.origin}/second`, background: true });
			const create = await ext.whenRpc(rpc => rpc.op === "createTab");
			const answer = await ext.holdRpcResult(create.id);
			// The worker answers `createTab` with the new tab's snapshot (`runRelayRpc`).
			const created = answer.result as { tab: { tabId: number } };
			const tabId = created.tab.tabId;
			await fixture.inExtension(`chrome.tabs.remove(${tabId})`);
			await ext.whenPassed(frame => frame.t === "tabRemoved" && frame.tabId === tabId);
			ext.release();
			const reply = await creating;
			expect(reply.error?.message).toBeDefined();
			expect(typeof reply.error?.code).toBe("number");
			expect(typeof reply.error?.message).toBe("string");
			expect(reply.result?.targetId).toBeUndefined();
			expect(fixture.server.bridge.listTargets().map(target => chromeTabId(target.id))).not.toContain(tabId);
		});
	}, 60_000);

	// A detach that is not the user's reaches the relay before the hello whose attachment list, read earlier, still
	// shows the tab attached. Dropped, the relay keeps the tab attached, and the next attach sends Chrome nothing.
	it("attaches again after a detach the relay hears before the hello that listed the tab attached", async () => {
		await withProxiedRelay(async ({ fixture, ext, client }) => {
			await (await fixture.browser.newPage()).goto(`${fixture.origin}/framed`);
			const tabId = chromeTabId((await listedAt(fixture, ext, `${fixture.origin}/framed`)).id);
			await attachPage(fixture, client, tabId);
			const held = ext.holdHello();
			ext.close();
			expect((await held).attachedTabIds).toContain(tabId);
			expect(
				await fixture.inExtension(
					`chrome.runtime.sendMessage({ op: "dismissDebugger", tabId: ${tabId}, reason: "target_closed" })`,
				),
			).toEqual({});
			await ext.whenPassed(frame => frame.t === "detached" && frame.tabId === tabId);
			ext.release();
			const pageSession = await attachPage(fixture, client, tabId);
			const firstCommand = await client.call("Runtime.evaluate", { expression: "document.title" }, pageSession);
			expect(firstCommand.error).toBeUndefined();
			expect(firstCommand).toMatchObject({ result: { result: { value: "Framed" } } });
		});
	}, 60_000);

	// A background tab logs, then the hello shows it discarded. The hello is rewritten here, as Chrome's discard is not
	// reproduced; the page, its session and its event are real. Retiring the session inside the hello dropped the log,
	// which the relay had heard first.
	it("delivers a background page's event before retiring the session of a tab its hello shows discarded", async () => {
		await withProxiedRelay(async ({ fixture, ext, client, chromeTab }) => {
			const page = await fixture.browser.newPage();
			await page.goto(`${fixture.origin}/second`);
			const tabId = chromeTabId((await listedAt(fixture, ext, `${fixture.origin}/second`)).id);
			await (await fixture.browser.newPage()).goto(`${fixture.origin}/first`);
			expect(await chromeTab(tabId)).toEqual({ active: false });
			const sessionId = await attachPage(fixture, client, tabId);
			expect((await client.call("Runtime.enable", {}, sessionId)).error).toBeUndefined();
			const held = ext.holdHello({
				rewrite(hello) {
					for (const tab of hello.tabs) if (tab.tabId === tabId) tab.discarded = true;
					return hello;
				},
			});
			ext.close();
			expect((await held).tabs.find(tab => tab.tabId === tabId)?.discarded).toBe(true);
			const line = "background page logged before discard";
			await page.evaluate(text => console.log(text), line);
			await ext.whenPassed(frame => frame.t === "cdpEvent" && JSON.stringify(frame.params ?? {}).includes(line));
			ext.release();
			const seen = client.messages.flatMap(message => {
				if (message.sessionId === sessionId && message.method === "Runtime.consoleAPICalled") {
					return message.params?.args?.[0]?.value === line ? ["log"] : [];
				}
				if (message.method === "Target.detachedFromTarget" && message.params?.sessionId === sessionId) {
					return ["session retired"];
				}
				return [];
			});
			expect(seen).toEqual(["log", "session retired"]);
		});
	}, 60_000);

	// The user cancels Chrome's debugging bar while Chrome's successful attach answer is on its way to the relay. Taken
	// as it came, the late answer marked the tab attached again, and after a navigation the relay skipped the attach
	// Chrome needed.
	it("attaches again after navigation when the attach answer the user cancelled reaches the relay late", async () => {
		await withProxiedRelay(async ({ fixture, ext, client }) => {
			const page = await fixture.browser.newPage();
			await page.goto(`${fixture.origin}/second`);
			const target = await listedAt(fixture, ext, `${fixture.origin}/second`);
			const tabId = chromeTabId(target.id);
			const attaching = client.call("Target.attachToTarget", { targetId: target.id, flatten: true });
			const attach = await ext.whenRpc(rpc => rpc.op === "attach" && rpc.tabId === tabId);
			// Chrome attached; the worker's answer waits at the relay.
			expect((await ext.holdRpcResult(attach.id)).ok).toBeTrue();
			expect(
				await fixture.inExtension(`chrome.runtime.sendMessage({ op: "dismissDebugger", tabId: ${tabId} })`),
			).toEqual({});
			await ext.whenPassed(frame => frame.t === "detached" && frame.tabId === tabId);
			ext.release();
			await attaching;
			const newer = `${fixture.origin}/login?who=reattached`;
			await page.goto(newer);
			await ext.whenPassed(
				frame =>
					frame.t === "tabUpdated" &&
					frame.tab.tabId === tabId &&
					frame.tab.url === newer &&
					frame.tab.title === "Login reattached",
			);
			const sessionId = await attachPage(fixture, client, tabId);
			const firstCommand = await client.call("Runtime.evaluate", { expression: "document.title" }, sessionId);
			expect(firstCommand.error).toBeUndefined();
			expect(firstCommand).toMatchObject({ result: { result: { value: "Login reattached" } } });
		});
	}, 60_000);

	// A late report about a tab a socket already removed must not list that tab again; a later socket, or a tab omp opens
	// after it, may reuse the id.
	it("does not list a sessionless peer's tab again from a report that arrives after its removal", async () => {
		const fixture = await launchRelayFixture();
		const client = relayClient(fixture);
		try {
			const bridge = fixture.server.bridge;
			const peerUrl = (path: string) => `https://sessionless.example/${path}`;
			const peerTab = (tabId: number, path: string): TabSnapshot => ({
				tabId,
				url: peerUrl(path),
				title: path,
				active: false,
				discarded: false,
				windowId: 1,
				pinned: false,
				groupId: -1,
			});
			const peerTargets = () => bridge.listTargets().filter(target => target.url.startsWith(peerUrl("")));
			/** Connects a socket of a peer whose hello names no browser run, as an extension older than run ids does. */
			function connectPeer(tabs: TabSnapshot[]) {
				const rpcs: Array<{ id: number; op: string }> = [];
				const socket = {
					send(text: string) {
						const message = JSON.parse(text) as { t: string; id: number; op: string };
						if (message.t === "rpc") rpcs.push(message);
					},
					close() {},
				};
				const send = (message: Record<string, unknown>) => bridge.extMessage(socket, JSON.stringify(message));
				bridge.extConnected(socket);
				send({
					t: "hello",
					instanceId: "sessionless-peer",
					userAgent: "test",
					browserVersion: "Chrome/151.0.0.0",
					discardedTabsProtocol: 1,
					tabs,
					attachedTabIds: [],
				});
				return { rpcs, send, close: () => bridge.extClosed(socket) };
			}
			// Retained guard: by its next socket, the peer's browser may have restarted and given a new tab the old id.
			const firstRun = connectPeer([peerTab(5, "old")]);
			firstRun.send({ t: "tabRemoved", tabId: 5 });
			firstRun.close();
			const secondRun = connectPeer([peerTab(5, "new")]);
			secondRun.send({ t: "tabUpdated", tab: peerTab(5, "navigated") });
			const navigated = peerTargets().map(target => [chromeTabId(target.id), target.url]);
			expect(navigated).toEqual([[5, peerUrl("navigated")]]);
			secondRun.send({ t: "tabRemoved", tabId: 5 });
			secondRun.close();
			// Retained guard: a tab omp opens after a later socket's hello may reuse that id too.
			const thirdRun = connectPeer([peerTab(8, "near")]);
			const near = peerTargets()[0]?.id;
			if (!near) throw new Error("The relay lists no tab of the sessionless peer");
			const creating = client.call("Target.createTarget", { url: peerUrl("created"), nearTargetId: near });
			const create = thirdRun.rpcs.find(rpc => rpc.op === "createTab");
			if (!create) throw new Error("The relay asked the sessionless peer to open no tab");
			thirdRun.send({ t: "rpcResult", id: create.id, ok: true, result: { tab: peerTab(5, "created") } });
			const created = `${near.slice(0, near.lastIndexOf("."))}.5`;
			expect((await creating).result?.targetId).toBe(created);
			expect(peerTargets().map(target => target.id)).toContain(created);
			// Within one socket, a late report about a tab that socket removed is dropped, as for a peer naming its run.
			thirdRun.send({ t: "tabRemoved", tabId: 5 });
			thirdRun.send({ t: "tabUpdated", tab: peerTab(5, "created") });
			expect(peerTargets().map(target => target.id)).not.toContain(created);
			thirdRun.close();
		} finally {
			client.close();
			await fixture.close();
		}
	}, 60_000);
});
