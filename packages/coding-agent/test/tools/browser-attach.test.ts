/**
 * Tests for relay-safe target adoption in `pickElectronTarget`
 * (discarded-tab hangs, "Requesting main frame too early!" race):
 * - relay /json metadata chooses a page before probing its frame,
 * - discarded matches fail with actionable guidance,
 * - per-target attach deadlines never hang,
 * - mainFrame readiness is polled past the frameTree race.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude, resolveBrowserKind } from "@oh-my-pi/pi-coding-agent/tools/browser";
import {
	attachPageWithTimeout,
	buildSpawnArgs,
	findFreeCdpPort,
	findReusableCdp,
	gracefulKillTreeOnce,
	normalizeAppArgs,
	ownedChromiumProfile,
	pickElectronTarget,
	probeCdpStatus,
	waitForCdp,
	waitForMainFrame,
	keptProfileCacheArgs,
} from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import {
	ensureChromiumExecutable,
	loadPuppeteer,
	privateTargetId,
	RENDERER_PRIORITY_ARGS,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import {
	acquireBrowser,
	type BrowserHandle,
	normalizeConnectedCdpUrl,
	type PuppeteerBrowserHandle,
	releaseBrowser,
} from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import {
	acquireTab,
	getTab,
	listTabs,
	releaseTabsForOwner,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import * as piUtils from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	type Browser,
	type ConnectionTransport,
	type HTTPRequest,
	type Page,
	type Target,
	TimeoutError,
} from "puppeteer-core";
import { rejectionOf } from "../helpers/rejection";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
let sharedHeadless: BrowserHandle | undefined;

// Explicit profiles keep the real OS keystore, so bypass it here or macOS blocks each spawn on a keychain dialog.
const CHROME_FLAGS = [
	"--headless=new",
	"--no-sandbox",
	"--no-first-run",
	"--no-default-browser-check",
	"--use-mock-keychain",
	"--password-store=basic",
	...RENDERER_PRIORITY_ARGS,
];
const TITLE = "return await tab.title();";
const FRAME_RACE = "Requesting main frame too early!";

function makeSession(): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			// Managed Chromium, whether or not omp's WebKit engine is installed on this machine.
			"browser.webkit": false,
			"browser.enabled": true,
			"browser.headless": true,
		}),
	};
}

/** The browser prelude on a fresh session; disposing it closes (and kills, where omp owns it) every tab it opened. */
function makePrelude(toolCallId: string) {
	const session = makeSession();
	const prelude = createBrowserPrelude(session);
	const opened = new Set<string>();
	const invoke = (parameters: { action: string; name?: string; [key: string]: unknown }, signal?: AbortSignal) => {
		if (parameters.action === "open" && parameters.name) opened.add(parameters.name);
		return prelude.invoke(parameters, { session, toolCallId, signal });
	};
	const run = async (name: string, code: string) => (await invoke({ action: "run", name, code })).details;
	const dispose = async () => {
		for (const name of opened) await invoke({ action: "close", name, kill: true }).catch(() => {});
	};
	return { session, invoke, run, [Symbol.asyncDispose]: dispose };
}

const uniqueName = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;

function sharedBrowser(): PuppeteerBrowserHandle {
	if (!sharedHeadless || !("browser" in sharedHeadless)) throw new Error("Expected a shared Puppeteer browser");
	return sharedHeadless;
}

/** A loopback server; Bun stops it on dispose. */
function serve(fetch: (request: Request) => Response) {
	return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
}

const serveJson = () => serve(() => new Response("{}"));

/** Routes plain fetches through a proxy that 502s everything, as a local Clash or corporate proxy does loopback. */
async function withBadGatewayProxy<T>(fn: () => Promise<T>): Promise<{ value: T; proxyHits: number }> {
	let proxyHits = 0;
	using proxy = serve(() => {
		proxyHits++;
		return new Response("Bad Gateway", { status: 502 });
	});
	const keys = ["HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"] as const;
	const saved = keys.map(key => process.env[key]);
	process.env.HTTP_PROXY = process.env.http_proxy = `http://127.0.0.1:${proxy.port}`;
	process.env.NO_PROXY = process.env.no_proxy = "";
	try {
		return { value: await fn(), proxyHits };
	} finally {
		// Bun's fetch never unlearns a deleted proxy var: only assignment flushes it, so write "" first, then
		// restore the JS view.
		keys.forEach((key, i) => {
			process.env[key] = saved[i] ?? "";
			if (saved[i] === undefined) delete process.env[key];
		});
	}
}

function fakePage(url: string | (() => string), title = ""): Page {
	return {
		url: typeof url === "string" ? () => url : url,
		title: async () => title,
		target: () => ({ _targetId: "" }),
		evaluate: async () => false,
	} as unknown as Page;
}

/**
 * A target whose `page()` is a spy; the page's `target()` points back at it. `info` is what Chromium reports
 * for the target without attaching to its page.
 */
function makeTarget(id: string, page: Page | null = null, type = "page", info = { url: "", title: "" }) {
	const pageSpy = vi.fn(async (): Promise<Page | null> => page);
	const target = {
		_targetId: id,
		type: () => type,
		url: () => info.url,
		_getTargetInfo: () => info,
		page: pageSpy,
	} as unknown as Target;
	if (page) Object.assign(page, { target: () => target });
	return { target, pageSpy };
}

function makeBrowser(targets: Target[], pages?: () => Promise<Page[]>) {
	pages ??= async () => (await Promise.all(targets.map(t => t.page()))).filter(page => page !== null);
	return { targets: () => targets, pages: vi.fn(pages) } as unknown as Browser;
}

interface RelayTab {
	id: string;
	type: string;
	title: string;
	url: string;
	active: string;
	discarded: string;
}

function relayTab(id: string, title: string, url: string, flags: { active?: boolean; discarded?: boolean } = {}) {
	const { active = false, discarded = false } = flags;
	return { id, type: "page", title, url, active: String(active), discarded: String(discarded) } satisfies RelayTab;
}

const DOCS = relayTab("PAGE10", "Docs", "https://docs.example.com");
const CART = relayTab("PAGE11", "Whole Foods Market Shopping Cart", "https://www.amazon.com/cart/localmarket?x", {
	active: true,
});
const OLD_CART = relayTab("PAGE12", "Old cart", "https://www.amazon.com/cart", { discarded: true });
const RELAY_ENTRIES = [DOCS, CART, OLD_CART];

/**
 * Puppeteer pages and targets for tabs; the tab named `unreadable` has a page whose frame never serves, and the
 * tab named `hung` has a page that never resolves.
 */
function fakeTabs(tabs: RelayTab[], unreadable?: string, hung?: string) {
	return tabs.map(tab => {
		const unavailable = () => {
			throw new Error("Page frame unavailable");
		};
		const page = fakePage(tab.id === unreadable ? unavailable : tab.url, tab.title);
		const made = makeTarget(tab.id, page, "page", { url: tab.url, title: tab.title });
		if (tab.id === hung) made.pageSpy.mockImplementation(() => Promise.withResolvers<Page | null>().promise);
		return { id: tab.id, page, ...made };
	});
}

/** Spawns a Bun binary (or a launcher of one) that reports readiness, then idles until disposed. */
async function spawnReady(executable: string, args: string[]) {
	const script = 'process.stdout.write("ready\\n"); await Bun.stdin.text()';
	const child = Bun.spawn([executable, "--eval", script, ...args], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
	});
	const readiness = child.stdout.getReader();
	await readiness.read();
	readiness.releaseLock();
	return {
		pid: child.pid,
		async [Symbol.asyncDispose]() {
			child.kill();
			await child.exited;
		},
	};
}

async function copyBun(destination: string): Promise<string> {
	await fs.mkdir(path.dirname(destination), { recursive: true });
	await Bun.write(destination, Bun.file(process.execPath));
	if (process.platform !== "win32") await fs.chmod(destination, 0o755);
	return fs.realpath(destination);
}

/** A running copy of the Bun binary, standing in for an app executable. */
async function spawnDisposableExecutable(args: string[] = []) {
	const dir = await TempDir.create("omp-browser-app-path-");
	const executable = await copyBun(dir.join(path.basename(process.execPath)));
	const child = await spawnReady(executable, args);
	return {
		path: executable,
		pid: child.pid,
		async [Symbol.asyncDispose]() {
			await child[Symbol.asyncDispose]();
			await dir.remove();
		},
	};
}

/** Real headless Chromium on a free CDP port with its own profile, killed and removed on dispose. */
async function spawnChromium(prefix: string, flags: string[] = []) {
	const exe = await ensureChromiumExecutable();
	if (!exe) throw new Error("Expected a Chromium executable");
	const root = await TempDir.create(`${prefix}`);
	const profile = root.join("profile");
	const port = await findFreeCdpPort();
	const child = Bun.spawn(
		[exe, ...CHROME_FLAGS, ...flags, `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`],
		{ stdin: "ignore", stdout: "ignore", stderr: "ignore" },
	);
	const dispose = async () => {
		await gracefulKillTreeOnce(child.pid);
		await child.exited;
		await root.remove();
	};
	const cdpUrl = `http://127.0.0.1:${port}`;
	await waitForCdp(cdpUrl, 15_000).catch(async error => {
		await dispose();
		throw error;
	});
	return { exe, root, profile, cdpUrl, [Symbol.asyncDispose]: dispose };
}

/** A rejection no run owns, as a Puppeteer event handler's would be: run as a tab's code, it ends the tab's worker. */
const END_WORKER = `
	const err = new Error("library-internal");
	err.stack = "Error: library-internal\\n    at #onFileChooser (puppeteer/Page.js:1:1)";
	Promise.reject(err);
	await Promise.withResolvers().promise;
`;

interface CdpMessage {
	id?: number;
	method?: string;
	sessionId?: string;
	params?: {
		targetId?: string;
		sessionId?: string;
		waitingForDebugger?: boolean;
		targetInfo?: { targetId: string; type: string };
	};
	result?: { targetId?: string; targetInfos?: Array<{ targetId: string; type: string }> };
}

/**
 * A CDP endpoint in front of real Chromium. `scoped`: it behaves like Lightpanda, so each connection sees only the
 * pages it created, and its pages close when it disconnects. `failTargetQueries`: `Target.getTargets` and a
 * `Target.getTargetInfo` for a page fail, as on an endpoint that does not implement them.
 */
function startCdpProxy(
	upstream: string,
	{ scoped, failTargetQueries = false }: { scoped: boolean; failTargetQueries?: boolean },
): { url: string } & Disposable {
	// Page and tab target id → the connection that created it. Chromium announces a created page's tab and page
	// targets before answering `Target.createTarget`, so a connection waiting on one claims both.
	const owners = new Map<string, number>();
	let nextConnection = 0;
	// Ids of the proxy's own requests upstream, above any a client sends here.
	const PROXY_REQUEST_IDS = 1_000_000_000;
	let nextRequestId = PROXY_REQUEST_IDS;
	interface Connection {
		id: number;
		upstream: WebSocket;
		opened: Promise<unknown>;
		/** Ids of this connection's unanswered `Target.createTarget` requests. */
		creates: Set<number>;
		hiddenSessions: Set<string>;
	}
	const sendUpstream = (conn: Connection, method: string, extra: Partial<CdpMessage>) =>
		conn.upstream.send(JSON.stringify({ id: nextRequestId++, method, ...extra }));
	const visible = (conn: Connection, targetId: string, type: string): boolean => {
		if (!scoped || (type !== "page" && type !== "tab")) return true;
		if (!owners.has(targetId) && conn.creates.size > 0) owners.set(targetId, conn.id);
		return owners.get(targetId) === conn.id;
	};
	const server = Bun.serve<Connection>({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req, srv) {
			const url = new URL(req.url);
			if (url.pathname === "/json/version") {
				return Response.json({ Browser: "Chrome", webSocketDebuggerUrl: `ws://${url.host}/devtools/browser` });
			}
			const socket = new WebSocket(upstream);
			const opened = new Promise(resolve => socket.addEventListener("open", resolve, { once: true }));
			const data = {
				id: nextConnection++,
				upstream: socket,
				opened,
				creates: new Set<number>(),
				hiddenSessions: new Set<string>(),
			};
			if (srv.upgrade(req, { data })) return undefined;
			return new Response("not found", { status: 404 });
		},
		websocket: {
			open(ws) {
				const conn = ws.data;
				conn.upstream.onclose = () => ws.close();
				conn.upstream.onmessage = event => {
					const message = JSON.parse(String(event.data)) as CdpMessage;
					// Answers to the proxy's own requests.
					if (message.id !== undefined && message.id >= PROXY_REQUEST_IDS) return;
					if (message.sessionId && conn.hiddenSessions.has(message.sessionId)) return;
					if (message.id !== undefined && conn.creates.delete(message.id) && scoped && message.result?.targetId) {
						owners.set(message.result.targetId, conn.id);
					}
					if (message.result?.targetInfos) {
						message.result.targetInfos = message.result.targetInfos.filter(info =>
							visible(conn, info.targetId, info.type),
						);
					}
					const info = message.params?.targetInfo;
					if (info && !visible(conn, info.targetId, info.type)) {
						const sessionId = message.params?.sessionId;
						if (message.method === "Target.attachedToTarget" && sessionId) {
							conn.hiddenSessions.add(sessionId);
							// Chromium paused the target for this connection's auto-attach, which never learns of it: resume
							// and let it go, or the other connection's page never navigates.
							if (message.params?.waitingForDebugger)
								sendUpstream(conn, "Runtime.runIfWaitingForDebugger", { sessionId });
							sendUpstream(conn, "Target.detachFromTarget", { params: { sessionId } });
						}
						return;
					}
					const targetId = message.params?.targetId;
					if (targetId && owners.has(targetId) && owners.get(targetId) !== conn.id) return;
					ws.send(JSON.stringify(message));
				};
			},
			message(ws, raw) {
				const conn = ws.data;
				const message = JSON.parse(String(raw)) as CdpMessage;
				const { method, params } = message;
				const fail = (code: number, text: string) =>
					ws.send(JSON.stringify({ id: message.id, error: { code, message: text } }));
				if (
					failTargetQueries &&
					(method === "Target.getTargets" || (method === "Target.getTargetInfo" && params?.targetId))
				) {
					fail(-32000, "Internal error");
				} else if (
					scoped &&
					params?.targetId &&
					method?.startsWith("Target.") &&
					owners.get(params.targetId) !== conn.id
				) {
					fail(-32602, "No target with given id found");
				} else {
					if (method === "Target.createTarget" && message.id !== undefined) conn.creates.add(message.id);
					// Promise reactions keep the client's order while the upstream socket opens.
					void conn.opened.then(() => conn.upstream.send(String(raw)));
				}
			},
			close(ws) {
				const conn = ws.data;
				// The connection's pages go with it, as Lightpanda's do.
				for (const [targetId, owner] of owners) {
					if (owner !== conn.id) continue;
					if (conn.upstream.readyState === WebSocket.OPEN) {
						sendUpstream(conn, "Target.closeTarget", { params: { targetId } });
					}
					owners.delete(targetId);
				}
				conn.upstream.close();
			},
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, [Symbol.dispose]: () => void server.stop(true) };
}

describe("pickElectronTarget", () => {
	beforeAll(async () => {
		if (!CHROMIUM_AVAILABLE) return;
		sharedHeadless = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
	});

	afterAll(async () => {
		if (sharedHeadless) await releaseBrowser(sharedHeadless, { kill: true });
	});

	test("uses discovered CDP page targets when browser.pages is empty", async () => {
		const page = fakePage("https://www.google.com/", "Google");
		const targets = [makeTarget("B", null, "browser").target, makeTarget("P", page).target];
		const browser = makeBrowser(targets, async () => []);
		await expect(pickElectronTarget(browser, { matcher: "google" })).resolves.toBe(page);
		expect(browser.pages).not.toHaveBeenCalled();
	});

	test("falls back to browser.pages when discovered targets have no usable page", async () => {
		const page = fakePage("https://example.com/", "Example");
		const targets = [makeTarget("B", null, "browser").target, makeTarget("W", null, "service_worker").target];
		await expect(pickElectronTarget(makeBrowser(targets, async () => [page]))).resolves.toBe(page);
	});

	test("rejects websocket cdp_url values with an actionable diagnostic", () => {
		expect(() => normalizeConnectedCdpUrl("ws://127.0.0.1:9222/devtools/browser/id")).toThrow(
			"browser app CDP URL must be the HTTP CDP discovery endpoint",
		);
		expect(normalizeConnectedCdpUrl("http://127.0.0.1:9222/")).toBe("http://127.0.0.1:9222");
	});

	it.each<{ name: string; args: string[] }>([
		{ name: "refuses to replace a running same-executable process", args: [] },
		{
			name: "rejects a user-data-dir already used by the running executable",
			args: [`--user-data-dir=${path.join(os.tmpdir(), `omp-browser-profile-${crypto.randomUUID()}`)}`],
		},
	])(
		"$name",
		async ({ args }) => {
			await using existing = await spawnDisposableExecutable(args);
			await expect(
				acquireBrowser(
					{ kind: "spawned", path: existing.path, args },
					{ cwd: process.cwd(), signal: AbortSignal.timeout(2_000) },
				),
			).rejects.toThrow("already running without a reusable CDP endpoint");
			expect(Process.fromPid(existing.pid)?.status()).toBe(ProcessStatus.Running);
		},
		10_000,
	);

	test("launches an isolated user-data-dir beside a running executable", async () => {
		await using existing = await spawnDisposableExecutable();
		const launched = Promise.withResolvers<void>();
		using marker = serve(() => {
			launched.resolve();
			return new Response("ok");
		});
		const controller = new AbortController();
		const childScript = `await fetch(${JSON.stringify(marker.url.href)}); Bun.serve({ port: 0, fetch: () => new Response("ok") });`;
		const profile = `--user-data-dir=${path.join(path.dirname(existing.path), "profile")}`;
		const openError = acquireBrowser(
			{ kind: "spawned", path: existing.path, args: ["--eval", childScript, profile] },
			{ cwd: process.cwd(), signal: controller.signal },
		).then(
			() => new Error("Expected isolated app acquisition to remain pending"),
			error => (error instanceof Error ? error : new Error(String(error))),
		);
		try {
			await Promise.race([
				launched.promise,
				openError.then(error => {
					throw error;
				}),
			]);
			expect(Process.fromPid(existing.pid)?.status()).toBe(ProcessStatus.Running);
			controller.abort();
			expect((await openError).name).toBe("ToolAbortError");
		} finally {
			controller.abort();
			await openError;
		}
	}, 10_000);

	it.each([
		{
			name: "seeds omp's own profile",
			own: true,
			expected: { profile: { password_manager_leak_detection: false }, printing: { enabled: false } },
		},
		{ name: "leaves a caller's profile as it was", own: false, expected: { printing: { enabled: true } } },
	])(
		"$name with the dialog-suppressing preferences before it starts a Chromium from a path",
		async ({ own, expected }) => {
			await using dir = await TempDir.create("omp-browser-spawned-profile-");
			const profile = own ? undefined : dir.join("mine");
			if (profile) await Bun.write(path.join(profile, "Default", "Preferences"), JSON.stringify(expected));
			const started = Promise.withResolvers<unknown>();
			using marker = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: async request => {
					started.resolve(await request.json());
					return new Response("ok");
				},
			});
			const exe = await copyBun(dir.join(process.platform === "win32" ? "chromium.exe" : "chromium"));
			const profiles = vi.spyOn(piUtils, "getBrowserProfilesDir").mockReturnValue(dir.join("profiles"));
			const controller = new AbortController();
			const signal = controller.signal;
			let opening: Promise<unknown> = Promise.resolve();
			try {
				const owned = path.join(ownedChromiumProfile(exe, [])!, "Default", "Preferences");
				// Bun drops `--user-data-dir`, so the stand-in Chromium posts the Preferences of the profile it is given.
				const file = JSON.stringify(profile ? path.join(profile, "Default", "Preferences") : owned);
				const childScript = `let body = "{}"; try { body = await Bun.file(${file}).text(); } catch {} await fetch(${JSON.stringify(marker.url.href)}, { method: "POST", body });`;
				const args = ["--eval", childScript, ...(profile ? [`--user-data-dir=${profile}`] : [])];
				// A launch that fails, or opens without the stand-in posting, shows as that outcome.
				opening = acquireBrowser({ kind: "spawned", path: exe, args }, { cwd: process.cwd(), signal }).then(
					() => "opened",
					(error: unknown) => error,
				);
				expect(await Promise.race([started.promise, opening])).toEqual(expected);
				expect(await Bun.file(owned).exists()).toBe(own);
			} finally {
				controller.abort();
				await opening;
				profiles.mockRestore();
			}
		},
		10_000,
	);

	test("reuses an explicit app without launch defaults but requires explicitly requested switches", async () => {
		using cdp = serveJson();
		await using existing = await spawnDisposableExecutable([`--remote-debugging-port=${cdp.port}`]);
		const reuse = async (argv?: string[], insecure?: boolean) => {
			const kind = await resolveBrowserKind(
				{ action: "open", app: existing.path, argv, insecure },
				makeSession(),
				{},
			);
			if (kind.kind !== "spawned") throw new Error("Expected an executable app");
			return findReusableCdp(kind.path, { appArgs: kind.args });
		};
		expect(await reuse()).toEqual({ cdpUrl: `http://127.0.0.1:${cdp.port}`, pid: existing.pid });
		await expect(reuse(["--allow-file-access-from-files"])).rejects.toThrow(
			"without the requested args --allow-file-access-from-files",
		);
		await expect(reuse(undefined, true)).rejects.toThrow("without the requested args --ignore-certificate-errors");
	});

	test("does not reuse a live CDP endpoint belonging to a different profile", async () => {
		using cdp = serveJson();
		const profile = `--user-data-dir=${path.join(os.tmpdir(), `omp-cdp-profile-${crypto.randomUUID()}`)}`;
		await using existing = await spawnDisposableExecutable([profile, `--remote-debugging-port=${cdp.port}`]);
		expect(await findReusableCdp(existing.path, { appArgs: [`${profile}-other`] })).toBeNull();
		expect(await findReusableCdp(existing.path, { appArgs: [profile] })).toEqual({
			cdpUrl: `http://127.0.0.1:${cdp.port}`,
			pid: existing.pid,
		});
	});

	test.skipIf(process.platform !== "linux")("reuses Chromium launched through a distro wrapper", async () => {
		await using root = await TempDir.create("omp-browser-wrapper-");
		using cdp = serveJson();
		const wrapper = root.join("google-chrome");
		const profile = `--user-data-dir=${root.join("profile")}`;
		await copyBun(root.join("chrome"));
		await Bun.write(wrapper, '#!/bin/bash\nHERE="$(dirname "$0")"\nexec -a "$0" "$HERE/chrome" "$@"\n');
		await fs.chmod(wrapper, 0o755);
		await using child = await spawnReady(wrapper, [profile, `--remote-debugging-port=${cdp.port}`]);
		expect(await findReusableCdp(wrapper, { appArgs: [profile] })).toEqual({
			cdpUrl: `http://127.0.0.1:${cdp.port}`,
			pid: child.pid,
			headed: true,
		});
	});

	test.skipIf(process.platform !== "linux")(
		"reuses Chromium whose launcher execs a wrapper by absolute path",
		async () => {
			// /usr/bin/google-chrome-stable can be a script of its own that execs /opt/google/chrome/google-chrome.
			await using root = await TempDir.create("omp-browser-chain-");
			using cdp = serveJson();
			const launcher = root.join("bin", "google-chrome-stable");
			const wrapper = root.join("opt", "google-chrome");
			const profileDir = root.join("profile");
			const profile = `--user-data-dir=${profileDir}`;
			const browser = await copyBun(root.join("opt", "chrome"));
			await Bun.write(wrapper, '#!/bin/bash\nHERE="$(dirname "$0")"\nexec -a "$0" "$HERE/chrome" "$@"\n');
			await Bun.write(launcher, `#!/bin/bash\nexec "${wrapper}" $CHROME_USER_FLAGS "$@"\n`);
			await fs.chmod(wrapper, 0o755);
			await fs.chmod(launcher, 0o755);
			await using child = await spawnReady(launcher, [profile, `--remote-debugging-port=${cdp.port}`]);
			expect(await fs.readlink(`/proc/${child.pid}/exe`)).toBe(await fs.realpath(browser));
			// The browser holds the profile: missing the chain reports it as held by another browser.
			await fs.mkdir(profileDir);
			await fs.symlink(`${os.hostname()}-${child.pid}`, path.join(profileDir, "SingletonLock"));
			expect(await findReusableCdp(launcher, { appArgs: [profile] })).toEqual({
				cdpUrl: `http://127.0.0.1:${cdp.port}`,
				pid: child.pid,
				headed: true,
			});
		},
	);

	test.skipIf(process.platform !== "linux")(
		"does not follow a launcher into a program that is no browser",
		async () => {
			await using root = await TempDir.create("omp-browser-helper-");
			using cdp = serveJson();
			const launcher = root.join("bin", "google-chrome-stable");
			const helper = await copyBun(root.join("opt", "launch-helper"));
			const profile = `--user-data-dir=${root.join("profile")}`;
			await Bun.write(launcher, `#!/bin/bash\nexec "${helper}" "$@"\n`);
			await fs.chmod(launcher, 0o755);
			await using child = await spawnReady(launcher, [profile, `--remote-debugging-port=${cdp.port}`]);
			expect(await fs.readlink(`/proc/${child.pid}/exe`)).toBe(await fs.realpath(helper));
			expect(await findReusableCdp(launcher, { appArgs: [profile] })).toBeNull();
		},
	);

	test.skipIf(process.platform !== "linux")(
		"keeps the launcher's browser when a later exec is a fallback",
		async () => {
			await using root = await TempDir.create("omp-browser-fallback-");
			using cdp = serveJson();
			const wrapper = root.join("google-chrome");
			const profile = `--user-data-dir=${root.join("profile")}`;
			const browser = await copyBun(root.join("chrome"));
			await Bun.write(
				wrapper,
				'#!/bin/bash\nHERE="$(dirname "$0")"\nif [ -z "$USE_FLATPAK" ]; then\n\texec $HERE/chrome;\nfi\nexec /usr/bin/flatpak run com.google.Chrome "$@"\n',
			);
			await fs.chmod(wrapper, 0o755);
			await using child = await spawnReady(browser, [profile, `--remote-debugging-port=${cdp.port}`]);
			expect(await findReusableCdp(wrapper, { appArgs: [profile] })).toEqual({
				cdpUrl: `http://127.0.0.1:${cdp.port}`,
				pid: child.pid,
				headed: true,
			});
		},
	);

	test.skipIf(process.platform === "win32")(
		"reuses Chromium started by a compiled launcher through its profile lock",
		async () => {
			// Arch's /usr/bin/chromium is an ELF that execs /usr/lib/chromium/chromium.
			await using root = await TempDir.create("omp-browser-launcher-");
			using cdp = serveJson();
			const launcher = root.join("chromium");
			const profile = root.join("profile");
			const staleProfile = root.join("stale");
			await Bun.write(launcher, new Uint8Array([0x7f, 0x45, 0x4c, 0x46]));
			await fs.chmod(launcher, 0o755);
			const browser = await copyBun(root.join("lib", "chromium"));
			await fs.mkdir(profile);
			await fs.mkdir(staleProfile);
			await using child = await spawnReady(browser, [
				`--user-data-dir=${profile}`,
				`--remote-debugging-port=${cdp.port}`,
			]);
			const lock = (dir: string) => fs.symlink(`${os.hostname()}-${child.pid}`, path.join(dir, "SingletonLock"));
			await lock(profile);
			expect(await findReusableCdp(launcher, { appArgs: [`--user-data-dir=${profile}`] })).toEqual({
				cdpUrl: `http://127.0.0.1:${cdp.port}`,
				pid: child.pid,
				headed: true,
			});
			// Another Chromium-family browser holding the profile is refused, not adopted.
			await expect(
				findReusableCdp(root.join("chrome"), { appArgs: [`--user-data-dir=${profile}`] }),
			).rejects.toThrow(`held by another browser, ${browser} (pid ${child.pid})`);
			// A stale lock whose pid now belongs to a browser on another profile.
			await lock(staleProfile);
			expect(await findReusableCdp(launcher, { appArgs: [`--user-data-dir=${staleProfile}`] })).toBeNull();
		},
	);

	test.skipIf(!CHROMIUM_AVAILABLE)(
		"opens its own page on an attached Chromium that has none, and closes it with the tab",
		async () => {
			await using chromium = await spawnChromium("omp-attach-page-readiness-", ["--no-startup-window"]);
			await using prelude = makePrelude("attach-page-readiness");
			const app = chromium.cdpUrl;
			const name = uniqueName("page-readiness");
			const attached = await acquireBrowser({ kind: "connected", cdpUrl: app }, { cwd: process.cwd() });
			try {
				if (!("browser" in attached)) throw new Error("Expected a Puppeteer browser");
				expect(await attached.browser.pages()).toHaveLength(0);
				// An endpoint with no page yet: the open makes its own instead of waiting for one.
				const url = "data:text/html,<title>First attached page</title>";
				await prelude.invoke({ action: "open", name, url, timeout: 15, app }, new AbortController().signal);
				expect(await prelude.run(name, TITLE)).toMatchObject({ value: "First attached page" });
				await prelude.invoke({ action: "close", name, kill: true });
				expect(await attached.browser.pages()).toHaveLength(0);
				expect(await probeCdpStatus(`${app}/json/version`, { timeoutMs: 1500 })).toBe(200);
			} finally {
				await releaseBrowser(attached, { kill: false });
			}
		},
		30_000,
	);

	test.skipIf(!CHROMIUM_AVAILABLE)(
		"opens its own page on a CDP endpoint, and borrows one only through target",
		async () => {
			const launched = sharedBrowser();
			await using prelude = makePrelude("browser-attach-navigation");
			const { invoke } = prelude;
			const app = `http://${new URL(launched.wsEndpoint).host}`;
			const name = uniqueName("attach-navigation");
			const url = "data:text/html,<title>attached-navigation-target</title>";
			const targetPage = (await launched.browser.pages())[0];
			if (!targetPage) throw new Error("Expected the launched browser to expose a page target");
			// Without a target the open makes its own page, leaving the endpoint's page alone, and closing closes it.
			await invoke({ action: "open", name, url, app });
			expect(targetPage.url()).not.toBe(url);
			const owned = getTab(name)?.targetId;
			await invoke({ action: "close", name });
			expect(launched.browser.targets().some(target => privateTargetId(target) === owned)).toBe(false);
			// `target` borrows the endpoint's page: navigated, then released without closing it.
			await invoke({ action: "open", name, url, app, target: privateTargetId(targetPage.target()) });
			const closed = await invoke({ action: "close", name });
			expect(closed.content).toEqual([{ type: "text", text: `Released managed tab "${name}"` }]);
			expect(targetPage.isClosed()).toBe(false);
			expect(targetPage.url()).toBe(url);
		},
		30_000,
	);

	test.skipIf(!CHROMIUM_AVAILABLE)(
		"keeps profile tabs isolated and never kills a borrowed Chrome on close",
		async () => {
			await using chromium = await spawnChromium("omp-profile-isolation-");
			await using prelude = makePrelude("profile-isolation");
			const { session, invoke, run } = prelude;
			const borrowedName = uniqueName("borrowed");
			const ownedName = uniqueName("owned");
			const existing = await acquireBrowser(
				{ kind: "spawned", path: chromium.exe, args: [...CHROME_FLAGS, `--user-data-dir=${chromium.profile}`] },
				{ cwd: session.cwd },
			);
			if (!("browser" in existing)) throw new Error("Expected Chromium browser");
			const original = await existing.browser.newPage();
			await original.goto("data:text/html,<title>Original user tab</title>");
			for (const [name, profile] of [
				[borrowedName, chromium.profile],
				[ownedName, chromium.root.join("owned")],
			]) {
				const url = `data:text/html,<title>${name}</title>`;
				const argv = [...CHROME_FLAGS, "--user-data-dir", profile];
				await invoke({ action: "open", name, url, app: chromium.exe, argv });
			}
			const borrowedTab = getTab(borrowedName);
			const ownedTab = getTab(ownedName);
			if (borrowedTab?.backend !== "worker" || ownedTab?.backend !== "worker")
				throw new Error("Expected Chromium worker tabs");
			expect(borrowedTab.browser).not.toBe(ownedTab.browser);
			expect(borrowedTab.targetId).not.toBe(ownedTab.targetId);
			expect(borrowedTab.browser.subprocess).toBeUndefined();
			expect(ownedTab.browser.subprocess).toBeDefined();
			expect(await run(ownedName, TITLE)).toMatchObject({ value: ownedName });
			expect(await original.title()).toBe("Original user tab");
			expect(await run(borrowedName, TITLE)).toMatchObject({ value: borrowedName });
			await invoke({ action: "close", name: borrowedName, kill: true });
			expect(await probeCdpStatus(`${chromium.cdpUrl}/json/version`, { timeoutMs: 1500 })).toBe(200);
		},
		30_000,
	);

	test.skipIf(!CHROMIUM_AVAILABLE)(
		"keeps a spawned app owned after a non-kill close, reattaches to it, and kills it when its session ends",
		async () => {
			const exe = await ensureChromiumExecutable();
			if (!exe) throw new Error("Expected a Chromium executable");
			await using root = await TempDir.create("omp-browser-spawned-owner-");
			await using prelude = makePrelude("spawned-owner");
			const ownerId = `owner-${crypto.randomUUID()}`;
			prelude.session.getEvalKernelOwnerId = () => ownerId;
			const argv = [
				...CHROME_FLAGS.filter(arg => arg !== "--headless=new"),
				`--user-data-dir=${root.join("profile")}`,
			];
			const name = uniqueName("spawned-owner");
			const url = "data:text/html,<title>Spawned owner</title>";
			const openTab = async (mode: { headed?: boolean } = {}) => {
				await prelude.invoke({ action: "open", name, app: exe, argv, url, ...mode });
				const tab = getTab(name);
				if (tab?.backend !== "worker" || !("subprocess" in tab.browser)) throw new Error("Expected a spawned tab");
				const { subprocess } = tab.browser;
				if (!subprocess) throw new Error("Expected omp to own the spawned app");
				return subprocess;
			};
			const spawned = await openTab({ headed: false });
			expect(Process.fromPid(spawned.pid)?.args()).toContain("--headless=new");
			expect(await openTab()).toBe(spawned);
			expect(await rejectionOf(openTab({ headed: true }))).toMatchObject({
				message: expect.stringContaining("browser.close({ name, kill: true })"),
			});
			await prelude.invoke({ action: "close", name });
			expect(spawned.exitCode).toBeNull();
			expect(await rejectionOf(openTab({ headed: true }))).toMatchObject({
				message: expect.stringContaining("browser.close({ all: true, kill: true })"),
			});
			// Reopening adopts the still-running app as omp's, not as a borrowed CDP endpoint.
			expect(await openTab()).toBe(spawned);
			await prelude.invoke({ action: "close", name });
			expect(spawned.exitCode).toBeNull();
			await releaseTabsForOwner(ownerId, { kill: true });
			await spawned.exited;
			// POSIX reports a signal kill as a null exitCode with a signalCode.
			expect(spawned.exitCode ?? spawned.signalCode).not.toBeNull();
		},
		30_000,
	);

	test.skipIf(!CHROMIUM_AVAILABLE)(
		"opens and owns a page in an empty custom Chrome profile",
		async () => {
			const exe = await ensureChromiumExecutable();
			if (!exe) throw new Error("Expected a Chromium executable");
			await using root = await TempDir.create("omp-browser-empty-profile-");
			await using prelude = makePrelude("empty-profile");
			const flags = [...CHROME_FLAGS, "--no-startup-window", `--user-data-dir=${root.join("fresh")}`];
			const name = uniqueName("empty-profile");
			const handle = await acquireBrowser({ kind: "spawned", path: exe, args: flags }, { cwd: prelude.session.cwd });
			if (!("browser" in handle)) throw new Error("Expected Chromium browser");
			for (const page of await handle.browser.pages()) await page.close();
			expect(handle.browser.targets().filter(target => String(target.type()) === "page")).toEqual([]);
			const url = "data:text/html,<title>Fresh profile</title>";
			await prelude.invoke({ action: "open", name, app: exe, argv: flags, url });
			const tab = getTab(name);
			if (tab?.backend !== "worker") throw new Error("Expected Chromium worker tab");
			expect(tab.ownsPage).toBe(true);
			expect(tab.browser).toBe(handle);
			expect(await prelude.run(name, TITLE)).toMatchObject({ value: "Fresh profile" });
		},
		30_000,
	);

	test.skipIf(!CHROMIUM_AVAILABLE)(
		"reports a connected browser's own viewport on open and observe, and applies one an open asks for",
		async () => {
			// Start on about:blank so the test does not depend on the network.
			const flags = ["--window-size=900,700", "--force-device-scale-factor=2", "about:blank"];
			await using chromium = await spawnChromium("omp-connected-viewport-", flags);
			await using prelude = makePrelude("connected-viewport");
			const { invoke, run } = prelude;
			const app = chromium.cdpUrl;
			const name = uniqueName("connected-viewport");
			const windowSize = "({ width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio })";
			const pageSize = `return await tab.evaluate(() => ${windowSize});`;
			// No `scale`: the window keeps its own device scale (2 here).
			const viewport = { width: 390, height: 844 };
			// An open that fails after adopting the page (a file where the downloads folder goes) leaves no size
			// behind. No `url` after it: Chrome drops a leftover size when the page navigates.
			const notAFolder = chromium.root.join("not-a-folder");
			await Bun.write(notAFolder, "");
			const failed = await rejectionOf(invoke({ action: "open", name, app, viewport, downloads: notAFolder }));
			expect(failed).toBeInstanceOf(Error);
			const opened = await invoke({ action: "open", name, app });
			const code = `return { observed: (await tab.observe()).viewport, window: await tab.evaluate(() => ${windowSize}) };`;
			const details = await run(name, code);
			if (!details || typeof details !== "object" || !("value" in details)) throw new Error("run returned no value");
			// `run` details carry the cell's return value untyped.
			const sizes = details.value as { observed: unknown; window: unknown };
			const { observed, window } = sizes;
			// The window's chrome eats into --window-size differently per OS, so pin only the forced
			// pixel ratio; it differs from DEFAULT_VIEWPORT's 1.25, which main reported here.
			expect(window).toMatchObject({ deviceScaleFactor: 2 });
			expect(window).not.toMatchObject(viewport);
			expect(observed).toEqual(window);
			expect(opened.details).toMatchObject({ viewport: window });
			await invoke({ action: "close", name });

			const asked = { ...viewport, deviceScaleFactor: 2 };
			expect((await invoke({ action: "open", name, app, viewport })).details).toMatchObject({ viewport: asked });
			expect(await run(name, pageSize)).toMatchObject({ value: asked });
			// Reopening the live tab resizes it the same way.
			await invoke({ action: "open", name, app, viewport: { width: 400, height: 800 } });
			// A viewport larger than the user's window is still just emulation on this tab.
			const emulated = await run(
				name,
				`const client = await page.createCDPSession();
try {
	const reopened = await tab.evaluate(() => ${windowSize});
	const { windowId, bounds } = await client.send("Browser.getWindowForTarget");
	const width = bounds.width + 200;
	await tab.emulate({ viewport: { width, height: 800, scale: 2 } });
	const after = await client.send("Browser.getWindowBounds", { windowId });
	return {
		reopened,
		viewportApplied: (await tab.evaluate(() => innerWidth)) === width,
		windowUnchanged: after.bounds.width === bounds.width && after.bounds.height === bounds.height,
	};
} finally {
	await client.detach();
}`,
			);
			expect(emulated).toMatchObject({
				value: {
					reopened: { width: 400, height: 800, deviceScaleFactor: 2 },
					viewportApplied: true,
					windowUnchanged: true,
				},
			});
		},
		30_000,
	);

	// Blank, internal and HTTP documents exercise different Chromium page classes.
	for (const startPage of ["about:blank", "chrome://version/", "a locally served web page"]) {
		test.skipIf(!CHROMIUM_AVAILABLE)(
			`applies an open's viewport to a connected borrowed tab on committed ${startPage}`,
			async () => {
				using server =
					startPage === "a locally served web page"
						? serve(
								() =>
									new Response("<!doctype html><title>start</title><p>start page</p>", {
										headers: { "content-type": "text/html" },
									}),
							)
						: undefined;
				await using chromium = await spawnChromium("omp-connected-start-", [
					"--window-size=900,700",
					"--force-device-scale-factor=2",
					"about:blank",
				]);
				await using prelude = makePrelude("connected-start");
				const name = uniqueName("connected-start");
				const start = server?.url.href ?? startPage;
				const puppeteer = await loadPuppeteer();
				const driver = await puppeteer.connect({ browserURL: chromium.cdpUrl, defaultViewport: null });
				let target: string;
				try {
					const startTarget = await driver.waitForTarget(candidate => String(candidate.type()) === "page", {
						timeout: 10_000,
					});
					const startTab = await startTarget.page();
					if (!startTab) throw new Error("Expected Chromium's startup tab");
					expect(startTab.url()).toBe("about:blank");
					// Navigate here: chrome://version/ on Chromium's argv can open a new-tab page instead.
					// Finish the load before sizing so the open adopts a committed document.
					await startTab.goto(start, { waitUntil: "load", timeout: 10_000 });
					const committed = await startTab.evaluate("({ href: location.href, readyState: document.readyState })");
					expect(committed).toEqual({ href: start, readyState: "complete" });
					const targetId = privateTargetId(startTab.target());
					if (!targetId) throw new Error("Expected Chromium's startup tab to have a target id");
					target = targetId;
				} finally {
					await driver.disconnect();
				}
				const viewport = { width: 390, height: 844 };
				const asked = { ...viewport, deviceScaleFactor: 2 };
				const opened = await prelude.invoke({
					action: "open",
					name,
					app: chromium.cdpUrl,
					target,
					viewport,
				});
				expect(getTab(name)?.targetId).toBe(target);
				expect(opened.details).toMatchObject({ viewport: asked });
				expect(
					await prelude.run(
						name,
						"return await tab.evaluate(() => ({ href: location.href, width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio }));",
					),
				).toMatchObject({ value: { href: start, ...asked } });
			},
			30_000,
		);
	}

	test.skipIf(!CHROMIUM_AVAILABLE)(
		"keeps a tab on a connection-scoped CDP endpoint through tab listing and a worker exit",
		async () => {
			using proxy = startCdpProxy(sharedBrowser().wsEndpoint, { scoped: true });
			await using prelude = makePrelude("browser-attach-connection-scoped");
			const { invoke, run } = prelude;
			const name = uniqueName("attach-connection-scoped");
			const url = "data:text/html,<title>connection-scoped-page</title>";
			await invoke({ action: "open", name, url, app: proxy.url, init_scripts: ["window.fromInit = 'yes';"] });
			await run(name, "await tab.evaluate(() => { window.marker = 1; });");
			// The supervisor's own connection cannot see the page, which is not a page that closed.
			expect(listTabs().map(tab => tab.name)).toContain(name);

			expect(await rejectionOf(run(name, END_WORKER))).toMatchObject({
				message: expect.stringContaining(
					"the tab's page closed with it, so omp is opening a new page for the tab on a new worker",
				),
			});
			// A new page on the new worker's connection, back on the old page's URL, without its state, and with the
			// document-start script the tab was opened with.
			const after = await run(
				name,
				"return { title: await tab.title(), marker: await tab.evaluate(() => window.marker ?? null), fromInit: await tab.evaluate(() => window.fromInit ?? null) };",
			);
			expect(after).toMatchObject({ value: { title: "connection-scoped-page", marker: null, fromInit: "yes" } });
		},
		30_000,
	);

	test.skipIf(!CHROMIUM_AVAILABLE)(
		"releases a connection-scoped tab whose page closed outside omp instead of re-creating it",
		async () => {
			const launched = sharedBrowser();
			using proxy = startCdpProxy(launched.wsEndpoint, { scoped: true });
			await using prelude = makePrelude("browser-attach-connection-scoped-closed");
			const name = uniqueName("attach-connection-scoped-closed");
			const url = "data:text/html,<title>connection-scoped-closed</title>";
			const findPage = async () => (await launched.browser.pages()).find(candidate => candidate.url() === url);
			await prelude.invoke({ action: "open", name, url, app: proxy.url });
			// Another client closes the page: a connection that sees every target, as omp's never does here.
			await (await findPage())?.close();

			expect(await rejectionOf(prelude.run(name, "return await tab.evaluate(() => 1);"))).toMatchObject({
				message: expect.stringContaining("page closed outside omp"),
			});
			expect(listTabs().map(tab => tab.name)).not.toContain(name);
			expect(await findPage()).toBeUndefined();
		},
		30_000,
	);

	test.skipIf(!CHROMIUM_AVAILABLE)(
		"re-adopts a tab's page when the endpoint cannot list its targets",
		async () => {
			using proxy = startCdpProxy(sharedBrowser().wsEndpoint, { scoped: false, failTargetQueries: true });
			await using prelude = makePrelude("browser-attach-unlisted-targets");
			const { invoke, run } = prelude;
			const name = uniqueName("attach-unlisted-targets");
			await invoke({ action: "open", name, url: "data:text/html,<title>unlisted-targets</title>", app: proxy.url });
			await run(name, "await tab.evaluate(() => { window.marker = 1; });");
			await rejectionOf(run(name, END_WORKER));
			// A probe that failed proves nothing about scoping: the new worker adopted the same page, state intact.
			expect(await run(name, "return await tab.evaluate(() => window.marker ?? null);")).toMatchObject({ value: 1 });
		},
		30_000,
	);

	test.skipIf(!CHROMIUM_AVAILABLE)(
		"does not retry an attached navigation failure as worker startup",
		async () => {
			// Abort the navigation via request interception on the exact page the attach borrows: it fails
			// deterministically on its first request, and a wrongly retried worker startup would navigate again and
			// read 2. (A real navigation timeout could win before Chrome dispatched any request, reading 0.)
			const launched = sharedBrowser();
			const targetPage = (await launched.browser.pages())[0];
			if (!targetPage) throw new Error("Expected the launched browser to expose a page target");
			// Count navigations only: Chrome's error page's inline data: icons are intercepted too.
			let requestCount = 0;
			const onRequest = (request: HTTPRequest) => {
				if (request.isNavigationRequest()) requestCount++;
				void request.abort("failed");
			};
			await targetPage.setRequestInterception(true);
			targetPage.on("request", onRequest);
			const tabName = uniqueName("attach-failure");
			try {
				const cdpUrl = `http://${new URL(launched.wsEndpoint).host}`;
				const attached = await acquireBrowser({ kind: "connected", cdpUrl }, { cwd: process.cwd() });
				// Plain await, not `.rejects`: on Windows, once an earlier test has spawned a piped child, Bun's
				// `.rejects` loop spin stops servicing this thread's CDP socket, so worker init times out instead.
				const error = await rejectionOf(
					acquireTab(tabName, attached, {
						// The page the interception is on: an open without a target would make its own.
						target: privateTargetId(targetPage.target()),
						// Loopback keeps a hypothetical interception miss local and loud (refused, count 0).
						url: "http://127.0.0.1:9/aborted-by-interception",
						waitUntil: "domcontentloaded",
						timeoutMs: 15_000,
					}),
				);
				expect(error).toMatchObject({ message: expect.stringMatching(/net::ERR_FAILED/) });
				expect(requestCount).toBe(1);
				// The failed open rolls back its tab, and with it the tab's hold on the attached browser.
				expect(getTab(tabName)).toBeUndefined();
				expect(attached.refCount).toBe(0);
			} finally {
				targetPage.off("request", onRequest);
				await targetPage.setRequestInterception(false);
			}
		},
		30_000,
	);

	test("names the refused CDP websocket instead of reporting [object ErrorEvent]", async () => {
		// `/json/version` answers, but its debugger websocket refuses the upgrade.
		using cdp = serve(request => {
			const url = new URL(request.url);
			if (url.pathname !== "/json/version") return new Response("gone", { status: 404 });
			return Response.json({ webSocketDebuggerUrl: `ws://${url.host}/devtools/browser/gone` });
		});
		await using prelude = makePrelude("refused-websocket");
		const app = `http://127.0.0.1:${cdp.port}`;
		const error = await rejectionOf(prelude.invoke({ action: "open", name: uniqueName("refused"), app }));
		expect(error).toBeInstanceOf(Error);
		expect(error).toMatchObject({
			message: expect.stringContaining(`WebSocket connection to 'ws://127.0.0.1:${cdp.port}/devtools/browser/gone'`),
		});
	});
});

describe("spawned app arguments", () => {
	test("honors explicit Chromium window mode without changing Electron or omitted mode", async () => {
		const session = makeSession();
		const chrome = "/usr/bin/chromium";
		const launch = async (headed?: boolean, argv: string[] = [], app = chrome) => {
			const kind = await resolveBrowserKind({ action: "open", app, argv, headed }, session, {});
			if (kind.kind !== "spawned") throw new Error("Expected an executable app");
			return buildSpawnArgs(kind.path, kind.args ?? [], kind.headed);
		};
		const headless = (args: string[]) => args.filter(arg => arg.startsWith("--headless"));
		expect(headless(await launch(false))).toEqual(["--headless=new"]);
		expect(headless(await launch(false, ["--headless"]))).toEqual(["--headless"]);
		expect(headless(await launch(true))).toEqual([]);
		expect(headless(await launch())).toEqual([]);
		expect(headless(await launch(false, [], "/opt/Electron"))).toEqual([]);
		await expect(launch(true, ["--headless=new"])).rejects.toThrow("conflicts with --headless");
	});

	test("refuses to borrow a Chromium profile in the opposite window mode", async () => {
		await using root = await TempDir.create("omp-browser-mode-");
		const app = await copyBun(root.join(process.platform === "win32" ? "chrome.exe" : "chrome"));
		using cdp = serveJson();
		const session = makeSession();
		for (const headed of [false, true]) {
			const profile = `--user-data-dir=${root.join(String(headed))}`;
			const flags = headed ? ["--headless"] : [];
			await using child = await spawnReady(app, [profile, `--remote-debugging-port=${cdp.port}`, ...flags]);
			const kind = await resolveBrowserKind({ action: "open", app, argv: [profile], headed }, session, {});
			const mode = headed ? "headless" : "with a window";
			const refusal = await rejectionOf(acquireBrowser(kind, { cwd: session.cwd }));
			expect(refusal).toMatchObject({
				message: expect.stringContaining(`(pid ${child.pid}) is already running ${mode}`),
			});
			expect(refusal).toMatchObject({ message: expect.not.stringContaining("kill: true") });
			expect(Process.fromPid(child.pid)?.status()).toBe(ProcessStatus.Running);
		}
	});

	test("normalizes separated and relative Chromium profiles into an absolute switch value", () => {
		const args = normalizeAppArgs(
			"/usr/bin/google-chrome-stable",
			["--user-data-dir", "profile", "--incognito"],
			"/tmp",
		);
		expect(args).toEqual(["--incognito", `--user-data-dir=${path.resolve("/tmp", "profile")}`]);
	});

	test("isolates a Flatpak Chromium launcher without treating unrelated apps as browsers", () => {
		const args = buildSpawnArgs("/var/lib/flatpak/exports/bin/com.google.Chrome", []);
		expect(args.some(arg => arg.startsWith("--user-data-dir="))).toBe(true);
		expect(buildSpawnArgs("/Applications/Slack.app/Contents/MacOS/Slack", ["--foo"])).toEqual([
			"--foo",
			"--allow-file-access-from-files",
		]);
	});

	test("caps the page caches of an omp-owned Chromium profile unless the caller sizes or moves them", () => {
		// Over a cap, Chromium on Windows drops the whole cache at the next start.
		expect(keptProfileCacheArgs("win32")).toEqual([]);
		const capped = (...appArgs: string[]) =>
			buildSpawnArgs("/usr/bin/google-chrome-stable", appArgs).includes("--disk-cache-size=104857600");
		expect(capped()).toBe(process.platform !== "win32");
		expect(capped("--disk-cache-size=1")).toBe(false);
		// Chromium takes one dash too, and the last size given wins.
		expect(capped("-disk-cache-size=1")).toBe(false);
		expect(capped("--disk-cache-dir=/home/me/cache")).toBe(false);
		expect(capped("-disk-cache-dir=/home/me/cache")).toBe(false);
	});

	test("bypasses the OS keystore only for omp-owned Chromium profiles", () => {
		const owned = buildSpawnArgs("/usr/bin/google-chrome-stable", ["--password-store=gnome"]);
		expect(owned).toContain("--use-mock-keychain");
		expect(owned).toContain("--password-store=gnome");
		expect(owned).not.toContain("--password-store=basic");

		const borrowed = buildSpawnArgs("/usr/bin/google-chrome-stable", ["--user-data-dir=/home/me/.config/chrome"]);
		expect(borrowed).toEqual(["--user-data-dir=/home/me/.config/chrome", "--allow-file-access-from-files"]);
	});
});

describe("pickElectronTarget relay path", () => {
	let served = 0;
	let respond: (served: number) => Response;
	const relay = serve(request =>
		new URL(request.url).pathname === "/json" ? respond(++served) : new Response("Not found", { status: 404 }),
	);
	const relayJson = `http://127.0.0.1:${relay.port}`;
	beforeEach(() => {
		served = 0;
		respond = () => Response.json(RELAY_ENTRIES);
	});
	afterAll(() => relay.stop(true));

	interface RelayCase {
		name: string;
		/** What /json lists (default RELAY_ENTRIES); `null` answers 503. */
		entries?: RelayTab[] | null;
		/** Tabs Puppeteer sees; defaults to `entries`. */
		targets?: RelayTab[];
		unreadable?: string;
		hung?: string;
		matcher?: string;
		/** Without the relay: a plain connected browser. */
		direct?: boolean;
		untouched?: string[];
		served?: number;
	}
	const pick = async (row: RelayCase) => {
		const { entries = RELAY_ENTRIES } = row;
		respond = () => (entries ? Response.json(entries) : new Response("unavailable", { status: 503 }));
		const tabs = fakeTabs(row.targets ?? entries ?? [], row.unreadable, row.hung);
		const relayOptions = row.direct ? {} : { relayJson };
		const picked = pickElectronTarget(makeBrowser(tabs.map(t => t.target)), {
			...relayOptions,
			matcher: row.matcher,
		});
		const result = await picked.then(
			page => ({ id: tabs.find(t => t.page === page)?.id }),
			(error: Error) => ({ error }),
		);
		for (const id of row.untouched ?? []) expect(tabs.find(t => t.id === id)?.pageSpy).not.toHaveBeenCalled();
		if (row.served !== undefined) expect(served).toBe(row.served);
		return result;
	};
	const SW_TABS = [
		relayTab("PAGE_A", "Service Worker", "https://example.com/a", { active: true }),
		relayTab("PAGE_B", "Home", "https://example.com/b"),
	];
	const CARTS = [
		relayTab("PAGE_A", "Cart", "https://x.test/cart/a"),
		relayTab("PAGE_B", "Cart", "https://x.test/cart/b"),
	];
	// PAGE_2's id appears in PAGE_1's URL.
	const ID_IN_URL = [
		relayTab("PAGE_1", "First", "https://x.test/PAGE_2"),
		relayTab("PAGE_2", "Second", "about:blank"),
	];
	// PAGE_1's URL is a prefix of PAGE_10's, which is listed first.
	const URL_PREFIX = [
		relayTab("PAGE_10", "B", "https://x.test/docs/10"),
		relayTab("PAGE_1", "A", "https://x.test/docs/1", { active: true }),
	];
	const BLANKS = [relayTab("PAGE_1", "", "about:blank"), relayTab("PAGE_2", "", "about:blank")];
	const EXAMPLE = relayTab("PAGE_AVAILABLE", "Example", "https://example.com/");

	it.each<RelayCase & { picked: string }>([
		{ name: "adopts the active /json tab, attaching no other", picked: "PAGE11", untouched: ["PAGE10", "PAGE12"] },
		{
			name: "matcher skips a discarded matching tab",
			targets: [CART, OLD_CART],
			matcher: "cart",
			picked: "PAGE11",
			untouched: ["PAGE12"],
		},
		{
			name: "chooses the first of two live matching tabs",
			entries: CARTS,
			matcher: "cart",
			picked: "PAGE_A",
			untouched: ["PAGE_B"],
		},
		{
			name: "adopts an exact relay id before a URL substring",
			entries: ID_IN_URL,
			matcher: "PAGE_2",
			picked: "PAGE_2",
			untouched: ["PAGE_1"],
		},
		// #23563: the URL `browser.targets()` lists for a tab adopted the first tab whose URL contained it.
		{
			name: "adopts the tab a full URL names before an earlier tab whose URL contains it",
			entries: URL_PREFIX,
			matcher: "https://x.test/docs/1",
			picked: "PAGE_1",
			untouched: ["PAGE_10"],
		},
		{
			name: "direct: adopts the tab a full URL names before an earlier tab whose URL contains it",
			direct: true,
			targets: URL_PREFIX,
			matcher: "https://x.test/docs/1",
			picked: "PAGE_1",
			untouched: ["PAGE_10"],
		},
		{ name: "skips an active service worker page", entries: SW_TABS, picked: "PAGE_B", untouched: ["PAGE_A"] },
		{
			name: "adopts a service worker page when targeted",
			entries: SW_TABS,
			matcher: "Service Worker",
			picked: "PAGE_A",
		},
		{
			name: "falls back to target enumeration when /json is unavailable",
			entries: null,
			targets: [CART],
			picked: "PAGE11",
		},
		{
			name: "falls back at once when /json lists no pages",
			entries: [],
			targets: CARTS,
			matcher: "cart/b",
			served: 1,
			picked: "PAGE_B",
		},
		{
			name: "direct: adopts a blank page by exact id when URLs repeat",
			direct: true,
			targets: BLANKS,
			matcher: "PAGE_2",
			picked: "PAGE_2",
		},
		// #16621: every page was attached first, so a hung unrelated tab vetoed the match after 10 s.
		{
			name: "direct: a matcher attaches only the tabs it names, so a hung unrelated tab cannot block it",
			direct: true,
			targets: [DOCS, CART],
			hung: "PAGE10",
			matcher: "cart",
			picked: "PAGE11",
			untouched: ["PAGE10"],
		},
		{
			name: "direct: an exact id attaches only its tab, not a hung tab whose URL contains it",
			direct: true,
			targets: ID_IN_URL,
			hung: "PAGE_1",
			matcher: "PAGE_2",
			picked: "PAGE_2",
			untouched: ["PAGE_1"],
		},
		{
			name: "direct: prefers an exact id over a URL substring",
			direct: true,
			targets: ID_IN_URL,
			matcher: "PAGE_2",
			picked: "PAGE_2",
		},
	])("$name", async row => {
		expect(await pick(row)).toEqual({ id: row.picked });
	});

	it.each<RelayCase & { error: string | RegExp }>([
		{
			name: "does not adopt another relay tab when an exact id names a discarded tab",
			entries: [ID_IN_URL[0]!, relayTab("PAGE_2", "", "about:blank", { discarded: true })],
			matcher: "PAGE_2",
			error: "was discarded by Chrome",
		},
		{
			name: "fails with guidance when the only match is discarded",
			targets: [OLD_CART],
			matcher: "old cart",
			error: /discarded .* Chrome/i,
		},
		{
			name: "does not adopt another live tab when the selected tab is unreadable",
			targets: [DOCS, CART],
			unreadable: "PAGE11",
			error: /selected tab.*not ready/i,
			untouched: ["PAGE10"],
		},
		{
			name: "direct: an unreadable matching page does not let another match win",
			direct: true,
			targets: CARTS,
			unreadable: "PAGE_A",
			matcher: "cart",
			error: /tab.*not ready/i,
		},
		{
			name: "fails at once with recovery guidance when a connected relay lists no eligible tabs",
			entries: [],
			error: "The browser relay is connected but has no eligible tabs to adopt",
			served: 1,
		},
		{
			name: "direct: reports page ids with their URLs when a target id is missing",
			direct: true,
			targets: [EXAMPLE],
			matcher: "PAGE_MISSING",
			error: 'No page target matched "PAGE_MISSING". Available pages:\n- PAGE_AVAILABLE  Example  https://example.com/',
		},
	])("$name", async row => {
		const { error } = row;
		const message = typeof error === "string" ? expect.stringContaining(error) : expect.stringMatching(error);
		expect(await pick(row)).toMatchObject({ error: { message } });
	});

	it("waits for a just-opened tab to reach /json before failing the matcher", async () => {
		const opened = relayTab("PAGE_NEW", "", "https://example.com/?omp-probe=new");
		respond = n => Response.json(n === 1 ? RELAY_ENTRIES : [...RELAY_ENTRIES, opened]);
		const tabs = fakeTabs([opened]);
		const picked = await pickElectronTarget(makeBrowser(tabs.map(t => t.target)), {
			relayJson,
			matcher: "omp-probe",
		});
		expect(picked).toBe(tabs[0]?.page);
		expect(served).toBe(2);
	});

	it("waits for an explicitly targeted first page when neither /json nor Puppeteer lists one yet", async () => {
		const targets: Target[] = [];
		const page = fakePage(CART.url);
		respond = n => {
			if (n === 1) return Response.json([]);
			targets.push(makeTarget("PAGE11", page).target);
			return Response.json(RELAY_ENTRIES);
		};
		expect(await pickElectronTarget(makeBrowser(targets), { relayJson, matcher: "cart" })).toBe(page);
		expect(served).toBe(2);
	});

	it("lists relay page ids with their URLs when a target id is missing", async () => {
		const error = await rejectionOf(pickElectronTarget(makeBrowser([]), { relayJson, matcher: "PAGE_MISSING" }));
		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toContain('No page target matched "PAGE_MISSING"');
		expect(message).toContain("PAGE10  Docs  https://docs.example.com");
		expect(message).toContain("PAGE11  Whole Foods Market Shopping Cart  https://www.amazon.com/cart/localmarket");
	});

	it("waits for Puppeteer to see a tab that /json already lists", async () => {
		const [late] = fakeTabs([CART]);
		const targets: Target[] = [];
		const browser = Object.assign(makeBrowser(targets), {
			waitForTarget: async (predicate: (target: Target) => boolean) => {
				if (late) targets.push(late.target);
				return targets.find(predicate);
			},
		});
		expect(await pickElectronTarget(browser, { relayJson, matcher: "whole foods" })).toBe(late?.page);
	});

	it("tells the model to retry when Puppeteer never sees the selected tab, with release-build class names", async () => {
		// A connected browser with no targets, so Puppeteer's own wait times out and builds its own error.
		const transport: ConnectionTransport = {
			send(message) {
				const { id, method } = JSON.parse(message) as { id: number; method: string };
				const result = method === "Target.getBrowserContexts" ? { browserContextIds: [] } : {};
				queueMicrotask(() => transport.onmessage?.(JSON.stringify({ id, result })));
			},
			close() {
				transport.onclose?.();
			},
		};
		const puppeteerBrowser = await (await loadPuppeteer()).connect({ transport, defaultViewport: null });
		const nameDescriptor = Object.getOwnPropertyDescriptor(TimeoutError, "name")!;
		// Release builds minify class names, so Puppeteer names its timeout like this there.
		Object.defineProperty(TimeoutError, "name", { ...nameDescriptor, value: "Og" });
		try {
			const browser = Object.assign(makeBrowser([]), {
				waitForTarget: (predicate: (target: Target) => boolean) =>
					puppeteerBrowser.waitForTarget(predicate, { timeout: 50 }),
			});
			const error = await rejectionOf(pickElectronTarget(browser, { relayJson, matcher: "whole foods" }));
			expect((error as Error).message).toMatch(/^Selected tab did not become available.*retry, or reopen it/);
		} finally {
			Object.defineProperty(TimeoutError, "name", nameDescriptor);
			await puppeteerBrowser.disconnect();
		}
	});

	it("aborts target discovery when the caller cancels", async () => {
		const controller = new AbortController();
		const page = Promise.withResolvers<Page | null>();
		const { target } = makeTarget("PAGE_CANCEL");
		Object.assign(target, { page: () => page.promise });
		const selection = pickElectronTarget(makeBrowser([target]), { signal: controller.signal });
		controller.abort(new Error("user cancelled"));
		page.resolve(null);
		await expect(selection).rejects.toThrow("Operation aborted");
	});

	it("uses relay metadata through a proxy without corrupting UTF-8 titles", async () => {
		const entries = [relayTab("PAGE_A", "Other", "https://x.test/a"), relayTab("PAGE_B", "Café", "https://x.test/b")];
		respond = () => Response.json(entries);
		const [first, chosen] = fakeTabs(entries);
		const browser = makeBrowser([first, chosen].flatMap(tab => (tab ? [tab.target] : [])));
		const { value, proxyHits } = await withBadGatewayProxy(() =>
			pickElectronTarget(browser, { relayJson, matcher: "Café" }),
		);
		expect(value).toBe(chosen?.page);
		expect(first?.pageSpy).not.toHaveBeenCalled();
		expect(served).toBe(1);
		expect(proxyHits).toBe(0);
	});
});

describe("attach hardening", () => {
	it("attachPageWithTimeout resolves null when the target never becomes a page", async () => {
		const { target } = makeTarget("PAGE1");
		Object.assign(target, { page: () => new Promise(() => {}) });
		expect(await attachPageWithTimeout(target, 30)).toBeNull();
	});

	it.each([
		{
			name: "waits out the frameTree race until the frame serves",
			failures: 2,
			error: FRAME_RACE,
			ms: 2_000,
			ready: true,
		},
		{ name: "gives up on non-race errors", failures: Infinity, error: "boom", ms: 100 },
		{
			name: "polls the race until the deadline, then gives up",
			failures: Infinity,
			error: FRAME_RACE,
			ms: 150,
			polls: 2,
		},
	])("waitForMainFrame $name", async ({ failures, error, ms, ready = false, polls = 1 }) => {
		let calls = 0;
		const page = fakePage(() => {
			if (++calls <= failures) throw new Error(error);
			return "https://example.com/";
		});
		expect(await waitForMainFrame(page, ms)).toBe(ready);
		expect(calls).toBeGreaterThanOrEqual(polls);
	});

	it("aborts frame-readiness polling when the caller cancels", async () => {
		const controller = new AbortController();
		const page = fakePage(() => {
			throw new Error(FRAME_RACE);
		});
		const readiness = waitForMainFrame(page, 100, controller.signal);
		controller.abort();
		await expect(readiness).rejects.toThrow("Operation aborted");
	});
});

describe("probeCdpStatus", () => {
	const probe = (base: URL, options: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
		probeCdpStatus(new URL("/json/version", base).href, { timeoutMs: 1500, ...options });

	// Regression for #8567: a local proxy 502s internal loopback addresses, so a bare fetch()/node:http probe
	// misreports a healthy CDP daemon as dead. The raw-TCP probe must ignore HTTP_PROXY.
	test("returns the loopback status even when HTTP_PROXY 502s the request", async () => {
		using cdp = serveJson();
		expect((await withBadGatewayProxy(() => probe(cdp.url))).value).toBe(200);
	});

	it.each([
		{ name: "surfaces a non-2xx status from a live endpoint", status: 503, signal: undefined, expected: 503 },
		{
			name: "returns null when the request is already aborted",
			status: 200,
			signal: AbortSignal.abort(),
			expected: null,
		},
	])("$name", async ({ status, signal, expected }) => {
		using server = serve(() => new Response("{}", { status }));
		expect(await probe(server.url, { signal })).toBe(expected);
	});

	test("returns null when the endpoint is unreachable", async () => {
		expect(await probe(new URL(`http://127.0.0.1:${await findFreeCdpPort()}`), { timeoutMs: 500 })).toBeNull();
	});
});
